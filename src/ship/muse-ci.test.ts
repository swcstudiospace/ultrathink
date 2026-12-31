// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { postFindingLineComments } from "./finding-comments.ts";
import { createLedger, parseLedgerFromComment, reconcileRound, type Finding } from "./findings.ts";
import { fixLoopRecordBlock } from "./fix-loop-record.ts";
import type { Github } from "./github.ts";
import { parseKbRequestMarker, type KbPackHeader } from "./kb-context.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import {
	failedCheckNamesWithGh,
	main,
	parseConfigDriftNote,
	readReviewerSha,
	runMuseCiReview as runMuseCiReviewDriver,
} from "./muse-ci.ts";
import { foldContinuum, parseContinuum, type ReviewContinuum } from "../continuum/log.ts";
import { museBotAuthor } from "./muse-bot.ts";
import type { postMuseCheck, postMuseSkippedCheck } from "./muse-check.ts";
import {
	buildVerdictComment,
	MUSE_VERDICT_MARKER,
	type upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import { parseWorkOrderMarker } from "./muse-work-order.ts";
import { DEFAULT_SHIP_CONFIG, type PrStatus, type ReviewResult, type Run } from "./types.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LensAdapter } from "./panel/waves.ts";
import { createEchoSandboxHost } from "./trex/host.ts";
import { trexGitConfigOverrideArgs } from "./trex/loop/loop.ts";

/**
 * The driver prefixes every git argv with its safe `-c` overrides and every patch command with
 * SAFE_DIFF_FLAGS. The fakes below script git by subcommand, so they are handed the argv without
 * them; that the driver adds them is asserted in git-safe-diff.test.ts against real git.
 */
const plainGitArgv = (run: Run, cwd: string): Run => {
	const overrides = trexGitConfigOverrideArgs(cwd);
	const added = new Set(overrides.filter((_, i) => i % 2 === 1));
	const flags = new Set<string>(SAFE_DIFF_FLAGS);
	return (argv, opts) => {
		if (argv[0] !== "git") return run(argv, opts);
		const plain: string[] = [];
		for (let i = 0; i < argv.length; i += 1) {
			const arg = argv[i] as string;
			if (arg === "-c" && added.has(argv[i + 1] ?? "")) i += 1;
			else if (!flags.has(arg)) plain.push(arg);
		}
		return run(plain, opts);
	};
};
const runMuseCiReview: typeof runMuseCiReviewDriver = (input) =>
	runMuseCiReviewDriver({
		// Mid-loop saves have their own tests in muse-ci-resume.test.ts; `verdicts` holds final verdicts.
		saveProgress: () => ({ ok: true, action: "updated", id: 1 }),
		...input,
		...(input.run ? { run: plainGitArgv(input.run, input.cwd) } : {}),
	});

/** What every tracked file of the fixture checkout holds, on disk and in the scripted `git show`. */
const FILE_TEXT = `${Array(100).fill("x").join("\n")}\n`;
const FIXTURE_FILES = [
	"src/f.ts",
	"src/c.ts",
	"src/d.ts",
	"src/e.ts",
	"src/a.ts",
	"src/ship/c.ts",
] as const;

/**
 * A real checkout for the driver's own integrity checks: before and after a fix it fingerprints
 * the tree and the git config surface on disk and compares the committed files with the disk, so
 * a path that does not exist fails closed. Only the git commands themselves are scripted.
 */
const CHECKOUT = mkdtempSync(join(tmpdir(), "muse-ci-checkout-"));
for (const file of FIXTURE_FILES) {
	mkdirSync(join(CHECKOUT, file, ".."), { recursive: true });
	writeFileSync(join(CHECKOUT, file), FILE_TEXT);
}
for (const args of [
	["init", "--quiet"],
	["add", "-A"],
	["-c", "user.name=t", "-c", "user.email=t@test.invalid", "commit", "--quiet", "-m", "fixture"],
])
	Bun.spawnSync(["git", ...args], { cwd: CHECKOUT });

/** The driver keeps its quarantine records under the XDG directories: a scratch set keeps the suite off the operator's. */
const XDG_KEYS = ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;
const savedXdg = XDG_KEYS.map((key) => [key, process.env[key]] as const);
const XDG_ROOT = mkdtempSync(join(tmpdir(), "muse-ci-xdg-"));
beforeAll(() => {
	for (const key of XDG_KEYS) process.env[key] = join(XDG_ROOT, key);
});
afterAll(() => {
	for (const [key, value] of savedXdg) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of [CHECKOUT, XDG_ROOT]) rmSync(dir, { recursive: true, force: true });
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function result(over: Partial<ReviewResult>): ReviewResult {
	return {
		source: "cli",
		status: "completed",
		score: 5,
		comments: [],
		headSha: SHA_A,
		at: 1_000,
		...over,
	};
}

function status(over: Partial<PrStatus> = {}): PrStatus {
	return {
		state: "OPEN",
		headSha: SHA_A,
		mergeable: "MERGEABLE",
		checks: "passing",
		url: "u",
		...over,
	};
}

/** The sha the scripted git gives its nth commit. */
const commitSha = (n: number): string => String(n).padStart(40, "c");

/**
 * Scripted run for the fix path, with the state git itself would keep: the fixer child dirties the
 * tree, a commit moves HEAD to a fresh sha and cleans it, a push moves the remote head. `maxFixes`
 * bounds how many fixer runs edit anything; later ones leave the tree clean.
 */
function fixRun(
	diff = FIX_TOUCHES_F3,
	maxFixes = Number.POSITIVE_INFINITY,
): { run: Run; calls: string[][] } {
	const calls: string[][] = [];
	let commits = 0;
	let fixes = 0;
	let dirty = false;
	let head = SHA_A;
	// The remote head as GitHub sees it: starts at the PR's standing head and
	// moves only when a push lands (the quiescence guard's lease reads it).
	let remoteHead = SHA_A;
	// The fixer edited exactly the files the round's diff touches: every file
	// list is derived from the diff's `+++ b/` paths so the fake's story is
	// consistent for every finding fixture.
	const touched = [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]);
	const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
	const git = (argv: string[]) => {
		if (argv.includes("commit") && !argv.includes("cat-file")) {
			commits++;
			head = commitSha(commits);
			dirty = false;
			return ok();
		}
		switch (argv.find((arg) => GIT_SUBCOMMANDS.has(arg))) {
			case "diff":
				if (argv.includes("--cached")) return ok(touched.map((path) => `${path}\0`).join(""));
				if (argv.includes("--name-status"))
					return ok(touched.map((path) => `M\t${path}\n`).join(""));
				// `git diff -U0` between the raised head and the reviewed head: what the fix changed.
				return ok(diff);
			case "ls-tree":
				return ok(FIXTURE_FILES.map((path) => `${path}\0`).join(""));
			case "show":
				return ok(argv.includes("--patch") ? diff : FILE_TEXT);
			case "status":
				// Porcelain -z wire form (NUL-terminated, verbatim).
				return ok(dirty ? touched.map((path) => ` M ${path}\0`).join("") : "");
			case "rev-parse":
				return ok(`${head}\n`);
			case "rev-list":
				return ok(`${head}\n`);
			case "cat-file":
				return ok(
					"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor bot <bot@test.invalid> 1700000000 +0000\n\nship: fix\n",
				);
			case "push":
				remoteHead = head;
				return ok();
			default:
				return ok();
		}
	};
	const run: Run = (argv) => {
		calls.push(argv);
		if (argv[0] === "git") return git(argv);
		if (argv[0] === "env") {
			fixes++;
			dirty = fixes <= maxFixes;
			return ok();
		}
		// The quiescence guard's default queries: no other review run is in
		// flight, and the lease re-read returns the standing remote head.
		if (argv[0] === "gh" && argv[1] === "run") return ok("[]");
		if (argv[0] === "gh" && argv.includes("headRefOid")) return ok(`${remoteHead}\n`);
		if (argv.includes("isCrossRepository")) return ok("false\n");
		return ok();
	};
	return { run, calls };
}

/** The git subcommands the scripted run answers; anything else succeeds with no output. */
const GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"cat-file",
	"diff",
	"ls-tree",
	"push",
	"rev-list",
	"rev-parse",
	"show",
	"status",
]);

function harness(over: {
	reviews: ((headSha: string) => ReviewResult)[];
	statuses?: PrStatus[];
	postOk?: boolean;
	armResult?: { ok: true; merged: boolean } | { ok: false; error: string };
	failedChecks?: string[];
	nowFn?: () => number;
	/** Prior verdict comment body the driver's ledger seeding reads; undefined = no prior run. */
	priorVerdict?: string;
}) {
	const statuses = over.statuses ?? [status()];
	let statusCalls = 0;
	const github = {
		prStatus: () => statuses[Math.min(statusCalls++, statuses.length - 1)],
	} as unknown as Github;
	let reviewCalls = 0;
	const review = async (headSha: string) =>
		over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
	const posted: { headSha: string; score: number | null }[] = [];
	const postCheck = ((input: { headSha: string; review: ReviewResult }) => {
		posted.push({ headSha: input.headSha, score: input.review.score });
		return over.postOk === false
			? { ok: false as const, error: "gh api down" }
			: { ok: true as const };
	}) as unknown as typeof postMuseCheck;
	const verdicts: { prNumber: number; body: string }[] = [];
	const postVerdict = ((input: { prNumber: number; body: string }) => {
		verdicts.push({ prNumber: input.prNumber, body: input.body });
		return { ok: true as const, action: "created" as const, id: 1 };
	}) as unknown as typeof upsertVerdictComment;
	const armed: number[] = [];
	const armAutoMerge = (input: { prNumber: number }) => {
		armed.push(input.prNumber);
		return over.armResult ?? { ok: true as const, merged: false };
	};
	const sleepMs = () => Promise.resolve();
	const failedChecks = () => over.failedChecks ?? [];
	const now = over.nowFn ?? Date.now;
	const readVerdict = () => over.priorVerdict;
	const lineCalls: { headSha: string; findings: readonly Finding[] }[] = [];
	const postLineComments = ((input: { headSha: string; findings: readonly Finding[] }) => {
		lineCalls.push({ headSha: input.headSha, findings: input.findings });
		return { posted: 0, failed: 0 };
	}) as unknown as typeof postFindingLineComments;
	return {
		github,
		review,
		postCheck,
		postVerdict,
		armAutoMerge,
		posted,
		armed,
		verdicts,
		sleepMs,
		failedChecks,
		now,
		readVerdict,
		postLineComments,
		lineCalls,
	};
}

/** All required security stages ran: a clean review's driver score is then a true 5/5 (rubric v2 missing-stage cap otherwise holds it at 4). Since the Wave 2 driver-score flip the gate reads that score, so fixtures that mean "a passing review" must run the stages. */
const SECURITY_STAGES_ALL_RAN = () => ({
	stageRuns: [
		{ stage: "sca", status: "ran" as const },
		{ stage: "opengrep", status: "ran" as const },
		{ stage: "ai-security", status: "ran" as const },
	],
	raws: [],
	waivers: [],
});

const base = {
	cwd: CHECKOUT,
	repo: "acme/app",
	prNumber: 7,
	headRef: "feat/x",
	config: DEFAULT_SHIP_CONFIG,
	securityStages: SECURITY_STAGES_ALL_RAN,
	// The real default reads the credentials of whatever machine runs the suite.
	hostSecretValues: () => [],
};
const pass = (headSha: string) => result({ score: 5, comments: [], headSha });
/** A located finding and the `git diff -U0` of the fix that rewrote its line: the evidence a clear needs. */
const FIXABLE = { body: "fix this", path: "src/f.ts", line: 3 };
const FIX_TOUCHES_F3 =
	"diff --git a/src/f.ts b/src/f.ts\n--- a/src/f.ts\n+++ b/src/f.ts\n@@ -3 +3 @@\n-old\n+new\n";

// These tests hash whole trees and drive real git, and the preload's longer
// default does not reach past the first file (see src/test.setup.ts).
setDefaultTimeout(60_000);

