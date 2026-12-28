// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review tier escalation (ULTRATHINK-54): when review rounds fail to
 * converge, the review escalates to a stronger model instead of handing
 * the PR to a surface - the escalation point the owner ruled into the
 * continuum (2026-12-25), with the ladder contents ruled as OD-1
 * Option A (2026-12-28):
 *
 *   Tier 0 - the muse leg, exactly as today.
 *   Tier 1 - the claude leg with ULTRATHINK_CLAUDE_REVIEW_MODEL raised
 *            from the claude-haiku-5-5 default to a Sonnet-class model.
 *   Tier 2 - the OpenRouter leg pinned to a stronger model than
 *            meta/muse-ember-1.1:free; by the owner's standing ruling
 *            the rung is a `:free` model (the shared OpenRouter account
 *            is free-models-only for non-Jev use).
 *   Ladder exhausted - the node is held and the Session Lane work order
 *            fires, as the last resort it always was.
 *
 * The qwen and deepseek legs stay availability failover inside the
 * hierarchy; they are never ladder rungs. The ladder is configuration:
 * each rung's model resolves from its own env override, so re-pinning a
 * rung is an env change, not a code change.
 */
import type { HierarchyLeg } from "./review-hierarchy.ts";

/** One rung of the escalation ladder: the leg that reviews, and the env its model resolves from. */
export interface ReviewTier {
	tier: number;
	leg: HierarchyLeg;
	/** Env overrides applied to the review call at this tier (model pins). */
	modelEnv: Record<string, string>;
	description: string;
}

/** Tier 1's model env: the variable the claude leg's model resolves from. */
export const TIER1_CLAUDE_MODEL_ENV = "ULTRATHINK_CLAUDE_REVIEW_MODEL";
/** Operator override for tier 1's model pin. */
export const TIER1_MODEL_OVERRIDE_ENV = "ULTRATHINK_REVIEW_TIER1_CLAUDE_MODEL";
/** Tier 1's ruled default: a Sonnet-class model (OD-1 Option A). */
export const TIER1_DEFAULT_MODEL = "claude-sonnet-5-5";
/**
 * Tier 2's model env: the variable the OpenRouter leg's model resolves
 * from in the live review - the one the muse-review workflow passes
 * (`.github/workflows/muse-review.yml`). (F-1: this previously named
 * ULTRATHINK_REVIEW_MODEL, which only the hierarchy module's own
 * resolver reads; a pin written to it would never reach the leg that
 * actually reviews.)
 */
export const TIER2_OPENROUTER_MODEL_ENV = "ULTRATHINK_OPENROUTER_MODEL";
/** Operator override for tier 2's model pin. */
export const TIER2_MODEL_OVERRIDE_ENV = "ULTRATHINK_REVIEW_TIER2_OPENROUTER_MODEL";
/** Tier 2's ruled default: a stronger `:free` model than the muse ember (OD-1 Option A). */
export const TIER2_DEFAULT_MODEL = "z-ai/glm-5.3:free";

/**
 * An env pin: a set-but-empty (or whitespace-only) variable is the
 * usual shape of an unset workflow variable, so it falls back to the
 * ruled default instead of pinning an empty model (F-2).
 */
function envPin(env: Record<string, string | undefined>, name: string, fallback: string): string {
	const raw = env[name]?.trim();
	return raw ? raw : fallback;
}

/** The ruled ladder (OD-1 Option A), models resolved from env overrides. */
export function resolveReviewTiers(
	env: Record<string, string | undefined> = process.env,
): ReviewTier[] {
	return [
		{
			tier: 0,
			leg: "muse",
			modelEnv: {},
			description: "muse leg, as today",
		},
		{
			tier: 1,
			leg: "claude",
			modelEnv: {
				[TIER1_CLAUDE_MODEL_ENV]: envPin(env, TIER1_MODEL_OVERRIDE_ENV, TIER1_DEFAULT_MODEL),
			},
			description: "claude leg, Sonnet-class model",
		},
		{
			tier: 2,
			leg: "openrouter",
			modelEnv: {
				[TIER2_OPENROUTER_MODEL_ENV]: envPin(env, TIER2_MODEL_OVERRIDE_ENV, TIER2_DEFAULT_MODEL),
			},
			description: "openrouter leg, stronger :free model",
		},
	];
}

/** Unresolved rounds at (or above) which the ladder escalates (UPLIFT Q3). */
export const ESCALATION_UNRESOLVED_ROUNDS = 2;

export type EscalationDecision =
	| { action: "escalate"; toTier: number; reason: string }
	| { action: "hold"; reason: string }
	| { action: "none"; reason: string };

/**
 * The escalation trigger (UPLIFT Q3): N=2 unresolved rounds below the
 * gate score, or a repeated identical finding (the same match key open
 * across rounds). Below the trigger nothing happens; at it, the ladder
 * climbs one rung; with no rung left, the caller holds the node and
 * marks the Session Lane work order - the surface is the last resort,
 * never the first.
 */
export function evaluateEscalation(input: {
	/** Consecutive rounds that ended below the gate score with findings still open. */
	unresolvedRounds: number;
	/** Match key of a finding open across successive rounds, when one was detected. */
	repeatedFindingKey?: string;
	/** The tier the review currently sits at. */
	currentTier: number;
	/** Total rungs on the ladder. */
	tierCount: number;
}): EscalationDecision {
	// An empty or whitespace-only key carries no identity: it is the
	// absence of a detection, not a repeated finding (F-3).
	const repeatedKey =
		input.repeatedFindingKey !== undefined && input.repeatedFindingKey.trim() !== ""
			? input.repeatedFindingKey
			: undefined;
	const triggered =
		input.unresolvedRounds >= ESCALATION_UNRESOLVED_ROUNDS || repeatedKey !== undefined;
	if (!triggered) {
		return {
			action: "none",
			reason: `${input.unresolvedRounds} unresolved round(s), no repeated finding`,
		};
	}
	const trigger =
		repeatedKey !== undefined
			? `repeated identical finding ${repeatedKey}`
			: `${input.unresolvedRounds} unresolved rounds below the gate score`;
	if (input.currentTier + 1 < input.tierCount) {
		return {
			action: "escalate",
			toTier: input.currentTier + 1,
			reason: `${trigger}; escalating to tier ${input.currentTier + 1}`,
		};
	}
	return {
		action: "hold",
		reason: `${trigger}; ladder exhausted at tier ${input.currentTier}`,
	};
}
