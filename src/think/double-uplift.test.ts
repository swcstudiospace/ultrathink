// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildDispatchGate,
	buildFinalPrompt,
	buildIssuesXml,
	buildStageMetrics,
	countXmlLines,
	extractLinkedIssues,
	injectIssuesXml,
	promptAccounting,
	runSecondUplift,
	type IssueRef,
} from "./double-uplift.ts";
import type { ThoughtGraph } from "./types.ts";

const REFS: IssueRef[] = [
	{ nodeId: "n1", identifier: "SPE-100", url: "https://linear.example/SPE-100" },
	{ nodeId: "n2", identifier: "SPE-101", url: "https://linear.example/SPE-101" },
];

function graph(n: number): ThoughtGraph {
	return {
		goal: "Restore dense prompts",
		nodes: Array.from({ length: n }, (_, i) => ({
			id: `n${i + 1}`,
			title: `Node ${i + 1}`,
			kind: "generate",
			question: `q${i + 1}`,
			dependsOn: i === 0 ? [] : [`n${i}`],
			thinking: Array.from({ length: 6 }, (_, s) => `${s + 1}. step ${s + 1}`).join("\n"),
			conclusion: `done n${i + 1}`,
		})),
	};
}

function denseXml(lines: number): string {
	const header = [
		"<ORIGINAL>x</ORIGINAL>",
		"<SYSTEM_ROLE>r</SYSTEM_ROLE>",
		"<CONTEXT>ctx</CONTEXT>",
		"<SCOPE>s</SCOPE>",
		"<CONSTRAINTS>c</CONSTRAINTS>",
		"<ACCEPTANCE_CRITERIA>ok</ACCEPTANCE_CRITERIA>",
		"<OUT_OF_SCOPE>o</OUT_OF_SCOPE>",
	];
	const body = Array.from(
		{ length: Math.max(0, lines - header.length - 2) },
		(_, i) => `<SECTION_${i}>line ${i}</SECTION_${i}>`,
	);
	return ["<BUILD_PROMPT>", ...header, ...body, "</BUILD_PROMPT>"].join("\n");
}

