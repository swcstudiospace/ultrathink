// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse review for ship's review step. A headless `muse exec` call reads the PR diff and returns a score and comments.
 * It reports the same ReviewResult as the Greptile and Claude reviews, so the merge gate judges all three alike.
 * The reviewer is chosen only by `ShipConfig.reviewer`; see usesMuseReviewer.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildMuseChildEnv,
	MUSE_OAUTH_TOKEN_ENV,
	parseMuseJsonl,
	resolveMuseOAuthToken,
} from "../muse/complete.ts";
import { redactSecrets } from "../redact.ts";
import {
	baseBranch,
	claudeReviewPrompt,
	fenceDiff,
	MAX_DIFF_BYTES,
	parseReview,
} from "./claude-review.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run, type ShipConfig } from "./types.ts";

/**
 * Model pin for the review child; the user's `muse.model` is for planning, not for this gate.
 * Pinned: `muse-ember-1.1` (Wave 2 brief, SPE-47511 - supersedes the earlier
 * ember10_max pin of `muse-ember-1.0`), an allowlisted review model
 * (`REVIEW_MODELS` in src/muse/types.ts), never the session model, so the gate is stable.
 */
export const MUSE_REVIEW_MODEL = "muse-ember-1.1";

/** Reasoning effort for the review child (owner decision: max effort); `DEFAULT_MUSE_CONFIG` stays untouched. */
export const MUSE_REVIEW_EFFORT = "max";

/**
 * Model-step budget for the review child. With `--preset empty` and tools disabled
 * a step is a pure generation turn, so this is only headroom for a stray extra turn
 * before the verdict. Without the preset, large diffs died deterministically: the
 * CLI's agent runtime spent every step exploring the repo (read tasks) and never
 * emitted the verdict — "model did not reach a terminal state within 1 step(s)"
 * at any small budget (reproduced on substrate PR #296's 72 KB diff, 2026-12-08;
 * the same prompt completes at 1 step with the empty preset).
 */
export const MUSE_REVIEW_MAX_MODEL_STEPS = 3;

/** A diff review can take minutes; the merge wait budget (`waitMs`) is for polling, not for this call. */
export const MUSE_REVIEW_TIMEOUT_MS = 600_000;

/**
 * One line of a failure message, secrets redacted, at most 200 chars. Keeps the
 * TAIL: the muse CLI prints its fatal reason last ("run ended with Failed: ..."),
 * after ~190 chars of workspace warnings that otherwise eat the whole budget and
 * misread as the cause (the 2026-12-08 "workspace untrusted" misdiagnosis).
 */
function shortError(text: string, ...exactSecrets: string[]): string {
	const line = redactSecrets(text, ...exactSecrets)
		.replace(/\s+/g, " ")
		.trim();
	if (!line) return "unknown error";
	return line.length <= 200 ? line : `…${line.slice(-199)}`;
}

/**
 * Reviews the PR's diff with Muse. Status is "completed" with a score and comments, or "failed" with a short error.
 * A score of 5 requires no comments and a lower score requires at least one, so the score always matches the findings.
 */
