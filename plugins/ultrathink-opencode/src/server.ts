// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Ultrathink OpenCode plugin (server part). Registers the MCP server, mirrors
 * its tools as native OpenCode tools, adds the skill and the slash commands.
 *
 * The plugin never plans by itself: it forwards tool calls to the MCP server
 * (remote by default, local stdio when configured), whose state machine plus
 * the model in the session do the planning, the same division of labor as
 * the stdio connector. All MCP details stay behind resolveMcpTarget and the
 * transport layer; this file is only wiring.
 */
import { Plugin } from "@opencode/plugin";
import { resolveMcpTarget, type McpTarget } from "./mcp-target.js";
import { buildToolsCall, formatToolResult, parseToolsList, type McpToolDefinition } from "./tools.js";
import { handlePromptHook } from "./uplift-hook.js";
import { remoteCall, StdioMcp } from "./transport.js";

export interface UltrathinkPluginOptions {
	mcpUrl?: string;
	mcpMode?: "remote" | "local";
	localCommand?: string[];
	localCwd?: string;
}

interface McpCaller {
	call(tool: string, args: Record<string, unknown>): Promise<string>;
	dispose(): void;
	/** False once a local server has exited or hung; the next call starts a new one. */
	readonly running: boolean;
}

async function createRemoteCaller(url: string): Promise<McpCaller> {
	return {
		async call(tool, args) {
			const response = await remoteCall(
				{ kind: "remote", url },
				buildToolsCall(`${Date.now()}-${Math.floor(Math.random() * 1e6)}`, tool, args),
			);
			return formatToolResult(response);
		},
		dispose() {},
		running: true,
	};
}

/** A local server that has not answered `initialize` by now is hung; callers waiting on its start are released. */
const STARTUP_TIMEOUT_MS = 30_000;

async function createLocalCaller(command: string[], cwd?: string): Promise<McpCaller> {
	const mcp = StdioMcp.launch(command, cwd);
	try {
		await mcp.request({ jsonrpc: "2.0", id: "init", method: "initialize", params: {} }, STARTUP_TIMEOUT_MS);
	} catch (error) {
		mcp.close();
		throw error;
	}
	return {
		async call(tool, args) {
			const response = await mcp.request(
				buildToolsCall(`${Date.now()}-${Math.floor(Math.random() * 1e6)}`, tool, args),
			);
			return formatToolResult(response);
		},
		dispose() {
			mcp.close();
		},
		get running() {
			return mcp.running;
		},
	};
}

async function listMcpTools(target: McpTarget): Promise<McpToolDefinition[]> {
	if (target.kind === "remote") {
		const response = await remoteCall(target, { jsonrpc: "2.0", id: "tools-list", method: "tools/list" });
		const result = (response as { result?: unknown }).result;
		if (result !== null && typeof result === "object" && Array.isArray((result as { tools?: unknown }).tools)) {
			return parseToolsList((result as { tools: unknown }).tools);
		}
		throw new Error("MCP tools/list response has no tools array");
	}
	const mcp = StdioMcp.launch(target.command, target.cwd);
	try {
		const response = await mcp.request({ jsonrpc: "2.0", id: "tools-list", method: "tools/list" });
		const result = (response as { result?: unknown }).result;
		if (result !== null && typeof result === "object" && Array.isArray((result as { tools?: unknown }).tools)) {
			return parseToolsList((result as { tools: unknown }).tools);
		}
		throw new Error("MCP tools/list response has no tools array");
	} finally {
		mcp.close();
	}
}

const COMMANDS: ReadonlyArray<{ name: string; description: string; template: (args: string) => string }> = [
	{
		name: "ultrathink",
		description: "Plan the request with Ultrathink before work starts",
		template: (args) => `Plan the following request with the ultrathink tools. ${args}`,
	},
	{
		name: "ultrathink-plan",
		description: "Plan the request with Ultrathink (alias of /ultrathink)",
		template: (args) => `Plan the following request with the ultrathink tools. ${args}`,
	},
	{
		name: "ultrathink-think",
		description: "Show the newest plan's diagram, tree, or one node",
		template: (args) => `Using the ultrathink tools, show the newest planned session's diagram, tree, or node ${args}. If nothing is planned yet, say so in one line.`,
	},
	{
		name: "ultrathink-last",
		description: "Show the newest planned session",
		template: () => "Using the ultrathink tools, show the newest planned session with its diagram and status.",
	},
	{
		name: "ultrathink-status",
		description: "Show the planning mode, ceilings, and recent sessions",
		template: () => "Using the ultrathink tools, report the planning mode, ceilings, and recent sessions.",
	},
	{
		name: "ultrathink-quick",
		description: "Answer a message directly without planning",
		template: (args) => `Answer the following message directly without planning: ${args}`,
	},
];

