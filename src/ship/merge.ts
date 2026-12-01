// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import {
	GREPTILE_MAX_SCORE,
	type PrStatus,
	type ReviewResult,
	type ReviewWaiver,
	type ShipConfig,
} from "./types.ts";

/** True when `waiver` is an explicit reviewer-"none" waiver (only honoured while the config still says "none"). */
export function isReviewWaiver(
	config: Pick<ShipConfig, "reviewer">,
	waiver: ReviewWaiver | undefined,
	headSha?: string,
): waiver is ReviewWaiver {
	return (
		config.reviewer === "none" &&
		waiver?.reviewer === "none" &&
		(headSha === undefined || waiver.headSha === headSha)
	);
}

/**
 * The review side of the gate: a completed review at or above minScore with no open comments (when required).
 * A score-less native verdict (CodeRabbit) is judged by its verdict, never by a synthesized score. An explicit
 * reviewer-"none" waiver for the review's head (or, with no review, for the gated head) also passes this side;
 * without a review or a waiver it fails.
 */
export function reviewPasses(
	config: ShipConfig,
	review: ReviewResult | undefined,
	waiver?: ReviewWaiver,
): boolean {
	if (isReviewWaiver(config, waiver, review?.headSha)) return true;
	if (!review || review.status !== "completed") return false;
	if (review.verdict !== undefined) {
		return review.verdict === "pass" && (!config.requireNoComments || review.comments.length === 0);
	}
	if (review.score === null || review.score < config.minScore) return false;
	return !config.requireNoComments || review.comments.length === 0;
}

export function mergeGate(input: {
	config: ShipConfig;
	status: PrStatus;
	latest?: ReviewResult;
	waiver?: ReviewWaiver;
}): {
	ok: boolean;
	reason: string;
} {
	const { config, status, latest, waiver } = input;
	const fail = (reason: string) => ({ ok: false, reason });
	const waived = isReviewWaiver(config, waiver, status.headSha);
	if (!waived) {
		if (!latest) return fail("no review has run");
		if (latest.status !== "completed") return fail(`review ${latest.status}`);
		if (latest.headSha && latest.headSha !== status.headSha)
			return fail("review is for an older commit");
		if (latest.verdict !== undefined) {
			if (latest.verdict === "fail")
				return fail(
					latest.comments.length > 0
						? `CodeRabbit reported ${latest.comments.length} open finding(s)`
						: "CodeRabbit verdict: fail",
				);
			if (config.requireNoComments && latest.comments.length > 0) {
				return fail(`${latest.comments.length} open review comment(s)`);
			}
		} else {
			if (latest.score === null) return fail("review has no score");
			if (latest.score < config.minScore) {
				return fail(
					`review score ${latest.score}/${GREPTILE_MAX_SCORE} is below ${config.minScore}/${GREPTILE_MAX_SCORE}`,
				);
			}
			if (config.requireNoComments && latest.comments.length > 0) {
				return fail(`${latest.comments.length} open review comment(s)`);
			}
		}
	}
	if (status.state !== "OPEN") return fail(`PR is ${status.state.toLowerCase()}`);
	if (status.mergeable === "CONFLICTING") return fail("merge conflicts");
	if (status.mergeable === "UNKNOWN") return fail("GitHub has not computed mergeability yet");
	if (status.checks === "failing") return fail("CI checks failing");
	if (status.checks === "pending") return fail("CI checks pending");
	return {
		ok: true,
		reason: waived ? "ready to merge (review waived: reviewer none)" : "ready to merge",
	};
}
