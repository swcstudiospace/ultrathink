// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Adversarial exit set for the Code Review continuum (ULTRATHINK-162):
 * cap-5 default, escalation as an entry action, event replay, mid-round
 * kill recovery, red CI at the cap, and the absent-originator handoff.
 */
import { describe, expect, test } from "bun:test";
import { createActor } from "../continuum/kernel/xstate/xstate.esm.js";
import { FIX_LOOP_MAX_ROUNDS_DEFAULT, resolveFixLoopMaxRounds } from "./muse-fix-loop.ts";
import {
	createReviewContinuum,
	restoreReviewContinuum,
	REVIEW_CONTINUUM_VERSION,
	type ReviewContinuumContext,
	type ReviewEscalationRecord,
	type ReviewHandoffRecord,
	reviewContinuumMachine,
	sendReviewEvent,
	snapshotReviewContinuum,
} from "./review-continuum.machine.ts";

const AT = "2026-12-29T00:00:00.000Z";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function failingRound(actor: Parameters<typeof sendReviewEvent>[0], round: number, extra = {}) {
	return sendReviewEvent(actor, {
		type: "ROUND_COMPLETED",
		eventId: `round-${round}`,
		at: AT,
		round,
		passed: false,
		score: 3,
		findingsCount: 2,
		addressedTo: "origin-session",
		originatorPresent: true,
		...extra,
	});
}

function driveToCap() {
	const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
	for (let round = 1; round <= 5; round++) failingRound(actor, round);
	return actor;
}

describe("cap 10 -> 5", () => {
	test("the fix-loop code default is 5 and the resolver returns it with no env", () => {
		expect(FIX_LOOP_MAX_ROUNDS_DEFAULT).toBe(5);
		expect(resolveFixLoopMaxRounds({})).toBe(5);
		expect(resolveFixLoopMaxRounds({ ULTRATHINK_REVIEW_MAX_ROUNDS: "9" })).toBe(9);
	});

	test("the chart resolves its cap from the same default", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		expect(actor.getSnapshot().context.maxRounds).toBe(5);
	});

	test("four failing rounds do not escalate; the fifth enters escalated with the bundle stamped on entry", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		for (let round = 1; round <= 4; round++) failingRound(actor, round);
		expect(String(actor.getSnapshot().value)).toBe("reviewing");
		expect(actor.getSnapshot().context.escalation).toBeUndefined();
		failingRound(actor, 5);
		const snap = actor.getSnapshot();
		expect(String(snap.value)).toBe("escalated");
		expect(snap.context.roundsUsed).toBe(5);
		expect(snap.context.returnHeadSha).toBe(HEAD_A);
		expect(snap.context.escalation?.findingsCount).toBe(2);
		expect(snap.context.escalation?.score).toBe(3);
		expect(snap.context.escalation?.addressedTo).toBe("origin-session");
		expect(snap.context.escalation?.originatorPresent).toBe(true);
		expect(snap.context.escalation?.scorePath).toContain("findings-return");
	});
});

describe("event replay", () => {
	test("a duplicated transition event does not double-advance the round count", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		const first = failingRound(actor, 1);
		expect(first.applied).toBe(true);
		const replay = failingRound(actor, 1);
		expect(replay.applied).toBe(false);
		expect(replay.applied === false && replay.duplicate).toBe(true);
		expect(actor.getSnapshot().context.roundsUsed).toBe(1);
		expect(String(actor.getSnapshot().value)).toBe("reviewing");
	});
});

describe("mid-round kill", () => {
	test("a process dying mid-round restores exactly: no phantom round, the round completes once", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		sendReviewEvent(actor, { type: "ROUND_STARTED", eventId: "start-1", at: AT, round: 1 });
		const restored = restoreReviewContinuum(snapshotReviewContinuum(actor));
		const snap = restored.getSnapshot();
		expect(snap.context.inFlightRound).toBe(1);
		expect(snap.context.roundsUsed).toBe(0);
		const done = failingRound(restored, 1);
		expect(done.applied).toBe(true);
		expect(restored.getSnapshot().context.roundsUsed).toBe(1);
		const replay = failingRound(restored, 1);
		expect(replay.applied).toBe(false);
		expect(restored.getSnapshot().context.roundsUsed).toBe(1);
	});
});

