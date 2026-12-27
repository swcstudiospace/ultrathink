/**
 * The omp binding: adapts omp's extension API (`PiLike`) to the host-free `Host` the core talks to.
 * Event payloads are translated in, replacements are translated back to the shapes omp applies
 * (`{ content: [...] }` for a tool result, `{ input }` for a tool call, `{ systemPrompt }` for the prompt).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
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
	isError?: boolean;
	input?: { command?: unknown; path?: unknown };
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
	on(event: "session_compact" | "session_tree" | "session_branch", handler: () => unknown): void;
	on(event: "turn_start", handler: (event: unknown, ctx: unknown) => unknown): void;
	on(event: "tool_call", handler: (event: ToolCallLike, ctx: unknown) => unknown): void;
	on(event: "tool_result", handler: (event: ToolResultLike) => unknown): void;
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

type Env = Readonly<Record<string, string | undefined>>;

/** omp's profile name syntax: no separators, so a profile cannot leave `profiles/`. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The environment omp was started with, which a project `.env` merged into `process.env` later never
 * touches; null when it cannot be read. Without procfs (macOS) it is what `ps e` prints after the
 * arguments, split before each `NAME=`.
 */
export function readLaunchEnv(environPath = "/proc/self/environ"): Env | null {
	let entries: string[];
	try {
		entries = readFileSync(environPath, "utf8").split("\0");
	} catch {
		try {
			const ps = (format: string) =>
				execFileSync("/bin/ps", [format, "-o", "command=", "-p", String(process.pid)], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 2000,
				}).trimEnd();
			const args = ps("ww");
			const all = ps("eww");
			if (!all.startsWith(`${args} `)) return null;
			entries = all.slice(args.length + 1).split(/ (?=[A-Za-z_][A-Za-z0-9_]*=)/);
		} catch {
			return null;
		}
	}
	const env: Record<string, string> = {};
	for (const entry of entries) {
		const separator = entry.indexOf("=");
		if (separator > 0) env[entry.slice(0, separator)] = entry.slice(separator + 1);
	}
	return env;
}

/** The last `--profile` omp was started with, or undefined. */
function profileFlag(argv: readonly string[]): string | undefined {
	let profile: string | undefined;
	for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
		const arg = argv[i] ?? "";
		if (arg === "--profile") profile = argv[++i];
		else if (arg.startsWith("--profile=")) profile = arg.slice("--profile=".length);
	}
	return profile;
}

/**
 * True when `rtk.ts` is in the user-level extensions directory omp was started with. HOME, the profile
 * and the directory overrides come only from the launch arguments and environment, never `process.env`,
 * so a checkout cannot point detection at its own files. A project's extension never counts.
 */
function rtkExtensionInstalled(launch: Env | null, argv: readonly string[]): boolean {
	if (!launch) return false;
	try {
		const requested = (profileFlag(argv) ?? launch.OMP_PROFILE ?? launch.PI_PROFILE)?.trim();
		const profile = requested === "default" ? undefined : requested;
		if (profile && !PROFILE_NAME.test(profile)) return false;
		// A named profile ignores the agent-dir override, as omp does.
		const override = profile ? undefined : launch.PI_CODING_AGENT_DIR;
		if (override && !isAbsolute(override)) return false;
		const configRoot = join(launch.HOME || userInfo().homedir, launch.PI_CONFIG_DIR || ".omp");
		const agentDir =
			override || join(configRoot, ...(profile ? ["profiles", profile] : []), "agent");
		return statSync(join(agentDir, "extensions", "rtk.ts")).isFile();
	} catch {
		return false;
	}
}

/** Core dependencies that depend on omp's installation layout. */
export function ompCoreDeps(
	launch: Env | null = readLaunchEnv(),
	argv: readonly string[] = process.argv.slice(2),
): CoreDeps {
	return {
		rtkExtensionPresent,
		rtkExtensionInstalled: () => rtkExtensionInstalled(launch, argv),
	};
}

/**
 * Presents omp's extension API as a `Host`. `capabilities` clears what an older or restricted omp cannot do;
 * omp itself supports all of them.
 */
export function createOmpHost(pi: PiLike, capabilities: Partial<HostCapabilities> = {}): Host {
	// omp cannot ask by default; an explicit caller override is honoured (spread last).
	const caps: HostCapabilities = {
		...FULL_CAPABILITIES,
		askOnToolInputRewrite: false,
		...capabilities,
	};
	const on: { [K in keyof HostEventMap]: (handler: HostEventMap[K]) => void } = {
		sessionStart(handler) {
			const listener = (event: unknown, ctx: unknown) =>
				handler({ sessionId: sessionIdFrom(event, ctx) });
			pi.on("session_start", listener);
			pi.on("session_switch", listener);
		},
		sessionCompact(handler) {
			// /tree and /branch also drop earlier results from the model's context.
			pi.on("session_compact", () => handler());
			pi.on("session_tree", () => handler());
			pi.on("session_branch", () => handler());
		},
		turnStart(handler) {
			pi.on("turn_start", () => handler());
		},
		toolCall(handler) {
			pi.on("tool_call", async (event) => {
				const reply = await handler({
					toolName: event.toolName,
					cwd: typeof event.cwd === "string" ? event.cwd : undefined,
					input: event.input,
				});
				// A cannot-ask host blocks requiresApproval replies (dangerous originals; suppressed/missing rewrites return no reply from the core and fall through to omp's own flow). A host declared able to ask has its reply forwarded verbatim.
				if (reply?.requiresApproval && reply.dangerous && !caps.askOnToolInputRewrite)
					return {
						block: true,
						reason: "token-opt: command requires approval, unavailable on this host",
					};
				if (reply?.requiresApproval && !caps.askOnToolInputRewrite) return undefined;
				return reply;
			});
		},
		toolResult(handler) {
			pi.on("tool_result", (event) => {
				try {
					const translated: ToolResultEvent = {
						toolName: event.toolName,
						isError: event.isError,
						input: event.input,
						texts: event.isError ? [] : textsOf(event.content),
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
		capabilities: caps,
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
