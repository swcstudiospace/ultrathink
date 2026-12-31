// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plan memory: budget forecasting + plan retrieval (Ultrathink 40
 * features 39 and 36). Pure: no I/O, no clock, deterministic.
 *
 * Feature 39 — every plan ships a forecast from historical loop
 * telemetry. The telemetry this estate actually records is the
 * graph-history corpus (history.ts): per-node durations and kinds
 * from finished graphs. The forecast is built from exactly that —
 * per-kind duration distributions, a critical-path wall-clock over
 * the plan's dependency DAG, and per-node overrun flags where a
 * kind's history is volatile. What the corpus does NOT record
 * (token spend, review rounds) is reported as unforecastable with
 * the reason named — a forecast that invents its inputs is worse
 * than none.
 *
 * Feature 36 — past plans found by meaning, so a proven plan is
 * reused instead of replanned. The ranker scores a query against
 * plan summaries by term overlap on the goal text; an estate embedding scorer can be
 * injected through `options.scorer` when that source lands — the
 * seam is the interface, the lexical ranker is today's honest
 * default, and its basis is printed on every hit.
 */
import type { GraphHistoryRecord } from "./history.ts";
import type { NodeKind, ThoughtGraph } from "./types.ts";

// ---------------------------------------------------------------- forecast

export interface KindStats {
	kind: NodeKind;
	samples: number;
	medianHours: number;
	p90Hours: number;
}

function median(sorted: number[]): number {
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
		: (sorted[mid] as number);
}

function p90(sorted: number[]): number {
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] as number;
}

/** Duration distributions per node kind, from the history corpus. */
export function kindStats(history: readonly GraphHistoryRecord[]): KindStats[] {
	const byKind = new Map<NodeKind, number[]>();
	for (const record of history) {
		for (const [nodeId, hours] of Object.entries(record.durationsHours)) {
			const kind = record.nodeKinds[nodeId];
			if (!kind || typeof hours !== "number") continue;
			const list = byKind.get(kind) ?? [];
			list.push(hours);
			byKind.set(kind, list);
		}
	}
	return [...byKind.entries()]
		.map(([kind, values]) => {
			const sorted = [...values].sort((a, b) => a - b);
			return { kind, samples: sorted.length, medianHours: median(sorted), p90Hours: p90(sorted) };
		})
		.sort((a, b) => a.kind.localeCompare(b.kind));
}

export interface NodeForecast {
	nodeId: string;
	kind: NodeKind;
	estimatedHours: number | null;
	basis: string;
}

export interface PlanForecast {
	perNode: NodeForecast[];
	/** Longest dependency chain by estimated duration; null when any chain node is unforecastable. */
	wallClockHours: number | null;
	/** Sum of all node estimates; null when any node is unforecastable. */
	effortHours: number | null;
	confidence: "none" | "low" | "medium" | "high";
	/** Overrun and coverage flags, named at plan time — not discovered mid-build. */
	flags: string[];
	/** Inputs the corpus cannot support, with the reason. Never silently zero. */
	unforecastable: string[];
}

