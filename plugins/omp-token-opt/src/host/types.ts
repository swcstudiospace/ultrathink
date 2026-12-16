/**
 * The seam between token-opt's core and whatever agent host runs it.
 *
 * The core (`../core.ts`) talks to a `Host` and nothing else: events arrive here as normalised payloads, and every action the
 * core takes goes back out through these methods. A host binding translates its native event shapes and return shapes to and
 * from these types, and declares in `capabilities` what it cannot do. The core skips a feature whose capability is false and
 * never throws because of it.
 *
 * Keep this file free of any one host's vocabulary.
 */
import type { TokenSavingsSnapshot } from "../ledger.ts";

/** What a host can do. The core degrades by skipping a feature, never by failing. */
export interface HostCapabilities {
	/** The host applies a replacement for a tool result. False: results are never rewritten and no savings are recorded for them. */
	rewriteToolResult: boolean;
	/** The host applies a replacement for a tool call's input. False: the shell-command rewrite is skipped. */
	rewriteToolInput: boolean;
	/** The host applies a replacement for the system prompt. False: the graph pointer is never injected. */
	rewriteSystemPrompt: boolean;
	/** The host reports each outgoing provider request. False: payload size and prefix-stability measurements are skipped. */
	providerRequestHook: boolean;
	/** The plugin shares the host's process and filesystem. False: the graph tools and the `rtk gain` total-saved read are skipped. */
	inProcess: boolean;
	/** The binding's process may spawn local programs. False: the shell-command rewrite is skipped. Distinct from `inProcess`, which a hook process spawning `rtk` does not satisfy. */
	spawnLocalPrograms: boolean;
	/** The host can ask before running a rewritten tool call. False: a valid rewrite is suppressed (no reply; the original is left to the host's own approval flow), while dangerous failures (breakout, multiple command fields, delegation with a command field, a plugin-source target, a non-string command, or a failure after a command field was identified) still return `requiresApproval` with `dangerous: true` and must be blocked by the host. Missing/broken rtk alone never blocks on such a host. */
	askOnToolInputRewrite: boolean;
}

/** Every capability on. A binding starts from this and clears what its host lacks. */
export const FULL_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
	rewriteToolResult: true,
	rewriteToolInput: true,
	rewriteSystemPrompt: true,
	providerRequestHook: true,
	inProcess: true,
	spawnLocalPrograms: true,
	askOnToolInputRewrite: true,
});

export type NotifyLevel = "info" | "warning" | "error";

/** A session began or became active again. `sessionId` is absent when the host has none to offer. */
export interface SessionStartEvent {
	sessionId?: string;
}

export interface ToolCallEvent {
	toolName?: string;
	/** Working directory of the call; absent or empty means the process directory. */
	cwd?: string;
	input?: Record<string, unknown>;
}

/** Replacement input for a tool call. */
export interface ToolInputRewrite {
	input: Record<string, unknown>;
	/** True when the call must not run without approval: either a rewritten call on a host that can ask, or a dangerous original (breakout/multi-field/delegation/plugin-source/non-string-command/catch-after-command-field) on any host. A host that cannot ask must block/deny the latter; a merely suppressed/missing rewrite returns no reply at all (see `askOnToolInputRewrite`). */
	requiresApproval?: boolean;
	/** True only for dangerous originals (breakout/multi-field/delegation/plugin-source, a non-string command, or a failure after a shell command field was identified) that a cannot-ask host must block instead of executing unchecked; other requiresApproval replies (rewrite/unknown-tool asks on a can-ask host) are the only ones that fall through to the host's own flow on cannot-ask hosts. A catch with an identified command field is dangerous, never a fall-through. */
	dangerous?: boolean;
}

export interface ToolResultEvent {
	toolName?: string;
	isError?: boolean;
	input?: { command?: unknown; path?: unknown };
	/** The text blocks of the result, in order. Empty when the result has none. Non-text parts stay with the host. */
	texts: readonly string[];
}

/** Replacement text for a tool result: one block standing in for all of its text blocks. */
export interface ToolResultRewrite {
	text: string;
}

export interface UsageInfo {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	costUsd?: unknown;
	cost?: { total?: unknown };
}

/** An assistant message as the core reads it. `duration` and `ttft` are milliseconds; `responseId` is the provider's id. */
export interface AssistantMessage {
	role?: string;
	responseId?: unknown;
	duration?: unknown;
	ttft?: unknown;
	usage?: UsageInfo;
}

export interface MessageEndEvent {
	message?: AssistantMessage;
}

export interface ProviderRequestEvent {
	payload?: unknown;
}

export interface AgentStartEvent {
	systemPrompt?: readonly unknown[];
	cwd?: string;
}

/** Replacement system prompt. */
export interface SystemPromptRewrite {
	systemPrompt: unknown[];
}

type MaybePromise<T> = T | Promise<T>;

/**
 * Events a host delivers. A handler's return value is a replacement the host applies, or undefined for no change.
 * Handlers never throw.
 */
export interface HostEventMap {
	sessionStart: (event: SessionStartEvent) => void;
	sessionCompact: () => void;
	turnStart: () => void;
	toolCall: (event: ToolCallEvent) => MaybePromise<ToolInputRewrite | undefined>;
	toolResult: (event: ToolResultEvent) => ToolResultRewrite | undefined;
	messageEnd: (event: MessageEndEvent) => void;
	providerRequest: (event: ProviderRequestEvent) => void;
	agentStart: (event: AgentStartEvent) => SystemPromptRewrite | undefined;
	shutdown: () => MaybePromise<void>;
}

/** Tool parameters by name: a plain description a binding turns into its own schema. */
export type ToolParameters = Record<string, "string" | "number">;

export interface ToolCall {
	signal?: AbortSignal;
	cwd?: string;
}

export interface ToolOutput {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
}

export interface HostTool {
	name: string;
	label: string;
	description: string;
	parameters: ToolParameters;
	execute(params: Record<string, unknown>, call: ToolCall): Promise<ToolOutput>;
}

export interface CompactCallbacks {
	onComplete?: () => void;
	onError?: (error: Error) => void;
}

/** What a command handler can use for one invocation. */
export interface HostCommandContext {
	cwd?: string;
	notify(message: string, level: NotifyLevel): void;
	/** Absent when the host cannot compact the session. */
	compact?: (callbacks: CompactCallbacks) => unknown;
}

export interface HostCommand {
	name: string;
	description?: string;
	handler(args: string, ctx: HostCommandContext): Promise<void>;
}

export interface Host {
	readonly capabilities: HostCapabilities;
	/** Names the extension in hosts that label them. */
	setLabel?(label: string): void;
	registerTool(tool: HostTool): void;
	registerCommand(command: HostCommand): void;
	/** Publishes the session's savings snapshot to listeners. Absent when the host has none. */
	emitSavings?(snapshot: TokenSavingsSnapshot): void;
	on<K extends keyof HostEventMap>(event: K, handler: HostEventMap[K]): void;
}
