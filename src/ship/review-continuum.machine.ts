// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * review-continuum.machine.ts - the Code Review continuum (Ultrathink
 * Continuum Upgrade W2, ULTRATHINK-162).
 *
 * The review lifecycle of one PR as an XState statechart, in the pattern
 * of `src/continuum/kernel/planning-session.machine.ts` (setup-typed
 * machine, versioned, bounded context): rounds are recorded transitions
 * with applied-event ids, not a process-memory loop counter. The chart
 * composes with the two landed records rather than forking them:
 *
 *   - the per-head phase node (`review-node.ts`, the kernel phase
 *     machine) still records each head's phase history;
 *   - the findings-return bundle (`findings-return.ts`, #702) is the
 *     escalation's payload: at the cap the chart enters `escalated`,
 *     whose ENTRY action stamps the escalation record (findings bundle
 *     summary + the recorded score path) - escalation is a state the
 *     chart is in, not an afterthought bolted onto a loop exit.
 *
 * Cap: `maxRounds` resolves through the fix loop's own resolver
 * (`resolveFixLoopMaxRounds`), whose code default is now 5
 * (ULTRATHINK_REVIEW_MAX_ROUNDS still overrides per environment, and a
 * per-repo recorded override still wins in the review plane's
 * repo-config ceilings, which may only tighten).
 *
 * End states of the #702 flow, reconciled: for a PR with a live
 * originating session the cap leads escalated -> awaitingFix ->
 * finalScoring -> scoreRecorded -> merged. The old held + Session Lane
 * work-order end state survives only for the absent-originator case,
 * modelled as `handoffRecorded`: the handoff names the main seat as the
 * re-seating actor, so an absent originator is a recorded state, never
 * a silent stall.
 *
 * Score capture: a final score is accepted only from a completed review
 * of a NON-return head - the head named at the cap (`returnHeadSha`) can
 * never supply the final score, and the scored head must be the chart's
 * current head (the #702 head-binding discipline). Merge is guarded on
 * all-green CI for the scored head: red CI blocks the merge even at the
 * cap, with the escalation already fired.
 *
 * Replay safety: every event carries an `eventId`; an id that was
 * already applied is refused by `sendReviewEvent` before it reaches the
 * actor, so a duplicated transition event never double-advances a round.
 * A process dying mid-round loses nothing the chart recorded: the
 * snapshot (`snapshotReviewContinuum`) restores roundsUsed exactly, and
 * a round that was started but never completed counts for nothing - no
 * phantom round.
 */
import { assign, createActor, setup, type Actor } from "xstate";
import { resolveFixLoopMaxRoundsInput } from "./muse-fix-loop.ts";

export const REVIEW_CONTINUUM_VERSION = "1.0.0";

/** The escalation record stamped by the `escalated` state's entry action. */
export interface ReviewEscalationRecord {
	/** ISO time the chart entered `escalated`. */
	at: string;
	roundsUsed: number;
	maxRounds: number;
	/** Driver score at the cap; null when the last round produced none. */
	score: number | null;
	/** Outstanding findings carried by the bundle at the cap. */
	findingsCount: number;
	/** Who the bundle is addressed to, when resolved. */
	addressedTo?: string;
	/** True when a live originating session was identified at the cap. */
	originatorPresent: boolean;
	/** Where the final score will be recorded: the #702 score path. */
	scorePath: string;
}

/** The recorded handoff for a PR whose originator is absent at the cap. */
export interface ReviewHandoffRecord {
	at: string;
	reason: "originator_absent";
	/** The actor that re-seats the handoff: the main seat, by programme default. */
	reseatBy: "main-seat";
	addressedTo?: string;
}

export interface ReviewContinuumContext {
	repo: string;
	pr: number;
	/** The head the chart currently stands on. */
	headSha: string;
	/** The head whose findings were returned at the cap; it can never supply the final score. */
	returnHeadSha?: string;
	maxRounds: number;
	roundsUsed: number;
	/** The round in flight, when one has started and not yet completed. */
	inFlightRound?: number;
	lastScore: number | null;
	finalScore: number | null;
	/** The head the final score was captured for. */
	scoreHeadSha?: string;
	ciGreen: boolean;
	originatorPresent: boolean;
	addressedTo?: string;
	findingsCount: number;
	escalation?: ReviewEscalationRecord;
	handoff?: ReviewHandoffRecord;
	appliedEventIds: string[];
	history: { at: string; event: string; note?: string }[];
}

export type ReviewContinuumEvent =
	| { type: "ROUND_STARTED"; eventId: string; at: string; round: number }
	| {
			type: "ROUND_COMPLETED";
			eventId: string;
			at: string;
			round: number;
			passed: boolean;
			score: number | null;
			findingsCount?: number;
			addressedTo?: string;
			originatorPresent?: boolean;
	  }
	| { type: "FIX_PUSHED"; eventId: string; at: string; headSha: string }
	| { type: "CI_UPDATED"; eventId: string; at: string; headSha: string; green: boolean }
	| { type: "FINAL_SCORE"; eventId: string; at: string; headSha: string; score: number }
	| { type: "MERGE"; eventId: string; at: string }
	| { type: "ORIGINATOR_ABSENT"; eventId: string; at: string }
	| { type: "RESEAT"; eventId: string; at: string; addressedTo: string };

const SCORE_PATH = "verdict comment + review ledger findings-return record (finalScore)";

function markApplied(
	context: ReviewContinuumContext,
	event: { eventId: string; at: string; type: string },
) {
	return {
		appliedEventIds: [...context.appliedEventIds, event.eventId],
		history: [...context.history, { at: event.at, event: event.type }],
	};
}

export const reviewContinuumMachine = setup({
	types: {
		context: {} as ReviewContinuumContext,
		events: {} as ReviewContinuumEvent,
		input: {} as {
			repo: string;
			pr: number;
			headSha: string;
			maxRounds?: number;
			originatorPresent?: boolean;
			addressedTo?: string;
		},
	},
	guards: {
		passed: ({ event }) => event.type === "ROUND_COMPLETED" && event.passed,
		isCapRound: ({ context, event }) =>
			event.type === "ROUND_COMPLETED" && !event.passed && event.round >= context.maxRounds,
		scoreHeadIsCurrentNonReturn: ({ context, event }) =>
			event.type === "FINAL_SCORE" &&
			event.headSha === context.headSha &&
			event.headSha !== context.returnHeadSha,
		ciGreenForScoredHead: ({ context }) =>
			context.ciGreen && context.finalScore !== null && context.scoreHeadSha === context.headSha,
		originatorIsPresent: ({ context }) => context.originatorPresent,
	},
	actions: {
		recordRoundStarted: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "ROUND_STARTED" ? { inFlightRound: event.round } : {}),
		})),
		recordRoundCompleted: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "ROUND_COMPLETED"
				? {
						roundsUsed: Math.max(context.roundsUsed, event.round),
						inFlightRound: undefined,
						lastScore: event.score,
						findingsCount: event.findingsCount ?? context.findingsCount,
						addressedTo: event.addressedTo ?? context.addressedTo,
						originatorPresent: event.originatorPresent ?? context.originatorPresent,
					}
				: {}),
		})),
		prepareEscalation: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "ROUND_COMPLETED"
				? {
						roundsUsed: Math.max(context.roundsUsed, event.round),
						inFlightRound: undefined,
						lastScore: event.score,
						findingsCount: event.findingsCount ?? context.findingsCount,
						addressedTo: event.addressedTo ?? context.addressedTo,
						originatorPresent: event.originatorPresent ?? context.originatorPresent,
						returnHeadSha: context.headSha,
					}
				: {}),
		})),
		// ENTRY action of `escalated`: the escalation record is stamped on
		// entry, from the context the completing round just recorded - the
		// findings bundle + score path leave with the state, not after it.
		stampEscalation: assign(({ context, event }) => ({
			escalation: {
				at: event.at,
				roundsUsed: context.roundsUsed,
				maxRounds: context.maxRounds,
				score: context.lastScore,
				findingsCount: context.findingsCount,
				...(context.addressedTo ? { addressedTo: context.addressedTo } : {}),
				originatorPresent: context.originatorPresent,
				scorePath: SCORE_PATH,
			},
		})),
		recordHandoff: assign(({ context, event }) => ({
			...markApplied(context, event),
			handoff: {
				at: event.at,
				reason: "originator_absent" as const,
				reseatBy: "main-seat" as const,
				...(context.addressedTo ? { addressedTo: context.addressedTo } : {}),
			},
		})),
		recordReseat: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "RESEAT"
				? { addressedTo: event.addressedTo, originatorPresent: true }
				: {}),
		})),
		recordFixPushed: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "FIX_PUSHED" ? { headSha: event.headSha } : {}),
		})),
		recordCi: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "CI_UPDATED"
				? { ciGreen: event.headSha === context.headSha ? event.green : context.ciGreen }
				: {}),
		})),
		recordFinalScore: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "FINAL_SCORE"
				? { finalScore: event.score, scoreHeadSha: event.headSha }
				: {}),
		})),
		recordMerge: assign(({ context, event }) => ({ ...markApplied(context, event) })),
	},
}).createMachine({
	id: "review-continuum",
	initial: "reviewing",
	context: ({ input }) => ({
		repo: input.repo,
		pr: input.pr,
		headSha: input.headSha,
		maxRounds: resolveFixLoopMaxRoundsInput(input.maxRounds),
		roundsUsed: 0,
		lastScore: null,
		finalScore: null,
		ciGreen: false,
		originatorPresent: input.originatorPresent ?? false,
		...(input.addressedTo ? { addressedTo: input.addressedTo } : {}),
		findingsCount: 0,
		appliedEventIds: [],
		history: [],
	}),
	states: {
		reviewing: {
			on: {
				ROUND_STARTED: { actions: "recordRoundStarted" },
				CI_UPDATED: { actions: "recordCi" },
				ROUND_COMPLETED: [
					{
						guard: "passed",
						target: "passedReview",
						actions: "recordRoundCompleted",
					},
					{
						guard: "isCapRound",
						target: "escalated",
						actions: "prepareEscalation",
					},
					{ actions: "recordRoundCompleted" },
				],
			},
		},
		passedReview: {
			on: {
				CI_UPDATED: { actions: "recordCi" },
				FINAL_SCORE: {
					guard: "scoreHeadIsCurrentNonReturn",
					target: "scoreRecorded",
					actions: "recordFinalScore",
				},
			},
		},
		escalated: {
			entry: "stampEscalation",
			on: {
				ORIGINATOR_ABSENT: { target: "handoffRecorded", actions: "recordHandoff" },
				FIX_PUSHED: {
					guard: "originatorIsPresent",
					target: "finalScoring",
					actions: "recordFixPushed",
				},
			},
		},
		handoffRecorded: {
			on: {
				RESEAT: { target: "awaitingFix", actions: "recordReseat" },
				FIX_PUSHED: { target: "finalScoring", actions: "recordFixPushed" },
			},
		},
		awaitingFix: {
			on: {
				FIX_PUSHED: { target: "finalScoring", actions: "recordFixPushed" },
			},
		},
		finalScoring: {
			on: {
				CI_UPDATED: { actions: "recordCi" },
				FINAL_SCORE: {
					guard: "scoreHeadIsCurrentNonReturn",
					target: "scoreRecorded",
					actions: "recordFinalScore",
				},
			},
		},
		scoreRecorded: {
			on: {
				CI_UPDATED: { actions: "recordCi" },
				MERGE: { guard: "ciGreenForScoredHead", target: "merged", actions: "recordMerge" },
			},
		},
		merged: { type: "final" },
	},
});

