// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The review continuum's persistence route (ULTRATHINK-164 W4 Unit D):
 * chart history projected onto the per-head review node, restore gated
 * on the node's corroboration, and the W2 review's F-20/F-21 snapshot
 * forgery refusals.
 */
import { describe, expect, test } from "bun:test";
import {
	applyPhaseEvent,
	ensureReviewNode,
	reviewNodePhase,
	type ReviewNode,
	type ReviewNodeLog,
} from "./review-node.ts";
import {
	createReviewContinuum,
	restoreReviewContinuum,
	sendReviewEvent,
	snapshotReviewContinuum,
	type ReviewContinuumActor,
} from "./review-continuum.machine.ts";
import {
	continuumMatchesNode,
	restoreReviewContinuumFromNode,
	syncReviewContinuumActor,
	syncReviewContinuumNode,
} from "./review-continuum-persistence.ts";

const AT = "2026-12-29T00:00:00.000Z";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function failingRound(actor: ReviewContinuumActor, round: number) {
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
	});
}

/** A fresh, active review node for HEAD_A, as the driver opens it. */
function activeNode(): ReviewNode {
	const log: ReviewNodeLog = { repo: "o/r", pr: 7, nodes: [] };
	const node = ensureReviewNode(log, { headSha: HEAD_A, at: AT, actor: "driver" });
	applyPhaseEvent(node, { type: "ACTIVATE", at: AT }, { actor: "driver" });
	return node;
}

function driveToCap(): ReviewContinuumActor {
	const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
	for (let round = 1; round <= 5; round++) failingRound(actor, round);
	return actor;
}

