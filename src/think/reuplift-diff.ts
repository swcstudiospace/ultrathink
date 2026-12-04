// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Re-uplift diff (E6): a readable, pure diff of two thought graphs for
 * operator review before a re-uplift is accepted.
 *
 * `diffGraphs(oldGraph, newGraph)` never mutates either graph and reports:
 *  - `addedNodes` / `removedNodes`: node ids present on one side only;
 *  - `changedEdges`: for surviving nodes, the dependency edges gained
 *    (`added`) and lost (`removed`) between the two graphs;
 *  - `unchangedSubgraphs`: node ids whose subtree — the node and its whole
 *    transitive dependency closure — is identical on both sides (content,
 *    kind, and edges). Those subgraphs keep their state, workbooks, and
 *    history untouched; a pure diff only reads.
 *
 * Output is deterministically sorted (lexicographic by id), so the same pair
 * of graphs always yields the same artifact.
 */

/** The node fields `diffGraphs` compares; structural, so thought and parsed nodes both fit. */
export interface DiffNode {
	id: string;
	title?: string;
	kind?: string;
	question?: string;
	dependsOn?: readonly string[];
}

export interface DiffGraph {
	goal?: string;
	nodes: readonly DiffNode[];
}

/** One surviving node's dependency-edge change. */
interface ChangedEdge {
	nodeId: string;
	/** Dependencies present in the new graph but not the old. */
	added: string[];
	/** Dependencies present in the old graph but not the new. */
	removed: string[];
}

interface GraphDiff {
	addedNodes: string[];
	removedNodes: string[];
	changedEdges: ChangedEdge[];
	/** Node ids whose subtree is identical on both sides. */
	unchangedSubgraphs: string[];
}

interface IndexedNode {
	id: string;
	title: string;
	kind: string;
	question: string;
	dependsOn: string[];
}

function index(graph: DiffGraph): Map<string, IndexedNode> {
	const out = new Map<string, IndexedNode>();
	for (const node of graph.nodes) {
		out.set(node.id, {
			id: node.id,
			title: node.title ?? "",
			kind: node.kind ?? "",
			question: node.question ?? "",
			dependsOn: [...new Set(node.dependsOn ?? [])].sort(),
		});
	}
	return out;
}

/**
 * Pure diff of `oldGraph` -> `newGraph` for operator review. Neither graph
 * is mutated; unchanged subgraphs keep their state/workbooks/history.
 */
export function diffGraphs(oldGraph: DiffGraph, newGraph: DiffGraph): GraphDiff {
	const oldIdx = index(oldGraph);
	const newIdx = index(newGraph);

	const addedNodes = [...newIdx.keys()].filter((id) => !oldIdx.has(id)).sort();
	const removedNodes = [...oldIdx.keys()].filter((id) => !newIdx.has(id)).sort();

	const changedEdges: ChangedEdge[] = [];
	for (const id of [...oldIdx.keys()].filter((id) => newIdx.has(id)).sort()) {
		const before = oldIdx.get(id)!;
		const after = newIdx.get(id)!;
		const added = after.dependsOn.filter((dep) => !before.dependsOn.includes(dep));
		const removed = before.dependsOn.filter((dep) => !after.dependsOn.includes(dep));
		if (added.length > 0 || removed.length > 0) {
			changedEdges.push({ nodeId: id, added: [...added].sort(), removed: [...removed].sort() });
		}
	}

	// A node is unchanged only when its content matches on both sides AND
	// every dependency is unchanged too (the whole subtree identical). A
	// removed dependency cannot be unchanged, so it marks the node changed.
	const memo = new Map<string, boolean>();
	const visiting = new Set<string>();
	const isUnchanged = (id: string): boolean => {
		const known = memo.get(id);
		if (known !== undefined) return known;
		visiting.add(id);
		const before = oldIdx.get(id);
		const after = newIdx.get(id);
		let result = false;
		if (before && after) {
			const sameContent =
				before.title === after.title &&
				before.kind === after.kind &&
				before.question === after.question &&
				before.dependsOn.length === after.dependsOn.length &&
				before.dependsOn.every((dep, i) => dep === after.dependsOn[i]);
			result =
				sameContent && after.dependsOn.every((dep) => !visiting.has(dep) && isUnchanged(dep));
		}
		visiting.delete(id);
		memo.set(id, result);
		return result;
	};

	const unchangedSubgraphs = [...oldIdx.keys()]
		.filter((id) => newIdx.has(id) && isUnchanged(id))
		.sort();

	return { addedNodes, removedNodes, changedEdges, unchangedSubgraphs };
}
