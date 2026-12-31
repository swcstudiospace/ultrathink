// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The rules of the review -> fix -> review cycle, apart from what drives it: what follows a review, and whether a
 * fix produced a head worth reviewing. They read a {@link FixLoopState} and return a new decision; the statechart in
 * review-run.machine.ts moves between them. The state is plain data, so it can sit in a machine's context.
 */
import type { MuseFixLoopOutcome, MuseFixResult } from "./muse-fix-loop.ts";
import type { ReviewContinuumActor } from "./review-continuum.machine.ts";
import { FIX_LOOP_MAX_ROUNDS_ENV } from "./round-cap.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

/** One finished review and the head it was asked to review. */
export interface ReviewedRound {
	headSha: string;
	result: ReviewResult;
}

interface ReviewedHead {
	head: string;
	/** What the files hold, whatever commit carries them. */
	tree: string;
	author: string;
}

export interface FixLoopState {
	rounds: readonly ReviewedRound[];
	/** One audit attempt per round. */
	attempts: readonly ShipAttempt[];
	seenHeads: readonly string[];
	/** Reviewed heads in order, one per tree, so a repeated tree can name every actor in the cycle. */
	lineage: readonly ReviewedHead[];
}

export interface FixRequest {
	findings: ReviewComment[];
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
}

interface Settled {
	done: MuseFixLoopOutcome;
}

/** Deadline for the two cheap git reads that fingerprint a head. */
const FINGERPRINT_TIMEOUT_MS = 30_000;

/** Prior-head fingerprints seeded per run: ample for any real lineage, never unbounded. */
const MAX_PRIOR_HEAD_FINGERPRINTS = 64;

/**
 * A reviewed head's content fingerprint. The author is sanitised because it is untrusted text that reaches the
 * verdict. Undefined when git cannot answer, so the guard fails open to the commit-SHA check instead of stopping a
 * healthy loop.
 */
function fingerprint(run: Run, cwd: string, head: string): ReviewedHead | undefined {
	const shown = run(["git", "show", "-s", "--format=%T%n%an", head], {
		cwd,
		timeoutMs: FINGERPRINT_TIMEOUT_MS,
	});
	if (shown.exitCode !== 0) return undefined;
	const [tree = "", name = ""] = shown.stdout.split("\n");
	if (!/^[0-9a-f]{40,64}$/.test(tree.trim())) return undefined;
	const author = name
		.replace(/[^\p{L}\p{N} ._@[\]-]/gu, "")
		.trim()
		.slice(0, 60);
	return { head, tree: tree.trim(), author: author || "unknown" };
}

/** Adds a head to the ones already reviewed. */
function withHead(state: FixLoopState, head: string, seen: ReviewedHead | undefined): FixLoopState {
	const fresh = seen && !state.lineage.some(({ tree }) => tree === seen.tree);
	return {
		...state,
		seenHeads: [...state.seenHeads, head],
		lineage: fresh ? [...state.lineage, seen] : state.lineage,
	};
}

/**
 * The state after `reviewed`, where `priorHeads` are heads an earlier run reviewed. That list can come from a
 * comment, so it is untrusted: entries that are not hex object names never reach git, and the number of git calls is
 * bounded. Entries past the bound still count as seen by SHA.
 */
export function openFixLoop(
	reviewed: readonly { round: ReviewedRound; attempt: ShipAttempt }[],
	priorHeads: Iterable<string>,
	git: { run: Run; cwd: string },
): FixLoopState {
	let state: FixLoopState = {
		rounds: reviewed.map(({ round }) => round),
		attempts: reviewed.map(({ attempt }) => attempt),
		seenHeads: [],
		lineage: [],
	};
	const see = (head: string, readable: boolean): void => {
		if (state.seenHeads.includes(head)) return;
		state = withHead(state, head, readable ? fingerprint(git.run, git.cwd, head) : undefined);
	};
	for (const { headSha } of state.rounds) see(headSha, true);
	let left = MAX_PRIOR_HEAD_FINGERPRINTS;
	for (const head of priorHeads) {
		if (state.seenHeads.includes(head)) continue;
		const readable = left > 0 && /^[0-9a-f]{7,64}$/i.test(head);
		if (readable) left -= 1;
		see(head, readable);
	}
	return state;
}

