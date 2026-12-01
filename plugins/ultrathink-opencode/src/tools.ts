// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * JSON-RPC + MCP wire shapes shared by the transports. Pure: no I/O, no SDK.
 * The plugin registers the MCP server's own tools verbatim (name, description,
 * inputSchema), so the surface can never drift from what the server advertises.
 */

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: number | string;
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

/** Build a `tools/call` payload. Rejects empty tool names before anything is sent. */
export function buildToolsCall(id: number | string, toolName: string, args: Record<string, unknown>): JsonRpcRequest {
	if (toolName.trim() === "") throw new Error("refusing MCP call with an empty tool name");
	return { jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: args } };
}

/** Build a `tools/list` payload (no params). */
export function buildToolsList(id: number | string): JsonRpcRequest {
	return { jsonrpc: "2.0", id, method: "tools/list" };
}

/** Validate one tools/list entry: a named tool with an object schema. Unknown fields pass through untouched. */
export function parseToolDefinition(raw: unknown): McpToolDefinition {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("refusing MCP tool without an object body");
	}
	const record = raw as Record<string, unknown>;
	if (typeof record["name"] !== "string" || (record["name"] as string).trim() === "") {
		throw new Error("refusing MCP tool without a string name");
	}
	if (typeof record["inputSchema"] !== "object" || record["inputSchema"] === null) {
		throw new Error(`refusing MCP tool without an object inputSchema: ${record["name"]}`);
	}
	return {
		name: record["name"] as string,
		description: typeof record["description"] === "string" ? (record["description"] as string) : undefined,
		inputSchema: record["inputSchema"] as Record<string, unknown>,
	};
}

/** Parse a tools/list result payload into validated definitions. */
export function parseToolsList(result: unknown): McpToolDefinition[] {
	if (!Array.isArray(result)) throw new Error("refusing MCP tools/list result without a tools array");
	const tools = (result as { tools?: unknown }).tools ?? result;
	if (!Array.isArray(tools)) throw new Error("refusing MCP tools/list result without a tools array");
	return (tools as unknown[]).map(parseToolDefinition);
}

/** Extract the human-readable text of a tools/call result. Throws the server's error message verbatim. */
export function formatToolResult(response: JsonRpcResponse): string {
	if (response.error !== undefined && response.error !== null) {
		const { code, message } = response.error as { code: unknown; message: unknown };
		throw new Error(`MCP tools/call failed (${String(code)}): ${String(message)}`);
	}
	const result = response.result as { content?: unknown; isError?: unknown } | null | undefined;
	if (result !== null && typeof result === "object" && result.isError === true) {
		const text = toolResultText(result);
		throw new Error(`MCP tool reported an error: ${text.slice(0, 500)}`);
	}
	return toolResultText(result);
}

function toolResultText(result: { content?: unknown } | null | undefined): string {
	if (result === null || result === undefined || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: string; text: string } => {
			if (typeof block !== "object" || block === null) return false;
			const b = block as Record<string, unknown>;
			return b["type"] === "text" && typeof b["text"] === "string";
		})
		.map((block) => block.text)
		.join("\n");
}
