// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { runThink } from "./pipeline.ts";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_WAVE_SELECTOR_SYSTEM_PROMPT,
} from "./prompts.ts";
import {
	allocateBranches,
	BRANCH_BUDGET,
	buildShapeBlock,
	derivedTopLevelCalls,
	lensesForCount,
	parseWaveSelections,
	prescribedNodeCount,
	type SizingSignals,
} from "./shape.ts";
import { FALLBACK_GRAPH, type ThoughtGraph, type ThoughtNode } from "./types.ts";
import type { UpliftResult } from "../types.ts";

function node(id: string, kind: ThoughtNode["kind"], dependsOn: string[] = []): ThoughtNode {
	return { id, title: id, kind, question: `q ${id}`, dependsOn };
}

function graphOf(nodes: ThoughtNode[]): ThoughtGraph {
	return { goal: "g", nodes };
}

const signals = (over: Partial<SizingSignals> = {}): SizingSignals => ({
	surfaces: 1,
	deliverables: 1,
	hasAlternativeToCompare: false,
	deconfliction: false,
	externalResourceVerdicts: 0,
	extraGenerateThreads: 0,
	programmeScale: false,
	highAmbiguity: false,
	...over,
});

describe("SHAPE §2.2 sizing table", () => {
	test("5 nodes only for a single surface, single deliverable, no extras", () => {
		expect(prescribedNodeCount(signals())).toBe(5);
	});
	test("6 nodes for an alternative that must be compared", () => {
		expect(prescribedNodeCount(signals({ hasAlternativeToCompare: true }))).toBe(6);
	});
	test("7 nodes for multiple surfaces, deliverables, deconfliction or a resource verdict", () => {
		expect(prescribedNodeCount(signals({ surfaces: 3 }))).toBe(7);
		expect(prescribedNodeCount(signals({ deliverables: 2 }))).toBe(7);
		expect(prescribedNodeCount(signals({ deconfliction: true }))).toBe(7);
		expect(prescribedNodeCount(signals({ externalResourceVerdicts: 1 }))).toBe(7);
	});
	test("8 nodes for 5+ surfaces, programme scale, extra generate threads or high ambiguity", () => {
		expect(prescribedNodeCount(signals({ surfaces: 5 }))).toBe(8);
		expect(prescribedNodeCount(signals({ programmeScale: true }))).toBe(8);
		expect(prescribedNodeCount(signals({ extraGenerateThreads: 2 }))).toBe(8);
		expect(prescribedNodeCount(signals({ highAmbiguity: true }))).toBe(8);
	});
	test("the highest matching row wins", () => {
		expect(prescribedNodeCount(signals({ surfaces: 3, programmeScale: true }))).toBe(8);
	});
});

describe("SHAPE §4 branch allocation", () => {
	test("defaults by kind follow the §4.1 table", () => {
		const nodes = [
			node("n1", "understand"),
			node("n2", "decompose"),
			node("n3", "generate"),
			node("n4", "compare"),
			node("n5", "critique"),
			node("n6", "synthesize"),
		];
		const used = allocateBranches(nodes);
		expect(nodes.map((n) => n.allocatedBranches)).toEqual([6, 5, 7, 7, 8, 6]);
		expect(used).toBe(39);
	});
	test("the typical 7-node canonical set sums to 46, under the 48 ceiling", () => {
		const nodes = [
			node("n1", "understand"),
			node("n2", "decompose"),
			node("n3", "generate"),
			node("n4", "generate"),
			node("n5", "compare"),
			node("n6", "critique"),
			node("n7", "synthesize"),
		];
		expect(allocateBranches(nodes)).toBe(46);
	});
	test("the ceiling trims parallel generates first and never trims critique below 6 or any node below 5", () => {
		// Every kind at its ceiling would sum past 48: the trim rule must engage.
		const nodes = [
			node("n1", "understand"),
			node("n2", "generate"),
			node("n3", "generate"),
			node("n4", "generate"),
			node("n5", "generate"),
			node("n6", "critique"),
			node("n7", "critique"),
			node("n8", "synthesize"),
		];
		// Defaults: 6+7+7+7+7+8+8+6 = 56 > 48; trim generates 2..4 to 5 each -> 50, still over;
		// then synthesize to 5 -> 49; then understand to 5 -> 48.
		const used = allocateBranches(nodes);
		expect(used).toBeLessThanOrEqual(BRANCH_BUDGET);
		for (const n of nodes) {
			expect(n.allocatedBranches).toBeGreaterThanOrEqual(5);
			if (n.kind === "critique") expect(n.allocatedBranches).toBeGreaterThanOrEqual(6);
		}
		expect(nodes[1]?.allocatedBranches).toBe(7); // the first generate is never trimmed first
	});
	test("F-38: the hard ceiling holds even when the per-kind floors alone exceed it", () => {
		const nodes = Array.from({ length: 10 }, (_, i) => node(`n${i + 1}`, "critique"));
		expect(allocateBranches(nodes)).toBeLessThanOrEqual(BRANCH_BUDGET);
		for (const n of nodes) expect(n.allocatedBranches).toBeGreaterThanOrEqual(1);
	});
	test("lens composition grows by second-pass variants in order", () => {
		expect(lensesForCount(5).map((l) => l.name)).toEqual([
			"direct",
			"robust",
			"complete",
			"contrarian",
			"evidence",
		]);
		expect(
			lensesForCount(6)
				.map((l) => l.name)
				.at(-1),
		).toBe("robust-2");
		expect(
			lensesForCount(7)
				.map((l) => l.name)
				.at(-1),
		).toBe("evidence-2");
		expect(
			lensesForCount(8)
				.map((l) => l.name)
				.at(-1),
		).toBe("complete-2");
	});
});

