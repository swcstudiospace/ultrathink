// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ambiguityRadar,
	ambiguitySignals,
	renderSpecQuality,
	scoreSpec,
	SPEC_QUALITY_BAR,
} from "./spec-quality.ts";

const GOOD_SPEC = `<UPLIFTED_PROMPT>
<SYSTEM_ROLE>You are the build agent.</SYSTEM_ROLE>
<CONTEXT>The repo is claude-ultrathink on Texas.</CONTEXT>
<SCOPE>Build the readiness oracle in src/ship/readiness.ts.</SCOPE>
<CONSTRAINTS>No new dependencies. Realm stays off.</CONSTRAINTS>
<ACCEPTANCE_CRITERIA>
- The module \`src/ship/readiness.ts\` exists and exports assessReadiness.
- All 18 readiness tests pass.
- The verdict comment renders a line containing \`Ship readiness:\`.
</ACCEPTANCE_CRITERIA>
<OUT_OF_SCOPE>Deploying the host.</OUT_OF_SCOPE>
<ASSUMPTIONS>The ledger shape is stable.</ASSUMPTIONS>
<AMBIGUITIES>None recorded.</AMBIGUITIES>
</UPLIFTED_PROMPT>`;

const BAD_SPEC = `<UPLIFTED_PROMPT>
<SYSTEM_ROLE>Agent.</SYSTEM_ROLE>
<SCOPE>Fix the thing somehow, TBD, and handle errors as appropriate etc.</SCOPE>
<ACCEPTANCE_CRITERIA>
- It works well.
- Users are happy?
</ACCEPTANCE_CRITERIA>
</UPLIFTED_PROMPT>`;

describe("scoreSpec (feature 5)", () => {
	test("a complete, concrete spec clears the bar", () => {
		const quality = scoreSpec(GOOD_SPEC);
		expect(quality.completeness).toBe(1);
		expect(quality.testability).toBe(1);
		expect(quality.belowBar).toBe(false);
		expect(quality.overall).toBeGreaterThanOrEqual(SPEC_QUALITY_BAR);
	});

	test("a hedged, incomplete spec falls below the bar with directives", () => {
		const quality = scoreSpec(BAD_SPEC);
		expect(quality.belowBar).toBe(true);
		expect(quality.completeness).toBeLessThan(0.6);
		expect(quality.directives.join(" ")).toContain("CONSTRAINTS");
		expect(quality.directives.join(" ")).toContain("TBD");
	});

	test("signals name the section and the hedge", () => {
		const signals = ambiguitySignals(BAD_SPEC);
		const kinds = signals.map((s) => s.kind).join(" ");
		expect(kinds).toContain("TBD placeholder");
		expect(kinds).toContain("unresolved question");
		expect(signals.every((s) => s.section.length > 0)).toBe(true);
	});

	test("ambiguities recorded in AMBIGUITIES are not defects", () => {
		const signals = ambiguitySignals(GOOD_SPEC);
		expect(signals.filter((s) => s.section === "AMBIGUITIES")).toEqual([]);
	});

	test("is deterministic and renders one line", () => {
		expect(scoreSpec(GOOD_SPEC)).toEqual(scoreSpec(GOOD_SPEC));
		expect(renderSpecQuality(scoreSpec(GOOD_SPEC))).toContain("Spec quality");
	});
});

describe("ambiguityRadar (feature 6)", () => {
	test("every question carries a default — asking never blocks", () => {
		const questions = ambiguityRadar(BAD_SPEC);
		expect(questions.length).toBeGreaterThan(0);
		expect(questions.every((q) => q.defaultAnswer.length > 0)).toBe(true);
	});

	test("operative-section signals rank high, ahead of medium", () => {
		const questions = ambiguityRadar(BAD_SPEC);
		const firstMedium = questions.findIndex((q) => q.impact === "medium");
		const lastHigh = questions.map((q) => q.impact).lastIndexOf("high");
		if (firstMedium >= 0 && lastHigh >= 0) expect(lastHigh).toBeLessThan(firstMedium);
	});

	test("a clean spec yields at most the recorded-ambiguity questions", () => {
		const questions = ambiguityRadar(GOOD_SPEC);
		expect(questions.filter((q) => q.impact === "high")).toEqual([]);
	});
});
