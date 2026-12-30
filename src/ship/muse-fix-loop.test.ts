// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { attemptPhase, type PhaseName } from "../workflow/phase-loop.ts";
import { fileStore } from "../workflow/phase-loop-store.ts";
import { runShip, type ShipDeps } from "./cli.ts";
import type { Github } from "./github.ts";
import {
	fixMuseFindings,
	FIX_LOOP_MAX_ROUNDS_DEFAULT,
	FIX_LOOP_MAX_ROUNDS_ENV,
	MUSE_FIX_BOT_AUTHOR,
	museFixPrompt,
	runMuseFixLoop,
	resolveFixLoopMaxRounds,
} from "./muse-fix-loop.ts";
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import { MUSE_REVIEW_MODEL, usesMuseReviewer } from "./muse-review.ts";
import { readShip, writeShip } from "./state.ts";
import {
	DEFAULT_SHIP_CONFIG,
	type PrRef,
	type ReviewComment,
	type ReviewResult,
	type Run,
	type ShipConfig,
} from "./types.ts";

const TEST_OAUTH_TOKEN = "muse-oauth-test-token-abcdef123456";
let savedOAuthToken: string | undefined;
beforeEach(() => {
	savedOAuthToken = process.env[MUSE_OAUTH_TOKEN_ENV];
	process.env[MUSE_OAUTH_TOKEN_ENV] = TEST_OAUTH_TOKEN;
});
afterEach(() => {
	if (savedOAuthToken === undefined) delete process.env[MUSE_OAUTH_TOKEN_ENV];
	else process.env[MUSE_OAUTH_TOKEN_ENV] = savedOAuthToken;
});
const DIFF = "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";

/** Wraps the review JSON the way `muse exec --json` emits it: the terminal-completed event's text. */
const museJsonl = (reviewJson: string): string =>
	`${JSON.stringify({ payload_type: "run.terminal.completed", payload: { terminal: "completed", text: reviewJson } })}\n`;

const completed = (score: number, bodies: string[], headSha = "h0"): ReviewResult => ({
	source: "cli",
	status: "completed",
	score,
	comments: bodies.map((body) => ({ body })),
	headSha,
	at: 1,
});

/** The merge gate's review side with the ship defaults: 5/5 with no open comments. */
const passes = (result: ReviewResult): boolean =>
	result.status === "completed" && (result.score ?? 0) >= 5 && result.comments.length === 0;

describe("runMuseFixLoop", () => {
	test("returns the passing first review without fixing", async () => {
		let fixes = 0;
		let reviews = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(5, [], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () => {
				reviews++;
				return completed(5, [], "hx");
			},
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "hx", committed: true };
			},
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.rounds).toHaveLength(1);
		expect(outcome.attempts).toEqual([
			{ at: 7, step: "review", headSha: "h0", outcome: "passed", score: 5 },
		]);
		expect(outcome.headSha).toBe("h0");
		expect(fixes).toBe(0);
		expect(reviews).toBe(0);
	});

	test("fixes once and stops at the first passing re-review", async () => {
		const fixCalls: { findings: ReviewComment[]; headSha: string; round: number }[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: unchecked input"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async (findings, headSha, round) => {
				fixCalls.push({ findings, headSha, round });
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.rounds.map((round) => round.headSha)).toEqual(["h0", "h1"]);
		expect(outcome.attempts.map((attempt) => attempt.outcome)).toEqual(["needs-fixes", "passed"]);
		expect(outcome.headSha).toBe("h1");
		expect(fixCalls).toHaveLength(1);
		expect(fixCalls[0]).toMatchObject({ headSha: "h0", round: 1 });
		expect(fixCalls[0]?.findings.map((finding) => finding.body)).toEqual([
			"src/x.ts: unchecked input",
		]);
	});

	test("never consults stop once a round passes", async () => {
		let asked = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: unchecked input"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => ({ ok: true, headSha: "h1", committed: true }),
			passes,
			stop: () => {
				asked++;
				return asked > 1 ? "handed off" : undefined;
			},
		});
		expect(outcome.status).toBe("passed");
		expect(asked).toBe(1);
	});

	test("runs past 10 rounds while productive under a raised cap, then stops when the fixer commits nothing", async () => {
		const reviewCalls: string[] = [];
		const fixCalls: string[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: still broken"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 25,
			review: async (headSha) => {
				reviewCalls.push(headSha);
				return completed(4, ["src/x.ts: still broken"], headSha);
			},
			fix: async (_findings, headSha, round) => {
				fixCalls.push(headSha);
				if (round > 12) return { ok: true, headSha, committed: false };
				return { ok: true, headSha: `h${round}`, committed: true };
			},
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toMatch(/committed no changes/);
		// Under the raised cap: 12 productive fix rounds ran (initial + 12 re-reviews).
		expect(outcome.rounds).toHaveLength(13);
		expect(outcome.attempts).toHaveLength(13);
		expect(reviewCalls).toHaveLength(12);
		expect(fixCalls).toHaveLength(13);
		expect(outcome.attempts.every((attempt) => attempt.outcome === "needs-fixes")).toBe(true);
	});

	test("stops when a fix returns to an already-reviewed head (cycling)", async () => {
		const reviewCalls: string[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: still broken"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => {
				reviewCalls.push(headSha);
				return completed(4, ["src/x.ts: still broken"], headSha);
			},
			fix: async (_findings, _headSha, round) => ({
				ok: true,
				headSha: round === 1 ? "h1" : "h0",
				committed: true,
			}),
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toMatch(/cycling/);
		expect(outcome.rounds).toHaveLength(2);
		expect(reviewCalls).toEqual(["h1"]);
	});

	test("passes on a late round under a raised cap", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: still broken"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 25,
			review: async (headSha) =>
				headSha === "h11"
					? completed(5, [], headSha)
					: completed(4, ["src/x.ts: still broken"], headSha),
			fix: async (_findings, _headSha, round) => ({
				ok: true,
				headSha: `h${round}`,
				committed: true,
			}),
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.rounds).toHaveLength(12);
		expect(outcome.headSha).toBe("h11");
	});

	test("stops when the fixer commits nothing", async () => {
		let fixes = 0;
		let reviews = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: unchecked input"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () => {
				reviews++;
				return completed(5, [], "hx");
			},
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h0", committed: false };
			},
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toMatch(/no changes/);
		expect(outcome.rounds).toHaveLength(1);
		expect(outcome.attempts).toHaveLength(1);
		expect(fixes).toBe(1);
		expect(reviews).toBe(0);
	});

	test("stops when the fixer fails", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: unchecked input"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => ({ ok: false, error: "muse fix failed (exit 1): boom" }),
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toBe("muse fix failed (exit 1): boom");
		expect(outcome.rounds).toHaveLength(1);
	});

	test("stops when a re-review fails", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: unchecked input"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => ({
				source: "cli",
				status: "failed",
				score: null,
				comments: [],
				headSha,
				error: "git diff failed: nope",
				at: 7,
			}),
			fix: async (_findings, _headSha, round) => ({
				ok: true,
				headSha: `h${round}`,
				committed: true,
			}),
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.rounds).toHaveLength(2);
		expect(outcome.attempts.map((attempt) => attempt.outcome)).toEqual(["needs-fixes", "failed"]);
	});

	test("attempts carry one audit line per round", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(3, ["a.ts: first"], "h0"),
			headSha: "h0",
			now: () => 9,
			review: async (headSha) => completed(5, [], headSha),
			fix: async () => ({ ok: true, headSha: "h9", committed: true }),
			passes,
			detail: (result) => result.error ?? `score ${result.score}/5`,
		});
		expect(outcome.attempts).toEqual([
			{
				at: 9,
				step: "review",
				headSha: "h0",
				outcome: "needs-fixes",
				score: 3,
				detail: "score 3/5",
			},
			{ at: 9, step: "review", headSha: "h9", outcome: "passed", score: 5, detail: "score 5/5" },
		]);
	});
});

