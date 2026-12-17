/**
 * The omp binding: adapts omp's extension API (`PiLike`) to the host-free `Host` the core talks to.
 * Event payloads are translated in, replacements are translated back to the shapes omp applies
 * (`{ content: [...] }` for a tool result, `{ input }` for a tool call, `{ systemPrompt }` for the prompt).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CoreDeps } from "../core.ts";
import { isValidSessionId, type TokenSavingsSnapshot } from "../ledger.ts";
import {
	type AssistantMessage,
	FULL_CAPABILITIES,
	type Host,
	type HostCapabilities,
	type HostEventMap,
	type HostTool,
	type NotifyLevel,
	type ToolOutput,
	type ToolParameters,
	type ToolResultEvent,
} from "./types.ts";

/** Name of the omp event that carries each savings snapshot. */
const SAVINGS_EVENT = "token-opt:savings";

interface TextBlock {
	type: string;
	text?: string;
}

interface ToolResultLike {
	toolName?: string;
	cwd?: unknown;
	isError?: boolean;
	input?: { command?: unknown; path?: unknown; url?: unknown; query?: unknown };
	content?: TextBlock[];
}

interface CompactOptionsLike {
	mode: string;
	onComplete?: (result: unknown) => void;
	onError?: (error: Error) => void;
}

interface NotifyCtx {
	ui: { notify(message: string, type?: NotifyLevel): void };
	compact?: (options: CompactOptionsLike) => unknown;
	cwd?: string;
}

interface ToolCallLike {
	toolName?: string;
	cwd?: unknown;
	input?: Record<string, unknown>;
}

export interface PiLike {
	setLabel(label: string): void;
	zod: {
		object(shape: Record<string, unknown>): unknown;
		string(): unknown;
		number?: () => unknown;
	};
	registerTool(tool: {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		execute: (
			toolCallId: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
			onUpdate?: unknown,
			ctx?: { cwd?: string },
		) => Promise<ToolOutput>;
	}): void;
	registerCommand(
		name: string,
		options: { description?: string; handler: (args: string, ctx: NotifyCtx) => Promise<void> },
	): void;
	on(
		event: "session_start" | "session_switch",
		handler: (event: unknown, ctx: unknown) => unknown,
	): void;
	on(event: "session_compact", handler: () => unknown): void;
	on(event: "turn_start", handler: (event: unknown, ctx: unknown) => unknown): void;
	on(event: "tool_call", handler: (event: ToolCallLike, ctx: unknown) => unknown): void;
	on(event: "tool_result", handler: (event: ToolResultLike, ctx?: unknown) => unknown): void;
	on(event: "before_provider_request", handler: (event: { payload?: unknown }) => unknown): void;
	on(event: "message_end", handler: (event: { message?: AssistantMessage }) => unknown): void;
	on(event: "session_shutdown", handler: () => unknown): void;
	on(
		event: "before_agent_start",
		handler: (event: { systemPrompt?: unknown }, ctx: { cwd?: unknown }) => unknown,
	): void;
	events?: { emit(name: string, data: TokenSavingsSnapshot): void };
}

/** The first session id omp offers that the ledger accepts, or undefined when there is none. */
function sessionIdFrom(event: unknown, ctx: unknown): string | undefined {
	try {
		const candidates: unknown[] = [];
		if (event && typeof event === "object") {
			if ("sessionId" in event) candidates.push(event.sessionId);
			if ("session_id" in event) candidates.push(event.session_id);
			if (
				"session" in event &&
				event.session &&
				typeof event.session === "object" &&
				"id" in event.session
			) {
				candidates.push(event.session.id);
			}
		}
		if (ctx && typeof ctx === "object" && "sessionManager" in ctx) {
			const manager = ctx.sessionManager;
			if (
				manager &&
				typeof manager === "object" &&
				"getSessionId" in manager &&
				typeof manager.getSessionId === "function"
			) {
				candidates.push(manager.getSessionId());
			}
		}
		for (const candidate of candidates) {
			if (typeof candidate === "string" && isValidSessionId(candidate)) return candidate;
		}
	} catch {
		// the core falls back to the default session
	}
	return undefined;
}

/** The text blocks of a tool result, in order. */
function textsOf(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	try {
		return content
			.filter((block: TextBlock) => block.type === "text" && typeof block.text === "string")
			.map((block: TextBlock) => block.text ?? "");
	} catch {
		return [];
	}
}

function schemaFor(z: PiLike["zod"], parameters: ToolParameters): unknown {
	const shape: Record<string, unknown> = {};
	for (const [name, kind] of Object.entries(parameters)) {
		// Older zod shims lack number(); the tools coerce a string argument themselves.
		shape[name] = kind === "number" && typeof z.number === "function" ? z.number() : z.string();
	}
	return z.object(shape);
}

function homeDir(): string {
	return process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir();
}

