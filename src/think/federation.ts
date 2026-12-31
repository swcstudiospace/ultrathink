// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Multi-repo uplift federation (Ultrathink 40 feature 38). Pure:
 * no I/O, deterministic.
 *
 * One prompt spanning several repos yields ONE federated graph:
 * each repo's own graph keeps its nodes and internal edges, nodes
 * gain repo attribution (`repo:nodeId` identity), and declared
 * cross-repo links become first-class edges. The federation is
 * checked the way a single graph would be: unresolved links are
 * named (never silently dropped), and dependency cycles — now
 * possible ACROSS repos, where no single repo's graph could see
 * them — are detected and reported as the cycles they are.
 */
import type { ThoughtGraph, ThoughtNode } from "./types.ts";

export interface RepoGraphPart {
	repo: string;
	graph: ThoughtGraph;
}

export interface CrossLink {
	/** "repo:nodeId" of the node that depends. */
	from: string;
	/** "repo:nodeId" of the node it depends on. */
	to: string;
}

export interface FederatedNode {
	/** "repo:nodeId" — the node's identity inside the federation. */
	ref: string;
	repo: string;
	node: ThoughtNode;
}

export interface FederatedEdge {
	from: string;
	to: string;
	crossRepo: boolean;
}

export interface FederatedGraph {
	goal: string;
	nodes: FederatedNode[];
	edges: FederatedEdge[];
	/** Cross-links that named a node the federation does not hold. */
	unresolved: CrossLink[];
	/** Dependency cycles in the combined graph, as ref paths. */
	cycles: string[][];
}

export function federateGraphs(
	goal: string,
	parts: readonly RepoGraphPart[],
	crossLinks: readonly CrossLink[],
): FederatedGraph {
	const nodes: FederatedNode[] = [];
	const known = new Set<string>();
	for (const part of parts) {
		for (const node of part.graph.nodes) {
			const ref = `${part.repo}:${node.id}`;
			nodes.push({ ref, repo: part.repo, node });
			known.add(ref);
		}
	}
	const edges: FederatedEdge[] = [];
	for (const part of parts) {
		for (const node of part.graph.nodes) {
			for (const dep of node.dependsOn) {
				edges.push({
					from: `${part.repo}:${node.id}`,
					to: `${part.repo}:${dep}`,
					crossRepo: false,
				});
			}
		}
	}
	const unresolved: CrossLink[] = [];
	for (const link of crossLinks) {
		if (known.has(link.from) && known.has(link.to)) {
			// A link DECLARED as cross-repo whose endpoints sit in the
			// same repo is an internal edge — the flag is computed
			// from the endpoints, never from which list carried it.
			const fromRepo = link.from.slice(0, link.from.indexOf(":"));
			const toRepo = link.to.slice(0, link.to.indexOf(":"));
			edges.push({ from: link.from, to: link.to, crossRepo: fromRepo !== toRepo });
		} else {
			unresolved.push(link);
		}
	}
	return { goal, nodes, edges, unresolved, cycles: findCycles(nodes, edges) };
}

/** Depth-first cycle detection over the combined edge set; each cycle reported once, as a ref path. */
function findCycles(nodes: readonly FederatedNode[], edges: readonly FederatedEdge[]): string[][] {
	const outgoing = new Map<string, string[]>();
	for (const edge of edges) {
		const list = outgoing.get(edge.from) ?? [];
		list.push(edge.to);
		outgoing.set(edge.from, list);
	}
	const cycles: string[][] = [];
	const reported = new Set<string>();
	const state = new Map<string, "visiting" | "done">();
	const stack: string[] = [];
	const visit = (ref: string): void => {
		state.set(ref, "visiting");
		stack.push(ref);
		for (const next of outgoing.get(ref) ?? []) {
			if (state.get(next) === "visiting") {
				const cycle = [...stack.slice(stack.indexOf(next)), next];
				const key = [...new Set(cycle)].sort().join("|");
				if (!reported.has(key)) {
					reported.add(key);
					cycles.push(cycle);
				}
			} else if (!state.has(next)) {
				visit(next);
			}
		}
		stack.pop();
		state.set(ref, "done");
	};
	for (const node of nodes) {
		if (!state.has(node.ref)) visit(node.ref);
	}
	return cycles;
}