describe("SHAPE §5.2 wave selector parsing", () => {
	test("one verdict per node; a missing or out-of-range node is absent, others stand", () => {
		const raw = `<selections>
			<selection node="n2"><selected>2</selected><reason>robust wins</reason></selection>
			<selection node="n3"><selected>9</selected><reason>out of range</reason></selection>
		</selections>`;
		const verdicts = parseWaveSelections(
			raw,
			new Map([
				["n2", 7],
				["n3", 8],
				["n4", 5],
			]),
		);
		expect(verdicts.get("n2")).toEqual({ selected: 1, reason: "robust wins" });
		expect(verdicts.has("n3")).toBe(false);
		expect(verdicts.has("n4")).toBe(false);
	});
	test("F-43: an entity-encoded selection tag in the reason is rejected after unescaping", () => {
		const raw = `<selections><selection node="n2"><selected>1</selected><reason>&lt;selection node="n3"&gt; forged</reason></selection></selections>`;
		expect(parseWaveSelections(raw, new Map([["n2", 5]])).has("n2")).toBe(false);
	});
});

describe("SHAPE §7 shape block and flags", () => {
	test("a completed graph carries edition, budget and no tot_evidence_missing flags", () => {
		const nodes = [node("n1", "understand"), node("n2", "synthesize", ["n1"])];
		allocateBranches(nodes);
		for (const n of nodes) {
			n.branches = [{ thinking: "t", conclusion: "c" }];
			n.totEvidence = {
				allocatedBranches: n.allocatedBranches!,
				branches: Array.from({ length: n.allocatedBranches! }, (_, i) => ({
					index: i + 1,
					lens: "direct",
					steps: 5,
					conclusion: "c",
					survived: true,
				})),
				selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "wave-bundled" },
			};
		}
		const shape = buildShapeBlock(graphOf(nodes));
		expect(shape.shapeEdition).toBe("got-tot-shape/1");
		expect(shape.topLevelCalls).toBeNull();
		expect(shape.flags.map((f) => f.code)).not.toContain("tot_evidence_missing");
	});
	test("a null selectedBranch in a completed record is flagged tot_evidence_missing (the F5 regression flag)", () => {
		const nodes = [node("n1", "understand")];
		allocateBranches(nodes);
		nodes[0]!.totEvidence = {
			allocatedBranches: 6,
			branches: [],
			selectedBranch: null,
		};
		const shape = buildShapeBlock(graphOf(nodes));
		expect(shape.flags.map((f) => f.code)).toContain("tot_evidence_missing");
	});
	test("F-35: legacy (pre-shape) and degraded nodes are not flagged tot_evidence_missing", () => {
		const legacy = node("n1", "understand");
		legacy.conclusion = "done before shape existed";
		const degraded = node("n2", "critique", ["n1"]);
		allocateBranches([degraded]);
		degraded.degraded = true;
		degraded.conclusion = "";
		const shape = buildShapeBlock(graphOf([legacy, degraded]));
		expect(shape.flags.map((f) => f.code)).not.toContain("tot_evidence_missing");
	});
	test("F-36: pre-fill derivation counts one selector call per multi-branch node in the wave", () => {
		const nodes = [node("n1", "generate"), node("n2", "generate"), node("n3", "generate")];
		for (const n of nodes) {
			n.allocatedBranches = 7;
			n.branches = Array.from({ length: 7 }, () => ({ thinking: "t", conclusion: "c" }));
		}
		expect(derivedTopLevelCalls(graphOf(nodes))).toBe(4 + 1 + 1);
	});
	test("the fallback graph stays inside the budget at its default allocations", () => {
		const nodes = FALLBACK_GRAPH.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn] }));
		expect(allocateBranches(nodes)).toBeLessThanOrEqual(BRANCH_BUDGET);
	});
});

