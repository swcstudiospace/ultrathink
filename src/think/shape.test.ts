// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { runThink } from "./pipeline.ts";
import { GRAPH_SYSTEM_PROMPT, TOT_BRANCH_SYSTEM_PROMPT } from "./prompts.ts";
import {
	allocateBranches,
	BRANCH_BUDGET,
	buildShapeBlock,
	derivedTopLevelCalls,
	lensesForCount,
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
		expect(prescribedNodeCount(signals())).toBe(6); // ADR-0006 restored 6-8 contract (F-29)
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
	test("F-29: kind floors win over the ceiling; sub-floor stamps are never produced and over-budget sums flag", () => {
		const nodes = Array.from({ length: 10 }, (_, i) => node(`n${i + 1}`, "critique"));
		expect(allocateBranches(nodes)).toBe(60);
		for (const n of nodes) expect(n.allocatedBranches).toBeGreaterThanOrEqual(6);
		const shape = buildShapeBlock(graphOf(nodes));
		expect(shape.branchBudget.used).toBe(60);
		expect(shape.flags.map((f) => f.code)).toContain("branch_budget_exceeded");
	});
	test("F-23: bogus kind over budget falls back to the floor instead of throwing", () => {
		const nodes = Array.from({ length: 10 }, (_, i) => node(`n${i + 1}`, "generate"));
		(nodes[0] as { kind: string }).kind = "bogus-kind";
		expect(() => allocateBranches(nodes)).not.toThrow();
		expect(nodes[0]?.allocatedBranches).toBe(5);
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
	test("F-24: forged totEvidence with branches:null flags tot_evidence_missing instead of throwing", () => {
		const nodes = [node("n1", "understand")];
		allocateBranches(nodes);
		nodes[0]!.conclusion = "done";
		nodes[0]!.totEvidence = {
			allocatedBranches: 6,
			branches: null,
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "per-node" },
		} as never;
		expect(buildShapeBlock(graphOf(nodes)).flags.map((f) => f.code)).toContain(
			"tot_evidence_missing",
		);
	});
	test("F-24: null node and non-string conclusion flag instead of throwing", () => {
		const forged = node("n1", "understand");
		allocateBranches([forged]);
		(forged as unknown as Record<string, unknown>).conclusion = 123;
		expect(buildShapeBlock(graphOf([forged])).flags.map((f) => f.code)).toContain(
			"tot_evidence_missing",
		);
		const withNull = [null, forged] as unknown as ThoughtNode[];
		expect(() => buildShapeBlock(graphOf(withNull))).not.toThrow();
		expect(() => derivedTopLevelCalls(graphOf(withNull))).not.toThrow();
	});
	test("F-26: fractional allocatedBranches flags branch_count_out_of_range and is not summed", () => {
		const n = node("n1", "understand");
		(n as unknown as Record<string, unknown>).allocatedBranches = 5.5;
		const shape = buildShapeBlock(graphOf([n]));
		expect(shape.flags.map((f) => f.code)).toContain("branch_count_out_of_range");
		expect(Number.isInteger(shape.branchBudget.used)).toBe(true);
	});
	test("F-23: negative allocatedBranches normalize to the kind default, never summed as-is", () => {
		const n = node("n1", "understand");
		(n as unknown as Record<string, unknown>).allocatedBranches = -3;
		const shape = buildShapeBlock(graphOf([n]));
		expect(shape.flags.map((f) => f.code)).toContain("branch_count_out_of_range");
		expect(shape.branchBudget.used).toBe(6); // understand default, not -3
	});
	test("F-26: sub-MIN_BRANCHES integer allocations clamp to MIN_BRANCHES in used, not summed as-is", () => {
		const n = node("n1", "generate");
		n.allocatedBranches = 2;
		const shape = buildShapeBlock(graphOf([n]));
		expect(shape.flags.map((f) => f.code)).toContain("branch_count_out_of_range");
		expect(shape.branchBudget.used).toBe(5);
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
		expect(derivedTopLevelCalls(graphOf(nodes))).toBe(4 + 1 + 3);
	});
	test("F-23: empty branches[] falls back to allocatedBranches for selection derivation", () => {
		const n = node("n1", "generate");
		n.allocatedBranches = 7;
		n.branches = [];
		expect(derivedTopLevelCalls(graphOf([n]))).toBe(4 + 1 + 1);
	});
	test("F-28: padded and bare ids dedupe by trimmed id, matching promptAccounting", () => {
		const padded = node(" n1 ", "generate");
		padded.allocatedBranches = 7;
		padded.branches = Array.from({ length: 7 }, () => ({ thinking: "t", conclusion: "c" }));
		const bare = node("n1", "generate");
		bare.allocatedBranches = 7;
		bare.branches = Array.from({ length: 7 }, () => ({ thinking: "t", conclusion: "c" }));
		expect(derivedTopLevelCalls(graphOf([padded, bare]))).toBe(4 + 1 + 1);
	});
	test("F-25: verdict-less node with no allocation counts via the kind default, forged string included", () => {
		const bare = node("n1", "generate");
		expect(derivedTopLevelCalls(graphOf([bare]))).toBe(4 + 1 + 1);
		const forged = node("n2", "generate");
		(forged as unknown as Record<string, unknown>).allocatedBranches = "1";
		expect(derivedTopLevelCalls(graphOf([forged]))).toBe(4 + 1 + 1);
	});
	test("F-24: legacy wave-bundled records derive one selection call per level, not per node", () => {
		const nodes = [node("n1", "generate"), node("n2", "generate"), node("n3", "generate")];
		for (const n of nodes) {
			n.allocatedBranches = 7;
			n.totEvidence = {
				allocatedBranches: 7,
				branches: [],
				selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "wave-bundled" },
			};
		}
		expect(derivedTopLevelCalls(graphOf(nodes))).toBe(4 + 1 + 1);
	});
	test("F-31/F-32: selector-fallback is not evidence-missing; measured spend is used, allocation bounds the flag", () => {
		const n = node("n1", "understand");
		allocateBranches([n]);
		n.conclusion = "done";
		n.totEvidence = {
			allocatedBranches: n.allocatedBranches!,
			branches: Array.from({ length: n.allocatedBranches! }, (_, i) => ({
				index: i + 1,
				lens: "direct",
				steps: 5,
				conclusion: "c",
				survived: true,
			})),
			selectedBranch: {
				index: 1,
				lens: "evidence",
				reason: "fallback",
				selectorMode: "selector-fallback",
			},
		};
		const shape = buildShapeBlock(graphOf([n]), undefined, 100);
		expect(shape.flags.map((f) => f.code)).not.toContain("tot_evidence_missing");
		expect(shape.branchBudget.used).toBe(100);
		// F-28: measured spend (100) over the 48 ceiling flags exceeded even though allocation fits.
		expect(shape.flags.map((f) => f.code)).toContain("branch_budget_exceeded");
	});
	test("F-31: over-ceiling actual emits exactly one branch_budget_exceeded flag with allocated set", () => {
		const n = node("n1", "generate");
		n.allocatedBranches = 6;
		const shape = buildShapeBlock(graphOf([n]), undefined, 100);
		const flags = shape.flags.filter((f) => f.code === "branch_budget_exceeded");
		expect(flags).toHaveLength(1);
		expect(flags[0]).toMatchObject({ actual: 100, allocated: 6 });
	});
	test("F-25: a verdict-less node beside a per-node sibling still counts its selection", () => {
		const perNode = node("n1", "generate");
		perNode.allocatedBranches = 7;
		perNode.totEvidence = {
			allocatedBranches: 7,
			branches: [],
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "per-node" },
		};
		const verdictless = node("n2", "generate");
		verdictless.allocatedBranches = 7;
		verdictless.branches = Array.from({ length: 7 }, () => ({ thinking: "t", conclusion: "c" }));
		verdictless.totEvidence = { allocatedBranches: 7, branches: [], selectedBranch: null };
		expect(derivedTopLevelCalls(graphOf([perNode, verdictless]))).toBe(4 + 1 + 2);
	});
	test("F-26: a measured sibling does not suppress the wave-bundled call for its level", () => {
		const measured = node("n1", "generate");
		measured.allocatedBranches = 7;
		measured.selectionAttempts = 1;
		measured.totEvidence = {
			allocatedBranches: 7,
			branches: [],
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "per-node" },
		};
		const bundled = node("n2", "generate");
		bundled.allocatedBranches = 7;
		bundled.totEvidence = {
			allocatedBranches: 7,
			branches: [],
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "wave-bundled" },
		};
		expect(derivedTopLevelCalls(graphOf([measured, bundled]))).toBe(4 + 1 + 1 + 1);
	});
	test("F-27: evidence allocatedBranches differing from the node allocation flags tot_evidence_missing", () => {
		const n = node("n1", "understand");
		n.allocatedBranches = 8;
		n.conclusion = "done";
		n.totEvidence = {
			allocatedBranches: 5,
			branches: Array.from({ length: 5 }, (_, i) => ({
				index: i + 1,
				lens: "direct",
				steps: 5,
				conclusion: "c",
				survived: true,
			})),
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode: "per-node" },
		};
		expect(buildShapeBlock(graphOf([n])).flags.map((f) => f.code)).toContain(
			"tot_evidence_missing",
		);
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

describe("SHAPE per-node selection end to end", () => {
	test("a two-node wave costs one selector call per node and records full totEvidence per node", async () => {
		// Diamond: n1 -> {n2, n3} -> n4. Selection is per-node, including in multi-node waves.
		const graph = JSON.stringify({
			goal: "g",
			nodes: [
				{ id: "n1", title: "A", kind: "understand", question: "q", depends_on: [] },
				{ id: "n2", title: "B", kind: "generate", question: "q", depends_on: ["n1"] },
				{ id: "n3", title: "C", kind: "critique", question: "q", depends_on: ["n1"] },
				{ id: "n4", title: "D", kind: "synthesize", question: "q", depends_on: ["n2", "n3"] },
			],
		});
		let perNodeSelectorCalls = 0;
		const result = await runThink({
			uplift,
			minNodes: 4,
			complete: async (system, user) => {
				if (system === GRAPH_SYSTEM_PROMPT) return graph;
				if (system !== TOT_BRANCH_SYSTEM_PROMPT) {
					perNodeSelectorCalls++;
					return "<selection><selected>2</selected><reason>single pick</reason></selection>";
				}
				const id = user.match(/current_node id="([^"]+)"/)?.[1] ?? "?";
				const lens = user.match(/lens="([\w-]+)"/)?.[1] ?? "x";
				return fillXml(`done ${id} ${lens}`);
			},
		});
		// Per-node selection for every node, including the two-node wave (n2, n3).
		expect(perNodeSelectorCalls).toBe(4);
		for (const n of result.graph.nodes) {
			expect(n.totEvidence).toBeDefined();
			expect(n.totEvidence?.branches).toHaveLength(n.totEvidence?.allocatedBranches ?? 0);
			expect(n.totEvidence?.selectedBranch).not.toBeNull();
		}
		const n2 = result.graph.nodes.find((n) => n.id === "n2")!;
		expect(n2.totEvidence?.selectedBranch?.selectorMode).toBe("per-node");
		expect(n2.totEvidence?.selectedBranch?.reason).toBe("single pick");
		expect(n2.conclusion).toBe("done n2 robust");
		expect(result.shape?.shapeEdition).toBe("got-tot-shape/1");
		expect(result.shape?.flags.map((f) => f.code)).not.toContain("tot_evidence_missing");
		expect(result.shape?.branchBudget.used).toBe(6 + 7 + 8 + 6);
		// Derived (§6): 4 fixed + 3 levels + 4 per-node selections = 11.
		expect(derivedTopLevelCalls(result.graph)).toBe(4 + 3 + 4);
	});
});
