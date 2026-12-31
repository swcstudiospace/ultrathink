// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { cacheReport, lintStablePrefix, structurePrompt } from "./prompt-cache.ts";

describe("structurePrompt (feature 17)", () => {
	test("empty SEGMENTS are dropped, not just empty lists (F-8)", () => {
		const prompt = structurePrompt(["", "ROLE"], ["diff"]);
		expect(prompt.text).toBe("ROLE\ndiff");
	});

	test("an empty prefix produces no leading newline (F-5)", () => {
		const prompt = structurePrompt([], ["only volatile"]);
		expect(prompt.text).toBe("only volatile");
	});

	test("stable segments form the prefix; volatile ones the suffix", () => {
		const prompt = structurePrompt(["ROLE", "RULES"], ["today's diff"]);
		expect(prompt.prefix).toBe("ROLE\nRULES");
		expect(prompt.text).toBe("ROLE\nRULES\ntoday's diff");
	});
});

describe("lintStablePrefix", () => {
	test("a timestamp in the stable prefix is flagged — it would poison the cache", () => {
		const findings = lintStablePrefix("Generated at 2026-12-31T10:00 for the run");
		expect(findings.map((f) => f.label)).toContain("a timestamp");
	});

	test("a clean stable prefix lints clean", () => {
		expect(lintStablePrefix("You are the review panel. Rules follow.")).toEqual([]);
	});
});

describe("cacheReport", () => {
	test("per-run and aggregate hit rates from provider records", () => {
		const report = cacheReport([
			{ runId: "r1", cacheReadTokens: 800, inputTokens: 1000 },
			{ runId: "r2", cacheReadTokens: 200, inputTokens: 1000 },
			{ runId: "r3", cacheReadTokens: null, inputTokens: 500 },
		]);
		expect(report.perRun[0]!.hitRate).toBe(0.8);
		expect(report.perRun[2]!.hitRate).toBeNull();
		expect(report.overallHitRate).toBe(0.5);
		expect(report.runsWithData).toBe(2);
	});

	test("no cache data anywhere: the aggregate is null, never a fabricated zero", () => {
		const report = cacheReport([{ runId: "r1", cacheReadTokens: null, inputTokens: 100 }]);
		expect(report.overallHitRate).toBeNull();
	});
});