export async function reviewWithMuse(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	headSha: string;
	/** Bound on each child process (gh and git) and on the `muse exec` call. */
	timeoutMs: number;
	/**
	 * Explicit env for the review child; defaults to `process.env`. `MUSE_OAUTH_TOKEN`
	 * is read from here first (then `process.env`) and passed through to the child
	 * env only. Unlike planning, the review gate fails closed without it: CI has no
	 * CLI-stored login to fall back to.
	 */
	env?: Record<string, string | undefined>;
	now?: () => number;
	/** CI uplift prefix (trusted, our own text) prepended to the review prompt; absent = unchanged. */
	promptPrefix?: string;
	/** Untrusted background, already fenced, appended after the diff; absent = unchanged. */
	reference?: string;
}): Promise<ReviewResult> {
	const run = input.run ?? defaultRun;
	// Fail closed: CI/headless review has no CLI login to fall back to, so no
	// subscription OAuth token means no review spawn at all.
	const token = resolveMuseOAuthToken(input.env);
	const failed = (error: string): ReviewResult => ({
		source: "cli",
		status: "failed",
		score: null,
		comments: [],
		headSha: input.headSha,
		error: shortError(error, ...(token ? [token] : [])),
		at: (input.now ?? Date.now)(),
	});
	if (!token) {
		return failed(
			`muse auth missing: set ${MUSE_OAUTH_TOKEN_ENV} with the subscription OAuth token for headless \`muse exec\``,
		);
	}
	const view = run(
		["gh", "pr", "view", String(input.prNumber), "--repo", input.repo, "--json", "baseRefName"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (view.exitCode !== 0) return failed(`gh pr view failed: ${view.stderr}`);
	const base = baseBranch(view.stdout);
	if (!base) return failed("gh pr view returned no usable base branch");
	const fetched = run(["git", "fetch", "--quiet", "origin", "--", base], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (fetched.exitCode !== 0) return failed(`git fetch failed: ${fetched.stderr}`);
	// The reviewed commit, not the live PR head: the diff is exactly origin/base...headSha.
	const diff = run(["git", "diff", ...SAFE_DIFF_FLAGS, `origin/${base}...${input.headSha}`], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (diff.exitCode !== 0) return failed(`git diff failed: ${diff.stderr}`);
	if (!diff.stdout.trim()) return failed("git diff returned an empty diff");
	const diffBytes = Buffer.byteLength(diff.stdout);
	if (diffBytes > MAX_DIFF_BYTES) {
		return failed(`diff is ${diffBytes} bytes, over ${MAX_DIFF_BYTES}`);
	}
	// Isolated child: `--preset empty` plus tools off makes the review a plain
	// completion over the fenced diff — without the preset the CLI's agent runtime
	// explores the workspace with read tasks and a large diff never reaches a
	// verdict inside the step budget. ULTRATHINK_CHILD marks it so hooks do not
	// recurse. `muse exec` reads the prompt from a file (no stdin prompt), hence the temp dir.
	const nonce = randomBytes(16).toString("hex");
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-muse-review-"));
	const promptFile = join(dir, "prompt.txt");
	try {
		writeFileSync(
			promptFile,
			`${input.promptPrefix ? `${input.promptPrefix}\n\n` : ""}${claudeReviewPrompt(nonce)}\n\n${fenceDiff(diff.stdout, nonce)}${input.reference ? `\n\n${input.reference}` : ""}`,
			{
				encoding: "utf8",
				mode: 0o600,
			},
		);
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		return failed(
			`muse prompt file failed (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	let reply: { exitCode: number; stdout: string; stderr: string };
	try {
		reply = run(
			[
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
				...(MUSE_REVIEW_MODEL ? ["--model", MUSE_REVIEW_MODEL] : []),
				"--reasoning-effort",
				MUSE_REVIEW_EFFORT,
				"--prompt-file",
				promptFile,
			],
			{
				// The scratch dir, so the PR tree's project config never loads with the token.
				cwd: dir,
				timeoutMs: input.timeoutMs,
				// Allowlisted: a reviewer of an untrusted diff gets none of this process's secrets.
				env: { ...buildMuseChildEnv(process.env), [MUSE_OAUTH_TOKEN_ENV]: token },
				exactEnv: true,
			},
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (reply.exitCode !== 0) {
		return failed(`muse review failed (exit ${reply.exitCode}): ${reply.stderr}`);
	}
	let text: string;
	try {
		text = parseMuseJsonl(reply.stdout, reply.stderr, reply.exitCode, token);
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
	const parsed = parseReview(text);
	if (!parsed.ok) return failed(parsed.error);
	if (parsed.score === GREPTILE_MAX_SCORE && parsed.comments.length > 0) {
		return failed(`review scored ${GREPTILE_MAX_SCORE}/${GREPTILE_MAX_SCORE} but listed issues`);
	}
	if (parsed.score < GREPTILE_MAX_SCORE && parsed.comments.length === 0) {
		return failed(`review scored ${parsed.score}/${GREPTILE_MAX_SCORE} but listed no issue`);
	}
	return {
		source: "cli",
		status: "completed",
		score: parsed.score,
		comments: parsed.comments.map((comment) => ({
			body: comment.body,
			...(comment.path ? { path: comment.path } : {}),
			...(comment.line ? { line: comment.line } : {}),
			severity: comment.severity,
			kind: comment.kind,
			...(comment.priorId ? { priorId: comment.priorId } : {}),
		})),
		...(parsed.resolved ? { resolved: parsed.resolved } : {}),
		headSha: input.headSha,
		at: (input.now ?? Date.now)(),
	};
}

/** True only for `reviewer: "muse"`. */
export function usesMuseReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "muse";
}

/** True for any headless-CLI reviewer (`claude`, `muse`, or the `hierarchy` chain); each needs an explicit `--approve` to merge. */
export function usesLocalReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return (
		config.reviewer === "claude" || config.reviewer === "muse" || config.reviewer === "hierarchy"
	);
}
