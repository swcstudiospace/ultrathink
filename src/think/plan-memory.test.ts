// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { GraphHistoryRecord } from "./history.ts";
import { forecastPlan, kindStats, retrievePlans, type PlanSummary } from "./plan-memory.ts";
import type { ThoughtGraph } from "./types.ts";

function record(
	nodeKinds: Record<string, "generate" | "critique">,
	durations: Record<string, number>,
): GraphHistoryRecord {
	return {
		graphId: "g1",
		repo: "swcstudiospace/ultrathink",
		outcome: "shipped",
		waves: [["a"]],
		nodeKinds,
		durationsHours: durations,
	};
}

const HISTORY: GraphHistoryRecord[] = [
	record({ a: "generate", b: "critique" }, { a: 2, b: 1 }),
	record({ a: "generate", b: "critique" }, { a: 4, b: 3 }),
	record({ a: "generate", b: "critique" }, { a: 3, b: 2 }),
	record({ a: "generate" }, { a: 12 }),
];

const GRAPH: ThoughtGraph = {
	goal: "build the thing",
	nodes: [
		{ id: "n1", title: "gen", kind: "generate", question: "?", dependsOn: [] },
		{ id: "n2", title: "crit", kind: "critique", question: "?", dependsOn: ["n1"] },
		{ id: "n3", title: "gen2", kind: "generate", question: "?", dependsOn: ["n1"] },
	],
};

describe("forecastPlan (feature 39)", () => {
	test("kind stats come from the corpus, medians and p90", () => {
		const stats = kindStats(HISTORY);
		const generate = stats.find((s) => s.kind === "generate");
		expect(generate?.samples).toBe(4);
		expect(generate?.medianHours).toBe(3.5);
	});

	test("forecasts effort and the critical path; flags the volatile kind", () => {
		const forecast = forecastPlan(GRAPH, HISTORY);
		// generate median 3.5, critique median 2: effort 3.5+2+3.5 = 9;
		// longest chain is n1->n3 = 3.5+3.5 = 7 (n1->n2 is 5.5)
		expect(forecast.effortHours).toBe(9);
		expect(forecast.wallClockHours).toBe(7);
		expect(forecast.flags.join(" ")).toContain("volatile");
		expect(forecast.confidence).toBe("low");
	});

	test("what the corpus does not record is unforecastable, never invented", () => {
		const forecast = forecastPlan(GRAPH, HISTORY);
		expect(forecast.unforecastable.join(" ")).toContain("token");
		expect(forecast.unforecastable.join(" ")).toContain("review rounds");
	});

	test("a dependency cycle has no critical path — reported, not papered over (F-2)", () => {
		const cyclic: ThoughtGraph = {
			goal: "loop",
			nodes: [
				{ id: "x", title: "x", kind: "generate", question: "?", dependsOn: ["y"] },
				{ id: "y", title: "y", kind: "critique", question: "?", dependsOn: ["x"] },
			],
		};
		const forecast = forecastPlan(cyclic, HISTORY);
		expect(forecast.wallClockHours).toBeNull();
		expect(forecast.flags.join(" ")).toContain("cycle");
	});

	test("no history at all: estimates are null and the forecast says partial", () => {
		const forecast = forecastPlan(GRAPH, []);
		expect(forecast.effortHours).toBeNull();
		expect(forecast.wallClockHours).toBeNull();
		expect(forecast.confidence).toBe("none");
	});
});

describe("retrievePlans (feature 36)", () => {
	const PLANS: PlanSummary[] = [
		{
			graphId: "g1",
			goal: "build the ship readiness oracle",
			outcome: "shipped",
			nodeKinds: ["generate"],
			waves: 2,
		},
		{
			graphId: "g2",
			goal: "write a poem about autumn leaves",
			outcome: "shipped",
			nodeKinds: ["generate"],
			waves: 1,
		},
		{
			graphId: "g3",
			goal: "readiness panel for ship gates",
			outcome: "failed",
			nodeKinds: ["critique"],
			waves: 3,
		},
	];

	test("ranks by goal-term overlap, shipped first among near ties", () => {
		const hits = retrievePlans("ship readiness oracle for the panel", PLANS);
		expect(hits[0]!.summary.graphId).toBe("g1");
		expect(hits.map((h) => h.summary.graphId)).not.toContain("g2");
		expect(hits[0]!.basis).toContain("term overlap");
	});

	test("an injected scorer replaces the lexical score and says so", () => {
		const hits = retrievePlans("anything", PLANS, { scorer: () => 0.99 });
		expect(hits[0]!.basis).toBe("injected semantic scorer");
	});
});
