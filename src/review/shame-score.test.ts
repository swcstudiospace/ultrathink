// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	diffHashFor,
	promptHashFor,
	validateArtifact,
	type ReviewArtifact,
} from "./artifact-store.ts";
import type { CalibrationRecord } from "./calibration.ts";
import {
	checkSycophancyGuard,
	ledgerCalibrationFactor,
	renderShameBreakdown,
	scoreShame,
	SHAME_INDEX_VERSION,
	type ShameFindingInput,
} from "./shame-score.ts";

const CARDS: ShameFindingInput[] = [
	{ id: "c1", severity: "blocker", proof: "supported", category: "correctness" },
	{ id: "c2", severity: "major", proof: "unproven", category: "security" },
	{ id: "c3", severity: "minor", proof: "refuted", category: "style" },
	{ id: "c4", severity: "advisory", proof: "supported", category: "docs" },
	{ id: "c5", severity: "major", proof: "speculative", category: "correctness" },
];

describe("shame_index.v1 arithmetic", () => {
	test("weights and proof factors apply per finding", () => {
		const result = scoreShame(CARDS);
		const byId = new Map(result.lines.map((line) => [line.id, line]));
		expect(byId.get("c1")?.deduction).toBe(2.0);
		expect(byId.get("c2")?.deduction).toBeCloseTo(0.45);
		expect(byId.get("c3")?.deduction).toBe(0);
		expect(byId.get("c4")?.deduction).toBe(0);
		expect(byId.get("c5")?.deduction).toBe(0);
		expect(byId.get("c5")?.excluded).toBe(true);
		expect(result.excludedCount).toBe(1);
		expect(result.totalDeductions).toBeCloseTo(2.45);
		expect(result.score).toBeCloseTo(2.55);
		expect(result.version).toBe(SHAME_INDEX_VERSION);
	});

	test("breakdown arithmetic sums to the verdict", () => {
		const result = scoreShame(CARDS);
		const summed = result.base - result.totalDeductions + result.bonusTotal;
		expect(summed).toBeCloseTo(result.rawScore);
		expect(result.rawScore).toBeCloseTo(result.score);
		const lineSum = result.lines.reduce((sum, line) => sum + line.deduction, 0);
		expect(lineSum).toBeCloseTo(result.totalDeductions);
	});

	test("score clamps to 0..5", () => {
		expect(scoreShame([]).score).toBe(5);
		const manyBlockers = Array.from({ length: 5 }, (_, i) => ({
			id: `b${i}`,
			severity: "blocker" as const,
			proof: "supported" as const,
		}));
		expect(scoreShame(manyBlockers).score).toBe(0);
	});
});

describe("determinism", () => {
	test("same cards always produce the same score (offline replay)", () => {
		const first = scoreShame(CARDS);
		const replayed = JSON.parse(JSON.stringify(scoreShame(CARDS))) as unknown;
		expect(replayed).toEqual(first);
		const reorderedKeys = CARDS.map((card) => ({
			proof: card.proof,
			severity: card.severity,
			category: card.category,
			id: card.id,
		})) as ShameFindingInput[];
		expect(scoreShame(reorderedKeys)).toEqual(first);
	});
});

describe("sycophancy guard", () => {
	test("proved finding with arithmetic score >= 4 is capped below 4", () => {
		// minor supported: 5 - 0.15 = 4.85 arithmetically, but a proved finding
		// contradicts a "clean" >= 4 claim.
		const result = scoreShame([{ severity: "minor", proof: "supported" }]);
		expect(result.rawScore).toBeCloseTo(4.85);
		expect(result.sycophancyCapped).toBe(true);
		expect(result.score).toBeLessThan(4);
		expect(result.guardReason).toContain("proved");
	});

	test("praise-only + score >= 4 fixture fails the guard", () => {
		// Praise-only cards (no weighted proved finding) with a glowing claim pass
		// only when nothing proved stands; a proved minor makes the >= 4 claim fail.
		const praiseOnly: ShameFindingInput[] = [
			{ severity: "advisory", proof: "supported", message: "nice refactor" },
		];
		expect(checkSycophancyGuard(praiseOnly, 5).ok).toBe(true);
		const withProved: ShameFindingInput[] = [
			...praiseOnly,
			{ severity: "minor", proof: "supported", message: "off-by-one in retry loop" },
		];
		const guard = checkSycophancyGuard(withProved, 4.5);
		expect(guard.ok).toBe(false);
		expect(guard.reason).toContain("score >= 4 blocked");
		expect(scoreShame(withProved).score).toBeLessThan(4);
	});

	test("claims below 4 and empty cards are allowed", () => {
		expect(checkSycophancyGuard(CARDS, 3.9).ok).toBe(true);
		expect(checkSycophancyGuard([], 5).ok).toBe(true);
		const result = scoreShame([]);
		expect(result.sycophancyCapped).toBe(false);
		expect(result.guardReason).toBeNull();
	});
});

