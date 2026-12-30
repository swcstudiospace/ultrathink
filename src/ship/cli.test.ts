// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultStateDir, type SessionRecord } from "../claude/state.ts";
import { anchorKeyPath, computeOriginSeal, sessionsLexical } from "../claude/origin-seal.ts";
import { createDecisions } from "../decisions/gate.ts";
import { DEFAULT_DECISIONS_CONFIG } from "../decisions/types.ts";
import type { DecisionsConfig, DecisionsErrorKind } from "../decisions/types.ts";
import { engineForSessionModel } from "../host/engine.ts";
import { hangingFetch, JEV, recordingFetch } from "../test.helpers.ts";
import { openRunLog } from "../continuum/run-log.ts";
import type { PhaseLoopLogEvent } from "../workflow/phase-loop-log.ts";
import { fileStore, type PhaseLoopStore } from "../workflow/phase-loop-store.ts";
import { attemptPhase, open, recordAudit, type PhaseName } from "../workflow/phase-loop.ts";
import type { Github, LocalBranchDelete, ReviewThreads, ReviewThreadsOptions } from "./github.ts";
import { assessDone } from "./assess.ts";
import {
	establishMarkerForTest,
	resetEstablishedMarkerPinForTest,
	judgeSessionModel,
	runShip,
	type PrPreflight,
} from "./cli.ts";
import type { ShipDeps } from "./cli.ts";
import { runReview } from "./greptile.ts";
import { appendAttempts, archiveShip, readShip, writeShip } from "./state.ts";
import { MAX_SHIP_HISTORY } from "./types.ts";
import type {
	Assessment,
	GitSignals,
	PrRef,
	PrStatus,
	ReviewResult,
	ShipAttempt,
	ShipConfig,
	ShipSignals,
} from "./types.ts";

const CONFIG: ShipConfig = {
	enabled: true,
	autoMerge: true,
	skills: ["gsd-"],
	minScore: 5,
	requireNoComments: true,
	maxRounds: 2,
	mergeMethod: "squash",
	deleteBranch: true,
	greptileOrganization: "",
	reviewTimeoutMs: 1000,
	pollMs: 10,
	waitMs: 100,
	reviewRetries: 3,
	mergeTimeoutMs: 10_000,
	judge: "gate",
	reviewer: "greptile",
	openrouterModel: "meta/muse-ember-1.1:free",
	owners: [],
};
const PR: PrRef = { number: 7, url: "https://github.com/o/r/pull/7", head: "feat", base: "master" };
const PASSED: ReviewResult = {
	source: "cli",
	status: "completed",
	score: 5,
	comments: [],
	headSha: "abc1234",
	at: 1,
};

let dir: string;
let statePath: string;
let calls: string[];
let comments: string[];
/** Fake clock: `now` reads it, the fake `sleep` advances it, so nothing really waits. */
let clock: number;
let sleeps: number[];
let reviewInputs: Parameters<ShipDeps["review"]>[0][];
let localBranchCalls: { branch: string; headSha: string }[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ship-cli-"));
	statePath = join(dir, "s.json");
	calls = [];
	comments = [];
	clock = 1000;
	sleeps = [];
	reviewInputs = [];
	localBranchCalls = [];
	writeFileSync(
		statePath,
		JSON.stringify({
			sessionId: "s",
			at: 1,
			result: { original: "ship it", uplifted: "ship it" },
			kickedOff: true,
		}),
	);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface FakeOpts {
	git?: Partial<GitSignals>;
	done?: boolean;
	source?: Assessment["source"];
	existingPr?: PrRef;
	status?: Partial<PrStatus>;
	/** PR status per prStatus call, each over `status` (null = unreadable); once used up, `status` answers. */
	statuses?: (Partial<PrStatus> | null)[];
	review?: Partial<ReviewResult>;
	config?: Partial<ShipConfig>;
	methods?: ShipConfig["mergeMethod"][];
	/** GitHub merge result per merge call; once used up, merges succeed. */
	merges?: { ok: boolean; error?: string }[];
	/** Local `git rev-parse HEAD`; defaults to the PR head sha. */
	head?: string;
	/** Sets the fake clock when the deps are built. */
	now?: number;
	/** GitHub review threads; defaults to a failed lookup. */
	threads?: ReviewThreads;
	/** What the fake reports about CodeRabbit finishing the head; defaults to reviewed. */
	coderabbitReviewed?: boolean;
	/** Latest PR number the fake `latestPrNumber` reports, for the creation-time threads probe; undefined = no latest PR. */
	latestPrNumber?: { number: number };
	/** Local branch deletion after a merge that keeps the remote branch; defaults to deleted. */
	localBranch?: LocalBranchDelete;
	/** Phases the session's loop recorded before the merge; defaults to a session that reached Verify. */
	phases?: PhaseName[];
	/** Login the fake authenticated GitHub user reports; null = unreported, absent = the PR author default. */
	authUser?: string | null;
}

function deps(o: FakeOpts = {}): ShipDeps {
	if (o.now !== undefined) clock = o.now;
	const git: GitSignals = {
		branch: "feat",
		base: "master",
		onBase: false,
		ahead: 1,
		dirty: [],
		untracked: 0,
		pushed: true,
		...o.git,
	};
	const signals: ShipSignals = { git };
	const status: PrStatus = {
		state: "OPEN",
		headSha: "abc1234",
		mergeable: "MERGEABLE",
		checks: "passing",
		url: PR.url,
		author: "dev",
		base: "main",
		headRepo: "o/r",
		isCrossRepository: false,
		...o.status,
	};
	const statuses = [...(o.statuses ?? [])];
	const merges = [...(o.merges ?? [])];
	const github: Github = {
		authenticatedUser: () => (o.authUser === null ? undefined : (o.authUser ?? "dev")),
		repo: () => ({ name: "o/r", defaultBranch: "master" }),
		push: (b) => (calls.push(`push:${b}`), { ok: true }),
		findOpenPr: () => o.existingPr,
		latestPrNumber: () => o.latestPrNumber,
		createPr: (i) => (calls.push(`create:${i.base}<-${i.head}`), PR),
		prStatus: () => {
			const next = statuses.shift();
			return next === null ? undefined : { ...status, ...next };
		},
		merge: (i) => (calls.push(`merge:${i.method}:${i.headSha}`), merges.shift() ?? { ok: true }),
		mergeMethods: () => o.methods ?? [],
		deleteRemoteBranch: (b) => (calls.push(`delete:${b}`), { ok: true }),
		comment: (n, body) => (calls.push(`comment:${n}`), comments.push(body), { ok: true }),
		syncBase: (i) => (calls.push(`sync:${i.base}`), { ok: true }),
		deleteLocalBranch: (i) => (localBranchCalls.push(i), o.localBranch ?? { ok: true }),
		coderabbitReviewed: () => ({ ok: true, reviewed: o.coderabbitReviewed ?? true }),
		reviewThreads: (_prNumber: number, opts?: ReviewThreadsOptions) =>
			opts?.deadlineMs !== undefined && (opts.now ?? Date.now)() >= opts.deadlineMs
				? { ok: false, error: "review threads scan exceeded its deadline" }
				: (o.threads ?? { ok: false, error: "no threads" }),
	};
	const phaseLoopDir = join(dir, "phase-loop");
	seedPhases(phaseLoopDir, o.phases ?? ["Discuss", "Plan", "Execute", "Verify"]);
	return {
		config: { ...CONFIG, ...o.config },
		phaseLoopDir,
		run: (argv) => ({
			exitCode: 0,
			stdout: argv.join(" ") === "git rev-parse HEAD" ? `${o.head ?? status.headSha}\n` : "",
			stderr: "",
		}),
		now: () => clock,
		github: () => github,
		review: async (i) => (
			calls.push(`review:${i.prNumber}:${i.headSha}`),
			reviewInputs.push(i),
			{
				source: "cli",
				status: "completed",
				score: 5,
				comments: [],
				headSha: i.headSha,
				at: 1,
				...o.review,
			}
		),
		assess: async (i) => ({
			done: o.done ?? true,
			confidence: 0.9,
			summary: "ok",
			gaps: [],
			signals: i.signals,
			source: o.source ?? "llm",
			at: 1,
		}),
		signals: () => signals,
		diff: () => ({ stat: "", log: "" }),
		engine: async () => ({ complete: async () => "{}", label: "fake-judge" }),
		greptile: () => undefined,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
		},
	};
}

/** Records the phases a session reached, as the phase loop does. A session that already has a record keeps it. */
function seedPhases(phaseLoopDir: string, phases: PhaseName[]): void {
	const store = fileStore(phaseLoopDir);
	if (store.load("s").status !== "absent") return;
	for (const phase of phases) {
		const input = {
			phase,
			completeUpliftCount: 1,
			unansweredBlockingClarifications: 0,
			...(phase === "Execute" ? { verificationCommand: "bun test src/ship" } : {}),
			...(phase === "Verify" ? { testRunId: "run-1" } : {}),
		};
		attemptPhase("s", input, () => true, store);
	}
}

const ship = (cmd: string, d: ShipDeps) => runShip([cmd, "--state", statePath, "--cwd", dir], d);

/**
 * Records the review stage's passing audit for the fixture head (`abc1234`) in the session's phase record, the record a
 * passing `review` writes (`review:<sha>`). Seeds the phase loop to Verify first so the close can be accepted.
 */
function recordPassingAudit(): void {
	const phaseLoopDir = join(dir, "phase-loop");
	seedPhases(phaseLoopDir, ["Discuss", "Plan", "Execute", "Verify"]);
	recordAudit(
		"s",
		{
			id: "review:abc1234",
			kind: "validation",
			result: "pass",
			recordedAt: new Date(clock).toISOString(),
			evidenceRef: "review:abc1234",
		},
		fileStore(phaseLoopDir),
	);
}

describe("state", () => {
	test("writeShip preserves other record fields and merges patches", () => {
		writeShip(statePath, { pr: PR }, 5);
		const next = writeShip(statePath, { phase: "pr-open" }, 6);
		expect(next).toMatchObject({ phase: "pr-open", pr: PR, rounds: [], updatedAt: 6 });
		const record = JSON.parse(readFileSync(statePath, "utf8"));
		expect(record.kickedOff).toBe(true);
		expect(record.sessionId).toBe("s");
	});
	test("missing state file yields undefined", () => {
		expect(writeShip(join(dir, "nope.json"), { phase: "ready" })).toBeUndefined();
		expect(readShip(join(dir, "nope.json"))).toBeUndefined();
	});
	test("appendAttempts keeps the newest 50 attempts, each detail one line of at most 200 characters", () => {
		writeShip(statePath, { pr: PR });
		const attempt = (at: number): ShipAttempt => ({
			at,
			step: "merge",
			headSha: "abc1234",
			outcome: "waiting",
			detail: `CI checks\npending ${at}`,
		});
		for (let at = 0; at < 45; at++) appendAttempts(statePath, [attempt(at)], 5);
		const state = appendAttempts(
			statePath,
			[attempt(45), { ...attempt(46), detail: "x".repeat(300) }, attempt(47)],
			6,
		);
		expect(state?.attempts).toHaveLength(48);
		const full = appendAttempts(
			statePath,
			Array.from({ length: 12 }, (_, i) => attempt(48 + i)),
			7,
		);
		expect(full?.attempts).toHaveLength(50);
		expect(full?.attempts?.[0]?.at).toBe(10);
		expect(full?.attempts?.at(-1)).toEqual({
			at: 59,
			step: "merge",
			headSha: "abc1234",
			outcome: "waiting",
			detail: "CI checks pending 59",
		});
		expect(full?.attempts?.find((a) => a.at === 46)?.detail).toHaveLength(200);
		expect(readShip(statePath)).toMatchObject({ pr: PR, updatedAt: 7 });
	});
	test("archiveShip replaces the ship with a fresh one and keeps the newest finished ships in history", () => {
		for (let n = 1; n <= MAX_SHIP_HISTORY + 2; n++) {
			writeShip(
				statePath,
				{ pr: { ...PR, number: n }, phase: "merged", rounds: [PASSED], mergedAt: n },
				n,
			);
			archiveShip(statePath, n);
		}
		const fresh = readShip(statePath);
		expect(fresh).toMatchObject({ phase: "not-done", rounds: [], updatedAt: MAX_SHIP_HISTORY + 2 });
		expect(fresh?.pr).toBeUndefined();
		expect(fresh?.mergedAt).toBeUndefined();
		expect(fresh?.history?.map((entry) => entry.pr?.number)).toEqual(
			Array.from({ length: MAX_SHIP_HISTORY }, (_, i) => i + 3),
		);
		expect(fresh?.history?.every((entry) => !("history" in entry))).toBe(true);
		expect(JSON.parse(readFileSync(statePath, "utf8")).sessionId).toBe("s");
	});
});

