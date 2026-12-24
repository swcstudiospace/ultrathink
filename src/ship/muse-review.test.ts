// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import { claudeReviewPrompt, MAX_DIFF_BYTES } from "./claude-review.ts";
import {
	MUSE_REVIEW_MAX_MODEL_STEPS,
	MUSE_REVIEW_EFFORT,
	MUSE_REVIEW_MODEL,
	reviewWithMuse,
	usesLocalReviewer,
	usesMuseReviewer,
} from "./muse-review.ts";
import { reviewPasses } from "./merge.ts";
import { DEFAULT_SHIP_CONFIG, type Run, type ShipConfig } from "./types.ts";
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

const config: ShipConfig = { ...DEFAULT_SHIP_CONFIG, enabled: true, reviewer: "muse" };
const DIFF = "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";

type Reply = { exitCode: number; stdout: string; stderr: string };
const ok = (stdout: string): Reply => ({ exitCode: 0, stdout, stderr: "" });

/** Wraps the review JSON the way `muse exec --json` emits it: the terminal-completed event's text. */
const museJsonl = (reviewJson: string): string =>
	`${JSON.stringify({
		payload_type: "run.terminal.completed",
		payload: { terminal: "completed", reason: "completed", text: reviewJson },
	})}\n`;

/** A fake `run`: `gh pr view` returns the base branch, `git diff` returns the diff, `muse` returns the reply; every call is recorded. */
function fakeRun(
	muse: Partial<Reply>,
	git: Reply = ok(DIFF),
	view: Reply = ok('{"baseRefName":"master"}'),
) {
	const calls: {
		argv: string[];
		stdin?: string;
		prompt?: string;
		env?: Record<string, string | undefined>;
		cwd?: string;
	}[] = [];
	const run: Run = (argv, opts) => {
		if (argv[0] === "muse") {
			const file = argv[argv.indexOf("--prompt-file") + 1] ?? "";
			try {
				const prompt = file ? readFileSync(file, "utf8") : "";
				calls.push({ argv, prompt, env: opts?.env, cwd: opts?.cwd });
			} catch {
				calls.push({ argv, prompt: "", env: opts?.env, cwd: opts?.cwd });
			}
			return { exitCode: 0, stdout: "", stderr: "", ...muse };
		}
		calls.push({ argv, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
		if (argv[0] === "git") return git;
		if (argv[0] === "gh") return view;
		throw new Error(`unexpected argv ${argv[0]}`);
	};
	return { run, calls };
}

const input = {
	cwd: "/repo",
	repo: "acme/app",
	prNumber: 7,
	headSha: "abc123",
	timeoutMs: 1000,
	now: () => 42,
};

/** The nonce from the prompt file's BEGIN delimiter line; throws when the prompt carries no fence. */
function fencedNonce(prompt: string): string {
	const nonce = /<<<UNTRUSTED_PR_DIFF_BEGIN ([0-9a-f]{32})>>>/.exec(prompt)?.[1];
	if (!nonce) throw new Error("prompt has no diff fence");
	return nonce;
}

describe("reviewWithMuse", () => {
	test("valid reply completes with the same fields Greptile returns", async () => {
		const { run, calls } = fakeRun(
			ok(museJsonl('{"score": 4, "comments": ["src/x.ts: unchecked input"]}')),
		);
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toEqual({
			source: "cli",
			status: "completed",
			score: 4,
			comments: [{ body: "src/x.ts: unchecked input", severity: "major", kind: "correctness" }],
			headSha: "abc123",
			at: 42,
		});
		expect(calls[0]?.argv).toEqual([
			"gh",
			"pr",
			"view",
			"7",
			"--repo",
			"acme/app",
			"--json",
			"baseRefName",
		]);
		expect(calls[1]?.argv).toEqual(["git", "fetch", "--quiet", "origin", "--", "master"]);
		expect(calls[2]?.argv).toEqual([
			"git",
			"diff",
			"--no-ext-diff",
			"--no-textconv",
			"origin/master...abc123",
		]);
		// Wave 2 pin (SPE-47511): MUSE_REVIEW_MODEL is "muse-ember-1.1" at max reasoning effort.
		expect(MUSE_REVIEW_MODEL).toBe("muse-ember-1.1");
		expect(calls[3]?.argv.slice(0, -1)).toEqual([
			"muse",
			"exec",
			"--json",
			"--preset",
			"empty",
			"--disable-shell",
			"--disable-write",
			"--disable-web-tools",
			"--max-model-steps",
			String(MUSE_REVIEW_MAX_MODEL_STEPS),
			"--model",
			MUSE_REVIEW_MODEL,
			"--reasoning-effort",
			MUSE_REVIEW_EFFORT,
			"--prompt-file",
		]);
		// The child runs beside its prompt file, never in the PR tree (its project config is PR-controlled).
		expect(calls[3]?.cwd).toBe(dirname(calls[3]?.argv.at(-1) ?? ""));
		// The token reaches the child through the env map, never argv (argv is world-visible in the process list).
		// Beyond the token, only allowlisted parent variables reach the child: a reviewer
		// of an untrusted diff must not inherit this process's secrets.
		const childEnv: Record<string, string | undefined> = calls[3]?.env ?? {};
		const { ULTRATHINK_CHILD, [MUSE_OAUTH_TOKEN_ENV]: childToken, ...inherited } = childEnv;
		expect([ULTRATHINK_CHILD, childToken]).toEqual(["1", TEST_OAUTH_TOKEN]);
		const allowed = [
			"HOME",
			"XDG_CONFIG_HOME",
			"XDG_CACHE_HOME",
			"XDG_DATA_HOME",
			"PATH",
			"TMPDIR",
			"LANG",
			"LC_ALL",
			"TZ",
			"USER",
			"SHELL",
			"TERM",
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"NO_PROXY",
			"http_proxy",
			"https_proxy",
			"no_proxy",
			"SSL_CERT_FILE",
			"SSL_CERT_DIR",
			"NODE_EXTRA_CA_CERTS",
		];
		expect(Object.keys(inherited).filter((name) => !allowed.includes(name))).toEqual([]);
		const prompt = calls[3]?.prompt ?? "";
		const nonce = fencedNonce(prompt);
		expect(prompt).toBe(
			`${claudeReviewPrompt(nonce)}\n\n<<<UNTRUSTED_PR_DIFF_BEGIN ${nonce}>>>\n${DIFF}<<<UNTRUSTED_PR_DIFF_END ${nonce}>>>`,
		);
	});

	test("score 5 with no comments completes and passes the gate", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		const result = await reviewWithMuse({ ...input, run });
		expect(result.status).toBe("completed");
		expect(result.score).toBe(5);
		expect(reviewPasses(config, result)).toBe(true);
	});

	test("score below 5 with comments completes but does not pass the gate", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 4, "comments": ["race in cache write"]}')));
		const result = await reviewWithMuse({ ...input, run });
		expect(result.status).toBe("completed");
		expect(reviewPasses(config, result)).toBe(false);
	});

	test("non-JSONL reply fails with no score", async () => {
		const { run } = fakeRun(ok("I think it is fine."));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null, comments: [] });
	});

	test("non-JSON review text inside the terminal event fails with no score", async () => {
		const { run } = fakeRun(ok(museJsonl("I think it is fine.")));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null, comments: [] });
		expect(result.error).toContain("not JSON");
	});

	test("out-of-range score fails with no score", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 9, "comments": []}')));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null, comments: [] });
	});

	test("score 5 that lists issues fails: score must match findings", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 5, "comments": ["bug"]}')));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
	});

	test("score below 5 that lists no issue fails", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 3, "comments": []}')));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
	});

	test("the 5 <=> no-comments invariant holds at the boundaries", async () => {
		const clean = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		expect(await reviewWithMuse({ ...input, run: clean.run })).toMatchObject({
			status: "completed",
			score: 5,
		});
		const worst = fakeRun(ok(museJsonl('{"score": 0, "comments": ["unchecked input"]}')));
		expect(await reviewWithMuse({ ...input, run: worst.run })).toMatchObject({
			status: "completed",
			score: 0,
		});
		const noFindings = fakeRun(ok(museJsonl('{"score": 0, "comments": []}')));
		expect(await reviewWithMuse({ ...input, run: noFindings.run })).toMatchObject({
			status: "failed",
			score: null,
		});
	});

	test("non-zero muse exit fails with the exit code and no score", async () => {
		const { run } = fakeRun({ exitCode: 1, stderr: "rate limited" });
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null, comments: [] });
		expect(result.error).toContain("exit 1");
		expect(result.error).toContain("rate limited");
	});

	test("failed git diff fails before muse runs", async () => {
		const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')), {
			exitCode: 128,
			stdout: "",
			stderr: "unknown revision",
		});
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
		expect(result.error).toContain("unknown revision");
		expect(calls.map((c) => c.argv[0])).toEqual(["gh", "git"]);
	});

	test("failed gh pr view, or no base branch in its reply, fails before git runs", async () => {
		const viewFailure = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')), ok(DIFF), {
			exitCode: 1,
			stdout: "",
			stderr: "no pull request found",
		});
		const failedView = await reviewWithMuse({ ...input, run: viewFailure.run });
		expect(failedView).toMatchObject({ status: "failed", score: null });
		expect(failedView.error).toContain("no pull request found");
		expect(viewFailure.calls.map((c) => c.argv[0])).toEqual(["gh"]);

		const noBase = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')), ok(DIFF), ok("{}"));
		const result = await reviewWithMuse({ ...input, run: noBase.run });
		expect(result).toMatchObject({ status: "failed", score: null });
		expect(noBase.calls.map((c) => c.argv[0])).toEqual(["gh"]);
	});

	test("empty diff fails", async () => {
		const { run } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')), ok("  \n"));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
	});

	test("a diff over MAX_DIFF_BYTES fails with the size and muse is not invoked", async () => {
		const big = `${DIFF}${"+x\n".repeat(MAX_DIFF_BYTES / 2)}`;
		const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')), ok(big));
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
		expect(result.error).toContain(`over ${MAX_DIFF_BYTES}`);
		expect(calls.map((c) => c.argv[0])).toEqual(["gh", "git", "git"]);
	});

	test("the reviewer child is isolated: no shell, no writes, no web tools, one step", async () => {
		const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		await reviewWithMuse({ ...input, run });
		const argv = calls[3]?.argv ?? [];
		for (const flag of ["--disable-shell", "--disable-write", "--disable-web-tools"]) {
			expect(argv).toContain(flag);
		}
		expect(argv).toEqual(
			expect.arrayContaining(["--max-model-steps", String(MUSE_REVIEW_MAX_MODEL_STEPS)]),
		);
		expect(calls[3]?.env).toMatchObject({ ULTRATHINK_CHILD: "1" });
	});

	test("reference text follows the fenced diff in the prompt", async () => {
		const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		await reviewWithMuse({ ...input, run, reference: "WIKI PAGES" });
		const prompt = calls[3]?.prompt ?? "";
		expect(
			prompt.endsWith(`<<<UNTRUSTED_PR_DIFF_END ${fencedNonce(prompt)}>>>\n\nWIKI PAGES`),
		).toBe(true);
	});

	test("each call fences the diff with a fresh nonce and cleans up the prompt file", async () => {
		const first = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		const second = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		await reviewWithMuse({ ...input, run: first.run });
		await reviewWithMuse({ ...input, run: second.run });
		const nonce = fencedNonce(first.calls[3]?.prompt ?? "");
		expect(fencedNonce(second.calls[3]?.prompt ?? "")).not.toBe(nonce);
		const { existsSync } = await import("node:fs");
		for (const call of [first.calls[3], second.calls[3]]) {
			const file = call?.argv[call.argv.indexOf("--prompt-file") + 1] ?? "";
			expect(file).not.toBe("");
			expect(existsSync(file)).toBe(false);
		}
	});
	test("without a token the review fails closed before any child runs", async () => {
		const saved = process.env[MUSE_OAUTH_TOKEN_ENV];
		delete process.env[MUSE_OAUTH_TOKEN_ENV];
		try {
			for (const env of [
				undefined,
				{},
				{ [MUSE_OAUTH_TOKEN_ENV]: "" },
				{ [MUSE_OAUTH_TOKEN_ENV]: "   " },
			]) {
				const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
				const result = await reviewWithMuse({
					...input,
					run,
					...(env === undefined ? {} : { env }),
				});
				expect(result).toMatchObject({ status: "failed", score: null, comments: [] });
				expect(result.error).toContain(MUSE_OAUTH_TOKEN_ENV);
				expect(calls).toEqual([]);
			}
		} finally {
			if (saved === undefined) delete process.env[MUSE_OAUTH_TOKEN_ENV];
			else process.env[MUSE_OAUTH_TOKEN_ENV] = saved;
		}
	});
	test("an explicit env token wins and reaches the child env, never the prompt", async () => {
		const explicit = "muse-oauth-explicit-9999";
		const { run, calls } = fakeRun(ok(museJsonl('{"score": 5, "comments": []}')));
		const result = await reviewWithMuse({
			...input,
			run,
			env: { [MUSE_OAUTH_TOKEN_ENV]: explicit },
		});
		expect(result.status).toBe("completed");
		const argv = calls[3]?.argv ?? [];
		// The explicit token wins and reaches the child through the env map;
		// no token ever appears in argv (world-visible) or in the prompt.
		expect(calls[3]?.env).toMatchObject({ [MUSE_OAUTH_TOKEN_ENV]: explicit });
		expect(argv.join(" ")).not.toContain(explicit);
		expect(argv.join(" ")).not.toContain(TEST_OAUTH_TOKEN);
		expect(calls[3]?.prompt ?? "").not.toContain(explicit);
	});
	test("a long child stderr keeps its fatal tail, not the warning preamble", async () => {
		// The CLI opens stderr with workspace warnings and ends with the fatal
		// reason; a head-sliced error reads as a trust failure and hides the cause.
		const preamble =
			"muse: workspace root: /repo (cwd default) muse: warning: rules file at /repo/AGENTS.md exists, but the workspace is untrusted, so it is skipped for this session; restart with --trust-workspace to load project rules";
		const fatal = "run ended with Failed: model did not reach a terminal state within 1 step(s)";
		const { run } = fakeRun({ exitCode: 1, stdout: "", stderr: `${preamble} ${fatal}` });
		const result = await reviewWithMuse({ ...input, run });
		expect(result).toMatchObject({ status: "failed", score: null });
		expect(result.error).toContain(fatal);
		expect(result.error?.length).toBeLessThanOrEqual(200);
	});

	test("a token echoed in child stderr is redacted from the failure", async () => {
		const liveToken = "muse-oauth-live-CANARY7441-xyz987";
		const { run } = fakeRun({ exitCode: 1, stdout: "", stderr: `auth rejected for ${liveToken}` });
		const result = await reviewWithMuse({
			...input,
			run,
			env: { [MUSE_OAUTH_TOKEN_ENV]: liveToken },
		});
		expect(result).toMatchObject({ status: "failed", score: null });
		expect(result.error).not.toContain(liveToken);
		expect(result.error).not.toContain("CANARY7441");
		expect(result.error).toContain("[redacted]");
	});
});

describe("reviewer selection", () => {
	test("only reviewer: muse selects the Muse reviewer", () => {
		expect(usesMuseReviewer({ reviewer: "muse" })).toBe(true);
		expect(usesMuseReviewer({ reviewer: "greptile" })).toBe(false);
		expect(usesMuseReviewer({ reviewer: "claude" })).toBe(false);
	});

	test("local-CLI reviewers need approval; Greptile does not", () => {
		expect(usesLocalReviewer({ reviewer: "muse" })).toBe(true);
		expect(usesLocalReviewer({ reviewer: "claude" })).toBe(true);
		expect(usesLocalReviewer({ reviewer: "hierarchy" })).toBe(true);
		expect(usesLocalReviewer({ reviewer: "greptile" })).toBe(false);
	});

	test("the default reviewer is muse (ADR-0020: Muse review is primary)", () => {
		expect(DEFAULT_SHIP_CONFIG.reviewer).toBe("muse");
		expect(usesMuseReviewer(DEFAULT_SHIP_CONFIG)).toBe(true);
		expect(usesLocalReviewer(DEFAULT_SHIP_CONFIG)).toBe(true);
	});
});
