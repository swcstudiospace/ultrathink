// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Core work-order emission (Ultrathink 40 feature 31). Pure: no
 * I/O, deterministic.
 *
 * A planned graph emits Core work orders per wave automatically —
 * plan to dispatch with no re-typing. Nodes are partitioned into
 * waves by dependency depth; each wave becomes one work order
 * carrying its nodes, the entry criteria (every dependency that
 * must land in an earlier wave), and the acceptance questions the
 * wave's nodes were asking. Emission is the feature: the orders
 * are data in Core's dispatch shape family (a work order names
 * its scope, its units and its done-when); handing them to Core's
 * runner is the Core lane's act, and an emitted order is never
 * described as a dispatched one.
 */
import type { ThoughtGraph } from "./types.ts";

export interface WorkOrderUnit {
	nodeId: string;
	title: string;
	kind: string;
	question: string;
}

export interface WorkOrder {
	/** 1-based wave number. */
	wave: number;
	title: string;
	units: WorkOrderUnit[];
	/** Node ids in earlier waves this wave cannot start without. */
	entryCriteria: string[];
	/** The questions this wave's nodes must answer for the wave to be done. */
	acceptance: string[];
}

/** Partition a graph into per-wave Core work orders. */
export function emitWorkOrders(graph: ThoughtGraph): WorkOrder[] {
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
	const byWave = new Map<number, WorkOrderUnit[]>();
	for (const node of graph.nodes) {
		const wave = depthOf(node.id);
		const units = byWave.get(wave) ?? [];
		units.push({ nodeId: node.id, title: node.title, kind: node.kind, question: node.question });
		byWave.set(wave, units);
	}
	return [...byWave.entries()]
		.sort(([a], [b]) => a - b)
		.map(([wave, units]) => {
			const unitIds = new Set(units.map((u) => u.nodeId));
			const entryCriteria = new Set<string>();
			for (const unit of units) {
				for (const dep of byId.get(unit.nodeId)?.dependsOn ?? []) {
					// Only deps that EXIST in the graph can be entry
					// criteria — a dangling id is not a thing a wave
					// can wait for.
					if (!unitIds.has(dep) && byId.has(dep)) entryCriteria.add(dep);
				}
			}
			return {
				wave: wave + 1,
				title: `Wave ${wave + 1} — ${units.length} unit(s) of: ${graph.goal}`,
				units,
				entryCriteria: [...entryCriteria].sort(),
				acceptance: units.map((u) => u.question),
			};
		});
}
