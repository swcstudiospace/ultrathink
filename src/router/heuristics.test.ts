// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	containsAny,
	containsKeyword,
	countWords,
	decideHeuristics,
	resolveAvailableTier,
	tierForPhase,
} from "./heuristics.ts";

describe("absorbed heuristics (upstream decideRouting order)", () => {
	test("pin beats every other signal", () => {
		const result = decideHeuristics({
			prompt: "quick brief summary of the design",
			pinnedTier: "medium",
		});
		expect(result.tier).toBe("medium");
		expect(result.rule).toBe("pin");
	});

	test("custom rules: highest-ranked matching rule wins", () => {
		const result = decideHeuristics({
			prompt: "deploy the release",
			rules: [
				{ matches: "deploy", tier: "low" },
				{ matches: ["release"], tier: "high", reason: "releases are high-stakes" },
			],
		});
		expect(result.tier).toBe("high");
		expect(result.isRuleMatched).toBe(true);
		expect(result.reasoning).toBe("releases are high-stakes");
	});

	test("explicit high hints beat explicit low hints", () => {
		const result = decideHeuristics({ prompt: "think hard, but keep it quick" });
		expect(result.tier).toBe("high");
		expect(result.rule).toBe("explicit-high");
	});

	test("explicit low hints → low", () => {
		const result = decideHeuristics({ prompt: "quick brief answer please" });
		expect(result.tier).toBe("low");
		expect(result.rule).toBe("explicit-low");
	});

	test("summary keywords → low, AU spelling included", () => {
		expect(decideHeuristics({ prompt: "Summarise the changelog" }).tier).toBe("low");
		expect(decideHeuristics({ prompt: "Summarize the changelog" }).rule).toBe("summary");
	});

	test("planning keywords → high", () => {
		const result = decideHeuristics({ prompt: "Design the architecture for the new store" });
		expect(result.tier).toBe("high");
		expect(result.rule).toBe("planning");
	});

	test("a plan-execution prompt routes via the plan: context rule, not planning keywords", () => {
		const result = decideHeuristics({
			prompt: "Following the plan: step 3, wire the writer into the handler.",
		});
		expect(result.tier).toBe("medium");
		expect(result.rule).toBe("plan-context");
	});

	test("word-count threshold: ≥120 words → high; planning phase bias lowers it to 80", () => {
		const long = Array.from({ length: 90 }, () => "filler").join(" ");
		expect(decideHeuristics({ prompt: long }).tier).toBe("medium");
		expect(decideHeuristics({ prompt: long, previousPhase: "planning" }).tier).toBe("high");
		const longer = Array.from({ length: 130 }, () => "filler").join(" ");
		expect(decideHeuristics({ prompt: longer }).tier).toBe("high");
	});

	test("four-line prompts → high", () => {
		const result = decideHeuristics({ prompt: "one\ntwo\nthree\nfour" });
		expect(result.tier).toBe("high");
	});

	test("implementation keywords → medium", () => {
		const result = decideHeuristics({ prompt: "Implement the retry wrapper with tests" });
		expect(result.tier).toBe("medium");
		expect(result.rule).toBe("implementation");
	});

	test("short lookups → low; short prompts → low by word count", () => {
		expect(decideHeuristics({ prompt: "which file holds the config?" }).tier).toBe("low");
		expect(decideHeuristics({ prompt: "What port does it listen on?" }).rule).toBe("short-request");
	});

	test("implementation phase bias lowers the low threshold from 12 to 8 words", () => {
		const prompt = "Refactor the session store to persist state safely."; // 8 words + implementation keyword aside, check threshold path separately
		expect(countWords(prompt)).toBe(8);
		const sticky = decideHeuristics({
			prompt: "Pass the token through the handler unchanged now please today.",
			previousPhase: "implementation",
		});
		expect(sticky.tier).toBe("medium");
	});

	test("budget exceeded downgrades high to medium and marks the decision", () => {
		const result = decideHeuristics({ prompt: "Design the architecture", budgetExceeded: true });
		expect(result.tier).toBe("medium");
		expect(result.isBudgetForced).toBe(true);
	});

	test("word-boundary matching: 'writes' does not fire the 'write' keyword", () => {
		expect(containsKeyword("concurrent writes are hard", "write")).toBe(false);
		expect(containsKeyword("write the file", "write")).toBe(true);
		expect(containsKeyword("step by step", "step by step")).toBe(true);
	});

	test("tierForPhase inverts phaseForTier", () => {
		expect(tierForPhase("planning")).toBe("high");
		expect(tierForPhase("implementation")).toBe("medium");
		expect(tierForPhase("lightweight")).toBe("low");
		expect(containsAny("a quick brown fox", ["slow", "quick"])).toBe(true);
		expect(containsAny("a quick brown fox", ["slow", "steady"])).toBe(false);
	});

	test("resolveAvailableTier falls up first, then down", () => {
		expect(resolveAvailableTier({ medium: {} }, "low")).toBe("medium");
		expect(resolveAvailableTier({ high: {} }, "low")).toBe("high");
		expect(resolveAvailableTier({ low: {} }, "high")).toBe("low");
		expect(resolveAvailableTier({ low: {}, medium: {}, high: {} }, "medium")).toBe("medium");
	});
});
