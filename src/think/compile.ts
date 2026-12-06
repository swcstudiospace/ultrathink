// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Graph compile (E6): turns a thought graph into a compiled execution plan.
 *
 * `compileGraph` is pure and returns a NEW artifact; the input uplift graph
 * is never mutated. Steps:
 *  1. Trivial-node merging: a node with at most one rationale step is folded
 *     into its single dependent ("parent"), so thin connector nodes do not
 *     become their own waves. The merged node keeps the parent's identity
 *     and inherits the folded node's dependencies and steps (dependency
 *     steps first, execution order), preserving every step.
 *  2. Loop-back annotation: FSM rework edges (`loopBackEdges`) are excluded
 *     from levelling/critical-path computation and reported as annotations,
 *     so a Verify -> Execute rework edge can never read as a cycle.
 *  3. Wave compression: independent nodes are levelled into the widest legal
 *     waves (each node in the earliest wave its dependencies allow).
 *  4. Cycle annotation: dependency cycles are reported, never hung on.
 *  5. Critical path: the longest dependency chain by duration hours
 *     (`DurationEstimates`, default `defaultDurationHours` for unestimated
 *     nodes, labelled `default` in `durationProvenance`); `makespan` is the
 *     sum of its durations. A merged node's duration is the sum of its
 *     constituents' durations (its steps are preserved, so its work is too).
 *  6. History (UT-2, optional): with a `history` input, the compiled record
 *     also cites the shipped template graphs its wave structure matches and
 *     estimates the critical path from loop-clock distributions (p50/p90).
 *     History never changes the waves, the hours or the path: it annotates
 *     and estimates only.
 *
 * Tie-breaks are lexicographic by node id, so identical input compiles to
 * identical output regardless of node order.
 */
import { splitRationaleSteps } from "../track/plan.ts";
import { reviewEdges, verifyEdges, type VerifiedEdge } from "./edge-review.ts";
import { validateEdge, type TypedEdge } from "./edge-types.ts";
import {
	durationDistribution,
	extractTemplates,
	type GraphHistoryRecord,
	matchTemplate,
	MIN_DISTRIBUTION_SAMPLES,
} from "./history.ts";
import type { ThoughtNode } from "./types.ts";
import { dependencyLevels, type WorkflowWave } from "./graph.ts";

/** Per-node duration estimate in hours, keyed by node id. */
export type DurationEstimates = Record<string, number>;

/** An FSM rework (loop-back) edge, e.g. Verify -> Execute. */
interface LoopBackEdge {
	from: string;
	to: string;
}

export interface CompileGraphInput {
	/** The uplift thought graph to compile. Never mutated. */
	graph: { goal: string; nodes: ThoughtNode[] };
	/** Estimated hours per node id; unestimated nodes use the default. */
	durations?: DurationEstimates;
	/** Hours assumed for a node with no estimate. Defaults to 1. Must be a positive finite number. */
	defaultDurationHours?: number;
	/** FSM rework edges: annotated, excluded from waves and the critical path. */
	loopBackEdges?: readonly LoopBackEdge[];
	/**
	 * Typed edges (phase 148): `blocks` edges force separate waves ,
	 * a blocks edge whose endpoints the untyped waves would co-locate is
	 * retargeted into distinct waves and reported with a typed
	 * `wave-conflict` annotation, never silently violated. All typed edges
	 * are reviewed/verified and returned as `verifiedEdges`. Omit to
	 * compile exactly as before.
	 */
	typedEdges?: readonly TypedEdge[];
	/**
	 * Prior graphs to compile against (UT-2, history.ts). History cites and
	 * estimates; it never re-levells: waves and the critical path are
	 * computed exactly as without it, and the compiled record gains the
	 * template citation and the distribution-based critical-path estimate.
	 * Omit to compile exactly as before.
	 */
	history?: readonly GraphHistoryRecord[];
}

/** A merged node: the parent's identity plus the folded nodes' steps. */
interface CompiledNode extends ThoughtNode {
	/** All rationale steps of this node and every node folded into it, dependency steps first. */
	steps: string[];
	/** Ids of nodes folded into this one, in fold order. Empty for never-merged nodes. */
	mergedFrom: string[];
}

