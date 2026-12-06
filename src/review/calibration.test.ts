// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	appendHeadScoreLabel,
	appendLabel,
	brierScore,
	CALIBRATION_FLOORS,
	calibrationReport,
	eligibility,
	evaluateAutoDemotion,
	evaluateConfidenceGate,
	expectedCalibrationError,
	gateMode,
	headScoreLabelsForHead,
	isGateEligible,
	isGateEligibleRecord,
	parseReviewLabelArgs,
	precisionAtThreshold,
	readLedger,
	renderCalibrationReport,
	type CalibrationRecord,
	type HeadScoreLabel,
	type ReviewOutcome,
} from "./calibration.ts";

let shaCounter = 0;
function record(confidence: number, outcome: ReviewOutcome): CalibrationRecord {
	shaCounter += 1;
	return {
		headSha: shaCounter.toString(16).padStart(7, "0"),
		predictedConfidence: confidence,
		outcome,
		source: "muse",
		model: "muse-ember-1.0",
	};
}

/** 20 labelled samples, 18 accepted and 2 rejected at 0.9 confidence: precision 0.9, ECE 0. */
function eligibleLedger(): CalibrationRecord[] {
	return [
		...Array.from({ length: 18 }, () => record(0.9, "accepted")),
		...Array.from({ length: 2 }, () => record(0.9, "rejected")),
	];
}

describe("metrics", () => {
	test("precision at threshold counts accepted and patched as positive", () => {
		const ledger = [
			record(0.9, "accepted"),
			record(0.9, "patched"),
			record(0.9, "rejected"),
			record(0.4, "accepted"),
		];
		expect(precisionAtThreshold(ledger, 0.8)).toBeCloseTo(2 / 3);
	});

	test("precision at threshold is 0 when nothing clears it", () => {
		expect(precisionAtThreshold([record(0.5, "accepted")], 0.8)).toBe(0);
	});

	test("ECE is 0 when bin confidence matches bin accuracy", () => {
		const ledger = [
			...Array.from({ length: 9 }, () => record(0.9, "accepted")),
			record(0.9, "rejected"),
		];
		expect(expectedCalibrationError(ledger)).toBeCloseTo(0);
	});

	test("ECE is the confidence-accuracy gap for a single bin", () => {
		const ledger = Array.from({ length: 25 }, () => record(0.85, "accepted"));
		expect(expectedCalibrationError(ledger)).toBeCloseTo(0.15);
	});

	test("Brier score averages the squared confidence-outcome gap", () => {
		const ledger = [record(1, "accepted"), record(0, "rejected")];
		expect(brierScore(ledger)).toBeCloseTo(0);
		expect(brierScore([record(0.5, "accepted")])).toBeCloseTo(0.25);
		expect(brierScore([])).toBe(0);
	});
});

describe("gate eligibility", () => {
	test("a calibrated ledger with enough labels is eligible and blocking", () => {
		const ledger = eligibleLedger();
		expect(isGateEligible(ledger)).toBe(true);
		expect(gateMode(ledger)).toBe("blocking");
		const check = eligibility(ledger);
		expect(check.labelledSamples).toBe(20);
		expect(check.precisionAtThreshold).toBeCloseTo(0.9);
		expect(check.ece).toBeLessThanOrEqual(0.1);
		expect(check.reasons).toEqual([]);
	});

	test("fewer than 20 labelled samples is ineligible", () => {
		const ledger = Array.from({ length: 19 }, () => record(0.9, "accepted"));
		expect(isGateEligible(ledger)).toBe(false);
		expect(gateMode(ledger)).toBe("advisory");
		expect(eligibility(ledger).reasons.join(" ")).toContain("19 labelled samples");
	});

	test("precision below 0.80 is ineligible", () => {
		const ledger = [
			...Array.from({ length: 15 }, () => record(0.9, "accepted")),
			...Array.from({ length: 10 }, () => record(0.9, "rejected")),
		];
		expect(isGateEligible(ledger)).toBe(false);
		expect(eligibility(ledger).precisionAtThreshold).toBeCloseTo(0.6);
	});

	test("ECE above 0.10 is ineligible even at full precision", () => {
		const ledger = Array.from({ length: 25 }, () => record(0.85, "accepted"));
		expect(isGateEligible(ledger)).toBe(false);
		expect(eligibility(ledger).ece).toBeCloseTo(0.15);
	});

	test("records without a prediction never count toward eligibility", () => {
		const ledger: CalibrationRecord[] = Array.from({ length: 30 }, () => ({
			headSha: record(0.9, "accepted").headSha,
			outcome: "accepted",
			source: "muse",
			model: "muse-ember-1.0",
		}));
		expect(eligibility(ledger).labelledSamples).toBe(0);
		expect(isGateEligible(ledger)).toBe(false);
	});

	test("self-labels and fix-loop auto-labels never count toward eligibility", () => {
		const base = record(0.9, "accepted");
		expect(isGateEligibleRecord(base)).toBe(true);
		expect(isGateEligibleRecord({ ...base, labelKind: "auto", outcome: "patched" })).toBe(false);
		expect(
			isGateEligibleRecord({
				...base,
				labelledBy: "OctoCat",
				prAuthor: "octocat",
				labelKind: "human",
			}),
		).toBe(false);
		expect(
			isGateEligibleRecord({
				...base,
				labelledBy: "reviewer",
				prAuthor: "octocat",
				labelKind: "human",
			}),
		).toBe(true);
		const selfLabelled = Array.from({ length: 25 }, () => ({
			...record(0.9, "accepted"),
			labelledBy: "author",
			prAuthor: "author",
		}));
		expect(eligibility(selfLabelled).labelledSamples).toBe(0);
		expect(isGateEligible(selfLabelled)).toBe(false);
		const eligible = eligibleLedger();
		const polluted = [
			...eligible,
			...Array.from({ length: 10 }, () => ({
				...record(0.9, "rejected"),
				labelKind: "auto" as const,
			})),
		];
		expect(eligibility(polluted).labelledSamples).toBe(20);
		expect(isGateEligible(polluted)).toBe(true);
	});
});