describe("runMuseCiReview", () => {
	test("a first-round 5/5 posts the verdict and arms auto-merge", async () => {
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: 5 }]);
		expect(h.armed).toEqual([7]);
	});

	describe("the pre-push credential audit", () => {
		const CREDENTIAL = "wJalrXUtnFEMI7MDENGbPxRfiCY";
		const fixWith = (line: string) => {
			const fix = fixRun(FIX_TOUCHES_F3.replace("+new", `+${line}`));
			const h = harness({
				reviews: [
					(headSha) => result({ score: 3, comments: [FIXABLE], headSha }),
					(headSha) => result({ score: 5, comments: [], headSha }),
				],
				statuses: [status(), status({ headSha: commitSha(1) })],
			});
			return { calls: fix.calls, input: { ...base, run: fix.run, ...h } };
		};
		const pushed = (calls: string[][]) =>
			calls.some((argv) => argv[0] === "git" && argv[1] === "push");

		test("an honest fix is pushed from a host that holds credentials", async () => {
			const { calls, input } = fixWith("const total = sum(values);");
			const out = await runMuseCiReview({ ...input, hostSecretValues: () => [CREDENTIAL] });
			expect(out.status).toBe("armed");
			expect(pushed(calls)).toBe(true);
		});

		test("a fix that publishes a host credential, plain or encoded, is never pushed", async () => {
			const base64 = Buffer.from(CREDENTIAL).toString("base64");
			for (const leaked of [
				CREDENTIAL,
				base64,
				Buffer.from(base64).toString("hex"),
				[...CREDENTIAL].reverse().join(""),
			]) {
				const { calls, input } = fixWith(`const key = "${leaked}";`);
				const out = await runMuseCiReview({ ...input, hostSecretValues: () => [CREDENTIAL] });
				expect({ leaked, status: out.status }).toEqual({ leaked, status: "blocked" });
				expect(pushed(calls)).toBe(false);
			}
		});

		test("a credential encoded deeper than the whole-text rounds reach is never pushed", async () => {
			const base64 = (text: string) => Buffer.from(text).toString("base64");
			const hex = (text: string) => Buffer.from(text).toString("hex");
			const steps = [hex, base64, hex, base64, hex, base64, hex, base64];
			const buried = steps.reduce((text, encode) => encode(text), CREDENTIAL);
			// Words that decode by accident: they used up the form cap, which ended the audit early.
			const { calls, input } = fixWith(`const personal = [mirror, cursor, "${buried}"];`);
			const out = await runMuseCiReview({ ...input, hostSecretValues: () => [CREDENTIAL] });
			expect(out.status).toBe("blocked");
			expect(pushed(calls)).toBe(false);
		});

		test("an honest fix is pushed from a host that holds many credentials", async () => {
			const stored = Array.from({ length: 60 }, (_, i) =>
				createHash("sha256").update(`stored ${i}`).digest("base64url").slice(0, 24),
			);
			const { calls, input } = fixWith("const personal = mirror(cursor.values);");
			const out = await runMuseCiReview({
				...input,
				hostSecretValues: () => [CREDENTIAL, ...stored],
			});
			expect(out.status).toBe("armed");
			expect(pushed(calls)).toBe(true);
		});
	});

	describe("saving the fix loop", () => {
		test("a round that cannot be saved is retried, then stops the loop without a wave", async () => {
			const fix = fixRun();
			const h = harness({
				reviews: [(headSha) => result({ score: 3, comments: [FIXABLE], headSha })],
			});
			let tries = 0;
			const saveProgress = () => {
				tries += 1;
				return { ok: false as const, error: "gh is down" };
			};
			const out = await runMuseCiReview({ ...base, run: fix.run, ...h, saveProgress });
			expect(tries).toBe(3);
			expect(out.status).toBe("blocked");
			expect(fix.calls.some((argv) => argv[0] === "env")).toBe(false);
			expect(h.verdicts[0]?.body).toContain("round 1 could not be saved");
			const log = parseContinuum(h.verdicts[0]?.body ?? "") as ReviewContinuum;
			expect(foldContinuum(log).map(({ id }) => id)).toEqual(["round-1"]);
		});

		test("a record that claims a pass is not believed: the head is reviewed", async () => {
			const claimed = result({ score: 5, comments: [], headSha: SHA_A });
			const priorVerdict = buildVerdictComment({
				rounds: [claimed],
				outcome: { status: "blocked" },
				ledger: createLedger(base.repo, base.prNumber),
				fixLoopRecord: fixLoopRecordBlock({
					repo: base.repo,
					pr: base.prNumber,
					before: 0,
					rounds: [{ headSha: SHA_A, result: claimed }],
					stages: SECURITY_STAGES_ALL_RAN().stageRuns,
				}),
			});
			const h = harness({
				reviews: [() => result({ status: "failed", score: null })],
				priorVerdict,
			});
			const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
			expect(out.rounds.map((round) => round.status)).toEqual(["failed"]);
			expect(h.armed).toEqual([]);
		});
	});

	test("an already-merged arm reports merged", async () => {
		const h = harness({ reviews: [pass], armResult: { ok: true, merged: true } });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("merged");
	});

	test("a PR labelled muse:no-fix keeps its review and gate but gets no fix commit", async () => {
		const inner = fixRun();
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv.includes("labels")) {
				return { exitCode: 0, stdout: "bug\nmuse:no-fix\n", stderr: "" };
			}
			return inner.run(argv);
		};
		const h = harness({
			reviews: [(headSha) => result({ score: 3, comments: [FIXABLE], headSha })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		expect(out.rounds).toHaveLength(1);
		expect(inner.calls.some((argv) => argv[0] === "git" && argv[1] === "push")).toBe(false);
		expect(h.armed).toEqual([]);
		expect(h.verdicts[0]?.body).toContain("muse:no-fix");
	});

	test("a failing round is fixed, pushed and re-reviewed to a pass", async () => {
		const { run, calls } = fixRun();
		const fixedSha = commitSha(1);
		const h = harness({
			reviews: [
				(headSha) => result({ score: 3, comments: [FIXABLE], headSha }),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		expect(out.rounds).toHaveLength(2);
		expect(
			calls.some(
				(argv) =>
					argv[0] === "git" &&
					argv[1] === "push" &&
					argv.includes(`--force-with-lease=refs/heads/feat/x:${SHA_A}`) &&
					argv.includes(`${fixedSha}:feat/x`),
			),
		).toBe(true);
		expect(h.posted).toEqual([{ headSha: fixedSha, score: 5 }]);
	});

	test("a failed review (auth) still posts its verdict and never arms", async () => {
		const h = harness({
			reviews: [
				() => result({ status: "failed", score: null, error: "MUSE_OAUTH_TOKEN is not set" }),
			],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed") expect(out.reason).toContain("MUSE_OAUTH_TOKEN");
		expect(h.posted).toEqual([{ headSha: SHA_A, score: null }]);
		expect(h.armed).toEqual([]);
	});

	test("an unpostable verdict blocks everything (REQ-MR-05)", async () => {
		const h = harness({ reviews: [pass], postOk: false });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("failed");
		if (out.status === "failed")
			expect(out.reason).toContain("verdict check run could not be posted");
		expect(h.armed).toEqual([]);
	});

	test("passing review with failing CI is blocked, never armed", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "failing" })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("CI checks failing");
		expect(h.armed).toEqual([]);
	});

	test("passing review waits for pending CI to conclude green, then arms", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ checks: "pending" }), status()],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed")
			expect(out.reason).toContain("CI checks green (verified by the driver)");
		expect(h.armed).toEqual([7]);
	});

	test("passing review with CI turning red while waiting is held, naming the failed checks", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ checks: "failing" })],
			failedChecks: ["build-test"],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") {
			expect(out.reason).toContain("CI checks failing");
			expect(out.reason).toContain("build-test");
		}
		expect(h.armed).toEqual([]);
		expect(h.verdicts[0]?.body).toContain("build-test");
	});

	test("passing review with CI still pending at the wait budget is held, never armed", async () => {
		let t = 0;
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" })],
			nowFn: () => (t += 3_600_001),
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("still pending");
		expect(h.armed).toEqual([]);
	});

	test("a head that moves while waiting for CI is held, never armed", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "pending" }), status({ headSha: SHA_B })],
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("head moved");
		expect(h.armed).toEqual([]);
	});

	test("a PR with no CI checks at all arms after the registration grace", async () => {
		let t = 0;
		const h = harness({
			reviews: [pass],
			statuses: [status(), status({ checks: "none" }), status({ checks: "none" })],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed") expect(out.reason).toContain("no CI checks reported");
		expect(h.armed).toEqual([7]);
	});

	test("a fixer-pushed head with no CI of its own is held, never armed", async () => {
		// Substrate #296: the fix loop pushed a head whose CI never ran (the push
		// token triggered no workflows), so the only green on record was the
		// previous head's. The verdict binds to the pushed head: with none of
		// its own checks concluding green, the driver holds - the registration
		// grace that arms a check-less PR must not apply to a pushed head.
		const { run } = fixRun();
		const fixedSha = commitSha(1);
		let t = 0;
		const h = harness({
			reviews: [
				(headSha) => result({ score: 3, comments: [FIXABLE], headSha }),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha, checks: "none" })],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("blocked");
		if (out.status === "blocked") expect(out.reason).toContain("still pending");
		expect(h.armed).toEqual([]);
		expect(h.posted).toEqual([{ headSha: fixedSha, score: 5 }]);
	});

	test("a fixer-pushed head arms only once its own CI concludes green", async () => {
		const { run } = fixRun();
		const fixedSha = commitSha(1);
		let t = 0;
		const h = harness({
			reviews: [
				(headSha) => result({ score: 3, comments: [FIXABLE], headSha }),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [
				status(),
				status({ headSha: fixedSha, checks: "none" }),
				status({ headSha: fixedSha, checks: "none" }),
				status({ headSha: fixedSha, checks: "passing" }),
			],
			nowFn: () => (t += 61_000),
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		if (out.status === "armed")
			expect(out.reason).toContain("CI checks green (verified by the driver)");
		expect(h.armed).toEqual([7]);
	});

	test("under a raised cap the fix loop runs past 10 rounds and stops at convergence, never arming", async () => {
		const { run } = fixRun(FIX_TOUCHES_F3, 12);
		const fail = (headSha: string) => result({ score: 2, comments: [FIXABLE], headSha });
		const h = harness({ reviews: [fail], statuses: [status(), status({ headSha: SHA_B })] });
		// Waves off: with no surface to hand to, the loop only stops when it converges.
		// The cap is injected explicitly (never via process.env, which a
		// parallel suite sharing the worker could observe mid-window).
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			maxRounds: 25,
			env: { ULTRATHINK_WAVE_SURFACES: "off" },
		});
		expect(out.status).toBe("blocked");
		// Raised cap (25): 12 productive fix rounds ran; the loop stopped when the
		// fixer had nothing left to commit (initial review + 12 re-reviews).
		expect(out.rounds).toHaveLength(13);
		expect(h.armed).toEqual([]);
	});

	test("a passing review posts the living verdict comment", async () => {
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({ ...base, run: fixRun().run, ...h });
		expect(out.status).toBe("armed");
		expect(h.verdicts).toHaveLength(1);
		expect(h.verdicts[0]?.body).toContain(MUSE_VERDICT_MARKER);
		expect(h.verdicts[0]?.body).toContain("**Score:** 5/5");
		expect(h.verdicts[0]?.body).toContain("auto-merge is armed");
	});

	test("a fix loop that stops without passing states the stop in the verdict comment", async () => {
		const cleanRun: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const fail = (headSha: string) => result({ score: 2, comments: [FIXABLE], headSha });
		const h = harness({ reviews: [fail] });
		const out = await runMuseCiReview({ ...base, run: cleanRun, ...h });
		expect(out.status).toBe("blocked");
		expect(h.verdicts).toHaveLength(1);
		expect(h.verdicts[0]?.body).toContain("**Score:** 2/5");
		expect(h.verdicts[0]?.body).toContain("**Fix loop:** stopped");
	});

	test("with a Bot identity, fix commits are authored as the Bot and git carries its token", async () => {
		const { run: inner, calls } = fixRun();
		const envSeen: (Record<string, string> | undefined)[] = [];
		const run: Run = (argv, opts) => {
			envSeen.push(opts?.env);
			return inner(argv, opts);
		};
		const fixedSha = commitSha(1);
		const h = harness({
			reviews: [
				(headSha) => result({ score: 3, comments: [FIXABLE], headSha }),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			bot: { token: "installation-token-fixture", author: museBotAuthor("6102545") },
		});
		expect(out.status).toBe("armed");
		expect(calls.some((argv) => argv.includes("user.name=muse-code-review[bot]"))).toBe(true);
		expect(
			calls.some((argv) =>
				argv.includes("user.email=6102545+muse-code-review[bot]@users.noreply.github.com"),
			),
		).toBe(true);
		// The push went through the Bot-wrapped run: its env carried the token
		// for the credential helper, and the token never appears in any argv.
		const pushIndex = calls.findIndex((argv) => argv[0] === "git" && argv[1] === "push");
		expect(pushIndex).toBeGreaterThanOrEqual(0);
		expect(envSeen[pushIndex]?.MUSE_BOT_TOKEN).toBe("installation-token-fixture");
		expect(calls.flat().join(" ")).not.toContain("installation-token-fixture");
	});
});

describe("runMuseCiReview session-lane escalation (DESIGN §7.2)", () => {
	interface CapturedCheck {
		headSha: string;
		review: ReviewResult;
		workOrderText?: string;
	}

	function escalationHarness(over: { reviews: ((headSha: string) => ReviewResult)[]; run: Run }) {
		const github = { prStatus: () => status() } as unknown as Github;
		let reviewCalls = 0;
		const review = async (headSha: string) =>
			over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
		const checks: CapturedCheck[] = [];
		const postCheck = ((input: CapturedCheck) => {
			checks.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const postVerdict = (() => ({
			ok: true as const,
			action: "created" as const,
			id: 1,
		})) as unknown as typeof upsertVerdictComment;
		const armAutoMerge = () => ({ ok: true as const, merged: false });
		return { github, review, postCheck, postVerdict, armAutoMerge, checks, run: over.run };
	}

	/** A run where the fixer child succeeds but the tree stays clean (nothing to commit). */
	function cleanTreeRun(files: string[] = [], fork = false): Run {
		return (argv) => {
			if (argv.includes("isCrossRepository")) {
				return { exitCode: 0, stdout: `${fork}\n`, stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "ls-tree")
				return { exitCode: 0, stdout: "src/f.ts\0", stderr: "" };
			if (argv[0] === "git" && argv[1] === "show")
				return { exitCode: 0, stdout: `${Array(100).fill("x").join("\n")}\n`, stderr: "" };
			if (argv[0] === "gh" && argv[1] === "api" && argv[2]?.includes("/files")) {
				return { exitCode: 0, stdout: files.join("\n"), stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
	}

	const failing = (headSha: string) => result({ score: 3, comments: [FIXABLE], headSha });

	test("a forked PR waves to the owner and marks no work order", async () => {
		const h = escalationHarness({
			reviews: [failing],
			run: cleanTreeRun([], true),
		});
		await runMuseCiReview({ ...base, ...h });
		expect(h.checks.at(-1)?.workOrderText).toBeUndefined();
	});

	test("marks no work order when GitHub does not say whether the branch is a fork", async () => {
		const clean = cleanTreeRun();
		const h = escalationHarness({
			reviews: [failing],
			run: (argv, options) =>
				argv.includes("isCrossRepository")
					? { exitCode: 1, stdout: "", stderr: "HTTP 502" }
					: clean(argv, options),
		});
		await runMuseCiReview({ ...base, ...h });
		expect(h.checks.at(-1)?.workOrderText).toBeUndefined();
	});

	test("a passing review marks no work order", async () => {
		const h = escalationHarness({ reviews: [pass], run: cleanTreeRun() });
		const out = await runMuseCiReview({ ...base, ...h });
		expect(out.status).toBe("armed");
		expect(h.checks).toHaveLength(1);
		expect(h.checks[0]?.workOrderText).toBeUndefined();
	});

	test("a sub-5/5 review with no findings marks a converge_stop order", async () => {
		const h = escalationHarness({
			reviews: [(headSha) => result({ score: 3, comments: [], headSha })],
			run: cleanTreeRun(),
		});
		// Wave 2 flip: the gate reads the DRIVER score, so a no-findings review
		// only stays sub-5/5 when the driver score is too - here a required
		// security stage did not run, capping the driver score at 4/5.
		const oneStageMissing = () => ({
			stageRuns: [
				{ stage: "sca", status: "ran" as const },
				{ stage: "opengrep", status: "ran" as const },
				{ stage: "ai-security", status: "failed" as const },
			],
			raws: [],
			waivers: [],
		});
		await runMuseCiReview({ ...base, securityStages: oneStageMissing, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
		expect(order?.repo).toBe("acme/app");
		expect(order?.ref).toEqual({ kind: "pull_request", number: 7 });
		expect(order?.requester).toBe("system");
	});

	test("a loop the fixer cannot move marks a converge_stop order", async () => {
		const h = escalationHarness({ reviews: [failing], run: cleanTreeRun() });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
		expect(order?.task).toContain("3/5");
	});

	const authFailed = (headSha: string) =>
		result({
			status: "failed",
			score: null,
			error: "leg muse: 401 Bearer abcdefgh123456",
			headSha,
		});

	test("a failed first review marks a silent_round order with redacted leg errors", async () => {
		const h = escalationHarness({ reviews: [authFailed], run: cleanTreeRun() });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("silent_round");
		expect(order?.trigger.evidence?.requires).toEqual(["frontier-reasoning"]);
		expect(order?.trigger.evidence?.errors).toContain("leg muse: 401");
		expect(h.checks[0]?.workOrderText).not.toContain("abcdefgh123456");
	});

	test("a failed later round marks a silent_round order", async () => {
		const { run } = fixRun(FIX_TOUCHES_F3, 1);
		const h = escalationHarness({ reviews: [failing, authFailed], run });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks.at(-1)?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("silent_round");
	});

	test("a workflow-file PR skips the fix loop and marks a workflow_files order", async () => {
		let reviewsSeen = 0;
		const h = escalationHarness({
			reviews: [
				(headSha) => {
					reviewsSeen++;
					return failing(headSha);
				},
			],
			run: cleanTreeRun(["src/a.ts", ".github/workflows/ci.yml"]),
		});
		await runMuseCiReview({ ...base, ...h });
		// The loop never re-reviews: the one review is the verdict the order carries.
		expect(reviewsSeen).toBe(1);
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("workflow_files");
		expect(order?.trigger.evidence).toEqual({ files: [".github/workflows/ci.yml"] });
	});

	test("the same finding surviving two fix rounds marks a cycling order", async () => {
		// Three productive fix rounds, then the fixer has nothing left.
		const { run } = fixRun(FIX_TOUCHES_F3, 3);
		const h = escalationHarness({ reviews: [failing], run });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("cycling");
		expect(order?.trigger.evidence).toMatchObject({ rounds: 4 });
	});

	test("a file-listing failure fails open: the loop runs, no workflow order", async () => {
		const run: Run = (argv) => {
			// The fork lookup still answers: without it nothing is queued at all.
			if (argv.includes("isCrossRepository")) {
				return { exitCode: 0, stdout: "false\n", stderr: "" };
			}
			if (argv[0] === "gh") return { exitCode: 1, stdout: "", stderr: "api down" };
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = escalationHarness({ reviews: [failing], run });
		await runMuseCiReview({ ...base, ...h });
		const order = parseWorkOrderMarker(h.checks[0]?.workOrderText ?? "");
		expect(order?.trigger.kind).toBe("converge_stop");
	});
});

describe("runMuseCiReview review continuum and waves", () => {
	const failing = (headSha: string) => result({ score: 3, comments: [FIXABLE], headSha });
	type Harness = ReturnType<typeof harness>;

	async function runWaves(h: Harness, over: Partial<Parameters<typeof runMuseCiReview>[0]> = {}) {
		const labels: { add: string[]; remove: string[] }[] = [];
		const { run, calls } = fixRun(FIX_TOUCHES_F3, 12);
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			env: {},
			syncWaveLabels: (changes) => labels.push(changes),
			...over,
		});
		const body = h.verdicts.at(-1)?.body ?? "";
		const fixes = calls.filter((argv) => argv[0] === "env").length;
		return { out, body, labels, fixes, log: parseContinuum(body) };
	}

	const stalled = () =>
		harness({ reviews: [failing], statuses: [status(), status({ headSha: SHA_B })] });
	const nodes = (log: ReviewContinuum | undefined) =>
		log ? foldContinuum(log).map((node) => `${node.id} ${node.state}`) : [];

	test("a finding that survives three fixes waves out to the first surface", async () => {
		const first = await runWaves(stalled());
		expect(first.out.status).toBe("blocked");
		expect(first.out.rounds).toHaveLength(4);
		expect(first.fixes).toBe(3);
		expect(nodes(first.log)).toEqual([
			"round-1 held",
			"fix-1 landed",
			"round-2 held",
			"fix-2 landed",
			"round-3 held",
			"fix-3 landed",
			"round-4 held",
			"wave-1 proposed",
		]);
		expect(first.body).toContain("**Waved to Muse** (`wave-1`)");
		// The wave names the head the loop ended on, not the one the run started on.
		const opened = first.log?.entries.find((e) => e.node === "wave-1" && e.type === "OPEN");
		expect(opened?.head).toBe(first.out.rounds.at(-1)?.headSha);
		expect(opened?.head).not.toBe(first.out.rounds[0]?.headSha);
		expect(first.labels).toEqual([{ add: ["wave:muse"], remove: ["wave:duet", "wave:owner"] }]);
	});

	test("while a wave is open the CI fixer stands down, and a pass lands it", async () => {
		const first = await runWaves(stalled());
		const held = await runWaves(harness({ reviews: [failing], priorVerdict: first.body }));
		expect(held.fixes).toBe(0);
		expect(held.body).toContain("Muse holds this PR (wave-1)");
		expect(nodes(held.log).at(-1)).toBe("round-5 held");

		// A surface pushed a fix: the new head no longer raises the finding.
		const pushed = harness({
			reviews: [pass],
			statuses: [status({ headSha: SHA_B })],
			priorVerdict: held.body,
		});
		const passed = await runWaves(pushed);
		expect(passed.out.status).toBe("armed");
		expect(nodes(passed.log)).toContain("wave-1 landed");
		expect(passed.labels).toEqual([{ add: [], remove: ["wave:muse", "wave:duet", "wave:owner"] }]);
	});

	test("a wave for another surface is carried by its label, not the Muse queue", async () => {
		const h = stalled();
		const texts: (string | undefined)[] = [];
		const postCheck = ((input: { workOrderText?: string }) => {
			texts.push(input.workOrderText);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const out = await runWaves({ ...h, postCheck }, { env: { ULTRATHINK_WAVE_SURFACES: "duet" } });
		expect(out.labels).toEqual([{ add: ["wave:duet"], remove: ["wave:muse", "wave:owner"] }]);
		expect(texts).toEqual([undefined]);
	});

	test("red CI on a passing review waves out", async () => {
		const h = harness({
			reviews: [pass],
			statuses: [status({ checks: "failing" })],
			failedChecks: ["test"],
		});
		const out = await runWaves(h);
		expect(out.out.status).toBe("blocked");
		expect(out.body).toContain("checks_failing: CI checks failing: test");
		expect(out.labels).toEqual([{ add: ["wave:muse"], remove: ["wave:duet", "wave:owner"] }]);
	});

	test("an open PR that conflicts waves out and is not armed", async () => {
		const h = harness({ reviews: [pass], statuses: [status({ mergeable: "CONFLICTING" })] });
		const out = await runWaves(h);
		expect(out.out.status).toBe("blocked");
		expect(out.labels).toEqual([{ add: ["wave:muse"], remove: ["wave:duet", "wave:owner"] }]);
		expect(h.armed).toEqual([]);
	});

	test("a closed PR that conflicts is not waved", async () => {
		const out = await runWaves(
			harness({
				reviews: [pass],
				statuses: [status({ state: "CLOSED", mergeable: "CONFLICTING" })],
			}),
		);
		expect(out.out.status).toBe("blocked");
		expect(out.labels).toEqual([]);
	});

	test("a waiver posted while a surface holds the PR does not count", async () => {
		const first = await runWaves(stalled());
		const waiver = {
			id: 401,
			author: "operator",
			body: "muse-disposition: F-1 waived accepted risk after review",
		};
		const held = await runWaves(harness({ reviews: [failing], priorVerdict: first.body }), {
			readDispositionComments: () => [waiver],
			markerAuthorPermission: () => "admin",
		});
		expect(parseLedgerFromComment(held.body)?.findings[0]?.disposition.status).toBe("open");
		expect(held.body).toContain("posted while a surface held the PR");
	});

	test("a PR labelled muse:no-fix is never waved", async () => {
		const { run: inner } = fixRun();
		const run: Run = (argv, opts) =>
			argv[1] === "pr" && argv.includes("labels")
				? { exitCode: 0, stdout: "muse:no-fix\n", stderr: "" }
				: inner(argv, opts);
		const h = harness({
			reviews: [pass],
			statuses: [status({ checks: "failing" })],
			failedChecks: ["test"],
		});
		const out = await runWaves(h, { run });
		expect(out.body).not.toContain("wave-1");
		expect(out.labels).toEqual([]);
	});

	test("a muse:no-fix PR gets no work order in place of a wave", async () => {
		const { run: inner } = fixRun();
		const run: Run = (argv, opts) =>
			argv[1] === "pr" && argv.includes("labels")
				? { exitCode: 0, stdout: "muse:no-fix\n", stderr: "" }
				: inner(argv, opts);
		const h = harness({ reviews: [(headSha) => result({ score: 3, comments: [], headSha })] });
		const texts: (string | undefined)[] = [];
		const postCheck = ((input: { workOrderText?: string }) => {
			texts.push(input.workOrderText);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const securityStages = () => ({
			stageRuns: [{ stage: "ai-security" as const, status: "failed" as const }],
			raws: [],
			waivers: [],
		});
		const out = await runWaves({ ...h, postCheck }, { run, securityStages });
		expect(texts).toEqual([undefined]);
		expect(out.body).toContain("Not queued for a surface");
	});

	test("the continuum can be switched off", async () => {
		const out = await runWaves(harness({ reviews: [pass] }), {
			env: { ULTRATHINK_REVIEW_CONTINUUM: "off" },
		});
		expect(out.out.status).toBe("armed");
		expect(out.body).not.toContain("Review continuum");
		expect(out.labels).toEqual([]);
	});
});

const ALL_SECURITY_RAN = SECURITY_STAGES_ALL_RAN;

/** `git diff -U0` output: a fix that rewrote src/c.ts line 9. */
const FIX_TOUCHES_C9 =
	"diff --git a/src/c.ts b/src/c.ts\n--- a/src/c.ts\n+++ b/src/c.ts\n@@ -9 +9 @@\n-old\n+new\n";
/** A fix that rewrote src/e.ts line 12: the open finding's file, but not its line (40). */
const FIX_TOUCHES_E12 =
	"diff --git a/src/e.ts b/src/e.ts\n--- a/src/e.ts\n+++ b/src/e.ts\n@@ -12 +12 @@\n-old\n+new\n";
/** A fix that rewrote src/c.ts line 12 and src/d.ts line 20. */
const FIX_TOUCHES_C12_D20 =
	"diff --git a/src/c.ts b/src/c.ts\n--- a/src/c.ts\n+++ b/src/c.ts\n@@ -12 +12 @@\n-old\n+new\n" +
	"diff --git a/src/d.ts b/src/d.ts\n--- a/src/d.ts\n+++ b/src/d.ts\n@@ -20 +20 @@\n-old\n+new\n";

describe("findings ledger + shadow scoring (Greptile-Parity Phase 2)", () => {
	test("rounds reconcile into the ledger: ids bind to comments, the driver score is recorded and gates (Wave 2 flip)", async () => {
		const { run } = fixRun(FIX_TOUCHES_C9);
		const fixedSha = commitSha(1);
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		// The finding got its ledger id, and the fix loop's round bound to it.
		expect(out.rounds[0]?.comments[0]?.findingId).toBe("F-1");
		// Driver score for round 1: one open major = 4/5, where the incumbent said 3/5.
		expect(out.rounds[0]?.driverScore?.score).toBe(4);
		expect(out.rounds[0]?.score).toBe(3);
		// Round 2 raised nothing: the finding is addressed and the driver score is a clean 5/5.
		expect(out.rounds[1]?.driverScore?.score).toBe(5);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Driver score (rubric v2):** 5/5");
		expect(body).toContain("**Findings:** 1 addressed, 0 outstanding");
		const ledger = parseLedgerFromComment(body);
		expect(ledger?.findings).toHaveLength(1);
		expect(ledger?.findings[0]?.id).toBe("F-1");
		expect(ledger?.findings[0]?.disposition.status).toBe("addressed");
		// The line-comment poster was handed the ledger's findings at the final head.
		expect(h.lineCalls).toHaveLength(1);
		expect(h.lineCalls[0]?.headSha).toBe(fixedSha);
		expect(h.lineCalls[0]?.findings.map((f) => f.id)).toEqual(["F-1"]);
	});

	test("the driver score never gates in shadow: a nit-only review the driver scores 5/5 still stops on the incumbent 2/5", async () => {
		const cleanRun: Run = () => ({ exitCode: 0, stdout: "", stderr: "" });
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 2,
						comments: [
							{
								body: "name shadows the outer binding",
								path: "src/c.ts",
								line: 3,
								severity: "nit",
								kind: "simplification",
							},
						],
						headSha,
					}),
			],
		});
		const out = await runMuseCiReview({
			...base,
			run: cleanRun,
			securityStages: ALL_SECURITY_RAN,
			...h,
		});
		expect(out.rounds[0]?.driverScore?.score).toBe(5);
		expect(out.rounds[0]?.driverScore?.openNits).toBe(1);
		expect(out.status).toBe("blocked");
		expect(h.armed).toEqual([]);
	});

	test("a clean re-review does not clear a located finding whose code the fix never touched", async () => {
		// Post-freeze fixture (fix-loop-overtake DESIGN §2.2): the fix commit
		// may only touch the finding's own file, so the "code the fix never
		// touched" case is expressed as the same file at a different line -
		// the assertions below are unchanged.
		const { run } = fixRun(FIX_TOUCHES_E12);
		const fixedSha = commitSha(1);
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "unchecked input reaches exec",
								path: "src/e.ts",
								line: 40,
								severity: "major",
								kind: "security",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		// The reviewer went quiet but src/e.ts was never changed: the finding stays open and the gate holds.
		expect(out.status).toBe("blocked");
		expect(out.rounds[1]?.driverScore?.openMajors).toBe(1);
	});

	test("a later run seeds from the prior verdict's ledger: ids continue and a re-raised finding keeps its id", async () => {
		const priorLedger = createLedger("acme/app", 7);
		reconcileRound(
			priorLedger,
			[
				{
					body: "cache write races on concurrent put",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4 })],
			outcome: { status: "blocked", reason: "held" },
			ledger: priorLedger,
		});
		const { run } = fixRun(FIX_TOUCHES_C12_D20);
		const fixedSha = commitSha(1);
		const h = harness({
			priorVerdict,
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/c.ts",
								line: 12,
								severity: "major",
								kind: "correctness",
							},
							{
								body: "missing await on the flush",
								path: "src/d.ts",
								line: 20,
								severity: "minor",
								kind: "correctness",
							},
						],
						headSha,
					}),
				(headSha) => result({ score: 5, comments: [], headSha }),
			],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, securityStages: ALL_SECURITY_RAN, ...h });
		expect(out.status).toBe("armed");
		// The re-raised finding kept F-1 (at its moved line); the new one took F-2 - no id is ever reused.
		expect(out.rounds[0]?.comments.map((c) => c.findingId)).toEqual(["F-1", "F-2"]);
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger?.nextId).toBe(3);
		expect(ledger?.findings.map((f) => f.id)).toEqual(["F-1", "F-2"]);
		expect(ledger?.findings[0]?.location?.lineStart).toBe(12);
	});
});

