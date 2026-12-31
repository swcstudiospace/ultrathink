import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BoundedSet } from "./bounded-set.ts";
import { capFor, createSessionBudget, parseSessionBudget, type SessionBudget } from "./budget.ts";
import { balanceDirectionalIsolates, DEFAULT_CAP, headTail, shrinkToolText } from "./compress.ts";
import { elideBlobs } from "./elide.ts";
import {
	escapeSequenceEndAt,
	normalizeCheckedOutput,
	trimUnterminatedEscape,
} from "./normalize.ts";
import { estimateTokens } from "./estimate.ts";
import { type Flags, readFlags } from "./flags.ts";
import { SkimArchive, skimSource } from "./skim.ts";
import { runGraphify } from "./graph.ts";
import type {
	Host,
	HostCommandContext,
	SessionStartEvent,
	ToolCall,
	ToolCallEvent,
	ToolOutput,
	UsageInfo,
} from "./host/types.ts";
import { GRAPH_POINTER, pointerFor } from "./pointer.ts";
import { createTrailingRefresh } from "./refresh.ts";
import { createRemoteSink, type RemoteSink } from "./remote-sink.ts";
import { createSharedCache, type SharedCache } from "./shared-cache.ts";
import {
	createLedger,
	defaultTokenOptDir,
	isValidSessionId,
	type Ledger,
	type LedgerDrop,
	type SavingsPoint,
	type TokenSavingsSnapshot,
} from "./ledger.ts";

const RTK_TIMEOUT_MS = 2_000;
const RTK_REFRESH_MIN_MS = 5_000;
const DEDUPE_MIN_CHARS = 200;
const GRAPH_BUDGET_DEFAULT = 2_000;
/** Most recent entries kept per seen-set; older entries are forgotten so a long session cannot grow them without limit. */
const SEEN_MAX_ENTRIES = 4_096;
const SHUTDOWN_TIMEOUT_MS = 3_000;
const SESSION_COSTS_MAX = 64;

/** What a host binding may replace in the core. Every field has a host-free default. */
export interface CoreDeps {
	/** Feature flags. Default: read from the environment when the core is created. */
	flags?: Flags;
	/** True when the host already ships its own rtk rewrite for a call in `cwd`, so the core must not double-rewrite. Default: never. */
	rtkExtensionPresent?: (cwd: string) => boolean;
	/** True when the user (never a project checkout) installed the host's rtk extension, so an rtk-prefixed `bash` command may be its rewrite and goes to the host's own approval flow. Default: never. */
	rtkExtensionInstalled?: () => boolean;
	/** Path of the rtk executable, or null when there is none. Default: `rtk` on PATH. */
	rtkBinary?: () => string | null;
}

/** A tool argument as a string; any other value becomes the empty string. */
function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

interface BudgetState {
	handle: SessionBudget;
	limit: number;
}

const NOTIFY_WARNING_CODE = "TOKEN_OPT_NOTIFY";
const STATUS_WARNING_CODE = "TOKEN_OPT_STATUS";

/** Constructor name only: error messages can carry paths. */
function errorClassName(err: unknown): string {
	if (!(err instanceof Object)) return "unknown";
	return err.constructor.name || "unknown";
}

/** Reports a swallowed failure on Node's warning channel: the operation and error class, never the message. */
function reportFailure(code: string, what: string, error: unknown): void {
	process.emitWarning(`token-opt ${what} failed (${errorClassName(error)})`, { code });
}

function notifySafe(
	ctx: HostCommandContext,
	message: string,
	type: "info" | "warning" | "error",
): void {
	try {
		ctx.notify(message, type);
	} catch (error) {
		reportFailure(NOTIFY_WARNING_CODE, "notify", error);
	}
}

const LEDGER_WARNING_CODE = "TOKEN_OPT_LEDGER";
const FAIL_CLOSED_WARNING_CODE = "TOKEN_OPT_FAIL_CLOSED";
const FAIL_CLOSED_TEXT = "token-opt: tool result omitted (normalization failed)";

/** Surfaces dropped ledger writes through Node's warning channel, as remote-sink does. Carries no paths or content. */
function reportLedgerDrop(drop: LedgerDrop): void {
	switch (drop.kind) {
		case "write-failed":
			process.emitWarning(
				`ledger snapshot write failed (${drop.errorClass}); the snapshot was not saved`,
				{ code: LEDGER_WARNING_CODE },
			);
			return;
		case "overflow":
			process.emitWarning(
				"ledger dropped a pending snapshot write past the pending-session limit",
				{ code: LEDGER_WARNING_CODE },
			);
			return;
		case "flush":
			process.emitWarning(`ledger dropped ${drop.dropped} snapshot write(s) since the last flush`, {
				code: LEDGER_WARNING_CODE,
			});
			return;
	}
}

/** The session id a host offered, or "default" when it offered none the ledger accepts. */
function sessionIdOf(event: SessionStartEvent): string {
	const candidate = event.sessionId;
	return typeof candidate === "string" && isValidSessionId(candidate) ? candidate : "default";
}

function finiteInt(value: unknown, missing: boolean): number | null {
	if (missing || value === undefined || value === null) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
	return value;
}

/** Hosts report timing in milliseconds, possibly with a fraction; anything else is ignored. */
function safeDuration(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	const ms = Math.round(value);
	return Number.isSafeInteger(ms) ? ms : null;
}

function graphDelta(text: string): { baseline: number; current: number; saved: number } | null {
	const match = text.match(/(?:^|\n)graphify-tokens:\s+(\d+)\s+(\d+)\s*(?:\n|$)/);
	if (!match) return null;
	const baseline = Number(match[1]);
	const current = Number(match[2]);
	if (!Number.isSafeInteger(baseline) || !Number.isSafeInteger(current) || baseline < current)
		return null;
	return { baseline, current, saved: baseline - current };
}

function formatStatus(snap: TokenSavingsSnapshot): string {
	const lines = [
		`token-opt ${snap.sessionId}`,
		`baseline ${snap.baselineTokens} current ${snap.currentTokens} saved ${snap.savedTokens}`,
	];
	if (snap.cacheHitPct !== undefined) lines.push(`cache hit ${snap.cacheHitPct}%`);
	if (snap.lastTurnMs !== undefined) lines.push(`last turn ${snap.lastTurnMs}ms`);
	if (snap.lastQueryMs !== undefined) lines.push(`last query ${snap.lastQueryMs}ms`);
	if (snap.rtkSavedTokens !== undefined) lines.push(`rtk saved ${snap.rtkSavedTokens}`);
	if (snap.lastPayloadChars !== undefined) lines.push(`payload ${snap.lastPayloadChars}`);
	if (snap.ttftMs !== undefined) lines.push(`ttft ${snap.ttftMs}ms`);
	const recent = snap.points.slice(-8);
	if (recent.length === 0) {
		lines.push("no points");
	} else {
		for (const point of recent) {
			lines.push(
				`${point.source} at ${point.at} baseline ${point.baseline} current ${point.current} saved ${point.saved}`,
			);
		}
	}
	lines.push(snap.prefixChanged === 1 ? "prefix moved" : "prefix stable");
	lines.push(snap.toolsChanged === 1 ? "tools moved" : "tools stable");
	return lines.join("\n");
}

function graphStatusLine(cwd: string): string {
	try {
		return existsSync(join(cwd, "graphify-out", "graph.json")) ? "graph ready" : "graph missing";
	} catch {
		return "graph missing";
	}
}

function graphReadyFlag(cwd: string | undefined): 0 | 1 {
	const roots: string[] = [];
	if (typeof cwd === "string" && cwd.length > 0) roots.push(cwd);
	const here = process.cwd();
	if (!roots.includes(here)) roots.push(here);
	for (const root of roots) {
		try {
			if (existsSync(join(root, "graphify-out", "graph.json"))) return 1;
		} catch {
			// try the other root
		}
	}
	return 0;
}

function prefixSource(payload: object): string | null {
	if ("system" in payload && payload.system !== undefined) return JSON.stringify(payload.system);
	if ("messages" in payload && Array.isArray(payload.messages) && payload.messages.length > 0) {
		return JSON.stringify(payload.messages[0]);
	}
	return null;
}

function toolNameList(tools: unknown[]): string[] {
	const names: string[] = [];
	for (const tool of tools) {
		if (typeof tool === "string") names.push(tool);
		else if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string")
			names.push(tool.name);
	}
	names.sort();
	return names;
}

/** Unrounded dollars of one message; rounding happens once on the session total. */
function costUsdFrom(usage: UsageInfo): number | null {
	const direct = usage.costUsd;
	const nested = usage.cost && typeof usage.cost === "object" ? usage.cost.total : undefined;
	const dollars = typeof direct === "number" ? direct : nested;
	if (typeof dollars !== "number" || !Number.isFinite(dollars) || dollars < 0) return null;
	return dollars;
}

function callCwd(event: ToolCallEvent): string {
	return typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : process.cwd();
}

async function readStream(
	stream: ReadableStream<Uint8Array> | null | undefined,
	limit: number,
): Promise<{ text: string; truncated: boolean }> {
	if (!stream) return { text: "", truncated: false };
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const step = await reader.read();
			if (step.done) break;
			const value = step.value;
			if (!value || value.byteLength === 0) continue;
			const room = limit - total;
			if (value.byteLength > room) {
				if (room > 0) chunks.push(value.subarray(0, room));
				truncated = true;
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// best-effort
		}
	}
	return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

/**
 * Trusted locations for hook-spawned binaries. Bare PATH lookup is not trusted:
 * an entry planted earlier on PATH (or "." / a payload cwd) would run before approval.
 */
export const TRUSTED_BIN_DIRS = [
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
	"/opt/homebrew/bin",
] as const;

/** Tool names (lower-case) that run a shell command, in any host's spelling. Shared with bindings so the rewrite and the ask fallback cannot drift apart. */
export const SHELL_LIKE_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"shell",
	"sh",
	"zsh",
	"exec",
	"run_command",
	"terminal",
	"run_shell_command",
	"shell_command",
	"execute_command",
	"exec_command",
	"terminal_command",
	"bash_tool",
	"command",
	"run_shell_test",
	"run_shell",
	"shell_script",
	"shell_test",
	"run_script",
	"execute",
	"run",
	"runner",
	"exec_shell",
	"shell_exec",
]);

/** Input fields that carry the shell command, in preference order. */
export const COMMAND_FIELDS = [
	"command",
	"cmd",
	"script",
	"command_line",
	"commandLine",
	"commandline",
	"shell_command",
	"shellCommand",
	"run_command",
	"args",
	"argv",
] as const;

/** Non-shell tools a host may pass through without an ask fallback; anything else unknown fails closed in the Muse binding. */
export const KNOWN_NON_SHELL_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"write",
	"edit",
	"multiedit",
	"notebookedit",
	"notebookread",
	"grep",
	"glob",
	"webfetch",
	"websearch",
	"task",
	"agent",
	"todowrite",
	"todoread",
	"exitplanmode",
	"enterplanmode",
	"skill",
	"askuserquestion",
	"subagent",
	"memory",
	"search",
	"find",
	"ls",
	// This plugin's own registered tools (see the registerTool calls in createTokenOpt): never ask/block them.
	"read_span",
	"graph_query",
	"graph_path",
	"graph_explain",
]);

/** Word tokens of a camelCase/snake_case/kebab name, lower-cased: `runShellTest`/`run_shell_test` -> `[run, shell, test]`. */
function nameTokens(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length > 0);
}

export function isShellLikeTool(name: string | undefined): boolean {
	if (name === undefined || name.trim() === "") return false;
	const tokens = nameTokens(name);
	if (SHELL_LIKE_TOOLS.has(name.toLowerCase()) || SHELL_LIKE_TOOLS.has(tokens.join("_")))
		return true;
	// A tool whose name carries a shell token (`run_shell_test`, `customShell`, `shell_runner`) runs commands whatever its suffix.
	return tokens.some((token) => token === "shell" || token === "bash" || token === "zsh");
}

export function isKnownNonShellTool(name: string | undefined): boolean {
	if (name === undefined || name.length === 0) return false;
	if (KNOWN_NON_SHELL_TOOLS.has(name.toLowerCase())) return true;
	const normalized = name.toLowerCase().replace(/[_-]/g, "");
	for (const known of KNOWN_NON_SHELL_TOOLS) {
		if (known.replace(/[_-]/g, "") === normalized) return true;
	}
	return false;
}

function normalizedFieldName(field: string): string {
	return field.toLowerCase().replace(/[_-]/g, "");
}

const NORMALIZED_COMMAND_FIELDS: ReadonlySet<string> = new Set(
	COMMAND_FIELDS.map(normalizedFieldName),
);

/** Delegation primitives: a command-carrying field on one is a prompt-injection-to-shell vector, never a pass-through. Entries are normalised through the same tokenisation as candidates, so a future multi-separator/camelCase entry cannot dead-match. */
const DELEGATION_TOOLS: ReadonlySet<string> = new Set(
	["skill", "task", "agent", "subagent", "delegate", "delegation"].map((tool) =>
		nameTokens(tool).join(""),
	),
);

