// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB generation providers (Ultrathink Continuum Upgrade W5, ULTRATHINK-165).
 *
 * OpenDeepWiki generation needs an OpenAI-compatible LLM endpoint. Until
 * this module, which endpoint that was lived only in the generator's own
 * appsettings - the generation era pointed it at a paid API route whose key
 * has since vanished, which is what parked KB re-ingestion. This module is
 * the one place the estate names its generation providers:
 *
 *   session       the estate's session route: an OpenAI-compatible bridge
 *                 backed by the Muse CLI, so generation spends Muse
 *                 (subscription) tokens, never API credit. This is the
 *                 default, per the owner's 2026-12-29 session-provider
 *                 ruling (session preferred, Muse tokens).
 *   subscription  a subscription-backed OpenAI-compatible route named
 *                 entirely by configuration. None is wired on the estate
 *                 today, so the kind resolves only when its endpoint and
 *                 model are both configured; otherwise it fails closed.
 *   api           a paid API route (the generation-era shape). It exists
 *                 so an operator can name it for ad-hoc work, but it is
 *                 structurally unreachable for ingestion: the ingest
 *                 resolver's return type omits it and selecting it for
 *                 ingestion throws. Ingestion never spends paid credit.
 *
 * Resolution is fail-closed throughout: an unknown kind, a missing
 * endpoint or model, a malformed endpoint URL, or a non-loopback session
 * endpoint (the session bridge is loopback-only by design) all throw
 * {@link GenerationProviderError}. Nothing falls back to another provider
 * silently - a misconfigured generation run stops before it starts.
 *
 * The module resolves and describes; it never calls a model and never
 * surfaces a credential value. `apiKeyPresent` is a boolean; the emitted
 * OpenDeepWiki config carries an empty key field plus the NAME of the env
 * var the instance reads its key from, so the value is injected on the
 * server side and never transits this module's outputs or logs.
 *
 * Shape discipline mirrors the W3 provider registry
 * (`src/review/provider-registry.ts`): that registry describes the review
 * legs; this module is its generation counterpart, with the same
 * entry shape; a shape change is a deliberate, reviewed edit.
 */
/** The provider kinds KB generation can be pointed at. */
type GenerationProviderKind = "session" | "subscription" | "api";

/** What the resolved provider will be used for. `ingest` is KB (re-)ingestion; `adhoc` is operator-named one-off work. */
export type GenerationPurpose = "ingest" | "adhoc";

/** Env var naming the provider kind. Default `session` (owner ruling, 2026-12-29). */
export const GENERATION_PROVIDER_ENV = "ULTRATHINK_KB_GENERATION_PROVIDER";
/** Env var overriding the selected provider's endpoint. */
export const GENERATION_ENDPOINT_ENV = "ULTRATHINK_KB_GENERATION_ENDPOINT";
/** Env var overriding the selected provider's model (catalog and content). */
export const GENERATION_MODEL_ENV = "ULTRATHINK_KB_GENERATION_MODEL";
/** Env var holding the selected provider's API key, when its route needs one. Presence only is ever surfaced. */
export const GENERATION_API_KEY_ENV = "ULTRATHINK_KB_GENERATION_API_KEY";

/** The session route's endpoint: the estate's Muse CLI bridge (anda-llm-bridge), loopback only. */
export const SESSION_GENERATION_ENDPOINT = "http://127.0.0.1:3013/v1";
/** The session route's model: the bridge's pinned model (owner ruling, 2026-12-08). */
export const SESSION_GENERATION_MODEL = "muse-spark-1.3-contributor";

/** The paid route's endpoint, as configured in the generation era (routin.ai). */
export const API_GENERATION_ENDPOINT = "https://api.routin.ai/v1";
/** The paid route's model, as configured in the generation era. */
export const API_GENERATION_MODEL = "ark-code-latest";

/** The language every generation provider is pinned to (owner Q1 ruling: en-AU, one consistent locale). */
const GENERATION_LANGUAGE = "en-au";

/** Fields every resolved generation provider carries: everything OpenDeepWiki's AI config needs, minus any credential value. */
interface GenerationProviderBase {
	/** Display name for UIs and records; no consumer restates it. */
	label: string;
	/** OpenAI-compatible base URL the generator calls. */
	endpoint: string;
	/** Model for the catalog generation pass. */
	catalogModel: string;
	/** Model for the content generation pass. */
	contentModel: string;
	/** Whether an API key is configured for this provider (presence only - never the value). */
	apiKeyPresent: boolean;
	/** The env var the generator instance reads its API key from, when the route needs one. */
	apiKeyEnv?: string;
}

/** The session route: Muse tokens via the loopback Muse CLI bridge. Spends no paid API credit. */
export interface SessionGenerationProvider extends GenerationProviderBase {
	kind: "session";
	paid: false;
}

/** A configured subscription route (OpenAI-compatible). Spends no paid API credit. */
export interface SubscriptionGenerationProvider extends GenerationProviderBase {
	kind: "subscription";
	paid: false;
}