describe("KB context interop (Greptile-Parity Phase 3)", () => {
	interface CapturedKbCheck {
		headSha: string;
		review: ReviewResult;
		workOrderText?: string;
		kbRequestText?: string;
	}

	function kbHarness(over: {
		reviews: ((headSha: string) => ReviewResult)[];
		run: Run;
		readKbPack?: () => KbPackHeader | undefined;
	}) {
		const github = { prStatus: () => status() } as unknown as Github;
		let reviewCalls = 0;
		const review = async (headSha: string) =>
			over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
		const checks: CapturedKbCheck[] = [];
		const postCheck = ((input: CapturedKbCheck) => {
			checks.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const verdicts: { prNumber: number; body: string }[] = [];
		const postVerdict = ((input: { prNumber: number; body: string }) => {
			verdicts.push({ prNumber: input.prNumber, body: input.body });
			return { ok: true as const, action: "created" as const, id: 1 };
		}) as unknown as typeof upsertVerdictComment;
		const armAutoMerge = () => ({ ok: true as const, merged: false });
		return {
			github,
			review,
			postCheck,
			postVerdict,
			armAutoMerge,
			checks,
			verdicts,
			run: over.run,
			...(over.readKbPack ? { readKbPack: over.readKbPack } : {}),
		};
	}

	/** Serves the PR file list; every other child succeeds with empty output. */
	function filesRun(files: string[]): Run {
		return (argv) => {
			if (argv[0] === "gh" && argv[1] === "api" && argv[2]?.includes("/files")) {
				return { exitCode: 0, stdout: files.join("\n"), stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
	}

	test("the verdict check carries a KB request for the PR's parts, and the verdict records it", async () => {
		const h = kbHarness({
			reviews: [pass],
			run: filesRun(["src/ship/muse-ci.ts", "src/ship/kb-context.ts", "README.md"]),
		});
		const out = await runMuseCiReview({ ...base, ...h });
		expect(out.status).toBe("armed");
		const request = parseKbRequestMarker(h.checks[0]?.kbRequestText ?? "");
		expect(request?.repo).toBe("acme/app");
		expect(request?.ref).toEqual({ kind: "pull_request", number: 7 });
		expect(request?.head_sha).toBe(SHA_A);
		expect(request?.parts).toEqual([
			{ part: "src/ship", files: ["src/ship/kb-context.ts", "src/ship/muse-ci.ts"] },
			{ part: "(repo root)", files: ["README.md"] },
		]);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**KB context (shadow):** pack requested for 2 part(s)");
		expect(body).toContain("no pack on record yet");
		expect(body).toContain("not fed to the reviewer in Phase 3");
	});

	test("no file list, no request - and the verdict says so instead of inventing one", async () => {
		const downRun: Run = (argv) => {
			if (argv[0] === "gh") return { exitCode: 1, stdout: "", stderr: "api down" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = kbHarness({ reviews: [pass], run: downRun });
		await runMuseCiReview({ ...base, ...h });
		expect(h.checks[0]?.kbRequestText).toBeUndefined();
		expect(h.verdicts[0]?.body ?? "").toContain(
			"no pack requested (the PR's file list was unavailable)",
		);
	});

	test("a pack on record is cited in the verdict and stamps the findings raised under it", async () => {
		const pack: KbPackHeader = {
			repo: "acme/app",
			pr: 7,
			head_sha: "beefbeef",
			as_of: "2026-12-08T06:20:11.000Z",
			corpus_manifest: 997,
			repo_docs: 179,
			coverage: [
				{ part: "src/ship", status: "covered", sources: ["docs", "graph", "memory"] },
				{ part: "(repo root)", status: "none", sources: [] },
			],
		};
		const h = kbHarness({
			reviews: [
				(headSha) =>
					result({
						score: 3,
						comments: [
							{
								body: "cache write races on concurrent put",
								path: "src/ship/c.ts",
								line: 9,
								severity: "major",
								kind: "correctness",
							},
						],
						headSha,
					}),
			],
			run: filesRun(["src/ship/c.ts"]),
			readKbPack: () => pack,
		});
		await runMuseCiReview({ ...base, ...h });
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("Pack on record: assembled 2026-12-08T06:20:11.000Z for head beefbeef");
		expect(body).toContain("corpus manifest 997, 179 docs under this repo's key");
		expect(body).toContain("src/ship: covered (docs, graph, memory); (repo root): no coverage");
		const ledger = parseLedgerFromComment(body);
		expect(ledger?.findings[0]?.kbPackPresent).toBe(true);
	});
});

describe("runMuseCiReview default review closure (hierarchy)", () => {
	const museJsonl = (reviewJson: string): string =>
		`${JSON.stringify({
			payload_type: "run.terminal.completed",
			payload: { terminal: "completed", reason: "completed", text: reviewJson },
		})}\n`;

	/** Runs the driver with NO injected review seam: the default closure under test. Records the posted review. */
	async function runWithClosureEnv() {
		const posted: ReviewResult[] = [];
		const github = { prStatus: () => status() } as unknown as Github;
		const postCheck = ((input: { review: ReviewResult }) => {
			posted.push(input.review);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const postVerdict = (() => ({
			ok: true as const,
			action: "created" as const,
			id: 1,
		})) as unknown as typeof upsertVerdictComment;
		const run: Run = (argv) => {
			if (argv[0] === "muse") {
				return { exitCode: 0, stdout: museJsonl('{"score": 5, "comments": []}'), stderr: "" };
			}
			if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
			if (argv[0] === "git" && argv[1] === "diff")
				return { exitCode: 0, stdout: "diff --git a/f.ts b/f.ts\n+x\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const outcome = await runMuseCiReview({
			...base,
			run,
			github,
			postCheck,
			postVerdict,
			armAutoMerge: () => ({ ok: true as const, merged: false }),
			sleepMs: () => Promise.resolve(),
			failedChecks: () => [],
			readVerdict: () => undefined,
			readKbPack: () => undefined,
			postLineComments: (() => ({ posted: 0, failed: 0 })) as never,
			now: () => 1_000,
		});
		return { outcome, posted };
	}

	/** Pins process.env to muse-token-only hierarchy conditions for one run, then restores it. */
	async function withClosureEnv<T>(
		hierarchy: string | undefined,
		fn: () => Promise<T>,
	): Promise<T> {
		const keys = [
			"MUSE_OAUTH_TOKEN",
			"ULTRATHINK_REVIEW_HIERARCHY",
			"ULTRATHINK_OPENROUTER_KEY",
			"OPENROUTER_API_KEY",
			"ANTHROPIC_API_KEY",
			"DEEPSEEK_API_KEY",
			"QWEN_API_KEY",
			"HOME",
		] as const;
		const saved = new Map(keys.map((key) => [key, process.env[key]]));
		process.env.MUSE_OAUTH_TOKEN = "muse-token-test";
		process.env.HOME = "/nonexistent-ci-home";
		delete process.env.ULTRATHINK_OPENROUTER_KEY;
		delete process.env.OPENROUTER_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		delete process.env.DEEPSEEK_API_KEY;
		delete process.env.QWEN_API_KEY;
		if (hierarchy === undefined) delete process.env.ULTRATHINK_REVIEW_HIERARCHY;
		else process.env.ULTRATHINK_REVIEW_HIERARCHY = hierarchy;
		try {
			return await fn();
		} finally {
			for (const key of keys) {
				const value = saved.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	test("hierarchy on (default): the default closure stamps the winning muse leg", async () => {
		const { outcome, posted } = await withClosureEnv(undefined, runWithClosureEnv);
		expect(outcome.status).toBe("armed");
		expect(posted[0]?.model).toBe("muse-ember-1.1");
		expect(posted[0]?.signalSource).toBe("muse-ember");
	});

	test("ULTRATHINK_REVIEW_HIERARCHY=off pins the single muse reviewer (no stamp)", async () => {
		const { outcome, posted } = await withClosureEnv("off", runWithClosureEnv);
		expect(outcome.status).toBe("armed");
		expect(posted[0]?.model).toBeUndefined();
		expect(posted[0]?.signalSource).toBeUndefined();
	});

	/** One degraded-verdict post captured by the test seams. */
	interface SkippedPost {
		cwd: string;
		repo: string;
		headSha: string;
		reason: string;
	}
	const DEGRADED_HEAD = "0123456789abcdef0123456789abcdef01234567";

	/** `gh pr view --json headRefOid` resolves; every other child no-ops. */
	function degradedSeams(): { run: Run } {
		const run: Run = (argv) => {
			if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ headRefOid: DEGRADED_HEAD }),
					stderr: "",
				};
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		return { run };
	}

	/** Captures every degraded-verdict post and reports success. */
	function captureSkipped(posts: SkippedPost[]): typeof postMuseSkippedCheck {
		const postSkipped = ((input: SkippedPost) => {
			posts.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseSkippedCheck;
		return postSkipped;
	}

	test("main exits 2 when no hierarchy leg has credentials (and when hierarchy is off)", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "7",
			HEAD_REF: "feat/x",
			HOME: "/nonexistent-ci-home",
		};
		const { run } = degradedSeams();
		const posts: SkippedPost[] = [];
		const postSkipped = captureSkipped(posts);
		expect(await main(env, { run, postSkipped })).toBe(2);
		expect(await main({ ...env, ULTRATHINK_REVIEW_HIERARCHY: "off" }, { run, postSkipped })).toBe(
			2,
		);
		// Both gate shapes post exactly one degraded verdict each, never a score.
		expect(posts.length).toBe(2);
		for (const post of posts) {
			expect(post.reason).toMatch(/no (review credentials|Muse OAuth token)/);
			expect(post.headSha).toBe(DEGRADED_HEAD);
			expect(post.repo).toBe("acme/app");
		}
	});

	test("dependabot PRs get an origin-named degraded verdict and still exit 2", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "512",
			HEAD_REF: "dependabot/bun/bun-a2e5fc365e",
			PR_AUTHOR_LOGIN: "dependabot[bot]",
			HOME: "/nonexistent-ci-home",
		};
		const { run } = degradedSeams();
		const posts: SkippedPost[] = [];
		expect(await main(env, { run, postSkipped: captureSkipped(posts) })).toBe(2);
		expect(posts.length).toBe(1);
		// The reason names the Dependabot origin and demands manual review -
		// it is never readable as a passing review.
		expect(posts[0]?.reason).toContain("dependabot[bot]");
		expect(posts[0]?.reason).toContain("manual review required");
		expect(posts[0]?.reason).toContain("no review credentials available for any hierarchy leg");
	});

	test("a named non-dependabot author is recorded in the degraded reason", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "8",
			HEAD_REF: "feat/x",
			PR_AUTHOR_LOGIN: "octocat",
			HOME: "/nonexistent-ci-home",
		};
		const { run } = degradedSeams();
		const posts: SkippedPost[] = [];
		expect(await main(env, { run, postSkipped: captureSkipped(posts) })).toBe(2);
		expect(posts[0]?.reason).toContain("PR author: octocat");
		expect(posts[0]?.reason).not.toContain("Dependabot");
	});

	test("a hostile PR author login cannot inject a workflow command or newline into the degraded surfaces", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "9",
			HEAD_REF: "feat/x",
			PR_AUTHOR_LOGIN: "evil\n::warning::pwned%0A",
			HOME: "/nonexistent-ci-home",
		};
		const { run } = degradedSeams();
		const posts: SkippedPost[] = [];
		const logged: string[] = [];
		const realLog = console.log;
		console.log = (...args: unknown[]) => {
			logged.push(args.join(" "));
		};
		try {
			expect(await main(env, { run, postSkipped: captureSkipped(posts) })).toBe(2);
		} finally {
			console.log = realLog;
		}
		expect(posts[0]?.reason).not.toContain("::warning");
		expect(posts[0]?.reason).toContain("PR author: evilwarningpwned0A");
		const annotation = logged.find((line) =>
			line.startsWith("::error title=Ultrathink Muse Review"),
		);
		expect(annotation).toBeDefined();
		expect(annotation).not.toContain("\n");
		expect(logged.some((line) => line.startsWith("::warning"))).toBe(false);
	});

	test("degraded path without a resolvable head SHA still exits 2 and posts nothing", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "7",
			HEAD_REF: "feat/x",
			HOME: "/nonexistent-ci-home",
		};
		// gh pr view fails (read-only Dependabot token / no gh): the run must
		// stay fail-closed and never fabricate a verdict.
		const run: Run = () => ({ exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
		const posts: SkippedPost[] = [];
		expect(await main(env, { run, postSkipped: captureSkipped(posts) })).toBe(2);
		expect(posts.length).toBe(0);
	});

	test("a failed degraded check post keeps exit 2 (read-only token case)", async () => {
		const env: Record<string, string | undefined> = {
			REPO: "acme/app",
			PR_NUMBER: "512",
			HEAD_REF: "dependabot/bun/bun-a2e5fc365e",
			PR_AUTHOR_LOGIN: "dependabot[bot]",
			HOME: "/nonexistent-ci-home",
		};
		const { run } = degradedSeams();
		const posts: SkippedPost[] = [];
		const postSkipped = ((input: SkippedPost) => {
			posts.push(input);
			return { ok: false as const, error: "HTTP 403: Resource not accessible by integration" };
		}) as unknown as typeof postMuseSkippedCheck;
		expect(await main(env, { run, postSkipped })).toBe(2);
		expect(posts.length).toBe(1);
	});
});
/** Fake panel adapters: every lens ran, the security lens with its trio stages. */
function fakePanelAdapters(): LensAdapter[] {
	const securityRuns = [
		{ stage: "security", status: "ran" as const },
		{ stage: "sca", status: "ran" as const },
		{ stage: "opengrep", status: "ran" as const },
		{ stage: "ai-security", status: "ran" as const },
	];
	const mk = (lens: LensAdapter["lens"]): LensAdapter => ({
		lens,
		estimatedTokens: 10,
		run: async () => ({
			stageRuns: lens === "security" ? securityRuns : [{ stage: lens, status: "ran" as const }],
			raws: [],
		}),
	});
	return [mk("ember"), mk("claude"), mk("security"), mk("kb-context"), mk("adversary")];
}

describe("five-suite shadow wiring (panel/TREX/enforcement/calibration/KB)", () => {
	test("panel skipped without a secret: the review still completes and records it", async () => {
		const { run } = fixRun();
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			...h,
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Panel (shadow):** skipped");
		expect(body).toContain("secret-missing");
	});

	test("panel runs with injected adapters and a secret; merge behaviour is unchanged", async () => {
		const { run } = fixRun();
		const artifacts: string[] = [];
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_PANEL_SECRET: "panel-secret-1234567890" },
			ciSuites: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: (name) => artifacts.push(name),
			},
			...h,
		});
		expect(out.status).toBe("armed");
		expect(h.armed).toEqual([7]);
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Panel (shadow):** ran");
		expect(artifacts).toContain("shadow-1.json");
	});

	test("TREX skipped without a Realm transport, then runs against an injected host", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "muse-ci-trex-"));
		mkdirSync(join(cwd, ".muse"), { recursive: true });
		writeFileSync(
			join(cwd, ".muse", "repro-plan.json"),
			JSON.stringify({
				repo: "acme/app",
				steps: [{ cmd: ["bun", "test"] }],
				timeoutMs: 1000,
				rehearsalRequired: false,
			}),
		);
		const { run } = fixRun();
		const skippedHarness = harness({ reviews: [pass] });
		const skipped = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			...skippedHarness,
		});
		expect(skipped.status).toBe("armed");
		expect(skippedHarness.verdicts[0]?.body ?? "").toContain("realm-transport-missing");

		const artifacts: string[] = [];
		const liveHarness = harness({ reviews: [pass] });
		const live = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: {},
			ciSuites: {
				sandboxHost: createEchoSandboxHost(),
				writeArtifact: (name) => artifacts.push(name),
			},
			...liveHarness,
		});
		expect(live.status).toBe("armed");
		const body = liveHarness.verdicts[0]?.body ?? "";
		expect(body).toContain("**TREX (shadow):** ran");
		expect(body).toContain("reproduced=yes");
		expect(body).toContain("**TREX evidence (shadow):**");
		expect(artifacts).toContain("trex-1.json");
	});

	test("calibration gate is recorded and never blocks, even when it would block", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "muse-ci-cal-"));
		const ledgerPath = join(cwd, "ledger.jsonl");
		let counter = 0;
		const lines = [
			...Array.from({ length: 18 }, () => ({
				headSha: (++counter).toString(16).padStart(7, "0"),
				predictedConfidence: 0.9,
				outcome: "accepted",
				source: "muse",
				model: "muse-ember-1.0",
			})),
			...Array.from({ length: 2 }, () => ({
				headSha: (++counter).toString(16).padStart(7, "0"),
				predictedConfidence: 0.9,
				outcome: "rejected",
				source: "muse",
				model: "muse-ember-1.0",
			})),
		].map((record) => JSON.stringify(record));
		writeFileSync(ledgerPath, lines.join("\n"));
		const { run } = fixRun();
		const h = harness({
			reviews: [(headSha) => result({ score: 5, comments: [], confidence: 0.5, headSha })],
		});
		const out = await runMuseCiReview({
			...base,
			cwd,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_CALIBRATION_LEDGER: ledgerPath },
			...h,
		});
		// Eligible ledger + confidence 0.5 would block under a live gate; shadow wiring only records it.
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**Calibration (shadow):** blocking-recorded");
		expect(body).toContain("does not block");
		expect(body).toContain("**Enforcement:**");
	});

	test("KB feed opt-in records not-fed with injected adapters", async () => {
		const { run } = fixRun();
		const h = harness({ reviews: [pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			securityStages: ALL_SECURITY_RAN,
			env: { MUSE_PANEL_SECRET: "panel-secret-1234567890", MUSE_KB_FEED: "on" },
			ciSuites: {
				panelAdapters: fakePanelAdapters(),
				fetchDiff: () => ({ diff: "diff --git a/f.ts b/f.ts\n+hi\n", base: "main" }),
				writeArtifact: () => undefined,
			},
			...h,
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts[0]?.body ?? "";
		expect(body).toContain("**KB feed:** not fed");
		expect(body).toContain("injected");
	});
});

describe("driver ledger re-adjudication integration (DESIGN §8)", () => {
	test("a minor note closes when the reviewer quotes a line the real diff added", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "total is never checked",
					path: "src/f.ts",
					line: 9,
					severity: "minor",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_B },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_B })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const added = "if (!Number.isFinite(total)) return 0;";
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 5,
						comments: [],
						resolved: [{ id: "F-1", path: "src/f.ts", line: added }],
						headSha,
					}),
			],
			priorVerdict,
		});
		const out = await runMuseCiReview({
			...base,
			run: fixRun(FIX_TOUCHES_F3.replace("+new", `+\t${added}`)).run,
			...h,
			readDispositionComments: () => [],
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts.at(-1)?.body ?? "";
		expect(body).toContain("Closed because the reviewer pointed at the fixing line:");
		expect(parseLedgerFromComment(body)?.findings[0]?.disposition.status).toBe("addressed");
	});

	test("a closed note raised again, reworded, is not counted and the gate passes", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "an empty list spins forever",
					path: "src/f.ts",
					line: 3,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const note = prior.findings[0];
		if (!note) throw new Error("no note");
		note.disposition = {
			status: "waived",
			round: 1,
			by: "owner",
			reason: "accepted: the caller never passes an empty list",
			headSha: SHA_A,
			evidence: "disposition marker in comment 5 by owner",
		};
		prior.appliedDispositionCommentIds = [5];
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const repeat = { body: "loop never ends without items", path: "src/f.ts", line: 3 };
		const h = harness({
			reviews: [
				(headSha) =>
					result({
						score: 4,
						comments: [{ ...repeat, severity: "major", priorId: "F-1" }],
						headSha,
					}),
			],
			priorVerdict,
		});
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => [
				{
					id: 5,
					author: "owner",
					body: "muse-disposition: F-1 waived accepted: the caller never passes an empty list",
				},
			],
			markerAuthorPermission: () => "admin",
		});
		expect(out.status).toBe("armed");
		expect(out.rounds.at(-1)?.comments).toEqual([]);
		expect(out.rounds.at(-1)?.driverScore?.score).toBe(5);
		const body = h.verdicts.at(-1)?.body ?? "";
		expect(body).toContain("so not counted: F-1.");
		expect(parseLedgerFromComment(body)?.findings).toHaveLength(1);
	});

	test("seeded ledger with deleted-file finding and lastRound=3: one run supersedes it at round 4 and rescores", async () => {
		const prior = createLedger("acme/app", 7);
		prior.lastRound = 3;
		reconcileRound(
			prior,
			[
				{
					body: "stale finding on a deleted artifact",
					path: ".muse-review-artifacts/shadow-1.json",
					line: 4,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 3, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const h = harness({ reviews: [pass], priorVerdict });
		const out = await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => [],
			readjudicationSnapshot: () => ({
				changedFiles: ["src/f.ts", ".muse-review-artifacts/shadow-1.json"],
				deletedFiles: [".muse-review-artifacts/shadow-1.json"],
				treeFiles: new Set(["src/f.ts"]),
			}),
		});
		expect(out.status).toBe("armed");
		const body = h.verdicts.at(-1)?.body ?? "";
		expect(body).toContain("Re-adjudicated this run:");
		expect(body).toContain("F-1");
		const parsed = parseLedgerFromComment(body);
		expect(parsed?.findings[0]?.disposition.status).toBe("superseded");
		expect(parsed?.findings[0]?.roundResolved).toBe(4);
		expect(parsed?.lastRound).toBe(4);
		const lastRoundResult = out.rounds.at(-1);
		expect(lastRoundResult?.driverScore?.score).toBe(5);
	});

	test("default snapshot: ls-tree/git show read the reviewed headSha, not cwd HEAD (F-3/F-4/F-5)", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const calls: string[][] = [];
		const run: Run = (argv) => {
			calls.push(argv);
			if (argv[0] === "git" && argv[1] === "ls-tree")
				return { exitCode: 0, stdout: "src/c.ts\0src/weird name.ts\0", stderr: "" };
			if (argv[0] === "git" && argv[1] === "show")
				return { exitCode: 0, stdout: `${Array(100).fill("x").join("\n")}\n`, stderr: "" };
			if (argv[0] === "git" && argv.includes("diff"))
				return { exitCode: 0, stdout: FIX_TOUCHES_C9, stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/files"))
				return { exitCode: 0, stdout: "src/c.ts\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = harness({
			reviews: [pass],
			priorVerdict,
			statuses: [status({ headSha: SHA_B })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		expect(calls.some((a) => a[1] === "ls-tree" && a.includes(SHA_B))).toBe(true);
		expect(calls.some((a) => a[1] === "ls-tree" && a.includes("-z"))).toBe(true);
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(parsed?.findings[0]?.disposition.status).toBe("addressed");
		expect(h.verdicts.at(-1)?.body ?? "").not.toContain("Re-adjudicated this run:");
	});

	test("default gh marker reader: a non-JSON line fails the whole read (F-24)", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const page1 = JSON.stringify({
			id: 401,
			author: "Acme",
			body: "muse-disposition: F-1 waived accepted risk",
		});
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "ls-tree")
				return { exitCode: 0, stdout: "src/c.ts\0", stderr: "" };
			if (argv[0] === "git" && argv[1] === "show")
				return { exitCode: 0, stdout: `${Array(100).fill("x").join("\n")}\n`, stderr: "" };
			if (argv[0] === "gh" && argv[1] === "pr")
				return { exitCode: 0, stdout: "pr-author\n", stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/issues/7/comments"))
				return { exitCode: 0, stdout: `${page1}\nnot-json-line\n`, stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/files"))
				return { exitCode: 0, stdout: "src/c.ts\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = harness({ reviews: [pass], priorVerdict, statuses: [status({ headSha: SHA_B })] });
		await runMuseCiReview({ ...base, run, ...h });
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		// The read failed closed (undefined): the marker on the valid
		// first page was never seen, so nothing was applied or recorded.
		expect(parsed?.findings[0]?.disposition.status).toBe("open");
		expect(parsed?.appliedDispositionCommentIds ?? []).not.toContain(401);
	});

	test("default gh marker reader: @json lines across pages, author case-insensitive (F-6/F-7/F-10; #543 permission resolution)", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const page1 = JSON.stringify({
			id: 401,
			author: "Acme",
			body: "muse-disposition: F-1 waived accepted risk",
		});
		const page2 = JSON.stringify({ id: 402, author: "acme", body: "unrelated follow-up" });
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "ls-tree")
				return { exitCode: 0, stdout: "src/c.ts\0", stderr: "" };
			if (argv[0] === "git" && argv[1] === "show")
				return { exitCode: 0, stdout: `${Array(100).fill("x").join("\n")}\n`, stderr: "" };
			if (argv[0] === "gh" && argv[1] === "pr")
				return { exitCode: 0, stdout: "pr-author\n", stderr: "" };
			// Issue #543: the marker author ("Acme") is authorised by the
			// collaborators permission endpoint resolving "admin" - no
			// longer by matching the repo slug's owner segment.
			if (argv[0] === "gh" && argv[2]?.includes("/collaborators/"))
				return { exitCode: 0, stdout: "admin\n", stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/issues/7/comments"))
				return { exitCode: 0, stdout: `${page1}\n${page2}\n`, stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/files"))
				return { exitCode: 0, stdout: "src/c.ts\n", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = harness({ reviews: [pass], priorVerdict, statuses: [status({ headSha: SHA_B })] });
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(parsed?.findings[0]?.disposition.status).toBe("waived");
		expect(parsed?.appliedDispositionCommentIds).toContain(401);
	});

	test("F-5: one non-JSON diff line does not discard confirmed deletions", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "stale finding on a deleted file",
					path: "src/old.ts",
					line: 3,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const removed = JSON.stringify({
			status: "removed",
			filename: "src/old.ts",
			previous_filename: null,
		});
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "ls-tree")
				return { exitCode: 0, stdout: "src/f.ts\0", stderr: "" };
			if (argv[0] === "gh" && argv[2]?.includes("/files")) {
				if (argv.join(" ").includes("previous_filename"))
					return { exitCode: 0, stdout: `not-json\n${removed}\n`, stderr: "" };
				return { exitCode: 0, stdout: "src/old.ts\nsrc/f.ts\n", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const h = harness({
			reviews: [pass],
			priorVerdict,
			statuses: [status({ headSha: SHA_B })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(parsed?.findings[0]?.disposition.status).toBe("superseded");
	});

	test("F-10 (re-ruled): a rederive throw reopens imported closures and drops their cited applied ids", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const imported = prior.findings[0];
		if (!imported) throw new Error("expected one imported finding");
		imported.disposition = {
			status: "waived",
			round: 1,
			by: "acme",
			reason: "accepted risk after review",
			headSha: SHA_A,
			evidence: "disposition marker in comment 920 by acme",
		};
		imported.roundResolved = 1;
		// 920 is cited by the imported closure; 910 is cited by nothing
		// and is pruned at parse (owner re-ruling 2026-12-18), before
		// rederive ever runs - so only 920 is in play below.
		prior.appliedDispositionCommentIds = [920, 910];
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const h = harness({ reviews: [pass], priorVerdict });
		await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			// F-32: the throw is forced through a body GETTER that throws
			// on access - the same property access production performs -
			// not an impossible undefined body (the production gh reader
			// rejects non-string bodies and returns undefined instead).
			readDispositionComments: () => [
				{
					id: 920,
					author: "acme",
					get body(): string {
						throw new Error("comment body access failed");
					},
				},
			],
			readjudicationSnapshot: () => ({
				changedFiles: ["src/c.ts"],
				treeFiles: new Set(["src/c.ts"]),
			}),
		});
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		const reopened = parsed?.findings.find((f) => f.id === imported.id);
		expect(reopened?.disposition.status).toBe("open");
		// 920 dropped with its reopened closure (fail-closed catch);
		// 910 never entered the run - parse pruned it as uncited.
		expect(parsed?.appliedDispositionCommentIds).not.toContain(920);
		expect(parsed?.appliedDispositionCommentIds).not.toContain(910);
	});

	test("F-4 (re-ruled): failed disposition read - no imported closure stands; its cited id drops for re-application", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const importedF4 = prior.findings[0];
		if (!importedF4) throw new Error("expected one imported finding");
		importedF4.disposition = {
			status: "waived",
			round: 1,
			by: "acme",
			reason: "accepted risk after review",
			headSha: SHA_A,
			evidence: "disposition marker in comment 910 by acme",
		};
		importedF4.roundResolved = 1;
		prior.appliedDispositionCommentIds = [910];
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const h = harness({ reviews: [pass], priorVerdict });
		await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => undefined,
			readjudicationSnapshot: () => ({
				changedFiles: ["src/c.ts"],
				treeFiles: new Set(["src/c.ts"]),
			}),
		});
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		// Owner re-ruling (2026-12-18): on a failed read no imported
		// closure stands unverified - the waived closure reopens, and
		// its cited id drops so the genuine marker re-applies on the
		// next successful read instead of being suppressed by the
		// one-shot record of an unverified closure.
		expect(parsed?.findings[0]?.disposition.status).toBe("open");
		expect(parsed?.appliedDispositionCommentIds).not.toContain(910);
	});

	test("F-5 (re-ruled): uncited imported applied ids are pruned at parse, whatever the read outcome", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		prior.appliedDispositionCommentIds = [910];
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const h = harness({ reviews: [pass], priorVerdict });
		await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => [],
			readjudicationSnapshot: () => ({
				changedFiles: ["src/c.ts"],
				treeFiles: new Set(["src/c.ts"]),
			}),
		});
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		// Owner re-ruling (2026-12-18): the prune point is PARSE. 910 is
		// cited by no finding's marker evidence, so it never enters the
		// run - the empty successful read here proves the read outcome
		// is irrelevant to the prune (the pre-ruling model made a
		// successful rederive read the prune point and a failed read a
		// preservation point; both halves are reversed).
		expect(parsed?.appliedDispositionCommentIds).not.toContain(910);
	});

	test("issue #543: marker authors are authorised by resolved collaborator permission (admin/maintain only)", async () => {
		// Owner ruling 2026-12-18: disposition authors are resolved via
		// the collaborators permission API; only admin/maintain qualify.
		// The pre-fix derivation allowlisted the repo slug's owner
		// segment - the org login on org-owned repos, which no human can
		// author under (the #503 live-proof defect).
		const mkPriorVerdict = () => {
			const prior = createLedger("acme/app", 7);
			reconcileRound(
				prior,
				[
					{
						body: "cache races",
						path: "src/c.ts",
						line: 9,
						severity: "major",
						kind: "correctness",
						provenance: "incumbent",
					},
				],
				{ round: 1, headSha: SHA_A },
			);
			return buildVerdictComment({
				rounds: [result({ score: 4, headSha: SHA_A })],
				outcome: { status: "blocked", reason: "gate" },
				ledger: prior,
			});
		};
		const runWith = async (author: string, permission: string | undefined) => {
			const h = harness({
				reviews: [pass],
				priorVerdict: mkPriorVerdict(),
				statuses: [status({ headSha: SHA_B })],
			});
			await runMuseCiReview({
				...base,
				run: fixRun().run,
				...h,
				readDispositionComments: () => [
					{
						id: 401,
						author,
						body: "muse-disposition: F-1 waived accepted risk after review",
					},
				],
				markerAuthorPermission: () => permission,
			});
			return parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		};
		// admin and maintain qualify.
		expect((await runWith("operator", "admin"))?.findings[0]?.disposition.status).toBe("waived");
		expect((await runWith("maintainer", "maintain"))?.findings[0]?.disposition.status).toBe(
			"waived",
		);
		// An applied marker burns its comment id (idempotence preserved).
		expect((await runWith("operator", "admin"))?.appliedDispositionCommentIds).toContain(401);
		// write/triage/read/none do NOT qualify - the ruling's line.
		for (const permission of ["write", "triage", "read", "none"]) {
			const parsed = await runWith("contributor", permission);
			expect(parsed?.findings[0]?.disposition.status).toBe("open");
			expect(parsed?.appliedDispositionCommentIds ?? []).not.toContain(401);
		}
		// The org login itself resolves "none" on an org-owned repo:
		// the original defect's author shape can never qualify.
		const org = await runWith("acme", "none");
		expect(org?.findings[0]?.disposition.status).toBe("open");
		// Resolution failure (API error / non-collaborator) fails closed,
		// and the ignored marker does not burn its id.
		const failed = await runWith("operator", undefined);
		expect(failed?.findings[0]?.disposition.status).toBe("open");
		expect(failed?.appliedDispositionCommentIds ?? []).not.toContain(401);
	});

	test("issue #543: permission resolution is cached per author per run", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		let calls = 0;
		const h = harness({
			reviews: [pass],
			priorVerdict,
			statuses: [status({ headSha: SHA_B })],
		});
		await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => [
				{
					id: 401,
					author: "operator",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
				{ id: 402, author: "Operator", body: "unrelated follow-up" },
				{ id: 403, author: "operator", body: "another note" },
			],
			markerAuthorPermission: () => {
				calls++;
				return "admin";
			},
		});
		expect(calls).toBe(1);
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(parsed?.findings[0]?.disposition.status).toBe("waived");
	});
	test("issue #543 / F-13: permission is never resolved for authors without a marker line", async () => {
		const prior = createLedger("acme/app", 7);
		reconcileRound(
			prior,
			[
				{
					body: "cache races",
					path: "src/c.ts",
					line: 9,
					severity: "major",
					kind: "correctness",
					provenance: "incumbent",
				},
			],
			{ round: 1, headSha: SHA_A },
		);
		const priorVerdict = buildVerdictComment({
			rounds: [result({ score: 4, headSha: SHA_A })],
			outcome: { status: "blocked", reason: "gate" },
			ledger: prior,
		});
		const resolved: string[] = [];
		const h = harness({
			reviews: [pass],
			priorVerdict,
			statuses: [status({ headSha: SHA_B })],
		});
		await runMuseCiReview({
			...base,
			run: fixRun().run,
			...h,
			readDispositionComments: () => [
				{
					id: 401,
					author: "operator",
					body: "muse-disposition: F-1 waived accepted risk after review",
				},
				{ id: 402, author: "bystander", body: "drive-by comment with no marker" },
				{ id: 403, author: "bystander", body: "another markerless note" },
			],
			markerAuthorPermission: (author: string) => {
				resolved.push(author);
				return "admin";
			},
		});
		expect(resolved).toEqual(["operator"]);
		const parsed = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(parsed?.findings[0]?.disposition.status).toBe("waived");
	});
});

