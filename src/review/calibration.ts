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
 * path (`ultrathink review label <headSha> <outcome> [--finding <id>]`) appends
 * the outcome. Labels are append-only per (headSha, finding): a finding that
 * already has a label is never edited, and a legacy whole-head label blocks
 * later labels for that head. Only gate-eligible labels count as samples:
 * fix-loop auto-labels and labels by the PR author are excluded (Phase 174);
 * legacy records without labeler fields still parse and count.
 */

export type ReviewOutcome = "accepted" | "rejected" | "patched";

const REVIEW_OUTCOMES: readonly ReviewOutcome[] = ["accepted", "rejected", "patched"];

/** One finding verdict in the calibration ledger. */
export interface CalibrationRecord {
	/** Commit the finding was made at; part of the label-path key. */
	headSha: string;
	/** Stable finding key within the head (Phase 174); absent on legacy whole-head records. */
	findingId?: string;
	/** Finding category (security, correctness, ...), when the card carried one. */
	category?: string;
	/** Reviewer confidence in the finding, 0..1; written at review time. */
	predictedConfidence?: number;
	/** Human outcome: the finding stood, was wrong, or was fixed as suggested. */
	outcome: ReviewOutcome;
	/** Reviewer identity; "muse" in this phase. */
	source: string;
	/** Model that produced the finding. */
	model: string;
	/** Who appended the label (GitHub login), when known. */
	labelledBy?: string;
	/** Author of the reviewed PR (GitHub login), when known. */
	prAuthor?: string;
	/** How the label was produced; `auto` (fix-loop) labels never count toward eligibility. */
	labelKind?: "human" | "merge_outcome" | "auto";
	/** When the human label was appended (ISO). */
	labelledAt?: string;
}

/** Confidence at or above this is treated as a positive prediction. */
const GATE_CONFIDENCE_THRESHOLD = 0.8;
/** Minimum labelled samples before the gate can block. */
const MIN_LABELLED_SAMPLES = 20;
/** Minimum precision at the gate threshold before the gate can block. */
const MIN_PRECISION_AT_THRESHOLD = 0.8;
/** Maximum expected calibration error before the gate can block. */
const MAX_ECE = 0.1;
/** Default ECE bin count. */
const ECE_BINS = 10;

/** What the merge gate does with confidence: block on it, or show it only. */
export type GateMode = "blocking" | "advisory";

/** A record pairs a prediction with an outcome: the only kind metrics count. */
interface LabelledRecord extends CalibrationRecord {
	predictedConfidence: number;
}

/**
 * True when a record may count toward gate eligibility: it pairs a prediction with an outcome,
 * was not produced by the fix loop itself (`auto` labels are self-fulfilling), and - when both
 * logins are known - was not labelled by the PR author. Legacy records without labeler fields
 * count, so pre-Phase-174 ledgers keep their meaning.
 */
export function isGateEligibleRecord(record: CalibrationRecord): boolean {
	if (record.predictedConfidence === undefined) return false;
	if (record.labelKind === "auto") return false;
	if (
		record.labelledBy !== undefined &&
		record.prAuthor !== undefined &&
		record.labelledBy.toLowerCase() === record.prAuthor.toLowerCase()
	) {
		return false;
	}
	return true;
}

function isLabelledRecord(record: CalibrationRecord): record is LabelledRecord {
	return isGateEligibleRecord(record);
}

/** The binary correctness a metric scores: accepted/patched are positive, rejected is negative. */
function isPositive(record: CalibrationRecord): boolean {
	return record.outcome !== "rejected";
}

