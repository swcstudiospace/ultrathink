// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse review for ship's review step. A headless `muse exec` call reads the PR diff and returns a score and
 * comments. It reports the same ReviewResult as the Greptile and Claude reviews, so the merge gate
 * (reviewPasses) judges all alike; confidence is recorded and shown when the Ember transport answers,
 * never gating. The reviewer is chosen only by `ShipConfig.reviewer`; see usesMuseReviewer.
 *
 * Two transports, one gate. The default production path spawns `muse exec` through the caller's `Run`
 * (the same seam the fix loop and the workflow drive), so a fake `Run` proves the whole review with no
 * binary. When the caller injects a `MuseCompleter`, the shared Ember prompt/parser in
 * `src/review/muse-ember.ts` answers instead (advisory confidence, model, signal source).
 *
 * Unlike planning, the review gate fails closed without the subscription OAuth token in
 * `MUSE_OAUTH_TOKEN` (explicit `input.env` first, then `process.env`): CI has no CLI-stored
 * login to fall back to. The token rides the child env only (never argv, never the prompt,
 * never logs); error text runs through `redactSecrets` with the live token as an exact
 * secret, so the token never surfaces in failures.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_EMBER_DIFF_BYTES, runEmberReview } from "../review/muse-ember.ts";
import {
	MUSE_OAUTH_TOKEN_ENV,
	parseMuseJsonl,
	resolveMuseOAuthToken,
	type MuseCompleter,
} from "../muse/complete.ts";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import type { MuseEffort } from "../muse/types.ts";
import { ROUTE_DEFAULT_MODELS } from "../route-defaults.ts";
import { redactSecrets } from "../redact.ts";
import {
	CLAUDE_REVIEW_TIMEOUT_MS,
	claudeReviewPrompt,
	fenceDiff,
	parseReview,
} from "./claude-review.ts";
import { defaultRun } from "./run.ts";
import { GREPTILE_MAX_SCORE, type ReviewResult, type Run, type ShipConfig } from "./types.ts";

export const MUSE_REVIEW_TIMEOUT_MS = CLAUDE_REVIEW_TIMEOUT_MS;
export const MUSE_REVIEW_SIGNAL = "muse-ember";

/**
 * Fixed model for the review child; the user's `muse.model` is for planning, not for this
 * gate. Same value as `MUSE_MODEL_DEFAULT` (`ROUTE_DEFAULT_MODELS.muse`); kept as a named
 * export for the fix loop, which pins the same model for its fixer children.
 */
export const MUSE_REVIEW_MODEL = ROUTE_DEFAULT_MODELS.muse;

/** Re-export for tests/seams: the completer type the caller may inject. */
export type { MuseCompleter };

/**
 * One line of a failure message, secrets redacted, at most 200 chars. `exactSecrets`
 * (the live OAuth token) is masked first via `redactSecrets`, so a child that echoes the
 * token never surfaces it in the failure.
 */
function shortError(text: string, ...exactSecrets: string[]): string {
	const line = redactSecrets(text, ...exactSecrets)
		.replace(/\s+/g, " ")
		.trim();
	return line.slice(0, 200) || "unknown error";
}

/** The PR's base branch from `gh pr view --json baseRefName`; undefined for anything unusable, so no name starting with "-" reaches git. */
function baseBranch(stdout: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(stdout);
		if (typeof parsed !== "object" || parsed === null || !("baseRefName" in parsed))
			return undefined;
		const name = typeof parsed.baseRefName === "string" ? parsed.baseRefName.trim() : "";
		return name && !name.startsWith("-") ? name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Reviews the PR's diff with Muse. Status is "completed" with a score and comments (plus advisory
 * confidence, model and signal source on the Ember transport), or "failed" with a short error. A
 * score of 5 requires no comments and a lower score requires at least one, so the score always
 * matches the findings. Without the subscription OAuth token the review fails closed before any
 * child runs.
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
	/**
	 * Transport seam: when injected, the shared Ember prompt/parser answers through it
	 * (tests inject a fake; no binary is run). When absent, `muse exec` is spawned
	 * through `run`, so the same fake-`Run` harness proves the review end to end.
	 */
	completer?: MuseCompleter;
	/**
	 * BYO user config (phase 177 `muse` keys) for the injected-completer path: the
	 * user's own model/effort selection. Empty/undefined inherits the CLI session
	 * default. Ignored by the `run` transport, which pins `MUSE_REVIEW_MODEL`.
	 */
	model?: string;
	reasoningEffort?: MuseEffort;
}): Promise<ReviewResult> {
	const run = input.run ?? defaultRun;
	// Fail closed: CI/headless review has no CLI login to fall back to, so no
	// subscription OAuth token means no review at all, before any child runs.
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
			`muse auth missing: set ${MUSE_OAUTH_TOKEN_ENV} with the subscription OAuth token for headless review`,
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
	const diff = run(["git", "diff", `origin/${base}...${input.headSha}`], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (diff.exitCode !== 0) return failed(`git diff failed: ${diff.stderr}`);
	if (!diff.stdout.trim()) return failed("git diff returned an empty diff");
	const diffBytes = Buffer.byteLength(diff.stdout);
	if (diffBytes > MAX_EMBER_DIFF_BYTES) {
		return failed(`diff is ${diffBytes} bytes, over ${MAX_EMBER_DIFF_BYTES}`);
	}
	if (input.completer) {
		try {
			const output = await runEmberReview({
				diff: diff.stdout,
				repo: input.repo,
				base,
				headSha: input.headSha,
				completer: input.completer,
			});
			return {
				source: "cli",
				status: "completed",
				score: output.score,
				confidence: output.confidence,
				model: output.model,
				signalSource: MUSE_REVIEW_SIGNAL,
				comments: output.comments.map((body) => ({ body })),
				headSha: input.headSha,
				at: (input.now ?? Date.now)(),
			};
		} catch (error) {
			return failed(error instanceof Error ? error.message : String(error));
		}
	}
	// Isolated child: tools off and one model step, so the review is a plain completion. ULTRATHINK_CHILD marks
	// it so hooks do not recurse. `muse exec` reads the prompt from a file (no stdin prompt), hence the temp dir.
	const nonce = randomBytes(16).toString("hex");
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-muse-review-"));
	const promptFile = join(dir, "prompt.txt");
	try {
		writeFileSync(promptFile, `${claudeReviewPrompt(nonce)}\n\n${fenceDiff(diff.stdout, nonce)}`, {
			encoding: "utf8",
			mode: 0o600,
		});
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
				"env",
				"ULTRATHINK_CHILD=1",
				`${MUSE_OAUTH_TOKEN_ENV}=${token}`,
				"muse",
				"exec",
				"--json",
				"--disable-shell",
				"--disable-write",
				"--disable-web-tools",
				"--max-model-steps",
				"1",
				"--model",
				MUSE_REVIEW_MODEL,
				"--reasoning-effort",
				DEFAULT_MUSE_CONFIG.reasoningEffort,
				"--prompt-file",
				promptFile,
			],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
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
		comments: parsed.comments.map((body) => ({ body })),
		headSha: input.headSha,
		at: (input.now ?? Date.now)(),
	};
}

/** The config's `reviewer` key alone decides the review step: only "muse" uses reviewWithMuse (see cli.ts stepReview for the other reviewers). */
export function usesMuseReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "muse";
}

/** True for either headless-CLI reviewer (`claude` or `muse`); both need an explicit `--approve` to merge. */
export function usesLocalReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "claude" || config.reviewer === "muse";
}
