// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { type CompileGraphInput, compileGraph, type DurationEstimates } from "./compile.ts";
import type { GraphHistoryRecord } from "./history.ts";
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

describe("compileGraph with history (UT-2)", () => {
	function knode(id: string, kind: ThoughtNode["kind"], dependsOn: string[]): ThoughtNode {
		return {
			id,
			title: `T ${id}`,
			kind,
			question: `q ${id}`,
			dependsOn,
			thinking: "1. first step\n2. second step",
		};
	}

	/** A small production-shaped corpus: two shipped graphs sharing the fixture's wave signature. */
	const corpus: GraphHistoryRecord[] = [
		{
			graphId: "g-alpha",
			repo: "swc/alpha",
			outcome: "shipped",
			waves: [["u1"], ["g1", "g2"], ["s1"]],
			nodeKinds: { u1: "understand", g1: "generate", g2: "generate", s1: "synthesize" },
			durationsHours: { u1: 0.5, g1: 2, g2: 3, s1: 1 },
		},
		{
			graphId: "g-beta",
			repo: "swc/beta",
			outcome: "shipped",
			waves: [["u1"], ["g1", "g2"], ["s1"]],
			nodeKinds: { u1: "understand", g1: "generate", g2: "generate", s1: "synthesize" },
			durationsHours: { u1: 1.5, g1: 4, g2: 2, s1: 2 },
		},
		{
			graphId: "g-gamma",
			repo: "swc/alpha",
			outcome: "shipped",
			waves: [["u1"], ["g1"], ["c1"], ["s1"]],
			nodeKinds: { u1: "understand", g1: "generate", c1: "critique", s1: "synthesize" },
			durationsHours: { u1: 1, g1: 2.5, c1: 1, s1: 1.5 },
		},
	];

	const fixture = () =>
		graph([
			knode("u", "understand", []),
			knode("x", "generate", ["u"]),
			knode("y", "generate", ["u"]),
			knode("z", "synthesize", ["x", "y"]),
		]);

	test("the compiled graph cites the template graphs its wave structure learned from", () => {
		const out = compileGraph({ graph: fixture(), history: corpus });
		expect(out.waves.map((w) => w.ids)).toEqual([["u"], ["x", "y"], ["z"]]);
		expect(out.templateCitations).toEqual(["g-alpha", "g-beta"]);
		expect(out.annotations).toContainEqual({
			type: "template",
			graphIds: ["g-alpha", "g-beta"],
			signature: "1,2,1",
			distance: 0,
		});
	});

	test("the critical path is estimated from loop-clock distributions, not point estimates", () => {
		const out = compileGraph({ graph: fixture(), history: corpus });
		// Path u -> x -> z at default hours. Distributions over shipped graphs: understand
		// [0.5, 1, 1.5] p50 1 / p90 1.5; generate [2, 2, 2.5, 3, 4] p50 2.5 / p90 4;
		// synthesize [1, 1.5, 2] p50 1.5 / p90 2.
		expect(out.criticalPath).toEqual(["u", "x", "z"]);
		expect(out.criticalPathEstimate).toEqual({
			p50Hours: 5,
			p90Hours: 7.5,
			samples: 3,
			details: [
				{ id: "u", source: "history", p50: 1, p90: 1.5, samples: 3 },
				{ id: "x", source: "history", p50: 2.5, p90: 4, samples: 5 },
				{ id: "z", source: "history", p50: 1.5, p90: 2, samples: 3 },
			],
		});
		// The point-estimate path is untouched: makespan still sums the default hours.
		expect(out.makespan).toBe(3);
	});

	test("a caller estimate beats the distribution for its node", () => {
		const out = compileGraph({ graph: fixture(), durations: { x: 10 }, history: corpus });
		expect(out.criticalPathEstimate?.details).toContainEqual({
			id: "x",
			source: "estimate",
			p50: 10,
			p90: 10,
			samples: 0,
		});
		expect(out.criticalPathEstimate?.p50Hours).toBe(12.5);
	});

	test("a kind under the sample bar falls back to the default, named as such", () => {
		const out = compileGraph({
			graph: graph([
				knode("u", "understand", []),
				knode("c", "critique", ["u"]),
				knode("z", "synthesize", ["c"]),
			]),
			history: corpus,
		});
		// critique has one shipped observation (g-gamma's c1): under MIN_DISTRIBUTION_SAMPLES.
		expect(out.criticalPathEstimate?.details).toContainEqual({
			id: "c",
			source: "default",
			p50: 1,
			p90: 1,
			samples: 0,
		});
	});

	test("a structure nothing matches cites no template", () => {
		const out = compileGraph({
			graph: graph([knode("a", "generate", []), knode("b", "generate", ["a"])]),
			history: corpus,
		});
		expect(out.templateCitations).toEqual([]);
		expect(out.annotations.some((a) => a.type === "template")).toBe(false);
	});

	test("history-free compiles carry no citation or estimate fields", () => {
		const out = compileGraph({ graph: fixture() });
		expect("templateCitations" in out).toBe(false);
		expect("criticalPathEstimate" in out).toBe(false);
	});
});

