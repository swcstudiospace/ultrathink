// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Causal telemetry for the thought-graph executor (Program IV, phase 156).
 *
 * This module turns execution telemetry into typed, auditable decisions:
 *  - `EdgeSignal`: the cost/confidence measured on one graph edge. Signals are
 *    only ever `synthetic` or `replay` provenance — this module never treats
 *    a live outcome as ground truth (`fake-live` is refused).
 *  - `shadowReorder`: advisory-only dynamic reprioritization. It never mutates
 *    the graph and never commits; the only point a reordering may be applied is
 *    the step-commit boundary (`src/swarm/step-commit.ts`), which this module
 *    deliberately does not import or call.
 *  - `analyzeBlocked` (blocked observatory): names the root blockers — the
 *    minimal blocked nodes whose own blockers are all runnable — so an operator
 *    sees the cause, not the transitive symptoms.
 *  - `planUnblock`: a pure unblock plan over the root blockers.
 *  - `CalibrationLedger`: append-only predicted-vs-observed record; the gate
 *    reads its error to decide whether the signals can be trusted yet.
 *  - `evaluateGate`: the execution gate; it only ever allows an advisory order
 *    to be *proposed* for the step-commit boundary, never to run.
 *  - `replayCounterfactual`: constrained shadow replay of an advisory order
 *    against hard edges and sealed branches, with a bounded reorder window.
 *
 * Hard edges (`depends-on`, `blocks`) and sealed branches are inviolate: no
 * advisory order, plan, or replay produced here may reverse a hard-edge order
 * or move a sealed node. Every output is frozen.
 */
import { topoSort } from "./graph.ts";
import type { ThoughtGraph } from "./types.ts";

/** Edge types whose relative order is inviolate. */
export const HARD_EDGE_TYPES = ["depends-on", "blocks"] as const;

/** Edge types the reprioritizer may weigh but never invert a hard order for. */
export const SOFT_EDGE_TYPES = ["validates", "cites"] as const;

/** The only provenances a signal may carry. Live outcomes are never faked. */
export const SIGNAL_SOURCES = ["synthetic", "replay"] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

/** Why a node is held: an upstream dependency is blocked, or the node itself is. */
export type BlockReason = "self-blocked" | "upstream-blocked";