describe("runMuseFixLoop tree fingerprints", () => {
	const TREES: Record<string, string> = {
		h0: "a".repeat(40),
		h1: "b".repeat(40),
		h2: "a".repeat(40), // a different commit that restores h0's content
		h3: "c".repeat(40),
	};
	const AUTHORS: Record<string, string> = {
		h0: "dev",
		h1: "muse-code-review[bot]",
		h2: "hygiene-tool",
		h3: "muse-code-review[bot]",
	};
	/** A git seam answering `git show -s --format=%T%n%an <sha>` from the tables, or failing every call. */
	const gitRun =
		(answerable: boolean): Run =>
		(argv) => {
			const sha = argv[4] ?? "";
			if (!answerable || argv[1] !== "show" || !TREES[sha])
				return { exitCode: 128, stdout: "", stderr: "fatal" };
			return { exitCode: 0, stdout: `${TREES[sha]}\n${AUTHORS[sha]}\n`, stderr: "" };
		};

	test("alternating actors: a new commit with an already-reviewed tree stops the loop as cycling, naming every actor in it", async () => {
		const reviewed: string[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			run: gitRun(true),
			initial: completed(4, ["src/x.ts: gitignore rule"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) => {
				reviewed.push(headSha);
				return completed(4, ["src/x.ts: gitignore rule"], headSha);
			},
			fix: async (_findings, _headSha, round) => ({
				ok: true,
				headSha: round === 1 ? "h1" : "h2",
				committed: true,
			}),
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toMatch(/cycling/);
		// Every actor in the cycle is named, including the one between the endpoints.
		expect(outcome.reason).toContain(
			"actors in the cycle: dev, muse-code-review[bot], hygiene-tool",
		);
		// h2 is never reviewed: its content was already judged at h0.
		expect(reviewed).toEqual(["h1"]);
	});

	test("non-Latin author names survive sanitising while markup and control characters do not", async () => {
		const AUTHORS_BACKUP = { ...AUTHORS };
		AUTHORS.h1 = "张三 José <b>x</b>\u0007";
		try {
			const outcome = await runMuseFixLoop({
				cwd: "/repo",
				run: gitRun(true),
				initial: completed(4, ["a"], "h0"),
				headSha: "h0",
				now: () => 7,
				review: async (headSha) => completed(4, ["a"], headSha),
				fix: async (_f, _h, round) => ({
					ok: true,
					headSha: round === 1 ? "h1" : "h2",
					committed: true,
				}),
				passes,
			});
			expect(outcome.reason).toContain("张三 José bxb");
			expect(outcome.reason).not.toContain("<");
			expect(outcome.reason).not.toContain("\u0007");
		} finally {
			Object.assign(AUTHORS, AUTHORS_BACKUP);
		}
	});

	test("an honest loop whose every round changes the content keeps going and can pass", async () => {
		const heads = ["h1", "h3"];
		let n = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			run: gitRun(true),
			initial: completed(4, ["a"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) =>
				headSha === "h3" ? completed(5, [], headSha) : completed(4, ["b"], headSha),
			fix: async () => ({ ok: true, headSha: heads[n++] ?? "h3", committed: true }),
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.rounds).toHaveLength(3);
	});

	test("when git cannot fingerprint a head the guard fails open: no false cycle, the SHA check still applies", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			run: gitRun(false),
			initial: completed(4, ["a"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async (headSha) =>
				headSha === "h2" ? completed(5, [], headSha) : completed(4, ["b"], headSha),
			fix: async (_f, _h, round) => ({
				ok: true,
				headSha: round === 1 ? "h1" : "h2",
				committed: true,
			}),
			passes,
		});
		expect(outcome.status).toBe("passed");
	});
});

describe("museFixPrompt", () => {
	test("names every finding, the head, and forbids committing", () => {
		const prompt = museFixPrompt([{ body: "src/x.ts: unchecked input\nsecond line" }], "abc123", 2);
		expect(prompt).toContain("Round 2");
		expect(prompt).toContain("abc123");
		expect(prompt).toContain("- src/x.ts: unchecked input");
		expect(prompt).toContain("Do not commit");
	});

	test("findings with ledger ids are handed to the fixer by id", () => {
		const prompt = museFixPrompt(
			[{ body: "src/x.ts: unchecked input", findingId: "F-3" }],
			"abc123",
			2,
		);
		expect(prompt).toContain("- [F-3] src/x.ts: unchecked input");
	});
});

describe("fixMuseFindings", () => {
	const authorOf = (argv: string[], key: string): string | undefined =>
		argv.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);

	function fixRun(opts: {
		statusOut: string;
		museExit?: number;
		ompExit?: number;
		qwenExit?: number;
		commitExit?: number;
		stagedOut?: string;
		biomeExit?: number;
	}) {
		const calls: string[][] = [];
		let prompt = "";
		const run: Run = (argv) => {
			calls.push(argv);
			if (argv[0] === "env") {
				const file = argv[argv.indexOf("--prompt-file") + 1] ?? "";
				try {
					prompt = readFileSync(file, "utf8");
				} catch {
					prompt = "";
				}
				const binary = ["muse", "omp", "qwen"].find((name) => argv.includes(name));
				const exit =
					binary === "omp" ? opts.ompExit : binary === "qwen" ? opts.qwenExit : opts.museExit;
				if (exit !== undefined && exit !== 0) {
					return { exitCode: exit, stdout: "", stderr: "boom" };
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: opts.statusOut, stderr: "" };
			}
			if (argv[0] === "git" && (argv[1] === "add" || argv[1] === "ls-files")) {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "diff") {
				return { exitCode: 0, stdout: opts.stagedOut ?? "src/x.ts\0", stderr: "" };
			}
			if (argv[0] === "node_modules/.bin/biome") {
				return { exitCode: opts.biomeExit ?? 0, stdout: "", stderr: "lint error" };
			}
			if (argv[0] === "git" && argv.includes("commit")) {
				if (opts.commitExit !== undefined && opts.commitExit !== 0) {
					return { exitCode: opts.commitExit, stdout: "", stderr: "hook declined" };
				}
				return { exitCode: 0, stdout: "[ship def4567] fix", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "rev-parse") {
				return { exitCode: 0, stdout: "def456\n", stderr: "" };
			}
			throw new Error(`unexpected argv ${argv.join(" ")}`);
		};
		return { run, calls, prompt: () => prompt };
	}

	const input = {
		cwd: "/repo",
		findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		headSha: "abc123",
		round: 1,
		timeoutMs: 1000,
	};

	test("commits fixer changes as github-actions[bot] by default", async () => {
		const { run, calls, prompt } = fixRun({ statusOut: " M src/x.ts\0" });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "muse" });
		const muse = calls.find((argv) => argv[0] === "env");
		expect(muse?.slice(0, -1)).toEqual([
			"env",
			"ULTRATHINK_CHILD=1",
			"muse",
			"exec",
			"--json",
			"--disable-shell",
			"--disable-web-tools",
			"--disable-request-user-input",
			"--approval-mode",
			"never",
			"--max-model-steps",
			"20",
			"--model",
			MUSE_REVIEW_MODEL,
			"--reasoning-effort",
			DEFAULT_MUSE_CONFIG.reasoningEffort,
			"--prompt-file",
		]);
		expect(muse).not.toContain("--disable-write");
		expect(prompt()).toContain("src/x.ts: unchecked input");
		expect(prompt()).toContain("abc123");
		const commit = calls.find((argv) => argv[0] === "git" && argv.includes("commit"));
		expect(authorOf(commit ?? [], "user.name")).toBe(MUSE_FIX_BOT_AUTHOR.name);
		expect(authorOf(commit ?? [], "user.email")).toBe(MUSE_FIX_BOT_AUTHOR.email);
		expect(commit?.at(-1)).toBe("ship: address muse review findings (round 1)");
	});

	test("formats exactly the staged files with the checkout's biome before committing", async () => {
		const { run, calls } = fixRun({
			statusOut: " M src/x.ts\0",
			stagedOut: "src/x.ts\0dir/b.tsx\0",
		});
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toMatchObject({ ok: true, committed: true });
		const kinds = calls
			.filter((argv) => argv[0] !== "env")
			.map((argv) => (argv.includes("commit") ? "commit" : `${argv[0]} ${argv[1]}`));
		expect(kinds).toEqual([
			"git ls-files",
			"git status",
			"git add",
			"git diff",
			"node_modules/.bin/biome check",
			"git add",
			"commit",
			"git rev-parse",
		]);
		const biome = calls.find((argv) => argv[0] === "node_modules/.bin/biome");
		expect(biome?.slice(-3)).toEqual(["--", "src/x.ts", "dir/b.tsx"]);
	});

	test("unfixable lint errors from biome do not block the fix commit", async () => {
		const { run } = fixRun({ statusOut: " M src/x.ts\0", biomeExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toMatchObject({ ok: true, committed: true });
	});

	test("honors a configured commit identity", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0" });
		const result = await fixMuseFindings({
			...input,
			run,
			author: { name: "Ada", email: "ada@example.invalid" },
		});
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "muse" });
		const commit = calls.find((argv) => argv[0] === "git" && argv.includes("commit"));
		expect(authorOf(commit ?? [], "user.name")).toBe("Ada");
		expect(authorOf(commit ?? [], "user.email")).toBe("ada@example.invalid");
	});

	test("returns the head unchanged when the fixer changed nothing", async () => {
		const { run, calls } = fixRun({ statusOut: "" });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "abc123", committed: false, fixer: "muse" });
		expect(calls.some((argv) => argv[1] === "add" || argv.includes("commit"))).toBe(false);
	});

	test("falls back to omp when the muse fixer exits non-zero", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0", museExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "omp" });
		const omp = calls.find((argv) => argv.includes("omp"));
		expect(omp?.[0]).toBe("env");
		expect(omp).toContain("ULTRATHINK_CHILD=1");
		expect(omp).toContain("--approval-mode");
		expect(omp?.at(-1)).toBe("yolo");
		expect(omp?.join(" ")).toContain("src/x.ts: unchecked input");
	});

	test("falls back to qwen when muse and omp both fail", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0", museExit: 1, ompExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "qwen" });
		const qwen = calls.find((argv) => argv.includes("qwen"));
		expect(qwen).toContain("ULTRATHINK_CHILD=1");
		expect(qwen?.[qwen.indexOf("--approval-mode") + 1]).toBe("auto-edit");
	});

	test("fails naming every fixer when all transports exit non-zero", async () => {
		const { run } = fixRun({ statusOut: " M src/x.ts\0", museExit: 1, ompExit: 1, qwenExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("muse fix failed (exit 1): boom");
			expect(result.error).toContain("omp fix failed (exit 1): boom");
			expect(result.error).toContain("qwen fix failed (exit 1): boom");
		}
	});

	test("fails when the commit is refused", async () => {
		const { run } = fixRun({ statusOut: " M src/x.ts\0", commitExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: false, error: "git commit failed: hook declined" });
	});
});