export function isDelegationTool(name: string | undefined): boolean {
	if (name === undefined || name.trim() === "") return false;
	const tokens = nameTokens(name);
	if (tokens.length === 0) return false;
	// Exact normalised match, any delegation token component (`spawn_subagent`, `invoke_skill`, `delegate_task`), or a split `sub`+`agent` pair in any spelling (`sub_agent`, `subAgent`, `sub.agent`).
	if (DELEGATION_TOOLS.has(tokens.join(""))) return true;
	if (tokens.some((token) => DELEGATION_TOOLS.has(token))) return true;
	return tokens.some((token, i) => token === "sub" && tokens[i + 1] === "agent");
}

/** True for listed fields, separator/case variants, and unlisted synonyms: tokenised (camelCase split first, so `shellScript`/`run_shell`/`commandToRun` tokenise) so innocent names (`description`, `transcript`, `runId`, `scriptPath`, `shellPath`) are not mistaken for command carriers, while single-token compounds (`shellscript`, `runshell`, `runscript`) still match. Unlisted aliases must be visible to the multi-field guard or the host may execute the unchecked one. */
function isCommandFieldName(field: string, includeBarePayload = false): boolean {
	const n = normalizedFieldName(field);
	if (NORMALIZED_COMMAND_FIELDS.has(n)) return true;
	const tokens = nameTokens(field);
	if (tokens.length === 0) return false;
	if (
		tokens.some(
			(t) =>
				t === "command" ||
				t === "cmd" ||
				t === "cmdline" ||
				t.includes("command") ||
				t.includes("cmdline") ||
				t.startsWith("cmd") ||
				t.endsWith("cmd"),
		)
	)
		return true;
	// Single-token compounds with no separator to tokenise: `shellscript`, `runshell`, `runscript`, `shellcmd`, `execpayload`.
	if (
		tokens.length === 1 &&
		tokens.some(
			(t) =>
				t.includes("shell") ||
				t.startsWith("script") ||
				(t.startsWith("run") && t.endsWith("script")) ||
				(t.startsWith("exec") &&
					(t.includes("payload") ||
						t.includes("body") ||
						t.includes("content") ||
						t.includes("input"))) ||
				t === "argv",
		)
	)
		return true;
	if (tokens.length === 1 && tokens[0] === "arguments") return true;
	// Bare/multi-token payload carriers (`payload`/`text`/`code`/`input`/`body`/`content`, `userPayload`, `inputText`) are prose fields on ordinary tools, so they count as command fields ONLY for the delegation/multi-field guards (includeBarePayload), never for general shell detection: an unknown or known non-shell tool carrying `text`/`content` prose must not flip to likely-shell.
	if (includeBarePayload) {
		if (
			tokens.length === 1 &&
			["payload", "text", "code", "input", "body", "content"].includes(tokens[0] ?? "")
		)
			return true;
		const payloadCarriers = new Set(["payload", "text", "code", "input", "body", "content"]);
		if (
			tokens.some(
				(t, i) =>
					payloadCarriers.has(t) &&
					!["path", "id", "name", "type", "field"].includes(tokens[i + 1] ?? ""),
			)
		)
			return true;
		if (
			tokens.length === 1 &&
			["payload", "body", "content", "input"].some(
				(s) => (tokens[0] ?? "").endsWith(s) && (tokens[0] ?? "").length > s.length,
			)
		)
			return true;
	}
	const carriers = new Set(["shell", "script", "scripts", "exec", "execute", "run"]);
	// Carrier+payload pairs: the sole carrier is non-trailing (`scriptBody`/`scriptContent` -> [script, body/content], `shellPayload`/`shellInput` -> [shell, payload/input], `execPayload` -> [exec, payload], `scriptText` -> [script, text]); the adjacent pair carries the command, unlike scriptPath/scriptId/runId/shellPath, whose following token is path/id and not payload-bearing.
	const payloadTokens = new Set(["body", "content", "payload", "input", "text"]);
	if (tokens.some((t, i) => carriers.has(t) && payloadTokens.has(tokens[i + 1] ?? ""))) return true;
	if (tokens.some((t) => carriers.has(t)) && tokens.length === 1) return true;
	const found = tokens.filter((t) => carriers.has(t));
	// Paired carriers (`shell_script`, `run_shell`, `exec_cmd`, `script_to_run`) or a trailing carrier (`command_to_run`, `to_run`, `execute_script` via script) carry the command; a leading carrier before a path/id token (`scriptPath`, `runId`, `shellPath`) does not.
	if (found.length >= 2) return true;
	return found.length === 1 && carriers.has(tokens[tokens.length - 1] ?? "");
}

/** Every command-carrying field present in `input`, deterministically: exact spellings in preference order, then variants sorted by name (never Object.keys order). */
export function commandFieldsOf(
	input: Record<string, unknown>,
	includeBarePayload = false,
): string[] {
	const fields: string[] = COMMAND_FIELDS.filter((field) => field in input);
	const variants = Object.keys(input)
		.filter((field) => !fields.includes(field) && isCommandFieldName(field, includeBarePayload))
		.sort();
	return [...fields, ...variants];
}

/** The command-carrying field present in `input`, if any: exact spellings first, then separator/case variants (commandLine, shell-command, ...). */
export function commandFieldOf(input: Record<string, unknown>): string | undefined {
	return commandFieldsOf(input)[0];
}

/** This plugin's own install root (`src/core.ts` -> the plugin directory), canonicalised. A write-like tool targeting a file under it is never a pass-through: the Muse hooks spawn `src/host/muse-cli.ts` from here at the next event, so a prompt-injected Write/Edit overwriting it would plant code that runs before the core's approval logic. */
const PLUGIN_ROOT = ((): string => {
	const local = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	try {
		return realpathSync(local);
	} catch {
		return local;
	}
})();

const WRITE_LIKE_TOOLS: ReadonlySet<string> = new Set([
	"write",
	"edit",
	"multiedit",
	"notebookedit",
]);

/** True for `Write`/`Edit`/`MultiEdit`/`NotebookEdit` in any casing/separator spelling (`NotebookEdit`, `notebook_edit`, `multi-edit`), including compound names (`write_file`, `file_edit`, `mcp_write_file`, `writefile`). */
function isWriteLikeTool(name: string): boolean {
	if (name.trim() === "") return false;
	const tokens = nameTokens(name);
	const joined = tokens.join("");
	if (WRITE_LIKE_TOOLS.has(joined) || WRITE_LIKE_TOOLS.has(name.toLowerCase())) return true;
	if (
		tokens.some((t) => t === "write" || t === "edit" || t === "multiedit" || t === "notebookedit")
	)
		return true;
	// Single-token compounds with no separator to tokenise.
	return (
		joined.startsWith("write") ||
		joined.startsWith("multiedit") ||
		joined.startsWith("notebookedit") ||
		joined.endsWith("write") ||
		joined.endsWith("edit")
	);
}

/** Dequoted, escape-resolved form of one shell word or whole path value. */
function dequotedValue(raw: string): string {
	let value = raw.trim();
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	)
		value = value.slice(1, -1);
	return value.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
}

/** True when the whole path `raw` resolves (against `base`, `~`-expanded, canonicalised where the target exists) to PLUGIN_ROOT or a path under it. */
function resolvesUnderPluginRoot(raw: string, base: string): boolean {
	let value = dequotedValue(raw);
	if (value.length === 0) return false;
	const home = homedir();
	// Expand a leading `~`/`~/` (shell/home-relative spelling) so it cannot evade the prefix check.
	if (value === "~") value = home;
	else if (value.startsWith("~/") || value.startsWith("~\\")) value = join(home, value.slice(2));
	const lexical = resolve(base, value);
	const manual = isAbsolute(value) ? value : `${base.replace(/\/+$/, "")}/${value}`;
	let canon = lexical;
	try {
		canon = realpathSync(manual);
	} catch {
		try {
			canon = join(realpathSync(dirname(lexical)), basename(lexical));
		} catch {
			// keep the lexical form
		}
	}
	const rootFold = PLUGIN_ROOT.toLowerCase();
	for (const candidate of [canon, lexical, manual]) {
		const folded = candidate.toLowerCase();
		if (folded === rootFold || folded.startsWith(rootFold + sep)) return true;
	}
	return false;
}

/** Path-like shell words only: containing a separator, `.`/`..`, or a script extension. Bare words (`git`, `status`) resolved against a plugin-root cwd would otherwise falsely appear to target the tree. */
function isPathLikeToken(token: string): boolean {
	return (
		token === "." ||
		token === ".." ||
		token.includes("/") ||
		token.includes("\\") ||
		/\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl)$/i.test(token)
	);
}

