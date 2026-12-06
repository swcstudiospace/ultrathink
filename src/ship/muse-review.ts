// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse review for ship's review step. A headless `muse exec` call (the Muse subscription transport, see
 * `src/muse/complete.ts`) reads the PR diff and returns a score, advisory confidence, and comments. It
 * reports the same ReviewResult as the Greptile and Claude reviews, so the merge gate (reviewPasses) judges
 * all three alike; confidence is recorded and shown, never gating. The reviewer is chosen only by
 * `ShipConfig.reviewer`; see usesMuseReviewer. The shared prompt/parser live in `src/review/muse-ember.ts`.
 */
import { MAX_EMBER_DIFF_BYTES, runEmberReview } from "../review/muse-ember.ts";
import { createMuseCompleter, type MuseCompleter } from "../muse/complete.ts";
import { MUSE_MODEL_DEFAULT } from "../muse/types.ts";
import type { MuseEffort } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { CLAUDE_REVIEW_TIMEOUT_MS } from "./claude-review.ts";
import { defaultRun } from "./run.ts";
import type { ReviewResult, Run, ShipConfig } from "./types.ts";
export const MUSE_REVIEW_TIMEOUT_MS = CLAUDE_REVIEW_TIMEOUT_MS;
export const MUSE_REVIEW_SIGNAL = "muse-ember";

/** Re-export for tests/seams: the completer type the caller may inject. */
export type { MuseCompleter };

/** One failure line, secrets redacted, at most 200 chars. */
function shortLine(text: string): string {
	const line = redactSecrets(text).replace(/\s+/g, " ").trim();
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
 * Reviews the PR's diff with Muse. Status is "completed" with a score, advisory confidence and comments, or
 * "failed" with a short error. The diff acquisition (Run-based gh/git calls) and the nonce-fenced untrusted
 * diff mirror claude-review.ts; only the transport differs: an injectable MuseCompleter (production: the
 * Muse CLI completer; tests: an echo-style fake with no binary). A score of 5 requires no comments and a
 * lower score requires at least one, enforced by the shared parser.
 */
export async function reviewWithMuse(input: {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	headSha: string;
	/** Bound on each child process (gh/git) and on the Muse completion. */
	timeoutMs: number;
	now?: () => number;
	/** Transport seam: defaults to the Muse CLI completer. Tests inject a fake; no binary is run. */
	completer?: MuseCompleter;
	/**
	 * BYO user config (phase 177 `muse` keys) for the production transport:
	 * the user's own model/effort selection. Empty/undefined inherits the CLI
	 * session default, i.e. the user's own `muse login` - never owner-held
	 * material. Ignored when `completer` is injected.
	 */
	model?: string;
	reasoningEffort?: MuseEffort;
}): Promise<ReviewResult> {
	const run = input.run ?? defaultRun;
	const failed = (error: string): ReviewResult => ({
		source: "cli",
		status: "failed",
		score: null,
		comments: [],
		headSha: input.headSha,
		error: shortLine(error),
		at: (input.now ?? Date.now)(),
	});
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
	const completer =
		input.completer ??
		createMuseCompleter({
			// Explicit model default (reliable across subscriptions); a user selection in input.model overrides it.
			model: input.model ?? MUSE_MODEL_DEFAULT,
			// Large diffs need several model steps and no muse-internal tools: one step only completes small prompts.
			preset: "empty",
			maxModelSteps: 4,
			reasoningEffort: input.reasoningEffort,
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
		});
	try {
		const output = await runEmberReview({
			diff: diff.stdout,
			repo: input.repo,
			base,
			headSha: input.headSha,
			completer,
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

/** The config's `reviewer` key alone decides the review step: only "muse" uses reviewWithMuse (see cli.ts stepReview for the other reviewers). */
export function usesMuseReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "muse";
}