/** The paid api route: spends paid API credit, and is structurally excluded from ingestion. */
export interface ApiGenerationProvider extends GenerationProviderBase {
	kind: "api";
	paid: true;
}

/**
 * A resolved generation provider, discriminated by `kind`: because each
 * member's `kind` is a distinct literal, `Exclude` can omit a member for
 * real (a single interface with a union `kind` field would defeat it).
 */
export type GenerationProvider =
	SessionGenerationProvider | SubscriptionGenerationProvider | ApiGenerationProvider;

/** A provider the ingestion path may use: the paid `api` kind is omitted at the type level, not just by convention. */
export type IngestGenerationProvider = Exclude<GenerationProvider, { kind: "api" }>;

/** The failure codes {@link GenerationProviderError} carries; each names exactly one fail-closed stop. */
export type GenerationProviderErrorCode =
	| "unknown-provider"
	| "paid-route-excluded"
	| "endpoint-unconfigured"
	| "model-unconfigured"
	| "endpoint-invalid"
	| "session-endpoint-not-loopback";

/** A fail-closed generation-provider resolution failure. Resolution never falls back past one of these. */
export class GenerationProviderError extends Error {
	readonly code: GenerationProviderErrorCode;
	constructor(code: GenerationProviderErrorCode, message: string) {
		super(message);
		this.name = "GenerationProviderError";
		this.code = code;
	}
}

/** One generation provider as the registry-style entry a consumer reads (same shape discipline as the W3 registry). */
export interface GenerationProviderEntry {
	id: GenerationProviderKind;
	label: string;
	route: "session" | "subscription" | "api";
	capabilities: { review: false; ingest: boolean; textOnly: true };
	/** True when selecting this entry for ingestion is refused (the paid route). */
	ingestExcluded: boolean;
}

const ENTRIES: readonly GenerationProviderEntry[] = [
	{
		id: "session",
		label: "Session (Muse tokens, Muse CLI bridge)",
		route: "session",
		capabilities: { review: false, ingest: true, textOnly: true },
		ingestExcluded: false,
	},
	{
		id: "subscription",
		label: "Subscription (configured OpenAI-compatible route)",
		route: "subscription",
		capabilities: { review: false, ingest: true, textOnly: true },
		ingestExcluded: false,
	},
	{
		id: "api",
		label: "API (paid route)",
		route: "api",
		capabilities: { review: false, ingest: false, textOnly: true },
		ingestExcluded: true,
	},
];

/** Every generation provider entry, in resolution-preference order (session first - the owner default). */
export function generationProviderEntries(): readonly GenerationProviderEntry[] {
	return ENTRIES;
}

/** The entry for one kind, or a fail-closed error on an unknown id (never a guess). */
export function generationProviderEntry(id: string): GenerationProviderEntry {
	const normalized = id.trim().toLowerCase();
	const entry = ENTRIES.find((e) => e.id === normalized);
	if (entry === undefined) {
		throw new GenerationProviderError(
			"unknown-provider",
			`unknown KB generation provider "${id}"; known: ${ENTRIES.map((e) => e.id).join(", ")}`,
		);
	}
	return entry;
}

function readEnv(env: Record<string, string | undefined>, name: string): string | undefined {
	const raw = env[name];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	return trimmed === "" ? undefined : trimmed;
}

function parseEndpoint(endpoint: string, kind: GenerationProviderKind): URL {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		throw new GenerationProviderError(
			"endpoint-invalid",
			`KB generation endpoint for provider "${kind}" is not a valid URL`,
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new GenerationProviderError(
			"endpoint-invalid",
			`KB generation endpoint for provider "${kind}" must be http(s), got ${url.protocol}`,
		);
	}
	if (url.username !== "" || url.password !== "") {
		// The endpoint is stored in the resolved provider, emitted into
		// the OpenDeepWiki config and interpolated into error messages;
		// embedded credentials would leak through all three.
		throw new GenerationProviderError(
			"endpoint-invalid",
			`KB generation endpoint for provider "${kind}" must not embed credentials (userinfo)`,
		);
	}
	if (url.protocol === "http:" && !isLoopback(url)) {
		// Plaintext http is a loopback-only allowance (the session
		// bridge); a remote endpoint would carry the route's API key in
		// the clear.
		throw new GenerationProviderError(
			"endpoint-invalid",
			`KB generation endpoint for provider "${kind}" must use https outside loopback`,
		);
	}
	return url;
}

function isLoopback(url: URL): boolean {
	const host = url.hostname.toLowerCase();
	return (
		host === "localhost" ||
		host === "::1" ||
		host === "[::1]" ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
	);
}

/**
 * Resolve the generation provider from the environment for one purpose.
 *
 * The kind comes from {@link GENERATION_PROVIDER_ENV} (default `session`);
 * endpoint and model may be overridden per selection. For `ingest`, the
 * paid `api` kind throws `paid-route-excluded` - use
 * {@link resolveIngestGenerationProvider} to get that exclusion in the
 * return type as well.
 */
