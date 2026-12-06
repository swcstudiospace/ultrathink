// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	EMBED_MODEL_ENV,
	EMBED_URL_ENV,
	EmbedAuthError,
	EmbedConfigError,
	EmbedNetworkError,
	EmbedShapeError,
	EmbedTimeoutError,
	createEmbedClient,
	resolveEmbedConfig,
	type EmbedFetch,
} from "./embed.ts";

const URL = "http://mini:8080/embed";
/** Planted credential: no test failure may print it. */
const CANARY = "embed-canary-token-9f8e7d6c5b4a";

type ScriptStep = { status: number; body: unknown } | { error: unknown } | { hang: true };

interface Seen {
	urls: string[];
	headers: Record<string, string>[];
	bodies: string[];
}

function seenBox(): Seen {
	return { urls: [], headers: [], bodies: [] };
}

/** A scripted seam: each attempt consumes the next step (the last repeats), recording the request. */
function fakeEmbed(script: ScriptStep[], seen: Seen): EmbedFetch {
	let calls = 0;
	return async (url, init) => {
		seen.urls.push(url);
		seen.headers.push(init?.headers ?? {});
		seen.bodies.push(init?.body ?? "");
		const step = script[Math.min(calls, script.length - 1)];
		calls += 1;
		if (!step) throw new Error("fakeEmbed script exhausted");
		if ("hang" in step) return Promise.withResolvers<never>().promise;
		if ("error" in step) throw step.error;
		const body = typeof step.body === "string" ? step.body : JSON.stringify(step.body);
		return { status: step.status, text: async () => body };
	};
}

/** Awaits a promise, returning the rejection (or undefined when it resolves). */
async function fails(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	return undefined;
}

function jsonResponse(embeddings: unknown, model = "mini-1"): { status: number; body: unknown } {
	return { status: 200, body: { embeddings, model } };
}