describe("merge gate", () => {
	test("an ineligible ledger never blocks, even at zero confidence", () => {
		const decision = evaluateConfidenceGate([], 0);
		expect(decision.blocks).toBe(false);
		expect(decision.mode).toBe("advisory");
		expect(decision.advisory).toContain("advisory");
	});

	test("an eligible ledger blocks confidence below the gate threshold", () => {
		const decision = evaluateConfidenceGate(eligibleLedger(), 0.5);
		expect(decision.blocks).toBe(true);
		expect(decision.mode).toBe("blocking");
	});

	test("an eligible ledger passes confidence at or above the threshold", () => {
		expect(evaluateConfidenceGate(eligibleLedger(), 0.8).blocks).toBe(false);
		expect(evaluateConfidenceGate(eligibleLedger(), 0.95).blocks).toBe(false);
	});

	test("the gate auto-demotes to advisory when eligibility decays, with no human action", () => {
		const ledger = eligibleLedger();
		expect(gateMode(ledger)).toBe("blocking");
		for (let i = 0; i < 10; i++) ledger.push(record(0.9, "rejected"));
		expect(precisionAtThreshold(ledger, 0.8)).toBeCloseTo(18 / 30);
		expect(isGateEligible(ledger)).toBe(false);
		expect(gateMode(ledger)).toBe("advisory");
		expect(evaluateConfidenceGate(ledger, 0).blocks).toBe(false);
	});
});

describe("human-label path", () => {
	test("parses a label command", () => {
		expect(parseReviewLabelArgs(["abc1234", "accepted"])).toEqual({
			headSha: "abc1234",
			outcome: "accepted",
		});
	});

	test("parses per-finding label flags and rejects unknown flags", () => {
		expect(
			parseReviewLabelArgs([
				"abc1234",
				"patched",
				"--finding",
				"F1",
				"--category",
				"security",
				"--by",
				"reviewer",
				"--author",
				"octocat",
			]),
		).toEqual({
			headSha: "abc1234",
			outcome: "patched",
			findingId: "F1",
			category: "security",
			labelledBy: "reviewer",
			prAuthor: "octocat",
		});
		expect(parseReviewLabelArgs(["abc1234", "accepted", "--bogus", "x"])).toHaveProperty("error");
		expect(parseReviewLabelArgs(["abc1234", "accepted", "--finding"])).toHaveProperty("error");
	});

	test("rejects missing arguments, bad shas, and unknown outcomes", () => {
		expect(parseReviewLabelArgs([])).toHaveProperty("error");
		expect(parseReviewLabelArgs(["xyz", "accepted"])).toHaveProperty("error");
		expect(parseReviewLabelArgs(["abc1234", "maybe"])).toHaveProperty("error");
	});

	test("appendLabel appends one JSONL line and refuses to edit a past label", () => {
		const first = record(0.9, "accepted");
		const text = appendLabel("", first);
		expect(readLedger(text)).toEqual([first]);

		const second = record(0.9, "rejected");
		const grown = appendLabel(text, second);
		expect(readLedger(grown)).toEqual([first, second]);
		expect(grown.endsWith("\n")).toBe(true);

		expect(() => appendLabel(grown, { ...first, outcome: "rejected" })).toThrow(/append-only/);
	});

	test("appendLabel is append-only per finding, and a legacy whole-head label blocks the head", () => {
		const first = { ...record(0.9, "accepted"), findingId: "F1" };
		const second = { ...first, findingId: "F2", outcome: "rejected" as const };
		const grown = appendLabel(appendLabel("", first), second);
		expect(readLedger(grown).map((r) => r.findingId)).toEqual(["F1", "F2"]);
		expect(() => appendLabel(grown, { ...first, outcome: "rejected" })).toThrow(/append-only/);
		const legacy = appendLabel("", record(0.9, "accepted"));
		expect(() =>
			appendLabel(legacy, {
				...record(0.9, "accepted"),
				headSha: readLedger(legacy)[0]!.headSha,
				findingId: "F1",
			}),
		).toThrow(/append-only/);
	});

	test("appendLabel writes label-only records a later prediction can join", () => {
		const labelled = appendLabel("", {
			headSha: "deadbee",
			outcome: "patched",
			source: "muse",
			model: "muse-ember-1.0",
			labelledAt: "2026-12-05T00:00:00Z",
		});
		const ledger = readLedger(labelled);
		expect(ledger).toHaveLength(1);
		expect(ledger[0]!.outcome).toBe("patched");
		expect(eligibility(ledger).labelledSamples).toBe(0);
	});

	test("readLedger skips blanks and reports malformed lines", () => {
		expect(readLedger("\n  \n")).toEqual([]);
		expect(() => readLedger("{not json}\n")).toThrow(/line 1/);
	});
});

