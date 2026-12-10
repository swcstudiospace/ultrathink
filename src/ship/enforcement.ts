// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-stage enforcement flips on certificate + pilot data (SPE-46313).
 *
 * A pure decision module: given the calibration certificate, the live
 * review ledger, an injected pilot-evidence record and the current time,
 * it decides per ship stage (`SHIP_STAGE_KEYS`: sca, opengrep,
 * aiSecurity, trex, panel) whether that stage may enforce (`enforcing`)
 * or must stay `advisory`. It writes nothing, reads no clock and
 * fabricates nothing: `now` is injected, and pilot evidence is supplied
 * by the caller - its absence is a first-class state, never invented.
 *
 * Fail-closed, stated once:
 *
 * - Any missing, stale or malformed input - certificate, ledger, pilot
 *   record, or the injected clock - keeps every affected stage advisory,
 *   with a typed reason code per cause. Malformed data never throws and
 *   never flips a stage.
 * - A stage enforces only when ALL gates pass: every certificate stage
 *   is eligible (harness, greptile-replay and the certificate's own
 *   ledger-gate snapshot), the LIVE ledger is gate-eligible against the
 *   live floors (see `CALIBRATION_FLOORS` - a certificate snapshot
 *   cannot keep a decayed ledger enforcing), and a well-formed pilot
 *   record bound to this certificate's hash carries fresh evidence for
 *   that exact stage.
 * - The certificate carries no timestamp, so pilot freshness is the
 *   staleness bound: pilot observations older than
 *   `DEFAULT_PILOT_MAX_AGE_MS` (or dated in the future) stay advisory,
 *   and pilot evidence recorded against a different certificate hash
 *   never transfers.
 *
 * No pilot record exists in the repo today, so in practice every stage
 * stays advisory until real pilot data is supplied; this module is the
 * gate that real data will one day pass through, not the data itself.
 */
import { eligibility, type CalibrationRecord } from "../review/calibration.ts";
import {
	calibrationCertificateHash,
	CERTIFICATE_SCHEMA,
	type CalibrationCertificate,
	type CertificateStage,
} from "./calibration/certificate.ts";
import { SHIP_STAGE_KEYS, type ShipStageKey } from "./stage-toggles.ts";
import { isRecord } from "../shared.ts";

/** Pilot evidence schema tag; bump on any field-shape change. */
export const PILOT_EVIDENCE_SCHEMA = "ultrathink.pilot-evidence.v1" as const;

/** Default freshness bound for one pilot observation: 30 days. */
export const DEFAULT_PILOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** One stage's slice of a pilot run: real PRs exercised, findings surfaced. */
export interface PilotStageEvidence {
	stage: ShipStageKey;
	/** ISO timestamp the observation was recorded; freshness is judged on it. */
	observedAt: string;
	/** Real pull requests the stage exercised in the pilot; at least 1. */
	pullRequests: number;
	/** Findings the stage surfaced across those PRs; 0 is a clean pilot. */
	findingsSurfaced: number;
}

/**
 * Evidence from one pilot run, injected by the caller. `certificateHash`
 * binds the pilot to the exact certificate it was run against
 * (`calibrationCertificateHash`); evidence for another certificate does
 * not transfer. Absence of a record is represented by omitting `pilot`
 * (or passing null), never by an empty fabricated record.
 */
export interface PilotEvidenceRecord {
	schema: typeof PILOT_EVIDENCE_SCHEMA;
	certificateHash: string;
	stages: PilotStageEvidence[];
}

/** What a stage may do: block, or only report. */
export type EnforcementMode = "advisory" | "enforcing";

/** Typed cause codes for an enforcement decision; the vocabulary is closed. */
export type EnforcementReasonCode =
	| "malformed-input"
	| "certificate-missing"
	| "malformed-certificate"
	| "harness-not-eligible"
	| "greptile-replay-not-eligible"
	| "ledger-gate-not-eligible"
	| "ledger-missing"
	| "malformed-ledger"
	| "ledger-not-eligible"
	| "pilot-missing"
	| "malformed-pilot-evidence"
	| "pilot-certificate-mismatch"
	| "pilot-stage-missing"
	| "malformed-pilot-stage"
	| "pilot-evidence-stale"
	| "pilot-evidence-in-future"
	| "all-gates-satisfied";

