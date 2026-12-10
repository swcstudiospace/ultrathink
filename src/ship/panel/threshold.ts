// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm panel engagement threshold (Greptile-Parity Phase 5, SPE-46303).
 *
 * Decides when the full panel engages. The Phase 5 HITL decision forces
 * the panel on for every PR (`mode: "always"`); the tiered and
 * driver-triggered modes exist so Phase 7 can promote ablation winners
 * without a rewrite. `ablateEngagement` replays shadow reports under each
 * candidate policy and reports projected precision, coverage, and cost, so
 * the forced-on default carries quantified evidence instead of an
 * assertion.
 */
import { TIER_RANK, type RiskTier } from "../../review/policy.ts";

export const ENGAGEMENT_MODES = ["always", "tiered", "driver-triggered"] as const;
export type EngagementMode = (typeof ENGAGEMENT_MODES)[number];

/** Owner-decided default (Phase 5 HITL, 2026-12-10): the full panel engages on every PR. */
export const DEFAULT_ENGAGEMENT: EngagementConfig = { mode: "always" };

/** Explicit tier check: never the prototype chain. */
function isRiskTier(value: string): value is RiskTier {
	return value === "T0" || value === "T1" || value === "T2" || value === "T3";
}
export interface EngagementConfig {
	mode: EngagementMode;
	/** Tiered mode: engage at or above this tier. Required when mode is tiered. */
	tierThreshold?: RiskTier;
	/** Driver-triggered mode: engage when the driver score is below this. Required in that mode. */
	minScoreTrigger?: number;
}

export type EngagementErrorKind = "bad-mode" | "missing-threshold" | "bad-threshold";

export class EngagementError extends Error {
	constructor(
		readonly kind: EngagementErrorKind,
		detail: string,
	) {
		super(`panel engagement ${kind}: ${detail}`);
	}
}

/** Validates an engagement config; tiered and triggered modes need their threshold. */
export function parseEngagementConfig(input: {
	mode?: unknown;
	tierThreshold?: unknown;
	minScoreTrigger?: unknown;
}): EngagementConfig {
	if (typeof input !== "object" || input === null) {
		throw new EngagementError("bad-mode", "expected an engagement config object");
	}
	const { mode, tierThreshold, minScoreTrigger } = input as Record<string, unknown>;
	if (mode !== "always" && mode !== "tiered" && mode !== "driver-triggered") {
		throw new EngagementError("bad-mode", "expected one of always, tiered, driver-triggered");
	}
	if (mode === "tiered") {
		if (typeof tierThreshold !== "string" || !isRiskTier(tierThreshold)) {
			throw new EngagementError("missing-threshold", "tiered mode needs a tierThreshold of T0..T3");
		}
		return { mode, tierThreshold: tierThreshold as RiskTier };
	}
	if (mode === "driver-triggered") {
		if (
			typeof minScoreTrigger !== "number" ||
			!Number.isFinite(minScoreTrigger) ||
			minScoreTrigger < 0 ||
			minScoreTrigger > 5
		) {
			throw new EngagementError(
				"bad-threshold",
				"driver-triggered mode needs a minScoreTrigger in 0..5",
			);
		}
		return { mode, minScoreTrigger };
	}
	return { mode: "always" };
}

/** Whether the full panel engages for this tier under the config. */
export function shouldEngagePanel(
	input: { tier: RiskTier },
	config: EngagementConfig,
	driverScore?: number,
): boolean {
	if (config.mode === "always") return true;
	if (config.mode === "tiered" && config.tierThreshold) {
		if (!isRiskTier(input.tier)) return true;
		return TIER_RANK[input.tier] >= TIER_RANK[config.tierThreshold];
	}
	if (config.mode === "driver-triggered" && config.minScoreTrigger !== undefined) {
		if (typeof driverScore !== "number" || !Number.isFinite(driverScore)) return true;
		return driverScore < config.minScoreTrigger;
	}
	return true;
}

/** One shadow observation feeding the ablation. */
export interface AblationObservation {
	/** The brief tier of the shadowed PR. */
	tier: RiskTier;
	/** Driver score of the shadowed PR, when known. */
	driverScore?: number;
	/** Mean per-lens precision across the panel's lenses. */
	meanPrecision: number;
	/** Panel spend (estimated tokens). */
	cost: number;
}

/** Projected outcome of one candidate engagement policy. */
export interface AblationRow {
	policy: string;
	engaged: number;
	skipped: number;
	/** Fraction of observations the policy engages. */
	coverage: number;
	meanPrecision: number;
	totalCost: number;
}

/**
 * Replays observations under each candidate policy, reporting precision,
 * coverage, and cost. `driver-triggered` without a known driver score
 * engages (fail-closed toward signal). An engaged-nothing row reports
 * precision 1 at zero cost with coverage 0: vacuous, never a good score.
 */
export function ablateEngagement(
	observations: readonly AblationObservation[],
	policies: readonly EngagementConfig[],
): AblationRow[] {
	return policies.map((policy) => {
		const engaged = observations.filter((observation) =>
			shouldEngagePanel({ tier: observation.tier }, policy, observation.driverScore),
		);
		const skipped = observations.length - engaged.length;
		return {
			policy: describePolicy(policy),
			engaged: engaged.length,
			skipped,
			coverage: observations.length === 0 ? 1 : engaged.length / observations.length,
			meanPrecision:
				engaged.length === 0
					? 1
					: engaged.reduce((sum, item) => sum + item.meanPrecision, 0) / engaged.length,
			totalCost: engaged.reduce((sum, item) => sum + item.cost, 0),
		};
	});
}

function describePolicy(policy: EngagementConfig): string {
	if (policy.mode === "always") return "always";
	if (policy.mode === "tiered") return `tiered>=${policy.tierThreshold}`;
	return `driver<${policy.minScoreTrigger}`;
}
