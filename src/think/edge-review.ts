// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Edge review + verification edge (phase 148): a read-only pass over typed
 * graph edges that reports structural defects as typed findings, and a
 * verification pass that marks clean edges with a `verified` flag consumable
 * by U6's evidence section.
 *
 * Checks:
 *  - cycle-freedom per type: within one edge kind the from→to graph must be
 *    acyclic (a depends-on cycle, a blocks cycle, ... are each reported with
 *    the cycle's node ids);
 *  - blocks-chain consistency: a `blocks` edge must force different waves —
 *    the source must sit in a strictly earlier wave than the target;
 *  - cite integrity: a `cites` edge must resolve to a real node (both
 *    endpoints present in the supplied node id set).
 *
 * The pass is read-only: it never mutates the edges or the nodes.
 */

import { EDGE_TYPES, type EdgeType, type TypedEdge } from "./edge-types.ts";

/** A typed edge with its verification outcome. */
export interface VerifiedEdge extends TypedEdge {
	/** True when the edge passed every review check (no finding implicates it). */
	verified: boolean;
}

type EdgeFindingKind = "cycle" | "wave-conflict" | "dangling-cite";

interface EdgeFinding {
	kind: EdgeFindingKind;
	/** The offending edge (for a cycle: the first edge of the cycle in input order). */
	edge: TypedEdge;
	/** Human-readable cause, naming the nodes involved. */
	detail: string;
	/** Cycle members (sorted) for `cycle` findings; omitted otherwise. */
	nodes?: string[];
}

export interface ReviewEdgesOptions {
	/** Real node ids, for cite integrity. Omit to skip the dangling-cite check. */
	nodeIds?: Iterable<string>;
	/** Execution waves as node-id groups (index 0 = wave 1). Omit to skip the wave check. */
	waves?: readonly (readonly string[])[];
	/** Explicit 1-based wave per node id; takes precedence over `waves`. */
	waveOf?: ReadonlyMap<string, number>;
}

function waveIndex(
	nodeId: string,
	options: ReviewEdgesOptions,
	derived: Map<string, number>,
): number | undefined {
	const explicit = options.waveOf?.get(nodeId);
	if (explicit !== undefined) return explicit;
	if (!derived.has(nodeId) && options.waves) {
		options.waves.forEach((group, i) => {
			for (const id of group) if (!derived.has(id)) derived.set(id, i + 1);
		});
	}
	return derived.get(nodeId);
}

/** Strongly connected components of size 2+, plus self-loops, via Tarjan SCC. */
function findCyclesByType(
	edges: readonly TypedEdge[],
	type: EdgeType,
): { nodes: string[]; edges: TypedEdge[] }[] {
	const typed = edges.filter((e) => e.type === type);
	const ids = [...new Set(typed.flatMap((e) => [e.from, e.to]))].sort();
	if (ids.length === 0) return [];
	const adjacency = new Map<string, string[]>(ids.map((id) => [id, []]));
	const selfLoops = new Set<string>();
	for (const edge of typed) {
		if (edge.from === edge.to) selfLoops.add(edge.from);
		else adjacency.get(edge.from)!.push(edge.to);
	}
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: { nodes: string[]; edges: TypedEdge[] }[] = [];
	let counter = 0;

	function strongconnect(id: string): void {
		index.set(id, counter);
		low.set(id, counter);
		counter++;
		stack.push(id);
		onStack.add(id);
		for (const next of adjacency.get(id) ?? []) {
			if (!index.has(next)) {
				strongconnect(next);
				low.set(id, Math.min(low.get(id)!, low.get(next)!));
			} else if (onStack.has(next)) {
				low.set(id, Math.min(low.get(id)!, index.get(next)!));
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
			if (component.length > 1 || selfLoops.has(id)) {
				const members = new Set(component);
				cycles.push({
					nodes: component.sort(),
					edges: typed.filter((e) => members.has(e.from) && members.has(e.to)),
				});
			}
		}
	}

	for (const id of ids) if (!index.has(id)) strongconnect(id);
	return cycles.sort((a, b) => a.nodes.join(",").localeCompare(b.nodes.join(",")));
}

/**
 * Read-only review of typed edges. Returns every finding found, in check
 * order (cycles, then wave conflicts, then dangling cites) and input order
 * within each check. Never throws on malformed structure beyond the typed
 * edge contract itself.
 */
export function reviewEdges(
	edges: readonly TypedEdge[],
	options: ReviewEdgesOptions = {},
): EdgeFinding[] {
	const findings: EdgeFinding[] = [];

	for (const type of EDGE_TYPES) {
		for (const cycle of findCyclesByType(edges, type)) {
			findings.push({
				kind: "cycle",
				edge: cycle.edges[0] ?? { type, from: cycle.nodes[0]!, to: cycle.nodes[0]! },
				detail: `${type} cycle among nodes: ${cycle.nodes.join(", ")}`,
				nodes: cycle.nodes,
			});
		}
	}

	if (options.waves || options.waveOf) {
		const derived = new Map<string, number>();
		for (const edge of edges) {
			if (edge.type !== "blocks") continue;
			const fromWave = waveIndex(edge.from, options, derived);
			const toWave = waveIndex(edge.to, options, derived);
			if (fromWave === undefined || toWave === undefined) continue;
			if (fromWave >= toWave) {
				findings.push({
					kind: "wave-conflict",
					edge,
					detail:
						fromWave === toWave
							? `blocks edge ${edge.from} -> ${edge.to} puts both endpoints in wave ${toWave}`
							: `blocks edge ${edge.from} -> ${edge.to} requires wave(${edge.from}) < wave(${edge.to}), got ${fromWave} >= ${toWave}`,
				});
			}
		}
	}

	if (options.nodeIds) {
		const known = new Set(options.nodeIds);
		for (const edge of edges) {
			if (edge.type !== "cites") continue;
			const missing = [edge.from, edge.to].filter((id) => !known.has(id));
			if (missing.length > 0) {
				findings.push({
					kind: "dangling-cite",
					edge,
					detail: `cites edge ${edge.from} -> ${edge.to} references unknown node(s): ${missing.join(", ")}`,
				});
			}
		}
	}

	return findings;
}

/**
 * Verification edge: runs {@link reviewEdges} and marks every edge with a
 * `verified` flag. An edge is verified only when no finding implicates it;
 * implicated edges keep `verified: false` and stay out of U6's evidence
 * section. Returns new objects in input order; the input is never mutated.
 */
export function verifyEdges(
	edges: readonly TypedEdge[],
	options: ReviewEdgesOptions = {},
): VerifiedEdge[] {
	const findings = reviewEdges(edges, options);
	const implicated = new Set<TypedEdge>();
	for (const finding of findings) {
		if (finding.kind === "cycle" && finding.nodes) {
			for (const edge of edges) {
				if (
					edge.type === finding.edge.type &&
					finding.nodes.includes(edge.from) &&
					finding.nodes.includes(edge.to)
				) {
					implicated.add(edge);
				}
			}
		} else {
			implicated.add(finding.edge);
		}
	}
	return edges.map((edge) => ({ ...edge, verified: !implicated.has(edge) }));
}
