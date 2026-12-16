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
	SystemPromptRewrite,
	ToolInputRewrite,
} from "./types.ts";

export const MUSE_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
	rewriteToolResult: false,
	rewriteToolInput: true,
	rewriteSystemPrompt: true,
	providerRequestHook: false,
	inProcess: false,
	// The hook process spawns rtk locally even though Muse is not in-process for the core's other features.
	spawnLocalPrograms: true,
	askOnToolInputRewrite: true,
});

/** The fields of Muse's Claude-shaped hook payload that the binding reads. */
export interface MuseHookPayload {
	hook_event_name?: unknown;
	session_id?: unknown;
	cwd?: unknown;
	tool_name?: unknown;
	tool_input?: unknown;
	prompt?: unknown;
}

/** What a hook prints. `null` means print nothing: no change. */
export type MuseHookOutput =
	| {
			hookSpecificOutput: {
				hookEventName: "PreToolUse";
				updatedInput: Record<string, unknown>;
				permissionDecision?: "ask";
			};
	  }
	| { hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string } };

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

/** Muse names tools in title case; the core uses lower-case names. */
function coreToolName(name: string): string {
	return name.toLowerCase();
}

/** Runs one Muse hook event through the core. Never throws: any failure is `null`, so the turn proceeds unchanged. */
export async function runMuseHook(
	payload: MuseHookPayload,
	deps: CoreDeps = {},
): Promise<MuseHookOutput | null> {
	try {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
		const event = str(payload.hook_event_name);
		const host = new CaptureHost();
		createTokenOpt(host, deps);
		// No sessionStart: this is a fresh one-shot process per event and neither handler below needs session state. Driving the once-per-session handler here would repeat its ledger reads and `rtk gain` spawn on every tool call.
		const cwd = str(payload.cwd) || undefined;

		if (event === "PreToolUse") {
			const input = payload.tool_input;
			if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
			const reply: ToolInputRewrite | undefined = await host.handlers.toolCall?.({
				toolName: coreToolName(str(payload.tool_name)),
				cwd,
				input: input as Record<string, unknown>,
			});
			if (!reply) {
				const rec = input as Record<string, unknown>;
				const name = str(payload.tool_name).toLowerCase();
				const shellLike =
					["bash", "shell", "sh", "zsh", "exec", "run_command", "terminal"].includes(name) ||
					"command" in rec || "cmd" in rec || "script" in rec ||
					typeof payload.tool_name !== "string" || payload.tool_name.length === 0;
				if (!shellLike) return null;
				return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rec, permissionDecision: "ask" as const } };
			}
			// Every rewrite asks: rtk output carries no integrity proof, so an allow rule
			// for the rewritten `rtk ...` input must never approve it silently.
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					updatedInput: reply.input,
					permissionDecision: "ask" as const,
				},
			};
		}

		if (event === "UserPromptSubmit") {
			const prompt = str(payload.prompt);
			const base = prompt ? [prompt] : [];
			const reply: SystemPromptRewrite | undefined = await host.handlers.agentStart?.({
				systemPrompt: base,
				cwd,
			});
			const text = (reply?.systemPrompt.slice(base.length) ?? [])
				.filter((part): part is string => typeof part === "string")
				.join("\n");
			return text
				? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }
				: null;
		}
		return null;
	} catch {
		const p = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
		if (!p) return null;
		const input = p.tool_input;
		const isObj = typeof input === "object" && input !== null && !Array.isArray(input);
		const rec = isObj ? (input as Record<string, unknown>) : {};
		const name = coreToolName(str(p.tool_name));
		const shellLike =
			["bash", "shell", "sh", "zsh", "exec", "run_command", "terminal"].includes(name) ||
			"command" in rec || "cmd" in rec || "script" in rec ||
			typeof p.tool_name !== "string" || p.tool_name.length === 0;
		if (str(p.hook_event_name) === "PreToolUse" && shellLike && isObj)
			return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rec, permissionDecision: "ask" as const } };
		return null;
	}
}
