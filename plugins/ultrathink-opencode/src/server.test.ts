// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioMcp } from "./transport.js";

// The host SDK is not part of a plain checkout; `define` hands the plugin object back as the host receives it.
// server.ts is imported dynamically because a static import would load the SDK before this mock is registered.
mock.module("@opencode/plugin", () => ({ Plugin: { define: (definition: unknown) => definition } }));
const plugin = (await import("./server.ts")).default as unknown as {
	setup(ctx: unknown): Promise<() => Promise<void>>;
};

/**
 * A local MCP server that logs its pid and names it in every tool reply. A call can ask it to exit or to stay
 * silent; while the file named by its second argument exists, it never answers `initialize`.
 */
const STUB = `import { appendFileSync, existsSync, rmSync } from "node:fs";
appendFileSync(process.argv[2], process.pid + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (let end = buffer.indexOf("\\n"); end >= 0; end = buffer.indexOf("\\n")) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (message.params?.arguments?.crash) process.exit(1);
		if (message.params?.arguments?.hang) continue;
		if (message.method === "initialize" && existsSync(process.argv[3] ?? "")) continue;
		const result = message.method === "tools/list"
			? { tools: [{ name: "ultrathink_status", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: "pid " + process.pid }] };
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
	}
});
`;

/** Sets the plugin up against the stub server and hands back its status tool. */
async function setupLocal(command: string[]) {
	const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>();
	const noop = async () => {};
	const dispose = await plugin.setup({
		options: { mcpMode: "local", localCommand: command },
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
	const status = tools.get("ultrathink_status");
	if (!status) throw new Error("the stub tool was not registered");
	return { status, dispose };
}

describe("local MCP mode", () => {
	test("a hung start fails its callers, a hung call kills the server, and the next call gets a new one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-opencode-hung-"));
		const stub = join(dir, "stub.mjs");
		const pids = join(dir, "pids");
		const stuck = join(dir, "stuck");
		writeFileSync(stub, STUB);
		const launch = StdioMcp.launch.bind(StdioMcp);
		// Only a server that is meant to stay silent gets a short deadline, so a slow runner cannot time out a healthy one.
		const launched: StdioMcp[] = [];
		const spy = spyOn(StdioMcp, "launch").mockImplementation((command, cwd) => {
			const mcp = launch(command, cwd, existsSync(stuck) ? 500 : undefined);
			launched.push(mcp);
			return mcp;
		});
		const { status, dispose } = await setupLocal([process.execPath, stub, pids, stuck]);
		try {
			writeFileSync(stuck, "");
			// Settled together: Bun 1.2's `rejects` blocks, which would leave the second rejection unhandled.
			const waiting = [status({}), status({})].map((call) => call.catch((error: Error) => error.message));
			for (const message of await Promise.all(waiting)) {
				expect(message).toMatch(/did not answer initialize/);
			}
			rmSync(stuck);
			const first = await status({});
			// The deadline is private and fixed at launch; this server had to start under the long one.
			const serving = launched.at(-1) as unknown as { timeoutMs: number };
			serving.timeoutMs = 500;
			await expect(status({ hang: true })).rejects.toThrow(/did not answer tools\/call/);
			expect((await status({})).content).not.toBe(first.content);
			// Tool listing, the stuck start, the server that hung, its replacement.
			expect(launched).toHaveLength(4);
		} finally {
			spy.mockRestore();
			await dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("disposal fails the call waiting on a start, and a later call starts no server", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-opencode-disposed-"));
		const stub = join(dir, "stub.mjs");
		const pids = join(dir, "pids");
		writeFileSync(stub, STUB);
		const { status, dispose } = await setupLocal([process.execPath, stub, pids]);
		try {
			const starting = status({}).catch((error: Error) => error.message);
			await dispose();
			expect(await starting).toMatch(/disposed/);
			await expect(status({})).rejects.toThrow(/disposed/);
			// The server that listed the tools and the one that was starting.
			expect(readFileSync(pids, "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("concurrent calls share one server, and a crashed server is replaced on the next call", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ultrathink-opencode-server-"));
		const stub = join(dir, "stub.mjs");
		const pids = join(dir, "pids");
		writeFileSync(stub, STUB);
		const { status, dispose } = await setupLocal([process.execPath, stub, pids]);
		try {
			const [first, second] = await Promise.all([status({}), status({})]);
			expect(second.content).toBe(first.content);
			await expect(status({ crash: true })).rejects.toThrow(/exited with code 1/);
			// Both see the dead server; only one replacement starts.
			const [third, fourth] = await Promise.all([status({}), status({})]);
			expect(third.content).not.toBe(first.content);
			expect(fourth.content).toBe(third.content);
			// One server listed the tools, one served the first calls, one replaced it.
			expect(readFileSync(pids, "utf8").trim().split("\n")).toHaveLength(3);
		} finally {
			await dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
