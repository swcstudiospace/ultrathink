// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	API_GENERATION_ENDPOINT,
	API_GENERATION_MODEL,
	GENERATION_API_KEY_ENV,
	GENERATION_ENDPOINT_ENV,
	GENERATION_MODEL_ENV,
	GENERATION_PROVIDER_ENV,
	GenerationProviderError,
	type GenerationProviderErrorCode,
	type IngestGenerationProvider,
	SESSION_GENERATION_ENDPOINT,
	SESSION_GENERATION_MODEL,
	generationProviderEntries,
	generationProviderEntry,
	openDeepWikiAiConfig,
	resolveGenerationProvider,
	resolveIngestGenerationProvider,
} from "./generation-provider.ts";

const NO_ENV: Record<string, string | undefined> = {};

function expectProviderError(fn: () => unknown, code: GenerationProviderErrorCode): void {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(GenerationProviderError);
		expect((err as GenerationProviderError).code).toBe(code);
		return;
	}
	throw new Error(`expected GenerationProviderError(${code}), but nothing was thrown`);
}

describe("generation provider resolution", () => {
	test("defaults to the session route on the loopback bridge (owner default)", () => {
		const provider = resolveGenerationProvider(NO_ENV, "ingest");
		expect(provider.kind).toBe("session");
		expect(provider.endpoint).toBe(SESSION_GENERATION_ENDPOINT);
		expect(provider.catalogModel).toBe(SESSION_GENERATION_MODEL);
		expect(provider.contentModel).toBe(SESSION_GENERATION_MODEL);
		expect(provider.paid).toBe(false);
		expect(provider.apiKeyPresent).toBe(false);
	});

	test("the ingest resolver returns the session provider by default", () => {
		const provider = resolveIngestGenerationProvider(NO_ENV);
		expect(provider.kind).toBe("session");
	});

	test("the paid api route is refused for ingestion, by both resolvers", () => {
		const env = { [GENERATION_PROVIDER_ENV]: "api" };
		expectProviderError(() => resolveGenerationProvider(env, "ingest"), "paid-route-excluded");
		expectProviderError(() => resolveIngestGenerationProvider(env), "paid-route-excluded");
	});

	test("the paid api route still resolves for ad-hoc work, marked paid", () => {
		const provider = resolveGenerationProvider({ [GENERATION_PROVIDER_ENV]: "api" }, "adhoc");
		expect(provider.kind).toBe("api");
		expect(provider.endpoint).toBe(API_GENERATION_ENDPOINT);
		expect(provider.catalogModel).toBe(API_GENERATION_MODEL);
		expect(provider.paid).toBe(true);
		expect(provider.apiKeyEnv).toBe(GENERATION_API_KEY_ENV);
	});

	test("an unknown provider kind fails closed", () => {
		expectProviderError(
			() => resolveGenerationProvider({ [GENERATION_PROVIDER_ENV]: "carrier-pigeon" }, "ingest"),
			"unknown-provider",
		);
		expectProviderError(() => generationProviderEntry("carrier-pigeon"), "unknown-provider");
	});

	test("the kind value is case- and whitespace-tolerant", () => {
		const provider = resolveGenerationProvider(
			{ [GENERATION_PROVIDER_ENV]: " Session " },
			"ingest",
		);
		expect(provider.kind).toBe("session");
	});

	test("the subscription route fails closed until endpoint and model are configured", () => {
		expectProviderError(
			() => resolveGenerationProvider({ [GENERATION_PROVIDER_ENV]: "subscription" }, "ingest"),
			"endpoint-unconfigured",
		);
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{
						[GENERATION_PROVIDER_ENV]: "subscription",
						[GENERATION_ENDPOINT_ENV]: "https://subscription.example/v1",
					},
					"ingest",
				),
			"model-unconfigured",
		);
	});

	test("a configured subscription route resolves for ingestion, unpaid", () => {
		const provider = resolveIngestGenerationProvider({
			[GENERATION_PROVIDER_ENV]: "subscription",
			[GENERATION_ENDPOINT_ENV]: "https://subscription.example/v1",
			[GENERATION_MODEL_ENV]: "subscription-model",
		});
		expect(provider.kind).toBe("subscription");
		expect(provider.endpoint).toBe("https://subscription.example/v1");
		expect(provider.catalogModel).toBe("subscription-model");
		expect(provider.paid).toBe(false);
	});

	test("a non-loopback session endpoint fails closed", () => {
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{ [GENERATION_ENDPOINT_ENV]: "https://bridge.example/v1" },
					"ingest",
				),
			"session-endpoint-not-loopback",
		);
	});

	test("a malformed endpoint fails closed", () => {
		expectProviderError(
			() => resolveGenerationProvider({ [GENERATION_ENDPOINT_ENV]: "not a url" }, "ingest"),
			"endpoint-invalid",
		);
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{
						[GENERATION_PROVIDER_ENV]: "subscription",
						[GENERATION_ENDPOINT_ENV]: "ftp://files.example/v1",
						[GENERATION_MODEL_ENV]: "m",
					},
					"ingest",
				),
			"endpoint-invalid",
		);
	});

	test("an endpoint embedding credentials (userinfo) fails closed on every route", () => {
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{ [GENERATION_ENDPOINT_ENV]: "http://user:secret@127.0.0.1:3013/v1" },
					"ingest",
				),
			"endpoint-invalid",
		);
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{
						[GENERATION_PROVIDER_ENV]: "subscription",
						[GENERATION_ENDPOINT_ENV]: "https://user:secret@subscription.example/v1",
						[GENERATION_MODEL_ENV]: "m",
					},
					"ingest",
				),
			"endpoint-invalid",
		);
	});

	test("the ingest return type omits the api kind at compile time", () => {
		const provider = resolveIngestGenerationProvider(NO_ENV);
		const kinds: IngestGenerationProvider["kind"][] = [provider.kind];
		expect(kinds).toEqual(["session"]);
		const adhoc = resolveGenerationProvider({ [GENERATION_PROVIDER_ENV]: "api" }, "adhoc");
		// @ts-expect-error the paid api provider is not an IngestGenerationProvider
		const notIngest: IngestGenerationProvider = adhoc;
		expect(notIngest.kind as string).toBe("api");
	});

	test("the whole 127.0.0.0/8 range counts as loopback for the session route", () => {
		const provider = resolveGenerationProvider(
			{ [GENERATION_ENDPOINT_ENV]: "http://127.0.0.2:3013/v1" },
			"ingest",
		);
		expect(provider.endpoint).toBe("http://127.0.0.2:3013/v1");
	});

	test("a remote endpoint over plaintext http fails closed (https outside loopback)", () => {
		expectProviderError(
			() =>
				resolveGenerationProvider(
					{
						[GENERATION_PROVIDER_ENV]: "subscription",
						[GENERATION_ENDPOINT_ENV]: "http://subscription.example/v1",
						[GENERATION_MODEL_ENV]: "m",
					},
					"ingest",
				),
			"endpoint-invalid",
		);
	});

	test("the session route never reports an API key (its route takes none)", () => {
		const provider = resolveGenerationProvider(
			{ [GENERATION_API_KEY_ENV]: "sk-test-value" },
			"ingest",
		);
		expect(provider.kind).toBe("session");
		expect(provider.apiKeyPresent).toBe(false);
	});

	test("the entry lookup tolerates case and surrounding whitespace", () => {
		expect(generationProviderEntry(" Session ").id).toBe("session");
		expect(generationProviderEntry("API").id).toBe("api");
	});

	test("endpoint and model overrides apply to the session route", () => {
		const provider = resolveGenerationProvider(
			{
				[GENERATION_ENDPOINT_ENV]: "http://localhost:4999/v1",
				[GENERATION_MODEL_ENV]: "other-session-model",
			},
			"ingest",
		);
		expect(provider.endpoint).toBe("http://localhost:4999/v1");
		expect(provider.catalogModel).toBe("other-session-model");
	});

	test("api key presence is reported without the value ever surfacing", () => {
		const secret = "sk-test-value-that-must-not-leak";
		const provider = resolveGenerationProvider(
			{ [GENERATION_PROVIDER_ENV]: "api", [GENERATION_API_KEY_ENV]: secret },
			"adhoc",
		);
		expect(provider.apiKeyPresent).toBe(true);
		expect(JSON.stringify(provider)).not.toContain(secret);
		expect(JSON.stringify(openDeepWikiAiConfig(provider))).not.toContain(secret);
	});

	test("entries list the three kinds in preference order, api marked ingest-excluded", () => {
		const entries = generationProviderEntries();
		expect(entries.map((e) => e.id)).toEqual(["session", "subscription", "api"]);
		expect(entries.find((e) => e.id === "api")?.ingestExcluded).toBe(true);
		expect(entries.find((e) => e.id === "api")?.capabilities.ingest).toBe(false);
		expect(entries.find((e) => e.id === "session")?.capabilities.ingest).toBe(true);
	});
});

describe("OpenDeepWiki config emission", () => {
	test("the session provider emits the bridge endpoint, pinned model and en-AU", () => {
		const config = openDeepWikiAiConfig(resolveIngestGenerationProvider(NO_ENV));
		expect(config.AI.Endpoint).toBe(SESSION_GENERATION_ENDPOINT);
		expect(config.AI.ApiKey).toBe("");
		expect(config.WikiGenerator.CatalogModel).toBe(SESSION_GENERATION_MODEL);
		expect(config.WikiGenerator.ContentModel).toBe(SESSION_GENERATION_MODEL);
		expect(config.WikiGenerator.CatalogRequestType).toBe("OpenAI");
		expect(config.WikiGenerator.ContentRequestType).toBe("OpenAI");
		expect(config.WikiGenerator.Languages).toBe("en-au");
	});
});