describe("embed", () => {
	test("missing endpoint fails closed naming ULTRATHINK_SUBSTRATE_EMBED_URL", () => {
		let error: unknown;
		try {
			resolveEmbedConfig({});
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(EmbedConfigError);
		expect((error as EmbedConfigError).variable).toBe(EMBED_URL_ENV);
		expect((error as Error).message).toContain(EMBED_URL_ENV);
	});

	test("blank and unparseable endpoints fail closed without a default URL", () => {
		for (const url of ["", "   ", "::::", "gopher://mini/embed"]) {
			let error: unknown;
			try {
				resolveEmbedConfig({ [EMBED_URL_ENV]: url, [EMBED_MODEL_ENV]: "m" });
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(EmbedConfigError);
			expect((error as Error).message).toContain(EMBED_URL_ENV);
		}
	});

	test("a configured endpoint resolves with the trimmed model id", () => {
		expect(
			resolveEmbedConfig({ [EMBED_URL_ENV]: ` ${URL} `, [EMBED_MODEL_ENV]: " mini-1 " }),
		).toEqual({ url: URL, model: "mini-1" });
		expect(resolveEmbedConfig({ [EMBED_URL_ENV]: URL })).toEqual({ url: URL });
	});

	test("a batch posts model and inputs and returns vectors with the server model", async () => {
		const seen = seenBox();
		const client = createEmbedClient(
			{ url: URL, model: "m" },
			{
				fetch: fakeEmbed(
					[
						jsonResponse([
							[0.1, 0.2],
							[0.3, 0.4],
						]),
					],
					seen,
				),
			},
		);
		const result = await client.embedBatch(["a", "b"]);
		expect(result.vectors).toEqual([
			[0.1, 0.2],
			[0.3, 0.4],
		]);
		expect(result.model).toBe("mini-1");
		expect(result.attempts).toBe(1);
		expect(seen.urls).toEqual([URL]);
		expect(seen.headers[0]).toMatchObject({
			"Content-Type": "application/json",
			Accept: "application/json",
		});
		expect(JSON.parse(seen.bodies[0] ?? "{}")).toEqual({ model: "m", inputs: ["a", "b"] });
	});

	test("an unset model is omitted and the server default applies", async () => {
		const seen = seenBox();
		const client = createEmbedClient(
			{ url: URL },
			{ fetch: fakeEmbed([jsonResponse([[0.5]], "server-default")], seen) },
		);
		const result = await client.embedBatch(["a"]);
		expect(JSON.parse(seen.bodies[0] ?? "{}")).toEqual({ inputs: ["a"] });
		expect(result.model).toBe("server-default");
	});

	test("auth header is sent but never leaks into errors", async () => {
		const seen = seenBox();
		let invocations = 0;
		const client = createEmbedClient(
			{ url: URL, model: "m" },
			{
				fetch: fakeEmbed([{ status: 500, body: `boom ${CANARY}` }], seen),
				token: CANARY,
				maxRetries: 0,
				onInvocation: () => {
					invocations += 1;
				},
			},
		);
		const error = await fails(client.embedBatch(["hello"]));
		expect(error).toBeInstanceOf(EmbedNetworkError);
		expect(seen.headers[0]?.Authorization).toBe(`Bearer ${CANARY}`);
		expect((error as Error).message).not.toContain("canary");
		expect(invocations).toBe(1);
	});

	test("a seam failure echoing the token is redacted", async () => {
		const seen = seenBox();
		const client = createEmbedClient(
			{ url: URL },
			{
				fetch: fakeEmbed([{ error: new Error(`upstream said Bearer ${CANARY}`) }], seen),
				token: CANARY,
				maxRetries: 0,
			},
		);
		const error = await fails(client.embedBatch(["hello"]));
		expect(error).toBeInstanceOf(EmbedNetworkError);
		expect((error as Error).message).not.toContain("canary");
	});

	test("a 401 surfaces EmbedAuthError without retrying", async () => {
		const seen = seenBox();
		let invocations = 0;
		const client = createEmbedClient(
			{ url: URL },
			{
				fetch: fakeEmbed([{ status: 401, body: "nope" }], seen),
				token: CANARY,
				onInvocation: () => {
					invocations += 1;
				},
			},
		);
		const error = await fails(client.embedBatch(["hello"]));
		expect(error).toBeInstanceOf(EmbedAuthError);
		expect((error as EmbedAuthError).status).toBe(401);
		expect((error as Error).message).not.toContain("canary");
		expect(invocations).toBe(1);
	});

	test("transient statuses retry then succeed, counting every invocation", async () => {
		const seen = seenBox();
		let invocations = 0;
		const client = createEmbedClient(
			{ url: URL, model: "m" },
			{
				fetch: fakeEmbed(
					[
						{ status: 503, body: "down" },
						{ status: 429, body: "slow" },
						jsonResponse([[0.1], [0.2]]),
					],
					seen,
				),
				onInvocation: () => {
					invocations += 1;
				},
			},
		);
		const result = await client.embedBatch(["a", "b"]);
		expect(result.vectors).toEqual([[0.1], [0.2]]);
		expect(result.attempts).toBe(3);
		expect(invocations).toBe(3);
		expect(seen.urls).toEqual([URL, URL, URL]);
	});

	test("a hanging seam surfaces EmbedTimeoutError after bounded retries", async () => {
		let invocations = 0;
		const client = createEmbedClient(
			{ url: URL },
			{
				fetch: fakeEmbed([{ hang: true }], seenBox()),
				timeoutMs: 25,
				maxRetries: 1,
				onInvocation: () => {
					invocations += 1;
				},
			},
		);
		const error = await fails(client.embedBatch(["hello"]));
		expect(error).toBeInstanceOf(EmbedTimeoutError);
		expect((error as EmbedTimeoutError).timeoutMs).toBe(25);
		expect(invocations).toBe(2);
	});

	test("empty and oversized batches fail before any request", async () => {
		const seen = seenBox();
		let invocations = 0;
		const client = createEmbedClient(
			{ url: URL },
			{
				fetch: fakeEmbed([jsonResponse([[0.1]])], seen),
				maxBatch: 2,
				onInvocation: () => {
					invocations += 1;
				},
			},
		);
		expect(await fails(client.embedBatch([]))).toBeInstanceOf(EmbedShapeError);
		expect(await fails(client.embedBatch(["a", "b", "c"]))).toBeInstanceOf(EmbedShapeError);
		expect(await fails(client.embedBatch([""]))).toBeInstanceOf(EmbedShapeError);
		expect(await fails(client.embedBatch([123 as unknown as string]))).toBeInstanceOf(
			EmbedShapeError,
		);
		expect(invocations).toBe(0);
		expect(seen.urls).toEqual([]);
	});

	test("malformed server payloads are EmbedShapeError", async () => {
		const cases: unknown[] = [
			"not json{",
			{ nope: true },
			{ embeddings: [[0.1]] },
			{ embeddings: [[0.1], ["x"]] },
			{ data: [{ embedding: [] }] },
		];
		for (const body of cases) {
			const client = createEmbedClient(
				{ url: URL },
				{ fetch: fakeEmbed([{ status: 200, body }], seenBox()), maxRetries: 0 },
			);
			const error = await fails(client.embedBatch(["a", "b"]));
			expect(error).toBeInstanceOf(EmbedShapeError);
		}
		const client = createEmbedClient(
			{ url: URL },
			{ fetch: fakeEmbed([{ status: 400, body: "bad" }], seenBox()), maxRetries: 0 },
		);
		expect(await fails(client.embedBatch(["a"]))).toBeInstanceOf(EmbedShapeError);
	});
});
