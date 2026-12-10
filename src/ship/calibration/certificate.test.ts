// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { CalibrationRecord } from "../../review/calibration.ts";
import { CALIBRATION_CASES } from "./cases.ts";
import {
	buildCalibrationCertificate,
	calibrationCertificateHash,
	canonicalCalibrationCertificate,
	CERTIFICATE_SCHEMA,
	type CalibrationCertificate,
	type CertificateStage,
	type CertificateStageVerdict,
	type CertificateVerdict,
	type LedgerCertificate,
	type ReplayCoverage,
	type SuiteCertificate,
} from "./certificate.ts";
import { runCalibration } from "./harness.ts";

let shaCounter = 0;
function record(confidence: number, outcome: CalibrationRecord["outcome"]): CalibrationRecord {
	shaCounter += 1;
	return {
		headSha: shaCounter.toString(16).padStart(7, "0"),
		predictedConfidence: confidence,
		outcome,
		source: "muse",
		model: "muse-ember-1.0",
	};
}

/** 20 labelled samples, 18 accepted and 2 rejected at 0.9: precision 0.9, ECE 0. */
function eligibleLedger(): CalibrationRecord[] {
	return [
		...Array.from({ length: 18 }, () => record(0.9, "accepted")),
		...Array.from({ length: 2 }, () => record(0.9, "rejected")),
	];
}