describe("review continuum persistence (W4 Unit D)", () => {
	test("chart history projects onto the node, escalates with it, and restores through it", () => {
		const actor = driveToCap();
		expect(String(actor.getSnapshot().value)).toBe("escalated");
		const node = activeNode();
		const first = syncReviewContinuumActor(node, actor);
		expect(first).toEqual({ appended: 5, diverged: false });
		expect(node.transitions.filter((t) => t.event.startsWith("chart:"))).toHaveLength(5);
		const escalate = node.transitions.find((t) => t.event === "escalate");
		expect(escalate?.evidence).toContain("3");
		expect(escalate?.evidence).toContain("5/5 rounds");
		// Idempotent: a second sync appends nothing.
		expect(syncReviewContinuumActor(node, actor)).toEqual({ appended: 0, diverged: false });
		// The node survives a JSON round trip (the store's shape) and the
		// snapshot restores through it, rounds and state intact.
		const revived = JSON.parse(JSON.stringify(node)) as ReviewNode;
		const restored = restoreReviewContinuumFromNode(revived, snapshotReviewContinuum(actor));
		expect(String(restored.getSnapshot().value)).toBe("escalated");
		expect(restored.getSnapshot().context.roundsUsed).toBe(5);
	});

	test("a merged chart lands the node with the final score as evidence", () => {
		const actor = driveToCap();
		const node = activeNode();
		syncReviewContinuumActor(node, actor);
		sendReviewEvent(actor, { type: "FIX_PUSHED", eventId: "fix-1", at: AT, headSha: HEAD_B });
		sendReviewEvent(actor, {
			type: "FINAL_SCORE",
			eventId: "score-1",
			at: AT,
			headSha: HEAD_B,
			score: 4,
		});
		sendReviewEvent(actor, {
			type: "CI_UPDATED",
			eventId: "ci-1",
			at: AT,
			headSha: HEAD_B,
			green: true,
		});
		sendReviewEvent(actor, { type: "MERGE", eventId: "merge-1", at: AT });
		expect(String(actor.getSnapshot().value)).toBe("merged");
		syncReviewContinuumActor(node, actor);
		expect(reviewNodePhase(node)).toBe("landed");
		const land = node.transitions.find((t) => t.event === "LAND");
		expect(land?.evidence).toContain("final score 4/5");
		expect(continuumMatchesNode(node, actor.getSnapshot().context)).toBe(true);
		const restored = restoreReviewContinuumFromNode(node, snapshotReviewContinuum(actor));
		expect(String(restored.getSnapshot().value)).toBe("merged");
	});

	test("a snapshot the node cannot corroborate is refused", () => {
		const actor = driveToCap();
		const other = activeNode();
		// Sync a DIFFERENT, shorter chart onto the other node.
		const short = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		failingRound(short, 1);
		syncReviewContinuumActor(other, short);
		expect(() => restoreReviewContinuumFromNode(other, snapshotReviewContinuum(actor))).toThrow(
			/does not match the recorded node/,
		);
	});

	test("F-20: a forged passedReview snapshot with no completed round is refused", () => {
		const actor = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		sendReviewEvent(actor, {
			type: "ROUND_COMPLETED",
			eventId: "round-1",
			at: AT,
			round: 1,
			passed: true,
			score: 5,
			findingsCount: 0,
		});
		expect(String(actor.getSnapshot().value)).toBe("passedReview");
		const snapshot = JSON.parse(snapshotReviewContinuum(actor)) as {
			context: { roundsUsed: number; history: unknown[] };
		};
		// Forge: keep the passedReview state value, erase the round that earned it.
		snapshot.context.roundsUsed = 0;
		snapshot.context.history = [];
		expect(() => restoreReviewContinuum(JSON.stringify(snapshot))).toThrow(
			/state disagrees with its context/,
		);
	});

	test("F-21: escalation and handoff sub-fields are validated, not just their parents", () => {
		const actor = driveToCap();
		const good = snapshotReviewContinuum(actor);
		const tamper = (mutate: (ctx: Record<string, Record<string, unknown>>) => void): string => {
			const parsed = JSON.parse(good) as { context: Record<string, Record<string, unknown>> };
			mutate(parsed.context);
			return JSON.stringify(parsed);
		};
		expect(() =>
			restoreReviewContinuum(
				tamper((ctx) => {
					(ctx.escalation as Record<string, unknown>).findingsCount = -1;
				}),
			),
		).toThrow(/lacks a recorded context/);
		expect(() =>
			restoreReviewContinuum(
				tamper((ctx) => {
					(ctx.escalation as Record<string, unknown>).originatorPresent = "yes";
				}),
			),
		).toThrow(/lacks a recorded context/);
		expect(() =>
			restoreReviewContinuum(
				tamper((ctx) => {
					(ctx.escalation as Record<string, unknown>).addressedTo = 42;
				}),
			),
		).toThrow(/lacks a recorded context/);
		// The untampered snapshot still restores.
		expect(String(restoreReviewContinuum(good).getSnapshot().value)).toBe("escalated");
	});

	test("sync reports divergence instead of overwriting a foreign node", () => {
		const actor = driveToCap();
		const node = activeNode();
		const short = createReviewContinuum({ repo: "o/r", pr: 7, headSha: HEAD_A });
		failingRound(short, 1);
		syncReviewContinuumActor(node, short);
		const result = syncReviewContinuumNode(
			node,
			actor.getSnapshot().context,
			String(actor.getSnapshot().value),
		);
		// The short chart's single ROUND_COMPLETED is a prefix of the cap
		// chart's five, so this is a tail projection, not a divergence.
		expect(result.diverged).toBe(false);
		const foreign = activeNode();
		sendReviewEvent(short, {
			type: "CI_UPDATED",
			eventId: "ci-x",
			at: AT,
			headSha: HEAD_A,
			green: true,
		});
		syncReviewContinuumActor(foreign, short);
		const diverged = syncReviewContinuumNode(
			foreign,
			actor.getSnapshot().context,
			String(actor.getSnapshot().value),
		);
		expect(diverged).toEqual({ appended: 0, diverged: true });
	});
});