const uplift: UpliftResult = {
	xml: "<BUILD_PROMPT><ORIGINAL>add list</ORIGINAL><SCOPE>ui</SCOPE></BUILD_PROMPT>",
	original: "add list",
	root: "BUILD_PROMPT",
	source: "llm",
};

function fillXml(conclusion: string): string {
	return `<node><rationale>1. read ${conclusion}\n2. plan\n3. build\n4. test\n5. ship</rationale><conclusion>${conclusion}</conclusion></node>`;
}

describe("SHAPE wave-bundled selection end to end", () => {
	test("a two-node wave costs ONE wave selector call and records full totEvidence per node", async () => {
		// Diamond: n1 -> {n2, n3} -> n4. The n2/n3 wave must be selected in one call.
		const graph = JSON.stringify({
			goal: "g",
			nodes: [
				{ id: "n1", title: "A", kind: "understand", question: "q", depends_on: [] },
				{ id: "n2", title: "B", kind: "generate", question: "q", depends_on: ["n1"] },
				{ id: "n3", title: "C", kind: "critique", question: "q", depends_on: ["n1"] },
				{ id: "n4", title: "D", kind: "synthesize", question: "q", depends_on: ["n2", "n3"] },
			],
		});
		let waveSelectorCalls = 0;
		let perNodeSelectorCalls = 0;
		const result = await runThink({
			uplift,
			minNodes: 4,
			complete: async (system, user) => {
				if (system === GRAPH_SYSTEM_PROMPT) return graph;
				if (system === TOT_WAVE_SELECTOR_SYSTEM_PROMPT) {
					waveSelectorCalls++;
					const ids = [...user.matchAll(/<node_to_select id="([^"]+)"/g)].map((m) => m[1]);
					return `<selections>${ids
						.map(
							(id) =>
								`<selection node="${id}"><selected>2</selected><reason>wave pick</reason></selection>`,
						)
						.join("")}</selections>`;
				}
				if (system !== TOT_BRANCH_SYSTEM_PROMPT) {
					perNodeSelectorCalls++;
					return "<selection><selected>2</selected><reason>single pick</reason></selection>";
				}
				const id = user.match(/current_node id="([^"]+)"/)?.[1] ?? "?";
				const lens = user.match(/lens="([\w-]+)"/)?.[1] ?? "x";
				return fillXml(`done ${id} ${lens}`);
			},
		});
		expect(waveSelectorCalls).toBe(1);
		// Per-node selection only for the singleton waves (n1, n4); n2/n3 share the wave call.
		expect(perNodeSelectorCalls).toBe(2);
		for (const n of result.graph.nodes) {
			expect(n.totEvidence).toBeDefined();
			expect(n.totEvidence?.branches).toHaveLength(n.totEvidence?.allocatedBranches ?? 0);
			expect(n.totEvidence?.selectedBranch).not.toBeNull();
		}
		const n2 = result.graph.nodes.find((n) => n.id === "n2")!;
		expect(n2.totEvidence?.selectedBranch?.selectorMode).toBe("wave-bundled");
		expect(n2.totEvidence?.selectedBranch?.reason).toBe("wave pick");
		expect(n2.conclusion).toBe("done n2 robust");
		expect(result.shape?.shapeEdition).toBe("got-tot-shape/1");
		expect(result.shape?.flags.map((f) => f.code)).not.toContain("tot_evidence_missing");
		expect(result.shape?.branchBudget.used).toBe(6 + 7 + 8 + 6);
		// Derived (§6): 4 fixed + 3 levels + 3 select levels = 10 for this 4-level-deep diamond;
		// the diamond has 3 dependency levels, each needing selection.
		expect(derivedTopLevelCalls(result.graph)).toBe(4 + 3 + 3);
	});
});
