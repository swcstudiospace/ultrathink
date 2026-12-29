// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The continuum watchdog over review nodes (ULTRATHINK-61/62/63, Wave 4
 * of the Continuum Upgrade): the review reconciler and the escalation
 * tick exist because failure goes silent, but until now they only emitted
 * side work orders - the PR's own node never moved. This module is the
 * advancement half both ticks share:
 *
 *   - `recordProposedNodeForHead` (W4.4): every head the reconciler
 *     enqueues also gets its proposed node recorded, before its first
 *     review starts, so an unseen head exists somewhere even if nothing
 *     ever reviews it.
 *   - `advanceNodeForWatchdog` (W4.3): a silent or non-converging head's
 *     node is advanced to `held` with the reason and the deduped work
 *     order as its evidence - the order is the node's hand-off record.
 *     A node the driver is already acting on is never double-escalated:
 *     a `gated` node (an owner/driver gate is open) and a node already
 *     `held` are left exactly as they stand, and a `landed` node is
 *     final.
 *   - `recordReconcilerRun` (W4.4): a reconciler run that cannot act -
 *     mode off, GitHub App unregistered - records that fact as its own
 *     run evidence in the store instead of exiting silently.
 *
 * Everything here fails open, like the scanners it sits beside: a
 * watchdog failure is logged by the caller and never wedges the tick,
 * the enqueue, or the oneshot's exit contract.
 */
import {
	applyPhaseEvent,
	ensureReviewNode,
	holdReviewNode,
	reviewNodeKey,
	reviewNodePhase,
	type ReviewNode,
	type ReviewNodeLog,
} from "../../src/ship/review-node.ts";
import { reviewNodeSnapshot } from "./review-nodes.ts";
import type { ReviewStore } from "./store.ts";

/** The escalation kinds the watchdog advances nodes for. */
type WatchdogKind = "silent_round" | "non_converge";

type WatchdogAdvanceOutcome =
	"held" | "already-held" | "gated" | "landed" | "record-rejected" | "failed";

/** A stored snapshot rebuilt as the ship-side node the kernel helpers fold. */
function nodeFromSnapshot(
	snapshot: NonNullable<ReturnType<ReviewStore["getReviewNode"]>>,
): ReviewNode {
	return {
		key: snapshot.key,
		repo: snapshot.repo,
		pr: snapshot.pr,
		headSha: snapshot.headSha,
		tier: snapshot.tier,
		transitions: snapshot.transitions.map((t) => ({
			at: t.at,
			actor: t.actor,
			event: t.event,
			...(t.from ? { from: t.from as ReviewNode["transitions"][number]["from"] } : {}),
			...(t.to ? { to: t.to as ReviewNode["transitions"][number]["to"] } : {}),
			...(t.note ? { note: t.note } : {}),
			...(t.evidence ? { evidence: t.evidence } : {}),
		})),
	};
}

/** The PR's whole node log as stored, rebuilt for the kernel helpers. */
function logFromStore(store: ReviewStore, repo: string, pr: number): ReviewNodeLog {
	return { repo, pr, nodes: store.listReviewNodes(repo, pr).map(nodeFromSnapshot) };
}

/** What recording a proposed node did, for the caller's log line. */
type ProposedNodeOutcome = "recorded" | "exists" | "failed";

/**
 * Records the proposed node for a head the reconciler just enqueued
 * (W4.4), superseding the PR's still-open earlier heads the way the
 * driver itself would. Fail-open: a store or fold failure reports
 * "failed" - the caller's log line, never an exception into the
 * reconcile - and a store rejection of the append-only record is a
 * failure too, never a silent pass (PR #709 F-3).
 */
