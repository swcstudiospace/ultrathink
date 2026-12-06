// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	parseStoredText,
	serializeStored,
	wrapArtifact,
	type ReviewArtifact,
} from "./artifact-store.ts";
import type { CalibrationRecord } from "./calibration.ts";
import {
	CONFIDENCE_SCORE_VERSION,
	ULTRATHINK_CHECK_NAME,
	adversaryTierForCard,
	computeConfidenceScore,
	proofStatusForCard,
	renderConfidenceSummary,
	shameSeverityForCard,
	type ConfidenceClauseId,
	type ConfidenceFindingInput,
	type ConfidenceScoreInput,
	type ConfidenceScoreResult,
	type GauntletStatus,
} from "./confidence-score.ts";
import { parseFindingCards, type FindingCard } from "./finding-card.ts";

const DIFF_HASH = "a".repeat(64);

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "F1",
		claim: "unchecked input reaches the sink",
		file: "src/x.ts",
		lines: [3, 3],
		snippet: "sink(req.body);",
		category: "security",
		impact: "high",
		evidence_type: "llm_assertion",
		speculative: false,
		...overrides,
	};
}

function card(overrides: Record<string, unknown> = {}): FindingCard {
	const parsed = parseFindingCards(JSON.stringify({ findings: [entry(overrides)] }));
	if (!parsed.ok) throw new Error(`card fixture failed to parse: ${parsed.error}`);
	const found = [...parsed.findings, ...parsed.speculative][0];
	if (!found) throw new Error("card fixture produced no card");
	return found;
}

function finding(
	overrides: Record<string, unknown> = {},
	gauntletStatus?: GauntletStatus,
): ConfidenceFindingInput {
	return { card: card(overrides), ...(gauntletStatus ? { gauntletStatus } : {}) };
}

function baseInput(overrides: Partial<ConfidenceScoreInput> = {}): ConfidenceScoreInput {
	return {
		identity: {
			headSha: "abc1234",
			baseSha: "def4567",
			diffHash: DIFF_HASH,
			currentHeadSha: "abc1234",
			computedDiffHash: DIFF_HASH,
		},
		claimedScore: 5,
		modelConfidence: 0.9,
		model: "muse-spark-1.3-contributor",
		findings: [],
		coverage: {
			filesInDiff: 2,
			filesReviewed: 2,
			diffBytes: 100,
			llmSkipped: false,
			gauntletDegraded: false,
		},
		deterministicGates: [
			{ name: "check", ran: true, passed: true },
			{ name: "test", ran: true, passed: true },
		],
		blockingQuestions: [],
		ledger: [],
		...overrides,
	};
}

function failedClauses(result: ConfidenceScoreResult): ConfidenceClauseId[] {
	return result.clauses.filter((c) => !c.passed).map((c) => c.id);
}

/** 20 labels at 0.9 confidence, 18 positive: precision 0.9 and ECE 0, so the gate is eligible. */
function eligibleLedger(): CalibrationRecord[] {
	return Array.from(
		{ length: 20 },
		(_, i): CalibrationRecord => ({
			headSha: String(i).padStart(40, "0"),
			predictedConfidence: 0.9,
			outcome: i < 18 ? "accepted" : "rejected",
			source: "muse",
			model: "muse-spark-1.3-contributor",
			labelledAt: "2026-12-05T00:00:00Z",
		}),
	);
}

describe("adapter mapping", () => {
	test("severity maps critical/high/medium/low to blocker/major/minor/advisory", () => {
		expect(shameSeverityForCard(card({ evidence_type: "static" }))).toBe("blocker");
		expect(
			shameSeverityForCard(
				card({ category: "correctness", impact: "medium", evidence_type: "static" }),
			),
		).toBe("major");
		expect(
			shameSeverityForCard(
				card({ category: "performance", impact: "medium", evidence_type: "static" }),
			),
		).toBe("minor");
		expect(
			shameSeverityForCard(
				card({ category: "maintainability", impact: "medium", evidence_type: "static" }),
			),
		).toBe("advisory");
	});

	test("proof never trusts model evidence and follows the gauntlet outcome", () => {
		const scored = card({ evidence_type: "test" });
		expect(proofStatusForCard(scored)).toBe("unproven");
		expect(proofStatusForCard(scored, "proven")).toBe("supported");
		expect(proofStatusForCard(scored, "refuted")).toBe("refuted");
		expect(proofStatusForCard(scored, "unproven")).toBe("unproven");
		expect(proofStatusForCard(scored, "degraded")).toBe("unproven");
		expect(proofStatusForCard(card({ speculative: true }), "proven")).toBe("speculative");
	});

	test("adversary tier follows mapped severity, speculative first", () => {
		expect(adversaryTierForCard(card({ evidence_type: "static" }))).toBe("blocker");
		expect(
			adversaryTierForCard(
				card({ category: "performance", impact: "medium", evidence_type: "static" }),
			),
		).toBe("minor");
		expect(
			adversaryTierForCard(
				card({ category: "maintainability", impact: "medium", evidence_type: "static" }),
			),
		).toBe("advisory");
		expect(adversaryTierForCard(card({ speculative: true }))).toBe("speculative");
	});
});

