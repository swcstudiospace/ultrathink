/** Entry for Muse hook processes: reads the hook payload on stdin, prints the reply on stdout. */
import { isKnownNonShellTool, isLikelyShellCall } from "../core.ts";
import { coreToolName, runMuseHook, type MuseHookOutput } from "./muse.ts";

function shouldAsk(p: Record<string, unknown>, input: Record<string, unknown>): boolean {
	// F-14: normalise exactly as muse.ts does (coreToolName("") for a missing name) so the two layers cannot diverge on a shell call with no tool_name.
	const name = coreToolName(typeof p.tool_name === "string" ? p.tool_name : "");
	const cwd = typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : undefined;
	return isLikelyShellCall(name, input, cwd) || !isKnownNonShellTool(name);
}

/** Legitimate empty pass-throughs: a PreToolUse for a tool known not to run a shell, and a UserPromptSubmit with no context to add (graph pointer off). Every other null reply is a protocol failure the caller must surface as exit 1 (below), because empty exit-0 output is a pass-through, not an ask. */
function isNonShellPassThrough(payload: unknown): boolean {
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
	const p = payload as Record<string, unknown>;
	if (p.hook_event_name === "UserPromptSubmit") return true;
	if (p.hook_event_name !== "PreToolUse") return false;
	const input = p.tool_input;
	// A non-object tool_input is malformed, never a legitimate non-shell pass-through.
	if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
	const rec = input as Record<string, unknown>;
	return !shouldAsk(p, rec);
}

/**
 * Fail-closed reply for a PreToolUse shell call: ask on the original input, never silently allow. Malformed (non-object) tool_input asks without updatedInput (echoing {} would corrupt it). Returns null for a known non-shell pass-through and for non-PreToolUse/malformed payloads; the caller tells those apart with isNonShellPassThrough and exits 1 for the latter so the muse-pre-tool shell hook's ask fallback fires.
 */
function askOnOriginal(payload: unknown): MuseHookOutput | null {
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
	const p = payload as Record<string, unknown>;
	if (p.hook_event_name !== "PreToolUse") return null;
	const input = p.tool_input;
	const isObj = typeof input === "object" && input !== null && !Array.isArray(input);
	const rec = isObj ? (input as Record<string, unknown>) : {};
	// Malformed (non-object) tool_input fails closed for every tool name: shouldAsk on {} would silently pass a known non-shell name.
	if (!isObj) {
		return {
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "ask" as const,
			},
		};
	}
	if (!shouldAsk(p, rec)) return null;
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			...(isObj ? { updatedInput: rec } : {}),
			permissionDecision: "ask" as const,
		},
	};
}

let payload: unknown;
let raw = "";
try {
	raw = await Bun.stdin.text();
	payload = JSON.parse(raw) as Record<string, unknown>;
	const out = await runMuseHook(payload as Record<string, unknown>);
	if (out !== null) process.stdout.write(JSON.stringify(out));
	else {
		const ask = askOnOriginal(payload);
		if (ask !== null) process.stdout.write(JSON.stringify(ask));
		// Malformed/non-object payloads and non-PreToolUse objects are protocol failures, not pass-throughs: exit 1 so the muse-pre-tool shell hook asks instead of silently allowing on empty stdout. (The muse-prompt hook already swallows a failure as "no context".)
		else if (!isNonShellPassThrough(payload)) process.exit(1);
	}
} catch {
	const out = askOnOriginal(payload);
	if (out !== null) {
		process.stdout.write(JSON.stringify(out));
		process.exit(0);
	}
	// Unparseable/unknown payload (incl. a PreToolUse JSON parse failure): fail loudly
	// so the shell hook's ask fallback fires instead of a silent exit-0 pass-through.
	process.exit(1);
}
process.exit(0);