describe("calibration hook", () => {
	test("default calibration factor is 1.0", () => {
		const result = scoreShame(CARDS);
		for (const line of result.lines) {
			if (!line.excluded) expect(line.calibrationFactor).toBe(1);
		}
	});

	test("injected factor multiplies the proof factor per category", () => {
		const result = scoreShame(CARDS, {
			calibrationFactor: (category) => (category === "security" ? 0.5 : 1.0),
		});
		const security = result.lines.find((line) => line.id === "c2");
		expect(security?.deduction).toBeCloseTo(0.225);
		expect(result.totalDeductions).toBeCloseTo(2.225);
	});

	test("ineligible ledger keeps the factor at 1.0; eligible ledger applies precision", () => {
		let n = 0;
		const record = (outcome: "accepted" | "rejected"): CalibrationRecord => ({
			headSha: (n++).toString(16).padStart(7, "0"),
			predictedConfidence: 0.9,
			outcome,
			source: "muse",
			model: "muse-ember-1.0",
		});
		const thin = [record("accepted")];
		expect(ledgerCalibrationFactor(thin)("anything")).toBe(1.0);
		const eligible = [
			...Array.from({ length: 18 }, () => record("accepted")),
			...Array.from({ length: 2 }, () => record("rejected")),
		];
		expect(ledgerCalibrationFactor(eligible)("anything")).toBeCloseTo(0.9);
		expect(ledgerCalibrationFactor(eligible, { security: 0.5 })("security")).toBeCloseTo(0.5);
		const scored = scoreShame(CARDS, { calibrationFactor: ledgerCalibrationFactor(eligible) });
		expect(scored.totalDeductions).toBeCloseTo(2.45 * 0.9);
	});
});

describe("breakdown rendering", () => {
	test("renders base, per-finding deductions, and the verdict", () => {
		const text = renderShameBreakdown(scoreShame(CARDS));
		expect(text).toContain("shame_index.v1");
		expect(text).toContain("c1");
		expect(text).toContain("2.00");
		expect(text).toContain("score: 2.55");
	});
});

describe("artifact store compatibility", () => {
	const base: ReviewArtifact = {
		headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		diffHash: diffHashFor("diff"),
		score: 92,
		confidence: 0.87,
		model: "muse-ember-1.0",
		policyVersion: "policy-v3",
		promptHash: promptHashFor("review this diff"),
		findings: [],
		hitlQuestions: [],
		verdict: "pass",
		at: "2026-12-01T10:00:00.000Z",
	};

	test("artifacts without shame still validate (backward compatible)", () => {
		expect(validateArtifact(base)).toEqual([]);
	});

	test("artifacts with a shame score validate and round-trip", () => {
		const withShame: ReviewArtifact = { ...base, shame: scoreShame(CARDS) };
		expect(validateArtifact(withShame)).toEqual([]);
		const restored = JSON.parse(JSON.stringify(withShame)) as ReviewArtifact;
		expect(restored.shame?.version).toBe(SHAME_INDEX_VERSION);
		expect(restored.shame?.score).toBeCloseTo(2.55);
	});

	test("a malformed shame score fails validation", () => {
		const bad = { ...base, shame: { version: "v9", score: 99 } };
		const failures = validateArtifact(bad);
		expect(failures.some((f) => f.startsWith("shame."))).toBe(true);
	});
});