export function recordProposedNodeForHead(
	store: ReviewStore,
	input: { repo: string; pr: number; headSha: string; at: Date },
): ProposedNodeOutcome {
	try {
		const key = reviewNodeKey(input.repo, input.pr, input.headSha);
		if (store.getReviewNode(key) !== null) return "exists";
		const log = logFromStore(store, input.repo, input.pr);
		const before = new Map(log.nodes.map((node) => [node.key, node.transitions.length]));
		ensureReviewNode(log, {
			headSha: input.headSha,
			at: input.at.toISOString(),
			actor: "reconciler",
		});
		const now = input.at.getTime();
		for (const node of log.nodes) {
			// Record every node the ensure changed (the new node, plus any
			// supersession it recorded on earlier heads); an unchanged
			// snapshot is a verified no-op in the store.
			if ((before.get(node.key) ?? 0) !== node.transitions.length) {
				if (store.recordReviewNode(reviewNodeSnapshot(node), now) === "rejected") {
					return "failed";
				}
			}
		}
		return "recorded";
	} catch {
		return "failed";
	}
}

/**
 * Advances one head's node to `held` for a watchdog escalation (W4.3):
 * the hold's evidence is the escalation reason plus the work order that
 * hands the PR off. A node with no stored history is opened first (the
 * silent case is exactly a head nothing ever recorded). Nodes already
 * held, gated, or landed are reported, never moved - the driver acting
 * on a node is never double-escalated by the watchdog.
 */
export function advanceNodeForWatchdog(
	store: ReviewStore,
	input: {
		repo: string;
		pr: number;
		headSha: string;
		kind: WatchdogKind;
		detail: string;
		orderRef?: string;
		at: Date;
	},
): WatchdogAdvanceOutcome {
	try {
		const key = reviewNodeKey(input.repo, input.pr, input.headSha);
		const stored = store.getReviewNode(key);
		let node: ReviewNode;
		if (stored !== null) {
			node = nodeFromSnapshot(stored);
		} else {
			const log: ReviewNodeLog = { repo: input.repo, pr: input.pr, nodes: [] };
			node = ensureReviewNode(log, {
				headSha: input.headSha,
				at: input.at.toISOString(),
				actor: "watchdog",
			});
		}
		const phase = reviewNodePhase(node);
		if (phase === "held") return "already-held";
		if (phase === "gated") return "gated";
		if (phase === "landed") return "landed";
		if (phase === "proposed") {
			applyPhaseEvent(
				node,
				{ type: "ACTIVATE", at: input.at.toISOString() },
				{ actor: "watchdog" },
			);
		}
		holdReviewNode(node, {
			at: input.at.toISOString(),
			actor: "watchdog",
			reason: input.kind === "silent_round" ? "silent_round" : "converge_stop",
			detail: input.orderRef ? `${input.detail} Work order: ${input.orderRef}.` : input.detail,
		});
		const outcome = store.recordReviewNode(reviewNodeSnapshot(node), input.at.getTime());
		return outcome === "rejected" ? "record-rejected" : "held";
	} catch {
		return "failed";
	}
}

/** How many reconciler runs the bounded run history keeps. */
const RECONCILER_RUN_HISTORY = 20;

/**
 * One reconciler run's evidence (W4.4): the latest run under
 * `reconciler:lastrun` and a bounded history under `reconciler:runs`
 * (the newest RECONCILER_RUN_HISTORY runs, oldest first), so a disabled
 * or unregistered reconciler leaves a visible record instead of a
 * silent exit - without growing the state table a row per run for the
 * life of the store (PR #709 F-4). Best-effort by construction: it
 * writes through the store's own state table and the caller wraps it
 * fail-open.
 */
export function recordReconcilerRun(
	store: ReviewStore,
	input: { at: Date; outcome: "ran" | "off" | "unregistered"; detail: string },
): void {
	// Fail-open in itself, not only at its call sites (PR #709 F-5): run
	// evidence never throws into the oneshot it describes.
	try {
		const entry = { at: input.at.toISOString(), outcome: input.outcome, detail: input.detail };
		let history: unknown[] = [];
		try {
			const raw = store.getNodeState("reconciler:runs");
			const parsed: unknown = raw === null ? [] : JSON.parse(raw);
			if (Array.isArray(parsed)) history = parsed;
		} catch {
			// A corrupt history restarts; the lastrun record below still lands.
		}
		history.push(entry);
		store.setNodeState("reconciler:runs", JSON.stringify(history.slice(-RECONCILER_RUN_HISTORY)));
		store.setNodeState("reconciler:lastrun", JSON.stringify(entry));
	} catch {
		// The store could not take the evidence; the run's own report stands.
	}
}
