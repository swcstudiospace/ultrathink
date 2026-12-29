// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { handleMcpPayload, type McpToolHost } from "../../services/ultrathink/mcp/mcp.ts";
import { createReceiptSink } from "./tool-receipts.ts";

const ENV = {
	SUBSTRATE_CAPTURE_TOOLS: "on",
	SUBSTRATE_URL: "http://127.0.0.1:7410",
	SUBSTRATE_TOKEN: "t0",
};

function fakeFetch(respond: () => Promise<Response> = async () => new Response("{}")) {
	const bodies: Record<string, unknown>[] = [];
	const impl = (async (_url: string, init: RequestInit) => {
		bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
		return respond();
	}) as unknown as typeof fetch;
	return { impl, bodies };
}

const call = (host: McpToolHost, args: Record<string, unknown>) =>
	handleMcpPayload(host, {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name: "ultrathink_pending",
			arguments: args,
			_meta: { "claudecode/toolUseId": "toolu_1" },
		},
	});

describe("tool receipts at the MCP dispatcher", () => {
	test("reports tool, outcome, duration and digests, never the arguments", async () => {
		const { impl, bodies } = fakeFetch();
		const receipts = createReceiptSink(ENV, impl);
		await call(
			{
				call: () => ({ ok: true, data: { pending: [] } }),
				...(receipts ? { receipts } : {}),
			},
			{ sessionId: "secret-session" },
		);
		expect(bodies).toEqual([
			expect.objectContaining({
				kind: "tool.call",
				session_id: "ultrathink:secret-session",
				payload: expect.objectContaining({
					action: "tool.receipt",
					call_id: "toolu_1",
					tool: "ultrathink_pending",
					outcome: "ok",
					args_digest: createHash("sha256").update('{"sessionId":"secret-session"}').digest("hex"),
					args_keys: ["sessionId"],
				}),
			}),
		]);
		expect(JSON.stringify((bodies[0] as { payload: unknown }).payload)).not.toContain(
			"secret-session",
		);
	});

	test("a failing sink or a throwing tool leaves the reply as it was", async () => {
		const { impl, bodies } = fakeFetch(async () => {
			throw new Error("down");
		});
		const receipts = createReceiptSink(ENV, impl);
		const reply = await call(
			{
				call: () => {
					throw new Error("boom");
				},
				...(receipts ? { receipts } : {}),
			},
			{ sessionId: "s1" },
		);
		expect(reply?.body).toMatchObject({ error: { code: -32603 } });
		expect(bodies).toEqual([
			expect.objectContaining({ payload: expect.objectContaining({ outcome: "error" }) }),
		]);
		await Bun.sleep(0);
		expect(receipts?.dropped()).toBe(1);
	});

	test("is off without the capture switch or when Substrate is disabled", () => {
		expect(createReceiptSink({ SUBSTRATE_URL: ENV.SUBSTRATE_URL })).toBeUndefined();
		expect(createReceiptSink({ ...ENV, SUBSTRATE_DISABLED: "1" })).toBeUndefined();
	});
});