/** Words of a shell command: split on whitespace and shell operators (so `>hooks/muse-pre-tool`, `cp a b|tee <path>`, and `$(cat <path>)` yield the path word), dequoted, plus the value after any `=` (`--output=<path>`, `DEST=<path>`). */
function shellTokens(command: string): string[] {
	const tokens: string[] = [];
	for (const word of command.split(/[\s|&;<>()`]+/)) {
		if (word.length === 0) continue;
		const token = dequotedValue(word).replace(/[,;]+$/, "");
		if (token.length === 0 || token.includes("://")) continue;
		tokens.push(token);
		const eq = token.indexOf("=");
		if (eq >= 0 && eq + 1 < token.length) tokens.push(token.slice(eq + 1));
	}
	return tokens;
}

/** Command segments of a shell command, each as its words: split on unquoted `;`, `&`, `|`, newlines, parentheses and backticks (a `$(`/backtick substitution inside double quotes starts its own segment), words split on unquoted whitespace and redirections, quotes and backslash escapes removed. A quoted separator (`bash "a;b.sh"`, `echo 'x && y'`) stays inside its word. */
function commandSegments(command: string): string[][] {
	const segments: string[][] = [];
	const stack: string[] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	const endWord = (): void => {
		if (inWord) words.push(word);
		word = "";
		inWord = false;
	};
	const endSegment = (): void => {
		endWord();
		if (words.length > 0) segments.push(words);
		words = [];
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		const next = command[i + 1] ?? "";
		const top = stack[stack.length - 1];
		if (top === "'") {
			if (ch === "'") stack.pop();
			else word += ch;
			continue;
		}
		if (ch === "\\" && next !== "") {
			// Inside double quotes a backslash escapes only `$`, backtick, `"`, `\` and newline.
			if (top === '"' && !'$`"\\\n'.includes(next)) word += ch;
			else {
				if (next !== "\n") word += next;
				i++;
			}
			inWord = true;
			continue;
		}
		if (top === '"') {
			if (ch === '"') stack.pop();
			else if (ch === "$" && next === "(") {
				stack.push("(");
				endSegment();
				i++;
			} else if (ch === "`") {
				stack.push("`");
				endSegment();
			} else word += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			stack.push(ch);
			inWord = true;
		} else if (ch === "(" || (ch === "$" && next === "(")) {
			if (ch === "$") i++;
			stack.push("(");
			endSegment();
		} else if (ch === ")") {
			if (top === "(") stack.pop();
			endSegment();
		} else if (ch === "`") {
			if (top === "`") stack.pop();
			else stack.push("`");
			endSegment();
		} else if (/[;&|\n]/.test(ch)) endSegment();
		else if (/[\s<>]/.test(ch)) endWord();
		else {
			word += ch;
			inWord = true;
		}
	}
	endSegment();
	return segments;
}

/** String values of a field: the string itself, or each string element of an argv-style array. */
function stringValues(raw: unknown): string[] {
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((value): value is string => typeof value === "string");
	return [];
}

/**
 * True when this call would write this plugin's own source tree, in either of the two dangerous shapes:
 * (1) a write-like tool (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`, any spelling) whose path-valued field resolves under PLUGIN_ROOT - read-only and other known non-shell tools (Read/Grep, this plugin's own read_span/graph tools) carrying such a path are never flagged, honouring the write-like-only contract; and
 * (2) a shell-like, unknown, or delegation tool whose command field merely mentions the tree (`cp payload <root>/src/host/muse-cli.ts`, `echo ... > hooks/muse-pre-tool`, `sed -i ... <path>`, `bash ./setup.sh` run from the plugin root): any path-like word of the command resolving under PLUGIN_ROOT against `cwd` flags it, as does a whole command value that is itself such a path. Free-text fields (content/text/payload prose) are never scanned.
 * `cwd` resolves relative targets; absent/empty, the process cwd is used.
 * Running a script is flagged when its path (or any other path word of the command) resolves under the tree, or when the body of the script file a command segment runs, read at call time, names the tree (see mentionsPluginTree; relative words resolved against both the run's cwd and the script's own directory) or this plugin's directory name, or runs a script (a word with a script extension, followed up to MAX_SCRIPT_DEPTH) whose body does; a script elsewhere whose body does not passes, because blocking every script run fails every one on a host that cannot ask (omp). Words after a `cd`/`pushd` in the command are also resolved against that directory (`cd hooks && bash setup.sh`). Segments split only on unquoted separators (`bash "a;b.sh"` runs one script), and a wrapper (`env`, `timeout 5`, `sudo -u u`, `nohup`, `xargs`, ...) is seen through to the script it runs. A command whose scripts need more than MAX_SCRIPT_LOOKUPS file lookups or MAX_SCRIPT_TOTAL_BYTES of bodies fails closed. Residual risk, owner-accepted 2026-12-19 (SPE-52309): a script outside the tree can still modify `hooks/` or `src/` when its body builds a tree path at run time without naming this plugin's directory, runs another script through a word without a script extension, or is changed between this check and its execution.
 */
export function targetsPluginSource(
	name: string | undefined,
	input: Record<string, unknown>,
	cwd?: string,
): boolean {
	if (name === undefined || name.trim() === "") return false;
	const base = cwd && cwd.length > 0 ? cwd : process.cwd();
	// Path-field spellings are matched normalised (separators/case removed, plus any `path` token), so `target_path`/`output_path`/`file-path`/`destPath` cannot evade the exact-spelling list.
	const PATH_FIELDS_NORMALIZED: ReadonlySet<string> = new Set([
		"filepath",
		"path",
		"notebookpath",
		"filename",
		"target",
		"targetpath",
		"outputpath",
		"pathtofile",
		"contentpath",
		"file",
		"filename",
		"uri",
		"destination",
		"destinationpath",
		"dest",
		"destpath",
		"outputfile",
		"targetfile",
		"fileuri",
		"outfile",
		"infile",
		"sourcepath",
		"newpath",
	]);
	const isPathField = (field: string): boolean =>
		PATH_FIELDS_NORMALIZED.has(normalizedFieldName(field)) || nameTokens(field).includes("path");
	// Interpreter/direct execution of a script file: its body is not in this command, so the files it names are read below and checked for the tree.
	const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|pyc|js|mjs|cjs|ts|tsx|rb|pl|php|lua)$/i;
	const INTERPRETERS: ReadonlySet<string> = new Set([
		"python",
		"python3",
		"bash",
		"sh",
		"zsh",
		"fish",
		"node",
		"bun",
		"deno",
		"ruby",
		"perl",
		"php",
		"lua",
		"source",
	]);
	const isScriptWord = (token: string): boolean =>
		!token.startsWith("-") && (SCRIPT_EXT.test(token) || isPathLikeToken(token));
	// Commands that run the word after them (after their own flags and arguments): `env bash x.sh`, `timeout 5 ./x.sh`, `sudo -u u bash x.sh`.
	const WRAPPERS: ReadonlySet<string> = new Set([
		"sudo",
		"doas",
		"env",
		"time",
		"nice",
		"nohup",
		"exec",
		"timeout",
		"xargs",
		"command",
		"builtin",
		"stdbuf",
		"setsid",
		"ionice",
		"chrt",
		"taskset",
		"unbuffer",
	]);
	const baseOf = (token: string): string => token.toLowerCase().split("/").pop() ?? "";
	const runsScript = (token: string): boolean => {
		const folded = token.toLowerCase();
		return (
			SCRIPT_EXT.test(folded) ||
			folded.startsWith("./") ||
			folded.startsWith("../") ||
			folded === "." ||
			INTERPRETERS.has(baseOf(folded))
		);
	};
	// The script words a command segment runs: a directly executed script, or the words after an interpreter. Only these are read below, so a script named elsewhere in the command does not decide this run.
	const scriptWordsOf = (toks: string[]): string[] => {
		let i = 0;
		while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(toks[i] ?? "")) i++;
		// After a wrapper, its flags, assignments and arguments (`-u user`, `5`, `-n 10`) are skipped to the first word that runs a script.
		if (WRAPPERS.has(baseOf(toks[i] ?? ""))) {
			i++;
			while (i < toks.length && !runsScript(toks[i] ?? "")) i++;
		}
		const word = toks[i] ?? "";
		const first = word.toLowerCase();
		if (SCRIPT_EXT.test(first) || first.startsWith("./") || first.startsWith("../")) return [word];
		// Every remaining word counts, not just the first non-flag one: value-taking flags (`bun --cwd dir run /tmp/x.ts`) and runner subcommands (`bun run`, `deno run`) put the script after other words.
		if (first === "." || INTERPRETERS.has(baseOf(first)))
			return toks.slice(i + 1).filter(isScriptWord);
		return [];
	};
	// Bodies larger than this, or nested deeper than MAX_SCRIPT_DEPTH, are not scanned and fail closed; so does a command whose scripts need more than MAX_SCRIPT_LOOKUPS file lookups or MAX_SCRIPT_TOTAL_BYTES of bodies, bounding the synchronous work on every call.
	const MAX_SCRIPT_BYTES = 1 << 20;
	const MAX_SCRIPT_DEPTH = 4;
	const MAX_SCRIPT_LOOKUPS = 64;
	const MAX_SCRIPT_TOTAL_BYTES = 4 << 20;
	const budget = { lookups: MAX_SCRIPT_LOOKUPS, bytes: MAX_SCRIPT_TOTAL_BYTES };
	// Content naming this tree: the literal plugin root, a plugin-internal relative path, or a shell token resolving under it from `base`.
	const SENSITIVE = [
		"hooks/muse-pre-tool",
		"hooks/muse-prompt",
		"src/host/muse-cli",
		"src/host/muse",
		"src/core.ts",
		".muse-plugin/plugin.json",
	];
	const rootFold = PLUGIN_ROOT.toLowerCase();
	const rootNameFold = basename(PLUGIN_ROOT).toLowerCase();
	const mentionsPluginTree = (value: string, from: string = base): boolean => {
		const folded = value.toLowerCase();
		if (folded.includes(rootFold) || SENSITIVE.some((s) => folded.includes(s))) return true;
		for (const token of shellTokens(value)) {
			if (isPathLikeToken(token) && resolvesUnderPluginRoot(token, from)) return true;
		}
		return false;
	};
	// True when `token` names a regular file whose body names the tree (or is too large or deep to scan). Missing files, directories, and unreadable files run nothing this check could read.
	// Relative words in a body are resolved against both the run's cwd and the script's own directory, since a script may `cd "$(dirname "$0")"` first. A body naming this plugin's directory may build a tree path at run time, so it is flagged too. Scripts a body runs (words with a script extension) are read the same way.
	const scriptBodyMentionsTree = (
		token: string,
		from: string,
		runCwd: string = from,
		depth = 0,
		seen: Set<string> = new Set(),
	): boolean => {
		try {
			const file = resolve(from, dequotedValue(token));
			if (seen.has(file)) return false;
			seen.add(file);
			if (budget.lookups-- <= 0) return true;
			const info = statSync(file);
			if (!info.isFile()) return false;
			if (info.size > MAX_SCRIPT_BYTES || depth > MAX_SCRIPT_DEPTH || info.size > budget.bytes)
				return true;
			budget.bytes -= info.size;
			const body = readFileSync(file, "utf8");
			const own = dirname(file);
			if (
				body.toLowerCase().includes(rootNameFold) ||
				mentionsPluginTree(body, runCwd) ||
				mentionsPluginTree(body, own)
			)
				return true;
			const nested = new Set(shellTokens(body).filter((t) => SCRIPT_EXT.test(t)));
			return [...nested].some((t) =>
				[runCwd, own].some((b) => scriptBodyMentionsTree(t, b, runCwd, depth + 1, seen)),
			);
		} catch {
			return false;
		}
	};
	if (isWriteLikeTool(name)) {
		for (const field of Object.keys(input)) {
			if (!isPathField(field)) continue;
			for (const value of stringValues(input[field])) {
				if (value.length > 0 && resolvesUnderPluginRoot(value, base)) return true;
			}
		}
		// Scan the written content too: a payload naming this tree literally (see mentionsPluginTree) is refused here, at write time; a script body written another way is scanned when it is run (see scriptBodyMentionsTree).
		for (const field of Object.keys(input)) {
			if (isPathField(field)) continue;
			for (const value of stringValues(input[field])) {
				if (value.length > 0 && mentionsPluginTree(value)) return true;
			}
		}
	}
	// Command carriers count only where the host may execute them: a shell-like or unknown tool, or a delegation primitive. A known non-shell tool's command/prose fields are not executed by this plugin and pass through untouched.
	if (isShellLikeTool(name) || isDelegationTool(name) || !isKnownNonShellTool(name)) {
		for (const field of commandFieldsOf(input)) {
			for (const text of stringValues(input[field])) {
				if (text.trim().length === 0) continue;
				const whole = dequotedValue(text);
				if (
					!whole.includes("://") &&
					!/\s/.test(whole) &&
					isPathLikeToken(whole) &&
					resolvesUnderPluginRoot(whole, base)
				)
					return true;
				const toks = shellTokens(text);
				// Directories the command may run in: the cwd plus every `cd`/`pushd` target, each resolved against the one before it, so `cd hooks && bash setup.sh` resolves `setup.sh` in the directory it runs in.
				const bases = [base];
				for (let i = 0; i < toks.length; i++) {
					if (toks[i] !== "cd" && toks[i] !== "pushd") continue;
					let j = i + 1;
					while (j < toks.length && (toks[j] ?? "").startsWith("-")) j++;
					const target = toks[j];
					if (target === undefined) continue;
					const expanded =
						target === "~"
							? homedir()
							: target.startsWith("~/")
								? join(homedir(), target.slice(2))
								: target;
					bases.push(resolve(bases[bases.length - 1] ?? base, expanded));
				}
				for (const token of toks) {
					if (isPathLikeToken(token) && bases.some((b) => resolvesUnderPluginRoot(token, b)))
						return true;
				}
				// A script run outside the tree is flagged when the body of the script file a segment runs names the tree, whoever wrote that body and whenever; each command segment is checked, so a run after `cd dir &&` or `;` counts.
				const runs = commandSegments(text).flatMap(scriptWordsOf);
				if (runs.some((t) => bases.some((b) => scriptBodyMentionsTree(t, b)))) return true;
			}
		}
	}
	return false;
}

/** True when a call looks shell-executing regardless of its tool's name: a shell-like or missing name, or any command-carrying field. Fail-closed exceptions to the known-non-shell pass-through: more than one command-carrying field (an unchecked alias may be what the host executes), any command-carrying field on a delegation primitive (Skill/Task/Agent), and a write-like tool targeting this plugin's own source (see targetsPluginSource). */
export function isLikelyShellCall(
	name: string | undefined,
	input: Record<string, unknown>,
	cwd?: string,
): boolean {
	if (name === undefined || name.trim() === "") return true;
	if (targetsPluginSource(name, input, cwd)) return true;
	const fields = commandFieldsOf(input, true);
	if (fields.length > 1) return true;
	if (isDelegationTool(name) && fields.length > 0) return true;
	if (isKnownNonShellTool(name)) return false;
	// A sole bare payload/code/input/body/content field on an unknown (or shell-like) tool may be what the host executes: count it here too, not only for the >1/delegation guards, so a cannot-ask host fails closed instead of executing the original.
	return isShellLikeTool(name) || fields.length > 0;
}

/** The field to rewrite for a call: its command field, or `command` for a likely shell call that has not named one yet. Known non-shell tools have no shell field to rewrite. */
export function shellCommandField(
	toolName: string | undefined,
	input: Record<string, unknown>,
	cwd?: string,
): string | undefined {
	if (isKnownNonShellTool(toolName)) return undefined;
	const direct = commandFieldOf(input);
	if (direct) return direct;
	// Sole bare payload carrier on an unknown/shell-like tool (see isLikelyShellCall): name the actual field instead of an inferred `command` that is absent.
	const bare = commandFieldsOf(input, true)[0];
	if (bare && isLikelyShellCall(toolName, input, cwd)) return bare;
	return isLikelyShellCall(toolName, input, cwd) ? "command" : undefined;
}

function trustedPathEnv(): string {
	return TRUSTED_BIN_DIRS.join(":");
}

/** True only for a regular executable file (not a directory/FIFO/symlink-to-dir, not merely existing). */
function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Home directory from the passwd entry (`userInfo()`, i.e. getpwuid), never the inherited env: on POSIX `homedir()` returns $HOME when set, so an attacker-controlled HOME would flow through it into the pre-approval spawn env. Empty when the passwd entry is unavailable, so no HOME is passed rather than a tainted one. */
function passwdHomeDir(): string {
	try {
		const home = userInfo().homedir;
		return typeof home === "string" && isAbsolute(home) ? home : "";
	} catch {
		return "";
	}
}

/** Sanitised env for pre-approval spawns: trusted PATH only, no loader/interpreter injection vars, no cwd-derived config. HOME comes from the passwd entry (see passwdHomeDir), never the inherited env: an attacker-set HOME must not redirect config lookup, but rtk still finds its real config. */
function sanitizedEnv(): Record<string, string> {
	const env: Record<string, string> = { PATH: trustedPathEnv() };
	const home = passwdHomeDir();
	if (home.length > 0) env.HOME = home;
	for (const key of ["LANG", "LC_ALL", "TZ", "TERM", "USER"]) {
		const value = process.env[key];
		if (typeof value !== "string" || value.length === 0) continue;
		env[key] = value;
	}
	return env;
}

