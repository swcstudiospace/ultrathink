// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CodeRabbit review for ship's review step. CodeRabbit posts its findings as PR review threads and gives no
 * 0..5 score, so this reports its native verdict in the same ReviewResult shape: "pass" when no CodeRabbit
 * thread is open, "fail" (with the open findings listed) when any is. `score` stays null - no score is
 * synthesized - and `reviewPasses`/`mergeGate` judge `verdict` for such results. The reviewer is chosen only
 * by `ShipConfig.reviewer`; see usesCodeRabbitReviewer.
 */
import type { ReviewThread, ReviewThreads } from "./github.ts";
import { openThreadComments } from "./greptile.ts";
import type { ReviewResult, ShipConfig } from "./types.ts";

/**
 * Reviews the PR by its CodeRabbit threads. Status is "completed" with verdict "pass" and no comments when no
 * CodeRabbit finding is open, or "completed" with verdict "fail" and the open findings listed. A failed thread
 * scan is "unverified": no verdict is claimed, and the caller retries the scan without recording a round.
 */
export async function reviewWithCodeRabbit(input: {
	headSha: string;
	/** The PR's CodeRabbit review threads on GitHub (github.reviewThreads with provider "coderabbit"). */
	reviewThreads: () => ReviewThreads | Promise<ReviewThreads>;
	now?: () => number;
	threads?: ReviewThread[];
}): Promise<ReviewResult> {
	const now = input.now ?? Date.now;
	const base = { source: "pr" as const, headSha: input.headSha, score: null };
	if (input.threads !== undefined) {
		const comments = openThreadComments(input.threads);
		return {
			...base,
			status: "completed",
			verdict: comments.length === 0 ? "pass" : "fail",
			comments,
			at: now(),
		};
	}
	const threads = await input.reviewThreads();
	if (!threads.ok)
		return { ...base, status: "unverified", comments: [], error: threads.error, at: now() };
	const comments = openThreadComments(threads.threads);
	return {
		...base,
		status: "completed",
		verdict: comments.length === 0 ? "pass" : "fail",
		comments,
		at: now(),
	};
}

/** The config's `reviewer` key alone decides: "coderabbit" uses reviewWithCodeRabbit. */
export function usesCodeRabbitReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "coderabbit";
}

/** True when no review provider runs: stepReview records an explicit waiver instead of a review. */
export function usesNoReviewer(config: Pick<ShipConfig, "reviewer">): boolean {
	return config.reviewer === "none";
}
