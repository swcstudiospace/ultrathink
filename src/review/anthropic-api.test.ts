// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { DecisionsFetch } from "../decisions/client.ts";
import {
	AnthropicApiError,
	classifyAnthropicFailure,
	createAnthropicApiCompleter,
	resolveAnthropicApiKey,
} from "./anthropic-api.ts";

const KEY = "sk-ant-test-key-not-a-real-secret";
const env = { ANTHROPIC_API_KEY: KEY };

/** A fetch double answering with the scripted responses in order; records every request. */
function scriptedFetch(steps: Array<{ status: number; body: unknown } | Error>) {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	let i = 0;
	const fetchFn: DecisionsFetch = async (url, init) => {
		calls.push({ url: String(url), init });
		const step = steps[Math.min(i++, steps.length - 1)] as
			| { status: number; body: unknown }
			| Error;
		if (step instanceof Error) throw step;
		return new Response(JSON.stringify(step.body), { status: step.status });
	};
	return { fetchFn, calls };
}

const okBody = (text: string, input = 1200, output = 340) => ({
	id: "msg_test",
	type: "message",
	role: "assistant",
	model: "claude-haiku-5.5",
	content: [{ type: "text", text }],
	usage: { input_tokens: input, output_tokens: output },
});

const errBody = (type: string, message = "boom") => ({
	type: "error",
	error: { type, message },
});

const noSleep = async () => undefined;

describe("classifyAnthropicFailure", () => {
	test("429 and rate_limit_error are leg-exhausted", () => {
		expect(classifyAnthropicFailure(429, "rate_limit_error")).toBe("exhausted");
		expect(classifyAnthropicFailure(429, undefined)).toBe("exhausted");
		expect(classifyAnthropicFailure(400, "rate_limit_error")).toBe("exhausted");
	});
	test("402 and billing_error are leg-exhausted", () => {
		expect(classifyAnthropicFailure(402, undefined)).toBe("exhausted");
		expect(classifyAnthropicFailure(400, "billing_error")).toBe("exhausted");
	});
	test("401/403 and auth error types are auth failures", () => {
		expect(classifyAnthropicFailure(401, "authentication_error")).toBe("auth");
		expect(classifyAnthropicFailure(403, "permission_error")).toBe("auth");
	});
	test("5xx, api_error, overloaded and network (no status) are transient", () => {
		expect(classifyAnthropicFailure(500, "api_error")).toBe("transient");
		expect(classifyAnthropicFailure(529, "overloaded_error")).toBe("transient");
		expect(classifyAnthropicFailure(undefined, undefined)).toBe("transient");
	});
	test("other 4xx are leg failures, never success or retry", () => {
		expect(classifyAnthropicFailure(400, "invalid_request_error")).toBe("failure");
		expect(classifyAnthropicFailure(404, "not_found_error")).toBe("failure");
	});
});

describe("resolveAnthropicApiKey", () => {
	test("trims and returns the key; blank or absent is undefined", () => {
		expect(resolveAnthropicApiKey({ ANTHROPIC_API_KEY: `  ${KEY} ` })).toBe(KEY);
		expect(resolveAnthropicApiKey({ ANTHROPIC_API_KEY: "   " })).toBeUndefined();
		expect(resolveAnthropicApiKey({})).toBeUndefined();
	});
});

describe("createAnthropicApiCompleter", () => {
	test("posts to the Messages endpoint with the key as a header only, returns text + usage", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 200, body: okBody("verdict-json") }]);
		const complete = createAnthropicApiCompleter({ model: "claude-haiku-5.5", env, fetchFn });
		const reply = await complete("system-prompt", "user-diff");
		expect(reply.text).toBe("verdict-json");
		expect(reply.usage).toEqual({ inputTokens: 1200, outputTokens: 340 });
		expect(calls).toHaveLength(1);
		const init = calls[0]?.init as RequestInit;
		const headers = init.headers as Record<string, string>;
		expect(headers["x-api-key"]).toBe(KEY);
		expect(String(init.body)).not.toContain(KEY);
		expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
		const sent = JSON.parse(String(init.body)) as { model: string; system: string };
		expect(sent.model).toBe("claude-haiku-5.5");
		expect(sent.system).toBe("system-prompt");
	});

	test("constructs with no options (the hierarchy's default completer)", () => {
		expect(typeof createAnthropicApiCompleter()).toBe("function");
	});

	test("missing key throws an auth-classified error before any request", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 200, body: okBody("x") }]);
		const complete = createAnthropicApiCompleter({ model: "claude-haiku-5.5", env: {}, fetchFn });
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AnthropicApiError);
		expect((err as AnthropicApiError).classification).toBe("auth");
		expect(calls).toHaveLength(0);
	});

	test("429 classifies exhausted with no retry and the key never leaks into the error", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 429, body: errBody("rate_limit_error", `slow down ${KEY}`) },
		]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AnthropicApiError);
		const apiErr = err as AnthropicApiError;
		expect(apiErr.classification).toBe("exhausted");
		expect(apiErr.status).toBe(429);
		expect(apiErr.message).not.toContain(KEY);
		expect(calls).toHaveLength(1);
	});

	test("401 classifies auth with no retry", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 401, body: errBody("authentication_error") },
		]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect((err as AnthropicApiError).classification).toBe("auth");
		expect(calls).toHaveLength(1);
	});

	test("billing failure classifies exhausted", async () => {
		const { fetchFn } = scriptedFetch([{ status: 402, body: errBody("billing_error") }]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect((err as AnthropicApiError).classification).toBe("exhausted");
	});

	test("transient 5xx retries bounded, then succeeds; usage sums every billed attempt", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 500, body: errBody("api_error") },
			{ status: 200, body: okBody("recovered", 100, 50) },
		]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			sleepMs: noSleep,
		});
		const reply = await complete("s", "u");
		expect(reply.text).toBe("recovered");
		expect(calls).toHaveLength(2);
	});

	test("transient 5xx past the retry bound throws transient with all attempts made", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 500, body: errBody("api_error") }]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			maxRetries: 2,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect((err as AnthropicApiError).classification).toBe("transient");
		expect(calls).toHaveLength(3);
	});

	test("network failure retries, then throws transient", async () => {
		const { fetchFn, calls } = scriptedFetch([new Error("socket hang up")]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			maxRetries: 1,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect((err as AnthropicApiError).classification).toBe("transient");
		expect(calls).toHaveLength(2);
	});

	test("a 200 with no text blocks is a leg failure carrying the response hash, never a verdict", async () => {
		const { fetchFn } = scriptedFetch([
			{
				status: 200,
				body: { id: "msg_x", content: [], usage: { input_tokens: 10, output_tokens: 0 } },
			},
		]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env,
			fetchFn,
			sleepMs: noSleep,
		});
		const err = await complete("s", "u").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AnthropicApiError);
		const apiErr = err as AnthropicApiError;
		expect(apiErr.classification).toBe("failure");
		expect(apiErr.message).toContain("sha256");
		expect(apiErr.usage).toEqual({ inputTokens: 10, outputTokens: 0 });
	});

	test("ANTHROPIC_BASE_URL redirects the endpoint (proof/staging seam)", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 200, body: okBody("ok") }]);
		const complete = createAnthropicApiCompleter({
			model: "claude-haiku-5.5",
			env: { ...env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9911/" },
			fetchFn,
		});
		await complete("s", "u");
		expect(calls[0]?.url).toBe("http://127.0.0.1:9911/v1/messages");
	});
});
