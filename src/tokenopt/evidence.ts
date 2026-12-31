// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Token-optimisation evidence service (Ultrathink 40 feature 16).
 * Pure: no I/O, deterministic.
 *
 * A token-saving strategy (elision, normalisation, compaction) is
 * ADOPTED per repo only on evidence: trial runs in that repo,
 * measured against the repo's own baseline, with the quality gate
 * green. Latency here is the loop's wall-clock proxy the trials
 * record; the rule is the same whatever the metric — a strategy
 * that saves tokens and breaks quality is rejected on the quality
 * evidence, and a strategy with two enthusiastic trials is
 * "insufficient evidence", not a trend.
 *
 * Verdicts: adopt / reject / insufficient-evidence, each carrying
 * the numbers that decided it. Adoption is per repo: a strategy
 * proven in one repo has earned nothing in another.
 */

export interface StrategyTrial {
	repo: string;
	strategy: string;
	/** Mean input tokens per run WITHOUT the strategy. */
	baselineTokens: number;
	/** Mean input tokens per run WITH the strategy. */
	strategyTokens: number;
	/** The repo's quality gate under the strategy. */
	qualityGate: "pass" | "fail" | "not-run";
	/** Trial runs behind these numbers. */
	runs: number;
}

/** Fewer trial runs than this is anecdote, not evidence. */
export const EVIDENCE_MIN_RUNS = 5;
/** A strategy must save at least this fraction of tokens to be worth its risk. */
export const EVIDENCE_MIN_SAVING = 0.1;

export type AdoptionVerdict = "adopt" | "reject" | "insufficient-evidence";

export interface StrategyEvidence {
	repo: string;
	strategy: string;
	runs: number;
	/** Fraction of tokens saved (strategy vs baseline); negative = the strategy COSTS tokens. */
	savingFraction: number;
	verdict: AdoptionVerdict;
	basis: string;
}

/** Judge one repo × strategy from its trial record. */
export function judgeStrategy(trial: StrategyTrial): StrategyEvidence {
	// Malformed data fails CLOSED: non-finite or negative counts
	// make every comparison below false in the dangerous direction
	// (NaN is never < the bar, NaN runs are never < the minimum),
	// so without this guard a corrupted trial would ADOPT. It is
	// named insufficient-evidence: the trial must be re-measured,
	// not believed.
	if (
		!Number.isFinite(trial.baselineTokens) ||
		!Number.isFinite(trial.strategyTokens) ||
		!Number.isFinite(trial.runs) ||
		trial.baselineTokens < 0 ||
		trial.strategyTokens < 0 ||
		trial.runs < 0
	) {
		return {
			repo: trial.repo,
			strategy: trial.strategy,
			runs: trial.runs,
			savingFraction: 0,
			verdict: "insufficient-evidence",
			basis: `malformed trial data for ${trial.strategy} in ${trial.repo} (non-finite or negative counts) — re-measure; a corrupted trial adopts nothing`,
		};
	}
	const rawSaving =
		trial.baselineTokens === 0
			? 0
			: (trial.baselineTokens - trial.strategyTokens) / trial.baselineTokens;
	// The BAR compares the true fraction; rounding is for display
	// only. (A 9.96% saving rounds to 0.100 — it must still fail a
	// 10% bar, or the bar is a lie at its own edge.)
	const savingFraction = Math.round(rawSaving * 1000) / 1000;
	const base = { repo: trial.repo, strategy: trial.strategy, runs: trial.runs, savingFraction };
	if (trial.qualityGate === "fail") {
		return {
			...base,
			verdict: "reject",
			basis: `quality gate FAILED under ${trial.strategy} in ${trial.repo} — a saving that breaks quality is not a saving`,
		};
	}
	if (trial.qualityGate === "not-run" || trial.runs < EVIDENCE_MIN_RUNS) {
		return {
			...base,
			verdict: "insufficient-evidence",
			basis:
				trial.qualityGate === "not-run"
					? `the quality gate has not run under ${trial.strategy} in ${trial.repo} — no adoption without it`
					: `only ${trial.runs} trial run(s) in ${trial.repo} — fewer than the ${EVIDENCE_MIN_RUNS} evidence requires`,
		};
	}
	if (rawSaving < EVIDENCE_MIN_SAVING) {
		return {
			...base,
			verdict: "reject",
			basis: `saving ${(rawSaving * 100).toFixed(1)}% in ${trial.repo} is below the ${(EVIDENCE_MIN_SAVING * 100).toFixed(0)}% adoption bar — not worth the strategy's risk`,
		};
	}
	return {
		...base,
		verdict: "adopt",
		basis: `saving ${(rawSaving * 100).toFixed(1)}% over ${trial.runs} runs in ${trial.repo} with the quality gate green`,
	};
}

/** Judge a whole trial set; verdicts sorted by repo then strategy for a stable report. */
export function judgeStrategies(trials: readonly StrategyTrial[]): StrategyEvidence[] {
	return trials
		.map(judgeStrategy)
		.sort((a, b) => a.repo.localeCompare(b.repo) || a.strategy.localeCompare(b.strategy));
}
