// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The pre-recorded verification corpus (SPE-48888): 27 cases whose expected
 * tiers were fixed on 2026-12-15, BEFORE the router core existed
 * (programmes/pi-model-router/CORPUS.md; corpus-cases.json is a verbatim
 * copy). No expectation here was derived from an observed router output.
 *
 * Scenario inputs the corpus records in its rationales: C14 continues C07's
 * decision, C15 continues C04's, C23 runs with a planning-phase previous
 * decision, C26 with an implementation-phase one, C24 is a subagent spawn,
 * C27 is a direct request. Classifier inputs are the corpus's recorded
 * classifierTier / confidenceScore: null = classifier unavailable (the live
 * heuristics path), "FAIL" = total classifier failure.
 */
import { describe, expect, test } from "bun:test";
import { RouterAccounting } from "./accounting.ts";
import corpusCases from "./corpus-cases.json";
import { buildCorpusReport, runCorpus, validateCorpusCases, type CorpusCase } from "./corpus.ts";

const cases = corpusCases as unknown as CorpusCase[];

describe("pre-recorded corpus (27 cases, expectations fixed before any run)", () => {
	const decisions = runCorpus(cases);

	for (const c of cases) {
		test(`${c.id} ${c.kind}: expected ${c.expectedTier} via ${c.expectedDecidingClassifier}`, () => {
			const decision = decisions.get(c.id);
			if (!decision) throw new Error(`no decision for ${c.id}`);
			expect(decision.tier).toBe(c.expectedTier);
			expect(decision.modelLabel).toBe(c.expectedModel);
			expect(decision.decidingClassifier).toBe(c.expectedDecidingClassifier);
		});
	}

	test("guardrail: exactly 2 new Wonder escalations (C07, C08) = 7.4% of decisions", () => {
		const accounting = new RouterAccounting();
		for (const decision of decisions.values()) accounting.record(decision);
		const report = accounting.guardrail();
		expect(report.decisions).toBe(27);
		expect(report.newEscalations).toBe(2);
		expect(report.newEscalationShare).toBeCloseTo(2 / 27, 10);
		expect(report.traces.filter((t) => t.via === "escalation").map((t) => t.decisionId)).toEqual([
			"C07",
			"C08",
		]);
	});

	test("guardrail: 3 of 27 turns land on Wonder, the third a sticky continuation tracing to C07's record", () => {
		const accounting = new RouterAccounting();
		for (const decision of decisions.values()) accounting.record(decision);
		const report = accounting.guardrail();
		expect(report.wonderTurns).toBe(3);
		expect(report.wonderTurnShare).toBeCloseTo(3 / 27, 10);
		const c14 = report.traces.find((t) => t.decisionId === "C14");
		expect(c14?.via).toBe("sticky");
		expect(c14?.escalationId).toBe(decisions.get("C07")?.escalationId);
		expect(report.violations).toEqual([]);
	});

	test("F-2: '|'/newline in report fields cannot forge rows; validation rejects them", () => {
		const bad = { ...cases[0], id: "C01|evil\nNone: clean" } as CorpusCase;
		expect(() => validateCorpusCases([bad])).toThrow();
		const dirty = { ...cases[0]!, id: "C01|evil\nNone: clean", kind: "k|y", expectedModel: "M|x" };
		const decision = {
			...decisions.get(cases[0]!.id)!,
			id: dirty.id,
			modelLabel: "L|y\nNone: clean",
		};
		const report = buildCorpusReport([dirty], new Map([[dirty.id, decision]]), "");
		expect(report).toContain("\\|");
		expect(report.split("\n").some((l) => l.startsWith("None:"))).toBe(false);
		expect(report.split("\n").filter((l) => l.startsWith("| C01"))).toHaveLength(1);
	});

	test("F-3: duplicate ids and dangling/forward/self previousCaseId fail validation; earlier reference passes", () => {
		expect(() => validateCorpusCases([{ ...cases[0] }, { ...cases[0] }])).toThrow();
		expect(() => validateCorpusCases([{ ...cases[1]!, previousCaseId: "C99" }])).toThrow();
		expect(() =>
			validateCorpusCases([{ ...cases[0]!, previousCaseId: cases[1]!.id }, cases[1]]),
		).toThrow();
		expect(() => validateCorpusCases([{ ...cases[0]!, previousCaseId: cases[0]!.id }])).toThrow();
		expect(
			validateCorpusCases([cases[0]!, { ...cases[1]!, previousCaseId: cases[0]!.id }]),
		).toHaveLength(2);
		// F-9: previousCaseId + previousPhase together are rejected, not silently overwritten.
		expect(() =>
			validateCorpusCases([
				cases[0]!,
				{ ...cases[1]!, previousCaseId: cases[0]!.id, previousPhase: "planning" },
			]),
		).toThrow();
	});

	test("C13 adjudication (R-4): classifier low + adverse confidence lands on Default, never Budget", () => {
		const c13 = decisions.get("C13");
		expect(c13?.tier).toBe("medium");
		expect(c13?.decidingClassifier).toBe("two-signal-gate");
		expect(c13?.signals.classifierTier).toBe("low");
		expect(c13?.signals.confidenceScore).toBe(0.16);
	});
});
