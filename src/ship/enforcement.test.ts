// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { CalibrationRecord } from "../review/calibration.ts";
import {
	buildCalibrationCertificate,
	calibrationCertificateHash,
	type CalibrationCertificate,
} from "./calibration/certificate.ts";
import { runCalibration } from "./calibration/harness.ts";
import {
	decideEnforcement,
	DEFAULT_PILOT_MAX_AGE_MS,
	isStageEnforcing,
	PILOT_EVIDENCE_SCHEMA,
	stageEnforcement,
	type EnforcementDecision,
	type EnforcementInput,
	type PilotEvidenceRecord,
	type EnforcementMode,
	type EnforcementReason,
	type EnforcementReasonCode,
	type PilotStageEvidence,
} from "./enforcement.ts";
import { SHIP_STAGE_KEYS, type ShipStageKey } from "./stage-toggles.ts";

const NOW = Date.parse("2026-12-10T00:00:00.000Z");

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

function certifiedCertificate(): CalibrationCertificate {
	return buildCalibrationCertificate(runCalibration(), eligibleLedger());
}

function pilotFor(
	certificate: CalibrationCertificate,
	observedAt: string = new Date(NOW - 1000).toISOString(),
	omitStage?: ShipStageKey,
): PilotEvidenceRecord {
	const stages: PilotStageEvidence[] = SHIP_STAGE_KEYS.filter((stage) => stage !== omitStage).map(
		(stage) => ({
			stage,
			observedAt,
			pullRequests: 3,
			findingsSurfaced: 1,
		}),
	);
	return {
		schema: PILOT_EVIDENCE_SCHEMA,
		certificateHash: calibrationCertificateHash(certificate),
		stages,
	};
}

function validInput(certificate: CalibrationCertificate): EnforcementInput {
	return {
		certificate,
		ledger: eligibleLedger(),
		pilot: pilotFor(certificate),
		now: NOW,
	};
}

function codesFor(decision: EnforcementDecision, stage: ShipStageKey): EnforcementReasonCode[] {
	const reasons: EnforcementReason[] = stageEnforcement(decision, stage)?.reasons ?? [];
	return reasons.map((entry) => entry.code);
}

function expectAllAdvisoryWith(decision: EnforcementDecision, code: EnforcementReasonCode): void {
	expect(decision.stages.map((entry) => entry.stage)).toEqual([...SHIP_STAGE_KEYS]);
	for (const stage of SHIP_STAGE_KEYS) {
		const mode: EnforcementMode | undefined = stageEnforcement(decision, stage)?.mode;
		expect(mode).toBe("advisory");
		expect(codesFor(decision, stage)).toContain(code);
	}
}

function asInput(value: unknown): EnforcementInput {
	return value as EnforcementInput;
}

