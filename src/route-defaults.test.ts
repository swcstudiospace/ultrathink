// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	MUSE_CLIENT_MODEL,
	MUSE_TIER_MODELS,
	ROUTE_DEFAULT_MODELS,
	ROUTE_LOW_CONFIDENCE_THRESHOLD,
	ROUTE_REPEATED_FAILURE_ROUNDS,
	type MuseTier,
	type RouteReason,
	type RouteRequest,
	type RouteRequestClass,
	resolveMuseRoute,
	routeFallbackModels,
} from "./route-defaults.ts";

describe("tier models", () => {
	test("pins the three tier wire models", () => {
		expect(MUSE_TIER_MODELS.pro).toBe("muse-wonder-full-1.0");
		expect(MUSE_TIER_MODELS.default).toBe("muse-ember-1.0");
		expect(MUSE_TIER_MODELS.budget).toBe("muse-spark-1.3-contributor");
	});

	test("budget reuses the muse route default so Spark has one source", () => {
		expect(MUSE_TIER_MODELS.budget).toBe(ROUTE_DEFAULT_MODELS.muse);
	});

	test("the client-selected model is the Default tier model", () => {
		expect(MUSE_CLIENT_MODEL).toBe(MUSE_TIER_MODELS.default);
	});

	test("the tier map is frozen", () => {
		expect(Object.isFrozen(MUSE_TIER_MODELS)).toBe(true);
	});
});

describe("fallback order", () => {
	test("walks down Wonder -> Ember -> Spark and never up", () => {
		expect(routeFallbackModels("pro")).toEqual(["muse-ember-1.0", "muse-spark-1.3-contributor"]);
		expect(routeFallbackModels("default")).toEqual(["muse-spark-1.3-contributor"]);
		expect(routeFallbackModels("budget")).toEqual([]);
	});
});

describe("resolveMuseRoute: request class", () => {
	test("subagent work serves Budget regardless of signals", () => {
		const d = resolveMuseRoute({ requestClass: "subagent", confidence: 0.99, highStakes: true });
		expect(d.tier).toBe("budget");
		expect(d.model).toBe("muse-spark-1.3-contributor");
		expect(d.reason).toBe("request-class");
		expect(d.fallbackModels).toEqual([]);
	});

	test("background work serves Budget", () => {
		const d = resolveMuseRoute({ requestClass: "background" });
		expect(d.tier).toBe("budget");
		expect(d.reason).toBe("request-class");
	});
});

describe("resolveMuseRoute: primary work", () => {
	test("routine primary work stays on Default with Spark as its only fallback", () => {
		const d = resolveMuseRoute({ requestClass: "primary" });
		expect(d.tier).toBe("default");
		expect(d.model).toBe("muse-ember-1.0");
		expect(d.reason).toBe("routine");
		expect(d.fallbackModels).toEqual(["muse-spark-1.3-contributor"]);
	});

	test("high confidence does not demote primary work to Budget", () => {
		const d = resolveMuseRoute({ requestClass: "primary", confidence: 1 });
		expect(d.tier).toBe("default");
		expect(d.reason).toBe("routine");
	});

	test("confidence at the threshold stays on Default; just under it escalates", () => {
		expect(
			resolveMuseRoute({ requestClass: "primary", confidence: ROUTE_LOW_CONFIDENCE_THRESHOLD })
				.tier,
		).toBe("default");
		const d = resolveMuseRoute({
			requestClass: "primary",
			confidence: ROUTE_LOW_CONFIDENCE_THRESHOLD - 0.01,
		});
		expect(d.tier).toBe("pro");
		expect(d.model).toBe("muse-wonder-full-1.0");
		expect(d.reason).toBe("low-confidence");
		expect(d.fallbackModels).toEqual(["muse-ember-1.0", "muse-spark-1.3-contributor"]);
	});

	test("zero confidence escalates", () => {
		expect(resolveMuseRoute({ requestClass: "primary", confidence: 0 }).reason).toBe(
			"low-confidence",
		);
	});

	test("failed rounds at the cap escalate; one short does not", () => {
		expect(
			resolveMuseRoute({ requestClass: "primary", failedRounds: ROUTE_REPEATED_FAILURE_ROUNDS - 1 })
				.tier,
		).toBe("default");
		const d = resolveMuseRoute({
			requestClass: "primary",
			failedRounds: ROUTE_REPEATED_FAILURE_ROUNDS,
		});
		expect(d.tier).toBe("pro");
		expect(d.reason).toBe("repeated-failures");
	});

	test("high-stakes work escalates even with high confidence and no failures", () => {
		const d = resolveMuseRoute({
			requestClass: "primary",
			confidence: 0.95,
			failedRounds: 0,
			highStakes: true,
		});
		expect(d.tier).toBe("pro");
		expect(d.reason).toBe("high-stakes");
	});

	test("escalation precedence: high-stakes, then repeated failures, then low confidence", () => {
		expect(
			resolveMuseRoute({
				requestClass: "primary",
				confidence: 0.1,
				failedRounds: 5,
				highStakes: true,
			}).reason,
		).toBe("high-stakes");
		expect(
			resolveMuseRoute({ requestClass: "primary", confidence: 0.1, failedRounds: 5 }).reason,
		).toBe("repeated-failures");
	});
});

