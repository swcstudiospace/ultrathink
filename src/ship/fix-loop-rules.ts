// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The rules of the review -> fix -> review cycle, apart from what drives it: what follows a review, and whether a
 * fix produced a head worth reviewing. They read a {@link FixLoopState} and return a new decision; the statechart in
 * review-run.machine.ts moves between them. The state is plain data, so it can sit in a machine's context.
 */
import type { AbsoluteCheckVerdict } from "./absolute-check.ts";
import { normaliseSeverity } from "./findings.ts";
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

/** Identity of one raised finding across rounds: its ledger id when the driver stamped one, else its content. */
function findingKey(comment: ReviewComment): string {
	if (comment.findingId) return `id:${comment.findingId}`;
	return `content:${comment.path ?? ""}|${comment.line ?? ""}|${comment.body.split("\n")[0] ?? ""}`;
}

/**
 * The latest round's NEW blocker/major findings (Candidate B): comments of blocker or major severity (the
 * ledger's normalisation - an unclassified comment counts as major) whose identity no earlier round raised.
 * A re-raise of an already-seen finding is not new: the driver's known stale re-raises are exactly what the
 * quiet round discounts. A re-raise at a HIGHER severity than any earlier raise of the same identity is new
 * (an escalation is fresh signal, not repetition).
 */
/** Severity ranks for the escalation rule in newSevereFindings. */
const SEVERITY_RANK: Record<string, number> = { blocker: 4, major: 3, minor: 2, nit: 1 };

export function newSevereFindings(state: FixLoopState): ReviewComment[] {
	// The highest severity each finding identity has been raised at in
	// earlier rounds. A latest-round blocker/major is NEW when its
	// identity was never raised, or when it is raised ABOVE every
	// earlier severity for that identity (PR #757 F-30): an escalation
	// (a minor re-judged a blocker) is new signal, where a same-severity
	// re-raise is the driver's known stale repetition. This strengthens
	// the pilot's identity rule in the safe direction only - it can
	// keep rounds running, never stop them earlier.
	const seen = new Map<string, number>();
	for (const round of state.rounds.slice(0, -1)) {
		for (const comment of round.result.comments) {
			const key = findingKey(comment);
			const rank = SEVERITY_RANK[normaliseSeverity(comment.severity)] ?? 0;
			if (rank > (seen.get(key) ?? 0)) seen.set(key, rank);
		}
	}
	return latestRound(state).result.comments.filter((comment) => {
		const severity = normaliseSeverity(comment.severity);
		if (severity !== "blocker" && severity !== "major") return false;
		return (SEVERITY_RANK[severity] ?? 0) > (seen.get(findingKey(comment)) ?? 0);
	});
}

/**
 * Whether the latest round is a quiet round (Candidate B, adopted 2027-01-01 as the estate review policy): a
 * completed round that raised no new blocker or major finding. On a quiet round the loop's remaining
 * verification is the one absolute check at the final revision, not another discriminating round.
 */
export function isQuietRound(state: FixLoopState): boolean {
	return latestRound(state).result.status === "completed" && newSevereFindings(state).length === 0;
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
	candidateB?: AbsoluteCheckVerdict,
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
	if (candidateB !== undefined) {
		// Candidate B (adopted 2027-01-01): the caller ran the one absolute
		// check for this quiet round's head, and its verdict ends the loop
		// here. A pass accepts the head with the round's score recorded as
		// achieved; a failure names the checks red beyond the baseline-red
		// set - the PR's own red CI, which no finding fix applies to and
		// nothing merges over. Every earlier branch keeps its precedence:
		// a pass, a block, the caller's stop and the round cap all settle
		// before this branch is reached, so a quiet round at the cap still
		// hands off at the cap, exactly as the baseline loop does.
		const round = state.rounds.length;
		const { done } = candidateB.passed
			? settle(
					state,
					"passed",
					`round ${round} was quiet (no new blocker or major finding); the absolute check at ${headSha} passed under candidate B - discriminating rounds stop here, with the score recorded as achieved`,
				)
			: settle(
					state,
					"needs-fixes",
					`round ${round} was quiet (no new blocker or major finding), but the absolute check at ${headSha} failed under candidate B: ${candidateB.failingChecks.join(", ")}`,
				);
		return { done: { ...done, candidateB: { round, verdict: candidateB } } };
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
