// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Wave-out policy. The CI fix loop keeps its rule of no round cap: a loop that keeps
 * improving keeps running. It hands the PR to a surface when another automated round
 * is not a meaningful attempt any more: the same finding survives fixes, one file
 * keeps producing the same class of finding, or the best score stops moving.
 */
import { isSurfaceId, type SurfaceId, type WaveAssignee } from "./log.ts";

export type WaveTrigger =
	| "recurrence"
	| "pattern"
	| "stalled"
	| "fixer_stopped"
	| "no_findings"
	| "workflow_files"
	| "checks_failing"
	| "merge_conflict"
	| "released";

export interface RaisedFinding {
	id: string;
	kind: string;
	path?: string;
	/** Ledger round the finding was first raised in. */
	roundRaised: number;
}

/** One review's standing, comparable across rounds and runs. */
export interface RoundScore {
	score: number;
	/** Open scored findings after the round. */
	open: number;
}

/** What the loop knows when it decides whether to try again. */
export interface StallEvidence {
	/** Finished reviews since the last wave, oldest first; the last is the latest. */
	scores: readonly RoundScore[];
	/** The latest review's ledger round and the findings it raised. */
	latest: { round: number; raised: readonly RaisedFinding[] };
	/** Every finding the ledger holds, whatever its disposition. */
	history: readonly RaisedFinding[];
}

export interface WaveLimits {
	/** A finding still raised this many reviews after it first appeared has survived its fixes. */
	survivedReviews: number;
	/** Distinct findings of one kind in one file that make it a pattern. */
	patternRepeats: number;
	/** Reviews in a row without a new best before the loop counts as stalled. */
	stallRounds: number;
}

export const DEFAULT_WAVE_LIMITS: WaveLimits = {
	survivedReviews: 3,
	patternRepeats: 3,
	stallRounds: 3,
};

export interface StallSignal {
	trigger: "recurrence" | "pattern" | "stalled";
	reason: string;
}

function recurrenceSignal(
	latest: StallEvidence["latest"],
	limits: WaveLimits,
): StallSignal | undefined {
	const survivor = latest.raised
		.filter((finding) => latest.round - finding.roundRaised >= limits.survivedReviews)
		.sort((a, b) => a.roundRaised - b.roundRaised)[0];
	if (!survivor) return undefined;
	return {
		trigger: "recurrence",
		reason: `${survivor.id} is still raised ${latest.round - survivor.roundRaised} reviews after it first appeared.`,
	};
}

function patternSignal(evidence: StallEvidence, limits: WaveLimits): StallSignal | undefined {
	for (const raised of evidence.latest.raised) {
		if (!raised.path) continue;
		// Distinct rounds, so one review listing several real defects is not a pattern.
		const introductions = new Set(
			evidence.history
				.filter((finding) => finding.path === raised.path && finding.kind === raised.kind)
				.map((finding) => finding.roundRaised),
		).size;
		if (introductions >= limits.patternRepeats) {
			return {
				trigger: "pattern",
				reason: `New ${raised.kind} findings in ${raised.path} appeared in ${introductions} separate rounds.`,
			};
		}
	}
	return undefined;
}

function stalledSignal(scores: readonly RoundScore[], limits: WaveLimits): StallSignal | undefined {
	let best: RoundScore | undefined;
	let sinceBest = 0;
	for (const round of scores) {
		const improved =
			!best || round.score > best.score || (round.score === best.score && round.open < best.open);
		if (improved) {
			best = round;
			sinceBest = 0;
		} else {
			sinceBest++;
		}
	}
	if (!best || sinceBest < limits.stallRounds) return undefined;
	return {
		trigger: "stalled",
		reason: `${sinceBest} reviews in a row did not beat ${best.score}/5 with ${best.open} open finding(s).`,
	};
}

/**
 * Why another automated fix round would not be a meaningful attempt, or undefined to
 * let the loop continue. Nothing is judged on a single review: a fix is always tried.
 */
export function stallSignal(
	evidence: StallEvidence,
	limits: WaveLimits = DEFAULT_WAVE_LIMITS,
): StallSignal | undefined {
	if (evidence.scores.length < 2) return undefined;
	return (
		recurrenceSignal(evidence.latest, limits) ??
		patternSignal(evidence, limits) ??
		stalledSignal(evidence.scores, limits)
	);
}

const DEFAULT_WAVE_SURFACES: readonly SurfaceId[] = ["muse", "duet"];

/**
 * Surface order from `ULTRATHINK_WAVE_SURFACES` (comma separated). `off` disables
 * waves; unset or unrecognised keeps the default.
 */
export function waveSurfaces(env: Record<string, string | undefined>): readonly SurfaceId[] {
	const raw = env.ULTRATHINK_WAVE_SURFACES?.trim().toLowerCase();
	if (!raw) return DEFAULT_WAVE_SURFACES;
	if (raw === "off") return [];
	const chosen = [...new Set(raw.split(",").map((part) => part.trim()))].filter(isSurfaceId);
	return chosen.length > 0 ? chosen : DEFAULT_WAVE_SURFACES;
}

export function waveLimits(env: Record<string, string | undefined>): WaveLimits {
	const stall = Number(env.ULTRATHINK_WAVE_STALL_ROUNDS);
	return Number.isInteger(stall) && stall >= 2
		? { ...DEFAULT_WAVE_LIMITS, stallRounds: stall }
		: DEFAULT_WAVE_LIMITS;
}

/** The next surface that has not had a wave on this PR, else the owner. */
export function nextAssignee(
	order: readonly SurfaceId[],
	tried: ReadonlySet<WaveAssignee>,
): WaveAssignee {
	return order.find((surface) => !tried.has(surface)) ?? "owner";
}
