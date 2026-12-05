// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Confidence calibration ledger + merge-gate eligibility (Phase 160).
 *
 * Ember's review confidence only earns the right to block a merge once the
 * ledger of human labels proves it is well calibrated. Until then confidence
 * is advisory: shown, never blocking. Eligibility is recomputed from the
 * current ledger on every gate check, so when precision or calibration
 * degrades the gate auto-demotes back to advisory with no human action.
 *
 * A ledger record is one finding verdict with its predicted confidence and
 * the human outcome. The review flow writes the prediction; the human-label
 * path (`ultrathink review label <headSha> <outcome>`) appends the outcome.
 * Labels are append-only: a headSha that already has a label is never edited.
 * A record only counts as a labelled sample once it carries both a
 * predicted confidence and an outcome.
 */

export type ReviewOutcome = "accepted" | "rejected" | "patched";

export const REVIEW_OUTCOMES: readonly ReviewOutcome[] = ["accepted", "rejected", "patched"];

/** One finding verdict in the calibration ledger. */
export interface CalibrationRecord {
	/** Commit the finding was made at; the label-path key. */
	headSha: string;
	/** Reviewer confidence in the finding, 0..1; written at review time. */
	predictedConfidence?: number;
	/** Human outcome: the finding stood, was wrong, or was fixed as suggested. */
	outcome: ReviewOutcome;
	/** Reviewer identity; "muse" in this phase. */
	source: string;
	/** Model that produced the finding. */
	model: string;
	/** When the human label was appended (ISO). */
	labelledAt?: string;
}

/** Confidence at or above this is treated as a positive prediction. */
export const GATE_CONFIDENCE_THRESHOLD = 0.8;
/** Minimum labelled samples before the gate can block. */
export const MIN_LABELLED_SAMPLES = 20;
/** Minimum precision at the gate threshold before the gate can block. */
export const MIN_PRECISION_AT_THRESHOLD = 0.8;
/** Maximum expected calibration error before the gate can block. */
export const MAX_ECE = 0.1;
/** Default ECE bin count. */
export const ECE_BINS = 10;

/** What the merge gate does with confidence: block on it, or show it only. */
export type GateMode = "blocking" | "advisory";

/** A record pairs a prediction with an outcome: the only kind metrics count. */
export interface LabelledRecord extends CalibrationRecord {
	predictedConfidence: number;
}

export function isLabelledRecord(record: CalibrationRecord): record is LabelledRecord {
	return record.predictedConfidence !== undefined;
}

/** The binary correctness a metric scores: accepted/patched are positive, rejected is negative. */
export function isPositive(record: CalibrationRecord): boolean {
	return record.outcome !== "rejected";
}

/** Records carrying both a prediction and an outcome. */
export function labelledRecords(ledger: readonly CalibrationRecord[]): LabelledRecord[] {
	return ledger.filter(isLabelledRecord);
}

/**
 * Precision at a confidence threshold: of the labelled records predicted at
 * or above `threshold`, the fraction that were accepted or patched.
 * Zero when nothing was predicted at or above the threshold.
 */
export function precisionAtThreshold(
	ledger: readonly CalibrationRecord[],
	threshold: number,
): number {
	const above = labelledRecords(ledger).filter((r) => r.predictedConfidence >= threshold);
	if (above.length === 0) return 0;
	return above.filter(isPositive).length / above.length;
}

/**
 * Expected calibration error over `bins` equal-width confidence bins:
 * the sample-weighted mean gap between bin confidence and bin accuracy.
 * Zero when there are no labelled records.
 */
export function expectedCalibrationError(
	ledger: readonly CalibrationRecord[],
	bins: number = ECE_BINS,
): number {
	const labelled = labelledRecords(ledger);
	if (labelled.length === 0) return 0;
	const binCount = Math.max(1, Math.floor(bins));
	const sums = new Array<{ confidence: number; positive: number; count: number }>(binCount).fill(
		0,
	).map(() => ({ confidence: 0, positive: 0, count: 0 }));
	for (const record of labelled) {
		const bin = Math.min(
			binCount - 1,
			Math.floor(Math.max(0, Math.min(1, record.predictedConfidence)) * binCount),
		);
		sums[bin].confidence += record.predictedConfidence;
		sums[bin].positive += isPositive(record) ? 1 : 0;
		sums[bin].count += 1;
	}
	let error = 0;
	for (const bin of sums) {
		if (bin.count === 0) continue;
		error += (bin.count / labelled.length) * Math.abs(bin.confidence / bin.count - bin.positive / bin.count);
	}
	return error;
}

/** Brier score over the labelled records: mean squared gap between confidence and outcome. */
export function brierScore(ledger: readonly CalibrationRecord[]): number {
	const labelled = labelledRecords(ledger);
	if (labelled.length === 0) return 0;
	return (
		labelled.reduce((sum, r) => {
			const y = isPositive(r) ? 1 : 0;
			return sum + (r.predictedConfidence - y) ** 2;
		}, 0) / labelled.length
	);
}

/** Why the ledger does or does not earn a blocking gate right now. */
export interface Eligibility {
	eligible: boolean;
	labelledSamples: number;
	precisionAtThreshold: number;
	ece: number;
	brier: number;
	reasons: string[];
}

