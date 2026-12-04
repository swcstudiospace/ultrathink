// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { makeCanaryFixture, runCanary } from "./canary.ts";

describe("canary: planted failure names the broken link", () => {
	test("evidence missing on one step routes to rework naming that step", () => {
		const report = runCanary(makeCanaryFixture());

		// The broken link is the planted step (default: the middle step of
		// the feature workbook, canary-unit-no-comments).
		expect(report.link).toBe("canary-unit-no-comments");
		expect(report.evidence.plantedStepId).toBe(report.link);
		expect(report.verdict).toBe("rework");
		// Missing evidence only: gate is partial (nothing actively failed),
		// and the rework route still names the link.
		expect(report.gateVerdict).toBe("partial");

		// Delta-rework: steps before the planted failure are carried by
		// digest; the planted step and everything after it are reopened.
		expect(report.evidence.failedStepIds[0]).toBe(report.link);
		expect(report.evidence.failedStepIds).toContain(report.link);
		expect(report.evidence.carriedStepIds).toEqual(["canary-unit-implement", "canary-unit-deslop"]);
		expect(report.evidence.carriedStepIds).not.toContain(report.link);
		expect(Object.keys(report.evidence.carriedEvidenceByStepId).sort()).toEqual(
			[...report.evidence.carriedStepIds].sort(),
		);

		// Chain shape and ship stub: labelled, never executed, no foreign edit.
		expect(report.evidence.chain).toEqual([
			"uplift",
			"compile",
			"workbook",
			"dispatch",
			"gate",
			"delta-rework",
			"ship",
		]);
		expect(report.evidence.ship).toEqual({ label: "stub-notary", executed: false });
		expect(report.evidence.workbookDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(report.evidence.criticalPath.length).toBeGreaterThan(0);
		expect(report.evidence.compiledMakespan).toBeGreaterThan(0);
	});

	test("explicit planted step is honoured and the run is deterministic", () => {
		const fixture = { ...makeCanaryFixture(), plantedFailureStepId: "canary-unit-test" };
		const first = runCanary(fixture);
		const second = runCanary(fixture);
		expect(first.link).toBe("canary-unit-test");
		expect(first.evidence.carriedStepIds).toEqual([
			"canary-unit-implement",
			"canary-unit-deslop",
			"canary-unit-no-comments",
		]);
		expect(first).toEqual(second);
	});
});