describe("promptAccounting", (): void => {
	test("AC-56: 1 graph + 7 node trees (5 branches + 1 selection each) + 2 uplifts = 45", (): void => {
		expect(promptAccounting(7)).toBe(
			"1 graph + 7 node trees (5 branches + 1 selection each) + 2 uplifts = 45",
		);
		expect(promptAccounting(5)).toBe(
			"1 graph + 5 node trees (5 branches + 1 selection each) + 2 uplifts = 33",
		);
	});

	test("F-30: forged non-object / bogus-kind nodes fall back instead of throwing", (): void => {
		const nodes = graph(2).nodes as unknown[];
		nodes[0] = null;
		(nodes[1] as { kind: string }).kind = "bogus-kind";
		expect(() => promptAccounting(nodes as never)).not.toThrow();
		// F-32 (later than this test): the null entry is dropped from the safe
		// count, so the line reports the one surviving node tree, not two.
		expect(promptAccounting(nodes as never)).toContain("1 node trees");
	});

	test("F-25: non-numeric forged attempts/allocation fall back instead of string/NaN accounting", (): void => {
		const nodes = graph(2).nodes as unknown[];
		(nodes[0] as Record<string, unknown>).branchAttempts = "x";
		(nodes[0] as Record<string, unknown>).allocatedBranches = { bad: true };
		(nodes[0] as Record<string, unknown>).selectionAttempts = "x";
		(nodes[1] as Record<string, unknown>).branchAttempts = 3;
		const out = promptAccounting(nodes as never);
		expect(out).not.toContain("NaN");
		expect(out).not.toContain("[object");
		// node1: forged attempts/allocation fall through to the generate default (7);
		// node2: measured branchAttempts=3 governs. 7 + 3 = 10 branches, 2 selections.
		expect(out).toBe("1 graph + 2 node trees (10 branches + 2 selections) + 2 uplifts = 15");
	});

	test("F-23: negative/fractional forged attempts fall back instead of negative/fractional totals", (): void => {
		const nodes = graph(2).nodes as unknown as Record<string, unknown>[];
		nodes[0]!.branchAttempts = -3;
		nodes[0]!.allocatedBranches = 6;
		nodes[0]!.selectionAttempts = 1.5;
		nodes[1]!.branchAttempts = 2.5;
		nodes[1]!.allocatedBranches = 5;
		nodes[1]!.selectionAttempts = -2;
		expect(promptAccounting(nodes as never)).toBe(
			"1 graph + 2 node trees (11 branches + 2 selections) + 2 uplifts = 16",
		);
		expect(promptAccounting(2, { branches: -1, selections: 1.5 })).toBe(
			"1 graph + 2 node trees (0 branches + 0 selections) + 2 uplifts = 3",
		);
	});

	test("F-25: degraded node with no branchAttempts but a present fill counts its allocation, not zero", (): void => {
		const nodes = graph(2).nodes;
		nodes[0]!.degraded = true;
		nodes[0]!.allocatedBranches = 6;
		nodes[0]!.branches = [{ thinking: "t", conclusion: "c" }];
		nodes[0]!.totEvidence = {
			allocatedBranches: 6,
			branches: [{ index: 1, lens: "direct", steps: 5, conclusion: "c", survived: true }],
			selectedBranch: null,
		};
		nodes[1]!.allocatedBranches = 5;
		// F-25/F-33: degraded node with no branchAttempts counts its allocation
		// (6), not survivor branches.length (1, which undercounts failed
		// branches) and not zero; node2 (5) = 11 branches.
		expect(promptAccounting(nodes)).toBe(
			"1 graph + 2 node trees (11 branches + 1 selections) + 2 uplifts = 15",
		);
	});

	test("derived: per-node selections count once each, zero-selection modes count zero (F-23)", (): void => {
		const evidence = (
			allocatedBranches: number,
			selectorMode: "per-node" | "wave-bundled" | "selector-fallback" | "single-survivor-skip",
		) => ({
			allocatedBranches,
			branches: [],
			selectedBranch: { index: 1, lens: "direct", reason: "r", selectorMode },
		});
		const perNode = graph(2).nodes;
		perNode[0]!.totEvidence = evidence(6, "per-node");
		perNode[1]!.totEvidence = evidence(7, "per-node");
		expect(promptAccounting(perNode)).toBe(
			"1 graph + 2 node trees (13 branches + 2 selections) + 2 uplifts = 18",
		);
		const zero = graph(2).nodes;
		zero[0]!.totEvidence = evidence(6, "selector-fallback");
		zero[1]!.totEvidence = evidence(7, "single-survivor-skip");
		expect(promptAccounting(zero)).toBe(
			"1 graph + 2 node trees (13 branches + 1 selections) + 2 uplifts = 17",
		);
		// F-25: mixed record -- a verdict-less multi-branch node still counts one
		// selection even though a sibling carries a verdict.
		const mixed = graph(2).nodes;
		mixed[0]!.totEvidence = evidence(6, "per-node");
		mixed[1]!.allocatedBranches = 7;
		expect(promptAccounting(mixed)).toBe(
			"1 graph + 2 node trees (13 branches + 2 selections) + 2 uplifts = 18",
		);
	});
});

describe("buildStageMetrics (AC-53)", (): void => {
	test("names the density-loss stage from the largest line drop", (): void => {
		const m = buildStageMetrics({
			graph: graph(7),
			upliftXml: denseXml(120),
			issuesXml: `<ISSUES>\n${"x\n".repeat(30)}</ISSUES>`,
			secondUpliftXml: denseXml(512),
			finalXml: denseXml(512),
		});
		expect(m.stages).toHaveLength(6);
		expect(m.stages.map((s) => s.stage)).toEqual([
			"graph",
			"per-node-tot",
			"uplift-xml",
			"issues-injected",
			"second-uplift",
			"final",
		]);
		expect(m.stages[1]!.lines).toBeGreaterThan(0);
		// largest drop: second-uplift (512) -> final (512) is 0; issues-injected (30) vs uplift-xml? uplift-xml 120 -> issues 30 drops 90
		expect(m.density_loss_stage).toBe("issues-injected");
		expect(m.finalPromptLanded).toBe(true);
	});

	test("no shrink anywhere: density loss stage is final", (): void => {
		const m = buildStageMetrics({
			graph: graph(5),
			upliftXml: denseXml(40),
			issuesXml: `<ISSUES>\n${"x\n".repeat(38)}</ISSUES>`,
			secondUpliftXml: denseXml(40),
			finalXml: denseXml(40),
		});
		expect(m.density_loss_stage).toBe("final");
	});
});