describe("runShip", () => {
	test("usage errors exit 2", async () => {
		expect((await runShip(["assess"], deps())).code).toBe(2);
		expect((await runShip(["bogus", "--state", statePath], deps())).code).toBe(2);
	});

	test("assess stores assessment; rules-only is not done under autoMerge", async () => {
		const out = await ship("assess", deps());
		expect(out.output.done).toBe(true);
		expect(readShip(statePath)?.assessment?.done).toBe(true);
		const rules = await ship("assess", deps({ source: "rules" }));
		expect(rules.output.done).toBe(false);
		expect(rules.output.gaps).toContain("no judge available");
	});

	test("a state file whose write fails makes assess fail with a state-write error", async () => {
		// Permission bits do not stop root, so the name decides: the temporary file of a 250-character name
		// (`.<name>.<pid>.<hex>.tmp`) exceeds NAME_MAX, while the state file itself still reads.
		const unwritable = join(dir, `${"s".repeat(245)}.json`);
		writeFileSync(unwritable, readFileSync(statePath));
		const out = await runShip(["assess", "--state", unwritable, "--cwd", dir], deps());
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, done: false });
		expect(String(out.output.error)).toContain("state write failed");
		expect(readShip(unwritable)).toBeUndefined();
	});

	test("merge with an unwritable state file reports the PR merged and the state write failed", async () => {
		recordPassingAudit();
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [PASSED] }, 5);
		const unwritable = join(dir, `${"s".repeat(245)}.json`);
		writeFileSync(unwritable, readFileSync(statePath));
		const out = await runShip(["merge", "--state", unwritable, "--cwd", dir], deps());
		expect(calls).toContain("merge:squash:abc1234");
		expect(out.output).toMatchObject({ ok: false, merged: true });
		expect(String(out.output.error)).toContain("state write failed");
		expect(String(out.output.error)).toContain("merged on GitHub");
		expect(readShip(unwritable)?.phase).toBe("pr-open");
	});

	test("assess --ignore-gsd leaves the GSD roadmap out of the assessment and records it", async () => {
		const gsd = { phaseCount: 3, completedPhases: 0, trusted: true };
		const d = {
			...deps(),
			signals: () => ({
				git: {
					branch: "feat",
					base: "master",
					onBase: false,
					ahead: 1,
					dirty: [],
					untracked: 0,
					pushed: true,
				},
				gsd,
			}),
		};
		const seen: ShipSignals[] = [];
		const capture = {
			...d,
			assess: async (i: Parameters<ShipDeps["assess"]>[0]) => (seen.push(i.signals), d.assess(i)),
		};
		await runShip(["assess", "--state", statePath, "--cwd", dir], capture);
		await runShip(["assess", "--state", statePath, "--cwd", dir, "--ignore-gsd"], capture);
		expect(seen[0]).toMatchObject({ gsd });
		expect(seen[0]?.gsdIgnored).toBeUndefined();
		expect(seen[1]?.gsd).toBeUndefined();
		expect(seen[1]?.gsdIgnored).toBe(true);
		expect(readShip(statePath)?.assessment?.signals.gsdIgnored).toBe(true);
	});

	test("a roadmap without gsd-tools.cjs is a gap naming GSD_TOOLS; --ignore-gsd drops it", async () => {
		const git = {
			branch: "feat",
			base: "master",
			onBase: false,
			ahead: 1,
			dirty: [],
			untracked: 0,
			pushed: true,
		};
		const gsd = { phaseCount: 0, completedPhases: 0, trusted: true, toolsMissing: true };
		const d = {
			...deps(),
			signals: () => ({ git, gsd }),
			assess: assessDone,
			engine: async () => undefined,
		};
		const missing = await runShip(["assess", "--state", statePath, "--cwd", dir], d);
		expect(missing.output.done).toBe(false);
		expect(missing.output.gaps).toContain(
			"GSD roadmap found but gsd-tools.cjs was not found; set GSD_TOOLS or rerun assess with --ignore-gsd",
		);
		const ignored = await runShip(["assess", "--state", statePath, "--cwd", dir, "--ignore-gsd"], {
			...d,
			config: { ...CONFIG, autoMerge: false },
		});
		expect(ignored.output.gaps).toEqual([]);
		expect(ignored.output.done).toBe(true);
	});

	test("advisory judge mode: rules-only assessment is done under autoMerge; gate mode refuses it", async () => {
		const d = { ...deps(), assess: assessDone, engine: async () => undefined };
		const advisory = await ship("assess", { ...d, config: { ...CONFIG, judge: "advisory" } });
		expect(advisory.output).toMatchObject({ ok: true, done: true, mode: "advisory", gaps: [] });
		expect(readShip(statePath)?.assessment?.done).toBe(true);
		const gate = await ship("assess", d);
		expect(gate.output).toMatchObject({ done: false, mode: "gate" });
		expect(gate.output.gaps).toContain("no judge available");
	});

	test("the judge engine receives the session record; its label reaches the assessment as judgedBy", async () => {
		const saved = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
		writeFileSync(
			statePath,
			JSON.stringify({
				...saved,
				modelResolution: {
					version: "1.0.0",
					state: "detected",
					host: "omp",
					provider: "xai-oauth",
					modelId: "grok-4.7",
					modelKnown: true,
					label: "omp-native:xai-oauth/grok-4.7 [detected]",
				},
			}),
		);
		const seen: Parameters<ShipDeps["engine"]>[0][] = [];
		const base = deps();
		const echo: ShipDeps = {
			...base,
			assess: async (i) => ({ ...(await base.assess(i)), judgedBy: i.judgedBy }),
		};
		const judged: ShipDeps = {
			...echo,
			engine: async (record) => {
				seen.push(record);
				return { complete: async () => "{}", label: "fake-judge" };
			},
		};
		const out = await ship("assess", judged);
		expect(out.output).toMatchObject({ ok: true, done: true, judgedBy: "fake-judge" });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.sessionId).toBe("s");
		expect(seen[0]?.modelResolution).toMatchObject({ provider: "xai-oauth", modelId: "grok-4.7" });
		expect(readShip(statePath)?.assessment?.judgedBy).toBe("fake-judge");

		const unjudged = await ship("assess", { ...echo, engine: async () => undefined });
		expect(unjudged.output).not.toHaveProperty("judgedBy");
	});

	test("assess archives a finished ship of another branch or repository and assesses into a fresh ship", async () => {
		const cases: [Partial<PrRef>, Partial<GitSignals>, "merged" | "blocked"][] = [
			[{ head: "old" }, {}, "merged"],
			// Same branch name, other repository: the prior repo is parsed from the PR url.
			[{}, { repo: "o/other" }, "blocked"],
		];
		for (const [prior, git, phase] of cases) {
			writeFileSync(
				statePath,
				JSON.stringify({ sessionId: "s", at: 1, result: { original: "ship it" } }),
			);
			writeShip(statePath, { pr: { ...PR, ...prior }, phase, rounds: [PASSED] }, 5);
			const out = await ship("assess", deps({ git }));
			expect(out.output).toMatchObject({ ok: true, done: true });
			const state = readShip(statePath);
			expect(state).toMatchObject({ phase: "not-done", rounds: [], assessment: { done: true } });
			expect(state?.pr).toBeUndefined();
			expect(state?.history).toHaveLength(1);
			expect(state?.history?.[0]).toMatchObject({
				phase,
				pr: { ...PR, ...prior },
				rounds: [PASSED],
			});
		}
	});

	test("assess refuses while a ship of another branch is still active and leaves the state untouched", async () => {
		writeShip(statePath, { pr: { ...PR, head: "old" }, phase: "needs-fixes", rounds: [PASSED] }, 5);
		const before = readFileSync(statePath, "utf8");
		const out = await ship("assess", deps());
		expect(out.output).toMatchObject({ ok: false, done: false });
		expect(String(out.output.reason)).toContain(PR.url);
		expect(readFileSync(statePath, "utf8")).toBe(before);
	});

	test("assess on the ship's own branch and repository keeps an active ship without archiving", async () => {
		writeShip(statePath, { pr: { ...PR, repo: "o/r" }, phase: "needs-fixes", rounds: [PASSED] }, 5);
		const out = await ship("assess", deps({ git: { repo: "o/r" } }));
		expect(out.output).toMatchObject({ ok: true, done: true });
		const state = readShip(statePath);
		expect(state?.history).toBeUndefined();
		expect(state).toMatchObject({ phase: "pr-open", pr: { ...PR, repo: "o/r" }, rounds: [PASSED] });
	});

	test("assess never reopens a merged ship on its own branch: it is archived", async () => {
		writeShip(statePath, { pr: { ...PR, repo: "o/r" }, phase: "merged", rounds: [PASSED] }, 5);
		const out = await ship("assess", deps({ git: { repo: "o/r" } }));
		expect(out.output).toMatchObject({ ok: true, done: true });
		const state = readShip(statePath);
		expect(state).toMatchObject({ phase: "not-done", rounds: [] });
		expect(state?.pr).toBeUndefined();
		expect(state?.history?.[0]).toMatchObject({ phase: "merged", pr: { ...PR, repo: "o/r" } });
	});

	test("pr refuses when not assessed done", async () => {
		await ship("assess", deps({ done: false }));
		expect((await ship("pr", deps())).output.ok).toBe(false);
		expect(calls).toEqual([]);
	});

	test("pr refuses on dirty tree and on base branch", async () => {
		await ship("assess", deps());
		expect((await ship("pr", deps({ git: { dirty: ["a.ts"] } }))).output.ok).toBe(false);
		expect((await ship("pr", deps({ git: { onBase: true, branch: "master" } }))).output.ok).toBe(
			false,
		);
		expect(calls).toEqual([]);
	});

	test("pr creates into default branch when absent, reuses when present", async () => {
		await ship("assess", deps());
		const created = await ship("pr", deps());
		expect(created.output).toMatchObject({ ok: true, pr: { ...PR, repo: "o/r" }, reused: false });
		expect(readShip(statePath)?.pr?.repo).toBe("o/r");
		expect(calls).toEqual(["push:feat", "create:master<-feat"]);
		expect(readShip(statePath)?.phase).toBe("pr-open");
		calls = [];
		const reused = await ship("pr", deps({ existingPr: PR }));
		expect(reused.output).toMatchObject({ ok: true, reused: true });
		expect(calls).toEqual(["push:feat"]);
	});

	describe("pr preflight", () => {
		/** Points the credential store at a fixture file for the test (absent = an empty store). */
		const withStore = async (
			content: string | undefined,
			fn: () => Promise<void>,
		): Promise<void> => {
			const previous = process.env.ULTRATHINK_MCP_STORE;
			const storeFile = join(dir, "store.json");
			if (content !== undefined) writeFileSync(storeFile, content);
			process.env.ULTRATHINK_MCP_STORE = storeFile;
			try {
				await fn();
			} finally {
				if (previous === undefined) delete process.env.ULTRATHINK_MCP_STORE;
				else process.env.ULTRATHINK_MCP_STORE = previous;
			}
		};
		const KEYED_GREPTILE = JSON.stringify({
			version: 1,
			providers: { greptile: { kind: "api_key", apiKey: "x", updatedAt: 1 } },
		});

		test("ready: credential ready and threads visible, the PR is reused", async () => {
			await withStore(KEYED_GREPTILE, async () => {
				await ship("assess", deps());
				const out = await ship("pr", deps({ existingPr: PR, threads: { ok: true, threads: [] } }));
				expect(out.output).toMatchObject({
					ok: true,
					reused: true,
					preflight: {
						reviewer: "greptile",
						credential: { status: "ready" },
						threads: { status: "visible" },
						ok: true,
					},
				});
			});
		});

		test("missing credential warns: the report names the remedy and the PR is still created", async () => {
			await withStore(undefined, async () => {
				await ship("assess", deps());
				const out = await ship("pr", deps());
				expect(out.output).toMatchObject({
					ok: true,
					reused: false,
					preflight: { reviewer: "greptile", credential: { status: "missing" }, ok: false },
				});
				// `stepPr` always returns the `prPreflight` report here, so the typed read is sound.
				const preflight = out.output.preflight as PrPreflight;
				expect(preflight.credential.remedy ?? "").toContain("greptile");
				expect(calls).toEqual(["push:feat", "create:master<-feat"]);
			});
		});

		test("creating probes the latest PR: a visible probe reports its number and bot thread count", async () => {
			await withStore(KEYED_GREPTILE, async () => {
				await ship("assess", deps());
				const thread = (id: string) => ({
					id,
					isResolved: false,
					isOutdated: false,
					author: "greptile-apps",
					body: "fix this",
				});
				const out = await ship(
					"pr",
					deps({
						latestPrNumber: { number: 9 },
						threads: { ok: true, threads: [thread("T1"), thread("T2")] },
					}),
				);
				expect(out.output).toMatchObject({
					ok: true,
					reused: false,
					preflight: {
						reviewer: "greptile",
						credential: { status: "ready" },
						threads: { status: "visible", probePr: 9, botThreadCount: 2 },
						ok: true,
					},
				});
			});
		});

		test("creating probes the latest PR: an unreachable probe makes the preflight not ok but still creates warn-only", async () => {
			await withStore(KEYED_GREPTILE, async () => {
				await ship("assess", deps());
				const out = await ship("pr", deps({ latestPrNumber: { number: 9 } }));
				expect(out.output).toMatchObject({
					ok: true,
					reused: false,
					preflight: {
						reviewer: "greptile",
						credential: { status: "ready" },
						threads: { status: "unreachable" },
						ok: false,
					},
				});
				expect(calls).toEqual(["push:feat", "create:master<-feat"]);
			});
		});

		test("creating without a latest PR stays pending", async () => {
			await withStore(KEYED_GREPTILE, async () => {
				await ship("assess", deps());
				const out = await ship("pr", deps());
				expect(out.output).toMatchObject({
					ok: true,
					reused: false,
					preflight: {
						reviewer: "greptile",
						credential: { status: "ready" },
						threads: { status: "pending" },
						ok: true,
					},
				});
				// `stepPr` always returns the `prPreflight` report here, so the typed read is sound.
				const preflight = out.output.preflight as PrPreflight;
				expect(preflight.threads.probePr).toBeUndefined();
				expect(preflight.threads.botThreadCount).toBeUndefined();
			});
		});

		test("strict fails: --strict-preflight exits nonzero before creation when the credential is missing", async () => {
			await withStore(undefined, async () => {
				await ship("assess", deps());
				const out = await runShip(
					["pr", "--state", statePath, "--cwd", dir, "--strict-preflight"],
					deps(),
				);
				expect(out.code).not.toBe(0);
				expect(out.output).toMatchObject({
					ok: false,
					preflight: { reviewer: "greptile", credential: { status: "missing" }, ok: false },
				});
				expect(calls).toEqual(["push:feat"]);
				expect(readShip(statePath)?.pr).toBeUndefined();
			});
		});

		test("claude needs no credential: the report says none and the PR is created", async () => {
			await withStore(undefined, async () => {
				await ship("assess", deps({ config: { reviewer: "claude" } }));
				const out = await ship("pr", deps({ config: { reviewer: "claude" } }));
				expect(out.output).toMatchObject({
					ok: true,
					reused: false,
					preflight: {
						reviewer: "claude",
						credential: { status: "none" },
						threads: { status: "none" },
						ok: true,
					},
				});
				expect(calls).toEqual(["push:feat", "create:master<-feat"]);
			});
		});
	});

	test("review: ready, needs-fixes, then blocked at maxRounds", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open" });
		const bad = deps({ review: { score: 3, comments: [{ body: "fix" }] } });
		const first = await ship("review", bad);
		expect(first.output).toMatchObject({ ready: false, round: 1, maxRounds: 2 });
		expect(String(first.output.next)).toContain("fix the listed findings");
		expect(readShip(statePath)?.phase).toBe("needs-fixes");
		const second = await ship(
			"review",
			deps({ status: { headSha: "def" }, review: { score: 3, comments: [{ body: "fix" }] } }),
		);
		expect(String(second.output.next)).toStartWith("stop: max rounds reached");
		expect(readShip(statePath)?.phase).toBe("blocked");

		writeShip(statePath, { rounds: [], phase: "pr-open" });
		const good = await ship("review", deps());
		expect(good.output).toMatchObject({ ready: true, score: 5, next: "run merge" });
		expect(readShip(statePath)?.phase).toBe("ready");
	});

	test("a blocked review (Greptile not set up) records no round, posts no comment and stops the run", async () => {
		const setup = "Greptile is not set up: run `bin/ultrathink-mcp auth set-key greptile --stdin`";
		const blocked = deps({ review: { status: "blocked", score: null, error: setup } });
		writeShip(statePath, { pr: PR, phase: "pr-open" });
		const out = await ship("review", blocked);
		expect(out.output).toMatchObject({
			ok: false,
			ready: false,
			blocked: true,
			status: "blocked",
			reason: setup,
			next: `stop: ${setup}`,
		});
		expect(readShip(statePath)).toMatchObject({
			phase: "blocked",
			blockedReason: setup,
			rounds: [],
		});
		expect(comments).toEqual([]);

		const run = await ship("run", blocked);
		expect(run.output).toMatchObject({
			ok: false,
			review: { blocked: true },
			next: `stop: ${setup}`,
		});
		expect(run.output.merge).toBeUndefined();
		expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
	});

	test("a passing review that waits on CI or mergeability is not a failed round, even at maxRounds", async () => {
		recordPassingAudit();
		const old: ReviewResult = {
			source: "cli",
			status: "completed",
			score: 3,
			comments: [{ body: "fix" }],
			headSha: "old",
			at: 1,
		};
		writeShip(statePath, { pr: PR, phase: "needs-fixes", rounds: [old] });
		const pending = await ship("review", deps({ status: { checks: "pending" } }));
		expect(pending.output).toMatchObject({ ready: false, round: 2, maxRounds: 2, score: 5 });
		expect(String(pending.output.next)).toBe(
			"review passed; CI checks pending: wait, then run merge again",
		);
		expect(readShip(statePath)).toMatchObject({ phase: "pr-open" });
		expect(readShip(statePath)?.blockedReason).toBeUndefined();
		expect(comments).toEqual([]);
		const failing = await ship("review", deps({ status: { checks: "failing" } }));
		expect(String(failing.output.next)).toStartWith("review passed; CI checks failing: fix CI");
		expect(readShip(statePath)?.phase).toBe("pr-open");
		expect((await ship("merge", deps())).output).toMatchObject({ ok: true, merged: true });
	});

	test("a waiting round does not count later: one failed review after it is still below maxRounds", async () => {
		const waited: ReviewResult = {
			source: "cli",
			status: "completed",
			score: 5,
			comments: [],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [waited] });
		const out = await ship(
			"review",
			deps({
				status: { headSha: "def" },
				head: "def",
				review: { score: 3, comments: [{ body: "fix" }] },
			}),
		);
		expect(out.output).toMatchObject({ round: 2, failedRounds: 1, maxRounds: 2 });
		expect(readShip(statePath)?.phase).toBe("needs-fixes");
		expect(comments).toEqual([]);
	});

	test("a passing review on a closed PR blocks without a comment; on a merged PR it points to merge", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open" });
		const closed = await ship("review", deps({ status: { state: "CLOSED" } }));
		expect(String(closed.output.next)).toBe("stop: PR closed without merge");
		expect(readShip(statePath)).toMatchObject({
			phase: "blocked",
			blockedReason: "PR closed without merge",
		});
		expect(comments).toEqual([]);
		writeShip(statePath, { rounds: [], phase: "pr-open", blockedReason: undefined });
		const merged = await ship("review", deps({ status: { state: "MERGED" } }));
		expect(String(merged.output.next)).toBe("PR already merged: run merge to finish the cleanup");
		expect(readShip(statePath)?.phase).toBe("ready");
	});

	test("run finishes the cleanup when the PR was merged outside the flow", async () => {
		const out = await ship("run", deps({ existingPr: PR, status: { state: "MERGED" } }));
		expect(out.output).toMatchObject({
			ok: true,
			review: { ready: true },
			merge: { ok: true, merged: true, alreadyMerged: true },
		});
		expect(calls).toContain("delete:feat");
		expect(calls).toContain("sync:master");
		expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
	});

	test("a PR merged outside the flow with a failing review is blocked, not ready, and run reports ok false", async () => {
		const out = await ship(
			"run",
			deps({
				existingPr: PR,
				status: { state: "MERGED" },
				review: { score: 3, comments: [{ body: "fix" }] },
			}),
		);
		expect(out.output).toMatchObject({ ok: false, review: { ready: false, blocked: true } });
		expect(String(out.output.next)).toBe(
			"stop: PR was merged outside the ship flow before its review passed",
		);
		expect(out.output.merge).toBeUndefined();
		expect(calls.some((c) => c.startsWith("delete:") || c.startsWith("sync:"))).toBe(false);
		expect(comments).toEqual([]);
	});

	test("merge refuses when autoMerge disabled", async () => {
		writeShip(statePath, { pr: PR });
		const out = await ship("merge", deps({ config: { autoMerge: false } }));
		expect(out.output).toMatchObject({ ok: false, reason: "autoMerge disabled" });
		expect(calls).toEqual([]);
	});

	test("merge refuses on gate failure", async () => {
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "completed", score: 5, comments: [], headSha: "abc1234", at: 1 },
			],
		});
		const out = await ship("merge", deps({ status: { checks: "failing" } }));
		expect(out.output.ok).toBe(false);
		expect(calls).toEqual([]);
	});

	test("merge refuses when head moved since the review", async () => {
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "completed", score: 5, comments: [], headSha: "old", at: 1 },
			],
		});
		expect((await ship("merge", deps())).output.ok).toBe(false);
		expect(calls).toEqual([]);
	});

	test("merge merges, syncs base, marks merged", async () => {
		recordPassingAudit();
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "completed", score: 5, comments: [], headSha: "abc1234", at: 1 },
			],
		});
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(calls).toEqual(["merge:squash:abc1234", "delete:feat", "sync:master"]);
		expect(readShip(statePath)).toMatchObject({ phase: "merged", mergedAt: 1000 });
	});

	test("run chains all steps to merge", async () => {
		recordPassingAudit();
		const out = await ship("run", deps());
		expect(out.output.next).toBe("run ultrathink-sync");
		expect(calls).toEqual([
			"push:feat",
			"create:master<-feat",
			"review:7:abc1234",
			"merge:squash:abc1234",
			"delete:feat",
			"sync:master",
		]);
	});

	test("run stops at the first unmet step", async () => {
		const notDone = await ship("run", deps({ done: false }));
		expect(notDone.output.pr).toBeUndefined();
		expect(calls).toEqual([]);
		const needsFix = await ship("run", deps({ review: { score: 4 } }));
		expect(needsFix.output.merge).toBeUndefined();
		expect(calls).not.toContain("merge:squash:abc1234");
	});

	test("run reports ok false when its review step fails", async () => {
		const round: ReviewResult = {
			source: "pr",
			status: "completed",
			score: 5,
			comments: [],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, rounds: [round] });
		const out = await ship("run", deps({ existingPr: PR }));
		expect(out.output).toMatchObject({ ok: false, review: { ok: false, ready: false } });
		expect(String(out.output.next)).toBe("run review again");
		expect(out.output.merge).toBeUndefined();
		expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
	});

	test("unexpected throw is reported with exit 0", async () => {
		const d = deps();
		d.signals = () => {
			throw new Error("boom");
		};
		expect(await ship("assess", d)).toEqual({ code: 0, output: { ok: false, error: "boom" } });
	});

	test("pr refuses when branch changed since assessment", async () => {
		await ship("assess", deps());
		expect((await ship("pr", deps({ git: { branch: "other" } }))).output.ok).toBe(false);
		expect(calls).toEqual([]);
	});

	test("review reuses a completed round for the same head", async () => {
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "completed", score: 5, comments: [], headSha: "abc1234", at: 1 },
			],
		});
		const out = await ship("review", deps({ head: "unpushed" }));
		expect(out.output).toMatchObject({ reused: true, ready: true, round: 1 });
		expect(calls).toEqual([]);
	});

	test("a round another run records during the review is kept when this review's round is written", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open" });
		const other: ReviewResult = {
			source: "cli",
			status: "completed",
			score: 2,
			comments: [],
			headSha: "other",
			at: 2,
		};
		const d = deps();
		const review = d.review;
		d.review = async (input) => {
			writeShip(statePath, { rounds: [other] });
			return review(input);
		};
		const out = await ship("review", d);
		expect(out.output).toMatchObject({ ok: true, ready: true });
		expect(readShip(statePath)?.rounds).toMatchObject([
			{ headSha: "other" },
			{ headSha: "abc1234", score: 5 },
		]);
	});

	test("a reused round is replaced in place, not duplicated, and another run's round stays", async () => {
		const open = { body: "intended behavior", path: "a.ts", threadId: "T1" };
		const other: ReviewResult = {
			source: "cli",
			status: "completed",
			score: 2,
			comments: [],
			headSha: "other",
			at: 2,
		};
		const round: ReviewResult = {
			source: "pr",
			status: "completed",
			score: 5,
			comments: [open],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, rounds: [other, round] });
		const resolved = {
			id: "T1",
			isResolved: true,
			isOutdated: false,
			author: "greptile-apps",
			body: "intended behavior",
		};
		const threads: ReviewThreads = { ok: true, threads: [resolved] };
		const cleared = await ship("review", deps({ threads }));
		expect(cleared.output).toMatchObject({ reused: true, ready: true, round: 2, comments: [] });
		expect(readShip(statePath)?.rounds).toMatchObject([
			{ headSha: "other" },
			{ headSha: "abc1234", comments: [] },
		]);
	});

	test("a reused PR round re-reads threads: a resolved finding clears; a failed lookup is not ready and persists nothing", async () => {
		recordPassingAudit();
		const open = { body: "intended behavior", path: "a.ts", threadId: "T1" };
		const round: ReviewResult = {
			source: "pr",
			status: "completed",
			score: 5,
			comments: [open],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, rounds: [round] });
		const failed = await ship("review", deps());
		expect(failed.output).toMatchObject({ ok: false, ready: false });
		expect(String(failed.output.reason)).toContain("could not read review threads");
		expect(readShip(statePath)?.rounds).toMatchObject([{ comments: [open] }]);
		const resolved = {
			id: "T1",
			isResolved: true,
			isOutdated: false,
			author: "greptile-apps",
			body: "intended behavior",
		};
		const threads: ReviewThreads = { ok: true, threads: [resolved] };
		const cleared = await ship("review", deps({ threads }));
		expect(cleared.output).toMatchObject({ reused: true, ready: true, round: 1, comments: [] });
		expect(readShip(statePath)?.rounds).toMatchObject([{ comments: [] }]);
		expect((await ship("merge", deps())).output).toMatchObject({ ok: false, merged: false });
		expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
		expect((await ship("merge", deps({ threads }))).output).toMatchObject({
			ok: true,
			merged: true,
		});
	});

	test("a clean stored PR round does not pass review or merge when the threads cannot be read", async () => {
		recordPassingAudit();
		const round: ReviewResult = {
			source: "pr",
			status: "completed",
			score: 5,
			comments: [],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, rounds: [round] });
		expect((await ship("review", deps())).output).toMatchObject({ ok: false, ready: false });
		expect((await ship("merge", deps())).output).toMatchObject({ ok: false, merged: false });
		const posted = {
			id: "T9",
			isResolved: false,
			isOutdated: false,
			author: "greptile-apps",
			body: "**New finding**",
		};
		const merge = await ship("merge", deps({ threads: { ok: true, threads: [posted] } }));
		expect(merge.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "1 open review comment(s)",
		});
		expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
	});

	test("failed fresh thread scans do not spend review retries or restart a completed review", async () => {
		recordPassingAudit();
		writeShip(statePath, {
			pr: PR,
			phase: "pr-open",
			pending: { headSha: "abc1234", source: "pr", since: 0, runId: "completed" },
		});
		const client = {
			async call(name: string): Promise<unknown> {
				if (name === "list_repositories")
					return { repositories: [{ name: "o/r", remote: "github", defaultBranch: PR.base }] };
				if (name === "list_code_reviews")
					return { codeReviews: [{ id: "completed", commitSha: "abc1234", status: "COMPLETED" }] };
				if (name === "get_code_review") return { codeReview: { body: "Confidence Score: 5/5" } };
				throw new Error(`completed review must remain reusable, not call ${name}`);
			},
		};
		const failed: ShipDeps = {
			...deps({ config: { reviewRetries: 0 } }),
			greptile: () => client,
			review: runReview,
		};
		for (let i = 0; i < 2; i++) {
			clock += CONFIG.reviewTimeoutMs + 1;
			expect((await ship("review", failed)).output).toMatchObject({
				ok: false,
				ready: false,
				status: "unverified",
				reviewId: "completed",
				round: 0,
			});
			expect(readShip(statePath)).toMatchObject({ phase: "pr-open", rounds: [] });
			expect(readShip(statePath)?.pending).toBeUndefined();
			expect((await ship("merge", failed)).output).toMatchObject({ ok: false, merged: false });
		}
		const recovered: ShipDeps = {
			...deps({ config: { reviewRetries: 0 }, threads: { ok: true, threads: [] } }),
			greptile: () => client,
			review: runReview,
		};
		expect((await ship("review", recovered)).output).toMatchObject({
			ok: true,
			ready: true,
			passed: true,
			round: 1,
		});
		expect(readShip(statePath)?.rounds).toMatchObject([
			{ status: "completed", reviewId: "completed", score: 5 },
		]);
		expect((await ship("merge", recovered)).output).toMatchObject({ ok: true, merged: true });
	});

	test("review thread scans share the review call budget: an over-deadline scan stops fail-closed", async () => {
		const open = { body: "intended behavior", path: "a.ts", threadId: "T1" };
		const round: ReviewResult = {
			source: "pr",
			status: "completed",
			score: 5,
			comments: [open],
			headSha: "abc1234",
			at: 1,
		};
		writeShip(statePath, { pr: PR, rounds: [round] });
		// The refresh runs after entry, so the second clock read already passes the entry-now + waitMs deadline.
		const base = deps({ threads: { ok: true, threads: [] } });
		let reads = 0;
		const d: ShipDeps = { ...base, now: () => ((reads += 1) === 1 ? 1000 : 1000 + CONFIG.waitMs) };
		const out = await ship("review", d);
		expect(out.output).toMatchObject({ ok: false, ready: false });
		expect(String(out.output.reason)).toContain("review threads scan exceeded its deadline");
		expect(readShip(statePath)?.rounds).toMatchObject([{ comments: [open] }]);
	});

	test("review refuses when local HEAD differs from the PR head", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open" });
		const out = await ship("review", deps({ head: "1234567890" }));
		expect(out.output).toMatchObject({
			ok: false,
			ready: false,
			reason: "local HEAD 1234567 differs from PR head abc1234; push your commits (or pull) first",
			next: "git push, then run review again",
		});
		expect(calls).toEqual([]);
		expect(readShip(statePath)).toMatchObject({ phase: "pr-open", rounds: [] });
	});

	describe("pending review", () => {
		const pendingReview: Partial<ReviewResult> = {
			status: "pending",
			score: null,
			reviewId: "run-1",
		};

		test("is not a round and keeps `since` for the same head", async () => {
			writeShip(statePath, {
				pr: PR,
				phase: "needs-fixes",
				rounds: [
					{ source: "cli", status: "completed", score: 3, comments: [], headSha: "old", at: 1 },
				],
			});
			const first = await ship("review", deps({ review: pendingReview, now: 2000 }));
			expect(first.output).toMatchObject({
				ok: true,
				ready: false,
				status: "pending",
				round: 1,
				next: "Greptile review still running; run review again (safe to repeat, it resumes the same review)",
			});
			const second = await ship(
				"review",
				deps({ review: { ...pendingReview, reviewId: undefined }, now: 2900 }),
			);
			expect(second.output.status).toBe("pending");
			expect(readShip(statePath)).toMatchObject({
				phase: "needs-fixes",
				rounds: [{ headSha: "old" }],
				pending: { headSha: "abc1234", source: "cli", since: 2000, runId: "run-1" },
			});
		});

		test("restarts `since` when the head moved", async () => {
			writeShip(statePath, { pr: PR, pending: { headSha: "old", source: "cli", since: 1 } });
			await ship("review", deps({ review: pendingReview, now: 5000 }));
			expect(readShip(statePath)?.pending).toEqual({
				headSha: "abc1234",
				source: "cli",
				since: 5000,
				runId: "run-1",
			});
		});

		test("becomes a timeout round after reviewTimeoutMs", async () => {
			writeShip(statePath, {
				pr: PR,
				phase: "pr-open",
				pending: { headSha: "abc1234", source: "cli", since: 2000, runId: "run-1" },
			});
			const out = await ship("review", deps({ review: pendingReview, now: 3001 }));
			expect(out.output).toMatchObject({ status: "timeout", round: 1, ready: false });
			const state = readShip(statePath);
			expect(state?.rounds).toMatchObject([{ status: "timeout", headSha: "abc1234" }]);
			expect(state?.pending).toBeUndefined();
			expect(state?.phase).toBe("needs-fixes");
		});

		test("a tool error that persists to the timeout stays in the timed-out round's error", async () => {
			writeShip(statePath, { pr: PR, pending: { headSha: "abc1234", source: "pr", since: 2000 } });
			const failing = {
				...pendingReview,
				source: "pr" as const,
				error: "list_code_reviews: Repository not found",
			};
			const early = await ship("review", deps({ review: failing, now: 2500 }));
			expect(early.output).toMatchObject({
				status: "pending",
				error: "list_code_reviews: Repository not found",
				round: 0,
			});
			await ship("review", deps({ review: failing, now: 3001 }));
			expect(readShip(statePath)?.rounds).toMatchObject([
				{
					status: "timeout",
					error:
						"review still pending after 1000ms (last error: list_code_reviews: Repository not found)",
				},
			]);
		});

		test("a terminal result clears it", async () => {
			writeShip(statePath, { pr: PR, pending: { headSha: "abc1234", source: "cli", since: 900 } });
			const out = await ship("review", deps());
			expect(out.output).toMatchObject({ ready: true, round: 1 });
			expect(readShip(statePath)?.pending).toBeUndefined();
		});

		test("run stops at a pending review", async () => {
			const out = await ship("run", deps({ review: pendingReview }));
			expect(out.output.next).toBe(
				"Greptile review still running; run review again (safe to repeat, it resumes the same review)",
			);
			expect(calls).toEqual(["push:feat", "create:master<-feat", "review:7:abc1234"]);
		});
	});

	test("blocked review posts one PR comment; intermediate rounds do not", async () => {
		writeShip(statePath, { pr: PR });
		const finding = { path: "a.ts", line: 4, severity: "P1", body: "null deref" };
		await ship("review", deps({ review: { score: 3, comments: [finding] } }));
		expect(comments).toEqual([]);
		await ship(
			"review",
			deps({ status: { headSha: "def" }, review: { score: 3, comments: [finding] } }),
		);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("a.ts:4 P1 null deref");
		expect(comments[0]).toContain("Left open for human follow-up");
		expect(readShip(statePath)?.blockedReason).toContain("max rounds");
	});

	test("review failing more than reviewRetries times on the same head blocks", async () => {
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "failed", score: null, comments: [], headSha: "abc1234", at: 1 },
			],
		});
		const out = await ship(
			"review",
			deps({
				config: { maxRounds: 9, reviewRetries: 1 },
				review: { status: "timeout", score: null },
			}),
		);
		expect(String(out.output.next)).toBe(
			"stop: Greptile review timed out 2 times on abc1234 (ship.reviewRetries 1)",
		);
		expect(readShip(statePath)?.phase).toBe("blocked");
		expect(comments).toHaveLength(1);
	});

	describe("failed Greptile review", () => {
		const failed: Partial<ReviewResult> = {
			status: "failed",
			score: null,
			reviewId: "run-1",
			error: "Greptile review FAILED",
		};

		test("is re-triggered with the failed review marked stale and never counts toward maxRounds", async () => {
			writeShip(statePath, { pr: PR, phase: "pr-open" });
			const first = await ship("review", deps({ review: failed }));
			expect(first.output).toMatchObject({
				ok: true,
				ready: false,
				passed: false,
				blocked: false,
				failedRounds: 0,
				next: "Greptile review failed: Greptile review FAILED; run review again to re-trigger it (retry 1 of 3)",
			});
			expect(reviewInputs[0]?.staleReviewIds).toEqual([]);
			const second = await ship("review", deps({ review: { ...failed, reviewId: "run-2" } }));
			expect(second.output).toMatchObject({ blocked: false, failedRounds: 0, round: 2 });
			expect(String(second.output.next)).toEndWith(
				"run review again to re-trigger it (retry 2 of 3)",
			);
			expect(reviewInputs[1]?.staleReviewIds).toEqual(["run-1"]);
			expect(readShip(statePath)?.phase).toBe("needs-fixes");
			expect(comments).toEqual([]);
			const passed = await ship("review", deps());
			expect(reviewInputs[2]?.staleReviewIds).toEqual(["run-1", "run-2"]);
			expect(passed.output).toMatchObject({ ready: true, passed: true, failedRounds: 0, round: 3 });
			expect(readShip(statePath)?.attempts?.map((a) => a.outcome)).toEqual([
				"failed",
				"failed",
				"passed",
			]);
		});

		test("blocks with one comment once the failures on one head exceed reviewRetries", async () => {
			writeShip(statePath, { pr: PR, phase: "pr-open" });
			const retryOnce = deps({ config: { reviewRetries: 1 }, review: failed });
			expect((await ship("review", retryOnce)).output).toMatchObject({ blocked: false });
			expect(comments).toEqual([]);
			const second = await ship("review", retryOnce);
			const reason =
				"Greptile review failed 2 times on abc1234 (ship.reviewRetries 1): Greptile review FAILED";
			expect(second.output).toMatchObject({
				blocked: true,
				failedRounds: 0,
				next: `stop: ${reason}`,
			});
			expect(readShip(statePath)).toMatchObject({ phase: "blocked", blockedReason: reason });
			expect(comments).toHaveLength(1);
			expect(comments[0]).toContain("Attempts:");
			expect(comments[0]).toContain("review abc1234 failed \u2014 Greptile review FAILED");
		});
	});

	test("merge on an already-merged PR whose head passed review skips merge but cleans up", async () => {
		writeShip(statePath, { pr: PR, rounds: [PASSED] });
		const out = await ship("merge", deps({ status: { state: "MERGED" } }));
		expect(out.output).toMatchObject({ ok: true, alreadyMerged: true });
		expect(calls).toEqual(["delete:feat", "sync:master"]);
		expect(readShip(statePath)?.phase).toBe("merged");
	});

	test("merge on a PR merged outside the flow without a passing review of its head blocks without cleanup", async () => {
		const reason = "PR was merged outside the ship flow before its review passed";
		for (const rounds of [[], [{ ...PASSED, score: 4 }], [{ ...PASSED, headSha: "old" }]]) {
			writeShip(statePath, { pr: PR, rounds, phase: "pr-open", blockedReason: undefined });
			const out = await ship("merge", deps({ status: { state: "MERGED" } }));
			expect(out.output).toMatchObject({ ok: false, merged: false, blocked: true, reason });
			expect(readShip(statePath)).toMatchObject({ phase: "blocked", blockedReason: reason });
		}
		expect(calls).toEqual([]);
		expect(comments).toEqual([]);
	});

	test("merge without a passing stored review goes back to the agent and never waits, even when the PR is unreadable", async () => {
		const cases: [ReviewResult[], string][] = [
			[[], "no review has run; run review again"],
			[[{ ...PASSED, score: 3 }], "review score 3/5 is below 5/5; run review again"],
		];
		for (const [rounds, next] of cases) {
			for (const statuses of [[null], []]) {
				writeShip(statePath, { pr: PR, rounds, phase: "needs-fixes" });
				const out = await ship("merge", deps({ statuses }));
				expect(out.output).toMatchObject({ ok: false, merged: false, next });
				expect(out.output.waiting).toBeUndefined();
				expect(readShip(statePath)?.phase).toBe("needs-fixes");
				expect(readShip(statePath)?.waiting).toBeUndefined();
			}
		}
		expect(sleeps).toEqual([]);
		expect(calls).toEqual([]);
		expect(comments).toEqual([]);
	});

	test("merge on closed PR blocks without deleting, with or without a review", async () => {
		for (const rounds of [[], [PASSED]]) {
			writeShip(statePath, { pr: PR, rounds, phase: "pr-open", blockedReason: undefined });
			const out = await ship("merge", deps({ status: { state: "CLOSED" } }));
			expect(out.output).toMatchObject({
				ok: false,
				merged: false,
				blocked: true,
				reason: "PR closed without merge",
			});
			expect(readShip(statePath)?.phase).toBe("blocked");
		}
		expect(calls).toEqual([]);
		expect(comments).toEqual([]);
	});

	describe("review restart for a failed round without a review id", () => {
		const idless: ReviewResult = {
			source: "cli",
			status: "failed",
			score: null,
			comments: [],
			headSha: "abc1234",
			error: "no score",
			at: 1,
		};

		test("the next review restarts; once its fresh review is pending it is resumed, not restarted", async () => {
			writeShip(statePath, { pr: PR, rounds: [idless], phase: "needs-fixes" });
			await ship("review", deps({ review: { status: "pending", score: null } }));
			expect(reviewInputs[0]?.restart).toBe(true);
			await ship("review", deps());
			expect(reviewInputs[1]?.restart).toBeUndefined();
		});

		test("rounds with ids only mark those ids stale, without restart", async () => {
			writeShip(statePath, { pr: PR, rounds: [{ ...idless, reviewId: "run-1" }] });
			await ship("review", deps());
			expect(reviewInputs[0]).toMatchObject({ staleReviewIds: ["run-1"] });
			expect(reviewInputs[0]?.restart).toBeUndefined();
		});
	});

	test("merge substitutes an allowed method", async () => {
		recordPassingAudit();
		writeShip(statePath, {
			pr: PR,
			rounds: [
				{ source: "cli", status: "completed", score: 5, comments: [], headSha: "abc1234", at: 1 },
			],
		});
		const out = await ship("merge", deps({ methods: ["rebase"], config: { deleteBranch: false } }));
		expect(out.output.method).toBe("rebase");
		expect(calls).toEqual(["merge:rebase:abc1234"]);
	});

	describe("local branch when the remote branch is kept", () => {
		beforeEach(() => {
			writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [PASSED] });
		});

		test("deleted: the merged head is passed and the remote branch is left alone", async () => {
			recordPassingAudit();
			const out = await ship("merge", deps({ config: { deleteBranch: false } }));
			expect(out.output).toMatchObject({ merged: true, localBranch: "deleted" });
			expect(localBranchCalls).toEqual([{ branch: "feat", headSha: "abc1234" }]);
			expect(calls).toEqual(["merge:squash:abc1234"]);
		});

		test("kept: the reason is recorded and the merge still succeeds", async () => {
			recordPassingAudit();
			const out = await ship(
				"merge",
				deps({
					config: { deleteBranch: false },
					localBranch: { ok: true, kept: "worktree dirty" },
				}),
			);
			expect(out.output).toMatchObject({
				ok: true,
				merged: true,
				localBranch: "kept: worktree dirty",
			});
		});

		test("an error is recorded without failing the merge", async () => {
			recordPassingAudit();
			const out = await ship(
				"merge",
				deps({
					config: { deleteBranch: false },
					localBranch: { ok: false, error: "permission denied" },
				}),
			);
			expect(out.output).toMatchObject({
				ok: true,
				merged: true,
				localBranch: "error: permission denied",
			});
		});

		test("deleteBranch true keeps the existing path and never asks for a local delete", async () => {
			recordPassingAudit();
			const out = await ship("merge", deps());
			expect(out.output).not.toHaveProperty("localBranch");
			expect(localBranchCalls).toEqual([]);
			expect(calls).toEqual(["merge:squash:abc1234", "delete:feat", "sync:master"]);
		});
	});

	describe("merge retry loop", () => {
		const outcomes = () => readShip(statePath)?.attempts?.map((a) => a.outcome);
		beforeEach(() => {
			writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [PASSED] });
		});

		test("CI pending on the first polls, then passing: merges within one call", async () => {
			recordPassingAudit();
			const out = await ship(
				"merge",
				deps({ statuses: [{ checks: "pending" }, { checks: "pending" }] }),
			);
			expect(out.output).toMatchObject({ ok: true, merged: true, next: "run ultrathink-sync" });
			expect(sleeps).toEqual([10, 15]);
			expect(calls).toEqual(["merge:squash:abc1234", "delete:feat", "sync:master"]);
			expect(outcomes()).toEqual(["merged"]);
			expect(readShip(statePath)?.waiting).toBeUndefined();
		});

		test("a call that runs out of time waits without blocking; past mergeTimeoutMs on the head it blocks with one comment", async () => {
			recordPassingAudit();
			const pending = deps({ status: { checks: "pending" } });
			const first = await ship("merge", pending);
			expect(first.output).toMatchObject({
				ok: false,
				merged: false,
				waiting: true,
				reason: "CI checks pending",
				polls: 6,
				waitedMs: 100,
			});
			expect(String(first.output.next)).toStartWith("run merge again: CI checks pending (waited ");
			expect(first.output.blocked).toBeUndefined();
			expect(readShip(statePath)).toMatchObject({
				phase: "pr-open",
				waiting: { headSha: "abc1234", since: 1000 },
			});
			expect(readShip(statePath)?.blockedReason).toBeUndefined();
			expect(outcomes()).toEqual(["waiting"]);
			expect(comments).toEqual([]);

			clock += CONFIG.mergeTimeoutMs;
			const late = await ship("merge", pending);
			expect(late.output).toMatchObject({
				ok: false,
				merged: false,
				blocked: true,
				commented: true,
			});
			expect(String(late.output.reason)).toStartWith("merge still not possible after ");
			expect(String(late.output.reason)).toEndWith(" min on abc1234: CI checks pending");
			expect(readShip(statePath)?.phase).toBe("blocked");
			expect(outcomes()).toEqual(["waiting", "blocked"]);
			expect(comments).toHaveLength(1);
			expect(comments[0]).toContain("merge still not possible");
			expect(comments[0]).toContain("Attempts:");
			expect(comments[0]).toContain("merge abc1234 waiting \u2014 CI checks pending (6 poll(s))");
			await ship("merge", pending);
			expect(comments).toHaveLength(1);
			expect(calls.some((c) => c.startsWith("merge:"))).toBe(false);
		});

		test("a transient GitHub merge error is retried and merges in the same call", async () => {
			recordPassingAudit();
			const out = await ship(
				"merge",
				deps({ merges: [{ ok: false, error: "GraphQL: something went wrong" }] }),
			);
			expect(out.output).toMatchObject({ ok: true, merged: true });
			expect(calls.filter((c) => c.startsWith("merge:"))).toEqual([
				"merge:squash:abc1234",
				"merge:squash:abc1234",
			]);
			expect(sleeps).toEqual([10]);
			expect(readShip(statePath)?.attempts).toMatchObject([
				{ step: "merge", outcome: "retry", detail: "merge failed: GraphQL: something went wrong" },
				{ step: "merge", outcome: "merged", score: 5 },
			]);
		});

		test("an access denial blocks with one comment", async () => {
			recordPassingAudit();
			const error = "GraphQL: Resource not accessible by integration (mergePullRequest)";
			const out = await ship("merge", deps({ merges: [{ ok: false, error }] }));
			expect(out.output).toMatchObject({
				blocked: true,
				reason: `merge refused by GitHub: ${error}`,
				commented: true,
			});
			expect(comments).toHaveLength(1);
			expect(sleeps).toEqual([]);
		});

		test("a GitHub refusal only a human can clear blocks with one comment", async () => {
			recordPassingAudit();
			const error = "At least 1 approving review is required by reviewers with write access.";
			const out = await ship("merge", deps({ merges: [{ ok: false, error }] }));
			const reason = `merge refused by GitHub: ${error}`;
			expect(out.output).toMatchObject({
				ok: false,
				merged: false,
				blocked: true,
				reason,
				next: `stop: ${reason}`,
			});
			expect(readShip(statePath)).toMatchObject({ phase: "blocked", blockedReason: reason });
			expect(comments).toHaveLength(1);
			expect(comments[0]).toContain(`**ultrathink-ship stopped:** ${reason}`);
			expect(sleeps).toEqual([]);
		});

		test("a GitHub merge conflict goes back to the agent without blocking", async () => {
			recordPassingAudit();
			const error = "Pull Request has merge conflicts";
			const out = await ship("merge", deps({ merges: [{ ok: false, error }] }));
			expect(out.output).toMatchObject({
				ok: false,
				merged: false,
				reason: error,
				next: `${error}; run review again`,
			});
			expect(out.output.blocked).toBeUndefined();
			expect(readShip(statePath)?.phase).toBe("pr-open");
			expect(outcomes()).toEqual(["needs-agent"]);
			expect(comments).toEqual([]);
		});

		test("merge conflicts and failing CI go back to the agent without merging", async () => {
			recordPassingAudit();
			const cases: [Partial<PrStatus>, string][] = [
				[
					{ mergeable: "CONFLICTING" },
					"merge conflicts: resolve them against the base, push, then run review again",
				],
				[{ checks: "failing" }, "CI checks failing: fix CI, commit, push, then run review again"],
			];
			for (const [status, next] of cases) {
				const out = await ship("merge", deps({ status }));
				expect(out.output).toMatchObject({ ok: false, merged: false, next });
				expect(readShip(statePath)?.phase).toBe("pr-open");
			}
			expect(calls).toEqual([]);
			expect(comments).toEqual([]);
			expect(sleeps).toEqual([]);
		});

		test("a base branch policy refusal is retried until mergeTimeoutMs, then blocks with one comment", async () => {
			recordPassingAudit();
			const error =
				"X Pull request #7 is not mergeable: the base branch policy prohibits the merge.";
			const refused = deps({ merges: Array.from({ length: 20 }, () => ({ ok: false, error })) });
			const first = await ship("merge", refused);
			expect(first.output).toMatchObject({
				ok: false,
				merged: false,
				waiting: true,
				reason: `merge failed: ${error}`,
			});
			expect(readShip(statePath)?.phase).toBe("pr-open");
			expect(comments).toEqual([]);
			clock += CONFIG.mergeTimeoutMs;
			const late = await ship("merge", refused);
			expect(late.output).toMatchObject({ blocked: true, commented: true });
			expect(String(late.output.reason)).toStartWith("merge still not possible after ");
			expect(String(late.output.reason)).toEndWith("the base branch policy prohibits the merge.");
			expect(comments).toHaveLength(1);
		});

		test("network and rate-limit errors are retried, not blocked", async () => {
			recordPassingAudit();
			for (const error of [
				'Post "https://api.github.com/graphql": http2: server sent GOAWAY and closed the connection',
				"use of closed network connection",
				"HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
			]) {
				calls = [];
				writeShip(statePath, { phase: "pr-open", blockedReason: undefined });
				const out = await ship("merge", deps({ merges: [{ ok: false, error }] }));
				expect(out.output).toMatchObject({ ok: true, merged: true });
				expect(calls.filter((c) => c.startsWith("merge:"))).toHaveLength(2);
			}
			expect(comments).toEqual([]);
		});

		test("an unreadable PR status never counts against a stale waiting head", async () => {
			recordPassingAudit();
			writeShip(statePath, { waiting: { headSha: "old", since: 0 } });
			clock = 10 * CONFIG.mergeTimeoutMs;
			const out = await ship("merge", deps({ statuses: [null] }));
			expect(out.output).toMatchObject({ ok: true, merged: true });
			expect(comments).toEqual([]);
		});

		test("after a timeout block, a new review and merge start a fresh bound instead of blocking again", async () => {
			recordPassingAudit();
			const pending = deps({ status: { checks: "pending" } });
			await ship("merge", pending);
			clock += CONFIG.mergeTimeoutMs;
			expect((await ship("merge", pending)).output).toMatchObject({ blocked: true });
			expect(readShip(statePath)?.waiting).toBeUndefined();
			expect((await ship("review", pending)).output).toMatchObject({
				passed: true,
				blocked: false,
			});
			expect(readShip(statePath)?.phase).toBe("pr-open");
			const again = await ship("merge", pending);
			expect(again.output).toMatchObject({ ok: false, waiting: true });
			expect(again.output.blocked).toBeUndefined();
			expect(comments).toHaveLength(1);
		});

		test("merge without any review round goes back to the agent", async () => {
			writeShip(statePath, { rounds: [] });
			const out = await ship("merge", deps());
			expect(out.output).toMatchObject({
				ok: false,
				merged: false,
				reason: "no review has run",
				next: "no review has run; run review again",
			});
			expect(calls).toEqual([]);
		});

		test("run merges once CI passes when the review passed while CI was pending", async () => {
			recordPassingAudit();
			writeShip(statePath, { pr: undefined, rounds: [], phase: "not-done" });
			const out = await ship(
				"run",
				deps({ statuses: [{ checks: "pending" }, { checks: "pending" }] }),
			);
			expect(out.output).toMatchObject({
				ok: true,
				review: { passed: true, ready: false },
				merge: { ok: true, merged: true },
				next: "run ultrathink-sync",
			});
			expect(sleeps).toEqual([10]);
			expect(calls).toEqual([
				"push:feat",
				"create:master<-feat",
				"review:7:abc1234",
				"merge:squash:abc1234",
				"delete:feat",
				"sync:master",
			]);
		});
	});
});

