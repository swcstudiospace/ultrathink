// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { CALIBRATION_CASES, type ExpectedFinding } from "./cases.ts";
import { evaluateCase, runCalibration, summariseCalibration } from "./harness.ts";

describe("calibration harness (Phase 2 skeleton)", () => {
	test("all four suites are populated", () => {
		const suites = new Set(CALIBRATION_CASES.map((c) => c.suite));
		expect(suites).toEqual(new Set(["seeded", "known-clean", "greptile-replay", "security"]));
		expect(CALIBRATION_CASES.filter((c) => c.suite === "seeded").length).toBeGreaterThanOrEqual(5);
		expect(
			CALIBRATION_CASES.filter((c) => c.suite === "known-clean").length,
		).toBeGreaterThanOrEqual(3);
		expect(
			CALIBRATION_CASES.filter((c) => c.suite === "greptile-replay").length,
		).toBeGreaterThanOrEqual(3);
		expect(CALIBRATION_CASES.filter((c) => c.suite === "security").length).toBeGreaterThanOrEqual(
			3,
		);
	});

	test("every case passes its evaluation", () => {
		const results = runCalibration();
		const failures = results.filter((r) => !r.ok);
		expect(failures).toEqual([]);
		expect(results).toHaveLength(CALIBRATION_CASES.length);
	});

	test("every seeded and known-clean case runs the real pipeline (a model reply is present)", () => {
		for (const calibrationCase of CALIBRATION_CASES) {
			if (calibrationCase.suite === "greptile-replay") continue;
			if (calibrationCase.suite === "security") continue;
			expect(calibrationCase.modelReply).toBeDefined();
			expect(evaluateCase(calibrationCase).ok).toBe(true);
		}
	});

	test("every security case carries a stage payload and runs the stage core", () => {
		for (const calibrationCase of CALIBRATION_CASES) {
			if (calibrationCase.suite !== "security") continue;
			expect(calibrationCase.security).toBeDefined();
			expect(evaluateCase(calibrationCase).ok).toBe(true);
		}
	});

	test("every case's expected findings are well-formed rubric values", () => {
		for (const calibrationCase of CALIBRATION_CASES) {
			for (const expected of calibrationCase.expectedFindings) {
				const finding: ExpectedFinding = expected;
				expect(["blocker", "major", "minor", "nit"]).toContain(finding.severity);
			}
		}
	});

	test("the summary names the suites and the pass count", () => {
		const summary = summariseCalibration(runCalibration());
		expect(summary).toContain(
			`calibration: ${CALIBRATION_CASES.length}/${CALIBRATION_CASES.length} cases pass`,
		);
	});
});
