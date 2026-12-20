// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The absorbed model-router core (pi-model-router Branch B, SPE-48886):
 * heuristics and tier/budget logic absorbed from @yeliu84/pi-model-router
 * v0.5.12 (MIT) under Ultrathink's settled rules - two-signal Wonder
 * escalation, sticky continuations, Jev behind config on the Decisions path,
 * a decision record per routed turn, and per-route accounting with the
 * Wonder-share guardrail.
 */
export {
	buildGuardrailReport,
	RouterAccounting,
	type AccountingTotals,
	type BucketTotals,
	type GuardrailReport,
	type RouterAccountingOptions,
	type WonderTrace,
} from "./accounting.ts";
export {
	ClassifierChain,
	createJevTierClassifier,
	type ClassifierInput,
	type JevAdapterEvent,
	type JevDecide,
	type JevDecideRequest,
	type JevDecideResult,
	type TierClassifier,
} from "./classifier.ts";
export { DEFAULT_ROUTER_CONFIG, DEFAULT_TIER_MODELS } from "./config.ts";
export {
	containsAny,
	containsKeyword,
	countWords,
	decideHeuristics,
	phaseForTier,
	resolveAvailableTier,
	tierForPhase,
	type HeuristicInput,
	type HeuristicResult,
} from "./heuristics.ts";
export {
	hasIssuedWonderTrace,
	restoreIssuedWonderTraces,
	routeTurn,
	routeTurnWithClassifier,
	type RouteMeta,
} from "./router.ts";
export { validateCorpusCases, type CorpusCase } from "./corpus.ts";
export {
	EscalationReceiptLedger,
	receiptFromDecision,
	type EscalationOutcome,
	type EscalationReceipt,
} from "./escalation-receipts.ts";
export {
	isRouterTier,
	ROUTER_TIERS,
	type ClassifierOutcome,
	type DecidingClassifier,
	type EscalationRecord,
	type RouteRequestClass,
	type RouteTurnInput,
	type RouteUsage,
	type RouterClassifierConfig,
	type RouterConfig,
	type RouterPhase,
	type RouterTier,
	type RoutingDecision,
	type RoutingRule,
	type RoutingSignals,
	type TierModelConfig,
} from "./types.ts";