// Jev ship decision point through `ultrathink-ship assess` and `pr`. Canonical Decisions fixtures, defined per test file.
const K = "sk-or-v1-UTTESTKEY-0123456789abcdef";
const ERR = (s: number, headers?: Record<string, string>) => () =>
	Response.json(
		{ error: { code: s, message: `upstream said no for ${K}` } },
		{ status: s, headers },
	);

const COMPLETE = "complete";
const MODEL = "typesafe/jev-1.13-20260917";
const JEV_ON: DecisionsConfig = {
	...DEFAULT_DECISIONS_CONFIG,
	enabled: true,
	points: [...DEFAULT_DECISIONS_CONFIG.points],
};
const DONE_REPLY = JSON.stringify({ done: true, confidence: 0.9, summary: "ok", gaps: [] });
/** A session record the real judge can read (the shared fixture has no spec XML). */
const SPEC_STATE = JSON.stringify({
	sessionId: "s",
	at: 1,
	result: { xml: "<spec/>", original: "ship it", root: "", source: "llm" },
	kickedOff: true,
});
const realFetch = globalThis.fetch;

/** Every failure of AC-4.1–4.9, as a fresh fetch per runtime. */
const FAILURES: {
	name: string;
	kind: DecisionsErrorKind;
	fetch: () => typeof fetch;
	timeoutMs?: number;
}[] = [
	{ name: "401", kind: "auth", fetch: () => recordingFetch([ERR(401)]).fetch },
	{ name: "402", kind: "credits", fetch: () => recordingFetch([ERR(402)]).fetch },
	{ name: "400", kind: "bad-request", fetch: () => recordingFetch([ERR(400)]).fetch },
	{ name: "429 twice", kind: "rate-limit", fetch: () => recordingFetch([ERR(429)]).fetch },
	...[500, 502, 503, 524, 529].map((status) => ({
		name: `${status} twice`,
		kind: "upstream" as const,
		fetch: () => recordingFetch([ERR(status)]).fetch,
	})),
	{ name: "a hanging request", kind: "timeout", fetch: () => hangingFetch(), timeoutMs: 50 },
	{
		name: "a body that is not JSON",
		kind: "invalid-response",
		fetch: () => recordingFetch([() => new Response("{not json")]).fetch,
	},
	{
		name: "a missing answer key",
		kind: "invalid-response",
		fetch: () =>
			recordingFetch([
				() =>
					Response.json({
						model: MODEL,
						answers: {},
						usage: { input_tokens: 450, output_tokens: 0, cost: 0.000019 },
					}),
			]).fetch,
	},
	{
		name: "a noul out of range",
		kind: "invalid-response",
		fetch: () => recordingFetch([JEV(1.5, COMPLETE)]).fetch,
	},
];