describe("red CI at cap", () => {
	test("escalation fires, the score is captured, and red CI still blocks the merge", () => {
		const actor = driveToCap();
		expect(String(actor.getSnapshot().value)).toBe("escalated");
		sendReviewEvent(actor, { type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B });
		sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-1",
			at: AT,
			headSha: HEAD_B,
			score: 4,
		});
		expect(String(actor.getSnapshot().value)).toBe("scoreRecorded");
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-1",
			at: AT,
			headSha: HEAD_B,
			green: false,
		});
		const merge = sendReviewEvent(actor, { type: "MERGE", eventId: "merge-1", at: AT });
		expect(merge.applied).toBe(false);
		expect((merge as { reason?: string }).reason).toContain("red_ci");
		expect(String(actor.getSnapshot().value)).toBe("scoreRecorded");
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-2",
			at: AT,
			headSha: HEAD_B,
			green: true,
		});
		const merge2 = sendReviewEvent(actor, { type: "MERGE", eventId: "merge-2", at: AT });
		expect(merge2.applied).toBe(true);
		expect(String(actor.getSnapshot().value)).toBe("merged");
		expect(actor.getSnapshot().context.finalScore).toBe(4);
	});
});

describe("absent originator", () => {
	test("the handoff is recorded for main-seat re-seating; no silent stall, and the return head cannot score", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		for (let round = 1; round <= 5; round++)
			failingRound(actor, round, { originatorPresent: false });
		expect(String(actor.getSnapshot().value)).toBe("escalated");
		// A fix push cannot proceed while no originator is seated.
		const push = sendReviewEvent(actor, {
			type: "FIX_PUSHED",
			eventId: "fix-x",
			at: AT,
			headSha: HEAD_B,
		});
		expect(push.applied).toBe(false);
		const absent = sendReviewEvent(actor, {
			type: "ORIGINATOR_ABSENT",
			eventId: "absent-1",
			at: AT,
		});
		expect(absent.applied).toBe(true);
		const snap = actor.getSnapshot();
		expect(String(snap.value)).toBe("handoffRecorded");
		expect(snap.context.handoff?.reason).toBe("originator_absent");
		expect(snap.context.handoff?.reseatBy).toBe("main-seat");
		// Nor can a push skip the re-seat from inside the handoff (F-1).
		const pushFromHandoff = sendReviewEvent(actor, {
			type: "FIX_PUSHED",
			eventId: "fix-handoff",
			at: AT,
			headSha: HEAD_B,
		});
		expect(pushFromHandoff.applied).toBe(false);
		expect(String(actor.getSnapshot().value)).toBe("handoffRecorded");
		sendReviewEvent(actor, {
			type: "RESEAT",
			eventId: "reseat-1",
			at: AT,
			addressedTo: "reseated-session",
		});
		expect(String(actor.getSnapshot().value)).toBe("awaitingFix");
		sendReviewEvent(actor, { type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B });
		expect(String(actor.getSnapshot().value)).toBe("finalScoring");
		// The return head (HEAD_A) can never supply the final score.
		const badScore = sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-bad",
			at: AT,
			headSha: HEAD_A,
			score: 5,
		});
		expect(badScore.applied).toBe(false);
		expect(actor.getSnapshot().context.finalScore).toBeNull();
		const goodScore = sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-good",
			at: AT,
			headSha: HEAD_B,
			score: 2,
		});
		expect(goodScore.applied).toBe(true);
		expect(actor.getSnapshot().context.finalScore).toBe(2);
	});
});

