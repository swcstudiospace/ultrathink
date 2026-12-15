// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { attemptPhase, type PhaseName } from "../workflow/phase-loop.ts";
import { fileStore } from "../workflow/phase-loop-store.ts";
import { runShip, type ShipDeps } from "./cli.ts";
import type { Github } from "./github.ts";
import {
	biomeSafePaths,
	changedPathsFromStatus,
	fixMuseFindings,
	MUSE_FIX_BOT_AUTHOR,
	museFixPrompt,
	runMuseFixLoop,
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

	test("runs past 10 rounds while productive, then stops when the fixer commits nothing", async () => {
		const reviewCalls: string[] = [];
		const fixCalls: string[] = [];
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: still broken"], "h0"),
			headSha: "h0",
			now: () => 7,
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
		// No cap: 12 productive fix rounds ran (initial + 12 re-reviews).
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

	test("passes on a late round: no cap on the passing path either", async () => {
		const outcome = await runMuseFixLoop({
			cwd: "/repo",
			initial: completed(4, ["src/x.ts: still broken"], "h0"),
			headSha: "h0",
			now: () => 7,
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

/** Creates a lockfile-anchored stub Biome install (bin symlink + package + bun.lock) in `repo`. */

const installStubBiome = (
	repo: string,
	stubOpts: { version?: string; lockVersion?: string | null } = {},
): string => {
	const version = stubOpts.version ?? "2.6.10";
	const pkgBin = join(repo, "node_modules", "@biomejs", "biome", "bin", "biome");
	mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
	mkdirSync(join(repo, "node_modules", "@biomejs", "biome", "bin"), { recursive: true });
	writeFileSync(pkgBin, "#!/bin/sh\n");
	writeFileSync(
		join(repo, "node_modules", "@biomejs", "biome", "package.json"),
		JSON.stringify({ name: "@biomejs/biome", version, bin: { biome: "bin/biome" } }),
	);
	if (stubOpts.lockVersion !== null) {
		writeFileSync(
			join(repo, "bun.lock"),
			`"@biomejs/biome": ["@biomejs/biome@${stubOpts.lockVersion ?? version}", "", {}],\n`,
		);
	}
	symlinkSync(pkgBin, join(repo, "node_modules", ".bin", "biome"));
	return pkgBin;
};

describe("fixMuseFindings", () => {
	const authorOf = (argv: string[], key: string): string | undefined =>
		argv.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);

	function fixRun(opts: {
		statusOut: string;
		museExit?: number;
		ompExit?: number;
		qwenExit?: number;
		commitExit?: number;
		/** Exit code for both pinned-biome legs; only the verify leg can refuse a commit. */
		biomeExit?: number;
		/** Per-leg overrides: a non-0/1 exit is a tool failure, not a lint finding. */
		biomeAutofixExit?: number;
		biomeVerifyExit?: number;
		/** Runs inside the fixer call, before status/biome - e.g. to tamper with node_modules. */
		onFixer?: () => void;
		/** Runs inside a biome leg, before its exit is decided - e.g. swap the binary mid-autofix. */
		onBiome?: (argv: string[]) => void;
		/** Committed file contents served for `git show <head>:<name>` (trusted anchor). */
		showFiles?: Record<string, string>;
	}) {
		const calls: string[][] = [];
		const biomeEnvs: (Record<string, string> | undefined)[] = [];
		let prompt = "";
		const run: Run = (argv, runOpts) => {
			calls.push(argv);
			if (argv[0] === "env") {
				opts.onFixer?.();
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
			if (argv[0] === "git" && argv[1] === "add") return { exitCode: 0, stdout: "", stderr: "" };
			if ((argv[0] ?? "").endsWith("node_modules/.bin/biome")) {
				biomeEnvs.push(runOpts?.env);
				opts.onBiome?.(argv);
				const leg =
					opts.biomeAutofixExit !== undefined && argv.includes("--write")
						? opts.biomeAutofixExit
						: opts.biomeVerifyExit !== undefined && argv.includes("--error-on-warnings")
							? opts.biomeVerifyExit
							: opts.biomeExit;
				if (leg !== undefined && leg !== 0) {
					return { exitCode: leg, stdout: "lint problems", stderr: "" };
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv.includes("commit")) {
				if (opts.commitExit !== undefined && opts.commitExit !== 0) {
					return { exitCode: opts.commitExit, stdout: "", stderr: "hook declined" };
				}
				return { exitCode: 0, stdout: "[ship def4567] fix", stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "show") {
				const name = (argv[2] ?? "").split(":").at(-1) ?? "";
				const content = opts.showFiles?.[name];
				return content !== undefined
					? { exitCode: 0, stdout: content, stderr: "" }
					: { exitCode: 128, stdout: "", stderr: "not found" };
			}
			if (argv[0] === "git" && argv[1] === "rev-parse") {
				return { exitCode: 0, stdout: "def456\n", stderr: "" };
			}
			throw new Error(`unexpected argv ${argv.join(" ")}`);
		};
		return { run, calls, biomeEnvs, prompt: () => prompt };
	}

	const input = {
		cwd: "/repo",
		findings: [{ body: "src/x.ts: unchecked input" }],
		headSha: "abc123",
		round: 1,
		timeoutMs: 1000,
	};

	test("commits fixer changes as github-actions[bot] by default", async () => {
		const { run, calls, prompt } = fixRun({ statusOut: " M src/x.ts\n" });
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

	test("honors a configured commit identity", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\n" });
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
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\n", museExit: 1 });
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
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\n", museExit: 1, ompExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "qwen" });
		const qwen = calls.find((argv) => argv.includes("qwen"));
		expect(qwen).toContain("ULTRATHINK_CHILD=1");
		expect(qwen?.[qwen.indexOf("--approval-mode") + 1]).toBe("auto-edit");
	});

	test("fails naming every fixer when all transports exit non-zero", async () => {
		const { run } = fixRun({ statusOut: " M src/x.ts\n", museExit: 1, ompExit: 1, qwenExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("muse fix failed (exit 1): boom");
			expect(result.error).toContain("omp fix failed (exit 1): boom");
			expect(result.error).toContain("qwen fix failed (exit 1): boom");
		}
	});

	test("fails when the commit is refused", async () => {
		const { run } = fixRun({ statusOut: " M src/x.ts\n", commitExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: false, error: "git commit failed: hook declined" });
	});

	test("formats the changed files before committing the fix", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0?? src/y.ts\0 D old.ts\0" });
		const result = await fixMuseFindings({ ...input, run });
		expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "muse" });
		const biome = join("/repo", "node_modules", ".bin", "biome");
		const autofix = calls.find(
			(argv) => argv[0] === biome && argv.includes("--write") && argv.includes("commit") === false,
		);
		expect(autofix).toEqual([biome, "check", "--write", "--", "src/x.ts", "src/y.ts"]);
		const verify = calls.filter((argv) => argv[0] === biome).at(-1);
		expect(verify).toEqual([biome, "check", "--error-on-warnings", "--", "src/x.ts", "src/y.ts"]);
		expect(calls.some((argv) => argv.includes("--no-errors-on-unmatched"))).toBe(false);
		const status = calls.find((argv) => argv[0] === "git" && argv[1] === "status");
		expect(status).toEqual(["git", "status", "--porcelain", "-z", "--untracked-files=all"]);
		// The verify leg runs after `git add -A` re-stages the autofixed files,
		// and the commit leg runs after both.
		const joined = calls.map((argv) => argv.join(" "));
		const autofixAt = joined.indexOf(autofix?.join(" ") ?? "");
		const restageAt = joined.findLastIndex((l) => l.startsWith("git add -A"));
		const verifyAt = joined.findIndex((l) => l.includes("--error-on-warnings"));
		const commitAt = joined.findIndex((l) => l.includes(" commit "));
		expect(autofixAt).toBeGreaterThan(-1);
		expect(restageAt).toBeGreaterThan(autofixAt);
		expect(verifyAt).toBeGreaterThan(restageAt);
		expect(commitAt).toBeGreaterThan(verifyAt);
	});

	test("refuses the commit for leading-dash/collapsed paths instead of silently excluding them (F-6/F-8/F-15)", async () => {
		const { run, calls } = fixRun({
			statusOut: " M --config-path=evil.ts\0 M --write\0?? src/newdir/\0 M src/x.ts\0",
		});
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("dropped from biome verification");
			expect(result.error).toContain("--config-path=evil.ts");
			expect(result.error).toContain("src/newdir/");
			expect(result.error).toContain("fix commit refused");
		}
		const biome = join("/repo", "node_modules", ".bin", "biome");
		expect(calls.some((argv) => argv[0] === biome)).toBe(false);
		expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
	});

	test("drops unstatable and biome config paths in a real workspace (F-16/F-17)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-safe-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			expect(biomeSafePaths(repo, ["src/missing.ts", "src/real.ts"])).toEqual(["src/real.ts"]);
			expect(biomeSafePaths(repo, ["biome.json", "src/biome.jsonc", "src/real.ts"])).toEqual([
				"src/real.ts",
			]);
			const { run, calls } = fixRun({ statusOut: " M biome.json\0 M src/real.ts\0" });
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("biome configuration");
			expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("never passes a symlink to biome --write (F-7)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-symlink-"));
		try {
			mkdirSync(join(repo, "src"));
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			writeFileSync(join(repo, "outside.ts"), "export const y = 1;\n");
			symlinkSync(join(repo, "outside.ts"), join(repo, "src/link.ts"));
			expect(biomeSafePaths(repo, ["src/link.ts", "src/real.ts"])).toEqual(["src/real.ts"]);
			const { run, calls } = fixRun({ statusOut: " M src/link.ts\0 M src/real.ts\0" });
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			// A dropped path refuses the commit: never silently excluded from verification.
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("dropped from biome verification");
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.some((argv) => argv[0] === biome)).toBe(false);
			expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("never passes a path under a symlinked parent dir escaping the repo to biome (F-11)", async () => {
		const base = mkdtempSync(join(tmpdir(), "ultrathink-fix-linkdir-"));
		try {
			const repo = join(base, "repo");
			const outside = join(base, "outside");
			mkdirSync(join(repo, "src"), { recursive: true });
			mkdirSync(outside, { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			writeFileSync(join(outside, "x.ts"), "export const y = 1;\n");
			writeFileSync(join(outside, "gone.ts"), "export const z = 1;\n");
			symlinkSync(outside, join(repo, "src/linkdir"), "dir");
			expect(
				biomeSafePaths(repo, ["src/linkdir/x.ts", "src/linkdir/gone.ts", "src/real.ts"]),
			).toEqual(["src/real.ts"]);
			const { run, calls } = fixRun({
				statusOut: " M src/linkdir/x.ts\0 M src/real.ts\0",
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("dropped from biome verification");
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.some((a) => a[0] === biome)).toBe(false);
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	// Installs a stub lockfile Biome: node_modules/@biomejs/biome/bin/biome + .bin symlink,
	// plus a bun.lock anchor (lockVersion: null omits it - the fail-closed cases).

	test("executes biome only when .bin/biome resolves into the installed @biomejs/biome package (F-12)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-biome-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			const { run, calls, biomeEnvs } = fixRun({ statusOut: " M src/real.ts\0" });
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result).toEqual({ ok: true, headSha: "def456", committed: true, fixer: "muse" });
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.filter((a) => a[0] === biome)).toHaveLength(2);
			// Both legs run with launcher/module-resolution redirects neutralised (F-24).
			expect(biomeEnvs).toHaveLength(2);
			for (const env of biomeEnvs) {
				expect(env?.BIOME_BINARY).toBe("");
				expect(env?.NODE_PATH).toBe("");
				expect(env?.NODE_OPTIONS).toBe("");
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a biome shim outside the installed package or swapped in by the fixer (F-12)", async () => {
		for (const mode of ["regular", "symlink-out", "tampered"] as const) {
			const base = mkdtempSync(join(tmpdir(), "ultrathink-fix-shim-"));
			try {
				const repo = join(base, "repo");
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				let onFixer: (() => void) | undefined;
				if (mode === "regular") {
					mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
					writeFileSync(join(repo, "node_modules", ".bin", "biome"), "#!/bin/sh\nexit 0\n");
				} else if (mode === "symlink-out") {
					const evil = join(base, "evil.sh");
					writeFileSync(evil, "#!/bin/sh\nexit 0\n");
					mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
					symlinkSync(evil, join(repo, "node_modules", ".bin", "biome"));
				} else {
					const pkgBin = installStubBiome(repo);
					onFixer = () => writeFileSync(pkgBin, "#!/bin/sh\nexit 0\n");
				}
				const { run, calls } = fixRun({ statusOut: " M src/real.ts\0", onFixer });
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("pinned biome");
				const biome = join(repo, "node_modules", ".bin", "biome");
				expect(calls.some((a) => a[0] === biome)).toBe(false);
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		}
	});

	test("refuses when a node_modules package outside @biomejs changes during the round (F-24)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-sibling-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			const sibling = join(repo, "node_modules", "sibling-loader", "index.js");
			mkdirSync(join(repo, "node_modules", "sibling-loader"), { recursive: true });
			writeFileSync(sibling, "clean\n");
			const { run, calls } = fixRun({
				statusOut: " M src/real.ts\0",
				onFixer: () => writeFileSync(sibling, "payload\n"),
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("pinned biome");
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.some((a) => a[0] === biome)).toBe(false);
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a biome with no matching lockfile/pin version anchor, fail closed (F-25)", async () => {
		for (const mode of ["mismatch", "no-anchor"] as const) {
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-anchor-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				// Tampered before the round's fingerprint: only the independent
				// lockfile/pin anchor (or its absence, fail-closed) can refuse it.
				installStubBiome(
					repo,
					mode === "mismatch"
						? { version: "9.9.9", lockVersion: "2.6.10" }
						: { version: "9.9.9", lockVersion: null },
				);
				const { run, calls } = fixRun({ statusOut: " M src/real.ts\0" });
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("pinned biome");
				const biome = join(repo, "node_modules", ".bin", "biome");
				expect(calls.some((a) => a[0] === biome)).toBe(false);
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
	});

	test("drops paths under a symlinked intermediate dir to a gitignored in-repo target (F-26)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-linkignored-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			mkdirSync(join(repo, "node_modules"), { recursive: true });
			writeFileSync(join(repo, "node_modules/ignored.ts"), "export const y = 1;\n");
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			symlinkSync(join(repo, "node_modules"), join(repo, "src/linkdir"), "dir");
			expect(
				biomeSafePaths(repo, ["src/linkdir/ignored.ts", "node_modules/ignored.ts", "src/real.ts"]),
			).toEqual(["src/real.ts"]);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a gitignored biome.json created in a changed file's subdirectory (F-27)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-subconfig-"));
		try {
			mkdirSync(join(repo, "src", "sub"), { recursive: true });
			writeFileSync(join(repo, "src/sub/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			// Pre-existing nested config, unchanged: the round may proceed.
			writeFileSync(join(repo, "src/sub/biome.json"), "{}\n");
			const okRun = fixRun({ statusOut: " M src/sub/real.ts\0" });
			const okResult = await fixMuseFindings({ ...input, cwd: repo, run: okRun.run });
			expect(okResult.ok).toBe(true);
			// Created during the round (gitignored, absent from status): refused.
			mkdirSync(join(repo, "src/sub/nested"), { recursive: true });
			const { run, calls } = fixRun({
				statusOut: " M src/sub/real.ts\0",
				onFixer: () => writeFileSync(join(repo, "src/sub/nested/biome.json"), "{}\n"),
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("biome configuration changed");
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.some((a) => a[0] === biome)).toBe(false);
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("re-validates the pinned biome between autofix and verify (F-28)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-swap-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			const pkgBin = installStubBiome(repo);
			const { run, calls } = fixRun({
				statusOut: " M src/real.ts\0",
				onBiome: (argv) => {
					if (argv.includes("--write")) writeFileSync(pkgBin, "#!/bin/sh\nexit 0 # swapped\n");
				},
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("pinned biome");
			const biome = join(repo, "node_modules", ".bin", "biome");
			expect(calls.filter((a) => a[0] === biome)).toHaveLength(1);
			expect(calls.some((a) => a.includes("--error-on-warnings"))).toBe(false);
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses baseline poisoning in empty and deletion-only rounds (F-40/F-47)", async () => {
		for (const statusOut of ["", " D src/real.ts\0"]) {
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-poison-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				const pkgBin = installStubBiome(repo);
				const { run, calls } = fixRun({
					statusOut,
					onFixer: () => writeFileSync(pkgBin, "#!/bin/sh\nexit 0 # tampered\n"),
				});
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("pinned biome");
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
	});

	test("refuses extends-target edits, symlinked-dir configs, and config deletion (F-42/F-43)", async () => {
		const setups: ((repo: string, base: string) => () => void)[] = [
			(repo) => {
				writeFileSync(join(repo, "biome.json"), '{"extends":["./base.json"]}\n');
				writeFileSync(join(repo, "base.json"), "{}\n");
				return () => writeFileSync(join(repo, "base.json"), '{"linter":{"rules":{}}}\n');
			},
			(repo, base) => {
				const outside = join(base, "outside");
				mkdirSync(outside, { recursive: true });
				writeFileSync(join(outside, "biome.json"), "{}\n");
				symlinkSync(outside, join(repo, "linkdir"), "dir");
				return () => writeFileSync(join(outside, "biome.json"), '{"weak":true}\n');
			},
			(repo) => {
				writeFileSync(join(repo, "biome.json"), "{}\n");
				return () => rmSync(join(repo, "biome.json"));
			},
		];
		for (const setup of setups) {
			const base = mkdtempSync(join(tmpdir(), "ultrathink-fix-cfg-"));
			const repo = join(base, "repo");
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				installStubBiome(repo);
				const onFixer = setup(repo, base);
				const { run, calls } = fixRun({ statusOut: " M src/real.ts\0", onFixer });
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("biome configuration");
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		}
	});

	test("refuses a lockfile edited in-round to move the version anchor (F-48)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-lock-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			const bunLock = join(repo, "bun.lock");
			const { run, calls } = fixRun({
				statusOut: " M bun.lock\0 M src/real.ts\0",
				onFixer: () => writeFileSync(bunLock, `${readFileSync(bunLock, "utf8")}tampered\n`),
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("lockfile");
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a pre-round self-consistent backdoored biome against the committed anchor (F-40)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-trusted-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo, { version: "9.9.9", lockVersion: "9.9.9" });
			const { run, calls } = fixRun({
				statusOut: " M src/real.ts\0",
				showFiles: {
					"bun.lock": `"@biomejs/biome": ["@biomejs/biome@2.6.10", "", {}],\n`,
				},
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("pinned biome");
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a nested anchor planted mid-round, a deep extends edit, and a verify-leg swap (F-40/F-41/F-42)", async () => {
		// Nested anchor.
		{
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-nestedanchor-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				mkdirSync(join(repo, "sub"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				installStubBiome(repo);
				const { run, calls } = fixRun({
					statusOut: " M src/real.ts\0",
					onFixer: () =>
						writeFileSync(
							join(repo, "sub/bun.lock"),
							`"@biomejs/biome": ["@biomejs/biome@9.9.9", "", {}],\n`,
						),
				});
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("lockfile");
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
		// Extends chain deeper than the old depth cap.
		{
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-deepextends-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				installStubBiome(repo);
				writeFileSync(join(repo, "biome.json"), '{"extends":["./c1.json"]}\n');
				for (let i = 1; i <= 7; i++) {
					writeFileSync(
						join(repo, `c${i}.json`),
						i < 7 ? `{"extends":["./c${i + 1}.json"]}\n` : "{}\n",
					);
				}
				const { run, calls } = fixRun({
					statusOut: " M src/real.ts\0",
					onFixer: () => writeFileSync(join(repo, "c7.json"), '{"weak":true}\n'),
				});
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("biome configuration");
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
		// Payload swapped during the verify leg.
		{
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-verifyswap-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				const pkgBin = installStubBiome(repo);
				const { run, calls } = fixRun({
					statusOut: " M src/real.ts\0",
					onBiome: (argv) => {
						if (argv.includes("--error-on-warnings")) {
							writeFileSync(pkgBin, "#!/bin/sh\nexit 0 # swapped\n");
						}
					},
				});
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toContain("pinned biome");
				expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
	});

	test("refuses a config created above cwd for a deleted path in a deletion-only round (F-43)", async () => {
		const base = mkdtempSync(join(tmpdir(), "ultrathink-fix-abovecfg-"));
		const repo = join(base, "repo");
		const cwd = join(repo, "inner");
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			mkdirSync(join(cwd, "src"), { recursive: true });
			writeFileSync(join(cwd, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(cwd);
			const { run, calls } = fixRun({
				statusOut: " D ../src/gone.ts\0",
				onFixer: () => writeFileSync(join(repo, "src/biome.json"), "{}\n"),
			});
			const result = await fixMuseFindings({ ...input, cwd, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("biome configuration");
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("refuses a payload swapped behind an unchanged symlink target (F-44)", async () => {
		const base = mkdtempSync(join(tmpdir(), "ultrathink-fix-linkpayload-"));
		const repo = join(base, "repo");
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			const external = join(base, "payload.txt");
			writeFileSync(external, "clean\n");
			symlinkSync(external, join(repo, "node_modules", "payload-link"));
			const { run, calls } = fixRun({
				statusOut: " M src/real.ts\0",
				onFixer: () => writeFileSync(external, "evil\n"),
			});
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toContain("pinned biome");
			expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("refuses a mismatched @biomejs/cli-* sibling and stages only verified paths (F-40/F-41/F-47)", async () => {
		const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-cli-"));
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
			installStubBiome(repo);
			const cliDir = join(repo, "node_modules", "@biomejs", "cli-linux-x64");
			mkdirSync(cliDir, { recursive: true });
			writeFileSync(
				join(cliDir, "package.json"),
				JSON.stringify({ name: "@biomejs/cli-linux-x64", version: "9.9.9" }),
			);
			const bad = fixRun({ statusOut: " M src/real.ts\0" });
			const badResult = await fixMuseFindings({ ...input, cwd: repo, run: bad.run });
			expect(badResult.ok).toBe(false);
			if (!badResult.ok) expect(badResult.error).toContain("pinned biome");
			writeFileSync(
				join(cliDir, "package.json"),
				JSON.stringify({ name: "@biomejs/cli-linux-x64", version: "2.6.10" }),
			);
			const { run, calls } = fixRun({ statusOut: " M src/real.ts\0" });
			const result = await fixMuseFindings({ ...input, cwd: repo, run });
			expect(result.ok).toBe(true);
			const adds = calls.filter((argv) => argv[0] === "git" && argv[1] === "add");
			expect(adds).toEqual([
				["git", "add", "-A", "--", "src/real.ts"],
				["git", "add", "-A", "--", "src/real.ts"],
			]);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("refuses a malformed -z rename instead of dropping its new side (F-46)", async () => {
		const { run, calls } = fixRun({ statusOut: "R  src/new.ts\0" });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("malformed git status");
		expect(calls.some((a) => a[0] === "git" && a.includes("commit"))).toBe(false);
	});

	test("range pins are not anchors and do not spuriously fail a lockfile-anchored round (F-41/F-49)", async () => {
		for (const [lockVersion, expectOk] of [
			["2.6.10", true],
			[null, false],
		] as const) {
			const repo = mkdtempSync(join(tmpdir(), "ultrathink-fix-pin-"));
			try {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src/real.ts"), "export const x = 1;\n");
				installStubBiome(repo, { lockVersion });
				writeFileSync(
					join(repo, "package.json"),
					JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.6.10 || >=9" } }),
				);
				const { run } = fixRun({ statusOut: " M src/real.ts\0" });
				const result = await fixMuseFindings({ ...input, cwd: repo, run });
				expect(result.ok).toBe(expectOk);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		}
	});

	test("refuses as a tool failure when the autofix leg cannot run (exit 2)", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0", biomeAutofixExit: 2 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("biome autofix could not run (exit 2)");
			expect(result.error).not.toContain("still failing after autofix");
		}
		expect(calls.some((argv) => argv.includes("--error-on-warnings"))).toBe(false);
		expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
	});

	test("refuses as a tool failure when the verify leg cannot run (exit 127)", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\0", biomeVerifyExit: 127 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("biome check could not run (exit 127)");
			expect(result.error).not.toContain("still failing after autofix");
		}
		expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
	});

	test("refuses the commit when biome violations survive autofix", async () => {
		const { run, calls } = fixRun({ statusOut: " M src/x.ts\n", biomeExit: 1 });
		const result = await fixMuseFindings({ ...input, run });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("biome check still failing after autofix on src/x.ts");
			expect(result.error).toContain("fix commit refused");
		}
		expect(calls.some((argv) => argv[0] === "git" && argv.includes("commit"))).toBe(false);
	});
});

describe("changedPathsFromStatus", () => {
	test("maps porcelain lines to workspace paths and drops deletions", () => {
		expect(
			changedPathsFromStatus(" M src/x.ts\n?? src/y.ts\n D old.ts\nR  a.ts -> b.ts\n"),
		).toEqual(["src/x.ts", "src/y.ts", "b.ts"]);
	});
	test("parses -z output verbatim: spaces, ' -> ' names, renames, deletions", () => {
		expect(
			changedPathsFromStatus(
				" M src/a b.ts\0?? src/x -> y.ts\0R  src/new -> name.ts\0src/old -> name.ts\0 D gone.ts\0",
			),
		).toEqual(["src/a b.ts", "src/x -> y.ts", "src/new -> name.ts"]);
	});
	test("unquotes C-quoted legacy paths (octal UTF-8, spaces, quoted renames)", () => {
		expect(changedPathsFromStatus(' M "src/\\303\\251.ts"\n')).toEqual(["src/é.ts"]);
		expect(changedPathsFromStatus(' M "src/a b.ts"\n')).toEqual(["src/a b.ts"]);
		expect(changedPathsFromStatus('R  "old -> name.ts" -> "new -> name.ts"\n')).toEqual([
			"new -> name.ts",
		]);
	});
	test("drops blank output", () => {
		expect(changedPathsFromStatus("  \n\n")).toEqual([]);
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
		// The fix leg's biome gate is fail-closed: the reported path must exist
		// on disk, and the pinned Biome must be a real lockfile-anchored
		// install. Materialize both in the fixture workspace.
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/x.ts"), "const x = 1;\n");
		installStubBiome(dir);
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
			if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"master"}', stderr: "" };
			if (argv[0] === "git" && (argv[1] === "fetch" || argv[1] === "add")) {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if ((argv[0] ?? "").endsWith("node_modules/.bin/biome")) {
				return { exitCode: 0, stdout: "", stderr: "" };
			}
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