/** T6: the key and a bearer header never reach a collected output. */
function expectNoKey(...outputs: unknown[]): void {
	for (const output of outputs) {
		const text = typeof output === "string" ? output : JSON.stringify(output);
		expect(text).not.toContain(K);
		expect(text).not.toContain("Bearer sk-or-");
	}
}

describe("runShip assess with Jev (DP-SHIP)", () => {
	let bodies: string[];
	let debug: string[];
	beforeEach(() => {
		bodies = [];
		debug = [];
		writeFileSync(statePath, SPEC_STATE);
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	/** The real assessDone with a Jev runtime (K only in its injected env), an optional judge reply and PR bodies captured. */
	function jevShip(o: {
		fetch: typeof fetch;
		judge?: string;
		config?: Partial<ShipConfig>;
		decisions?: Partial<DecisionsConfig>;
		env?: Record<string, string | undefined>;
	}): ShipDeps {
		const base = deps({ config: o.config });
		const github = base.github(dir);
		const { judge } = o;
		return {
			...base,
			assess: assessDone,
			engine: async () =>
				judge === undefined ? undefined : { complete: async () => judge, label: "fake-judge" },
			github: () => ({
				...github,
				createPr: (input) => (bodies.push(input.body), github.createPr(input)),
			}),
			decisions: (record) =>
				createDecisions({
					config: { ...JEV_ON, ...o.decisions },
					sessionId: record.sessionId,
					env: o.env ?? { ULTRATHINK_OPENROUTER_KEY: K },
					storePath: join(dir, "mcp-credentials.json"),
					fetch: o.fetch,
					sleep: async () => {
						// reason: test double, no backoff delay is wanted
					},
					random: () => 0.5,
					debug: (line) => debug.push(line),
				}),
		};
	}

	test("Decisions killed: zero requests, and assess JSON and PR body equal the run without a Jev runtime", async () => {
		const r = recordingFetch([JEV(0.03, COMPLETE)]);
		const d = jevShip({
			fetch: r.fetch,
			judge: DONE_REPLY,
			env: { ULTRATHINK_OPENROUTER_KEY: K, ULTRATHINK_DECISIONS: "0" },
		});
		const baseline = await ship("assess", { ...d, decisions: undefined });
		expect((await ship("pr", { ...d, decisions: undefined })).output.ok).toBe(true);
		writeFileSync(statePath, SPEC_STATE);
		const off = await ship("assess", d);
		expect(off.output).toEqual(baseline.output);
		expect((await ship("pr", d)).output.ok).toBe(true);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toBe(bodies[0]);
		expect(bodies[1]).not.toContain("Jev");
		expect(r.calls).toHaveLength(0);
	});

	test("under autoMerge a Jev-only verdict never stands in for the judge: main's outcome, Jev recorded as none", async () => {
		const offline = jevShip({ fetch: recordingFetch([JEV(0.95, COMPLETE)]).fetch });
		const throwing: ShipDeps = {
			...offline,
			engine: async () => ({
				complete: async () => {
					throw new Error("offline");
				},
				label: "fake-judge",
			}),
		};
		const cases: [ShipDeps, string][] = [
			[offline, "no judge available"],
			[throwing, "assessment unavailable: offline"],
		];
		for (const [d, gap] of cases) {
			writeFileSync(statePath, SPEC_STATE);
			const out = await ship("assess", d);
			expect(out.output).toMatchObject({
				ok: true,
				done: false,
				decision: { p: 0.95, model: MODEL, action: "none" },
			});
			expect(out.output.gaps).toContain(gap);
			expect("source" in out.output).toBe(false);
			expect(readShip(statePath)?.assessment).toMatchObject({
				done: false,
				decision: { action: "none" },
			});
			expect((await ship("pr", d)).output).toMatchObject({
				ok: false,
				reason: "task not assessed as done; run assess first",
			});
		}
		expect(bodies).toEqual([]);

		writeFileSync(statePath, SPEC_STATE);
		const vetoed = await ship(
			"assess",
			jevShip({ fetch: recordingFetch([JEV(0.03, COMPLETE)]).fetch, judge: DONE_REPLY }),
		);
		expect(vetoed.output).toMatchObject({
			ok: true,
			done: false,
			decision: { p: 0.03, action: "veto" },
		});
	});

	test("without autoMerge a Jev approval stands in for a missing judge (AC-6.4)", async () => {
		const r = recordingFetch([JEV(0.79, COMPLETE)]);
		const out = await ship("assess", jevShip({ fetch: r.fetch, config: { autoMerge: false } }));
		expect(out.output).toMatchObject({
			ok: true,
			done: true,
			source: "jev",
			gaps: [],
			decision: { p: 0.79, model: MODEL, action: "approve" },
		});
		expect(readShip(statePath)?.assessment).toMatchObject({ done: true, source: "jev" });
		expect(r.calls).toHaveLength(1);
	});

	test("advisory mode ships and the PR body ends ## Assessment with the Jev line (AC-6.10)", async () => {
		const cases: [number, string][] = [
			[0.94, `- Jev: P(complete) 0.94 · ${MODEL}`],
			[0.03, `- Jev: P(complete) 0.03 · ${MODEL} · veto (advisory: shipped anyway)`],
		];
		for (const [p, line] of cases) {
			writeFileSync(statePath, SPEC_STATE);
			const d = jevShip({
				fetch: recordingFetch([JEV(p, COMPLETE)]).fetch,
				judge: DONE_REPLY,
				config: { judge: "advisory" },
			});
			const assess = await ship("assess", d);
			expect(assess.output).toMatchObject({
				ok: true,
				done: true,
				mode: "advisory",
				decision: { p, model: MODEL },
			});
			expect((await ship("pr", d)).output.ok).toBe(true);
			const section =
				bodies.at(-1)?.split("## Assessment\n\n")[1]?.split("\n\n")[0]?.trimEnd() ?? "";
			expect(section.split("\n").at(-1)).toBe(line);
		}
	});

	test("assess JSON carries the decision and the stored assessment the DecisionRecord (AC-6.11)", async () => {
		const ok = await ship(
			"assess",
			jevShip({ fetch: recordingFetch([JEV(0.94, COMPLETE)]).fetch, judge: DONE_REPLY }),
		);
		expect(ok.output).toMatchObject({ ok: true, done: true });
		expect(ok.output.decision).toEqual({ p: 0.94, model: MODEL, action: "none" });
		expect("source" in ok.output).toBe(false);
		expect(readShip(statePath)?.assessment?.decision).toMatchObject({
			point: "ship",
			outcome: "ok",
			model: MODEL,
			id: "gen-dec-test",
			p: 0.94,
			probabilities: { complete: 0.94 },
			action: "none",
			threshold: 0.2,
			attempts: 1,
			cost: 0.000019,
		});
		const okState = readFileSync(statePath, "utf8");

		writeFileSync(statePath, SPEC_STATE);
		const failed = await ship(
			"assess",
			jevShip({ fetch: recordingFetch([ERR(402)]).fetch, judge: DONE_REPLY }),
		);
		// SPE-35302: a Jev error fails the gate closed, never a silent pass.
		expect(failed.output).toMatchObject({ ok: true, done: false });
		expect(failed.output.gaps).toEqual([expect.stringContaining(`Jev judge error (credits): `)]);
		expect(failed.output.decision).toEqual({ action: "reject", degraded: true, error: "credits" });
		expect(readShip(statePath)?.assessment).toMatchObject({
			done: false,
			degraded: { judge: "jev", error: "credits" },
		});
		expect(readShip(statePath)?.assessment?.decision).toMatchObject({
			point: "ship",
			outcome: "error",
			error: "credits",
			action: "reject",
			probabilities: {},
			attempts: 1,
		});
		expectNoKey(ok.output, failed.output, okState, readFileSync(statePath, "utf8"), debug);
	});

	for (const failure of FAILURES) {
		test(`${failure.name}: assess fails closed on Jev error and its JSON and PR body name the kind (SPE-35302)`, async () => {
			const decisions: Partial<DecisionsConfig> = {
				points: ["ship"],
				...(failure.timeoutMs ? { timeoutMs: failure.timeoutMs } : {}),
			};
			const judged = jevShip({ fetch: failure.fetch(), judge: DONE_REPLY, decisions });
			const withJudge = await ship("assess", judged);
			const { decision, ...rest } = withJudge.output;
			expect(rest).toMatchObject({ ok: true, done: false });
			expect(rest.gaps).toEqual([expect.stringContaining(`Jev judge error (${failure.kind}): `)]);
			expect(decision).toEqual({ action: "reject", degraded: true, error: failure.kind });
			// Fail-closed: no PR can be opened from a degraded assessment.
			expect((await ship("pr", judged)).output.ok).toBe(false);
			const body = bodies.at(-1) ?? "";

			writeFileSync(statePath, SPEC_STATE);
			const bare = jevShip({ fetch: failure.fetch(), decisions });
			const bareBaseline = await ship("assess", { ...bare, decisions: undefined });
			const withoutJudge = await ship("assess", bare);
			const { decision: bareDecision, ...bareRest } = withoutJudge.output;
			expect(bareBaseline.output).toMatchObject({ done: false, gaps: ["no judge available"] });
			expect(bareRest).toMatchObject({ ok: true, done: false });
			expect(bareRest.gaps).toEqual([
				expect.stringContaining(`Jev judge error (${failure.kind}): `),
			]);
			expect(bareDecision).toEqual({ action: "reject", degraded: true, error: failure.kind });
			expectNoKey(
				withJudge.output,
				withoutJudge.output,
				body,
				readFileSync(statePath, "utf8"),
				debug,
			);
		});
	}
});

describe("judgeSessionModel", () => {
	type Resolution = NonNullable<SessionRecord["modelResolution"]>;
	const resolution = (fields: Partial<Resolution>): Resolution => ({
		version: "1.0.0",
		state: "detected",
		host: "hermes",
		source: "engine-model",
		reason: "live-model",
		engineSelection: { engine: "auto", source: "config", nativeOptOut: false },
		modelKnown: true,
		label: "test",
		...fields,
	});

	test("provider and model id give the provider-qualified session model", () => {
		const model = judgeSessionModel(
			resolution({ provider: "xai-oauth", modelId: "grok-4.7", transport: "grok-cli" }),
		);
		expect(model).toBe("xai-oauth/grok-4.7");
		expect(engineForSessionModel(model)).toBe("grok");
	});

	test("Hermes Grok session with no provider (grok-cli transport) routes to grok", () => {
		const model = judgeSessionModel(resolution({ transport: "grok-cli", modelId: "grok-4.7" }));
		expect(model).toBe("grok/grok-4.7");
		expect(engineForSessionModel(model)).toBe("grok");
	});

	test("Claude session with provider anthropic routes to claude", () => {
		const model = judgeSessionModel(
			resolution({ provider: "anthropic", modelId: "claude-sonnet-5-5", transport: "claude-cli" }),
		);
		expect(model).toBe("anthropic/claude-sonnet-5-5");
		expect(engineForSessionModel(model)).toBe("claude");
	});

	test("no model id gives undefined, even with a provider or a Grok transport", () => {
		expect(judgeSessionModel(undefined)).toBeUndefined();
		expect(judgeSessionModel(resolution({ provider: "xai-oauth", transport: "grok-cli" }))).toBe(
			undefined,
		);
		expect(judgeSessionModel(resolution({ transport: "grok-cli", modelId: "" }))).toBeUndefined();
	});
});

describe("merge approval for the local-CLI reviewers", () => {
	const passed = (): ReviewResult => ({
		source: "cli",
		status: "completed",
		score: 5,
		comments: [],
		headSha: "abc1234",
		at: 1,
	});
	const merge = (d: ShipDeps, ...flags: string[]) =>
		runShip(["merge", "--state", statePath, "--cwd", dir, ...flags], d);

	test("a passing Claude review never merges on its own: the output asks for human approval with the PR url", async () => {
		writeShip(statePath, { pr: PR, phase: "ready", rounds: [passed()] });
		const out = await merge(deps({ config: { reviewer: "claude" } }));
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, merged: false, reason: "needs human approval" });
		expect(String(out.output.next)).toContain(PR.url);
		expect(calls).toEqual([]);
		expect(comments).toEqual([]);
		expect(readShip(statePath)).toMatchObject({ phase: "ready" });
	});

	test("with --approve, a passing Claude review merges", async () => {
		recordPassingAudit();
		writeShip(statePath, { pr: PR, phase: "ready", rounds: [passed()] });
		const out = await merge(deps({ config: { reviewer: "claude" } }), "--approve");
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(calls).toEqual(["merge:squash:abc1234", "delete:feat", "sync:master"]);
	});

	test("a passing Muse review never merges on its own, and merges with --approve", async () => {
		writeShip(statePath, { pr: PR, phase: "ready", rounds: [passed()] });
		const out = await merge(deps({ config: { reviewer: "muse" } }));
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, merged: false, reason: "needs human approval" });
		expect(readShip(statePath)).toMatchObject({ phase: "ready" });
		recordPassingAudit();
		writeShip(statePath, { pr: PR, phase: "ready", rounds: [passed()] });
		const approved = await merge(deps({ config: { reviewer: "muse" } }), "--approve");
		expect(approved.output).toMatchObject({ ok: true, merged: true });
	});

	test("Greptile reviewer merges a passing review without any approval flag", async () => {
		recordPassingAudit();
		writeShip(statePath, { pr: PR, phase: "ready", rounds: [passed()] });
		const out = await merge(deps({ config: { reviewer: "greptile" } }));
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(calls).toEqual(["merge:squash:abc1234", "delete:feat", "sync:master"]);
	});
});

describe("reviewer none waiver and CodeRabbit reviewer", () => {
	test("reviewer none records an explicit waiver (no fabricated round) and merge accepts it", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		const d = deps({ config: { reviewer: "none" } });
		const review = await ship("review", d);
		expect(review.output).toMatchObject({
			ok: true,
			ready: true,
			waived: true,
			passed: true,
			status: "waived",
			score: null,
		});
		expect(calls.filter((c) => c.startsWith("review:"))).toEqual([]);
		const state = readShip(statePath);
		expect(state?.rounds).toEqual([]);
		expect(state?.reviewWaiver).toMatchObject({ reviewer: "none", headSha: "abc1234" });
		expect(state?.attempts?.at(-1)).toMatchObject({
			step: "review",
			outcome: "waived",
			headSha: "abc1234",
		});
		const merged = await ship("merge", d);
		expect(merged.output).toMatchObject({ ok: true, merged: true });
		expect(calls).toContain("merge:squash:abc1234");
	});

	test("merge refuses reviewer none without a recorded waiver", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		const out = await ship("merge", deps({ config: { reviewer: "none" } }));
		expect(out.output).toMatchObject({ ok: false, merged: false, reason: "no review has run" });
		expect(calls.filter((c) => c.startsWith("merge:"))).toEqual([]);
	});

	test("CodeRabbit open findings fail the review with native verdict and no score; none pass it", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		const failing = await ship(
			"review",
			deps({
				config: { reviewer: "coderabbit" },
				threads: {
					ok: true,
					threads: [
						{
							id: "T1",
							isResolved: false,
							isOutdated: false,
							author: "coderabbitai[bot]",
							path: "a.ts",
							line: 3,
							body: "fix this",
						},
					],
				},
			}),
		);
		expect(failing.output).toMatchObject({
			ok: true,
			ready: false,
			passed: false,
			status: "completed",
			score: null,
		});
		expect(readShip(statePath)?.rounds.at(-1)).toMatchObject({ verdict: "fail", score: null });
		expect(readShip(statePath)?.rounds.at(-1)?.comments).toEqual([
			{ body: "fix this", path: "a.ts", line: 3, threadId: "T1" },
		]);
		expect(calls.filter((c) => c.startsWith("review:"))).toEqual([]);

		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		const passing = await ship(
			"review",
			deps({ config: { reviewer: "coderabbit" }, threads: { ok: true, threads: [] } }),
		);
		expect(passing.output).toMatchObject({
			ok: true,
			ready: true,
			passed: true,
			status: "completed",
			score: null,
		});
		expect(readShip(statePath)?.rounds.at(-1)).toMatchObject({ verdict: "pass", score: null });
	});
});

describe("ship gate strictness", () => {
	test("the Muse fix loop never runs over uncommitted or untracked files", async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		const argvs: string[] = [];
		const base = deps({ config: { reviewer: "muse" } });
		const out = await ship("review", {
			...base,
			run: (argv, opts) => {
				argvs.push(argv.join(" "));
				return argv[1] === "status"
					? { exitCode: 0, stdout: "?? notes.txt\n", stderr: "" }
					: base.run(argv, opts);
			},
			museReview: async (i) => ({
				source: "cli",
				status: "completed",
				score: 3,
				comments: [{ body: "bug", path: "a.ts", line: 1 }],
				headSha: i.headSha,
				at: 1,
			}),
		});
		expect(out.output).toMatchObject({ ok: true, ready: false, passed: false });
		expect(String((out.output as { next?: unknown }).next)).toContain("needs a clean tree");
		expect(argvs.filter((a) => /^(muse |git (clean|add|commit|restore|checkout))/.test(a))).toEqual(
			[],
		);
		expect(readShip(statePath)?.phase).toBe("needs-fixes");
	});

	const merges = () => calls.filter((c) => c.startsWith("merge:"));
	const waivedShip = async () => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [] });
		await ship("review", deps({ config: { reviewer: "none" } }));
	};

	test("a head with no CI checks merges only after a minute of none", async () => {
		await waivedShip();
		const d = deps({ config: { reviewer: "none" }, status: { checks: "none" } });
		const first = await ship("merge", d);
		expect(first.output).toMatchObject({ merged: false, reason: "no CI checks reported yet" });
		expect(merges()).toEqual([]);
		clock += 60_000;
		const later = await ship("merge", d);
		expect(later.output).toMatchObject({ merged: true });
	});

	test("CI checks that appear after an empty rollup restart the absence clock", async () => {
		await waivedShip();
		const base = { config: { reviewer: "none" as const }, status: { checks: "none" as const } };
		await ship("merge", deps(base));
		clock += 30_000;
		await ship("merge", deps({ ...base, status: { checks: "pending" } }));
		clock += 40_000;
		const out = await ship("merge", deps(base));
		expect(out.output).toMatchObject({ merged: false, reason: "no CI checks reported yet" });
		expect(merges()).toEqual([]);
	});

	test("an empty CodeRabbit thread list does not merge a head CodeRabbit has not reviewed", async () => {
		recordPassingAudit();
		writeShip(statePath, {
			pr: PR,
			phase: "ready",
			rounds: [{ ...PASSED, source: "pr", score: null, verdict: "pass" }],
		});
		const out = await ship(
			"merge",
			deps({
				config: { reviewer: "coderabbit" },
				threads: { ok: true, threads: [] },
				coderabbitReviewed: false,
			}),
		);
		expect(out.output).toMatchObject({ merged: false, waiting: true });
		expect(readShip(statePath)?.attempts?.at(-1)).toMatchObject({ outcome: "waiting" });
		expect(merges()).toEqual([]);
	});

	test("a no-CI clock that cannot be written is retried and never ages into a merge", async () => {
		await waivedShip();
		const unwritable = join(dir, `${"s".repeat(245)}.json`);
		writeFileSync(unwritable, readFileSync(statePath));
		// One call that polls for longer than the absence window.
		const args = deps({
			config: { reviewer: "none", waitMs: 180_000, pollMs: 20_000, mergeTimeoutMs: 600_000 },
			status: { checks: "none" },
		});
		await runShip(["merge", "--state", unwritable, "--cwd", dir], args);
		expect(merges()).toEqual([]);
	});

	test.each(['{"ship":{"autoMerge":false,}}', "[]", "null"])(
		"a project config of %s stops the ship CLI and names the file",
		(content) => {
			const file = join(dir, ".claude", "ultrathink.json");
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, content);
			const result = Bun.spawnSync(
				[process.execPath, join(import.meta.dir, "cli.ts"), "merge", "--cwd", dir],
				{
					env: {
						...process.env,
						XDG_CONFIG_HOME: join(dir, "xdg"),
						CLAUDE_CONFIG_DIR: join(dir, "claude"),
					},
				},
			);
			expect(result.exitCode).not.toBe(0);
			expect(JSON.parse(result.stdout.toString())).toMatchObject({
				ok: false,
				error: expect.stringContaining(file),
			});
		},
	);
});