describe("ISSUES injection (AC-54)", (): void => {
	test("carries every gateway ref into the final XML", (): void => {
		const first =
			"<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n<ACCEPTANCE_CRITERIA>ok</ACCEPTANCE_CRITERIA>\n</BUILD_PROMPT>";
		const out = injectIssuesXml(first, REFS);
		expect(extractLinkedIssues(out)).toEqual(["SPE-100", "SPE-101"]);
	});

	test("is idempotent: re-injection replaces, never duplicates", (): void => {
		const first =
			"<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n<ACCEPTANCE_CRITERIA>ok</ACCEPTANCE_CRITERIA>\n</BUILD_PROMPT>";
		const once = injectIssuesXml(first, REFS);
		expect(injectIssuesXml(once, REFS)).toBe(once);
	});

	test("empty refs leave the XML untouched", (): void => {
		const first = "<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n</BUILD_PROMPT>";
		expect(injectIssuesXml(first, [])).toBe(first);
		expect(buildIssuesXml([])).toBe("<ISSUES></ISSUES>");
	});

	test("escapes identifiers and urls", (): void => {
		const xml = buildIssuesXml([{ nodeId: "n&1", identifier: "A<B", url: "https://x?a=1&b=2" }]);
		expect(xml).not.toContain("A<B");
		expect(xml).toContain("A&lt;B");
	});
});

describe("runSecondUplift", (): void => {
	test("llm pass: returns model XML carrying every link, 10th prompt", async (): Promise<void> => {
		let calls = 0;
		const dense = denseXml(512);
		const complete = async (): Promise<string> => {
			calls += 1;
			return dense;
		};
		const out = await runSecondUplift({
			firstXml:
				"<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n<ACCEPTANCE_CRITERIA>ok</ACCEPTANCE_CRITERIA>\n<SCOPE>s</SCOPE>\n<CONSTRAINTS>c</CONSTRAINTS>\n<SYSTEM_ROLE>r</SYSTEM_ROLE>\n<CONTEXT>ctx</CONTEXT>\n<OUT_OF_SCOPE>o</OUT_OF_SCOPE>\n</BUILD_PROMPT>",
			original: "x",
			issues: REFS,
			complete,
		});
		expect(calls).toBe(1);
		expect(out.source).toBe("llm");
		// Missing ISSUES in the model reply is repaired by injection, never a lie.
		expect(extractLinkedIssues(out.xml)).toEqual(["SPE-100", "SPE-101"]);
		expect(countXmlLines(out.xml)).toBeGreaterThanOrEqual(505);
	});

	test("provider error: fail-open to enriched first XML", async (): Promise<void> => {
		const out = await runSecondUplift({
			firstXml: "<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n</BUILD_PROMPT>",
			original: "x",
			issues: REFS,
			complete: async (): Promise<string> => {
				throw new Error("503 down");
			},
		});
		expect(out.source).toBe("fallback");
		expect(out.fallbackReason).toBe("provider_error");
		expect(extractLinkedIssues(out.xml)).toEqual(["SPE-100", "SPE-101"]);
	});

	test("empty reply falls back; abort propagates", async (): Promise<void> => {
		const empty = await runSecondUplift({
			firstXml: "<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n</BUILD_PROMPT>",
			original: "x",
			issues: REFS,
			complete: async (): Promise<string> => "   ",
		});
		expect(empty.fallbackReason).toBe("empty_reply");
		const abort = new Error("aborted");
		abort.name = "AbortError";
		await expect(
			runSecondUplift({
				firstXml: "<BUILD_PROMPT>\n<ORIGINAL>x</ORIGINAL>\n</BUILD_PROMPT>",
				original: "x",
				issues: REFS,
				complete: async (): Promise<string> => {
					throw abort;
				},
			}),
		).rejects.toThrow("aborted");
	});
});

describe("buildFinalPrompt + dispatch gate (AC-55, AC-58)", (): void => {
	test("AC-55: 500+ lines, 100% rationales, 0 truncation", (): void => {
		const final = buildFinalPrompt(denseXml(512));
		expect(final.line_count).toBeGreaterThanOrEqual(500);
		expect(final.truncation_markers).toBe(0);
		expect(final.rationale_preserved_pct).toBe(100);
		expect(final.full_prompt_beneath).toBe(true);
		expect(final.linked_issues).toEqual([]);
	});

	test("AC-58: 0 specialists before the final prompt lands", (): void => {
		expect(buildDispatchGate(false)).toEqual({
			specialists_before_final: 0,
			final_prompt_landed: false,
		});
		expect(buildDispatchGate(true).specialists_before_final).toBe(0);
	});

	test("countXmlLines counts real lines", (): void => {
		expect(countXmlLines("")).toBe(0);
		expect(countXmlLines("a\nb\n")).toBe(2);
		expect(countXmlLines("a\nb")).toBe(2);
	});
});
