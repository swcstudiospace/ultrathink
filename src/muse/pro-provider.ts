// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pro-tier provider (SPE-46090): serves one Pro completion (Muse Wonder Full
 * Contributor, the router's escalation tier) across two subscription routes,
 * in order, with availability fallback between them.
 *
 * Routes. Primary `muse-subscription`: the shared subscription OAuth token
 * (`MUSE_OAUTH_TOKEN`, the Actions-secret pattern) when the env carries one,
 * else the `muse` CLI's stored Muse login on the host. Backup
 * `muse-app-subscription`: the enrolled per-user Muse app subscription
 * OAuth token from the App host store (W1c, `ULTRATHINK_APP_OAUTH_DIR`),
 * resolved by GitHub login and passed to the child env only. Both routes are
 * subscription-true in the VPS bridge's sense (substrate-lightrag-llm-bridge):
 * access is a shim over the `muse` CLI, and the route difference is which
 * subscription's token the child carries. The app subscription is the backup,
 * not the default, because its Contributor terms let Meta use prompts and
 * completions for training; the primary route carries no such term.
 *
 * Correction (2026-12-08, owner probe): the two routes are NOT two
 * subscription pools. A fresh device-code login probed on the VPS reports
 * the same "Muse Code Max Usage" tier and the same Code-pool weekly
 * allowance as the host login - the CLI always draws the Code
 * subscription's pool, whichever enrolled credential it carries, and the
 * Muse app (Power) allowance is spendable only inside Muse app sessions,
 * never through a CLI-carried token. The backup route's value is
 * credential independence (a second, separately revocable login drawing
 * the same pool), not access to the Power allowance. The route name
 * `muse-app-subscription` is retained for ledger continuity; read it as
 * "the app-enrolled login".
 *
 * Fallback discipline. Only availability failures fall back: the bridge's
 * taxonomy (rate_limited / subscription_exhausted -> `credits`, timeout ->
 * `timeout`, cli_error -> `upstream`) mapped onto the UT-9 ledger's closed
 * FallbackReason set. A caller abort and a truncated/empty reply are not
 * availability failures and are rethrown untouched: another subscription
 * cannot fix either. When every configured route fails, the completion
 * throws `ProCompletionError` with the per-route classified failures -
 * fail closed, never a silent downgrade to a weaker tier (callers that may
 * accept one apply the router decision's `fallbackModels` themselves).
 *
 * Enrolment (owner action, not code): the backup route arms when the App
 * host's store directory (env `ULTRATHINK_APP_OAUTH_DIR`) holds a
 * `<github-login>.token` file with the user's Muse app subscription OAuth
 * token, placed there by the user through the App host's enrolment. Until
 * then the provider serves the primary route alone and says so through
 * `proBackupRouteArmed`.
 */
import { createMuseOAuthStore, type MuseOAuthStore } from "../github-app/oauth-store.ts";
import { redactSecrets } from "../redact.ts";
import {
	MUSE_TIER_MODELS,
	type RouteAccountingSink,
	type RouteDecision,
	type RouteFallbackReason,
	type RouteSpend,
} from "../route-defaults.ts";
import { MUSE_OAUTH_TOKEN_ENV, museComplete, type MuseCompleteOptions } from "./complete.ts";
import type { MuseEffort } from "./types.ts";

/** Primary Pro route id: the Muse subscription (shared OAuth token, else the host CLI login). */
export const PRO_PRIMARY_ROUTE = "muse-subscription";
/** Backup Pro route id: the Muse app subscription, via the enrolled per-user OAuth token. */
export const PRO_BACKUP_ROUTE = "muse-app-subscription";

/** A subscription route that can serve a Pro completion. */
export type ProRouteId = typeof PRO_PRIMARY_ROUTE | typeof PRO_BACKUP_ROUTE;

/** The completion seam: production is `museComplete`; tests inject a fake. */
export type ProCompleter = (
	system: string,
	user: string,
	opts: MuseCompleteOptions,
) => Promise<string>;

/** Env naming the App host's per-user OAuth store directory (mirrors the private const in oauth-store.ts). */
const OAUTH_DIR_ENV = "ULTRATHINK_APP_OAUTH_DIR";

/** One route's classified availability failure: which route, why it was abandoned, and the redacted error line. */
export interface ProRouteFailure {
	route: ProRouteId;
	reason: RouteFallbackReason;
	error: string;
}

/** Every configured Pro route failed; carries the per-route failures so the block is auditable, never silent. */
export class ProCompletionError extends Error {
	readonly failures: readonly ProRouteFailure[];
	constructor(failures: readonly ProRouteFailure[]) {
		super(
			`pro completion failed on every route: ${failures.map((f) => `${f.route} (${f.reason}: ${f.error})`).join("; ")}`,
		);
		this.name = "ProCompletionError";
		this.failures = failures;
	}
}

/**
 * Classifies a completer failure into the UT-9 fallback reason set, using
 * the bridge's taxonomy vocabulary: subscription exhaustion, quota and rate
 * limits are `credits`; a blown deadline is `timeout`; anything else (spawn
 * failure, CLI error, unparseable output) is `upstream`.
 */
export function classifyProFailure(error: unknown): RouteFallbackReason {
	const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
	if (message.includes("timed out") || message.includes("timeout")) return "timeout";
	if (
		message.includes("subscription") ||
		message.includes("exhausted") ||
		message.includes("rate limit") ||
		message.includes("rate_limited") ||
		message.includes("quota") ||
		message.includes("credits") ||
		message.includes("429")
	) {
		return "credits";
	}
	return "upstream";
}

/** Aborts and truncated/empty replies are not availability failures: no other route can fix them. */
function isNonAvailabilityFailure(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.name === "AbortError") return true;
	return error.message.includes("was truncated") || error.message.includes("returned no text");
}