/** Records carrying both a prediction and an outcome. */
function labelledRecords(ledger: readonly CalibrationRecord[]): LabelledRecord[] {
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
	const sums = Array.from({ length: binCount }, () => ({ confidence: 0, positive: 0, count: 0 }));
	for (const record of labelled) {
		const bin = Math.min(
			binCount - 1,
			Math.floor(Math.max(0, Math.min(1, record.predictedConfidence)) * binCount),
		);
		sums[bin]!.confidence += record.predictedConfidence;
		sums[bin]!.positive += isPositive(record) ? 1 : 0;
		sums[bin]!.count += 1;
	}
	let error = 0;
	for (const bin of sums) {
		if (bin.count === 0) continue;
		error +=
			(bin.count / labelled.length) *
			Math.abs(bin.confidence / bin.count - bin.positive / bin.count);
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

const LABEL_USAGE =
	"Usage: ultrathink review label <headSha> <accepted|rejected|patched> [--finding <id>] [--category <name>] [--by <login>] [--author <login>]";

/**
 * Parse `ultrathink review label <headSha> <outcome> [flags]`. The flags carry the per-finding
 * key and labeler identity Phase 174 needs; positional-only invocations stay valid (legacy
 * whole-head labels).
 */
export function parseReviewLabelArgs(args: readonly string[]):
	| {
			headSha: string;
			outcome: ReviewOutcome;
			findingId?: string;
			category?: string;
			labelledBy?: string;
			prAuthor?: string;
	  }
	| { error: string } {
	const positional: string[] = [];
	const flags: Record<string, string> = {};
	for (let i = 0; i < args.length; i += 1) {
		const arg = (args[i] as string).trim();
		if (!arg) continue;
		if (arg === "--finding" || arg === "--category" || arg === "--by" || arg === "--author") {
			const value = args[i + 1]?.trim();
			if (!value || value.startsWith("--")) return { error: LABEL_USAGE };
			flags[arg] = value;
			i += 1;
		} else if (arg.startsWith("--")) {
			return { error: LABEL_USAGE };
		} else {
			positional.push(arg);
		}
	}
	const [headSha, outcome] = positional;
	if (!headSha || !outcome || positional.length !== 2) return { error: LABEL_USAGE };
	if (!/^[0-9a-f]{7,40}$/i.test(headSha))
		return { error: `headSha must be a 7-40 character hex string, got "${headSha}"` };
	if (!REVIEW_OUTCOMES.includes(outcome.toLowerCase() as ReviewOutcome))
		return {
			error: `outcome must be one of ${REVIEW_OUTCOMES.join("|")}, got "${outcome}"`,
		};
	return {
		headSha: headSha.toLowerCase(),
		outcome: outcome.toLowerCase() as ReviewOutcome,
		...(flags["--finding"] !== undefined ? { findingId: flags["--finding"] } : {}),
		...(flags["--category"] !== undefined ? { category: flags["--category"] } : {}),
		...(flags["--by"] !== undefined ? { labelledBy: flags["--by"] } : {}),
		...(flags["--author"] !== undefined ? { prAuthor: flags["--author"] } : {}),
	};
}

/** Serialize one ledger record as a single JSONL line. */
function serializeRecord(record: CalibrationRecord): string {
	return JSON.stringify(record);
}

/** Parse a JSONL ledger; blank lines are ignored, malformed lines throw with their line number. */
export function readLedger(text: string): CalibrationRecord[] {
	const records: CalibrationRecord[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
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
 * Append one label to the JSONL ledger text, returning the new text. Append-only per finding:
 * the same (headSha, findingId) refuses a second write, and a legacy whole-head label (no
 * findingId on either side) blocks any later label for that head. Distinct findings on one
 * head each get their own record. The returned text ends with a newline.
 */
export function appendLabel(existingText: string, record: CalibrationRecord): string {
	const existing = readLedger(existingText);
	const duplicate = existing.some(
		(r) =>
			r.headSha === record.headSha &&
			(r.findingId === undefined ||
				record.findingId === undefined ||
				r.findingId === record.findingId),
	);
	if (duplicate)
		throw new Error(
			`headSha ${record.headSha}${record.findingId !== undefined ? ` finding ${record.findingId}` : ""} already has a label; labels are append-only and cannot be edited`,
		);
	const prefix = existingText.length > 0 && !existingText.endsWith("\n") ? "\n" : "";
	return `${existingText}${prefix}${serializeRecord(record)}\n`;
}