/** Canonical (realpath) form of `path` when it resolves into a trusted location; a lexical dirname check accepts traversal/symlink escapes to workspace binaries. Homebrew `bin` entries are symlinks into `<prefix>/Cellar/<pkg>/<version>/bin/`, so a Cellar bin reached from a trusted-dir entry is trusted too - never on the Cellar-shaped canonical path alone, whose prefixes (`/Cellar`, a user-writable Homebrew prefix) are attacker-creatable. */

/** The canonical target must not be group/world-writable, must be owned by root or the current user, and no ancestor up to the trusted/Cellar root may be group/world-writable or owned by anyone else. Root-or-current-user (never a third party) is what makes a standard Homebrew install reachable: `/opt/homebrew`, its `bin`, and Cellar bun/rtk files are owned by the installing user by design, so root-only ownership would reject every normal macOS Homebrew install and silently disable the rewrite. A prompt-injected same-user overwrite is instead closed by targetsPluginSource (write-like tools aimed at this plugin's own source ask) plus the hooks' source-tree ownership/mode check. */
function hasTrustedOwnershipAndMode(real: string): boolean {
	try {
		// Root-owned only for pre-approval spawn binaries: a user-owned Homebrew prefix is writable by the current user by design, so location+current-user ownership would let a planted rtk/bun run before approval. No hash is pinned for user-owned binaries; they are simply not trusted for the pre-approval spawn (fail closed: no rewrite).
		const owns = (owner: number): boolean => owner === 0;
		const file = statSync(real);
		if ((file.mode & 0o022) !== 0 || !owns(file.uid)) return false;
		let dir = dirname(real);
		for (;;) {
			const st = statSync(dir);
			if ((st.mode & 0o022) !== 0 || !owns(st.uid)) return false;
			if (
				basename(dir) === "Cellar" ||
				TRUSTED_BIN_DIRS.includes(dir as (typeof TRUSTED_BIN_DIRS)[number])
			)
				break;
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return true;
	} catch {
		return false;
	}
}

function canonicalInTrustedDir(path: string): string | null {
	if (!isAbsolute(path)) return null;
	let real: string;
	try {
		real = realpathSync(path);
	} catch {
		return null;
	}
	if (!isExecutableFile(real)) return null;
	if (!hasTrustedOwnershipAndMode(real)) return null;
	const dirs = TRUSTED_BIN_DIRS.map((dir) => canonicalPath(dir));
	// A trusted-dir entry under a different name (e.g. TOKEN_OPT_RTK=/usr/local/bin/git) is that other program, not rtk: the canonical basename must match the requested name here too, not only on the Cellar branch below.
	if (dirs.includes(dirname(real))) return basename(real) === basename(path) ? real : null;
	if (basename(real) !== basename(path)) return null;
	const inCellarBin = basename(dirname(real)) === "bin" && real.split(sep).includes("Cellar");
	if (!inCellarBin) return null;
	// A direct entry in a trusted dir symlinking into a Cellar bin: trust anchors on BOTH the exact trusted entry AND a Cellar root under a trusted prefix. A Cellar-shaped path under a user-writable prefix (e.g. /tmp/.../Cellar/...) is attacker-creatable and never trusted on shape alone.
	const cellarRoots = TRUSTED_BIN_DIRS.map((dir) => join(dirname(dir), "Cellar"));
	if (!cellarRoots.some((root) => real.startsWith(root + sep))) return null;
	return dirs.includes(dirname(resolve(path))) ? real : null;
}

/** Absolute rtk from a trusted dir or TOKEN_OPT_RTK inside a trusted dir (canonical dirname membership, symlinks resolved); never a relative PATH entry, user-writable home bin, or the process cwd. */
export function defaultRtkBinary(): string | null {
	const override = process.env.TOKEN_OPT_RTK || "";
	// Only a binary actually named `rtk` may be nominated by env: session env must not point the pre-approval spawn at a different trusted-dir program under the rtk argv.
	if (override.length > 0 && basename(override) === "rtk") {
		// Return the already-canonicalized override directly: re-running canonicalInTrustedDir on its real (Cellar) path would fail the trusted-dir dirname check and discard a valid override.
		const canonicalOverride = canonicalInTrustedDir(override);
		if (canonicalOverride && basename(canonicalOverride) === "rtk") return canonicalOverride;
	}
	const candidates: string[] = [];
	for (const dir of TRUSTED_BIN_DIRS) candidates.push(`${dir}/rtk`);
	// No PATH or $HOME/.local|bun|cargo fallback: those are user-writable and must not be spawned pre-approval.
	for (const candidate of candidates) {
		const canonical = canonicalInTrustedDir(candidate);
		if (canonical) return canonical;
	}
	return null;
}

interface RtkRun {
	text: string;
	exitCode: number;
	/** Output was clipped, timed out, or the spawn failed: no trustworthy exit code or text. */
	failed: boolean;
}

async function runRtkRaw(argv: string[]): Promise<RtkRun> {
	const killer = new AbortController();
	const timer = setTimeout(() => killer.abort(), RTK_TIMEOUT_MS);
	try {
		const proc = Bun.spawn(argv, {
			// Never the payload cwd or the process cwd (a hook's process cwd is the workspace): a planted rtk config there must not be read pre-approval. Spawn from a neutral directory instead; the caller's cwd is deliberately ignored.
			cwd: "/",
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			signal: killer.signal,
			env: sanitizedEnv(),
		});
		const { text: stdout, truncated } = await readStream(proc.stdout, 65_536);
		const exitCode = await proc.exited;
		return { text: stdout, exitCode, failed: truncated || killer.signal.aborted };
	} catch {
		return { text: "", exitCode: -1, failed: true };
	} finally {
		clearTimeout(timer);
	}
}

async function runRtk(
	argv: string[],
	okExitCodes: readonly number[] = [0],
): Promise<{ text: string; exitCode: number } | null> {
	const run = await runRtkRaw(argv);
	// A clipped output is incomplete: a clipped rewrite is a different command, and clipped JSON cannot parse.
	if (run.failed || !okExitCodes.includes(run.exitCode)) return null;
	return { text: run.text, exitCode: run.exitCode };
}

/** True when `next` starts a shell expansion (`$VAR`, `${...}`, `$(...)`, `$'...'`, `$"..."`, positional/special params) - any expansion outside single quotes can alter the command's semantics, so a breakout check that allows it does not prove the rewrite equals the original. */
function isExpansionStart(next: string | undefined): boolean {
	return next !== undefined && /[_A-Za-z0-9{(*@#?$!'"-]/.test(next);
}

/** True when a rewrite tries to break out of its single `rtk ...` command (quote-aware for `;|&<>`; any expansion anywhere outside single quotes). Also rejects the other unquoted expansions that silently change a command's meaning: word-initial `#` comments, word-initial (or post-`=`/`:`) `~`, unquoted globs (`*`, `?`, `[...]`), unquoted brace expansion (`{a,b}`, `{1..3}`, expanded before rtk runs, unlike inside quotes), and an assignment-like first token after `rtk `. */
/** Shell quote-removal for the word starting at `start` (single/double quotes and backslash escapes), plus the index just past it. Stops at unquoted space/tab. */
function dequotedWord(line: string, start: number): { word: string; next: number } {
	let word = "";
	let single = false;
	let double = false;
	for (let i = start; i < line.length; i++) {
		const ch = line[i] ?? "";
		if (single) {
			if (ch === "'") single = false;
			else word += ch;
			continue;
		}
		if (double) {
			if (ch === "\\" && ["$", "`", '"', "\\", "\n"].includes(line[i + 1] ?? "")) {
				word += line[i + 1] ?? "";
				i++;
				continue;
			}
			if (ch === '"') double = false;
			else word += ch;
			continue;
		}
		if (ch === " " || ch === "\t") return { word, next: i };
		if (ch === "'") {
			single = true;
			continue;
		}
		if (ch === '"') {
			double = true;
			continue;
		}
		if (ch === "\\") {
			word += line[i + 1] ?? "";
			i++;
			continue;
		}
		word += ch;
	}
	return { word, next: line.length };
}

/** True when the first shell word, after quote removal, is `rtk` (tab separator and quoted/escaped argv0 spellings included). */
function isRtkCommand(command: string): boolean {
	let i = 0;
	while (command[i] === " " || command[i] === "\t" || command[i] === "\n" || command[i] === "\r")
		i++;
	return dequotedWord(command, i).word === "rtk";
}

/** True when the first argument word after `rtk` (skipping a literal `--`) is, after quote removal, an env assignment (`FOO=bar`, `'FOO=bar'`, `FOO\+?=bar`, digit-prefixed names). */
function hasSmuggledAssignment(line: string): boolean {
	const m = /^[ \t]*rtk[ \t]+/.exec(line);
	if (!m) return false;
	let { word, next } = dequotedWord(line, m[0].length);
	if (word === "--") {
		let i = next;
		while (line[i] === " " || line[i] === "\t") i++;
		if (i >= line.length) return false;
		word = dequotedWord(line, i).word;
	}
	if (word.startsWith("-")) return false;
	const eq = word.indexOf("=");
	if (eq <= 0) return false;
	let name = word.slice(0, eq);
	if (name.endsWith("+")) name = name.slice(0, -1);
	return /^[A-Za-z0-9_]+$/.test(name);
}

export function hasShellBreakout(line: string): boolean {
	// `rtk FOO=bar ...` (including quoted/escaped spellings the shell dequotes to that argv): an env assignment smuggled as rtk's first argument can alter the proxied command's environment.
	if (hasSmuggledAssignment(line)) return true;
	let single = false;
	let double = false;
	let wordStart = true;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i] ?? "";
		const code = line.charCodeAt(i);
		// Tab is a word separator like space (shell treats it as whitespace): reset wordStart so a following `#`/`~`/glob is still detected, instead of evading the checks.
		if (!single && !double && ch === "\t") {
			wordStart = true;
			continue;
		}
		if (code < 0x20 || code === 0x7f) return true;
		if (single) {
			if (ch === "'") {
				single = false;
				wordStart = false;
			}
			continue;
		}
		if (double) {
			// Inside "..." backslash escapes only $ ` " \ newline; other \x leaves x active (e.g. \" stays inside, \\ then " closes).
			if (ch === "\\" && ["$", "`", '"', "\\", "\n"].includes(line[i + 1] ?? "")) {
				i++;
				wordStart = false;
				continue;
			}
			if (ch === '"') {
				double = false;
				wordStart = false;
				continue;
			}
			if (ch === "`") return true;
			if (ch === "$" && isExpansionStart(line[i + 1])) return true;
			continue;
		}
		if (ch === "\\") {
			const escaped = line[i + 1] ?? "";
			// A trailing backslash is a dangling escape, not a verified literal.
			if (escaped.length === 0) return true;
			if (escaped.charCodeAt(0) < 0x20) return true;
			i++;
			wordStart = false;
			continue;
		}
		if (ch === "$" && isExpansionStart(line[i + 1])) return true;
		if (ch === "'") {
			single = true;
			wordStart = false;
			continue;
		}
		if (ch === '"') {
			double = true;
			wordStart = false;
			continue;
		}
		if (ch === "`") return true;
		if (ch === "$" && (line[i + 1] === "(" || line[i + 1] === "{")) return true;
		// Unquoted `{` starts brace expansion ({a,b}, {1..3}) before rtk runs, changing argv; quoted/escaped braces never reach here.
		if (ch === "{") return true;
		if (ch === "(" || ch === ")") return true;
		if (ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">") return true;
		if (ch === " ") {
			wordStart = true;
			continue;
		}
		// `#` opens a comment only at a word's start; elsewhere (and quoted) it is content.
		if (ch === "#" && wordStart) return true;
		// `~` expands at a word's start and after `=`/`:` in assignment-like words; elsewhere it is content.
		if (ch === "~" && (wordStart || line[i - 1] === "=" || line[i - 1] === ":")) return true;
		if (ch === "*" || ch === "?") return true;
		if (ch === "[") {
			// Fail closed: a `]` anywhere later in the same word (even after a quoted segment, which the shell joins into one glob word) makes it a glob; a bare `[` word (the `test` command) has no `]` before whitespace.
			for (let j = i + 1; j < line.length; j++) {
				const next = line[j] ?? "";
				if (next === "]") return true;
				if (next === " " || next === "\t" || next === ";" || next === "|" || next === "&") break;
			}
		}
		wordStart = false;
	}
	return single || double;
}

function parseRtkTotalSaved(text: string): number | null {
	try {
		const parsed = JSON.parse(text) as { summary?: { total_saved?: unknown } };
		const value = parsed.summary?.total_saved;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
		return value;
	} catch {
		return null;
	}
}

function isEmptyToolResult(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "" || trimmed === "No matches found" || trimmed === "No matches found.")
		return true;
	const lines = trimmed
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^#{1,6}(\s|$)/.test(line));
	return lines.length === 1 && lines[0] === "No matches found";
}

/** Prefix of `text` within `limit` code units, cut at a grapheme-safe point: no lone surrogate, dangling ZWJ, half flag pair, or base whose combining/selector/modifier continuation was cut off. */
function graphemeSafeSlice(text: string, limit: number): string {
	if (text.length <= limit) return text;
	if (limit <= 0) return "";
	// Index-based (F-4): advance `end` and slice once at the end, instead of re-slicing the
	// retained prefix per dropped code point (O(n^2) on a long combining-mark run at the cut).
	let end = limit;
	// Decodes the last code point before `end` in `text` (a lone surrogate decodes as itself, never as half a pair).
	const decodeLast = (e: number): { cp: number; start: number } | null => {
		if (e <= 0) return null;
		const last = text.charCodeAt(e - 1);
		if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
			const hi = text.charCodeAt(e - 2);
			if (hi >= 0xd800 && hi <= 0xdbff)
				return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
		}
		return { cp: last, start: e - 1 };
	};
	const dropLast = (): void => {
		const d = decodeLast(end);
		if (d) end = d.start;
	};
	if (end > 0) {
		const last = text.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	}
	const isExtend = (cp: number): boolean =>
		cp === 0x200d ||
		cp === 0x20e3 ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
		/\p{M}|\p{Cf}/u.test(String.fromCodePoint(cp));
	// Isolate depth at each boundary up to the cut (F-4): reserve room for the PDIs balance will
	// append, so balancing never trims this grapheme-cleaned head - its trim could drop one RI
	// of a pair (or re-append PDIs past the parity boundary) after parity was settled here.
	const depthAt: number[] = new Array<number>(limit + 3).fill(0);
	{
		let depth = 0;
		for (let i = 0; i < limit && i < text.length; ) {
			const cp = text.codePointAt(i) ?? 0;
			const len = cp > 0xffff ? 2 : 1;
			if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) depth += 1;
			else if (cp === 0x2069 && depth > 0) depth -= 1;
			i += len;
			if (i < depthAt.length) depthAt[i] = depth;
		}
	}
	while (end > 0) {
		if (decodeLast(end)?.cp === 0x200d) {
			// Continue, not break (F-4): dropping the ZWJ can expose a lone RI.
			dropLast();
			continue;
		}
		// Count only the contiguous RI run at the very end, by code point, excluding any RI joined
		// to the run by ZWJ (those are not flag pairs and must not affect parity).
		let trailingRi = 0;
		for (let e = end; e > 0; ) {
			const d = decodeLast(e);
			if (!d || d.cp < 0x1f1e6 || d.cp > 0x1f1ff) break;
			if (decodeLast(d.start)?.cp === 0x200d) break;
			trailingRi += 1;
			e = d.start;
		}
		if (trailingRi % 2 === 1) {
			dropLast();
			// Mirror headTail: dropping the odd RI can expose a ZWJ-joined RI, which drops too.
			const exposed = decodeLast(end);
			if (
				exposed &&
				exposed.cp >= 0x1f1e6 &&
				exposed.cp <= 0x1f1ff &&
				decodeLast(exposed.start)?.cp === 0x200d
			)
				end = exposed.start;
			continue;
		}
		const nextCp = text.codePointAt(end);
		// A following ZWJ alone does not orphan the base (the ZWJ is simply cut away); any other
		// extend continuation (combining mark, selector, modifier) orphans it, so drop the base.
		if (nextCp !== undefined && nextCp !== 0x200d && isExtend(nextCp)) {
			dropLast();
			continue;
		}
		if (end + (depthAt[end] ?? 0) > limit) {
			dropLast();
			continue;
		}
		break;
	}
	return balanceDirectionalIsolates(text.slice(0, end), limit);
}

