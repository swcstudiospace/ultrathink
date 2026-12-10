// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { buildMuseArgs } from "../muse/complete.ts";
import {
	OPENROUTER_REVIEW_MODEL,
	OPENROUTER_REVIEW_PREFIX,
	UnknownReviewModelError,
	isOpenRouterModelId,
	resolveEffectiveReviewModels,
	resolveReviewModels,
} from "../muse/types.ts";
import {
	OPENROUTER_CHAT_COMPLETIONS_URL,
	completerForReviewSelection,
	createOpenRouterCompleter,
} from "./openrouter.ts";

const KEY = "sk-or-v1-testkey";
const NO_STORE = "/tmp/ultrathink-test-no-store.json";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("resolveReviewModels (Phase 168: no default model)", () => {
	test("unset or blank resolves to the Muse session with no pin and no fallback", () => {
		expect(resolveReviewModels({})).toEqual({ provider: "muse", model: "" });
		expect(resolveReviewModels({ ULTRATHINK_REVIEW_MODEL: "" })).toEqual({
			provider: "muse",
			model: "",
		});
		expect(resolveReviewModels({ ULTRATHINK_REVIEW_FALLBACK_MODEL: "  " })).toEqual({
			provider: "muse",
			model: "",
		});
	});

	test("openrouter: prefix and bare vendor/model ids select the OpenRouter provider", () => {
		expect(
			resolveReviewModels({
				ULTRATHINK_REVIEW_MODEL: `${OPENROUTER_REVIEW_PREFIX}${OPENROUTER_REVIEW_MODEL}`,
			}),
		).toEqual({ provider: "openrouter", model: OPENROUTER_REVIEW_MODEL });
		expect(resolveReviewModels({ ULTRATHINK_REVIEW_MODEL: OPENROUTER_REVIEW_MODEL })).toEqual({
			provider: "openrouter",
			model: OPENROUTER_REVIEW_MODEL,
		});
		expect(isOpenRouterModelId(OPENROUTER_REVIEW_MODEL)).toBe(true);
		expect(isOpenRouterModelId("noslash")).toBe(false);
	});

	test("allowlisted muse ids pin on the muse provider; an equal fallback is dropped", () => {
		expect(
			resolveReviewModels({
				ULTRATHINK_REVIEW_MODEL: " muse-ember-1.0 ",
				ULTRATHINK_REVIEW_FALLBACK_MODEL: " muse-spark-1.2 ",
			}),
		).toEqual({
			provider: "muse",
			model: "muse-ember-1.0",
			fallbackProvider: "muse",
			fallbackModel: "muse-spark-1.2",
		});
		expect(
			resolveReviewModels({
				ULTRATHINK_REVIEW_MODEL: "muse-wonder-1.0",
				ULTRATHINK_REVIEW_FALLBACK_MODEL: "muse-wonder-1.0",
			}),
		).toEqual({ provider: "muse", model: "muse-wonder-1.0" });
	});

	test("unknown values fail closed naming the variable", () => {
		expect(() => resolveReviewModels({ ULTRATHINK_REVIEW_MODEL: "muse-nope-9.9" })).toThrow(
			UnknownReviewModelError,
		);
		expect(() => resolveReviewModels({ ULTRATHINK_REVIEW_MODEL: "muse-nope-9.9" })).toThrow(
			"ULTRATHINK_REVIEW_MODEL",
		);
		expect(() => resolveReviewModels({ ULTRATHINK_REVIEW_MODEL: "openrouter:noslash" })).toThrow(
			UnknownReviewModelError,
		);
		expect(() => resolveReviewModels({ ULTRATHINK_REVIEW_FALLBACK_MODEL: "gpt-99" })).toThrow(
			"ULTRATHINK_REVIEW_FALLBACK_MODEL",
		);
	});

	test("a requested openrouter selection overrides the server session selection", () => {
		expect(
			resolveEffectiveReviewModels(resolveReviewModels({}), {
				model: `${OPENROUTER_REVIEW_PREFIX}${OPENROUTER_REVIEW_MODEL}`,
			}),
		).toEqual({ provider: "openrouter", model: OPENROUTER_REVIEW_MODEL });
	});
});

