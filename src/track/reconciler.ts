// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Tracking reconciler (U5): read-only comparison of the three records of
 * one graph — Linear, Notion, Substrate — keyed by the join key (graph
 * id, see join-key.ts).
 *
 * Same pattern as the FSM-state reconciler (src/workflow/reconcile.ts):
 * plain-data snapshots in, drift as data out. This module NEVER writes
 * to any tracker and never calls a tool. Repairs are proposed as an
 * HTIL-approved batch (`proposeRepairs`); `applyApprovedRepairs` names
 * which proposed repairs an approver has approved — applying them is
 * the caller's job, never automatic here.
 */

/** One tracker record as observed: its join key, what it is, and its state. */
export interface TrackingRecord {
	/** The join key: the graph id this record belongs to. */
	graphId: string;
	kind: "issue" | "sub-issue" | "card";
	/** GoT node id for issue/sub-issue/card records. */
	nodeId?: string;
	/** 1-based rationale step for sub-issue records. */
	step?: number;
	/** The tracker's workflow-state spelling (e.g. "Done", "In Progress"). */
	state?: string;
	/** Parent node id for sub-issue records. */
	parentNodeId?: string;
}

/** The drift classes, one finding per class instance. */
type Drift =
	| "issue-without-card"
	| "card-without-issue"
	| "state-mismatch"
	| "orphan-sub-issue"
	| "substrate-missing";

/** One attributed drift entry: which graph, which class, what was seen. */
interface DriftEntry {
	graphId: string;
	drift: Drift;
	detail: string;
}

/** The drift report: every finding, or a clean (empty) report. */
export interface DriftReport {
	entries: DriftEntry[];
}

/** Repair types an HTIL batch can propose; proposing never applies. */
type RepairType =
	| "create-card"
	| "create-issue"
	| "align-state"
	| "adopt-sub-issue"
	| "register-substrate";

/** One proposed repair: what would fix a drift entry, unapproved by default. */
export interface ProposedRepair {
	id: string;
	graphId: string;
	type: RepairType;
	detail: string;
	/** HTIL approval: false until a human approves this exact repair. */
	approved: boolean;
}

/** The repair type proposed for each drift class. */
const REPAIR_FOR: Record<Drift, RepairType> = {
	"card-without-issue": "create-issue",
	"issue-without-card": "create-card",
	"orphan-sub-issue": "adopt-sub-issue",
	"state-mismatch": "align-state",
	"substrate-missing": "register-substrate",
};

/** Normalizes a tracker state spelling for comparison (Done ≡ done). */
function normalState(state: string | undefined): string {
	return (state ?? "").trim().toLowerCase();
}

/** The match key pairing a Linear issue with its Notion card. */
function issueKey(record: TrackingRecord): string {
	return `${record.graphId}:${record.nodeId ?? ""}`;
}

/**
 * Compares the three tracking records per graph and reports drift.
 * Pure and synchronous: takes data, returns a report, cannot perform a
 * tool call. An absent record set (provider unobserved) is not drift
 * for the classes that need that provider — only a record present in
 * one place and missing where it has a counterpart counts.
 */
export function compareTrackingRecords(
	linear: TrackingRecord[],
	notion: TrackingRecord[],
	substrate: TrackingRecord[],
): DriftReport {
	const entries: DriftEntry[] = [];
	const cardsByKey = new Map(notion.filter((r) => r.kind === "card").map((r) => [issueKey(r), r]));
	const issuesByKey = new Map(
		linear.filter((r) => r.kind === "issue").map((r) => [issueKey(r), r]),
	);
	const issuesByGraph = new Map<string, Set<string>>();
	for (const issue of issuesByKey.values()) {
		const nodes = issuesByGraph.get(issue.graphId) ?? new Set<string>();
		nodes.add(issue.nodeId ?? "");
		issuesByGraph.set(issue.graphId, nodes);
	}

	for (const issue of issuesByKey.values()) {
		const card = cardsByKey.get(issueKey(issue));
		if (card === undefined) {
			entries.push({
				graphId: issue.graphId,
				drift: "issue-without-card",
				detail: `Linear issue ${issue.nodeId} has no Notion card`,
			});
		} else if (normalState(issue.state) !== normalState(card.state)) {
			entries.push({
				graphId: issue.graphId,
				drift: "state-mismatch",
				detail: `Linear issue ${issue.nodeId} is "${issue.state ?? ""}" but its card is "${card.state ?? ""}"`,
			});
		}
	}
	for (const card of cardsByKey.values()) {
		if (!issuesByKey.has(issueKey(card))) {
			entries.push({
				graphId: card.graphId,
				drift: "card-without-issue",
				detail: `Notion card ${card.nodeId} has no Linear issue`,
			});
		}
	}
	for (const sub of linear.filter((r) => r.kind === "sub-issue")) {
		const parent = sub.parentNodeId ?? sub.nodeId ?? "";
		if (!issuesByGraph.get(sub.graphId)?.has(parent)) {
			entries.push({
				graphId: sub.graphId,
				drift: "orphan-sub-issue",
				detail: `Linear sub-issue ${sub.nodeId}.${sub.step} has no parent issue ${parent}`,
			});
		}
	}
	const graphIds = new Set([
		...linear.map((r) => r.graphId),
		...notion.map((r) => r.graphId),
		...substrate.map((r) => r.graphId),
	]);
	const substrateGraphs = new Set(substrate.map((r) => r.graphId));
	for (const graphId of [...graphIds].sort()) {
		if (!substrateGraphs.has(graphId)) {
			entries.push({
				graphId,
				drift: "substrate-missing",
				detail: `Graph ${graphId} has tracking records but no Substrate registration`,
			});
		}
	}
	entries.sort((left, right) =>
		left.graphId === right.graphId
			? left.drift.localeCompare(right.drift)
			: left.graphId.localeCompare(right.graphId),
	);
	return { entries };
}

/**
 * Proposes the repair batch for a drift report. Propose only, never
 * apply: every repair starts unapproved (`approved: false`) and no
 * tracker is touched. HTIL approval flips `approved` on the exact
 * repairs the human has seen; unapproved repairs stay proposed.
 */
export function proposeRepairs(report: DriftReport): ProposedRepair[] {
	return report.entries.map((entry, index) => ({
		id: `repair-${index + 1}`,
		graphId: entry.graphId,
		type: REPAIR_FOR[entry.drift],
		detail: entry.detail,
		approved: false,
	}));
}

/**
 * The approved subset of a proposed batch: only repairs a human has
 * approved are returned, in batch order. Without approval nothing is
 * applied — this function performs no application itself; the caller
 * applies exactly the repairs listed here.
 */
export function applyApprovedRepairs(batch: ProposedRepair[]): ProposedRepair[] {
	return batch.filter((repair) => repair.approved);
}