describe("runMuseCiReview review-in-flight guard (fix-loop-overtake DESIGN §1/§3)", () => {
	const fail3 = (headSha: string) => result({ score: 3, comments: [FIXABLE], headSha });
	const pushesOf = (calls: string[][]) =>
		calls.filter((argv) => argv[0] === "git" && argv[1] === "push");

	test("a foreign review in flight defers the push; when it completes, exactly one push follows", async () => {
		const { run, calls } = fixRun();
		const fixedSha = commitSha(1);
		let polls = 0;
		const inFlightReviewRuns = () => {
			polls++;
			return polls <= 1 ? ["999"] : [];
		};
		const h = harness({
			reviews: [fail3, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns,
			prHeadOid: () => SHA_A,
		});
		expect(out.status).toBe("armed");
		expect(pushesOf(calls)).toHaveLength(1);
		expect(polls).toBeGreaterThanOrEqual(2);
		expect(h.verdicts[0]?.body).toContain("deferred 1 cycle(s)");
	});

	test("the run's own in-flight entry never defers it (self-exclusion)", async () => {
		const { run, calls } = fixRun();
		const fixedSha = commitSha(1);
		let polls = 0;
		const inFlightReviewRuns = () => {
			polls++;
			return ["4242"];
		};
		const h = harness({
			reviews: [fail3, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns,
			prHeadOid: () => SHA_A,
			ownRunId: "4242",
		});
		expect(out.status).toBe("armed");
		expect(pushesOf(calls)).toHaveLength(1);
		expect(polls).toBe(1);
		expect(h.verdicts[0]?.body).not.toContain("deferred");
	});

	test("a head that moved during the round abandons the push (expected-head lease)", async () => {
		const { run, calls } = fixRun();
		const h = harness({ reviews: [fail3, pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns: () => [],
			prHeadOid: () => SHA_B,
		});
		expect(out.status).toBe("blocked");
		expect(pushesOf(calls)).toHaveLength(0);
		expect(h.verdicts[0]?.body).toContain(`expected ${SHA_A}`);
		expect(h.verdicts[0]?.body).toContain(`observed ${SHA_B}`);
	});

	test("the deferral budget exhausts into quiescence: hands-off, no push", async () => {
		const { run, calls } = fixRun();
		const h = harness({ reviews: [fail3, pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns: () => ["999"],
			prHeadOid: () => SHA_A,
		});
		expect(out.status).toBe("blocked");
		expect(pushesOf(calls)).toHaveLength(0);
		expect(h.verdicts[0]?.body).toContain("fix loop quiesced: 3 deferred cycles");
		expect(h.verdicts[0]?.body).toContain(SHA_A);
	});

	test("one round's findings land as exactly one commit and one push (batching)", async () => {
		const { run, calls } = fixRun();
		const fixedSha = commitSha(1);
		const twoFindings = (headSha: string) =>
			result({
				score: 3,
				comments: [FIXABLE, { body: "fix this too", path: "src/f.ts", line: 3 }],
				headSha,
			});
		const h = harness({
			reviews: [twoFindings, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		expect(
			calls.filter(
				(argv) => argv[0] === "git" && argv.includes("commit") && !argv.includes("cat-file"),
			),
		).toHaveLength(1);
		expect(pushesOf(calls)).toHaveLength(1);
	});

	test("a finding on the driver's own artifacts is dropped at ingestion and never scored (FM-3)", async () => {
		const { run } = fixRun();
		const fixedSha = commitSha(1);
		const withArtifact = (headSha: string) =>
			result({
				score: 3,
				comments: [
					FIXABLE,
					{ body: "artifact nit", path: ".muse-review-artifacts/shadow-1.json", line: 1 },
				],
				headSha,
			});
		const h = harness({
			reviews: [withArtifact, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger).toBeDefined();
		expect(
			ledger?.findings.some((finding) =>
				finding.location?.path?.includes(".muse-review-artifacts"),
			),
		).toBe(false);
	});

	test("a round whose only findings target review artifacts never runs the fixer (FM-3)", async () => {
		const { run, calls } = fixRun();
		const artifactOnly = (headSha: string) =>
			result({
				score: 3,
				comments: [{ body: "artifact nit", path: ".muse-review-artifacts/shadow-1.json", line: 1 }],
				headSha,
			});
		const h = harness({ reviews: [artifactOnly] });
		await runMuseCiReview({ ...base, run, ...h });
		expect(calls.some((argv) => argv[0] === "env")).toBe(false);
		expect(pushesOf(calls)).toHaveLength(0);
	});

	test("observation failures charge a separate budget from foreign-run deferrals (PR #546 F-4)", async () => {
		const { run, calls } = fixRun();
		const fixedSha = commitSha(1);
		let polls = 0;
		const inFlightReviewRuns = () => {
			polls++;
			if (polls <= 2) return undefined;
			if (polls === 3) return ["999"];
			return [];
		};
		const h = harness({
			reviews: [fail3, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns,
			prHeadOid: () => SHA_A,
		});
		expect(out.status).toBe("armed");
		expect(pushesOf(calls)).toHaveLength(1);
		// Only the foreign-run poll counts as a deferred cycle.
		expect(h.verdicts[0]?.body).toContain("deferred 1 cycle(s)");
		expect(h.verdicts[0]?.body).not.toContain("observation failures");
	});

	test("observation failures alone exhaust into their own quiescence (PR #546 F-4)", async () => {
		const { run, calls } = fixRun();
		const h = harness({ reviews: [fail3, pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns: () => undefined,
			prHeadOid: () => SHA_A,
		});
		expect(out.status).toBe("blocked");
		expect(pushesOf(calls)).toHaveLength(0);
		expect(h.verdicts[0]?.body).toContain("fix loop quiesced: 3 observation failures");
	});

	test("artifact-path variants (./ prefix, traversal) are dropped at ingestion too (PR #546 F-6)", async () => {
		const { run } = fixRun();
		const fixedSha = commitSha(1);
		const withVariants = (headSha: string) =>
			result({
				score: 3,
				comments: [
					FIXABLE,
					{ body: "dot-slash artifact", path: "./.muse-review-artifacts/shadow-2.json", line: 1 },
					{
						body: "traversal artifact",
						path: "src/../.muse-review-artifacts/shadow-3.json",
						line: 1,
					},
					{
						body: "backslash artifact",
						path: ".muse-review-artifacts\\shadow-4.json",
						line: 1,
					},
				],
				headSha,
			});
		const h = harness({
			reviews: [withVariants, pass],
			statuses: [status(), status({ headSha: fixedSha })],
		});
		const out = await runMuseCiReview({ ...base, run, ...h });
		expect(out.status).toBe("armed");
		const ledger = parseLedgerFromComment(h.verdicts[0]?.body ?? "");
		expect(ledger).toBeDefined();
		expect(
			ledger?.findings.some((finding) =>
				finding.location?.path?.includes(".muse-review-artifacts"),
			),
		).toBe(false);
	});

	test("a rejected push fails the round with the cause, pinned to the verified lease (PR #546 F-5)", async () => {
		const inner = fixRun();
		const pushAttempts: string[][] = [];
		const run: Run = (argv) => {
			if (argv[0] === "git" && argv[1] === "push") {
				pushAttempts.push(argv);
				return { exitCode: 1, stdout: "", stderr: "stale info: lease rejected" };
			}
			return inner.run(argv);
		};
		const h = harness({ reviews: [fail3, pass] });
		const out = await runMuseCiReview({
			...base,
			run,
			...h,
			inFlightReviewRuns: () => [],
			prHeadOid: () => SHA_A,
		});
		expect(out.status).not.toBe("armed");
		expect(pushAttempts).toHaveLength(1);
		expect(pushAttempts[0]?.join(" ")).toContain(`--force-with-lease=refs/heads/feat/x:${SHA_A}`);
		expect(h.verdicts[0]?.body).toContain("git push of fix round 1 failed");
		// Another push won the race: no surface is waved in for that.
		const log = parseContinuum(h.verdicts[0]?.body ?? "");
		expect(log).toBeDefined();
		expect(log?.entries.some((e) => e.node.startsWith("wave-"))).toBe(false);
	});
});

describe("failedCheckNamesWithGh (PR #558 F-6)", () => {
	// The merge-held evidence list derives from the statusCheckRollup via
	// the same classification the gate uses - pinned here at the command
	// level: gate checks excluded by provenance, cancelled/timed-out
	// counted as failures, gh failure yields [].
	const rollup = [
		{
			__typename: "CheckRun",
			name: "Ultrathink Muse Review",
			workflowName: "ci",
			status: "COMPLETED",
			conclusion: "ACTION_REQUIRED",
			detailsUrl: "https://github.com/swcstudiospace/Omega-Prime/runs/154802940254",
			startedAt: "2026-12-18T00:46:35Z",
			completedAt: "2026-12-18T00:46:35Z",
		},
		{
			__typename: "CheckRun",
			name: "slow suite",
			workflowName: "ci",
			status: "COMPLETED",
			conclusion: "TIMED_OUT",
			detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
		},
		{
			__typename: "CheckRun",
			name: "green suite",
			workflowName: "ci",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			detailsUrl: "https://github.com/o/r/actions/runs/1/job/3",
		},
	];
	const runReturning =
		(stdout: string, exitCode = 0): Run =>
		() => ({ exitCode, stdout, stderr: "" });

	test("names come from the rollup classification, gate check excluded", () => {
		const names = failedCheckNamesWithGh({
			run: runReturning(JSON.stringify({ statusCheckRollup: rollup })),
			cwd: "/unused",
			prNumber: 147,
		});
		expect(names).toEqual(["slow suite"]);
	});

	test("a failed gh call yields no names", () => {
		const names = failedCheckNamesWithGh({
			run: runReturning("", 1),
			cwd: "/unused",
			prNumber: 147,
		});
		expect(names).toEqual([]);
	});
});

describe("main env wiring: drift note + reviewer SHA", () => {
	test("accepts the exact templates the reference workflow emits", () => {
		const workflow = readFileSync(
			join(import.meta.dir, "..", "..", "docs", "examples", "muse-review-caller.yml"),
			"utf8",
		);
		const templates = [...workflow.matchAll(/^\s*drift="([^"]+)"$/gm)].map((m) => m[1] ?? "");
		expect(templates).toHaveLength(2);
		for (const template of templates) {
			const emit = (base: string, local: string) =>
				template
					.replace("${base_pin}", base)
					.replace("${base_sha}", base)
					.replace("${local_pin}", local);
			expect(parseConfigDriftNote(emit(SHA_A, SHA_B))).toBe(emit(SHA_A, SHA_B));
		}
		const stale = templates.find((t) => t.includes("${base_pin}")) ?? "";
		const invalid = stale.replace("${base_pin}", SHA_A).replace("${local_pin}", "invalid");
		expect(parseConfigDriftNote(`  ${invalid}\n`)).toBe(invalid);
	});

	test("drops absent, malformed, and injected drift values", () => {
		const valid = `reviewer resolved from the PR base branch (pin ${SHA_A}) because the executing caller's pin (${SHA_B}) is stale`;
		expect(parseConfigDriftNote(valid)).toBe(valid);
		expect(parseConfigDriftNote(undefined)).toBeUndefined();
		expect(parseConfigDriftNote("   ")).toBeUndefined();
		expect(parseConfigDriftNote(valid.replace(SHA_B, "main"))).toBeUndefined();
		expect(parseConfigDriftNote(valid.replace(SHA_A, "A".repeat(40)))).toBeUndefined();
		expect(parseConfigDriftNote(`${valid}\n**Merged:** yes`)).toBeUndefined();
		expect(parseConfigDriftNote(`trust me: ${valid}`)).toBeUndefined();
	});

	test("reviewer SHA is git's 40-hex HEAD, else undefined", () => {
		expect(readReviewerSha(() => `${SHA_A}\n`)).toBe(SHA_A);
		expect(readReviewerSha(() => "not-a-sha\n")).toBeUndefined();
		// A fixed mixed-case literal: its lowercase form is accepted, so the
		// rejection below is proven to come from the case check alone.
		const mixedCase = "0123456789ABCDEFabcdef0123456789ABCDEF01";
		expect(readReviewerSha(() => mixedCase.toLowerCase())).toBe(mixedCase.toLowerCase());
		expect(readReviewerSha(() => mixedCase)).toBeUndefined();
		expect(
			readReviewerSha(() => {
				throw new Error("git: not a repository");
			}),
		).toBeUndefined();
		// Default seam reads this checkout's own HEAD.
		const own = readReviewerSha();
		if (own !== undefined) expect(own).toMatch(/^[0-9a-f]{40}$/);
	});
});

describe("findings return (owner review-flow ruling, 2026-12-29)", () => {
	interface ReturnCheck {
		headSha: string;
		review: ReviewResult;
		workOrderText?: string;
	}

	function returnHarness(over: {
		reviews: ((headSha: string) => ReviewResult)[];
		statuses?: PrStatus[];
		priorVerdict?: string;
		run: Run;
	}) {
		const statuses = over.statuses ?? [status({ author: "ove-author" })];
		let statusCalls = 0;
		const github = {
			prStatus: () => statuses[Math.min(statusCalls++, statuses.length - 1)],
		} as unknown as Github;
		let reviewCalls = 0;
		const review = async (headSha: string) =>
			over.reviews[Math.min(reviewCalls++, over.reviews.length - 1)]?.(headSha) as ReviewResult;
		const checks: ReturnCheck[] = [];
		const postCheck = ((input: ReturnCheck) => {
			checks.push(input);
			return { ok: true as const };
		}) as unknown as typeof postMuseCheck;
		const verdicts: { prNumber: number; body: string }[] = [];
		const postVerdict = ((input: { prNumber: number; body: string }) => {
			verdicts.push({ prNumber: input.prNumber, body: input.body });
			return { ok: true as const, action: "created" as const, id: 1 };
		}) as unknown as typeof upsertVerdictComment;
		const armed: number[] = [];
		const armAutoMerge = (input: { prNumber: number }) => {
			armed.push(input.prNumber);
			return { ok: true as const, merged: false };
		};
		const bundles: string[] = [];
		const postComment = (body: string) => {
			bundles.push(body);
			return { ok: true as const };
		};
		return {
			github,
			review,
			postCheck,
			postVerdict,
			armAutoMerge,
			checks,
			verdicts,
			armed,
			bundles,
			postComment,
			sleepMs: () => Promise.resolve(),
			failedChecks: () => [],
			readVerdict: () => over.priorVerdict,
			run: over.run,
		};
	}

	const stillFailing = (headSha: string) => result({ score: 3, comments: [FIXABLE], headSha });

	/** fixRun's scripted git, with HEAD read as the fix-up push's head. */
	function runAtB(): Run {
		const inner = fixRun().run;
		return (argv, opts) => {
			if (argv[0] === "git" && argv.includes("rev-parse"))
				return { exitCode: 0, stdout: `${SHA_B}\n`, stderr: "" };
			return inner(argv, opts);
		};
	}

	/** Runs a PR into the round cap and returns the verdict body whose ledger carries the return. */
	async function capReturnVerdict(): Promise<string> {
		const { run } = fixRun(FIX_TOUCHES_F3, 12);
		const h = returnHarness({ reviews: [stillFailing], run });
		await runMuseCiReview({ ...base, ...h, maxRounds: 2 });
		return h.verdicts.at(-1)?.body ?? "";
	}

	test("cap-hit returns the findings to the originating session instead of escalating", async () => {
		const { run } = fixRun(FIX_TOUCHES_F3, 12);
		const h = returnHarness({ reviews: [stillFailing], run });
		const outcome = await runMuseCiReview({ ...base, ...h, maxRounds: 2 });
		expect(outcome.status).not.toBe("armed");
		expect(h.armed).toEqual([]);
		// The bundle posted once, addressed to the PR author: the scripted
		// git author is fixture filler, so the session identity falls back.
		expect(h.bundles).toHaveLength(1);
		expect(h.bundles[0]).toContain("muse:findings-returned:v1");
		expect(h.bundles[0]).toContain("ove-author");
		expect(h.bundles[0]).toContain("**F-1**");
		expect(h.bundles[0]).toContain("fix this");
		// No Session Lane work order was marked on any posted check.
		expect(h.checks.length).toBeGreaterThan(0);
		expect(h.checks.every((check) => check.workOrderText === undefined)).toBe(true);
		// The verdict comment's ledger carries the findings-returned record.
		const body = h.verdicts.at(-1)?.body ?? "";
		expect(body).toContain("findings-returned");
		const ledger = parseLedgerFromComment(body);
		expect(ledger?.findingsReturn).toMatchObject({
			round: 2,
			findingIds: ["F-1"],
			addressedTo: "ove-author",
			addressedVia: "pr-author",
		});
		expect(ledger?.findingsReturn?.finalScore).toBeUndefined();
	});

	test("a fix-up push after the return is scored once, recorded exactly, and armed on green CI below 5/5", async () => {
		const priorVerdict = await capReturnVerdict();
		const h = returnHarness({
			reviews: [(headSha) => result({ score: 4, comments: [FIXABLE], headSha })],
			statuses: [status({ headSha: SHA_B, checks: "passing" })],
			priorVerdict,
			run: runAtB(),
		});
		const outcome = await runMuseCiReview({ ...base, ...h });
		expect(outcome.status).toBe("armed");
		expect(h.armed).toEqual([7]);
		if (outcome.status === "armed")
			expect(outcome.reason).toContain("final score 4/5 recorded after findings return");
		const body = h.verdicts.at(-1)?.body ?? "";
		expect(body).toContain("Final scoring pass");
		const ledger = parseLedgerFromComment(body);
		// One open major under rubric v2 is a 4/5, recorded exactly as achieved.
		expect(ledger?.findingsReturn?.finalScore).toMatchObject({ score: 4, headSha: SHA_B });
	});

	test("the bundle addresses the originating session when the head's commit author names it", async () => {
		const { run: scripted } = fixRun(FIX_TOUCHES_F3, 12);
		const run: Run = (argv, opts) => {
			// Only the addressee lookup asks git for the bare author name;
			// the fix loop's fingerprint asks for tree+author together.
			if (argv[0] === "git" && argv.includes("--format=%an"))
				return { exitCode: 0, stdout: "Ove Session\n", stderr: "" };
			return scripted(argv, opts);
		};
		const h = returnHarness({ reviews: [stillFailing], run });
		await runMuseCiReview({ ...base, ...h, maxRounds: 2 });
		expect(h.bundles).toHaveLength(1);
		expect(h.bundles[0]).toContain("the originating session (Ove Session)");
		const ledger = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(ledger?.findingsReturn).toMatchObject({
			addressedTo: "Ove Session",
			addressedVia: "session",
		});
	});

	test("a fix-up push with red CI stays blocked even with the final score recorded", async () => {
		const priorVerdict = await capReturnVerdict();
		const h = returnHarness({
			reviews: [(headSha) => result({ score: 4, comments: [FIXABLE], headSha })],
			statuses: [status({ headSha: SHA_B, checks: "failing" })],
			priorVerdict,
			run: runAtB(),
		});
		const outcome = await runMuseCiReview({ ...base, ...h });
		expect(outcome.status).toBe("blocked");
		expect(h.armed).toEqual([]);
		if (outcome.status === "blocked") expect(outcome.reason).toContain("CI checks failing");
		const ledger = parseLedgerFromComment(h.verdicts.at(-1)?.body ?? "");
		expect(ledger?.findingsReturn?.finalScore).toMatchObject({ score: 4, headSha: SHA_B });
	});
});
