// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The one version-controlled source of built-in planning models for the legacy CLI routes (AD-1). Keyed by route, not by
 * credential provider: each entry is the wire model a route sends when no config layer pins one, and each entry can be
 * changed on its own without touching resolution logic. The native Omp path never reads this map; its defaults come from
 * the host (exact-provider configured selector, then the installed host catalog). Leaf module with no imports, so config
 * and the Grok and Muse types can reference it without cycles.
 */

/** A legacy planning route: the CLI or proxy transport family a named or host-routed engine runs on. */
export type LegacyRoute = "claude" | "grok" | "muse";

export const ROUTE_DEFAULT_MODELS: Readonly<Record<LegacyRoute, string>> = Object.freeze({
	claude: "claude-haiku-5-5",
	grok: "grok-build-0.1",
	muse: "muse-spark-1.3-contributor",
});

/** Credential variables no child Ultrathink spawns may inherit. OPENROUTER_API_KEY and AI_GATEWAY_API_KEY are auto-read by SDKs and agents, so they are stripped whether or not Ultrathink reads them. */
const JEV_KEY_ENV_NAMES: readonly string[] = Object.freeze([
	"ULTRATHINK_OPENROUTER_KEY",
	"OPENROUTER_API_KEY",
	"AI_GATEWAY_API_KEY",
]);

/** Deletes the Jev key variables from a child env the caller already owns (a copy, never `process.env`); the one place every model-CLI launch drops them. */
export function dropJevKeys(env: Record<string, string | undefined>): void {
	for (const name of JEV_KEY_ENV_NAMES) delete env[name];
}

/**
 * Muse tier router (SPE-46089): the pure policy behind the one model name
 * clients select. Clients (Omp sessions, the ship gate, planning call sites)
 * keep selecting `MUSE_CLIENT_MODEL` (Muse Ember); this module decides, per
 * request, which tier actually serves it. No I/O and no imports beyond this
 * leaf's own constants, so the policy is testable in isolation and every host
 * resolves routes identically.
 *
 * Tiers: Pro is Muse Wonder Full Contributor and is escalation-only (never
 * the routine path); Default is Muse Ember; Budget is Muse Spark 1.3
 * Contributor and serves subagent/background work. A primary request
 * escalates to Pro on any one of three signals: an explicit high-stakes
 * mark, repeated failed rounds, or a confidence score under
 * `ROUTE_LOW_CONFIDENCE_THRESHOLD`. Confidence follows the codebase
 * convention (src/decisions): a finite number in [0, 1]; an absent score is
 * no evidence and never escalates or demotes on its own.
 */

/** A service tier of the Muse router: escalation-only Pro, routine Default, subagent/background Budget. */
export type MuseTier = "pro" | "default" | "budget";

/** The wire model each tier serves. Budget reuses the route default above so Spark has one source. */
export const MUSE_TIER_MODELS: Readonly<Record<MuseTier, string>> = Object.freeze({
	pro: "muse-wonder-full-1.0",
	default: "muse-ember-1.0",
	budget: ROUTE_DEFAULT_MODELS.muse,
});

/** The one model name clients select; the router sits behind this selection and decides the serving tier. */
export const MUSE_CLIENT_MODEL: string = MUSE_TIER_MODELS.default;

/** What kind of work a routed request is: interactive/primary, or delegated subagent/background work. */
export type RouteRequestClass = "primary" | "subagent" | "background";

/** Confidence under this line (on the [0, 1] scale) marks a primary request as low-confidence and escalates it. */
export const ROUTE_LOW_CONFIDENCE_THRESHOLD = 0.5;

/** A primary request with at least this many failed rounds counts as repeatedly failing and escalates. */
export const ROUTE_REPEATED_FAILURE_ROUNDS = 2;

/** Why the router chose a tier; recorded with the decision so routing stays auditable. */
export type RouteReason =
	| "request-class"
	| "high-stakes"
	| "repeated-failures"
	| "low-confidence"
	| "routine";

/** One request to route: its class plus the optional escalation signals the caller knows. */
export interface RouteRequest {
	/** Primary work is tier-eligible; subagent/background work always serves Budget. */
	requestClass: RouteRequestClass;
	/** The caller's confidence in the work so far, in [0, 1] (the src/decisions convention). Absent = no evidence. */
	confidence?: number;
	/** Fix/review rounds already failed for this work. Absent = none recorded. */
	failedRounds?: number;
	/** The caller marks the work high-stakes (irreversible, security-sensitive, owner-facing). */
	highStakes?: boolean;
}