describe("fixMuseFindings verified-code freeze + batching (fix-loop-overtake DESIGN §2)", () => {
	/** Fake run with a scripted sequence of `git status` outputs; revert commands are recorded, not simulated. */
	function freezeRun(opts: {
		statuses: string[];
		ignored?: string;
		museExit?: number;
		ompExit?: number;
	}) {
		const calls: string[][] = [];
		let statusCalls = 0;
		const run: Run = (argv) => {
			calls.push(argv);
			if (argv[0] === "env") {
				const binary = ["muse", "omp", "qwen"].find((name) => argv.includes(name));
				const exit = binary === "omp" ? opts.ompExit : binary === "qwen" ? 0 : opts.museExit;
				if (exit !== undefined && exit !== 0) {
					return { exitCode: exit, stdout: "", stderr: "boom" };
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "status") {
				const out = opts.statuses[Math.min(statusCalls++, opts.statuses.length - 1)] ?? "";
				return { exitCode: 0, stdout: out, stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "add") return { exitCode: 0, stdout: "", stderr: "" };
			if (argv[0] === "git" && argv.includes("commit")) {
				return { exitCode: 0, stdout: "[ship def4567] fix", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "rev-parse") {
				return { exitCode: 0, stdout: "def456\n", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "ls-files") {
				return { exitCode: 0, stdout: opts.ignored ?? "", stderr: "" };
			}
			// Revert commands (restore / clean): recorded, succeeds.
			if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "" };
			throw new Error(`unexpected argv ${argv.join(" ")}`);
		};
		return { run, calls };
	}

	const freezeInput = {
		cwd: "/repo",
		headSha: "abc123",
		round: 1,
		timeoutMs: 1000,
	};

	test("reverts fixer edits outside the round's findings before commit (FM-2)", async () => {
		const { run, calls } = freezeRun({
			statuses: [" M src/x.ts\0 M src/verified.ts\0?? scratch.txt\0", " M src/x.ts\0"],
		});
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "def456",
			committed: true,
			fixer: "muse",
			revertedPaths: ["src/verified.ts", "scratch.txt"],
		});
		expect(
			calls.some(
				(argv) => argv[0] === "git" && argv[1] === "restore" && argv.includes("src/verified.ts"),
			),
		).toBe(true);
		expect(
			calls.some(
				(argv) => argv[0] === "git" && argv[1] === "clean" && argv.includes("scratch.txt"),
			),
		).toBe(true);
		expect(calls.filter((argv) => argv[0] === "git" && argv.includes("commit"))).toHaveLength(1);
	});

	test.each([" M .gitignore\0?? .env\0", "?? certs/dev.key\0"])(
		"touches nothing when a previously ignored file became visible (%j)",
		async (changed) => {
			const { run, calls } = freezeRun({ statuses: [changed], ignored: ".env\0certs/\0" });
			const result = await fixMuseFindings({
				...freezeInput,
				run,
				findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
			});
			expect(result).toMatchObject({ ok: false });
			const mutations = calls.filter((argv) =>
				["restore", "clean", "add", "commit"].some((verb) => argv.includes(verb)),
			);
			expect(mutations).toEqual([]);
		},
	);

	test("commits nothing when every fixer edit is outside the findings (FM-2)", async () => {
		const { run, calls } = freezeRun({ statuses: [" M src/other.ts\0", ""] });
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "abc123",
			committed: false,
			fixer: "muse",
			revertedPaths: ["src/other.ts"],
		});
		expect(
			calls.some((argv) => argv[0] === "git" && (argv[1] === "add" || argv.includes("commit"))),
		).toBe(false);
	});

	test("review artifacts are outside the edit surface even when a finding names them (FM-3)", async () => {
		const { run } = freezeRun({
			statuses: [" M src/x.ts\0 M .muse-review-artifacts/shadow-1.json\0", " M src/x.ts\0"],
		});
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [
				{ body: "src/x.ts: unchecked input", path: "src/x.ts" },
				{ body: "artifact nit", path: ".muse-review-artifacts/shadow-1.json" },
			],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "def456",
			committed: true,
			fixer: "muse",
			revertedPaths: [".muse-review-artifacts/shadow-1.json"],
		});
	});

	test("a rename's source path is fenced too: verified code cannot be renamed away (PR #546 F-7/F-11)", async () => {
		// Porcelain -z rename form: destination field first, source field next.
		// Restoring the source undoes the deletion half of the rename; the
		// destination remains as an added file at the allowed path and the
		// round commits exactly that - the verified file itself survives.
		const { run } = freezeRun({ statuses: ["R  src/x.ts\0src/verified.ts\0", "A  src/x.ts\0"] });
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "def456",
			committed: true,
			fixer: "muse",
			revertedPaths: ["src/verified.ts"],
		});
	});

	test("an all-unlocated round with an empty fallback fence fails closed: every edit reverted, nothing committed (PR #546 F-18/F-22)", async () => {
		const { run, calls } = freezeRun({
			statuses: [" M src/verified.ts\0?? scratch.txt\0", ""],
		});
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "something is wrong somewhere in the module" }],
			fallbackEditablePaths: [],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "abc123",
			committed: false,
			fixer: "muse",
			revertedPaths: ["src/verified.ts", "scratch.txt"],
		});
		expect(
			calls.some((argv) => argv[0] === "git" && (argv[1] === "add" || argv.includes("commit"))),
		).toBe(false);
	});

	test("an all-unlocated round fences to the caller's fallback set (PR #546 F-18/F-22)", async () => {
		const { run } = freezeRun({
			statuses: [" M src/x.ts\0 M src/verified.ts\0", " M src/x.ts\0"],
		});
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "something is wrong somewhere in the module" }],
			fallbackEditablePaths: ["src/x.ts"],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "def456",
			committed: true,
			fixer: "muse",
			revertedPaths: ["src/verified.ts"],
		});
	});

	test("an unsafe porcelain path is never restored or cleaned; the round fails closed (PR #546 F-12)", async () => {
		const { run, calls } = freezeRun({
			statuses: [" M ../escape.ts\0", " M ../escape.ts\0"],
		});
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("could not be reverted");
		expect(
			calls.some((argv) => argv[0] === "git" && (argv[1] === "clean" || argv[1] === "restore")),
		).toBe(false);
	});

	test("a crafted filename containing the rename separator is parsed verbatim under -z (PR #546 F-8)", async () => {
		const crafted = ".github/workflows/evil.yml -> src/x.ts";
		const { run } = freezeRun({ statuses: [`?? ${crafted}\0`, ""] });
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [{ body: "src/x.ts: unchecked input", path: "src/x.ts" }],
		});
		expect(result).toEqual({
			ok: true,
			headSha: "abc123",
			committed: false,
			fixer: "muse",
			revertedPaths: [crafted],
		});
	});

	test("a fallback transport's edits fold into the same single commit (batching)", async () => {
		const { run, calls } = freezeRun({ statuses: [" M src/x.ts\0"], museExit: 1 });
		const result = await fixMuseFindings({
			...freezeInput,
			run,
			findings: [
				{ body: "src/x.ts: first", path: "src/x.ts" },
				{ body: "src/x.ts: second", path: "src/x.ts" },
			],
		});
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "omp" });
		expect(calls.filter((argv) => argv[0] === "git" && argv.includes("commit"))).toHaveLength(1);
	});
});

