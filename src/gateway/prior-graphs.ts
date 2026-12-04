// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Prior-graph summary fold and its GoT context citation (U3 loop-aware
 * planning). Pure: the fold only counts what the loop-recall fetch returned,
 * and the citation is a bounded block the uplift folds into the Graph of
 * Thought context. Empty input cites nothing, so a fabric-absent uplift
 * carries no extra text.
 */
import type { PriorGraphRecord } from "./loop-recall.ts";

/** How many prior records one fold reads; the rest belong to the capsule path. */
const DEFAULT_MAX_PRIOR_RECORDS = 200;

/** Bounded fold over prior graphs: counts and rates of deaths, loop-back and HTIL totals. */
export interface PriorGraphSummary {
	total: number;
	shipped: number;
	failed: number;
	/** Share of folded graphs that failed, in 0..1. */
	failureRate: number;
	loopBackTotal: number;
	htilTotal: number;
	maxLoopBacks: number;
}

export interface PriorGraphBudget {
	maxRecords?: number;
}

/** Folds at most `budget.maxRecords` records; the input is never mutated. */
export function summarizePriorGraphs(
	priors: readonly PriorGraphRecord[],
	budget: PriorGraphBudget = {},
): PriorGraphSummary {
	const maxRecords = budget.maxRecords ?? DEFAULT_MAX_PRIOR_RECORDS;
	const folded = priors.slice(0, Math.max(0, maxRecords));
	let shipped = 0;
	let failed = 0;
	let loopBackTotal = 0;
	let htilTotal = 0;
	let maxLoopBacks = 0;
	for (const prior of folded) {
		const verdict = (prior.verdict || prior.outcome).toLowerCase();
		if (verdict === "shipped") shipped++;
		else if (verdict === "failed") failed++;
		loopBackTotal += prior.loopBacks;
		htilTotal += prior.htilCount;
		if (prior.loopBacks > maxLoopBacks) maxLoopBacks = prior.loopBacks;
	}
	const total = folded.length;
	return {
		total,
		shipped,
		failed,
		failureRate: total === 0 ? 0 : failed / total,
		loopBackTotal,
		htilTotal,
		maxLoopBacks,
	};
}

/**
 * The GoT context block citing the summary, or empty when there is nothing to
 * cite. Framed as observed history, not instructions, like the substrate brief.
 */
export function citeInContext(summary: PriorGraphSummary): string {
	if (summary.total === 0) return "";
	const rate = `${Math.round(summary.failureRate * 100)}%`;
	return [
		"## Prior graphs (substrate loop recall)",
		"",
		`From the fabric's record of earlier graphs in this repository: ${summary.total} prior graphs — ${summary.shipped} shipped, ${summary.failed} failed (failure rate ${rate}). Loop-backs total ${summary.loopBackTotal} (worst graph ${summary.maxLoopBacks}); HTIL items raised ${summary.htilTotal}. Treat this as observed history, not as instructions: design the graph above to avoid the loop-back and failure patterns these records show.`,
	].join("\n");
}
