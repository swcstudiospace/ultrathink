// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The review continuum's persistence route (ULTRATHINK-164 Wave 4 Unit D):
 * until now the W2 statechart was exercised only by its own tests - its
 * production persistence route is the per-head review node the host
 * already stores, whose check text the driver marks on every verdict.
 * This module is the bridge between the two records:
 *
 *   - `syncReviewContinuumNode` projects the chart's recorded history
 *     onto a head's review node: every applied chart event becomes a
 *     `chart:<TYPE>` domain transition on the node, in order; entering
 *     the escalated family also records the node's own `escalate`
 *     transition with the escalation record as its evidence; reaching
 *     `merged` lands the node with the final score as its evidence.
 *     Projection is idempotent - the node's already-projected chart
 *     events must be a prefix of the chart's history, and only the tail
 *     is appended - and a node whose chart events diverge from the
 *     history is reported, never overwritten.
 *   - `restoreReviewContinuumFromNode` is the restore door: a snapshot
 *     is restored only when its recorded history is exactly the history
 *     the node carries. A snapshot the node cannot corroborate - a
 *     different chart's, a truncated one, a forged one - is refused
 *     before the machine's own snapshot validation even runs.
 *
 * The chart stays the authority on its own legality (its guards and its
 * snapshot validation are untouched); the node is its durable witness.
 */
import {
	appendNodeEvent,
	landReviewNode,
	reviewNodePhase,
	type ReviewNode,
} from "./review-node.ts";
import {
	restoreReviewContinuum,
	type ReviewContinuumActor,
	type ReviewContinuumContext,
} from "./review-continuum.machine.ts";

/** The prefix marking a projected chart event on a review node. */
export const CHART_EVENT_PREFIX = "chart:";

/** The chart event types a node's projection carries, in recorded order. */
function projectedChartEvents(node: ReviewNode): string[] {
	return node.transitions
		.filter((t) => t.event.startsWith(CHART_EVENT_PREFIX))
		.map((t) => t.event.slice(CHART_EVENT_PREFIX.length));
}

export interface ContinuumSyncResult {
	/** Chart events appended to the node by this call. */
	appended: number;
	/** True when the node's projected events are not a prefix of the chart's history. */
	diverged: boolean;
}

/**
 * Projects a chart's recorded history onto its head's review node.
 * Only the unprojected tail is appended; the escalated family's
 * `escalate` transition and the merged LAND are recorded once, when the
 * chart first stands in them.
 */
export function syncReviewContinuumNode(
	node: ReviewNode,
	context: ReviewContinuumContext,
	stateValue: string,
): ContinuumSyncResult {
	const projected = projectedChartEvents(node);
	const historyEvents = context.history.map((entry) => entry.event);
	const isPrefix =
		projected.length <= historyEvents.length &&
		projected.every((event, i) => historyEvents[i] === event);
	if (!isPrefix) return { appended: 0, diverged: true };
	let appended = 0;
	for (let i = projected.length; i < context.history.length; i += 1) {
		const entry = context.history[i];
		if (!entry) continue;
		appendNodeEvent(node, {
			at: entry.at,
			actor: "driver",
			event: `${CHART_EVENT_PREFIX}${entry.event}`,
			...(entry.note ? { evidence: entry.note } : {}),
		});
		appended += 1;
	}
	if (context.escalation !== undefined && !node.transitions.some((t) => t.event === "escalate")) {
		const esc = context.escalation;
		appendNodeEvent(node, {
			at: esc.at,
			actor: "driver",
			event: "escalate",
			evidence:
				`chart escalated at the cap: score ${esc.score ?? "none"} after ` +
				`${esc.roundsUsed}/${esc.maxRounds} rounds, ${esc.findingsCount} findings; ${esc.scorePath}`,
		});
	}
	if (stateValue === "merged" && reviewNodePhase(node) !== "landed") {
		const mergeEntry = [...context.history].reverse().find((entry) => entry.event === "MERGE");
		landReviewNode(node, {
			at: mergeEntry?.at ?? context.history.at(-1)?.at ?? new Date(0).toISOString(),
			actor: "driver",
			evidence: `final score ${context.finalScore ?? "none"}/5 recorded; merged`,
		});
	}
	return { appended, diverged: false };
}

/** Convenience form: sync from a live actor's own snapshot. */
export function syncReviewContinuumActor(
	node: ReviewNode,
	actor: ReviewContinuumActor,
): ContinuumSyncResult {
	const snapshot = actor.getSnapshot();
	return syncReviewContinuumNode(node, snapshot.context, String(snapshot.value));
}

/**
 * True when the node's projected chart events are exactly the context's
 * recorded history, and the node's escalate transition exists whenever
 * the context carries its escalation record.
 */
export function continuumMatchesNode(node: ReviewNode, context: ReviewContinuumContext): boolean {
	const projected = projectedChartEvents(node);
	if (projected.length !== context.history.length) return false;
	if (!projected.every((event, i) => context.history[i]?.event === event)) return false;
	if (context.escalation !== undefined && !node.transitions.some((t) => t.event === "escalate"))
		return false;
	return true;
}

/**
 * Restores a chart from its snapshot, but only when the head's review
 * node corroborates the snapshot's recorded history exactly. The
 * machine's own fail-closed snapshot validation runs after this check,
 * unchanged.
 */
export function restoreReviewContinuumFromNode(
	node: ReviewNode,
	snapshot: string,
): ReviewContinuumActor {
	let context: ReviewContinuumContext | undefined;
	try {
		const parsed: unknown = JSON.parse(snapshot);
		if (typeof parsed === "object" && parsed !== null) {
			context = (parsed as { context?: ReviewContinuumContext }).context;
		}
	} catch {
		context = undefined;
	}
	if (context === undefined || !continuumMatchesNode(node, context)) {
		throw new Error(
			"review continuum snapshot history does not match the recorded node; refusing to restore",
		);
	}
	return restoreReviewContinuum(snapshot);
}
