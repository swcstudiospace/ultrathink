// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { computeScorecard } from "./scorecard.ts";

describe("scorecard: math on fixture records", () => {
	test("computes every metric from recorded data with method shown", () => {
		const scorecard = computeScorecard({
			replayRecords: [
				{
					runId: "run-1",
					recordedOutcome: "completed",
					workbookStates: [
						{
							workbookDigest: "wb-1",
							stepStates: { s1: "complete", s2: "complete", s3: "check-passed" },
						},
						{ workbookDigest: "wb-2", stepStates: { t1: "complete" } },
					],
					compiledGraph: { digest: "cg-1", waves: [["a"]], makespan: 7 },
				},
			],
			deltas: [
				{
					workbookDigest: "wb-1",
					carriedStepIds: ["s1", "s2"],
					failedStepIds: ["s3"],
					carriedEvidenceByStepId: { s1: "d1", s2: "d2" },
				},
				{
					workbookDigest: "wb-2",
					carriedStepIds: ["t1"],
					failedStepIds: ["t2", "t3"],
					carriedEvidenceByStepId: { t1: "d3" },
				},
			],
			gateResults: [
				{ verdict: "pass", failedStepIds: [], findings: [] },
				{ verdict: "pass", failedStepIds: [], findings: [] },
				{
					verdict: "partial",
					failedStepIds: ["s3"],
					findings: [{ stepId: "s3", code: "missing-evidence", message: "s3 has no evidence" }],
				},
			],
			startupEntries: [
				{ phase: "command", atMs: 1000 },
				{ phase: "uplift-complete", atMs: 1600 },
				{ phase: "first-dispatch", atMs: 2500 },
			],
			makespans: [
				{ runId: "run-1", predictedMakespan: 10, actualMakespan: 10 },
				{ runId: "run-2", predictedMakespan: 8, actualMakespan: 10 },
			],
		});

		// 3 of 4 recorded step states are complete.
		expect(scorecard.workbookCompletionRate.value).toBe(0.75);
		expect(scorecard.workbookCompletionRate.samples).toBe(1);
		// 3 carried vs 3 reopened.
		expect(scorecard.deltaReworkStepSavings.value).toBe(0.5);
		// 2 of 3 gate results pass.
		expect(scorecard.gateFirstPassRate.value).toBeCloseTo(2 / 3);
		// Last boundary minus first.
		expect(scorecard.startupTimeMs.value).toBe(1500);
		// mean(|10-10|/10, |10-8|/10) = 0.1 -> accuracy 0.9.
		expect(scorecard.makespanAccuracy.value).toBeCloseTo(0.9);
		expect(scorecard.makespanAccuracy.samples).toBe(2);

		for (const metric of [
			scorecard.workbookCompletionRate,
			scorecard.deltaReworkStepSavings,
			scorecard.gateFirstPassRate,
			scorecard.startupTimeMs,
			scorecard.makespanAccuracy,
		]) {
			expect(metric.method.length).toBeGreaterThan(0);
			expect(metric.gap).toBeUndefined();
		}
		expect(scorecard.recordCounts).toEqual({
			replayRecords: 1,
			deltas: 2,
			gateResults: 3,
			startupEntries: 3,
			makespans: 2,
		});
	});

	test("partial numbers state gaps and never invent actuals", () => {
		const empty = computeScorecard({});
		for (const metric of [
			empty.workbookCompletionRate,
			empty.deltaReworkStepSavings,
			empty.gateFirstPassRate,
			empty.startupTimeMs,
			empty.makespanAccuracy,
		]) {
			expect(metric.value).toBeNull();
			expect(metric.gap).toBeTruthy();
		}

		// Predicted makespan without a recorded actual: gap, not a number.
		const predictedOnly = computeScorecard({
			replayRecords: [
				{
					runId: "run-1",
					recordedOutcome: null,
					compiledGraph: { digest: "cg-1", waves: [["a"]], makespan: 7 },
				},
			],
			makespans: [{ runId: "run-1", predictedMakespan: 7 }],
		});
		expect(predictedOnly.makespanAccuracy.value).toBeNull();
		expect(predictedOnly.makespanAccuracy.gap).toContain("no recorded actual makespan");
		// A replay record without workbook step states cannot complete a rate.
		expect(predictedOnly.workbookCompletionRate.value).toBeNull();
		expect(predictedOnly.workbookCompletionRate.gap).toContain("no workbook step states");

		// A single startup boundary cannot make a span.
		const oneBoundary = computeScorecard({
			startupEntries: [{ phase: "command", atMs: 1000 }],
		});
		expect(oneBoundary.startupTimeMs.value).toBeNull();
		expect(oneBoundary.startupTimeMs.gap).toContain("fewer than two");
	});
});