export type ReviewContinuumActor = Actor<typeof reviewContinuumMachine>;

/** Creates and starts a review continuum actor for one PR. */
export function createReviewContinuum(input: {
	repo: string;
	pr: number;
	headSha: string;
	maxRounds?: number;
	originatorPresent?: boolean;
	addressedTo?: string;
}): ReviewContinuumActor {
	const actor = createActor(reviewContinuumMachine, { input });
	actor.start();
	return actor;
}

/** Serialises the actor (the mid-round-kill recovery route): JSON of the persisted snapshot. */
export function snapshotReviewContinuum(actor: ReviewContinuumActor): string {
	return JSON.stringify(actor.getPersistedSnapshot());
}

/** Restores an actor from `snapshotReviewContinuum` output; recorded state is exactly as snapshotted. */
export function restoreReviewContinuum(snapshot: string): ReviewContinuumActor {
	const actor = createActor(reviewContinuumMachine, {
		snapshot: JSON.parse(snapshot),
		// The restored snapshot carries the real context; the input is
		// present only because the machine's options type requires one.
		input: { repo: "", pr: 0, headSha: "" },
	});
	actor.start();
	return actor;
}

export type SendReviewEventResult =
	| { applied: true; state: string }
	| { applied: false; duplicate: true; state: string }
	| { applied: false; duplicate: false; reason: string; state: string };

/**
 * The one door events enter through: a duplicate `eventId` is refused
 * before it can double-advance anything; an event the chart does not
 * accept in its current state (an illegal transition, a score for the
 * return head, a merge on red CI) changes nothing and says why.
 */
export function sendReviewEvent(
	actor: ReviewContinuumActor,
	event: ReviewContinuumEvent,
): SendReviewEventResult {
	const before = actor.getSnapshot();
	if (before.context.appliedEventIds.includes(event.eventId)) {
		return { applied: false, duplicate: true, state: String(before.value) };
	}
	actor.send(event);
	const after = actor.getSnapshot();
	if (!after.context.appliedEventIds.includes(event.eventId)) {
		const reason =
			event.type === "MERGE" && !after.context.ciGreen
				? "red_ci: automerge requires all-green CI for the scored head"
				: event.type === "FINAL_SCORE"
					? "score refused: not a completed review of the current non-return head"
					: `event ${event.type} not accepted in state ${String(before.value)}`;
		return { applied: false, duplicate: false, reason, state: String(after.value) };
	}
	return { applied: true, state: String(after.value) };
}