function freeze<T>(value: T): T {
	return Object.freeze(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/* ------------------------------------------------------------------ */
/** One edge's measured cost and confidence, as data. */
export interface EdgeSignal {
	edgeKey: string;
	/** Relative execution cost (non-negative, finite). */
	cost: number;
	/** Confidence the edge will complete successfully, in [0, 1]. */
	confidence: number;
	/** Where the measurement came from; never a live outcome. */
	source: SignalSource;
}

interface SignalRefusal {
	ok: false;
	code: "INVALID_SIGNAL";
	reason: string;
}

export type SignalValidation = { ok: true; signal: EdgeSignal } | SignalRefusal;

function isSignalSource(value: unknown): value is SignalSource {
	return typeof value === "string" && (SIGNAL_SOURCES as readonly string[]).includes(value);
}

/**
 * Validates one untrusted signal value. Refuses (never throws) on a missing
 * edge key, a negative/non-finite cost, a confidence outside [0, 1], or any
 * source other than `synthetic`/`replay` — a `live` or `fake-live` provenance
 * would be a fabricated outcome and can never validate here.
 */
export function validateSignal(value: unknown): SignalValidation {
	if (!value || typeof value !== "object") {
		return { ok: false, code: "INVALID_SIGNAL", reason: "signal must be an object" };
	}
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.edgeKey !== "string" || candidate.edgeKey.trim().length === 0) {
		return { ok: false, code: "INVALID_SIGNAL", reason: "signal missing 'edgeKey'" };
	}
	if (!isFiniteNumber(candidate.cost) || candidate.cost < 0) {
		return {
			ok: false,
			code: "INVALID_SIGNAL",
			reason: "signal 'cost' must be a non-negative finite number",
		};
	}
	if (
		!isFiniteNumber(candidate.confidence) ||
		candidate.confidence < 0 ||
		candidate.confidence > 1
	) {
		return { ok: false, code: "INVALID_SIGNAL", reason: "signal 'confidence' must be in [0, 1]" };
	}
	if (!isSignalSource(candidate.source)) {
		return {
			ok: false,
			code: "INVALID_SIGNAL",
			reason: `signal 'source' must be one of ${SIGNAL_SOURCES.join(", ")}; live outcomes are never faked`,
		};
	}
	return {
		ok: true,
		signal: freeze({
			edgeKey: candidate.edgeKey.trim(),
			cost: candidate.cost,
			confidence: candidate.confidence,
			source: candidate.source,
		}),
	};
}

/** A node's advisory score: confidence-weighted, cost-penalized. Higher runs first. */
export interface NodeScore {
	nodeId: string;
	/** Weighted score used for ordering; computed deterministically from signals. */
	score: number;
	/** How many signals fed this score. */
	signalCount: number;
}

export interface ShadowReorder {
	/** Advisory-only: true until the step-commit boundary applies it, which this module never does. */
	advisoryOnly: true;
	/** Node ids in the proposed order. Hard-edge order and sealed nodes are preserved. */
	order: readonly string[];
	/** Per-node scores behind the proposed order. */
	scores: readonly NodeScore[];
	/** Human-readable reasons for moves, one per reordered node. */
	reasons: readonly string[];
}

export interface ShadowReorderOptions {
	/** Node ids pinned in place; sealed branches never move. */
	sealedNodeIds?: readonly string[];
}

/**
 * Shadow dynamic reprioritization: scores every node from the validated
 * signals and proposes an advisory order. The order respects every hard
 * `dependsOn` edge via `topoSort` and keeps sealed nodes at their current
 * index; on a tie (equal scores) the current graph order wins, so the rewrite
 * is stable and minimal. Never mutates the graph; never commits.
 */
export function shadowReorder(
	graph: ThoughtGraph,
	signals: readonly unknown[],
	options: ShadowReorderOptions = {},
): ShadowReorder {
	const validated: EdgeSignal[] = [];
	for (const raw of signals) {
		const result = validateSignal(raw);
		if (result.ok) validated.push(result.signal);
	}
	const byNode = new Map<string, EdgeSignal[]>();
	for (const signal of validated) {
		// edgeKey is "<from>-><to>"; the target node carries the signal.
		const target = signal.edgeKey.split("->").pop()?.trim();
		if (!target) continue;
		const list = byNode.get(target) ?? [];
		list.push(signal);
		byNode.set(target, list);
	}

	const sealed = new Set(options.sealedNodeIds ?? []);
	const baseOrder = topoSort(graph.nodes).map((node) => node.id);
	const baseIndex = new Map(baseOrder.map((id, i) => [id, i] as const));

	const scores: NodeScore[] = baseOrder.map((id) => {
		const nodeSignals = byNode.get(id) ?? [];
		let score = 0;
		for (const s of nodeSignals) score += s.confidence * 100 - s.cost;
		return freeze({ nodeId: id, score, signalCount: nodeSignals.length });
	});

	// Stable re-sort: sealed nodes pinned, equal scores keep the base order.
	const movable = baseOrder.filter((id) => !sealed.has(id));
	const scoreOf = new Map(scores.map((s) => [s.nodeId, s.score] as const));
	movable.sort((a, b) => {
		const diff = (scoreOf.get(b) ?? 0) - (scoreOf.get(a) ?? 0);
		if (diff !== 0) return diff;
		return (baseIndex.get(a) ?? 0) - (baseIndex.get(b) ?? 0);
	});

	// Interleave movable order back around the pinned sealed nodes. Score
	// alone must never invert a hard edge, so if pinning itself breaks one we
	// re-run the topological sort over the scored nodes (which respects every
	// dependsOn edge) and only fall back to the base order if even that fails.
	const interleaved: string[] = [];
	let movableCursor = 0;
	for (const id of baseOrder) {
		if (sealed.has(id)) interleaved.push(id);
		else interleaved.push(movable[movableCursor++]!);
	}
	let order = interleaved;
	if (!respectsHardEdges(graph, order)) {
		const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));
		const prioritized = [...baseOrder].sort((a, b) => {
			const diff = (scoreOf.get(b) ?? 0) - (scoreOf.get(a) ?? 0);
			if (diff !== 0) return diff;
			return (baseIndex.get(a) ?? 0) - (baseIndex.get(b) ?? 0);
		});
		const topoOrder = topoSort(prioritized.map((id) => byId.get(id)!)).map((n) => n.id);
		const sealedOk = [...sealed].every((id) => topoOrder[baseIndex.get(id)!] === id);
		order = respectsHardEdges(graph, topoOrder) && sealedOk ? topoOrder : [...baseOrder];
	}

	const reasons: string[] = [];
	for (let i = 0; i < order.length; i++) {
		const id = order[i]!;
		if (id !== baseOrder[i]) {
			const count = scoreOf.get(id) ?? 0;
			reasons.push(`${id} moved ${baseIndex.get(id)}->${i} (score ${count.toFixed(2)})`);
		}
	}

	return freeze({
		advisoryOnly: true as const,
		order: freeze([...order]),
		scores: freeze([...scores]),
		reasons: freeze([...reasons]),
	});
}