/** One typed reason with its human-readable detail. */
export interface EnforcementReason {
	code: EnforcementReasonCode;
	detail: string;
}

/** One stage's enforcement decision with every reason that produced it. */
export interface StageEnforcement {
	stage: ShipStageKey;
	mode: EnforcementMode;
	reasons: EnforcementReason[];
}

/** The per-stage decision for the whole ship-stage roster, in roster order. */
export interface EnforcementDecision {
	stages: StageEnforcement[];
}

/** Everything the decision reads; `now` is injected so the module stays pure. */
export interface EnforcementInput {
	certificate?: CalibrationCertificate | null;
	ledger?: readonly CalibrationRecord[] | null;
	pilot?: PilotEvidenceRecord | null;
	/** Current time as ms since the epoch; stale/future pilot evidence is judged against it. */
	now: number;
	/** Freshness bound for pilot observations; defaults to `DEFAULT_PILOT_MAX_AGE_MS`. */
	maxPilotAgeMs?: number;
}

const CERTIFICATE_STAGES: readonly CertificateStage[] = [
	"harness",
	"greptile-replay",
	"ledger-gate",
];

// Stage to reason code for a failed certificate stage.
const CERTIFICATE_STAGE_REASON = {
	harness: "harness-not-eligible",
	"greptile-replay": "greptile-replay-not-eligible",
	"ledger-gate": "ledger-gate-not-eligible",
} as const;