type CompileAnnotation =
	| { type: "folded"; nodeId: string; into: string }
	| { type: "loopBack"; from: string; to: string }
	| { type: "cycle"; nodes: string[] }
	| { type: "wave-conflict"; from: string; to: string; detail: string }
	| { type: "template"; graphIds: string[]; signature: string; distance: number };

/** One entry of the critical path with its duration and where the hours came from. */
interface CriticalPathStep {
	id: string;
	hours: number;
	source: "estimate" | "default";
}

/** One constituent of a critical-path node in the distribution estimate: its quantiles and where they came from. */
interface CriticalPathEstimateStep {
	id: string;
	source: "estimate" | "default" | "history";
	p50: number;
	p90: number;
	/** Observed durations behind a `history` step; 0 for estimate and default steps. */
	samples: number;
}

/**
 * The critical path estimated from loop-clock distributions (UT-2): per-constituent p50/p90 hours, summed
 * along the path. A constituent with a caller estimate keeps it (both quantiles are the estimate); one with
 * a history distribution at or over the sample bar uses the distribution; the rest use the default.
 * `samples` is the smallest sample count among the history steps (the weakest evidence on the path), or 0
 * when no step drew on history.
 */
interface CriticalPathEstimate {
	p50Hours: number;
	p90Hours: number;
	samples: number;
	details: CriticalPathEstimateStep[];
}

interface CompiledGraph {
	/** Nodes after trivial-node merging, in topological order (cycle members last). */
	mergedNodes: CompiledNode[];
	/** Widest legal execution waves over the merged nodes. */
	waves: WorkflowWave[];
	/** Node ids of the longest duration chain, in dependency order. */
	criticalPath: string[];
	/** `criticalPath` with per-node hours and provenance. */
	criticalPathDetails: CriticalPathStep[];
	/** Predicted makespan in hours: the sum of the critical-path durations. */
	makespan: number;
	/** Where each merged node's hours came from: `estimate` or `default`. */
	durationProvenance: Record<string, "estimate" | "default">;
	/** Fold, loop-back, cycle, and wave-conflict annotations for operator review. */
	annotations: CompileAnnotation[];
	/**
	 * Typed edges after the review/verification pass, in input order.
	 * Edges with `verified: true` are consumable by U6's evidence section.
	 */
	verifiedEdges: VerifiedEdge[];
	/**
	 * Ids of the shipped history graphs whose wave structure this compile matched (UT-2): the template
	 * citation. Present only when a history input was supplied; empty when nothing matched closely enough
	 * to cite.
	 */
	templateCitations?: string[];
	/** The critical path under loop-clock distributions (UT-2). Present only with a history input. */
	criticalPathEstimate?: CriticalPathEstimate;
}

/** Explicit `steps` field a caller may carry on a node, else its split rationale. */
function nodeSteps(node: ThoughtNode): string[] {
	const explicit = (node as ThoughtNode & { steps?: unknown }).steps;
	if (Array.isArray(explicit)) {
		return explicit.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
	}
	return splitRationaleSteps(node.thinking ?? "");
}

/** A node is trivial when it carries at most one rationale step. */
function isTrivial(node: ThoughtNode): boolean {
	return nodeSteps(node).length <= 1;
}

function assertHours(value: number, label: string): void {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new TypeError(
			`${label} must be a finite non-negative number of hours, got ${String(value)}`,
		);
	}
}

/** Cycle members via Tarjan SCC: components of size 2+, plus self-dependencies. */
function findCycles(nodes: CompiledNode[]): string[][] {
	const ids = nodes.map((n) => n.id);
	const deps = new Map(nodes.map((n) => [n.id, n.dependsOn.filter((d) => ids.includes(d))]));
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];
	let counter = 0;

	function strongconnect(id: string): void {
		index.set(id, counter);
		low.set(id, counter);
		counter++;
		stack.push(id);
		onStack.add(id);
		for (const dep of deps.get(id) ?? []) {
			if (!index.has(dep)) {
				strongconnect(dep);
				low.set(id, Math.min(low.get(id)!, low.get(dep)!));
			} else if (onStack.has(dep)) {
				low.set(id, Math.min(low.get(id)!, index.get(dep)!));
			}
		}
		if (low.get(id) === index.get(id)) {
			const component: string[] = [];
			for (;;) {
				const w = stack.pop()!;
				onStack.delete(w);
				component.push(w);
				if (w === id) break;
			}
			if (component.length > 1 || (deps.get(id) ?? []).includes(id)) {
				cycles.push(component.sort());
			}
		}
	}

	for (const id of ids) if (!index.has(id)) strongconnect(id);
	return cycles.sort((a, b) => a.join(",").localeCompare(b.join(",")));
}