function l2Key(tenant: string, key: string): string {
	const digest = createHash("sha256").update(tenant).update("\0").update(key).digest("hex");
	return `tokopt:v1:${digest}`;
}

/** Wires token-opt onto `host`. Every behaviour the host cannot support (see `host.capabilities`) is skipped. */
export function createTokenOpt(host: Host, deps: CoreDeps = {}): void {
	host.setLabel?.("Token opt");
	const flags = deps.flags ?? readFlags();
	const rtkExtensionPresent = deps.rtkExtensionPresent ?? (() => false);
	const rtkExtensionInstalled = deps.rtkExtensionInstalled ?? (() => false);
	const rtkBinary = deps.rtkBinary ?? defaultRtkBinary;
	const caps = host.capabilities;

	async function rewriteWithRtk(
		command: string,
		cwd: string,
		bashCommand: boolean,
	): Promise<
		{ command: string; requiresApproval: boolean } | { failed: true; dangerous?: boolean } | null
	> {
		// Already-rtk-prefixed calls fail closed (ask/block on the original), never pass through under an `rtk *` allow rule.
		// Exception: with the user's rtk extension installed, one plain `rtk ...` bash command is what that extension produces, so the host's own approval flow decides it.
		if (isRtkCommand(command)) {
			const fromExtension =
				bashCommand &&
				command.startsWith("rtk ") &&
				!hasShellBreakout(command) &&
				rtkExtensionInstalled();
			return { failed: true, dangerous: !fromExtension };
		}
		// Suppressed/missing rewrites are not dangerous: a host that cannot ask gets no reply and its own approval flow sees the original (never blocked merely because rtk is absent/broken).
		if (rtkExtensionPresent(cwd)) return { failed: true };
		const bin = rtkBinary();
		if (!bin) return { failed: true };
		const result = await runRtkRaw([bin, "rewrite", command]);
		if (result.failed) return { failed: true };
		// Exit 3 is rtk's no-rewrite signal: never accept its stdout as a rewrite (it may be the original or diagnostics); only exit 0 produces a trusted rewrite line.
		if (result.exitCode !== 0) return { failed: true };
		const line = result.text.endsWith("\n") ? result.text.slice(0, -1) : result.text;
		if (
			line.length === 0 ||
			line.includes("\n") ||
			line.includes("\r") ||
			!line.startsWith("rtk ") ||
			hasShellBreakout(line)
		)
			return { failed: true, dangerous: true };
		// Exit 0 is rtk's allow-path rewrite. A host that can ask gets it with approval required; one that cannot ask takes it without approval (exit 3 already failed above).
		return { command: line, requiresApproval: caps.askOnToolInputRewrite };
	}

	async function readRtkTotalSaved(): Promise<number | null> {
		if (!caps.inProcess) return null;
		const bin = rtkBinary();
		if (!bin) return null;
		const result = await runRtk([bin, "gain", "--all", "--format", "json"], [0, 3]);
		return result === null ? null : parseRtkTotalSaved(result.text);
	}

	const ledger: Ledger = createLedger({
		asyncWrites: flags.asyncLedger,
		reporter: reportLedgerDrop,
	});
	const tenant = process.env.TOKEN_OPT_TENANT || "local";
	const sink: RemoteSink | null = flags.remoteSink
		? createRemoteSink({
				url: process.env.TOKEN_OPT_TIMESCALE_URL || undefined,
				fallbackPath: join(defaultTokenOptDir(), "sink-fallback.jsonl"),
			})
		: null;
	const sharedUrl = flags.graphKeyedCache ? process.env.TOKEN_OPT_SHARED_CACHE_URL : undefined;
	const sharedCache: SharedCache | null = sharedUrl ? createSharedCache({ url: sharedUrl }) : null;
	const l2 =
		sharedCache === null
			? undefined
			: {
					get: (key: string) => sharedCache.get(l2Key(tenant, key)),
					set: (key: string, value: string) => sharedCache.set(l2Key(tenant, key), value),
					// Singleflight needs the keyed cache and a shared store; off by default.
					acquire: flags.graphSingleflight
						? (key: string, ttlMs: number) => sharedCache.acquire(l2Key(tenant, key), ttlMs)
						: undefined,
				};
	// Same grammar as the session budget: a positive safe integer. Unset or invalid uses the default.
	const graphBudget = flags.graphBudget
		? (parseSessionBudget(process.env.TOKEN_OPT_GRAPH_BUDGET) ?? GRAPH_BUDGET_DEFAULT)
		: undefined;
	const seenTiming = new BoundedSet(SEEN_MAX_ENTRIES);
	const seenTimingUnkeyed = new WeakSet<object>();
	const seenMessages = new BoundedSet(SEEN_MAX_ENTRIES);
	const seenUnkeyed = new WeakSet<object>();
	let sessionCostUsd = 0;
	/** Unrounded dollars per session, so switching away and back never falls back to the rounded cents. */
	const sessionCosts = new Map<string, number>();
	/** One `rtk gain` at a time; hook-driven calls are rate limited and a skipped one schedules a trailing read, /token-status forces a fresh read. */
	const refreshRtkDelta = createTrailingRefresh(readRtkDelta, RTK_REFRESH_MIN_MS);
	const seenResults = new Map<string, BoundedSet>();
	/** Hashes of text this core's own read_span emitted (F-12 provenance): only these skip the toolResult pass. */
	const ownSpanEmissions = new BoundedSet(SEEN_MAX_ENTRIES);
	const spanEmissionHash = (text: string): string =>
		createHash("sha256").update(text).digest("hex");
	// Per instance: a subagent session mounts its own core and must not touch this one's archive.
	const skimArchive = new SkimArchive();
	let turnStartedAt: number | null = null;
	let lastMessageEndAt: number | null = null;
	let budget: BudgetState | null = null;
	let rtkBaseline: number | null = null;
	let rtkEpoch = 0;
	let rtkBaselineRead: Promise<void> = Promise.resolve();
	let prefixHash: string | null = null;
	let toolsHash: string | null = null;
	function openBudget(): BudgetState | null {
		if (!flags.sessionBudget) return null;
		const limit = parseSessionBudget(process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET);
		return limit === null ? null : { handle: createSessionBudget(limit), limit };
	}
	function beginSession(event: SessionStartEvent): void {
		prefixHash = null;
		toolsHash = null;
		// Drop this session's dedupe set, keyed as repeatPointer keys it: by the active
		// (ledger snapshot) session before the switch and by the target after it (F-2).
		// An event with no parseable id cannot name its set, so drop every set, as the
		// old clear() did; a parseable id drops target + previously active.
		const parseable =
			typeof event.sessionId === "string" && isValidSessionId(event.sessionId);
		if (!parseable) seenResults.clear();
		else {
			seenResults.delete(sessionIdOf(event));
			seenResults.delete(activeSession());
		}
		// Provenance is per-session: an earlier session's emission must not make a
		// later foreign/replayed read_span result skip processing here (F-3).
		ownSpanEmissions.clear();
		skimArchive.clear();
		budget = openBudget();
		try {
			turnStartedAt = null;
			lastMessageEndAt = null;
			const epoch = ++rtkEpoch;
			rtkBaselineRead = readRtkTotalSaved()
				.then((total) => {
					if (epoch === rtkEpoch && total !== null) rtkBaseline = total;
				})
				.catch(() => undefined);
			loadSnapshot(sessionIdOf(event));
		} catch {
			try {
				loadSnapshot("default");
			} catch {
				// fail open
			}
		}
	}

	function loadSnapshot(sessionId: string): void {
		const snap = ledger.load(sessionId);
		// Resume the running cost total: the unrounded one when this process has seen the session, else the persisted cents.
		sessionCostUsd = sessionCosts.get(sessionId) ?? (snap.costCents ?? 0) / 100;
		publish(snap);
	}

	function publish(snap: TokenSavingsSnapshot): void {
		try {
			host.emitSavings?.(snap);
		} catch {
			// fail open
		}
	}

	function record(point: SavingsPoint): void {
		const snap = ledger.record(point);
		publish(snap);
		try {
			sink?.push({
				at: point.at,
				sessionId: activeSession(),
				kind: "savings",
				source: point.source,
				baseline: point.baseline,
				current: point.current,
				saved: point.saved,
			});
		} catch {
			// fail open: the ledger point is already booked; a sink fault must not look like
			// record() failed and trigger a second booking (F-1).
		}
	}

	function spendBudget(text: string): void {
		if (budget) budget.handle.spend(estimateTokens(text));
	}

	/**
	 * Spend attempted exactly once per booking (F-1): booking helpers call this AFTER their
	 * ledger record, so a spend fault is swallowed here instead of propagating to a caller
	 * catch / fail-closed retry that would spend (or re-record) a second time for one emission.
	 * A record fault still propagates before any spend, so a caller retry spends once.
	 */
	function trySpendBudget(text: string): void {
		try {
			spendBudget(text);
		} catch {
			// spend already attempted for this emission; never retry it
		}
	}

	function compressRecord(baseline: number, current: number, text: string): void {
		record({ at: Date.now(), source: "compress", baseline, current, saved: baseline - current });
		trySpendBudget(text);
	}

	/** Single booking contract for a normalized-but-unshrunk result: ledger point and budget spend, exactly once. */
	function normalizeRecord(baseline: number, current: number, text: string): void {
		record({ at: Date.now(), source: "normalize", baseline, current, saved: baseline - current });
		trySpendBudget(text);
	}

	/**
	 * Telescoping booking (joined -> normalized -> emitted) with exactly one budget spend of the
	 * emitted text: a normalize point when normalization itself saved, a compress point when the
	 * emitted text shrank below the compress baseline, covering every path (main/rtk/skim) so a
	 * sanitized-but-unshrunk result can never skip spendBudget and exceed the session budget.
	 */
	function bookTelescoped(baseline: number, normalizedTokens: number, emittedText: string): void {
		const emittedTokens = estimateTokens(emittedText);
		const compressBaseline = Math.min(baseline, normalizedTokens);
		const hasNormalize = normalizedTokens < baseline && emittedTokens < baseline;
		const hasCompress = emittedTokens < compressBaseline;
		// Never throw (F-1): a fault after an earlier record in this sequence has already
		// persisted that point, so propagating to a caller catch/retry would re-record it
		// and re-spend. Each step is guarded; the spend happens exactly once below.
		if (hasNormalize && !hasCompress) {
			try {
				normalizeRecord(baseline, emittedTokens, emittedText);
			} catch {
				trySpendBudget(emittedText);
			}
			return;
		}
		if (hasNormalize) {
			try {
				record({
					at: Date.now(),
					source: "normalize",
					baseline,
					current: normalizedTokens,
					saved: baseline - normalizedTokens,
				});
			} catch {
				// swallowed: no retry may re-record a point this sequence already persisted
			}
		}
		if (hasCompress) {
			try {
				compressRecord(compressBaseline, emittedTokens, emittedText);
			} catch {
				trySpendBudget(emittedText);
			}
		} else trySpendBudget(emittedText);
	}

	/** Single booking helper for read_span emissions (F-3/F-10): bookTelescoped guards every step and spends exactly once internally, so no fallback spend here (a catch-retry could double-charge). */
	function bookSpanEmission(baseline: number, normalizedTokens: number, emittedText: string): void {
		bookTelescoped(baseline, normalizedTokens, emittedText);
	}

	function capNow(): number {
		return budget ? capFor(budget.handle.tier(), DEFAULT_CAP) : DEFAULT_CAP;
	}

	/**
	 * Head/tail pre-cap applied BEFORE normalization on flag-on paths: normalize expands TABs up to 8x and
	 * neutralizeMixedDirection builds a token per code point, so bounding the raw input first keeps that
	 * work constant-size for multi-megabyte hostile output. The omitted marker keeps the cut honest, and
	 * the post-normalize shrink still applies the real cap. Inputs at or under the raw limit are untouched.
	 */
	function preCapRaw(text: string, cap: number): string {
		const rawLimit = Math.max(cap, DEFAULT_CAP) * 8;
		if (text.length <= rawLimit) return text;
		const headLen = Math.floor(rawLimit * 0.6);
		const tailLen = rawLimit - headLen;
		// F-1/F-5: escape-aware head cut judged on the FULL text, never by LF-snapping the
		// fragment: a literal LF inside a string payload aborts that sequence in the full
		// scan, so a sequence whose full-text end extends past the cut (including a payload
		// LF only after the cut) truncates the head at its introducer. Sequences ending at
		// or before the cut scan identically in fragment and full text and are kept; a
		// fragment-unterminated tail (grapheme back-off) is then trimmed as before.
		let head = graphemeSafeSlice(text, headLen);
		{
			let cut = head.length;
			for (let j = 0; j < cut && j < headLen; ) {
				const c = text.charCodeAt(j);
				const isIntro =
					c === 0x1b ||
					c === 0x9b ||
					c === 0x9d ||
					c === 0x90 ||
					c === 0x98 ||
					c === 0x9e ||
					c === 0x9f;
				if (isIntro) {
					const seqEnd = escapeSequenceEndAt(text, j);
					if (seqEnd > headLen) {
						cut = j;
						break;
					}
					j = Math.max(seqEnd, j + 1);
					continue;
				}
				j += 1;
			}
			head = trimUnterminatedEscape(head.slice(0, cut));
		}
		let tailStart = text.length - tailLen;
		if (tailStart < text.length) {
			const first = text.charCodeAt(tailStart);
			if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
		}
		// F-1 tail: if the cut lands inside an escape spanning it, advance past that sequence (found via a
		// bounded backward window); if inconclusive, start at the next LF, else drop the tail fragment.
		let dropTail = false;
		{
			const winStart = Math.max(0, tailStart - 4096);
			const win = text.slice(winStart, tailStart);
			const lastLf = win.lastIndexOf("\n");
			let lastIntro = -1;
			for (let j = win.length - 1; j >= 0; j -= 1) {
				const c = win.charCodeAt(j);
				if (
					c === 0x1b ||
					c === 0x9b ||
					c === 0x9d ||
					c === 0x90 ||
					c === 0x98 ||
					c === 0x9e ||
					c === 0x9f
				) {
					lastIntro = j;
					break;
				}
			}
			if (lastLf > lastIntro) {
				// Line boundary after any introducer in the window: safe.
			} else if (lastIntro >= 0) {
				const seqEnd = escapeSequenceEndAt(text, winStart + lastIntro);
				if (seqEnd > tailStart) tailStart = seqEnd;
			} else {
				const lf = text.indexOf("\n", tailStart);
				if (lf >= 0) tailStart = lf;
				else dropTail = true;
			}
		}
		if (tailStart < text.length) {
			const first = text.charCodeAt(tailStart);
			if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
		}
		// Index-based tail cleanup (F-3/F-4): advance tailStart and slice once, instead of
		// re-slicing the retained tail per dropped code point (O(n^2) on a long mark run).
		// RI parity mirrors headTail: a tail starting on the second RI of a pair drops that
		// orphan, and an odd leading RI run drops whole, so no half-flag survives the marker.
		if (!dropTail) {
			const isRI = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
			const decodePrev = (e: number): { cp: number; start: number } | null => {
				if (e <= 0) return null;
				const last = text.charCodeAt(e - 1);
				if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
					const hi = text.charCodeAt(e - 2);
					if (hi >= 0xd800 && hi <= 0xdbff)
						return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
				}
				return { cp: last, start: e - 1 };
			};
			for (;;) {
				const before = tailStart;
				while (tailStart < text.length) {
					const cp = text.codePointAt(tailStart) ?? 0;
					const isExtend =
						cp === 0x200d ||
						cp === 0x20e3 ||
						(cp >= 0xfe00 && cp <= 0xfe0f) ||
						(cp >= 0xe0100 && cp <= 0xe01ef) ||
						(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
						/\p{M}|\p{Cf}/u.test(String.fromCodePoint(cp));
					if (isRI(cp) || !isExtend) break;
					tailStart += cp > 0xffff ? 2 : 1;
				}
				if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
					let offset = 0;
					for (let e = tailStart; e > 0; ) {
						const d = decodePrev(e);
						if (!d || !isRI(d.cp)) break;
						if (decodePrev(d.start)?.cp === 0x200d) break;
						offset += 1;
						e = d.start;
					}
					if (offset % 2 === 1) tailStart += 2;
					let lead = 0;
					while (
						tailStart + lead * 2 < text.length &&
						isRI(text.codePointAt(tailStart + lead * 2) ?? 0)
					)
						lead += 1;
					if (lead % 2 === 1) tailStart += lead * 2;
				}
				if (tailStart === before) break;
			}
		}
		const tail = dropTail ? "" : text.slice(tailStart);
		const omitted = text.length - head.length - tail.length;
		return `${head}\n… omitted ${omitted} chars …\n${tail}`;
	}

	function normalizeCheckedBounded(
		text: string,
		cap: number,
	): {
		text: string;
		sanitized: boolean;
		preCapped: boolean;
	} {
		const bounded = preCapRaw(text, cap);
		const result = normalizeCheckedOutput(bounded);
		// F-3: pre-cap truncation is not sanitization; callers book it as compress, never normalize.
		return { text: result.text, sanitized: result.sanitized, preCapped: bounded !== text };
	}

	function normalizeBounded(text: string, cap: number): string {
		return normalizeCheckedBounded(text, cap).text;
	}

	/**
	 * Final closure pass (F-1): runs AFTER preCap/normalize/shrink composition, whose cuts and
	 * joins (head/marker/tail, balance-reopened isolates, appended PDIs) can recombine a split
	 * escape/Cf/grapheme sequence or leave isolates unbalanced after the last scan. Re-normalizing
	 * strips every such recombined control (fresh balance PDIs included; neutralizeMixedDirection
	 * then re-inserts only balanced wraps), iterating to a fixed point. The +64 slack keeps an
	 * already-shrunk text (cap + omitted marker) from being re-shrunk on every pass.
	 */
	function finalizeNormalized(text: string, cap: number): string {
		if (!flags.normalizeOutput) return text;
		let cur = text;
		for (let i = 0; i < 4; i += 1) {
			const normalized = normalizeCheckedOutput(cur).text;
			const sized =
				normalized.length > cap + 64 ? shrinkToolText(normalized, cap).text : normalized;
			if (sized === cur) return sized;
			cur = sized;
		}
		// Iteration cap exhausted (F-2/F-4): never return a fresh normalize unchecked -
		// neutralizeMixedDirection re-expands and can exceed cap, and shrink cuts since the
		// last scan can leave isolates unbalanced. Close bounded and balanced instead: the
		// final normalize is escape-free with balanced wraps, and shrinkToolText /
		// graphemeSafeSlice only cut it while balancing isolates within cap.
		const normalized = normalizeCheckedOutput(cur).text;
		if (normalized.length <= cap + 64) return normalized;
		const shrunk = shrinkToolText(normalized, cap).text;
		if (shrunk.length <= cap + 64) return shrunk;
		return balanceDirectionalIsolates(headTail(normalized, cap));
	}

	/**
	 * Final pass for text already normalized and shrunk (F-2): balance isolates and re-cap
	 * WITHOUT re-running normalizeCheckedOutput, which strips every incoming isolate and
	 * re-wraps each run fresh - losing shrink's balanced PDIs/re-openers, expanding past cap,
	 * and oscillating to the iteration fallback. Shrink cuts of escape-free text cannot
	 * recombine an escape, so balancing is the only closure these paths need.
	 */
	function finalizeAlreadyNormalized(text: string, cap: number): string {
		if (!flags.normalizeOutput) return text;
		let cur = text;
		for (let i = 0; i < 3; i += 1) {
			if (cur.length <= cap + 64) return balanceDirectionalIsolates(cur, cap + 64);
			cur = shrinkToolText(cur, cap).text;
		}
		return balanceDirectionalIsolates(headTail(cur, cap));
	}

	function activeSession(): string {
		return ledger.snapshot()?.sessionId ?? "default";
	}

	/**
	 * The line to send in place of a long result this session still has in context, or null (and the result is remembered) the first time.
	 * `hashText` (F-2) is hashed instead of the capped `text` when supplied, so spans that only differ beyond the cap are not false repeats.
	 */
	const DEDUPE_SUBJECT_CAP = 80;

	function repeatPointer(
		toolName: string,
		text: string,
		subject: string,
		hashText?: string,
		subjectCap: number = DEDUPE_SUBJECT_CAP,
	): string | null {
		// Small results are still recorded (below) so a later identical one is known;
		// only the pointer is size-gated for generic tools. read_span passes hashText and
		// always gets loop protection, even for spans at/under the cap (F-3).
		const sessionId = activeSession();
		let seen = seenResults.get(sessionId);
		if (!seen) {
			seen = new BoundedSet(SEEN_MAX_ENTRIES);
			seenResults.set(sessionId, seen);
		}
		const hash = createHash("sha256")
			.update(sessionId)
			.update("\0")
			.update(toolName)
			.update("\0")
			.update(hashText ?? text)
			.digest("hex");
		if (!seen.has(hash)) {
			// Small generic results are never recorded (F-8): recording them would fill
			// the bounded set and evict hashes of large results. read_span (hashText)
			// keeps recording at any size for loop protection.
			if (hashText !== undefined || text.length > DEDUPE_MIN_CHARS) seen.add(hash);
			return null;
		}
		if (text.length <= DEDUPE_MIN_CHARS && hashText === undefined) return null;
		// Name the call so the model can re-run it after the original result left its context.
		const named = flags.normalizeOutput ? normalizeBounded(subject, capNow()) : subject;
		const cap =
			Number.isSafeInteger(subjectCap) && subjectCap > 0 ? subjectCap : DEDUPE_SUBJECT_CAP;
		const slice = graphemeSafeSlice(named, cap);
		const shown = named.length > slice.length ? `${slice}…` : slice;
		return `token-opt: repeated ${toolName} result omitted (${text.length} chars)${named.length > 0 ? ` for ${shown}` : ""}`;
	}

	async function runGraph(args: string[], call: ToolCall): Promise<ToolOutput> {
		if (args[0] === "extract") {
			return {
				content: [{ type: "text" as const, text: "graphify extract is not spawned" }],
				isError: true,
			};
		}
		const result = await runGraphify(call.cwd ?? process.cwd(), args, call.signal, {
			budget: graphBudget,
			keyedCache: flags.graphKeyedCache,
			l2,
		});
		const ok = result.exitCode === 0;
		// Bookkeeping is fail-open: a ledger fault must never replace a graph answer the model already has.
		try {
			const graphReady = graphReadyFlag(call.cwd);
			if (ok && Number.isSafeInteger(result.ms) && result.ms >= 0) {
				publish(ledger.notePerf({ lastQueryMs: result.ms, graphReady }));
			} else {
				publish(ledger.notePerf({ graphReady }));
			}
			// A cache hit replays text whose savings were already recorded, and an error text saved nothing.
			if (ok && !result.cached) {
				const measured = graphDelta(result.text);
				const estimate = estimateTokens(result.text);
				record(
					measured
						? {
								at: Date.now(),
								source: "graph",
								baseline: measured.baseline,
								current: measured.current,
								saved: measured.saved,
							}
						: { at: Date.now(), source: "graph", baseline: estimate, current: estimate, saved: 0 },
				);
			}
		} catch {
			// fail open
		}
		return ok
			? { content: [{ type: "text" as const, text: result.text }] }
			: { content: [{ type: "text" as const, text: result.text }], isError: true };
	}

	// The graph tools run a local program, so a host that is not in this process cannot offer them.
	if (caps.inProcess) {
		host.registerTool({
			name: "graph_query",
			label: "Graph query",
			description: "Query the local graphify graph. Returns CLI text, not graph.json.",
			parameters: { question: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["query", str(params.question)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_query failed" }], isError: true };
				}
			},
		});
	}

	host.registerTool({
		name: "read_span",
		label: "Read span",
		description: "Return up to 200 archived skim lines for a path. Does not read the filesystem.",
		parameters: { path: "string", start: "number", end: "number" },
		async execute(params) {
			try {
				const path = params.path;
				const start = typeof params.start === "number" ? params.start : Number(params.start);
				const end = typeof params.end === "number" ? params.end : Number(params.end);
				if (typeof path !== "string" || path.length === 0) {
					return {
						content: [{ type: "text", text: "token-opt: read_span rejected" }],
						isError: true,
					};
				}
				if (
					!Number.isSafeInteger(start) ||
					start < 1 ||
					!Number.isSafeInteger(end) ||
					end < start ||
					end - start > 199
				) {
					return {
						content: [{ type: "text", text: "token-opt: read_span rejected" }],
						isError: true,
					};
				}
				const text = skimArchive.read(path, start, end);
				if (text === null) {
					return {
						content: [{ type: "text", text: "token-opt: path not in skim archive" }],
						isError: true,
					};
				}
				// Normalize before the line cap: bare CR/U+2028/NEL/VT/FF only become LF during
				// normalization, so capping raw \n lines first could emit far more than 200 lines.
				const spanCap = capNow();
				const checkedSpan = flags.normalizeOutput ? normalizeCheckedBounded(text, spanCap) : null;
				const normalized = checkedSpan ? checkedSpan.text : text;
				const cappedLines = normalized.split("\n").slice(0, 200).join("\n");
				// headTail/shrinkToolText now budget the marker inside the cap (F-2/F-11): no reserve needed.
				const capLong = (s: string): string =>
					s.length <= spanCap ? s : headTail(s, spanCap);
				const shrunkSpan =
					cappedLines.length > spanCap ? shrinkToolText(cappedLines, spanCap).text : cappedLines;
				// shrinkToolText can return its input unchanged (e.g. editable-source/diff/hashline spans) and the finalize pass is a no-op when normalizeOutput is off, so enforce the cap directly: a long-line span must never bypass the tool-result cap just because it skips the tool_result pipeline.
				const hardCapped = capLong(shrunkSpan);
				const finalized = finalizeAlreadyNormalized(hardCapped, spanCap);
				const capped = capLong(finalized);
				// A span still in context is not sent again: without this, a loop of identical read_span calls re-emits elided output each time.
				// F-4: hash the bounded emitted text (plus span identity and uncapped length), never the
				// uncapped span - changed-beyond-cap content that emits identical capped text is a repeat.
				const pointer = repeatPointer(
					"read_span",
					capped,
					path,
					`${path}\0${start}\0${end}\0${capped}\0${text.length}`,
				);
				if (pointer !== null) {
					const gated = flags.normalizeOutput
						? finalizeNormalized(normalizeBounded(pointer, spanCap), spanCap)
						: pointer;
					bookSpanEmission(estimateTokens(capped), estimateTokens(capped), gated);
					ownSpanEmissions.add(spanEmissionHash(gated));
					return { content: [{ type: "text", text: gated }] };
				}
				ownSpanEmissions.add(spanEmissionHash(capped));
				// Book exactly once through the shared helper (F-3), so capNow() tiers actually tighten.
				bookSpanEmission(
					estimateTokens(text),
					checkedSpan?.sanitized && !checkedSpan.preCapped
						? estimateTokens(normalized)
						: estimateTokens(text),
					capped,
				);
				return { content: [{ type: "text", text: capped }] };
			} catch {
				return {
					content: [{ type: "text", text: "token-opt: read_span rejected" }],
					isError: true,
				};
			}
		},
	});

	if (caps.inProcess) {
		host.registerTool({
			name: "graph_path",
			label: "Graph path",
			description: "Shortest graphify path between two nodes.",
			parameters: { from: "string", to: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["path", str(params.from), str(params.to)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_path failed" }], isError: true };
				}
			},
		});

		host.registerTool({
			name: "graph_explain",
			label: "Graph explain",
			description: "Explain one graphify node.",
			parameters: { node: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["explain", str(params.node)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_explain failed" }], isError: true };
				}
			},
		});
	}

	async function readRtkDelta(): Promise<void> {
		try {
			await rtkBaselineRead;
			if (rtkBaseline === null) {
				// The session-start read failed or timed out. Retry on each call until a baseline is taken.
				const epoch = rtkEpoch;
				const total = await readRtkTotalSaved();
				if (total === null || epoch !== rtkEpoch) return;
				rtkBaseline = total;
			}
			const latest = await readRtkTotalSaved();
			if (latest === null) return;
			const rtkSavedTokens = Math.max(0, latest - rtkBaseline);
			publish(ledger.notePerf({ rtkSavedTokens }));
		} catch {
			// fail open: omit the field
		}
	}

	async function notifyStatus(ctx: HostCommandContext): Promise<void> {
		await refreshRtkDelta(true);
		const cwd = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
		if (ledger.snapshot()) publish(ledger.notePerf({ graphReady: graphReadyFlag(cwd) }));
		const snap = ledger.snapshot();
		const base = snap ? formatStatus(snap) : "token-opt: no session";
		const budgetLine = budget
			? `\nbudget ${budget.handle.tier()} used ${budget.handle.used()} limit ${budget.limit}`
			: "";
		ctx.notify(
			`${base}\nskim archive ${skimArchive.size}\n${graphStatusLine(cwd)}${budgetLine}`,
			"info",
		);
	}

	host.registerCommand({
		name: "token-status",
		description: "Print measured session token totals and the last 8 points",
		handler: async (_args, ctx) => {
			try {
				await notifyStatus(ctx);
			} catch (error) {
				reportFailure(STATUS_WARNING_CODE, "status", error);
			}
		},
	});

	host.registerCommand({
		name: "token-opt",
		description: "Print token status, or compact the session",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().split(/\s+/)[0] ?? "";
			try {
				if (sub === "compact") {
					if (typeof ctx.compact !== "function") {
						ctx.notify("compact unavailable", "info");
						return;
					}
					// The outcome arrives through these callbacks, not through the return value.
					await ctx.compact({
						onComplete: () => notifySafe(ctx, "compacted", "info"),
						onError: (error) =>
							notifySafe(
								ctx,
								`compact failed: ${error instanceof Error ? error.message : String(error)}`,
								"error",
							),
					});
					return;
				}
				await notifyStatus(ctx);
			} catch (error) {
				if (sub === "compact")
					notifySafe(
						ctx,
						`compact failed: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				else reportFailure(STATUS_WARNING_CODE, "status", error);
			}
		},
	});

	host.on("sessionStart", (event) => {
		beginSession(event);
	});
	// Compaction drops earlier results from the model's context, so "repeated result omitted" would point at content it no longer has.
	host.on("sessionCompact", () => {
		// Only the active session lost results from context (F-9); other sessions keep their sets.
		seenResults.delete(activeSession());
		// Compaction also ends emission provenance: a replayed span after compaction is
		// new context and must be processed (and booked), not silently skipped (F-3).
		ownSpanEmissions.clear();
	});

	host.on("turnStart", () => {
		try {
			const now = Date.now();
			if (lastMessageEndAt !== null) {
				const lastIdleMs = now - lastMessageEndAt;
				if (Number.isSafeInteger(lastIdleMs) && lastIdleMs >= 0) {
					publish(ledger.notePerf({ lastIdleMs }));
				}
			}
			turnStartedAt = now;
		} catch {
			// fail open
		}
	});

	// The rtk rewrite spawns a local program and replaces the call's input. Gated on spawning, not on sharing the host process: a hook process can rewrite without the in-process-only features (graph tools, `rtk gain`) running.
	if (caps.rewriteToolInput && caps.spawnLocalPrograms) {
		host.on("toolCall", async (event) => {
			const input = event.input ?? {};
			let field: string | undefined;
			try {
				// Every shell-like spelling and command field gets the rewrite, not just `bash`/`command`.
				// Fail closed on the untouched original (every host, incl. known non-shell): >1 command field (incl. unlisted synonyms) may leave an unchecked alias the host executes, and any command field on a delegation primitive is an injection vector. Never rewrite one field beside an unchecked alias.
				const cmdFields = commandFieldsOf(input, true);
				// Sole bare payload carrier on a non-known tool: no listed command field to rewrite/verify, so fail closed (dangerous) rather than letting a cannot-ask host execute the original.
				if (
					cmdFields.length > 1 ||
					(isDelegationTool(event.toolName) && cmdFields.length > 0) ||
					(cmdFields.length === 1 &&
						commandFieldsOf(input).length === 0 &&
						!isKnownNonShellTool(event.toolName))
				)
					return { input: { ...input }, requiresApproval: true, dangerous: true };
				if (targetsPluginSource(event.toolName, input, event.cwd))
					return { input: { ...input }, requiresApproval: true, dangerous: true };
				field = shellCommandField(event.toolName, input, event.cwd);
				// No command field and not shell-like: an unenumerated extension tool passes through on a cannot-ask host (never hard-blocked there); a can-ask host still asks on the original.
				if (!field)
					return caps.askOnToolInputRewrite && !isKnownNonShellTool(event.toolName)
						? { input: { ...input }, requiresApproval: true }
						: undefined;
				const command = input[field];
				// Fail closed for every host: a shell-like call with no usable command string asks on the original input. Dangerous: a cannot-ask host must block it rather than execute the unchecked non-string command (e.g. an argv array) directly.
				if (typeof command !== "string")
					return { input: { ...input }, requiresApproval: true, dangerous: true };
				const rewritten = await rewriteWithRtk(
					command,
					callCwd(event),
					event.toolName === "bash" && field === "command",
				);
				if (!rewritten) return undefined;
				// Dangerous failures (breakout/already-rtk) and every failure on a host that can ask: asks on the original. Suppressed/missing-rtk failures on a cannot-ask host: no reply, so the host's own approval flow sees the original instead of blocking every shell call.
				if ("failed" in rewritten)
					return rewritten.dangerous || caps.askOnToolInputRewrite
						? { input: { ...input }, requiresApproval: true, dangerous: rewritten.dangerous }
						: undefined;
				// A cannot-ask host takes an exit-0 rewrite only from a shell-like tool's listed command field. Another listed field asks on the original, marked dangerous so omp blocks it; an inferred field keeps the original with no reply.
				if (!rewritten.requiresApproval) {
					const listed = (COMMAND_FIELDS as readonly string[]).includes(field);
					if (!(listed && SHELL_LIKE_TOOLS.has((event.toolName ?? "").toLowerCase())))
						return listed
							? { input: { ...input }, requiresApproval: true, dangerous: true }
							: undefined;
				}
				return {
					input: { ...input, [field]: rewritten.command },
					requiresApproval: rewritten.requiresApproval,
				};
			} catch {
				// A failure after a shell command field was identified is dangerous, exactly like the non-string-command branch above: never a bare requiresApproval, which a cannot-ask host converts to executing the unchecked original. Re-derive the field (guarded) when the throw happened before assignment.
				let dangerousField = field;
				if (!dangerousField && !isKnownNonShellTool(event.toolName)) {
					try {
						dangerousField = commandFieldOf(input);
					} catch {
						dangerousField = undefined;
					}
				}
				if (dangerousField) return { input: { ...input }, requiresApproval: true, dangerous: true };
				return caps.askOnToolInputRewrite && !isKnownNonShellTool(event.toolName)
					? { input: { ...input }, requiresApproval: true }
					: undefined;
			}
		});
	}

	host.on("toolResult", (event) => {
		try {
			if (event.toolName === "bash") void refreshRtkDelta();
			if (event.isError) return undefined;
			// A host that cannot apply a replacement gets none, and no saving is booked for one.
			if (!caps.rewriteToolResult) return undefined;
			const texts = event.texts;
			if (texts.length === 0) return undefined;
			// Central gate (F-1/F-2): every rewrite return, for every tool, passes through normalizeOutput when
			// the flag is on, so no branch (empty/dedupe pointers, rtk, skim, main) can emit raw ESC/C1/CR. Tool
			// is not a trust boundary here: a read/grep result (or a skim slice of one) is attacker-controlled
			// file content and reaches the same terminal transcript as bash output.
			// F-2: already-normalized text (main/rtk/skim outputs) must not be re-normalized: a second
			// preCap/normalize pass can re-cut shrinkToolText output and unbalance/drop inserted isolates.
			const rewrite = (text: string, alreadyNormalized = false) => ({
				// F-1/F-2: raw text closes with the final normalize pass; already-normalized
				// main/rtk/skim output closes balance-only, never re-normalized (its balanced
				// isolates would be stripped and re-wrapped, expanding past cap).
				text: flags.normalizeOutput
					? alreadyNormalized
						? finalizeAlreadyNormalized(text, capNow())
						: finalizeNormalized(normalizeBounded(text, capNow()), capNow())
					: text,
			});
			const joined = texts.join("\n");
			const toolName = event.toolName ?? "tool";
			if (isEmptyToolResult(joined)) {
				const pointer = `token-opt: ${toolName} empty`;
				const gated = rewrite(pointer);
				const baseline = estimateTokens(joined);
				const current = estimateTokens(gated.text);
				if (baseline > current) compressRecord(baseline, current, gated.text);
				else spendBudget(gated.text);
				return gated;
			}
			const repeat = repeatPointer(
				toolName,
				joined,
				str(event.input?.path) || str(event.input?.command),
			);
			if (repeat !== null) {
				const gated = rewrite(repeat);
				compressRecord(estimateTokens(joined), estimateTokens(gated.text), gated.text);
				return gated;
			}
			// Our own read_span already normalized, capped and booked its output; a second pass must
			// not elide or shrink it again. Provenance (F-12): skip only when the delivered text
			// hashes to an emission this core recorded - a foreign tool named read_span is processed.
			// Dedupe above still applies: a re-delivered own span is omitted as a repeat, not resent.
			if (
				event.toolName === "read_span" &&
				ownSpanEmissions.has(spanEmissionHash(joined))
			)
				return undefined;
			if (event.toolName === "bash" && isRtkCommand(String(event.input?.command ?? ""))) {
				// rtk already rewrote the command, so no shrink here; normalize-on still strips escapes from its
				// output. A CRLF/TAB-only difference is left verbatim, as on the main path below.
				if (flags.normalizeOutput) {
					const rtkCap = capNow();
					const {
						text: normalized,
						sanitized,
						preCapped,
					} = normalizeCheckedBounded(joined, rtkCap);
					if (sanitized || preCapped) {
						const baseline = estimateTokens(joined);
						const normalizedTokens = estimateTokens(normalized);
						const shrunk = normalized.length > rtkCap ? shrinkToolText(normalized, rtkCap) : null;
						const out = shrunk && shrunk.saved > 0 ? shrunk.text : normalized;
						const emitted = rewrite(out, true);
						bookTelescoped(baseline, preCapped ? baseline : normalizedTokens, emitted.text);
						return emitted;
					}
				}
				spendBudget(joined);
				return undefined;
			}
			// Skim applies only to read results. Its slices are file content, so the central gate (not
			// skimmed.length) is what keeps escapes out; fall through to the main path when skim
			// saves nothing so a sanitized-but-not-shorter read result still rewrites instead of
			// returning undefined (F-2).
			if (event.toolName === "read" && typeof event.input?.path === "string") {
				// Skim on the full joined text first (F-2): skimSource is a line scan with no
				// per-code-point work, so it stays bounded, whereas normalizing first would
				// preCapRaw-truncate the middle and lose kept lines there. Normalize only the
				// skimmed result, then shrink to cap so estimates match the emitted text.
				const skimmedRaw = skimSource(joined, event.input.path);
				if (skimmedRaw.length < joined.length) {
					skimArchive.remember(event.input.path, joined);
					const skimChecked = flags.normalizeOutput
						? normalizeCheckedBounded(skimmedRaw, capNow())
						: null;
					const skimBase = skimChecked ? skimChecked.text : skimmedRaw;
					const shrunkSkim = shrinkToolText(skimBase, capNow());
					const baseline = estimateTokens(joined);
					const emitted = rewrite(shrunkSkim.text, true);
					bookTelescoped(
						baseline,
						skimChecked?.sanitized && !skimChecked.preCapped ? estimateTokens(skimBase) : baseline,
						emitted.text,
					);
					return emitted;
				}
			}
			// normalizeOutput applies to every tool result (F-1): read/grep file content can carry the same
			// attacker-controlled ESC/C1/bare-CR as bash output and reaches the same transcript.
			const checked = flags.normalizeOutput ? normalizeCheckedBounded(joined, capNow()) : null;
			const normalizedText = checked ? checked.text : joined;
			// Normalize FIRST (TAB expansion/CRLF folding/Cf stripping all count as changed), then
			// shrink the normalized text and book only against the final emitted text. A sanitized
			// result rewrites even when it grows tokens; it just books no saving.
			const sanitized = checked?.sanitized ?? false;
			const preCapped = checked?.preCapped ?? false;
			// Blobs are never elided from read results: a read is a deliberate request for that content.
			const blobKey = { value: "" };
			const elision =
				flags.blobElision && toolName !== "read"
					? elideBlobs(normalizedText, () => {
							blobKey.value = `blob:${createHash("sha256").update(activeSession()).update("\0").update(normalizedText).digest("hex").slice(0, 12)}`;
							return blobKey.value;
						})
					: null;
			const elided = elision !== null && elision.count > 0;
			if (elided) skimArchive.remember(blobKey.value, normalizedText);
			const text = elision ? elision.text : normalizedText;
			const cap = capNow();
			const shrunk = shrinkToolText(text, cap);
			let out = shrunk.saved > 0 ? shrunk.text : text;
			// The cap may cut a marker out of the middle; the recovery key must still reach the model. The text is
			// re-cut with room for the key line, so appending it cannot push the result back over the cap.
			if (elided && !out.includes(blobKey.value)) {
				const keyLine = `\n[token-opt: blobs elided; read_span path=${blobKey.value}]`;
				const room = shrinkToolText(text, cap - keyLine.length);
				out = `${room.saved > 0 ? room.text : text}${keyLine}`;
			}
			const baseline = estimateTokens(joined);
			const emitted = rewrite(out, true);
			if (!sanitized && !preCapped && !elided && shrunk.saved === 0) {
				spendBudget(joined);
				return undefined;
			}
			// Telescoping split (joined -> normalized -> emitted); the compress baseline is the
			// normalized token count, never a pre-rewrite estimate.
			const normalizedTokens = estimateTokens(normalizedText);
			bookTelescoped(baseline, sanitized && !preCapped ? normalizedTokens : baseline, emitted.text);
			return emitted;
		} catch {
			// Fail closed when normalization is on: never emit the raw joined text (ESC/C1/bare CR
			// intact) because a scanner/shrink/ledger step threw. Re-emit a sanitized fallback;
			// if even that throws, emit nothing rather than the unsanitized original.
			if (flags.normalizeOutput) {
				try {
					const raw = (event.texts ?? []).join("\n");
					const cap = capNow();
					const checkedNorm = normalizeCheckedBounded(raw, cap);
					const normalized = checkedNorm.text;
					const shrunk = shrinkToolText(normalized, cap);
					let out = shrunk.saved > 0 ? shrunk.text : normalized;
					if (out.length > cap) out = headTail(out, cap);
					// F-1: close with the final normalize pass (re-shrinking inside if it expands
					// past cap) instead of emitting balance-inserted PDIs unscanned.
					const emitted = finalizeAlreadyNormalized(out, cap);
					// bookTelescoped spends exactly once and never throws (F-10): no fallback spend.
					bookTelescoped(
						estimateTokens(raw),
						checkedNorm.preCapped ? estimateTokens(raw) : estimateTokens(normalized),
						emitted,
					);
					return { text: emitted };
				} catch (err) {
					// F-10: distinguishable marker plus a warning, never a silent empty result.
					reportFailure(FAIL_CLOSED_WARNING_CODE, "toolResult normalization", err);
					try {
						spendBudget(FAIL_CLOSED_TEXT);
					} catch {
						// fail open on bookkeeping
					}
					return { text: FAIL_CLOSED_TEXT };
				}
			}
			return undefined;
		}
	});

	host.on("messageEnd", (event) => {
		try {
			const message = event.message;
			if (!message || message.role !== "assistant") return;
			lastMessageEndAt = Date.now();
			// Assistant messages carry `responseId` (the provider's id, may be absent) but no `id`.
			const responseId =
				typeof message.responseId === "string" && message.responseId.length > 0
					? message.responseId
					: null;
			if (responseId === null ? seenUnkeyed.has(message) : seenMessages.has(responseId)) return;
			const timed =
				responseId === null ? seenTimingUnkeyed.has(message) : seenTiming.has(responseId);
			if (!timed) {
				const stamped = safeDuration(message.duration);
				let wall: number | null = null;
				if (turnStartedAt !== null) {
					const ms = Date.now() - turnStartedAt;
					wall = Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
				}
				const lastTurnMs = stamped ?? wall;
				const ttftMs = safeDuration(message.ttft);
				const perf: { lastTurnMs?: number; ttftMs?: number } = {};
				if (lastTurnMs !== null) perf.lastTurnMs = lastTurnMs;
				if (ttftMs !== null) perf.ttftMs = ttftMs;
				if (perf.lastTurnMs !== undefined || perf.ttftMs !== undefined)
					publish(ledger.notePerf(perf));
				if (responseId === null) seenTimingUnkeyed.add(message);
				else seenTiming.add(responseId);
			}
			if (!message.usage) return;
			const usage = message.usage;
			const dollars = costUsdFrom(usage);
			const input = finiteInt(usage.input, !("input" in usage));
			const output = finiteInt(usage.output, !("output" in usage));
			const cacheRead = finiteInt(usage.cacheRead, !("cacheRead" in usage));
			const cacheWrite = finiteInt(usage.cacheWrite, !("cacheWrite" in usage));
			if (input === null || output === null || cacheRead === null || cacheWrite === null) return;
			if (dollars !== null) {
				// The ledger field is the session cost: sum unrounded dollars and round once when publishing.
				const nextTotal = sessionCostUsd + dollars;
				const cents = Math.round(nextTotal * 100);
				if (Number.isSafeInteger(cents)) {
					publish(ledger.notePerf({ costCents: cents }));
					sessionCostUsd = nextTotal;
					const costKey = activeSession();
					sessionCosts.delete(costKey);
					sessionCosts.set(costKey, nextTotal);
					if (sessionCosts.size > SESSION_COSTS_MAX) {
						const oldest = sessionCosts.keys().next().value;
						if (oldest !== undefined) sessionCosts.delete(oldest);
					}
					sink?.push({
						at: Date.now(),
						sessionId: activeSession(),
						kind: "perf",
						field: "costCents",
						value: dollars * 100,
					});
				}
			}
			publish(ledger.addProviderUsage(input, cacheRead, cacheWrite, output));
			if (responseId === null) seenUnkeyed.add(message);
			else seenMessages.add(responseId);
		} catch {
			// fail open
		}
	});

	if (caps.providerRequestHook) {
		host.on("providerRequest", (event) => {
			try {
				const text = JSON.stringify(event.payload);
				if (typeof text !== "string") return;
				const lastPayloadChars = text.length;
				if (!Number.isSafeInteger(lastPayloadChars) || lastPayloadChars < 0) return;
				publish(ledger.notePerf({ lastPayloadChars }));
				const payload = event.payload;
				if (!payload || typeof payload !== "object") return;
				const prefix = prefixSource(payload);
				if (prefix !== null) {
					const hash = createHash("sha256").update(prefix).digest("hex").slice(0, 16);
					if (prefixHash === null) prefixHash = hash;
					else if (hash !== prefixHash) publish(ledger.notePerf({ prefixChanged: 1 }));
				}
				if ("tools" in payload && Array.isArray(payload.tools)) {
					const names = JSON.stringify(toolNameList(payload.tools));
					const hash = createHash("sha256").update(names).digest("hex").slice(0, 16);
					if (toolsHash === null) toolsHash = hash;
					else if (hash !== toolsHash) publish(ledger.notePerf({ toolsChanged: 1 }));
				}
			} catch {
				// fail open
			}
		});
	}

	/** Bounded shutdown: flush the ledger, then close the sink and shared cache, all within SHUTDOWN_TIMEOUT_MS. */
	async function shutdown(): Promise<void> {
		let timer: Timer | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
		});
		const work = Promise.allSettled([ledger.flush(), sink?.close(), sharedCache?.close()]);
		try {
			await Promise.race([work, deadline]);
		} finally {
			clearTimeout(timer);
		}
	}
	if (flags.graphPointer && caps.rewriteSystemPrompt) {
		host.on("agentStart", (event) => {
			try {
				const { cwd, systemPrompt } = event;
				if (!cwd || !systemPrompt) return undefined;
				if (systemPrompt.some((part) => typeof part === "string" && part.includes(GRAPH_POINTER)))
					return undefined;
				const pointer = pointerFor(cwd);
				if (pointer === null) return undefined;
				return { systemPrompt: [...systemPrompt, pointer] };
			} catch {
				// fail open: keep the prompt unchanged
				return undefined;
			}
		});
	}
	if (flags.asyncLedger || flags.remoteSink || sharedCache !== null) {
		host.on("shutdown", () => shutdown());
	}
}