/** True when omp's own rtk extension is installed for this call, so token-opt must not rewrite the command a second time. */
function rtkExtensionPresent(cwd: string): boolean {
	try {
		if (existsSync(join(homeDir(), ".omp", "agent", "extensions", "rtk.ts"))) return true;
		if (existsSync(join(cwd, ".omp", "extensions", "rtk.ts"))) return true;
		return false;
	} catch {
		return true;
	}
}

/** Core dependencies that depend on omp's installation layout. */
export function ompCoreDeps(): CoreDeps {
	return { rtkExtensionPresent };
}

/**
 * Presents omp's extension API as a `Host`. `capabilities` clears what an older or restricted omp cannot do;
 * omp itself supports all of them.
 */
export function createOmpHost(pi: PiLike, capabilities: Partial<HostCapabilities> = {}): Host {
	const on: { [K in keyof HostEventMap]: (handler: HostEventMap[K]) => void } = {
		sessionStart(handler) {
			const listener = (event: unknown, ctx: unknown) => {
				const evCwd = event && typeof event === "object" && "cwd" in event ? (event as { cwd?: unknown }).cwd : undefined;
				const ctxCwd = ctx && typeof ctx === "object" && "cwd" in ctx ? (ctx as { cwd?: unknown }).cwd : undefined;
				handler({
					sessionId: sessionIdFrom(event, ctx),
					cwd: typeof evCwd === "string" ? evCwd : typeof ctxCwd === "string" ? ctxCwd : undefined,
				});
			};
			pi.on("session_start", listener);
			pi.on("session_switch", listener);
		},
		sessionCompact(handler) {
			pi.on("session_compact", () => handler());
		},
		turnStart(handler) {
			pi.on("turn_start", () => handler());
		},
		toolCall(handler) {
			pi.on("tool_call", (event, _ctx) => {
				// F-19: never synthesize per-call event.cwd from ctx.cwd (session/workspace root): core's omitted-cwd fail-closed guards key on cwd absence, so an omitted per-call cwd while the true cwd is another workspace would be treated as proven session cwd and could serve that workspace's archived body for the other. Omit cwd instead.
				return handler({
					toolName: event.toolName,
					cwd: typeof event.cwd === "string" ? event.cwd : undefined,
					input: event.input,
				});
			});
		},
		toolResult(handler) {
			pi.on("tool_result", (event, _ctx) => {
				try {
					// F-19: as toolCall above — a host-omitted per-call cwd stays omitted, never ctx.cwd.
					const translated: ToolResultEvent = {
						toolName: event.toolName,
						cwd: typeof event.cwd === "string" ? event.cwd : undefined,
						isError: event.isError,
						input: event.input,
						// Error texts must reach the core too (F-8): dropping them left
						// undersize flag-off errors unspent/unrewritten forever.
						texts: textsOf(event.content),
					};
					const rewrite = handler(translated);
					if (!rewrite) return undefined;
					// omp replaces the whole content array, so non-text blocks (images) must be carried over.
					const extras = Array.isArray(event.content)
						? event.content.filter((block) => block.type !== "text")
						: [];
					return { content: [{ type: "text", text: rewrite.text }, ...extras] };
				} catch {
					return undefined;
				}
			});
		},
		messageEnd(handler) {
			pi.on("message_end", (event) => handler(event));
		},
		providerRequest(handler) {
			pi.on("before_provider_request", (event) => handler(event));
		},
		agentStart(handler) {
			pi.on("before_agent_start", (event, ctx) => {
				const systemPrompt = event?.systemPrompt;
				const cwd = ctx?.cwd;
				return handler({
					systemPrompt: Array.isArray(systemPrompt) ? systemPrompt : undefined,
					cwd: typeof cwd === "string" ? cwd : undefined,
				});
			});
		},
		shutdown(handler) {
			pi.on("session_shutdown", () => handler());
		},
	};

	return {
		capabilities: { ...FULL_CAPABILITIES, ...capabilities },
		setLabel: (label) => pi.setLabel(label),
		emitSavings: (snapshot) => {
			pi.events?.emit(SAVINGS_EVENT, snapshot);
		},
		registerTool: (tool: HostTool) => {
			pi.registerTool({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: schemaFor(pi.zod, tool.parameters),
				execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
					tool.execute(params, { signal, cwd: ctx?.cwd }),
			});
		},
		registerCommand: (command) => {
			pi.registerCommand(command.name, {
				description: command.description,
				handler: (args, ctx) =>
					command.handler(args, {
						cwd: ctx.cwd,
						notify: (message, level) => ctx.ui.notify(message, level),
						compact:
							typeof ctx.compact === "function"
								? (callbacks) =>
										ctx.compact?.({
											mode: "snapcompact",
											onComplete: callbacks.onComplete,
											onError: callbacks.onError,
										})
								: undefined,
					}),
			});
		},
		on: (event, handler) => on[event](handler),
	};
}