export function forecastPlan(
	graph: ThoughtGraph,
	history: readonly GraphHistoryRecord[],
): PlanForecast {
	const stats = kindStats(history);
	const byKind = new Map(stats.map((s) => [s.kind, s]));
	const allDurations = stats.flatMap((s) => [s.medianHours]);
	const globalMedian =
		allDurations.length > 0 ? median([...allDurations].sort((a, b) => a - b)) : null;

	const flags: string[] = [];
	const perNode: NodeForecast[] = graph.nodes.map((node) => {
		const kindStat = byKind.get(node.kind);
		if (kindStat) {
			if (
				kindStat.medianHours > 0 &&
				kindStat.p90Hours >= kindStat.medianHours * 2 &&
				kindStat.samples >= 3
			) {
				flags.push(
					`node ${node.id} (${node.kind}) is historically volatile: p90 ${kindStat.p90Hours}h vs median ${kindStat.medianHours}h across ${kindStat.samples} samples — overrun risk flagged at plan time`,
				);
			}
			return {
				nodeId: node.id,
				kind: node.kind,
				estimatedHours: kindStat.medianHours,
				basis: `kind median over ${kindStat.samples} historical node(s)`,
			};
		}
		if (globalMedian !== null) {
			return {
				nodeId: node.id,
				kind: node.kind,
				estimatedHours: globalMedian,
				basis: "no history for this kind — global median across kinds",
			};
		}
		return {
			nodeId: node.id,
			kind: node.kind,
			estimatedHours: null,
			basis: "no history at all for this kind",
		};
	});

	const estimates = new Map(perNode.map((n) => [n.nodeId, n.estimatedHours]));
	const anyNull = perNode.some((n) => n.estimatedHours === null);
	const effortHours = anyNull ? null : perNode.reduce((sum, n) => sum + (n.estimatedHours ?? 0), 0);

	// Critical path: longest estimated chain through dependsOn. A
	// dependency CYCLE has no longest path — it is detected first
	// and reported, never silently counted once (the memoised walk
	// below is then a plain DAG longest-path, path-independent by
	// construction).
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));
	const colour = new Map<string, "visiting" | "done">();
	let hasCycle = false;
	const detect = (id: string): void => {
		colour.set(id, "visiting");
		for (const dep of byId.get(id)?.dependsOn ?? []) {
			if (!byId.has(dep)) continue;
			if (colour.get(dep) === "visiting") hasCycle = true;
			else if (!colour.has(dep)) detect(dep);
		}
		colour.set(id, "done");
	};
	for (const node of graph.nodes) if (!colour.has(node.id)) detect(node.id);
	const memo = new Map<string, number | null>();
	const chainHours = (id: string): number | null => {
		if (memo.has(id)) return memo.get(id) ?? null;
		const own = estimates.get(id);
		if (own === null || own === undefined) {
			memo.set(id, null);
			return null;
		}
		let best = 0;
		for (const dep of byId.get(id)?.dependsOn ?? []) {
			const depHours = chainHours(dep);
			if (depHours === null) {
				memo.set(id, null);
				return null;
			}
			best = Math.max(best, depHours);
		}
		const total = own + best;
		memo.set(id, total);
		return total;
	};
	let wallClockHours: number | null = 0;
	if (hasCycle) {
		wallClockHours = null;
		flags.push(
			"the plan graph has a dependency cycle — no critical path exists to forecast against",
		);
	} else {
		for (const node of graph.nodes) {
			const chain = chainHours(node.id);
			if (chain === null) {
				wallClockHours = null;
				break;
			}
			wallClockHours = Math.max(wallClockHours, chain);
		}
	}

	const totalSamples = stats.reduce((sum, s) => sum + s.samples, 0);
	const confidence: PlanForecast["confidence"] =
		totalSamples === 0 ? "none" : totalSamples < 10 ? "low" : totalSamples < 40 ? "medium" : "high";
	if (anyNull) flags.push("some nodes have no historical basis — the forecast is partial");
	return {
		perNode,
		wallClockHours,
		effortHours,
		confidence,
		flags,
		unforecastable: [
			"token spend: the graph-history corpus records durations and kinds, not tokens",
			"review rounds: the corpus records graph outcomes, not review-loop rounds",
		],
	};
}

// --------------------------------------------------------------- retrieval

/** A past plan as the retrieval corpus holds it: its goal text and its shape. */
export interface PlanSummary {
	graphId: string;
	goal: string;
	repo?: string;
	outcome: string;
	nodeKinds: readonly NodeKind[];
	waves: number;
}

export interface PlanHit {
	summary: PlanSummary;
	score: number;
	basis: string;
}

function terms(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((t) => t.length >= 3),
	);
}

/**
 * Rank past plans for a new prompt. Score = goal-term overlap
 * (Jaccard), plus a small preference for plans that shipped when
 * they are relevant at all. An injected scorer (the estate's
 * embedding source, when it lands) replaces the lexical score
 * wholesale and says so in the basis.
 */
export function retrievePlans(
	query: string,
	plans: readonly PlanSummary[],
	options?: { limit?: number; scorer?: (query: string, plan: PlanSummary) => number },
): PlanHit[] {
	const queryTerms = terms(query);
	const hits: PlanHit[] = plans.map((plan) => {
		if (options?.scorer) {
			return {
				summary: plan,
				score: options.scorer(query, plan),
				basis: "injected semantic scorer",
			};
		}
		const planTerms = terms(plan.goal);
		const shared = [...queryTerms].filter((t) => planTerms.has(t)).length;
		const union = new Set([...queryTerms, ...planTerms]).size;
		const termScore = union === 0 ? 0 : shared / union;
		// A shipped plan earns its bonus only when it is relevant at
		// all — a shipped irrelevance is still an irrelevance.
		const shippedBonus = plan.outcome === "shipped" && termScore > 0 ? 0.05 : 0;
		return {
			summary: plan,
			score: Math.round((termScore + shippedBonus) * 1000) / 1000,
			basis: `term overlap ${shared}/${union} on the goal text${plan.outcome === "shipped" ? "; shipped plan" : ""}`,
		};
	});
	return hits
		.filter((hit) => hit.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, options?.limit ?? 5);
}

/** Build a retrieval summary from a finished graph + its history record. */
export function summarisePlan(graph: ThoughtGraph, record: GraphHistoryRecord): PlanSummary {
	return {
		graphId: record.graphId,
		goal: graph.goal,
		repo: record.repo,
		outcome: record.outcome,
		nodeKinds: graph.nodes.map((n) => n.kind),
		waves: record.waves.length,
	};
}
