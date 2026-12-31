// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { judgeStrategies, judgeStrategy } from "./evidence.ts";

describe("judgeStrategy (feature 16)", () => {
	test("adopts on evidence: real saving, enough runs, quality green", () => {
		const verdict = judgeStrategy({
			repo: "swc/ultrathink",
			strategy: "elision",
			baselineTokens: 10000,
			strategyTokens: 7000,
			qualityGate: "pass",
			runs: 8,
		});
		expect(verdict.verdict).toBe("adopt");
		expect(verdict.savingFraction).toBe(0.3);
	});

	test("a quality failure rejects outright, whatever the saving", () => {
		const verdict = judgeStrategy({
			repo: "swc/ultrathink",
			strategy: "aggressive-compaction",
			baselineTokens: 10000,
			strategyTokens: 4000,
			qualityGate: "fail",
			runs: 20,
		});
		expect(verdict.verdict).toBe("reject");
		expect(verdict.basis).toContain("quality gate FAILED");
	});

	test("two enthusiastic trials are anecdote, not evidence", () => {
		const verdict = judgeStrategy({
			repo: "swc/other",
			strategy: "elision",
			baselineTokens: 10000,
			strategyTokens: 5000,
			qualityGate: "pass",
			runs: 2,
		});
		expect(verdict.verdict).toBe("insufficient-evidence");
	});

	test("a saving below the bar is rejected as not worth the risk", () => {
		const verdict = judgeStrategy({
			repo: "swc/other",
			strategy: "normalisation",
			baselineTokens: 10000,
			strategyTokens: 9700,
			qualityGate: "pass",
			runs: 12,
		});
		expect(verdict.verdict).toBe("reject");
	});

	test("a 9.96% saving fails the 10% bar — rounding never promotes it (F-4)", () => {
		const verdict = judgeStrategy({
			repo: "swc/edge",
			strategy: "elision",
			baselineTokens: 10000,
			strategyTokens: 9004,
			qualityGate: "pass",
			runs: 10,
		});
		expect(verdict.verdict).toBe("reject");
	});

	test("malformed trial data fails closed — a NaN trial adopts nothing (F-7)", () => {
		const verdict = judgeStrategy({
			repo: "swc/edge",
			strategy: "elision",
			baselineTokens: Number.NaN,
			strategyTokens: 10,
			qualityGate: "pass",
			runs: 10,
		});
		expect(verdict.verdict).toBe("insufficient-evidence");
		expect(verdict.basis).toContain("malformed");
	});

	test("evidence is per repo: the same strategy earns different verdicts", () => {
		const verdicts = judgeStrategies([
			{
				repo: "swc/a",
				strategy: "elision",
				baselineTokens: 1000,
				strategyTokens: 700,
				qualityGate: "pass",
				runs: 9,
			},
			{
				repo: "swc/b",
				strategy: "elision",
				baselineTokens: 1000,
				strategyTokens: 700,
				qualityGate: "not-run",
				runs: 9,
			},
		]);
		expect(verdicts[0]!.verdict).toBe("adopt");
		expect(verdicts[1]!.verdict).toBe("insufficient-evidence");
	});
});
