// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Full calibration harness certificate (Greptile-Parity Phase 7, SPE-46311).
 *
 * A deterministic builder over `runCalibration()` results plus the review
 * calibration ledger: per-suite pass counts, Greptile-replay coverage stated
 * exactly, label-sample counts against the live gate floors, and an
 * eligible / not-eligible verdict per certification stage with reasons.
 *
 * Semantics, stated once here so the certificate never over-claims:
 *
 * - `certified` is the HARNESS verdict: every suite ran cases and every case
 *   passed. A partial run (a suite with no cases) cannot certify.
 * - The ledger-gate stage is reported alongside, never folded into
 *   `certified`: too few labels (or weak precision/ECE) keeps review
 *   confidence advisory, but it does not invalidate a passing harness run.
 * - Greptile-replay coverage is consistency-checked recorded outcomes only,
 *   NOT live re-reviews. This builder is pure and offline - no clock, no
 *   network, no model call - so `liveReReviews` is always 0 and the
 *   disclosure travels on the certificate itself.
 *
 * Recomputable: the same results and ledger always produce the same
 * certificate, byte-identical under `canonicalCalibrationCertificate`
 * (keys sorted recursively, array order canonicalised where the builder
 * emits it), and `calibrationCertificateHash` pins those bytes.
 */
import { createHash } from "node:crypto";
import {
	CALIBRATION_FLOORS,
	eligibility,
	isGateEligible,
	type CalibrationRecord,
} from "../../review/calibration.ts";
import type { CalibrationSuite } from "./cases.ts";
import type { CaseResult } from "./harness.ts";

/** Certificate schema tag; bump on any field-shape change. */
export const CERTIFICATE_SCHEMA = "ultrathink.calibration-certificate.v1" as const;

/** The suite roster a full certificate covers, in report order. */
const CERTIFICATE_SUITES: readonly CalibrationSuite[] = [
	"seeded",
	"known-clean",
	"greptile-replay",
	"security",
];

/** The exact replay-coverage statement carried on every certificate. */
const REPLAY_DISCLOSURE =
	"Greptile-replay coverage is consistency-checked recorded outcomes only, NOT live re-reviews: liveReReviews is 0 and no PR was re-reviewed live to build this certificate.";

/** One suite's slice of the harness run. `ok` needs cases ran and none failed. */
export interface SuiteCertificate {
	suite: CalibrationSuite;
	total: number;
	passed: number;
	failed: number;
	ok: boolean;
	reasons: string[];
}

/** Replay coverage, stated exactly: recorded outcomes, never live re-reviews. */
export interface ReplayCoverage {
	suite: "greptile-replay";
	totalCases: number;
	consistentCases: number;
	inconsistentCases: number;
	/** Always 0 from this builder: it never re-reviews a PR live. */
	liveReReviews: 0;
	coverage: "recorded-outcome-consistency";
	disclosure: string;
}

/** Ledger metrics against the live gate floors (see `CALIBRATION_FLOORS`). */
export interface LedgerCertificate {
	totalRecords: number;
	labelledSamples: number;
	precisionAtThreshold: number;
	ece: number;
	brier: number;
	eligible: boolean;
	reasons: string[];
	floors: {
		confidenceThreshold: number;
		minLabelledSamples: number;
		minPrecisionAtThreshold: number;
		maxEce: number;
	};
}

/** The certification stages a certificate reports verdicts for. */
export type CertificateStage = "harness" | "greptile-replay" | "ledger-gate";

/** Per-stage verdict, in the gate's own vocabulary. */
export type CertificateVerdict = "eligible" | "not-eligible";

/** One stage's verdict with its reasons. */
export interface CertificateStageVerdict {
	stage: CertificateStage;
	verdict: CertificateVerdict;
	reasons: string[];
}

/** The full calibration harness certificate. */
export interface CalibrationCertificate {
	schema: typeof CERTIFICATE_SCHEMA;
	suites: SuiteCertificate[];
	totals: { cases: number; passed: number; failed: number };
	failures: { id: string; suite: CalibrationSuite }[];
	replayCoverage: ReplayCoverage;
	ledger: LedgerCertificate;
	stages: CertificateStageVerdict[];
	/** Harness verdict only; see the header: the ledger stage never folds in. */
	certified: boolean;
	reasons: string[];
}

