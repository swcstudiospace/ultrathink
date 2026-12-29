// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * provider-registry.ts — the one registry of the review/ingest
 * providers (Ultrathink Continuum Upgrade W3, ULTRATHINK-163).
 *
 * Before this module, what a provider is — its route, credential,
 * default model, endpoint and place in the review hierarchy — was
 * restated in every module that touched it: the hierarchy carried its
 * own leg list and signal sources, the API providers their own model
 * defaults, the OpenRouter legs theirs. This registry is the single
 * source those facts are read from: each entry is built from the
 * owning module's own constants (never a second copy of a value), the
 * review hierarchy derives its leg order and signal sources from it,
 * and downstream consumers (the Omp UI in W7, TREX in W6) read the
 * same entries instead of inventing their own provider lists.
 *
 * Consumers pin the interface version: `PROVIDER_REGISTRY_VERSION`
 * is the contract — an entry's shape changes only with a version
 * bump, and {@link providerRegistryEntry} fails closed on an unknown
 * id rather than guessing.
 *
 * Scope: the registry describes providers; it does not resolve
 * credentials or build transports. Credential *presence* rules with
 * real resolution behind them (the Muse OAuth token, the stored
 * OpenRouter key, Qwen's stored login) stay in their owning modules —
 * the registry names the env vars and files those rules read.
 */
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import { MUSE_REVIEW_MODEL } from "../ship/muse-review.ts";
import {
	CLAUDE_API_KEY_ENV,
	CLAUDE_API_URL,
	CLAUDE_REVIEW_API_DEFAULT_MODEL,
	CLAUDE_REVIEW_API_MODEL_ENV,
	DEEPSEEK_API_KEY_ENV,
	DEEPSEEK_API_URL,
	DEEPSEEK_REVIEW_API_DEFAULT_MODEL,
	DEEPSEEK_REVIEW_API_MODEL_ENV,
} from "./api-providers.ts";
import { OMP_OPENROUTER_DEFAULT_MODEL } from "./omp-openrouter.ts";
import { OPENROUTER_CHAT_COMPLETIONS_URL } from "./openrouter.ts";
import { QWEN_REVIEW_MODEL, QWEN_REVIEW_MODEL_ENV } from "./qwen.ts";

/** The registry contract version. Consumers pin this; a shape change bumps it. */
export const PROVIDER_REGISTRY_VERSION = "1.0.0";

/** The providers the registry describes: the review hierarchy's legs, by their established ids. */
export type ReviewProviderId = "muse" | "claude" | "qwen" | "deepseek" | "openrouter";

/** How a provider is reached: a subscription/session route, an HTTP API, or a local CLI. */
export type ProviderRoute = "session" | "api" | "cli";

export interface ProviderRegistryEntry {
	id: ReviewProviderId;
	/** Display name for UIs (W7 reads this; no consumer restates it). */
	label: string;
	route: ProviderRoute;
	/** What the provider can be asked to do today. `ingest` is the KB-generation capability W5 builds on. */
	capabilities: {
		review: boolean;
		ingest: boolean;
		/** True when the provider accepts text only (no image/multimodal payloads). */
		textOnly: boolean;
	};
	credential: {
		/** Env vars that credential this provider (any one may suffice; see the owning module's rule). */
		env: readonly string[];
		/** Env prefixes that credential this provider (Qwen accepts any `QWEN_*` / `OPENAI_*`). */
		envPrefixes?: readonly string[];
		/** A stored-login file that credentials this provider, when one exists. */
		storedFile?: string;
	};
	model: {
		/** The documented default model id (the owning module's own constant). */
		defaultModel: string;
		/** The env var that overrides the default model, when the provider has one. */
		envOverride?: string;
	};
	/** The HTTP endpoint for `api` providers. */
	endpoint?: string;
	hierarchy: {
		/** Replacement order in the review hierarchy: lower runs first, each leg replaces the last on failure. */
		order: number;
		/** Signal source stamped on a result this provider produces when it wins. */
		signalSource: string;
	};
	/** The registry version this entry is pinned to. */
	interfaceVersion: string;
}

const entry = (e: Omit<ProviderRegistryEntry, "interfaceVersion">): ProviderRegistryEntry => ({
	...e,
	interfaceVersion: PROVIDER_REGISTRY_VERSION,
});

/**
 * The registry, in hierarchy order. Every value is sourced from the
 * owning module's constants — this array is the consolidation, not a
 * second copy.
 */
export const PROVIDER_REGISTRY: readonly ProviderRegistryEntry[] = [
	entry({
		id: "muse",
		label: "Muse (session)",
		route: "session",
		capabilities: { review: true, ingest: false, textOnly: false },
		credential: { env: [MUSE_OAUTH_TOKEN_ENV] },
		model: { defaultModel: MUSE_REVIEW_MODEL },
		hierarchy: { order: 0, signalSource: "muse-ember" },
	}),
	entry({
		id: "claude",
		label: "Claude API",
		route: "api",
		capabilities: { review: true, ingest: false, textOnly: false },
		credential: { env: [CLAUDE_API_KEY_ENV] },
		model: {
			defaultModel: CLAUDE_REVIEW_API_DEFAULT_MODEL,
			envOverride: CLAUDE_REVIEW_API_MODEL_ENV,
		},
		endpoint: CLAUDE_API_URL,
		hierarchy: { order: 1, signalSource: "claude-api" },
	}),
	entry({
		id: "qwen",
		label: "Qwen Code",
		route: "cli",
		capabilities: { review: true, ingest: false, textOnly: false },
		credential: { env: [], envPrefixes: ["QWEN_", "OPENAI_"], storedFile: "~/.qwen/settings.json" },
		model: { defaultModel: QWEN_REVIEW_MODEL, envOverride: QWEN_REVIEW_MODEL_ENV },
		hierarchy: { order: 2, signalSource: "qwen-code" },
	}),
	entry({
		id: "deepseek",
		label: "DeepSeek API",
		route: "api",
		capabilities: { review: true, ingest: false, textOnly: true },
		credential: { env: [DEEPSEEK_API_KEY_ENV] },
		model: {
			defaultModel: DEEPSEEK_REVIEW_API_DEFAULT_MODEL,
			envOverride: DEEPSEEK_REVIEW_API_MODEL_ENV,
		},
		endpoint: DEEPSEEK_API_URL,
		hierarchy: { order: 3, signalSource: "deepseek-api" },
	}),
	entry({
		id: "openrouter",
		label: "OpenRouter",
		route: "api",
		capabilities: { review: true, ingest: false, textOnly: false },
		credential: { env: ["OPENROUTER_API_KEY", "ULTRATHINK_OPENROUTER_KEY"] },
		model: { defaultModel: OMP_OPENROUTER_DEFAULT_MODEL },
		endpoint: OPENROUTER_CHAT_COMPLETIONS_URL,
		hierarchy: { order: 4, signalSource: "omp-openrouter" },
	}),
];

/** One registry entry by id; fails closed (throws) on an unknown id rather than guessing. */
export function providerRegistryEntry(id: ReviewProviderId): ProviderRegistryEntry {
	const found = PROVIDER_REGISTRY.find((e) => e.id === id);
	if (!found) throw new Error(`provider registry: unknown provider ${JSON.stringify(id)}`);
	return found;
}

/** The review hierarchy's leg order, derived from the registry (single source). */
export function reviewHierarchyOrder(): readonly ReviewProviderId[] {
	return [...PROVIDER_REGISTRY]
		.sort((a, b) => a.hierarchy.order - b.hierarchy.order)
		.map((e) => e.id);
}

/** The signal source a winning provider stamps on its result, from the registry. */
export function providerSignalSource(id: ReviewProviderId): string {
	return providerRegistryEntry(id).hierarchy.signalSource;
}