describe("resolveMuseRoute: decision table", () => {
	const cases: { request: RouteRequest; tier: MuseTier; reason: RouteReason }[] = [
		{ request: { requestClass: "primary" }, tier: "default", reason: "routine" },
		{
			request: { requestClass: "primary", confidence: 0.9, failedRounds: 1 },
			tier: "default",
			reason: "routine",
		},
		{
			request: { requestClass: "primary", confidence: 0.2 },
			tier: "pro",
			reason: "low-confidence",
		},
		{
			request: { requestClass: "primary", failedRounds: 3 },
			tier: "pro",
			reason: "repeated-failures",
		},
		{ request: { requestClass: "primary", highStakes: true }, tier: "pro", reason: "high-stakes" },
		{
			request: { requestClass: "subagent", confidence: 0.2 },
			tier: "budget",
			reason: "request-class",
		},
		{
			request: { requestClass: "background", highStakes: true },
			tier: "budget",
			reason: "request-class",
		},
	];
	for (const { request, tier, reason } of cases) {
		test(`${request.requestClass} -> ${tier} (${reason})`, () => {
			const d = resolveMuseRoute(request);
			expect(d.tier).toBe(tier);
			expect(d.reason).toBe(reason);
			expect(d.model).toBe(MUSE_TIER_MODELS[tier]);
		});
	}

	test("every request class resolves", () => {
		const classes: RouteRequestClass[] = ["primary", "subagent", "background"];
		for (const requestClass of classes) {
			expect(resolveMuseRoute({ requestClass }).tier).toBe(
				requestClass === "primary" ? "default" : "budget",
			);
		}
	});
});

describe("resolveMuseRoute: invalid signals fail closed", () => {
	test("confidence outside [0, 1] throws", () => {
		expect(() => resolveMuseRoute({ requestClass: "primary", confidence: 1.5 })).toThrow(
			RangeError,
		);
		expect(() => resolveMuseRoute({ requestClass: "primary", confidence: -0.1 })).toThrow(
			RangeError,
		);
		expect(() => resolveMuseRoute({ requestClass: "primary", confidence: Number.NaN })).toThrow(
			RangeError,
		);
	});

	test("negative or fractional failed rounds throw", () => {
		expect(() => resolveMuseRoute({ requestClass: "primary", failedRounds: -1 })).toThrow(
			RangeError,
		);
		expect(() => resolveMuseRoute({ requestClass: "primary", failedRounds: 1.5 })).toThrow(
			RangeError,
		);
	});
});