describe("createOpenRouterCompleter", () => {
	test("posts model+messages with the env key and returns string content", async () => {
		let seenUrl = "";
		let seenInit: RequestInit | undefined;
		const completer = createOpenRouterCompleter({
			model: OPENROUTER_REVIEW_MODEL,
			env: { ULTRATHINK_OPENROUTER_KEY: KEY },
			storePath: NO_STORE,
			fetchFn: async (url, init) => {
				seenUrl = String(url);
				seenInit = init;
				return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
					status: 200,
				});
			},
		});
		expect(await completer("sys", "usr")).toBe("ok");
		expect(seenUrl).toBe(OPENROUTER_CHAT_COMPLETIONS_URL);
		const headers = seenInit?.headers as Record<string, string>;
		expect(headers.Authorization).toBe(`Bearer ${KEY}`);
		const body = JSON.parse(String(seenInit?.body)) as {
			model: string;
			messages: { role: string; content: string }[];
		};
		expect(body.model).toBe(OPENROUTER_REVIEW_MODEL);
		expect(body.messages).toEqual([
			{ role: "system", content: "sys" },
			{ role: "user", content: "usr" },
		]);
	});

	test("joins text-part content in order", async () => {
		const completer = createOpenRouterCompleter({
			model: "x/y",
			env: { ULTRATHINK_OPENROUTER_KEY: KEY },
			storePath: NO_STORE,
			fetchFn: async () =>
				new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									content: [
										{ type: "text", text: "ab" },
										{ type: "text", text: "cd" },
									],
								},
							},
						],
					}),
					{ status: 200 },
				),
		});
		expect(await completer("s", "u")).toBe("abcd");
	});

	test("a missing key throws before any fetch", async () => {
		let fetched = false;
		const completer = createOpenRouterCompleter({
			model: OPENROUTER_REVIEW_MODEL,
			env: {},
			storePath: NO_STORE,
			fetchFn: async () => {
				fetched = true;
				return new Response("{}", { status: 200 });
			},
		});
		await expect(completer("s", "u")).rejects.toThrow(/no key/);
		expect(fetched).toBe(false);
	});

	test("HTTP errors never echo the key", async () => {
		const completer = createOpenRouterCompleter({
			model: OPENROUTER_REVIEW_MODEL,
			env: { ULTRATHINK_OPENROUTER_KEY: KEY },
			storePath: NO_STORE,
			fetchFn: async () => new Response(`bad key ${KEY}`, { status: 401 }),
		});
		const error = await completer("s", "u").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("401");
		expect((error as Error).message).not.toContain(KEY);
	});
});

describe("completerForReviewSelection + muse argv (session means no pin)", () => {
	test("the muse completer omits --model when no model is pinned", () => {
		expect(buildMuseArgs("p.txt", {})).not.toContain("--model");
		expect(buildMuseArgs("p.txt", { model: "" })).not.toContain("--model");
		expect(buildMuseArgs("p.txt", { model: " muse-ember-1.0 " })).toContain("muse-ember-1.0");
	});

	test("an openrouter selection runs through the OpenRouter transport, never the muse CLI", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ choices: [{ message: { content: "or-ok" } }] }), {
				status: 200,
			})) as unknown as typeof fetch;
		const completer = completerForReviewSelection(
			{ provider: "openrouter", model: OPENROUTER_REVIEW_MODEL },
			{ env: { ULTRATHINK_OPENROUTER_KEY: KEY } },
		);
		expect(await completer("s", "u")).toBe("or-ok");
	});

	test("a muse session selection builds a muse completer without invoking a pin", () => {
		const completer = completerForReviewSelection({ provider: "muse", model: "" }, {});
		expect(typeof completer).toBe("function");
	});
});