describe("review round 1 regressions", () => {
	test("F-6: green CI earned by the return head never authorises its replacement", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-a",
			at: AT,
			headSha: HEAD_A,
			green: true,
		});
		expect(actor.getSnapshot().context.ciGreen).toBe(true);
		for (let round = 1; round <= 5; round++) failingRound(actor, round);
		sendReviewEvent(actor, { type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B });
		expect(actor.getSnapshot().context.ciGreen).toBe(false);
		sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-1",
			at: AT,
			headSha: HEAD_B,
			score: 4,
		});
		const merge = sendReviewEvent(actor, { type: "MERGE", eventId: "merge-1", at: AT });
		expect(merge.applied).toBe(false);
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-b",
			at: AT,
			headSha: HEAD_B,
			green: true,
		});
		const merge2 = sendReviewEvent(actor, { type: "MERGE", eventId: "merge-2", at: AT });
		expect(merge2.applied).toBe(true);
	});

	test("F-2: a stale-head CI update is refused whole and its id stays reusable", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		const stale = sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-1",
			at: AT,
			headSha: HEAD_B,
			green: true,
		});
		expect(stale.applied).toBe(false);
		expect(actor.getSnapshot().context.ciGreen).toBe(false);
		const retry = sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-1",
			at: AT,
			headSha: HEAD_A,
			green: true,
		});
		expect(retry.applied).toBe(true);
		expect(actor.getSnapshot().context.ciGreen).toBe(true);
	});

	test("F-4: an out-of-sequence completion is refused, never partially applied", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		const skipped = failingRound(actor, 3);
		expect(skipped.applied).toBe(false);
		expect(actor.getSnapshot().context.roundsUsed).toBe(0);
		const huge = failingRound(actor, 99);
		expect(huge.applied).toBe(false);
		expect(String(actor.getSnapshot().value)).toBe("reviewing");
	});

	test("F-3: restoring a snapshot without a recorded context fails closed", () => {
		expect(() => restoreReviewContinuum(JSON.stringify({ status: "active" }))).toThrow(
			"refusing to restore",
		);
	});

	test("F-7: a snapshot with tampered round accounting is refused, not restored", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		const parsed = JSON.parse(snapshotReviewContinuum(actor)) as {
			context: Record<string, unknown>;
		};
		parsed.context.roundsUsed = 99;
		expect(() => restoreReviewContinuum(JSON.stringify(parsed))).toThrow("refusing to restore");
		parsed.context.roundsUsed = 0;
		parsed.context.appliedEventIds = [42];
		expect(() => restoreReviewContinuum(JSON.stringify(parsed))).toThrow("refusing to restore");
	});

	test("F-9: a bogus or duplicate ROUND_STARTED is refused and never overwrites the in-flight round", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		const bogus = sendReviewEvent(actor, {
			type: "ROUND_STARTED",
			eventId: "start-99",
			at: AT,
			round: 99,
		});
		expect(bogus.applied).toBe(false);
		expect(actor.getSnapshot().context.inFlightRound).toBeUndefined();
		sendReviewEvent(actor, { type: "ROUND_STARTED", eventId: "start-1", at: AT, round: 1 });
		const second = sendReviewEvent(actor, {
			type: "ROUND_STARTED",
			eventId: "start-2",
			at: AT,
			round: 2,
		});
		expect(second.applied).toBe(false);
		expect(actor.getSnapshot().context.inFlightRound).toBe(1);
	});

	test("F-14/F-15: snapshots violating cross-field bindings or the resolved cap are refused", () => {
		const actor = driveToCap();
		sendReviewEvent(actor, { type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B });
		sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-1",
			at: AT,
			headSha: HEAD_B,
			score: 4,
		});
		const base = JSON.parse(snapshotReviewContinuum(actor)) as {
			context: Record<string, unknown>;
		};
		const noScoreHead = structuredClone(base);
		delete noScoreHead.context.scoreHeadSha;
		expect(() => restoreReviewContinuum(JSON.stringify(noScoreHead))).toThrow(
			"refusing to restore",
		);
		const overCap = structuredClone(base);
		overCap.context.maxRounds = 9;
		expect(() => restoreReviewContinuum(JSON.stringify(overCap))).toThrow("refusing to restore");
		const sane = restoreReviewContinuum(JSON.stringify(base));
		expect(sane.getSnapshot().context.finalScore).toBe(4);
	});

	test("F-18: a fix push naming the return head itself is refused, never a scoring deadlock", () => {
		const actor = driveToCap();
		const push = sendReviewEvent(actor, {
			type: "FIX_PUSHED",
			eventId: "fix-same",
			at: AT,
			headSha: HEAD_A,
		});
		expect(push.applied).toBe(false);
		expect(String(actor.getSnapshot().value)).toBe("escalated");
	});

	test("F-16/F-17: snapshots with an impossible in-flight round or a state/context disagreement are refused", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		sendReviewEvent(actor, { type: "ROUND_STARTED", eventId: "start-1", at: AT, round: 1 });
		const inFlight = JSON.parse(snapshotReviewContinuum(actor)) as {
			context: Record<string, unknown>;
		};
		inFlight.context.inFlightRound = 3;
		expect(() => restoreReviewContinuum(JSON.stringify(inFlight))).toThrow("refusing to restore");
		const forged = JSON.parse(snapshotReviewContinuum(actor)) as {
			value: unknown;
			context: Record<string, unknown>;
		};
		forged.value = "merged";
		expect(() => restoreReviewContinuum(JSON.stringify(forged))).toThrow("refusing to restore");
	});

	test("the raw machine is directly drivable and its records are typed as exported", () => {
		expect(REVIEW_CONTINUUM_VERSION).toBe("1.0.0");
		const actor = createActor(reviewContinuumMachine, {
			input: { repo: "o/r", pr: 7, headSha: HEAD_A },
		});
		actor.start();
		const context: ReviewContinuumContext = actor.getSnapshot().context;
		expect(context.maxRounds).toBe(5);
		const escalation: ReviewEscalationRecord | undefined = context.escalation;
		const handoff: ReviewHandoffRecord | undefined = context.handoff;
		expect(escalation).toBeUndefined();
		expect(handoff).toBeUndefined();
	});
});

