// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { combinedDriftReport, stateDriftFromComparison, type StateDriftEntry } from "./combined.ts";
import type { DriftReport } from "./reconciler.ts";

const TRACKING: DriftReport = {
	entries: [
		{
			detail: "Linear issue n1 has no Notion card",
			drift: "issue-without-card",
			graphId: "ut-test-1",
		},
	],
};

const CLEAN_TRACKING: DriftReport = { entries: [] };

describe("combinedDriftReport", () => {
	test("one report covers state and tracking drift together", () => {
		const state: StateDriftEntry[] = [
			{ detail: "STATE.md is stale", kind: "state-stale" },
			{ detail: "phase 135 has no record", kind: "state-unknown-phase" },
		];
		const report = combinedDriftReport(TRACKING, state);
		// Tracking side carried through unchanged.
		expect(report.tracking).toBe(TRACKING);
		expect(report.tracking.entries).toHaveLength(1);
		// State side present in the same report, deterministically sorted.
		expect(report.state).toEqual([
			{ detail: "STATE.md is stale", kind: "state-stale" },
			{ detail: "phase 135 has no record", kind: "state-unknown-phase" },
		]);
		expect(report.totalFindings).toBe(3);
		expect(report.clean).toBe(false);
	});

	test("empty tracking and empty state drift is a clean closeout report", () => {
		const report = combinedDriftReport(CLEAN_TRACKING, []);
		expect(report).toEqual({
			clean: true,
			state: [],
			totalFindings: 0,
			tracking: { entries: [] },
		});
	});
});

describe("stateDriftFromComparison", () => {
	test("a stale committed STATE is one state-stale finding", () => {
		const entries = stateDriftFromComparison({
			committedState: "status: planning\n",
			generatedState: "status: completed\n",
			phaseStates: [{ phase: "132", state: "complete" }],
		});
		expect(entries).toEqual([
			{
				detail:
					".planning/STATE.md differs from the regeneration from FSM records + git truth (stale or hand-edited)",
				kind: "state-stale",
			},
		]);
	});

	test("a missing committed STATE is state-missing; fresh bytes are clean", () => {
		expect(
			stateDriftFromComparison({
				committedState: null,
				generatedState: "x\n",
				phaseStates: [],
			}).map((e) => e.kind),
		).toEqual(["state-missing"]);
		expect(
			stateDriftFromComparison({
				committedState: "x\n",
				generatedState: "x\n",
				phaseStates: [{ phase: "132", state: "complete" }],
			}),
		).toEqual([]);
	});

	test("a phase whose state is unknown is reported, never silently complete", () => {
		const entries = stateDriftFromComparison({
			committedState: "x\n",
			generatedState: "x\n",
			phaseStates: [{ phase: "135", state: "unknown" }],
		});
		expect(entries).toEqual([
			{
				detail: "phase 135 has SUMMARYs but no FSM record entry; state is unknown, not invented",
				kind: "state-unknown-phase",
			},
		]);
	});
});