describe("reviewer gating", () => {
	test("only reviewer muse enters the fix loop", () => {
		expect(usesMuseReviewer({ reviewer: "muse" })).toBe(true);
		expect(usesMuseReviewer({ reviewer: "greptile" })).toBe(false);
		expect(usesMuseReviewer({ reviewer: "claude" })).toBe(false);
	});
});

describe("ship review with reviewer muse", () => {
	const PR: PrRef = {
		number: 7,
		url: "https://github.com/o/r/pull/7",
		head: "feat",
		base: "master",
	};
	const CONFIG: ShipConfig = {
		...DEFAULT_SHIP_CONFIG,
		enabled: true,
		autoMerge: true,
		maxRounds: 5,
		reviewer: "muse",
		owners: [],
	};

	let dir: string;
	let statePath: string;
	let phaseLoopDir: string;
	let clock: number;
	let seen: string[][];
	let comments: string[];
	let head: string;
	let reviewScores: { score: number; comments: string[] }[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ship-muse-fix-"));
		statePath = join(dir, "s.json");
		phaseLoopDir = join(dir, "phase-loop");
		clock = 1000;
		seen = [];
		comments = [];
		head = "abc";
		reviewScores = [{ score: 4, comments: ["src/x.ts: unchecked input"] }];
		writeFileSync(
			statePath,
			JSON.stringify({
				sessionId: "s",
				at: 1,
				result: { original: "ship it", uplifted: "ship it" },
				kickedOff: true,
			}),
		);
		writeShip(statePath, { pr: PR }, clock);
		const store = fileStore(phaseLoopDir);
		for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as PhaseName[]) {
			attemptPhase(
				"s",
				{ phase, completeUpliftCount: 1, unansweredBlockingClarifications: 0 },
				() => true,
				store,
			);
		}
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** Fake `run`: gh/git for the review, `muse exec` for review and fix, git for the fix commit. */
	function fakeRun(o: {
		reviewScores: { score: number; comments: string[] }[];
		failOnMuse?: boolean;
	}): Run {
		const scores = [...o.reviewScores];
		return (argv) => {
			seen.push(argv);
			if (argv.includes("muse") && o.failOnMuse) {
				throw new Error("muse must not run for this reviewer");
			}
			if (argv[0] === "git" && argv[1] === "rev-parse") {
				return { exitCode: 0, stdout: `${head}\n`, stderr: "" };
			}
			// The loop's tree fingerprint: no repository behind this fake, so the guard fails open.
			if (argv[0] === "git" && argv[1] === "show")
				return { exitCode: 128, stdout: "", stderr: "fatal: not a git repository" };
			if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
			if (argv[0] === "git" && ["fetch", "add", "ls-files"].includes(argv[1] ?? "")) {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "diff" && argv.includes("--cached")) {
				return { exitCode: 0, stdout: "src/x.ts\0", stderr: "" };
			}
			if (argv[0] === "node_modules/.bin/biome") return { exitCode: 0, stdout: "", stderr: "" };
			if (argv[0] === "git" && argv[1] === "diff") {
				return { exitCode: 0, stdout: DIFF, stderr: "" };
			}
			if (argv[0] === "muse" && argv.includes("--disable-write")) {
				// The review child (token via the env map since the gate's
				// Phase 4 fix round; --disable-write tells it from the fixer).
				const next = scores.shift() ?? { score: 5, comments: [] as string[] };
				return { exitCode: 0, stdout: museJsonl(JSON.stringify(next)), stderr: "" };
			}
			if (argv[0] === "env") {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			// The clean-tree check before the fix loop runs: nothing is uncommitted yet.
			if (argv.includes("--untracked-files=normal")) return { exitCode: 0, stdout: "", stderr: "" };
			if (argv[0] === "git" && argv[1] === "status") {
				return { exitCode: 0, stdout: head === "abc" ? " M src/x.ts\n" : "", stderr: "" };
			}
			if (argv[0] === "git" && argv.includes("commit")) {
				head = "def";
				return { exitCode: 0, stdout: "[ship def] fix", stderr: "" };
			}
			throw new Error(`unexpected argv ${argv.join(" ")}`);
		};
	}

	function deps(o: {
		reviewer: ShipConfig["reviewer"];
		failOnMuse?: boolean;
		review?: Partial<ReviewResult>;
	}): ShipDeps {
		const github: Github = {
			repo: () => ({ name: "o/r", defaultBranch: "master" }),
			latestPrNumber: () => undefined,
			push: () => ({ ok: true }),
			findOpenPr: () => PR,
			createPr: () => PR,
			prStatus: () => ({
				state: "OPEN",
				headSha: "abc",
				mergeable: "MERGEABLE",
				checks: "passing",
				url: PR.url,
			}),
			merge: () => ({ ok: true }),
			mergeMethods: () => [],
			deleteRemoteBranch: () => ({ ok: true }),
			comment: (_n, body) => (comments.push(body), { ok: true }),
			syncBase: () => ({ ok: true }),
			deleteLocalBranch: () => ({ ok: true }),
			reviewThreads: () => ({ ok: false as const, error: "no threads" }),
		};
		return {
			config: { ...CONFIG, reviewer: o.reviewer },
			phaseLoopDir,
			run: fakeRun({ reviewScores, failOnMuse: o.failOnMuse }),
			now: () => clock,
			github: () => github,
			review: async (i) => ({
				source: "cli",
				status: "completed",
				score: 5,
				comments: [],
				headSha: i.headSha,
				at: 1,
				...o.review,
			}),
			assess: async (i) => ({
				done: true,
				confidence: 0.9,
				summary: "ok",
				gaps: [],
				signals: i.signals,
				source: "llm",
				at: 1,
			}),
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
			}),
			diff: () => ({ stat: "", log: "" }),
			engine: async () => ({ complete: async () => "{}", label: "fake-judge" }),
			greptile: () => undefined,
			sleep: async () => undefined,
		};
	}

	test("fixes, commits as the bot, re-reviews, and records every round in attempts", async () => {
		const { output } = await runShip(
			["review", "--state", statePath, "--cwd", dir],
			deps({ reviewer: "muse" }),
		);
		expect(output.passed).toBe(true);
		const ship = readShip(statePath);
		expect(ship?.rounds.map((round) => round.headSha)).toEqual(["abc", "def"]);
		expect(ship?.rounds.map((round) => round.score)).toEqual([4, 5]);
		expect(ship?.attempts?.map((attempt) => [attempt.headSha, attempt.outcome])).toEqual([
			["abc", "needs-fixes"],
			["def", "passed"],
		]);
		const commit = seen.find((argv) => argv.includes("commit") && argv[0] === "git");
		expect(commit).toContain("user.name=github-actions[bot]");
		expect(commit).toContain(`user.email=${MUSE_FIX_BOT_AUTHOR.email}`);
		expect(comments).toEqual([]);
	});

	test("reviewer greptile never invokes the muse fixer", async () => {
		const { output } = await runShip(
			["review", "--state", statePath, "--cwd", dir],
			deps({
				reviewer: "greptile",
				failOnMuse: true,
				review: { score: 4, comments: [{ body: "fix me" }] },
			}),
		);
		expect(output.passed).toBe(false);
		const ship = readShip(statePath);
		expect(ship?.attempts).toHaveLength(1);
		expect(ship?.attempts?.[0]?.outcome).toBe("needs-fixes");
		expect(seen.some((argv) => argv.includes("muse"))).toBe(false);
	});
});