describe("computeConfidenceScore", () => {
	test("a clean run is 5/5 and discloses advisory and speculative cards", () => {
		const result = computeConfidenceScore(
			baseInput({
				findings: [
					finding(
						{ id: "A1", category: "maintainability", impact: "medium", evidence_type: "static" },
						"proven",
					),
					finding({ id: "S1", speculative: true, snippet: "maybe();" }),
				],
			}),
		);
		expect(result.version).toBe(CONFIDENCE_SCORE_VERSION);
		expect(ULTRATHINK_CHECK_NAME).toBe("Ultrathink / Confidence Score");
		expect(result.score).toBe(5);
		expect(result.isFive).toBe(true);
		expect(failedClauses(result)).toEqual([]);
		expect(result.deducting).toEqual([]);
		expect(result.disclosures).toEqual({ advisory: 1, speculative: 1, refuted: 0 });
		expect(result.whyNotFive).toEqual([]);
	});

	test("a deducting card lowers the derived score and names the fix", () => {
		const result = computeConfidenceScore(
			baseInput({ claimedScore: 3, findings: [finding({}, "proven")] }),
		);
		expect(result.isFive).toBe(false);
		expect(result.score).toBeLessThan(5);
		expect(result.deducting).toHaveLength(1);
		expect(result.deducting[0]?.severity).toBe("major");
		expect(result.whyNotFive[0]).toContain("unchecked input reaches the sink");
		expect(renderConfidenceSummary(result)).toContain("To reach 5/5:");
	});

	test("each predicate clause can block 5/5 on its own", () => {
		const cases: { id: ConfidenceClauseId; input: ConfidenceScoreInput }[] = [
			{
				id: "identity",
				input: baseInput({
					identity: {
						headSha: "abc1234",
						baseSha: "def4567",
						diffHash: DIFF_HASH,
						currentHeadSha: "9999999",
						computedDiffHash: DIFF_HASH,
					},
				}),
			},
			{
				id: "coverage",
				input: baseInput({
					coverage: {
						filesInDiff: 2,
						filesReviewed: 1,
						diffBytes: 100,
						llmSkipped: false,
						gauntletDegraded: false,
					},
				}),
			},
			{
				id: "zero_deducting_cards",
				input: baseInput({
					findings: [finding({}, "unproven")],
					calibrationFactor: () => 0,
				}),
			},
			{ id: "model_agreement", input: baseInput({ claimedScore: 4 }) },
			{
				id: "deterministic_ci",
				input: baseInput({
					deterministicGates: [{ name: "check", ran: true, passed: false }],
				}),
			},
			{ id: "blocking_questions", input: baseInput({ blockingQuestions: ["Ship it?"] }) },
			{
				id: "calibration",
				input: baseInput({ ledger: eligibleLedger(), modelConfidence: 0.5 }),
			},
		];
		for (const { id, input } of cases) {
			const result = computeConfidenceScore(input);
			expect(result.isFive, id).toBe(false);
			expect(failedClauses(result), id).toEqual([id]);
		}
	});

	test("a calibration factor of 0 cannot launder a deducting card into 5/5", () => {
		const result = computeConfidenceScore(
			baseInput({ findings: [finding({}, "unproven")], calibrationFactor: () => 0 }),
		);
		expect(result.shame.score).toBe(5);
		expect(result.deducting).toHaveLength(1);
		expect(result.isFive).toBe(false);
		expect(failedClauses(result)).toContain("zero_deducting_cards");
	});

	test("same-key duplicates keep the highest severity/proof instance", () => {
		const result = computeConfidenceScore(
			baseInput({
				claimedScore: 3,
				findings: [
					finding(
						{ id: "LOW", category: "correctness", impact: "low", evidence_type: "static" },
						"proven",
					),
					finding(
						{
							id: "HIGH",
							category: "correctness",
							impact: "high",
							evidence_type: "static",
							lines: [9, 9],
						},
						"proven",
					),
				],
			}),
		);
		expect(result.shame.lines).toHaveLength(1);
		expect(result.shame.lines[0]?.severity).toBe("blocker");
		expect(result.duplicatesDropped).toEqual([
			{ id: "LOW", stableKey: result.shame.lines[0]?.id as string, keptId: "HIGH" },
		]);
	});

	test("the result replays deterministically through the artifact store", () => {
		const result = computeConfidenceScore(baseInput());
		const artifact: ReviewArtifact = {
			headSha: result.headSha,
			baseSha: result.baseSha,
			diffHash: result.diffHash,
			score: result.score,
			confidence: result.modelConfidence,
			model: result.model,
			policyVersion: CONFIDENCE_SCORE_VERSION,
			promptHash: "b".repeat(64),
			findings: [],
			hitlQuestions: [],
			verdict: "pass",
			at: "2026-12-05T00:00:00Z",
			shame: result.shame,
			confidenceScore: result,
		};
		const replayed = parseStoredText(serializeStored(wrapArtifact(artifact)));
		expect(replayed.confidenceScore).toEqual(result);
	});
});

