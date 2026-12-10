// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	dryRun,
	parseRunPlan,
	prClassForTier,
	PR_CLASSES,
	rehearsePlan,
	RunPlanError,
	stepsForClass,
} from "./plans.ts";

function valid(overrides: Record<string, unknown> = {}) {
	return {
		repo: "o/r",
		steps: [{ cmd: ["bun", "test"] }],
		timeoutMs: 60_000,
		rehearsalRequired: true,
		...overrides,
	};
}
describe("prClassForTier", () => {
	test("maps tiers to depth classes", () => {
		expect(PR_CLASSES).toEqual(["light", "standard", "full"]);
		expect(prClassForTier("T0")).toBe("light");
		expect(prClassForTier("T1")).toBe("light");
		expect(prClassForTier("T2")).toBe("standard");
		expect(prClassForTier("T3")).toBe("full");
	});
});

describe("parseRunPlan", () => {
	test("accepts a valid plan with class overrides", () => {
		const plan = parseRunPlan(
			valid({ byClass: { full: [{ cmd: ["bun", "test", "--coverage"] }] } }),
		);
		expect(plan.repo).toBe("o/r");
		expect(stepsForClass(plan, "full")).toHaveLength(1);
		expect(stepsForClass(plan, "light")).toHaveLength(1);
	});

	test("rejects malformed plans with stable kinds", () => {
		expect(() => parseRunPlan(null as never)).toThrow("bad-repo");
		expect(() => parseRunPlan(valid({ repo: "nope" }))).toThrow("bad-repo");
		expect(() => parseRunPlan(valid({ steps: [] }))).toThrow("bad-steps");
		expect(() => parseRunPlan(valid({ steps: [{ cmd: [] }] }))).toThrow("bad-command");
		expect(() => parseRunPlan(valid({ timeoutMs: 0 }))).toThrow("bad-timeout");
		expect(() => parseRunPlan(valid({ maxBytes: Number.NaN }))).toThrow("bad-bytes");
		expect(() => parseRunPlan(valid({ rehearsalRequired: "yes" }))).toThrow();
		expect(() => parseRunPlan(valid({ byClass: { ultra: [] } }))).toThrow();
		let caught: unknown;
		try {
			parseRunPlan(valid({ steps: [{ cmd: ["x"], timeoutMs: -1 }] }));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RunPlanError);
		expect((caught as RunPlanError).kind).toBe("bad-timeout");
	});
});

describe("dryRun", () => {
	test("lists exact steps with resolved timeouts", () => {
		const plan = parseRunPlan(valid({ steps: [{ cmd: ["a"] }, { cmd: ["b"], timeoutMs: 5 }] }));
		expect(dryRun(plan, "light")).toEqual({
			steps: [
				{ cmd: ["a"], timeoutMs: 60_000 },
				{ cmd: ["b"], timeoutMs: 5 },
			],
		});
	});
});

describe("rehearsePlan", () => {
	test("passes sound plans and reports broken ones", () => {
		expect(rehearsePlan(valid()).ok).toBe(true);
		const broken = rehearsePlan(valid({ steps: [] }));
		expect(broken.ok).toBe(false);
		if (!broken.ok) expect(broken.error).toContain("bad-steps");
	});
});