describe("runMuseFixLoop round cap (owner directive 2026-12-28)", () => {
	test("stops at the hard cap as a terminal handoff, naming the rounds used", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 3,
			review: async (headSha) => completed(4, ["finding"], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: `h${fixes}`, committed: true };
			},
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.capped).toBe(true);
		expect(outcome.rounds).toHaveLength(3);
		// Two fixes produced rounds 2 and 3; the cap refused a third fix.
		expect(fixes).toBe(2);
		expect(outcome.reason).toContain("round cap reached: 3/3");
		expect(outcome.reason).toContain("ULTRATHINK_REVIEW_MAX_ROUNDS");
	});

	test("a passing round at the cap still passes - the cap never refuses a pass", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 2,
			review: async () => completed(5, [], "h1"),
			fix: async () => ({ ok: true, headSha: "h1", committed: true }),
			passes,
		});
		expect(outcome.status).toBe("passed");
		expect(outcome.capped).toBeUndefined();
		expect(outcome.rounds).toHaveLength(2);
	});

	test("prior rounds from earlier runs count against the cap (F-1, PR #628)", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 10,
			priorRounds: 8,
			review: async (headSha) => completed(4, ["finding"], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: `h${fixes}`, committed: true };
			},
			passes,
		});
		// 8 prior rounds + this run's 2 recorded rounds reach the cap of
		// 10: one fix was applied, the second was refused - re-invoking
		// the loop on the same PR resumes the count instead of resetting.
		expect(outcome.capped).toBe(true);
		expect(outcome.rounds).toHaveLength(2);
		expect(fixes).toBe(1);
		expect(outcome.reason).toContain("round cap reached: 10/10");
		expect(outcome.reason).toContain("across all runs of this PR");
	});

	test("a cap lowered below prior rounds names the cap, not an over-cap count", async () => {
		let fixes = 0;
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			maxRounds: 10,
			priorRounds: 20,
			review: async (headSha) => completed(4, ["finding"], headSha),
			fix: async () => {
				fixes++;
				return { ok: true, headSha: "h1", committed: true };
			},
			passes,
		});
		expect(outcome.capped).toBe(true);
		expect(fixes).toBe(0);
		expect(outcome.reason).toContain("round cap reached: 10/10");
		expect(outcome.reason).not.toContain("21/10");
	});

	test("the round-cap env name and default are exported contract (F-9)", () => {
		// The wiki contract names both as exports of this module: other lanes
		// and tests read the cap's variable name and default from here.
		expect(FIX_LOOP_MAX_ROUNDS_ENV).toBe("ULTRATHINK_REVIEW_MAX_ROUNDS");
		expect(FIX_LOOP_MAX_ROUNDS_DEFAULT).toBe(5);
		expect(resolveFixLoopMaxRounds({})).toBe(FIX_LOOP_MAX_ROUNDS_DEFAULT);
	});

	test("resolveFixLoopMaxRounds mirrors the manual lane: env wins, default 5, malformed throws", () => {
		expect(resolveFixLoopMaxRounds({})).toBe(5);
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: "" })).toBe(5);
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: "  " })).toBe(5);
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: "4" })).toBe(4);
		// Well-formed spellings the manual lane accepts keep working.
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: " 4 " })).toBe(4);
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: "010" })).toBe(10);
		// Present-but-malformed fails loud like the manual lane (no silent
		// fallback to the default, no partial parseInt reads).
		for (const bad of [
			"0",
			"-2",
			"abc",
			"4abc",
			"10abc",
			"2.9",
			"10.5",
			" 2x",
			"9999999999999999999",
		]) {
			expect(() => resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: bad })).toThrow(
				"ULTRATHINK_REVIEW_MAX_ROUNDS must be a positive integer",
			);
		}
	});

	test("an injected maxRounds must be a positive safe integer (F-13)", async () => {
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(
				runMuseFixLoop({
					cwd: "/repo",
					initial: completed(4, ["finding"], "h0"),
					headSha: "h0",
					now: () => 7,
					maxRounds: bad,
					review: async (headSha) => completed(4, ["finding"], headSha),
					fix: async () => ({ ok: true, headSha: "h1", committed: true }),
					passes,
				}),
			).rejects.toThrow("maxRounds must be a positive integer");
		}
		await expect(
			runMuseFixLoop({
				cwd: "/repo",
				initial: completed(4, ["finding"], "h0"),
				headSha: "h0",
				now: () => 7,
				maxRounds: 10,
				priorRounds: -1,
				review: async (headSha) => completed(4, ["finding"], headSha),
				fix: async () => ({ ok: true, headSha: "h1", committed: true }),
				passes,
			}),
		).rejects.toThrow("priorRounds must be a non-negative integer");
	});
});
describe("runMuseFixLoop continuum record (ULTRATHINK-53)", () => {
	test("emits round and fix events as they happen", async () => {
		const events: unknown[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () => completed(5, [], "h1"),
			fix: async () => ({ ok: true, headSha: "h1", committed: true }),
			passes,
			onEvent: (event) => events.push(event),
		});
		expect(outcome.status).toBe("passed");
		expect(events).toEqual([
			{ kind: "round", round: 1, headSha: "h0", score: 4 },
			{ kind: "fix", round: 1, headSha: "h1" },
			{ kind: "round", round: 2, headSha: "h1", score: 5 },
		]);
	});

	test("a fix returning to a PRIOR run's reviewed head stops as cycling", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["finding"], "h0"),
			headSha: "h0",
			now: () => 7,
			priorReviewedHeads: ["h9"],
			review: async () => completed(5, [], "hx"),
			fix: async () => ({ ok: true, headSha: "h9", committed: true }),
			passes,
		});
		expect(outcome.status).toBe("needs-fixes");
		expect(outcome.reason).toContain("already-reviewed head h9");
	});

	test("prior heads are validated and bounded before fingerprinting (F-8)", async () => {
		const shown: string[] = [];
		const hexHeads = Array.from({ length: 70 }, (_, i) => i.toString(16).padStart(40, "0"));
		const run: Run = (argv) => {
			if (argv[1] === "show") {
				shown.push(argv[4] ?? "");
				return { exitCode: 0, stdout: `${"f".repeat(40)}\ndev\n`, stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			run,
			initial: completed(5, [], "h0"),
			headSha: "h0",
			now: () => 7,
			priorReviewedHeads: ["--upload-pack=x", "-h", ...hexHeads],
			review: async () => completed(5, [], "h1"),
			fix: async () => ({ ok: true, headSha: "h1", committed: true }),
			passes,
		});
		expect(outcome.status).toBe("passed");
		// The option-like entries never reached git: every fingerprinted
		// prior head is a hex object name (the current head "h0" is the
		// live run's own, fingerprinted through the trusted path).
		expect(shown.filter((sha) => sha !== "h0").every((sha) => /^[0-9a-f]{7,64}$/i.test(sha))).toBe(
			true,
		);
		// And the seeding fingerprinted at most the bounded number of priors.
		expect(shown.filter((sha) => sha !== "h0").length).toBeLessThanOrEqual(64);
	});

	test("a throwing observer never breaks the loop", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(5, [], "h0"),
			headSha: "h0",
			now: () => 7,
			review: async () => completed(5, [], "hx"),
			fix: async () => ({ ok: true, headSha: "hx", committed: true }),
			passes,
			onEvent: () => {
				throw new Error("observer down");
			},
		});
		expect(outcome.status).toBe("passed");
	});
});

