// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The provider registry (ULTRATHINK-163): the single source agrees
 * with the modules it consolidates — leg order, signal sources,
 * credential envs and model defaults are the owning modules' own
 * constants, and unknown ids fail closed.
 */
import { describe, expect, test } from "bun:test";
import { MUSE_OAUTH_TOKEN_ENV } from "../muse/complete.ts";
import { MUSE_REVIEW_MODEL } from "../ship/muse-review.ts";
import {
	CLAUDE_API_KEY_ENV,
	CLAUDE_API_URL,
	CLAUDE_REVIEW_API_DEFAULT_MODEL,
	DEEPSEEK_API_KEY_ENV,
	DEEPSEEK_API_URL,
	DEEPSEEK_REVIEW_API_DEFAULT_MODEL,
} from "./api-providers.ts";
import { OMP_OPENROUTER_DEFAULT_MODEL } from "./omp-openrouter.ts";
import { OPENROUTER_CHAT_COMPLETIONS_URL } from "./openrouter.ts";
import {
	PROVIDER_REGISTRY,
	PROVIDER_REGISTRY_VERSION,
	providerRegistryEntry,
	providerSignalSource,
	reviewHierarchyOrder,
} from "./provider-registry.ts";
import { QWEN_REVIEW_MODEL } from "./qwen.ts";

describe("PROVIDER_REGISTRY", () => {
	test("covers exactly the five established providers, each pinned to the registry version", () => {
		expect(PROVIDER_REGISTRY.map((e) => e.id)).toEqual([
			"muse",
			"claude",
			"qwen",
			"deepseek",
			"openrouter",
		]);
		for (const e of PROVIDER_REGISTRY) expect(e.interfaceVersion).toBe(PROVIDER_REGISTRY_VERSION);
	});

	test("hierarchy order is the established replacement chain", () => {
		expect(reviewHierarchyOrder()).toEqual(["muse", "claude", "qwen", "deepseek", "openrouter"]);
		const orders = PROVIDER_REGISTRY.map((e) => e.hierarchy.order);
		expect(new Set(orders).size).toBe(orders.length);
	});

	test("signal sources are the established stamps", () => {
		expect(providerSignalSource("muse")).toBe("muse-ember");
		expect(providerSignalSource("claude")).toBe("claude-api");
		expect(providerSignalSource("qwen")).toBe("qwen-code");
		expect(providerSignalSource("deepseek")).toBe("deepseek-api");
		expect(providerSignalSource("openrouter")).toBe("omp-openrouter");
	});

	test("values are the owning modules' own constants, not copies", () => {
		expect(providerRegistryEntry("claude")).toMatchObject({
			route: "api",
			endpoint: CLAUDE_API_URL,
			credential: { env: [CLAUDE_API_KEY_ENV] },
			model: { defaultModel: CLAUDE_REVIEW_API_DEFAULT_MODEL },
		});
		expect(providerRegistryEntry("deepseek")).toMatchObject({
			route: "api",
			endpoint: DEEPSEEK_API_URL,
			credential: { env: [DEEPSEEK_API_KEY_ENV] },
			model: { defaultModel: DEEPSEEK_REVIEW_API_DEFAULT_MODEL },
			capabilities: { textOnly: true },
		});
		expect(providerRegistryEntry("muse")).toMatchObject({
			route: "session",
			credential: { env: [MUSE_OAUTH_TOKEN_ENV] },
			model: { defaultModel: MUSE_REVIEW_MODEL },
		});
		expect(providerRegistryEntry("qwen")).toMatchObject({
			route: "cli",
			model: { defaultModel: QWEN_REVIEW_MODEL },
			credential: { storedFile: "~/.qwen/settings.json" },
		});
		expect(providerRegistryEntry("openrouter")).toMatchObject({
			route: "api",
			endpoint: OPENROUTER_CHAT_COMPLETIONS_URL,
			model: { defaultModel: OMP_OPENROUTER_DEFAULT_MODEL },
		});
	});

	test("an unknown id fails closed", () => {
		expect(() => providerRegistryEntry("nope" as never)).toThrow(/unknown provider/);
	});
});
