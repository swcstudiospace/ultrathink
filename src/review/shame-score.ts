// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Derived shame score (Program VI, Phase 164): the 0-5 score is a pure,
 * versioned function `f(finding cards, proof status)` shown as arithmetic.
 * No LLM number ever enters a verdict.
 *
 * Formula `shame_index.v1`:
 *   score = clamp(5 - SUM(weight[severity] * proof_factor[proof]), 0, 5)
 * Weights: blocker 2.0, major 0.9, minor 0.15, advisory 0.
 * Proof factors: supported 1.0, unproven 0.5, refuted 0; speculative is
 * excluded from the math entirely (shown in the breakdown, never deducted).
 *
 * Sycophancy guard: a score >= 4 claims the review is essentially clean, so
 * it requires zero proved (supported) findings with a non-zero weight; when
 * the arithmetic alone would still clear 4 despite a proved finding, the
 * score is capped below 4 and `sycophancyCapped` is set. Advisory findings
 * carry weight 0 and never trip the guard.
 *
 * Calibration hook: once the Phase 160 ledger is gate-eligible, a
 * per-category precision factor (default 1.0) multiplies the proof factor.
 * The factor is an injected predicate so the scorer stays pure and testable;
 * `ledgerCalibrationFactor` builds the default one from a ledger.
 */

import { isGateEligible, precisionAtThreshold, type CalibrationRecord } from "./calibration.ts";

/** Version of the scoring formula; echoed on every result. */
export const SHAME_INDEX_VERSION = "shame_index.v1" as const;

/** Finding severity on a finding card. */
export type FindingSeverity = "blocker" | "major" | "minor" | "advisory";

/** Proof status of a finding card. */
export type ProofStatus = "supported" | "unproven" | "refuted" | "speculative";

/** One finding card as seen by the scorer: severity, proof, optional category. */
export interface ShameFindingInput {
	/** Stable card id, echoed in the breakdown; defaults to the card index. */
	id?: string;
	severity: FindingSeverity;
	proof: ProofStatus;
	/** Closed-set category (Phase 163); calibration factors are keyed on it. */
	category?: string;
	/** Short human label, echoed in the breakdown. */
	message?: string;
}

/** Deduction weight per severity. Advisory never deducts. */
export const SEVERITY_WEIGHTS: Readonly<Record<FindingSeverity, number>> = {
	blocker: 2.0,
	major: 0.9,
	minor: 0.15,
	advisory: 0,
};

/** Proof factor per proof status. Speculative is excluded, so its factor is never applied. */
export const PROOF_FACTORS: Readonly<Record<ProofStatus, number>> = {
	supported: 1.0,
	unproven: 0.5,
	refuted: 0,
	speculative: 0,
};

/** Base score before deductions. */
export const SHAME_BASE_SCORE = 5;

/** Score ceiling applied by the sycophancy guard (just below the >= 4 claim). */
export const SYCOPHANCY_CAP = 3.99;

/** Per-category calibration multiplier; 1.0 until the ledger earns otherwise. */
export type CalibrationFactor = (category: string | undefined) => number;

export interface ScoreOptions {
	/** Injected calibration predicate; defaults to 1.0 for every category. */
	calibrationFactor?: CalibrationFactor;
}

/** One row of the breakdown table: one finding card, its deduction, and why. */
export interface ShameDeductionLine {
	id: string;
	severity: FindingSeverity;
	proof: ProofStatus;
	category?: string;
	weight: number;
	proofFactor: number;
	calibrationFactor: number;
	deduction: number;
	reason: string;
	/** Speculative cards are shown but excluded from the math. */
	excluded: boolean;
}