describe("wave compression equivalence properties (SPE-45164)", () => {
	/** Deterministic generator: a small LCG so the property cases are stable across runs. */
	function lcg(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state * 1_664_525 + 1_013_904_223) >>> 0;
			return state / 2 ** 32;
		};
	}

	function randomDag(seed: number): ThoughtNode[] {
		const rand = lcg(seed);
		const count = 5 + Math.floor(rand() * 8);
		const nodes: ThoughtNode[] = [];
		for (let i = 0; i < count; i++) {
			const dependsOn: string[] = [];
			for (let j = 0; j < i; j++) if (rand() < 0.3) dependsOn.push(`n${j}`);
			nodes.push({
				id: `n${i}`,
				title: `T n${i}`,
				kind: "generate",
				question: `q n${i}`,
				dependsOn,
				thinking: "1. first step\n2. second step",
			});
		}
		return nodes;
	}

	function waveIndex(out: ReturnType<typeof compileGraph>): Map<string, number> {
		const index = new Map<string, number>();
		out.waves.forEach((wave, i) => {
			for (const id of wave.ids) index.set(id, i + 1);
		});
		return index;
	}

	test("waves are legal and widest: every node sits in the earliest wave its dependencies allow", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const nodes = randomDag(seed);
			const out = compileGraph({ graph: graph(nodes) });
			const index = waveIndex(out);
			for (const node of nodes) {
				const wave = index.get(node.id)!;
				if (node.dependsOn.length === 0) expect(wave).toBe(1);
				for (const dep of node.dependsOn) expect(index.get(dep)!).toBeLessThan(wave);
				const earliest = 1 + Math.max(0, ...node.dependsOn.map((dep) => index.get(dep)!));
				expect(wave).toBe(earliest);
			}
		}
	});

	test("waves are invariant under input node permutation", () => {
		for (let seed = 1; seed <= 20; seed++) {
			const nodes = randomDag(seed);
			const rand = lcg(seed * 7919);
			const shuffled = [...nodes];
			for (let i = shuffled.length - 1; i > 0; i--) {
				const j = Math.floor(rand() * (i + 1));
				[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
			}
			const a = compileGraph({ graph: graph(nodes) });
			const b = compileGraph({ graph: graph(shuffled) });
			expect(b.waves.map((w) => [...w.ids].sort())).toEqual(a.waves.map((w) => [...w.ids].sort()));
		}
	});
});

describe("history never re-levells (UT-2 scope decision)", () => {
	test("a compile with history produces the same waves as the same compile without it", () => {
		let state = 99 >>> 0;
		const rand = () => {
			state = (state * 1_664_525 + 1_013_904_223) >>> 0;
			return state / 2 ** 32;
		};
		for (let seed = 1; seed <= 20; seed++) {
			const count = 5 + Math.floor(rand() * 8);
			const nodes: ThoughtNode[] = [];
			for (let i = 0; i < count; i++) {
				const dependsOn: string[] = [];
				for (let j = 0; j < i; j++) if (rand() < 0.3) dependsOn.push(`n${j}`);
				nodes.push({
					id: `n${i}`,
					title: `T n${i}`,
					kind: "generate",
					question: `q n${i}`,
					dependsOn,
					thinking: "1. first step\n2. second step",
				});
			}
			const plain = compileGraph({ graph: graph(nodes) });
			const withHistory = compileGraph({
				graph: graph(nodes),
				history: [
					{
						graphId: "g-prior",
						repo: "swc/prior",
						outcome: "shipped",
						waves: [["n0"], ["n1"]],
						nodeKinds: { n0: "generate", n1: "generate" },
						durationsHours: { n0: 1, n1: 2 },
					},
				],
			});
			expect(withHistory.waves).toEqual(plain.waves);
			expect(withHistory.criticalPath).toEqual(plain.criticalPath);
		}
	});
});
