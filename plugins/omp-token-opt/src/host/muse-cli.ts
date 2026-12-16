/** Entry for Muse hook processes: reads the hook payload on stdin, prints the reply on stdout. */
import { runMuseHook, type MuseHookOutput } from "./muse.ts";

const SHELL_TOOLS = new Set(["bash", "shell", "sh", "zsh", "exec", "run_command", "terminal"]);
function isShellLike(p: Record<string, unknown>, input: Record<string, unknown>): boolean {
	const name = typeof p.tool_name === "string" ? p.tool_name.toLowerCase() : "";
	if (SHELL_TOOLS.has(name)) return true;
	if ("command" in input || "cmd" in input || "script" in input) return true;
	return typeof p.tool_name !== "string" || p.tool_name.length === 0;
}
/** Fail-closed reply for a PreToolUse shell call: ask on the original input, never silently allow. */
function askOnOriginal(payload: unknown): MuseHookOutput | null {
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
	const p = payload as Record<string, unknown>;
	const input = p.tool_input;
	if (
		p.hook_event_name !== "PreToolUse" ||
		typeof input !== "object" ||
		input === null ||
		Array.isArray(input) ||
		!isShellLike(p, input as Record<string, unknown>)
	)
		return null;
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			updatedInput: input as Record<string, unknown>,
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
