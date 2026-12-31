// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm-native dispatch compilation (Ultrathink 40 feature 30).
 * Pure: no I/O, deterministic.
 *
 * A finished plan compiles directly into a Swarm task graph: one
 * task per plan node, the plan's dependency edges carried over,
 * and PROOF REQUIREMENTS attached per node — what evidence the
 * task must produce for its completion to be believed, derived
 * from the node's kind. Compilation is this module's whole job:
 * dispatching the graph into the live Swarm is the swarm lane's
 * surface (the wire contract in contract.ts governs that hop);
 * nothing here pretends a compiled graph is a dispatched one.
 */
import type { NodeKind, ThoughtGraph } from "../think/types.ts";

export interface SwarmTask {
	id: string;
	title: string;
	kind: NodeKind;
	dependsOn: string[];
	/** The evidence this task must produce; completion without it is a claim, not a landing. */
	proofRequirements: string[];
	/** Dependency depth (0 = no dependencies): the wave this task can start in. */
	wave: number;
}

export interface SwarmTaskGraph {
	goal: string;
	tasks: SwarmTask[];
	waves: number;
}

const PROOF_BY_KIND: Record<NodeKind, string[]> = {
	understand: ["sources cited for every load-bearing fact"],
	decompose: ["the decomposition recorded with its rationale"],
	generate: ["the artefact produced, at a named path or reference"],
	compare: ["the compared options and the basis of the comparison"],
	critique: ["findings recorded, each with its disposition"],
	aggregate: ["every input cited in the aggregate"],
	refine: ["the before/after of the refined artefact"],
	synthesize: ["the conclusion, with its inputs cited"],
};

/** Compile a finished plan into a Swarm task graph with per-node proof requirements. */
export function compilePlanToSwarm(graph: ThoughtGraph): SwarmTaskGraph {
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));
	const depth = new Map<string, number>();
	const state = new Map<string, "visiting" | "done">();
	const stack: string[] = [];
	const depthOf = (id: string): number => {
		if (depth.has(id)) return depth.get(id) as number;
		if (state.get(id) === "visiting") {
			const cycle = [...stack.slice(stack.indexOf(id)), id].join(" -> ");
			throw new Error(`plan graph contains a dependency cycle: ${cycle}`);
		}
		state.set(id, "visiting");
		stack.push(id);
		// Unknown dependency ids are skipped (the graph's own nodes
		// are the universe; a pruned node's id in a dependsOn list
		// must not crash a compile of a historical plan).
		const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
		const value = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((d) => depthOf(d)));
		stack.pop();
		state.set(id, "done");
		depth.set(id, value);
		return value;
	};
	const tasks: SwarmTask[] = graph.nodes.map((node) => ({
		id: node.id,
		title: node.title,
		kind: node.kind,
		// Filtered to the graph's own tasks, exactly as the depth
		// walk treats them: a compiled graph whose edges point at
		// tasks that do not exist is not a graph, it is a rumour.
		dependsOn: node.dependsOn.filter((dep) => byId.has(dep)),
		proofRequirements: [...PROOF_BY_KIND[node.kind]],
		wave: depthOf(node.id),
	}));
	return {
		goal: graph.goal,
		tasks,
		waves: tasks.length === 0 ? 0 : Math.max(...tasks.map((t) => t.wave)) + 1,
	};
}