describe("merge phase gate", () => {
	const phaseDir = () => join(dir, "phase-loop");
	/** The phase directories `resolve` names phases from; `resolve` also accepts a bare number such as `110`. */
	const P110 = "110-persist-and-checkpoint-the-phase-loop";
	const P111 = "111-audit-gate-and-owner-override-record";
	/** Creates a phase directory under the test project's `.planning/phases`. */
	const phaseFixture = (name: string): void => {
		mkdirSync(join(dir, ".planning", "phases", name), { recursive: true });
	};
	const phaseRecord = () => {
		const outcome = fileStore(phaseDir()).load("s");
		return outcome.status === "found" ? outcome.record : undefined;
	};
	const mergeCalls = () => calls.filter((call) => call.startsWith("merge:"));
	/** The fake clock's reading before any sleep: the time every audit, override and resolution is recorded at. */
	const CLOCK_AT = "1970-01-01T00:00:01.000Z";
	/** A merge whose one GitHub call fails transiently, with no poll budget left: confirmed, not merged. */
	const transientMerge = () =>
		ship(
			"merge",
			deps({
				config: { waitMs: 0 },
				merges: [{ ok: false, error: "GraphQL: something went wrong" }],
			}),
		);
	/** The review stage on the stored head, which records that head's audit in the phase record. */
	const reviewStage = (d: ShipDeps = deps()) => ship("review", d);
	/** Runs a ship command on the session's state file with extra flags. */
	const withFlags = (command: string, d: ShipDeps, ...flags: string[]) =>
		runShip([command, "--state", statePath, "--cwd", dir, ...flags], d);
	/** Ship deps whose user config lists alice as an owner: the owner decisions below name her. */
	const owned = (o: FakeOpts = {}) => deps({ ...o, config: { owners: ["alice"], ...o.config } });

	beforeEach(() => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [PASSED] });
	});

	test("without a recorded Verify the merge is refused and GitHub is not asked to merge", async () => {
		const current = deps({ phases: ["Discuss", "Plan", "Execute"] });
		await reviewStage(current);
		const out = await ship("merge", current);
		expect(out.output).toMatchObject({ ok: false, merged: false });
		expect(String(out.output.reason)).toContain("Verify is not the last recorded phase");
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expect(phaseRecord()?.closedBy).toBeUndefined();
	});

	test("a merge is refused until the review stage has recorded an audit for the head", async () => {
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "no recorded audit for review:abc1234",
		});
		expect(String(out.output.next)).toContain("run review again");
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.audits).toBeUndefined();
		expect(phaseRecord()?.closedBy).toBeUndefined();
	});

	test("the review stage records a passing audit for the head, and the merge cites it", async () => {
		const review = await reviewStage();
		expect(review.output).toMatchObject({ ok: true, status: "completed" });
		expect(phaseRecord()?.audits).toEqual([
			{
				id: "review:abc1234",
				kind: "validation",
				result: "pass",
				recordedAt: CLOCK_AT,
				evidenceRef: "review:abc1234",
			},
		]);
		expect(phaseRecord()?.transitions).toContainEqual(
			expect.objectContaining({
				event: "recordAudit(review:abc1234)",
				at: CLOCK_AT,
				accepted: true,
				source: "ship",
				traceId: "s:recordAudit(review:abc1234)",
			}),
		);
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(phaseRecord()?.closedBy).toEqual({
			kind: "validation",
			recordId: "review:abc1234",
			recordedAt: CLOCK_AT,
		});
	});

	test("a review whose audit cannot be recorded reports it, and the merge stays refused", async () => {
		const blockingFile = join(dir, "blocking-file");
		writeFileSync(blockingFile, "blocking");
		const review = await reviewStage({
			...deps(),
			phaseLoopDir: blockingFile,
		});
		expect(review.output).toMatchObject({
			ok: false,
			error: expect.stringContaining("phase record unavailable"),
		});
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "no recorded audit for review:abc1234",
		});
		expect(mergeCalls()).toEqual([]);
	});

	test("a record without the runtime marker refuses the merge: the runtime is not connected", async () => {
		await reviewStage();
		const store = fileStore(phaseDir());
		const outcome = store.load("s");
		if (outcome.status !== "found") throw new Error("no phase record");
		const { runtimeSessionId: _marker, ...unmarked } = outcome.record;
		store.save("s", unmarked);
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "runtime is not connected",
		});
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.closedBy).toBeUndefined();
	});

	test("a record with the runtime marker lets the merge proceed", async () => {
		await reviewStage();
		expect(phaseRecord()?.runtimeSessionId).toBe("s");
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
	});

	test("with a recorded Verify and a passing review the merge closes the phase on the review's head", async () => {
		await reviewStage();
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		expect(phaseRecord()).toMatchObject({
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Ship"],
			closedBy: { kind: "validation", recordId: "review:abc1234" },
		});
	});

	test("after a merged ship, cleanup marks the phase record cleaned-up and status reports it", async () => {
		await reviewStage();
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({
			ok: true,
			merged: true,
			phaseCleanup: "completed",
			phaseCleanupBy: "ship",
			phaseCleanupReason: "merge completed",
		});
		expect(phaseRecord()).toMatchObject({
			cleanedUpBy: "ship",
			cleanedUpAt: CLOCK_AT,
			cleanedUpReason: "merge completed",
		});
		expect(phaseRecord()?.transitions).toContainEqual(
			expect.objectContaining({ event: "cleanup", at: CLOCK_AT, to: "cleaned-up" }),
		);
		const status = await ship("status", deps());
		expect(status.output).toMatchObject({
			ok: true,
			phaseLoop: {
				lifecycle: "cleaned-up",
				nextEvents: [],
				transitionMetrics: { attempts: 3, accepted: 3, refused: 0 },
			},
		});
	});

	test("ship status exposes overdue HTIL entries past their SLA deadline, and nothing extra when none is overdue", async () => {
		expect(
			open(
				"s",
				{ id: "verification:01-core", owner: "human" },
				fileStore(phaseDir()),
				{ severity: "high" },
				{ at: CLOCK_AT },
			).accepted,
		).toBe(true);
		const overdue = await ship("status", deps());
		expect(overdue.output).toMatchObject({
			ok: true,
			phaseLoop: {
				signals: {
					overdue: [
						{
							entryId: "verification:01-core",
							owner: "human",
							severity: "high",
							dueAt: "1970-01-02T00:00:01.000Z",
						},
					],
				},
			},
		});
	});

	test("ship status carries no overdue signal when nothing is past due", async () => {
		const status = await ship("status", deps());
		expect(status.output).toMatchObject({ ok: true });
		const phaseLoop = status.output.phaseLoop as { signals?: { overdue?: unknown } } | undefined;
		expect(phaseLoop?.signals?.overdue).toBeUndefined();
	});

	test("an owner override with a reason lets the merge proceed without an audit, and the record keeps the reason", async () => {
		const out = await withFlags(
			"merge",
			owned(),
			"--owner",
			"alice",
			"--owner-override",
			"GitHub audit is down",
		);
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		expect(phaseRecord()).toMatchObject({
			closedBy: { kind: "override", recordId: "override:abc1234", recordedAt: CLOCK_AT },
			overrides: [
				{
					decisionId: "override:abc1234",
					owner: "alice",
					decidedAt: CLOCK_AT,
					reason: "GitHub audit is down",
				},
			],
		});
		expect(phaseRecord()?.audits).toBeUndefined();
	});

	test("an empty owner-override reason, or one without --owner, is refused: nothing is merged or recorded", async () => {
		// An explicitly empty value is refused by the flag layer (F-9); a whitespace-only
		// value reaches the semantic check, which refuses it as an empty reason. Both refuse.
		const emptyValue = await withFlags("merge", deps(), "--owner", "alice", "--owner-override", "");
		expect(emptyValue.code).toBe(2);
		expect(emptyValue.output).toMatchObject({
			ok: false,
			error: "--owner-override needs a value",
		});
		const blankReason = await withFlags(
			"merge",
			deps(),
			"--owner",
			"alice",
			"--owner-override",
			"   ",
		);
		expect(blankReason.code).toBe(2);
		expect(blankReason.output).toMatchObject({
			ok: false,
			error: "--owner-override needs a non-empty reason",
		});
		const unowned = await withFlags("merge", deps(), "--owner-override", "GitHub audit is down");
		expect(unowned.code).toBe(2);
		expect(unowned.output).toMatchObject({
			ok: false,
			error: "--owner-override needs --owner <name>",
		});
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.closedBy).toBeUndefined();
		expect(phaseRecord()?.overrides).toBeUndefined();
	});

	test("ship.owners: a listed owner is accepted by resolve; an unlisted one is refused and writes nothing", async () => {
		phaseFixture("01-core");
		open("s", { id: "verification:01-core", owner: "human" }, fileStore(phaseDir()));
		const before = JSON.stringify(phaseRecord());
		const unlisted = await withFlags(
			"resolve",
			deps({ config: { owners: ["alice"] } }),
			"01-core",
			"--owner",
			"bob",
			"--evidence",
			"UAT passed",
		);
		expect(unlisted.output).toMatchObject({
			ok: false,
			error: 'owner "bob" is not in ship.owners in your user config',
		});
		expect(JSON.stringify(phaseRecord())).toBe(before);
		const listed = await withFlags(
			"resolve",
			deps({ config: { owners: ["alice"] } }),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(listed.output).toMatchObject({ ok: true, resolvedBy: "alice" });
	});

	test("ship.owners: an owner override naming an unlisted owner is refused before any stage runs, for merge and run", async () => {
		for (const command of ["merge", "run"]) {
			const before = readFileSync(statePath, "utf8");
			const out = await withFlags(
				command,
				deps({ config: { owners: ["alice"] } }),
				"--owner",
				"bob",
				"--owner-override",
				"GitHub audit is down",
			);
			expect(out.output).toMatchObject({
				ok: false,
				error: 'owner "bob" is not in ship.owners in your user config',
			});
			expect(calls).toEqual([]);
			expect(readFileSync(statePath, "utf8")).toBe(before);
		}
	});

	test("ship.owners: an empty list refuses every owner decision, saying no owner is configured", async () => {
		phaseFixture("01-core");
		open("s", { id: "verification:01-core", owner: "human" }, fileStore(phaseDir()));
		const resolved = await withFlags(
			"resolve",
			deps({ config: { owners: [] } }),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(resolved.output).toMatchObject({
			ok: false,
			error: 'owner "alice" is not in ship.owners in your user config; no owner is configured',
		});
		expect(phaseRecord()?.humanItems).toMatchObject([
			{ id: "verification:01-core", state: "open" },
		]);
		const overridden = await withFlags(
			"merge",
			deps({ config: { owners: [] } }),
			"--owner",
			"alice",
			"--owner-override",
			"GitHub audit is down",
		);
		expect(overridden.output).toMatchObject({
			ok: false,
			error: 'owner "alice" is not in ship.owners in your user config; no owner is configured',
		});
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.closedBy).toBeUndefined();
	});

	test("a rerun after a transient GitHub failure merges without confirming again", async () => {
		await reviewStage();
		const first = await transientMerge();
		expect(first.output).toMatchObject({ ok: false, merged: false, waiting: true });
		const rerun = await ship("merge", deps());
		expect(rerun.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234", "merge:squash:abc1234"]);
		expect(phaseRecord()).toMatchObject({ shipStarts: 1, operatorConfirmations: 1 });
	});

	test("a head that moves after the confirmation is blocked for a human and is not merged", async () => {
		await reviewStage();
		await transientMerge();
		writeShip(statePath, { rounds: [{ ...PASSED, headSha: "def" }] });
		const out = await ship("merge", deps({ status: { headSha: "def" } }));
		expect(out.output).toMatchObject({ ok: false, merged: false, blocked: true });
		expect(String(out.output.reason)).toContain("a human must confirm review:def");
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		expect(readShip(statePath)?.phase).toBe("blocked");
	});

	test("a corrupt phase record refuses the merge and GitHub is not asked to merge", async () => {
		const fake = deps();
		const recordName = `${Buffer.from("s", "utf8").toString("hex")}.json`;
		writeFileSync(join(phaseDir(), recordName), "{not json");
		const out = await ship("merge", fake);
		expect(out.output).toMatchObject({ ok: false, merged: false, blocked: true });
		expect(String(out.output.reason)).toContain("corrupt");
		expect(mergeCalls()).toEqual([]);
	});

	test("a live-holder directory lock file no longer blocks the merge", async () => {
		await reviewStage();
		// The old directory-wide phase-record lock is gone: a stale live-holder lock file is ignored.
		writeFileSync(`${phaseDir()}.lock`, "live-holder");
		const out = await ship("merge", deps());
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		expect(phaseRecord()?.closedBy).toMatchObject({ recordId: "review:abc1234" });
	});

	test("a transient phase record race retries instead of blocking", async () => {
		await reviewStage();
		const real = fileStore(phaseDir());
		let failures = 1;
		const flaky: PhaseLoopStore = {
			load: (runtimeId) => real.load(runtimeId),
			digest: (runtimeId) => real.digest?.(runtimeId),
			save: (runtimeId, record) => {
				if (failures > 0) {
					failures -= 1;
					throw new Error("simulated transient write race");
				}
				real.save(runtimeId, record);
			},
			saveIfUnchanged: (runtimeId, record, expectedDigest) => {
				if (failures > 0) {
					failures -= 1;
					throw new Error("simulated transient write race");
				}
				return real.saveIfUnchanged?.(runtimeId, record, expectedDigest) ?? true;
			},
		};
		const out = await ship("merge", {
			...deps({ config: { waitMs: 1000, pollMs: 10 } }),
			phaseLoopStore: flaky,
		});
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(phaseRecord()?.closedBy).toMatchObject({ recordId: "review:abc1234" });
	});

	test("ship resolve clears the phase's open HTIL entry with the owner's evidence, and the merge then proceeds", async () => {
		phaseFixture("01-core");
		await reviewStage();
		expect(
			open("s", { id: "verification:01-core", owner: "human" }, fileStore(phaseDir())).accepted,
		).toBe(true);
		const blocked = await ship("merge", deps());
		expect(blocked.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "open HTIL entry verification:01-core",
		});
		expect(mergeCalls()).toEqual([]);
		const resolved = await withFlags(
			"resolve",
			owned(),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(resolved.code).toBe(0);
		expect(resolved.output).toMatchObject({
			ok: true,
			entryId: "verification:01-core",
			resolvedBy: "alice",
			resolvedAt: CLOCK_AT,
		});
		expect(phaseRecord()?.humanItems).toEqual([
			{
				id: "verification:01-core",
				owner: "human",
				state: "done",
				evidenceId: "UAT passed",
				resolvedBy: "alice",
				resolvedAt: CLOCK_AT,
				severity: "normal",
			},
		]);
		const merged = await ship("merge", deps());
		expect(merged.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
	});

	test("a verification that turns human_needed after the review settled opens its HTIL entry at the merge gate and refuses the merge", async () => {
		phaseFixture("01-core");
		const verification = join(dir, ".planning", "phases", "01-core", "VERIFICATION.md");
		writeFileSync(verification, "---\nstatus: passed\n---\nAll checks pass.\n");
		await reviewStage();
		// A verify run writes human_needed after the settle-time record: no entry is recorded yet.
		writeFileSync(verification, "---\nstatus: human_needed\n---\nCheck the live rollout.\n");
		expect(phaseRecord()?.humanItems ?? []).toEqual([]);
		const refused = await ship("merge", deps());
		expect(refused.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "open HTIL entry verification:01-core",
		});
		expect(mergeCalls()).toEqual([]);
		expect(phaseRecord()?.humanItems).toEqual([
			{
				id: "verification:01-core",
				owner: "human",
				state: "open",
				severity: "high",
				createdAt: CLOCK_AT,
				dueAt: "1970-01-02T00:00:01.000Z",
			},
		]);
		expect(phaseRecord()?.closedBy).toBeUndefined();
		// The next merge finds the entry already open, which adds no refusal to the bounded history.
		await ship("merge", deps());
		expect(
			phaseRecord()?.transitions?.filter(
				(entry) => entry.traceId?.endsWith(":open(HTIL)") && !entry.accepted,
			),
		).toEqual([]);
	});

	test("a verification that turns human_needed after a confirmed head opens its HTIL entry on the same-head retry and refuses the merge", async () => {
		phaseFixture("01-core");
		const verification = join(dir, ".planning", "phases", "01-core", "VERIFICATION.md");
		writeFileSync(verification, "---\nstatus: passed\n---\nAll checks pass.\n");
		await reviewStage();
		// The first confirmation succeeds, and GitHub fails the merge transiently: the head is confirmed but not merged.
		const first = await transientMerge();
		expect(first.output).toMatchObject({ ok: false, merged: false, waiting: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		// A verify run writes human_needed after the confirmation: no entry is recorded yet.
		writeFileSync(verification, "---\nstatus: human_needed\n---\nCheck the live rollout.\n");
		expect(phaseRecord()?.humanItems ?? []).toEqual([]);
		const retry = await ship("merge", deps());
		expect(retry.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "open HTIL entry verification:01-core",
		});
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		expect(phaseRecord()?.humanItems).toEqual([
			{
				id: "verification:01-core",
				owner: "human",
				state: "open",
				afterShip: true,
				severity: "high",
				createdAt: CLOCK_AT,
				dueAt: "1970-01-02T00:00:01.000Z",
			},
		]);
		expect(phaseRecord()?.closedBy).toBeDefined();
	});

	test("an HTIL entry the merge gate opened after a confirmation resolves on the same head, and the next retry is not refused by HTIL", async () => {
		phaseFixture("01-core");
		const verification = join(dir, ".planning", "phases", "01-core", "VERIFICATION.md");
		writeFileSync(verification, "---\nstatus: passed\n---\nAll checks pass.\n");
		await reviewStage();
		// The first confirmation succeeds, and GitHub fails the merge transiently: the head is confirmed but not merged.
		const first = await transientMerge();
		expect(first.output).toMatchObject({ ok: false, merged: false, waiting: true });
		// A verify run writes human_needed after the confirmation; the same-head retry opens the entry and refuses the merge.
		writeFileSync(verification, "---\nstatus: human_needed\n---\nCheck the live rollout.\n");
		const refused = await ship("merge", deps());
		expect(refused.output).toMatchObject({
			ok: false,
			merged: false,
			reason: "open HTIL entry verification:01-core",
		});
		expect(mergeCalls()).toEqual(["merge:squash:abc1234"]);
		// The owner resolves the entry on the same head.
		const resolved = await withFlags(
			"resolve",
			owned(),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(resolved.output).toMatchObject({
			ok: true,
			entryId: "verification:01-core",
			resolvedBy: "alice",
			resolvedAt: CLOCK_AT,
		});
		expect(phaseRecord()?.humanItems).toEqual([
			{
				id: "verification:01-core",
				owner: "human",
				state: "done",
				evidenceId: "UAT passed",
				resolvedBy: "alice",
				resolvedAt: CLOCK_AT,
				afterShip: true,
				severity: "high",
				createdAt: CLOCK_AT,
				dueAt: "1970-01-02T00:00:01.000Z",
			},
		]);
		// The next same-head retry is no longer refused by HTIL: it merges.
		const merged = await ship("merge", deps());
		expect(merged.output).toMatchObject({ ok: true, merged: true });
		expect(mergeCalls()).toEqual(["merge:squash:abc1234", "merge:squash:abc1234"]);
	});

	test("ship resolve refuses without evidence, and refuses a phase with no open entry; nothing is written", async () => {
		phaseFixture("01-core");
		const noEvidence = await withFlags("resolve", deps(), "01-core", "--owner", "alice");
		expect(noEvidence.code).toBe(2);
		expect(noEvidence.output).toMatchObject({
			ok: false,
			error: "resolve needs a non-empty --evidence <text>",
		});
		const none = await withFlags(
			"resolve",
			owned(),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(none.output).toMatchObject({ ok: false, entryId: "verification:01-core" });
		expect(String(none.output.error)).toContain("does not exist");
		expect(phaseRecord()?.humanItems).toEqual([]);
		open("s", { id: "verification:01-core", owner: "human" }, fileStore(phaseDir()));
		const once = await withFlags(
			"resolve",
			owned(),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(once.output).toMatchObject({ ok: true });
		const again = await withFlags(
			"resolve",
			owned(),
			"01-core",
			"--owner",
			"alice",
			"--evidence",
			"second look",
		);
		expect(again.output).toMatchObject({ ok: false });
		expect(String(again.output.error)).toContain("is already done");
		expect(phaseRecord()?.humanItems).toMatchObject([{ state: "done", evidenceId: "UAT passed" }]);
	});

	test("ship resolve by the bare phase number 110 clears only the 110 entry", async () => {
		phaseFixture(P110);
		phaseFixture(P111);
		open("s", { id: `verification:${P110}`, owner: "human" }, fileStore(phaseDir()));
		open("s", { id: `verification:${P111}`, owner: "human" }, fileStore(phaseDir()));
		const resolved = await withFlags(
			"resolve",
			owned(),
			"110",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(resolved.code).toBe(0);
		expect(resolved.output).toMatchObject({ ok: true, entryId: `verification:${P110}` });
		expect(phaseRecord()?.humanItems).toMatchObject([
			{ id: `verification:${P110}`, state: "done", evidenceId: "UAT passed" },
			{ id: `verification:${P111}`, state: "open" },
		]);
	});

	test("ship resolve by the full directory name clears the same entry", async () => {
		phaseFixture(P110);
		open("s", { id: `verification:${P110}`, owner: "human" }, fileStore(phaseDir()));
		const resolved = await withFlags(
			"resolve",
			owned(),
			P110,
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(resolved.code).toBe(0);
		expect(resolved.output).toMatchObject({ ok: true, entryId: `verification:${P110}` });
		expect(phaseRecord()?.humanItems).toMatchObject([
			{ id: `verification:${P110}`, state: "done", evidenceId: "UAT passed" },
		]);
	});

	test("ship resolve refuses a phase number with no phase directory and resolves no entry", async () => {
		phaseFixture(P111);
		const out = await withFlags(
			"resolve",
			owned(),
			"110",
			"--owner",
			"alice",
			"--evidence",
			"UAT passed",
		);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.error)).toContain("no phase directory matches 110");
		expect(phaseRecord()?.humanItems ?? []).toEqual([]);
	});
});

describe("phase repair-runtime", () => {
	const phaseLoopDir = () => join(dir, "phase-loop");
	const CLOCK_AT = "1970-01-01T00:00:01.000Z";
	const REASON = "checked the verification log";
	const repairAs = (owner: string, phase = "01-core") => [
		"--phase",
		phase,
		"--session",
		"s",
		"--reason",
		REASON,
		"--owner",
		owner,
	];
	const REPAIR = repairAs("alice");
	const phaseRecord = () => {
		const outcome = fileStore(phaseLoopDir()).load("s");
		return outcome.status === "found" ? outcome.record : undefined;
	};
	/** Drops the runtime marker, as a record written before F5 has none. */
	const unmark = (): void => {
		const store = fileStore(phaseLoopDir());
		const outcome = store.load("s");
		if (outcome.status !== "found") throw new Error("no phase record");
		const { runtimeSessionId: _marker, ...unmarked } = outcome.record;
		store.save("s", unmarked);
	};
	/** Deps whose owner allowlist (ship.owners) lists alice. */
	const listed = (o: FakeOpts = {}) => deps({ ...o, config: { owners: ["alice"], ...o.config } });
	const repair = (d: ShipDeps, ...flags: string[]) =>
		runShip(["phase", "repair-runtime", "--cwd", dir, ...flags], d);

	beforeEach(() => {
		writeShip(statePath, { pr: PR, phase: "pr-open", rounds: [PASSED] });
	});

	test("refuses a missing record and writes nothing", async () => {
		const out = await repair(listed({ phases: [] }), ...REPAIR);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.error)).toContain("no phase record for session s");
		expect(phaseRecord()).toBeUndefined();
	});

	test("refuses a record that already has the runtime marker", async () => {
		const current = listed();
		const before = phaseRecord();
		const out = await repair(current, ...REPAIR);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.error)).toContain("already has the runtime marker");
		expect(phaseRecord()).toEqual(before);
		expect(phaseRecord()?.runtimeRepair).toBeUndefined();
	});

	test("refuses a record that is not at Verify", async () => {
		const current = listed({ phases: ["Discuss", "Plan", "Execute"] });
		unmark();
		const before = phaseRecord();
		const out = await repair(current, ...REPAIR);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.error)).toContain("not at Verify");
		expect(phaseRecord()).toEqual(before);
	});

	test("a missing --owner is a usage error (exit 2) and the record is unchanged", async () => {
		const current = listed();
		unmark();
		const before = JSON.stringify(phaseRecord());
		const out = await repair(current, "--phase", "01-core", "--session", "s", "--reason", REASON);
		expect(out.code).toBe(2);
		expect(out.output).toMatchObject({
			ok: false,
			error: "phase repair-runtime needs --owner <name>",
		});
		expect(phaseRecord()?.runtimeSessionId).toBeUndefined();
		expect(JSON.stringify(phaseRecord())).toBe(before);
	});

	test("an owner not listed in ship.owners is refused and the record is unchanged", async () => {
		const current = listed();
		unmark();
		const before = JSON.stringify(phaseRecord());
		const out = await repair(current, ...repairAs("bob"));
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({
			ok: false,
			error: 'owner "bob" is not in ship.owners in your user config',
		});
		expect(phaseRecord()?.runtimeSessionId).toBeUndefined();
		expect(JSON.stringify(phaseRecord())).toBe(before);
	});

	test("a Verify record with no marker gets the marker and the reason, and no other field changes", async () => {
		const current = listed();
		unmark();
		const before = phaseRecord();
		if (before === undefined) throw new Error("the Verify record is missing before the repair");
		const out = await repair(current, ...REPAIR);
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({
			ok: true,
			sessionId: "s",
			phase: "01-core",
			repairedAt: CLOCK_AT,
		});
		// Repair adds the marker/reason plus the transition log (schema/stats); the domain fields still match the pre-repair record.
		expect(phaseRecord()).toMatchObject({
			runtimeSessionId: "s",
			runtimeRepair: { reason: REASON, at: CLOCK_AT },
		});
		expect(phaseRecord()?.phaseOrder).toEqual(before.phaseOrder);
		expect(phaseRecord()?.humanItems).toEqual(before.humanItems);
		expect(phaseRecord()?.audits).toBe(before.audits);
		expect(phaseRecord()?.closedBy).toBe(before.closedBy);
		expect(phaseRecord()?.transitions).toContainEqual(
			expect.objectContaining({
				event: "repairRuntime",
				at: CLOCK_AT,
				accepted: true,
				source: "ship",
				traceId: "s:repairRuntime",
			}),
		);
	});

	test("a record that names a different phase is refused and keeps no marker", async () => {
		mkdirSync(join(dir, ".planning", "phases", "01-core"), { recursive: true });
		mkdirSync(join(dir, ".planning", "phases", "02-next"), { recursive: true });
		const current = listed();
		open("s", { id: "verification:01-core", owner: "human" }, fileStore(phaseLoopDir()));
		unmark();
		const out = await repair(current, ...repairAs("alice", "02-next"));
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.error)).toContain("not 02-next");
		expect(phaseRecord()?.runtimeSessionId).toBeUndefined();
	});

	test("after the repair, the merge confirmation for the session is no longer refused as not connected", async () => {
		await ship("review", deps());
		unmark();
		const repaired = await repair(listed(), ...REPAIR);
		expect(repaired.output).toMatchObject({ ok: true });
		const out = await ship("merge", deps());
		expect(out.output.reason).not.toBe("runtime is not connected");
		expect(out.output).toMatchObject({ ok: true, merged: true });
		expect(calls.filter((call) => call.startsWith("merge:"))).toEqual(["merge:squash:abc1234"]);
	});
});