function storeFromEnv(env: Record<string, string | undefined>): MuseOAuthStore | undefined {
	const dir = env[OAUTH_DIR_ENV];
	return dir ? createMuseOAuthStore(dir) : undefined;
}

function backupTokenFor(
	input: Pick<ProCompletionInput, "login" | "store">,
	env: Record<string, string | undefined>,
): string | undefined {
	if (!input.login) return undefined;
	const store = input.store ?? storeFromEnv(env);
	return store?.get(input.login);
}

/** Whether the backup route is armed for `login`: the store holds that user's enrolled app-subscription token. */
export function proBackupRouteArmed(input: {
	login?: string;
	env?: Record<string, string | undefined>;
	store?: MuseOAuthStore;
}): boolean {
	return backupTokenFor(input, input.env ?? process.env) !== undefined;
}

/** Inputs for one Pro completion; every seam a host needs is injectable for tests. */
export interface ProCompletionInput {
	/** GitHub login whose enrolled app-subscription token backs the backup route. Absent = no backup route. */
	login?: string;
	/** Explicit env (defaults to `process.env`): the shared token and the store dir are read from here. */
	env?: Record<string, string | undefined>;
	/** Store seam for tests; production builds one from `ULTRATHINK_APP_OAUTH_DIR` in env. */
	store?: MuseOAuthStore;
	/** Completer seam for tests; production uses `museComplete`. */
	completer?: ProCompleter;
	/** Wire model; defaults to the decision's model, else the router's Pro tier model. */
	model?: string;
	/** The router decision this completion serves; when present it must be a Pro decision. */
	decision?: RouteDecision;
	/** Accounting identity: records fire only when runtimeId, nodeId and a sink are all given. */
	runtimeId?: string;
	nodeId?: string;
	accounting?: RouteAccountingSink;
	/** Caller-reported usage for the served call, attached to the spend record when given. */
	spend?: RouteSpend;
	reasoningEffort?: MuseEffort;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** A served Pro completion: the text, the route that served it, and the routes abandoned on the way. */
export interface ProCompletionResult {
	text: string;
	route: ProRouteId;
	model: string;
	fallbacks: readonly ProRouteFailure[];
}

function reportFallback(input: ProCompletionInput, failure: ProRouteFailure): void {
	if (!input.accounting || !input.runtimeId || !input.nodeId) return;
	input.accounting.recordFallback({
		runtimeId: input.runtimeId,
		nodeId: input.nodeId,
		provider: failure.route,
		reason: failure.reason,
	});
}

function reportSpend(input: ProCompletionInput, provider: ProRouteId, model: string): void {
	if (!input.accounting || !input.runtimeId || !input.nodeId) return;
	input.accounting.recordSpend({
		runtimeId: input.runtimeId,
		nodeId: input.nodeId,
		provider,
		tier: "pro",
		model,
		spend: input.spend ?? {},
	});
}

/** One line of a failure message, with every route token in play masked, at most 200 chars. */
function shortError(error: unknown, ...exactSecrets: (string | undefined)[]): string {
	const raw = error instanceof Error ? error.message : String(error);
	const line = redactSecrets(raw, ...exactSecrets.filter((s): s is string => Boolean(s)))
		.replace(/\s+/g, " ")
		.trim();
	return line.slice(0, 200) || "unknown error";
}

/**
 * Serves one Pro completion: primary route first, backup route (when armed)
 * on an availability failure, `ProCompletionError` when every route fails.
 * Route tokens travel in the child env only and are redacted from every
 * error this function surfaces.
 */
export async function completePro(
	system: string,
	user: string,
	input: ProCompletionInput = {},
): Promise<ProCompletionResult> {
	if (input.decision && input.decision.tier !== "pro") {
		throw new Error(
			`completePro serves the pro tier only; the decision tier is ${input.decision.tier}`,
		);
	}
	const env = input.env ?? process.env;
	const completer = input.completer ?? museComplete;
	const model = input.model ?? input.decision?.model ?? MUSE_TIER_MODELS.pro;
	const sharedToken = env[MUSE_OAUTH_TOKEN_ENV]?.trim() || undefined;
	const backupToken = backupTokenFor(input, env);
	const routes: { id: ProRouteId; env: Record<string, string | undefined> }[] = [
		{ id: PRO_PRIMARY_ROUTE, env },
	];
	if (backupToken) {
		routes.push({ id: PRO_BACKUP_ROUTE, env: { ...env, [MUSE_OAUTH_TOKEN_ENV]: backupToken } });
	}
	const failures: ProRouteFailure[] = [];
	for (const route of routes) {
		try {
			const text = await completer(system, user, {
				env: route.env,
				model,
				...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
				...(input.signal ? { signal: input.signal } : {}),
			});
			reportSpend(input, route.id, model);
			return { text, route: route.id, model, fallbacks: failures };
		} catch (error) {
			if (isNonAvailabilityFailure(error)) throw error;
			const failure: ProRouteFailure = {
				route: route.id,
				reason: classifyProFailure(error),
				error: shortError(error, sharedToken, backupToken),
			};
			failures.push(failure);
			reportFallback(input, failure);
		}
	}
	throw new ProCompletionError(failures);
}