/** The router's verdict: the serving tier and model, the tier-fallback models in order, and why. */
export interface RouteDecision {
	tier: MuseTier;
	model: string;
	/** Models of the tiers below the chosen one, in fallback order (Wonder, then Ember, then Spark). Empty for Budget. */
	fallbackModels: readonly string[];
	reason: RouteReason;
}

/** Tier strength order, strongest first; fallback walks down this list and never up. */
const TIER_ORDER: readonly MuseTier[] = ["pro", "default", "budget"];

/** The fallback models for a tier: every weaker tier's model, strongest first. */
export function routeFallbackModels(tier: MuseTier): readonly string[] {
	return TIER_ORDER.slice(TIER_ORDER.indexOf(tier) + 1).map((below) => MUSE_TIER_MODELS[below]);
}

function decision(tier: MuseTier, reason: RouteReason): RouteDecision {
	return { tier, model: MUSE_TIER_MODELS[tier], fallbackModels: routeFallbackModels(tier), reason };
}

/**
 * Resolves one request to its serving tier. Subagent/background work always
 * lands on Budget. A primary request escalates to Pro on the first matching
 * signal (high-stakes, then repeated failures, then low confidence) and
 * otherwise stays on Default; primary work never drops to Budget. Invalid
 * signals (confidence outside [0, 1], negative or fractional failed rounds)
 * throw, following the decisions layer's fail-closed stance on bad scores.
 */
export function resolveMuseRoute(request: RouteRequest): RouteDecision {
	const { confidence, failedRounds } = request;
	if (
		confidence !== undefined &&
		(!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
	) {
		throw new RangeError(`route confidence must be a finite number in [0, 1], got ${confidence}`);
	}
	if (failedRounds !== undefined && (!Number.isInteger(failedRounds) || failedRounds < 0)) {
		throw new RangeError(`route failedRounds must be a non-negative integer, got ${failedRounds}`);
	}
	if (request.requestClass !== "primary") return decision("budget", "request-class");
	if (request.highStakes === true) return decision("pro", "high-stakes");
	if (failedRounds !== undefined && failedRounds >= ROUTE_REPEATED_FAILURE_ROUNDS) {
		return decision("pro", "repeated-failures");
	}
	if (confidence !== undefined && confidence < ROUTE_LOW_CONFIDENCE_THRESHOLD) {
		return decision("pro", "low-confidence");
	}
	return decision("default", "routine");
}

/**
 * Usage numbers for one routed call, in the exact field shape the UT-9
 * budget ledger records (`src/workflow/budgets.ts` on main:
 * `BudgetLedger.recordSpend` takes these as its spend argument). Every field
 * is optional because not every transport reports usage; absent fields are
 * unknown, never zero-filled.
 */
export interface RouteSpend {
	inputTokens?: number;
	outputTokens?: number;
	cacheTokens?: number;
	costUsd?: number;
}

/**
 * One routed call's accounting record. A host adapts it to the UT-9 ledger
 * with `recordSpend(runtimeId, nodeId, spend, { modelClass: tier })`; the
 * provider and model fields ride along so per-route usage stays attributable
 * (which subscription served, at which tier) after the ledger merge.
 */
export interface RouteSpendRecord {
	runtimeId: string;
	nodeId: string;
	/** The serving route/provider id (for Pro routes, the ids named in src/muse/pro-provider.ts). */
	provider: string;
	/** The serving tier; the ledger's budget `modelClass`. */
	tier: MuseTier;
	/** The wire model that served the call. */
	model: string;
	spend: RouteSpend;
}

/** Why a route was abandoned for the next one; the closed set the UT-9 ledger records (`FallbackReason` in budgets.ts). */
export type RouteFallbackReason = "credits" | "timeout" | "upstream";

/**
 * One recorded route fallback, shaped for `BudgetLedger.recordFallback`
 * (runtimeId, nodeId, provider, reason): the provider named is the route
 * that failed, and the reason is why it was abandoned.
 */
export interface RouteFallbackRecord {
	runtimeId: string;
	nodeId: string;
	provider: string;
	reason: RouteFallbackReason;
}

/** The sink routed call sites report accounting to; hosts adapt it onto the UT-9 budget ledger. */
export interface RouteAccountingSink {
	recordSpend(record: RouteSpendRecord): void;
	recordFallback(record: RouteFallbackRecord): void;
}
