// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { type CompileGraphInput, compileGraph, type DurationEstimates } from "./compile.ts";
import type { ThoughtGraph, ThoughtNode } from "./types.ts";

/** A node with `steps` numbered rationale steps (line markers split deterministically). */
function node(id: string, dependsOn: string[], steps: number): ThoughtNode {
	const thinking = Array.from({ length: steps }, (_, i) => `${i + 1}. step ${id} ${i + 1}`).join(
		"\n",
	);
	return { id, title: `T ${id}`, kind: "generate", question: `q ${id}`, dependsOn, thinking };
}

function graph(nodes: ThoughtNode[]): ThoughtGraph {
	return { goal: "g", nodes };
}

describe("compileGraph trivial-node merging", () => {
	test("folds a single-step node into its single dependent, preserving all steps", () => {
		const input = graph([
			node("a", [], 1), // trivial: one step
			node("b", ["a"], 2),
		]);
		const out = compileGraph({ graph: input });
		expect(out.mergedNodes.map((n) => n.id)).toEqual(["b"]);
		const merged = out.mergedNodes[0]!;
		expect(merged.steps).toEqual(["step a 1", "step b 1", "step b 2"]);
		expect(merged.mergedFrom).toEqual(["a"]);
		expect(merged.dependsOn).toEqual([]);
		expect(out.annotations).toContainEqual({ type: "folded", nodeId: "a", into: "b" });
	});

	test("does not fold a trivial node with several dependents (no single parent)", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 1), node("b", ["a"], 2), node("c", ["a"], 2)]),
		});
		expect(out.mergedNodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
		expect(out.annotations).not.toContainEqual({ type: "folded", nodeId: "a", into: "b" });
	});

	test("does not mutate the input graph", () => {
		const input = graph([node("a", [], 1), node("b", ["a"], 2)]);
		const before = JSON.stringify(input);
		compileGraph({ graph: input });
		expect(JSON.stringify(input)).toBe(before);
	});
});

describe("compileGraph waves", () => {
	test("levels a diamond into the widest legal waves", () => {
		const out = compileGraph({
			graph: graph([
				node("a", [], 2),
				node("b", ["a"], 2),
				node("c", ["a"], 2),
				node("d", ["b", "c"], 2),
			]),
		});
		expect(out.waves.map((w) => w.ids)).toEqual([["a"], ["b", "c"], ["d"]]);
		expect(out.waves.map((w) => w.parallel)).toEqual([false, true, false]);
	});
});

describe("compileGraph critical path", () => {
	test("picks the slow chain over the fast one and sums its hours", () => {
		const durations: DurationEstimates = { a: 4, b: 1, c: 3, d: 2 };
		const out = compileGraph({
			graph: graph([
				node("a", [], 2),
				node("b", ["a"], 2),
				node("c", ["a"], 2),
				node("d", ["c"], 2),
			]),
			durations,
		});
		// a->b = 5h; a->c->d = 9h.
		expect(out.criticalPath).toEqual(["a", "c", "d"]);
		expect(out.makespan).toBe(9);
		expect(out.criticalPathDetails).toEqual([
			{ id: "a", hours: 4, source: "estimate" },
			{ id: "c", hours: 3, source: "estimate" },
			{ id: "d", hours: 2, source: "estimate" },
		]);
	});

	test("labels unestimated nodes 'default' and folds their default hours in", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", ["a"], 2)]),
			durations: { a: 2 },
			defaultDurationHours: 5,
		});
		expect(out.criticalPath).toEqual(["a", "b"]);
		expect(out.makespan).toBe(7);
		expect(out.durationProvenance).toEqual({ a: "estimate", b: "default" });
		expect(out.criticalPathDetails[1]).toEqual({ id: "b", hours: 5, source: "default" });
	});

	test("a folded node's hours join its parent's duration on the path", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 1), node("b", ["a"], 2)]),
			durations: { a: 3, b: 4 },
		});
		expect(out.criticalPath).toEqual(["b"]);
		expect(out.makespan).toBe(7);
		expect(out.durationProvenance).toEqual({ b: "estimate" });
	});
});

describe("compileGraph annotations", () => {
	test("annotates cycles without hanging and still returns a finite makespan", () => {
		const out = compileGraph({
			graph: graph([node("a", ["b"], 2), node("b", ["a"], 2)]),
			durations: { a: 1, b: 2 },
		});
		expect(out.annotations).toContainEqual({ type: "cycle", nodes: ["a", "b"] });
		expect(Number.isFinite(out.makespan)).toBe(true);
	});

	test("annotates loop-back rework edges and excludes them from waves", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", ["a"], 2)]),
			loopBackEdges: [{ from: "b", to: "a" }],
		});
		expect(out.annotations).toContainEqual({ type: "loopBack", from: "b", to: "a" });
		expect(out.annotations).not.toContainEqual({ type: "cycle", nodes: expect.anything() });
		expect(out.waves.map((w) => w.ids)).toEqual([["a"], ["b"]]);
	});

	test("rejects a negative duration estimate", () => {
		const input: CompileGraphInput = { graph: graph([node("a", [], 2)]), durations: { a: -1 } };
		expect(() => compileGraph(input)).toThrow(TypeError);
	});
});

describe("compileGraph typed edges", () => {
	test("a blocks edge forces separate waves with a wave-conflict annotation, never a silent violation", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", [], 2), node("c", [], 2)]),
			typedEdges: [{ type: "blocks", from: "a", to: "b" }],
		});
		expect(out.waves.map((w) => w.ids)).toEqual([["a", "c"], ["b"]]);
		expect(out.annotations).toContainEqual({
			type: "wave-conflict",
			from: "a",
			to: "b",
			detail: expect.any(String),
		});
	});

	test("a blocks edge already satisfied by the waves adds no annotation", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", ["a"], 2)]),
			typedEdges: [{ type: "blocks", from: "a", to: "b" }],
		});
		expect(out.waves.map((w) => w.ids)).toEqual([["a"], ["b"]]);
		expect(out.annotations.filter((a) => a.type === "wave-conflict")).toEqual([]);
	});

	test("verified edges flow through on the compiled graph for the evidence consumer", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", ["a"], 2)]),
			typedEdges: [
				{ type: "validates", from: "b", to: "a" },
				{ type: "cites", from: "a", to: "ghost" },
			],
		});
		expect(out.verifiedEdges).toEqual([
			{ type: "validates", from: "b", to: "a", verified: true },
			{ type: "cites", from: "a", to: "ghost", verified: false },
		]);
	});

	test("a typed depends-on cycle annotates its nodes", () => {
		const out = compileGraph({
			graph: graph([node("a", [], 2), node("b", [], 2)]),
			typedEdges: [
				{ type: "depends-on", from: "a", to: "b" },
				{ type: "depends-on", from: "b", to: "a" },
			],
		});
		expect(out.annotations).toContainEqual({ type: "cycle", nodes: ["a", "b"] });
		expect(out.verifiedEdges.map((e) => e.verified)).toEqual([false, false]);
	});

	test("a malformed typed edge refuses (INVALID_EDGE), never compiles", () => {
		const input = {
			graph: graph([node("a", [], 2)]),
			typedEdges: [{ type: "flows-into", from: "a", to: "a" } as never],
		};
		expect(() => compileGraph(input)).toThrow(TypeError);
	});

	test("omitting typedEdges compiles exactly as before with no verified edges", () => {
		const out = compileGraph({ graph: graph([node("a", [], 2), node("b", [], 2)]) });
		expect(out.waves.map((w) => w.ids)).toEqual([["a", "b"]]);
		expect(out.verifiedEdges).toEqual([]);
	});
});