/** True when `order` keeps every `dependsOn` edge in base topological order. */
export function respectsHardEdges(graph: ThoughtGraph, order: readonly string[]): boolean {
	const position = new Map(order.map((id, i) => [id, i] as const));
	for (const node of graph.nodes) {
		const nodePos = position.get(node.id);
		if (nodePos === undefined) return false;
		for (const dep of node.dependsOn) {
			const depPos = position.get(dep);
			if (depPos === undefined || depPos > nodePos) return false;
		}
	}
	return true;
}

/* ------------------------------------------------------------------ */
/* Blocked observatory and root-blocker analysis                       */
/* ------------------------------------------------------------------ */

export interface BlockedNode {
	nodeId: string;
	reason: BlockReason;
	blockedBy: readonly string[];
}

export interface ObservatoryReport {
	/** Every blocked node with its reason and immediate blocked parents. */
	blocked: readonly BlockedNode[];
	/** Minimal blocked set: blocked nodes whose own blockers are all runnable. */
	rootBlockers: readonly string[];
	/** Longest chain of blocked ancestors behind the deepest blocked node. */
	maxDepth: number;
}

/**
 * Blocked observatory: given the nodes currently blocked, finds the root
 * blockers — blocked nodes with no blocked ancestor — and the deepest chain
 * behind any blocked node. A blocked node with no blocked ancestor is a root;
 * everything else is a symptom. Pure read; never mutates the graph.
 */
export function analyzeBlocked(
	graph: ThoughtGraph,
	blockedNodeIds: readonly string[],
): ObservatoryReport {
	const blockedSet = new Set(blockedNodeIds);
	const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));

	const memo = new Map<string, number>();
	const depthOf = (nodeId: string, seen: Set<string> = new Set()): number => {
		const cached = memo.get(nodeId);
		if (cached !== undefined) return cached;
		if (seen.has(nodeId)) return 0;
		seen.add(nodeId);
		const node = byId.get(nodeId);
		if (!node) return 0;
		let depth = 0;
		for (const dep of node.dependsOn) {
			if (blockedSet.has(dep)) depth = Math.max(depth, depthOf(dep, seen) + 1);
		}
		memo.set(nodeId, depth);
		return depth;
	};

	const blocked: BlockedNode[] = [];
	for (const id of blockedNodeIds) {
		const node = byId.get(id);
		if (!node) continue;
		const blockedBy = node.dependsOn.filter((dep) => blockedSet.has(dep));
		blocked.push(
			freeze({
				nodeId: id,
				reason: (blockedBy.length > 0 ? "upstream-blocked" : "self-blocked") as BlockReason,
				blockedBy: freeze([...blockedBy]),
			}),
		);
	}

	const rootBlockers = blocked.filter((b) => b.reason === "self-blocked").map((b) => b.nodeId);
	const maxDepth = blocked.reduce((max, b) => Math.max(max, depthOf(b.nodeId)), 0);
	return freeze({
		blocked: freeze([...blocked]),
		rootBlockers: freeze([...rootBlockers]),
		maxDepth,
	});
}