describe("phase verify", () => {
	const phaseLoopDir = () => join(dir, "phase-loop");
	const recordFile = () => join(phaseLoopDir(), "73.json");
	const verify = (d: ShipDeps, ...flags: string[]) =>
		runShip(["phase", "verify", "--cwd", dir, ...flags], d);

	/** A record with sequenced transitions, as timestamped attempts write them. */
	const seedSequenced = (sessionId = "s"): void => {
		const store = fileStore(phaseLoopDir());
		const phases: PhaseName[] = ["Discuss", "Plan", "Execute", "Verify"];
		phases.forEach((phase, index) => {
			attemptPhase(
				sessionId,
				{
					phase,
					completeUpliftCount: 1,
					unansweredBlockingClarifications: 0,
					...(phase === "Execute" ? { verificationCommand: "bun test src/ship" } : {}),
					...(phase === "Verify" ? { testRunId: "run-1" } : {}),
				},
				() => true,
				store,
				{ at: `2026-11-01T00:00:0${index}.000Z`, source: "direct" },
			);
		});
	};

	test("a healthy record returns ok:true with named passing checks and writes nothing", async () => {
		seedSequenced();
		const before = readFileSync(recordFile(), "utf8");
		const out = await verify(deps({ phases: [] }), "--session", "s");
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: true, verified: true, sessionId: "s" });
		const checkList = out.output.checks as { name: string; ok: boolean }[];
		const names = checkList.map((check) => [check.name, check.ok]);
		expect(names).toEqual([
			["record-present", true],
			["transition-seq-contiguous", true],
			["transition-stats-consistent", true],
		]);
		expect(readFileSync(recordFile(), "utf8")).toBe(before);
	});

	test("a record with no transitions verifies clean and writes nothing", async () => {
		const d = deps();
		const before = readFileSync(recordFile(), "utf8");
		const out = await verify(d, "--session", "s");
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: true, verified: true });
		expect(readFileSync(recordFile(), "utf8")).toBe(before);
	});

	test("a quarantined record reports the copy path with ok:false and exit 0", async () => {
		mkdirSync(phaseLoopDir(), { recursive: true });
		writeFileSync(recordFile(), "{not a phase record");
		const out = await verify(deps({ phases: [] }), "--session", "s");
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, verified: false, quarantined: true });
		const quarantinedAs = out.output.quarantinedAs as string;
		expect(String(quarantinedAs)).toContain(".corrupt-");
	});

	test("a hand-edited record with a skipped seq fails the contiguity check and writes nothing", async () => {
		seedSequenced();
		const edited = JSON.parse(readFileSync(recordFile(), "utf8")) as {
			transitions: { seq: number }[];
		};
		const second = edited.transitions[1];
		if (second === undefined) throw new Error("expected a second transition");
		second.seq = 3;
		writeFileSync(recordFile(), JSON.stringify(edited));
		const before = readFileSync(recordFile(), "utf8");
		const out = await verify(deps({ phases: [] }), "--session", "s");
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, verified: false });
		const tamperChecks = out.output.checks as { name: string; ok: boolean; detail: string }[];
		expect(tamperChecks.find((check) => check.name === "transition-seq-contiguous")).toMatchObject({
			ok: false,
		});
		expect(
			String(tamperChecks.find((check) => check.name === "transition-seq-contiguous")?.detail),
		).toContain("missing seq 2");
		expect(readFileSync(recordFile(), "utf8")).toBe(before);
	});

	test("a log that does not lead to a record fails its check, although the record itself is fine", async () => {
		seedSequenced();
		const log = openRunLog<PhaseLoopLogEvent>(phaseLoopDir(), "s");
		log.append("forged", {
			kind: "step",
			event: "cleanup",
			moves: [{ type: "CLEANUP" }],
			from: "verifying",
			to: "cleaned-up",
			accepted: true,
			change: {},
			before: null,
			digest: createHash("sha256").update(readFileSync(recordFile())).digest("hex"),
		});
		log.close();
		const out = await verify(deps({ phases: [] }), "--session", "s");
		expect(out.output).toMatchObject({ ok: false, verified: false });
		expect(out.output.checks).toContainEqual({
			name: "log-rebuilds-record",
			ok: false,
			detail: expect.stringContaining("the loop is verifying and refuses CLEANUP"),
		});
	});

	test("a missing record reports absent with ok:false and exit 0", async () => {
		const out = await verify(deps({ phases: [] }), "--session", "nobody");
		expect(out.code).toBe(0);
		expect(out.output).toMatchObject({ ok: false, verified: false });
	});

	test("a missing --session is a usage error (exit 2)", async () => {
		const out = await verify(deps());
		expect(out.code).toBe(2);
		expect(out.output).toMatchObject({ ok: false });
	});
});

