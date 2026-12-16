/**
 * Muse Code binding. Muse runs a plugin's hooks as one short-lived process per event, so the core is mounted for a single
 * event, driven once, and torn down. State that must outlive the process lives in the core's file ledger and shared cache.
 *
 * What Muse can apply (probed on Muse Code 1.5.0, see docs/MUSE-MAPPING.md):
 *  - PreToolUse `updatedInput`: the shell-command rewrite.
 *  - UserPromptSubmit `additionalContext`: the graph pointer.
 * Muse rejects any PostToolUse replacement of a tool result, so `rewriteToolResult` is false and the result shrinkers do not run.
 */
import { createTokenOpt, type CoreDeps } from "../core.ts";
import type {
	Host,
	HostCapabilities,
	HostCommand,
	HostEventMap,
	HostTool,
	SessionStartEvent,
	SystemPromptRewrite,
	ToolInputRewrite,
} from "./types.ts";

export const MUSE_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
	rewriteToolResult: false,
	rewriteToolInput: true,
	rewriteSystemPrompt: true,
	providerRequestHook: false,
	inProcess: true,
});

/** The fields of Muse's Claude-shaped hook payload that the binding reads. */
export interface MuseHookPayload {
	hook_event_name?: unknown;
	session_id?: unknown;
	cwd?: unknown;
	tool_name?: unknown;
	tool_input?: unknown;
}

/** What a hook prints. `null` means print nothing: no change. */
export type MuseHookOutput =
	| {
			hookSpecificOutput: {
				hookEventName: "PreToolUse";
				// Muse 1.5.0 (docs/MUSE-MAPPING.md): updatedInput is only applied with an explicit allow.
				// A rewrite whose approval rtk deferred (exit 3) must ask instead, so Muse re-evaluates the
				// substituted command rather than skipping its own permission check.
				permissionDecision: "allow" | "ask";
				updatedInput: Record<string, unknown>;
			};
	  }
	| {
			// Muse 1.5.0 accepts top-level `additionalContext` on UserPromptSubmit and
			// `hookSpecificOutput.additionalContext` (the shape the repo's own muse-prompt
			// hook returns). Emit both so neither dialect drops the graph pointer.
			additionalContext: string;
			hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string };
	  };

type Handlers = { [K in keyof HostEventMap]?: HostEventMap[K] };

class CaptureHost implements Host {
	readonly capabilities = MUSE_CAPABILITIES;
	readonly handlers: Handlers = {};
	registerTool(_tool: HostTool): void {
		// Muse hooks cannot register tools.
	}
	registerCommand(_command: HostCommand): void {
		// Muse commands are markdown files in the manifest.
	}
	on<K extends keyof HostEventMap>(event: K, handler: HostEventMap[K]): void {
		this.handlers[event] = handler as Handlers[K];
	}
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Known Muse tool names (case-insensitive) mapped to core names. Anything else is rejected before dispatch.
 * Fail-open and silent by design: PreToolUse fires for every non-shell tool, so an unknown name must yield null
 * without logging or blocking; the cost is that a future/aliased shell tool name silently loses rewriting until
 * it is added here. Keys are lowercased because Muse sends `Bash` while the core names it `bash`; if the core
 * ever gains a case-sensitive tool name, this map must match its exact casing instead of lowercasing.
 */
const CORE_TOOL_NAMES: Readonly<Record<string, string>> = Object.freeze({ bash: "bash" });

function coreToolName(name: string): string | null {
	const key = name.trim().toLowerCase();
	return key.length > 0 ? (CORE_TOOL_NAMES[key] ?? null) : null;
}

/** Runs one Muse hook event through the core. Never throws: any failure is `null`, so the turn proceeds unchanged. */
export async function runMuseHook(
	payload: MuseHookPayload,
	deps: CoreDeps = {},
): Promise<MuseHookOutput | null> {
	try {
		const event = str(payload.hook_event_name);
		const host = new CaptureHost();
		createTokenOpt(host, deps);
		const start: SessionStartEvent = { sessionId: str(payload.session_id) || undefined };
		// Isolated per-handler: a throwing/async sessionStart must not abort the whole hook.
		try {
			await host.handlers.sessionStart?.(start);
		} catch {
			// fail open: proceed without session state
		}
		const cwd = str(payload.cwd) || undefined;

		if (event === "PreToolUse") {
			const toolName = coreToolName(str(payload.tool_name));
			if (toolName === null) return null;
			const input = payload.tool_input;
			if (typeof input !== "object" || input === null) return null;
			const reply: ToolInputRewrite | undefined = await host.handlers.toolCall?.({
				toolName,
				cwd,
				input: input as Record<string, unknown>,
			});
			return reply
				? {
						hookSpecificOutput: {
							hookEventName: "PreToolUse",
							permissionDecision: reply.deferApproval ? "ask" : "allow",
							updatedInput: reply.input,
						},
					}
				: null;
		}

		if (event === "UserPromptSubmit") {
			let reply: SystemPromptRewrite | undefined;
			try {
				reply = await host.handlers.agentStart?.({ systemPrompt: [], cwd });
			} catch {
				return null;
			}
			const parts = Array.isArray(reply?.systemPrompt) ? reply.systemPrompt : [];
			const text = parts.filter((part): part is string => typeof part === "string").join("\n");
			return text
				? {
						additionalContext: text,
						hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
					}
				: null;
		}
		return null;
	} catch {
		return null;
	}
}