/* ------------------------------------------------------------------ */
/* Unblock planner                                                     */
/* ------------------------------------------------------------------ */

export interface UnblockStep {
	/** The root blocker this step clears. */
	nodeId: string;
	/** Steps that must land first (other root blockers ahead of it). */
	requires: readonly string[];
	/** Human-readable action. */
	action: string;
}

export interface UnblockPlan {
	/** Steps in application order; root blockers first, dependents after. */
	steps: readonly UnblockStep[];
	/** Blocked nodes the plan does not cover (empty for a complete plan). */
	uncovered: readonly string[];
}

/**
 * Unblock planner: orders the root blockers topologically so independent
 * causes are cleared before their dependents, and names any blocked node the
 * plan cannot cover (a node with no declared path to a root blocker).
 * Emits data only — executing a step is the step-commit boundary's business.
 */
export function planUnblock(graph: ThoughtGraph, report: ObservatoryReport): UnblockPlan {
	const roots = report.rootBlockers;
	const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));
	const rootSet = new Set(roots);

	// Kahn order over roots by their shared dependency edges.
	const indegree = new Map<string, number>(roots.map((r) => [r, 0] as const));
	const edges = new Map<string, string[]>();
	for (const root of roots) {
		const node = byId.get(root);
		if (!node) continue;
		for (const dep of node.dependsOn) {
			if (rootSet.has(dep)) {
				indegree.set(root, (indegree.get(root) ?? 0) + 1);
				const list = edges.get(dep) ?? [];
				list.push(root);
				edges.set(dep, list);
			}
		}
	}
	const queue = roots.filter((r) => (indegree.get(r) ?? 0) === 0);
	const orderedRoots: string[] = [];
	const placed = new Set<string>();
	while (queue.length > 0) {
		const next = queue.shift()!;
		if (placed.has(next)) continue;
		placed.add(next);
		orderedRoots.push(next);
		for (const dependent of edges.get(next) ?? []) {
			const degree = (indegree.get(dependent) ?? 0) - 1;
			indegree.set(dependent, degree);
			if (degree === 0) queue.push(dependent);
		}
	}
	// Any root left unplaced is part of a dependency cycle: emit in input order
	// rather than dropping it, and surface the cycle through `requires`.
	for (const root of roots) {
		if (!placed.has(root)) orderedRoots.push(root);
	}

	const blockedIds = new Set(report.blocked.map((b) => b.nodeId));
	// A blocked node with no path to any root blocker is uncovered; a node
	// whose chain reaches a root blocker via non-blocked nodes is covered.
	const covered = new Set<string>(orderedRoots);
	const reachesRoot = (id: string, seen: Set<string>): boolean => {
		if (covered.has(id) || rootSet.has(id)) return true;
		if (seen.has(id)) return false;
		seen.add(id);
		const node = byId.get(id);
		if (!node) return false;
		return node.dependsOn.some((dep) => reachesRoot(dep, seen));
	};
	const stillUncovered = [...blockedIds].filter(
		(id) => !rootSet.has(id) && !reachesRoot(id, new Set()),
	);
	stillUncovered.sort();

	const steps: UnblockStep[] = orderedRoots.map((root, i) =>
		freeze({
			nodeId: root,
			requires: freeze(
				orderedRoots.slice(0, i).filter((prior) => {
					const node = byId.get(root);
					return node?.dependsOn.includes(prior) === true;
				}),
			),
			action: `clear root blocker ${root}`,
		}),
	);

	return freeze({ steps: freeze([...steps]), uncovered: freeze([...stillUncovered]) });
}

