// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Realm-aware planning (Ultrathink 40 feature 32). Pure: no I/O,
 * deterministic — a graph transform.
 *
 * The planner knows each workspace's binding state and sequences
 * the pre-flight INTO the plan itself: for every repo a plan
 * touches, a binding gate node is inserted ahead of that repo's
 * entry nodes (every node with no same-repo dependency), and each
 * of them depends on it. The gate
 * node's question is the pre-flight, stated in the plan where
 * everyone can see it — not a step someone remembers later.
 *
 * Binding states change the gate's wording, never its presence:
 * a PASS workspace's gate is a verification; a FAIL workspace's
 * gate is a blocker the plan names; an OFF workspace (owner
 * suspension) gets a gate that records the suspension as the
 * plan's own fact; an UNKNOWN state gets a gate that says the
 * state must be established. The live binding reads themselves
 * are the Realm surface's; this module consumes the states it is
 * given.
 */
import type { ThoughtGraph, ThoughtNode } from "./types.ts";

export type BindingState = "pass" | "fail" | "off" | "unknown";

const GATE_QUESTION: Record<BindingState, (repo: string) => string> = {
	pass: (repo) =>
		`Re-verify the Realm binding for ${repo} (a PASS never carries forward) and file the receipt before coding starts.`,
	fail: (repo) =>
		`BLOCKED AT THE GATE: the Realm binding for ${repo} is FAIL — no coding in this workspace until a fresh PASS files.`,
	off: (repo) =>
		`Realm is OFF by owner ruling: work in ${repo} proceeds in the project checkout under the reconcile law; this gate records the suspension in the plan.`,
	unknown: (repo) =>
		`Establish the Realm binding state for ${repo} (provision, probe, file the receipt) before coding starts.`,
};

/**
 * Insert binding gate nodes into a plan. `nodeRepos` maps node id
 * -> repo for the nodes that touch a workspace; `bindings` maps
 * repo -> its current state. Nodes with no repo are untouched.
 * Returns the transformed graph (the input is not mutated).
 */
export function sequencePreflight(
	graph: ThoughtGraph,
	nodeRepos: ReadonlyMap<string, string>,
	bindings: ReadonlyMap<string, BindingState>,
): ThoughtGraph {
	const reposInPlan = [...new Set([...nodeRepos.values()])].sort();
	if (reposInPlan.length === 0) return graph;
	const gateIdByRepo = new Map<string, string>();
	const gateNodes: ThoughtNode[] = [];
	const existingIds = new Set(graph.nodes.map((n) => n.id));
	for (const repo of reposInPlan) {
		// The gate id must not collide with a plan node's own id:
		// downstream maps keyed by id resolve duplicates last-wins,
		// which would let a plan node impersonate (or be replaced
		// by) the gate. Suffix until unique.
		let gateId = `preflight:${repo}`;
		for (let suffix = 2; existingIds.has(gateId); suffix++) {
			gateId = `preflight:${repo}#${suffix}`;
		}
		existingIds.add(gateId);
		gateIdByRepo.set(repo, gateId);
		const state = bindings.get(repo) ?? "unknown";
		gateNodes.push({
			id: gateId,
			title: `Realm binding gate — ${repo}`,
			kind: "understand",
			question: GATE_QUESTION[state](repo),
			dependsOn: [],
		});
	}
	// A repo's ENTRY nodes: nodes of that repo that do not depend
	// on another node of the same repo. EVERY entry node takes the
	// gate — gating only the first node in graph order would let a
	// second root of the same repo start ungated.
	const repoOf = (id: string) => nodeRepos.get(id);
	const nodes: ThoughtNode[] = graph.nodes.map((node) => {
		const repo = repoOf(node.id);
		if (!repo) return node;
		const isEntry = !node.dependsOn.some((dep) => repoOf(dep) === repo);
		if (!isEntry) return node;
		const gateId = gateIdByRepo.get(repo) as string;
		return { ...node, dependsOn: [...node.dependsOn, gateId] };
	});
	return { ...graph, nodes: [...gateNodes, ...nodes] };
}