describe("runMuseFixLoop saves and resumes", () => {
	const shas = ["h1", "h2", "h3", "h4"];
	/** Three findings, one fixed a round, so the fourth round passes. */
	function scripted(extra: Partial<Parameters<typeof runMuseFixLoop>[0]> = {}) {
		const events: string[] = [];
		const reviewOf = (headSha: string) => {
			const left = shas.length - 1 - shas.indexOf(headSha);
			const bodies = Array.from({ length: left }, (_, i) => `src/x.ts: finding ${i}`);
			return completed(left === 0 ? 5 : 2, bodies, headSha);
		};
		const input: Parameters<typeof runMuseFixLoop>[0] = {
			run: () => ({ exitCode: 1, stdout: "", stderr: "" }),
			cwd: "/repo",
			initial: reviewOf("h1"),
			headSha: "h1",
			now: () => 7,
			review: async (headSha) => {
				events.push(`review ${headSha}`);
				return reviewOf(headSha);
			},
			fix: async (_findings, headSha, round) => {
				events.push(`fix ${round}`);
				const next = shas[shas.indexOf(headSha) + 1] as string;
				return { ok: true, headSha: next, committed: true };
			},
			passes: (result) => result.score === 5,
			save: async (rounds) => {
				events.push(`save ${rounds.map(({ headSha }) => headSha).join(",")}`);
			},
			...extra,
		};
		return { input, events, reviewOf };
	}

	test("a round is saved before anything follows from it", async () => {
		const { input, events } = scripted();
		await runMuseFixLoop(input);
		expect(events).toEqual([
			"save h1",
			"fix 1",
			"review h2",
			"save h1,h2",
			"fix 2",
			"review h3",
			"save h1,h2,h3",
			"fix 3",
			"review h4",
			"save h1,h2,h3,h4",
		]);
	});

	test("resumed after any round, it ends as the run that nobody killed", async () => {
		const whole = await runMuseFixLoop(scripted().input);
		for (const done of [1, 2, 3]) {
			const { reviewOf } = scripted();
			const rounds = shas.slice(0, done).map((headSha) => ({ headSha, result: reviewOf(headSha) }));
			const next = shas[done] as string;
			const { input } = scripted({ resumed: rounds, initial: reviewOf(next), headSha: next });
			expect(await runMuseFixLoop(input)).toEqual(whole);
		}
	});

	test("resumed rounds count against the cap and against a fix that returns to one of them", async () => {
		const { reviewOf } = scripted();
		const resumed = [{ headSha: "h1", result: reviewOf("h1") }];
		const at = { resumed, initial: reviewOf("h2"), headSha: "h2" };
		const capped = await runMuseFixLoop(scripted({ ...at, maxRounds: 3, priorRounds: 1 }).input);
		expect(capped).toMatchObject({ status: "needs-fixes", capped: true });
		expect(capped.rounds).toHaveLength(2);
		const cycling = await runMuseFixLoop(
			scripted({ ...at, fix: async () => ({ ok: true, headSha: "h1", committed: true }) }).input,
		);
		expect(cycling.reason).toContain("already-reviewed head h1");
	});

	test("nothing is fixed on a round that could not be saved, but an ending stands", async () => {
		const failing = async () => {
			throw new Error("gh is down");
		};
		const { input, events, reviewOf } = scripted({ save: failing });
		const outcome = await runMuseFixLoop(input);
		expect(outcome).toMatchObject({ status: "needs-fixes", unsaved: true });
		expect(outcome.reason).toBe(
			"round 1 could not be saved, so nothing was built on it: gh is down",
		);
		expect(events).toEqual([]);
		const passing = scripted({ save: failing, initial: reviewOf("h4"), headSha: "h4" });
		expect(await runMuseFixLoop(passing.input)).toMatchObject({ status: "passed" });
	});

	test("an error of the fixer, the reviewer or the stop rule reaches the caller as it is", async () => {
		const boom = new Error("boom");
		const fail = async () => {
			throw boom;
		};
		const stop = () => {
			throw boom;
		};
		for (const broken of [{ fix: fail }, { review: fail }, { stop }]) {
			await expect(runMuseFixLoop(scripted(broken).input)).rejects.toBe(boom);
		}
	});
});
