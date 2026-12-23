// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Ultrathink's first first-party MCP server (design: wave2-design.md §5.1): Plane, served
 * over stdio as newline-delimited JSON-RPC — the same framing the relay speaks — with the
 * protocol implemented here rather than through a relayed remote server. `serve plane` is
 * dispatched in the CLI before the relay branch; this server never touches `runStdioRelay`.
 *
 * Message handling is a pure function of (message, tools) so tests drive it without stdio;
 * `runPlaneMcpServer` is only the line reader/writer around it.
 */
import type { PlaneClient } from "./client.ts";
import { createPlaneTools, type PlaneToolHandler } from "./tools.ts";

export const PLANE_SERVER_NAME = "ultrathink-plane";
export const PLANE_SERVER_VERSION = "1.0.0";
/** The protocol version the repo's own MCP callers speak (see the gateway's substrate caller). */
export const PLANE_PROTOCOL_VERSION = "2025-03-26";

interface JsonRpcRequest {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resultResponse(id: unknown, result: unknown): Record<string, unknown> {
	return { jsonrpc: "2.0", id: id ?? null, result };
}

function errorResponse(id: unknown, code: number, message: string): Record<string, unknown> {
	return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/**
 * Handles one JSON-RPC message; resolves to the response object, or undefined for a
 * notification (which is never answered). A batch is answered per item, notifications
 * omitted — the relay's convention.
 */
export async function handlePlaneMcpMessage(
	message: unknown,
	handlers: ReadonlyMap<string, PlaneToolHandler>,
	toolDefs: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[],
): Promise<unknown> {
	if (Array.isArray(message)) {
		const responses: unknown[] = [];
		for (const item of message) {
			const response = await handlePlaneMcpMessage(item, handlers, toolDefs);
			if (response !== undefined) responses.push(response);
		}
		return responses.length > 0 ? responses : undefined;
	}
	if (!isRecord(message)) return errorResponse(null, -32600, "invalid request");
	const request = message as JsonRpcRequest;
	const { id, method } = request;
	if (typeof method !== "string") return errorResponse(id, -32600, "invalid request");
	if (id === undefined) return undefined; // a notification: never answered
	if (method === "initialize") {
		const params = isRecord(request.params) ? request.params : {};
		const requested =
			typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
		return resultResponse(id, {
			protocolVersion: requested ?? PLANE_PROTOCOL_VERSION,
			capabilities: { tools: {} },
			serverInfo: { name: PLANE_SERVER_NAME, version: PLANE_SERVER_VERSION },
		});
	}
	if (method === "ping") return resultResponse(id, {});
	if (method === "tools/list") {
		return resultResponse(id, {
			tools: toolDefs.map((def) => ({
				name: def.name,
				description: def.description,
				inputSchema: def.inputSchema,
			})),
		});
	}
	if (method === "tools/call") {
		const params = isRecord(request.params) ? request.params : {};
		const name = typeof params.name === "string" ? params.name : "";
		const handler = handlers.get(name);
		if (!handler) return errorResponse(id, -32602, `unknown tool: ${name}`);
		const args = isRecord(params.arguments) ? params.arguments : {};
		try {
			const outcome = await handler(args);
			return resultResponse(id, {
				content: [{ type: "text", text: JSON.stringify(outcome) }],
				structuredContent: outcome,
			});
		} catch (error) {
			return resultResponse(id, {
				content: [
					{
						type: "text",
						text: error instanceof Error ? error.message : String(error),
					},
				],
				isError: true,
			});
		}
	}
	return errorResponse(id, -32601, `method not found: ${method}`);
}

const MAX_LINE_CHARS = 4_194_304;

/**
 * Serves the Plane tools on stdio until stdin closes. Lines are newline-delimited JSON-RPC,
 * mirroring `runStdioRelay`'s reader (including its parse-error answer and in-flight drain).
 */
export async function runPlaneMcpServer(deps: {
	client: PlaneClient;
	input?: ReadableStream<Uint8Array>;
	output?: (line: string) => void;
	log?: (message: string) => void;
}): Promise<void> {
	const { defs, handlers } = createPlaneTools(deps.client);
	const input = deps.input ?? Bun.stdin.stream();
	const output =
		deps.output ??
		((line: string) => {
			process.stdout.write(`${line}\n`);
		});
	const inFlight = new Set<Promise<void>>();
	const dispatch = async (line: string): Promise<void> => {
		if (line.trim() === "") return;
		let message: unknown;
		try {
			message = JSON.parse(line) as unknown;
		} catch {
			output(
				JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				}),
			);
			return;
		}
		const task = (async () => {
			const response = await handlePlaneMcpMessage(message, handlers, defs);
			if (response !== undefined) output(JSON.stringify(response));
		})().catch((error: unknown) => {
			deps.log?.(
				`plane server handler failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		inFlight.add(task);
		void task.finally(() => inFlight.delete(task));
	};
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of input) {
		buffer += decoder.decode(chunk, { stream: true });
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.length > MAX_LINE_CHARS) {
				output(
					JSON.stringify({
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "invalid request" },
					}),
				);
			} else {
				await dispatch(line);
			}
			index = buffer.indexOf("\n");
		}
		if (buffer.length > MAX_LINE_CHARS) buffer = "";
	}
	buffer += decoder.decode();
	if (buffer.trim() !== "" && buffer.length <= MAX_LINE_CHARS) await dispatch(buffer);
	while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
