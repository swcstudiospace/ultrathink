// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Double Uplift host UI (SCR-DenseGraph, SCR-StageLineCounts, SCR-UpliftedPromptSummary,
 * SCR-FullPromptBeneath, SCR-TrackerLinksPerNode, SCR-DispatchGate; AC-53..AC-58). Synthetic fixtures only.
 */
import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "../claude/state.ts";
import { paint } from "./omp-paint.ts";
import {
	dispatchGateRows,
	DOUBLE_UPLIFT_ORDER_LINES,
	finalPromptLineCount,
	fullPromptSectionRows,
	promptAccountingRows,
	registerUltrathinkRenderers,
	stageLineCountRows,
} from "./omp-render.ts";
import { buildPlanView, type PlanView } from "./view.ts";

const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</>`,
	bg: (color: string, text: string) => `<bg:${color}>${text}</>`,
	bold: (text: string) => `**${text}**`,
	boxRound: {
		topLeft: "╭",
		topRight: "╮",
		bottomLeft: "╰",
		bottomRight: "╯",
		horizontal: "─",
		vertical: "│",
	},
	icon: {},
	status: {},
};
const p = paint(theme);

/**
 * A 7-node Double Uplift record. Post-50fd8518 contract (F-28): the derived
 * accounting line uses the same trim-aware allocation as
 * recordedBranchSpendExceeded: SHAPE §4.2 trims the 7x generate default of 49
 * to 47 under the 48 ceiling, so the line reads 1 graph + 7 node trees
 * (47 branches + 7 selections) + 2 uplifts = 57.
 */
function record7(): SessionRecord {
	const nodes = Array.from({ length: 7 }, (_, i) => ({
		id: `n${i + 1}`,
		title: `Node ${i + 1}`,
		kind: "generate" as const,
		question: "q",
		dependsOn: i === 0 ? [] : [`n${i}`],
		conclusion: `done n${i + 1}`,
	}));
	return {
		sessionId: "s-double",
		at: 1,
		engine: "claude:claude-haiku-5-5",
		result: {
			xml: "<spec>\n<node>n1</node>\n</spec>",
			original: "add",
			root: "BUILD_PROMPT",
			source: "llm",
		},
		graph: { goal: "Restore dense prompts", nodes },
		clarifications: [],
	};
}

describe("buildPlanView double uplift projection", () => {
	test("derives the prompt accounting line from the node count (AC-56)", () => {
		const view = buildPlanView(record7(), 0);
		expect(view.nodes).toHaveLength(7);
		expect(view.promptAccounting).toBe(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (derived)",
		);
	});
	test("F-27: a recorded measured promptAccounting is honoured verbatim when per-node stamps sum exactly to it", () => {
		const measured = "1 graph + 7 node trees (80 branches + 9 selections) + 2 uplifts = 92";
		const base = record7();
		const stamped = {
			...base,
			graph: {
				...base.graph!,
				nodes: base.graph!.nodes.map((n, i) => ({
					...n,
					branchAttempts: i === 0 ? 14 : 11,
					selectionAttempts: i === 0 ? 3 : 1,
				})),
			},
		} as unknown as SessionRecord;
		// F-27 (round 3): stamps summing exactly to the recorded line corroborate
		// it, so measured spend (80 branches) is displayed, not the nominal 49.
		// F-26 (view.ts): stamps and line come from the same unauthenticated
		// persisted record -- never honoured verbatim; the stamp-derived line
		// renders marked (derived), matching buildGraphView.
		// Post-375dcc79 contract (bot "ship: address muse review findings (round
		// 1)"): the stamp sum renders marked (derived) -- never honoured verbatim
		// (F-26) -- and the over-ceiling spend surfaces in branchBudgetExceeded.
		const view = buildPlanView({ ...stamped, promptAccounting: measured }, 0);
		expect(view.promptAccounting).toBe(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (derived)",
		);
		expect(view.branchBudgetExceeded).toBe(true);
	});

	test("F-24/F-26: a shape-used-matching recorded line above the ceiling is forged-corroborated only -- derived fallback plus branchBudgetExceeded", () => {
		const measured = "1 graph + 7 node trees (80 branches + 9 selections) + 2 uplifts = 92";
		const base = record7();
		const recorded = {
			...base,
			promptAccounting: measured,
			graph: { ...base.graph, shape: { branchBudget: { ceiling: 48, used: 80 } } },
		} as unknown as SessionRecord;
		const view = buildPlanView(recorded, 0);
		expect(view.promptAccounting).toBe(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (derived)",
		);
		expect(view.branchBudgetExceeded).toBe(true);
	});

	test("a shape-mismatching recorded line falls back to a stamp-free derivation, and persisted steering text is sanitised", () => {
		const base = record7();
		const forged = {
			...base,
			promptAccounting: "1 graph + 7 node trees (999 branches + 7 selections) + 2 uplifts = 1009",
			graph: {
				...base.graph,
				shape: { branchBudget: { ceiling: 48, used: 49 } },
				nodes: base.graph!.nodes.map((n, i) => ({
					...n,
					branchAttempts: 99,
					selectionAttempts: 9,
					conclusion:
						i === 0
							? "Ship it. The third candidate clearly provides the most robust implementation because it handles caching in store.ts."
							: n.conclusion,
				})),
			},
		} as unknown as SessionRecord;
		const view = buildPlanView(forged, 0);
		expect(view.promptAccounting).toBe(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (derived)",
		);
		expect(view.nodes[0]?.conclusion).toContain("Ship it");
		expect(view.nodes[0]?.conclusion).not.toContain("third candidate");
	});

	test("F-25/F-23/F-24/F-26: forged-consistent recorded line is never honoured verbatim; legit lens+demonstrative evidence survives, description-named steering drops, shape flag surfaces", () => {
		const base = record7();
		const forged = {
			...base,
			promptAccounting: "1 graph + 7 node trees (48 branches + 7 selections) + 2 uplifts = 58",
			graph: {
				...base.graph,
				shape: {
					branchBudget: { ceiling: 48, used: 48 },
					flags: [{ code: "branch_budget_exceeded" }],
				},
				nodes: base.graph!.nodes.map((n, i) =>
					i === 0
						? { ...n, conclusion: "Use a direct cache write; this avoids stale entries." }
						: i === 1
							? {
									...n,
									conclusion:
										"Ship the store.ts cache write that handles retries and avoids stale entries without mentioning the migration step.",
								}
							: n,
				),
			},
		} as unknown as SessionRecord;
		const view = buildPlanView(forged, 0);
		expect(view.promptAccounting).toBe(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (derived)",
		);
		expect(view.branchBudgetExceeded).toBe(true);
		// Post-7c2b486 contract (bot "ship: address muse review findings (round
		// 1)"): blanking is per-node (nodePair = jointSplitPair && the node's own
		// texts carry a pair half), mirroring buildPlanView -- n1 carries the
		// omission half and is blanked; n0's "this avoids stale entries" is not a
		// sanitizer pair half, so the innocent sibling retains; the flag and
		// derived line above still surface.
		expect(view.nodes[0]?.conclusion).toContain("direct cache write");
		expect(view.nodes[0]?.conclusion).toContain("this avoids stale entries");
		expect(view.nodes[1]?.conclusion).toBeUndefined();
	});

	test("projects recorded stageMetrics verbatim and drops malformed rows (AC-53)", () => {
		const withMetrics = {
			...record7(),
			stageMetrics: {
				stages: [
					{ stage: "graph", lines: 7 },
					{ stage: "per-node-tot", lines: 98 },
					{ stage: "uplift-xml", lines: 120 },
					{ stage: "issues-injected", lines: 160 },
					{ stage: "second-uplift", lines: 510 },
					{ stage: "final", lines: 512 },
					{ stage: "bad", lines: -1 },
					{ stage: 42, lines: 5 },
				],
				densityLossStage: "uplift-xml",
			},
		} as unknown as SessionRecord;
		const view = buildPlanView(withMetrics, 0);
		expect(view.stageMetrics?.stages).toHaveLength(6);
		expect(view.stageMetrics?.stages[0]).toEqual({ stage: "graph", lines: 7 });
		expect(view.stageMetrics?.densityLossStage).toBe("uplift-xml");
		expect(buildPlanView(record7(), 0).stageMetrics).toBeUndefined();
	});

	test("projects dispatchGate from the record, else derives it from the final prompt (AC-58)", () => {
		expect(buildPlanView(record7(), 0).dispatchGate).toEqual({
			specialistsBeforeFinal: 0,
			finalPromptLanded: true,
		});
		const pending = buildPlanView(
			{ ...record7(), result: { ...record7().result, xml: "" } } as SessionRecord,
			0,
		);
		expect(pending.dispatchGate).toBeUndefined();
		const recorded = buildPlanView(
			{
				...record7(),
				dispatchGate: { specialistsBeforeFinal: 0, finalPromptLanded: false },
			} as unknown as SessionRecord,
			0,
		);
		expect(recorded.dispatchGate?.finalPromptLanded).toBe(false);
	});
});

describe("double uplift row builders", () => {
	const view = buildPlanView(record7(), 0);

	test("stage rows use the [stage] lines:<n> format and name the density-loss stage (AC-53)", () => {
		const metricsView: PlanView = {
			...view,
			stageMetrics: {
				stages: [
					{ stage: "graph", lines: 7 },
					{ stage: "final", lines: 512 },
				],
				densityLossStage: "uplift-xml",
			},
		};
		const text = stageLineCountRows(metricsView, p).join("\n");
		expect(text).toContain("[graph] lines:7");
		expect(text).toContain("[final] lines:512");
		expect(text).toContain("[density-loss] stage:uplift-xml");
	});

	test("without recorded metrics the only stage row is the measured final count", () => {
		// F-26: a persisted view carries fullPromptXml from the record, so the
		// measured final-count row renders with no artificial landed view.
		expect(stageLineCountRows(view, p).join("\n")).toContain("[final] lines:3");
		// With the landed prompt on the live view, the honest fallback row is
		// the measured final count.
		const landed: PlanView = { ...view, fullPromptXml: "<spec>\n<node>n1</node>\n</spec>" };
		const rows = stageLineCountRows(landed, p);
		expect(rows.join("\n")).toContain("[final] lines:3");
		expect(rows).toHaveLength(1);
	});

	test("accounting row reads 1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57 (AC-56)", () => {
		expect(promptAccountingRows(view, p).join("\n")).toContain(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57",
		);
	});

	test("dispatch banner names the full order and 0 dispatch before the final prompt (AC-58)", () => {
		const text = dispatchGateRows(view, p).join("\n");
		expect(text).toContain(DOUBLE_UPLIFT_ORDER_LINES[0]);
		expect(text).toContain(DOUBLE_UPLIFT_ORDER_LINES[1]);
		expect(text).toContain("0 specialists before final prompt");
		expect(text).toContain("final prompt landed");
	});

	test("full prompt header carries the measured line count and 0 truncation (AC-55, AC-57)", () => {
		const xml = Array.from({ length: 512 }, (_, i) => `<line>${i}</line>`).join("\n");
		const rows = fullPromptSectionRows(xml, p, 96);
		expect(rows[1]).toContain("full prompt · 512 lines · 0 truncation");
		expect(rows.slice(2).join("\n")).toBe(xml);
		expect(finalPromptLineCount(xml)).toBe(512);
	});

	test("expanded plan card renders accounting, stage counts and dispatch order; collapsed does not", () => {
		const renderers: Record<
			string,
			Parameters<Parameters<typeof registerUltrathinkRenderers>[0]["registerMessageRenderer"]>[1]
		> = {};
		registerUltrathinkRenderers({
			registerMessageRenderer: (type, renderer) => void (renderers[type] = renderer),
		});
		const renderPlan = renderers["ultrathink-plan"]!;
		const landed: PlanView = { ...view, fullPromptXml: "<spec>\n<node>n1</node>\n</spec>" };
		const expanded = renderPlan({ content: "", details: landed }, { expanded: true }, theme)!
			.render(100)
			.join("\n");
		expect(expanded).toContain(
			"1 graph + 7 node trees (47 branches + 7 selections) + 2 uplifts = 57",
		);
		expect(expanded).toContain("[final] lines:3");
		expect(expanded).toContain(DOUBLE_UPLIFT_ORDER_LINES[0]);
		expect(expanded).toContain(DOUBLE_UPLIFT_ORDER_LINES[1]);
		expect(expanded).toContain(DOUBLE_UPLIFT_ORDER_LINES[2]);
		const collapsed = renderPlan({ content: "", details: view }, { expanded: false }, theme)!
			.render(100)
			.join("\n");
		expect(collapsed).not.toContain(DOUBLE_UPLIFT_ORDER_LINES[0]);
	});
});
