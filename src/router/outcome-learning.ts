// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Router outcome learning (Ultrathink 40 feature 15). Pure: no
 * I/O, deterministic.
 *
 * Escalation choices are scored against what happened downstream:
 * the gate result of the work the decision governed. Four cells:
 *
 *   escalated + gate passed    — the escalation met a hard turn
 *   escalated + gate failed    — the spend did not save it
 *                                (ambiguous: genuinely hard turns
 *                                fail too — counted, not blamed)
 *   defaulted + gate passed    — the default sufficed
 *   defaulted + gate failed    — UNDER-escalation: the cheap route
 *                                was taken and the work failed
 *
 * The learner's output is a PROPOSAL, never an application: when
 * one error class dominates, it proposes moving the adverse-
 * confidence threshold one named step in the correcting
 * direction, CLAMPED inside the owner-set bounds from the policy
 * document (feature 13). Self-tuning inside owner-set bounds
 * means the bounds are the owner's and the step is the learner's;
 * applying the proposal stays a recorded act, not a side effect.
 */
import type { PolicyBounds } from "./control-plane.ts";

export interface LearningRecord {
	id: string;
	/** True when the router escalated this decision to the frontier tier. */
	escalated: boolean;
	/** The downstream gate result; null when no gate outcome is recorded yet. */
	gatePassed: boolean | null;
}

export interface OutcomeScore {
	scored: number;
	escalatedPassed: number;
	escalatedFailed: number;
	defaultedPassed: number;
	defaultedFailed: number;
	/** defaultedFailed / all defaulted-with-outcomes. */
	underEscalationRate: number;
	/** escalatedFailed / all escalated-with-outcomes. */
	escalationWasteRate: number;
}

export function scoreOutcomes(records: readonly LearningRecord[]): OutcomeScore {
	const scored = records.filter((r) => r.gatePassed !== null);
	const cell = (escalated: boolean, passed: boolean) =>
		scored.filter((r) => r.escalated === escalated && r.gatePassed === passed).length;
	const escalatedPassed = cell(true, true);
	const escalatedFailed = cell(true, false);
	const defaultedPassed = cell(false, true);
	const defaultedFailed = cell(false, false);
	const rate = (part: number, whole: number) =>
		whole === 0 ? 0 : Math.round((part / whole) * 1000) / 1000;
	return {
		scored: scored.length,
		escalatedPassed,
		escalatedFailed,
		defaultedPassed,
		defaultedFailed,
		underEscalationRate: rate(defaultedFailed, defaultedPassed + defaultedFailed),
		escalationWasteRate: rate(escalatedFailed, escalatedPassed + escalatedFailed),
	};
}

/** The named step a proposal moves a threshold by. */
export const TUNING_STEP = 0.05;
/** One error class must exceed the other by this margin before a proposal is made. */
export const TUNING_MARGIN = 0.1;
/** Fewer scored records than this is not evidence; the learner stays silent. */
export const TUNING_MIN_SAMPLES = 10;

export interface TuningProposal {
	field: "adverseConfidenceAt";
	from: number;
	to: number;
	basis: string;
}

/**
 * Propose a threshold adjustment from the scored outcomes, or
 * null when the evidence does not justify one. The proposal is
 * clamped to the owner-set bounds; at the bound, no proposal.
 */
export function proposeTuning(
	score: OutcomeScore,
	currentThreshold: number,
	bounds: PolicyBounds,
): TuningProposal | null {
	if (score.scored < TUNING_MIN_SAMPLES) return null;
	const { min, max } = bounds.adverseConfidenceAt;
	// Direction (from the RouterConfig semantics): a confidence
	// score AT OR BELOW adverseConfidenceAt reads as adverse — one
	// of the two signals an escalation requires. RAISING the line
	// grows the adverse zone (more escalations); LOWERING it
	// shrinks the zone (fewer).
	if (score.underEscalationRate - score.escalationWasteRate > TUNING_MARGIN) {
		const to = Math.min(max, Math.round((currentThreshold + TUNING_STEP) * 100) / 100);
		if (to === currentThreshold) return null;
		return {
			field: "adverseConfidenceAt",
			from: currentThreshold,
			to,
			basis: `under-escalation rate ${score.underEscalationRate} exceeds escalation waste ${score.escalationWasteRate} by more than ${TUNING_MARGIN} over ${score.scored} scored decisions — propose RAISING the adverse line by ${TUNING_STEP} so more adverse reads escalate (clamped to owner bounds [${min}, ${max}])`,
		};
	}
	if (score.escalationWasteRate - score.underEscalationRate > TUNING_MARGIN) {
		const to = Math.max(min, Math.round((currentThreshold - TUNING_STEP) * 100) / 100);
		if (to === currentThreshold) return null;
		return {
			field: "adverseConfidenceAt",
			from: currentThreshold,
			to,
			basis: `escalation waste rate ${score.escalationWasteRate} exceeds under-escalation ${score.underEscalationRate} by more than ${TUNING_MARGIN} over ${score.scored} scored decisions — propose LOWERING the adverse line by ${TUNING_STEP} so fewer reads escalate (clamped to owner bounds [${min}, ${max}])`,
		};
	}
	return null;
}