describe("phase 181 fast-track reporting", () => {
	function decayedLedger(): CalibrationRecord[] {
		return [
			...eligibleLedger(),
			...Array.from(
				{ length: 20 },
				(_, i): CalibrationRecord => ({
					headSha: `decay${i}`.padStart(40, "0"),
					predictedConfidence: 0.95,
					outcome: "rejected",
					source: "muse",
					model: "muse-spark-1.3-contributor",
					labelledAt: "2026-12-06T00:00:00Z",
				}),
			),
		];
	}

	test("the calibration surface reports precision/ECE and the head labels attached to the head", () => {
		const result = computeConfidenceScore(
			baseInput({
				ledger: eligibleLedger(),
				headScoreLabels: [
					{
						headSha: "abc1234",
						score: 5,
						modelConfidence: 0.9,
						isFive: true,
						model: "muse-spark-1.3-contributor",
						labelledAt: "2026-12-06T00:00:00Z",
					},
					{
						headSha: "other00",
						score: 4,
						modelConfidence: 0.7,
						isFive: false,
						model: "muse-spark-1.3-contributor",
						labelledAt: "2026-12-06T00:00:00Z",
					},
				],
			}),
		);
		expect(result.calibration.labelledSamples).toBe(20);
		expect(result.calibration.precisionAtThreshold).toBeCloseTo(0.9, 10);
		expect(result.calibration.ece).toBeCloseTo(0, 10);
		expect(result.calibration.demotion.demoted).toBe(false);
		expect(result.headLabels).toHaveLength(1);
		expect(result.headLabels[0]?.headSha).toBe("abc1234");
		const summary = renderConfidenceSummary(result);
		expect(summary).toContain("Calibration: precision@0.80 0.90");
		expect(summary).toContain("ECE 0.000");
		expect(summary).toContain("Head labels: abc1234 score 5/5");
	});

	test("synthetic decay surfaces a demotion while the seven predicate clauses stay intact", () => {
		// Demotion is check-visible and flips the default reviewer; it never rewrites the
		// score, so a clean run stays 5/5 with the same seven clauses in the same order.
		const result = computeConfidenceScore(
			baseInput({ ledger: decayedLedger(), modelConfidence: 0.5 }),
		);
		expect(result.calibration.demotion.demoted).toBe(true);
		expect(result.calibration.demotion.reason).toContain("precision");
		expect(result.clauses.map((clause) => clause.id)).toEqual([
			"identity",
			"coverage",
			"zero_deducting_cards",
			"model_agreement",
			"deterministic_ci",
			"blocking_questions",
			"calibration",
		]);
		expect(result.isFive).toBe(true);
	});
});