function makeReason(code: EnforcementReasonCode, detail: string): EnforcementReason {
	return { code, detail };
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

type StageVerdictMap = { [stage: string]: { verdict: string; reasons: string[] } };

type CertificateCheck =
	| { ok: true; hash: string; verdicts: StageVerdictMap }
	| { ok: false; detail: string };

function validateCertificate(value: unknown): CertificateCheck {
	if (!isRecord(value)) return { ok: false, detail: "certificate is not an object" };
	if (value.schema !== CERTIFICATE_SCHEMA) {
		return { ok: false, detail: "certificate schema mismatch" };
	}
	if (typeof value.certified !== "boolean") {
		return { ok: false, detail: "certificate certified flag is not a boolean" };
	}
	if (!Array.isArray(value.stages)) {
		return { ok: false, detail: "certificate stages is not an array" };
	}
	const verdicts: StageVerdictMap = {};
	for (const entry of value.stages) {
		if (!isRecord(entry)) return { ok: false, detail: "certificate stage is not an object" };
		const stage = entry.stage;
		if (typeof stage !== "string" || !(CERTIFICATE_STAGES as readonly string[]).includes(stage)) {
			return { ok: false, detail: "certificate stage name is unknown" };
		}
		if (entry.verdict !== "eligible" && entry.verdict !== "not-eligible") {
			return { ok: false, detail: "certificate stage verdict is unknown" };
		}
		if (!isStringArray(entry.reasons)) {
			return { ok: false, detail: "certificate stage reasons are not strings" };
		}
		if (verdicts[stage] !== undefined) {
			return { ok: false, detail: "certificate stage is duplicated" };
		}
		verdicts[stage] = { verdict: entry.verdict, reasons: [...entry.reasons] };
	}
	for (const stage of CERTIFICATE_STAGES) {
		if (verdicts[stage] === undefined) {
			return { ok: false, detail: `certificate stage is missing: ${stage}` };
		}
	}
	const harnessEligible = verdicts.harness?.verdict === "eligible";
	if (harnessEligible !== value.certified) {
		return { ok: false, detail: "certificate certified flag disagrees with harness stage" };
	}
	if (!isRecord(value.ledger) || typeof value.ledger.eligible !== "boolean") {
		return { ok: false, detail: "certificate ledger eligibility is not a boolean" };
	}
	const ledgerEligible = verdicts["ledger-gate"]?.verdict === "eligible";
	if (ledgerEligible !== value.ledger.eligible) {
		return { ok: false, detail: "certificate ledger flag disagrees with ledger-gate stage" };
	}
	try {
		const hash = calibrationCertificateHash(value as unknown as CalibrationCertificate);
		return { ok: true, hash, verdicts };
	} catch {
		return { ok: false, detail: "certificate is not canonical JSON" };
	}
}

type LedgerCheck = { ok: true; records: CalibrationRecord[] } | { ok: false; detail: string };

const KNOWN_OUTCOMES: readonly string[] = ["accepted", "rejected", "patched"];

const KNOWN_LABEL_KINDS: readonly string[] = ["human", "merge_outcome", "auto"];

const OPTIONAL_STRING_FIELDS: readonly string[] = [
	"findingId",
	"category",
	"source",
	"model",
	"labelledBy",
	"prAuthor",
];

function validateLedger(value: unknown): LedgerCheck {
	if (!Array.isArray(value)) return { ok: false, detail: "ledger is not an array" };
	for (const [index, record] of value.entries()) {
		const where = `ledger record ${index}`;
		if (!isRecord(record)) return { ok: false, detail: `${where} is not an object` };
		if (!isNonEmptyString(record.headSha)) {
			return { ok: false, detail: `${where} has no headSha` };
		}
		if (typeof record.outcome !== "string" || !KNOWN_OUTCOMES.includes(record.outcome)) {
			return { ok: false, detail: `${where} has an unknown outcome` };
		}
		if (record.predictedConfidence !== undefined) {
			const confidence = record.predictedConfidence;
			if (
				typeof confidence !== "number" ||
				!Number.isFinite(confidence) ||
				!(confidence >= 0) ||
				confidence > 1
			) {
				return { ok: false, detail: `${where} has an unusable predictedConfidence` };
			}
		}
		for (const field of OPTIONAL_STRING_FIELDS) {
			if (record[field] !== undefined && typeof record[field] !== "string") {
				return { ok: false, detail: `${where} has a non-string ${field}` };
			}
		}
		if (
			record.labelKind !== undefined &&
			(typeof record.labelKind !== "string" || !KNOWN_LABEL_KINDS.includes(record.labelKind))
		) {
			return { ok: false, detail: `${where} has an unknown labelKind` };
		}
		if (
			record.labelledAt !== undefined &&
			(typeof record.labelledAt !== "string" || Number.isNaN(Date.parse(record.labelledAt)))
		) {
			return { ok: false, detail: `${where} has an unusable labelledAt` };
		}
	}
	return { ok: true, records: value as CalibrationRecord[] };
}

type PilotStageReasons = { [stage: string]: EnforcementReason[] };

type PilotStagesCheck = {
	perStage: PilotStageReasons;
	malformedDetail: string | undefined;
};

function evaluatePilotStages(entries: unknown[], now: number, maxAgeMs: number): PilotStagesCheck {
	const perStage: PilotStageReasons = {};
	const seen: { [stage: string]: boolean } = {};
	let malformedDetail: string | undefined;
	const pushReason = (stage: ShipStageKey, entryReason: EnforcementReason) => {
		const existing = perStage[stage] ?? [];
		perStage[stage] = [...existing, entryReason];
	};
	for (const entry of entries) {
		if (!isRecord(entry)) {
			malformedDetail = "pilot stage entry is not an object";
			continue;
		}
		const stageRaw = entry.stage;
		if (
			typeof stageRaw !== "string" ||
			!(SHIP_STAGE_KEYS as readonly string[]).includes(stageRaw)
		) {
			malformedDetail = "pilot stage entry names an unknown stage";
			continue;
		}
		const stage = stageRaw as ShipStageKey;
		if (seen[stage] === true) {
			pushReason(
				stage,
				makeReason("malformed-pilot-stage", `duplicate pilot evidence for ${stage}`),
			);
		}
		seen[stage] = true;
		const problems: string[] = [];
		const observedMs =
			typeof entry.observedAt === "string" ? Date.parse(entry.observedAt) : Number.NaN;
		if (Number.isNaN(observedMs)) problems.push("observedAt is not a usable timestamp");
		const pullRequests = entry.pullRequests;
		if (
			typeof pullRequests !== "number" ||
			!Number.isInteger(pullRequests) ||
			!(pullRequests >= 1)
		) {
			problems.push("pullRequests must be an integer of at least 1");
		}
		const findingsSurfaced = entry.findingsSurfaced;
		if (
			typeof findingsSurfaced !== "number" ||
			!Number.isInteger(findingsSurfaced) ||
			!(findingsSurfaced >= 0)
		) {
			problems.push("findingsSurfaced must be a non-negative integer");
		}
		if (problems.length > 0) {
			pushReason(stage, makeReason("malformed-pilot-stage", problems.join("; ")));
		} else if (observedMs > now) {
			pushReason(
				stage,
				makeReason(
					"pilot-evidence-in-future",
					`pilot evidence for ${stage} is dated in the future`,
				),
			);
		} else if (now - observedMs > maxAgeMs) {
			pushReason(stage, makeReason("pilot-evidence-stale", `pilot evidence for ${stage} is stale`));
		}
	}
	for (const stage of SHIP_STAGE_KEYS) {
		if (seen[stage] !== true) {
			pushReason(
				stage,
				makeReason("pilot-stage-missing", `no pilot evidence supplied for ${stage}`),
			);
		}
	}
	return { perStage, malformedDetail };
}

/**
 * Decide per-stage enforcement from certificate, ledger, pilot evidence
 * and the injected clock. Pure and fail-closed: the same inputs always
 * yield the same decision, and any missing, stale or malformed input
 * keeps the affected stages advisory with typed reasons.
 */
export function decideEnforcement(input: EnforcementInput): EnforcementDecision {
	const raw: unknown = input;
	const failAll = (reasons: EnforcementReason[]): EnforcementDecision => ({
		stages: SHIP_STAGE_KEYS.map((stage) => ({
			stage,
			mode: "advisory" as EnforcementMode,
			reasons: reasons.map((entry) => ({ ...entry })),
		})),
	});
	if (!isRecord(raw)) {
		return failAll([makeReason("malformed-input", "enforcement input is not an object")]);
	}
	if (typeof raw.now !== "number" || !Number.isFinite(raw.now) || !(raw.now >= 0)) {
		return failAll([makeReason("malformed-input", "now must be a finite non-negative ms epoch")]);
	}
	const now = raw.now;
	let maxAgeMs = DEFAULT_PILOT_MAX_AGE_MS;
	if (raw.maxPilotAgeMs !== undefined) {
		if (
			typeof raw.maxPilotAgeMs !== "number" ||
			!Number.isFinite(raw.maxPilotAgeMs) ||
			!(raw.maxPilotAgeMs > 0)
		) {
			return failAll([
				makeReason("malformed-input", "maxPilotAgeMs must be a positive finite number"),
			]);
		}
		maxAgeMs = raw.maxPilotAgeMs;
	}
	const globalReasons: EnforcementReason[] = [];
	let certificateHash: string | undefined;
	if (raw.certificate === undefined || raw.certificate === null) {
		globalReasons.push(makeReason("certificate-missing", "no calibration certificate supplied"));
	} else {
		const check = validateCertificate(raw.certificate);
		if (!check.ok) {
			globalReasons.push(makeReason("malformed-certificate", check.detail));
		} else {
			certificateHash = check.hash;
			for (const stage of CERTIFICATE_STAGES) {
				const verdict = check.verdicts[stage];
				if (verdict !== undefined && verdict.verdict !== "eligible") {
					const detail =
						verdict.reasons.length > 0
							? verdict.reasons.join("; ")
							: `${stage} stage is ${verdict.verdict}`;
					globalReasons.push(makeReason(CERTIFICATE_STAGE_REASON[stage], detail));
				}
			}
		}
	}
	if (raw.ledger === undefined || raw.ledger === null) {
		globalReasons.push(makeReason("ledger-missing", "no calibration ledger supplied"));
	} else {
		const ledgerCheck = validateLedger(raw.ledger);
		if (!ledgerCheck.ok) {
			globalReasons.push(makeReason("malformed-ledger", ledgerCheck.detail));
		} else {
			const check = eligibility(ledgerCheck.records);
			if (!check.eligible) {
				globalReasons.push(makeReason("ledger-not-eligible", check.reasons.join("; ")));
			}
		}
	}
	let perStage: PilotStageReasons = {};
	if (raw.pilot === undefined || raw.pilot === null) {
		globalReasons.push(makeReason("pilot-missing", "no pilot evidence supplied"));
	} else {
		const pilotRaw: unknown = raw.pilot;
		const stagesRaw =
			isRecord(pilotRaw) && Array.isArray(pilotRaw.stages) ? pilotRaw.stages : undefined;
		const pilotHash =
			isRecord(pilotRaw) && typeof pilotRaw.certificateHash === "string"
				? pilotRaw.certificateHash
				: undefined;
		const shapeOk =
			isRecord(pilotRaw) &&
			pilotRaw.schema === PILOT_EVIDENCE_SCHEMA &&
			pilotHash !== undefined &&
			/^[0-9a-f]{64}$/.test(pilotHash) &&
			Array.isArray(pilotRaw.stages);
		if (!shapeOk) {
			globalReasons.push(
				makeReason("malformed-pilot-evidence", "pilot evidence record is malformed"),
			);
		} else if (certificateHash !== undefined && pilotHash !== certificateHash) {
			globalReasons.push(
				makeReason(
					"pilot-certificate-mismatch",
					"pilot evidence was recorded against a different certificate",
				),
			);
		}
		if (stagesRaw !== undefined) {
			const evaluated = evaluatePilotStages(stagesRaw, now, maxAgeMs);
			perStage = evaluated.perStage;
			if (evaluated.malformedDetail !== undefined) {
				globalReasons.push(makeReason("malformed-pilot-evidence", evaluated.malformedDetail));
			}
		}
	}
	return {
		stages: SHIP_STAGE_KEYS.map((stage) => {
			const reasons = [...globalReasons.map((entry) => ({ ...entry })), ...(perStage[stage] ?? [])];
			if (reasons.length === 0) {
				return {
					stage,
					mode: "enforcing" as EnforcementMode,
					reasons: [
						makeReason(
							"all-gates-satisfied",
							`certificate, live ledger eligibility and fresh pilot evidence bound to the certificate hash all pass for ${stage}`,
						),
					],
				};
			}
			return { stage, mode: "advisory" as EnforcementMode, reasons };
		}),
	};
}

/** One stage's decision entry, or `undefined` when the decision carries none. */
export function stageEnforcement(
	decision: EnforcementDecision | null | undefined,
	stage: ShipStageKey,
): StageEnforcement | undefined {
	if (!isRecord(decision) || !Array.isArray(decision.stages)) return undefined;
	for (const entry of decision.stages) {
		if (!isRecord(entry) || entry.stage !== stage) continue;
		if (entry.mode !== "advisory" && entry.mode !== "enforcing") continue;
		if (!Array.isArray(entry.reasons)) continue;
		// Shape checked above field by field; the entry is a StageEnforcement.
		const checked = entry as unknown as StageEnforcement;
		return checked;
	}
	return undefined;
}

/** True only when the decision explicitly marks the stage `enforcing`. */
export function isStageEnforcing(
	decision: EnforcementDecision | null | undefined,
	stage: ShipStageKey,
): boolean {
	return stageEnforcement(decision, stage)?.mode === "enforcing";
}