/* ------------------------------------------------------------------ */
/* Calibration ledger                                                  */
/* ------------------------------------------------------------------ */

export interface CalibrationEntry {
	edgeKey: string;
	predictedConfidence: number;
	observedConfidence: number;
	source: SignalSource;
}

export interface CalibrationLedger {
	readonly entries: readonly CalibrationEntry[];
}

/** One calibration entry: predicted vs observed confidence for one edge. */
export interface CalibrationInput {
	edgeKey: string;
	predictedConfidence: number;
	observedConfidence: number;
	source: SignalSource;
}

/**
 * Appends one predicted-vs-observed calibration entry. Only `synthetic` and
 * `replay` observations may enter the ledger: a `live` observation would be a
 * claim this module cannot verify, so it is refused with a typed error rather
 * than recorded as if true.
 */
export function recordCalibration(
	ledger: CalibrationLedger,
	input: CalibrationInput,
): CalibrationLedger {
	if (input.source !== "synthetic" && input.source !== "replay") {
		throw new Error(
			`calibration refused: source must be synthetic|replay, got ${String(input.source)}`,
		);
	}
	for (const key of ["predictedConfidence", "observedConfidence"] as const) {
		const value = input[key];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
			throw new Error(`calibration refused: ${key} must be in [0, 1]`);
		}
	}
	if (typeof input.edgeKey !== "string" || input.edgeKey.trim().length === 0) {
		throw new Error("calibration refused: edgeKey is required");
	}
	const entry: CalibrationEntry = freeze({
		edgeKey: input.edgeKey.trim(),
		predictedConfidence: input.predictedConfidence,
		observedConfidence: input.observedConfidence,
		source: input.source,
	});
	return freeze({ entries: freeze([...ledger.entries, entry]) });
}

export function createCalibrationLedger(): CalibrationLedger {
	return freeze({ entries: freeze([] as CalibrationEntry[]) });
}

/**
 * Mean absolute calibration error over the ledger (Brier-style check on
 * confidence). 0 for an empty ledger is *not* trusted: the gate treats an
 * empty ledger as uncalibrated and denies.
 */
export function calibrationError(ledger: CalibrationLedger): number {
	if (ledger.entries.length === 0) return 0;
	const total = ledger.entries.reduce(
		(sum, e) => sum + Math.abs(e.predictedConfidence - e.observedConfidence),
		0,
	);
	return total / ledger.entries.length;
}

/* ------------------------------------------------------------------ */
/* Execution gate                                                      */
/* ------------------------------------------------------------------ */

export interface GateOptions {
	/** Max tolerated calibration error before the gate denies. */
	maxCalibrationError?: number;
	/** Min calibration entries required before the gate can allow. */
	minCalibrationEntries?: number;
}

export interface GateDecision {
	allow: boolean;
	/** Every reason behind the decision; empty only when allow is true. */
	reasons: readonly string[];
}

/**
 * Execution gate: decides whether an advisory order may be *proposed* to the
 * step-commit boundary. It never executes and never commits. Denies when the
 * order breaks a hard edge, moves a sealed node, leaves a root blocker
 * unaddressed, or when the calibration ledger is too thin or too inaccurate
 * to trust the signals behind the order.
 */