export function resolveGenerationProvider(
	env: Record<string, string | undefined>,
	purpose: GenerationPurpose,
): GenerationProvider {
	const kindRaw = readEnv(env, GENERATION_PROVIDER_ENV) ?? "session";
	const entry = generationProviderEntry(kindRaw.toLowerCase());
	const kind = entry.id;

	if (purpose === "ingest" && entry.ingestExcluded) {
		throw new GenerationProviderError(
			"paid-route-excluded",
			`KB generation provider "${kind}" is a paid route and is structurally excluded from ingestion; ` +
				`set ${GENERATION_PROVIDER_ENV} to session or subscription`,
		);
	}

	const endpointOverride = readEnv(env, GENERATION_ENDPOINT_ENV);
	const modelOverride = readEnv(env, GENERATION_MODEL_ENV);
	// The session route never takes an API key (the bridge has no auth),
	// so key presence is only meaningful - and only reported - for the
	// routes that name a key variable.
	const apiKeyPresent = kind !== "session" && readEnv(env, GENERATION_API_KEY_ENV) !== undefined;

	let endpoint: string;
	let model: string;
	switch (kind) {
		case "session": {
			endpoint = endpointOverride ?? SESSION_GENERATION_ENDPOINT;
			const url = parseEndpoint(endpoint, kind);
			if (!isLoopback(url)) {
				throw new GenerationProviderError(
					"session-endpoint-not-loopback",
					`the session generation route is the loopback Muse CLI bridge; endpoint "${endpoint}" is not loopback`,
				);
			}
			// Store the parsed, normalized href, not the raw override:
			// what was validated is exactly what gets emitted.
			endpoint = url.href;
			model = modelOverride ?? SESSION_GENERATION_MODEL;
			break;
		}
		case "subscription": {
			if (endpointOverride === undefined) {
				throw new GenerationProviderError(
					"endpoint-unconfigured",
					`the subscription generation route has no built-in endpoint; set ${GENERATION_ENDPOINT_ENV}`,
				);
			}
			endpoint = parseEndpoint(endpointOverride, kind).href;
			if (modelOverride === undefined) {
				throw new GenerationProviderError(
					"model-unconfigured",
					`the subscription generation route has no built-in model; set ${GENERATION_MODEL_ENV}`,
				);
			}
			model = modelOverride;
			break;
		}
		case "api": {
			endpoint = parseEndpoint(endpointOverride ?? API_GENERATION_ENDPOINT, kind).href;
			model = modelOverride ?? API_GENERATION_MODEL;
			break;
		}
	}

	const base: GenerationProviderBase = {
		label: entry.label,
		endpoint,
		catalogModel: model,
		contentModel: model,
		apiKeyPresent,
		...(kind === "session" ? {} : { apiKeyEnv: GENERATION_API_KEY_ENV }),
	};
	switch (kind) {
		case "session":
			return { ...base, kind, paid: false };
		case "subscription":
			return { ...base, kind, paid: false };
		case "api":
			return { ...base, kind, paid: true };
	}
}

/**
 * Resolve the provider for KB (re-)ingestion. The return type omits the
 * paid `api` kind, so an ingestion caller cannot be handed a paid route
 * by any resolution path - selecting one throws instead.
 */
export function resolveIngestGenerationProvider(
	env: Record<string, string | undefined>,
): IngestGenerationProvider {
	const provider = resolveGenerationProvider(env, "ingest");
	if (provider.kind === "api") {
		// Unreachable while resolveGenerationProvider enforces the exclusion;
		// kept as a second, independent guard so the type-level promise does
		// not rest on a single check.
		throw new GenerationProviderError(
			"paid-route-excluded",
			"the paid api generation route cannot resolve for ingestion",
		);
	}
	return provider;
}

/** The partial OpenDeepWiki appsettings block a resolved provider produces (AI + WikiGenerator sections). */
export interface OpenDeepWikiAiConfig {
	AI: { Endpoint: string; ApiKey: string };
	WikiGenerator: {
		CatalogModel: string;
		ContentModel: string;
		CatalogRequestType: "OpenAI";
		ContentRequestType: "OpenAI";
		Languages: string;
	};
}

/**
 * The appsettings patch an OpenDeepWiki instance is configured with for a
 * resolved provider. The API key value is NEVER emitted: `ApiKey` is left
 * empty and the instance takes the value from the env var the provider
 * names (`apiKeyEnv`), injected on the server side.
 */
export function openDeepWikiAiConfig(provider: GenerationProvider): OpenDeepWikiAiConfig {
	return {
		AI: { Endpoint: provider.endpoint, ApiKey: "" },
		WikiGenerator: {
			CatalogModel: provider.catalogModel,
			ContentModel: provider.contentModel,
			CatalogRequestType: "OpenAI",
			ContentRequestType: "OpenAI",
			Languages: GENERATION_LANGUAGE,
		},
	};
}
