// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, test, expect } from "bun:test";
import {
	buildToolsCall,
	buildToolsList,
	formatToolResult,
	parseToolDefinition,
	parseToolsList,
	type JsonRpcResponse,
} from "./tools.ts";

const FIXTURE_TOOLS = [
	{
		name: "ultrathink_plan",
		description: "Start a plan",
		inputSchema: {
			type: "object",
			properties: { prompt: { type: "string" } },
			required: ["prompt"],
		},
	},
	{
		name: "ultrathink_result",
		description: "Fetch a plan",
		inputSchema: { type: "object", properties: { sessionId: { type: "string" } } },
	},
];

describe("buildToolsCall", () => {
	test("maps tool name and args into a tools/call payload", () => {
		const args = { prompt: "hello", waitSeconds: 40 };
		const req = buildToolsCall(7, "ultrathink_plan", args);
		expect(req).toEqual({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "ultrathink_plan", arguments: args },
		});
	});

	test("keeps string ids verbatim", () => {
		const req = buildToolsCall("abc-1", "ultrathink_result", { sessionId: "s1" });
		expect(req.id).toBe("abc-1");
		expect(req.params).toEqual({ name: "ultrathink_result", arguments: { sessionId: "s1" } });
	});

	test("refuses empty and blank tool names", () => {
		expect(() => buildToolsCall(1, "", {})).toThrow(/empty tool name/);
		expect(() => buildToolsCall(1, "   ", {})).toThrow(/empty tool name/);
	});
});

describe("buildToolsList", () => {
	test("builds a param-less tools/list payload", () => {
		expect(buildToolsList(3)).toEqual({ jsonrpc: "2.0", id: 3, method: "tools/list" });
	});
});

describe("parseToolDefinition", () => {
	test("accepts a fixture MCP tool with description", () => {
		expect(parseToolDefinition(FIXTURE_TOOLS[0])).toEqual({
			name: "ultrathink_plan",
			description: "Start a plan",
			inputSchema: {
				type: "object",
				properties: { prompt: { type: "string" } },
				required: ["prompt"],
			},
		});
	});

	test("description is optional and non-strings become undefined", () => {
		const def = parseToolDefinition({ name: "x", inputSchema: { type: "object" } });
		expect(def.description).toBeUndefined();
		const weird = parseToolDefinition({ name: "x", description: 42, inputSchema: { type: "object" } });
		expect(weird.description).toBeUndefined();
	});

	test("nameless tools are refused", () => {
		expect(() => parseToolDefinition({ inputSchema: { type: "object" } })).toThrow(
			/without a string name/,
		);
		expect(() => parseToolDefinition({ name: "", inputSchema: { type: "object" } })).toThrow(
			/without a string name/,
		);
		expect(() => parseToolDefinition({ name: "   ", inputSchema: { type: "object" } })).toThrow(
			/without a string name/,
		);
		expect(() => parseToolDefinition({ name: 42, inputSchema: { type: "object" } })).toThrow(
			/without a string name/,
		);
	});

	test("non-object bodies are refused", () => {
		expect(() => parseToolDefinition(null)).toThrow(/without an object body/);
		expect(() => parseToolDefinition([])).toThrow(/without an object body/);
		expect(() => parseToolDefinition("ultrathink_plan")).toThrow(/without an object body/);
	});

	test("missing or non-object inputSchema is refused", () => {
		expect(() => parseToolDefinition({ name: "x" })).toThrow(/without an object inputSchema/);
		expect(() => parseToolDefinition({ name: "x", inputSchema: null })).toThrow(
			/without an object inputSchema/,
		);
		expect(() => parseToolDefinition({ name: "x", inputSchema: "object" })).toThrow(
			/without an object inputSchema/,
		);
	});
});

describe("parseToolsList", () => {
	test("parses a fixture tools array", () => {
		const defs = parseToolsList(FIXTURE_TOOLS);
		expect(defs.map((d) => d.name)).toEqual(["ultrathink_plan", "ultrathink_result"]);
		expect(defs[0]?.inputSchema).toEqual(FIXTURE_TOOLS[0]?.inputSchema);
	});

	test("empty array parses to empty", () => {
		expect(parseToolsList([])).toEqual([]);
	});

	test("non-array results are refused", () => {
		expect(() => parseToolsList({ tools: FIXTURE_TOOLS } as never)).toThrow(/without a tools array/);
		expect(() => parseToolsList(null as never)).toThrow(/without a tools array/);
		expect(() => parseToolsList("x" as never)).toThrow(/without a tools array/);
	});

	test("one bad entry fails the whole list", () => {
		expect(() => parseToolsList([{ name: "", inputSchema: {} }] as never)).toThrow();
	});
});

describe("formatToolResult", () => {
	test("joins text blocks with newlines", () => {
		const res: JsonRpcResponse = {
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
		};
		expect(formatToolResult(res)).toBe("a\nb");
	});

	test("ignores non-text blocks and tolerates empty results", () => {
		const res: JsonRpcResponse = {
			jsonrpc: "2.0",
			id: 1,
			result: {
				content: [
					{ type: "text", text: "keep" },
					{ type: "image", data: "zzz" },
					null,
					{ type: "text", text: 42 },
				],
			},
		} as unknown as JsonRpcResponse;
		expect(formatToolResult(res)).toBe("keep");
		expect(formatToolResult({ jsonrpc: "2.0", id: 1, result: { content: [] } })).toBe("");
		expect(formatToolResult({ jsonrpc: "2.0", id: 1, result: {} })).toBe("");
		expect(formatToolResult({ jsonrpc: "2.0", id: 1, result: null })).toBe("");
		expect(formatToolResult({ jsonrpc: "2.0", id: 1 })).toBe("");
	});

	test("JSON-RPC error responses throw with code and message", () => {
		const res: JsonRpcResponse = {
			jsonrpc: "2.0",
			id: 1,
			error: { code: -32602, message: "bad params" },
		};
		expect(() => formatToolResult(res)).toThrow(/-32602.*bad params/);
	});

	test("tool-level isError results throw", () => {
		const res: JsonRpcResponse = {
			jsonrpc: "2.0",
			id: 1,
			result: { isError: true, content: [{ type: "text", text: "kaboom" }] },
		} as unknown as JsonRpcResponse;
		expect(() => formatToolResult(res)).toThrow(/kaboom/);
	});
});