export function withRound(
	state: FixLoopState,
	round: ReviewedRound,
	attempt: ShipAttempt,
): FixLoopState {
	return {
		...state,
		rounds: [...state.rounds, round],
		attempts: [...state.attempts, attempt],
	};
}

export function latestRound(state: FixLoopState): ReviewedRound {
	return state.rounds.at(-1) as ReviewedRound;
}

/** Ends the loop where it stands. */
export function settle(
	state: FixLoopState,
	status: MuseFixLoopOutcome["status"],
	reason?: string,
): Settled {
	return {
		done: {
			rounds: state.rounds.map(({ result }) => result),
			attempts: [...state.attempts],
			headSha: latestRound(state).headSha,
			status,
			...(reason === undefined ? {} : { reason }),
		},
	};
}

/**
 * What follows the latest review. `chart` has already recorded it and decides the two ends it owns: a pass, and the
 * round cap. A failed or timed-out review carries no findings, so the fixer never runs on one.
 */
export function judgeReview(
	state: FixLoopState,
	chart: ReviewContinuumActor,
	stop: (() => string | undefined) | undefined,
): Settled | { fix: FixRequest } {
	const { headSha, result } = latestRound(state);
	const { value, context } = chart.getSnapshot();
	if (value === "passedReview") return settle(state, "passed");
	if (result.status === "blocked") {
		return settle(state, "blocked", result.error ?? "review blocked");
	}
	if (result.status !== "completed") {
		return settle(state, "needs-fixes", result.error ?? `review ${result.status}`);
	}
	if (result.comments.length === 0) {
		return settle(state, "needs-fixes", "review did not list a finding to fix");
	}
	const stopped = stop?.();
	if (stopped !== undefined) return settle(state, "needs-fixes", stopped);
	if (value === "escalated") {
		// The count is clamped: earlier runs alone may exceed a cap that was lowered since.
		const { roundsUsed, maxRounds } = context;
		const { done } = settle(
			state,
			"needs-fixes",
			`round cap reached: ${Math.min(roundsUsed, maxRounds)}/${maxRounds} rounds used across all runs of this PR (${FIX_LOOP_MAX_ROUNDS_ENV}); the review hands off instead of iterating further`,
		);
		return { done: { ...done, capped: true } };
	}
	return { fix: { findings: result.comments, headSha, round: state.rounds.length } };
}

/**
 * Whether the fixer's result is a new head worth reviewing. A head is already reviewed by commit SHA or by tree: two
 * actors alternating the same change make a new commit every round but repeat a tree, and that is cycling too.
 */
export function judgeFix(
	state: FixLoopState,
	fixed: MuseFixResult,
	git: { run: Run; cwd: string },
): Settled | { review: string; state: FixLoopState } {
	const stop = (reason: string): Settled => settle(state, "needs-fixes", reason);
	if (!fixed.ok) return stop(fixed.error);
	const head = fixed.headSha;
	if (!fixed.committed || head === latestRound(state).headSha) {
		return stop(`fixer committed no changes for round ${state.rounds.length}`);
	}
	if (state.seenHeads.includes(head)) {
		return stop(
			`fixer returned to already-reviewed head ${head}: the loop is cycling without converging`,
		);
	}
	const seen = fingerprint(git.run, git.cwd, head);
	const from = state.lineage.findIndex(({ tree }) => tree === seen?.tree);
	const repeated = state.lineage[from];
	if (seen && repeated) {
		const actors = new Set([...state.lineage.slice(from), seen].map(({ author }) => author));
		return stop(
			`head ${head.slice(0, 8)} has the same tree as already-reviewed head ${repeated.head.slice(0, 8)}: the loop is cycling without converging; actors in the cycle: ${[...actors].join(", ")}`,
		);
	}
	return { review: head, state: withHead(state, head, seen) };
}
