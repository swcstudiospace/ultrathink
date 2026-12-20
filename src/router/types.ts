// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Shared types for the absorbed model-router core (pi-model-router Branch B, SPE-48886).
 *
 * The decision logic here is absorbed from @yeliu84/pi-model-router v0.5.12
 * (pinned upstream commit a15df6ed5330521eeb478ad8e829040f919c21d6, MIT -
 * see heuristics.ts for the attribution notice). The tier vocabulary is the
 * upstream one (high / medium / low); the Muse tier mapping, the two-signal
 * Wonder gate, decision records and accounting are Ultrathink's own build.
 *
 * A `RoutingDecision` is the record the Omp binding consumes (delivered W3):
 * `{ tier, model, decidingClassifier, signals, stickinessOverride, reasoning,
 * timestamp }`, where `model` is an Omp selector spec string
 * (`provider/model-id`, e.g. "muse-code/muse-ember-1.1").
 */

/** A routing tier: high = Pro (Wonder), medium = Default (Ember), low = Budget (Spark). */
export type RouterTier = "high" | "medium" | "low";

/** Work phase a tier implies (upstream mapping: high↔planning, medium↔implementation, low↔lightweight). */
export type RouterPhase = "planning" | "implementation" | "lightweight";

export const ROUTER_TIERS: readonly RouterTier[] = ["low", "medium", "high"];

/** Shared tier-vocabulary guard (one definition for router/classifier/accounting). */
export const isRouterTier = (value: unknown): value is RouterTier =>
	value === "high" || value === "medium" || value === "low";

/**
 * Which signal decided the turn. The token set is the verification corpus's
 * vocabulary (programmes/pi-model-router/CORPUS.md): every routed turn names
 * exactly one decider so the guardrail report can attribute every Wonder turn.
 */
export type DecidingClassifier =
	| "heuristics"
	| "classifier"
	| "classifier+confidence"
	| "two-signal-gate"
	| "sticky"
	| "fallback"
	| "spawn-rule"
	| "direct-rule"
	| "default"
	| "pin"
	| "rule";

/** One tier's model: the human label (corpus/guardrail vocabulary) and the Omp selector spec the binding applies. */
export interface TierModelConfig {
	label: string;
	model: string;
}

export interface RouterClassifierConfig {
	/**
	 * Whether the Jev classifier adapter is in the chain. Settled default: off
	 * while OpenRouter credits are insufficient (expected since 2026-10-30, not
	 * a fault); auto-on by configuration when credits return. While off, the
	 * chain reports "unavailable" and local heuristics are the live path.
	 */
	jevEnabled: boolean;
	/** Jev model id for the adapter; defaults to the Decisions layer's model when unset. */
	jevModel?: string;
}

export interface RouterConfig {
	tiers: Record<RouterTier, TierModelConfig>;
	/** Upstream phase-bias (0-1): stickiness of the planning/implementation phase thresholds. */
	phaseBias: number;
	/**
	 * The confidence score reads as confidence that Default (Ember) completes
	 * the turn well. A score at or below this line is adverse: it is the second
	 * signal a Wonder escalation requires. Conservative by settled default.
	 */
	adverseConfidenceAt: number;
	/** A score strictly above this line is favourable (Default is expected to complete the turn well). */
	favourableConfidenceAbove: number;
	classifier: RouterClassifierConfig;
	/**
	 * Optional host-held key for the Wonder trace MAC (router.ts). When set,
	 * it binds issued trace MACs to this host's secret so a persisted record
	 * restored after a restart can be re-registered without trusting
	 * self-consistency alone. Absent/blank: a process-local random key is
	 * used instead (never a public fallback), so default-config traces
	 * restore in-process but not across restarts; set a host key for
	 * restart-proof restore.
	 */
	wonderTraceKey?: string;
}

/** A custom routing rule (absorbed from upstream): first matching set wins by highest tier rank. */
export interface RoutingRule {
	matches: string | readonly string[];
	tier: RouterTier;
	reason?: string;
}

/** How the classifier chain settled for one turn, before the router sees it. */
export type ClassifierOutcome =
	| { status: "ok"; tier: RouterTier; confidenceScore?: number | null }
	| { status: "unavailable" }
	| { status: "failed" };

