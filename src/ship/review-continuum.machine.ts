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
 * The fix loop (`muse-fix-loop.ts`) drives this chart: it reports every round
 * and every pushed fix here, and the state the chart then stands in decides
 * whether the PR passed, returns its findings at the cap, or gets another fix.
 *
 * A process dying mid-round loses nothing the chart recorded: the
 * snapshot (`snapshotReviewContinuum`) restores roundsUsed exactly, and
 * a round that was started but never completed counts for nothing - no
 * phantom round.
 */
import { assign, createActor, setup, type Actor } from "../continuum/kernel/xstate/xstate.esm.js";
import { resolveFixLoopMaxRounds, resolveFixLoopMaxRoundsInput } from "./round-cap.ts";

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
	/** The head `ciGreen` describes; a head change clears both (F-6). */
	ciHeadSha?: string;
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
			/** Rounds this PR spent before the chart was started; they count against the cap. */
			roundsUsed?: number;
			originatorPresent?: boolean;
			addressedTo?: string;
		},
	},
	guards: {
		// A start counts only for the next round in sequence and only
		// when no round is in flight (F-9): a bogus start (round 99, a
		// second start) is refused whole and can never overwrite the
		// round actually being reviewed.
		roundStartIsNext: ({ context, event }) =>
			event.type === "ROUND_STARTED" &&
			event.round === context.roundsUsed + 1 &&
			context.inFlightRound === undefined,
		// A completion counts only for the next round in sequence, and for
		// the round in flight when one was started (F-4): an out-of-order
		// or skipped completion is refused whole, never partially applied.
		roundIsNext: ({ context, event }) =>
			event.type === "ROUND_COMPLETED" &&
			event.round === context.roundsUsed + 1 &&
			(context.inFlightRound === undefined || context.inFlightRound === event.round),
		passed: ({ context, event }) =>
			event.type === "ROUND_COMPLETED" &&
			event.passed &&
			event.round === context.roundsUsed + 1 &&
			(context.inFlightRound === undefined || context.inFlightRound === event.round),
		isCapRound: ({ context, event }) =>
			event.type === "ROUND_COMPLETED" &&
			!event.passed &&
			event.round >= context.maxRounds &&
			event.round === context.roundsUsed + 1 &&
			(context.inFlightRound === undefined || context.inFlightRound === event.round),
		ciForCurrentHead: ({ context, event }) =>
			event.type === "CI_UPDATED" && event.headSha === context.headSha,
		// A fix push must move to a genuinely new head (F-18): pushing
		// the return head itself would strand the chart in finalScoring,
		// where that head can never be scored.
		fixIsNewHead: ({ context, event }) =>
			event.type === "FIX_PUSHED" &&
			event.headSha !== context.headSha &&
			event.headSha !== context.returnHeadSha,
		fixBetweenRounds: ({ context, event }) =>
			event.type === "FIX_PUSHED" &&
			event.headSha !== context.headSha &&
			context.roundsUsed > 0 &&
			context.inFlightRound === undefined,
		fixFromLiveOriginator: ({ context, event }) =>
			context.originatorPresent &&
			event.type === "FIX_PUSHED" &&
			event.headSha !== context.headSha &&
			event.headSha !== context.returnHeadSha,
		scoreHeadIsCurrentNonReturn: ({ context, event }) =>
			event.type === "FINAL_SCORE" &&
			event.headSha === context.headSha &&
			event.headSha !== context.returnHeadSha,
		ciGreenForScoredHead: ({ context }) =>
			context.ciGreen &&
			context.ciHeadSha === context.headSha &&
			context.finalScore !== null &&
			context.scoreHeadSha === context.headSha,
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
			// A new head inherits nothing from the old one (F-6): CI green
			// and any captured score were earned by the previous head and
			// are cleared, so the merge guard can only ever judge the
			// head that actually earned them.
			...(event.type === "FIX_PUSHED"
				? {
						headSha: event.headSha,
						ciGreen: false,
						ciHeadSha: undefined,
						finalScore: null,
						scoreHeadSha: undefined,
					}
				: {}),
		})),
		recordCi: assign(({ context, event }) => ({
			...markApplied(context, event),
			...(event.type === "CI_UPDATED" ? { ciGreen: event.green, ciHeadSha: event.headSha } : {}),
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
		roundsUsed: input.roundsUsed ?? 0,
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
				ROUND_STARTED: { guard: "roundStartIsNext", actions: "recordRoundStarted" },
				CI_UPDATED: { guard: "ciForCurrentHead", actions: "recordCi" },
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
					{ guard: "roundIsNext", actions: "recordRoundCompleted" },
				],
				// The CI fixer's push: the next round reviews the new head.
				FIX_PUSHED: { guard: "fixBetweenRounds", actions: "recordFixPushed" },
			},
		},
		passedReview: {
			on: {
				CI_UPDATED: { guard: "ciForCurrentHead", actions: "recordCi" },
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
					guard: "fixFromLiveOriginator",
					target: "finalScoring",
					actions: "recordFixPushed",
				},
			},
		},
		handoffRecorded: {
			// No FIX_PUSHED here (F-1): a handoff leaves only through the
			// recorded RESEAT, exactly as the escalated guard requires a
			// present originator - the re-seat is never skippable.
			on: {
				RESEAT: { target: "awaitingFix", actions: "recordReseat" },
			},
		},
		awaitingFix: {
			on: {
				FIX_PUSHED: {
					guard: "fixIsNewHead",
					target: "finalScoring",
					actions: "recordFixPushed",
				},
			},
		},
		finalScoring: {
			on: {
				CI_UPDATED: { guard: "ciForCurrentHead", actions: "recordCi" },
				FINAL_SCORE: {
					guard: "scoreHeadIsCurrentNonReturn",
					target: "scoreRecorded",
					actions: "recordFinalScore",
				},
			},
		},
		scoreRecorded: {
			on: {
				CI_UPDATED: { guard: "ciForCurrentHead", actions: "recordCi" },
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
	roundsUsed?: number;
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

function isBoundedString(value: unknown, max = 256): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isScoreOrNull(value: unknown): value is number | null {
	return value === null || (typeof value === "number" && Number.isFinite(value));
}

/**
 * The full recorded-context shape a snapshot must carry to be restored
 * (F-3/F-7): identity, round accounting within its own cap, score and CI
 * bindings, and the applied-id/history ledgers - every field the chart
 * itself can write, in range. Anything else is not a snapshot this
 * module produced, and restoring it would let unchecked JSON set the
 * chart's state directly.
 */
function isRecordedContext(
	context: Partial<ReviewContinuumContext> | undefined,
): context is ReviewContinuumContext {
	if (context === undefined) return false;
	if (!isBoundedString(context.repo) || !isBoundedString(context.headSha)) return false;
	if (typeof context.pr !== "number" || !Number.isInteger(context.pr) || context.pr <= 0)
		return false;
	// The cap is bound to the environment-resolved ceiling (F-15): a
	// snapshot may not restore a cap the operator's own resolution
	// (ULTRATHINK_REVIEW_MAX_ROUNDS or the code default) would not give.
	if (
		typeof context.maxRounds !== "number" ||
		!Number.isSafeInteger(context.maxRounds) ||
		context.maxRounds < 1 ||
		context.maxRounds > resolveFixLoopMaxRounds()
	)
		return false;
	if (
		typeof context.roundsUsed !== "number" ||
		!Number.isSafeInteger(context.roundsUsed) ||
		context.roundsUsed < 0 ||
		context.roundsUsed > context.maxRounds
	)
		return false;
	// The in-flight round is exactly the next round (F-16): the only
	// value the chart can hold, bounded by the cap like any round.
	if (
		context.inFlightRound !== undefined &&
		(typeof context.inFlightRound !== "number" ||
			!Number.isSafeInteger(context.inFlightRound) ||
			context.inFlightRound !== context.roundsUsed + 1 ||
			context.inFlightRound > context.maxRounds)
	)
		return false;
	if (!isScoreOrNull(context.lastScore) || !isScoreOrNull(context.finalScore)) return false;
	if (context.scoreHeadSha !== undefined && !isBoundedString(context.scoreHeadSha)) return false;
	if (context.returnHeadSha !== undefined && !isBoundedString(context.returnHeadSha)) return false;
	if (typeof context.ciGreen !== "boolean") return false;
	if (context.ciHeadSha !== undefined && !isBoundedString(context.ciHeadSha)) return false;
	if (typeof context.originatorPresent !== "boolean") return false;
	if (context.addressedTo !== undefined && !isBoundedString(context.addressedTo)) return false;
	if (
		typeof context.findingsCount !== "number" ||
		!Number.isSafeInteger(context.findingsCount) ||
		context.findingsCount < 0
	)
		return false;
	if (
		!Array.isArray(context.appliedEventIds) ||
		context.appliedEventIds.length > 4096 ||
		!context.appliedEventIds.every((id) => isBoundedString(id))
	)
		return false;
	if (
		!Array.isArray(context.history) ||
		context.history.length > 4096 ||
		!context.history.every(
			(entry) =>
				typeof entry === "object" &&
				entry !== null &&
				isBoundedString((entry as { at?: unknown }).at) &&
				isBoundedString((entry as { event?: unknown }).event),
		)
	)
		return false;
	if (
		context.escalation !== undefined &&
		(typeof context.escalation !== "object" ||
			context.escalation === null ||
			!isBoundedString(context.escalation.at) ||
			!isScoreOrNull(context.escalation.score) ||
			context.escalation.roundsUsed !== context.roundsUsed ||
			context.escalation.maxRounds !== context.maxRounds ||
			typeof context.escalation.findingsCount !== "number" ||
			!Number.isSafeInteger(context.escalation.findingsCount) ||
			context.escalation.findingsCount < 0 ||
			typeof context.escalation.originatorPresent !== "boolean" ||
			(context.escalation.addressedTo !== undefined &&
				!isBoundedString(context.escalation.addressedTo)) ||
			!isBoundedString(context.escalation.scorePath, 512))
	)
		return false;
	if (
		context.handoff !== undefined &&
		(typeof context.handoff !== "object" ||
			context.handoff === null ||
			!isBoundedString(context.handoff.at) ||
			context.handoff.reason !== "originator_absent" ||
			context.handoff.reseatBy !== "main-seat" ||
			(context.handoff.addressedTo !== undefined && !isBoundedString(context.handoff.addressedTo)))
	)
		return false;
	// Cross-field bindings the chart itself always maintains (F-14): a
	// captured score names its head; that head is never the return head;
	// CI green names the head it was earned on; an escalation exists
	// only at the cap with its return head recorded, and a handoff
	// exists only behind an escalation.
	if (context.finalScore !== null && context.scoreHeadSha === undefined) return false;
	if (
		context.scoreHeadSha !== undefined &&
		context.returnHeadSha !== undefined &&
		context.scoreHeadSha === context.returnHeadSha
	)
		return false;
	if (context.ciGreen && context.ciHeadSha === undefined) return false;
	if (context.escalation !== undefined) {
		if (context.roundsUsed !== context.maxRounds) return false;
		if (context.returnHeadSha === undefined) return false;
	}
	if (context.handoff !== undefined && context.escalation === undefined) return false;
	return true;
}

const REVIEW_CONTINUUM_STATES: readonly string[] = [
	"reviewing",
	"passedReview",
	"escalated",
	"handoffRecorded",
	"awaitingFix",
	"finalScoring",
	"scoreRecorded",
	"merged",
];

function isRecordedStateValue(value: unknown, context: ReviewContinuumContext): boolean {
	if (typeof value !== "string" || !REVIEW_CONTINUUM_STATES.includes(value)) return false;
	switch (value) {
		case "merged":
			return (
				context.finalScore !== null &&
				context.scoreHeadSha === context.headSha &&
				context.ciGreen &&
				context.ciHeadSha === context.headSha
			);
		case "scoreRecorded":
			return context.finalScore !== null && context.scoreHeadSha === context.headSha;
		case "passedReview":
			// F-20: passedReview is earned by a completed passing round
			// and by nothing else - the recorded history must contain
			// that round and the accounting must count it. The default
			// arm's escalation check alone would let a forged snapshot
			// claim the state with zero rounds behind it.
			return (
				context.escalation === undefined &&
				context.roundsUsed >= 1 &&
				context.history.some((entry) => entry.event === "ROUND_COMPLETED")
			);
		case "escalated":
		case "handoffRecorded":
		case "awaitingFix":
		case "finalScoring":
			return context.escalation !== undefined;
		default:
			return context.escalation === undefined;
	}
}

/**
 * Restores an actor from `snapshotReviewContinuum` output; recorded state
 * is exactly as snapshotted. Fails closed (F-3): a snapshot whose recorded
 * context is missing or lacks the PR identity is refused outright, so a
 * corrupt or legacy snapshot can never silently restart the chart under
 * an empty identity - the dummy input the options type requires is only
 * ever a formality behind a validated snapshot context.
 */
export function restoreReviewContinuum(snapshot: string): ReviewContinuumActor {
	const parsed: unknown = JSON.parse(snapshot);
	const context =
		typeof parsed === "object" && parsed !== null
			? (parsed as { context?: Partial<ReviewContinuumContext> }).context
			: undefined;
	if (!isRecordedContext(context)) {
		throw new Error("review continuum snapshot lacks a recorded context; refusing to restore");
	}
	// The persisted state value must agree with the context (F-17/F-19):
	// a snapshot claiming `merged` without a captured score and green CI
	// for the scored head, or an escalated-family state without its
	// escalation record, is not a state this chart ever recorded.
	const value = (parsed as { value?: unknown }).value;
	if (!isRecordedStateValue(value, context)) {
		throw new Error(
			"review continuum snapshot state disagrees with its context; refusing to restore",
		);
	}
	const actor = createActor(reviewContinuumMachine, {
		// Validated above as a persisted snapshot of this machine.
		snapshot: parsed as never,
		input: { repo: context.repo, pr: context.pr, headSha: context.headSha },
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
	// Acceptance is exactly the recorded event id (F-5/F-10/F-13): every
	// transition the machine defines records its event through
	// markApplied, and a refused event runs no action at all, so the id
	// is a complete and sound acceptance signal - no state/history
	// heuristics that could false-positive a refusal. The conformance
	// test drives every event type and asserts its id is recorded.
	const accepted = after.context.appliedEventIds.includes(event.eventId);
	if (!accepted) {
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