/** Reverse every object's key order (arrays keep their order). */
function reversedKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(reversedKeys);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
			out[key] = reversedKeys((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

describe("calibration certificate (SPE-46311)", () => {
	test("all-pass run with an eligible ledger certifies every stage", () => {
		const results = runCalibration();
		const certificate: CalibrationCertificate = buildCalibrationCertificate(
			results,
			eligibleLedger(),
		);
		expect(certificate.schema).toBe(CERTIFICATE_SCHEMA);
		expect(certificate.certified).toBe(true);
		expect(certificate.reasons).toEqual([]);
		expect(certificate.failures).toEqual([]);
		expect(certificate.totals).toEqual({
			cases: results.length,
			passed: results.length,
			failed: 0,
		});
		for (const suite of certificate.suites) {
			const suiteCertificate: SuiteCertificate = suite;
			expect(suiteCertificate.total).toBe(
				CALIBRATION_CASES.filter((c) => c.suite === suiteCertificate.suite).length,
			);
			expect(suiteCertificate.passed).toBe(suiteCertificate.total);
			expect(suiteCertificate.failed).toBe(0);
			expect(suiteCertificate.ok).toBe(true);
			expect(suiteCertificate.reasons).toEqual([]);
		}
		const stageNames: CertificateStage[] = certificate.stages.map((s) => s.stage);
		expect(stageNames).toEqual(["harness", "greptile-replay", "ledger-gate"]);
		for (const stage of certificate.stages) {
			const stageVerdict: CertificateStageVerdict = stage;
			const verdict: CertificateVerdict = stageVerdict.verdict;
			expect(verdict).toBe("eligible");
			expect(stageVerdict.reasons).toEqual([]);
		}
		const ledger: LedgerCertificate = certificate.ledger;
		expect(ledger.totalRecords).toBe(20);
		expect(ledger.labelledSamples).toBe(20);
		expect(ledger.precisionAtThreshold).toBeCloseTo(0.9);
		expect(ledger.ece).toBeCloseTo(0);
		expect(ledger.eligible).toBe(true);
		expect(ledger.reasons).toEqual([]);
		expect(ledger.floors).toEqual({
			confidenceThreshold: 0.8,
			minLabelledSamples: 20,
			minPrecisionAtThreshold: 0.8,
			maxEce: 0.1,
		});
	});

	test("insufficient labels leave the harness certified but the ledger gate not eligible", () => {
		const ledger = Array.from({ length: 19 }, () => record(0.9, "accepted"));
		const certificate = buildCalibrationCertificate(runCalibration(), ledger);
		expect(certificate.certified).toBe(true);
		expect(certificate.ledger.labelledSamples).toBe(19);
		expect(certificate.ledger.eligible).toBe(false);
		expect(certificate.ledger.reasons.join(" ")).toContain("19 labelled samples (need 20)");
		const gate: CertificateStageVerdict | undefined = certificate.stages.find(
			(s) => s.stage === "ledger-gate",
		);
		expect(gate?.verdict).toBe("not-eligible");
		expect(gate?.reasons).toEqual(certificate.ledger.reasons);
	});

	test("precision below the floor is reported with its reason", () => {
		const ledger = [
			...Array.from({ length: 15 }, () => record(0.9, "accepted")),
			...Array.from({ length: 10 }, () => record(0.9, "rejected")),
		];
		const certificate = buildCalibrationCertificate(runCalibration(), ledger);
		expect(certificate.ledger.labelledSamples).toBe(25);
		expect(certificate.ledger.precisionAtThreshold).toBeCloseTo(0.6);
		expect(certificate.ledger.eligible).toBe(false);
		expect(certificate.ledger.reasons.join(" ")).toContain("precision at 0.8 is 0.60");
	});

	test("a failing case decertifies the harness and is named in the reasons", () => {
		const results = runCalibration();
		const broken = results.map((r, i) => (i === 0 ? { ...r, ok: false, detail: "boom" } : r));
		const certificate = buildCalibrationCertificate(broken, eligibleLedger());
		expect(certificate.certified).toBe(false);
		expect(certificate.totals.failed).toBe(1);
		expect(certificate.failures).toEqual([{ id: results[0]!.id, suite: results[0]!.suite }]);
		expect(certificate.reasons.join("\n")).toContain(`${results[0]!.id} failed: boom`);
		const harness: CertificateStageVerdict | undefined = certificate.stages.find(
			(s) => s.stage === "harness",
		);
		expect(harness?.verdict).toBe("not-eligible");
		expect(calibrationCertificateHash(certificate)).not.toBe(
			calibrationCertificateHash(buildCalibrationCertificate(results, eligibleLedger())),
		);
	});

	test("a partial run cannot certify: suites with no cases are named", () => {
		const certificate = buildCalibrationCertificate(runCalibration(undefined, "seeded"), []);
		expect(certificate.certified).toBe(false);
		expect(certificate.reasons.join("\n")).toContain("no known-clean cases ran");
		expect(certificate.reasons.join("\n")).toContain("no greptile-replay cases ran");
		expect(certificate.reasons.join("\n")).toContain("no security cases ran");
		expect(certificate.ledger.labelledSamples).toBe(0);
		expect(certificate.ledger.eligible).toBe(false);
	});

	test("replay coverage states recorded outcomes, never live re-reviews", () => {
		const certificate = buildCalibrationCertificate(runCalibration(), eligibleLedger());
		const replay: ReplayCoverage = certificate.replayCoverage;
		expect(replay.suite).toBe("greptile-replay");
		expect(replay.totalCases).toBe(
			CALIBRATION_CASES.filter((c) => c.suite === "greptile-replay").length,
		);
		expect(replay.consistentCases).toBe(replay.totalCases);
		expect(replay.inconsistentCases).toBe(0);
		expect(replay.liveReReviews).toBe(0);
		expect(replay.coverage).toBe("recorded-outcome-consistency");
		expect(replay.disclosure).toContain("consistency-checked recorded outcomes");
		expect(replay.disclosure).toContain("NOT live re-reviews");
	});

	test("the certificate is deterministic and stable under key and result ordering", () => {
		const results = runCalibration();
		const first = buildCalibrationCertificate(results, eligibleLedger());
		const second = buildCalibrationCertificate(runCalibration(), eligibleLedger());
		expect(second).toEqual(first);
		expect(canonicalCalibrationCertificate(second)).toBe(canonicalCalibrationCertificate(first));
		expect(calibrationCertificateHash(second)).toBe(calibrationCertificateHash(first));
		// Result order does not change the certificate.
		const reordered = buildCalibrationCertificate([...results].reverse(), eligibleLedger());
		expect(canonicalCalibrationCertificate(reordered)).toBe(canonicalCalibrationCertificate(first));
		// Object key order - in the ledger inputs and in the certificate itself - does not either.
		const shuffledLedger = eligibleLedger().map((r) => reversedKeys(r) as CalibrationRecord);
		const shuffled = buildCalibrationCertificate(results, shuffledLedger);
		expect(canonicalCalibrationCertificate(shuffled)).toBe(canonicalCalibrationCertificate(first));
		const keyShuffled = reversedKeys(first) as CalibrationCertificate;
		expect(canonicalCalibrationCertificate(keyShuffled)).toBe(
			canonicalCalibrationCertificate(first),
		);
		expect(calibrationCertificateHash(first)).toMatch(/^[0-9a-f]{64}$/);
	});
});
