// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The router core's settled tier configuration (SPE-48894): high → Muse
 * Wonder, medium → Muse Ember 1.1, low → Muse Spark 1.3 Contributor.
 * Model values are Omp selector spec strings, matching the W3 binding's
 * constants (DEFAULT_MODEL_SPEC / BUDGET_MODEL_SPEC in the binding).
 */
import type { RouterConfig, RouterTier, TierModelConfig } from "./types.ts";

/** The settled tier → model mapping. Frozen: callers clone before overriding. */
export const DEFAULT_TIER_MODELS: Readonly<Record<RouterTier, TierModelConfig>> = Object.freeze({
	high: { label: "Muse Wonder", model: "muse-code/muse-wonder-full-1.0-contributor" },
	medium: { label: "Muse Ember 1.1", model: "muse-code/muse-ember-1.1" },
	low: { label: "Muse Spark 1.3", model: "muse-code/muse-spark-1.3-contributor" },
});

/**
 * The default router configuration. The classifier ships disabled (Jev off):
 * OpenRouter credits have been insufficient since 2026-10-30, so the local
 * heuristics are the live path; setting `classifier.jevEnabled` by
 * configuration turns the Jev adapter on when credits return.
 */
export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
	tiers: {
		high: { ...DEFAULT_TIER_MODELS.high },
		medium: { ...DEFAULT_TIER_MODELS.medium },
		low: { ...DEFAULT_TIER_MODELS.low },
	},
	phaseBias: 0.5,
	adverseConfidenceAt: 0.25,
	favourableConfidenceAbove: 0.5,
	classifier: { jevEnabled: false },
	// Stable default trace key: persisted default-config Wonder traces must
	// verify (restoreIssuedWonderTraces / guardrail MAC check) after a
	// restart, which a fresh per-process random key cannot do (F-3). Hosts
	// needing forgery resistance must override this with their own secret.
	wonderTraceKey: "ultrathink-router-wonder-trace-default-key-v1",
};
