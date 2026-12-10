// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ablateEngagement,
	DEFAULT_ENGAGEMENT,
	ENGAGEMENT_MODES,
	EngagementError,
	type EngagementMode,
	parseEngagementConfig,
	shouldEngagePanel,
} from "./threshold.ts";

describe("parseEngagementConfig", () => {
	test("accepts always with no thresholds", () => {
		expect(DEFAULT_ENGAGEMENT).toEqual({ mode: "always" });
		const modes: EngagementMode[] = [...ENGAGEMENT_MODES];
		expect(modes).toHaveLength(3);
	});

	test("requires thresholds for selective modes", () => {
		expect(parseEngagementConfig({ mode: "tiered", tierThreshold: "T2" })).toEqual({
			mode: "tiered",
			tierThreshold: "T2",
		});
		expect(() => parseEngagementConfig({ mode: "tiered" })).toThrow("missing-threshold");
		expect(() => parseEngagementConfig({ mode: "tiered", tierThreshold: "T9" })).toThrow(
			"missing-threshold",
		);
		expect(parseEngagementConfig({ mode: "driver-triggered", minScoreTrigger: 4 })).toEqual({
			mode: "driver-triggered",
			minScoreTrigger: 4,
		});
		expect(() => parseEngagementConfig({ mode: "driver-triggered" })).toThrow("bad-threshold");
		expect(() => parseEngagementConfig({ mode: "driver-triggered", minScoreTrigger: 6 })).toThrow(
			"bad-threshold",
		);
	});

	test("rejects unknown modes and non-objects", () => {
		expect(() => parseEngagementConfig({ mode: "sometimes" })).toThrow("bad-mode");
		expect(() => parseEngagementConfig(null as never)).toThrow("bad-mode");
	});
});

describe("shouldEngagePanel", () => {
	test("always engages on every tier", () => {
		for (const tier of ["T0", "T1", "T2", "T3"] as const) {
			expect(shouldEngagePanel({ tier }, { mode: "always" })).toBe(true);
		}
	});

	test("tiered engages at or above the threshold", () => {
		const config = { mode: "tiered" as const, tierThreshold: "T2" as const };
		expect(shouldEngagePanel({ tier: "T1" }, config)).toBe(false);
		expect(shouldEngagePanel({ tier: "T2" }, config)).toBe(true);
		expect(shouldEngagePanel({ tier: "T3" }, config)).toBe(true);
	});

	test("tiered fail-closes to engaged on an unknown runtime tier", () => {
		const config = { mode: "tiered" as const, tierThreshold: "T3" as const };
		expect(shouldEngagePanel({ tier: "nope" as never }, config)).toBe(true);
		expect(shouldEngagePanel({ tier: "toString" as never }, config)).toBe(true);
		expect(shouldEngagePanel({ tier: "constructor" as never }, config)).toBe(true);
		expect(() => parseEngagementConfig({ mode: "tiered", tierThreshold: "toString" })).toThrow(
			"missing-threshold",
		);
	});

	test("driver-triggered engages below the trigger and fail-closes without a score", () => {
		const config = { mode: "driver-triggered" as const, minScoreTrigger: 4 };
		expect(shouldEngagePanel({ tier: "T0" }, config, 3.5)).toBe(true);
		expect(shouldEngagePanel({ tier: "T0" }, config, 4)).toBe(false);
		expect(shouldEngagePanel({ tier: "T0" }, config, 5)).toBe(false);
		expect(shouldEngagePanel({ tier: "T0" }, config)).toBe(true);
		expect(shouldEngagePanel({ tier: "T0" }, config, Number.NaN)).toBe(true);
	});
});

describe("ablateEngagement", () => {
	test("replays observations under each policy", () => {
		const observations = [
			{ tier: "T3" as const, driverScore: 5, meanPrecision: 0.9, cost: 100 },
			{ tier: "T1" as const, driverScore: 3, meanPrecision: 0.5, cost: 200 },
			{ tier: "T0" as const, meanPrecision: 0.8, cost: 50 },
		];
		const rows = ablateEngagement(observations, [
			{ mode: "always" },
			{ mode: "tiered", tierThreshold: "T2" as const },
			{ mode: "driver-triggered", minScoreTrigger: 4 },
		]);
		const [always, tiered, triggered] = rows;
		expect(always).toMatchObject({ policy: "always", engaged: 3, skipped: 0, totalCost: 350 });
		expect(always?.meanPrecision).toBeCloseTo((0.9 + 0.5 + 0.8) / 3);
		expect(tiered).toMatchObject({ policy: "tiered>=T2", engaged: 1, skipped: 2, totalCost: 100 });
		expect(triggered).toMatchObject({ policy: "driver<4", engaged: 2, skipped: 1 });
		expect(tiered).toMatchObject({ coverage: 1 / 3 });
		expect(always).toMatchObject({ coverage: 1 });
		expect(triggered).toMatchObject({ coverage: 2 / 3 });
	});

	test("empty engagement scores perfect precision at zero cost", () => {
		const [row] = ablateEngagement([], [{ mode: "tiered", tierThreshold: "T3" as const }]);
		expect(row).toMatchObject({ engaged: 0, meanPrecision: 1, totalCost: 0, coverage: 1 });
	});

	test("errors carry the engagement kind", () => {
		let caught: unknown;
		try {
			parseEngagementConfig({ mode: "nope" });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(EngagementError);
		expect((caught as EngagementError).kind).toBe("bad-mode");
	});
});