function byCaseId(a: CaseResult, b: CaseResult): number {
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Round a metric to 6 decimals so the certificate is byte-stable. */
function round6(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

function stageVerdict(
	stage: CertificateStage,
	ok: boolean,
	reasons: readonly string[],
): CertificateStageVerdict {
	return { stage, verdict: ok ? "eligible" : "not-eligible", reasons: [...reasons] };
}

/**
 * Build the certificate from one harness run and one ledger. Pure: the same
 * inputs always yield the same certificate, in any result order and any
 * object key order.
 */
export function buildCalibrationCertificate(
	results: readonly CaseResult[],
	ledger: readonly CalibrationRecord[],
): CalibrationCertificate {
	const suites: SuiteCertificate[] = CERTIFICATE_SUITES.map((suite) => {
		const suiteResults = results.filter((r) => r.suite === suite);
		const passed = suiteResults.filter((r) => r.ok).length;
		const reasons: string[] = [];
		if (suiteResults.length === 0) reasons.push(`no ${suite} cases ran`);
		for (const failed of suiteResults.filter((r) => !r.ok).sort(byCaseId)) {
			reasons.push(`${failed.id} failed: ${failed.detail}`);
		}
		return {
			suite,
			total: suiteResults.length,
			passed,
			failed: suiteResults.length - passed,
			ok: reasons.length === 0,
			reasons,
		};
	});
	const failures = CERTIFICATE_SUITES.flatMap((suite) =>
		results
			.filter((r) => r.suite === suite && !r.ok)
			.sort(byCaseId)
			.map((r) => ({ id: r.id, suite: r.suite })),
	);
	const replay = suites.find((s) => s.suite === "greptile-replay")!;
	const replayCoverage: ReplayCoverage = {
		suite: "greptile-replay",
		totalCases: replay.total,
		consistentCases: replay.passed,
		inconsistentCases: replay.failed,
		liveReReviews: 0,
		coverage: "recorded-outcome-consistency",
		disclosure: REPLAY_DISCLOSURE,
	};
	const check = eligibility(ledger);
	const ledgerCertificate: LedgerCertificate = {
		totalRecords: ledger.length,
		labelledSamples: check.labelledSamples,
		precisionAtThreshold: round6(check.precisionAtThreshold),
		ece: round6(check.ece),
		brier: round6(check.brier),
		eligible: isGateEligible(ledger),
		reasons: [...check.reasons],
		floors: {
			confidenceThreshold: CALIBRATION_FLOORS.threshold,
			minLabelledSamples: CALIBRATION_FLOORS.minSamples,
			minPrecisionAtThreshold: CALIBRATION_FLOORS.minPrecision,
			maxEce: CALIBRATION_FLOORS.maxEce,
		},
	};
	const harnessReasons = suites.flatMap((s) => s.reasons);
	const certified = harnessReasons.length === 0;
	return {
		schema: CERTIFICATE_SCHEMA,
		suites,
		totals: {
			cases: results.length,
			passed: results.filter((r) => r.ok).length,
			failed: results.filter((r) => !r.ok).length,
		},
		failures,
		replayCoverage,
		ledger: ledgerCertificate,
		stages: [
			stageVerdict("harness", certified, harnessReasons),
			stageVerdict("greptile-replay", replay.ok, replay.reasons),
			stageVerdict("ledger-gate", ledgerCertificate.eligible, ledgerCertificate.reasons),
		],
		certified,
		reasons: harnessReasons,
	};
}

/** Deterministic JSON: object keys sorted recursively, array order preserved. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			out[key] = sortValue((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

/** The certificate's canonical bytes: same inputs, same string, any key order. */
export function canonicalCalibrationCertificate(certificate: CalibrationCertificate): string {
	return canonicalJson(certificate);
}

/** sha256 hex of the canonical certificate bytes. */
export function calibrationCertificateHash(certificate: CalibrationCertificate): string {
	return createHash("sha256")
		.update(canonicalCalibrationCertificate(certificate), "utf8")
		.digest("hex");
}