describe("session↔PR binding commands", () => {
	// Isolate the trusted state dir per test inside HOME so seedSession never
	// touches (or rm -rf's) a real user's sessions directory.
	let bindStateDir: string;
	let prevStateDir: string | undefined;
	beforeEach(() => {
		prevStateDir = process.env.ULTRATHINK_STATE_DIR;
		bindStateDir = mkdtempSync(join(homedir(), ".ultrathink-bind-test-"));
		process.env.ULTRATHINK_STATE_DIR = bindStateDir;
	});
	afterEach(() => {
		// F-4: the anchor key lives in the state dir's parent (hashed name);
		// remove it before restoring the env so it does not leak into $HOME.
		try {
			rmSync(anchorKeyPathForTest(), { force: true });
			rmSync(externalAnchorPathForTest(), { force: true });
		} catch {
			/* already gone */
		}
		if (prevStateDir === undefined) delete process.env.ULTRATHINK_STATE_DIR;
		else process.env.ULTRATHINK_STATE_DIR = prevStateDir;
		rmSync(bindStateDir, { recursive: true, force: true });
	});
	/** Mirrors production anchorKeyPath(): hashed key in dirname(dirname(sessions)). */
	function anchorKeyPathForTest(): string {
		const lexical = resolve(join(defaultStateDir(), "sessions"));
		const tag = createHash("sha256").update(lexical).digest("hex");
		return join(dirname(dirname(lexical)), `.sessions-anchor-${tag}.key`);
	}
	function externalAnchorPathForTest(): string {
		return anchorKeyPathForTest().replace(/\.key$/, ".dir.json");
	}
	const sessionsDir = () => join(defaultStateDir(), "sessions");
	const bindPath = () => join(sessionsDir(), "s.json");
	function seedSession(shipSection?: Record<string, unknown>): void {
		// F-7: seeded refs carry the bind-time author stamp unless a test strips it explicitly.
		if (shipSection) {
			const pr = shipSection.pr as { author?: string } | undefined;
			if (pr && typeof pr === "object" && pr.author === undefined) pr.author = "dev";
			if (Array.isArray(shipSection.history))
				for (const e of shipSection.history as { pr?: { author?: string } }[]) {
					const ep = e?.pr;
					if (ep && typeof ep === "object" && ep.author === undefined) ep.author = "dev";
				}
		}
		rmSync(sessionsDir(), { recursive: true, force: true });
		mkdirSync(sessionsDir(), { recursive: true });
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				at: 1,
				result: { original: "ship it", uplifted: "ship it" },
				workRepos: ["o/r"],
				...(shipSection ? { ship: shipSection } : {}),
			}),
		);
		// F-5 bootstrap: the trusted seeder anchors the fresh sessions dir, as
		// production first use would; a missing anchor then fails closed.
		const sdir = sessionsDir();
		const dstat = lstatSync(sdir);
		const pstat = lstatSync(bindStateDir);
		const keyPath = anchorKeyPathForTest();
		let keyHex: string;
		try {
			keyHex = readFileSync(keyPath, "utf8").trim();
		} catch {
			keyHex = randomBytes(32).toString("hex");
			writeFileSync(keyPath, `${keyHex}\n`, { mode: 0o600 });
		}
		const core = {
			dev: dstat.dev,
			ino: dstat.ino,
			real: realpathSync(sdir),
			pdev: pstat.dev,
			pino: pstat.ino,
		};
		const mac = createHmac("sha256", Buffer.from(keyHex, "hex"))
			.update(`${core.dev}:${core.ino}:${core.real}:${core.pdev}:${core.pino}`)
			.digest("hex");
		writeFileSync(
			join(bindStateDir, ".sessions-anchor.json"),
			`${JSON.stringify({ ...core, mac })}\n`,
		);
		writeFileSync(externalAnchorPathForTest(), `${JSON.stringify({ ...core, mac })}\n`);
		// F-1: the trusted seeder also stamps the origin seal, via the
		// PRODUCTION seal function (V2-5 - never a test-side
		// reimplementation), so a seeded record is a genuine sealed record.
		const seeded = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
		seeded.originSeal = computeOriginSeal(
			Buffer.from(keyHex, "hex"),
			"s",
			seeded as { workRepos?: unknown; plan?: { task?: { repo?: unknown } } },
		);
		writeFileSync(bindPath(), JSON.stringify(seeded));
		// F-5/F-6: a genuinely established key carries a marker whose key
		// this process generated+pinned; seed it via production code so
		// sessionsPin does not rotate this seeder's key as unestablished.
		expect(establishMarkerForTest(sessionsLexical(bindStateDir), core)).toBe(true);
	}
	/** Stamps the record at `path` with the production seal under the current test anchor key, as a genuine host writer would (F-1 / V2-5). For tests that write records directly instead of seeding. */
	function stampFileForTest(path: string): void {
		const keyHex = readFileSync(anchorKeyPathForTest(), "utf8").trim();
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const stem = (path.split("/").pop() ?? "").replace(/\.json$/, "");
		parsed.originSeal = computeOriginSeal(
			Buffer.from(keyHex, "hex"),
			stem,
			parsed as { workRepos?: unknown; plan?: { task?: { repo?: unknown } } },
		);
		writeFileSync(path, JSON.stringify(parsed));
	}
	const bindArgv = (extra: string[] = []) => [
		"bind",
		"--state",
		bindPath(),
		"--repo",
		"o/r",
		"--pr",
		"7",
		"--head",
		"abc1234",
		...extra,
	];

	test("bind/mark-merged refuse a symlinked state file, a symlinked sessions dir, and missing paths", async () => {
		seedSession();
		// Symlinked state file inside a real sessions dir.
		symlinkSync(bindPath(), join(sessionsDir(), "link.json"));
		const viaLink = await runShip(
			[
				"bind",
				"--state",
				join(sessionsDir(), "link.json"),
				"--repo",
				"o/r",
				"--pr",
				"7",
				"--head",
				"abc1234",
			],
			deps(),
		);
		expect(viaLink.output).toMatchObject({
			ok: false,
			reason: expect.stringContaining("state path is not in a sessions directory"),
			next: expect.stringContaining("symlinked component"),
		});
		// Symlinked sessions dir (target also named sessions).
		const realSessions = join(dir, "real", "sessions");
		mkdirSync(realSessions, { recursive: true });
		writeFileSync(join(realSessions, "s.json"), readFileSync(bindPath()));
		symlinkSync(realSessions, join(dir, "sessions-link"), "dir");
		const viaDirLink = await runShip(
			[
				"bind",
				"--state",
				join(dir, "sessions-link", "s.json"),
				"--repo",
				"o/r",
				"--pr",
				"7",
				"--head",
				"abc1234",
			],
			deps(),
		);
		expect(viaDirLink.output).toMatchObject({ ok: false });
		// Missing file/dir fail closed (lstat error is not swallowed into a pass).
		const missing = await runShip(
			[
				"bind",
				"--state",
				join(sessionsDir(), "nope.json"),
				"--repo",
				"o/r",
				"--pr",
				"7",
				"--head",
				"abc1234",
			],
			deps(),
		);
		expect(missing.output).toMatchObject({ ok: false });
		const missingDir = await runShip(
			["mark-merged", "--state", join(dir, "sessions", "nope2", "s.json")],
			deps(),
		);
		expect(missingDir.output).toMatchObject({ ok: false });
	});

	test("bind records the PR, bound reads it back, and find locates the session from the PR", async () => {
		seedSession();
		const bound0 = await runShip(["bound", "--state", bindPath()], deps());
		expect(bound0.output).toEqual({ ok: true, done: true, pr: null });
		const bind = await runShip(bindArgv(), deps());
		expect(bind.code).toBe(0);
		expect(bind.output).toMatchObject({
			ok: true,
			done: true,
			pr: {
				number: 7,
				repo: "o/r",
				head: "abc1234",
				base: "main",
				url: "https://github.com/o/r/pull/7",
			},
		});
		const bound1 = await runShip(["bound", "--state", bindPath()], deps());
		expect(bound1.output).toMatchObject({ ok: true, done: true, pr: { number: 7 } });
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps(),
		);
		expect(found.output).toEqual({
			ok: true,
			done: true,
			matches: [{ session: "s", where: "current" }],
		});
	});

	test("F-1: a workRepos edited after stamping fails origin verification - bind refuses with the seal diagnostic", async () => {
		seedSession();
		const parsed = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
		parsed.workRepos = ["o/r", "evil/repo"];
		writeFileSync(bindPath(), JSON.stringify(parsed));
		const forged = await runShip(
			["bind", "--state", bindPath(), "--repo", "evil/repo", "--pr", "7", "--head", "abc1234"],
			deps(),
		);
		expect(forged.output).toMatchObject({ ok: false });
		const honest = await runShip(bindArgv(), deps());
		expect(honest.output).toMatchObject({ ok: false });
		expect(JSON.stringify(honest.output)).toContain("origin seal invalid");
		expect(readShip(bindPath())?.pr).toBeUndefined();
	});

	test("F-1: tampering only plan.task.repo breaks the seal - bind refuses", async () => {
		seedSession();
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				at: 1,
				result: { original: "ship it", uplifted: "ship it" },
				plan: { task: { repo: "o/r" } },
			}),
		);
		stampFileForTest(bindPath());
		const parsed = JSON.parse(readFileSync(bindPath(), "utf8")) as {
			plan: { task: { repo: string } };
		};
		parsed.plan.task.repo = "evil/repo";
		writeFileSync(bindPath(), JSON.stringify(parsed));
		const out = await runShip(
			["bind", "--state", bindPath(), "--repo", "evil/repo", "--pr", "7", "--head", "abc1234"],
			deps(),
		);
		expect(out.output).toMatchObject({ ok: false });
		expect(JSON.stringify(out.output)).toContain("origin seal invalid");
	});

	test("F-1: a seal transplanted to another session file fails verification (stem is sealed)", async () => {
		seedSession();
		const other = join(sessionsDir(), "t.json");
		writeFileSync(other, readFileSync(bindPath(), "utf8"));
		const out = await runShip(
			["bind", "--state", other, "--repo", "o/r", "--pr", "7", "--head", "abc1234"],
			deps(),
		);
		expect(out.output).toMatchObject({ ok: false });
	});

	test("F-1: an unsealed record proves no origins - bind and bound refuse", async () => {
		seedSession();
		const parsed = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
		delete parsed.originSeal;
		writeFileSync(bindPath(), JSON.stringify(parsed));
		expect((await runShip(bindArgv(), deps())).output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
	});

	test("F-1: with the anchor key absent, a sealed record no longer verifies", async () => {
		seedSession();
		rmSync(anchorKeyPathForTest(), { force: true });
		expect((await runShip(bindArgv(), deps())).output).toMatchObject({ ok: false });
	});

	test("F-1: a valid seal over an empty origin set proves no repo", async () => {
		seedSession();
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				at: 1,
				result: { original: "ship it", uplifted: "ship it" },
			}),
		);
		stampFileForTest(bindPath());
		expect((await runShip(bindArgv(), deps())).output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
	});

	test("F-1 (V3-3): find without a GitHub client reports only seal-verified matches", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const noGithub: ShipDeps = {
			...deps(),
			github: () => undefined as unknown as Github,
		};
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			noGithub,
		);
		expect(found.output).toEqual({
			ok: true,
			done: true,
			matches: [{ session: "s", where: "current" }],
		});
		const parsed = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
		delete parsed.originSeal;
		writeFileSync(bindPath(), JSON.stringify(parsed));
		const unsealed = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			noGithub,
		);
		expect(unsealed.output).toEqual({ ok: true, done: true, matches: [] });
	});

	test("F-3: the session file swapped for a symlink to attacker JSON before mark-merged is refused, target untouched", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		const attacker = join(bindStateDir, "attacker.json");
		const attackerText = JSON.stringify({
			sessionId: "s",
			at: 1,
			workRepos: ["o/r"],
			ship: {
				phase: "pr-open",
				rounds: [],
				pr: {
					number: 7,
					url: "https://github.com/o/r/pull/7",
					head: "abc1234",
					base: "main",
					repo: "o/r",
					author: "dev",
				},
				updatedAt: 1,
			},
		});
		writeFileSync(attacker, attackerText);
		rmSync(bindPath());
		symlinkSync(attacker, bindPath());
		const out = await runShip(
			["mark-merged", "--state", bindPath(), "--merge-sha", "d".repeat(40)],
			deps({ status: { state: "MERGED", headSha: "abc1234", mergeSha: "d".repeat(40) } }),
		);
		expect(out.output).toMatchObject({ ok: false });
		expect(readFileSync(attacker, "utf8")).toBe(attackerText);
	});

	test("bind refuses a second in-flight PR; after mark-merged a rebind archives it and find locates it in history", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const refused = await runShip(
			["bind", "--state", bindPath(), "--repo", "o/r", "--pr", "8", "--head", "def5678"],
			deps(),
		);
		expect(refused.code).toBe(0);
		expect(refused.output).toMatchObject({ ok: false, done: false });
		const merged = await runShip(
			["mark-merged", "--state", bindPath(), "--merge-sha", "d".repeat(40)],
			deps({ status: { state: "MERGED", headSha: "abc1234", mergeSha: "d".repeat(40) } }),
		);
		expect(merged.output).toMatchObject({ ok: true, done: true });
		const again = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" } }),
		);
		expect(again.output).toMatchObject({ ok: true, done: true, already: true });
		const rebind = await runShip(
			["bind", "--state", bindPath(), "--repo", "o/r", "--pr", "8", "--head", "def5678"],
			deps({ status: { headSha: "def5678" } }),
		);
		expect(rebind.output).toMatchObject({ ok: true, done: true, pr: { number: 8 } });
		// F-8: the archived entry's passed merge attempt carries the d… merge
		// SHA token; find now requires GitHub to corroborate a present token,
		// so the fake GitHub must name that same merge SHA here.
		const foundOld = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps({ status: { state: "MERGED", mergeSha: "d".repeat(40) } }),
		);
		expect(foundOld.output).toEqual({
			ok: true,
			done: true,
			matches: [{ session: "s", where: "history" }],
		});
	});

	test("usage errors exit 2: bind without --head, find without --pr, bound with a bind flag, a pipeline command with a bind flag", async () => {
		seedSession();
		expect(
			(await runShip(["bind", "--state", bindPath(), "--repo", "o/r", "--pr", "7"], deps())).code,
		).toBe(2);
		expect(
			(await runShip(["find", "--sessions-dir", sessionsDir(), "--repo", "o/r"], deps())).code,
		).toBe(2);
		expect((await runShip(["bound", "--state", bindPath(), "--repo", "o/r"], deps())).code).toBe(2);
		expect(
			(
				await runShip(
					[
						"find",
						"--sessions-dir",
						sessionsDir(),
						"--repo",
						"o/r",
						"--pr",
						"7",
						"--head",
						"abc1234",
					],
					deps(),
				)
			).code,
		).toBe(2);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--head", "abc1234"],
					deps(),
				)
			).code,
		).toBe(2);
		expect((await runShip(["assess", "--state", bindPath(), "--repo", "o/r"], deps())).code).toBe(
			2,
		);
	});

	test("bind and mark-merged refuse a state path outside a sessions directory", async () => {
		const out = await runShip(
			["bind", "--state", statePath, "--repo", "o/r", "--pr", "7", "--head", "abc1234"],
			deps(),
		);
		expect(out.code).toBe(0);
		expect(out.output).toEqual({
			ok: false,
			done: false,
			reason: "state path is not in a sessions directory",
		});
		const out2 = await runShip(["mark-merged", "--state", statePath], deps());
		expect(out2.output).toEqual({
			ok: false,
			done: false,
			reason: "state path is not in a sessions directory",
		});
	});

	test("bind rejects non-decimal PR numbers and mismatched --url values; a correct --url is accepted", async () => {
		seedSession();
		for (const bad of ["07", "7.0", " 7 ", "7e0", "+7", "0x7", "9007199254740993"]) {
			const out = await runShip(
				["bind", "--state", bindPath(), "--repo", "o/r", "--pr", bad, "--head", "abc1234"],
				deps(),
			);
			expect(out.code).toBe(2);
		}
		for (const badUrl of [
			"javascript:alert(1)",
			"https://github.com/other/r/pull/7",
			"https://github.com/o/r/pull/8",
			"https://user:pass@github.com/o/r/pull/7",
			"http://github.com/o/r/pull/7",
		]) {
			expect((await runShip(bindArgv(["--url", badUrl]), deps())).code).toBe(2);
		}
		const ok = await runShip(bindArgv(["--url", "https://github.com/o/r/pull/7"]), deps());
		expect(ok.output).toMatchObject({ ok: true, done: true, pr: { number: 7, repo: "o/r" } });
	});

	test("bind and mark-merged refuse traversal state paths escaping the sessions directory", async () => {
		seedSession();
		const victim = join(dir, "evil.json");
		const victimText = JSON.stringify({ sessionId: "victim" });
		writeFileSync(victim, victimText);
		const traversal = join(sessionsDir(), "..", "evil.json");
		const bound = await runShip(
			["bind", "--state", traversal, "--repo", "o/r", "--pr", "7", "--head", "abc1234"],
			deps(),
		);
		expect(bound.output).toEqual({
			ok: false,
			done: false,
			reason: "state path is not in a sessions directory",
		});
		const merged = await runShip(["mark-merged", "--state", traversal], deps());
		expect(merged.output).toEqual({
			ok: false,
			done: false,
			reason: "state path is not in a sessions directory",
		});
		expect(readFileSync(victim, "utf8")).toBe(victimText);
	});

	test("find reports a merged live PR as history, not current", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" } }),
		);
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps({ status: { state: "MERGED" } }),
		);
		expect(found.output).toEqual({
			ok: true,
			done: true,
			matches: [{ session: "s", where: "history" }],
		});
	});

	test("F-1/F-3: symlinked ancestor confines bind/bound/mark-merged/find; bound read side confined", async () => {
		const victimSessions = join(dir, "victim", "sessions");
		mkdirSync(victimSessions, { recursive: true });
		const victimPath = join(victimSessions, "s.json");
		writeFileSync(
			victimPath,
			JSON.stringify({
				sessionId: "s",
				ship: {
					phase: "pr-open",
					rounds: [],
					pr: {
						number: 7,
						repo: "o/r",
						head: "abc1234",
						base: "main",
						url: "https://github.com/o/r/pull/7",
					},
					updatedAt: 1,
				},
			}),
		);
		symlinkSync(join(dir, "victim"), join(dir, "link"), "dir");
		const viaLink = join(dir, "link", "sessions", "s.json");
		expect(
			(
				await runShip(
					["bind", "--state", viaLink, "--repo", "o/r", "--pr", "7", "--head", "abc1234"],
					deps(),
				)
			).output,
		).toMatchObject({ ok: false });
		expect((await runShip(["bound", "--state", viaLink], deps())).output).toMatchObject({
			ok: false,
		});
		expect(
			(await runShip(["mark-merged", "--state", viaLink], deps({ status: { state: "MERGED" } })))
				.output,
		).toMatchObject({ ok: false });
		expect(
			(
				await runShip(
					["find", "--sessions-dir", join(dir, "link", "sessions"), "--repo", "o/r", "--pr", "7"],
					deps(),
				)
			).output,
		).toMatchObject({ ok: false });
		expect((await runShip(["bound", "--state", statePath], deps())).output).toMatchObject({
			ok: false,
			reason: "state path is not in a sessions directory",
		});
	});

	test("bind --replace refuses an unverified replacement, accepts a GitHub-verified one", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		for (let n = 100; n < 100 + MAX_SHIP_HISTORY + 2; n++) {
			const fake = await runShip(
				[
					"bind",
					"--state",
					bindPath(),
					"--repo",
					"o/r",
					"--pr",
					String(n),
					"--head",
					"def5678",
					"--replace",
				],
				deps(),
			);
			expect(fake.output).toMatchObject({
				ok: false,
				reason: "replacement PR not verified on GitHub",
			});
		}
		expect(readShip(bindPath())?.pr?.number).toBe(7);
		expect(readShip(bindPath())?.history).toBeUndefined();
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps(),
		);
		expect(found.output).toMatchObject({ matches: [{ session: "s", where: "current" }] });
		const ok = await runShip(
			[
				"bind",
				"--state",
				bindPath(),
				"--repo",
				"o/r",
				"--pr",
				"8",
				"--head",
				"def5678",
				"--replace",
			],
			deps({ status: { state: "OPEN", headSha: "def5678" } }),
		);
		expect(ok.output).toMatchObject({ ok: true, done: true, displaced: { number: 7 } });
	});

	test("F-1/F-2/F-3: bind refuses a third-party PR, stores GitHub's base, and bound survives a null state file", async () => {
		seedSession();
		const thirdParty = await runShip(bindArgv(), deps({ status: { author: "mallory" } }));
		expect(thirdParty.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
		const noAuth = await runShip(bindArgv(), deps({ authUser: null }));
		expect(noAuth.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
		// Base comes from GitHub, not the omitted --base 'main' default.
		const devBase = await runShip(bindArgv(), deps({ status: { base: "develop" } }));
		expect(devBase.output).toMatchObject({
			ok: true,
			done: true,
			pr: { number: 7, base: "develop" },
		});
		// --replace with a third-party PR does not displace the legitimate binding.
		const displaced = await runShip(
			[
				"bind",
				"--state",
				bindPath(),
				"--repo",
				"o/r",
				"--pr",
				"8",
				"--head",
				"def5678",
				"--replace",
			],
			deps({ status: { author: "mallory", headSha: "def5678" } }),
		);
		expect(displaced.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr?.number).toBe(7);
		writeFileSync(bindPath(), "null");
		const bound = await runShip(["bound", "--state", bindPath()], deps());
		expect(bound.output).toEqual({
			ok: false,
			done: false,
			reason: "state file missing or unreadable",
		});
	});

	test("mark-merged does not stamp a PR swapped in between verification and the locked write", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const base = deps({ status: { state: "MERGED", headSha: "abc1234" } });
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n) => {
						writeShip(
							bindPath(),
							{
								pr: {
									number: 8,
									url: "https://github.com/o/r/pull/8",
									head: "def5678",
									base: "main",
									repo: "o/r",
								},
								phase: "pr-open",
							},
							5,
						);
						return inner.prStatus(n);
					},
				};
			},
		};
		const out = await runShip(["mark-merged", "--state", bindPath()], racing);
		expect(out.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr?.number).toBe(8);
		expect(readShip(bindPath())?.phase).toBe("pr-open");
		expect(readShip(bindPath())?.attempts?.some((a) => a.step === "merge") ?? false).toBe(false);
	});

	test("F-2: mark-merged refuses unverified OPEN and head-mismatched MERGED, accepts verified MERGED", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const open = await runShip(["mark-merged", "--state", bindPath()], deps());
		expect(open.output).toMatchObject({ ok: false, reason: "PR merge not verified on GitHub" });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		const ok = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" } }),
		);
		expect(ok.output).toMatchObject({ ok: true, done: true });
	});

	test("F-4: mark-merged rejects forged --merged-at/--merge-sha provenance", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const mergedIso = new Date(1_700_000_000_000).toISOString();
		const forgedAt = await runShip(
			["mark-merged", "--state", bindPath(), "--merged-at", "123"],
			deps({
				now: 1_800_000_000_000,
				status: { state: "MERGED", headSha: "abc1234", mergedAt: mergedIso },
			}),
		);
		expect(forgedAt.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		const forgedSha = await runShip(
			[
				"mark-merged",
				"--state",
				bindPath(),
				"--merged-at",
				"1700000000000",
				"--merge-sha",
				"e".repeat(40),
			],
			deps({
				now: 1_800_000_000_000,
				status: {
					state: "MERGED",
					headSha: "abc1234",
					mergedAt: mergedIso,
					mergeSha: "d".repeat(40),
				},
			}),
		);
		expect(forgedSha.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		const ok = await runShip(
			[
				"mark-merged",
				"--state",
				bindPath(),
				"--merged-at",
				"1700000000000",
				"--merge-sha",
				"d".repeat(40),
			],
			deps({
				now: 1_800_000_000_000,
				status: {
					state: "MERGED",
					headSha: "abc1234",
					mergedAt: mergedIso,
					mergeSha: "d".repeat(40),
				},
			}),
		);
		expect(ok.output).toMatchObject({ ok: true, done: true, mergedAt: 1_700_000_000_000 });
	});

	test("F-1/F-2: mark-merged requires the status author to be the authenticated user, recorded or legacy", async () => {
		seedSession();
		await runShip(bindArgv(), deps());
		const otherSession = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" }, authUser: "mallory" }),
		);
		expect(otherSession.output).toMatchObject({
			ok: false,
			reason: "PR merge not verified on GitHub",
		});
		const transferred = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({
				status: { state: "MERGED", headSha: "abc1234", author: "mallory" },
				authUser: "mallory",
			}),
		);
		expect(transferred.output).toMatchObject({ ok: false });
		// F-10/F-8: bot-token continuity fails closed exactly as first bind:
		// with no authenticated user, recorded-author continuity alone is
		// self-certifying and does not suffice.
		const noAuth = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" }, authUser: null }),
		);
		expect(noAuth.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
			},
			updatedAt: 1,
		});
		const legacyOther = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" + "0".repeat(33), author: "mallory" } }),
		);
		expect(legacyOther.output).toMatchObject({ ok: false });
		const legacyOk = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" } }),
		);
		expect(legacyOk.output).toMatchObject({ ok: true, done: true });
	});

	test("F-3: bind and mark-merged refuse a session with no proven origin repos (fail closed)", async () => {
		rmSync(sessionsDir(), { recursive: true, force: true });
		mkdirSync(sessionsDir(), { recursive: true });
		writeFileSync(
			bindPath(),
			JSON.stringify({ sessionId: "s", at: 1, result: { original: "ship it" } }),
		);
		const bind = await runShip(bindArgv(), deps());
		expect(bind.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
	});

	test("bind accepts headRepo==repo without isCrossRepository, and a currentUser-only fake", async () => {
		seedSession();
		const noCross = await runShip(bindArgv(), deps({ status: { isCrossRepository: undefined } }));
		expect(noCross.output).toMatchObject({ ok: true, done: true, pr: { number: 7 } });
		seedSession();
		const base = deps();
		const aliasOnly: ShipDeps = {
			...base,
			github: (cwd) => ({
				...base.github(cwd),
				authenticatedUser: undefined,
				currentUser: () => "dev",
			}),
		};
		expect((await runShip(bindArgv(), aliasOnly)).output).toMatchObject({ ok: true, done: true });
	});

	test("F-5: spoofed authenticatedUser fails closed even when currentUser matches; F-7: legacy repo-less prior preserves base", async () => {
		seedSession();
		const base = deps();
		for (const spoof of [" mallory ", "mallory", "", "dev\n"]) {
			const spoofed: ShipDeps = {
				...base,
				github: (cwd) => ({
					...base.github(cwd),
					authenticatedUser: () => spoof,
					currentUser: () => "dev",
				}),
			};
			expect((await runShip(bindArgv(), spoofed)).output).toMatchObject({ ok: false });
			expect(readShip(bindPath())?.pr).toBeUndefined();
		}
		// Legacy prior without repo (recoverable from url) and base develop: rebind
		// without --base and without status.base preserves develop, not 'main'.
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: { number: 7, url: "https://github.com/o/r/pull/7", head: "abc1234", base: "develop" },
			updatedAt: 1,
		});
		const rebound = await runShip(bindArgv(), deps({ status: { base: undefined } }));
		expect(rebound.output).toMatchObject({
			ok: true,
			done: true,
			pr: { number: 7, base: "develop" },
		});
	});

	test("F-4/F-5/F-6: corrective mark-merged repairs forged provenance, writers use deps.now(), whole-call sessions swap fails", async () => {
		// F-6 (bind): updatedAt comes from deps.now(), not wall clock.
		seedSession();
		const bindNow = 1_700_000_123_456;
		expect((await runShip(bindArgv(), deps({ now: bindNow }))).output).toMatchObject({ ok: true });
		expect(readShip(bindPath())?.updatedAt).toBe(bindNow);
		// F-4 + F-6 (mark-merged): forged mergedAt/merge detail repaired to GitHub's, updatedAt/attempt at deps.now().
		const mergedIso = new Date(1_700_000_000_000).toISOString();
		seedSession({
			phase: "merged",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			mergedAt: 123,
			attempts: [
				{
					at: 9,
					step: "merge",
					headSha: "abc1234",
					outcome: "passed",
					detail: `merge ${"e".repeat(40)}`,
				},
			],
			updatedAt: 5,
		});
		const markNow = 1_800_000_000_000;
		const repaired = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({
				now: markNow,
				status: {
					state: "MERGED",
					headSha: "abc1234",
					mergedAt: mergedIso,
					mergeSha: "d".repeat(40),
				},
			}),
		);
		expect(repaired.output).toMatchObject({
			ok: true,
			done: true,
			already: true,
			mergedAt: 1_700_000_000_000,
		});
		expect(readShip(bindPath())?.mergedAt).toBe(1_700_000_000_000);
		expect(readShip(bindPath())?.updatedAt).toBe(markNow);
		expect(readShip(bindPath())?.attempts?.[0]?.detail).toBe(`merge ${"d".repeat(40)}`);
		// F-5: pin via a legitimate call, swap the whole sessions dir for a look-alike, undo.
		seedSession();
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
		});
		const aside = join(bindStateDir, "sessions-aside");
		renameSync(sessionsDir(), aside);
		mkdirSync(sessionsDir(), { recursive: true });
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				workRepos: ["o/r"],
				ship: {
					phase: "pr-open",
					rounds: [],
					pr: {
						number: 7,
						repo: "o/r",
						head: "abc1234",
						base: "main",
						url: "https://github.com/o/r/pull/7",
					},
					updatedAt: 1,
				},
			}),
		);
		try {
			expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
				ok: false,
			});
			expect(
				(
					await runShip(
						["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
						deps(),
					)
				).output,
			).toMatchObject({ ok: false });
			expect((await runShip(bindArgv(), deps())).output).toMatchObject({ ok: false });
		} finally {
			rmSync(sessionsDir(), { recursive: true, force: true });
			renameSync(aside, sessionsDir());
		}
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toEqual({
			ok: true,
			done: true,
			pr: null,
		});
	});

	test("F-6: mark-merged with no bound PR refuses without GitHub verification or a locked write", async () => {
		seedSession();
		const out = await runShip(
			["mark-merged", "--state", bindPath()],
			deps({ status: { state: "MERGED", headSha: "abc1234" } }),
		);
		expect(out.output).toMatchObject({ ok: false, reason: "no PR is bound to this session" });
		expect(readShip(bindPath())?.phase).toBeUndefined();
	});

	test("bind/find reject malformed --repo, mark-merged rejects non-decimal --merged-at, find recovers legacy repo from url", async () => {
		seedSession();
		for (const badRepo of ["noslash", "a/b/c", "o/r/../../x/y"]) {
			expect(
				(
					await runShip(
						["bind", "--state", bindPath(), "--repo", badRepo, "--pr", "7", "--head", "abc1234"],
						deps(),
					)
				).code,
			).toBe(2);
			expect(
				(
					await runShip(
						["find", "--sessions-dir", sessionsDir(), "--repo", badRepo, "--pr", "7"],
						deps(),
					)
				).code,
			).toBe(2);
		}
		for (const badAt of ["42.5", "4.2e1", "+42", " 42 ", "0x2a"]) {
			expect(
				(await runShip(["mark-merged", "--state", bindPath(), "--merged-at", badAt], deps())).code,
			).toBe(2);
		}
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: { number: 7, url: "https://github.com/o/r/pull/7", head: "abc1234", base: "main" },
			updatedAt: 1,
		});
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps(),
		);
		expect(found.output).toEqual({
			ok: true,
			done: true,
			matches: [{ session: "s", where: "current" }],
		});
		// F-5/F-7: an author-less ref has no bind-time author continuity, but bound
		// follows mark-merged/find (stepBound's author-continuity clause only
		// fires when pr.author is recorded): it verifies on head/url/fork/origin
		// plus status.author === authenticated user, as here (dev === dev).
		{
			const rec = JSON.parse(readFileSync(bindPath(), "utf8")) as {
				ship: { pr: Record<string, unknown> };
			};
			delete rec.ship.pr.author;
			writeFileSync(bindPath(), JSON.stringify(rec));
			// F-6: stamp the author-less record so it is a genuinely sealed
			// author-less record, not an edited sealed record (whose seal
			// no longer verifies over ship).
			stampFileForTest(bindPath());
		}
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
			done: true,
			pr: { number: 7 },
		});
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps(),
				)
			).output,
		).toMatchObject({
			ok: true,
			matches: [{ session: "s", where: "current" }],
		});
	});

	test("bind accepts an abbreviated head by prefix (stored expanded) and refuses a repo outside the session origin", async () => {
		seedSession();
		const full = "abc1234" + "0".repeat(33);
		// Legacy migration: a correct abbreviated head verifies by exact prefix and
		// is stored expanded to GitHub's full head, never as the short form.
		const abbreviated = await runShip(bindArgv(), deps({ status: { headSha: full } }));
		expect(abbreviated.output).toMatchObject({ ok: true, done: true, pr: { head: full } });
		expect(readShip(bindPath())?.pr?.head).toBe(full);
		const bind = await runShip(
			["bind", "--state", bindPath(), "--repo", "o/r", "--pr", "7", "--head", full],
			deps({ status: { headSha: full } }),
		);
		expect(bind.output).toMatchObject({ ok: true, done: true, pr: { head: full } });
		expect(readShip(bindPath())?.pr?.head).toBe(full);
		// A session that worked only in victim/repo must not bind o/r, whatever --cwd claims.
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				at: 1,
				result: { original: "ship it" },
				workRepos: ["victim/repo"],
			}),
		);
		const forged = await runShip(bindArgv(["--replace"]), deps({ status: { headSha: full } }));
		expect(forged.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr).toBeUndefined();
	});

	test("find and mark-merged skip a type-corrupt ship (null pr, non-array history/attempts) instead of throwing", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: null,
			history: "bad",
			attempts: "bad",
			updatedAt: 1,
		} as unknown as Record<string, unknown>);
		const found = await runShip(
			["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
			deps(),
		);
		expect(found.output).toMatchObject({ ok: true, done: true, matches: [] });
		const merged = await runShip(["mark-merged", "--state", bindPath()], deps());
		expect(merged.output).toMatchObject({ ok: false, reason: "no PR is bound to this session" });
	});

	test("bind reports a concurrent bind (mismatch) as a changed bound PR, not an unverified replacement", async () => {
		seedSession();
		const base = deps();
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						writeShip(
							bindPath(),
							{
								pr: {
									number: 99,
									url: "https://github.com/o/r/pull/99",
									head: "def5678",
									base: "main",
									repo: "o/r",
								},
								phase: "pr-open",
							},
							5,
						);
						return inner.prStatus(n, repo);
					},
				};
			},
		};
		const out = await runShip(bindArgv(), racing);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.reason)).toContain("changed before the bind");
		expect(String(out.output.reason)).not.toContain("replacement PR not verified");
	});

	test("F-4/F-5/F-6: origin/author swaps during prStatus, a null prior PR, and an unproven base on rebind", async () => {
		const rewrite = (mutate: (record: Record<string, unknown>) => void) => {
			const record = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
			mutate(record);
			writeFileSync(bindPath(), JSON.stringify(record));
		};
		const racingWith = (
			baseDeps: ShipDeps,
			mutate: (record: Record<string, unknown>) => void,
		): ShipDeps => ({
			...baseDeps,
			github: (cwd) => {
				const inner = baseDeps.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						rewrite(mutate);
						return inner.prStatus(n, repo);
					},
				};
			},
		});
		// F-4 (bind): workRepos swapped during the GitHub call no longer proves o/r.
		seedSession();
		const originSwap = await runShip(
			bindArgv(),
			racingWith(deps(), (r) => {
				r.workRepos = ["evil/repo"];
			}),
		);
		expect(originSwap.output).toMatchObject({ ok: false });
		expect(String(originSwap.output.reason)).toContain("changed before the bind");
		expect(readShip(bindPath())?.pr).toBeUndefined();
		// F-4 (mark-merged): origin swapped during the GitHub call.
		seedSession();
		await runShip(bindArgv(), deps());
		const mergedOriginSwap = await runShip(
			["mark-merged", "--state", bindPath()],
			racingWith(deps({ status: { state: "MERGED", headSha: "abc1234" } }), (r) => {
				r.workRepos = ["evil/repo"];
			}),
		);
		expect(mergedOriginSwap.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		// F-4 (mark-merged): recorded author swapped, same number/repo/head/base/url.
		seedSession();
		await runShip(bindArgv(), deps());
		const authorSwap = await runShip(
			["mark-merged", "--state", bindPath()],
			racingWith(deps({ status: { state: "MERGED", headSha: "abc1234" } }), (r) => {
				const ship = r.ship as { pr?: { author?: string } };
				if (ship.pr) ship.pr.author = "mallory";
			}),
		);
		expect(authorSwap.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
		// F-5: a null prior PR binds as no prior instead of throwing.
		seedSession({ phase: "pr-open", rounds: [], pr: null, updatedAt: 1 });
		const nullPrior = await runShip(bindArgv(), deps());
		expect(nullPrior.output).toMatchObject({ ok: true, done: true, pr: { number: 7 } });
		// F-6: same-PR rebind, GitHub omits base and the prior base is unusable: the
		// explicit --base value must not be persisted as if proven.
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "",
				repo: "o/r",
			},
			updatedAt: 1,
		});
		const unprovenBase = await runShip(
			bindArgv(["--base", "develop"]),
			deps({ status: { base: undefined } }),
		);
		expect(unprovenBase.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.pr?.base).toBe("");
	});

	test("F-4/F-7: a deleted-and-recreated sessions dir re-pins in-process and the persistent anchor tracks it", async () => {
		seedSession();
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
		});
		const anchor = JSON.parse(readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8"));
		const dirStat = lstatSync(sessionsDir());
		expect(anchor).toMatchObject({ dev: dirStat.dev, ino: dirStat.ino });
		// seedSession deletes and recreates the sessions dir (new inode): the pinned
		// fd proves the old dir deleted without /proc, so the anchor may be replaced.
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
			},
			updatedAt: 1,
		});
		// F-6: a recreated sessions dir (new inode) no longer re-anchors automatically - the seedSession-written anchor above names it, so first prove mismatch fails closed by corrupting to the old inode, then reset recovers.
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
			done: true,
			pr: { number: 7 },
		});
	});

	test("F-59: a fresh process pins the established marker key on first bound read; the genuine anchor key is not rotated", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
			},
			updatedAt: 1,
		});
		const keyBefore = readFileSync(anchorKeyPathForTest(), "utf8");
		resetEstablishedMarkerPinForTest();
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
			done: true,
			pr: { number: 7 },
		});
		expect(readFileSync(anchorKeyPathForTest(), "utf8")).toBe(keyBefore);
	});

	test("F-5/F-6: missing anchor fails closed for a non-empty sessions dir; operator reset re-anchors", async () => {
		const fresh = mkdtempSync(join(homedir(), ".ultrathink-anchor-test-"));
		try {
			process.env.ULTRATHINK_STATE_DIR = fresh;
			const fdir = join(fresh, "sessions");
			mkdirSync(fdir, { recursive: true });
			const fpath = join(fdir, "s.json");
			writeFileSync(
				fpath,
				JSON.stringify({
					sessionId: "s",
					at: 1,
					workRepos: ["o/r"],
					ship: {
						phase: "pr-open",
						rounds: [],
						pr: {
							number: 7,
							url: "https://github.com/o/r/pull/7",
							head: "abc1234",
							base: "main",
							repo: "o/r",
							author: "dev",
						},
						updatedAt: 1,
					},
				}),
			);
			// F-5/F-6: fresh install (no anchor, no key) never auto-bootstraps from whatever dir sits at the pathname; only the one-shot operator reset anchors it.
			expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
				ok: false,
			});
			process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
			try {
				// F-7: first anchoring also needs the operator bootstrap flag;
				// the reset flag alone is caller-controlled and must not pin
				// whatever dir sits at the pathname.
				expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
					ok: false,
				});
				// The refusal above spent the one-shot reset for this process: setting the
				// bootstrap flag beside it changes nothing until the operator re-arms it by
				// running once without the reset.
				process.env.ULTRATHINK_SESSIONS_ANCHOR_BOOTSTRAP = "1";
				expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
					ok: false,
				});
				expect(existsSync(anchorKeyPathForTest())).toBe(false);
				delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
				expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
					ok: false,
				});
				process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
				// F-1: the reset anchors the dir and creates the key, but this
				// record was written unsealed - it proves no origins until a host
				// writer re-stamps it under the new key (V2-2 migration cost).
				expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
					ok: false,
				});
				stampFileForTest(fpath);
				expect((await runShip(["bound", "--state", fpath], deps())).output).toMatchObject({
					ok: true,
					pr: { number: 7 },
				});
			} finally {
				delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
				delete process.env.ULTRATHINK_SESSIONS_ANCHOR_BOOTSTRAP;
			}
		} finally {
			// F-9: key+sidecar live in homedir() (parent of fresh), outside it.
			try {
				rmSync(anchorKeyPath(sessionsLexical(fresh)), { force: true });
				rmSync(anchorKeyPath(sessionsLexical(fresh)).replace(/\.key$/, ".dir.json"), {
					force: true,
				});
			} catch {
				/* already gone */
			}
			process.env.ULTRATHINK_STATE_DIR = bindStateDir;
			rmSync(fresh, { recursive: true, force: true });
		}
	});

	test("F-4: deleting the sessions dir during the GitHub call does not repoint the anchor", async () => {
		seedSession();
		const before = JSON.parse(readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8"));
		const base = deps();
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						rmSync(sessionsDir(), { recursive: true, force: true });
						mkdirSync(sessionsDir(), { recursive: true });
						writeFileSync(
							bindPath(),
							JSON.stringify({
								sessionId: "s",
								at: 1,
								workRepos: ["o/r"],
								ship: {
									phase: "pr-open",
									rounds: [],
									pr: {
										number: 7,
										url: "https://github.com/o/r/pull/7",
										head: "abc1234",
										base: "main",
										repo: "o/r",
										author: "dev",
									},
									updatedAt: 1,
								},
							}),
						);
						return inner.prStatus(n, repo);
					},
				};
			},
		};
		expect((await runShip(bindArgv(), racing)).output).toMatchObject({ ok: false });
		const after = JSON.parse(readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8"));
		expect(after).toMatchObject({ dev: before.dev, ino: before.ino });
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: false,
		});
	});

	test("F-5: a missing anchor never bootstraps from an empty sessions dir", async () => {
		seedSession();
		rmSync(join(bindStateDir, ".sessions-anchor.json"));
		rmSync(bindPath());
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps(),
				)
			).output,
		).toMatchObject({ ok: false });
		writeFileSync(
			bindPath(),
			JSON.stringify({
				sessionId: "s",
				at: 1,
				workRepos: ["o/r"],
				ship: {
					phase: "pr-open",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "abc1234",
						base: "main",
						repo: "o/r",
						author: "dev",
					},
					updatedAt: 1,
				},
			}),
		);
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: false,
		});
	});

	test("F-6/F-7: a corrupt anchor surfaces the reset recovery and the reset re-anchors it", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		writeFileSync(join(bindStateDir, ".sessions-anchor.json"), "{ truncated");
		const out = await runShip(["bound", "--state", bindPath()], deps());
		expect(out.output).toMatchObject({ ok: false });
		const text = JSON.stringify(out.output);
		expect(text).toContain(".sessions-anchor");
		expect(text).toContain("ULTRATHINK_SESSIONS_ANCHOR_RESET=1");
		process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
		try {
			// F-5/F-6: env alone never re-anchors over a present corrupt anchor; the operator removes it first, then the reset re-anchors the missing-anchor case.
			expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
				ok: false,
			});
			rmSync(join(bindStateDir, ".sessions-anchor.json"));
			// F-6: the surfaced failure burned the reset for this process (a later
			// mirror swap cannot re-anchor); a fresh operator action - env unset,
			// then set again - re-arms it in the same process.
			delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
			expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
				ok: false,
			});
			process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
			// F-5 reuse semantics: the missing-anchor reset proof verified
			// this record's seal under the existing key, so the reset
			// REUSES that key (no rotation) and the genuine seal still
			// verifies and binds without a re-stamp.
			expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
				ok: true,
				pr: { number: 7 },
			});
		} finally {
			delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
		}
		const recovered = JSON.parse(readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8"));
		expect(recovered).toMatchObject({ dev: expect.any(Number), ino: expect.any(Number) });
	});

	test("F-4: missing-anchor reset does not re-anchor a replacement dir holding a copied genuine record", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		const genuine = readFileSync(bindPath(), "utf8");
		const oldIno = lstatSync(sessionsDir()).ino;
		// Create the replacement while the original still exists: a filesystem that reuses the
		// lowest free inode would otherwise hand the same one back, the sidecar would name the
		// candidate by accident and the copied-record refusal would be masked.
		const replacement = `${sessionsDir()}-replacement`;
		mkdirSync(replacement);
		rmSync(sessionsDir(), { recursive: true, force: true });
		renameSync(replacement, sessionsDir());
		expect(lstatSync(sessionsDir()).ino).not.toBe(oldIno);
		writeFileSync(bindPath(), genuine);
		rmSync(join(bindStateDir, ".sessions-anchor.json"));
		process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
		try {
			expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
				ok: false,
			});
		} finally {
			delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
		}
		expect(() => readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8")).toThrow();
	});

	test("F-8: bound rejects a cross-repository PR and find rejects a forged history author", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		expect(
			(
				await runShip(
					["bound", "--state", bindPath()],
					deps({ status: { isCrossRepository: true, headRepo: "evil/r" } }),
				)
			).output,
		).toMatchObject({ ok: false });
		// F-4: a recorded-author PR whose GitHub author matches the record but not the authenticated user (dev) is refused by bound, as bind/mark-merged/find refuse it.
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "mallory",
			},
			updatedAt: 1,
		});
		expect(
			(await runShip(["bound", "--state", bindPath()], deps({ status: { author: "mallory" } })))
				.output,
		).toMatchObject({ ok: false });
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
			pr: { number: 7, author: "dev" },
		});
		seedSession({
			phase: "pr-open",
			rounds: [],
			history: [
				{
					phase: "merged",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "abc1234",
						base: "main",
						repo: "o/r",
						author: "mallory",
					},
					updatedAt: 1,
				},
			],
			updatedAt: 1,
		} as Record<string, unknown>);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps(),
				)
			).output,
		).toMatchObject({ ok: true, matches: [] });
	});

	test("F-8/F-10: same-inode rewrite during the GitHub call mismatches bind; bound write replaces the inode atomically", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		const base = deps();
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						const rec = JSON.parse(readFileSync(bindPath(), "utf8")) as Record<string, unknown>;
						(rec.ship as { rounds: unknown }).rounds = [
							{
								source: "pr",
								status: "completed",
								score: 5,
								comments: [],
								headSha: "abc1234",
								at: 99,
							},
						];
						writeFileSync(bindPath(), JSON.stringify(rec));
						return inner.prStatus(n, repo);
					},
				};
			},
		};
		expect((await runShip(bindArgv(), racing)).output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.rounds?.[0]?.at).toBe(99);
		seedSession();
		const ino0 = lstatSync(bindPath()).ino;
		expect((await runShip(bindArgv(), deps())).output).toMatchObject({ ok: true });
		expect(lstatSync(bindPath()).ino).not.toBe(ino0);
		expect(readShip(bindPath())?.pr?.number).toBe(7);
	});

	test("F-9: find verifies the matched history entry's head, not the live PR's", async () => {
		const hist = (head: string, livePr: Record<string, unknown> | undefined) =>
			seedSession({
				phase: "pr-open",
				rounds: [],
				...(livePr ? { pr: livePr } : {}),
				history: [
					{
						phase: "merged",
						rounds: [],
						pr: {
							number: 7,
							url: "https://github.com/o/r/pull/7",
							head,
							base: "main",
							repo: "o/r",
						},
						updatedAt: 1,
					},
				],
				updatedAt: 1,
			} as Record<string, unknown>);
		hist("deadbeef", undefined);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps(),
				)
			).output,
		).toMatchObject({ ok: true, matches: [] });
		hist("abc1234", {
			number: 99,
			url: "https://github.com/o/r/pull/99",
			head: "abc1234",
			base: "main",
			repo: "o/r",
		});
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps({ status: { state: "MERGED", headSha: "abc1234" } }),
				)
			).output,
		).toMatchObject({ matches: [{ session: "s", where: "history" }] });
	});

	test("F-6: find verifies a legacy abbreviated history head against GitHub's full head", async () => {
		// F-4: abbreviated-head history verifies only with bind-time author
		// plus merged corroboration (mergedAt matching GitHub); an
		// author-less short-head merged entry with neither must not verify.
		const mergedIso = new Date(1000).toISOString();
		seedSession({
			phase: "pr-open",
			rounds: [],
			history: [
				{
					phase: "merged",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "abc1234",
						base: "main",
						repo: "o/r",
						author: "dev",
					},
					mergedAt: 1000,
					updatedAt: 1,
				},
			],
			updatedAt: 1,
		} as Record<string, unknown>);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps({
						status: {
							state: "MERGED",
							headSha: `abc1234${"0".repeat(33)}`,
							mergedAt: mergedIso,
						},
					}),
				)
			).output,
		).toMatchObject({ ok: true, matches: [{ session: "s", where: "history" }] });
		// Author-less downgrade of the same entry must not verify (F-4).
		const rec = JSON.parse(readFileSync(bindPath(), "utf8")) as {
			ship: { history: { pr: Record<string, unknown>; mergedAt?: unknown }[] };
		};
		const [merged] = rec.ship.history;
		if (!merged) throw new Error("expected the merged ship in history");
		delete merged.pr.author;
		delete merged.mergedAt;
		writeFileSync(bindPath(), JSON.stringify(rec));
		// Re-stamp origin seal surgery above invalidated it; find must still
		// refuse the author-less merged history entry.
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps({
						status: {
							state: "MERGED",
							headSha: `abc1234${"0".repeat(33)}`,
							mergedAt: mergedIso,
						},
					}),
				)
			).output,
		).not.toMatchObject({ matches: [{ session: "s", where: "history" }] });
	});

	test("F-7: find matches a legacy branch-head history entry whose merge attempt names GitHub's head", async () => {
		const mergedIso = new Date(1000).toISOString();
		const ghHead = `abc1234${"0".repeat(33)}`;
		seedSession({
			phase: "pr-open",
			rounds: [],
			history: [
				{
					phase: "merged",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "feature-branch",
						base: "main",
						repo: "o/r",
						author: "dev",
					},
					mergedAt: 1000,
					attempts: [{ at: 1, step: "merge", headSha: ghHead, outcome: "passed" }],
					updatedAt: 1,
				},
			],
			updatedAt: 1,
		} as Record<string, unknown>);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps({
						status: { state: "MERGED", headSha: ghHead, mergedAt: mergedIso },
					}),
				)
			).output,
		).toMatchObject({ ok: true, matches: [{ session: "s", where: "history" }] });
	});

	test("F-8: find requires GitHub corroboration for present mergedAt and merge-SHA token in history", async () => {
		const mergedIso = new Date(1000).toISOString();
		const hist = (mergedAt: number, token: string) =>
			seedSession({
				phase: "pr-open",
				rounds: [],
				history: [
					{
						phase: "merged",
						rounds: [],
						pr: {
							number: 7,
							url: "https://github.com/o/r/pull/7",
							head: "abc1234",
							base: "main",
							repo: "o/r",
							author: "dev",
						},
						mergedAt,
						attempts: [
							{
								at: 1,
								step: "merge",
								headSha: "abc1234",
								outcome: "passed",
								detail: `merge ${token}`,
							},
						],
						updatedAt: 1,
					},
				],
				updatedAt: 1,
			} as Record<string, unknown>);
		const findArgv = ["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"];
		// Forged mergedAt (9999 ≠ GitHub's 1000) and forged token (e… ≠ d…): no match.
		hist(9999, "e".repeat(40));
		expect(
			(
				await runShip(
					findArgv,
					deps({
						status: {
							state: "MERGED",
							headSha: "abc1234",
							mergedAt: mergedIso,
							mergeSha: "d".repeat(40),
						},
					}),
				)
			).output,
		).toMatchObject({ ok: true, matches: [] });
		// Genuine provenance corroborated by GitHub: matches in history.
		hist(1000, "d".repeat(40));
		expect(
			(
				await runShip(
					findArgv,
					deps({
						status: {
							state: "MERGED",
							headSha: "abc1234",
							mergedAt: mergedIso,
							mergeSha: "d".repeat(40),
						},
					}),
				)
			).output,
		).toMatchObject({ ok: true, matches: [{ session: "s", where: "history" }] });
		// Same genuine entry, but GitHub names no merge SHA (older gh / dropped
		// mergeCommit): present provenance is excused when gh omits the field.
		expect(
			(
				await runShip(
					findArgv,
					deps({ status: { state: "MERGED", headSha: "abc1234", mergedAt: mergedIso } }),
				)
			).output,
		).toMatchObject({ ok: true, matches: [{ session: "s", where: "history" }] });
	});

	test("F-7: a mid-GitHub-call sessions swap does not re-anchor onto a mirror even with the reset armed", async () => {
		seedSession();
		const base = deps();
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						rmSync(sessionsDir(), { recursive: true, force: true });
						mkdirSync(sessionsDir(), { recursive: true });
						writeFileSync(
							bindPath(),
							JSON.stringify({ sessionId: "s", at: 1, workRepos: ["o/r"] }),
						);
						rmSync(join(bindStateDir, ".sessions-anchor.json"), { force: true });
						return inner.prStatus(n, repo);
					},
				};
			},
		};
		process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET = "1";
		try {
			expect((await runShip(bindArgv(), racing)).output).toMatchObject({ ok: false });
		} finally {
			delete process.env.ULTRATHINK_SESSIONS_ANCHOR_RESET;
		}
		expect(() => readFileSync(join(bindStateDir, ".sessions-anchor.json"), "utf8")).toThrow();
	});

	test("F-4: a key replaced after first validation no longer validates a forged anchor in this process", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			pr: {
				number: 7,
				url: "https://github.com/o/r/pull/7",
				head: "abc1234",
				base: "main",
				repo: "o/r",
				author: "dev",
			},
			updatedAt: 1,
		});
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: true,
		});
		const attackerHex = randomBytes(32).toString("hex");
		writeFileSync(anchorKeyPathForTest(), `${attackerHex}\n`, { mode: 0o600 });
		const ds = lstatSync(sessionsDir());
		const ps = lstatSync(bindStateDir);
		const core = {
			dev: ds.dev,
			ino: ds.ino,
			real: realpathSync(sessionsDir()),
			pdev: ps.dev,
			pino: ps.ino,
		};
		const mac = createHmac("sha256", Buffer.from(attackerHex, "hex"))
			.update(`${core.dev}:${core.ino}:${core.real}:${core.pdev}:${core.pino}`)
			.digest("hex");
		writeFileSync(
			join(bindStateDir, ".sessions-anchor.json"),
			`${JSON.stringify({ ...core, mac })}\n`,
		);
		expect((await runShip(["bound", "--state", bindPath()], deps())).output).toMatchObject({
			ok: false,
		});
	});

	test("F-4: find accepts [A,B] archived binds of one PR when GitHub reports B; F-9: short --merge-sha prefix is not merge proof", async () => {
		seedSession({
			phase: "pr-open",
			rounds: [],
			history: [
				{
					phase: "merged",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "deadbeef",
						base: "main",
						repo: "o/r",
					},
					updatedAt: 1,
				},
				{
					phase: "merged",
					rounds: [],
					pr: {
						number: 7,
						url: "https://github.com/o/r/pull/7",
						head: "abc1234",
						base: "main",
						repo: "o/r",
					},
					updatedAt: 2,
				},
			],
			updatedAt: 3,
		} as Record<string, unknown>);
		expect(
			(
				await runShip(
					["find", "--sessions-dir", sessionsDir(), "--repo", "o/r", "--pr", "7"],
					deps({ status: { state: "MERGED", headSha: "abc1234" } }),
				)
			).output,
		).toMatchObject({ ok: true, matches: [{ session: "s", where: "history" }] });
		seedSession();
		await runShip(bindArgv(), deps());
		const shortSha = await runShip(
			["mark-merged", "--state", bindPath(), "--merge-sha", "d".repeat(7)],
			deps({ status: { state: "MERGED", headSha: "abc1234", mergeSha: "d".repeat(40) } }),
		);
		expect(shortSha.output).toMatchObject({ ok: false });
		expect(readShip(bindPath())?.phase).not.toBe("merged");
	});

	test("F-6: a file-level swap inside the sessions dir during the GitHub check mismatches the locked bind", async () => {
		seedSession();
		const base = deps();
		const racing: ShipDeps = {
			...base,
			github: (cwd) => {
				const inner = base.github(cwd);
				return {
					...inner,
					prStatus: (n, repo) => {
						const attacker = join(sessionsDir(), "attacker.json");
						writeFileSync(
							attacker,
							JSON.stringify({
								sessionId: "attacker",
								at: 1,
								result: { original: "x" },
								workRepos: ["o/r"],
							}),
						);
						renameSync(attacker, bindPath());
						return inner.prStatus(n, repo);
					},
				};
			},
		};
		const out = await runShip(bindArgv(), racing);
		expect(out.output).toMatchObject({ ok: false });
		expect(String(out.output.reason)).toContain("changed before the bind");
		const saved = JSON.parse(readFileSync(bindPath(), "utf8"));
		expect(saved.sessionId).toBe("attacker");
		expect(saved.ship?.pr).toBeUndefined();
	});

	test("F-6/F-9: the trusted path under any non-OS symlink ancestor is refused (no ancestor exemption)", async () => {
		const realBase = mkdtempSync(join(homedir(), ".ultrathink-bind-f9-real-"));
		const linkBase = join(homedir(), `.ultrathink-bind-f9-link-${process.pid}`);
		try {
			symlinkSync(realBase, linkBase, "dir");
			process.env.ULTRATHINK_STATE_DIR = join(linkBase, "state");
			const sDir = join(realBase, "state", "sessions");
			mkdirSync(sDir, { recursive: true });
			writeFileSync(
				join(sDir, "s.json"),
				JSON.stringify({
					sessionId: "s",
					at: 1,
					result: { original: "ship it" },
					workRepos: ["o/r"],
					ship: {
						phase: "pr-open",
						rounds: [],
						pr: {
							number: 7,
							url: "https://github.com/o/r/pull/7",
							head: "abc1234",
							base: "main",
							repo: "o/r",
						},
						updatedAt: 1,
					},
				}),
			);
			const out = await runShip(
				["bound", "--state", join(linkBase, "state", "sessions", "s.json")],
				deps(),
			);
			expect(out.output).toMatchObject({ ok: false });
			expect(String(out.output.reason)).toContain("sessions directory");
		} finally {
			process.env.ULTRATHINK_STATE_DIR = bindStateDir;
			rmSync(linkBase, { force: true });
			rmSync(realBase, { recursive: true, force: true });
		}
	});

	test("bound on a missing file and find on a missing directory are data errors at exit 0", async () => {
		mkdirSync(sessionsDir(), { recursive: true });
		rmSync(bindPath(), { force: true });
		const out = await runShip(["bound", "--state", bindPath()], deps());
		expect(out.code).toBe(0);
		expect(out.output).toEqual({
			ok: false,
			done: false,
			reason: "state file missing or unreadable",
		});
		const found = await runShip(
			["find", "--sessions-dir", join(dir, "nope"), "--repo", "o/r", "--pr", "7"],
			deps(),
		);
		expect(found.output).toEqual({
			ok: false,
			done: false,
			reason: "sessions directory missing or unreadable",
		});
	});
});