/** The signals a decision was made from; persisted on every decision record. */
export interface RoutingSignals {
	heuristicTier: RouterTier | null;
	heuristicRule: string | null;
	classifierTier: RouterTier | null;
	classifierStatus: "ok" | "unavailable" | "failed";
	confidenceScore: number | null;
}

/**
 * Proof that a Wonder turn was earned: created only when the classifier tier
 * is high AND the confidence signal is adverse (the two-signal rule). Every
 * Wonder turn in the accounting must trace to one of these records - its own
 * (a new escalation) or an inherited one (a sticky continuation).
 */
export interface EscalationRecord {
	id: string;
	classifierTier: "high";
	confidenceScore: number;
	/** Decision id that created this record. */
	decisionId: string;
	at: number;
}

/** One routed turn's decision record. Persisted by the host as a `router-decision` entry (binding contract). */
export interface RoutingDecision {
	id: string;
	tier: RouterTier;
	phase: RouterPhase;
	/** Human label of the serving model, e.g. "Muse Wonder". */
	modelLabel: string;
	/** Omp selector spec of the serving model, e.g. "muse-code/muse-ember-1.1". */
	model: string;
	decidingClassifier: DecidingClassifier;
	reasoning: string;
	signals: RoutingSignals;
	/** True when this turn re-used the previous decision verbatim (tool-result continuation). */
	stickinessOverride: boolean;
	/** The decision this continuation re-uses, when stickinessOverride is set. */
	inheritedFromId?: string;
	/** Set only on a NEW Wonder escalation: the record this decision created. */
	escalation?: EscalationRecord;
	/** The escalation any Wonder turn traces to (its own, or the inherited one). Absent on non-Wonder turns. */
	escalationId?: string;
	isBudgetForced?: boolean;
	isRuleMatched?: boolean;
	timestamp: number;
	/**
	 * MAC over this Wonder trace's fingerprint, depth and escalation time,
	 * stamped at issuance (router.ts). Lets restoreIssuedWonderTraces
	 * re-register a genuine persisted decision after a restart; a record
	 * without it (or with a mismatched MAC) is never trusted from storage.
	 * Absent on non-Wonder decisions.
	 */
	wonderTraceMac?: string;
	/**
	 * MAC over every decision's fingerprint (router.ts), stamped on ALL
	 * tiers at issuance. Binds a downgrade: a Wonder record scrubbed to a
	 * plausible medium carries no valid decision MAC for its rewritten
	 * fields, so accounting buckets/flags it as relabelled Wonder (F-4).
	 * Absent/invalid on a non-high record fails closed in accounting.
	 */
	decisionTraceMac?: string;
}

/** What kind of request a turn is: ordinary primary work, or a delegated spawn that can never reach Wonder. */
export type RouteRequestClass = "primary" | "subagent" | "background";

/** One turn to route. The classifier outcome is resolved by the caller (see classifier.ts) so this core stays synchronous and pure. */
export interface RouteTurnInput {
	prompt: string;
	/** Host request reason: "direct" pins to previous/medium with no classifier; "continuation"/"retry" are sticky when a previous decision exists. */
	reason?: "new" | "continuation" | "retry" | "direct";
	/** The absorbed stickiness signal: the trailing non-system message is a toolResult. */
	trailingToolResult?: boolean;
	/** Recent conversation text (the `plan:` context check reads it); defaults to the prompt itself. */
	recentText?: string;
	/** Any toolResult message is present in the conversation (upstream heuristic input). */
	hasToolResults?: boolean;
	previousDecision?: RoutingDecision;
	pinnedTier?: RouterTier;
	rules?: readonly RoutingRule[];
	budgetExceeded?: boolean;
	requestClass?: RouteRequestClass;
	classifier: ClassifierOutcome;
	// No `usage` field: token usage is measured after the turn executes, so it
	// cannot be an input to routing. Hosts record it via
	// `RouterAccounting.record(decision, usage)` (see accounting.ts).
}

/** Token usage for one routed turn, as reported by the host. Absent fields are unknown, never zero-filled. */
export interface RouteUsage {
	inputTokens?: number;
	outputTokens?: number;
}
