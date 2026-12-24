// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The host SDK is not part of a plain checkout; `define` hands the plugin object back as the host receives it.
// server.ts is imported dynamically because a static import would load the SDK before this mock is registered.
mock.module("@opencode/plugin", () => ({ Plugin: { define: (definition: unknown) => definition } }));
const plugin = (await import("./server.ts")).default as unknown as {
	setup(ctx: unknown): Promise<() => Promise<void>>;
};

/** A local MCP server that logs its pid, names it in every tool reply, and exits when a call asks it to. */
const STUB = `import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], process.pid + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (let end = buffer.indexOf("\\n"); end >= 0; end = buffer.indexOf("\\n")) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (message.params?.arguments?.crash) process.exit(1);
		const result = message.method === "tools/list"
			? { tools: [{ name: "ultrathink_status", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: "pid " + process.pid }] };
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
	}
});
`;

describe("local MCP mode", () => {
	test("concurrent calls share one server, and a crashed server is replaced on the next call", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-opencode-server-"));
		const stub = join(dir, "stub.mjs");
		const pids = join(dir, "pids");
		writeFileSync(stub, STUB);
		const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>();
		const noop = async () => {};
		const dispose = await plugin.setup({
			options: { mcpMode: "local", localCommand: [process.execPath, stub, pids] },
			mcp: { transform: noop },
			tool: {
				transform: async (edit: (editor: unknown) => void) =>
					edit({
						add: (tool: { name: string; execute: (input: unknown) => Promise<{ content: string }> }) =>
							tools.set(tool.name, tool.execute),
					}),
			},
			skill: { transform: noop },
			command: { transform: noop },
			session: { hook: async () => ({ dispose: noop }), prompt: noop },
			storage: { get: noop, set: noop },
		});
		try {
			const status = tools.get("ultrathink_status");
			if (!status) throw new Error("the stub tool was not registered");
			const [first, second] = await Promise.all([status({}), status({})]);
			expect(second.content).toBe(first.content);
			await expect(status({ crash: true })).rejects.toThrow(/exited with code 1/);
			expect((await status({})).content).not.toBe(first.content);
			// One server listed the tools, one served the first calls, one replaced it.
			expect(readFileSync(pids, "utf8").trim().split("\n")).toHaveLength(3);
		} finally {
			await dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
