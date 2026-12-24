// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CodeRabbit review for ship's review step. CodeRabbit posts its findings as PR review threads and gives no
 * 0..5 score, so this reports its native verdict in the same ReviewResult shape: "pass" when no CodeRabbit
 * thread is open, "fail" (with the open findings listed) when any is. `score` stays null - no score is
 * synthesized - and `reviewPasses`/`mergeGate` judge `verdict` for such results. The reviewer is chosen only
 * by `ShipConfig.reviewer`; see usesCodeRabbitReviewer.
 */
import type { HeadReview, ReviewThread, ReviewThreads } from "./github.ts";
import { openThreadComments } from "./greptile.ts";
import type { ReviewComment, ReviewResult, ShipConfig } from "./types.ts";

/**
 * Severity as CodeRabbit itself stamps it in a finding's body: an explicit `Severity: <word>` label, the
 * coloured-circle word it heads actionable comments with (e.g. `_🟠 Major_`), or a severity badge image's alt
 * text. GitHub carries no severity field or label for a thread, so the body is the only place it exists; a body
 * with none of these markers carries no severity and none is invented from its prose. The stamped word may be
 * wrapped in emphasis markers (`_…_`), so a marker's end is a non-letter, not a `\b` (which `_` would defeat).
 */
const SEVERITY_LABEL = /\bseverity\s*[:=][\s*_]*([A-Za-z][A-Za-z-]*)/i;
const SEVERITY_EMOJI = /(?:🔴|🟠|🟡|⚪|🔵)[\s*_]*(critical|major|minor|trivial)(?![A-Za-z])/i;
const SEVERITY_BADGE =
	/(?:!\[|<img\b[^>]*\balt\s*=\s*["'])[\s*_]*?(critical|major|minor|trivial|p[0-3])(?![A-Za-z0-9])/i;

/** The severity CodeRabbit stamped in `body`, in its own wording (badge `P`-codes uppercased); undefined when it stamped none. */
function coderabbitSeverity(body: string): string | undefined {
	const labelled = SEVERITY_LABEL.exec(body)?.[1];
	if (labelled !== undefined) {
		const first = labelled[0];
		if (first === undefined) return undefined;
		return /^p[0-3]$/i.test(labelled)
			? labelled.toUpperCase()
			: first.toUpperCase() + labelled.slice(1).toLowerCase();
	}
	const stamped = SEVERITY_EMOJI.exec(body)?.[1] ?? SEVERITY_BADGE.exec(body)?.[1];
	if (stamped === undefined) return undefined;
	const first = stamped[0];
	if (first === undefined) return undefined;
	return /^p[0-3]$/i.test(stamped)
		? stamped.toUpperCase()
		: first.toUpperCase() + stamped.slice(1).toLowerCase();
}

/**
 * Category as CodeRabbit itself stamps it in a finding's body: the `_Potential issue_` header it heads actionable
 * comments with (the stamped form is `_⚠️ Potential issue_`, with leading emphasis tolerated). Anchored at the
 * body's start, so a prose mention of a potential issue elsewhere is not a stamped category.
 */
const CATEGORY_HEADER = /^(?:[\s*_]*⚠️[\s*_]*|[\s*_]*[_*]\s*)Potential issue/i;

/** The category CodeRabbit stamped in `body`, or undefined when it stamped none. */
function coderabbitCategory(body: string): string | undefined {
	return CATEGORY_HEADER.test(body) ? "potential-issue" : undefined;
}

/**
 * Open CodeRabbit findings in the shared comment shape: `openThreadComments` as Greptile uses it, with each
 * comment's `severity` filled from CodeRabbit's own body marker only when the shared mapping left it absent
 * (a Greptile-style badge severity already mapped is kept as-is).
 */
function openCodeRabbitThreadComments(threads: ReviewThread[]): ReviewComment[] {
	return openThreadComments(threads).map((comment) => {
		if (comment.severity) return comment;
		const severity = coderabbitSeverity(comment.body);
		const category = comment.category ? undefined : coderabbitCategory(comment.body);
		let next = comment;
		if (severity) next = { ...next, severity };
		if (category) next = { ...next, category };
		return next;
	});
}
/**
 * Reviews the PR by its CodeRabbit threads. Status is "completed" with verdict "fail" and the open findings listed
 * when any is open, or "completed" with verdict "pass" when none is and CodeRabbit finished this head. With no
 * finding and no such evidence the review is "pending". A failed thread or evidence lookup is "unverified": no
 * verdict is claimed, and the caller retries without recording a round.
 */
export async function reviewWithCodeRabbit(input: {
	headSha: string;
	/** The PR's CodeRabbit review threads on GitHub (github.reviewThreads with provider "coderabbit"). */
	reviewThreads: () => ReviewThreads | Promise<ReviewThreads>;
	/** Whether CodeRabbit finished `headSha` (github.coderabbitReviewed). Optional: the direct-`threads` path never calls it, and its absence fails closed on the fetched path. */
	reviewedHead?: () => HeadReview | Promise<HeadReview>;
	now?: () => number;
	threads?: ReviewThread[];
}): Promise<ReviewResult> {
	const now = input.now ?? Date.now;
	const base = { source: "pr" as const, headSha: input.headSha, score: null };
	// The direct-threads path (fixtures/callers supplying threads) never
	// reads head evidence, as before; a missing or throwing lookup on the
	// fetched path fails closed instead of aborting the review.
	// Read before the threads: a review that finishes in between must not pass on the older, empty thread list.
	let head: HeadReview | undefined;
	if (input.threads === undefined) {
		try {
			head = input.reviewedHead
				? await input.reviewedHead()
				: { ok: false, error: "cannot verify that CodeRabbit reviewed this head" };
		} catch (error) {
			head = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}
	const threads: ReviewThreads =
		input.threads !== undefined
			? { ok: true, threads: input.threads }
			: await input.reviewThreads();
	if (!threads.ok)
		return { ...base, status: "unverified", comments: [], error: threads.error, at: now() };
	const comments = openCodeRabbitThreadComments(threads.threads);
	if (head !== undefined) {
		if (!head.ok) return { ...base, status: "unverified", comments: [], error: head.error, at: now() };
		if (!head.reviewed) {
			const error = "CodeRabbit has not finished reviewing this head";
			return { ...base, status: "pending", comments, error, at: now() };
		}
	}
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
