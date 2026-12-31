// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plan replay (Ultrathink 40 feature 35). Pure: no I/O,
 * deterministic.
 *
 * Any historical plan can be re-run against today's codebase —
 * on paper, before anyone re-executes it. The caller probes the
 * current tree and reports, per node, whether what the node was
 * built against is still PRESENT, has CHANGED, or is MISSING.
 * This module turns those facts into the replay verdict: which
 * nodes still stand, which need rework, which are gone — and the
 * blast radius: every node that transitively depends on a missing
 * one inherits its problem whether its own target survived or not.
 *
 * When a freshly derived graph is supplied, the structural diff
 * (feature 8's diffGraphs) rides along, so the replay shows both
 * "the tree moved" and "the plan itself would be drawn
 * differently today".
 */
import { diffGraphs } from "./reuplift-diff.ts";

/** The structural diff shape (reuplift-diff does not export the type). */
type GraphDiff = ReturnType<typeof diffGraphs>;
import type { ThoughtGraph } from "./types.ts";

export type ProbeState = "present" | "changed" | "missing";

/** Per-node facts about today's tree, probed by the caller. Absence from the map = unprobed. */
export type ReplayProbe = ReadonlyMap<string, ProbeState>;

export interface NodeReplay {
	nodeId: string;
	state: ProbeState | "unprobed";
	/** True when a transitive dependency is missing: the node inherits the break. */
	tainted: boolean;
}

export interface ReplayAssessment {
	nodes: NodeReplay[];
	present: number;
	changed: number;
	missing: number;
	unprobed: number;
	/** Node ids that transitively depend on a missing node (excluding the missing nodes themselves). */
	blastRadius: string[];
	/** The plan can be re-run as drawn: nothing missing, nothing tainted, and every node probed. */
	replayableAsDrawn: boolean;
	/** Structural diff against a fresh derivation, when one was supplied. */
	graphDiff?: GraphDiff;
	summary: string;
}

export function assessReplay(
	graph: ThoughtGraph,
	probe: ReplayProbe,
	freshGraph?: ThoughtGraph,
): ReplayAssessment {
	const missing = new Set(
		graph.nodes.filter((n) => probe.get(n.id) === "missing").map((n) => n.id),
	);
	// Reverse edges: for each node, who depends on it.
	const dependents = new Map<string, string[]>();
	for (const node of graph.nodes) {
		for (const dep of node.dependsOn) {
			const list = dependents.get(dep) ?? [];
			list.push(node.id);
			dependents.set(dep, list);
		}
	}
	const blast = new Set<string>();
	const queue = [...missing];
	while (queue.length > 0) {
		const current = queue.pop() as string;
		for (const dependent of dependents.get(current) ?? []) {
			if (!blast.has(dependent) && !missing.has(dependent)) {
				blast.add(dependent);
				queue.push(dependent);
			}
		}
	}

	const nodes: NodeReplay[] = graph.nodes.map((node) => ({
		nodeId: node.id,
		state: probe.get(node.id) ?? "unprobed",
		tainted: blast.has(node.id),
	}));
	const count = (state: ProbeState | "unprobed") => nodes.filter((n) => n.state === state).length;
	const present = count("present");
	const changed = count("changed");
	const missingCount = count("missing");
	const unprobed = count("unprobed");
	// "Replays as drawn" is a claim about the whole plan: a node
	// nobody probed makes it UNVERIFIED, not valid — the same
	// absence-is-not-evidence rule the acceptance compiler runs on.
	const replayableAsDrawn = missingCount === 0 && blast.size === 0 && unprobed === 0;
	const summary = replayableAsDrawn
		? `Replay: ${present} node(s) still stand, ${changed} changed, none missing — the plan replays as drawn.`
		: unprobed > 0 && missingCount === 0 && blast.size === 0
			? `Replay: ${present} node(s) still stand, ${changed} changed, none missing — but ${unprobed} node(s) were never probed, so the replay is UNVERIFIED, not clean.`
			: `Replay: ${missingCount} node(s) missing, ${blast.size} more tainted through them, ${changed} changed, ${present} still standing — the plan does NOT replay as drawn.`;
	return {
		nodes,
		present,
		changed,
		missing: missingCount,
		unprobed,
		blastRadius: [...blast].sort(),
		replayableAsDrawn,
		...(freshGraph ? { graphDiff: diffGraphs(graph, freshGraph) } : {}),
		summary,
	};
}
