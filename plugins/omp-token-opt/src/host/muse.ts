/**
 * Muse Code binding. Muse runs a plugin's hooks as one short-lived process per event, so the core is mounted for a single
 * event, driven once, and torn down. State that must outlive the process lives in the core's file ledger and shared cache.
 *
 * What Muse can apply (probed on Muse Code 1.5.0, see docs/MUSE-MAPPING.md):
 *  - PreToolUse `updatedInput`: the shell-command rewrite.
 *  - UserPromptSubmit `additionalContext`: the graph pointer.
 * Muse rejects any PostToolUse replacement of a tool result, so `rewriteToolResult` is false and the result shrinkers do not run.
 */
import { createTokenOpt, isKnownNonShellTool, isLikelyShellCall, type CoreDeps } from "../core.ts";
import type {
	Host,
	HostCapabilities,
	HostCommand,
	HostEventMap,
	HostTool,
	SystemPromptRewrite,
	ToolInputRewrite,
} from "./types.ts";

/** Fail-closed shell detection shared with the CLI fallback: likely shell calls, and any tool not known to be non-shell, ask on the original input. */
function shouldAskOnOriginal(payload: MuseHookPayload, input: Record<string, unknown>): boolean {
	const name = coreToolName(typeof payload.tool_name === "string" ? payload.tool_name : "");
	const cwd = typeof payload.cwd === "string" && payload.cwd.length > 0 ? payload.cwd : undefined;
	return isLikelyShellCall(name, input, cwd) || !isKnownNonShellTool(name);
}

function askOutput(input?: Record<string, unknown>): MuseHookOutput {
	// No updatedInput when the original tool_input was not an object: echoing {} would corrupt/replace it. A bare ask fails closed without rewriting the input.
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			...(input !== undefined ? { updatedInput: input } : {}),
			permissionDecision: "ask" as const,
		},
	};
}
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
				updatedInput?: Record<string, unknown>;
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

/** Muse names tools in title case; the core tokenises camelCase, so split camelCase to snake_case before lower-casing (`RunShell` -> `run_shell`, which `isShellLikeTool` recognises; a plain lower-case `runshell` would lose the token boundary). */
export function coreToolName(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.toLowerCase();
}

/** Runs one Muse hook event through the core. Never throws: failures on a likely-shell PreToolUse ask on the original input; other failures are `null` (no change). */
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
			if (typeof input !== "object" || input === null || Array.isArray(input)) {
				// Malformed (non-object) tool_input is itself the fail-closed case: ask regardless of tool name, never silent allow. Evaluating shouldAskOnOriginal on {} would pass a known non-shell name through.
				return askOutput();
			}
			const reply: ToolInputRewrite | undefined = await host.handlers.toolCall?.({
				toolName: coreToolName(str(payload.tool_name)),
				cwd,
				input: input as Record<string, unknown>,
			});
			if (!reply) {
				const rec = input as Record<string, unknown>;
				if (!shouldAskOnOriginal(payload, rec)) return null;
				return askOutput(rec);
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
			// F-14: don't blindly slice — if the core ever prepends/reorders prompt parts, slice would drop legitimate context. Keep the appended slice only when base is an exact prefix; otherwise emit every reply part that is not a base part.
			const replyParts = reply?.systemPrompt ?? [];
			const isPrefix = base.every((p, i) => replyParts[i] === p);
			const text = (
				isPrefix
					? replyParts.slice(base.length)
					: replyParts.filter((p) => !base.includes(p as string))
			)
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
		if (str(p.hook_event_name) === "PreToolUse" && (!isObj || shouldAskOnOriginal(p, rec)))
			return isObj ? askOutput(rec) : askOutput();
		return null;
	}
}