describe("driven by the fix loop", () => {
	test("a fix between rounds moves the head, so the return names the head the cap was hit on", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A, roundsUsed: 3 });
		const push = (eventId: string, headSha: string) =>
			sendReviewEvent(actor, { type: "FIX_PUSHED", eventId, at: AT, headSha });
		expect(push("early", HEAD_A).applied).toBe(false);
		failingRound(actor, 4);
		expect(push("fix-4", HEAD_B).applied).toBe(true);
		expect(String(actor.getSnapshot().value)).toBe("reviewing");
		sendReviewEvent(actor, { type: "ROUND_STARTED", eventId: "start-5", at: AT, round: 5 });
		expect(push("mid-round", HEAD_A).applied).toBe(false);
		failingRound(actor, 5);
		expect(String(actor.getSnapshot().value)).toBe("escalated");
		expect(actor.getSnapshot().context.returnHeadSha).toBe(HEAD_B);
	});
});

describe("passing path", () => {
	test("a passing round still needs a captured score and green CI to merge", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		sendReviewEvent(actor, {
			type: "ROUND_COMPLETED",
			eventId: "round-1",
			at: AT,
			round: 1,
			passed: true,
			score: 5,
		});
		expect(String(actor.getSnapshot().value)).toBe("passedReview");
		sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-1",
			at: AT,
			headSha: HEAD_A,
			score: 5,
		});
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-1",
			at: AT,
			headSha: HEAD_A,
			green: true,
		});
		const merge = sendReviewEvent(actor, { type: "MERGE", eventId: "merge-1", at: AT });
		expect(merge.applied).toBe(true);
		expect(String(actor.getSnapshot().value)).toBe("merged");
	});
});