/** Compute gate eligibility from the current ledger; called fresh on every gate check. */
export function eligibility(ledger: readonly CalibrationRecord[]): Eligibility {
	const labelledSamples = labelledRecords(ledger).length;
	const precision = precisionAtThreshold(ledger, GATE_CONFIDENCE_THRESHOLD);
	const ece = expectedCalibrationError(ledger);
	const brier = brierScore(ledger);
	const reasons: string[] = [];
	if (labelledSamples < MIN_LABELLED_SAMPLES)
		reasons.push(`${labelledSamples} labelled samples (need ${MIN_LABELLED_SAMPLES})`);
	if (precision < MIN_PRECISION_AT_THRESHOLD)
		reasons.push(
			`precision at ${GATE_CONFIDENCE_THRESHOLD} is ${precision.toFixed(2)} (need ${MIN_PRECISION_AT_THRESHOLD.toFixed(2)})`,
		);
	if (ece > MAX_ECE) reasons.push(`ECE is ${ece.toFixed(3)} (need at most ${MAX_ECE.toFixed(2)})`);
	return {
		eligible: reasons.length === 0,
		labelledSamples,
		precisionAtThreshold: precision,
		ece,
		brier,
		reasons,
	};
}

/** True when the ledger has earned the right for confidence to block merges. */
export function isGateEligible(ledger: readonly CalibrationRecord[]): boolean {
	return eligibility(ledger).eligible;
}

/**
 * The gate mode for the current ledger. Recomputed from the ledger each
 * call, so a ledger whose eligibility decays demotes to advisory on its own.
 */
export function gateMode(ledger: readonly CalibrationRecord[]): GateMode {
	return isGateEligible(ledger) ? "blocking" : "advisory";
}

/** The result of running one predicted confidence through the merge gate. */
export interface GateDecision {
	mode: GateMode;
	/** True only when the gate is blocking and the confidence is below threshold. */
	blocks: boolean;
	eligible: boolean;
	/** Shown to the user either way: advisory when ineligible, the cause when blocking. */
	advisory: string;
}

/**
 * Run one predicted confidence through the gate. An ineligible ledger makes
 * confidence advisory (shown, never blocking); a blocking gate refuses
 * confidences below the gate threshold.
 */
export function evaluateConfidenceGate(
	ledger: readonly CalibrationRecord[],
	predictedConfidence: number,
): GateDecision {
	const check = eligibility(ledger);
	if (!check.eligible) {
		return {
			mode: "advisory",
			blocks: false,
			eligible: false,
			advisory: `confidence ${predictedConfidence.toFixed(2)} is advisory (gate not eligible: ${check.reasons.join("; ")})`,
		};
	}
	if (predictedConfidence < GATE_CONFIDENCE_THRESHOLD) {
		return {
			mode: "blocking",
			blocks: true,
			eligible: true,
			advisory: `confidence ${predictedConfidence.toFixed(2)} is below the gate threshold ${GATE_CONFIDENCE_THRESHOLD.toFixed(2)}`,
		};
	}
	return {
		mode: "blocking",
		blocks: false,
		eligible: true,
		advisory: `confidence ${predictedConfidence.toFixed(2)} clears the gate threshold ${GATE_CONFIDENCE_THRESHOLD.toFixed(2)}`,
	};
}

// --- Human-label path ------------------------------------------------------

/** Parse `ultrathink review label <headSha> <accepted|rejected|patched>`. */
export function parseReviewLabelArgs(
	args: readonly string[],
): { headSha: string; outcome: ReviewOutcome } | { error: string } {
	const [headSha, outcome] = args.map((arg) => arg.trim()).filter(Boolean);
	if (!headSha || !outcome)
		return { error: "Usage: ultrathink review label <headSha> <accepted|rejected|patched>" };
	if (!/^[0-9a-f]{7,40}$/i.test(headSha))
		return { error: `headSha must be a 7-40 character hex string, got "${headSha}"` };
	if (!REVIEW_OUTCOMES.includes(outcome.toLowerCase() as ReviewOutcome))
		return {
			error: `outcome must be one of ${REVIEW_OUTCOMES.join("|")}, got "${outcome}"`,
		};
	return { headSha: headSha.toLowerCase(), outcome: outcome.toLowerCase() as ReviewOutcome };
}

/** Serialize one ledger record as a single JSONL line. */
export function serializeRecord(record: CalibrationRecord): string {
	return JSON.stringify(record);
}

/** Parse a JSONL ledger; blank lines are ignored, malformed lines throw with their line number. */
export function readLedger(text: string): CalibrationRecord[] {
	const records: CalibrationRecord[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		try {
			records.push(JSON.parse(line) as CalibrationRecord);
		} catch {
			throw new Error(`review calibration ledger line ${i + 1} is not valid JSON`);
		}
	}
	return records;
}

/**
 * Append one label to the JSONL ledger text, returning the new text.
 * Append-only: a headSha that already has a label refuses a second write,
 * so past labels can never be edited. The returned text ends with a newline.
 */
export function appendLabel(existingText: string, record: CalibrationRecord): string {
	const existing = readLedger(existingText);
	if (existing.some((r) => r.headSha === record.headSha))
		throw new Error(
			`headSha ${record.headSha} already has a label; labels are append-only and cannot be edited`,
		);
	const prefix = existingText.length > 0 && !existingText.endsWith("\n") ? "\n" : "";
	return `${existingText}${prefix}${serializeRecord(record)}\n`;
}
