// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Whether another automated fix round is worth running, as a superposition of two branches: `fix` and
 * `hand_off`. The rounds so far are the evidence; the heavier branch is the decision.
 *
 * This is a progress bound, not a round cap: every round that reaches a new best score or a new low
 * finding count resets it, so a loop that keeps improving keeps running for as long as it improves.
 */
import {
	accrue,
	collapse,
	type Evidence,
	SCALE,
	superpose,
	type Weighted,
} from "../continuum/superposition.ts";

export type FixBranch = "fix" | "hand_off";

/** `shadow` records the decision and changes nothing; `enforce` lets a hand-off stop the loop. */
export type CollapseMode = "off" | "shadow" | "enforce";

const COLLAPSE_ENV = "ULTRATHINK_COLLAPSE";

/** What one reviewed round contributes: its score and how many findings it left open. */
export interface RoundSignal {
	readonly score: number | null | undefined;
	readonly open: number;
}

export interface CollapseRecord {
	/** 1-based round the decision follows. */
	readonly round: number;
	readonly mode: Exclude<CollapseMode, "off">;
	readonly chosen: FixBranch;
	readonly weights: readonly Weighted<FixBranch>[];
	readonly evidence: readonly Evidence<FixBranch>[];
}

/** The prior favours fixing, so one bad round never hands off on its own. */
const SEEDS = [
	{ id: "fix", seed: 3 },
	{ id: "hand_off", seed: 1 },
] as const satisfies readonly { id: FixBranch; seed: number }[];

export function collapseMode(
	env: Readonly<Record<string, string | undefined>>,
	fallback: CollapseMode,
): CollapseMode {
	const value = env[COLLAPSE_ENV]?.trim().toLowerCase();
	return value === "off" || value === "shadow" || value === "enforce" ? value : fallback;
}

/** Rounds since the last one that set a new best score or a new low finding count. */
function staleRounds(history: readonly RoundSignal[]): number {
	let bestScore = Number.NEGATIVE_INFINITY;
	let fewestOpen = Number.POSITIVE_INFINITY;
	let stale = 0;
	for (const round of history) {
		const score = round.score ?? Number.NEGATIVE_INFINITY;
		const improved = score > bestScore || round.open < fewestOpen;
		stale = improved ? 0 : stale + 1;
		bestScore = Math.max(bestScore, score);
		fewestOpen = Math.min(fewestOpen, round.open);
	}
	return stale;
}

/**
 * The deterministic evidence: what the latest round did against the one before, and how long it has
 * stalled. The signals are independent, so their factors multiply: a round that is both worse and long
 * stalled weighs far more towards a hand-off than either alone.
 */
function roundEvidence(history: readonly RoundSignal[]): Evidence<FixBranch>[] {
	const latest = history.at(-1);
	const previous = history.at(-2);
	if (!latest || !previous) return [];
	const evidence: Evidence<FixBranch>[] = [];
	if (latest.open < previous.open) {
		evidence.push({ branch: "fix", factor: { num: 2, den: 1 }, source: "fewer-findings" });
	} else if (latest.open > previous.open) {
		evidence.push({ branch: "hand_off", factor: { num: 2, den: 1 }, source: "more-findings" });
	}
	const score = latest.score ?? Number.NEGATIVE_INFINITY;
	const before = previous.score ?? Number.NEGATIVE_INFINITY;
	if (score > before) {
		evidence.push({ branch: "fix", factor: { num: 2, den: 1 }, source: "score-rose" });
	} else if (score < before) {
		evidence.push({ branch: "hand_off", factor: { num: 2, den: 1 }, source: "score-fell" });
	}
	const stale = staleRounds(history);
	if (stale > 1) {
		evidence.push({ branch: "hand_off", factor: { num: stale, den: 1 }, source: "stalled" });
	}
	return evidence;
}

/** Collapses the two branches on the rounds so far plus any outside evidence (a model's probability). */
export function decideNextRound(input: {
	history: readonly RoundSignal[];
	mode: Exclude<CollapseMode, "off">;
	extra?: readonly Evidence<FixBranch>[];
}): CollapseRecord {
	const evidence = [...roundEvidence(input.history), ...(input.extra ?? [])];
	const weights = accrue(superpose(SEEDS), evidence);
	return {
		round: input.history.length,
		mode: input.mode,
		chosen: collapse(weights).id,
		weights,
		evidence,
	};
}

/** One audit line: the chosen branch, both weights as whole percentages, and what moved them. */
export function describeCollapse(record: CollapseRecord): string {
	const fixWeight = record.weights.find((branch) => branch.id === "fix")?.weight ?? 0;
	// The second share is the rest of 100, so two halves never print as 101%.
	const fix = Math.round((fixWeight * 100) / SCALE);
	const sources = record.evidence.map((item) => item.source).join(", ") || "no evidence yet";
	return `round ${record.round} collapsed to ${record.chosen} (fix ${fix}%, hand_off ${100 - fix}%; ${sources}; ${record.mode})`;
}