/** The scored result: verdict plus the full breakdown that sums to it. */
export interface ShameScoreResult {
	version: typeof SHAME_INDEX_VERSION;
	base: number;
	lines: ShameDeductionLine[];
	totalDeductions: number;
	bonusTotal: number;
	rawScore: number;
	score: number;
	/** True when the sycophancy guard capped the arithmetic score below 4. */
	sycophancyCapped: boolean;
	guardReason: string | null;
	excludedCount: number;
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function clampScore(value: number): number {
	return Math.min(SHAME_BASE_SCORE, Math.max(0, round4(value)));
}

/** A finding is "proved" for the sycophancy guard only when fully supported. */
function isProved(line: ShameDeductionLine): boolean {
	return line.proof === "supported" && line.weight > 0;
}

/**
 * Score finding cards under `shame_index.v1`. Pure and deterministic: the
 * same cards (and the same calibration factor) always produce the same
 * result, so a score can be replayed offline from the cards alone.
 * Speculative cards are listed with `excluded: true` and deduct nothing.
 */
export function scoreShame(
	cards: readonly ShameFindingInput[],
	options: ScoreOptions = {},
): ShameScoreResult {
	const calibrationFactor: CalibrationFactor = options.calibrationFactor ?? (() => 1.0);
	const lines: ShameDeductionLine[] = cards.map((card, index) => {
		const weight = SEVERITY_WEIGHTS[card.severity];
		const proofFactor = PROOF_FACTORS[card.proof];
		const factor = card.proof === "speculative" ? 1.0 : calibrationFactor(card.category);
		const excluded = card.proof === "speculative";
		const deduction = excluded ? 0 : round4(weight * proofFactor * factor);
		let reason: string;
		if (excluded) reason = "speculative: excluded from score math";
		else if (card.proof === "refuted") reason = "refuted: no deduction";
		else if (weight === 0) reason = "advisory: weight 0, no deduction";
		else reason = `${card.severity} ${weight} x ${card.proof} ${proofFactor}`;
		return {
			id: card.id ?? `card-${index}`,
			severity: card.severity,
			proof: card.proof,
			category: card.category,
			weight,
			proofFactor,
			calibrationFactor: round4(factor),
			deduction,
			reason,
			excluded,
		};
	});
	const totalDeductions = round4(lines.reduce((sum, line) => sum + line.deduction, 0));
	const rawScore = clampScore(SHAME_BASE_SCORE - totalDeductions);
	const proved = lines.filter(isProved);
	const capped = rawScore >= 4 && proved.length > 0;
	const score = capped ? SYCOPHANCY_CAP : rawScore;
	return {
		version: SHAME_INDEX_VERSION,
		base: SHAME_BASE_SCORE,
		lines,
		totalDeductions,
		bonusTotal: 0,
		rawScore,
		score,
		sycophancyCapped: capped,
		guardReason: capped
			? `score >= 4 blocked: ${proved.length} proved finding(s) (${proved
					.map((line) => `${line.id}: ${line.severity}`)
					.join(", ")})`
			: null,
		excludedCount: lines.filter((line) => line.excluded).length,
	};
}

/**
 * Sycophancy guard as a check on a claimed score: a claim >= 4 fails when
 * the cards carry any proved (supported, weighted) finding, no matter how
 * clean the claim sounds. Returns `ok: true` when the claim is allowed.
 */
export function checkSycophancyGuard(
	cards: readonly ShameFindingInput[],
	claimedScore: number,
): { ok: boolean; reason: string | null } {
	if (claimedScore < 4) return { ok: true, reason: null };
	const proved = cards.filter(
		(card) => card.proof === "supported" && SEVERITY_WEIGHTS[card.severity] > 0,
	);
	if (proved.length === 0) return { ok: true, reason: null };
	return {
		ok: false,
		reason: `score >= 4 blocked: ${proved.length} proved finding(s) (${proved
			.map((card) => `${card.id ?? card.severity}: ${card.severity}`)
			.join(", ")})`,
	};
}

/**
 * Calibration factor from a Phase 160 ledger. Until the ledger is
 * gate-eligible the factor is 1.0 for every category; once eligible it is
 * the per-category precision when supplied, else the overall precision at
 * the gate threshold. The result is clamped to 0..1.
 */
export function ledgerCalibrationFactor(
	ledger: readonly CalibrationRecord[],
	precisionByCategory?: Readonly<Record<string, number>>,
): CalibrationFactor {
	if (!isGateEligible(ledger)) return () => 1.0;
	const overall = precisionAtThreshold(ledger, 0.8);
	return (category) => {
		const precision = (category !== undefined && precisionByCategory?.[category]) || overall;
		return Math.min(1, Math.max(0, precision));
	};
}

/** Render the breakdown as a human-readable table; sums to the verdict score. */
export function renderShameBreakdown(result: ShameScoreResult): string {
	const rows = result.lines.map(
		(line) =>
			`${line.id}  ${line.severity}/${line.proof}  -${line.deduction.toFixed(2)}  (${line.reason})`,
	);
	const parts = [
		`shame score (${result.version}): base ${result.base.toFixed(2)}`,
		...rows,
		`total deductions: -${result.totalDeductions.toFixed(2)}`,
		`bonuses: +${result.bonusTotal.toFixed(2)}`,
		`raw score: ${result.rawScore.toFixed(2)}`,
	];
	if (result.sycophancyCapped) {
		parts.push(`sycophancy guard: capped to ${result.score.toFixed(2)} (${result.guardReason})`);
	}
	parts.push(`score: ${result.score.toFixed(2)}`);
	return parts.join("\n");
}