describe("phase 181 fast-track", () => {
	function headLabel(headSha: string, score = 5): HeadScoreLabel {
		return {
			headSha,
			score,
			modelConfidence: 0.9,
			isFive: score === 5,
			model: "muse-ember-1.0",
			labelledAt: "2026-12-06T00:00:00Z",
		};
	}

	test("head score labels accumulate per head and refuse a second label for one head", () => {
		const labels = appendHeadScoreLabel(
			appendHeadScoreLabel([], headLabel("abc1234")),
			headLabel("def4567", 4),
		);
		expect(labels).toHaveLength(2);
		expect(headScoreLabelsForHead(labels, "abc1234")).toEqual([headLabel("abc1234")]);
		expect(headScoreLabelsForHead(labels, "missing")).toEqual([]);
		expect(() => appendHeadScoreLabel(labels, headLabel("abc1234", 3))).toThrow(/append-only/);
	});

	test("precision/ECE math on fixtures matches the hand-computed values", () => {
		const ledger = eligibleLedger();
		expect(precisionAtThreshold(ledger, 0.8)).toBeCloseTo(0.9, 10);
		expect(expectedCalibrationError(ledger)).toBeCloseTo(0, 10);
		const report = calibrationReport(ledger);
		expect(report).toMatchObject({
			labelledSamples: 20,
			precisionAtThreshold: 0.9,
			eligible: true,
		});
		expect(report.ece).toBeCloseTo(0, 10);
		const rendered = renderCalibrationReport(ledger);
		expect(rendered).toContain("20 labelled samples");
		expect(rendered).toContain("precision@0.80 0.90");
		expect(rendered).toContain(`floor ${CALIBRATION_FLOORS.minPrecision.toFixed(2)}`);
		expect(rendered).toContain("ECE 0.000");
	});

	test("synthetic decay past the precision floor triggers a visible auto-demotion", () => {
		const healthy = evaluateAutoDemotion(eligibleLedger());
		expect(healthy.demoted).toBe(false);
		expect(healthy.currentDefaultReviewer).toBe("muse");

		const decayed = [
			...eligibleLedger(),
			...Array.from({ length: 20 }, () => record(0.95, "rejected")),
		];
		expect(precisionAtThreshold(decayed, 0.8)).toBeLessThan(CALIBRATION_FLOORS.minPrecision);
		const demotion = evaluateAutoDemotion(decayed);
		expect(demotion.demoted).toBe(true);
		expect(demotion.reason).toContain("precision");
		expect(demotion.reason).toContain("previous-default");
		expect(demotion.currentDefaultReviewer).toBe("previous-default");
	});

	test("thin ledgers never demote: the default stands with a reason", () => {
		const demotion = evaluateAutoDemotion([record(0.95, "rejected")]);
		expect(demotion.demoted).toBe(false);
		expect(demotion.currentDefaultReviewer).toBe("muse");
		expect(demotion.reason).toContain("1 labelled samples");
	});
});
