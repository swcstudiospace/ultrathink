// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Fix-loop attempt budget for the Ultrathink review workflow.
 *
 * Pure helpers over the PR comment bodies the workflow already fetched: each
 * completed review round posts exactly one marker-carrying comment per head SHA,
 * so the attempt number for the next run is prior count + 1. The loop stops
 * posting new reviews once the number exceeds the configured cap and escalates
 * to HITL instead. No I/O, no secrets, no mutation.
 */

/** Marker every Ultrathink review comment carries (same marker the poster upserts). */
export const REVIEW_ATTEMPT_MARKER = "<!-- ultrathink-review -->";

export interface AttemptBudget {
	/** 1-based number of the run about to execute. */
	readonly attempt: number;
	/** Configured cap; the run must escalate instead of reviewing when attempt exceeds it. */
	readonly maxAttempts: number;
	/** True when the next run would exceed the cap. */
	readonly capped: boolean;
}

/** Count prior review rounds from comment bodies (marker matches only). */
export function countAttempts(commentBodies: readonly string[]): number {
	let count = 0;
	for (const body of commentBodies) {
		if (body.includes(REVIEW_ATTEMPT_MARKER)) count++;
	}
	return count;
}

/** Budget for the next run given prior review comment bodies and a positive cap. */
export function nextAttempt(commentBodies: readonly string[], maxAttempts: number): AttemptBudget {
	const cap = Math.floor(maxAttempts) > 0 ? Math.floor(maxAttempts) : 1;
	const attempt = countAttempts(commentBodies) + 1;
	return { attempt, maxAttempts: cap, capped: attempt > cap };
}