/**
 * Compiles `input.graph` into a {@link CompiledGraph}. Pure: the input graph
 * and its nodes are never mutated, and every returned object is new.
 *
 * @throws {TypeError} when a duration estimate (or the default) is not a
 *   finite non-negative number of hours, the default is not positive, or a
 *   `typedEdges` entry is not a valid typed edge (`INVALID_EDGE`).
 */
export function compileGraph(input: CompileGraphInput): CompiledGraph {
	const defaultHours = input.defaultDurationHours ?? 1;
	if (typeof defaultHours !== "number" || !Number.isFinite(defaultHours) || defaultHours <= 0) {
		throw new TypeError(
			`defaultDurationHours must be a positive finite number of hours, got ${String(defaultHours)}`,
		);
	}
	const durations = input.durations ?? {};
	for (const [id, hours] of Object.entries(durations)) assertHours(hours, `durations[${id}]`);

	const loopBacks = (input.loopBackEdges ?? []).map((e) => ({ from: e.from, to: e.to }));
	const loopBackPairs = new Set(loopBacks.map((e) => `${e.from}\0${e.to}`));

	// Typed edges: validate at the boundary; a malformed edge refuses here
	// (typed `INVALID_EDGE`), never silently compiled.
	const typedEdges: TypedEdge[] = [];
	for (const raw of input.typedEdges ?? []) {
		const result = validateEdge(raw);
		if (!result.ok) throw new TypeError(`typedEdges: ${result.reason}`);
		typedEdges.push(result.edge);
	}

	// Working copies only: the caller's graph is read, never written.
	let nodes: CompiledNode[] = input.graph.nodes.map((node) => ({
		...node,
		dependsOn: node.dependsOn.filter((dep) => !loopBackPairs.has(`${dep}\0${node.id}`)),
		steps: nodeSteps(node),
		mergedFrom: [],
	}));
	const order = new Map(input.graph.nodes.map((n, i) => [n.id, i]));

	const annotations: CompileAnnotation[] = [];
	for (const edge of loopBacks)
		annotations.push({ type: "loopBack", from: edge.from, to: edge.to });
	for (const members of findCycles(nodes)) annotations.push({ type: "cycle", nodes: members });

	// Trivial-node merging, to a fixpoint: fold a trivial node into its single
	// dependent. A trivial node with zero or several dependents stays a node
	// of its own (there is no single parent to fold into).
	for (;;) {
		const dependents = new Map<string, string[]>();
		for (const node of nodes) {
			for (const dep of node.dependsOn) {
				(dependents.get(dep) ?? dependents.set(dep, []).get(dep)!).push(node.id);
			}
		}
		const target = nodes.find((n) => isTrivial(n) && (dependents.get(n.id) ?? []).length === 1);
		if (!target) break;
		const parentId = dependents.get(target.id)![0]!;
		const parent = nodes.find((n) => n.id === parentId)!;
		// Dependency steps first (execution order); the parent's own steps follow.
		parent.steps = [...target.steps, ...parent.steps];
		parent.mergedFrom = [...target.mergedFrom, target.id, ...parent.mergedFrom];
		parent.dependsOn = [
			...new Set([...parent.dependsOn.filter((d) => d !== target.id), ...target.dependsOn]),
		];
		annotations.push({ type: "folded", nodeId: target.id, into: parentId });
		nodes = nodes.filter((n) => n.id !== target.id);
	}

	// Durations: a merged node costs the sum of its constituents' hours.
	const hours = new Map<string, number>();
	const provenance: Record<string, "estimate" | "default"> = {};
	for (const node of nodes) {
		let total = 0;
		let allEstimated = true;
		for (const id of [node.id, ...node.mergedFrom]) {
			if (Object.hasOwn(durations, id)) total += durations[id]!;
			else {
				total += defaultHours;
				allEstimated = false;
			}
		}
		hours.set(node.id, total);
		provenance[node.id] = allEstimated ? "estimate" : "default";
	}

	const byId = new Map(nodes.map((n) => [n.id, n]));

	// Waves: widest legal levelling over the merged graph (cycle-safe), then
	// `blocks` edges force separate waves. A folded-away endpoint resolves
	// to its surviving parent. A blocks edge the untyped levelling would
	// violate is retargeted into distinct waves with a typed
	// `wave-conflict` annotation , never silently violated.
	const survivor = new Map<string, string>();
	for (const n of nodes) {
		survivor.set(n.id, n.id);
		for (const absorbed of n.mergedFrom) survivor.set(absorbed, n.id);
	}
	const blocksDeps = new Map<string, string[]>();
	const resolvedBlocks: { edge: TypedEdge; from: string; to: string }[] = [];
	for (const edge of typedEdges) {
		if (edge.type !== "blocks") continue;
		const from = survivor.get(edge.from);
		const to = survivor.get(edge.to);
		if (!from || !to || from === to) continue;
		resolvedBlocks.push({ edge, from, to });
		(blocksDeps.get(to) ?? blocksDeps.set(to, []).get(to)!).push(from);
	}
	const waveOfLevels = (levels: ThoughtNode[][]): Map<string, number> => {
		const out = new Map<string, number>();
		levels.forEach((group, i) => {
			for (const n of group) out.set(n.id, i + 1);
		});
		return out;
	};
	const baseWaveOf = waveOfLevels(dependencyLevels(nodes));
	const levelNodes =
		blocksDeps.size === 0
			? nodes
			: nodes.map((n) => ({
					...n,
					dependsOn: [...new Set([...n.dependsOn, ...(blocksDeps.get(n.id) ?? [])])],
				}));
	const waves: WorkflowWave[] = dependencyLevels(levelNodes).map((group, i) => ({
		wave: i + 1,
		parallel: group.length > 1,
		ids: group.map((n) => n.id),
	}));
	const finalWaveOf = waveOfLevels(dependencyLevels(levelNodes));
	for (const { edge, from, to } of resolvedBlocks) {
		const baseFrom = baseWaveOf.get(from);
		const baseTo = baseWaveOf.get(to);
		if (baseFrom === undefined || baseTo === undefined || baseFrom < baseTo) continue;
		annotations.push({
			type: "wave-conflict",
			from: edge.from,
			to: edge.to,
			detail: `blocks edge ${edge.from} -> ${edge.to} would place both endpoints in wave ${baseTo}; retargeted to wave ${finalWaveOf.get(to)}`,
		});
	}
	// Typed cycles (per edge type) annotate alongside untyped cycles, deduped.
	// Cite integrity resolves against the uplift graph's node ids, so a cite
	// to a folded-away node still resolves to a real node.
	const knownCycleKeys = new Set<string>();
	for (const a of annotations) if (a.type === "cycle") knownCycleKeys.add(a.nodes.join(","));
	for (const finding of reviewEdges(typedEdges, { nodeIds: input.graph.nodes.map((n) => n.id) })) {
		if (finding.kind !== "cycle" || !finding.nodes) continue;
		const sorted = [...finding.nodes].sort();
		const key = sorted.join(",");
		if (knownCycleKeys.has(key)) continue;
		knownCycleKeys.add(key);
		annotations.push({ type: "cycle", nodes: sorted });
	}

	// Verification edge: review against the final (retargeted) waves; edges
	// with `verified: true` flow through to U6's evidence section.
	const verifiedEdges = verifyEdges(typedEdges, {
		nodeIds: input.graph.nodes.map((n) => n.id),
		waves: waves.map((w) => w.ids),
	});

	// Critical path: longest duration chain over a topological order; edges
	// closing a cycle point backward in that order and are ignored.
	const ordered = [...nodes].sort(
		(a, b) => order.get(a.id)! - order.get(b.id)! || a.id.localeCompare(b.id),
	);
	const position = new Map(ordered.map((n, i) => [n.id, i]));
	const best = new Map<string, { total: number; path: string[] }>();
	for (const node of ordered) {
		let total = hours.get(node.id)!;
		let path = [node.id];
		for (const dep of node.dependsOn) {
			if (!byId.has(dep) || position.get(dep)! >= position.get(node.id)!) continue;
			const prior = best.get(dep);
			if (!prior) continue;
			const candidate = prior.total + hours.get(node.id)!;
			if (candidate > total || (candidate === total && prior.path[0]! > path[0]!)) {
				total = candidate;
				path = [...prior.path, node.id];
			}
		}
		best.set(node.id, { total, path });
	}
	let critical: { total: number; path: string[] } = { total: 0, path: [] };
	for (const entry of best.values()) {
		if (
			entry.total > critical.total ||
			(entry.total === critical.total && entry.path[0]! < (critical.path[0] ?? ""))
		) {
			critical = entry;
		}
	}

	// History (UT-2): cite the template the wave structure matches, and estimate the critical path from
	// loop-clock distributions. Neither touches waves, hours or the path itself: a compile with history and
	// a compile without it differ only in these two additions.
	const history = input.history;
	let templateCitations: string[] | undefined;
	let criticalPathEstimate: CriticalPathEstimate | undefined;
	if (history !== undefined) {
		const match = matchTemplate(
			waves.map((w) => w.ids),
			extractTemplates(history),
		);
		templateCitations = match ? [...match.template.graphIds] : [];
		if (match) {
			annotations.push({
				type: "template",
				graphIds: [...match.template.graphIds],
				signature: match.template.signature,
				distance: match.distance,
			});
		}
		const kindById = new Map(input.graph.nodes.map((n) => [n.id, n.kind]));
		const mergedById = new Map(nodes.map((n) => [n.id, n]));
		const details: CriticalPathEstimateStep[] = [];
		let weakest = Number.POSITIVE_INFINITY;
		for (const id of critical.path) {
			const node = mergedById.get(id);
			for (const constituent of [id, ...(node?.mergedFrom ?? [])]) {
				if (Object.hasOwn(durations, constituent)) {
					details.push({
						id: constituent,
						source: "estimate",
						p50: durations[constituent]!,
						p90: durations[constituent]!,
						samples: 0,
					});
					continue;
				}
				const kind = kindById.get(constituent);
				const distribution = kind !== undefined ? durationDistribution(history, kind) : undefined;
				if (distribution !== undefined && distribution.samples >= MIN_DISTRIBUTION_SAMPLES) {
					details.push({
						id: constituent,
						source: "history",
						p50: distribution.p50,
						p90: distribution.p90,
						samples: distribution.samples,
					});
					if (distribution.samples < weakest) weakest = distribution.samples;
					continue;
				}
				details.push({
					id: constituent,
					source: "default",
					p50: defaultHours,
					p90: defaultHours,
					samples: 0,
				});
			}
		}
		criticalPathEstimate = {
			p50Hours: details.reduce((sum, step) => sum + step.p50, 0),
			p90Hours: details.reduce((sum, step) => sum + step.p90, 0),
			samples: weakest === Number.POSITIVE_INFINITY ? 0 : weakest,
			details,
		};
	}

	const mergedNodes = ordered.map((n) => ({
		...n,
		dependsOn: [...n.dependsOn],
		steps: [...n.steps],
		mergedFrom: [...n.mergedFrom],
	}));
	return {
		mergedNodes,
		waves,
		criticalPath: critical.path,
		criticalPathDetails: critical.path.map((id) => ({
			id,
			hours: hours.get(id)!,
			source: provenance[id]!,
		})),
		makespan: critical.total,
		durationProvenance: { ...provenance },
		annotations,
		verifiedEdges,
		...(templateCitations !== undefined ? { templateCitations } : {}),
		...(criticalPathEstimate !== undefined ? { criticalPathEstimate } : {}),
	};
}