export default Plugin.define({
	id: "ultrathink",
	async setup(ctx) {
		const options = (ctx.options ?? {}) as UltrathinkPluginOptions;
	const target = resolveMcpTarget(
		{ mcpUrl: options.mcpUrl, mcpMode: options.mcpMode, localCommand: options.localCommand, localCwd: options.localCwd },
		process.env,
		import.meta.url,
	);

		if (target.kind === "remote") {
			await ctx.mcp.transform((editor) => {
				editor.set("ultrathink", { type: "remote", url: target.url });
			});
		} else {
			const command = [...target.command];
			const cwd = target.cwd;
			await ctx.mcp.transform((editor) => {
				editor.set("ultrathink", cwd === undefined ? { type: "local", command } : { type: "local", command, cwd });
			});
		}

		let defs: McpToolDefinition[] = [];
		try {
			defs = await listMcpTools(target);
		} catch (error) {
			console.warn(
				`[ultrathink] MCP tools/list failed; registering no native tools (MCP server entry still registered): ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		// The creation is cached, not the caller, so calls that arrive while a server starts share it.
		let caller: Promise<McpCaller> | undefined;
		// Disposal is final: a later call must not start a server that nothing would stop.
		let disposed = false;
		const startCaller = (): Promise<McpCaller> => {
			const starting =
				target.kind === "remote" ? createRemoteCaller(target.url) : createLocalCaller(target.command, target.cwd);
			// A failed start is not cached: the calls waiting on it get its error, the next one starts again.
			starting.catch(() => {
				if (caller === starting) caller = undefined;
			});
			return starting;
		};
		const refuseDisposed = () => {
			if (disposed) throw new Error("the ultrathink plugin is disposed");
		};
		const getCaller = async (): Promise<McpCaller> => {
			const cached = caller;
			if (cached) {
				const live = await cached;
				refuseDisposed();
				if (live.running) return live;
				// A closed server is dropped once, by the first call that sees it.
				if (caller === cached) caller = undefined;
			}
			refuseDisposed();
			caller ??= startCaller();
			const started = await caller;
			// Disposal may have happened while the server started.
			refuseDisposed();
			return started;
		};

		await ctx.tool.transform((editor) => {
			for (const def of defs) {
				const toolName = def.name;
				const toolDescription = def.description ?? "";
				const inputSchema = def.inputSchema as Record<string, unknown>;
				editor.add({
					name: toolName,
					description: toolDescription,
					input: inputSchema,
					execute: async (input: unknown) => {
						const c = await getCaller();
						const args = (input ?? {}) as Record<string, unknown>;
						return { content: await c.call(toolName, args) };
					},
				});
			}
		});

		const skillPath = new URL("../skills/ultrathink-opencode/SKILL.md", import.meta.url).pathname;
		try {
			const { readFile } = await import("node:fs/promises");
			const content = await readFile(skillPath, "utf8");
		// SKILL.md opens with YAML frontmatter: prefer its `description:`, else the first `#` heading.
		const fence = content.startsWith("---") ? content.indexOf("---", 3) : -1;
		const frontmatter = fence > 3 ? content.slice(3, fence) : "";
		const described = frontmatter
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.toLowerCase().startsWith("description:"));
		const heading = content
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.startsWith("#"));
		const description = (described !== undefined ? described.slice("description:".length).trim() : (heading ?? "").replace(/^#\s*/, "")).slice(0, 200);
			await ctx.skill.transform((editor) => {
				editor.add({
					id: "ultrathink" as Parameters<typeof editor.add>[0]["id"],
					name: "ultrathink-opencode" as Parameters<typeof editor.add>[0]["name"],
					description,
					path: skillPath as Parameters<typeof editor.add>[0]["path"],
					content,
				});
			});
		} catch (error) {
			console.warn(
				`[ultrathink] skill registration skipped (SKILL.md unreadable): ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		for (const command of COMMANDS) {
			const template = command.template;
			const description = command.description;
			const name = command.name;
			await ctx.command.transform((editor) => {
				editor.add({
					name,
					description,
					execute: async (input) => {
						const prompt = input.prompt as { text?: unknown };
						const args = typeof prompt?.text === "string" ? prompt.text : "";
						await ctx.session.prompt({ sessionID: input.sessionID, text: template(args) });
					},
				});
			});
		}

		const hookRegistration = await ctx.session.hook("prompt", async (hookEvent) => {
			await handlePromptHook(hookEvent, {
				caller: { call: async (tool, args) => (await getCaller()).call(tool, args) },
				storage: {
					get: async (key) => (await ctx.storage.get(key)) as unknown,
					set: async (key, value) => {
						await ctx.storage.set(key, value as Parameters<typeof ctx.storage.set>[1]);
					},
				},
				hasUplift: defs.some((def) => def.name === "ultrathink_uplift"),
			});
		});

		return async () => {
			disposed = true;
			await hookRegistration.dispose();
			// Not awaited: a server still starting is disposed once it is up.
			void caller?.then(
				(started) => started.dispose(),
				() => undefined,
			);
			caller = undefined;
		};
	},
});
