// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { citeInContext, summarizePriorGraphs } from "./prior-graphs.ts";
import type { PriorGraphRecord } from "./loop-recall.ts";

function prior(partial: Partial<PriorGraphRecord>): PriorGraphRecord {
	return {
		graphId: "ut-mv10s1se-50878383",
		repo: "acme/api",
		outcome: "shipped",
		loopBacks: 0,
		htilCount: 0,
		verdict: "shipped",
		...partial,
	};
}

const FIXTURE: PriorGraphRecord[] = [
	prior({ graphId: "ut-aaaaaaaa-a0000001", loopBacks: 2, htilCount: 1 }),
	prior({
		graphId: "ut-aaaaaaaa-a0000002",
		outcome: "failed",
		verdict: "failed",
		loopBacks: 4,
		htilCount: 2,
	}),
	prior({
		graphId: "ut-aaaaaaaa-a0000003",
		outcome: "failed",
		verdict: "failed",
		loopBacks: 1,
	}),
	prior({ graphId: "ut-aaaaaaaa-a0000004", outcome: "running", verdict: "running" }),
];

describe("summarizePriorGraphs", () => {
	test("folds counts, failure rate, and loop-back/HTIL totals", () => {
		const summary = summarizePriorGraphs(FIXTURE);
		expect(summary.total).toBe(4);
		expect(summary.shipped).toBe(1);
		expect(summary.failed).toBe(2);
		expect(summary.failureRate).toBeCloseTo(0.5);
		expect(summary.loopBackTotal).toBe(7);
		expect(summary.htilTotal).toBe(3);
		expect(summary.maxLoopBacks).toBe(4);
	});

	test("the fold is bounded by the record budget", () => {
		const many = Array.from({ length: 500 }, (_, index) =>
			prior({ graphId: `ut-aaaaaaaa-a${String(index).padStart(6, "0")}` }),
		);
		expect(summarizePriorGraphs(many).total).toBe(200);
		expect(summarizePriorGraphs(many, { maxRecords: 3 }).total).toBe(3);
		expect(summarizePriorGraphs(many, { maxRecords: 0 }).total).toBe(0);
	});

	test("empty input folds to zeros", () => {
		expect(summarizePriorGraphs([])).toEqual({
			total: 0,
			shipped: 0,
			failed: 0,
			failureRate: 0,
			loopBackTotal: 0,
			htilTotal: 0,
			maxLoopBacks: 0,
		});
	});
});

describe("citeInContext", () => {
	test("cites the summary as a GoT context block", () => {
		const block = citeInContext(summarizePriorGraphs(FIXTURE));
		expect(block).toContain("## Prior graphs (substrate loop recall)");
		expect(block).toContain("4 prior graphs");
		expect(block).toContain("1 shipped, 2 failed");
		expect(block).toContain("failure rate 50%");
		expect(block).toContain("Loop-backs total 7");
		expect(block).toContain("HTIL items raised 3");
	});

	test("empty summary cites nothing (fabric-absent carries no extra text)", () => {
		expect(citeInContext(summarizePriorGraphs([]))).toBe("");
	});
});