export function evaluateGate(
	graph: ThoughtGraph,
	advisory: ShadowReorder,
	report: ObservatoryReport,
	plan: UnblockPlan,
	ledger: CalibrationLedger,
	sealedNodeIds: readonly string[] = [],
	options: GateOptions = {},
): GateDecision {
	const reasons: string[] = [];
	if (advisory.advisoryOnly !== true) {
		reasons.push("advisory order is not marked advisory-only");
	}
	if (!respectsHardEdges(graph, advisory.order)) {
		reasons.push("advisory order violates a hard edge (depends-on/blocks)");
	}
	const sealed = new Set(sealedNodeIds);
	const baseOrder = topoSort(graph.nodes).map((n) => n.id);
	baseOrder.forEach((id, i) => {
		if (sealed.has(id) && advisory.order[i] !== id) {
			reasons.push(`sealed node ${id} moved from index ${i}`);
		}
	});

	const planned = new Set(plan.steps.map((s) => s.nodeId));
	for (const root of report.rootBlockers) {
		if (!planned.has(root)) reasons.push(`root blocker ${root} has no unblock step`);
	}
	if (plan.uncovered.length > 0) {
		reasons.push(`unblock plan leaves ${plan.uncovered.length} blocked node(s) uncovered`);
	}

	const minEntries = options.minCalibrationEntries ?? 1;
	if (ledger.entries.length < minEntries) {
		reasons.push(`calibration ledger has ${ledger.entries.length} entries, needs ${minEntries}`);
	}
	const maxError = options.maxCalibrationError ?? 0.5;
	const error = calibrationError(ledger);
	if (ledger.entries.length > 0 && error > maxError) {
		reasons.push(`calibration error ${error.toFixed(3)} exceeds ${maxError}`);
	}

	return freeze({ allow: reasons.length === 0, reasons: freeze([...reasons]) });
}

/* ------------------------------------------------------------------ */
/* Constrained counterfactual shadow replay                            */
/* ------------------------------------------------------------------ */

export interface CounterfactualConstraints {
	/** Node ids that must keep their current position. */
	sealedNodeIds?: readonly string[];
	/** Max number of positions the replayed order may move from the base order. */
	maxMoves?: number;
}

export interface CounterfactualReplay {
	/** Synthetic-only: the replay never observes a live outcome. */
	outcome: "synthetic-only";
	/** The replayed order. */
	order: readonly string[];
	/** Hard-edge or sealed violations the replay detected (empty is clean). */
	violations: readonly string[];
	/** Positions changed from the base order. */
	moves: number;
}

/**
 * Constrained counterfactual shadow replay: replays an advisory order in a
 * pure shadow — no step store is read or written, no commit exists here — and
 * reports hard-edge/sealed violations and how far the order moves from the
 * base. A replay that exceeds `maxMoves` or violates an inviolate constraint
 * reports the violation instead of masking it.
 */
export function replayCounterfactual(
	graph: ThoughtGraph,
	advisory: ShadowReorder,
	constraints: CounterfactualConstraints = {},
): CounterfactualReplay {
	const baseOrder = topoSort(graph.nodes).map((n) => n.id);
	const violations: string[] = [];
	if (!respectsHardEdges(graph, advisory.order)) {
		violations.push("hard edge violated (depends-on/blocks order reversed)");
	}
	const sealed = new Set(constraints.sealedNodeIds ?? []);
	baseOrder.forEach((id, i) => {
		if (sealed.has(id) && advisory.order[i] !== id) {
			violations.push(`sealed node ${id} moved`);
		}
	});
	let moves = 0;
	for (let i = 0; i < advisory.order.length; i++) {
		if (advisory.order[i] !== baseOrder[i]) moves++;
	}
	const maxMoves = constraints.maxMoves ?? Number.POSITIVE_INFINITY;
	if (moves > maxMoves) {
		violations.push(`order moves ${moves} positions, exceeds maxMoves ${maxMoves}`);
	}
	return freeze({
		outcome: "synthetic-only" as const,
		order: freeze([...advisory.order]),
		violations: freeze([...violations]),
		moves,
	});
}
