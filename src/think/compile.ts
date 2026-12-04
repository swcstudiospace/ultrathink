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
 *
 * Tie-breaks are lexicographic by node id, so identical input compiles to
 * identical output regardless of node order.
 */
import { splitRationaleSteps } from "../track/plan.ts";
import { dependencyLevels, type WorkflowWave } from "./graph.ts";
import type { ThoughtNode } from "./types.ts";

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
	| { type: "cycle"; nodes: string[] };

/** One entry of the critical path with its duration and where the hours came from. */
interface CriticalPathStep {
	id: string;
	hours: number;
	source: "estimate" | "default";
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
	/** Fold, loop-back, and cycle annotations for operator review. */
	annotations: CompileAnnotation[];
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
 *   finite non-negative number of hours, or the default is not positive.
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
	// Waves: widest legal levelling over the merged graph (cycle-safe).
	const waves: WorkflowWave[] = dependencyLevels(nodes).map((group, i) => ({
		wave: i + 1,
		parallel: group.length > 1,
		ids: group.map((n) => n.id),
	}));

	for (const cycle of findCycles(nodes)) annotations.push({ type: "cycle", nodes: cycle });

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
	};
}