describe("decideEnforcement (SPE-46313)", () => {
	test("certified certificate, eligible ledger and fresh pilot enforce every stage", () => {
		const decision = decideEnforcement(validInput(certifiedCertificate()));
		expect(decision.stages.map((entry) => entry.stage)).toEqual([...SHIP_STAGE_KEYS]);
		for (const stage of SHIP_STAGE_KEYS) {
			expect(stageEnforcement(decision, stage)?.mode).toBe("enforcing");
			expect(codesFor(decision, stage)).toEqual(["all-gates-satisfied"]);
			expect(isStageEnforcing(decision, stage)).toBe(true);
		}
	});

	test("pilot evidence exactly at the freshness bound still enforces", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.pilot = pilotFor(certificate, new Date(NOW - DEFAULT_PILOT_MAX_AGE_MS).toISOString());
		const decision = decideEnforcement(input);
		expect(isStageEnforcing(decision, "trex")).toBe(true);
	});

	test("missing certificate keeps every stage advisory", () => {
		const input = validInput(certifiedCertificate());
		delete input.certificate;
		expectAllAdvisoryWith(decideEnforcement(input), "certificate-missing");
	});

	test("missing ledger keeps every stage advisory", () => {
		const input = validInput(certifiedCertificate());
		delete input.ledger;
		expectAllAdvisoryWith(decideEnforcement(input), "ledger-missing");
	});

	test("missing pilot evidence keeps every stage advisory", () => {
		const input = validInput(certifiedCertificate());
		delete input.pilot;
		expectAllAdvisoryWith(decideEnforcement(input), "pilot-missing");
	});

	test("an ineligible live ledger demotes even a certificate whose snapshot was eligible", () => {
		const input = validInput(certifiedCertificate());
		input.ledger = eligibleLedger().slice(0, 3);
		const decision = decideEnforcement(input);
		expectAllAdvisoryWith(decision, "ledger-not-eligible");
		expect(codesFor(decision, "sca")).not.toContain("ledger-gate-not-eligible");
	});

	test("an uncertified certificate names the failed certificate stages", () => {
		const certificate = buildCalibrationCertificate([], eligibleLedger());
		const decision = decideEnforcement(validInput(certificate));
		expectAllAdvisoryWith(decision, "harness-not-eligible");
		expect(codesFor(decision, "panel")).toContain("greptile-replay-not-eligible");
	});

	test("stale pilot evidence keeps every stage advisory", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.pilot = pilotFor(
			certificate,
			new Date(NOW - DEFAULT_PILOT_MAX_AGE_MS - 1000).toISOString(),
		);
		expectAllAdvisoryWith(decideEnforcement(input), "pilot-evidence-stale");
	});

	test("future-dated pilot evidence keeps every stage advisory", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.pilot = pilotFor(certificate, new Date(NOW + 1000).toISOString());
		expectAllAdvisoryWith(decideEnforcement(input), "pilot-evidence-in-future");
	});

	test("pilot evidence bound to another certificate does not transfer", () => {
		const certificate = certifiedCertificate();
		const other = buildCalibrationCertificate(runCalibration(), eligibleLedger().slice(0, 3));
		const input = validInput(certificate);
		input.pilot = pilotFor(other);
		expectAllAdvisoryWith(decideEnforcement(input), "pilot-certificate-mismatch");
	});

	test("a stage without pilot evidence stays advisory while the others enforce", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.pilot = pilotFor(certificate, undefined, "trex");
		const decision = decideEnforcement(input);
		expect(stageEnforcement(decision, "trex")?.mode).toBe("advisory");
		expect(codesFor(decision, "trex")).toEqual(["pilot-stage-missing"]);
		expect(isStageEnforcing(decision, "sca")).toBe(true);
		expect(isStageEnforcing(decision, "panel")).toBe(true);
	});

	test("a malformed pilot stage entry demotes only that stage", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		const pilot = pilotFor(certificate);
		pilot.stages = pilot.stages.map((entry) =>
			entry.stage === "sca" ? { ...entry, pullRequests: 0 } : entry,
		);
		input.pilot = pilot;
		const decision = decideEnforcement(input);
		expect(codesFor(decision, "sca")).toContain("malformed-pilot-stage");
		expect(isStageEnforcing(decision, "sca")).toBe(false);
		expect(isStageEnforcing(decision, "opengrep")).toBe(true);
	});

	test("duplicate pilot evidence for a stage is malformed for that stage", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		const pilot = pilotFor(certificate);
		const sca = pilot.stages.find((entry) => entry.stage === "sca");
		if (sca !== undefined) pilot.stages = [...pilot.stages, { ...sca }];
		input.pilot = pilot;
		const decision = decideEnforcement(input);
		expect(codesFor(decision, "sca")).toContain("malformed-pilot-stage");
		expect(isStageEnforcing(decision, "aiSecurity")).toBe(true);
	});

	test("malformed certificate is a typed advisory, never an enforcing flip", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.certificate = {
			...certificate,
			schema: "ultrathink.other.v9",
		} as unknown as CalibrationCertificate;
		expectAllAdvisoryWith(decideEnforcement(input), "malformed-certificate");
	});

	test("a certificate whose flag disagrees with its stages is malformed", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		input.certificate = { ...certificate, certified: false };
		expectAllAdvisoryWith(decideEnforcement(input), "malformed-certificate");
	});

	test("malformed ledger records are a typed advisory", () => {
		const input = validInput(certifiedCertificate());
		const ledger = eligibleLedger();
		ledger[0] = { ...ledger[0], predictedConfidence: 1.5 } as CalibrationRecord;
		input.ledger = ledger;
		expectAllAdvisoryWith(decideEnforcement(input), "malformed-ledger");
	});

	test("a malformed pilot record is a typed advisory", () => {
		const input = validInput(certifiedCertificate());
		input.pilot = {
			schema: "ultrathink.other.v9",
			certificateHash: "0".repeat(64),
			stages: [],
		} as unknown as PilotEvidenceRecord;
		expectAllAdvisoryWith(decideEnforcement(input), "malformed-pilot-evidence");
	});

	test("a missing or unusable injected clock is malformed input", () => {
		const certificate = certifiedCertificate();
		const base = validInput(certificate);
		expectAllAdvisoryWith(
			decideEnforcement(asInput({ ...base, now: Number.NaN })),
			"malformed-input",
		);
		expectAllAdvisoryWith(
			decideEnforcement(asInput({ ...base, maxPilotAgeMs: 0 })),
			"malformed-input",
		);
		expectAllAdvisoryWith(decideEnforcement(asInput(null)), "malformed-input");
	});

	test("the decision is deterministic and independent of pilot stage order", () => {
		const certificate = certifiedCertificate();
		const input = validInput(certificate);
		const pilot = pilotFor(certificate);
		pilot.stages = [...pilot.stages].reverse();
		const reordered: EnforcementInput = { ...input, pilot };
		expect(decideEnforcement(reordered)).toEqual(decideEnforcement(input));
		expect(decideEnforcement(input)).toEqual(decideEnforcement(input));
	});

	test("accessors fail closed on a decision without the stage", () => {
		const empty: EnforcementDecision = { stages: [] };
		expect(stageEnforcement(empty, "panel")).toBeUndefined();
		expect(isStageEnforcing(empty, "panel")).toBe(false);
		expect(isStageEnforcing(undefined, "panel")).toBe(false);
		expect(isStageEnforcing(null, "panel")).toBe(false);
	});
});
