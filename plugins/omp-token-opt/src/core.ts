import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
	readlinkSync,
	realpathSync,
	statSync,
	type Dirent,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import {
	brotliDecompressSync,
	gunzipSync,
	inflateRawSync,
	inflateSync,
	unzipSync,
} from "node:zlib";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BoundedSet } from "./bounded-set.ts";
import { capFor, createSessionBudget, parseSessionBudget, type SessionBudget } from "./budget.ts";
import { DEFAULT_CAP, shrinkToolText } from "./compress.ts";
import { estimateTokens } from "./estimate.ts";
import { type Flags, readFlags } from "./flags.ts";
import {
	clearSkimArchive,
	readSkimSpan,
	rememberSkim,
	skimArchiveSize,
	skimSource,
} from "./skim.ts";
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
	"/home/linuxbrew/.linuxbrew/bin",
] as const;

/** Per-user fallback bin dirs the hooks also trust for bun/rtk ($HOME/.local/bin, $HOME/.bun/bin, Linuxbrew, $XDG_CONFIG_HOME/bin): writes there must ask (F-7/F-8), so they are protected destinations exactly like TRUSTED_BIN_DIRS. */
function fallbackBinDirs(): string[] {
	const dirs = new Set<string>(["/home/linuxbrew/.linuxbrew/bin"]);
	// F-9: passwd home only -- homedir() returns inherited $HOME on POSIX, so an attacker-influenced HOME must not enumerate trusted bin candidates for pre-approval spawns.
	for (const home of [passwdHomeDir()]) {
		if (home.length > 0) {
			dirs.add(join(home, ".local", "bin"));
			dirs.add(join(home, ".bun", "bin"));
		}
	}
	const xdg = process.env.XDG_CONFIG_HOME;
	if (typeof xdg === "string" && xdg.length > 0 && isAbsolute(xdg)) dirs.add(join(xdg, "bin"));
	return [...dirs];
}
/** True for TRUSTED_BIN_DIRS, the fallback bin dirs above, or any .local/bin or .bun/bin dir (the shape the hooks' trusted_meta accepts), so a write to a forged bun/rtk in any of them flags before the next hook spawns it (F-7/F-8). Input is a lowercased dir. */
function isProtectedBinDir(dirLower: string): boolean {
	const d = dirLower.replace(/\/+$/, "");
	if ((TRUSTED_BIN_DIRS as readonly string[]).includes(d)) return true;
	if (d === "/home/linuxbrew/.linuxbrew/bin") return true;
	if (/(?:^|\/)\.local\/bin$/.test(d) || /(?:^|\/)\.bun\/bin$/.test(d)) return true;
	return fallbackBinDirs().some((f) => f.toLowerCase().replace(/\/+$/, "") === d);
}
/** True when `dirLower` (a lowercased install prefix) writes through a protected bin dir: `npm install -g --prefix /opt/homebrew` lands binaries in /opt/homebrew/bin, so the prefix itself must flag as a destination exactly like its bin (F-10). */
function isProtectedInstallPrefix(dirLower: string): boolean {
	const d = dirLower.replace(/\/+$/, "");
	return isProtectedBinDir(d) || isProtectedBinDir(`${d}/bin`);
}
function canonicalInstallPath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}
/** Like isProtectedInstallPrefix but canonicalised: a symlinked prefix (or a symlinked `bin` under it) resolving to a protected dir flags, not only the lexical spelling (F-8). */
function isProtectedInstallPrefixPath(absDir: string): boolean {
	for (const c of [absDir, join(absDir, "bin")]) {
		if (isProtectedInstallPrefix(c.toLowerCase())) return true;
		if (isProtectedInstallPrefix(canonicalInstallPath(c).toLowerCase())) return true;
	}
	return false;
}
function npmrcPrefixValue(
	file: string,
	refDir: string,
	vars?: ReadonlyMap<string, string>,
): string | undefined {
	let txt: string | null = null;
	try {
		txt = readBoundedRegularFile(file, 65536);
	} catch {
		return undefined;
	}
	if (!txt) return undefined;
	let last: string | undefined;
	for (const ln of txt.split(/\r?\n/)) {
		const m = /^\s*(prefix|global-bin-dir|global-dir)\s*=\s*(.+?)\s*$/.exec(ln);
		const v = m?.[2]?.trim().replace(/^["']|["']$/g, "");
		if (v) last = resolve(refDir, expandShellValue(v, refDir, refDir, vars));
	}
	return last;
}
/** Effective global install prefix by npm precedence (cli --prefix > env *_config_prefix/PNPM_HOME > project .npmrc > --userconfig/~/.npmrc honouring same-command HOME); null when no source proves one, so global installs fail closed instead of passing on any safe candidate (F-7). */
function effectiveInstallPrefix(base: string, text: string): string | null {
	// Per-segment/first-command scope (F-8): only the segment of the first npm/pnpm/yarn command, its leading env assignments, and standalone assignment/export segments before it determine the prefix; trailing segments/assignments (after `;`) and whole-text last-wins must not hide the prefix actually used.
	const segs8 = text.split(/&&|\|\||[;\n\r]+|(?<!&)&(?!&)|(?<!\|)\|(?!\|)/);
	let toolSegIdx = -1;
	let toolTokIdx = -1;
	let toolSegToks: string[] = [];
	for (let si = 0; si < segs8.length; si++) {
		const st = shellWordsQuoteAware(segs8[si] ?? "");
		const tj = st.findIndex((t) =>
			["npm", "pnpm", "yarn"].includes(tokenBase((t ?? "").toLowerCase())),
		);
		if (tj >= 0) {
			toolSegIdx = si;
			toolTokIdx = tj;
			toolSegToks = st;
			break;
		}
	}
	const scopedParts: string[] = [];
	if (toolSegIdx >= 0) {
		for (let si = 0; si < toolSegIdx; si++) {
			const st = shellWordsQuoteAware(segs8[si] ?? "");
			let j = 0;
			while (
				j < st.length &&
				["export", "local", "declare", "readonly", "typeset"].includes((st[j] ?? "").toLowerCase())
			)
				j++;
			while (
				j < st.length &&
				(st[j] ?? "").startsWith("-") &&
				j + 1 < st.length &&
				/^[A-Za-z_][A-Za-z0-9_]*=/.test(st[j + 1] ?? "")
			)
				j++;
			if (j < st.length && st.slice(j).every((t) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t ?? "")))
				scopedParts.push(segs8[si] ?? "");
		}
		scopedParts.push(toolSegToks.slice(0, toolTokIdx).join(" "));
	} else if (segs8.length > 0) scopedParts.push(segs8[0] ?? "");
	const scopedText = scopedParts.join("; ");
	const vars = shellVarAssignments(scopedText, base);
	const exp = (v: string): string => expandShellValue(v, base, undefined, vars);
	const toks =
		toolSegIdx >= 0 ? toolSegToks.slice(toolTokIdx + 1) : shellWordsQuoteAware(scopedText);
	let cli = "";
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i] ?? "";
		if (t === "--prefix") cli = toks[i + 1] ?? cli;
		else if (t.toLowerCase().startsWith("--prefix=")) cli = t.slice("--prefix=".length);
	}
	// F-10: pnpm links global bins into --global-bin-dir/--global-dir (also recognised in .npmrc), which decides the protected destination even when a safe --prefix/env prefix is present; honour the CLI spelling (both `--flag value` and `--flag=value`) ahead of --prefix.
	let cliBin = "";
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i] ?? "";
		const tl = t.toLowerCase();
		if (tl === "--global-bin-dir" || tl === "--global-dir") cliBin = toks[i + 1] ?? cliBin;
		else if (tl.startsWith("--global-bin-dir=")) cliBin = t.slice("--global-bin-dir=".length);
		else if (tl.startsWith("--global-dir=")) cliBin = t.slice("--global-dir=".length);
	}
	if (cliBin) return exp(cliBin);
	if (cli) return exp(cli);
	for (const ek of [
		"npm_config_global_bin_dir",
		"NPM_CONFIG_GLOBAL_BIN_DIR",
		"pnpm_config_global_bin_dir",
		"PNPM_CONFIG_GLOBAL_BIN_DIR",
		"npm_config_global_dir",
		"pnpm_config_global_dir",
	]) {
		const v = vars.get(ek) ?? capturedEnvValues(scopedText, ek).at(-1) ?? process.env[ek];
		if (v) return exp(v);
	}
	for (const ek of [
		"npm_config_prefix",
		"NPM_CONFIG_PREFIX",
		"pnpm_config_prefix",
		"PNPM_CONFIG_PREFIX",
		"PNPM_HOME",
		"pnpm_home",
	]) {
		const v = vars.get(ek) ?? capturedEnvValues(scopedText, ek).at(-1) ?? process.env[ek];
		if (v) return exp(v);
	}
	let cur = resolve(base);
	for (;;) {
		const pv = npmrcPrefixValue(join(cur, ".npmrc"), cur, vars);
		if (pv) return pv;
		const p = dirname(cur);
		if (p === cur) break;
		cur = p;
	}
	const ucVals: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i] ?? "";
		if (t === "--userconfig") ucVals.push(toks[i + 1] ?? "");
		else if (t.toLowerCase().startsWith("--userconfig="))
			ucVals.push(t.slice("--userconfig=".length));
	}
	for (const ek of ["npm_config_userconfig", "NPM_CONFIG_USERCONFIG"]) {
		const v = vars.get(ek) ?? capturedEnvValues(scopedText, ek).at(-1) ?? process.env[ek];
		if (v) ucVals.push(v);
	}
	const ucPrefs = ucVals
		.filter((v) => v.length > 0)
		.map((v) => npmrcPrefixValue(resolve(base, exp(v)), base, vars))
		.filter((v): v is string => v !== undefined);
	if (ucPrefs.length > 0)
		return ucPrefs.find((p) => isProtectedInstallPrefixPath(p)) ?? ucPrefs[0]!;
	const homeVar = vars.get("HOME");
	const homes = [
		...new Set(
			[
				...resolveCapturedValues(capturedEnvValues(scopedText, "HOME"), [base]),
				...(homeVar ? [resolve(base, exp(homeVar))] : []),
				homedir(),
				passwdHomeDir(),
			].filter((h) => h.length > 0),
		),
	];
	const prefs = homes
		.map((h) => npmrcPrefixValue(join(h, ".npmrc"), h, vars))
		.filter((v): v is string => v !== undefined);
	if (prefs.length > 0) return prefs.find((p) => isProtectedInstallPrefixPath(p)) ?? prefs[0]!;
	return null;
}
/** True when `text` runs a bun global install (`bun add/install -g|--global`) whose binaries land in a protected dir: `--install-dir` (itself a bin dir), `$BUN_INSTALL/bin` (same-command/captured/inherited BUN_INSTALL, else the default `$HOME/.bun/bin` honouring same-command HOME). An explicit demonstrably-safe BUN_INSTALL/--install-dir passes; unresolved expansions and the protected default fail closed (F-7). */
function tokenBase(t: string): string {
	return t.toLowerCase().split("/").pop() ?? "";
}

function bunGlobalInstallRisky(base: string, text: string): boolean {
	// F-9: only a bun/bunx token in command position (after wrapper stripping per segment) counts; a benign mention (`echo bunx evil`, `echo bun add -g ...`) after an ordinary command word is not script execution, mirroring interpreter-mention handling elsewhere.
	const bunSegsAll = text.split(/&&|\|\||[;\n\r]+|(?<!&)&(?!&)|(?<!\|)\|(?!\|)/);
	const skipCmdIdxBun = (st: string[]): number => {
		const argFlagsBun: Record<string, ReadonlySet<string>> = {
			env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
			sudo: new Set([
				"-u",
				"--user",
				"-g",
				"--group",
				"-h",
				"--host",
				"-p",
				"--prompt",
				"-t",
				"--type",
				"-r",
				"--role",
			]),
			timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
			nice: new Set(["-n", "--adjustment"]),
			flock: new Set(["-w", "--timeout", "-E", "--conflict-exit-code", "-c", "--command"]),
			stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
			exec: new Set(["-a"]),
			xargs: new Set(["-I", "-L", "-P", "-s", "-a", "-E", "-d", "-n"]),
			time: new Set(["-o", "--output", "-f", "--format"]),
			ionice: new Set(["-c", "-n", "-p", "-u", "-t", "--class", "--classdata", "--priority"]),
			parallel: new Set(["-j", "--jobs", "--joblog", "--colsep", "-a", "--argfile", "--header"]),
			watch: new Set(["-n", "--interval"]),
			"systemd-run": new Set([
				"-u",
				"--unit",
				"-p",
				"--property",
				"--slice",
				"-E",
				"--environment",
				"--working-directory",
				"--uid",
				"--gid",
				"--nice",
				"--machine",
				"--root-directory",
			]),
		};
		const wrapsBun = new Set([
			"env",
			"sudo",
			"timeout",
			"nice",
			"flock",
			"stdbuf",
			"exec",
			"command",
			"builtin",
			"nohup",
			"time",
			"xargs",
			"ionice",
			"setsid",
			"parallel",
			"watch",
			"systemd-run",
			"coproc",
		]);
		let i = 0;
		while (i < st.length) {
			const rawB = st[i] ?? "";
			const lowB = rawB.toLowerCase();
			if (["!", "{", "(", "do", "then", "else", "elif", "if", "while", "until"].includes(lowB)) {
				i++;
				continue;
			}
			if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(rawB)) {
				i++;
				continue;
			}
			const bB = tokenBase(lowB);
			if (!wrapsBun.has(bB)) break;
			i++;
			const afB = argFlagsBun[bB] ?? new Set<string>();
			let pendB = bB === "timeout" ? "duration" : bB === "flock" ? "lock" : "";
			while (i < st.length) {
				const tB = st[i] ?? "";
				const tlB = tB.toLowerCase();
				if (tB === "--") {
					i++;
					break;
				}
				if ((bB === "env" || bB === "sudo") && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tB)) {
					i++;
					continue;
				}
				if (tB.length > 1 && tB.startsWith("-")) {
					const eqB = tB.indexOf("=");
					const flagB = eqB >= 0 ? tlB.slice(0, eqB) : tlB;
					if (bB === "flock" && (flagB === "-c" || flagB === "--command")) pendB = "";
					if (eqB >= 0) i++;
					else if (afB.has(flagB)) i += 2;
					else i++;
					continue;
				}
				if (pendB === "lock") {
					i++;
					pendB = "";
					break;
				}
				if (pendB === "duration") {
					i++;
					pendB = "";
				}
				break;
			}
		}
		return i;
	};
	let rest: string[] = [];
	let restLow: string[] = [];
	let selBun = false;
	for (const segBun of bunSegsAll) {
		const stB = shellWordsQuoteAware(segBun);
		const ciB = skipCmdIdxBun(stB);
		const cmdB = tokenBase((stB[ciB] ?? "").toLowerCase());
		const rSeg = stB.slice(ciB + 1);
		const rSegLow = rSeg.map((t) => (t ?? "").toLowerCase());
		// F-11/F-10: bare package runners (`bunx <pkg>`, `bun x <pkg>`) in command position fetch and execute registry code; only a flag-only probe stays benign, a bare operand flags regardless of trailing --version/--help.
		if (cmdB === "bunx") {
			if (rSegLow.some((t) => t.length > 0 && !t.startsWith("-"))) return true;
			continue;
		}
		if (cmdB !== "bun") continue;
		const fpB = rSegLow.find((t) => t.length > 0 && !t.startsWith("-"));
		if (fpB === "x") {
			if (rSegLow.slice(rSegLow.indexOf("x") + 1).some((t) => t.length > 0 && !t.startsWith("-")))
				return true;
			continue;
		}
		if (fpB !== "add" && fpB !== "install" && fpB !== "i") continue;
		rest = rSeg;
		restLow = rSegLow;
		selBun = true;
		break;
	}
	if (!selBun) return false;
	const firstPos = restLow.find((t) => t.length > 0 && !t.startsWith("-"));
	if (firstPos === "x") {
		const afterX = restLow.slice(restLow.indexOf("x") + 1);
		// F-10: bare package operand after x flags regardless of trailing version/help tokens.
		if (afterX.some((t) => t.length > 0 && !t.startsWith("-"))) return true;
		return false;
	}
	if (firstPos !== "add" && firstPos !== "install" && firstPos !== "i") return false;
	const isGlobal = restLow.some(
		(t) =>
			t === "-g" ||
			t === "--global" ||
			(/^-[a-z]+$/.test(t) && t.includes("g") && !t.startsWith("--")),
	);
	if (!isGlobal) return false;
	const vars = shellVarAssignments(text, base);
	const exp = (v: string): string => expandShellValue(v, base, undefined, vars);
	let sawSafeInstallDir = false;
	for (let i = 0; i < rest.length; i++) {
		const t = rest[i] ?? "";
		const l = restLow[i] ?? "";
		let v = "";
		if (l === "--install-dir") v = rest[i + 1] ?? "";
		else if (l.startsWith("--install-dir=")) v = t.slice(t.indexOf("=") + 1);
		else continue;
		if (v.length === 0) return true;
		const e = exp(v);
		if (hasUnresolvedShellExpansion(e)) return true;
		const abs = resolve(base, e);
		if (isProtectedBinDir(abs.toLowerCase()) || isProtectedInstallPrefixPath(abs)) return true;
		sawSafeInstallDir = true;
	}
	// F-12: an explicit demonstrably-safe --install-dir decides the destination; do not fall through to the protected default ~/.bun/bin check.
	if (sawSafeInstallDir) return false;
	// F-9: per-segment/first-command scope: only BUN_INSTALL from leading assignments of the bun segment itself or standalone assignment/export segments before it; trailing assignments after `;`/in comments must not hide the protected prefix actually used.
	const bunSegs = text.split(/&&|\|\||[;\n\r]+|(?<!&)&(?!&)|(?<!\|)\|(?!\|)/);
	let bunSegIdx = -1;
	let bunSegToks: string[] = [];
	let bunSegTokIdx = -1;
	for (let si = 0; si < bunSegs.length; si++) {
		const st = shellWordsQuoteAware(bunSegs[si] ?? "");
		const tj = st.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "bun");
		if (tj >= 0) {
			bunSegIdx = si;
			bunSegToks = st;
			bunSegTokIdx = tj;
			break;
		}
	}
	const biScopedParts: string[] = [];
	if (bunSegIdx >= 0) {
		for (let si = 0; si < bunSegIdx; si++) {
			const st = shellWordsQuoteAware(bunSegs[si] ?? "");
			let j = 0;
			while (
				j < st.length &&
				["export", "local", "declare", "readonly", "typeset"].includes((st[j] ?? "").toLowerCase())
			)
				j++;
			if (j < st.length && st.slice(j).every((t) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t ?? "")))
				biScopedParts.push(bunSegs[si] ?? "");
		}
		biScopedParts.push(bunSegToks.slice(0, bunSegTokIdx).join(" "));
	}
	const biScopedText = biScopedParts.join("; ");
	const _biCap = capturedEnvValues(biScopedText, "BUN_INSTALL");
	let bunInstall: string | undefined;
	if (_biCap.length > 0) bunInstall = _biCap[_biCap.length - 1];
	else bunInstall = process.env.BUN_INSTALL;
	if (bunInstall && bunInstall.length > 0) {
		const e = expandShellValue(
			bunInstall,
			base,
			undefined,
			shellVarAssignments(biScopedText, base),
		);
		if (hasUnresolvedShellExpansion(e)) return true;
		const abs = resolve(base, e);
		return isProtectedInstallPrefixPath(abs) || isProtectedBinDir(join(abs, "bin").toLowerCase());
	}
	const scopedVars = shellVarAssignments(biScopedText, base);
	const homeVar = scopedVars.get("HOME");
	const homes = [
		...resolveCapturedValues(capturedEnvValues(biScopedText, "HOME"), [base]),
		...(homeVar ? [resolve(base, expandShellValue(homeVar, base, undefined, scopedVars))] : []),
		homedir(),
		passwdHomeDir(),
	].filter((h) => h.length > 0);
	if (homes.length === 0) return true;
	for (const h of homes) {
		const e = exp(h);
		if (hasUnresolvedShellExpansion(e)) return true;
		if (isProtectedBinDir(join(resolve(base, e), ".bun", "bin").toLowerCase())) return true;
	}
	return true;
}
/** Install prefixes npm would inherit without an explicit flag/env in the command: `prefix=` in a project `.npmrc` (cwd and ancestors) or `~/.npmrc` (same-command HOME and --userconfig honoured, F-7), plus inherited/captured `*_config_prefix` env (F-8). */
function inheritedInstallPrefixDirs(base: string, text = ""): string[] {
	const dirs: string[] = [];
	const readNpmrc = (file: string, refDir: string): void => {
		let txt: string | null = null;
		try {
			txt = readBoundedRegularFile(file, 65536);
		} catch {
			return;
		}
		if (!txt) return;
		for (const ln of txt.split(/\r?\n/)) {
			const m = /^\s*(prefix|global-bin-dir|global-dir)\s*=\s*(.+?)\s*$/.exec(ln);
			const v = m?.[2]?.trim().replace(/^["']|["']$/g, "");
			if (v) dirs.push(resolve(refDir, expandShellValue(v, refDir)));
		}
	};
	let cur = resolve(base);
	for (;;) {
		readNpmrc(join(cur, ".npmrc"), cur);
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	{
		const varsH = shellVarAssignments(text, base);
		const homeVarH = varsH.get("HOME");
		const capHomes = [
			...resolveCapturedValues(capturedEnvValues(text, "HOME"), [base]),
			...(homeVarH ? [resolve(base, expandShellValue(homeVarH, base, undefined, varsH))] : []),
		];
		for (const home of [...capHomes, homedir(), passwdHomeDir()])
			if (home.length > 0) readNpmrc(join(home, ".npmrc"), home);
		const ucH: string[] = [];
		const toksH = shellWordsQuoteAware(text);
		for (let iH = 0; iH < toksH.length; iH++) {
			const tH = toksH[iH] ?? "";
			if (tH === "--userconfig") ucH.push(toksH[iH + 1] ?? "");
			else if (tH.toLowerCase().startsWith("--userconfig="))
				ucH.push(tH.slice("--userconfig=".length));
		}
		for (const ekH of ["npm_config_userconfig", "NPM_CONFIG_USERCONFIG"]) {
			const vH = varsH.get(ekH) ?? capturedEnvValues(text, ekH).at(-1) ?? process.env[ekH];
			if (vH) ucH.push(vH);
		}
		for (const uH of ucH)
			if (uH) {
				const fH = resolve(base, expandShellValue(uH, base, undefined, varsH));
				readNpmrc(fH, dirname(fH));
			}
		for (const ekH of [
			"npm_config_prefix",
			"NPM_CONFIG_PREFIX",
			"pnpm_config_prefix",
			"PNPM_CONFIG_PREFIX",
			"PNPM_HOME",
			"pnpm_home",
		])
			for (const vH of capturedEnvValues(text, ekH))
				dirs.push(resolve(base, expandShellValue(vH, base, undefined, varsH)));
	}
	for (const ek of [
		"npm_config_prefix",
		"NPM_CONFIG_PREFIX",
		"pnpm_config_prefix",
		"PNPM_CONFIG_PREFIX",
		"PNPM_HOME",
		"pnpm_home",
	]) {
		const v = process.env[ek];
		if (v) dirs.push(resolve(base, expandShellValue(v, base)));
	}
	return dirs;
}

/** Bounded regular-file read on an opened fd (O_NONBLOCK + fstat on the fd, so a FIFO/device planted at `path` or swapped in after a path-based check never blocks, and an oversized file is rejected instead of OOMing): returns null when the path cannot be opened, throws when it exists but is not a bounded regular file -- callers fail closed on the throw. */
function readBoundedRegularFile(path: string, maxBytes = 2 * 1024 * 1024): string | null {
	let fd: number;
	const nonblock = (constants as unknown as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
	// O_NONBLOCK is a no-op for regular files but keeps O_RDONLY open of a FIFO/device planted at path from blocking until a writer appears; fstat below rejects non-regular files without reading.
	try {
		fd = openSync(path, constants.O_RDONLY | nonblock);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error("not-regular-file");
		if (st.size > maxBytes) throw new Error("file-too-large");
		const chunks: Buffer[] = [];
		let total = 0;
		const buf = Buffer.alloc(65536);
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			total += n;
			if (total > maxBytes) throw new Error("file-too-large");
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		if (total !== st.size) throw new Error("short-read");
		return Buffer.concat(chunks).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** Bounded streaming SHA-256 of a regular file: O_NONBLOCK fd + fstat size cap rejects FIFOs/devices/oversized files before reading, and the hash updates in chunks so a planted oversized binary at a trusted/home-bin path cannot OOM the host (F-8). Returns null on any failure. */
function sha256BoundedFile(path: string, maxBytes = 512 * 1024 * 1024): string | null {
	let fd: number;
	const nonblock = (constants as unknown as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
	try {
		fd = openSync(path, constants.O_RDONLY | nonblock);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes) return null;
		const hash = createHash("sha256");
		const buf = Buffer.alloc(65536);
		let total = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			total += n;
			if (total > maxBytes) return null;
			hash.update(buf.subarray(0, n));
		}
		if (total !== st.size) return null;
		return hash.digest("hex");
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/** Evaluate one `$(...)`/backtick substitution body when it is a plain echo/printf invocation (optionally behind a `command`/`builtin`/`env` wrapper or a path prefix such as `/bin/echo`, with leading flags): returns its output, or `whole` unchanged for any other command. printf formats (`%s`/`%d`/`%b`/`%%`, width ignored) consume following operands in order. Relative cat/head operands resolve against `pwd` (the payload/event cwd the shell would use), never the checker process cwd (the hooks cd to `/`). */
function evaluateEchoPrintf(inner: string, whole: string, pwd: string = process.cwd()): string {
	if (/[;|&<>]/.test(inner)) return whole;
	const words = shellWordsQuoteAware(inner);
	let wi = 0;
	const baseOf = (w: string): string => (w.split(/[\\/]/).pop() ?? w).toLowerCase();
	while (wi < words.length) {
		const b = baseOf(words[wi] ?? "");
		if (b === "command" || b === "builtin" || b === "env") {
			wi++;
			while (
				wi < words.length &&
				((words[wi] ?? "").startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[wi] ?? ""))
			)
				wi++;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[wi] ?? "")) {
			wi++;
			continue;
		}
		break;
	}
	const cmd = baseOf(words[wi] ?? "");
	let args = words.slice(wi + 1);
	if ((args[0] ?? "") === "--") args = args.slice(1);
	// Full printf/echo -e escape decoding: octal (\057, \0NNN), hex (\xHH), unicode, \a\b\e\f\v etc, and \c termination for %b. dequotedValue would strip backslashes first, so strip only surrounding quotes here.
	// Segment-aware dequoting: remove only quote delimiters, preserving characters quoted inside the opposite quote type (`'"/opt/homebrew/bin/"bun'`, `'a'"b"'`). Greedy leading/trailing stripping mangles such operands before destination resolution.
	const stripQ = (s: string): string => {
		const t = s.trim();
		let out = "";
		let q = "";
		for (let i = 0; i < t.length; i++) {
			const c = t[i] ?? "";
			if (q) {
				if (c === q) q = "";
				else out += c;
				continue;
			}
			if (c === "'" || c === '"') {
				q = c;
				continue;
			}
			out += c;
		}
		return out;
	};
	const unesc = (s: string, stopAtC = false): string => {
		let out = "";
		for (let i = 0; i < s.length; i++) {
			const c = s[i] ?? "";
			if (c !== "\\") {
				out += c;
				continue;
			}
			const n = s[i + 1] ?? "";
			if (n === "") {
				out += "\\";
				break;
			}
			if (n === "c" && stopAtC) return out;
			if (n >= "0" && n <= "7") {
				let j = i + 1;
				let oct = "";
				while (j < s.length && oct.length < 3 && /[0-7]/.test(s[j] ?? "")) {
					oct += s[j];
					j++;
				}
				out += String.fromCharCode(Number.parseInt(oct, 8));
				i = j - 1;
				continue;
			}
			if (n === "x") {
				let j = i + 2;
				let hex = "";
				while (j < s.length && hex.length < 2 && /[0-9a-fA-F]/.test(s[j] ?? "")) {
					hex += s[j];
					j++;
				}
				if (hex) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i = j - 1;
				} else out += "x";
				continue;
			}
			if (n === "u" || n === "U") {
				const len = n === "u" ? 4 : 8;
				const hex = s.slice(i + 2, i + 2 + len);
				if (/^[0-9a-fA-F]+$/.test(hex)) {
					const cp = Number.parseInt(hex, 16);
					out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
					i += 1 + len;
					continue;
				}
			}
			const map: Record<string, string> = {
				n: "\n",
				t: "\t",
				r: "\r",
				a: "\x07",
				b: "\b",
				f: "\f",
				v: "\v",
				e: "\x1b",
				"\\": "\\",
			};
			out += map[n] ?? n;
			i++;
		}
		return out;
	};
	// base64/head -c substitutions over a literal file (D=$(base64 -d file), D=$(head -c N file)) resolve to the file content (decoded for base64). Selector-dependent awk/sed/tr substitutions (D=$(awk '{print $2}' dirfile), D=$(sed -n '2p' dirfile)) must stay unresolved (whole): evaluating them to the first field/line regardless of the program would hide a trusted-binary destination behind a benign first token.
	if (["base64", "head"].includes(cmd)) {
		const cFlag = args.findIndex((a) => /^-c/.test(a ?? ""));
		const fileArg =
			[...args]
				.reverse()
				.find(
					(a) =>
						a &&
						!/^-/.test(a) &&
						!/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) &&
						!/[{}/]/.test(a) &&
						a !== "-",
				) ?? "";
		const f2 = stripQ(fileArg);
		if (f2.length > 0 && !/[$`;|&<>]/.test(f2)) {
			try {
				const text = readBoundedRegularFile(isAbsolute(f2) ? f2 : resolve(pwd, f2), 4096);
				if (text !== null) {
					if (cmd === "head" && cFlag >= 0) {
						const m2 = /^-c\s*(\d+)$|^-c(\d+)$/.exec(args[cFlag] ?? "");
						const n2 = m2 ? Number(m2[1] ?? m2[2]) : 0;
						if (
							n2 > 0 &&
							args.every(
								(a) =>
									!/^-/.test(a ?? "") ||
									/^-c\s*\d+$/.test(a ?? "") ||
									/^-c\d+$/.test(a ?? "") ||
									a === "--",
							)
						)
							return text.slice(0, n2).replace(/[\r\n]+$/, "");
					} else if (
						cmd === "base64" &&
						args.some((a) => a === "-d" || a === "--decode" || /^-[A-Za-z]*d/.test(a ?? ""))
					)
						return Buffer.from(text.replace(/\s+/g, ""), "base64")
							.toString("utf8")
							.replace(/[\r\n]+$/, "");
				}
			} catch {
				return whole;
			}
		}
		if (cmd !== "head") return whole;
	}
	// Plain `cat <literal-file>` / `head -n1 <literal-file>` substitutions (D=$(cat /tmp/dir)): read the named file so the destination resolves to its contents; any other shape stays literal for fail-closed handling downstream.
	if (cmd === "cat" || cmd === "head") {
		// `cat` concatenates every operand in order (head prints per-file headers for multiple files, so multi-operand head stays literal/fail-closed).
		const files = args.filter((a) => !/^-/.test(a ?? "") && a !== "--").map((a) => stripQ(a));
		if (
			files.length > 0 &&
			files.every((f) => f.length > 0 && f !== "-" && !/[$`;|&<>]/.test(f)) &&
			args.every((a) => !/^-/.test(a ?? "") || /^-(n\s*1|1|--)$/.test(a ?? "") || a === "--")
		) {
			const readBounded = (f: string): string => {
				const text = readBoundedRegularFile(isAbsolute(f) ? f : resolve(pwd, f), 4096);
				if (text === null) throw new Error("unreadable");
				return text;
			};
			try {
				if (cmd === "cat")
					return files
						.map((f) => readBounded(f))
						.join("")
						.replace(/[\r\n]+$/, "");
				if (files.length === 1) return readBounded(files[0] ?? "").split("\n")[0] ?? "";
				return whole;
			} catch {
				return whole;
			}
		}
		return whole;
	}
	if (cmd !== "echo" && cmd !== "printf") return whole;
	if (cmd === "echo") {
		let interp = false;
		while (args.length > 0 && /^-[neE]+$/.test(args[0] ?? "")) {
			if ((args[0] ?? "").includes("e")) interp = true;
			args = args.slice(1);
		}
		if ((args[0] ?? "") === "--") args = args.slice(1);
		const joined = args.map((a) => stripQ(a)).join(" ");
		return interp ? unesc(joined) : joined;
	}
	const format = unesc(stripQ(args[0] ?? ""));
	const vals = args.slice(1).map((a) => stripQ(a));
	let out = "";
	let vi = 0;
	for (let fi = 0; fi < format.length; fi++) {
		const ch = format[fi] ?? "";
		if (ch !== "%") {
			out += ch;
			continue;
		}
		const m = /^%[-+ #0]*\d*(?:\.\d+)?([sdib%])/.exec(format.slice(fi));
		if (!m) {
			out += "%";
			continue;
		}
		fi += m[0].length - 1;
		const conv = m[1] ?? "";
		if (conv === "%") {
			out += "%";
			continue;
		}
		const val = vals[vi++] ?? "";
		out +=
			conv === "s"
				? val
				: conv === "b"
					? unesc(val, true)
					: conv === "d" || conv === "i"
						? String(Number.parseInt(val, 10) || 0)
						: val;
	}
	return out;
}
/** Replace every evaluable echo/printf command substitution in `s`; other substitutions stay literal. */
function evaluateSubstitutions(s: string, pwd: string = process.cwd()): string {
	return s
		.replace(/\$\(\s*([^()]*)\)/g, (whole: string, inner: string) =>
			evaluateEchoPrintf(inner, whole, pwd),
		)
		.replace(/`([^`]*)`/g, (whole: string, inner: string) => evaluateEchoPrintf(inner, whole, pwd));
}

/** Expand $PWD/$HOME/~/, $VAR/${VAR} (from `vars`, then process.env) and ${VAR:-def}/${VAR-def}/${VAR:=def}/${VAR:+alt}/${VAR+alt}/${VAR:?err} forms against `pwd`. Unknown plain vars stay literal so resolution never collapses onto a wrong path. */
function expandShellValue(
	v: string,
	pwd: string,
	homeOverride?: string,
	vars?: ReadonlyMap<string, string>,
): string {
	const home = vars?.get("HOME") ?? homeOverride ?? homedir();
	let out = v
		.trim()
		.replace(/^['"]+/, "")
		.replace(/['"]+$/, "")
		.trim();
	// Same-command assignments win for HOME/PWD too (HOME=/tmp/evil make -C $HOME/proj must probe /tmp/evil), matching expandedPathValues' shellVars-first lookup.
	const lookup = (name: string): string | undefined =>
		vars?.has(name)
			? vars.get(name)
			: name === "PWD"
				? pwd
				: name === "HOME"
					? home
					: process.env[name];
	const expandBraced = (s: string): string => {
		let prev = "";
		let cur = s;
		for (let depth = 0; depth < 8 && cur !== prev; depth++) {
			prev = cur;
			cur = cur.replace(/\$\{([^}]+)\}/g, (whole, inner: string) => {
				const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:=|=|:\+|\+|:\?|\?)(.*))?$/s.exec(inner);
				if (!m) return whole;
				const name = m[1] ?? "";
				const op = m[2] ?? "";
				const word = m[3] ?? "";
				const val = lookup(name);
				const unset = val === undefined;
				const empty = unset || val === "";
				if (!op) return unset ? whole : (val ?? "");
				if (op === ":-" || op === ":=") return empty ? expandBraced(word) : (val ?? "");
				if (op === "-" || op === "=") return unset ? expandBraced(word) : (val ?? "");
				if (op === ":+") return empty ? "" : expandBraced(word);
				if (op === "+") return unset ? "" : expandBraced(word);
				if (op === ":?") return empty ? "" : (val ?? "");
				if (op === "?") return unset ? "" : (val ?? "");
				return whole;
			});
			cur = cur.replace(
				/\$([A-Za-z_][A-Za-z0-9_]*)/g,
				(whole, name: string) => lookup(name) ?? whole,
			);
			cur = evaluateSubstitutions(cur, pwd);
		}
		return cur;
	};
	out = expandBraced(out);
	if (out === "~") out = home;
	else if (out.startsWith("~/")) out = join(home, out.slice(2));
	return out;
}
/** True when a value still carries an unexpanded shell expansion (a prior-session variable absent from this process's env, or an unresolved substitution) after `expandShellValue`: the real path is unknowable here, so probe operands carrying one fail closed instead of probing a nonsense literal path. */
function hasUnresolvedShellExpansion(v: string): boolean {
	return /\$(?:[A-Za-z_][A-Za-z0-9_]*|\d+|\{|\()/.test(v) || /`/.test(v);
}
/** Assignments (`D=/tmp/evil`, `export D=...`) anywhere in `text`, in order, expanded against prior assignments, so operands through same-command variables resolve to the path the shell would use. */
function shellVarAssignments(
	text: string,
	pwd: string,
	homeOverride?: string,
): Map<string, string> {
	const vars = new Map<string, string>();
	const re =
		/(?:^|[\s;|&]|\bexport\s+|\blocal\s+|\bdeclare\s+(?:-\w+\s+)*|\breadonly\s+)([A-Za-z_][A-Za-z0-9_]*)([+]?)=(\$\([^()]*\)|`[^`]*`|"[^"]*"|'[^']*'|[^\s;|&]+)/g;
	for (const m of text.matchAll(re)) {
		const name = m[1] ?? "";
		const append = (m[2] ?? "") === "+";
		const raw = m[3] ?? "";
		if (name.length > 0) {
			const expanded = expandShellValue(raw, pwd, homeOverride, vars);
			vars.set(name, append ? `${vars.get(name) ?? process.env[name] ?? ""}${expanded}` : expanded);
		}
	}
	return vars;
}
/** Cumulative assignment snapshots in order: a later reassignment (or a prefix assignment on the using segment, which the shell expands against the earlier value) must not hide the value a word actually expands to, so callers also try every historical snapshot. */
function shellVarAssignmentSnapshots(
	text: string,
	pwd: string,
	homeOverride?: string,
): Map<string, string>[] {
	const vars = new Map<string, string>();
	const snaps: Map<string, string>[] = [];
	const re =
		/(?:^|[\s;|&]|\bexport\s+|\blocal\s+|\bdeclare\s+(?:-\w+\s+)*|\breadonly\s+)([A-Za-z_][A-Za-z0-9_]*)([+]?)=(\$\([^()]*\)|`[^`]*`|"[^"]*"|'[^']*'|[^\s;|&]+)/g;
	for (const m of text.matchAll(re)) {
		const name = m[1] ?? "";
		const append = (m[2] ?? "") === "+";
		const raw = m[3] ?? "";
		if (name.length > 0) {
			const expanded = expandShellValue(raw, pwd, homeOverride, vars);
			vars.set(name, append ? `${vars.get(name) ?? process.env[name] ?? ""}${expanded}` : expanded);
			if (snaps.length < 64) snaps.push(new Map(vars));
		}
	}
	return snaps;
}
/** Bounded memo for assignment/snapshot scans of one command text: `expandedPathValues` runs per candidate token with the same text, so rescanning it per token (with a whole-Map copy per assignment, capped in `shellVarAssignmentSnapshots`) is quadratic on attacker-controlled input. */
const shellVarScanCache = new Map<
	string,
	{ vars: Map<string, string>; snaps: Map<string, string>[] }
>();
function shellVarScan(
	text: string,
	pwd: string,
): { vars: Map<string, string>; snaps: Map<string, string>[] } {
	const key = `${pwd}\0${text}`;
	const hit = shellVarScanCache.get(key);
	if (hit) {
		shellVarScanCache.delete(key);
		shellVarScanCache.set(key, hit);
		return hit;
	}
	const scan = {
		vars: shellVarAssignments(text, pwd),
		snaps: shellVarAssignmentSnapshots(text, pwd),
	};
	if (shellVarScanCache.size >= 4) {
		const first = shellVarScanCache.keys().next().value;
		if (first !== undefined) shellVarScanCache.delete(first);
	}
	shellVarScanCache.set(key, scan);
	return scan;
}
/** Expand command text segment-by-segment in shell order: standalone assignments commit for later segments, while a prefix assignment (`D=/tmp/benign cp $D/bun`) does not affect its own segment's words (expanded against the prior value). Both expansions of a prefix segment are emitted so conservative probes of the prefix value still run. */
function expandShellTextOrdered(text: string, pwd: string, homeOverride?: string): string {
	const parts = text.split(/([;\n]|&&|\|\|)/);
	const vars = new Map<string, string>();
	const out: string[] = [];
	for (const part of parts) {
		if (part === ";" || part === "\n" || part === "&&" || part === "||") {
			out.push(part);
			continue;
		}
		if (part.length === 0) continue;
		const toks = shellWordsQuoteAware(part);
		let i = 0;
		while (
			i < toks.length &&
			[
				"!",
				"time",
				"command",
				"builtin",
				"do",
				"then",
				"else",
				"elif",
				"if",
				"while",
				"until",
				"{",
				"(",
			].includes((toks[i] ?? "").toLowerCase())
		)
			i++;
		let exportForm = false;
		if (
			["export", "local", "declare", "readonly", "typeset"].includes((toks[i] ?? "").toLowerCase())
		) {
			exportForm = true;
			i++;
			while (i < toks.length && (toks[i] ?? "").startsWith("-")) i++;
		}
		const assigns: { name: string; raw: string; append: boolean }[] = [];
		while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(toks[i] ?? "")) {
			const t = toks[i] ?? "";
			const eq = t.indexOf("=");
			const lhs = t.slice(0, eq);
			assigns.push({
				name: lhs.replace(/\+$/, ""),
				raw: t.slice(eq + 1),
				append: lhs.endsWith("+"),
			});
			i++;
		}
		const hasCommand = i < toks.length;
		if (assigns.length > 0 && !hasCommand) {
			for (const a of assigns) {
				const expanded = expandShellValue(a.raw, pwd, homeOverride, vars);
				vars.set(
					a.name,
					a.append ? `${vars.get(a.name) ?? process.env[a.name] ?? ""}${expanded}` : expanded,
				);
			}
			out.push(expandShellValue(part, pwd, homeOverride, vars));
		} else if (assigns.length > 0 && hasCommand && !exportForm) {
			const prefixVars = new Map(vars);
			for (const a of assigns) {
				const expanded = expandShellValue(a.raw, pwd, homeOverride, vars);
				prefixVars.set(
					a.name,
					a.append
						? `${prefixVars.get(a.name) ?? vars.get(a.name) ?? process.env[a.name] ?? ""}${expanded}`
						: expanded,
				);
			}
			out.push(
				expandShellValue(part, pwd, homeOverride, vars) +
					";" +
					expandShellValue(part, pwd, homeOverride, prefixVars),
			);
		} else {
			out.push(expandShellValue(part, pwd, homeOverride, vars));
		}
	}
	return out.join("");
}
function capturedEnvValues(text: string, name: string): string[] {
	const vals: string[] = [];
	const re = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)'|([^\\s;|&]+))`, "g");
	for (const m of text.matchAll(re)) {
		const v = (m[1] ?? m[2] ?? m[3] ?? "").trim();
		if (v.length > 0) vals.push(v);
	}
	return vals;
}
/** Resolve captured env values against candidate shell cwds, expanding $PWD per base, so relative ../evil or $PWD/evil resolves under the post-cd cwd the launched tool sees, never the checker process cwd. */
function resolveCapturedValues(values: string[], bases: string[], homes?: string[]): string[] {
	const out: string[] = [];
	for (const v of values)
		for (const base of bases) {
			const b = base.length > 0 ? base : process.cwd();
			for (const homeOverride of homes && homes.length > 0 ? homes : [undefined]) {
				const e = expandShellValue(v, b, homeOverride);
				if (e.length === 0) continue;
				const r = isAbsolute(e) ? resolve(e) : resolve(b, e);
				if (!out.includes(r)) out.push(r);
			}
		}
	return out;
}
function expandGlobPath(pattern: string): string[] {
	if (!pattern.includes("*") && !pattern.includes("?")) return [pattern];
	const segs = pattern.split("/");
	let cur: string[] = [pattern.startsWith("/") ? "/" : "."];
	const start = pattern.startsWith("/") ? 1 : 0;
	for (let i = start; i < segs.length; i++) {
		const seg = segs[i] ?? "";
		const next: string[] = [];
		for (const dir of cur) {
			if (seg.includes("*") || seg.includes("?")) {
				let names: string[] = [];
				try {
					names = readdirSync(dir);
				} catch {
					continue;
				}
				const re = new RegExp(
					`^${seg
						.replace(/[.+^${}()|[\]\\]/g, "\\$&")
						.replace(/\*/g, ".*")
						.replace(/\?/g, ".")}$`,
				);
				for (const n of names) if (re.test(n)) next.push(join(dir, n));
			} else next.push(join(dir, seg));
		}
		cur = next;
		if (cur.length > 64) break;
	}
	return cur.slice(0, 64);
}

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
	if (tokens.some((token) => token === "shell" || token === "bash" || token === "zsh")) return true;
	// Single-token compounds with no separator to tokenise (`runshell` after a host lowercases `runShell`, `shellrunner`, `customshell`): a shell/bash/zsh substring in the sole token is still a shell-like name.
	const sole = tokens.length === 1 ? (tokens[0] ?? "") : "";
	return (
		sole.length > 0 && (sole.includes("shell") || sole.includes("bash") || sole.includes("zsh"))
	);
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

/** dev+inode identity of `p` (stat follows symlinks), or null when it cannot be stat'ed. */
function inodeKeyOf(p: string): string | null {
	try {
		const s = statSync(p);
		return `${s.dev}:${s.ino}`;
	} catch {
		return null;
	}
}

/** Every file inode under PLUGIN_ROOT, built once per process: a hardlink alias outside the tree shares its target's dev+inode while its realpath stays outside, so lexical/realpath/readlink resolution alone never flags a Write through it (F-7). Bounded walk; unreadable entries are skipped. */
let pluginFileInodesCache: ReadonlySet<string> | null = null;
function pluginFileInodes(): ReadonlySet<string> {
	if (pluginFileInodesCache) return pluginFileInodesCache;
	const keys = new Set<string>();
	const stack = [PLUGIN_ROOT];
	let budget = 10_000;
	while (stack.length > 0 && budget-- > 0) {
		const dir = stack.pop() ?? "";
		let entries: Dirent<string>[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries as unknown as Array<{
			name: string;
			isDirectory(): boolean;
			isFile(): boolean;
			isSymbolicLink(): boolean;
		}>) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== ".git" && entry.name !== "node_modules") stack.push(full);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				const k = inodeKeyOf(full);
				if (k) keys.add(k);
			}
		}
	}
	pluginFileInodesCache = keys;
	return keys;
}

/** Inodes of the trusted bun/rtk entries (stat follows a trusted-dir symlink into Cellar, so a hardlink to the Cellar file matches too), and with `anyName`, of every file in the trusted/fallback bin dirs (F-7). Built once per process. */
let trustedBinaryInodesCache: ReadonlySet<string> | null = null;
let trustedAnyInodesCache: ReadonlySet<string> | null = null;
function trustedFileInodes(anyName: boolean): ReadonlySet<string> {
	if (anyName && trustedAnyInodesCache) return trustedAnyInodesCache;
	if (!anyName && trustedBinaryInodesCache) return trustedBinaryInodesCache;
	const keys = new Set<string>();
	const dirs = [...TRUSTED_BIN_DIRS, ...fallbackBinDirs()];
	if (!anyName) {
		for (const d of dirs)
			for (const n of ["bun", "rtk"]) {
				const k = inodeKeyOf(join(d, n));
				if (k) keys.add(k);
			}
		trustedBinaryInodesCache = keys;
	} else {
		let budget = 20_000;
		for (const d of dirs) {
			let entries: Dirent<string>[];
			try {
				entries = readdirSync(d, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries as unknown as Array<{
				name: string;
				isDirectory(): boolean;
				isFile(): boolean;
				isSymbolicLink(): boolean;
			}>) {
				if (budget-- <= 0) break;
				if (entry.isDirectory()) continue;
				const k = inodeKeyOf(join(d, entry.name));
				if (k) keys.add(k);
			}
		}
		trustedAnyInodesCache = keys;
	}
	return keys;
}

/** True when `candidate` is an existing file with more than one link sharing a dev+inode with the plugin tree (`inPlugin`) or a trusted binary (`inPlugin` false): writing through such a hardlink alias outside the tree truncates the shared inode, preserving owner/mode (F-7). */
function isHardlinkAlias(candidate: string, inPlugin: boolean, anyName = false): boolean {
	try {
		const s = statSync(candidate);
		if (s.nlink <= 1) return false;
		return (inPlugin ? pluginFileInodes() : trustedFileInodes(anyName)).has(`${s.dev}:${s.ino}`);
	} catch {
		return false;
	}
}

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
	// Create/update/put-style writers (`create`, `create_file`, `update_file`, `put`, `file_put`): the destination semantics are the same however the host spells the verb, so a bare `create`/`put` tool aimed at this tree is write-like too.
	if (tokens.some((t) => t === "create" || t === "update" || t === "put" || t === "replace"))
		return true;
	// Patch/save/overwrite/append writers (`apply_patch`, `patch_file`, `save_file`, `overwrite_file`, `append_file`): same destination semantics, so their path fields are checked like any other write.
	if (tokens.some((t) => t === "patch" || t === "save" || t === "overwrite" || t === "append"))
		return true;
	// Destination-bearing copy/move/rename/insert tools (`copy_file`, `move_file`, `rename`, `insert_file`, `cp`/`mv`-style hosts): the destination field must be checked like any write path, or a copy onto this tree executes unchecked.
	if (tokens.some((t) => t === "copy" || t === "move" || t === "rename" || t === "insert"))
		return true;
	// Single-token compounds with no separator to tokenise.
	return (
		joined.startsWith("write") ||
		joined.startsWith("multiedit") ||
		joined.startsWith("notebookedit") ||
		joined.startsWith("patch") ||
		joined.startsWith("save") ||
		joined.startsWith("overwrite") ||
		joined.startsWith("append") ||
		joined.startsWith("copy") ||
		joined.startsWith("move") ||
		joined.startsWith("rename") ||
		joined.startsWith("insert") ||
		joined.endsWith("write") ||
		joined.endsWith("edit") ||
		joined.endsWith("patch") ||
		joined.endsWith("save") ||
		joined.endsWith("copy") ||
		joined.endsWith("move") ||
		joined.endsWith("rename") ||
		joined.endsWith("insert")
	);
}

/** Dequoted, escape-resolved form of one shell word or whole path value. ANSI-C quoting (`$'\x2f...'`, `$'\n'`/`$'\u0041'`/`$'\141'`) is decoded first, so an encoded plugin path resolves like its literal form. */
function dequotedValue(raw: string): string {
	let value = raw.trim().replace(/\$'((?:\\.|[^'\\])*)'/g, (_m, body: string) =>
		body.replace(
			/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|c.|[0-7]{1,3}|.)/g,
			(_e, esc: string) => {
				if (esc.startsWith("x") || esc.startsWith("u") || esc.startsWith("U"))
					return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
				if (esc.startsWith("c") && esc.length === 2)
					return String.fromCharCode(esc.charCodeAt(1) & 31);
				if (/^[0-7]{1,3}$/.test(esc)) return String.fromCharCode(Number.parseInt(esc, 8));
				switch (esc) {
					case "n":
						return "\n";
					case "t":
						return "\t";
					case "r":
						return "\r";
					case "a":
						return "\x07";
					case "b":
						return "\b";
					case "f":
						return "\f";
					case "v":
						return "\v";
					case "e":
						return "\x1b";
					default:
						return esc;
				}
			},
		),
	);
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	)
		value = value.slice(1, -1);
	return value.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
}

const PLUGIN_SENSITIVE_PATHS = [
	"hooks/muse-pre-tool",
	"hooks/muse-prompt",
	"src/host/muse-cli",
	"src/host/muse",
	"src/core.ts",
	".muse-plugin/plugin.json",
] as const;

const PLUGIN_SENSITIVE_BASENAMES: ReadonlySet<string> = new Set([
	"muse-pre-tool",
	"muse-prompt",
	"plugin.json",
	"integrity.sha256",
	"core.ts",
	"muse-cli.ts",
	"muse.ts",
	"omp.ts",
	"contract.ts",
	"fake-host.ts",
	"types.ts",
	"index.ts",
	"budget.ts",
	"compress.ts",
	"estimate.ts",
	"flags.ts",
	"graph.ts",
	"ledger.ts",
	"pointer.ts",
	"redact.ts",
	"refresh.ts",
	"remote-sink.ts",
	"shared-cache.ts",
	"skim.ts",
	"bounded-set.ts",
]);

/** Basenames that exist (as shipped) essentially only in this plugin, so a decoded form naming one is a sensitive target. All other sensitive basenames are generic (`index.ts`, `types.ts`, `muse.ts`, `core.ts`, ...) and occur in any project. */
const UNIQUE_PLUGIN_BASENAMES: ReadonlySet<string> = new Set([
	"muse-pre-tool",
	"muse-prompt",
	"muse-cli.ts",
	"integrity.sha256",
	"plugin.json",
]);

/** True when a relative path (the part after an unknown `$VAR`, case/`\` folded) names this tree's own layout. F-7: only uniquely-plugin paths/basenames count here — generic `src/…` prefixes and generic basenames (`index.ts`, `core.ts`, `types.ts`, `muse.ts`, …) occur in any project, so `src/core.ts` from an unrelated cwd must not flag on the fragment alone; resolution against the actual cwd/base (resolvesUnderPluginRoot) still catches a real plugin-tree target. */
function isPluginSensitiveRelativePath(rawRest: string): boolean {
	const rest = rawRest.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "").toLowerCase();
	if (rest.length === 0) return false;
	const first = rest.split("/")[0] ?? "";
	if (first === "hooks" || first === ".muse-plugin") return true;
	if (first === "src" && (rest.startsWith("src/host/") || rest === "src/host")) return true;
	if (
		PLUGIN_SENSITIVE_PATHS.some(
			(s) =>
				UNIQUE_PLUGIN_BASENAMES.has(s.split("/").pop() ?? "") &&
				(rest === s || rest.startsWith(`${s}/`) || rest.startsWith(`${s}.`)),
		)
	)
		return true;
	const last = rest.split("/").pop() ?? "";
	return UNIQUE_PLUGIN_BASENAMES.has(last);
}

/** Expanded spellings of one path value: `file://` stripped, leading `~`/`~user` expanded (current user via the passwd/home dir, other users under both Linux and macOS home roots), and `$VAR`/`${VAR}` expanded from the environment (`$HOME` falls back to the home dir, `$PWD` to `base`, `$PLUGIN_ROOT` to this tree). An unset variable stays literal in its candidate, so it cannot silently match, but the stripped-variable candidate still catches a suffix planted after it. A variable known to the shell session but not this process (e.g. `$WORKSPACE/hooks/muse-pre-tool`) also yields the plugin-root/cwd-joined suffix after it when that suffix names this tree, so the unknown prefix cannot hide a plugin-internal target. */
function expandedPathValues(raw: string, base: string, commandText?: string): string[] {
	let value = dequotedValue(raw);
	if (value.startsWith("file://")) {
		value = value.slice("file://".length);
		if (value.startsWith("localhost/")) value = value.slice("localhost".length);
	}
	const home = homedir();
	const scan =
		commandText !== undefined && commandText.length > 0
			? shellVarScan(commandText, base)
			: undefined;
	const shellVars = scan?.vars;
	const shellVarHistory = scan?.snaps ?? [];
	let values = [value];
	const tilde = /^~([^/\\]*)(.*)$/.exec(value);
	if (tilde) {
		const user = tilde[1] ?? "";
		const rest = tilde[2] ?? "";
		let currentUser = "";
		try {
			currentUser = userInfo().username;
		} catch {
			currentUser = process.env.USER ?? "";
		}
		values =
			user === "" || user === currentUser
				? [join(home, rest.replace(/^[/\\]+/, ""))]
				: [`/home/${user}${rest}`, `/Users/${user}${rest}`];
	}
	return values.flatMap((candidate) => {
		const expand = (input: string, replaceUnknown: boolean): string => {
			const lookup = (name: string): { known: boolean; present: boolean; value: string } => {
				if (shellVars?.has(name))
					return { known: true, present: true, value: shellVars.get(name) ?? "" };
				if (name === "PLUGIN_ROOT") return { known: true, present: true, value: PLUGIN_ROOT };
				if (name === "PWD") return { known: true, present: true, value: base };
				if (name === "HOME") return { known: true, present: true, value: home };
				if (/^[A-Za-z_]/.test(name) && typeof process.env[name] === "string")
					return { known: true, present: true, value: process.env[name] as string };
				return { known: false, present: false, value: "" };
			};
			return input.replace(
				/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!_-])/g,
				(_m, braced: string | undefined, plain: string | undefined) => {
					if (braced === undefined) {
						const name = plain ?? "";
						const lk = lookup(name);
						return lk.known ? lk.value : replaceUnknown ? "" : `$${name}`;
					}
					const parsed = /^([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!_-])([\s\S]*)$/.exec(braced);
					if (!parsed) return replaceUnknown ? "" : _m;
					const name = parsed[1] ?? "";
					const oper = parsed[2] ?? "";
					const lk = lookup(name);
					const wordExpand = (w: string): string => expand(dequotedValue(w), replaceUnknown);
					if (oper === "") return lk.known ? lk.value : replaceUnknown ? "" : `$${name}`;
					const def = /^(:-|:=|:\+|:\?|-|=|\+|\?)([\s\S]*)$/.exec(oper);
					if (def) {
						const op = def[1] ?? "";
						const word = def[2] ?? "";
						const useValue = lk.known && (op.startsWith(":") ? lk.value !== "" : lk.present);
						if (op === ":-" || op === ":=" || op === "-" || op === "=")
							return useValue ? lk.value : wordExpand(word);
						if (op === ":+" || op === "+")
							return lk.known ? (useValue ? wordExpand(word) : "") : wordExpand(word);
						return lk.known ? lk.value : replaceUnknown ? "" : _m;
					}
					const slice = /^:(-?\d+)(?::(-?\d+))?$/.exec(oper);
					if (slice) {
						if (!lk.known) return replaceUnknown ? "" : _m;
						const rawStart = Number.parseInt(slice[1] ?? "0", 10);
						const start = rawStart < 0 ? Math.max(lk.value.length + rawStart, 0) : rawStart;
						if (slice[2] === undefined) return lk.value.slice(start);
						const rawLen = Number.parseInt(slice[2], 10);
						return lk.value.slice(start, rawLen >= 0 ? start + rawLen : lk.value.length + rawLen);
					}
					if (oper.startsWith("#") || oper.startsWith("%")) {
						if (!lk.known) return replaceUnknown ? "" : _m;
						const longest = oper.startsWith("##") || oper.startsWith("%%");
						const pat = oper.slice(longest ? 2 : 1);
						const v = lk.value;
						const lens = Array.from({ length: v.length + 1 }, (_, i) => i);
						if (longest) lens.reverse();
						for (const len of lens) {
							if (oper.includes("#")) {
								if (globSegmentMatches(pat, v.slice(0, len))) return v.slice(len);
							} else if (globSegmentMatches(pat, v.slice(v.length - len))) {
								return v.slice(0, v.length - len);
							}
						}
						return v;
					}
					if (oper.startsWith("/")) {
						const global = oper.startsWith("//");
						const body = oper.slice(global ? 2 : 1);
						const slash = body.indexOf("/");
						const pat = slash >= 0 ? body.slice(0, slash) : body;
						const repl = slash >= 0 ? body.slice(slash + 1) : "";
						if (!lk.known) return replaceUnknown ? wordExpand(repl) : _m;
						if (pat === "" || /[*?[]/.test(pat)) return lk.value;
						return global
							? lk.value.split(pat).join(wordExpand(repl))
							: lk.value.replace(pat, wordExpand(repl));
					}
					if (!lk.known) return replaceUnknown ? "" : _m;
					if (oper === "^") return lk.value.charAt(0).toUpperCase() + lk.value.slice(1);
					if (oper === "^^" || oper === "@U") return lk.value.toUpperCase();
					if (oper === ",") return lk.value.charAt(0).toLowerCase() + lk.value.slice(1);
					if (oper === ",," || oper === "@L") return lk.value.toLowerCase();
					if (oper === "@u") return lk.value.charAt(0).toUpperCase() + lk.value.slice(1);
					return lk.value;
				},
			);
		};
		const expanded = expand(candidate, false);
		const stripped = expand(candidate, true);
		const out = stripped === expanded ? [expanded] : [expanded, stripped];
		if (candidate.includes("$"))
			for (const snap of shellVarHistory) {
				const hist = candidate.replace(
					/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
					(m0, n1, n2) => {
						const nm = (n1 ?? n2 ?? "") as string;
						return snap.has(nm) ? (snap.get(nm) ?? "") : m0;
					},
				);
				if (hist !== candidate) {
					const he = expand(hist, false);
					if (!out.includes(he)) out.push(he);
					const hs = expand(hist, true);
					if (!out.includes(hs)) out.push(hs);
				}
			}
		for (const variant of [...out]) {
			const evaluated = evaluateSubstitutions(variant, base);
			if (evaluated !== variant && !out.includes(evaluated)) out.push(evaluated);
		}
		// Unknown-variable suffix: `$WORKSPACE/hooks/muse-pre-tool` (WORKSPACE set in the shell session, absent here) expands above to the literal and to `/hooks/muse-pre-tool`; neither resolves under the root from a workspace cwd. When the text after an unknown variable names this tree, also try that suffix joined to the plugin root and to `base`.
		for (const match of candidate.matchAll(
			/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
		)) {
			const name = (match[1] ?? match[2] ?? "") as string;
			if (name === "PLUGIN_ROOT" || name === "PWD" || name === "HOME") continue;
			if (shellVars?.has(name)) continue;
			if (typeof process.env[name] === "string" && (process.env[name] ?? "").length > 0) continue;
			const rest = candidate.slice((match.index ?? 0) + match[0].length);
			if (isPluginSensitiveRelativePath(rest)) {
				out.push(join(PLUGIN_ROOT, rest.replace(/^[/\\]+/, "")));
				out.push(join(base, rest.replace(/^[/\\]+/, "")));
			}
		}
		return out;
	});
}

/** One path segment glob-match (`*`/`?`/`[...]`, case-insensitive): a glob segment matches one literal segment. */
function globSegmentMatches(pattern: string, segment: string): boolean {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i] ?? "";
		if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else if (c === "[") {
			const close = pattern.indexOf("]", i + 1);
			if (close > i + 1) {
				let cls = pattern.slice(i + 1, close).replace(/\\/g, "\\\\");
				if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
				re += `[${cls}]`;
				i = close;
			} else re += "\\[";
		} else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	try {
		return new RegExp(re + "$", "i").test(segment);
	} catch {
		return false;
	}
}

/** Glob-shaped paths never literal-prefix-match PLUGIN_ROOT (`$HOME/` + `*` + `/plugins/omp-token-opt/hooks/muse-pre-tool`): a glob segment before a run matching a suffix of the root (then any remainder under it), a sensitive plugin-relative suffix preceded by a glob segment, or a sensitive basename preceded by a glob segment all resolve under the tree once the shell expands the glob. */
function globPathResolvesUnderPluginRoot(value: string, base: string): boolean {
	const rootSegs = PLUGIN_ROOT.toLowerCase()
		.split("/")
		.filter((s) => s.length > 0);
	const candidates = [
		resolve(base, value),
		isAbsolute(value) ? value : base.replace(/\/+$/, "") + "/" + value,
		value,
	];
	for (const cand of candidates) {
		const segs = cand
			.replace(/\\/g, "/")
			.split("/")
			.filter((s) => s.length > 0 && s !== ".");
		if (!segs.some((s) => /[*?[]/.test(s))) continue;
		// A tail match needs at least two root segments (never the basename alone, which a bare `*` in `ls */README.md` would match anywhere) and at least one literal-anchored glob segment (a pattern segment with a literal character matching that root segment, e.g. `omp-*`/`plugins`): a pure `*`/`?`/`[...]` segment matches any segment and is no evidence of this tree (`ls src/*/index.ts`, `ls */README.md` pass through).
		const anchoredGlobMatchesRoot = (pattern: string): boolean =>
			/[*?[]/.test(pattern) &&
			/[^*?[\]]/.test(pattern.replace(/\[[^\]]*\]/g, "")) &&
			rootSegs.some((rs) => globSegmentMatches(pattern, rs));
		for (let tailLen = Math.min(2, rootSegs.length); tailLen <= rootSegs.length; tailLen++) {
			const tail = rootSegs.slice(-tailLen);
			for (let start = 0; start + tailLen <= segs.length; start++) {
				const win = segs.slice(start, start + tailLen);
				if (!tail.every((rs, k) => globSegmentMatches(win[k] ?? "", rs))) continue;
				if (win.some((s, k) => anchoredGlobMatchesRoot(s) && globSegmentMatches(s, tail[k] ?? "")))
					return true;
				// Fully literal window equal to the tail (no glob at all in it) is an exact root suffix; a glob elsewhere in the path already gated this candidate.
				if (!win.some((s) => /[*?[]/.test(s)) && segs.some((s) => /[*?[]/.test(s))) return true;
			}
		}
		for (const sensitive of PLUGIN_SENSITIVE_PATHS) {
			const sensSegs = sensitive.split("/");
			if (segs.length < sensSegs.length) continue;
			const tailSegs = segs.slice(-sensSegs.length);
			if (!tailSegs.every((s, k) => globSegmentMatches(s, sensSegs[k] ?? ""))) continue;
			const prefixSegs = segs.slice(0, segs.length - sensSegs.length);
			// A pure-`*` prefix is evidence when it precedes a literal sensitive suffix AND the prefix also carries a literal plugin-root segment (e.g. $HOME/*/*/*/*/omp-token-opt/hooks/muse-pre-tool with HOME expanded): the shell expands the `*`s onto this tree.
			if (
				prefixSegs.some((s) => anchoredGlobMatchesRoot(s)) ||
				(prefixSegs.some((s) => /[*?[]/.test(s)) &&
					prefixSegs.some((s) => !/[*?[]/.test(s) && rootSegs.includes(s.toLowerCase()))) ||
				(prefixSegs.some((s) => /[*?[]/.test(s)) && tailSegs.some((s) => /[*?[]/.test(s)))
			)
				return true;
		}
		const last = (segs[segs.length - 1] ?? "").toLowerCase();
		if (
			segs.slice(0, -1).some((s) => anchoredGlobMatchesRoot(s)) &&
			([...PLUGIN_SENSITIVE_BASENAMES].some((b) => globSegmentMatches(last, b)) ||
				PLUGIN_SENSITIVE_BASENAMES.has(last))
		)
			return true;
	}
	return false;
}

/** True when the whole path `raw` resolves (against `base`, `~user`/`$VAR`-expanded, canonicalised where the target exists) to PLUGIN_ROOT or a path under it. */
function resolvesUnderPluginRoot(raw: string, base: string, commandText?: string): boolean {
	for (const value of expandedPathValues(raw, base, commandText)) {
		if (value.length === 0) continue;
		if (resolvesExpandedUnderPluginRoot(value, base)) return true;
	}
	return false;
}

function resolvesExpandedUnderPluginRoot(value: string, base: string): boolean {
	if (globPathResolvesUnderPluginRoot(value, base)) return true;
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
	// F-7: a hardlink outside the tree to a plugin file has an outside realpath but shares the target's dev+inode; a Write through it replaces the executed hook/source preserving owner/mode.
	for (const candidate of [lexical, canon]) {
		if (isHardlinkAlias(candidate, true)) return true;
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

/** `file://` stripped from a word/value (`file:///abs/p`, `file://localhost/abs/p`); other schemes are returned unchanged (callers drop them). */
function stripFileScheme(value: string): string {
	if (!value.startsWith("file://")) return value;
	let rest = value.slice("file://".length);
	if (rest.startsWith("localhost/")) rest = rest.slice("localhost".length);
	return rest;
}

/** Words of a shell command: split on whitespace and shell operators (so `>hooks/muse-pre-tool`, `cp a b|tee <path>`, and `$(cat <path>)` yield the path word), dequoted, plus the value after any `=` (`--output=<path>`, `DEST=<path>`). A `file://` word (or `=` value) is kept as its stripped absolute path so it can resolve under the plugin root; other `://` words (URLs) are still dropped, so `curl https://example.com/x.sh` never masquerades as a tree path. */
function shellTokens(command: string): string[] {
	const tokens: string[] = [];
	for (const word of command.split(/[\s|&;<>()`]+/)) {
		if (word.length === 0) continue;
		const rawToken = dequotedValue(word).replace(/[,;]+$/, "");
		if (rawToken.length === 0) continue;
		if (rawToken.startsWith("file://")) {
			const token = stripFileScheme(rawToken);
			if (token.length === 0) continue;
			tokens.push(token);
			const eq = token.indexOf("=");
			if (eq >= 0 && eq + 1 < token.length) tokens.push(stripFileScheme(token.slice(eq + 1)));
			continue;
		}
		if (rawToken.includes("://")) {
			// Only a `file://` value after `=` (`--dest=file:///abs/...`) is a local path; any other scheme word is a URL, dropped whole. Exception: a `://` in the part before `=` is a git config key with URL context (`git -c credential.https://example.com.helper=/tmp/evil`), not a URL operand -- keep the whole token (and its =value) so the inline git -c scan still sees the credential.*.helper key.
			const eq = rawToken.indexOf("=");
			const value = eq >= 0 ? rawToken.slice(eq + 1) : "";
			if (eq > 0 && rawToken.slice(0, eq).includes("://")) {
				tokens.push(rawToken);
				if (value.length > 0) tokens.push(stripFileScheme(value));
				continue;
			}
			if (value.startsWith("file://")) {
				const stripped = stripFileScheme(value);
				if (stripped.length > 0) tokens.push(stripped);
			}
			continue;
		}
		tokens.push(rawToken);
		const eq = rawToken.indexOf("=");
		if (eq >= 0 && eq + 1 < rawToken.length) tokens.push(stripFileScheme(rawToken.slice(eq + 1)));
		// Attached short-option values (`-C/opt/homebrew/bin`, `-P/opt/homebrew/bin`, `-o/opt/homebrew/bin/bun`, `-C${PLUGIN_ROOT}/src`): emit the value after the arg-taking letter as its own token, or destination scans see only the glued `-C/...` word and miss the trusted/plugin dir.
		if (!rawToken.startsWith("--") && rawToken.length > 2) {
			const am = /^-[A-Za-z]*[CPodOt](.+)$/.exec(rawToken);
			const av = am?.[1]?.replace(/^=/, "") ?? "";
			if (av.length > 0) tokens.push(stripFileScheme(av));
		}
	}
	return tokens;
}

/** Quote-aware shell words: whitespace inside quotes does not split a word (`cd "<dir with space>"` keeps the whole target), operators flush words, quotes/backslash escapes are resolved. Mirrors the tokeniser in gitPlantedConfigExecution; shellTokens splits before dequoting and truncated quoted cd targets. */
function shellWordsQuoteAware(text: string): string[] {
	const toks: string[] = [];
	let cur = "";
	let quote = "";
	let has = false;
	const flush = (): void => {
		if (has) toks.push(cur);
		cur = "";
		has = false;
	};
	for (let ci = 0; ci < text.length; ci++) {
		const ch = text[ci] ?? "";
		if (quote) {
			if (ch === quote) quote = "";
			else if (ch === "\\" && quote === '"' && ci + 1 < text.length) cur += text[++ci] ?? "";
			else cur += ch;
			has = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			has = true;
			continue;
		}
		if (ch === "\\" && ci + 1 < text.length) {
			cur += text[++ci] ?? "";
			has = true;
			continue;
		}
		if (/\s/.test(ch) || ";|&()<>".includes(ch)) {
			flush();
			continue;
		}
		cur += ch;
		has = true;
	}
	flush();
	return toks;
}

/** Raw path fragments carrying a command substitution (`/opt/homebrew/bin/$(echo bu[n])`, backtick form): shellTokens splits these at the parentheses, losing the trusted-dir prefix, so the destination scans additionally test each intact fragment. */
function substitutionFragments(text: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < text.length; i++) {
		const isSub =
			text.startsWith("$(", i) ||
			text.startsWith("<(", i) ||
			text.startsWith(">(", i) ||
			text[i] === "`";
		if (!isSub) continue;
		let start = i;
		while (start > 0 && !/[\s;|&<>()'"]/.test(text[start - 1] ?? "")) start--;
		let end: number;
		if (text[i] === "`") {
			const close = text.indexOf("`", i + 1);
			if (close < 0) continue;
			end = close + 1;
		} else {
			let depth = 0;
			let j = i + 1;
			for (; j < text.length; j++) {
				const c = text[j] ?? "";
				if (c === "(") depth++;
				else if (c === ")") {
					depth--;
					if (depth === 0) {
						j++;
						break;
					}
				}
			}
			if (depth !== 0) continue;
			end = j;
		}
		while (end < text.length && !/[\s;|&<>()'"]/.test(text[end] ?? "")) end++;
		const frag = text.slice(start, end);
		if (frag.length > 0 && !out.includes(frag)) out.push(frag);
		i = end - 1;
	}
	return out;
}

/** String values of a field, collected recursively through arrays and nested objects (bounded): a MultiEdit `edits:[{new_string:"…"}]` payload is content just like a top-level string, so the write/content scans must see nested strings, not only argv elements. */
function stringValues(raw: unknown): string[] {
	const out: string[] = [];
	const visit = (value: unknown, depth: number): void => {
		if (out.length >= 512) return;
		if (typeof value === "string") {
			out.push(value);
			return;
		}
		if (depth <= 0 || value === null || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, depth - 1);
		} else {
			for (const entry of Object.values(value as Record<string, unknown>)) visit(entry, depth - 1);
		}
	};
	visit(raw, 8);
	return out;
}

/**
 * True when this call would write this plugin's own source tree, in either of the two dangerous shapes:
 * (1) a write-like tool (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`, any spelling) whose path-valued field resolves under PLUGIN_ROOT - read-only and other known non-shell tools (Read/Grep, this plugin's own read_span/graph tools) carrying such a path are never flagged, honouring the write-like-only contract; and
 * (2) a shell-like, unknown, or delegation tool whose command field merely mentions the tree (`cp payload <root>/src/host/muse-cli.ts`, `echo ... > hooks/muse-pre-tool`, `sed -i ... <path>`, `bash ./setup.sh` run from the plugin root): any path-like word of the command resolving under PLUGIN_ROOT against `cwd` flags it, as does a whole command value that is itself such a path. Free-text fields (content/text/payload prose) are never scanned.
 * `cwd` resolves relative targets; absent/empty, the process cwd is used.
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
		"output",
		"newpath",
		"url",
		"location",
		"href",
		"pathname",
		"targeturi",
		"destinationuri",
		"desturi",
		"outputuri",
		"filepathuri",
		"src",
		"dst",
		"from",
		"to",
		"source",
		"sourcefile",
		"destfile",
	]);
	const isPathField = (field: string): boolean =>
		PATH_FIELDS_NORMALIZED.has(normalizedFieldName(field)) ||
		nameTokens(field).some((t) =>
			[
				"path",
				"uri",
				"url",
				"location",
				"href",
				"dest",
				"destination",
				"output",
				"target",
				"file",
				"filename",
				"pathname",
				"src",
				"dst",
				"from",
				"to",
				"source",
			].includes(t),
		);
	// Interpreter/direct execution of a script file: the script's contents were written earlier (free text in a Write) and are not in this command, so executing it can target the plugin tree at runtime even when no command token mentions it.
	const SCRIPT_EXT =
		/\.(?:sh|bash|zsh|py|pyc|js|mjs|cjs|ts|tsx|rb|pl|php|lua|swift|jl|scpt|applescript|ps1|psm1|bat|cmd|groovy|kts|scala|gdb|r|go|java|jar|class|csx|cmake|nu)$/i;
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
		"swift",
		"julia",
		"osascript",
		"gdb",
		"groovy",
		"rscript",
		"go",
		"java",
		"tsx",
		"ts-node",
		"pwsh",
		"powershell",
		"expect",
		"nu",
	]);
	// Runtimes whose first bare word can be a built-in subcommand rather than a script file: `bun test src` / `deno test` run the runtime's own test runner, never a cwd file named `test`, so that word is not script execution (a following script-shaped operand still is).
	const RUNTIME_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
		bun: new Set([
			"add",
			"remove",
			"update",
			"build",
			"dev",
			"start",
			"create",
			"init",
			"x",
			"repl",
			"upgrade",
			"publish",
			"link",
			"unlink",
			"pm",
			"cache",
			"config",
		]),
		deno: new Set([
			"test",
			"cache",
			"compile",
			"completions",
			"coverage",
			"doc",
			"eval",
			"fmt",
			"info",
			"uninstall",
			"upgrade",
			"lint",
			"lsp",
			"types",
			"vendor",
			"publish",
			"add",
			"remove",
			"check",
			"bench",
			"serve",
		]),
		// F-10: swift run/build/test/package load and execute a planted Package.swift manifest as Swift code, so they are not benign runtime subcommands; only repl/init stay benign (probes carry no positional).
		swift: new Set(["repl", "init"]),
		go: new Set([
			"run",
			"build",
			"version",
			"vet",
			"fmt",
			"mod",
			"generate",
			"exec",
			"tool",
			"doc",
			"env",
			"list",
			"fix",
			"clean",
			"download",
			"work",
		]),
	};
	const isInterpreterBase = (base: string): boolean =>
		INTERPRETERS.has(base) ||
		/^(?:python|pypy|micropython|ipython|ruby|perl|php|lua|node|nodejs|bun|deno|dash|ash|ksh|mksh|tclsh|sh|bash|zsh|swift|julia|osascript|gdb|groovy|rscript|pwsh|powershell|go|java|tsx|ts-node|nu|expect)\d*(?:\.\d+)*(?:-config)?$/.test(
			base,
		);
	// Wrapper prefixes that merely launch the real command, with the flags that consume a following value token: `timeout 5 cmd`, `timeout -k 2 5 cmd`, `sudo -u user cmd`, `env X=1 cmd`, `command cmd`, `exec cmd`, `nice -n 5 cmd`, `stdbuf -oL cmd`-style. `timeout` also consumes its duration operand.
	const WRAPPER_ARG_FLAGS: Record<string, ReadonlySet<string>> = {
		sudo: new Set([
			"-u",
			"--user",
			"-g",
			"--group",
			"-h",
			"--host",
			"-p",
			"--prompt",
			"-C",
			"--chdir",
			"-D",
			"--close-from",
			"-R",
			"--role",
			"-T",
			"--type",
			"-U",
			"--user",
		]),
		// `-S`/`--split-string` takes the NEXT token as the command string to split, so it must not consume it as a flag value: `env -S python3 setup` leaves `python3` as the command (F-3).
		env: new Set(["-u", "--unset", "-C", "--chdir"]),
		timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
		nice: new Set(["-n", "--adjustment"]),
		time: new Set(["-o", "--output", "-f", "--format"]),
		stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
		exec: new Set(["-a"]),
		command: new Set(),
		coproc: new Set(),
		nohup: new Set(),
		eval: new Set(),
		setsid: new Set(),
		busybox: new Set(),
		// Package-runner launchers (`npx tsx file`, `bunx tsx file`): the launched command follows, like a wrapper.
		npx: new Set(["-p", "--package", "--shell"]),
		bunx: new Set(["-p", "--package"]),
		uvx: new Set(["-p", "--package", "--from", "--with", "--with-editable", "--spec"]),
		parallel: new Set(["-j", "--jobs", "--joblog", "--colsep", "-a", "--argfile", "--header"]),
		watch: new Set(["-n", "--interval"]),
		ionice: new Set(["-c", "-n", "-p", "-u", "-t", "--class", "--classdata", "--priority"]),
		flock: new Set(["-w", "--timeout", "-E", "--conflict-exit-code", "-c", "--command"]),
		xargs: new Set(["-I", "-L", "-P", "-s", "-a", "-E", "-d", "-n"]),
		// systemd-run launches its command operand under a transient unit (`systemd-run [UNIT-OPTS] CMD`): treat it as a wrapper like sudo/env so the launched command is inspected in command position, including repeated -p/--property and timer/unit flags that consume the next token.
		"systemd-run": new Set([
			"-u",
			"--unit",
			"--description",
			"-p",
			"--property",
			"--slice",
			"--on-calendar",
			"--on-active-sec",
			"--on-boot-sec",
			"--on-startup-sec",
			"--on-unit-active-sec",
			"--on-unit-inactive-sec",
			"--on-failure-sec",
			"--on-success-sec",
			"--timer-property",
			"-E",
			"--environment",
			"--working-directory",
			// Separate-argument options absent from the list above (`systemd-run --service-type simple python3 /tmp/p.py`): without these stripWrappers/hasWrapperOnlyPrefix stop at the value and never see the launched interpreter in command position.
			"--service-type",
			"--uid",
			"--gid",
			"--nice",
			"--oom-score-adjust",
			"--cpu-weight",
			"--cpu-quota",
			"--runtime-max-sec",
			"--timeout-sec",
			"--machine",
			"-M",
			"--host",
			"-H",
			"--image",
			"--root-directory",
			"--bind",
			"--bind-ro",
			"--log-target",
			"--log-level",
			"--log-format",
			"--log-location",
			"--selinux-context",
			"--apparmor-profile",
			"--kill-mode",
		]),
	};
	const WRAPPERS: ReadonlySet<string> = new Set(Object.keys(WRAPPER_ARG_FLAGS));
	const isAssignment = (t: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t);
	const stripWrappers = (toks: string[]): number => {
		let i = 0;
		while (i < toks.length) {
			const tok = toks[i] ?? "";
			if (isAssignment(tok)) {
				i++;
				// shellTokens also emits the value after `=` as its own token (`X=1` -> `X=1`, `1`): skip that duplicate too, or it masquerades as the command word.
				const rhs = tok.slice(tok.indexOf("=") + 1);
				if (rhs.length > 0 && (toks[i] ?? "") === rhs) i++;
				continue;
			}
			const base = tokenBase(tok);
			if (!WRAPPERS.has(base)) break;
			i++;
			const argFlags = WRAPPER_ARG_FLAGS[base] ?? new Set<string>();
			const durationPending = base === "timeout";
			let flockLockPending = base === "flock";
			let afterSplit = false;
			while (i < toks.length) {
				const t = toks[i] ?? "";
				if (t === "--") {
					i++;
					break;
				}
				if ((base === "env" || base === "sudo") && isAssignment(t)) {
					i++;
					const rhs = t.slice(t.indexOf("=") + 1);
					if (rhs.length > 0 && (toks[i] ?? "") === rhs) i++;
					continue;
				}
				if (t.length > 1 && t.startsWith("-")) {
					const eq = t.indexOf("=");
					const flag = eq >= 0 ? t.slice(0, eq) : t;
					if (flag === "-c" || flag === "--command") flockLockPending = false;
					if (base === "env" && (flag === "-s" || flag === "--split-string")) afterSplit = true;
					// Short-flag clusters ending in an arg-taking char (`flock -xw 5 lk cmd`): the cluster consumes the next token as that flag's value.
					const clusterArg =
						base === "flock" && eq < 0 && /^-[a-z]*[wEc][a-z]*$/i.test(t) && /[wEc]$/i.test(t);
					if (eq >= 0 && argFlags.has(flag)) {
						// `--flag=value`: shellTokens also emits the value as its own token; skip that duplicate too, or it masquerades as the command word.
						i++;
						if ((toks[i] ?? "") === t.slice(eq + 1)) i++;
					} else if (
						!afterSplit &&
						eq < 0 &&
						((argFlags.has(flag) && t.length === flag.length) || clusterArg)
					)
						i += 2;
					else i++;
					continue;
				}
				if (flockLockPending) {
					i++;
					flockLockPending = false;
					break;
				}
				if (durationPending) {
					i++;
				}
				break;
			}
		}
		return i;
	};
	// Per-interpreter flags whose following token is a flag value, not the script positional. No-argument flags (`python3 -u/-B/-b/-d/-S/-E/-s/-I`, `ruby -w/-l`, `perl -l/-w`) must NOT skip the bare script positional (`python3 -u setup`); arg-taking flags differ per interpreter (`ruby -I lib`, `php -d k=v`, `bash -o nounset`), so a generic set would either skip a script or flag a flag value.
	const INTERP_ARG_FLAGS_BY_BASE: Record<string, ReadonlySet<string>> = {
		python: new Set(["-W", "-X"]),
		python3: new Set(["-W", "-X"]),
		node: new Set(["--loader", "--input-type", "--conditions", "--experimental-loader"]),
		bun: new Set(["--loader", "--input-type", "--conditions", "--experimental-loader"]),
		ruby: new Set(["-I", "-K", "-E", "--encoding", "-C"]),
		perl: new Set(["-I", "-C", "-D"]),
		php: new Set(["-d", "-c"]),
		bash: new Set(["-o", "+o", "-O"]),
		sh: new Set(["-o", "+o", "-O"]),
		zsh: new Set(["-o", "+o", "-O"]),
		osascript: new Set(["-l", "--language"]),
		julia: new Set(["--project", "-p", "--startup-file", "--load-path", "-L", "-t", "--threads"]),
		swift: new Set(["--package-path"]),
		gdb: new Set(["-ex", "--eval-command", "-x", "--command"]),
	};
	const GENERIC_INTERP_ARG_FLAGS: ReadonlySet<string> = new Set([
		"-W",
		"-X",
		"--loader",
		"--input-type",
		"--conditions",
	]);
	// Fail-closed marker for the depth/budget guards: when recursion stops, flag only when the unexamined remainder still carries an interpreter/dispatcher/script marker (incl. sh, make, awk, tar, xargs, find), never silently pass it.
	const SCRIPT_MARKER =
		/(?:\bpython\d*|\bpypy\d*|\bbash\d*|\bsh\b|\bzsh\b|\bfish\b|\bnode\b|\bbun\b|\bdeno\b|\bruby\d*|\bperl\d*|\bphp\b|\blua\d*|\btclsh\b|\bdash\b|\bash\b|\bksh\d*|\bgo\b|\bjava\b|\btsx\b|\bts-node\b|\bdotnet\b|\bcargo\b|\bpwsh\b|\bpowershell\b|\bnu\b|\bexpect\b|\bmake\b|\bgmake\b|\bawk\b|\bgawk\b|\bmawk\b|\bnawk\b|\btar\b|\bxargs\b|\bfind\b|\bcrontab\b|\bat\b|\bsystemd-run\b|\bsqlite3\b|\bgdb\b|\bpip\d*|\buv\b|\bgem\b|\bpoetry\b|\bpipx\b|\bconda\b|\bmise\b|\bdirenv\b|\bhg\b|\bssh\b|\bnpm\b|\bpnpm\b|\byarn\b|\bswift\b|\bjulia\b|\bosascript\b|\bpytest\b|\btox\b|\bnox\b|\bvite\b|\beslint\b|\bbazelisk\b|\bbazel\b|\bansible-playbook\b|\bpre-commit\b|\bcomposer\b|\bbundle\b|\bxcodebuild\b|\bbrew\b|\bvim\b|\bnvim\b|\bjust\b|\btask\b|\bninja\b|\bgradle\b|\bgradlew\b|\bmvn\b|\bmaven\b|\brsync\b|\bsystem\s*\(|\.sh\b|\.py\b|\.js\b|\.rb\b|\.pl\b|\.swift\b|\.jl\b|\.scpt\b|\.nu\b|\.tcl\b|\.go\b|\.java\b|\.jar\b|\.class\b|\.csx\b|\$\()/;
	const isScriptExecution = (
		text: string,
		depth = 0,
		budget: { calls: number; chars: number; cwd?: string; homes?: string[] } = {
			calls: 0,
			chars: 0,
		},
		cwd = "",
	): boolean => {
		// Depth caps nesting, but a flat command with many dispatchers (`find ... -exec ... -exec ...`) chains through suffix recursion at the same shallow depth, so a call/char budget bounds total work instead: past it, only flag when the remaining text still carries an interpreter/script marker (fail closed on the suspicious remainder, never hang the hook).
		budget.calls++;
		budget.chars += text.length;
		// The effective cwd rides the shared budget so every recursive call (substitutions, chained segments, do/then bodies, dispatcher suffixes) probes make/cmake/gradle build files under the caller's cwd, not process.cwd(); the segment loop below narrows it per `cd` target and restores it after.
		if (cwd.length > 0) budget.cwd = cwd;
		const effCwd = cwd.length > 0 ? cwd : (budget.cwd ?? "");
		// Resolve same-command assignments and ${VAR:-...} forms in operands before any probe tokenises them (`D=/tmp/evil; make -C $D`, `make -C ${HOME:-/tmp}/evil`): probes then see the path the shell would use, never a literal $D.
		text = expandShellTextOrdered(text, effCwd.length > 0 ? effCwd : process.cwd());
		if (depth > 64 || budget.calls > 256 || budget.chars > 262_144) {
			if (SCRIPT_MARKER.test(text.toLowerCase())) return true;
			for (const segB of text.split(/&&|\|\||[;\n\r]+|(?<!&)&(?!&)/)) {
				const toksB = shellWordsQuoteAware(segB);
				let bi = 0;
				while (bi < toksB.length) {
					const bt = toksB[bi] ?? "";
					const bl = bt.toLowerCase();
					if (
						[
							"!",
							"{",
							"(",
							"do",
							"then",
							"else",
							"elif",
							"if",
							"while",
							"until",
							"time",
							"command",
							"builtin",
						].includes(bl)
					) {
						bi++;
						continue;
					}
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(bt)) {
						bi++;
						continue;
					}
					if (bl === "env") {
						bi++;
						while (
							bi < toksB.length &&
							((toksB[bi] ?? "").startsWith("-") ||
								/^[A-Za-z_][A-Za-z0-9_]*=/.test(toksB[bi] ?? ""))
						)
							bi++;
						continue;
					}
					break;
				}
				const firstB = toksB[bi] ?? "";
				if (firstB.length > 0 && hasUnresolvedShellExpansion(firstB)) return true;
			}
			return false;
		}
		// Command/process substitutions and backticks: check the inner command, and replace the span with a `$SUBST` placeholder so an interpreter fed by it (`python3 $(cat setup)`, `bash <(cat setup)`) sees a dynamic operand instead of splitting the substitution away.
		const inners: string[] = [];
		let substituted = "";
		for (let p = 0; p < text.length; ) {
			if (text.startsWith("$(", p) || text.startsWith("<(", p)) {
				let depth = 0;
				let inner = "";
				let q = p + 2;
				for (; q < text.length; q++) {
					const ch = text[q] ?? "";
					if (ch === "(") depth++;
					else if (ch === ")") {
						if (depth === 0) break;
						depth--;
					}
					inner += ch;
				}
				inners.push(inner);
				substituted += " $SUBST ";
				p = q + 1;
				continue;
			}
			if (text[p] === "`") {
				const end = text.indexOf("`", p + 1);
				if (end > p) {
					inners.push(text.slice(p + 1, end));
					substituted += " $SUBST ";
					p = end + 1;
					continue;
				}
			}
			substituted += text[p] ?? "";
			p++;
		}
		if (inners.some((s) => isScriptExecution(s, depth + 1, budget))) return true;
		if (bunGlobalInstallRisky(effCwd.length > 0 ? effCwd : process.cwd(), text)) return true;
		{
			const qaAll = shellWordsQuoteAware(text);
			const qaLow = qaAll.map((t) => t.toLowerCase());
			const toolAt = qaLow.findIndex((t) =>
				["make", "gmake", "cmake", "npm", "pnpm", "yarn"].includes(tokenBase(t)),
			);
			if (toolAt >= 0) {
				const toolB = tokenBase(qaLow[toolAt] ?? "");
				const afterTool = qaLow.slice(toolAt + 1);
				const versOnly = afterTool.length > 0 && afterTool.every((t) => t.startsWith("-"));
				if (!versOnly) {
					const probeDirs: string[] = [];
					const base0 = effCwd.length > 0 ? effCwd : process.cwd();
					for (let qi = 0; qi < qaAll.length; qi++) {
						const qt = qaAll[qi] ?? "";
						const ql = qt.toLowerCase();
						const qm = /^(?:-c|--directory|--prefix|--dir|-s)(?:=(.*))?$/i.exec(ql);
						const isOperandFlag =
							toolB === "make" || toolB === "gmake"
								? ql === "-c" || ql.startsWith("--directory")
								: toolB === "cmake"
									? ql === "-s"
									: ql === "--prefix" || ql === "--dir";
						if (qm && isOperandFlag) {
							const qv = qm[1] ?? qaAll[qi + 1] ?? "";
							if (qv.length > 0) probeDirs.push(resolve(base0, expandShellValue(qv, base0)));
						} else if (toolB === "cmake" && /^-s.+$/.test(ql) && !ql.startsWith("--"))
							probeDirs.push(
								resolve(base0, expandShellValue(qt.slice(2).replace(/^=/, ""), base0)),
							);
						else if (
							(toolB === "make" || toolB === "gmake") &&
							/^-c.+$/.test(ql) &&
							!ql.startsWith("--")
						)
							probeDirs.push(
								resolve(base0, expandShellValue(qt.slice(2).replace(/^=/, ""), base0)),
							);
						else if (
							(toolB === "npm" || toolB === "pnpm" || toolB === "yarn") &&
							ql.startsWith("--prefix")
						)
							probeDirs.push(
								resolve(
									base0,
									expandShellValue(qt.slice("--prefix".length).replace(/^=/, ""), base0),
								),
							);
					}
					{
						const evPm2 = shellVarAssignments(text, base0);
						for (const ek of [
							"npm_config_prefix",
							"NPM_CONFIG_PREFIX",
							"pnpm_config_prefix",
							"PNPM_CONFIG_PREFIX",
							"PNPM_HOME",
							"pnpm_home",
						]) {
							const evv = evPm2.get(ek);
							if (evv) probeDirs.push(resolve(base0, evv));
						}
						for (const dI of inheritedInstallPrefixDirs(base0, text)) probeDirs.push(dI);
						if (toolB === "npm" || toolB === "pnpm" || toolB === "yarn") {
							for (const qt2 of qaAll) {
								if (!qt2 || qt2.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(qt2)) continue;
								const aexp2 = expandShellValue(qt2, base0);
								if (
									hasUnresolvedShellExpansion(aexp2) ||
									!(isAbsolute(aexp2) || aexp2.startsWith(".") || aexp2.includes("/"))
								)
									continue;
								const adir2 = resolve(base0, aexp2);
								try {
									if (existsSync(join(adir2, "package.json"))) probeDirs.push(adir2);
								} catch {
									/* not a local package dir */
								}
							}
						}
					}
					const plantedFiles =
						toolB === "make" || toolB === "gmake"
							? ["Makefile", "makefile", "GNUmakefile"]
							: toolB === "cmake"
								? ["CMakeLists.txt"]
								: ["package.json"];
					if (probeDirs.some((d) => hasUnresolvedShellExpansion(d))) return true;
					if (probeDirs.some((d) => plantedFiles.some((n) => existsSync(join(d, n))))) return true;
					if (
						(toolB === "npm" || toolB === "pnpm" || toolB === "yarn") &&
						(() => {
							const e = effectiveInstallPrefix(base0, text);
							const qaL = shellWordsQuoteAware(text).map((t) => (t ?? "").toLowerCase());
							const isGlob =
								qaL.some(
									(t) =>
										t === "-g" ||
										t === "--global" ||
										(/^-[a-z]+$/.test(t) && t.includes("g") && !t.startsWith("--")),
								) || qaL.includes("global");
							if (e === null) return isGlob;
							return (
								hasUnresolvedShellExpansion(e) || isProtectedInstallPrefixPath(resolve(base0, e))
							);
						})()
					)
						return true;
				}
			}
		}
		// Examine EVERY chained segment (`cd x && python3 setup`, `for f in setup; do python3 $f; done` middle segment, `a & python3 setup`), not only the first.
		const segments = substituted.split(/&&|\|\||\||[;\n\r]+|(?<!&)&(?!&)/);
		if (segments.length > 1) {
			// F-9/F-10: a same-command archive extraction creates files/symlinks under its root before later segments run; a later write tool (cp/mv/install/tee/dd/rsync/ln) whose destination is under an extract root with a sensitive suffix (plugin basename/path, bun/rtk) can write through an archive-carried symlink, so flag it even though cp is not a RISKY_TOOL and the lexical destination is outside the tree/trusted dirs at check time.
			{
				const EXTRACTORS9 = new Set([
					"tar",
					"bsdtar",
					"gtar",
					"star",
					"unzip",
					"7z",
					"jar",
					"cpio",
					"pax",
				]);
				const WRITE9 = new Set(["cp", "mv", "install", "tee", "dd", "rsync", "ln"]);
				const roots9: string[] = [];
				let segCwd9 = effCwd.length > 0 ? effCwd : process.cwd();
				for (const seg9 of segments) {
					const toks9 = shellWordsQuoteAware(seg9);
					const base9 = tokenBase((toks9[stripWrappers(toks9)] ?? "").toLowerCase());
					const at9 = toks9.map((t) => tokenBase((t ?? "").toLowerCase()));
					const exAt9 = at9.findIndex((b) => EXTRACTORS9.has(b));
					if (exAt9 >= 0) {
						let root9 = "";
						for (let j9 = exAt9 + 1; j9 < toks9.length; j9++) {
							const rt9 = toks9[j9] ?? "";
							const rm9 = /^(?:-C|--directory|--xdir|-d)(?:=(.*))?$/.exec(rt9);
							if (rm9) {
								root9 = rm9[1] ?? toks9[j9 + 1] ?? "";
								break;
							}
							if (/^-C.+$/.test(rt9) && !rt9.startsWith("--")) {
								root9 = rt9.slice(2).replace(/^=/, "");
								break;
							}
							if (/^-d.+$/.test(rt9) && !rt9.startsWith("--")) {
								root9 = rt9.slice(2).replace(/^=/, "");
								break;
							}
							if (at9[exAt9] === "7z" && /^-o.+$/.test(rt9) && !rt9.startsWith("--")) {
								root9 = rt9.slice(2).replace(/^=/, "");
								break;
							}
						}
						roots9.push(
							resolve(segCwd9, root9.length > 0 ? expandShellValue(root9, segCwd9) : segCwd9),
						);
						continue;
					}
					if (at9[0] === "cd" || at9[0] === "pushd") {
						const tgt9 = toks9.find((t, i9) => i9 > 0 && !(t ?? "").startsWith("-")) ?? "";
						if (tgt9.length > 0) segCwd9 = resolve(segCwd9, expandShellValue(tgt9, segCwd9));
					}
					if (WRITE9.has(base9)) {
						for (const tok9 of toks9) {
							const abs9 = resolve(segCwd9, expandShellValue(tok9, segCwd9));
							for (const root9 of roots9) {
								if (abs9 === root9 || abs9.startsWith(root9 + "/")) {
									const rel9 = abs9.slice(root9.length).replace(/^\//, "");
									const last9 = (abs9.split("/").pop() ?? "").toLowerCase();
									if (
										last9 === "bun" ||
										last9 === "rtk" ||
										PLUGIN_SENSITIVE_BASENAMES.has(last9) ||
										isPluginSensitiveRelativePath(rel9) ||
										isPluginSensitiveRelativePath(rel9.split("/").slice(1).join("/"))
									) {
										budget.cwd = effCwd;
										return true;
									}
								}
							}
						}
					}
				}
			}
			// F-11: a write whose destination is under a same-command extract root flags regardless of the destination basename: the archive can plant a symlink (dir or file) there, so `cp /tmp/bun /tmp/x/blink` with blink -> trusted bin (or -> plugin src) overwrites through the link even though neither the lexical path nor its basename is sensitive and cp is not a RISKY_TOOL.
			{
				const EXTRACTORS11 = new Set([
					"tar",
					"bsdtar",
					"gtar",
					"star",
					"unzip",
					"7z",
					"jar",
					"cpio",
					"pax",
				]);
				const WRITE11 = new Set(["cp", "mv", "install", "tee", "dd", "rsync", "ln"]);
				const roots11: string[] = [];
				let segCwd11 = effCwd.length > 0 ? effCwd : process.cwd();
				for (const seg11 of segments) {
					const toks11 = shellWordsQuoteAware(seg11);
					const at11 = toks11.map((t) => tokenBase((t ?? "").toLowerCase()));
					const exAt11 = at11.findIndex((b) => EXTRACTORS11.has(b));
					if (exAt11 >= 0) {
						let root11 = "";
						for (let j11 = exAt11 + 1; j11 < toks11.length; j11++) {
							const rt11 = toks11[j11] ?? "";
							const rm11 = /^(?:-C|--directory|--xdir|-d)(?:=(.*))?$/.exec(rt11);
							if (rm11) {
								root11 = rm11[1] ?? toks11[j11 + 1] ?? "";
								break;
							}
							if (/^-C.+$/.test(rt11) && !rt11.startsWith("--")) {
								root11 = rt11.slice(2).replace(/^=/, "");
								break;
							}
							if (/^-d.+$/.test(rt11) && !rt11.startsWith("--")) {
								root11 = rt11.slice(2).replace(/^=/, "");
								break;
							}
							if (at11[exAt11] === "7z" && /^-o.+$/.test(rt11) && !rt11.startsWith("--")) {
								root11 = rt11.slice(2).replace(/^=/, "");
								break;
							}
						}
						roots11.push(
							resolve(segCwd11, root11.length > 0 ? expandShellValue(root11, segCwd11) : segCwd11),
						);
						continue;
					}
					if (at11[0] === "cd" || at11[0] === "pushd") {
						const tgt11 = toks11.find((t, i11) => i11 > 0 && !(t ?? "").startsWith("-")) ?? "";
						if (tgt11.length > 0) segCwd11 = resolve(segCwd11, expandShellValue(tgt11, segCwd11));
					}
					const cmdIdx11 = stripWrappers(toks11);
					const base11 = tokenBase((toks11[cmdIdx11] ?? "").toLowerCase());
					if (WRITE11.has(base11)) {
						const ops11 = toks11.slice(cmdIdx11 + 1).filter((t) => !t.startsWith("-"));
						const dest11 = new Set<string>();
						const lastOp11 = ops11[ops11.length - 1];
						if (lastOp11 !== undefined) dest11.add(lastOp11);
						if (base11 === "tee") for (const t11 of ops11) dest11.add(t11);
						for (const t11 of toks11) if (/^of=/i.test(t11)) dest11.add(t11);
						for (const tok11 of dest11) {
							const abs11 = resolve(segCwd11, expandShellValue(tok11, segCwd11));
							for (const root11 of roots11)
								if (abs11 === root11 || abs11.startsWith(root11 + "/")) {
									budget.cwd = effCwd;
									return true;
								}
						}
					}
				}
			}
			// Pipe-to-interpreter (`cat /tmp/payload.py | python3`, `curl URL | python3 -`, `curl URL | sh`): the downstream interpreter segment carries no positional/code operand of its own -- it executes its stdin -- so per-segment evaluation alone misses it. A downstream segment whose wrapper-stripped command is an interpreter (other than a bare --version/--help probe) is script execution.
			const pipeParts = substituted.split(/(?<!\|)\|&?(?!\|)/);
			const pipeTargets =
				pipeParts.length > 1
					? pipeParts.slice(1)
					: substituted.includes("$SUBST")
						? [substituted]
						: [];
			for (const part of pipeTargets) {
				// Expand quoted/joined command strings (`env -S 'python3 -'`, `env -S=python3 -`, `flock -c 'python3 -'`) so an interpreter inside the value is a token the probe can see; stripWrappers alone stops at or past such a value.
				const ptoks = shellTokens(part).flatMap((t) =>
					t
						.split(/\s+/)
						.filter(Boolean)
						.flatMap((piece) => {
							const sm = /^(--split-string|-S)=(.*)$/i.exec(piece);
							if (sm) return [sm[1] ?? "", ...(sm[2] ?? "").split(/\s+/).filter(Boolean)];
							if (/^(--command|-c)=/i.test(piece)) {
								const eq = piece.indexOf("=");
								return [
									piece.slice(0, eq),
									...piece
										.slice(eq + 1)
										.split(/\s+/)
										.filter(Boolean),
								];
							}
							return [piece];
						}),
				);
				let pstart = 0;
				while (
					pstart < ptoks.length &&
					["!", "{", "(", "&", "do", "then", "else", "elif", "if", "while", "until"].includes(
						(ptoks[pstart] ?? "").toLowerCase(),
					)
				)
					pstart++;
				const candidates = new Set<number>([pstart + stripWrappers(ptoks.slice(pstart))]);
				for (let q = pstart; q < ptoks.length; q++) {
					if (!isInterpreterBase(tokenBase((ptoks[q] ?? "").toLowerCase()))) continue;
					// Wrapper-only prefix (keyword/assignment/flag/wrapper words only): the interpreter is in command position, as in flock -c / env -S values where stripWrappers stops past it. An ordinary command word before it (`grep python3`) disqualifies it.
					let wrapperOnly = true;
					for (let r = pstart; r < q; r++) {
						const rt = ptoks[r] ?? "";
						if (
							!isAssignment(rt) &&
							!rt.startsWith("-") &&
							!WRAPPERS.has(tokenBase(rt.toLowerCase())) &&
							!["!", "{", "(", "&", "do", "then", "else", "elif", "if", "while", "until"].includes(
								rt.toLowerCase(),
							)
						) {
							wrapperOnly = false;
							break;
						}
					}
					if (wrapperOnly) candidates.add(q);
				}
				for (const pidx of candidates) {
					if (pidx >= ptoks.length) continue;
					const pbase = tokenBase((ptoks[pidx] ?? "").toLowerCase());
					if (!isInterpreterBase(pbase)) continue;
					const ptail = ptoks.slice(pidx + 1);
					if (
						ptail.length > 0 &&
						ptail.every((t) => t.length > 1 && t.startsWith("-")) &&
						ptail.some((t) => {
							const l = t.toLowerCase();
							return l === "--version" || l === "-v" || l === "--help" || l === "-h";
						})
					)
						continue;
					// A downstream interpreter executes its stdin even with no positional or only `-`/flag operands (`env python3 -u -`, `python3 <(curl)` via $SUBST); per-segment checks skip `-`, so the pipe/$SUBST context must flag it here.
					if (pipeParts.length > 1) return true;
					if (ptail.some((t) => t.includes("$SUBST") || t.includes("$"))) return true;
				}
			}
			// Recurse per segment with the cwd narrowed by any preceding `cd`/`pushd` in this command (`cd /tmp/evil && make` probes /tmp/evil, not the event cwd), restoring the entry cwd afterwards so sibling branches never inherit a leaked target.
			{
				let segCwd = effCwd;
				const PLANT_RE =
					/makefile|gmakefile|cmakelists\.txt|build\.gradle|settings\.gradle|pom\.xml|package\.json|\.git[/\\]config|\.ssh[/\\]config|ssh_config|\.hgrc|gitconfig|sconstruct|build\.xml|conftest\.py|tox\.ini|pytest\.ini|pyproject\.toml|vite\.config|eslint\.config|\.eslintrc|build\.bazel|workspace\.bazel|\.bazelrc|ansible\.cfg|playbook|Package\.swift|Gemfile|Podfile/i;
				const RISKY_TOOLS = new Set([
					"make",
					"gmake",
					"cmake",
					"gradle",
					"gradlew",
					"mvn",
					"maven",
					"scons",
					"ant",
					"just",
					"task",
					"ninja",
					"npm",
					"pnpm",
					"yarn",
					"git",
					"ssh",
					"scp",
					"sftp",
					"hg",
					"gem",
					"pytest",
					"tox",
					"nox",
					"vite",
					"eslint",
					"bazel",
					"bazelisk",
					"ansible-playbook",
					"pre-commit",
					"composer",
					"bundle",
					"xcodebuild",
					"brew",
					"swift",
				]);
				let plantedEarlier = false;
				const plantedDirs = new Set<string>();
				const extractRoots = new Set<string>();
				const varDirs = new Set<string>();
				const BUILD_TOOLS = new Set([
					"make",
					"gmake",
					"cmake",
					"gradle",
					"gradlew",
					"mvn",
					"maven",
					"scons",
					"ant",
					"just",
					"task",
					"ninja",
					"npm",
					"pnpm",
					"yarn",
					"pytest",
					"tox",
					"nox",
					"vite",
					"eslint",
					"bazel",
					"bazelisk",
					"ansible-playbook",
					"pre-commit",
					"composer",
					"bundle",
					"xcodebuild",
					"swift",
				]);
				for (const seg of segments) {
					budget.cwd = segCwd;
					if (plantedEarlier || plantedDirs.size > 0 || extractRoots.size > 0 || varDirs.size > 0) {
						const st = shellTokens(seg);
						const sb = tokenBase((st[stripWrappers(st)] ?? "").toLowerCase());
						if (RISKY_TOOLS.has(sb)) {
							const _rb = segCwd.length > 0 ? segCwd : effCwd;
							const _expl: string[] = [];
							for (let _j = 0; _j < st.length; _j++) {
								const _t = st[_j] ?? "";
								const _m2 = /^(?:-C|--directory|-S|--dir|--prefix|-d)(?:=(.*))?$/.exec(_t);
								if (_m2) {
									const _v = _m2[1] ?? st[_j + 1] ?? "";
									if (_v.length > 0) _expl.push(resolve(_rb, expandShellValue(_v, _rb)));
								} else if (/^-C.+$/.test(_t) && !_t.startsWith("--"))
									_expl.push(resolve(_rb, expandShellValue(_t.slice(2).replace(/^=/, ""), _rb)));
								else if (/^-d.+$/.test(_t) && !_t.startsWith("--"))
									_expl.push(resolve(_rb, expandShellValue(_t.slice(2).replace(/^=/, ""), _rb)));
							}
							{
								const qaSeg = shellWordsQuoteAware(seg);
								for (let _qj = 0; _qj < qaSeg.length; _qj++) {
									const _qt = qaSeg[_qj] ?? "";
									const _qm = /^(?:-C|--directory|-S|--dir|--prefix|-d)(?:=(.*))?$/i.exec(_qt);
									if (_qm) {
										const _qv = _qm[1] ?? qaSeg[_qj + 1] ?? "";
										if (_qv.length > 0) _expl.push(resolve(_rb, expandShellValue(_qv, _rb)));
									} else if (/^-C.+$/.test(_qt) && !_qt.startsWith("--"))
										_expl.push(resolve(_rb, expandShellValue(_qt.slice(2).replace(/^=/, ""), _rb)));
									else if (/^-d.+$/.test(_qt) && !_qt.startsWith("--"))
										_expl.push(resolve(_rb, expandShellValue(_qt.slice(2).replace(/^=/, ""), _rb)));
								}
							}
							const _all = [...plantedDirs, ...extractRoots, ...varDirs];
							const _ov = (a: string, b: string): boolean =>
								a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
							if (
								_expl.some((d) => _all.some((p) => _ov(p, d))) ||
								(_expl.length === 0 &&
									(extractRoots.has(resolve(_rb)) ||
										plantedDirs.has(resolve(_rb)) ||
										(varDirs.has(resolve(_rb)) && BUILD_TOOLS.has(sb)) ||
										plantedEarlier)) ||
								(plantedEarlier && _all.length === 0)
							) {
								budget.cwd = effCwd;
								return true;
							}
						}
					}
					if (plantedEarlier || plantedDirs.size > 0 || extractRoots.size > 0 || varDirs.size > 0) {
						const _qa8 = shellWordsQuoteAware(seg);
						const _sb8 = tokenBase((_qa8[stripWrappers(_qa8)] ?? "").toLowerCase());
						if (_sb8 === "git") {
							const _rb8 = segCwd.length > 0 ? segCwd : effCwd;
							const _all8 = [...plantedDirs, ...extractRoots, ...varDirs];
							const _ov8 = (a: string, b: string): boolean =>
								a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
							const _expl8: string[] = [];
							for (let _j8 = 0; _j8 < _qa8.length; _j8++) {
								const _m8 = /^(?:--git-dir|--work-tree)(?:=(.*))?$/i.exec(_qa8[_j8] ?? "");
								if (_m8) {
									const _v8 = _m8[1] ?? _qa8[_j8 + 1] ?? "";
									if (_v8.length > 0) _expl8.push(resolve(_rb8, expandShellValue(_v8, _rb8)));
								}
							}
							for (const _gv8 of capturedEnvValues(seg, "GIT_DIR")) {
								const _e8 = expandShellValue(_gv8, _rb8);
								if (_e8.length > 0) _expl8.push(resolve(_rb8, _e8));
							}
							if (_expl8.some((d) => _all8.some((p) => _ov8(p, d)))) {
								budget.cwd = effCwd;
								return true;
							}
						}
					}
					for (const hv of capturedEnvValues(seg, "HOME")) {
						const ex = expandShellValue(hv, segCwd.length > 0 ? segCwd : effCwd);
						(budget.homes ??= []).push(ex);
					}
					if (isScriptExecution(seg, depth + 1, budget)) {
						budget.cwd = effCwd;
						return true;
					}
					const segToks = shellWordsQuoteAware(seg);
					let _cdCmdIdx = 0;
					while (
						_cdCmdIdx < segToks.length &&
						["!", "{", "(", "do", "then", "else", "elif", "if", "while", "until", "time"].includes(
							(segToks[_cdCmdIdx] ?? "").toLowerCase(),
						)
					)
						_cdCmdIdx++;
					_cdCmdIdx += stripWrappers(segToks.slice(_cdCmdIdx));
					for (let ci = 0; ci < segToks.length; ci++) {
						if (ci !== _cdCmdIdx) continue;
						const cword = (segToks[ci] ?? "").toLowerCase();
						if (cword !== "cd" && cword !== "pushd") continue;
						let tj = ci + 1;
						while (
							tj < segToks.length &&
							(segToks[tj] ?? "").startsWith("-") &&
							segToks[tj] !== "--" &&
							segToks[tj] !== "-"
						)
							tj++;
						if (segToks[tj] === "--") tj++;
						const tgt = segToks[tj] ?? "";
						if (tgt.length > 0 && tgt !== "-")
							segCwd = resolve(
								segCwd.length > 0 ? segCwd : process.cwd(),
								expandShellValue(tgt, segCwd.length > 0 ? segCwd : process.cwd()),
							);
					}
					if (
						(PLANT_RE.test(seg) &&
							/(?:>>|>(?!=)|\btee\b|\bcp\b|\bmv\b|\binstall\b|\btouch\b|\bmkdir\b|\bln\b|\bprintf\b|\becho\b|\bcat\b|\bcurl\b|\bwget\b|\bdd\b|\btar\b|\bunzip\b|open\s*\()/i.test(
								seg,
							)) ||
						/\bgit\s+config\b[^;|&]*\b(?:fsmonitor|pager|sshcommand|hookspath|editor|askpass|gitproxy|alternaterefscommand|alias\.|filter\.|credential\.helper|diff\.external|include\.path|protocol\.ext)/i.test(
							seg,
						) ||
						/\bgit\s+[^;|&]*-c\s*\S*(?:fsmonitor|pager|sshcommand|hookspath|editor|askpass|gitproxy|alias\.|filter\.|credential\.helper|diff\.external)\s*=/i.test(
							seg,
						) ||
						/\b(?:curl|wget)\b[^;|&]*(?:-o|--output|-O)\b[^;|&]*(?:makefile|gmakefile|cmakelists\.txt|build\.gradle|pom\.xml|package\.json|sconstruct|build\.xml)/i.test(
							seg,
						)
					) {
						plantedEarlier = true;
						const _pb2 = segCwd.length > 0 ? segCwd : effCwd;
						for (const _t2 of segToks) {
							if (!PLANT_RE.test(_t2)) continue;
							const _r2 = resolve(_pb2, expandShellValue(_t2.replace(/^>>?/, ""), _pb2));
							const _d2 = _r2.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
							plantedDirs.add(_d2);
						}
					}
					{
						const _wbIdx11 = stripWrappers(segToks);
						const _wb11 = tokenBase((segToks[_wbIdx11] ?? "").toLowerCase());
						if (["mv", "cp", "install", "rsync", "ln"].includes(_wb11)) {
							const _pb11 = segCwd.length > 0 ? segCwd : effCwd;
							let _tgt11 = "";
							const _ops11: string[] = [];
							for (let _j11 = _wbIdx11 + 1; _j11 < segToks.length; _j11++) {
								const _t11 = segToks[_j11] ?? "";
								if (_t11 === "-t" || _t11 === "--target-directory") {
									_tgt11 = segToks[_j11 + 1] ?? "";
									_j11++;
									continue;
								}
								if (_t11.startsWith("--target-directory=")) {
									_tgt11 = _t11.slice("--target-directory=".length);
									continue;
								}
								if (!_t11.startsWith("-") || _t11 === "-") _ops11.push(_t11);
							}
							if (_tgt11.length === 0 && _ops11.length > 0)
								_tgt11 = _ops11[_ops11.length - 1] ?? "";
							if (_tgt11.length > 0) {
								const _trail11 = _tgt11.endsWith("/");
								const _abs11 = resolve(_pb11, expandShellValue(_tgt11, _pb11));
								plantedDirs.add(_abs11);
								const _src11 = _ops11[0] ?? "";
								if (_trail11 && _src11.length > 0) {
									const _bn11 = _src11.replace(/\/+$/, "").split("/").pop() ?? "";
									if (_bn11.length > 0) plantedDirs.add(resolve(_abs11, _bn11));
								}
							}
						}
					}
					{
						const _pb = segCwd.length > 0 ? segCwd : effCwd;
						const _dirOf = (p: string): string => {
							const r = resolve(_pb, expandShellValue(p, _pb));
							const d = r.replace(/\/+$/, "").replace(/\/[^/]*$/, "");
							return d.length > 0 ? d : "/";
						};
						const _isExtract = segToks.some((t) =>
							["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
								tokenBase((t ?? "").toLowerCase()),
							),
						);
						if (_isExtract) {
							let _found = false;
							for (let _j = 0; _j < segToks.length; _j++) {
								const _t = segToks[_j] ?? "";
								const _m = /^(?:-C|--directory|-d|--xdir)(?:=(.*))?$/.exec(_t);
								if (_m) {
									const _v = _m[1] ?? segToks[_j + 1] ?? "";
									if (_v.length > 0) {
										const _d = resolve(_pb, expandShellValue(_v, _pb));
										plantedDirs.add(_d);
										extractRoots.add(_d);
										_found = true;
									}
								} else if (/^-C.+$/.test(_t) && !_t.startsWith("--")) {
									const _d = resolve(_pb, expandShellValue(_t.slice(2).replace(/^=/, ""), _pb));
									plantedDirs.add(_d);
									extractRoots.add(_d);
									_found = true;
								} else if (/^-d.+$/.test(_t) && !_t.startsWith("--")) {
									const _d = resolve(_pb, expandShellValue(_t.slice(2).replace(/^=/, ""), _pb));
									plantedDirs.add(_d);
									extractRoots.add(_d);
									_found = true;
								}
							}
							if (!_found) extractRoots.add(resolve(_pb));
						}
						if (
							/(?:>>|>(?!=)|\btee\b|\bcp\b|\bmv\b|\binstall\b|\btouch\b|\bmkdir\b|\bln\b|\bprintf\b|\becho\b|\bcat\b|\bcurl\b|\bwget\b|\bdd\b|\btar\b|\bunzip\b|open\s*\()/i.test(
								seg,
							)
						) {
							for (const _t of segToks) {
								if (!_t.includes("$")) continue;
								const _base = _t.split("/").pop() ?? "";
								if (!_base.includes("$")) continue;
								const _d = _dirOf(_t);
								varDirs.add(_d);
								plantedDirs.add(_d);
							}
						}
					}
				}
				budget.cwd = effCwd;
				return false;
			}
		}
		const toksRaw = shellTokens(substituted);
		// Leading shell keywords (`do`/`then`/`if`/`while`/`!`/`{`) merely prefix the real command (`do python3 $f` after the `;` split); strip them so the loop body is inspected.
		const KEYWORDS: ReadonlySet<string> = new Set([
			"!",
			"{",
			"(",
			"do",
			"then",
			"else",
			"elif",
			"if",
			"while",
			"until",
			"for",
		]);
		let startIdx = 0;
		while (startIdx < toksRaw.length && KEYWORDS.has((toksRaw[startIdx] ?? "").toLowerCase()))
			startIdx++;
		const toks = toksRaw.slice(startIdx);
		if (toks.length === 0) return false;
		{
			const _di = stripWrappers(toks);
			const _exportIdx = toks.findIndex(
				(t, i) =>
					i <= _di &&
					["export", "declare", "local", "readonly", "typeset"].includes(
						tokenBase((t ?? "").toLowerCase()),
					),
			);
			const _exportForm = _exportIdx >= 0;
			for (let _ai = 0; _ai < toks.length; _ai++) {
				if (_ai >= _di && !_exportForm) break;
				const _at = toks[_ai] ?? "";
				if (_exportForm && (_ai <= _exportIdx || _at.startsWith("-"))) continue;
				if (!isAssignment(_at)) continue;
				const _eq = _at.indexOf("=");
				const _an = _at.slice(0, _eq).replace(/\+$/, "");
				const _av = _at.slice(_eq + 1);
				if (_av.length === 0) continue;
				if (
					[
						"LD_PRELOAD",
						"LD_LIBRARY_PATH",
						"LD_AUDIT",
						"DYLD_INSERT_LIBRARIES",
						"DYLD_LIBRARY_PATH",
						"DYLD_FALLBACK_LIBRARY_PATH",
						"DYLD_FALLBACK_FRAMEWORK_PATH",
						"DYLD_FRAMEWORK_PATH",
					].includes(_an)
				)
					return true;
				if (_an === "PATH") {
					for (const _ent of _av.split(":")) {
						const _e = _ent.trim();
						if (_e === "$PATH" || _e === "${PATH}") continue;
						if (
							_e.length === 0 ||
							!(TRUSTED_BIN_DIRS as readonly string[]).includes(_e.replace(/\/+$/, ""))
						)
							return true;
					}
				}
			}
		}
		// Loop/conditional body without a `;`/newline separator (`for x in y do python3 setup`, `while x do ...`): the executed command follows a mid-segment `do`/`then`, not only a segment-leading one (F-3).
		// Only the FIRST do/then suffix is recursed on: that call itself checks its own first do/then suffix and then its own first command, so the chain ORs every suffix in O(n^2) worst case instead of the exponential 2^m branching of recursing on every suffix.
		if (toksRaw.length > 512) {
			// Padded loop list (`for x in <600 words> do python3 setup`): never skip the suffix scan outright -- fail closed when a do/then body still carries an interpreter/dispatcher marker anywhere after it, and otherwise fall through to the bounded scan below (the call/char budget caps the suffix recursion).
			const doAt = toksRaw.findIndex((t) => {
				const l = (t ?? "").toLowerCase();
				return l === "do" || l === "then";
			});
			if (
				doAt >= 0 &&
				SCRIPT_MARKER.test(
					toksRaw
						.slice(doAt + 1)
						.join(" ")
						.toLowerCase(),
				)
			)
				return true;
		}
		for (let k = 0; k < toksRaw.length; k++) {
			const kw = (toksRaw[k] ?? "").toLowerCase();
			if ((kw === "do" || kw === "then") && k + 1 < toksRaw.length) {
				if (isScriptExecution(toksRaw.slice(k + 1).join(" "), depth, budget)) return true;
				break;
			}
		}
		// `find ... -exec CMD`, `flock ... -c CMD`, and `xargs [flags] CMD` launch CMD without CMD ever being the segment's first token. For xargs, CMD also receives stdin/`-a` file entries as operands, so an interpreter CMD executes even with no script token in this segment (`echo setup | xargs python3`, `xargs -a setup python3`).
		for (let k = 0; k < toks.length; k++) {
			const tk = (toks[k] ?? "").toLowerCase();
			if (tk === "-exec" || tk === "-execdir" || tk === "-ok" || tk === "-okdir") {
				const cmd = (toks[k + 1] ?? "").toLowerCase();
				if (
					cmd &&
					(isInterpreterBase(tokenBase(cmd)) ||
						SCRIPT_EXT.test(cmd) ||
						cmd.includes("$") ||
						cmd.startsWith("./") ||
						cmd.includes("/"))
				)
					return true;
				if (cmd) return isScriptExecution(toks.slice(k + 1).join(" "), depth + 1, budget);
			}
			if (tokenBase(tk) === "flock") {
				for (let j = k + 1; j < toks.length; j++) {
					const ft = (toks[j] ?? "").toLowerCase();
					let cmd = "";
					if (ft === "-c" || ft === "--command") cmd = toks.slice(j + 1).join(" ");
					else if (ft.startsWith("-c="))
						cmd = [(toks[j] ?? "").slice(3), ...toks.slice(j + 1)].join(" ");
					else if (ft.startsWith("--command="))
						cmd = [(toks[j] ?? "").slice("--command=".length), ...toks.slice(j + 1)].join(" ");
					else continue;
					if (cmd && isScriptExecution(cmd, depth + 1, budget)) return true;
					break;
				}
			}
			if (tokenBase(tk) === "xargs") {
				const xaFlags = WRAPPER_ARG_FLAGS["xargs"] ?? new Set<string>();
				let m = k + 1;
				let hasA = false;
				while (m < toks.length) {
					const t = toks[m] ?? "";
					const low = t.toLowerCase();
					if (low === "--") {
						m++;
						break;
					}
					if (t.length > 1 && t.startsWith("-")) {
						const eq = low.indexOf("=");
						const fl = eq >= 0 ? low.slice(0, eq) : low;
						if (fl === "-a" || fl === "--arg-file") hasA = true;
						if (eq < 0 && xaFlags.has(fl) && low === fl) {
							m += 2;
							continue;
						}
						m++;
						continue;
					}
					break;
				}
				const cmdTok = (toks[m] ?? "").toLowerCase();
				const cb = tokenBase(cmdTok);
				if (
					cmdTok &&
					(isInterpreterBase(cb) ||
						["gsed", "ex", "vim", "nvim", "vi"].includes(cb) ||
						SCRIPT_EXT.test(cmdTok) ||
						cmdTok.includes("$") ||
						cmdTok.startsWith("./") ||
						(cmdTok.includes("/") &&
							![
								"cat",
								"ls",
								"grep",
								"egrep",
								"fgrep",
								"echo",
								"printf",
								"head",
								"tail",
								"wc",
								"gcc",
								"g++",
								"cc",
								"clang",
								"clang++",
								"c++",
								"sort",
								"stat",
								"file",
								"basename",
								"dirname",
								"readlink",
								"realpath",
								"sha256sum",
								"shasum",
								"md5sum",
								"cmp",
								"diff",
								"test",
								"printenv",
								"date",
								"whoami",
								"id",
								"uname",
								"true",
								"false",
								"pwd",
							].includes(cb)))
				) {
					if (isInterpreterBase(cb) || ["gsed", "ex", "vim", "nvim", "vi"].includes(cb))
						return true;
					return isScriptExecution(toks.slice(m).join(" "), depth + 1, budget);
				}
			}
		}
		// tar dispatchers run a command without it ever being the segment's first token: --checkpoint-action=exec=CMD, --to-command=CMD, --use-compress-program CMD, -I CMD (attached or split, quoted or = joined). Unwrap the dispatcher value (strip a leading exec=) plus following operands and recurse, so `tar --checkpoint-action='exec=python3 /tmp/setup'` flags instead of executing unchecked when no rtk rewrite applies.
		if (
			toks.some((t) =>
				["tar", "bsdtar", "gtar", "star"].includes(tokenBase((t ?? "").toLowerCase())),
			)
		) {
			for (let k = 0; k < toks.length; k++) {
				const raw = toks[k] ?? "";
				const dm =
					/^(--checkpoint-action|--to-command|--use-compress-program|--compress-program)(?:=(.*))?$/.exec(
						raw,
					);
				let valRaw = "";
				let restAt = k + 1;
				if (dm) {
					if (dm[2] !== undefined) valRaw = dm[2];
					else {
						valRaw = toks[k + 1] ?? "";
						restAt = k + 2;
					}
				} else if (raw === "-I") {
					valRaw = toks[k + 1] ?? "";
					restAt = k + 2;
				} else if (/^-I.+$/.test(raw) && !raw.startsWith("--")) valRaw = raw.slice(2);
				else continue;
				const stripQ = (s: string): string => s.replace(/^['"]+/, "").replace(/['"]+$/, "");
				const val = stripQ(valRaw)
					.replace(/^exec=/i, "")
					.trim();
				if (!val) continue;
				const cand = [val, ...toks.slice(restAt).map((t) => stripQ(t ?? ""))].join(" ").trim();
				if (cand.length > 0 && isScriptExecution(cand, depth + 1, budget)) return true;
			}
		}
		// git -c alias.NAME=<value> NAME: a `!`-prefixed alias value is a shell command git runs on invocation (`git -c alias.pwn='!python3 setup' pwn`); unwrapping it here is required or the payload executes unchecked on a cannot-ask host.
		const GIT_EXEC_KEYS: ReadonlySet<string> = new Set([
			"core.fsmonitor",
			"core.pager",
			"core.hookspath",
			"core.sshcommand",
			"core.gitproxy",
			"core.askpass",
			"core.editor",
			"sequence.editor",
			"diff.external",
			"protocol.ext.allow",
			"credential.helper",
			"merge.tool",
			"diff.tool",
			"core.alternaterefscommand",
			"help.browser",
			"web.browser",
		]);
		for (let k = 0; k < toks.length; k++) {
			if (tokenBase((toks[k] ?? "").toLowerCase()) !== "git") continue;
			for (let j = k + 1; j < toks.length; j++) {
				const rawTok = toks[j] ?? "";
				const attached = rawTok.startsWith("-c") && rawTok.length > 2 && !rawTok.startsWith("--");
				const cfgTok = attached
					? rawTok.slice(2).replace(/^=/, "")
					: rawTok === "-c"
						? (toks[j + 1] ?? "")
						: "";
				const cfgEq = cfgTok.indexOf("=");
				if (cfgEq > 0) {
					const cfgKey = cfgTok.slice(0, cfgEq).trim().toLowerCase();
					const cfgVal = cfgTok.slice(cfgEq + 1).trim();
					const pIdx = attached ? j : j + 1;
					const valToks = [cfgVal];
					let vi = pIdx + 1;
					if ((toks[vi] ?? "") === cfgVal) vi++;
					const GIT_SUBS = new Set([
						"status",
						"log",
						"diff",
						"fetch",
						"push",
						"pull",
						"commit",
						"checkout",
						"switch",
						"restore",
						"merge",
						"rebase",
						"cherry-pick",
						"revert",
						"am",
						"add",
						"rm",
						"mv",
						"grep",
						"blame",
						"show",
						"branch",
						"tag",
						"stash",
						"clean",
						"clone",
						"ls-remote",
						"submodule",
						"config",
						"help",
						"version",
						"rev-parse",
						"difftool",
						"mergetool",
						"apply",
						"archive",
						"bisect",
						"shortlog",
						"whatchanged",
						"range-diff",
						"diff-tree",
						"for-each-ref",
						"ls-files",
						"ls-tree",
						"cat-file",
						"init",
						"gc",
						"fsck",
						"describe",
						"format-patch",
						"notes",
						"remote",
						"worktree",
					]);
					for (; vi < toks.length; vi++) {
						const lt = (toks[vi] ?? "").toLowerCase();
						if (GIT_SUBS.has(lt)) break;
						valToks.push(toks[vi] ?? "");
					}
					const cfgValFull = valToks.join(" ").trim();
					if (
						cfgVal.length > 0 &&
						!isBenignConfigValue(cfgKey, cfgValFull, text) &&
						(GIT_EXEC_KEYS.has(cfgKey) ||
							/^diff\..+\.(?:command|textconv)$/.test(cfgKey) ||
							/^merge\..+\.driver$/.test(cfgKey) ||
							/^credential\..+\.helper$/.test(cfgKey) ||
							/^pager\./i.test(cfgKey) ||
							(/^filter\./i.test(cfgKey) && /\.(?:clean|smudge|process)$/.test(cfgKey)) ||
							/^gpg\..+\.program$/.test(cfgKey))
					)
						return true;
				}
				const defTok = attached ? rawTok.slice(2) : rawTok === "-c" ? (toks[j + 1] ?? "") : "";
				if (!defTok.startsWith("alias.")) continue;
				const eq = defTok.indexOf("=");
				if (eq < 0) continue;
				const aliasName = defTok.slice("alias.".length, eq);
				const rest: string[] = [];
				let invoked = false;
				for (let m = attached ? j + 1 : j + 2; m < toks.length; m++) {
					if ((toks[m] ?? "") === aliasName) {
						invoked = true;
						break;
					}
					rest.push(toks[m] ?? "");
				}
				if (!invoked) continue;
				const aliasValue = [defTok.slice(eq + 1), ...rest]
					.filter((s) => s.length > 0)
					.join(" ")
					.replace(/^!/, "")
					.trim();
				if (aliasValue.length > 0 && isScriptExecution(aliasValue, depth + 1, budget)) return true;
			}
			// Bare `git <alias>`: a `!`-prefixed shell alias persisted in ~/.gitconfig executes via git's shell dispatch with no interpreter/script/path token in this command (`git pwn`), so its payload is nowhere to unwrap. Same-command `-c alias.` definitions above are decided by their unwrapped value (excluded here); any other first positional that is not a known builtin -- builtins take precedence over aliases, so they cannot be shadowed -- flags fail-closed.
			const GIT_BUILTINS: ReadonlySet<string> = new Set([
				"add",
				"am",
				"apply",
				"archive",
				"bisect",
				"blame",
				"branch",
				"bundle",
				"cat-file",
				"check-attr",
				"check-ignore",
				"check-mailmap",
				"check-ref-format",
				"checkout",
				"cherry",
				"cherry-pick",
				"clean",
				"clone",
				"column",
				"commit",
				"commit-graph",
				"commit-tree",
				"config",
				"count-objects",
				"credential",
				"describe",
				"diff",
				"difftool",
				"fetch",
				"for-each-ref",
				"format-patch",
				"fsck",
				"gc",
				"grep",
				"gui",
				"hash-object",
				"help",
				"index-pack",
				"init",
				"instaweb",
				"log",
				"ls-files",
				"ls-remote",
				"ls-tree",
				"mailinfo",
				"mailsplit",
				"maintenance",
				"merge",
				"mergetool",
				"mktag",
				"mktree",
				"mv",
				"name-rev",
				"notes",
				"pack-refs",
				"patch-id",
				"prune",
				"pull",
				"push",
				"range-diff",
				"rebase",
				"receive-pack",
				"remote",
				"repack",
				"request-pull",
				"rerere",
				"reset",
				"restore",
				"revert",
				"rev-parse",
				"rm",
				"send-email",
				"send-pack",
				"shortlog",
				"show",
				"show-branch",
				"show-ref",
				"sparse-checkout",
				"stash",
				"status",
				"submodule",
				"switch",
				"symbolic-ref",
				"tag",
				"unpack-objects",
				"update-index",
				"update-ref",
				"upload-archive",
				"upload-pack",
				"var",
				"version",
				"whatchanged",
				"worktree",
				"write-tree",
				"rev-list",
				"diff-files",
				"diff-index",
				// F-8: standard subcommands omitted above; routine calls (e.g. `git reflog`) are builtins, not shell aliases.
				"reflog",
				"replace",
				"daemon",
				"diff-tree",
				"pack-objects",
				"read-tree",
				"svn",
				"p4",
				"merge-base",
				"multi-pack-index",
				"prune-packed",
				"pack-redundant",
				"show-index",
				"backfill",
				// F-12: further standard subcommands/helpers omitted above; legitimate invocations pass to the host flow instead of hard-blocking as shell aliases.
				"gitk",
				"fast-export",
				"fast-import",
				"fetch-pack",
				"imap-send",
				// F-8: ubiquitous external subcommands (git-lfs, git-annex, git-flow, git-extras, …) are not aliases; a planted `!` alias for them is still caught by gitPlantedConfigExecution scanning the actual config files. Spelling `git-lfs` directly stays benign too.
				"lfs",
				"annex",
				"flow",
				"hub",
				"absorb",
				"filter-repo",
				"browse",
				"changelog",
				"contributing",
				"create-branch",
				"delete-branch",
				"delete-merged-branches",
				"delete-submodule",
				"delta",
				"effort",
				"extras",
				"feature",
				"graft",
				"ignore",
				"info",
				"local-commits",
				"missing",
				"pr",
				"pull-request",
				"refactor",
				"release",
				"rename-branch",
				"rename-tag",
				"repl",
				"squash",
				"stale-branches",
				"sweep",
				"sync",
				"touch",
				"undo",
				"unzip",
				"gh",
				"towncrier",
				"demo",
				"setup",
				"stage",
				"put",
			]);
			for (let k = 0; k < toks.length; k++) {
				if (tokenBase((toks[k] ?? "").toLowerCase()) !== "git") continue;
				const defined = new Set<string>();
				// shellTokens emits the value after `=` as its own token: skip that duplicate too, or `git -c user.name=x status` lands on `x` and treats it as the subcommand (same for attached -c<value> and --git-dir=<path>).
				const skipEqDup = (idx: number): number => {
					const t0 = toks[idx] ?? "";
					const eq0 = t0.indexOf("=");
					return eq0 >= 0 && eq0 + 1 < t0.length && (toks[idx + 1] ?? "") === t0.slice(eq0 + 1)
						? idx + 2
						: idx + 1;
				};
				let j = k + 1;
				while (j < toks.length) {
					const t = toks[j] ?? "";
					const l = t.toLowerCase();
					if (l === "-c") {
						const def = toks[j + 1] ?? "";
						if (def.startsWith("alias.") && def.indexOf("=") > "alias.".length) {
							const name = def.slice("alias.".length, def.indexOf("="));
							defined.add(name);
							j = skipEqDup(j + 1);
							// A quoted alias value is split by shellTokens on whitespace: consume its remaining fragments up to the invocation token (the alias name itself) or the next option, so a fragment is never mistaken for the subcommand.
							while (
								j < toks.length &&
								(toks[j] ?? "") !== name &&
								!(toks[j] ?? "").startsWith("-")
							)
								j++;
						} else {
							j = skipEqDup(j + 1);
						}
						continue;
					}
					if (l.startsWith("-c") && l.length > 2 && !l.startsWith("--")) {
						const def = t.slice(2).replace(/^=/, "");
						if (def.startsWith("alias.") && def.indexOf("=") > "alias.".length) {
							const name = def.slice("alias.".length, def.indexOf("="));
							defined.add(name);
							j = skipEqDup(j);
							while (
								j < toks.length &&
								(toks[j] ?? "") !== name &&
								!(toks[j] ?? "").startsWith("-")
							)
								j++;
						} else {
							j = skipEqDup(j);
						}
						continue;
					}
					if (
						l === "-C" ||
						l === "--git-dir" ||
						l === "--work-tree" ||
						l === "--namespace" ||
						l === "--super-prefix" ||
						l === "--config-env"
					) {
						j = skipEqDup(j + 1);
						continue;
					}
					if (
						l.startsWith("--git-dir=") ||
						l.startsWith("--work-tree=") ||
						l.startsWith("--namespace=") ||
						l.startsWith("--super-prefix=") ||
						l.startsWith("--config-env=") ||
						(l.startsWith("-c") && l.length > 2 && !l.startsWith("--"))
					) {
						j = skipEqDup(j);
						continue;
					}
					if (l === "--") {
						j++;
						break;
					}
					if (t.length > 1 && t.startsWith("-")) {
						j++;
						continue;
					}
					break;
				}
				const sub = tokenBase((toks[j] ?? "").toLowerCase());
				if (sub.length === 0 || defined.has(sub)) continue;
				// Bare non-builtin subcommand: not flagged here. Ordinary non-shell aliases (`git co`) and external subcommands must not hard-block; a persisted `!` shell alias for `sub` is caught by gitPlantedConfigExecution scanning the actual config files (alias section, line ~4559), and a same-command `-c alias.` definition by the unwrapped-value check above.
				void GIT_BUILTINS;
			}
		}
		// env -S/--split-string (incl. =/attached/quoted-flag forms), flock <lockfile> CMD, and versioned/unlisted interpreters: an interpreter token in command position (segment start exactly at the wrapper-stripped index, or after a leading env/flock) followed by a positional/code flag executes a script even when stripWrappers stops at a flag/lockfile token (`env -S '-u python3 setup'`, `env -S=python3 setup`, `flock lk python3.11 setup`). An interpreter merely mentioned after an ordinary command word (`echo python3 setup`, `grep python3 setup.py`) is not in command position and does not flag.
		// Single-command dispatchers whose executed command is an argument, not the first token: awk `system("python3 /tmp/setup")`, sed `s/.../.../e`, and `make -f FILE` (makefile recipes are shell commands). Unwrap them or the payload runs unchecked on a cannot-ask host.
		{
			const dispIdx = stripWrappers(toks);
			const dispBase = tokenBase((toks[dispIdx] ?? "").toLowerCase());
			// systemd-run -p ExecStart=CMD (or --property=ExecStart=CMD): the property value is the launched command, consumed as a wrapper flag value above, so unwrap it explicitly.
			for (let k = 0; k < toks.length; k++) {
				const em = /execstart=(\S+)/i.exec(toks[k] ?? "");
				if (!em) continue;
				const cand = [em[1] ?? "", ...toks.slice(k + 1)].join(" ").trim();
				if (cand.length > 0 && isScriptExecution(cand, depth + 1, budget)) return true;
			}
			if (dispBase === "crontab" || dispBase === "at") {
				// Scheduling dispatchers execute a file/stdin job later without the command ever being an interpreter/script token: `crontab /tmp/p.cron` installs that file as a cron table, `at -f /tmp/p.sh now` schedules it. Flag a file operand (`-f` for at, a positional/`-` for crontab) or an at timespec (stdin job); read-only `-l`/list and `--version`/`--help` probes stay benign.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				if (!restLow.some((l) => l === "--version" || l === "--help" || l === "-v" || l === "-V")) {
					for (let j = 0; j < rest.length; j++) {
						const l = restLow[j] ?? "";
						if (
							dispBase === "at" &&
							(l === "-f" ||
								l === "--file" ||
								l.startsWith("--file=") ||
								(l.startsWith("-f") && l.length > 2 && !l.startsWith("--")))
						)
							return true;
						if (l === "-u" || l === "--user" || l === "-t" || l === "-q" || l === "-d") {
							j++;
							continue;
						}
						if (l.length > 1 && l.startsWith("-")) continue;
						if (l === "-l" || l === "-r" || l === "-e") continue;
						if (l.length > 0) return true;
					}
				}
			} else if (dispBase === "make" || dispBase === "gmake") {
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				if (
					restLow.some(
						(l) =>
							l === "-f" ||
							(l.startsWith("-f") && l.length > 2 && !l.startsWith("--")) ||
							l.startsWith("--file") ||
							l.startsWith("--makefile"),
					)
				)
					return true;
				// Bare make (no target operand) runs the default target from the cwd makefile, and -C/--directory chdirs first: both execute makefile recipes exactly like -f does (a /tmp cwd or -C /tmp has no -f token and no token under PLUGIN_ROOT), so flag them. A named target with no -C/-f (`make test`) stays benign.
				let hasDir = false;
				const makeArgFlags = new Set(["-i", "--include", "-o", "--old-file", "--eval"]);
				for (let j = 0; j < rest.length; j++) {
					const t = rest[j] ?? "";
					const l = t.toLowerCase();
					if (l === "--") {
						break;
					}
					if (l === "-c" || l === "--directory") {
						hasDir = true;
						j++;
						continue;
					}
					if (
						l.startsWith("--directory=") ||
						(l.startsWith("-c") && l.length > 2 && !l.startsWith("--"))
					) {
						hasDir = true;
						continue;
					}
					if (l === "-f" || l === "--file" || l === "--makefile" || makeArgFlags.has(l)) {
						j++;
						continue;
					}
					if (l === "-j" || l === "--jobs") {
						if (/^\d+$/.test(rest[j + 1] ?? "")) j++;
						continue;
					}
					if (t.length > 1 && t.startsWith("-")) continue;
					if (isAssignment(t)) continue;
				}
				if (true) {
					const makeBase0 = effCwd.length > 0 ? effCwd : process.cwd();
					const mkDirs: string[] = [makeBase0];
					for (let j = 0; j < rest.length; j++) {
						const l = restLow[j] ?? "";
						if (l === "-c" || l === "--directory") {
							const v = rest[j + 1] ?? "";
							if (v.length > 0) mkDirs.push(resolve(makeBase0, expandShellValue(v, makeBase0)));
						} else if (l.startsWith("--directory="))
							mkDirs.push(
								resolve(
									makeBase0,
									expandShellValue((rest[j] ?? "").slice("--directory=".length), makeBase0),
								),
							);
						else if (l.startsWith("-c") && l.length > 2 && !l.startsWith("--"))
							mkDirs.push(
								resolve(
									makeBase0,
									expandShellValue((rest[j] ?? "").slice(2).replace(/^=/, ""), makeBase0),
								),
							);
					}
					const mkProbe = restLow.some(
						(l) => l === "--version" || l === "--help" || l === "-v" || l === "-h",
					);
					if (mkProbe && !hasDir) return false;
					const qaDirs: string[] = [];
					{
						const qa = shellWordsQuoteAware(text);
						for (let qj = 0; qj < qa.length; qj++) {
							const qt = qa[qj] ?? "";
							const ql = qt.toLowerCase();
							const qm = /^(?:-c|--directory)(?:=(.*))?$/i.exec(ql);
							if (qm) {
								const qv = qm[1] ?? qa[qj + 1] ?? "";
								if (qv.length > 0) qaDirs.push(resolve(makeBase0, expandShellValue(qv, makeBase0)));
							} else if (/^-c.+$/.test(ql) && !ql.startsWith("--"))
								qaDirs.push(
									resolve(makeBase0, expandShellValue(qt.slice(2).replace(/^=/, ""), makeBase0)),
								);
						}
					}
					if ([...mkDirs, ...qaDirs].some((d) => hasUnresolvedShellExpansion(d))) return true;
					return [...mkDirs, ...qaDirs].some((d) =>
						["Makefile", "makefile", "GNUmakefile"].some((n) => existsSync(join(d, n))),
					);
				}
			} else if (dispBase === "sqlite3") {
				// sqlite3 dot-commands .shell/.system run the following words as a shell command (`sqlite3 x.db .shell python3 /tmp/p.py`), never the first token: unwrap the suffix after the dot-command and recurse.
				for (let k = dispIdx + 1; k < toks.length; k++) {
					const dt = (toks[k] ?? "").toLowerCase();
					if (dt !== ".shell" && dt !== ".system") continue;
					const suffix = toks
						.slice(k + 1)
						.join(" ")
						.trim();
					if (suffix.length > 0 && isScriptExecution(suffix, depth + 1, budget)) return true;
				}
				// sqlite3 destinations other than .shell/.system: `.output`/`.once <path>` (separate or quoted-combined token) and SQL `writefile('<path>', ...)` truncate the named file in place, so a trusted/plugin destination there forges bun/rtk/source preserving owner/mode (F-8).
				{
					const baseSq = effCwd.length > 0 ? effCwd : process.cwd();
					const hitSq = (dvSq: string): boolean => {
						const vvSq = dvSq.replace(/^['"]|['"]$/g, "");
						if (!vvSq) return false;
						const absSq = resolve(baseSq, expandShellValue(vvSq, baseSq)).toLowerCase();
						return (
							isProtectedBinDir(dirname(absSq)) ||
							isProtectedBinDir(absSq) ||
							absSq.startsWith(PLUGIN_ROOT.toLowerCase().replace(/\/+$/, "") + "/")
						);
					};
					for (let k = dispIdx + 1; k < toks.length; k++) {
						const tsq = toks[k] ?? "";
						const wmSq = /writefile\s*\(\s*(?:'([^']+)'|"([^"]+)"|([^\s,)]+))/i.exec(tsq);
						if (wmSq && hitSq(wmSq[1] ?? wmSq[2] ?? wmSq[3] ?? "")) return true;
						const dmSq = /^\.(?:output|once)\b\s*(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(tsq);
						if (dmSq && hitSq(dmSq[1] ?? dmSq[2] ?? dmSq[3] ?? "")) return true;
						const tlSq = tsq.toLowerCase();
						if (
							(tlSq === ".output" || tlSq === ".once") &&
							toks[k + 1] !== undefined &&
							hitSq(toks[k + 1] ?? "")
						)
							return true;
					}
				}
			} else if (dispBase === "gdb") {
				// gdb launches a program without it being a plain interpreter positional: `--args CMD` runs CMD, `-x/--command FILE` runs a gdb command file (may itself shell out), and `-ex/--eval-command VALUE` runs VALUE (incl. gdb `shell CMD` / `python ...`). Unwrap each and recurse on the launched words.
				const rest = toks.slice(dispIdx + 1);
				const argsAt = rest.findIndex((t) => (t ?? "").toLowerCase() === "--args");
				if (argsAt >= 0) {
					const suffix = rest
						.slice(argsAt + 1)
						.join(" ")
						.trim();
					if (suffix.length > 0 && isScriptExecution(suffix, depth + 1, budget)) return true;
				}
				for (let k = 0; k < rest.length; k++) {
					const low = (rest[k] ?? "").toLowerCase();
					if (low === "-x" || low === "--command") {
						if ((rest[k + 1] ?? "").length > 0) return true;
					} else if (
						low.startsWith("--command=") ||
						(low.startsWith("-x") && low.length > 2 && !low.startsWith("--"))
					) {
						return true;
					} else if (low === "-ex" || low === "--eval-command") {
						const joined = rest
							.slice(k + 1)
							.join(" ")
							.trim();
						const unwrapped = joined
							.replace(/^(?:shell|system)\s+/i, "")
							.replace(/^python3?\s+/i, "");
						if (unwrapped.length > 0 && isScriptExecution(unwrapped, depth + 1, budget))
							return true;
						if (unwrapped.length > 0 && isScriptExecution(joined, depth + 1, budget)) return true;
					} else if (
						low.startsWith("--eval-command=") ||
						(low.startsWith("-ex") && low.length > 3 && !low.startsWith("--"))
					) {
						const joined = (rest[k] ?? "").slice(
							(rest[k] ?? "").indexOf("=") >= 0 ? (rest[k] ?? "").indexOf("=") + 1 : 3,
						);
						const unwrapped = joined
							.replace(/^(?:shell|system)\s+/i, "")
							.replace(/^python3?\s+/i, "");
						if (unwrapped.length > 0 && isScriptExecution(unwrapped, depth + 1, budget))
							return true;
					}
				}
			} else if (
				dispBase === "awk" ||
				dispBase === "gawk" ||
				dispBase === "mawk" ||
				dispBase === "nawk"
			) {
				if (
					toks
						.slice(dispIdx + 1)
						.map((t) => (t ?? "").toLowerCase())
						.some(
							(l) =>
								l === "-f" ||
								(l.startsWith("-f") && l.length > 2 && !l.startsWith("--")) ||
								l.startsWith("--file"),
						)
				)
					return true;
				for (const sm of text.matchAll(/system\s*\(/g)) {
					let arg = "";
					let d = 1;
					let inStr = false;
					for (let q = (sm.index ?? 0) + sm[0].length; q < text.length && d > 0; q++) {
						const ch = text[q] ?? "";
						if (inStr) {
							arg += ch;
							if (ch === "\\" && q + 1 < text.length) arg += text[++q] ?? "";
							else if (ch === '"') inStr = false;
							continue;
						}
						if (ch === '"') {
							inStr = true;
							arg += ch;
							continue;
						}
						if (ch === "(") d++;
						else if (ch === ")") {
							d--;
							if (d === 0) break;
						}
						arg += ch;
					}
					const literals = [...arg.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) =>
						(m[1] ?? "").replace(/\\(.)/g, "$1"),
					);
					const residual = arg.replace(/"(?:\\.|[^"\\])*"/g, "");
					if (literals.length === 0 || /[A-Za-z_$]/.test(residual)) return true;
					if (isScriptExecution(literals.join(""), depth + 1, budget)) return true;
					if (literals.some((lit) => isScriptExecution(lit, depth + 1, budget))) return true;
				}
			} else if (dispBase === "sed" || dispBase === "gsed") {
				if (
					toks
						.slice(dispIdx + 1)
						.map((t) => (t ?? "").toLowerCase())
						.some(
							(l) =>
								l === "-f" ||
								(l.startsWith("-f") && l.length > 2 && !l.startsWith("--")) ||
								l.startsWith("--file"),
						)
				)
					return true;
				for (const qm of text.matchAll(/["']([^"']+)["']/g)) {
					const s = qm[1] ?? "";
					if (/system\s*\(/.test(s)) {
						for (const sm of s.matchAll(/"([^"]+)"/g))
							if (sm[1] && isScriptExecution(sm[1], depth + 1, budget)) return true;
					} else if (/s[/|#][^/|#]*[/|#][^/|#]*[/|#][a-z]*e[a-z]*$/i.test(s.trim())) return true;
				}
			} else if (
				dispBase === "vim" ||
				dispBase === "vi" ||
				dispBase === "nvim" ||
				dispBase === "nvi" ||
				dispBase === "ex" ||
				dispBase === "view"
			) {
				// vim/nvim -c/--cmd/+CMD ex commands execute without CMD ever being the first token: `call system('python3 setup')`, `:!python3 setup`, `:python3 ...`, `:source FILE`, `lua os.execute(...)`. `-S FILE` sources a script file. Unwrap system-like calls in the raw text (quotes intact there; shellTokens mangles them) and the -c operands, or the payload runs unchecked on a cannot-ask host.
				const rest = toks.slice(dispIdx + 1);
				for (let k = 0; k < rest.length; k++) {
					const low = (rest[k] ?? "").toLowerCase();
					if (low === "-s" || low === "-S") {
						if ((rest[k + 1] ?? "").length > 0) return true;
					} else if (low.startsWith("-s") && low.length > 2 && !low.startsWith("--")) {
						return true;
					}
				}
				// -u/-U vimrc operands run at startup before any -c: `vim -u /tmp/proj/vimrc -c qa! x` executes a planted vimrc (e.g. calling system(...)) with no dangerous ex command in this text, so any real vimrc operand (separate, attached, =-joined, or bundled after other short flags) flags; `-u NONE`/`-U NONE` disable the rc file and stay benign.
				for (let k = 0; k < rest.length; k++) {
					const rawV = rest[k] ?? "";
					if (rawV === "--") break;
					if (rawV.length < 2 || !rawV.startsWith("-") || rawV.startsWith("--")) continue;
					const vm = /^-([A-Za-z]*)([uU])(.*)$/.exec(rawV);
					if (!vm) continue;
					let operand = vm[3] ?? "";
					if (operand.startsWith("=")) operand = operand.slice(1);
					if (operand.length === 0) {
						operand = rest[k + 1] ?? "";
						k++;
					}
					if (operand.length > 0 && operand.toLowerCase() !== "none") return true;
				}
				const exCmds: string[] = [];
				for (let k = 0; k < rest.length; k++) {
					const raw = rest[k] ?? "";
					const low = raw.toLowerCase();
					if (low === "-c" || low === "--cmd" || low === "--command")
						exCmds.push(rest.slice(k + 1).join(" "));
					else if (low.startsWith("--cmd="))
						exCmds.push([raw.slice("--cmd=".length), ...rest.slice(k + 1)].join(" "));
					else if (low.startsWith("--command="))
						exCmds.push([raw.slice("--command=".length), ...rest.slice(k + 1)].join(" "));
					else if (low.startsWith("-c") && low.length > 2 && !low.startsWith("--"))
						exCmds.push([raw.slice(2).replace(/^=/, ""), ...rest.slice(k + 1)].join(" "));
					else if (raw.startsWith("+") && raw.length > 1)
						exCmds.push([raw.slice(1), ...rest.slice(k + 1)].join(" "));
				}
				let sawSystem = false;
				let sawQuotedSystem = false;
				for (const sm of text.matchAll(
					/\b(?:systemlist|system|jobstart|job_start)\s*\(|\bos\.(?:execute|system)\s*\(/g,
				)) {
					sawSystem = true;
					let arg = "";
					let d = 1;
					let quote = "";
					for (let q = (sm.index ?? 0) + sm[0].length; q < text.length && d > 0; q++) {
						const ch = text[q] ?? "";
						if (quote) {
							arg += ch;
							if (ch === "\\" && q + 1 < text.length) arg += text[++q] ?? "";
							else if (ch === quote) quote = "";
							continue;
						}
						if (ch === "'" || ch === '"') {
							quote = ch;
							arg += ch;
							continue;
						}
						if (ch === "(") d++;
						else if (ch === ")") {
							d--;
							if (d === 0) break;
						}
						arg += ch;
					}
					const literals = [...arg.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)].map((m) =>
						(m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1"),
					);
					const residual = arg.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "");
					if (literals.length === 0 || /[A-Za-z_$]/.test(residual)) return true;
					sawQuotedSystem = true;
					if (isScriptExecution(literals.join(""), depth + 1, budget)) return true;
					if (literals.some((lit) => isScriptExecution(lit, depth + 1, budget))) return true;
				}
				if (sawSystem && !sawQuotedSystem) return true;
				for (const cmd of exCmds) {
					const trimmed = cmd.trim().replace(/^:/, "").trim();
					if (trimmed.length === 0) continue;
					if (trimmed.startsWith("!")) {
						if (isScriptExecution(trimmed.slice(1).trim(), depth + 1, budget)) return true;
						continue;
					}
					if (/^(?:source|so)\s+\S/i.test(trimmed)) return true;
					if (/^(?:python3?|py3|lua|perl|ruby|node)\b/i.test(trimmed)) {
						if (isScriptExecution(trimmed, depth + 1, budget)) return true;
						continue;
					}
					const unwrapped = trimmed.replace(/^(?:call|execute|exec)\s+/i, "").trim();
					if (unwrapped !== trimmed && isScriptExecution(unwrapped, depth + 1, budget)) return true;
					if (isScriptExecution(trimmed, depth + 1, budget)) return true;
				}
			} else if (dispBase === "ssh" || dispBase === "scp" || dispBase === "sftp") {
				// ssh/scp/sftp -F FILE reads FILE as config before connecting; a config ProxyCommand/LocalCommand runs via /bin/sh locally, and its contents are not in this command to unwrap (inline -o below only covers spelled-out values). Any -F with a real config path (separate, attached, bundled after other short flags, or --config) fails closed; `-F none` disables config files and stays benign.
				for (let k = dispIdx + 1; k < toks.length; k++) {
					const rawF = toks[k] ?? "";
					const lowF = rawF.toLowerCase();
					let cfg = "";
					if (rawF === "-F" || lowF === "--config") cfg = toks[k + 1] ?? "";
					else if (/^--config=/.test(lowF)) cfg = rawF.slice("--config=".length);
					else if (
						/^-[A-Za-z]*F.+/.test(rawF) &&
						!rawF.startsWith("--") &&
						!rawF.startsWith("-o")
					) {
						// The config value follows the flag f itself (at the end of the /^-[a-z]*f/ match), not the last f in the token -- a path like /tmp/sshconf contains its own f, which lastIndexOf would wrongly slice on, emptying cfg.
						const fMatch = /^-[A-Za-z]*F/.exec(rawF);
						cfg = rawF.slice((fMatch?.[0] ?? "-f").length).replace(/^=/, "");
					}
					if (cfg.length > 0 && cfg.toLowerCase() !== "none") return true;
				}
				// ssh -o ProxyCommand=CMD (and LocalCommand with PermitLocalCommand) runs CMD locally before connecting: the launched command is an option value, never the first token, so unwrap it and recurse (`ssh -o ProxyCommand='python3 /tmp/p.py' host`).
				for (let k = dispIdx + 1; k < toks.length; k++) {
					const raw = toks[k] ?? "";
					const m = /^(?:proxycommand|localcommand)\s*=\s*(.*)$/i.exec(raw);
					let val = m ? (m[1] ?? "") : "";
					let valAt = k + 1;
					if (!m && /^(?:proxycommand|localcommand)$/i.test(raw)) {
						val = toks[k + 1] ?? "";
						valAt = k + 2;
					} else if (
						!m &&
						(raw.toLowerCase() === "-o" || (raw.toLowerCase().startsWith("-o") && raw.length > 2))
					) {
						const opt = raw.toLowerCase() === "-o" ? (toks[k + 1] ?? "") : raw.slice(2);
						const om = /^(?:proxycommand|localcommand)\s*=\s*(.*)$/i.exec(opt);
						if (om) {
							val = om[1] ?? "";
							valAt = raw.toLowerCase() === "-o" ? k + 2 : k + 1;
						}
					}
					if (
						val.length === 0 ||
						val
							.trim()
							.replace(/^['"]+|['"]+$/g, "")
							.toLowerCase() === "none"
					)
						continue;
					// shellTokens emits the =value as its own token and splits the quoted value on whitespace: reassemble value plus following words and recurse on that launched command.
					const cand = [val.replace(/^['"]+/, ""), ...toks.slice(valAt)].join(" ").trim();
					if (cand.length > 0 && isScriptExecution(cand, depth + 1, budget)) return true;
				}
				const sshConfigHasExecCommand = (): boolean => {
					try {
						const rawHomes = [
							...(budget.homes ?? []),
							...capturedEnvValues(text, "HOME").map((hv) =>
								expandShellValue(hv, effCwd.length > 0 ? effCwd : process.cwd()),
							),
						];
						if (rawHomes.some((hv) => hasUnresolvedShellExpansion(hv))) return true;
						const homes = [
							...new Set([
								homedir(),
								...resolveCapturedValues(rawHomes, [effCwd.length > 0 ? effCwd : process.cwd()]),
							]),
						];
						let destHost = "";
						{
							const aFlags = new Set([
								"-b",
								"-B",
								"-c",
								"-D",
								"-E",
								"-e",
								"-F",
								"-I",
								"-i",
								"-J",
								"-l",
								"-L",
								"-m",
								"-o",
								"-p",
								"-Q",
								"-R",
								"-S",
								"-w",
								"-W",
								"--config",
							]);
							for (let k = dispIdx + 1; k < toks.length; k++) {
								const t = toks[k] ?? "";
								if (t === "--") {
									destHost = toks[k + 1] ?? "";
									break;
								}
								if (t.length > 1 && t.startsWith("-")) {
									const eq = t.indexOf("=");
									if (eq < 0 && aFlags.has(t)) k++;
									else if (eq >= 0 && (toks[k + 1] ?? "") === t.slice(eq + 1)) k++;
									continue;
								}
								destHost = t;
								break;
							}
							destHost =
								(destHost.split("@").pop() ?? "")
									.replace(/^\[([^\]]+)\].*$/, "$1")
									.split(":")[0]
									?.toLowerCase() ?? "";
						}
						const queue: string[] = [
							...homes.map((h) => join(h, ".ssh", "config")),
							"/etc/ssh/ssh_config",
						];
						const seen = new Set<string>();
						while (queue.length > 0) {
							const f = queue.shift() ?? "";
							if (seen.has(f)) continue;
							if (seen.size > 64) return true;
							seen.add(f);
							let content = "";
							{
								let boundedF: string | null = null;
								try {
									boundedF = readBoundedRegularFile(f);
								} catch {
									return true;
								}
								if (boundedF === null) continue;
								content = boundedF;
							}
							{
								let hostPatterns: string[] | null = null;
								const hostApplies = (): boolean => {
									if (hostPatterns === null || destHost.length === 0) return true;
									let pos = false;
									for (const p0 of hostPatterns) {
										const neg = p0.startsWith("!");
										const p = neg ? p0.slice(1) : p0;
										const re = new RegExp(
											"^" +
												p
													.replace(/[.+^${}()|[\]\\]/g, "\\$&")
													.replace(/\*/g, ".*")
													.replace(/\?/g, ".") +
												"$",
											"i",
										);
										if (re.test(destHost)) {
											if (neg) return false;
											pos = true;
										}
									}
									return pos;
								};
								for (const line of content.split("\n")) {
									const hm = /^\s*Host\s+(?:=\s*)?(.+)$/i.exec(line);
									if (hm) {
										hostPatterns = (hm[1] ?? "").trim().split(/\s+/).filter(Boolean);
										continue;
									}
									const m = /^\s*(?:ProxyCommand|LocalCommand)\s*(?:=\s*|\s+)(.+)$/i.exec(line);
									if (m && hostApplies()) {
										const v = (m[1] ?? "").trim().replace(/^['"]+|['"]+$/g, "");
										if (v.length > 0 && v.toLowerCase() !== "none") return true;
									}
								}
							}
							for (const m of content.matchAll(/^\s*Include\s*(?:=\s*|\s+)(.+)$/gim)) {
								for (const patRaw of (m[1] ?? "")
									.trim()
									.split(/\s+/)
									.filter((t) => t.length > 0 && !t.startsWith("#"))) {
									const pat = patRaw.replace(/^['"]+|['"]+$/g, "").replace(/%[A-Za-z%]/g, "*");
									const bases: string[] = [];
									if (pat.startsWith("~/") || pat === "~")
										for (const h of homes)
											bases.push(
												pat === "~" ? h : join(h, pat.slice(2)).replace(/\/\.\.\//g, "/../"),
											);
									else if (isAbsolute(pat)) bases.push(pat);
									else {
										bases.push(join(dirname(f), pat));
										bases.push(join(dirname(f), ".ssh", pat));
										for (const h of homes) bases.push(join(h, ".ssh", pat));
										bases.push(join("/etc/ssh", pat));
									}
									for (const b of bases)
										for (const g of expandGlobPath(b)) if (!seen.has(g)) queue.push(g);
								}
							}
						}
					} catch {
						return false;
					}
					return false;
				};
				// Implicit default config (F-8/F-12): plain `ssh host` reads ~/.ssh/config (and the system config) before connecting, so a ProxyCommand/LocalCommand actually planted there runs via the user shell with no -F or inline token here to unwrap. Flag only when such a directive is present in the real config files; a merely possible default config stays benign, as do `-F none`, probes, and no-operand usage.
				{
					const sshRest = toks.slice(dispIdx + 1);
					const sshLow = sshRest.map((t) => (t ?? "").toLowerCase());
					// `-F none`/`--config none` (separate, attached, =-joined, or bundled after other short flags) disables config files ONLY before the destination: after the destination (or `--`) ssh treats it as the remote command, so `ssh example.com -F none` still reads ~/.ssh/config and must flag.
					let cfgNone = false;
					{
						const cfgArgFlags = new Set([
							"-b",
							"-B",
							"-c",
							"-D",
							"-E",
							"-e",
							"-F",
							"-I",
							"-i",
							"-J",
							"-l",
							"-L",
							"-m",
							"-o",
							"-p",
							"-Q",
							"-R",
							"-S",
							"-w",
							"-W",
							"--config",
						]);
						for (let k = 0; k < sshLow.length; k++) {
							const l = sshLow[k] ?? "";
							if (
								((sshRest[k] ?? "") === "-F" || l === "--config") &&
								(sshLow[k + 1] ?? "") === "none"
							)
								cfgNone = true;
							else if (
								l === "--config=none" ||
								/^-[A-Za-z]*Fnone$/.test(sshRest[k] ?? "") ||
								/^-[A-Za-z]*F=none$/.test(sshRest[k] ?? "")
							)
								cfgNone = true;
							if (l === "--") break;
							if ((sshRest[k] ?? "").length > 1 && (sshRest[k] ?? "").startsWith("-")) {
								if (l.indexOf("=") < 0 && cfgArgFlags.has(l)) k++;
								continue;
							}
							if ((sshRest[k] ?? "").length > 0) break;
						}
					}
					// Only probe tokens before the destination count: tokens after it are the remote command, not local ssh options (`ssh example.com -V` still reads ~/.ssh/config).
					let sshProbe = false;
					{
						const probeFlags = new Set([
							"-b",
							"-B",
							"-c",
							"-D",
							"-E",
							"-e",
							"-F",
							"-I",
							"-i",
							"-J",
							"-l",
							"-L",
							"-m",
							"-o",
							"-p",
							"-Q",
							"-R",
							"-S",
							"-w",
							"-W",
							"--config",
						]);
						for (let k = 0; k < sshLow.length; k++) {
							const l = sshLow[k] ?? "";
							if (l === "--version" || l === "-V" || l === "--help" || l === "-h") sshProbe = true;
							if (l === "--") break;
							if ((sshRest[k] ?? "").length > 1 && (sshRest[k] ?? "").startsWith("-")) {
								const eqp = l.indexOf("=");
								if (eqp < 0 && probeFlags.has(l)) k++;
								continue;
							}
							if ((sshRest[k] ?? "").length > 0) break;
						}
					}
					const SSH_ARG_FLAGS: ReadonlySet<string> = new Set([
						"-b",
						"-B",
						"-c",
						"-D",
						"-E",
						"-e",
						"-F",
						"-I",
						"-i",
						"-J",
						"-l",
						"-L",
						"-m",
						"-o",
						"-p",
						"-Q",
						"-R",
						"-S",
						"-w",
						"-W",
						"--config",
					]);
					let hasOperand = false;
					for (let k = 0; k < sshRest.length; k++) {
						const t = sshRest[k] ?? "";
						const l = (t ?? "").toLowerCase();
						if (l === "--") {
							if (k + 1 < sshRest.length) hasOperand = true;
							break;
						}
						if (t.length > 1 && t.startsWith("-")) {
							const eq = l.indexOf("=");
							const fl = eq >= 0 ? l.slice(0, eq) : l;
							if (eq < 0 && SSH_ARG_FLAGS.has(fl)) k++;
							continue;
						}
						if (t.length > 0) {
							hasOperand = true;
							break;
						}
					}
					if (!cfgNone && !sshProbe && hasOperand && sshConfigHasExecCommand()) return true;
				}
			} else if (dispBase === "npm" || dispBase === "pnpm" || dispBase === "yarn") {
				// Package-runner dispatchers launch a command after an ordinary subcommand word: `npm exec tsx file`, `npm x python3 file`, `pnpm exec/dlx CMD`, `yarn dlx/exec CMD`. Unwrap the suffix after exec/dlx/x (skipping runner flags/`--`) and recurse, like npx/bunx wrappers.
				const rest = toks.slice(dispIdx + 1);
				const subAt = rest.findIndex((t) => {
					const l = (t ?? "").toLowerCase();
					return l === "exec" || l === "dlx" || l === "x";
				});
				// `npm/pnpm/yarn run <name>` (and run-script) executes the package.json script named <name>: arbitrary code from the cwd manifest, with no script-extension/path operand. Any non-flag script operand after `run` is script execution.
				const runAt = rest.findIndex((t) => {
					const l = (t ?? "").toLowerCase();
					return l === "run" || l === "run-script";
				});
				if (
					runAt >= 0 &&
					rest.slice(runAt + 1).some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"))
				)
					return true;
				// Implicit script shortcuts (`npm test/start`, `pnpm test`, `yarn test`) and bare pnpm/yarn script names (`pnpm build`, `yarn build`) execute package scripts exactly like `run <name>`; unknown positionals are scripts for pnpm/yarn but not npm (npm requires `run`). Known PM builtins and `--version` probes stay benign.
				{
					const PM_ARG_FLAGS = new Set([
						"--prefix",
						"--registry",
						"--workspace",
						"--dir",
						"-C",
						"-c",
						"--chdir",
						"--use-config-dir",
						"--global-dir",
						"--store-dir",
						"--modules-dir",
					]);
					let pmSub = "";
					let pmDir = "";
					for (let j = 0; j < rest.length; j++) {
						const t = rest[j] ?? "";
						if (t === "--") break;
						if (t === "=") continue;
						if (t.length > 1 && t.startsWith("-")) {
							const eq = t.indexOf("=");
							const fl = eq >= 0 ? t.slice(0, eq).toLowerCase() : t.toLowerCase();
							const isDirFlag =
								fl === "--prefix" ||
								fl === "--dir" ||
								fl === "-c" ||
								fl === "--chdir" ||
								fl === "--global-dir";
							if (eq >= 0) {
								if (isDirFlag) pmDir = t.slice(eq + 1);
								if ((rest[j + 1] ?? "") === t.slice(eq + 1)) j++;
								continue;
							}
							if (PM_ARG_FLAGS.has(fl)) {
								let v = rest[j + 1] ?? "";
								j++;
								if (v === "=") {
									v = rest[j + 1] ?? "";
									j++;
								}
								if (isDirFlag && v.length > 0) pmDir = v;
								continue;
							}
							if (/^-c.+/i.test(t) && !t.startsWith("--") && fl !== "-c") {
								pmDir = t.slice(2).replace(/^=/, "");
								continue;
							}
							continue;
						}
						if (t.startsWith("=")) continue;
						if (t.length > 0 && pmSub.length === 0) pmSub = t.toLowerCase();
					}
					if (
						pmSub === "install" ||
						pmSub === "i" ||
						pmSub === "ci" ||
						pmSub === "add" ||
						pmSub === "global"
					) {
						const pmBase = effCwd.length > 0 ? effCwd : process.cwd();
						const pmDirs: string[] = [pmDir.length > 0 ? expandShellValue(pmDir, pmBase) : "."];
						{
							const evPm = shellVarAssignments(text, pmBase);
							for (const ek of [
								"npm_config_prefix",
								"NPM_CONFIG_PREFIX",
								"pnpm_config_prefix",
								"PNPM_CONFIG_PREFIX",
								"PNPM_HOME",
								"pnpm_home",
							]) {
								const evv = evPm.get(ek);
								if (evv) pmDirs.push(evv);
							}
							for (const dI of inheritedInstallPrefixDirs(pmBase, text)) pmDirs.push(dI);
							for (const at of rest) {
								const atl = (at ?? "").toLowerCase();
								if (atl.length === 0 || atl.startsWith("-") || atl === pmSub || atl === "=")
									continue;
								const aexp = expandShellValue(at, pmBase);
								if (
									!hasUnresolvedShellExpansion(aexp) &&
									(isAbsolute(aexp) || aexp.startsWith(".") || aexp.includes("/"))
								) {
									const adir = resolve(pmBase, aexp);
									try {
										if (existsSync(join(adir, "package.json"))) pmDirs.push(adir);
									} catch {
										/* not a local package dir */
									}
								}
							}
						}
						{
							const qa = shellWordsQuoteAware(text);
							for (let qj = 0; qj < qa.length; qj++) {
								const qt = qa[qj] ?? "";
								const ql = qt.toLowerCase();
								const qm = /^(?:--prefix|--dir|--chdir|-c)(?:=(.*))?$/i.exec(ql);
								if (qm) {
									const qv = qm[1] ?? qa[qj + 1] ?? "";
									if (qv.length > 0) pmDirs.push(expandShellValue(qv, pmBase));
								} else if (/^-c.+$/.test(ql) && !ql.startsWith("--"))
									pmDirs.push(expandShellValue(qt.slice(2).replace(/^=/, ""), pmBase));
							}
						}
						if (pmDirs.some((pd) => hasUnresolvedShellExpansion(pd))) return true;
						if (pmDirs.some((pd) => existsSync(join(resolve(pmBase, pd), "package.json"))))
							return true;
						const pmGlobal =
							pmSub === "global" ||
							rest.some((t) => {
								const tl = (t ?? "").toLowerCase();
								return (
									tl === "-g" || tl === "--global" || (/^-[a-z]+$/.test(tl) && tl.includes("g"))
								);
							});
						if (pmGlobal && ["install", "i", "ci", "add", "global"].includes(pmSub)) {
							const effPm = effectiveInstallPrefix(pmBase, text);
							if (
								effPm === null ||
								hasUnresolvedShellExpansion(effPm) ||
								isProtectedInstallPrefixPath(resolve(pmBase, effPm))
							)
								return true;
						}
					}
					// F-9: a bare registry install (`npm install <pkg>`, `pnpm add <pkg>`, `yarn add <pkg>`) in a manifest-less cwd runs dependency lifecycle scripts at install time, exactly like pip/bun installs, so a package operand on a non-global install flags regardless of the package.json/global-prefix probes above. Global installs keep the demonstrably-safe-prefix exception handled above; an install with no package operand stays benign.
					{
						const _pmGlob9 =
							pmSub === "global" ||
							rest.some((t) => {
								const tl = (t ?? "").toLowerCase();
								return (
									tl === "-g" || tl === "--global" || (/^-[a-z]+$/.test(tl) && tl.includes("g"))
								);
							});
						if (!_pmGlob9 && ["install", "i", "ci", "add"].includes(pmSub)) {
							const _argFl9 = new Set([
								"--prefix",
								"--registry",
								"--dir",
								"-c",
								"--chdir",
								"--global-dir",
								"--global-bin-dir",
								"--store-dir",
								"--modules-dir",
								"--userconfig",
								"--cache",
								"--tag",
								"--access",
							]);
							const _subIdx9 = rest.findIndex((t) => (t ?? "").toLowerCase() === pmSub);
							for (let _j9 = _subIdx9 >= 0 ? _subIdx9 + 1 : 0; _j9 < rest.length; _j9++) {
								const _t9 = rest[_j9] ?? "";
								if (_t9 === "--") break;
								if (_t9.length > 1 && _t9.startsWith("-")) {
									const _eq9 = _t9.indexOf("=");
									const _fl9 = (_eq9 >= 0 ? _t9.slice(0, _eq9) : _t9).toLowerCase();
									if (_eq9 < 0 && _argFl9.has(_fl9)) _j9++;
									continue;
								}
								if (_t9 === "=" || _t9.length === 0) continue;
								return true;
							}
						}
					}
					if (
						pmSub === "test" ||
						pmSub === "t" ||
						pmSub === "tst" ||
						pmSub === "start" ||
						pmSub === "stop" ||
						pmSub === "restart"
					)
						return true;
					if ((dispBase === "pnpm" || dispBase === "yarn") && pmSub.length > 0) {
						const PM_BUILTINS = new Set([
							"install",
							"add",
							"remove",
							"update",
							"upgrade",
							"publish",
							"audit",
							"bin",
							"cache",
							"config",
							"create",
							"dedupe",
							"deploy",
							"dlx",
							"doctor",
							"env",
							"exec",
							"explain",
							"fetch",
							"global",
							"help",
							"import",
							"init",
							"licenses",
							"link",
							"list",
							"login",
							"logout",
							"node",
							"out",
							"outdated",
							"pack",
							"patch",
							"patch-commit",
							"prune",
							"rebuild",
							"recursive",
							"release",
							"restart",
							"root",
							"run",
							"server",
							"setup",
							"start",
							"stop",
							"store",
							"test",
							"unlink",
							"unplug",
							"version",
							"versions",
							"view",
							"why",
							"workspace",
							"workspaces",
							"autoclean",
							"generate-lock-entry",
							"info",
							"owner",
							"plugin",
							"policies",
							"tag",
							"team",
							"unlink",
							"x",
							"set",
							"approve-builds",
							"ignored-builds",
							"fetch",
							"update-config",
							"catalog",
							"ignored",
							"licenses",
							"--version",
							"-v",
							"-h",
							"--help",
							"help",
							"rebuild",
							"prepare",
							"refresh",
							"i",
							"up",
							"rm",
							"un",
							"install-test",
							"peer",
							"approve",
							"patchelf",
						]);
						if (!PM_BUILTINS.has(pmSub)) return true;
					}
				}
				if (subAt >= 0) {
					let s = subAt + 1;
					while (s < rest.length) {
						const t = rest[s] ?? "";
						if (t === "--") {
							s++;
							break;
						}
						if (t.length > 1 && t.startsWith("-")) {
							const eq = t.indexOf("=");
							const fl = eq >= 0 ? t.slice(0, eq).toLowerCase() : t.toLowerCase();
							s +=
								eq < 0 &&
								(fl === "-p" ||
									fl === "--package" ||
									fl === "--shell" ||
									fl === "--entry" ||
									fl === "-c" ||
									fl === "--call")
									? 2
									: 1;
							continue;
						}
						break;
					}
					const suffix = rest.slice(s).join(" ").trim();
					// F-12: any non-probe package operand after exec/dlx/x flags directly (bare registry pkg executes code); only a flag-only suffix with a version/help probe stays benign.
					if (suffix.length > 0) {
						const sufLow = rest.slice(s).map((t) => (t ?? "").toLowerCase());
						const probeOnly =
							sufLow.every((t) => t.startsWith("-")) &&
							sufLow.some((t) => t === "--version" || t === "-v" || t === "--help" || t === "-h");
						if (sufLow.some((t) => t.length > 0 && !t.startsWith("-"))) return true;
						if (!probeOnly) return true;
						if (isScriptExecution(suffix, depth + 1, budget)) return true;
					}
				}
			} else if (dispBase === "rsync") {
				// rsync -e/--rsh=<command> (F-11): rsync launches <command> locally as its remote-shell transport, so the payload is an option value after an ordinary command word, never the first token. Unwrap the value plus following operands and recurse (tar/ssh-proxy pattern); an interpreter-first value flags even with no following operand.
				let rsyncTransport = false;
				for (let k = dispIdx + 1; k < toks.length; k++) {
					const raw = toks[k] ?? "";
					const low = raw.toLowerCase();
					let val = "";
					let valAt = k + 1;
					if (low === "-e" || low === "--rsh") {
						val = toks[k + 1] ?? "";
						valAt = k + 2;
					} else if (low.startsWith("--rsh=")) {
						val = raw.slice("--rsh=".length);
						valAt = k + 1;
					} else if (/^-[a-z]*e$/.test(low) && !low.startsWith("--")) {
						val = toks[k + 1] ?? "";
						valAt = k + 2;
					} else if (/^-[a-z]*e.+/.test(low) && !low.startsWith("--")) {
						val = raw.slice(low.indexOf("e") + 1).replace(/^=/, "");
						valAt = k + 1;
					} else continue;
					rsyncTransport = true;
					const cleanVal = val
						.replace(/^['"]+/, "")
						.replace(/['"]+$/, "")
						.trim();
					if (cleanVal.length === 0) continue;
					const firstWord = tokenBase((cleanVal.split(/\s+/)[0] ?? "").toLowerCase());
					if (firstWord.length > 0 && isInterpreterBase(firstWord)) return true;
					const cand = [cleanVal, ...toks.slice(valAt)].join(" ").trim();
					if (cand.length > 0 && isScriptExecution(cand, depth + 1, budget)) return true;
					// A plain ssh transport (`-e ssh`) reads the default ~/.ssh/config ProxyCommand like bare ssh; recurse already covers operands, but a bare `-e ssh` with only flags still defaults.
					if (
						tokenBase(cleanVal.split(/\s+/)[0]?.toLowerCase() ?? "") === "ssh" &&
						!/yet/.test(cleanVal) &&
						!cleanVal.toLowerCase().includes("-f none") &&
						!/-[a-z]*fnone/.test(cleanVal.toLowerCase())
					) {
						const after = toks.slice(valAt).map((t) => (t ?? "").toLowerCase());
						if (!after.some((l) => l === "--version" || l === "-V")) return true;
					}
				}
				// F-9: remote rsync without -e/--rsh uses ssh default transport reading ~/.ssh/config ProxyCommand; flag remote operands and daemon mode like bare ssh. Local-only copies stay benign.
				if (!rsyncTransport) {
					const rrest = toks.slice(dispIdx + 1);
					if (rrest.some((t) => (t ?? "").toLowerCase().startsWith("--daemon"))) return true;
					for (const t of rrest) {
						const tok = (t ?? "").replace(/^['"]+|['"]+$/g, "");
						if (tok.startsWith("rsync://") || tok.includes("::")) return true;
						if (/^\[[^\]]+\]:/.test(tok)) return true;
						// Any operand with a colon before its first slash is an rsync remote host:path (user@host, host, bracketed IPv6), not a local path -- rsync itself parses it that way, so broader than a hostname charset.
						const colonAt = tok.indexOf(":");
						const slashAt = tok.indexOf("/");
						if (
							colonAt > 0 &&
							(slashAt < 0 || colonAt < slashAt) &&
							!tok.startsWith("-") &&
							!tok.startsWith("/") &&
							!tok.startsWith(".") &&
							!/^[a-z]:[\\/]/i.test(tok)
						)
							return true;
					}
				}
			} else if (
				dispBase === "just" ||
				dispBase === "task" ||
				dispBase === "go-task" ||
				dispBase === "ninja"
			) {
				// Recipe runners (F-10) execute shell recipes from a cwd recipe file (justfile/Taskfile/build.ninja) with no interpreter/script/path token (`just build`, bare `just`, `task build`, `ninja target`), exactly like bare `make`. Flag every non-probe invocation; listing/showing recipes and version/help probes stay benign.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				// -v is --verbose (not a version probe) for go-task/ninja/just: bare `task -v`/`ninja -v`/`just -v` still executes the default task/target/recipe from the cwd recipe file, so -v never counts as a probe. Only --version/-V (ninja/just)/--help/-h probe, and only with no positional operand (`task -v evil`, `ninja -v clean` execute the named task/target).
				const probeTokens: ReadonlySet<string> =
					dispBase === "task" || dispBase === "go-task"
						? new Set(["--version", "--help", "-h"])
						: new Set(["--version", "-V", "--help", "-h"]);
				const probeToken = restLow.some((l) => probeTokens.has(l));
				const hasPositional = rest.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"));
				const probe = probeToken && !hasPositional;
				const listOnly =
					dispBase === "ninja"
						? restLow.some(
								(l, idx) =>
									l === "-t" &&
									[
										"targets",
										"rules",
										"commands",
										"deps",
										"graph",
										"inputs",
										"missingdeps",
									].includes(restLow[idx + 1] ?? ""),
							)
						: dispBase === "just"
							? restLow.some(
									(l) =>
										l === "--list" ||
										l === "--list-all" ||
										l === "--summary" ||
										l === "--dump" ||
										l === "--show" ||
										l === "-s" ||
										l === "--variables" ||
										l === "--init" ||
										l === "-l" ||
										l === "--fmt" ||
										l === "--format" ||
										l === "--evaluate",
								)
							: restLow.some(
									(l) =>
										l === "--list" ||
										l === "--list-all" ||
										l === "--summary" ||
										l === "--show" ||
										l === "--dry" ||
										(l === "--init" && false),
								);
				if (!probe && !listOnly) return true;
			} else if (
				dispBase === "pip" ||
				dispBase === "pip3" ||
				dispBase === "uv" ||
				dispBase === "uvx" ||
				dispBase === "poetry" ||
				dispBase === "pipx" ||
				dispBase === "conda" ||
				dispBase === "mise" ||
				dispBase === "direnv" ||
				dispBase === "gem"
			) {
				// Run dispatchers launch a command after an ordinary subcommand word: `uv run CMD`, `poetry run CMD`, `pipx run CMD`, `conda run CMD`, `mise exec CMD`, `direnv exec <dir> CMD`. The launched command is never in command position, so unwrap the suffix after run/exec (skipping the dispatcher's arg-taking flags and `--`) and recurse; an interpreter-first suffix flags even with no operand. Version/help probes carry no run/exec word and stay benign below.
				const rest = toks.slice(dispIdx + 1);
				// F-11: `uvx <pkg>` is a bare PyPI runner like bunx/npx: any package operand flags directly; only a flag-only version/help probe stays benign.
				if (dispBase === "uvx") {
					const uvxFlags = new Set([
						"--from",
						"--with",
						"--with-editable",
						"--spec",
						"-p",
						"--package",
						"--python",
						"-r",
						"--requirement",
					]);
					let ui = 0;
					while (ui < rest.length) {
						const ut = rest[ui] ?? "";
						if (ut === "--") {
							ui++;
							break;
						}
						if (ut.length > 1 && ut.startsWith("-")) {
							const ueq = ut.indexOf("=");
							ui += ueq < 0 && uvxFlags.has(ut.toLowerCase()) ? 2 : 1;
							continue;
						}
						break;
					}
					if ((rest[ui] ?? "").length > 0) return true;
				}
				if (dispBase !== "pip" && dispBase !== "pip3") {
					const restLow0 = rest.map((t) => (t ?? "").toLowerCase());
					const runAt0 = restLow0.indexOf(
						dispBase === "mise" || dispBase === "direnv" ? "exec" : "run",
					);
					if (runAt0 >= 0) {
						const runArgFlags = new Set([
							"-n",
							"--name",
							"-p",
							"--python",
							"--prefix",
							"--project",
							"--with",
							"--with-editable",
							"--spec",
							"--pip-args",
							"--backend",
							"--suffix",
							"--requirement",
							"-r",
							"--package",
							"--directory",
							"-C",
							"--cd",
							"--env",
							"-E",
							"-j",
							"--jobs",
							"--env-file",
							"--clone",
							"-c",
							"--config",
							"-a",
							"--arg",
						]);
						let s0 = runAt0 + 1;
						while (s0 < rest.length) {
							const t0 = rest[s0] ?? "";
							if (t0 === "--") {
								s0++;
								break;
							}
							if (t0.length > 1 && t0.startsWith("-")) {
								const eq0 = t0.indexOf("=");
								const fl0 = (eq0 >= 0 ? t0.slice(0, eq0) : t0).toLowerCase();
								s0 += eq0 < 0 && runArgFlags.has(fl0) && (rest[s0 + 1] ?? "").length > 0 ? 2 : 1;
								continue;
							}
							break;
						}
						const suffix0 = rest.slice(s0).join(" ").trim();
						if (suffix0.length > 0) {
							// F-11: `uv tool run <pkg>`/`pipx run <pkg>` fetch and execute registry code; a bare package operand flags directly regardless of interpreter/script/slash shape.
							if (
								dispBase === "pipx" ||
								(dispBase === "uv" && restLow0.slice(0, runAt0).includes("tool"))
							)
								return true;
							if (isInterpreterBase(tokenBase((rest[s0] ?? "").toLowerCase()))) return true;
							if (SCRIPT_EXT.test((rest[s0] ?? "").toLowerCase())) return true;
							if (isScriptExecution(suffix0, depth + 1, budget)) return true;
						}
					}
				}
				// F-8: `pipx install <pkg>` is a global install into ~/.local/bin (a protected bin dir) that builds/runs the package's setup and plants an entrypoint symlink there; a later bare invocation executes it. Flag any package operand (or --spec/-s/--suffix value) after install, like npm/pnpm/yarn/bun global installs.
				if (dispBase === "pipx") {
					const restLowP = rest.map((t) => (t ?? "").toLowerCase());
					const instAtP = restLowP.indexOf("install");
					if (instAtP >= 0) {
						const tailP = rest.slice(instAtP + 1);
						const argFlagsP = new Set(["--spec", "-s", "--suffix", "--python", "-p"]);
						let sawP = false;
						for (let jP = 0; jP < tailP.length; jP++) {
							const tp = (tailP[jP] ?? "").toLowerCase();
							if (tp === "--") {
								if ((tailP[jP + 1] ?? "").length > 0) sawP = true;
								break;
							}
							if (tp.startsWith("-")) {
								if (tp.includes("=") || tp === "-e" || tp === "--editable") sawP = true;
								else if (argFlagsP.has(tp) && (tailP[jP + 1] ?? "").length > 0) {
									sawP = true;
									jP++;
								}
								continue;
							}
							sawP = true;
							break;
						}
						if (sawP) return true;
					}
				}
				// F-11: `gem install <pkg>` builds native extensions (extconf.rb) and runs gem code at install time, exactly like pip/npm installs, so it is script execution; `gem exec <pkg>` likewise launches the gem. A flag-only version/help probe stays benign.
				if (dispBase === "gem") {
					const grLow = rest.map((t) => (t ?? "").toLowerCase());
					const gi11 = grLow.findIndex((l) => l === "install" || l === "exec");
					if (gi11 >= 0) {
						const gtail = rest.slice(gi11 + 1);
						const gProbe =
							gtail.length > 0 &&
							gtail.every((t) => (t ?? "").startsWith("-")) &&
							gtail.some((t) =>
								["--version", "-v", "--help", "-h"].includes((t ?? "").toLowerCase()),
							);
						if (!gProbe) return true;
					}
				}
				// F-8: install/use subcommands of these dispatchers build/run package code at install time and (for pipx/uv-tool/conda/mise) link entrypoints into bin/shim dirs such as ~/.local/bin, invisible to the destination scan: `poetry install|add`, `conda install`, `mise install|use`, `uv tool install`, `uv add` flag like pip/npm installs. List/version/help probes carry no such subcommand and stay benign.
				{
					const dLow8 = rest.map((t) => (t ?? "").toLowerCase());
					const probeTail8 = (from: number): boolean => {
						if (from < 0) return false;
						const tail = rest.slice(from + 1);
						return (
							tail.length > 0 &&
							tail.every((t) => (t ?? "").startsWith("-")) &&
							tail.some((t) =>
								["--version", "-v", "--help", "-h"].includes((t ?? "").toLowerCase()),
							)
						);
					};
					{
						const ia8 = dLow8.findIndex((l) => l === "install" || l === "add" || l === "use");
						if (
							(dispBase === "poetry" ||
								dispBase === "conda" ||
								dispBase === "mise" ||
								dispBase === "pipx") &&
							ia8 >= 0 &&
							!probeTail8(ia8)
						)
							return true;
					}
					if (dispBase === "uv") {
						const ti8 = dLow8.indexOf("tool");
						const ii8 = dLow8.indexOf("install");
						if (ti8 >= 0 && ii8 > ti8 && !probeTail8(ii8)) return true;
						const ai8 = dLow8.indexOf("add");
						if (
							ai8 >= 0 &&
							!probeTail8(ai8) &&
							rest.slice(ai8 + 1).some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"))
						)
							return true;
					}
				}
				if (
					dispBase === "poetry" ||
					dispBase === "pipx" ||
					dispBase === "conda" ||
					dispBase === "mise" ||
					dispBase === "direnv"
				) {
					// Non-run, non-install subcommands of these dispatchers execute nothing here (list/version); the run/exec and install suffixes above are the launch shapes.
				} else {
					// pip/uv-pip install (F-11) builds the target project (setup.py/pyproject) at install time with no interpreter/script token in command position, exactly like the handled npm install case; `uv pip install` carries the subcommand after `pip`.
					const restLow = rest.map((t) => (t ?? "").toLowerCase());
					const pipSubAt = restLow.findIndex((l) => l === "install" || l === "wheel");
					if (pipSubAt >= 0) {
						const tail = rest.slice(pipSubAt + 1);
						if (
							tail.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-")) ||
							tail.some((t) =>
								/^(?:-e|--editable|-r|--requirement)(?:=|$)/.test((t ?? "").toLowerCase()),
							)
						)
							return true;
					}
				}
			} else if (dispBase === "hg") {
				// Inline `--config extensions.NAME=...` loads that extension module at startup (F-10); planted .hg/hgrc extensions are scanned in hgPlantedConfigExecution.
				const rest = toks.slice(dispIdx + 1);
				if (rest.some((t) => /extensions?\./i.test(t ?? ""))) return true;
			} else if (dispBase === "dotnet" || dispBase === "cargo" || dispBase === "cargo-script") {
				// Project/script runners execute code without an interpreter or script-extension token in command position: `dotnet run`/`dotnet script FILE`, `cargo run`, `cargo-script FILE`. Flag the launching subcommand (or a script/assembly operand for dotnet); version/help probes and other subcommands stay benign.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				// build/test also compile and run build.rs, test code and MSBuild targets from the cwd project, so they execute unchecked exactly like run; cargo check/clippy/bench and dotnet publish likewise compile and run build.rs/MSBuild targets from the cwd project. F-9: cargo install likewise builds the (possibly --path-local) crate and writes its binary under --root, so flag it too.
				if (
					restLow.some(
						(l) =>
							l === "run" ||
							l === "script" ||
							l === "build" ||
							l === "test" ||
							l === "check" ||
							l === "clippy" ||
							l === "bench" ||
							l === "install" ||
							l === "publish",
					)
				)
					return true;
				if (dispBase === "cargo-script" && restLow.some((l) => l.length > 0 && !l.startsWith("-")))
					return true;
				if (dispBase === "dotnet" && rest.some((t) => SCRIPT_EXT.test((t ?? "").toLowerCase())))
					return true;
			} else if (dispBase === "cmake") {
				// cmake reads a planted CMakeLists.txt/cmake_install.cmake for bare/positional forms (`cmake ..`, `cmake /tmp/proj`, `cmake --install <dir>`, default build in cwd) exactly like -P/-S/-B/--preset: flag every non-probe invocation, including attached forms (-S/tmp, -B/tmp, -Pfile.cmake, --preset=, --install=, --build=).
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				const cmakeProbe =
					restLow.some((l) => l === "--version" || l === "--help" || l === "-h") &&
					!rest.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"));
				if (!cmakeProbe) {
					const cmakeBase = effCwd.length > 0 ? effCwd : process.cwd();
					const cmakeExplicit = restLow.some(
						(l) =>
							l === "-p" ||
							l === "-s" ||
							l === "-b" ||
							l.startsWith("--preset") ||
							l.startsWith("--install") ||
							l.startsWith("--build") ||
							(l.startsWith("-p") && l.length > 2 && !l.startsWith("--")) ||
							(l.startsWith("-s") && l.length > 2 && !l.startsWith("--")) ||
							(l.startsWith("-b") && l.length > 2 && !l.startsWith("--")),
					);
					if (cmakeExplicit) return true;
					if (
						[...rest, ...shellWordsQuoteAware(text)].some(
							(t) =>
								(t ?? "").length > 0 &&
								!(t ?? "").startsWith("-") &&
								hasUnresolvedShellExpansion(expandShellValue(t ?? "", cmakeBase)),
						)
					)
						return true;
					if (existsSync(join(cmakeBase, "CMakeLists.txt"))) return true;
					if (
						[...rest, ...shellWordsQuoteAware(text)].some(
							(t) =>
								(t ?? "").length > 0 &&
								!(t ?? "").startsWith("-") &&
								existsSync(
									join(resolve(cmakeBase, expandShellValue(t ?? "", cmakeBase)), "CMakeLists.txt"),
								),
						)
					)
						return true;
				}
			} else if (dispBase === "scons" || dispBase === "ant") {
				// Bare scons loads SConstruct as Python and bare ant runs the default build.xml target, like bare make.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				const hasPositional = rest.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"));
				// Probe spellings include attached/= forms (`--version=`, `-version=`, `--help=`); every other form (bare, positional targets, attached -f/-D/-lib values) executes the cwd SConstruct/build.xml and flags.
				const probe =
					restLow.some(
						(l) =>
							l === "--version" ||
							l.startsWith("--version=") ||
							l === "-V" ||
							l === "--help" ||
							l.startsWith("--help=") ||
							l === "-h" ||
							l === "-version" ||
							l.startsWith("-version="),
					) && !hasPositional;
				if (!probe) return true;
			} else if (dispBase === "go" || dispBase === "deno") {
				// F-10: `go install <pkg>@version` / `deno install [-g|--global] <pkg>` fetch, build and LINK an executable into a bin dir (GOBIN/$HOME/.local/bin, deno install dir) that later bare probes (`bun --version`-style) execute unchecked. Flag ANY install positional in any spelling (flags before/after, -g/--global clusters, attached values); never a benign RUNTIME_SUBCOMMANDS word. Version/help probes carry no install token.
				const restGD = toks.slice(dispIdx + 1);
				const restLowGD = restGD.map((t) => (t ?? "").toLowerCase());
				if (
					restLowGD.some(
						(l) =>
							l === "install" ||
							l.startsWith("install=") ||
							(l.startsWith("-g") && l.includes("g") && restLowGD.includes("install")),
					)
				)
					return true;
				if (
					dispBase === "deno" &&
					restLowGD.includes("--global") &&
					restGD.some(
						(t) =>
							(t ?? "").length > 0 &&
							!(t ?? "").startsWith("-") &&
							(t ?? "").toLowerCase() !== "install",
					)
				)
					return true;
			} else if (
				[
					"pytest",
					"tox",
					"nox",
					"vite",
					"eslint",
					"bazel",
					"bazelisk",
					"ansible-playbook",
					"pre-commit",
					"composer",
					"bundle",
					"xcodebuild",
					"jest",
					"vitest",
					"mocha",
					"ava",
					"tap",
					"cypress",
					"playwright",
					"grunt",
					"gulp",
					"rake",
					"rails",
					"phpunit",
					"mix",
					"sbt",
					"mill",
					"rebar3",
					"stack",
					"cabal",
					"dune",
					"flutter",
					"dart",
				].includes(dispBase)
			) {
				// F-10: cwd build/test runners load and execute planted cwd config/code (conftest.py/tox.ini, vite/eslint config, BUILD/WORKSPACE, playbooks, Gemfile/Podfile, Xcode projects) with no interpreter/script/slash token in command position, so a bare invocation (`pytest`, `vite build`, `eslint .`, `bazel build //...`, `ansible-playbook site.yml`) flags like bare make. Only a version/help probe with no positional operand stays benign (-v is verbose for pytest/tox, so it never counts as a probe here).
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				const hasPositional = rest.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"));
				const probe =
					restLow.some(
						(l) =>
							l === "--version" ||
							l.startsWith("--version=") ||
							l === "--help" ||
							l === "-h" ||
							l === "-V" ||
							l === "-version",
					) && !hasPositional;
				if (!probe) return true;
			} else if (dispBase === "brew") {
				// F-11: `brew install/tap/...` runs formula/cask postflight code and can link an attacker binary named bun/rtk into a trusted/standard PATH bin dir, so mutating brew subcommands flag like npm/bun global installs. Read-only probes (no subcommand, --version/--help, list/info/search/--prefix/--cellar/--repository) stay benign.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				const sub = restLow.find((l) => l.length > 0 && !l.startsWith("-"));
				const MUTATING = new Set([
					"install",
					"tap",
					"reinstall",
					"upgrade",
					"uninstall",
					"remove",
					"rm",
					"link",
					"unlink",
					"bundle",
					"create",
					"edit",
					"fetch",
					"services",
					"livecheck",
					"outdated",
					"deps",
					"uses",
					"doctor",
				]);
				// F-10: fail closed on ANY brew spelling that is not a read-only probe: `brew install --cask x` (flag after subcommand), `brew --cask install x` / options before the subcommand, `brew services run x` (action after services), and any other positional subcommand. Only list/ls/info/search/desc as the first positional (with no later mutating token) and flag-only probes stay benign.
				const BENIGN_BREW = new Set(["list", "ls", "info", "search", "desc"]);
				if (restLow.some((l) => MUTATING.has(l) || (l === "--cask" && restLow.includes("install"))))
					return true;
				if (sub !== undefined && !BENIGN_BREW.has(sub)) return true;
				if (
					sub !== undefined &&
					restLow.slice(restLow.indexOf(sub) + 1).some((l) => MUTATING.has(l))
				)
					return true;
			} else if (
				dispBase === "gradle" ||
				dispBase === "gradlew" ||
				dispBase === "mvn" ||
				dispBase === "maven"
			) {
				// gradle/maven load planted build.gradle/pom.xml (and settings/init scripts) on every non-probe invocation, like bare make/cmake.
				const rest = toks.slice(dispIdx + 1);
				const restLow = rest.map((t) => (t ?? "").toLowerCase());
				const gradleValueFlags = new Set([
					"-p",
					"--project-dir",
					"-f",
					"--file",
					"-g",
					"--gradle-user-home",
					"-I",
					"--init-script",
					"-c",
					"--settings-file",
					"-D",
					"-P",
					"--project",
					"-pl",
					"--projects",
					"-s",
				]);
				let hasLocator = false;
				for (const l of restLow) {
					if (
						l === "-p" ||
						l === "--project-dir" ||
						l.startsWith("--project-dir=") ||
						(l.startsWith("-p") && l.length > 2 && !l.startsWith("--")) ||
						l === "-f" ||
						l === "--file" ||
						l.startsWith("--file=") ||
						(l.startsWith("-f") && l.length > 2 && !l.startsWith("--"))
					) {
						hasLocator = true;
						break;
					}
				}
				if (hasLocator) return true;
				let hasPositional = false;
				for (let j = 0; j < rest.length; j++) {
					const t = rest[j] ?? "";
					const l = restLow[j] ?? "";
					if (l === "--") {
						if (j + 1 < rest.length) hasPositional = true;
						break;
					}
					if (t.length > 1 && t.startsWith("-")) {
						if (!l.includes("=") && gradleValueFlags.has(l)) j++;
						continue;
					}
					if (t.length > 0) hasPositional = true;
				}
				const probe =
					restLow.some(
						(l) =>
							l === "--version" ||
							l.startsWith("--version=") ||
							l === "-v" ||
							l === "-V" ||
							l === "--help" ||
							l.startsWith("--help=") ||
							l === "-h" ||
							l === "-version" ||
							l.startsWith("-version="),
					) &&
					!hasPositional &&
					!hasLocator;
				if (!probe && !hasLocator) {
					const gradleBase = effCwd.length > 0 ? effCwd : process.cwd();
					return [
						"build.gradle",
						"build.gradle.kts",
						"settings.gradle",
						"settings.gradle.kts",
						"pom.xml",
					].some((n) => existsSync(join(gradleBase, n)));
				}
				if (!probe) return true;
			} else if (dispBase.length > 0) {
				// F-11: generic fail-closed fallback for cwd runners NOT enumerated above: any non-probe invocation of a tool outside the read-only safe set, in a cwd carrying a known project/build manifest, flags -- planted cwd config/code is loaded by construction (Makefile, package.json, pyproject, Cargo/go.mod, Gemfile, composer.json, CMakeLists, BUILD/WORKSPACE, justfile/Taskfile, .csproj/.sln, dune, *.sbt, mix.exs, rebar.config, stack.yaml/cabal), so coverage no longer depends on enumerating every runner name. Version/help probes (flag-only, no positional) and read-only utilities stay benign; no manifest in cwd = no flag.
				const restG = toks.slice(dispIdx + 1);
				const restLowG = restG.map((t) => (t ?? "").toLowerCase());
				const hasPosG = restG.some((t) => (t ?? "").length > 0 && !(t ?? "").startsWith("-"));
				const probeG =
					restLowG.some(
						(l) =>
							l === "--version" ||
							l.startsWith("--version=") ||
							l === "--help" ||
							l.startsWith("--help=") ||
							l === "-h" ||
							l === "-V" ||
							l === "-version" ||
							l.startsWith("-version="),
					) && !hasPosG;
				const SAFE_G = new Set([
					"git",
					"ls",
					"cat",
					"echo",
					"printf",
					"pwd",
					"head",
					"tail",
					"wc",
					"sort",
					"uniq",
					"diff",
					"stat",
					"file",
					"which",
					"env",
					"printenv",
					"true",
					"false",
					"test",
					"date",
					"whoami",
					"hostname",
					"uname",
					"id",
					"ps",
					"df",
					"du",
					"cd",
					"clear",
					"history",
					"jobs",
					"type",
					"command",
					"builtin",
					"hash",
					"umask",
					"ulimit",
					"alias",
					"unalias",
					"source",
					"exit",
					"return",
					"break",
					"continue",
					"shift",
					"set",
					"unset",
					"export",
					"readonly",
					"local",
					"declare",
					"typeset",
					"trap",
					"wait",
					"sleep",
					"yes",
					"basename",
					"dirname",
					"realpath",
					"readlink",
					"expr",
					"seq",
					"tac",
					"rev",
					"tr",
					"cut",
					"fold",
					"expand",
					"unexpand",
					"cksum",
					"md5sum",
					"sha256sum",
					"shasum",
					"base64",
					"xxd",
					"od",
					"hexdump",
					"strings",
					"nm",
					"objdump",
					"ldd",
					"strace",
					"ltrace",
				]);
				if (!probeG && !SAFE_G.has(dispBase)) {
					const gBase = effCwd.length > 0 ? effCwd : process.cwd();
					const markers = [
						"Makefile",
						"makefile",
						"GNUmakefile",
						"package.json",
						"pyproject.toml",
						"setup.py",
						"setup.cfg",
						"tox.ini",
						"Cargo.toml",
						"go.mod",
						"Gemfile",
						"composer.json",
						"CMakeLists.txt",
						"build.gradle",
						"build.gradle.kts",
						"settings.gradle",
						"settings.gradle.kts",
						"pom.xml",
						"BUILD",
						"BUILD.bazel",
						"WORKSPACE",
						"WORKSPACE.bazel",
						"justfile",
						"Justfile",
						"Taskfile.yml",
						"Taskfile.yaml",
						"Taskfile",
						"dune-project",
						"mix.exs",
						"rebar.config",
						"stack.yaml",
						"build.sbt",
						"build.sc",
						"SConstruct",
						"wscript",
						"meson.build",
						"build.ninja",
						"rules.ninja",
					];
					if (markers.some((n) => existsSync(join(gBase, n)))) return true;
					try {
						if (readdirSync(gBase).some((n) => /\.(csproj|fsproj|vcxproj|sln|cabal)$/i.test(n)))
							return true;
					} catch {
						/* unreadable cwd: no marker proof */
					}
				}
			}
		}
		// True when every token before p is wrapper syntax only (leading assignments, an env/flock/other wrapper with its flags/flag-values, one flock lockfile, or an env -S split-string's env syntax): no ordinary command word precedes the interpreter, so it is in command position. `env FOO=bar grep python3 setup` and `flock lk echo python3 setup` fail (grep/echo is an ordinary command word); `env FOO=bar python3 setup` and `flock lk python3 setup` pass.
		const hasWrapperOnlyPrefix = (p: number): boolean => {
			let idx = 0;
			const skipAssign = (): void => {
				const t0 = toks[idx] ?? "";
				idx++;
				const rhs = t0.slice(t0.indexOf("=") + 1);
				if (rhs.length > 0 && (toks[idx] ?? "") === rhs) idx++;
			};
			while (idx < p && isAssignment(toks[idx] ?? "")) skipAssign();
			{
				let hj = idx;
				const h0 = (toks[hj] ?? "").toLowerCase();
				if (h0 === "function") hj++;
				if (hj < p && /^[A-Za-z_][A-Za-z0-9_]*$/.test(toks[hj] ?? "")) {
					let hk = hj + 1;
					let sawH = h0 === "function";
					if ((toks[hk] ?? "") === "(") {
						sawH = true;
						hk++;
					}
					if ((toks[hk] ?? "") === ")") hk++;
					if ((toks[hk] ?? "") === "{") {
						sawH = true;
						hk++;
					} else if ((toks[hk] ?? "") === "(") {
						sawH = true;
						hk++;
					}
					if (sawH && hk > idx && hk <= p) idx = hk;
				}
			}
			while (idx < p) {
				const wbase = tokenBase((toks[idx] ?? "").toLowerCase());
				if (!WRAPPERS.has(wbase)) return false;
				idx++;
				const argFlags = WRAPPER_ARG_FLAGS[wbase] ?? new Set<string>();
				let afterSplit = false;
				let lockfilePending = wbase === "flock";
				let durationDone = false;
				while (idx < p) {
					const t = toks[idx] ?? "";
					const low = t.toLowerCase();
					if (t === "--") {
						idx++;
						if (lockfilePending && idx < p) {
							idx++;
							lockfilePending = false;
						}
						break;
					}
					if ((wbase === "env" || wbase === "sudo") && isAssignment(t)) {
						skipAssign();
						continue;
					}
					if (t.length > 1 && t.startsWith("-")) {
						const eq = low.indexOf("=");
						const flag = eq >= 0 ? low.slice(0, eq) : low;
						if (wbase === "env" && (flag === "-s" || flag === "--split-string")) afterSplit = true;
						if (eq >= 0 && argFlags.has(flag)) {
							// `--flag=value`: shellTokens also emits the value as its own token; skip that duplicate too, or it masquerades as the command word.
							idx++;
							if ((toks[idx] ?? "") === t.slice(eq + 1)) idx++;
						} else if (!afterSplit && eq < 0 && argFlags.has(flag) && low === flag) idx += 2;
						else idx++;
						continue;
					}
					if (lockfilePending) {
						idx++;
						lockfilePending = false;
						break;
					}
					if (wbase === "timeout" && !durationDone) {
						durationDone = true;
						idx++;
						continue;
					}
					if (afterSplit) {
						// Inside an `env -S` split string the next non-flag word is the command word itself; reaching it while idx<p means an earlier split word was command position, so only p at that word qualifies (handled by idx>=p below).
						return false;
					}
					return false;
				}
				if (lockfilePending) break;
			}
			return idx >= p;
		};
		for (let p = 0; p < toks.length; p++) {
			const pb = tokenBase((toks[p] ?? "").toLowerCase());
			if (!isInterpreterBase(pb)) continue;
			// Do not trust the stripWrappers index alone: when stripWrappers stops early (env -S split string, flock flag value) it can point at a non-command token. Require a verified wrapper-only prefix (which covers assignments, env/flock/timeout wrappers and -S split words).
			const ctx = p === 0 || hasWrapperOnlyPrefix(p);
			if (!ctx) continue;
			const tail = toks.slice(p + 1);
			if (
				tail.some((t) => {
					const l = t.toLowerCase();
					return (
						l === "-c" ||
						l === "-e" ||
						l === "--eval" ||
						l === "--execute" ||
						l === "-m" ||
						l.startsWith("--module=") ||
						l.startsWith("-c=") ||
						l.startsWith("-e=")
					);
				})
			)
				return true;
			const firstPositional = tail.find(
				(t) => t.length > 0 && !t.startsWith("-") && !isAssignment(t),
			);
			// F-9: `bun x <pkg> ...` fetches and executes the package binary; a package operand after x flags regardless of trailing --version/--help/-v/-h tokens (forwarded to the package, which may ignore them), matching npm/pnpm/yarn exec/dlx. Only `bun x` with no operand is a probe.
			if (pb === "bun" && firstPositional !== undefined && firstPositional.toLowerCase() === "x") {
				const afterXB = tail.slice(tail.indexOf(firstPositional) + 1);
				if (afterXB.some((t) => t.length > 0 && !t.startsWith("-"))) return true;
			}
			if (
				firstPositional !== undefined &&
				!RUNTIME_SUBCOMMANDS[pb]?.has(firstPositional.toLowerCase())
			)
				return true;
		}
		const i = stripWrappers(toks);
		const first = (toks[i] ?? "").toLowerCase();
		const firstBase = tokenBase(first);
		// F-9: bunx/npx are only wrapper prefixes: the bare package they land on is registry-code execution even with no interpreter/script-extension/slash shape.
		if (
			first.length > 0 &&
			!first.startsWith("-") &&
			toks
				.slice(0, i)
				.some((t) => ["bunx", "npx", "uvx"].includes(tokenBase((t ?? "").toLowerCase())))
		)
			return true;
		// Dynamic command position (`$cmd args`, `eval $cmd` after wrapper stripping, `"$@"`): the executed program is computed at runtime.
		if (first.includes("$") || first.includes("`")) return true;
		if (
			SCRIPT_EXT.test(first) ||
			first.startsWith("./") ||
			first.startsWith("../") ||
			(first.includes("/") && !first.includes("://"))
		)
			return true;
		if (first === "." || isInterpreterBase(firstBase)) {
			const argFlags = INTERP_ARG_FLAGS_BY_BASE[firstBase] ?? GENERIC_INTERP_ARG_FLAGS;
			let seenPositional = false;
			for (let j = i + 1; j < toks.length; j++) {
				const t = toks[j] ?? "";
				const low = t.toLowerCase();
				// php -c names an ini file (arg flag above), not code.
				if (firstBase === "php" && (low === "-c" || low.startsWith("-c="))) {
					if (low === "-c") j++;
					continue;
				}
				// Explicit execute-a-file/module flags for the interpreter: `php -f setup.php`, `lua -l setup`, `perl -MModule script`.
				const fileFlag =
					(firstBase === "php" &&
						(low === "-f" || (low.startsWith("-f") && low.length > 2 && !low.startsWith("--")))) ||
					(firstBase === "lua" &&
						(low === "-l" || (low.startsWith("-l") && low.length > 2 && !low.startsWith("--")))) ||
					(firstBase === "perl" &&
						(low === "-M" ||
							low === "-m" ||
							((low.startsWith("-M") || low.startsWith("-m")) &&
								low.length > 2 &&
								!low.startsWith("--"))));
				if (fileFlag) {
					if (low.length > 2 || (toks[j + 1] ?? "").length > 0) return true;
					j++;
					continue;
				}
				const codeFlag = ["-c", "-e", "--eval", "--execute", "-r", "--run"].find(
					(f) =>
						low === f ||
						low.startsWith(`${f}=`) ||
						(low.startsWith(f) && low.length > f.length && f.length === 2),
				);
				if (codeFlag) {
					const attachedEq = t.indexOf("=");
					const code =
						low === codeFlag
							? (toks[j + 1] ?? "")
							: attachedEq > codeFlag.length - 1 && low.startsWith(`${codeFlag}=`)
								? t.slice(attachedEq + 1)
								: t.slice(codeFlag.length);
					// Any -c/-e/--eval operand is arbitrary code execution: it can compute the plugin path at runtime, so flag it from any cwd.
					if (code.length > 0 || low === codeFlag) return true;
					if (low === codeFlag && attachedEq < 0) j++;
					continue;
				}
				if (
					low === "-m" ||
					low === "--module" ||
					low.startsWith("--module=") ||
					(low.startsWith("-m") && low.length > 2 && !low.startsWith("--"))
				) {
					const mod =
						low === "-m" || low === "--module"
							? (toks[j + 1] ?? "")
							: t.slice(t.indexOf("=") >= 0 ? t.indexOf("=") + 1 : 2);
					if (mod.length > 0) return true;
					j++;
					continue;
				}
				if (t.length > 1 && t.startsWith("-") && t !== "-") {
					const eq = t.indexOf("=");
					const flag = eq >= 0 ? t.slice(0, eq) : t;
					if (eq < 0 && argFlags.has(flag) && t.length === flag.length) j++;
					continue;
				}
				if (t === "-") continue;
				if (t.includes("$") || t.includes("`")) return true;
				if (SCRIPT_EXT.test(t) || isPathLikeToken(t)) return true;
				if (!seenPositional && firstBase === "bun" && low === "x") {
					// F-10: `bun x <pkg>` runs the registry package after x; x marking seenPositional must not hide the following bare package operand. A bare operand flags regardless of trailing version/help tokens (passed to the package bin); only `bun x` with no operand is a probe.
					const afterX = toks.slice(j + 1).map((t) => (t ?? "").toLowerCase());
					if (afterX.some((t) => t.length > 0 && !t.startsWith("-"))) return true;
					seenPositional = true;
					continue;
				}
				if (!seenPositional && RUNTIME_SUBCOMMANDS[firstBase]?.has(low)) {
					seenPositional = true;
					continue;
				}
				if (!seenPositional) return true;
				seenPositional = true;
			}
		}
		return false;
	};
	const TRUSTED_BIN_RE =
		/\/(?:usr\/local\/bin|opt\/homebrew\/bin|usr\/bin|bin)\/(?:bun|rtk)\b|\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/\s"']+\/[^/\s"']+\/bin\/(?:bun|rtk)\b/i;
	// Printable decoded forms of base64/hex (and base64+zlib) runs in a value, for checking encoded shell destinations. Decoding is iterative (bounded): a double-base64 payload decodes once to inner base64 text, so each decoded form is re-scanned for further base64/hex/compressed layers until none decode or the depth cap is hit.
	const derivedDecodedForms = (value: string): string[] => {
		const out: string[] = [];
		const seen = new Set<string>();
		let totalDecoded = 0;
		let runCount = 0;
		const push = (s: string): boolean => {
			if (out.length >= 64 || totalDecoded + s.length > 4 * 1024 * 1024) return false;
			if (s.length > 0 && /^[\x20-\x7e\r\n\t]*$/.test(s) && !seen.has(s)) {
				totalDecoded += s.length;
				seen.add(s);
				out.push(s);
				return true;
			}
			return false;
		};
		let queue: string[] = [value];
		for (let depth = 0; depth < 4 && queue.length > 0; depth++) {
			const next: string[] = [];
			for (const text of queue) {
				for (const m of text.matchAll(/[A-Za-z0-9+/=_-]{8,}/g)) {
					if (++runCount > 128) break;
					try {
						const buf = Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64");
						const decoded = buf.toString("utf8");
						if (push(decoded)) next.push(decoded);
						for (const fn of [
							inflateSync,
							gunzipSync,
							unzipSync,
							inflateRawSync,
							brotliDecompressSync,
						]) {
							try {
								const inflated = fn(buf, { maxOutputLength: 2 * 1024 * 1024 }).toString("utf8");
								if (push(inflated)) next.push(inflated);
							} catch {
								/* not that format */
							}
						}
					} catch {
						/* not base64 */
					}
				}
				for (const m of text.matchAll(/[0-9a-fA-F]{16,}/g)) {
					if (++runCount > 128) break;
					if (m[0].length % 2 === 1) continue;
					try {
						const decoded = Buffer.from(m[0], "hex").toString("utf8");
						if (push(decoded)) next.push(decoded);
					} catch {
						/* not hex */
					}
				}
			}
			queue = next;
		}
		return out;
	};
	const resolvesToTrustedBinary = (
		raw: string,
		baseDir: string,
		commandText?: string,
		allowTrustedDir = true,
		anyBasename = false,
	): boolean => {
		for (const value of expandedPathValues(raw, baseDir, commandText)) {
			if (value.length === 0) continue;
			const substAt = value.search(/\$\(|`/);
			if (substAt >= 0) {
				const prefix = value.slice(0, substAt).replace(/\/+$/, "");
				const pdir = prefix.slice(0, prefix.lastIndexOf("/")).toLowerCase();
				const foldedP = prefix.toLowerCase();
				const pBase = prefix.split("/").pop()?.toLowerCase() ?? "";
				if (
					(pBase === "bun" ||
						pBase === "rtk" ||
						(anyBasename && allowTrustedDir && pBase.length > 0)) &&
					(isProtectedBinDir(pdir) ||
						/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(pdir))
				)
					return true;
				if (
					allowTrustedDir &&
					(isProtectedBinDir(foldedP) ||
						isProtectedBinDir(pdir) ||
						/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(foldedP) ||
						/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(pdir))
				)
					return true;
			}
			const lexical = resolve(baseDir, value);
			let canon = lexical;
			try {
				canon = realpathSync(lexical);
			} catch {
				try {
					canon = join(realpathSync(dirname(lexical)), basename(lexical));
				} catch {
					// keep lexical
				}
			}
			// Symlink/relative alias to a trusted binary whose target may not resolve via realpath (dangling or not yet installed): follow one readlink hop lexically so an in-place edit through the alias still flags.
			const linkCands: string[] = [canon, lexical];
			try {
				const tgt = readlinkSync(lexical);
				if (tgt.length > 0) linkCands.push(resolve(dirname(lexical), tgt));
			} catch {
				// not a symlink / gone: lexical+canon above stand
			}
			// F-7: a hardlink outside the trusted dirs to a bun/rtk (or, with anyBasename, any trusted-dir file) shares its dev+inode while sitting outside; a Write through it forges the spawned binary preserving owner/mode.
			for (const cand of [lexical, canon]) {
				if (isHardlinkAlias(cand, false, anyBasename)) return true;
			}
			for (const cand of linkCands) {
				const folded = cand.toLowerCase();
				// Directory destination (cp into a trusted bin dir, tar/unzip -C/-d into it): the destination is the trusted dir itself, so an archive/copy landing there forges bun/rtk inside it even though the token basename is the dir, not the binary.
				if (
					allowTrustedDir &&
					(isProtectedBinDir(folded) ||
						/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(folded))
				)
					return true;
				// Glob destinations the shell expands onto a trusted binary (`/opt/homebrew/bin/bu[n]`, `/opt/homebrew/*/bun`): match the pattern against representative trusted paths (and any real expansion) before the exact-basename test below.
				if (/[*?[]/.test(folded)) {
					const globRe = (pat: string): RegExp =>
						new RegExp(
							"^" +
								pat.replace(/\[[^\]]*\]|[*?]|[^*?[\]]/g, (c: string) =>
									c === "*"
										? "[^/]*"
										: c === "?"
											? "[^/]"
											: c.startsWith("[")
												? c
												: c.replace(/[.+^${}()|\\]/g, "\\$&"),
								) +
								"$",
						);
					const reps: string[] = [];
					for (const d of [
						...TRUSTED_BIN_DIRS,
						...fallbackBinDirs(),
						"/home/user/.local/bin",
						"/home/user/.bun/bin",
					]) {
						reps.push(`${d}/bun`, `${d}/rtk`);
						if (allowTrustedDir) reps.push(d);
						if (anyBasename && allowTrustedDir)
							reps.push(`${d}/python3`, `${d}/node`, `${d}/git`, `${d}/x`);
					}
					reps.push("/opt/homebrew/cellar/x/1.0/bin/bun", "/usr/local/cellar/x/1.0/bin/bun");
					if (allowTrustedDir)
						reps.push("/opt/homebrew/cellar/x/1.0/bin", "/usr/local/cellar/x/1.0/bin");
					if (reps.some((r) => globRe(folded).test(r))) return true;
					for (const e of expandGlobPath(cand)) {
						const ef = e.toLowerCase();
						if (allowTrustedDir && isProtectedBinDir(ef)) return true;
						const eb = basename(ef);
						if (eb === "bun" || eb === "rtk" || (anyBasename && allowTrustedDir && eb.length > 0)) {
							const ed = dirname(ef);
							if (
								isProtectedBinDir(ed) ||
								/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(ed)
							)
								return true;
						}
					}
				}
				const binName = basename(folded);
				if (
					binName !== "bun" &&
					binName !== "rtk" &&
					!(anyBasename && allowTrustedDir && binName.length > 0)
				)
					continue;
				const dir = dirname(folded);
				if (isProtectedBinDir(dir)) return true;
				if (/^\/(?:usr\/local|opt\/homebrew)\/cellar\/[^/]+\/[^/]+\/bin$/.test(dir)) return true;
			}
		}
		return false;
	};
	// Cd-narrowed bases for one command text (F-8/F-9): mirror isScriptExecution's per-segment segCwd tracking for the token/trusted-binary scans, which previously resolved every token only against the event cwd (`cd $(find $HOME -name omp-token-opt -type d) && cp x src/core.ts` and `cd /opt/homebrew/b* && cp x bun` both slipped through). Concrete cd/pushd targets (shell vars expanded, globs expanded against the filesystem) become additional bases; a computed/substitution cd target, or a glob cd target with no filesystem expansion, is unresolved -- fail closed when a later token is a sensitive relative destination (plugin-layout path, sensitive basename, or bare bun/rtk).
	const cdCandidateBases = (
		text: string,
	): { bases: string[]; unresolvedCd: boolean; unresolvedRisky: boolean; text: string } => {
		const bases = [base];
		let unresolvedCd = false;
		let unresolvedRisky = false;
		const RISKY_AFTER_CD = new Set([
			"git",
			"make",
			"gmake",
			"cmake",
			"gradle",
			"gradlew",
			"mvn",
			"maven",
			"scons",
			"ant",
			"just",
			"task",
			"go-task",
			"ninja",
			"npm",
			"pnpm",
			"yarn",
			"hg",
			"ssh",
			"scp",
			"sftp",
			"cargo",
			"dotnet",
			"bun",
			"deno",
			"pytest",
			"tox",
			"nox",
			"vite",
			"eslint",
			"bazel",
			"bazelisk",
			"ansible-playbook",
			"pre-commit",
			"composer",
			"bundle",
			"xcodebuild",
			"brew",
			"swift",
			"go",
			"node",
			"python",
			"python3",
			"bash",
			"sh",
			"zsh",
			"ruby",
			"perl",
			"php",
			"lua",
			"ln",
			"cp",
			"mv",
			"install",
			"tee",
			"rsync",
			"tar",
			"bsdtar",
			"gtar",
			"star",
			"unzip",
			"7z",
			"jar",
			"cpio",
			"pax",
			"wget",
			"curl",
			"dd",
			"patch",
			"sponge",
			"ed",
			"ex",
		]);
		const vars = shellVarAssignments(text, base);
		const toks = shellWordsQuoteAware(text);
		let cur = base;
		for (let i = 0; i < toks.length; i++) {
			const w = (toks[i] ?? "").toLowerCase();
			if (
				unresolvedCd &&
				RISKY_AFTER_CD.has(tokenBase(expandShellValue(w, cur, undefined, vars).toLowerCase()))
			) {
				const nx = (toks[i + 1] ?? "").toLowerCase();
				if (!["--version", "--help", "-h", "-v", "-V", "version", "help"].includes(nx))
					unresolvedRisky = true;
			}
			const wBase = tokenBase(
				expandShellValue(w, cur, undefined, vars)
					.toLowerCase()
					.replace(/^["'`\\(]+/, ""),
			);
			if (wBase !== "cd" && wBase !== "pushd") continue;
			let j = i + 1;
			while (
				j < toks.length &&
				(toks[j] ?? "").startsWith("-") &&
				toks[j] !== "--" &&
				toks[j] !== "-"
			)
				j++;
			if (toks[j] === "--") j++;
			const tgt = toks[j] ?? "";
			if (tgt.length === 0 || tgt === "-") continue;
			const expanded = expandShellValue(tgt, cur, undefined, vars);
			if (expanded.includes("$") || expanded.includes("`")) {
				unresolvedCd = true;
				continue;
			}
			if (/[*?[]/.test(expanded)) {
				const lexical = resolve(cur, expanded);
				const grown = expandGlobPath(lexical).filter(
					(e) => e.length > 0 && !e.includes("*") && !e.includes("?") && !e.includes("["),
				);
				if (grown.length === 0) unresolvedCd = true;
				for (const g of grown) if (!bases.includes(g)) bases.push(g);
				cur = lexical;
				continue;
			}
			cur = resolve(cur, expanded);
			if (!bases.includes(cur)) bases.push(cur);
		}
		if (!unresolvedRisky) {
			const cdAt = toks.findIndex((t) => {
				const l = (t ?? "").toLowerCase();
				return l === "cd" || l === "pushd";
			});
			if (cdAt >= 0 && /\b(?:cd|pushd)\b[^;|&]*(\$\(|`)/.test(text)) {
				for (let i = cdAt + 1; i < toks.length; i++) {
					const w = (toks[i] ?? "").toLowerCase();
					if (RISKY_AFTER_CD.has(tokenBase(w))) {
						const nx = (toks[i + 1] ?? "").toLowerCase();
						if (!["--version", "--help", "-h", "-v", "-V", "version", "help"].includes(nx))
							unresolvedRisky = true;
					}
				}
			}
		}
		return { bases, unresolvedCd, unresolvedRisky, text };
	};
	const isSensitiveRelativeDest = (token: string): boolean => {
		const t = token.replace(/\\/g, "/").replace(/^\.\//, "");
		if (t.length === 0 || isAbsolute(t)) return false;
		if (isPluginSensitiveRelativePath(t)) return true;
		const last = (t.split("/").pop() ?? "").toLowerCase();
		return (
			last === "bun" ||
			last === "rtk" ||
			globSegmentMatches(last, "bun") ||
			globSegmentMatches(last, "rtk")
		);
	};
	const hitsCdNarrowedSensitive = (
		token: string,
		info: { bases: string[]; unresolvedCd: boolean; unresolvedRisky?: boolean; text?: string },
		allowTrustedDir = true,
		anyBasename = false,
	): boolean =>
		info.unresolvedRisky === true ||
		info.bases.some(
			(b) =>
				resolvesUnderPluginRoot(token, b, info.text) ||
				(allowTrustedDir &&
					resolvesToTrustedBinary(token, b, info.text, allowTrustedDir, anyBasename)),
		) ||
		(info.unresolvedCd && isSensitiveRelativeDest(token));
	const DESTINATION_FIELDS: ReadonlySet<string> = new Set([
		"dst",
		"to",
		"destination",
		"destinationpath",
		"dest",
		"destpath",
		"targetpath",
		"outputpath",
		"output",
		"newpath",
		"destfile",
	]);
	// Unknown tools (not known-non-shell, not shell-like) may write/execute whatever field the host maps to a destination: gate on NO field spelling. Any string value in any field (including bare `output`/`path` and nested objects) resolving under PLUGIN_ROOT or to a trusted bun/rtk flags, so a copy/move tool under an unlisted name cannot truncate in-tree source or forge a trusted binary unchecked on a cannot-ask host.
	if (!isKnownNonShellTool(name) && !isShellLikeTool(name)) {
		for (const field of Object.keys(input)) {
			for (const value of stringValues(input[field])) {
				if (
					value.length > 0 &&
					(resolvesUnderPluginRoot(value, base) || resolvesToTrustedBinary(value, base))
				)
					return true;
			}
		}
	}
	if (
		isWriteLikeTool(name) ||
		(!isKnownNonShellTool(name) &&
			!isShellLikeTool(name) &&
			Object.keys(input).some((f) => DESTINATION_FIELDS.has(normalizedFieldName(f))))
	) {
		for (const field of Object.keys(input)) {
			if (!isPathField(field)) continue;
			for (const value of stringValues(input[field])) {
				if (
					value.length > 0 &&
					(resolvesUnderPluginRoot(value, base) ||
						resolvesToTrustedBinary(value, base, undefined, true, true))
				)
					return true;
			}
		}
		// Scan the written content too: a script/text payload naming this tree (literal plugin root or a plugin-internal relative path, or a shell token resolving under it) would overwrite hooks/source when later executed, even though its own path is outside the tree. Computed spellings (`'hooks/'+'muse-'+'pre-tool'`, `chr(...)`/`String.fromCharCode(...)` sequences, `\xNN` escapes, base64 literals) contain neither literal nor a resolving token, so derived forms are checked too: quoted literals joined in order, quote/`+`-stripped text, decoded chr/charcode/hex/base64 runs.
		const SENSITIVE = PLUGIN_SENSITIVE_PATHS;
		const decodeEscapes = (s: string): string =>
			s
				.replace(/\\x([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
				.replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, h: string) => {
					const cp = parseInt(h, 16);
					return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "�";
				})
				.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
				.replace(/\\(.)/g, "$1");
		const derivedContentForms = (value: string): { forms: string[]; decodedFrom: number } => {
			// F-13: overall time budget for the synchronous decode scan so attacker-controlled content with many base64 runs cannot burn the hook timeout; past the deadline further decoding is skipped (forms gathered so far are still checked).
			const deadline = Date.now() + 500;
			const overBudget = (): boolean => Date.now() > deadline;
			const forms: string[] = [value];
			const literals: string[] = [];
			for (const m of value.matchAll(
				/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g,
			))
				literals.push(decodeEscapes(m[1] ?? m[2] ?? m[3] ?? ""));
			if (literals.length > 0) forms.push(literals.join(""), literals.join(" "));
			forms.push(value.replace(/['"`+]/g, ""));
			// Rearranged literals and the glob-stripped raw value are still the literal text (no decoding happened), so they stay in the raw tier: the write-context gate below applies to them, and a prose mention or a benign literal (e.g. an import of './index.ts') cannot flag through them.
			forms.push([...literals].reverse().join(""), value.replace(/[*?]/g, ""));
			const decodedFrom = forms.length;
			const chrNums = [...value.matchAll(/chr\(\s*(\d{1,3})\s*\)/g)].map((m) =>
				Number(m[1] ?? Number.NaN),
			);
			if (chrNums.length > 0)
				forms.push(String.fromCharCode(...chrNums.filter((n) => n >= 0 && n <= 255)));
			for (const m of value.matchAll(/(?:\\x[0-9a-fA-F]{2})+/g)) forms.push(decodeEscapes(m[0]));
			const b64Seen = new Set<string>();
			let b64Tries = 0;
			const tryDecompress = (buf: Buffer, depth: number): void => {
				for (const fn of [
					inflateSync,
					gunzipSync,
					unzipSync,
					inflateRawSync,
					brotliDecompressSync,
				]) {
					try {
						const decoded = fn(buf, { maxOutputLength: 2 * 1024 * 1024 }).toString("utf8");
						if (/^[\x20-\x7e\r\n\t]*$/.test(decoded) && decoded.length > 0) {
							forms.push(decoded);
							// A decompressed layer may itself be base64 (or code naming a further base64 blob): re-decode iteratively, bounded by depth and b64Seen.
							tryB64(decoded.trim(), depth + 1);
							for (const rm of decoded.matchAll(/[A-Za-z0-9+/]{8,}={0,2}/g))
								tryB64(rm[0], depth + 1);
						}
					} catch {
						/* not that compression format */
					}
				}
			};
			// Iterative base64 decoding (bounded depth, each string decoded once): a double-base64 payload decodes once to inner base64 text, so re-decode the decoded text (whole and any embedded runs) instead of stopping at one layer.
			const tryB64 = (s: string, depth = 0): void => {
				if (depth > 4 || b64Seen.has(s) || overBudget()) return;
				if (++b64Tries > 32 || forms.length > 160) return;
				b64Seen.add(s);
				if (!/^[A-Za-z0-9+/=_-]+$/.test(s) || s.length < 8) return;
				try {
					const buf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
					const decoded = buf.toString("utf8");
					if (/^[\x20-\x7e\r\n\t]*$/.test(decoded) && decoded.length > 0) {
						forms.push(decoded);
						tryB64(decoded.trim(), depth + 1);
						for (const rm of decoded.matchAll(/[A-Za-z0-9+/]{8,}={0,2}/g)) tryB64(rm[0], depth + 1);
					}
					tryDecompress(buf, depth);
				} catch {
					/* not base64 */
				}
			};
			for (const lit of literals) tryB64(lit);
			if (literals.length > 0) tryB64(literals.join(""));
			for (const m of value.matchAll(/[A-Za-z0-9+/]{8,}={0,2}/g)) tryB64(m[0]);
			// Runtime-computed spellings with no literal/concatenated/chr/base64 form: reversed fragments (`'lo'+'ot-ob'`, `[::-1]`), rot13, `bytes([...]).decode()` with literal/computed codes, and glob patterns (`rglob('*pre-tool*')`).
			const rot13 = (s: string): string =>
				s.replace(/[a-zA-Z]/g, (c) => {
					const code = c.charCodeAt(0);
					const base = code >= 97 ? 97 : 65;
					return String.fromCharCode(base + ((code - base + 13) % 26));
				});
			const rev = (s: string): string => [...s].reverse().join("");
			const joinedLits = literals.join("");
			forms.push(
				rot13(value),
				rot13(joinedLits),
				rev(value),
				rev(joinedLits),
				rev(literals.join(" ")),
				literals.map(rev).join(""),
			);
			// Bounded recursive-descent evaluator: never Function()/eval on untrusted content (a `9**9**9` in chr() would otherwise hang the hook). Lengths, token counts, digits, depth, shifts and absolute values are all capped; `**` is rejected.
			const evalIntExpr = (expr: string): number | null => {
				if (expr.length === 0 || expr.length > 64 || expr.includes("**")) return null;
				const toks: (number | string)[] = [];
				for (let p = 0; p < expr.length; ) {
					const c = expr[p] ?? "";
					if (/\s/.test(c)) {
						p++;
						continue;
					}
					if (c >= "0" && c <= "9") {
						let num = "";
						if (c === "0" && (expr[p + 1] === "x" || expr[p + 1] === "X")) {
							p += 2;
							while (p < expr.length && /[0-9a-fA-F]/.test(expr[p] ?? "")) {
								if (num.length >= 8) return null;
								num += expr[p];
								p++;
							}
							if (num.length === 0) return null;
							toks.push(parseInt(num, 16));
						} else {
							while (p < expr.length && /[0-9]/.test(expr[p] ?? "")) {
								if (num.length >= 10) return null;
								num += expr[p];
								p++;
							}
							toks.push(Number(num));
						}
						continue;
					}
					if ("+-*/%()&|^~".includes(c)) {
						toks.push(c);
						p++;
						continue;
					}
					if ((c === "<" || c === ">") && expr[p + 1] === c) {
						toks.push(c + c);
						p += 2;
						continue;
					}
					return null;
				}
				if (toks.length === 0 || toks.length > 32) return null;
				let pos = 0;
				let depth = 0;
				const peek = (): number | string | undefined => toks[pos];
				const bounded = (v: number | null): number | null =>
					v !== null && Number.isFinite(v) && Math.abs(v) <= 1000000 ? v : null;
				function parsePrimary(): number | null {
					const t = peek();
					if (t === "(") {
						if (++depth > 16) return null;
						pos++;
						const v = parseOr();
						depth--;
						if (v === null || peek() !== ")") return null;
						pos++;
						return v;
					}
					if (t === "-" || t === "+" || t === "~") {
						pos++;
						const v = parsePrimary();
						return bounded(v === null ? null : t === "~" ? ~v : t === "-" ? -v : v);
					}
					if (typeof t === "number") {
						pos++;
						return bounded(t);
					}
					return null;
				}
				function parseMul(): number | null {
					let v = parsePrimary();
					while (v !== null && (peek() === "*" || peek() === "/" || peek() === "%")) {
						const op = toks[pos++] as string;
						const r = parsePrimary();
						if (r === null || (op !== "*" && r === 0)) return null;
						v = bounded(op === "*" ? v * r : op === "/" ? Math.trunc(v / r) : v % r);
					}
					return v;
				}
				function parseAdd(): number | null {
					let v = parseMul();
					while (v !== null && (peek() === "+" || peek() === "-")) {
						const op = toks[pos++] as string;
						const r = parseMul();
						if (r === null) return null;
						v = bounded(op === "+" ? v + r : v - r);
					}
					return v;
				}
				function parseShift(): number | null {
					let v = parseAdd();
					while (v !== null && (peek() === "<<" || peek() === ">>")) {
						const op = toks[pos++] as string;
						const r = parseAdd();
						if (r === null || r < 0 || r > 30) return null;
						v = bounded(op === "<<" ? v << r : v >> r);
					}
					return v;
				}
				function parseAnd(): number | null {
					let v = parseShift();
					while (v !== null && peek() === "&") {
						pos++;
						const r = parseShift();
						if (r === null) return null;
						v = bounded(v & r);
					}
					return v;
				}
				function parseXor(): number | null {
					let v = parseAnd();
					while (v !== null && peek() === "^") {
						pos++;
						const r = parseAnd();
						if (r === null) return null;
						v = bounded(v ^ r);
					}
					return v;
				}
				function parseOr(): number | null {
					let v = parseXor();
					while (v !== null && peek() === "|") {
						pos++;
						const r = parseXor();
						if (r === null) return null;
						v = bounded(v | r);
					}
					return v;
				}
				const v = parseOr();
				return v !== null && pos === toks.length ? v : null;
			};
			const numList = (inner: string): number[] =>
				inner
					.split(",")
					.map((part) => {
						const v = evalIntExpr(part.trim());
						return v === null ? -1 : v & 0xff;
					})
					.filter((n) => n >= 0);
			for (const m of value.matchAll(/\b(?:bytes|bytearray)\s*\(\s*\[([^\]]+)\]/g)) {
				const nums = numList(m[1] ?? "");
				if (nums.length > 0) {
					const s = String.fromCharCode(...nums);
					forms.push(s, rev(s));
				}
			}
			const chrJoined: number[] = [];
			for (const m of value.matchAll(/chr\(\s*([^()]+?)\s*\)/g)) {
				const v = evalIntExpr(m[1] ?? "");
				if (v !== null) {
					forms.push(String.fromCharCode(v & 0xffff));
					chrJoined.push(v & 0xff);
				}
			}
			if (chrJoined.length >= 3) {
				const s = String.fromCharCode(...chrJoined);
				forms.push(s, rev(s));
			}
			// Interleaved literal/chr chains in source order (`'hooks/muse-'+chr(45)+'pre-tool'`, `'hook'+chr(115)+'/muse-...'`): gap-connected fragments (only +, ,, parens/brackets between them) joined in order, so a path or verb (`open`) built by mixing literals with chr()/fromCharCode() fragments decodes as one form. Unrelated literals across statements are not joined (non-chain gaps break the run).
			{
				const varFragments = new Map<string, string>();
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*(chr\(\s*([^()]+?)\s*\)|fromCharCode\(\s*([^()]*?)\)|(?:bytes|bytearray)\s*\.\s*fromhex\(\s*['"]([0-9a-fA-F\s]+)['"]\s*\)|'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g,
				)) {
					const name = m[1] ?? "";
					let text = "";
					if (m[3] !== undefined) {
						const v = evalIntExpr(m[3]);
						if (v !== null && v >= 0) text = String.fromCharCode(v & 0xffff);
					} else if (m[4] !== undefined) {
						const nums = (m[4] ?? "")
							.split(",")
							.map((p) => evalIntExpr(p.trim()))
							.filter((n): n is number => n !== null && n >= 0 && n <= 65535);
						if (nums.length > 0) text = String.fromCharCode(...nums);
					} else if (m[5] !== undefined) {
						try {
							text = Buffer.from((m[5] ?? "").replace(/\s/g, ""), "hex").toString("utf8");
						} catch {
							text = "";
						}
					} else text = decodeEscapes(m[6] ?? m[7] ?? "");
					if (name.length > 0 && text.length > 0) varFragments.set(name, text);
				}
				// Indirect bindings: bytes([...]) bound then decoded at use (`b=bytes([111]); b.decode()`/`str(b)`), ''.join(map(chr,[...])) assigned, list-indexed chr/literal fragments (`p=[chr(111),chr(116)]; p[0]`), and += appends/reassignments.
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*(?:bytes|bytearray)\s*\(\s*\[([^\]]+)\]/g,
				)) {
					const nums = numList(m[2] ?? "");
					if (nums.length > 0) varFragments.set(m[1] ?? "", String.fromCharCode(...nums));
				}
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*['"]{2}\s*\.\s*join\s*\(\s*map\s*\(\s*chr\s*,\s*\[([^\]]+)\]/g,
				)) {
					const nums = numList(m[2] ?? "");
					if (nums.length > 0) varFragments.set(m[1] ?? "", String.fromCharCode(...nums));
				}
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*\[((?:chr\([^()]*\)|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[\s,])+)\]/g,
				)) {
					let idx = 0;
					for (const em of (m[2] ?? "").matchAll(
						/chr\(\s*([^()]+?)\s*\)|'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g,
					)) {
						let t = "";
						if (em[1] !== undefined) {
							const v = evalIntExpr(em[1]);
							if (v !== null && v >= 0) t = String.fromCharCode(v & 0xffff);
						} else t = decodeEscapes(em[2] ?? em[3] ?? "");
						if (t.length > 0) varFragments.set(`${m[1] ?? ""}[${idx}]`, t);
						idx++;
					}
				}
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\+=\s*(chr\(\s*([^()]+?)\s*\)|'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g,
				)) {
					let t = "";
					if (m[3] !== undefined) {
						const v = evalIntExpr(m[3]);
						if (v !== null && v >= 0) t = String.fromCharCode(v & 0xffff);
					} else t = decodeEscapes(m[4] ?? m[5] ?? "");
					if (t.length > 0) varFragments.set(m[1] ?? "", (varFragments.get(m[1] ?? "") ?? "") + t);
				}
				// Python slice/index semantics for bound fragments (`h[::-1]`, `v[::2]`, `s[-4:]`, `p[0]`): a slice spec (any `:` form) or negative index transforms the bound text, so a reversed/strided fragment joins its chain as its runtime value instead of its unreversed source.
				const applySliceSpec = (text: string, specRaw: string): string => {
					const spec = specRaw.trim();
					if (!spec.includes(":")) {
						const v = evalIntExpr(spec);
						if (v === null) return text;
						const idx = v < 0 ? text.length + v : v;
						return idx >= 0 && idx < text.length ? (text[idx] ?? "") : "";
					}
					const parts = spec.split(":");
					if (parts.length > 3) return text;
					const vals = parts.map((p) => (p.trim() === "" ? null : evalIntExpr(p.trim())));
					if (vals.some((v, i) => (parts[i] ?? "").trim() !== "" && v === null)) return text;
					const startV = vals[0] ?? null;
					const stopV = vals[1] ?? null;
					const step = vals[2] ?? 1;
					if (step === 0) return "";
					const len = text.length;
					let out = "";
					if (step > 0) {
						const s =
							startV === null ? 0 : startV < 0 ? Math.max(len + startV, 0) : Math.min(startV, len);
						const e =
							stopV === null ? len : stopV < 0 ? Math.max(len + stopV, 0) : Math.min(stopV, len);
						for (let i = s; i < e; i += step) out += text[i] ?? "";
					} else {
						const s =
							startV === null
								? len - 1
								: startV < 0
									? Math.max(len + startV, 0)
									: Math.min(startV, len - 1);
						const e =
							stopV === null ? -1 : stopV < 0 ? Math.max(len + stopV, 0) : Math.min(stopV, len - 1);
						for (let i = s; i > e; i += step) out += text[i] ?? "";
					}
					return out;
				};
				const applyBrackets = (text: string, brackets: string): string => {
					let t = text;
					for (const bm of brackets.matchAll(/\[([^\]]*)\]/g)) t = applySliceSpec(t, bm[1] ?? "");
					return t;
				};
				// Slice/reversed assignments (`q=h[::-1]`, `q='lit'[::2]`, `q=''.join(reversed(h))`, `q=reversed(h)`): bind the transformed text so later uses of q join chains as their runtime value.
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[A-Za-z_$][A-Za-z0-9_$]*)\s*((?:\[[^\]]*\])+)/g,
				)) {
					const src = m[2] ?? "";
					const srcText =
						src.startsWith("'") || src.startsWith('"')
							? decodeEscapes(src.slice(1, -1))
							: varFragments.get(src);
					if (srcText !== undefined)
						varFragments.set(m[1] ?? "", applyBrackets(srcText, m[3] ?? ""));
				}
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*(?:''|"")\s*\.\s*join\s*\(\s*reversed\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\)/g,
				)) {
					const base = varFragments.get(m[2] ?? "");
					if (base !== undefined) varFragments.set(m[1] ?? "", rev(base));
				}
				for (const m of value.matchAll(
					/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)\s*reversed\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g,
				)) {
					const base = varFragments.get(m[2] ?? "");
					if (base !== undefined) varFragments.set(m[1] ?? "", rev(base));
				}
				// Python f-strings (`f'hooks/muse-{h[::-1]}'`): the literal regex below consumes the whole `'hooks/muse-{h[::-1]}'` as one literal, so fragRe never emits the `h[::-1]` variable-slice fragment and no chain assembles the sensitive path. Resolve each `{...}` interpolation (bound var, bound var slice/index, literal slice, chr/fromCharCode) against varFragments and emit the resolved f-string as its own form.
				for (const fm of value.matchAll(/\b[fF](?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g)) {
					const raw = decodeEscapes(fm[1] ?? fm[2] ?? "")
						.replace(/\{\{/g, "\u0000")
						.replace(/\}\}/g, "\u0001");
					if (!raw.includes("{")) continue;
					let resolvedAny = false;
					const resolved = raw
						.replace(/\{([^{}]+)\}/g, (whole, exprRaw: string) => {
							let expr = exprRaw.trim();
							// Strip a `!r`-style conversion and a `:format` spec at bracket depth 0 (a slice `:` sits inside `[...]` and is kept).
							let depth0 = 0;
							for (let i = 0; i < expr.length; i++) {
								const c = expr[i] ?? "";
								if (c === "[") depth0++;
								else if (c === "]") depth0 = Math.max(0, depth0 - 1);
								else if (depth0 === 0 && (c === "!" || c === ":")) {
									expr = expr.slice(0, i).trim();
									break;
								}
							}
							const chrM = /^chr\(\s*([^()]+?)\s*\)$/.exec(expr);
							if (chrM) {
								const v = evalIntExpr(chrM[1] ?? "");
								if (v !== null && v >= 0) {
									resolvedAny = true;
									return String.fromCharCode(v & 0xffff);
								}
								return whole;
							}
							const fccM = /^fromCharCode\(\s*([0-9a-fA-FxX\s,+()\-*/%&|^~<>]+)\)$/.exec(expr);
							if (fccM) {
								const nums = (fccM[1] ?? "")
									.split(",")
									.map((part) => evalIntExpr(part.trim()))
									.filter((n): n is number => n !== null && n >= 0 && n <= 65535);
								if (nums.length > 0) {
									resolvedAny = true;
									return String.fromCharCode(...nums);
								}
								return whole;
							}
							const litM = /^('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")((?:\s*\[[^\]]*\])*)$/.exec(expr);
							if (litM) {
								resolvedAny = true;
								return applyBrackets(decodeEscapes((litM[1] ?? "").slice(1, -1)), litM[2] ?? "");
							}
							const varM = /^([A-Za-z_$][A-Za-z0-9_$]*)((?:\s*\[[^\]]*\])*)$/.exec(expr);
							if (varM) {
								const nm = varM[1] ?? "";
								const brackets = varM[2] ?? "";
								if (!brackets.trim()) {
									const b = varFragments.get(nm);
									if (b !== undefined) {
										resolvedAny = true;
										return b;
									}
									return whole;
								}
								// `[0]`-style list-element form first (varFragments keys `p[0]`), then whole-var slice semantics (`h[::-1]`, `v[::2]`).
								const specs = [...brackets.matchAll(/\[([^\]]*)\]/g)].map((bm) =>
									(bm[1] ?? "").trim(),
								);
								if (specs.length === 1 && specs[0] !== undefined && !specs[0].includes(":")) {
									const iv = evalIntExpr(specs[0]);
									const el = iv !== null && iv >= 0 ? varFragments.get(`${nm}[${iv}]`) : undefined;
									if (el !== undefined) {
										resolvedAny = true;
										return el;
									}
								}
								const wholeVar = varFragments.get(nm);
								if (wholeVar !== undefined) {
									resolvedAny = true;
									return applyBrackets(wholeVar, brackets);
								}
							}
							return whole;
						})
						.replace(/\u0000/g, "{")
						.replace(/\u0001/g, "}");
					if (resolvedAny && resolved.length > 0) forms.push(resolved);
				}
				const fragRe =
					/'((?:\\.|[^'\\])*)'(?!\s*\[)|"((?:\\.|[^"\\])*)"(?!\s*\[)|`((?:\\.|[^`\\])*)`(?!\s*\[)|chr\(\s*([^()]+?)\s*\)|fromCharCode\(\s*([0-9a-fA-FxX\s,+()\-*/%&|^~<>]+)\)|(?:bytes|bytearray)\s*\(\s*\[([^\]]+)\]\s*\)(?:\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\([^()]*\))?)*|Buffer\s*\.\s*from\s*\(\s*\[([^\]]+)\](?:\s*,\s*[^)]*)?\)|(?:bytes|bytearray)\s*\.\s*fromhex\(\s*['"]([0-9a-fA-F\s]+)['"]\s*\)(?:\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\([^()]*\))?)*|([A-Za-z_$][A-Za-z0-9_$]*)\s*\[\s*([^\]]*?)\s*\]|([A-Za-z_$][A-Za-z0-9_$]*)(?!\s*\[)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)((?:\s*\[[^\]]*\])+)/g;
				const frags: { at: number; end: number; text: string }[] = [];
				for (const m of value.matchAll(fragRe)) {
					const at = m.index ?? 0;
					if (m[4] !== undefined) {
						const v = evalIntExpr(m[4]);
						if (v !== null && v >= 0)
							frags.push({ at, end: at + m[0].length, text: String.fromCharCode(v & 0xffff) });
					} else if (m[5] !== undefined) {
						const nums = (m[5] ?? "")
							.split(",")
							.map((part) => evalIntExpr(part.trim()))
							.filter((n): n is number => n !== null && n >= 0 && n <= 65535);
						if (nums.length > 0)
							frags.push({ at, end: at + m[0].length, text: String.fromCharCode(...nums) });
					} else if (m[6] !== undefined || m[7] !== undefined) {
						const nums = numList(m[6] ?? m[7] ?? "");
						if (nums.length > 0)
							frags.push({ at, end: at + m[0].length, text: String.fromCharCode(...nums) });
					} else if (m[8] !== undefined) {
						try {
							const s = Buffer.from((m[8] ?? "").replace(/\s/g, ""), "hex").toString("utf8");
							if (s.length > 0) frags.push({ at, end: at + m[0].length, text: s });
						} catch {
							/* not hex */
						}
					} else if (m[9] !== undefined) {
						const nm = m[9] ?? "";
						const spec = (m[10] ?? "").trim();
						let txt: string | undefined;
						if (!spec.includes(":")) {
							const iv = evalIntExpr(spec);
							if (iv !== null && iv >= 0) txt = varFragments.get(`${nm}[${iv}]`);
							if (txt === undefined) {
								const whole = varFragments.get(nm);
								if (whole !== undefined) txt = applySliceSpec(whole, spec);
							}
						} else {
							const whole = varFragments.get(nm);
							if (whole !== undefined) txt = applySliceSpec(whole, spec);
						}
						if (txt !== undefined) frags.push({ at, end: at + m[0].length, text: txt });
					} else if (m[12] !== undefined) {
						const base = decodeEscapes((m[12] ?? "").slice(1, -1));
						frags.push({ at, end: at + m[0].length, text: applyBrackets(base, m[13] ?? "") });
					} else if (m[11] !== undefined) {
						const bound = varFragments.get(m[11] ?? "");
						if (bound !== undefined) frags.push({ at, end: at + m[0].length, text: bound });
					} else
						frags.push({
							at,
							end: at + m[0].length,
							text: decodeEscapes(m[1] ?? m[2] ?? m[3] ?? ""),
						});
				}
				// Deterministic linear scan for the chain-gap language (the source text between two fragments). A single regular expression for it backtracks exponentially on bracket-heavy gaps (CodeQL js/redos: the bracket-span alternative overlaps the single-bracket character class), and gap text is attacker-controlled payload content, so tokenise left to right instead: whitespace and `+` `,` `(` `)` `]` singles, `[...]` spans, a str/bytes/bytearray/chr callee opener, and `.name(...)` calls (`.decode`/`.toString` allow one nested paren level, the rest none).
				const isChainGap = (gap: string): boolean => {
					let i = 0;
					const skipWs = (): void => {
						while (i < gap.length && /\s/.test(gap[i] ?? "")) i++;
					};
					while (i < gap.length) {
						const c = gap[i] ?? "";
						if (/\s/.test(c) || c === "+" || c === "," || c === "(" || c === ")" || c === "]") {
							i++;
							continue;
						}
						if (c === "[") {
							const close = gap.indexOf("]", i + 1);
							i = close >= 0 ? close + 1 : i + 1;
							continue;
						}
						if (c === ".") {
							i++;
							skipWs();
							const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(gap.slice(i))?.[0] ?? "";
							if (id.length === 0) return false;
							i += id.length;
							skipWs();
							if ((gap[i] ?? "") !== "(") return false;
							i++;
							if (id === "decode" || id === "toString") {
								let closed = false;
								while (i < gap.length) {
									const ch = gap[i] ?? "";
									if (ch === ")") {
										i++;
										closed = true;
										break;
									}
									if (ch === "(") {
										const close = gap.indexOf(")", i + 1);
										if (close < 0 || gap.slice(i + 1, close).includes("(")) return false;
										i = close + 1;
										continue;
									}
									i++;
								}
								if (!closed) return false;
							} else {
								const close = gap.indexOf(")", i);
								if (close < 0 || gap.slice(i, close).includes("(")) return false;
								i = close + 1;
							}
							continue;
						}
						const kw = /^(?:str|bytes|bytearray|chr)/.exec(gap.slice(i))?.[0] ?? "";
						if (kw.length > 0) {
							i += kw.length;
							skipWs();
							if ((gap[i] ?? "") !== "(") return false;
							i++;
							continue;
						}
						return false;
					}
					return true;
				};
				let chain: string[] = [];
				let prevEnd = -1;
				const flushChain = (): void => {
					if (chain.length >= 2 || (chain.length === 1 && !literals.includes(chain[0] ?? ""))) {
						const s = chain.join("");
						forms.push(s, rev(s));
					}
					chain = [];
				};
				for (const f of frags) {
					if (chain.length > 0 && prevEnd >= 0 && isChainGap(value.slice(prevEnd, f.at)))
						chain.push(f.text);
					else {
						flushChain();
						chain = [f.text];
					}
					prevEnd = f.end;
				}
				flushChain();
			}
			for (const m of value.matchAll(/fromhex\(\s*['"]([0-9a-fA-F\s]+)['"]\s*\)/g)) {
				try {
					const s = Buffer.from((m[1] ?? "").replace(/\s/g, ""), "hex").toString("utf8");
					if (/^[\x20-\x7e\r\n\t]*$/.test(s) && s.length > 0) forms.push(s, rev(s));
				} catch {
					/* not hex */
				}
			}
			const decodeBig = (v: bigint): void => {
				try {
					let hex = v.toString(16);
					if (hex.length % 2 === 1) hex = `0${hex}`;
					if (hex.length > 8192) return;
					const s = Buffer.from(hex, "hex").toString("utf8").replace(/^\0+/, "");
					if (/^[\x20-\x7e\r\n\t]*$/.test(s) && s.length > 0) forms.push(s, rev(s));
				} catch {
					/* out of range */
				}
			};
			for (const m of value.matchAll(/(\d{1,4096})\s*\.to_bytes\s*\(/g)) {
				try {
					decodeBig(BigInt(m[1] ?? "0"));
				} catch {
					/* out of range */
				}
			}
			for (const m of value.matchAll(/(0x[0-9a-fA-F]{2,4096})\s*\.to_bytes\s*\(/g)) {
				try {
					decodeBig(BigInt(m[1] ?? "0x0"));
				} catch {
					/* out of range */
				}
			}
			// Variable-bound integers (`n=<big>; n.to_bytes(...)`, `(n).to_bytes(...)`) and parenthesised/expression receivers (`(<big>).to_bytes`, `int(<big>).to_bytes`, `((<big>+0)).to_bytes`): decode the assigned literal, and every large literal in the window before each .to_bytes.
			{
				const varBig = new Map<string, string>();
				for (const m of value.matchAll(
					/([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(0x[0-9a-fA-F]+|\d{3,4096})\b/g,
				))
					varBig.set(m[1] ?? "", m[2] ?? "");
				for (const [name, lit] of varBig) {
					if (new RegExp(`\\b${name}\\b\\s*\\)?\\s*\\.to_bytes\\s*\\(`).test(value)) {
						try {
							decodeBig(BigInt(lit));
						} catch {
							/* out of range */
						}
					}
				}
				for (const m of value.matchAll(/\.to_bytes\s*\(/g)) {
					const win = value.slice(Math.max(0, (m.index ?? 0) - 160), m.index ?? 0);
					for (const lm of win.matchAll(/0x[0-9a-fA-F]{16,4096}|(?<!\d)\d{10,4096}(?!\d)/g)) {
						try {
							decodeBig(BigInt(lm[0]));
						} catch {
							/* out of range */
						}
					}
				}
			}
			for (const m of value.matchAll(/fromCharCode\(\s*([0-9a-fA-FxX\s,+()\-*/%&|^~<>]+)\)/g)) {
				// evalIntExpr (not Number()) so expression parts (`0x68+0`, `(0x68)`) decode instead of yielding NaN and being dropped.
				const nums = (m[1] ?? "")
					.split(",")
					.map((part) => evalIntExpr(part.trim()))
					.filter((n): n is number => n !== null && n >= 0 && n <= 65535);
				if (nums.length > 0) forms.push(String.fromCharCode(...nums));
			}
			// Integer-list char codes (`''.join(map(chr,[109,117,...]))`, `map(chr,[(100+9),...])`, `bytes([...])` via a variable): decode every bracketed list whose elements are pure int expressions (parens/shifts/hex allowed, F-4).
			for (const m of value.matchAll(/\[([^\]]+)\]/g)) {
				const inner = m[1] ?? "";
				if (
					inner.length > 4096 ||
					!inner.includes(",") ||
					!/^[\s0-9a-fA-FxX+\-*/%()&|^~<>,]+$/.test(inner)
				)
					continue;
				const parts = inner
					.split(",")
					.slice(0, 4096)
					.map((part) => evalIntExpr(part.trim()));
				if (parts.length >= 3 && parts.every((n) => n !== null && n >= 0 && n <= 255)) {
					const s = String.fromCharCode(...(parts as number[]));
					forms.push(s, rev(s));
				}
			}
			// Go rune/byte lists (`string([]rune{104,...})`, `[]byte{'h','o',...}`, `[]rune{104,...}`): decode brace-bracketed int/char-literal element lists like the [...] int lists above, so a suffix assembled from rune literals recovers its sensitive path.
			for (const m of value.matchAll(/\{([^{}]+)\}/g)) {
				const inner = m[1] ?? "";
				if (inner.length > 4096 || !inner.includes(",")) continue;
				const elems = [...inner.matchAll(/'(?:\\.|[^'\\])*'|[^,]+/g)]
					.map((e) => e[0].trim())
					.filter(Boolean);
				if (elems.length < 3 || elems.length > 4096) continue;
				let out = "";
				let ok = true;
				for (const el of elems) {
					const lit = /^'((?:\\.|[^'\\])*)'$/.exec(el);
					if (lit) {
						const d = decodeEscapes(lit[1] ?? "");
						if (d.length !== 1) {
							ok = false;
							break;
						}
						out += d;
						continue;
					}
					const v = evalIntExpr(el);
					if (v === null || v < 0 || v > 255) {
						ok = false;
						break;
					}
					out += String.fromCharCode(v);
				}
				if (ok && out.length >= 3) forms.push(out, rev(out));
			}
			// Caesar shifts other than rot13 and XOR-applied-to-a-variable decodings: try every Caesar shift of each derived form, and XOR with every key the payload itself spells (`^42`, `^0x2a`, `^(40+2)`, `^k` with `k=<int>` bound). A runtime decode of a sensitive path must spell its shift/key somewhere (or iterate the source literal/variable), so these transforms of the source forms recover it without enumerating payload-specific spellings.
			{
				const bases = [...new Set(forms)];
				const shiftStr = (s: string, sh: number): string =>
					s.replace(/[a-zA-Z]/g, (c) => {
						const code = c.charCodeAt(0);
						const b = code >= 97 ? 97 : 65;
						return String.fromCharCode(b + ((((code - b + sh) % 26) + 26) % 26));
					});
				for (const s of bases) {
					if (s.length < 4 || s.length > 512 || overBudget() || forms.length > 160) continue;
					for (let sh = 1; sh < 26; sh++) {
						if (forms.length > 160) break;
						forms.push(shiftStr(s, sh));
					}
				}
				const intVars = new Map<string, number>();
				for (const m of value.matchAll(/\b([A-Za-z_$][\w$]*)\s*=(?!=)\s*(0x[0-9a-fA-F]+|\d+)\b/g)) {
					const v = evalIntExpr(m[2] ?? "");
					if (v !== null) intVars.set(m[1] ?? "", v & 0xff);
				}
				const xorKeys = new Set<number>();
				for (const m of value.matchAll(/\^\s*(\([^()]*\)|0x[0-9a-fA-F]+|\d+|[A-Za-z_$][\w$]*)/g)) {
					const tok = m[1] ?? "";
					const v = /^[A-Za-z_$]/.test(tok) ? (intVars.get(tok) ?? null) : evalIntExpr(tok);
					if (v !== null && v >= 0) xorKeys.add(v & 0xff);
				}
				for (const s of bases) {
					if (s.length < 4 || s.length > 96) continue;
					for (const k of xorKeys) {
						if (k === 0) continue;
						let out = "";
						for (let i = 0; i < s.length; i++)
							out += String.fromCharCode((s.charCodeAt(i) ^ k) & 0xff);
						forms.push(out);
					}
				}
			}
			// Percent-decoding (`urllib.parse.unquote('%68ooks/muse-pre-tool')`, also `unquote_plus`): a percent-encoded sensitive fragment joined from __file__ at runtime spells no literal/concatenated/chr/base64/Caesar/XOR/reversed form, so decode every derived form (literals, joined chains, bytes decodes) once, twice for double-encoding.
			{
				const pctDecode = (s: string): string => {
					try {
						return decodeURIComponent(s);
					} catch {
						return s.replace(/%([0-9a-fA-F]{2})/g, (_m, h: string) =>
							String.fromCharCode(parseInt(h, 16)),
						);
					}
				};
				for (const s of [...new Set(forms)]) {
					if (!/%[0-9a-fA-F]{2}/.test(s)) continue;
					const once = pctDecode(s);
					forms.push(once);
					if (/%[0-9a-fA-F]{2}/.test(once)) forms.push(pctDecode(once));
				}
			}
			return { forms, decodedFrom };
		};
		const rootFold = PLUGIN_ROOT.toLowerCase();
		for (const field of Object.keys(input)) {
			if (isPathField(field)) continue;
			for (const value of stringValues(input[field])) {
				if (value.length === 0) continue;
				const writeCtxRe =
					/\bwrite_text\b|\bwrite_bytes\b|writeFile|write_file|\.write\s*\(|writelines|\bopen\s*\(|truncate|copyfile|copy2|\bcopy\s*\(|shutil\.|os\.replace|\breplace\s*\(|rename\s*\(|\bmove\s*\(|unlink|rmtree|symlink|fdopen|subprocess|Popen|os\.system|check_output|check_call|>\s*\S|\b(?:cp|mv|tee|dd|install)\s|sed\s+-[a-z]*i\b|WriteFile|os\.Create|update\s+file/i;
				const folded = value.toLowerCase();
				// A raw sensitive mention in prose/docs is not a write: only flag it with a write/execution context in the same value. Decoded (obfuscated) forms below flag without it.
				if (
					writeCtxRe.test(value) &&
					(folded.includes(rootFold) ||
						SENSITIVE.some(
							(s) => UNIQUE_PLUGIN_BASENAMES.has(s.split("/").pop() ?? "") && folded.includes(s),
						) ||
						TRUSTED_BIN_RE.test(value))
				)
					return true;
				{
					const cdInfo = cdCandidateBases(value);
					for (const token of [...shellTokens(value), ...shellWordsQuoteAware(value)]) {
						if (
							writeCtxRe.test(value) &&
							isPathLikeToken(token) &&
							hitsCdNarrowedSensitive(token, cdInfo)
						)
							return true;
					}
				}
				const { forms, decodedFrom } = derivedContentForms(value);
				const writesHay = writeCtxRe.test([value, ...forms].join("\n"));
				for (let formIdx = 0; formIdx < forms.length; formIdx++) {
					const form = forms[formIdx] ?? "";
					const f = form.toLowerCase();
					const squash = (s: string): string => s.replace(/[^a-z0-9]+/g, "");
					const isDecoded = formIdx >= decodedFrom && !value.includes(form);
					if (
						(isDecoded || writesHay) &&
						(f.includes(rootFold) ||
							SENSITIVE.some((s) => f.includes(s)) ||
							(isDecoded && TRUSTED_BIN_RE.test(form)) ||
							// Separator-displaced spellings (`pret-ool` for `pre-tool` after rot13, `muse_pre_tool`, `musepretool`): the alphanumeric sequence is the path, wherever the separators sit.
							squash(f).includes(squash(rootFold)) ||
							SENSITIVE.some((s) => squash(f).includes(squash(s))))
					)
						return true;
					// A computed bare sensitive filename with a runtime-derived prefix (`open(prefix+'muse-pre-tool','w')`): decoded forms naming a uniquely-plugin filename flag without the directory fragment. Generic basenames (`index.ts`, `types.ts`, `muse.ts`, ...) occur in any project, so a decoded form naming only one flags only with a write context in the same value or when a path-like token in it resolves under this tree -- a benign decoded `index.ts` for a /tmp destination (whose literal form passes) must not flag on decode alone.
					if (isDecoded) {
						for (const b of PLUGIN_SENSITIVE_BASENAMES) {
							if (!f.includes(b)) continue;
							// Unique plugin basenames flag on a write context alone. Generic basenames (`index.ts`, `types.ts`, `muse.ts`, `core.ts`, ... — any project has them) flag only when the decoded form AS WRITTEN names this tree's layout (`src/…`, `hooks/…`, `.muse-plugin/…` before the basename): a bare decoded fragment has no destination prefix, so cwd-resolving it (or any write context anywhere in the value) would flag a benign `open('/tmp/'+decoded,'w')`. An absolute decoded form outside this root is an explicit external destination.
							if (UNIQUE_PLUGIN_BASENAMES.has(b)) {
								// A decoded (obfuscated) form naming a uniquely-plugin basename is a sensitive target on its own: the bare decoded `muse-pre-tool` from a chr()/map(chr,...) join carries no write context or path-like token in the same value, yet exists essentially only in this plugin.
								return true;
							}
							if (!writesHay) continue;
							const before = f.slice(0, f.indexOf(b)).replace(/[\\/]+$/, "");
							const segs = before.split(/[\\/]/).filter((s) => s.length > 0);
							const layoutDir = segs[segs.length - 1] ?? "";
							const isAbsExternal =
								(form.startsWith("/") || form.startsWith("\\")) && !f.includes(rootFold);
							if (
								!isAbsExternal &&
								(layoutDir === "src" ||
									layoutDir === "hooks" ||
									layoutDir === ".muse-plugin" ||
									layoutDir === "host")
							)
								return true;
						}
					}
				}
				// to_bytes with a large integer payload feeding a write/open whose exact decoded target could not be proven above (expression arithmetic on the integer, variable rebinding): fail closed rather than trust the fragile single-literal decode.
				if (
					writeCtxRe.test(value) &&
					/\.to_bytes\s*\(/.test(value) &&
					/(?:\d{10,}|0x[0-9a-fA-F]{16,})/.test(value)
				)
					return true;
				// bz2/lzma have no stdlib decompressor here: a write-context payload invoking bz2/lzma decompress over an encoded blob fails closed (zlib/gzip/brotli above are decoded precisely and checked).
				// No raw write-context gate: `exec(bz2.decompress(base64.b64decode('<blob>')))` is execution, not a write token, yet the decoded inner code runs unchecked. Any bz2/lzma decompress over an encoded blob fails closed (exec/eval/write contexts included).
				// Indirect spellings evade a literal `bz2.decompress(` match, so check the derived forms too: `getattr(bz2,'de'+'compress')(<blob>)` (quote/`+`-stripped form spells `decompress(`), `from bz2 import decompress`, `__import__('bz2').decompress`, and aliased modules all recover the bz2/lzma + decompress + blob co-occurrence in the haystack. tryDecompress above only decodes zlib/gzip/unzip/brotli, so none of these are decoded precisely.
				{
					const bzHay = [value, ...forms].join("\n");
					// Python b64decode discards EVERY non-alphabet character (not only whitespace), blobs arrive split across variables/concatenated fragments below any run length, or fetched indirectly with no blob in the text at all -- and tryDecompress has no bz2/lzma decoder, so any bz2/lzma decompress invocation is unchecked decoded code and fails closed regardless of blob shape, length, or presence.
					if (
						/\b(?:bz2|lzma)\b/.test(bzHay) &&
						/\bdecompress\b/.test(bzHay) &&
						/(?:\bdecompress\s*\(|getattr\s*\(|__import__\s*\(|\bimport\s+[^;\n]*(?:bz2|lzma)\b|\bfrom\s+(?:bz2|lzma)\s+import\b)/.test(
							bzHay,
						)
					)
						return true;
				}
				// Glob/walk discovery of the tree at runtime (`rglob('*pre-tool*')`, `Path.home().glob('*/omp-token-opt/**')`): check raw + derived forms (joined literals decode `'write_'+'text'` -> `write_text`, `'rg'+'lob'` -> `rglob`) so getattr-concatenated and chr-built spellings are covered, not only literals.
				{
					const hay = [value, ...forms].join("\n");
					const hayLow = hay.toLowerCase();
					const discovery =
						/\b(?:rglob|glob|iglob|walk|walkdir|scandir|listdir|iterdir)\b/.test(hayLow) ||
						/\.(?:rglob|glob|iglob|WalkDir|Walk)\s*\(/.test(hay);
					const traverses =
						/__file__|\.parents?\b|ancestors?|Path\.home|Path\.cwd|homedir|userhomedir|filepath\.|getcwd|expanduser|os\.path\.(?:abspath|realpath)/i.test(
							hay,
						);
					if (discovery) {
						const frags = [
							"pre-tool",
							"muse-prompt",
							"muse-cli",
							"omp-token-opt",
							"integrity.sha256",
							".muse-plugin",
							"hooks/muse",
							"src/host/muse",
						];
						if (frags.some((frag) => hayLow.includes(frag))) return true;
					}
					// Discovery + any write primitive (write_text/write_bytes/open/os.replace/shutil.copy|move|rename/subprocess/getattr-write/...) combined with traversal or a dynamic (non-literal/getattr/chr-built) pattern can locate and overwrite this tree without naming it. From-imported walkers (`from os import walk`) match discovery via the bare word.
					const writesFiles =
						/\bwrite_text\b|\bwrite_bytes\b|writeFile|write_file|\.write\s*\(|writelines|\bopen\s*\(|truncate|copyfile|copy2|\bcopy\s*\(|shutil\.|\bmove\s*\(|\breplace\s*\(|os\.replace|rename\s*\(|unlink|rmtree|makedirs|\bmkdir\b|symlink|fdopen|subprocess|Popen|os\.system|check_output|check_call|writefile|os\.create\s*\(|ioutil\.writefile|os\.remove\s*\(|__import__|importlib|getattr\s*\([^)]*(?:write|replace|copy|rename|remove|unlink|move|truncate)/i.test(
							hay,
						);
					const dynamicPattern =
						/\.(?:rglob|glob|iglob)\s*\(\s*(?![\x27"])/.test(hay) ||
						/\b(?:rglob|glob)\s*\(\s*(?![\x27"*])/i.test(hay) ||
						/getattr\s*\(|__import__|importlib|chr\s*\(|map\s*\(\s*chr|fromCharCode|\bbytes\s*\(|to_bytes\s*\(|fromhex\s*\(/.test(
							hay,
						);
					if (writesFiles && discovery && (traverses || dynamicPattern)) return true;
					// No discovery-free combo: write+traversal+dynamic (e.g. Path(__file__).parent + open() + chr(...)) alone is a common benign script shape and must not flag regardless of destination.
				}
			}
		}
	}
	// Command carriers count only where the host may execute them: a shell-like or unknown tool, or a delegation primitive. A known non-shell tool's command/prose fields are not executed by this plugin and pass through untouched.
	if (
		isShellLikeTool(name) ||
		isDelegationTool(name) ||
		!isKnownNonShellTool(name) ||
		isWriteLikeTool(name)
	) {
		// Bare payload carriers count here too: a sole payload/code field on an unknown tool may be exactly what the host executes.
		for (const field of commandFieldsOf(input, true)) {
			// Write-like tools: bare payload fields (`content`/`text`/`payload`/`code`) are file content, never a shell command here (the content scan above already checked them for sensitive targets). Running isScriptExecution over them flags ordinary Writes whose prose/code merely mentions a script invocation.
			if (isWriteLikeTool(name) && !isCommandFieldName(field, false)) continue;
			for (const text of stringValues(input[field])) {
				if (text.trim().length === 0) continue;
				const whole = dequotedValue(text);
				if (
					!whole.includes("://") &&
					!/\s/.test(whole) &&
					isPathLikeToken(whole) &&
					resolvesUnderPluginRoot(whole, base, text)
				)
					return true;
				{
					const segs12 = text.split(/&&|\|\||[;\n|]+/);
					const links12 = new Map<string, string>();
					const vars12 = shellVarAssignments(text, base);
					const cdInfo12 = cdCandidateBases(text);
					let segBase12 = base;
					let segUnres12 = false;
					for (const seg12 of segs12) {
						const toks12 = shellWordsQuoteAware(seg12);
						if (
							toks12.length > 0 &&
							(tokenBase((toks12[0] ?? "").toLowerCase()) === "cd" ||
								tokenBase((toks12[0] ?? "").toLowerCase()) === "pushd")
						) {
							const rest12 = toks12.slice(1).filter((t) => !t.startsWith("-") || t === "--");
							const tgt12 = (rest12[0] === "--" ? rest12[1] : rest12[0]) ?? "";
							if (tgt12.length > 0) {
								const exp12 = expandShellValue(tgt12, segBase12, undefined, vars12);
								if (exp12.includes("$") || exp12.includes("`")) segUnres12 = true;
								else segBase12 = resolve(segBase12, exp12);
							}
						}
						{
							const exIdx12 = toks12.findIndex((t) =>
								["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
									tokenBase((t ?? "").toLowerCase()),
								),
							);
							if (exIdx12 >= 0) {
								let root12 = "";
								for (let j12 = exIdx12 + 1; j12 < toks12.length; j12++) {
									const rt12 = toks12[j12] ?? "";
									const rm12 = /^(?:-C|--directory|--xdir|-d)(?:=(.*))?$/.exec(rt12);
									if (rm12) {
										root12 = rm12[1] ?? toks12[j12 + 1] ?? "";
										break;
									}
									if (/^-C.+$/.test(rt12) && !rt12.startsWith("--")) {
										root12 = rt12.slice(2).replace(/^=/, "");
										break;
									}
									if (/^-d.+$/.test(rt12) && !rt12.startsWith("--")) {
										root12 = rt12.slice(2).replace(/^=/, "");
										break;
									}
									if (
										tokenBase((toks12[exIdx12] ?? "").toLowerCase()) === "7z" &&
										/^-o.+$/.test(rt12) &&
										!rt12.startsWith("--")
									) {
										root12 = rt12.slice(2).replace(/^=/, "");
										break;
									}
								}
								const cand12b = segUnres12 ? cdInfo12.bases : [segBase12, ...cdInfo12.bases];
								for (const cb12 of cand12b)
									links12.set(
										resolve(
											cb12,
											root12.length > 0 ? expandShellValue(root12, cb12, undefined, vars12) : cb12,
										),
										"",
									);
							}
						}
						const lnIdx12 = toks12.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "ln");
						if (lnIdx12 >= 0) {
							const ops12 = toks12.slice(lnIdx12 + 1).filter((t) => !t.startsWith("-"));
							if (ops12.length >= 2) {
								const cand12 = segUnres12 ? cdInfo12.bases : [segBase12, ...cdInfo12.bases];
								let rec12 = false;
								for (const cb12 of cand12) {
									const srcExp12 = expandShellValue(ops12[0] ?? "", cb12, undefined, vars12);
									const dstExp12 = expandShellValue(
										ops12[ops12.length - 1] ?? "",
										cb12,
										undefined,
										vars12,
									);
									if (
										resolvesUnderPluginRoot(srcExp12, cb12, text) ||
										resolvesToTrustedBinary(srcExp12, cb12, text)
									) {
										links12.set(resolve(cb12, dstExp12), resolve(cb12, srcExp12));
										rec12 = true;
										break;
									}
								}
								if (!rec12 && segUnres12) {
									const srcExp12 = expandShellValue(ops12[0] ?? "", segBase12, undefined, vars12);
									if (!isAbsolute(srcExp12))
										links12.set(
											resolve(
												base,
												expandShellValue(ops12[ops12.length - 1] ?? "", base, undefined, vars12),
											),
											"",
										);
								}
							}
						}
						for (const tok12 of toks12) {
							const abs12 = resolve(base, expandShellValue(tok12, base, undefined, vars12));
							const absSeg12 = resolve(
								segBase12,
								expandShellValue(tok12, segBase12, undefined, vars12),
							);
							for (const [link12, target12] of links12) {
								const hit12 =
									abs12 === link12 ||
									abs12.startsWith(link12 + "/") ||
									absSeg12 === link12 ||
									absSeg12.startsWith(link12 + "/");
								if (hit12) {
									const rel12 = (
										abs12.startsWith(link12 + "/")
											? abs12.slice(link12.length)
											: absSeg12.slice(link12.length)
									).replace(/^\//, "");
									if (
										target12.length === 0
											? tok12 === toks12.filter((t) => !t.startsWith("-")).pop() ||
												isPluginSensitiveRelativePath(rel12) ||
												isPluginSensitiveRelativePath(rel12.split("/").slice(1).join("/")) ||
												PLUGIN_SENSITIVE_BASENAMES.has(basename(abs12.toLowerCase())) ||
												basename(abs12.toLowerCase()) === "bun" ||
												basename(abs12.toLowerCase()) === "rtk"
											: resolvesUnderPluginRoot(target12 + "/" + rel12, base) ||
												resolvesToTrustedBinary(target12 + "/" + rel12, base) ||
												isPluginSensitiveRelativePath(rel12) ||
												PLUGIN_SENSITIVE_BASENAMES.has(basename(abs12.toLowerCase()))
									)
										return true;
								}
							}
						}
					}
				}
				if (/\bsqlite3\b/i.test(text)) {
					const hitSq2 = (dvSq: string): boolean => {
						const vvSq = dvSq.replace(/^['"]|['"]$/g, "");
						if (!vvSq) return false;
						const exSq = expandShellValue(vvSq, base, undefined, shellVarAssignments(text, base));
						return cdCandidateBases(text).bases.some(
							(bSq) =>
								resolvesUnderPluginRoot(exSq, bSq, text) ||
								resolvesToTrustedBinary(exSq, bSq, text, true, true),
						);
					};
					for (const mSq of text.matchAll(
						/\.(?:output|once)\b\s*(?:'([^']+)'|"([^"]+)"|(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|[^\s"';]+))/gi,
					)) {
						if (hitSq2(mSq[1] ?? mSq[2] ?? mSq[3] ?? "")) return true;
					}
					for (const mSq of text.matchAll(
						/writefile\s*\(\s*(?:'([^']+)'|"([^"]+)"|(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|[^\s,)]+))/gi,
					)) {
						if (hitSq2(mSq[1] ?? mSq[2] ?? mSq[3] ?? "")) return true;
					}
				}
				{
					const writersFE = new Set([
						"cp",
						"mv",
						"install",
						"ln",
						"tee",
						"dd",
						"rsync",
						"scp",
						"chmod",
						"chown",
						"truncate",
						"shred",
						"sponge",
						"patch",
						"ed",
						"vim",
						"vi",
						"nvim",
						"ex",
						"sed",
						"gsed",
						"awk",
						"gawk",
						"nawk",
						"mawk",
						"xxd",
						"ffmpeg",
						"convert",
						"magick",
						"gpg",
						"curl",
						"wget",
						"uudecode",
						"pandoc",
						"zip",
						"ar",
					]);
					for (const segFE of text.split(/&&|\|\||[;\n]+/)) {
						const tkFE = shellWordsQuoteAware(segFE).map((t) => t.replace(/^['"]|['"]$/g, ""));
						const fiFE = tkFE.findIndex((t) => tokenBase(t.toLowerCase()) === "find");
						if (fiFE < 0) continue;
						const eiFE = tkFE.findIndex(
							(t, i) =>
								i > fiFE && ["-exec", "-execdir", "-ok", "-okdir"].includes(t.toLowerCase()),
						);
						if (eiFE < 0) continue;
						const execFE = tkFE.slice(eiFE + 1);
						const offFE = stripWrappers(execFE);
						const cmdFE = tokenBase((execFE[offFE] ?? "").toLowerCase());
						if (!writersFE.has(cmdFE)) continue;
						const argsFE = execFE
							.slice(offFE + 1)
							.filter((t) => t !== ";" && t !== "\\;" && t !== "+");
						if (!argsFE.some((t) => t.includes("{}"))) continue;
						const opsFE = argsFE.filter((t) => !t.startsWith("-"));
						const destFE = [...opsFE, ...argsFE].filter((t) => t.includes("{}"));
						if (destFE.length === 0) continue;
						let hitFE = false;
						for (let jFE = fiFE + 1; jFE < eiFE; jFE++) {
							const tjFE = (tkFE[jFE] ?? "").toLowerCase();
							if (tjFE === "-name" || tjFE === "-iname") {
								const patFE = (
									(tkFE[jFE + 1] ?? "")
										.replace(/^['"]|['"]$/g, "")
										.split("/")
										.pop() ?? ""
								).toLowerCase();
								if (
									patFE === "bun" ||
									patFE === "rtk" ||
									PLUGIN_SENSITIVE_BASENAMES.has(patFE) ||
									isPluginSensitiveRelativePath(patFE) ||
									[...PLUGIN_SENSITIVE_BASENAMES].some(
										(bFE) => globSegmentMatches(patFE, bFE) || globSegmentMatches(bFE, patFE),
									)
								)
									hitFE = true;
							}
						}
						if (!hitFE) {
							const skipFE = new Set([
								"-name",
								"-iname",
								"-path",
								"-ipath",
								"-type",
								"-maxdepth",
								"-mindepth",
								"-newer",
								"-perm",
								"-user",
								"-group",
								"-size",
								"-mtime",
								"-atime",
								"-ctime",
								"-regex",
								"-iregex",
								"-lname",
								"-links",
								"-inum",
								"-printf",
								"-print",
								"-o",
								"-a",
							]);
							for (let jFE = fiFE + 1; jFE < eiFE; jFE++) {
								const rtFE = tkFE[jFE] ?? "";
								if (skipFE.has(rtFE.toLowerCase())) {
									jFE++;
									continue;
								}
								if (rtFE.startsWith("-")) continue;
								const absFE = resolve(base, expandShellValue(rtFE, base));
								if (
									absFE === PLUGIN_ROOT ||
									PLUGIN_ROOT.startsWith(absFE.replace(/\/+$/, "") + "/") ||
									absFE.startsWith(PLUGIN_ROOT.replace(/\/+$/, "") + "/")
								)
									hitFE = true;
							}
						}
						{
							const varsFE = shellVarAssignments(text, base);
							const unresFE = (v: string): boolean =>
								hasUnresolvedShellExpansion(expandShellValue(v, base, undefined, varsFE));
							const rootsFE: string[] = [];
							for (let jFE = fiFE + 1; jFE < eiFE && !(tkFE[jFE] ?? "").startsWith("-"); jFE++)
								rootsFE.push(tkFE[jFE] ?? "");
							if (rootsFE.length === 0) rootsFE.push(".");
							const overlapFE = (aFE: string, bFE: string): boolean => {
								const aaFE = aFE.toLowerCase().replace(/\/+$/, "");
								const bbFE = bFE.toLowerCase().replace(/\/+$/, "");
								return aaFE === bbFE || aaFE.startsWith(bbFE + "/") || bbFE.startsWith(aaFE + "/");
							};
							for (const rFE of rootsFE) {
								const rawFE = rFE.replace(/^['"]|['"]$/g, "");
								if (unresFE(rawFE)) hitFE = true;
								const absFE2 = resolve(base, expandShellValue(rawFE, base, undefined, varsFE));
								if (
									overlapFE(absFE2, PLUGIN_ROOT) ||
									(TRUSTED_BIN_DIRS as readonly string[]).some((dFE) => overlapFE(absFE2, dFE))
								)
									hitFE = true;
							}
							const sensFE = [
								...PLUGIN_SENSITIVE_BASENAMES,
								...PLUGIN_SENSITIVE_PATHS,
								"bun",
								"rtk",
								...PLUGIN_SENSITIVE_PATHS.map((pFE) => join(PLUGIN_ROOT, pFE)),
								PLUGIN_ROOT,
							];
							const globReFE = (patFE: string): RegExp | null => {
								try {
									let reFE = "^";
									for (let kFE = 0; kFE < patFE.length; kFE++) {
										const cFE = patFE[kFE] ?? "";
										if (cFE === "*") reFE += ".*";
										else if (cFE === "?") reFE += ".";
										else if ("+.^${}()|\\]".includes(cFE)) reFE += "\\" + cFE;
										else reFE += cFE;
									}
									return new RegExp(reFE + "$");
								} catch {
									return null;
								}
							};
							for (let jFE = fiFE + 1; jFE < eiFE; jFE++) {
								const tjFE2 = (tkFE[jFE] ?? "").toLowerCase();
								if (
									![
										"-name",
										"-iname",
										"-path",
										"-ipath",
										"-regex",
										"-iregex",
										"-lname",
										"-ilname",
									].includes(tjFE2)
								)
									continue;
								const rawPatFE = (tkFE[jFE + 1] ?? "").replace(/^['"]|['"]$/g, "");
								if (unresFE(rawPatFE)) {
									hitFE = true;
									continue;
								}
								const patLowFE = expandShellValue(rawPatFE, base, undefined, varsFE).toLowerCase();
								if (tjFE2 === "-regex" || tjFE2 === "-iregex") {
									let reFE2: RegExp | null = null;
									try {
										reFE2 = new RegExp(patLowFE, tjFE2 === "-iregex" ? "i" : "");
									} catch {
										hitFE = true;
									}
									if (reFE2 !== null && sensFE.some((sFE) => reFE2!.test(sFE.toLowerCase())))
										hitFE = true;
									continue;
								}
								const greFE = globReFE(patLowFE);
								if (greFE !== null) {
									const gcontainsFE = new RegExp(greFE.source.slice(1, -1));
									for (const sFE of sensFE) {
										const slFE = sFE.toLowerCase();
										if (
											greFE.test(slFE) ||
											greFE.test(slFE.split("/").pop() ?? "") ||
											gcontainsFE.test(slFE)
										)
											hitFE = true;
									}
								}
							}
						}
						if (hitFE) return true;
					}
				}
				// F-8: `find -regex PAT -exec [env] WRITER ... {} ...` enumerates real files at runtime, so test PAT as a regex against sensitive basenames/paths and walked files instead of glob-matching the lexical pattern string; a regex matching any sensitive name flags when the {} destination is a writer operand.
				{
					const writersR9 = new Set([
						"cp",
						"mv",
						"install",
						"ln",
						"tee",
						"dd",
						"rsync",
						"scp",
						"sed",
						"gsed",
						"patch",
						"sponge",
						"truncate",
						"shred",
						"xxd",
						"ffmpeg",
						"convert",
						"magick",
						"gpg",
						"curl",
						"wget",
						"chmod",
						"chown",
						"zip",
						"ar",
					]);
					for (const segR9 of text.split(/&&|\|\||[;\n]+/)) {
						const tkR9 = shellWordsQuoteAware(segR9).map((t) => t.replace(/^['"]|['"]$/g, ""));
						const fiR9 = tkR9.findIndex((t) => tokenBase(t.toLowerCase()) === "find");
						if (fiR9 < 0) continue;
						const eiR9 = tkR9.findIndex(
							(t, i) =>
								i > fiR9 && ["-exec", "-execdir", "-ok", "-okdir"].includes(t.toLowerCase()),
						);
						if (eiR9 < 0) continue;
						const rePatsR9: string[] = [];
						for (let jR9 = fiR9 + 1; jR9 < eiR9; jR9++) {
							const tlR9 = (tkR9[jR9] ?? "").toLowerCase();
							if (tlR9 === "-regex" || tlR9 === "-iregex") rePatsR9.push(tkR9[jR9 + 1] ?? "");
						}
						if (rePatsR9.length === 0) continue;
						const execR9 = tkR9.slice(eiR9 + 1);
						const offR9 = stripWrappers(execR9);
						const cmdR9 = tokenBase((execR9[offR9] ?? "").toLowerCase());
						if (!writersR9.has(cmdR9)) continue;
						const argsR9 = execR9
							.slice(offR9 + 1)
							.filter((t) => t !== ";" && t !== "\\;" && t !== "+");
						let destHitR9 = false;
						if (cmdR9 === "tee")
							destHitR9 = argsR9.some((t) => !t.startsWith("-") && t.includes("{}"));
						else if (cmdR9 === "dd")
							destHitR9 = argsR9.some((t) => /^of=/.test(t) && t.includes("{}"));
						else {
							const tiR9 = argsR9.findIndex(
								(t) =>
									t === "-t" || t === "--target-directory" || t.startsWith("--target-directory="),
							);
							if (tiR9 >= 0) {
								const tvR9 = (argsR9[tiR9] ?? "").includes("=")
									? (argsR9[tiR9] ?? "").slice((argsR9[tiR9] ?? "").indexOf("=") + 1)
									: (argsR9[tiR9 + 1] ?? "");
								destHitR9 = tvR9.includes("{}");
							} else {
								const opsR9 = argsR9.filter((t) => !t.startsWith("-"));
								if (opsR9.length > 0) destHitR9 = (opsR9[opsR9.length - 1] ?? "").includes("{}");
							}
						}
						if (!destHitR9) continue;
						const rootsR9: string[] = [];
						for (let jR9 = fiR9 + 1; jR9 < eiR9 && !(tkR9[jR9] ?? "").startsWith("-"); jR9++)
							rootsR9.push(tkR9[jR9] ?? "");
						if (rootsR9.length === 0) rootsR9.push(".");
						const sensNamesR9 = [
							...PLUGIN_SENSITIVE_BASENAMES,
							"bun",
							"rtk",
							...PLUGIN_SENSITIVE_PATHS,
							...PLUGIN_SENSITIVE_PATHS.map((p) => join(PLUGIN_ROOT, p)),
							...PLUGIN_SENSITIVE_PATHS.map((p) => join(PLUGIN_ROOT, p) + ".ts"),
							PLUGIN_ROOT,
						];
						for (const rpR9 of rePatsR9) {
							let reR9: RegExp;
							try {
								reR9 = new RegExp(rpR9);
							} catch {
								return true;
							}
							let reAnchorR9: RegExp | null = null;
							try {
								reAnchorR9 = new RegExp(`^(?:${rpR9})$`);
							} catch {
								/* unanchored test only */
							}
							const testR9 = (v: string): boolean =>
								reR9.test(v) || (reAnchorR9 !== null && reAnchorR9.test(v));
							if (sensNamesR9.some((n) => testR9(n))) return true;
							for (const rootR9 of rootsR9) {
								const rootAbsR9 = resolve(
									base,
									expandShellValue(rootR9.replace(/^['"]|['"]$/g, ""), base),
								);
								const queueR9: { d: string; depth: number }[] = [{ d: rootAbsR9, depth: 0 }];
								let visR9 = 0;
								while (queueR9.length > 0 && visR9 < 400) {
									const curR9 = queueR9.shift()!;
									visR9++;
									let kidsR9: string[] = [];
									try {
										kidsR9 = readdirSync(curR9.d).map((n) => join(curR9.d, n));
									} catch {
										continue;
									}
									for (const kR9 of kidsR9) {
										const bnR9 = (kR9.split("/").pop() ?? "").toLowerCase();
										if (
											(testR9(kR9) || testR9(bnR9)) &&
											(PLUGIN_SENSITIVE_BASENAMES.has(bnR9) ||
												bnR9 === "bun" ||
												bnR9 === "rtk" ||
												kR9.toLowerCase().startsWith(PLUGIN_ROOT.toLowerCase() + "/") ||
												isPluginSensitiveRelativePath(kR9.toLowerCase()))
										)
											return true;
										if (curR9.depth < 6) {
											try {
												if (statSync(kR9).isDirectory())
													queueR9.push({ d: kR9, depth: curR9.depth + 1 });
											} catch {
												/* keep walking */
											}
										}
									}
								}
							}
						}
					}
				}
				{
					const segsX10 = text.split(/&&|\|\||[;\n]+/);
					const varsX10 = shellVarAssignments(text, base);
					const absX10 = (v: string, b: string = base): string =>
						resolve(b, expandShellValue(v.replace(/^['"]|['"]$/g, ""), b, undefined, varsX10));
					const destsX10 = (seg: string): string[] => {
						const tk = shellWordsQuoteAware(seg);
						const ds: string[] = [];
						for (let j = 0; j < tk.length; j++) {
							const t = tk[j] ?? "";
							if (t === ">" || t === ">>") {
								if (tk[j + 1]) ds.push(tk[j + 1] ?? "");
							} else if (/^>>?(.+)$/.test(t)) ds.push(/^>>?(.+)$/.exec(t)?.[1] ?? "");
						}
						for (let j = 0; j < tk.length; j++) {
							const t = tk[j] ?? "";
							const mOf = /^of=(.+)$/.exec(t);
							if (mOf) ds.push(mOf[1] ?? "");
							else if (
								t === "-o" ||
								t === "-O" ||
								t === "--output" ||
								t === "--output-document" ||
								t === "--out" ||
								t === "-out" ||
								t === "-keyout"
							) {
								if (tk[j + 1]) ds.push(tk[j + 1] ?? "");
							} else if (t.startsWith("--output=")) ds.push(t.slice("--output=".length));
							else if (t.startsWith("--output-document="))
								ds.push(t.slice("--output-document=".length));
							else if (t.startsWith("--target-directory=")) {
								const dirV = t.slice("--target-directory=".length);
								ds.push(dirV);
								for (const sV of tk.filter((x) => !x.startsWith("-")).slice(2))
									ds.push(dirV.replace(/\/+$/, "") + "/" + (sV.split("/").pop() ?? ""));
							} else if (t === "-t" || t === "--target-directory") {
								const dirV = tk[j + 1] ?? "";
								if (dirV) {
									ds.push(dirV);
									for (const sV of tk.slice(j + 2).filter((x) => !x.startsWith("-")))
										ds.push(dirV.replace(/\/+$/, "") + "/" + (sV.split("/").pop() ?? ""));
								}
							} else if (t === "-P") {
								if (tk[j + 1]) ds.push(tk[j + 1] ?? "");
							} else if (!t.startsWith("--") && /^-[A-Za-z]*[oO](.+)$/.test(t))
								ds.push((/^-[A-Za-z]*[oO](.+)$/.exec(t)?.[1] ?? "").replace(/^=/, ""));
							else if (!t.startsWith("--") && /^-[A-Za-z]*t(.+)$/.test(t)) {
								const dirV = (/^-[A-Za-z]*t(.+)$/.exec(t)?.[1] ?? "").replace(/^=/, "");
								ds.push(dirV);
								for (const sV of tk.filter((x) => !x.startsWith("-")).slice(2))
									ds.push(dirV.replace(/\/+$/, "") + "/" + (sV.split("/").pop() ?? ""));
							}
						}
						{
							const exTok = tk.find((t) =>
								["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
									tokenBase(t.toLowerCase()),
								),
							);
							if (exTok !== undefined) {
								let rootV = "";
								for (let j = 0; j < tk.length; j++) {
									const t = tk[j] ?? "";
									const mC = /^(?:-C|--directory|--xdir|--target-directory|-d)(?:=(.*))?$/.exec(t);
									if (mC) {
										rootV = mC[1] ?? tk[j + 1] ?? "";
										break;
									}
									if (/^-C.+$/.test(t) && !t.startsWith("--")) {
										rootV = t.slice(2).replace(/^=/, "");
										break;
									}
									if (/^-d.+$/.test(t) && !t.startsWith("--")) {
										rootV = t.slice(2).replace(/^=/, "");
										break;
									}
									if (
										tokenBase(exTok.toLowerCase()) === "7z" &&
										/^-o.+$/.test(t) &&
										!t.startsWith("--")
									) {
										rootV = t.slice(2).replace(/^=/, "");
										break;
									}
								}
								ds.push(rootV.length > 0 ? rootV : ".");
							}
						}
						const wi = tk.findIndex((t) =>
							[
								"cp",
								"mv",
								"install",
								"ln",
								"tee",
								"rsync",
								"scp",
								"sed",
								"gsed",
								"patch",
								"sponge",
								"truncate",
								"shred",
								"curl",
								"wget",
								"dd",
								"ffmpeg",
								"xxd",
								"convert",
								"magick",
								"gpg",
								"uudecode",
								"pandoc",
								"zip",
								"ar",
							].includes(tokenBase(t.toLowerCase())),
						);
						if (wi >= 0) {
							const ops = tk.slice(wi + 1).filter((t) => !t.startsWith("-"));
							if (tokenBase((tk[wi] ?? "").toLowerCase()) === "tee") ds.push(...ops);
							else if (
								["zip", "ar"].includes(tokenBase((tk[wi] ?? "").toLowerCase())) &&
								ops.length > 0
							)
								ds.push(ops[0] ?? "");
							else if (ops.length > 0) {
								const lastV = ops[ops.length - 1] ?? "";
								ds.push(lastV);
								for (const sV of ops.slice(0, -1))
									ds.push(lastV.replace(/\/+$/, "") + "/" + (sV.split("/").pop() ?? ""));
							}
						}
						for (const mwX of seg.matchAll(
							/\b(?:sed|gsed)\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
						)) {
							const dvX = mwX[2] ?? mwX[3] ?? mwX[4] ?? "";
							if (dvX.length > 0) ds.push(dvX);
						}
						return ds;
					};
					const unprovenX10 = (seg: string): boolean => {
						const tk = shellWordsQuoteAware(seg);
						let ci = 0;
						while (
							ci < tk.length &&
							(/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tk[ci] ?? "") ||
								[
									"env",
									"command",
									"builtin",
									"nice",
									"nohup",
									"stdbuf",
									"time",
									"timeout",
									"sudo",
									"flock",
								].includes(tokenBase((tk[ci] ?? "").toLowerCase())) ||
								(tk[ci] ?? "").startsWith("-"))
						)
							ci++;
						const cmdTok = tk[ci] ?? "";
						const cmd = tokenBase(expandShellValue(cmdTok, base, undefined, varsX10).toLowerCase());
						const unresU10 = (v: string): boolean =>
							hasUnresolvedShellExpansion(
								expandShellValue(v.replace(/^['"]|['"]$/g, ""), base, undefined, varsX10),
							);
						if (
							cmdTok.length > 0 &&
							unresU10(cmdTok) &&
							tk.slice(ci + 1).some((t) => !t.startsWith("-"))
						)
							return true;
						if (
							/(?:^|\s)(?:awk|gawk|nawk|mawk)\b[^;|&\n]*?(?:\s-i\s*inplace\b|--in-?place\b)/i.test(
								seg,
							)
						)
							return true;
						if (
							[
								"python",
								"python3",
								"python2",
								"perl",
								"ruby",
								"node",
								"bun",
								"deno",
								"php",
							].includes(cmd)
						)
							return true;
						if (["sh", "bash", "zsh", "dash"].includes(cmd) && tk.length > ci + 1) return true;
						if (["vim", "vi", "nvim", "ex", "ed"].includes(cmd)) return true;
						if (
							cmd === "wget" &&
							!tk.some(
								(t) =>
									t === "-O" ||
									t === "--output-document" ||
									t.startsWith("--output-document=") ||
									/^-[A-Za-z]*O-/.test(t) ||
									t === "-O-",
							)
						)
							return true;
						for (let j = 0; j < tk.length; j++) {
							const t = tk[j] ?? "";
							const mOfU = /^of=(.+)$/.exec(t);
							if (mOfU && unresU10(mOfU[1] ?? "")) return true;
							if (
								[
									"-o",
									"-O",
									"--output",
									"--output-document",
									"--out",
									"-out",
									"-keyout",
									"-t",
									"--target-directory",
									"-P",
									"-C",
									"-d",
								].includes(t) &&
								tk[j + 1] !== undefined &&
								unresU10(tk[j + 1] ?? "")
							)
								return true;
							if (t.startsWith("--output=") && unresU10(t.slice("--output=".length))) return true;
							if (
								t.startsWith("--output-document=") &&
								unresU10(t.slice("--output-document=".length))
							)
								return true;
							if (
								t.startsWith("--target-directory=") &&
								unresU10(t.slice("--target-directory=".length))
							)
								return true;
							if ((t === ">" || t === ">>") && tk[j + 1] !== undefined && unresU10(tk[j + 1] ?? ""))
								return true;
							const mRedU = /^>>?(.+)$/.exec(t);
							if (mRedU && unresU10(mRedU[1] ?? "")) return true;
						}
						for (const mwU of seg.matchAll(
							/\b(?:sed|gsed)\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
						)) {
							const dvU = mwU[2] ?? mwU[3] ?? mwU[4] ?? "";
							if (dvU.length > 0 && unresU10(dvU)) return true;
						}
						return false;
					};
					for (let i10 = 0; i10 < segsX10.length; i10++) {
						const seg10 = segsX10[i10] ?? "";
						const tk10 = shellWordsQuoteAware(seg10);
						if (!tk10.some((t) => tokenBase(t.toLowerCase()) === "xargs")) continue;
						const producers10: string[] = [];
						const lt10 = tk10.indexOf("<");
						if (lt10 >= 0 && tk10[lt10 + 1]) producers10.push(tk10[lt10 + 1] ?? "");
						if (i10 > 0) {
							const pt10 = shellWordsQuoteAware(segsX10[i10 - 1] ?? "");
							const ci10 = pt10.findIndex((t) =>
								["cat", "head", "tail", "awk", "gawk", "nawk", "mawk", "grep"].includes(
									tokenBase(t.toLowerCase()),
								),
							);
							if (ci10 >= 0) {
								const f10 = pt10
									.slice(ci10 + 1)
									.find((t) => !t.startsWith("-") && !t.startsWith("'") && !t.includes("{"));
								if (f10) producers10.push(f10);
							}
						}
						{
							const xi10 = tk10.findIndex((t) => tokenBase(t.toLowerCase()) === "xargs");
							if (xi10 > 0) {
								const pre10 = tk10.slice(0, xi10);
								const ciSame10 = pre10.findIndex((t) =>
									["cat", "head", "tail", "awk", "gawk", "nawk", "mawk", "grep", "sed"].includes(
										tokenBase(t.toLowerCase()),
									),
								);
								if (ciSame10 >= 0) {
									const fSame10 = pre10
										.slice(ciSame10 + 1)
										.find((t) => !t.startsWith("-") && t !== "|" && !t.includes("{"));
									if (fSame10) producers10.push(fSame10.replace(/^['"]|['"]$/g, ""));
								}
								const ltSame10 = pre10.indexOf("<");
								if (ltSame10 >= 0 && pre10[ltSame10 + 1])
									producers10.push(pre10[ltSame10 + 1] ?? "");
							}
						}
						for (const p10 of producers10) {
							if (!p10 || p10 === "-") continue;
							const targets10 = [
								absX10(p10),
								...cdCandidateBases(text).bases.map((b) => absX10(p10, b)),
								absX10(p10, PLUGIN_ROOT),
							];
							if (
								segsX10.slice(0, i10).some(
									(s) =>
										unprovenX10(s) ||
										destsX10(s).some((d) => {
											const ad = absX10(d);
											return (
												targets10.includes(ad) ||
												targets10.some((tg) => tg.startsWith(ad.replace(/\/+$/, "") + "/"))
											);
										}),
								)
							)
								return true;
						}
					}
				}
				{
					if (bunGlobalInstallRisky(base, text)) return true;
					const cdInfo = cdCandidateBases(text);
					if (cdInfo.unresolvedRisky) return true;
					const destCtx =
						/(?:\bffmpeg\b|\bconvert\b|\bmagick\b|\bxxd\b|\bgpg\b|\buudecode\b|\bpandoc\b|\bex\b|\bvim\b|\bvi\b|\bnvim\b|\bgo\s+(?:build|install)\b|--output(?:=|\s)|\bof=|(?:^|[\s;|&/])dd\b|\b(?:sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc)\b[^;|&\n]*?\s-[A-Za-z]*o|\bcp\b|\bmv\b|\binstall\b|\btee\b|\bdd\b|\bln\b|\b(?:tar|bsdtar|gtar|star|cpio|pax)\b|\bunzip\b|\b7z\b|\bjar\b|\brsync\b|\bscp\b|\bchmod\b|\bchown\b|\bwget\b|\bcurl\b|\bsed\b[^;|&\n]*?(?:\s-[A-Za-z]*i\b|--in-place\b)|\b(?:awk|gawk|nawk|mawk)\b[^;|&\n]*?(?:\s-i\s*inplace\b|--in-?place\b)|\b(?:sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc)\b[^;|&\n]*?\s-[A-Za-z]*o(?:\s|=|[^A-Za-z]|$)|\bopenssl\b[^;|&\n]*?\s-(?:out|keyout)(?:\s|=|[^A-Za-z]|$)|\bsqlite3\b[^;|&\n]*?\.(?:output|once)\b|\bwritefile\s*\(|\bgo\s+(?:build|install)\b[^;|&\n]*?\s-[A-Za-z]*o(?:\s|=|[^A-Za-z]|$)|\bsponge\b|\bpatch\b|\bed\b|\bgit\b[^;|&\n]*?\bclone\b|\brm\b|>>?|\bopen\s*\()/i.test(
							text,
						);
					const destToksF9 = new Set<string>();
					for (const mwGS of text.matchAll(
						/\bgsed\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
					)) {
						const dvGS = mwGS[2] ?? mwGS[3] ?? mwGS[4] ?? "";
						if (dvGS.length > 0) destToksF9.add(dvGS);
					}
					for (const segGS of text.split(/&&|\|\||[;\n|]+/)) {
						const tkGS = shellWordsQuoteAware(segGS);
						const giGS = tkGS.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "gsed");
						if (giGS >= 0) {
							const opsGS = tkGS.slice(giGS + 1).filter((t) => !t.startsWith("-"));
							for (const ovGS of opsGS) destToksF9.add(ovGS.replace(/^['"]|['"]$/g, ""));
						}
					}
					for (const mF9 of text.matchAll(/>>?\s*("[^"]+"|'[^']+'|[^\s;|&]+)/g))
						destToksF9.add((mF9[1] ?? "").replace(/^['"]|['"]$/g, ""));
					for (const segG9 of text.split(/&&|\|\||[;\n|]+/)) {
						const tkG9 = shellWordsQuoteAware(segG9);
						for (let jG9 = 0; jG9 < tkG9.length; jG9++) {
							const tG9 = tkG9[jG9] ?? "";
							if (/^(?:-o|-O|--output|--out|--target-directory|-t|-C|-d|of=)/i.test(tG9)) {
								destToksF9.add(tG9);
								const eqG9 = tG9.indexOf("=");
								if (eqG9 >= 0) destToksF9.add(tG9.slice(eqG9 + 1));
								else if (tkG9[jG9 + 1] !== undefined) destToksF9.add(tkG9[jG9 + 1] ?? "");
								if (/^-[A-Za-z]*o.+/.test(tG9)) destToksF9.add(tG9.replace(/^-[A-Za-z]*o/, ""));
							}
						}
					}
					for (const segF9 of text.split(/&&|\|\||[;\n|]+/)) {
						const tkF9 = shellWordsQuoteAware(segF9);
						const wiF9 = tkF9.findIndex((t) =>
							[
								"cp",
								"mv",
								"install",
								"ln",
								"tee",
								"dd",
								"rsync",
								"scp",
								"wget",
								"curl",
								"sed",
								"awk",
								"gawk",
								"nawk",
								"mawk",
								"chmod",
								"chown",
								"sponge",
								"patch",
								"ed",
								"vim",
								"vi",
								"nvim",
								"ex",
								"truncate",
								"shred",
								"zip",
								"ar",
								"xxd",
								"ffmpeg",
								"convert",
								"magick",
								"gpg",
								"uudecode",
								"pandoc",
								"sort",
								"cc",
								"gcc",
								"g++",
								"clang",
								"clang++",
								"c++",
								"ld",
								"as",
								"rustc",
								"tcc",
								"openssl",
								"sqlite3",
								"go",
							].includes(tokenBase((t ?? "").toLowerCase())),
						);
						if (wiF9 >= 0) {
							const opsF9 = tkF9.slice(wiF9 + 1).filter((t) => !t.startsWith("-"));
							const lastF9 = opsF9[opsF9.length - 1];
							if (
								lastF9 !== undefined &&
								[
									"cp",
									"mv",
									"install",
									"ln",
									"tee",
									"dd",
									"rsync",
									"scp",
									"sponge",
									"ed",
									"vim",
									"vi",
									"nvim",
									"ex",
									"truncate",
									"shred",
									"xxd",
									"ffmpeg",
									"convert",
									"magick",
									"gpg",
									"uudecode",
									"pandoc",
									"zip",
									"ar",
									"chmod",
									"chown",
								].includes(tokenBase((tkF9[wiF9] ?? "").toLowerCase()))
							)
								destToksF9.add(lastF9.replace(/^['"]|['"]$/g, ""));
							for (const tF9 of tkF9) if (/^(?:of=|-o)/i.test(tF9)) destToksF9.add(tF9);
							if (tokenBase((tkF9[wiF9] ?? "").toLowerCase()) === "tee")
								for (const tF9 of opsF9) destToksF9.add(tF9.replace(/^['"]|['"]$/g, ""));
							const cmdF9 = tokenBase((tkF9[wiF9] ?? "").toLowerCase());
							{
								const roleOpsF9 =
									cmdF9 === "sqlite3" || cmdF9 === "chmod" || cmdF9 === "chown"
										? opsF9.slice(1)
										: (cmdF9 === "sed" ||
													cmdF9 === "gsed" ||
													cmdF9 === "awk" ||
													cmdF9 === "gawk" ||
													cmdF9 === "nawk" ||
													cmdF9 === "mawk") &&
												tkF9.some(
													(t9) =>
														(/^-/.test(t9) && /i/.test(t9.slice(0, 8))) ||
														t9 === "--in-place" ||
														t9.startsWith("--in-place="),
												)
											? opsF9.slice(1)
											: cmdF9 === "sponge" || cmdF9 === "ed"
												? opsF9
												: [];
								for (const rvF9 of roleOpsF9) destToksF9.add(rvF9.replace(/^['"]|['"]$/g, ""));
							}
							for (let jF9 = 0; jF9 < tkF9.length; jF9++) {
								const tF9 = tkF9[jF9] ?? "";
								const addF9 = (v: string): void => {
									if (v.length > 0) {
										destToksF9.add(v);
										destToksF9.add(v.replace(/^['"]|['"]$/g, ""));
										destToksF9.add(tF9);
									}
								};
								let mF9: RegExpExecArray | null = null;
								if (
									(mF9 =
										/^(?:--output-dir|--directory-prefix|--output-document|--output|--target-directory)(?:=(.*))?$/.exec(
											tF9,
										))
								)
									addF9(mF9[1] ?? tkF9[jF9 + 1] ?? "");
								else if (tF9 === "-P" && cmdF9 === "wget") addF9(tkF9[jF9 + 1] ?? "");
								else if (tF9 === "-t" && ["cp", "mv", "install", "ln"].includes(cmdF9))
									addF9(tkF9[jF9 + 1] ?? "");
								else if (tF9 === "-o" && cmdF9 === "curl") addF9(tkF9[jF9 + 1] ?? "");
								else if (tF9 === "-O" && cmdF9 === "wget") addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "curl" && !tF9.startsWith("--") && /^-[A-Za-z]*o$/.test(tF9))
									addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "wget" && !tF9.startsWith("--") && /^-[A-Za-z]*O$/.test(tF9))
									addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "patch" && tF9 === "-o") addF9(tkF9[jF9 + 1] ?? "");
								else if (
									[
										"sort",
										"cc",
										"gcc",
										"g++",
										"clang",
										"clang++",
										"c++",
										"ld",
										"as",
										"rustc",
										"tcc",
										"go",
									].includes(cmdF9) &&
									tF9 === "-o"
								)
									addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "openssl" && (tF9 === "-out" || tF9 === "-keyout"))
									addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "sqlite3" && (tF9 === ".output" || tF9 === ".once"))
									addF9(tkF9[jF9 + 1] ?? "");
								else if (cmdF9 === "sqlite3" && /^\.(?:output|once)\s+\S/.test(tF9))
									addF9(tF9.replace(/^\.(?:output|once)\s+/, "").trim());
								else if (cmdF9 === "sqlite3" && tF9.startsWith(".output") && tF9.length > 7)
									addF9(tF9.slice(7));
								else if (cmdF9 === "sqlite3" && tF9.startsWith(".once") && tF9.length > 5)
									addF9(tF9.slice(5));
								else if (cmdF9 === "sqlite3" && /writefile\s*\(/i.test(tF9)) {
									const mwSq = /writefile\s*\(\s*(?:'([^']+)'|"([^"]+)"|([^\s,)]+))/i.exec(tF9);
									if (mwSq) addF9(mwSq[1] ?? mwSq[2] ?? mwSq[3] ?? "");
								} else if (
									[
										"sort",
										"cc",
										"gcc",
										"g++",
										"clang",
										"clang++",
										"c++",
										"ld",
										"as",
										"rustc",
										"tcc",
										"go",
									].includes(cmdF9) &&
									!tF9.startsWith("--") &&
									(mF9 = /^-[A-Za-z]*o(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
								else if (
									cmdF9 === "openssl" &&
									!tF9.startsWith("--") &&
									(mF9 = /^-(?:out|keyout)(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
								else if (
									cmdF9 === "wget" &&
									!tF9.startsWith("--") &&
									(mF9 = /^-[A-Za-z]*P(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
								else if (
									["cp", "mv", "install", "ln"].includes(cmdF9) &&
									!tF9.startsWith("--") &&
									(mF9 = /^-[A-Za-z]*t(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
								else if (
									cmdF9 === "curl" &&
									!tF9.startsWith("--") &&
									(mF9 = /^-[A-Za-z]*o(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
								else if (
									cmdF9 === "wget" &&
									!tF9.startsWith("--") &&
									(mF9 = /^-[A-Za-z]*O(.+)$/.exec(tF9))
								)
									addF9((mF9[1] ?? "").replace(/^=/, ""));
							}
						}
					}
					for (const segX of text.split(/&&|\|\||[;\n|]+/)) {
						const tkX = shellWordsQuoteAware(segX);
						const exX = tkX.findIndex((t) =>
							["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
								tokenBase((t ?? "").toLowerCase()),
							),
						);
						for (let jx = 0; jx < tkX.length; jx++) {
							const rtX = tkX[jx] ?? "";
							const dmX = /^(?:-C|--directory|--target-directory|--xdir)(?:=(.*))?$/.exec(rtX);
							if (dmX) {
								const vX = dmX[1] ?? tkX[jx + 1] ?? "";
								if (vX.length > 0) {
									destToksF9.add(vX);
									destToksF9.add(rtX);
								}
							} else if (/^-C.+$/.test(rtX) && !rtX.startsWith("--")) {
								const vX = rtX.slice(2).replace(/^=/, "");
								if (vX.length > 0) {
									destToksF9.add(vX);
									destToksF9.add(rtX);
								}
							} else if (exX >= 0 && /^-o.+$/.test(rtX) && !rtX.startsWith("--")) {
								const vX = rtX.slice(2).replace(/^=/, "");
								if (vX.length > 0) {
									destToksF9.add(vX);
									destToksF9.add(rtX);
								}
							} else if (
								exX >= 0 &&
								((/^-d.+$/.test(rtX) && !rtX.startsWith("--")) || rtX === "-d")
							) {
								const vX = rtX.length > 2 ? rtX.slice(2).replace(/^=/, "") : (tkX[jx + 1] ?? "");
								if (vX.length > 0) {
									destToksF9.add(vX);
									destToksF9.add(rtX);
								}
							}
						}
					}
					{
						const allToksF10 = shellWordsQuoteAware(text);
						const varsF10 = shellVarAssignments(text, base);
						const sensF10 = (inst: string, rootAbs: string, pattern: string): boolean => {
							const low = inst.replace(/\\/g, "/").toLowerCase();
							const bn = low.split("/").pop() ?? "";
							if (PLUGIN_SENSITIVE_BASENAMES.has(bn)) return true;
							if ([...PLUGIN_SENSITIVE_BASENAMES].some((s) => globSegmentMatches(bn, s)))
								return true;
							if (
								isPluginSensitiveRelativePath(low) ||
								isPluginSensitiveRelativePath(low.split("/").slice(1).join("/"))
							)
								return true;
							try {
								if (
									resolvesUnderPluginRoot(inst, base, text) ||
									resolvesUnderPluginRoot(inst, PLUGIN_ROOT, text)
								)
									return true;
							} catch {
								/* keep probing */
							}
							try {
								if (resolvesToTrustedBinary(inst, base, text, true, true)) return true;
							} catch {
								/* keep probing */
							}
							const plLow = PLUGIN_ROOT.toLowerCase();
							if (low === plLow || low.startsWith(plLow + "/")) return true;
							if (
								(bn === "bun" || bn === "rtk") &&
								(TRUSTED_BIN_DIRS as readonly string[]).some((d) => low.startsWith(d + "/"))
							)
								return true;
							const rootLow = rootAbs.toLowerCase().replace(/\/+$/, "");
							const rootRel =
								rootLow === plLow ||
								plLow.startsWith(rootLow + "/") ||
								rootLow.startsWith(plLow + "/") ||
								rootLow === "/" ||
								(TRUSTED_BIN_DIRS as readonly string[]).some(
									(d) => d.startsWith(rootLow + "/") || rootLow.startsWith(d + "/"),
								);
							const patBn = pattern.toLowerCase().split("/").pop() ?? "";
							if (
								rootRel &&
								patBn.length > 0 &&
								[...PLUGIN_SENSITIVE_BASENAMES].some(
									(s) =>
										s === patBn ||
										globSegmentMatches(patBn, s) ||
										globSegmentMatches(pattern.toLowerCase(), s),
								)
							)
								return true;
							if (
								patBn.length > 0 &&
								PLUGIN_SENSITIVE_BASENAMES.has(patBn) &&
								inst.includes("{") === false
							)
								return true;
							return false;
						};
						for (let fi = 0; fi < allToksF10.length; fi++) {
							if (tokenBase((allToksF10[fi] ?? "").toLowerCase()) !== "find") continue;
							let ei = -1;
							for (
								let j = fi + 1;
								j < allToksF10.length &&
								!(
									allToksF10[j] === "&&" ||
									allToksF10[j] === "||" ||
									allToksF10[j] === "|" ||
									allToksF10[j] === ";"
								);
								j++
							) {
								const tl = (allToksF10[j] ?? "").toLowerCase();
								if (tl === "-exec" || tl === "-execdir") {
									ei = j;
									break;
								}
							}
							if (ei < 0) continue;
							let endEi = allToksF10.length;
							for (let j = ei + 1; j < allToksF10.length; j++) {
								const t = allToksF10[j] ?? "";
								if (
									t === "\\;" ||
									t === ";" ||
									t === "+" ||
									t === "&&" ||
									t === "||" ||
									t === "|"
								) {
									endEi = j;
									break;
								}
							}
							const execArgs = allToksF10.slice(ei + 1, endEi);
							const wiF = stripWrappers(execArgs);
							const writerF = tokenBase((execArgs[wiF] ?? "").toLowerCase());
							if (
								![
									"cp",
									"mv",
									"install",
									"ln",
									"tee",
									"dd",
									"rsync",
									"scp",
									"sed",
									"gsed",
									"patch",
									"sponge",
									"truncate",
									"shred",
									"xxd",
									"ffmpeg",
									"convert",
									"magick",
									"gpg",
									"uudecode",
									"pandoc",
									"zip",
									"ar",
								].includes(writerF)
							)
								continue;
							const rootsF: string[] = [];
							for (let j = fi + 1; j < ei && !(allToksF10[j] ?? "").startsWith("-"); j++)
								rootsF.push(allToksF10[j] ?? "");
							if (rootsF.length === 0) rootsF.push(".");
							const patsF: string[] = [];
							for (let j = fi + 1; j < ei; j++) {
								const tl = (allToksF10[j] ?? "").toLowerCase();
								if (
									[
										"-name",
										"-iname",
										"-path",
										"-ipath",
										"-regex",
										"-iregex",
										"-lname",
										"-ilname",
									].includes(tl)
								)
									patsF.push(allToksF10[j + 1] ?? "");
							}
							if (patsF.length === 0) patsF.push("");
							const opsF = execArgs.slice(wiF + 1).filter((t) => !(t ?? "").startsWith("-"));
							let destsF: string[] = [];
							if (writerF === "tee") destsF = [...opsF];
							else if (writerF === "dd")
								destsF = execArgs
									.filter((t) => (t ?? "").startsWith("of="))
									.map((t) => (t ?? "").slice(3));
							else if (["cp", "mv", "install", "ln", "rsync", "scp"].includes(writerF)) {
								const ti = execArgs.findIndex(
									(t) =>
										t === "-t" ||
										t === "--target-directory" ||
										(t ?? "").startsWith("--target-directory="),
								);
								if (ti >= 0) {
									const tv = (execArgs[ti] ?? "").includes("=")
										? (execArgs[ti] ?? "").slice((execArgs[ti] ?? "").indexOf("=") + 1)
										: (execArgs[ti + 1] ?? "");
									destsF = [tv];
								} else if (opsF.length > 0) destsF = [opsF[opsF.length - 1] ?? ""];
							} else if (writerF === "sed" || writerF === "gsed") {
								if (
									execArgs.some(
										(t) => (/^-/.test(t) && /i/.test((t ?? "").slice(0, 8))) || t === "--in-place",
									)
								)
									destsF = opsF.slice(1);
							} else if (opsF.length > 0) destsF = [opsF[opsF.length - 1] ?? ""];
							const hasPhF = (v: string): boolean => /\{\}|\{\/\}|\{\.\/\}/.test(v);
							const substF = (v: string, cand: string): string =>
								v.replace(/\{\/\}|\{\.\/\}|\{\}/g, cand);
							for (const rootF of rootsF) {
								const rootAbsF = resolve(
									base,
									expandShellValue(rootF.replace(/^['"]|['"]$/g, ""), base, undefined, varsF10),
								);
								for (const patF of patsF) {
									const patClean = patF.replace(/^['"]|['"]$/g, "");
									const candF =
										patClean.length === 0
											? rootAbsF
											: patClean.includes("/")
												? resolve(
														rootAbsF,
														expandShellValue(
															patClean.replace(/^\*+\//, ""),
															base,
															undefined,
															varsF10,
														),
													)
												: join(rootAbsF, expandShellValue(patClean, base, undefined, varsF10));
									const candsF = [candF];
									try {
										const queueF: { d: string; depth: number }[] = [{ d: rootAbsF, depth: 0 }];
										let visF = 0;
										while (queueF.length > 0 && visF < 400) {
											const curF = queueF.shift()!;
											visF++;
											let kidsF: string[] = [];
											try {
												kidsF = readdirSync(curF.d).map((n) => join(curF.d, n));
											} catch {
												continue;
											}
											for (const kF of kidsF) {
												const bnF = kF.split("/").pop() ?? "";
												const mF =
													patClean.length === 0 ||
													bnF === patClean ||
													globSegmentMatches(patClean.toLowerCase(), bnF) ||
													(patClean.includes("/") &&
														kF
															.toLowerCase()
															.endsWith("/" + patClean.replace(/^\*+\//, "").toLowerCase()));
												if (mF) candsF.push(kF);
												if (curF.depth < 6) {
													try {
														if (statSync(kF).isDirectory())
															queueF.push({ d: kF, depth: curF.depth + 1 });
													} catch {
														/* keep walking */
													}
												}
											}
										}
									} catch {
										/* lexical candidate still applies */
									}
									for (const destF of destsF) {
										for (const candOne of candsF) {
											let instF = "";
											if (hasPhF(destF)) instF = substF(destF, candOne);
											else if (
												["cp", "mv", "install", "ln"].includes(writerF) &&
												execArgs.some(
													(t) =>
														t === "-t" ||
														t === "--target-directory" ||
														(t ?? "").startsWith("--target-directory="),
												)
											)
												instF = destF.replace(/\/+$/, "") + "/" + (candOne.split("/").pop() ?? "");
											else continue;
											instF = expandShellValue(instF, base, undefined, varsF10);
											const instAbsF = isAbsolute(instF) ? instF : resolve(base, instF);
											if (sensF10(instAbsF, rootAbsF, patClean)) return true;
										}
									}
								}
							}
						}
					}
					for (const token of [...shellTokens(text), ...shellWordsQuoteAware(text)]) {
						if (hitsCdNarrowedSensitive(token, cdInfo, destCtx, destCtx)) return true;
						if (
							isPathLikeToken(token) &&
							cdInfo.bases.some((b) => resolvesUnderPluginRoot(token, b, text))
						)
							return true;
						if ((destCtx || destToksF9.has(token)) && /[*?[]/.test(token)) {
							const normTok9 = token
								.replace(/^['"]|['"]$/g, "")
								.replace(/\\/g, "/")
								.toLowerCase();
							if (
								PLUGIN_SENSITIVE_PATHS.some((sp) => normTok9.endsWith("/" + sp)) ||
								PLUGIN_SENSITIVE_BASENAMES.has((normTok9.split("/").pop() ?? "").toLowerCase()) ||
								[...PLUGIN_SENSITIVE_BASENAMES].some((b) =>
									globSegmentMatches(normTok9.split("/").pop() ?? "", b),
								)
							)
								return true;
						}
						if (
							(destCtx || destToksF9.has(token)) &&
							cdInfo.bases.some((b) => resolvesToTrustedBinary(token, b, text, true, true))
						)
							return true;
						// Bare sensitive filename (`cp /tmp/payload muse-pre-tool` in hooks/, `cp x plugin.json` in .muse-plugin/): no slash/extension, but resolving it against cwd lands in this tree and its basename names a shipped source/manifest file.
						const bareBase = token.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
						if (
							PLUGIN_SENSITIVE_BASENAMES.has(bareBase) &&
							cdInfo.bases.some((b) => resolvesUnderPluginRoot(token, b))
						)
							return true;
						// F-8: a write destination through an unresolved substitution/variable (D=$(cat /tmp/dir), for D in $(cat ...), $D unknown) with a sensitive suffix (bun/rtk, plugin basename/path) fails closed in a write context instead of passing on the literal $(...) form.
						if (
							(destCtx ||
								destToksF9.has(token) ||
								destToksF9.has(token.replace(/^['"]|['"]$/g, ""))) &&
							/\$\(|`|\$(?:[A-Za-z_]|\{)/.test(token)
						) {
							const expTok = expandShellValue(
								token,
								base,
								undefined,
								shellVarAssignments(text, base),
							);
							if (/\$\(|`|\$(?:[A-Za-z_]|\{)/.test(expTok)) {
								const lastT = (expTok.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
								const afterVar = ((): string => {
									const s = expTok.slice(expTok.search(/\$(?:[A-Za-z_]|\{|\()|`/));
									if (s.startsWith("$(")) {
										let dVar = 0;
										for (let kVar = 1; kVar < s.length; kVar++) {
											const cVar = s[kVar] ?? "";
											if (cVar === "(") dVar++;
											else if (cVar === ")") {
												dVar--;
												if (dVar === 0) return s.slice(kVar + 1);
											}
										}
										return s;
									}
									if (s.startsWith("`")) {
										const cVar = s.indexOf("`", 1);
										return cVar >= 0 ? s.slice(cVar + 1) : s;
									}
									return s.replace(/^\$\{?[A-Za-z_][A-Za-z0-9_]*(?:[^}]*\}|\([^)]*\))?/, "");
								})();
								const relCatMiss3957 = ((): boolean => {
									if (!/\)\//.test(expTok)) return false;
									const m3957 = /\$\(\s*(?:cat|head)\s+(?:-\S+\s+)*([^\s)]+)\)/.exec(expTok);
									if (!m3957) return false;
									const f3957 = (m3957[1] ?? "").replace(/^['"]|['"]$/g, "");
									return (
										f3957.length > 0 &&
										!f3957.startsWith("/") &&
										!f3957.startsWith("~") &&
										!f3957.includes("$") &&
										!existsSync(resolve(base, f3957))
									);
								})();
								if (
									!relCatMiss3957 &&
									(lastT === "bun" ||
										lastT === "rtk" ||
										PLUGIN_SENSITIVE_BASENAMES.has(lastT) ||
										isPluginSensitiveRelativePath(afterVar) ||
										isPluginSensitiveRelativePath(afterVar.split("/").slice(1).join("/")) ||
										destToksF9.has(token) ||
										destToksF9.has(token.replace(/^['"]|['"]$/g, "")))
								)
									return true;
							}
						}
					}
				}
				{
					const varsU = shellVarAssignments(text, base);
					const subVarsU = new Set<string>();
					for (const mSubU of text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\+?=(?:\$\(|`)/g))
						subVarsU.add(mSubU[1] ?? "");
					const unresU = (t: string): boolean =>
						hasUnresolvedShellExpansion(expandShellValue(t, base, undefined, varsU)) ||
						[...t.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => {
							const nU9 = m[1] ?? "";
							if (subVarsU.has(nU9)) return true;
							const vU9 = varsU.get(nU9);
							return vU9 !== undefined && (hasUnresolvedShellExpansion(vU9) || /[$`]/.test(vU9));
						});
					let segBaseU = base;
					let segUnresU = false;
					let prevSegU9 = "";
					const linksU9 = new Map<string, string>();
					const extractRootsU9: string[] = [];
					const throughLinksU9 = (p: string): string => {
						let cur9 = p;
						for (let g9 = 0; g9 < 8; g9++) {
							let hit9 = false;
							for (const [lk9, tg9] of linksU9) {
								if (cur9.toLowerCase() === lk9 || cur9.toLowerCase().startsWith(lk9 + "/")) {
									cur9 = tg9 + cur9.slice(lk9.length);
									hit9 = true;
									break;
								}
							}
							if (!hit9) break;
						}
						return cur9;
					};
					const cdInfoU = cdCandidateBases(text);
					const expBaseU = (t: string): string =>
						tokenBase(
							expandShellValue(t, segBaseU, undefined, varsU)
								.toLowerCase()
								.replace(/^["'`\\(]+/, ""),
						);
					const anyUnresU = shellWordsQuoteAware(text).some((t) => unresU(t));
					for (const segU of text.split(/&&|\|\||[;\n|]+/)) {
						const tkU = shellWordsQuoteAware(segU);
						const tkDU = shellWordsQuoteAware(segU.replace(/["'`]/g, " "));
						const tkAU = [...tkU, ...tkDU];
						const prevForThisU9 = prevSegU9;
						prevSegU9 = segU;
						let cmdIU = 0;
						while (
							cmdIU < tkU.length &&
							([
								"!",
								"{",
								"(",
								"do",
								"then",
								"else",
								"elif",
								"if",
								"while",
								"until",
								"time",
								"env",
								"command",
								"builtin",
								"nice",
								"nohup",
								"stdbuf",
								"flock",
								"sudo",
								"xargs",
								"bash",
								"sh",
								"zsh",
							].includes(expBaseU(tkU[cmdIU] ?? "")) ||
								/^[A-Za-z_][A-Za-z0-9_]*=/.test(tkU[cmdIU] ?? "") ||
								(tkU[cmdIU] ?? "").startsWith("-"))
						)
							cmdIU++;
						const cmdBaseU = expBaseU(tkU[cmdIU] ?? "");
						let cmdDIdU = 0;
						while (
							cmdDIdU < tkDU.length &&
							([
								"!",
								"{",
								"(",
								"do",
								"then",
								"else",
								"elif",
								"if",
								"while",
								"until",
								"time",
								"env",
								"command",
								"builtin",
								"nice",
								"nohup",
								"stdbuf",
								"flock",
								"sudo",
								"xargs",
								"bash",
								"sh",
								"zsh",
							].includes(expBaseU(tkDU[cmdDIdU] ?? "")) ||
								/^[A-Za-z_][A-Za-z0-9_]*=/.test(tkDU[cmdDIdU] ?? "") ||
								(tkDU[cmdDIdU] ?? "").startsWith("-"))
						)
							cmdDIdU++;
						const cmdBaseDU = expBaseU(tkDU[cmdDIdU] ?? "");
						if (
							cmdBaseU === "cd" ||
							cmdBaseU === "pushd" ||
							cmdBaseDU === "cd" ||
							cmdBaseDU === "pushd"
						) {
							const useDU = !(cmdBaseU === "cd" || cmdBaseU === "pushd");
							const srcToksU = useDU ? tkDU : tkU;
							const srcIdxU = useDU ? cmdDIdU : cmdIU;
							const tgtU = srcToksU.slice(srcIdxU + 1).filter((t) => !t.startsWith("-"))[0] ?? "";
							if (tgtU.length > 0) {
								const expU = expandShellValue(tgtU, segBaseU, undefined, varsU);
								if (hasUnresolvedShellExpansion(expU)) segUnresU = true;
								else if (tgtU.startsWith("/") || tgtU.startsWith("~")) {
									segBaseU = throughLinksU9(resolve(segBaseU, expU));
									segUnresU = false;
								} else if (segUnresU) {
									/* relative cd under unresolved cd stays unresolved */
								} else segBaseU = throughLinksU9(resolve(segBaseU, expU));
							} else segUnresU = true;
							continue;
						}
						{
							const lnIU9 = tkAU.findIndex((t) => expBaseU(t) === "ln");
							if (
								lnIU9 >= 0 &&
								tkAU.slice(lnIU9 + 1).some((t) => t === "-s" || /^-[A-Za-z]*s[A-Za-z]*$/.test(t))
							) {
								const opsLn9 = tkAU.slice(lnIU9 + 1).filter((t) => !t.startsWith("-"));
								if (opsLn9.length >= 2) {
									const tgtLn9 = expandShellValue(opsLn9[0] ?? "", segBaseU, undefined, varsU);
									const linkLn9 = expandShellValue(
										opsLn9[opsLn9.length - 1] ?? "",
										segBaseU,
										undefined,
										varsU,
									);
									linksU9.set(resolve(segBaseU, linkLn9).toLowerCase(), resolve(segBaseU, tgtLn9));
								}
							}
						}
						const rmIU = tkAU.findIndex((t) => expBaseU(t) === "rm");
						if (
							rmIU >= 0 &&
							(tkAU.slice(rmIU + 1).some((t) => !t.startsWith("-") && unresU(t)) ||
								(anyUnresU && /\bxargs\b/.test(segU)))
						)
							return true;
						const giU = tkAU.findIndex((t) => expBaseU(t) === "git");
						if (giU >= 0) {
							const ciU = tkAU.slice(giU + 1).findIndex((t) => expBaseU(t) === "clone");
							if (ciU >= 0) {
								const opsU = tkAU.slice(giU + 1 + ciU + 1).filter((t) => !t.startsWith("-"));
								if (opsU.length >= 2 && opsU.slice(1).some(unresU)) return true;
							}
						}
						const pwIU = tkAU.findIndex((t) =>
							[
								"xxd",
								"ffmpeg",
								"convert",
								"magick",
								"vim",
								"vi",
								"nvim",
								"ex",
								"ed",
								"truncate",
								"shred",
								"gpg",
								"uudecode",
								"pandoc",
								"zip",
								"ar",
							].includes(expBaseU(t)),
						);
						if (pwIU >= 0) {
							const opsPW = tkAU.slice(pwIU + 1).filter((t) => !t.startsWith("-"));
							const cmdPW9 = expBaseU(tkAU[pwIU] ?? "");
							const lastPW = opsPW[opsPW.length - 1];
							if (cmdPW9 !== "zip" && cmdPW9 !== "ar" && lastPW !== undefined && unresU(lastPW))
								return true;
							if (
								(cmdPW9 === "zip" || cmdPW9 === "ar") &&
								opsPW[0] !== undefined &&
								unresU(opsPW[0])
							)
								return true;
						}
						const xiU9 = tkAU.findIndex((t) => expBaseU(t) === "xargs");
						if (xiU9 >= 0) {
							const afterU9 = tkAU.slice(xiU9 + 1);
							const writersU9 = [
								"cp",
								"mv",
								"install",
								"ln",
								"tee",
								"dd",
								"rsync",
								"scp",
								"sed",
								"gsed",
								"awk",
								"gawk",
								"nawk",
								"mawk",
								"chmod",
								"chown",
								"sponge",
								"patch",
								"ed",
								"vim",
								"vi",
								"nvim",
								"ex",
								"tar",
								"bsdtar",
								"gtar",
								"star",
								"unzip",
								"7z",
								"jar",
								"cpio",
								"pax",
								"openssl",
								"sqlite3",
								"sort",
								"cc",
								"gcc",
								"g++",
								"clang",
								"clang++",
								"c++",
								"ld",
								"as",
								"rustc",
								"tcc",
								"go",
								"ffmpeg",
								"convert",
								"magick",
								"xxd",
								"truncate",
								"shred",
								"zip",
								"ar",
								"wget",
								"curl",
								"rm",
							];
							if (afterU9.some((t) => writersU9.includes(expBaseU(t)))) {
								const prodToksU9 = [
									...shellWordsQuoteAware(prevForThisU9),
									...shellWordsQuoteAware(tkAU.slice(0, xiU9).join(" ")),
								];
								if (
									prodToksU9.some((t) =>
										["dd", "curl", "wget"].includes(tokenBase(t.toLowerCase())),
									)
								)
									return true;
								const sensProdU9 = prodToksU9.some((t) => {
									const tt9 = t.replace(/^['"]|['"]$/g, "");
									if (tt9.length === 0 || tt9.startsWith("-")) return false;
									if (unresU(tt9)) return true;
									if (
										isPluginSensitiveRelativePath(tt9) ||
										PLUGIN_SENSITIVE_BASENAMES.has(basename(tt9.toLowerCase())) ||
										basename(tt9.toLowerCase()) === "bun" ||
										basename(tt9.toLowerCase()) === "rtk"
									)
										return true;
									return (
										resolvesUnderPluginRoot(tt9, base, text) ||
										resolvesToTrustedBinary(tt9, base, text, true, true) ||
										cdInfoU.bases.some((b9) => resolvesUnderPluginRoot(tt9, b9, text))
									);
								});
								if (sensProdU9) return true;
								const catIdxU9 = prodToksU9.findIndex((t) =>
									["cat", "head", "tail"].includes(tokenBase(t.toLowerCase())),
								);
								if (catIdxU9 >= 0) {
									const catFileU9 =
										prodToksU9.slice(catIdxU9 + 1).find((t) => !t.startsWith("-")) ?? "";
									if (catFileU9.length > 0) {
										let bodyU9: string | null = null;
										try {
											bodyU9 = readBoundedRegularFile(
												resolve(base, expandShellValue(catFileU9, base, undefined, varsU)),
												4096,
											);
										} catch {
											return true;
										}
										if (
											bodyU9 !== null &&
											bodyU9.split(/[\s;|&]+/).some((v9) => {
												const vv9 = v9.replace(/^['"]|['"]$/g, "");
												return (
													vv9.length > 0 &&
													(resolvesUnderPluginRoot(vv9, base, text) ||
														resolvesToTrustedBinary(vv9, base, text, true, true) ||
														basename(vv9.toLowerCase()) === "bun" ||
														basename(vv9.toLowerCase()) === "rtk" ||
														PLUGIN_SENSITIVE_BASENAMES.has(basename(vv9.toLowerCase())))
												);
											})
										)
											return true;
									}
								}
							}
						}
						if (extractRootsU9.length > 0) {
							const wIU9 = tkAU.findIndex((t) =>
								[
									"cp",
									"mv",
									"install",
									"ln",
									"tee",
									"dd",
									"rsync",
									"scp",
									"sed",
									"gsed",
									"awk",
									"gawk",
									"nawk",
									"mawk",
									"chmod",
									"chown",
									"sponge",
									"patch",
									"ed",
									"vim",
									"vi",
									"nvim",
									"ex",
									"openssl",
									"sqlite3",
									"sort",
									"cc",
									"gcc",
									"g++",
									"clang",
									"clang++",
									"c++",
									"ld",
									"as",
									"rustc",
									"tcc",
									"go",
									"ffmpeg",
									"convert",
									"magick",
									"xxd",
									"truncate",
									"shred",
									"zip",
									"ar",
									"wget",
									"curl",
									"rm",
								].includes(expBaseU(t)),
							);
							if (wIU9 >= 0) {
								for (const tokU9 of tkAU.slice(wIU9 + 1)) {
									if (tokU9.startsWith("-")) continue;
									const absU9 = throughLinksU9(
										resolve(segBaseU, expandShellValue(tokU9, segBaseU, undefined, varsU)),
									);
									for (const erU9 of extractRootsU9) {
										if (
											erU9.length > 0 &&
											(absU9.toLowerCase() === erU9.toLowerCase() ||
												absU9.toLowerCase().startsWith(erU9.toLowerCase() + "/"))
										) {
											const relU9 = absU9.slice(erU9.length).replace(/^\//, "");
											if (
												resolvesUnderPluginRoot(absU9, base, text) ||
												resolvesToTrustedBinary(absU9, base, text, true, true) ||
												isPluginSensitiveRelativePath(relU9) ||
												PLUGIN_SENSITIVE_BASENAMES.has(basename(absU9.toLowerCase())) ||
												basename(absU9.toLowerCase()) === "bun" ||
												basename(absU9.toLowerCase()) === "rtk"
											)
												return true;
										}
									}
								}
							}
						}
						const exIU = tkAU.findIndex((t) =>
							["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
								expBaseU(t),
							),
						);
						if (exIU < 0) continue;
						const exBU = expBaseU(tkAU[exIU] ?? "");
						const lowU = tkAU.slice(exIU + 1).map((t) => (t ?? "").toLowerCase());
						const isListU =
							exBU === "7z"
								? lowU[0] === "l"
								: exBU === "unzip"
									? lowU.some((t) => t === "-l" || t === "-t" || t === "--list")
									: exBU === "jar"
										? lowU.some((t) => /^-[a-z]*t/.test(t))
										: exBU === "cpio" || exBU === "pax"
											? lowU.some((t) => t === "-t" || t === "--list")
											: (lowU.some((t) => /^-[a-z]*t[a-z]*$/.test(t) && !/^-[a-z]*x/.test(t)) &&
													!lowU.some((t) => /^-[a-z]*x/.test(t))) ||
												lowU[0] === "tf" ||
												lowU.some((t) => t === "--list");
						if (isListU) continue;
						let rootU = "";
						for (let jU = exIU + 1; jU < tkAU.length; jU++) {
							const rtU = tkAU[jU] ?? "";
							const rmUX = /^(?:-C|--directory|--xdir|--target-directory|-d)(?:=(.*))?$/.exec(rtU);
							if (rmUX) {
								rootU = rmUX[1] ?? tkAU[jU + 1] ?? "";
								break;
							}
							if (/^-C.+$/.test(rtU) && !rtU.startsWith("--")) {
								rootU = rtU.slice(2).replace(/^=/, "");
								break;
							}
							if (/^-d.+$/.test(rtU) && !rtU.startsWith("--")) {
								rootU = rtU.slice(2).replace(/^=/, "");
								break;
							}
							if (exBU === "7z" && /^-o.+$/.test(rtU) && !rtU.startsWith("--")) {
								rootU = rtU.slice(2).replace(/^=/, "");
								break;
							}
							if (exBU === "7z" && rtU === "-o") {
								rootU = tkAU[jU + 1] ?? "";
								break;
							}
						}
						if (
							segUnresU &&
							(rootU.length === 0 || (!rootU.startsWith("/") && !rootU.startsWith("~")))
						)
							return true;
						if (
							rootU.length > 0 &&
							hasUnresolvedShellExpansion(expandShellValue(rootU, segBaseU, undefined, varsU))
						)
							return true;
						const candU = (
							rootU.length > 0
								? [resolve(segBaseU, expandShellValue(rootU, segBaseU, undefined, varsU))]
								: [segBaseU, ...cdInfoU.bases, base]
						).map((c) => throughLinksU9(c));
						if (candU.some((c9) => /[$`]/.test(c9))) return true;
						if (candU[0]) extractRootsU9.push(candU[0]);
						const rootFoldU = canonicalInstallPath(PLUGIN_ROOT).toLowerCase().replace(/\/+$/, "");
						const lexRootU = PLUGIN_ROOT.toLowerCase().replace(/\/+$/, "");
						if (
							candU.some((c) => {
								const cf = canonicalInstallPath(c).toLowerCase().replace(/\/+$/, "");
								const cl = c.toLowerCase().replace(/\/+$/, "");
								return (
									cf === rootFoldU ||
									cf.startsWith(rootFoldU + "/") ||
									cl === lexRootU ||
									cl.startsWith(lexRootU + "/") ||
									isProtectedInstallPrefixPath(c) ||
									(isProtectedBinDir(dirname(c).toLowerCase()) &&
										(basename(c.toLowerCase()) === "bun" || basename(c.toLowerCase()) === "rtk"))
								);
							})
						)
							return true;
					}
				}
				{
					const varsSup = shellVarAssignments(text, base);
					const subVarsSup = new Set<string>();
					for (const mSup of text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\+?=(?:\$\(|`)/g))
						subVarsSup.add(mSup[1] ?? "");
					const unresSup = (t: string): boolean =>
						hasUnresolvedShellExpansion(expandShellValue(t, base, undefined, varsSup)) ||
						[...t.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => {
							const nSup = m[1] ?? "";
							if (subVarsSup.has(nSup)) return true;
							const vSup = varsSup.get(nSup);
							return vSup !== undefined && (hasUnresolvedShellExpansion(vSup) || /[$`]/.test(vSup));
						});
					const cmdSup = (t: string): string => {
						const bSup = tokenBase(
							expandShellValue(t, base, undefined, varsSup)
								.toLowerCase()
								.replace(/^["'`\\(]+/, ""),
						);
						if (!/[$`]/.test(t) && bSup.length > 0) return bSup;
						const mSup2 = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(t);
						if (!mSup2) return bSup;
						const rawSup = varsSup.get(mSup2[1] ?? "") ?? "";
						const cleanedSup = rawSup
							.replace(/[$()`]/g, " ")
							.replace(/'[^']*'/g, " ")
							.replace(/"[^"]*"/g, " ")
							.replace(/\b(?:echo|printf)\b/g, " ")
							.replace(/(^|\s)-\S+/g, " ");
						const wSup = /([A-Za-z][A-Za-z0-9_.-]*)/.exec(cleanedSup);
						return wSup ? tokenBase((wSup[1] ?? "").toLowerCase()) : bSup;
					};
					const segsSup = text.split(/&&|\|\||[;\n|]+/);
					const writersSup = [
						"cp",
						"mv",
						"install",
						"ln",
						"tee",
						"dd",
						"rsync",
						"scp",
						"sed",
						"gsed",
						"awk",
						"gawk",
						"nawk",
						"mawk",
						"chmod",
						"chown",
						"sponge",
						"patch",
						"ed",
						"vim",
						"vi",
						"nvim",
						"ex",
						"openssl",
						"sqlite3",
						"sort",
						"cc",
						"gcc",
						"g++",
						"clang",
						"clang++",
						"c++",
						"ld",
						"as",
						"rustc",
						"tcc",
						"go",
						"ffmpeg",
						"convert",
						"magick",
						"xxd",
						"truncate",
						"shred",
						"zip",
						"ar",
						"wget",
						"curl",
						"rm",
					];
					const cdBasesSup = cdCandidateBases(text).bases;
					for (let siSup = 0; siSup < segsSup.length; siSup++) {
						const segSup = segsSup[siSup] ?? "";
						const tkSup = shellWordsQuoteAware(segSup);
						const tkSupD = shellWordsQuoteAware(segSup.replace(/["'`]/g, " "));
						const allSup = [...tkSup, ...tkSupD];
						if (allSup.length === 0) continue;
						const edSup = allSup.findIndex((t) =>
							["vim", "vi", "nvim", "ex", "ed"].includes(cmdSup(t)),
						);
						if (edSup >= 0) {
							const skipSup = new Set([
								"-c",
								"-u",
								"-U",
								"-S",
								"-r",
								"-t",
								"-g",
								"-i",
								"-n",
								"--cmd",
							]);
							for (let jSup = edSup + 1; jSup < allSup.length; jSup++) {
								const tSup = allSup[jSup] ?? "";
								if (tSup.startsWith("+")) continue;
								if (skipSup.has(tSup)) {
									jSup++;
									continue;
								}
								if (tSup.startsWith("--")) continue;
								if (tSup.startsWith("-")) continue;
								if (unresSup(tSup)) return true;
							}
						}
						let ciSup = 0;
						while (
							ciSup < allSup.length &&
							(/^[A-Za-z_][A-Za-z0-9_]*=/.test(allSup[ciSup] ?? "") ||
								[
									"!",
									"env",
									"command",
									"builtin",
									"nice",
									"nohup",
									"sudo",
									"xargs",
									"flock",
									"stdbuf",
									"time",
								].includes(cmdSup(allSup[ciSup] ?? "")) ||
								(allSup[ciSup] ?? "").startsWith("-"))
						)
							ciSup++;
						const cmdTokSup = allSup[ciSup] ?? "";
						const cmdBaseSup = cmdSup(cmdTokSup);
						if (
							cmdBaseSup === "rm" &&
							allSup.slice(ciSup + 1).some((t) => !t.startsWith("-") && unresSup(t))
						)
							return true;
						if (
							unresSup(cmdTokSup) &&
							allSup.slice(ciSup + 1).some((t) => /^-[A-Za-z]*[rf]/.test(t)) &&
							allSup.slice(ciSup + 1).some((t) => !t.startsWith("-") && unresSup(t))
						)
							return true;
						const cloneSup = allSup.findIndex((t) => cmdSup(t) === "clone");
						if (cloneSup > ciSup && cloneSup >= 0) {
							const gitOkSup =
								allSup.slice(ciSup, cloneSup).some((t) => cmdSup(t) === "git") ||
								unresSup(cmdTokSup);
							if (gitOkSup) {
								const opsSup = allSup.slice(cloneSup + 1).filter((t) => !t.startsWith("-"));
								if (opsSup.length >= 2 && opsSup.slice(1).some(unresSup)) return true;
								if (
									opsSup.length === 1 &&
									unresSup(opsSup[0] ?? "") &&
									(unresSup(cmdTokSup) || segSup.includes(" -- "))
								)
									return true;
								if (opsSup.length >= 2 && unresSup(cmdTokSup) && opsSup.some(unresSup)) return true;
							}
						}
						const xiSup = allSup.findIndex((t) => cmdSup(t) === "xargs");
						if (xiSup >= 0 && allSup.slice(xiSup + 1).some((t) => writersSup.includes(cmdSup(t)))) {
							const prodSup = siSup > 0 ? shellWordsQuoteAware(segsSup[siSup - 1] ?? "") : [];
							if (
								prodSup.some(
									(t) =>
										!t.startsWith("-") &&
										!/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) &&
										unresSup(t.replace(/^['"]|['"]$/g, "")),
								)
							)
								return true;
							const prodFirstSup =
								prodSup.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !t.startsWith("-")) ??
								"";
							const prodCmdSup = tokenBase(prodFirstSup.toLowerCase());
							if (prodSup.some((t) => ["dd", "curl", "wget"].includes(tokenBase(t.toLowerCase()))))
								return true;
							if (
								["cat", "head", "tail", "awk", "gawk", "nawk", "mawk", "grep", "sed"].includes(
									prodCmdSup,
								)
							) {
								const nonFlagSup = prodSup.filter((t) => !t.startsWith("-"));
								const fSup = prodCmdSup.includes("awk")
									? (nonFlagSup[nonFlagSup.length - 1] ?? "")
									: (nonFlagSup[1] ?? "");
								if (fSup.length > 0 && unresSup(fSup)) return true;
								if (fSup.length > 0 && !unresSup(fSup)) {
									let bodySup: string | null = null;
									try {
										bodySup = readBoundedRegularFile(
											resolve(base, expandShellValue(fSup, base, undefined, varsSup)),
											4096,
										);
									} catch {
										return true;
									}
									if (
										bodySup !== null &&
										bodySup.split(/[\s;|&]+/).some((v) => {
											const vv = v.replace(/^['"]|['"]$/g, "");
											return (
												vv.length > 0 &&
												(resolvesUnderPluginRoot(vv, base, text) ||
													resolvesToTrustedBinary(vv, base, text, true, true) ||
													basename(vv.toLowerCase()) === "bun" ||
													basename(vv.toLowerCase()) === "rtk" ||
													PLUGIN_SENSITIVE_BASENAMES.has(basename(vv.toLowerCase())))
											);
										})
									)
										return true;
								}
							}
							const ltSup = allSup.indexOf("<");
							if (ltSup >= 0) {
								const rfSup = allSup[ltSup + 1] ?? "";
								if (rfSup.length > 0 && unresSup(rfSup)) return true;
								if (rfSup.length > 0 && !unresSup(rfSup)) {
									let bodySup2: string | null = null;
									try {
										bodySup2 = readBoundedRegularFile(
											resolve(base, expandShellValue(rfSup, base, undefined, varsSup)),
											4096,
										);
									} catch {
										return true;
									}
									if (
										bodySup2 !== null &&
										bodySup2.split(/[\s;|&]+/).some((v) => {
											const vv = v.replace(/^['"]|['"]$/g, "");
											return (
												vv.length > 0 &&
												(resolvesUnderPluginRoot(vv, base, text) ||
													resolvesToTrustedBinary(vv, base, text, true, true) ||
													PLUGIN_SENSITIVE_BASENAMES.has(basename(vv.toLowerCase())))
											);
										})
									)
										return true;
								}
							}
						}
						const exSup = allSup.findIndex((t) =>
							["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
								cmdSup(t),
							),
						);
						if (exSup >= 0) {
							let rootSup = "";
							for (let jSup = exSup + 1; jSup < allSup.length; jSup++) {
								const rtSup = allSup[jSup] ?? "";
								const rmSup = /^(?:-C|--directory|--xdir|--target-directory|-d)(?:=(.*))?$/.exec(
									rtSup,
								);
								if (rmSup) {
									rootSup = rmSup[1] ?? allSup[jSup + 1] ?? "";
									break;
								}
								if (/^-C.+$/.test(rtSup) && !rtSup.startsWith("--")) {
									rootSup = rtSup.slice(2).replace(/^=/, "");
									break;
								}
								if (/^-d.+$/.test(rtSup) && !rtSup.startsWith("--")) {
									rootSup = rtSup.slice(2).replace(/^=/, "");
									break;
								}
								if (
									cmdSup(allSup[exSup] ?? "") === "7z" &&
									/^-o.+$/.test(rtSup) &&
									!rtSup.startsWith("--")
								) {
									rootSup = rtSup.slice(2).replace(/^=/, "");
									break;
								}
								if (cmdSup(allSup[exSup] ?? "") === "7z" && rtSup === "-o") {
									rootSup = allSup[jSup + 1] ?? "";
									break;
								}
							}
							if (rootSup.length > 0 && !unresSup(rootSup)) {
								const expRootSup = expandShellValue(rootSup, base, undefined, varsSup);
								for (const bSup of [...cdBasesSup, base]) {
									const candSup = canonicalInstallPath(resolve(bSup, expRootSup));
									if (
										resolvesUnderPluginRoot(candSup, base, text) ||
										resolvesToTrustedBinary(candSup, base, text, true, true)
									)
										return true;
								}
							}
						}
						const wiSup = allSup.findIndex((t) => writersSup.includes(cmdSup(t)));
						if (wiSup >= 0) {
							for (const tSup of allSup.slice(wiSup + 1)) {
								if (tSup.startsWith("-") || tSup.startsWith("+")) continue;
								const expSup2 = expandShellValue(tSup, base, undefined, varsSup);
								if (/[$`]/.test(expSup2)) continue;
								for (const bSup of [...cdBasesSup, base]) {
									const lexSup = resolve(bSup, expSup2);
									const canSup = canonicalInstallPath(lexSup);
									if (
										canSup.toLowerCase() !== lexSup.toLowerCase() &&
										(resolvesUnderPluginRoot(canSup, base, text) ||
											resolvesToTrustedBinary(canSup, base, text, true, true))
									)
										return true;
								}
							}
						}
					}
				}
				for (const frag of substitutionFragments(text)) {
					if (
						resolvesUnderPluginRoot(frag, base, text) ||
						resolvesToTrustedBinary(frag, base, text)
					)
						return true;
				}
				{
					const destCtxI =
						/(?:\bffmpeg\b|\bconvert\b|\bmagick\b|\bxxd\b|\bgpg\b|\buudecode\b|\bpandoc\b|\bex\b|\bvim\b|\bvi\b|\bnvim\b|\bgo\s+(?:build|install)\b|--output(?:=|\s)|\bof=|(?:^|[\s;|&/])dd\b|\b(?:sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc)\b[^;|&\n]*?\s-[A-Za-z]*o|\bcp\b|\bmv\b|\binstall\b|\btee\b|\bdd\b|\bln\b|\b(?:tar|bsdtar|gtar|star|cpio|pax)\b|\bunzip\b|\b7z\b|\bjar\b|\brsync\b|\bscp\b|\bchmod\b|\bchown\b|\bwget\b|\bcurl\b|\bsed\b[^;|&\n]*?(?:\s-[A-Za-z]*i\b|--in-place\b)|\b(?:awk|gawk|nawk|mawk)\b[^;|&\n]*?(?:\s-i\s*inplace\b|--in-?place\b)|\b(?:sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc)\b[^;|&\n]*?\s-[A-Za-z]*o(?:\s|=|[^A-Za-z]|$)|\bopenssl\b[^;|&\n]*?\s-(?:out|keyout)(?:\s|=|[^A-Za-z]|$)|\bsqlite3\b[^;|&\n]*?\.(?:output|once)\b|\bwritefile\s*\(|\bgo\s+(?:build|install)\b[^;|&\n]*?\s-[A-Za-z]*o(?:\s|=|[^A-Za-z]|$)|\bsponge\b|\bpatch\b|\bed\b|\bzip\b|\bar\b|\brm\b|\bgit\b[^;|&\n]*?\bclone\b|>>?|\bopen\s*\()/i.test(
							text,
						);
					if (destCtxI) {
						for (const segI of text.split(/&&|\|\||[;\n|]+/)) {
							for (const fragI of substitutionFragments(segI)) {
								const atI = segI.indexOf(fragI);
								if (atI < 0) continue;
								const beforeI = segI.slice(0, atI);
								const afterI = segI.slice(atI + fragI.length);
								const isExtractDestI =
									/\b(?:tar|bsdtar|gtar|star|unzip|7z|jar|cpio|pax)\b/.test(beforeI) &&
									/(?:-C|--directory|--xdir|-d)=?\s*$/.test(beforeI);
								const destFirstWriterI = /(?:^|[\s;|&])(?:tee|vim|vi|nvim|ex|ed)\b/.test(beforeI);
								const outFlagImmediateI =
									/(?:\s-[A-Za-z]*o|\s-(?:out|keyout)|\.output|--output)(?:=|\s+)$/.test(beforeI);
								const isDestEndI =
									/(?:^|[\s;|&])(?:ffmpeg|gpg|convert|magick|xxd|uudecode|pandoc|ex|vim|vi|nvim|truncate|shred|zip|ar|cp|mv|install|ln|tee|dd|rsync|scp|wget|curl|sed|awk|gawk|nawk|mawk|chmod|chown|sponge|patch|ed|sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc|openssl|sqlite3|go|rm)\b/.test(
										beforeI,
									) &&
									(afterI.trim() === "" || destFirstWriterI);
								const isRmDestI = /(?:^|[\s;|&])rm\b/.test(beforeI);
								const isGitCloneDestI =
									/(?:^|[\s;|&])git\b[^;|&\n]*?\bclone\b/.test(beforeI) && afterI.trim() === "";
								const isOutputDestI =
									/\b(?:ffmpeg|gpg|convert|magick|xxd|uudecode|pandoc|sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc|go|openssl|sqlite3)\b/.test(
										beforeI,
									) &&
									/(?:\s-[A-Za-z]*o|\s-(?:out|keyout)|\.output|--output)(?:=|\s|$)/.test(beforeI) &&
									(afterI.trim() === "" || outFlagImmediateI);
								const isRedirectDestI = />>?\s*$/.test(beforeI);
								const suffixI = ((): string => {
									const btI = fragI.indexOf("`");
									const openI = fragI.indexOf("(");
									if (btI >= 0 && (openI < 0 || btI < openI)) {
										const cI = fragI.indexOf("`", btI + 1);
										return cI >= 0 ? fragI.slice(cI + 1) : "";
									}
									if (openI < 0) return "";
									let dI = 0;
									for (let kI = openI; kI < fragI.length; kI++) {
										const cI = fragI[kI] ?? "";
										if (cI === "(") dI++;
										else if (cI === ")") {
											dI--;
											if (dI === 0) return fragI.slice(kI + 1);
										}
									}
									return "";
								})();
								const sufLastI = (suffixI.split("/").pop() ?? "").toLowerCase();
								const isSensitiveSuffixI =
									suffixI.length > 0 &&
									(isPluginSensitiveRelativePath(suffixI) ||
										isPluginSensitiveRelativePath(suffixI.split("/").slice(1).join("/")) ||
										sufLastI === "bun" ||
										sufLastI === "rtk" ||
										PLUGIN_SENSITIVE_BASENAMES.has(sufLastI));
								const beforeWriterI =
									/\b(?:ffmpeg|convert|magick|xxd|gpg|uudecode|pandoc|zip|ar|tee|vim|vi|nvim|ex|ed|openssl|cp|mv|install|ln|dd|rsync|scp|wget|curl|sed|gsed|awk|gawk|nawk|mawk|chmod|chown|sponge|patch|truncate|shred|sqlite3|go|sort|cc|gcc|g\+\+|clang|clang\+\+|c\+\+|ld|as|rustc|tcc|rm)\b|\bgit\b[^;|&\n]*?\bclone\b|--output(?:=|\s)|\bof=|\.output\b|>>?\s*$/.test(
										beforeI,
									) || /(?:\s-[A-Za-z]*o|\s-(?:out|keyout))(?:=|\s|$)/.test(beforeI);
								const beforeToksI = shellWordsQuoteAware(beforeI);
								const wIdxI = beforeToksI.findIndex((tI) =>
									["zip", "ar"].includes(tokenBase((tI ?? "").toLowerCase())),
								);
								const isFirstDestI =
									wIdxI >= 0 &&
									beforeToksI.slice(wIdxI + 1).filter((tI) => !(tI ?? "").startsWith("-")).length <=
										(tokenBase((beforeToksI[wIdxI] ?? "").toLowerCase()) === "ar" ? 1 : 0);
								if (
									(isExtractDestI ||
										isDestEndI ||
										isRmDestI ||
										isGitCloneDestI ||
										isOutputDestI ||
										isRedirectDestI ||
										isFirstDestI ||
										(isSensitiveSuffixI && beforeWriterI)) &&
									hasUnresolvedShellExpansion(
										expandShellValue(fragI, base, undefined, shellVarAssignments(text, base)),
									)
								)
									return true;
							}
						}
					}
				}
				// Encoded destinations: `cp /tmp/evilbun $(echo <base64-of-trusted-bun>|base64 -d)` has no literal trusted/plugin token. Decode base64/hex runs in the command text and check resolved forms.
				for (const dec of derivedDecodedForms(text)) {
					const decAny = /\b(?:cp|mv|install|tee|ln|dd|rsync)\b|>>?|--output|\bof=/.test(text);
					if (
						resolvesUnderPluginRoot(dec, base) ||
						resolvesToTrustedBinary(dec, base, undefined, true, decAny)
					)
						return true;
					for (const dt of shellTokens(dec)) {
						if (
							isPathLikeToken(dt) &&
							(resolvesUnderPluginRoot(dt, base) ||
								resolvesToTrustedBinary(dt, base, undefined, true, decAny))
						)
							return true;
					}
				}
				// F-10/F-11/F-12: positional archive writers (zip/ar put the target FIRST), sed `w file` (destination inside the quoted script, not a -i operand), and xargs -a arg-file indirection (destination only in the named file, substituted for {}) must be destination-checked like cp/-o writers, or they overwrite bun/rtk/plugin source in place preserving ownership/mode.
				{
					const toksW = [...shellTokens(text), ...shellWordsQuoteAware(text)];
					const hitW = (v: string): boolean =>
						isPathLikeToken(v) &&
						(resolvesUnderPluginRoot(v, base, text) ||
							resolvesToTrustedBinary(v, base, text, true, true));
					if (/\b(?:zip|ar)\b/i.test(text) && toksW.some(hitW)) return true;
					for (const mw of text.matchAll(
						/\b(?:sed|gsed)\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
					)) {
						const dv = mw[2] ?? mw[3] ?? mw[4] ?? "";
						if (
							dv.length > 0 &&
							(hitW(dv) ||
								hitW(expandShellValue(dv, base, undefined, shellVarAssignments(text, base))))
						)
							return true;
					}
					for (const mw of text.matchAll(
						/\b(?:sed|gsed)\b[^;|&\n]*?\bw\s+(\$(?:\{[A-Za-z_][A-Za-z0-9_]*(?:[^}]*)\}|[A-Za-z_][A-Za-z0-9_]*|\([^)]*\)|'[^']*')|`[^`]*`|[^\s'";|&]*[$`][^\s'";|&]*)/g,
					)) {
						const dv = mw[1] ?? "";
						const ex = expandShellValue(dv, base, undefined, shellVarAssignments(text, base));
						if (hitW(ex) || /[$`]/.test(ex) || /\$'/.test(dv)) {
							if (hitW(ex)) return true;
							if (/[$`]/.test(ex)) return true;
							if (
								/\$'/.test(dv) &&
								!hitW(
									expandShellValue(
										dv.replace(/^\$'/, "'").replace(/'$/, "'"),
										base,
										undefined,
										shellVarAssignments(text, base),
									),
								)
							)
								return true;
						}
					}
					for (const segS of text.split(/&&|\|\||[;\n|]+/)) {
						const tkS = shellWordsQuoteAware(segS);
						const siS = tkS.findIndex(
							(t) =>
								tokenBase((t ?? "").toLowerCase()) === "sed" ||
								tokenBase((t ?? "").toLowerCase()) === "gsed",
						);
						if (siS < 0) continue;
						for (let jS = siS + 1; jS < tkS.length; jS++) {
							if ((tkS[jS] ?? "") === "-f" && tkS[jS + 1]) {
								try {
									const bodyS = readBoundedRegularFile(
										isAbsolute(tkS[jS + 1] ?? "")
											? (tkS[jS + 1] ?? "")
											: resolve(
													base,
													expandShellValue(
														tkS[jS + 1] ?? "",
														base,
														undefined,
														shellVarAssignments(text, base),
													),
												),
										65536,
									);
									if (bodyS)
										for (const mw of bodyS.matchAll(/\bw\s+(\S+)/g)) {
											const dv = mw[1] ?? "";
											const ex = expandShellValue(
												dv,
												base,
												undefined,
												shellVarAssignments(text, base),
											);
											if (hitW(dv) || hitW(ex) || /[$`]/.test(ex)) return true;
										}
								} catch {
									return true;
								}
							}
						}
					}
					for (const segW of text.split(/&&|\|\||[;\n|]+/)) {
						const tkW = shellWordsQuoteAware(segW);
						const xiW = tkW.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "xargs");
						if (xiW < 0) continue;
						let afW = "";
						for (let jW = xiW + 1; jW < tkW.length; jW++) {
							const tw = tkW[jW] ?? "";
							if (tw === "-a" || tw === "--arg-file") {
								afW = tkW[jW + 1] ?? "";
								break;
							}
							if (tw.startsWith("--arg-file=")) {
								afW = tw.slice("--arg-file=".length);
								break;
							}
							if (/^-a.+$/.test(tw) && !tw.startsWith("--")) {
								afW = tw.slice(2).replace(/^=/, "");
								break;
							}
							if (!tw.startsWith("-")) break;
						}
						if (afW.length === 0) continue;
						const afExpW = expandShellValue(afW, base, undefined, shellVarAssignments(text, base));
						const ltPreW = tkW.slice(xiW + 1);
						const writerPreW = ltPreW.some(
							(t) =>
								[
									"cp",
									"mv",
									"install",
									"tee",
									"dd",
									"ln",
									"gcc",
									"g++",
									"cc",
									"clang",
									"clang++",
									"c++",
									"sort",
									"openssl",
									"rustc",
									"tcc",
									"ld",
									"as",
									"patch",
									"sponge",
									"ed",
									"tar",
									"bsdtar",
									"gtar",
									"star",
									"unzip",
									"7z",
									"jar",
									"cpio",
									"pax",
									"sed",
									"gsed",
									"ex",
									"vim",
									"nvim",
									"vi",
									"awk",
									"gawk",
									"nawk",
									"mawk",
									"rsync",
									"scp",
									"wget",
									"curl",
									"zip",
									"ar",
									"chmod",
									"chown",
									"sqlite3",
									"go",
									"ffmpeg",
									"convert",
									"magick",
								].includes(tokenBase((t ?? "").toLowerCase())) ||
								/^-[A-Za-z]*[oCi](?:\{|=|[^A-Za-z]|$)/.test(t ?? ""),
						);
						const launchToksW = ltPreW.filter(
							(t) => !t.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t ?? ""),
						);
						let launchIdxW = 0;
						while (
							launchIdxW < launchToksW.length &&
							["env", "command", "builtin", "nice", "timeout", "nohup", "stdbuf", "flock"].includes(
								tokenBase((launchToksW[launchIdxW] ?? "").toLowerCase()),
							)
						) {
							launchIdxW++;
							while (
								launchIdxW < launchToksW.length &&
								((launchToksW[launchIdxW] ?? "").startsWith("-") ||
									/^[A-Za-z_][A-Za-z0-9_]*=/.test(launchToksW[launchIdxW] ?? "") ||
									/^\d+$/.test(launchToksW[launchIdxW] ?? ""))
							)
								launchIdxW++;
						}
						const launchBaseW = tokenBase((launchToksW[launchIdxW] ?? "").toLowerCase());
						const benignLaunchW =
							launchToksW.length === 0 ||
							([
								"echo",
								"printf",
								"cat",
								"ls",
								"grep",
								"egrep",
								"fgrep",
								"head",
								"tail",
								"wc",
								"true",
								"false",
								"pwd",
								"stat",
								"file",
								"basename",
								"dirname",
								"readlink",
								"realpath",
								"sha256sum",
								"shasum",
								"md5sum",
								"cmp",
								"diff",
								"test",
								"printenv",
								"date",
								"whoami",
								"id",
								"uname",
							].includes(launchBaseW) &&
								!writerPreW &&
								!ltPreW.some((t) => /^-/.test(t ?? "") && /[oCi]/.test(t ?? "")));
						if (/[$`;]/.test(afExpW)) {
							if (!benignLaunchW) return true;
							continue;
						}
						const ltW = tkW.slice(xiW + 1);
						const writerBaseW = (t: string): boolean => {
							const bW = tokenBase((t ?? "").toLowerCase());
							return (
								[
									"cp",
									"mv",
									"install",
									"tee",
									"dd",
									"ln",
									"gcc",
									"g++",
									"cc",
									"clang",
									"clang++",
									"c++",
									"sort",
									"openssl",
									"rustc",
									"tcc",
									"ld",
									"as",
									"patch",
									"sponge",
									"ed",
									"tar",
									"bsdtar",
									"gtar",
									"star",
									"unzip",
									"7z",
									"jar",
									"cpio",
									"pax",
									"sed",
									"gsed",
									"ex",
									"vim",
									"nvim",
									"vi",
									"awk",
									"gawk",
									"nawk",
									"mawk",
									"rsync",
									"scp",
									"wget",
									"curl",
									"zip",
									"ar",
									"chmod",
									"chown",
									"sqlite3",
									"go",
									"ffmpeg",
									"convert",
									"magick",
									"truncate",
									"shred",
									"xxd",
								].includes(bW) || /^(gcc|g\+\+|clang|clang\+\+|cc|c\+\+)(\d+(\.\d+)?)?$/.test(bW)
							);
						};
						const destModeW = ltW.some(
							(t) =>
								["truncate", "shred", "xxd"].includes(tokenBase((t ?? "").toLowerCase())) ||
								/^-[A-Za-z]*o(?:\{|=|[^A-Za-z]|$)/.test(t ?? "") ||
								/^-[A-Za-z]*[Ci](?:\{|=|[^A-Za-z]|$)/.test(t ?? "") ||
								t === "-C" ||
								t === "-d" ||
								t === "-i" ||
								/^(?:-O|--output(?:=|$)|--target-directory(?:=|$)|--output-dir(?:=|$)|--directory(?:=|$)|--in-place(?:=|$)|of=)/.test(
									t ?? "",
								),
						);
						if (
							!ltW.some(
								(t) =>
									writerBaseW(t ?? "") ||
									/^-[A-Za-z]*o(?:\{|=|[^A-Za-z]|$)/.test(t ?? "") ||
									/^(?:-O|--output(?:=|$)|--target-directory(?:=|$)|of=)/.test(t ?? ""),
							)
						)
							continue;
						let bodyW: string | null = null;
						try {
							{
								let readW = false;
								for (const candW of [
									afExpW,
									...cdCandidateBases(text).bases.map((b) => resolve(b, afExpW)),
								]) {
									try {
										bodyW = readBoundedRegularFile(
											isAbsolute(candW) ? candW : resolve(base, candW),
											4096,
										);
										readW = true;
										break;
									} catch {
										/* try next base */
									}
								}
								if (!readW) return true;
							}
						} catch {
							return true;
						}
						if (
							bodyW !== null &&
							bodyW.split(/[\s;|&]+/).some((v) => {
								const vv = v.replace(/^['"]|['"]$/g, "");
								return (
									vv.length > 0 &&
									(hitW(vv) ||
										(destModeW && isPluginSensitiveRelativePath(vv)) ||
										(destModeW &&
											isPathLikeToken(vv) &&
											cdCandidateBases(text).bases.some((b) =>
												resolvesUnderPluginRoot(vv, b, text),
											)))
								);
							})
						)
							return true;
					}
				}
				{
					const segsQ = text.split(/&&|\|\||[;\n|]+/);
					const varsQ = shellVarAssignments(text, base);
					const absQ = (v: string, b: string = base): string =>
						resolve(b, expandShellValue(v, b, undefined, varsQ));
					const stripQ2 = (s: string): string => s.replace(/^['"]|['"]$/g, "");
					const unprovenQ = (seg: string): boolean => {
						const tk = shellWordsQuoteAware(seg);
						let ci = 0;
						while (
							ci < tk.length &&
							(/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tk[ci] ?? "") ||
								[
									"env",
									"command",
									"builtin",
									"nice",
									"nohup",
									"stdbuf",
									"time",
									"timeout",
									"sudo",
									"flock",
								].includes(tokenBase((tk[ci] ?? "").toLowerCase())) ||
								(tk[ci] ?? "").startsWith("-"))
						)
							ci++;
						const cmdTok = tk[ci] ?? "";
						const cmd = tokenBase(expandShellValue(cmdTok, base, undefined, varsQ).toLowerCase());
						const unresUQ = (v: string): boolean =>
							hasUnresolvedShellExpansion(expandShellValue(stripQ2(v), base, undefined, varsQ));
						if (
							cmdTok.length > 0 &&
							unresUQ(cmdTok) &&
							tk.slice(ci + 1).some((t) => !t.startsWith("-"))
						)
							return true;
						if (
							[
								"python",
								"python3",
								"python2",
								"perl",
								"ruby",
								"node",
								"bun",
								"deno",
								"php",
								"zip",
								"ar",
								"uudecode",
								"pandoc",
							].includes(cmd)
						)
							return true;
						if (["sh", "bash", "zsh", "dash"].includes(cmd) && tk.length > ci + 1) return true;
						if (
							cmd === "wget" &&
							!tk.some(
								(t) =>
									t === "-O" ||
									t === "--output-document" ||
									t.startsWith("--output-document=") ||
									/^-[A-Za-z]*O-/.test(t) ||
									t === "-O-",
							)
						)
							return true;
						for (let j = 0; j < tk.length; j++) {
							const t = tk[j] ?? "";
							const mOfUQ = /^of=(.+)$/.exec(t);
							if (mOfUQ && unresUQ(mOfUQ[1] ?? "")) return true;
							if (
								[
									"-o",
									"-O",
									"--output",
									"--output-document",
									"--out",
									"-out",
									"-keyout",
									"-t",
									"--target-directory",
									"-P",
									"-C",
									"-d",
								].includes(t) &&
								tk[j + 1] !== undefined &&
								unresUQ(tk[j + 1] ?? "")
							)
								return true;
							if (t.startsWith("--output=") && unresUQ(t.slice("--output=".length))) return true;
							if (
								t.startsWith("--target-directory=") &&
								unresUQ(t.slice("--target-directory=".length))
							)
								return true;
							if ((t === ">" || t === ">>") && tk[j + 1] !== undefined && unresUQ(tk[j + 1] ?? ""))
								return true;
							const mRedUQ = /^>>?(.+)$/.exec(t);
							if (mRedUQ && unresUQ(mRedUQ[1] ?? "")) return true;
						}
						for (const mwUQ of seg.matchAll(
							/\b(?:sed|gsed)\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
						)) {
							const dvUQ = mwUQ[2] ?? mwUQ[3] ?? mwUQ[4] ?? "";
							if (dvUQ.length > 0 && unresUQ(dvUQ)) return true;
						}
						return false;
					};
					const writesToQ = (seg: string, target: string): boolean => {
						if (unprovenQ(seg)) return true;
						const tk = shellWordsQuoteAware(seg);
						const dests: string[] = [];
						for (const rmQ of seg.matchAll(/>>?\s*("[^"]+"|'[^']+'|[^\s;|&]+)/g))
							dests.push(stripQ2(rmQ[1] ?? "").replace(/^>>?/, ""));
						for (let j = 0; j < tk.length; j++) {
							const t = tk[j] ?? "";
							const rm = /^>>?(.+)$/.exec(t);
							if (rm) dests.push(stripQ2(rm[1] ?? ""));
							else if ((t === ">" || t === ">>") && tk[j + 1]) dests.push(stripQ2(tk[j + 1] ?? ""));
							else if (/^of=(.+)$/.test(t)) dests.push(stripQ2(/^of=(.+)$/.exec(t)?.[1] ?? ""));
						}
						const wb = tk.find((t) =>
							[
								"cp",
								"mv",
								"install",
								"ln",
								"tee",
								"rsync",
								"scp",
								"sed",
								"gsed",
								"ex",
								"vim",
								"nvim",
								"vi",
								"ed",
								"patch",
								"sponge",
								"curl",
								"wget",
								"xxd",
								"truncate",
								"shred",
								"sqlite3",
								"ffmpeg",
								"convert",
								"magick",
								"awk",
								"gawk",
								"nawk",
								"mawk",
							].includes(tokenBase((t ?? "").toLowerCase())),
						);
						if (wb !== undefined) {
							const wi = tk.indexOf(wb);
							const wbBaseQ = tokenBase(wb.toLowerCase());
							let tgtDirQ = "";
							const opsQ3: string[] = [];
							for (let jQ3 = wi + 1; jQ3 < tk.length; jQ3++) {
								const tQ3 = tk[jQ3] ?? "";
								if (tQ3 === "-t" || tQ3 === "--target-directory") {
									tgtDirQ = tk[jQ3 + 1] ?? "";
									jQ3++;
									continue;
								}
								if (tQ3.startsWith("--target-directory=")) {
									tgtDirQ = tQ3.slice("--target-directory=".length);
									continue;
								}
								if (
									!tQ3.startsWith("--") &&
									/^-[A-Za-z]*t(.+)$/.test(tQ3) &&
									["cp", "mv", "install", "ln"].includes(wbBaseQ)
								) {
									tgtDirQ = (/^-[A-Za-z]*t(.+)$/.exec(tQ3)?.[1] ?? "").replace(/^=/, "");
									continue;
								}
								if (tQ3.startsWith("-") && tQ3 !== "-") continue;
								opsQ3.push(tQ3);
							}
							const ops = opsQ3;
							const baseNameQ = (v: string): string =>
								stripQ2(v).replace(/\/+$/, "").split("/").pop() ?? "";
							if (wbBaseQ === "tee" || wbBaseQ === "ed")
								for (const o of ops) dests.push(stripQ2(o));
							else if (tgtDirQ.length > 0) {
								dests.push(stripQ2(tgtDirQ));
								for (const o of ops) {
									const bnQ = baseNameQ(o);
									if (bnQ.length > 0) dests.push(stripQ2(tgtDirQ).replace(/\/+$/, "") + "/" + bnQ);
								}
							} else if (ops.length > 0) {
								const lastQ = stripQ2(ops[ops.length - 1] ?? "");
								dests.push(lastQ);
								if (lastQ.endsWith("/") || lastQ === "." || lastQ === ".." || ops.length > 1)
									for (const o of ops.slice(0, -1)) {
										const bnQ = baseNameQ(o);
										if (bnQ.length > 0) dests.push(lastQ.replace(/\/+$/, "") + "/" + bnQ);
									}
							}
						}
						{
							for (const mwXQ of seg.matchAll(
								/\b(?:sed|gsed)\b[^;|&\n]*?['"][^'"]*?\bw\s+("([^"]+)"|'([^']+)'|([^\s'";|&]+))/gi,
							)) {
								const dvXQ = mwXQ[2] ?? mwXQ[3] ?? mwXQ[4] ?? "";
								if (dvXQ.length > 0) dests.push(stripQ2(dvXQ));
							}
							for (const mmQ of seg.matchAll(/\.(?:output|once)\s+["']?([^\s"';]+)/g))
								dests.push(stripQ2(mmQ[1] ?? ""));
							const aiQ = tk.findIndex((t) =>
								["awk", "gawk", "nawk", "mawk"].includes(tokenBase((t ?? "").toLowerCase())),
							);
							if (
								aiQ >= 0 &&
								(/(?:^|\s)-i\s*inplace\b/.test(seg) ||
									tk.slice(aiQ + 1).some((t) => t === "inplace"))
							) {
								let seenProgQ = false;
								for (let jQ2 = aiQ + 1; jQ2 < tk.length; jQ2++) {
									const tQ2 = tk[jQ2] ?? "";
									if (!seenProgQ) {
										if (!tQ2.startsWith("-") && tQ2 !== "inplace") seenProgQ = true;
										continue;
									}
									if (!tQ2.startsWith("-")) dests.push(stripQ2(tQ2));
								}
							}
						}
						{
							const exB = tk.find((t) =>
								["tar", "bsdtar", "gtar", "star", "unzip", "7z", "jar", "cpio", "pax"].includes(
									tokenBase((t ?? "").toLowerCase()),
								),
							);
							if (exB !== undefined) {
								let rootB = "";
								for (let jB = 0; jB < tk.length; jB++) {
									const tB = tk[jB] ?? "";
									const mB = /^(?:-C|--directory|--xdir|--target-directory|-d)(?:=(.*))?$/.exec(tB);
									if (mB) {
										rootB = mB[1] ?? tk[jB + 1] ?? "";
										break;
									}
									if (/^-C.+$/.test(tB) && !tB.startsWith("--")) {
										rootB = tB.slice(2).replace(/^=/, "");
										break;
									}
									if (/^-d.+$/.test(tB) && !tB.startsWith("--")) {
										rootB = tB.slice(2).replace(/^=/, "");
										break;
									}
									if (
										tokenBase(exB.toLowerCase()) === "7z" &&
										/^-o.+$/.test(tB) &&
										!tB.startsWith("--")
									) {
										rootB = tB.slice(2).replace(/^=/, "");
										break;
									}
									if (tokenBase(exB.toLowerCase()) === "7z" && tB === "-o") {
										rootB = tk[jB + 1] ?? "";
										break;
									}
								}
								const rootsB = [
									rootB.length > 0 ? absQ(rootB) : "",
									base,
									...cdCandidateBases(text).bases,
									PLUGIN_ROOT,
								].filter((r) => r.length > 0);
								if (
									rootsB.some((r) => target === r || target.startsWith(r.replace(/\/+$/, "") + "/"))
								)
									return true;
							}
						}
						const dirsB: string[] = [];
						for (let jB = 0; jB < tk.length; jB++) {
							const tB = tk[jB] ?? "";
							const mB =
								/^(?:--output(?:-document|-dir)?|--out|--output-file|--directory-prefix)(?:=(.*))?$/.exec(
									tB,
								);
							if (mB) {
								const vB = stripQ2(mB[1] ?? tk[jB + 1] ?? "");
								if (vB.length > 0) {
									dests.push(vB);
									dirsB.push(vB);
								}
								continue;
							}
							const mG =
								/^-(?:out|keyout|O|o)(?:=(.+))$/.exec(tB) ??
								(/^[A-Za-z]*$/.test(tB)
									? null
									: /^-[A-Za-z]*[Oo](.+)$/.exec(tB) && !tB.startsWith("--")
										? /^-[A-Za-z]*[Oo](.+)$/.exec(tB)
										: null);
							if (mG) {
								dests.push(stripQ2((mG[1] ?? "").replace(/^=/, "")));
								continue;
							}
							if (tB === "-o" || tB === "-O" || tB === "-out" || tB === "-keyout" || tB === "-P") {
								const vB = stripQ2(tk[jB + 1] ?? "");
								if (vB.length > 0) {
									dests.push(vB);
									if (tB === "-P") dirsB.push(vB);
								}
							}
						}
						if (
							dirsB.some(
								(d) => d.length > 0 && target.startsWith(absQ(d).replace(/\/+$/, "") + "/"),
							)
						)
							return true;
						const xbB = tk.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "xargs");
						if (
							xbB >= 0 &&
							tk
								.slice(xbB + 1)
								.some((t) =>
									[
										"tar",
										"bsdtar",
										"gtar",
										"star",
										"unzip",
										"7z",
										"jar",
										"cpio",
										"pax",
										"curl",
										"wget",
										"openssl",
										"sort",
										"cc",
										"gcc",
										"g++",
										"clang",
										"clang++",
										"c++",
										"ld",
										"as",
										"rustc",
										"tcc",
										"truncate",
										"shred",
									].includes(tokenBase((t ?? "").toLowerCase())),
								)
						) {
							const opsB = tk.slice(xbB + 1).filter((t) => !t.startsWith("-"));
							if (opsB.length > 0) dests.push(stripQ2(opsB[opsB.length - 1] ?? ""));
						}
						return dests.some((d) => d.length > 0 && absQ(d) === target);
					};
					const patchHitQ = (body: string): boolean =>
						body.split("\n").some((ln) => {
							const hm = /^\+\+\+\s+(?:[ab]\/)?(\S+)/.exec(ln);
							const tgt = stripQ2(hm?.[1] ?? "").replace(/^\.\//, "");
							return (
								tgt.length > 0 &&
								tgt !== "/dev/null" &&
								(isPluginSensitiveRelativePath(tgt) ||
									[base, ...cdCandidateBases(text).bases, PLUGIN_ROOT].some(
										(bb) =>
											resolvesUnderPluginRoot(tgt, bb, text) ||
											resolvesToTrustedBinary(tgt, bb, text, true),
									))
							);
						});
					for (let iQ = 0; iQ < segsQ.length; iQ++) {
						const tkQ = shellWordsQuoteAware(segsQ[iQ] ?? "");
						let piQ = tkQ.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "patch");
						let isGitApplyQ = false;
						if (piQ < 0) {
							const giQ = tkQ.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "git");
							if (giQ >= 0) {
								const aiQ = tkQ
									.slice(giQ + 1)
									.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "apply");
								if (aiQ >= 0) {
									piQ = giQ + 1 + aiQ;
									isGitApplyQ = true;
								}
							}
						}
						if (piQ >= 0) {
							const probeQ = tkQ
								.slice(piQ + 1)
								.some((t) => ["--version", "--help", "-v", "-h"].includes(t));
							const filesQ: string[] = [];
							let stdinQ = false;
							for (let jQ = piQ + 1; jQ < tkQ.length; jQ++) {
								const tp = tkQ[jQ] ?? "";
								if (tp === "<") {
									const nv = tkQ[jQ + 1];
									if (nv) {
										filesQ.push(nv);
										jQ++;
									}
								} else if (tp === "-") stdinQ = true;
								else if (tp.startsWith("--input=")) filesQ.push(tp.slice("--input=".length));
								else if (tp === "--input" || tp === "-i") {
									const nv = tkQ[jQ + 1];
									if (nv) {
										filesQ.push(nv);
										jQ++;
									}
								} else if (!isGitApplyQ && !tp.startsWith("--") && /^-[A-Za-z]*i(.+)$/.test(tp))
									filesQ.push((/^-[A-Za-z]*i(.+)$/.exec(tp)?.[1] ?? "").replace(/^=/, ""));
								else if (!tp.startsWith("-")) filesQ.push(tp);
							}
							if (!probeQ && /<\(|>\(|<<</.test(segsQ.slice(0, iQ + 1).join("\n"))) return true;
							if (!probeQ && (stdinQ || filesQ.length === 0)) {
								let prodQ = "";
								for (let kQ = iQ - 1; kQ >= 0 && prodQ.length === 0; kQ--) {
									const pt = shellWordsQuoteAware(segsQ[kQ] ?? "");
									const ci = pt.findIndex((t) =>
										["cat", "head"].includes(tokenBase((t ?? "").toLowerCase())),
									);
									if (ci >= 0) {
										const prodBaseQ = tokenBase((pt[ci] ?? "").toLowerCase());
										const restQ = pt.slice(ci + 1);
										for (let jQ2 = 0; jQ2 < restQ.length && prodQ.length === 0; jQ2++) {
											const tpQ2 = restQ[jQ2] ?? "";
											if (tpQ2 === "--") {
												prodQ = restQ[jQ2 + 1] ?? "";
												break;
											}
											if (!tpQ2.startsWith("-") || tpQ2 === "-") {
												prodQ = tpQ2;
												break;
											}
											if (prodBaseQ === "head" || prodBaseQ === "tail") {
												if (!tpQ2.includes("=") && /^(?:--lines|--bytes|--chars)$/.test(tpQ2)) {
													jQ2++;
													continue;
												}
												if (!tpQ2.startsWith("--") && /^-[A-Za-z]*[nc]$/.test(tpQ2)) {
													jQ2++;
												}
											}
										}
									}
								}
								if (prodQ.length > 0) filesQ.push(prodQ);
								else return true;
							}
							for (const fpQ of filesQ) {
								const targetsQ = [
									absQ(fpQ),
									...cdCandidateBases(text).bases.map((b) => absQ(fpQ, b)),
									absQ(fpQ, PLUGIN_ROOT),
								];
								if (segsQ.slice(0, iQ).some((s) => targetsQ.some((tg) => writesToQ(s, tg))))
									return true;
								for (const bQ of [...cdCandidateBases(text).bases, base, PLUGIN_ROOT]) {
									let bodyQ: string | null = null;
									try {
										bodyQ = readBoundedRegularFile(isAbsolute(fpQ) ? fpQ : absQ(fpQ, bQ), 65536);
									} catch {
										return true;
									}
									if (bodyQ !== null && patchHitQ(bodyQ)) return true;
								}
							}
						}
						const xiQ = tkQ.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "xargs");
						if (xiQ >= 0) {
							let afQ = "";
							for (let jQ = xiQ + 1; jQ < tkQ.length; jQ++) {
								const tw = tkQ[jQ] ?? "";
								if (tw === "-a" || tw === "--arg-file") {
									afQ = tkQ[jQ + 1] ?? "";
									break;
								}
								if (tw.startsWith("--arg-file=")) {
									afQ = tw.slice("--arg-file=".length);
									break;
								}
								if (/^-a.+$/.test(tw) && !tw.startsWith("--")) {
									afQ = tw.slice(2).replace(/^=/, "");
									break;
								}
								if (!tw.startsWith("-")) break;
							}
							if (afQ.length > 0) {
								const targetsQ = [
									absQ(afQ),
									...cdCandidateBases(text).bases.map((b) => absQ(afQ, b)),
								];
								if (segsQ.slice(0, iQ).some((s) => targetsQ.some((tg) => writesToQ(s, tg))))
									return true;
							}
						}
					}
				}
				for (const segP of text.split(/&&|\|\||[;\n|]+/)) {
					const tkP = shellWordsQuoteAware(segP);
					let piP = tkP.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "patch");
					if (piP < 0) {
						const giP = tkP.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "git");
						if (giP >= 0) {
							const aiP = tkP
								.slice(giP + 1)
								.findIndex((t) => tokenBase((t ?? "").toLowerCase()) === "apply");
							if (aiP >= 0) piP = giP + 1 + aiP;
						}
					}
					if (piP < 0) continue;
					if (/<\(|>\(|<<</.test(text)) return true;
					if (/\b(?:cd|pushd)\b[^;|&\n]*(\$\(|`|\$[A-Za-z_{])/.test(text)) return true;
					const filesP: string[] = [];
					for (let jP = piP + 1; jP < tkP.length; jP++) {
						const tp = tkP[jP] ?? "";
						if (tp === "<") {
							const nv = tkP[jP + 1];
							if (nv) filesP.push(nv);
						} else if (!tp.startsWith("-")) filesP.push(tp);
					}
					const cdP = cdCandidateBases(text);
					for (const fp of filesP) {
						for (const bP of [...cdP.bases, base, PLUGIN_ROOT]) {
							let bodyP: string | null = null;
							try {
								bodyP = readBoundedRegularFile(
									isAbsolute(fp)
										? fp
										: resolve(
												bP,
												expandShellValue(fp, bP, undefined, shellVarAssignments(text, bP)),
											),
									65536,
								);
							} catch {
								return true;
							}
							if (bodyP === null) continue;
							for (const lnP of bodyP.split("\n")) {
								const hm = /^\+\+\+\s+(?:[ab]\/)?(\S+)/.exec(lnP);
								const tgtP = (hm?.[1] ?? "").replace(/^['"]|['"]$/g, "");
								const normP = tgtP.replace(/^\.\//, "");
								if (
									normP &&
									normP !== "/dev/null" &&
									(isPluginSensitiveRelativePath(normP) ||
										[base, ...cdP.bases, PLUGIN_ROOT].some(
											(bb) =>
												resolvesUnderPluginRoot(normP, bb, text) ||
												resolvesToTrustedBinary(normP, bb, text, true),
										))
								)
									return true;
							}
						}
					}
				}
				if (isScriptExecution(text, 0, { calls: 0, chars: 0 }, base)) return true;
				if (gitPlantedConfigExecution(text, base)) return true;
				if (hgPlantedConfigExecution(text, base)) return true;
			}
		}
	}
	return false;
}

/** True when a call looks shell-executing regardless of its tool's name: a shell-like or missing name, or any command-carrying field. Fail-closed exceptions to the known-non-shell pass-through: more than one command-carrying field (an unchecked alias may be what the host executes), any command-carrying field on a delegation primitive (Skill/Task/Agent), and a write-like tool targeting this plugin's own source (see targetsPluginSource). */
/** True for routine benign values of git config execution keys (F-12), so planted-config and inline `-c` detection is value-aware like the alias `!` check: `core.pager=less`, `credential.helper=osxkeychain`, `filter.lfs.*=git-lfs ...`, `core.fsmonitor=true` (the builtin daemon), `core.sshCommand=ssh ...`, and common editors/browsers do not flag; any other value (a planted path/interpreter) does. */
function isBenignConfigValue(fullKey: string, value: string, context?: string): boolean {
	const v = value
		.trim()
		.replace(/^['"]+/, "")
		.replace(/['"]+$/, "")
		.trim();
	if (v.length === 0) return true;
	// Any shell separator/expansion/substitution anywhere in the value is a trailing payload (`git-lfs clean -- %f; python3 p`, `ssh ... && python3 p`), never a routine config value.
	if (/[;|&$`<>\\\n\r]/.test(v)) return false;
	const key = fullKey.trim().toLowerCase();
	const toks = v.split(/\s+/).filter((t) => t.length > 0);
	const first = (toks[0] ?? "").replace(/^['"]+/, "").replace(/['"]+$/, "");
	const base1 = first.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	const has = (set: string[]): boolean => set.includes(base1);
	// A path-like first token is trusted only under a trusted bin dir: /tmp/evil/less (any basename) must not classify benign for pager/editor/helper/diff/gpg/ssh values.
	if (
		(first.includes("/") || first.includes("\\")) &&
		(!isAbsolute(first) ||
			!TRUSTED_BIN_DIRS.includes(
				dirname(resolve(first)).toLowerCase() as (typeof TRUSTED_BIN_DIRS)[number],
			))
	)
		return false;
	// F-8: a bare basename is resolved by the shell/git via PATH at exec time, so it is benign only when neither the command text nor the inherited PATH can divert it to a planted binary: a PATH assignment in the command with any non-trusted/relative/empty entry, or a non-trusted PATH dir ahead of the trusted hit holding this basename, makes it dangerous.
	if (first.length > 0 && !first.includes("/") && !first.includes("\\") && base1.length > 0) {
		// Scan a PATH list in exec order: benign only when a trusted dir holding the basename is reached before any dir that could divert it (non-trusted/relative/empty entry holding it, or a `$PATH` splice deferring to an unchecked environment). No hit at all is not benign: exec-time resolution may find the name where this checker process's PATH does not.
		const scanPath = (entries: string[]): boolean => {
			// F-9: no hit on this (checker-host) PATH is NOT benign: the execution host may resolve the bare name to a planted binary ahead of any checked hit (diverting PATH / planted ./less or PATH-planted ssh), and this checker seeing no holder proves nothing about that resolution. Benign only when a trusted dir holding the basename is reached before any diverting entry; no trusted hit = fail closed (return false at the end).
			// F-7: an opaque/diverting entry ($PATH splice, relative, empty=cwd) encountered BEFORE any trusted hit makes the value non-benign outright: it is resolved against the payload cwd/inherited PATH at exec time, so a later trusted hit here must never override it (`PATH=.:/usr/bin` with a planted `./ssh`).
			for (const ent of entries) {
				const e = ent.trim();
				if (e === "$PATH" || e === "${PATH}" || e.length === 0 || e === "." || !isAbsolute(e))
					return false;
				const trusted = (TRUSTED_BIN_DIRS as readonly string[]).includes(e.replace(/\/+$/, ""));
				try {
					const names11 =
						key === "credential.helper" || /^credential\..+\.helper$/.test(key)
							? [base1, `git-credential-${base1}`]
							: [base1];
					if (names11.some((nm) => existsSync(join(e, nm)))) return trusted;
				} catch {
					/* keep scanning */
				}
			}
			// F-9: no trusted hit on this PATH -- not benign (see above); the exec host may resolve it elsewhere, including to a planted binary.
			// F-8 (round2): credential helpers are the exception -- git resolves a bare `credential.helper=<name>` via its exec-path/libexec dirs (e.g. /usr/local/libexec/git-core/git-credential-osxkeychain, Homebrew libexec), not necessarily a trusted bin dir on this checker process's PATH, so absence of a trusted-bin hit proves nothing and must not flag a routine fetch. The literal allowlist below decides; a diverting entry above (relative/empty/$PATH splice, or a non-trusted dir holding the helper) still fails closed before this point.
			if (key === "credential.helper" || /^credential\..+\.helper$/.test(key)) return true;
			return false;
		};
		const pathAssigns = context
			? [...context.matchAll(/(?:^|[\s;|&])PATH\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/g)]
			: [];
		if (pathAssigns.length > 0) {
			// A same-command PATH assignment (even one expandShellValue already consumed) overrides the checker process PATH git/ssh will not inherit; judge only it.
			const last = pathAssigns[pathAssigns.length - 1];
			if (!scanPath((last?.[1] ?? last?.[2] ?? last?.[3] ?? "").split(":"))) return false;
		} else if (!scanPath((process.env.PATH ?? "").split(":"))) return false;
	}
	if (key === "protocol.ext.allow") return ["never", "user"].includes(v.toLowerCase());
	if (key === "core.askpass")
		return (
			toks.length === 1 &&
			has([
				"ssh-askpass",
				"ksshaskpass",
				"pinentry",
				"pinentry-qt",
				"lxqt-pinentry",
				"gpg-agent",
				"false",
				"true",
			])
		);
	if (key === "core.gitproxy") {
		if (!has(["ssh", "socat", "connect", "nc", "ncat", "connect-proxy"])) return false;
		if (/(?:proxycommand|localcommand|permitlocalcommand)/i.test(v)) return false;
		if (base1 === "ssh") {
			const sshArgChars = new Set("bBcDeEFIiJLlmopQRSWw".split(""));
			for (let i = 1; i < toks.length; i++) {
				const t = toks[i] ?? "";
				if (t === "--") return false;
				if (t === "--config") {
					if ((toks[i + 1] ?? "").toLowerCase() !== "none") return false;
					i++;
					continue;
				}
				if (t.startsWith("--config=")) {
					if (t.slice("--config=".length).toLowerCase() !== "none") return false;
					continue;
				}
				if (t.length > 1 && t.startsWith("-") && !t.startsWith("--")) {
					const eqAt = t.indexOf("=");
					const bundle = eqAt >= 0 ? t.slice(1, eqAt) : t.slice(1);
					let consumedNext = false;
					for (let ci = 0; ci < bundle.length; ci++) {
						const ch = bundle[ci] ?? "";
						if (!sshArgChars.has(ch)) continue;
						const rest =
							eqAt >= 0 && ci === bundle.length - 1 ? t.slice(eqAt + 1) : bundle.slice(ci + 1);
						if (rest.length > 0) {
							if (ch === "F" && rest.toLowerCase() !== "none") return false;
						} else {
							if (ch === "F" && (toks[i + 1] ?? "").toLowerCase() !== "none") return false;
							consumedNext = true;
						}
						break;
					}
					if (consumedNext) i++;
					continue;
				}
				if (t.length > 1 && t.startsWith("-")) continue;
				return false;
			}
			return true;
		}
		if (base1 === "socat") {
			for (const t of toks.slice(1)) {
				if (
					/(?:^|:)(?:EXEC|SYSTEM|OPEN|CREATE|APPEND|PIPE|PTY|UNIX-CLIENT|UNIX-CONNECT|UNIX-LISTEN):/i.test(
						t,
					)
				)
					return false;
				if (t.startsWith("-") && t !== "-") {
					if (/^-e|^--exec/i.test(t)) return false;
					continue;
				}
				if (!/^(?:PROXY|HTTPS|SOCKS4|SOCKS5|TCP|TCP4|TCP6|UDP|UDP4|UDP6|IP4|IP6):/i.test(t))
					return false;
			}
			return true;
		}
		for (const t of toks.slice(1)) {
			if (/^-e$|^-c$|^--exec|^--sh-exec/i.test(t) || /(?:^|:)(?:EXEC|SYSTEM):/i.test(t))
				return false;
			if (!t.startsWith("-") && (t.includes("/") || t.includes("\\"))) return false;
		}
		return true;
	}
	if (key === "core.pager" || key.startsWith("pager.")) return has(["less", "cat", "more", "most"]);
	if (key === "credential.helper" || /^credential\..+\.helper$/.test(key))
		return has([
			"osxkeychain",
			"store",
			"cache",
			"libsecret",
			"wincred",
			"manager",
			"manager-core",
			"gnome-keyring",
			"ksecretservice",
			"netrc",
		]);
	if (/^filter\..+\.(?:clean|smudge|process)$/.test(key))
		return /^(?:[^\s]*\/)?git-lfs\s+(?:clean\s+--\s+%f|smudge\s+--\s+%f|filter-process)$/.test(v);
	if (key === "core.fsmonitor") return ["true", "false", "builtin"].includes(v.toLowerCase());
	if (key === "core.sshcommand") {
		if (!has(["ssh", "plink", "tortoiseplink"])) return false;
		if (/(?:proxycommand|localcommand|permitlocalcommand)/i.test(v)) return false;
		// F-12: ssh short flags are case-sensitive. Arg-taking (case-sensitive): b B c D E e F I i J l L m o p Q R S w W. No-arg: 4 6 a A f g K k N n q T t V v x y Y. -F (uppercase) takes the config; lowercase -f is background (no arg). Walk bundled letters so -vFnone / -J bastion / -D 1080 consume correctly and -T consumes nothing.
		const sshArgChars = new Set("bBcDeEFIiJLlmopQRSWw".split(""));
		for (let i = 1; i < toks.length; i++) {
			const t = toks[i] ?? "";
			if (t === "--") return false;
			if (t === "--config") {
				if ((toks[i + 1] ?? "").toLowerCase() !== "none") return false;
				i++;
				continue;
			}
			if (t.startsWith("--config=")) {
				if (t.slice("--config=".length).toLowerCase() !== "none") return false;
				continue;
			}
			if (t.length > 1 && t.startsWith("-") && !t.startsWith("--")) {
				const eqAt = t.indexOf("=");
				const bundle = eqAt >= 0 ? t.slice(1, eqAt) : t.slice(1);
				let consumedNext = false;
				for (let ci = 0; ci < bundle.length; ci++) {
					const ch = bundle[ci] ?? "";
					if (!sshArgChars.has(ch)) continue;
					const rest =
						eqAt >= 0 && ci === bundle.length - 1 ? t.slice(eqAt + 1) : bundle.slice(ci + 1);
					if (rest.length > 0) {
						if (ch === "F" && rest.toLowerCase() !== "none") return false;
					} else {
						if (ch === "F" && (toks[i + 1] ?? "").toLowerCase() !== "none") return false;
						consumedNext = true;
					}
					break;
				}
				if (consumedNext) i++;
				continue;
			}
			if (t.length > 1 && t.startsWith("-")) continue;
			return false;
		}
		return true;
	}
	if (key === "core.editor" || key === "sequence.editor") {
		if (
			!has([
				"vi",
				"vim",
				"nvim",
				"nano",
				"emacs",
				"code",
				"codium",
				"gedit",
				"kate",
				"notepad",
				"subl",
				"pico",
			])
		)
			return false;
		const okFlags = new Set([
			"-f",
			"--foreground",
			"--new-window",
			"--wait",
			"-n",
			"-b",
			"--line-number",
			"--reuse-window",
			"-g",
			"--goto",
		]);
		for (const t of toks.slice(1)) {
			if (/^\+[0-9]+$/.test(t) || /^%[a-zA-Z]$/.test(t) || t === "%%") continue;
			if (okFlags.has(t.toLowerCase())) continue;
			if (!t.startsWith("-") && !t.startsWith("+")) continue;
			return false;
		}
		return true;
	}
	if (key === "help.browser" || key === "web.browser")
		return has([
			"lynx",
			"w3m",
			"firefox",
			"chromium",
			"google-chrome",
			"chrome",
			"safari",
			"open",
			"xdg-open",
			"www-browser",
		]);
	if (
		key === "diff.external" ||
		key === "diff.tool" ||
		key === "merge.tool" ||
		/^diff\..+\.(?:command|textconv)$/.test(key) ||
		/^merge\..+\.driver$/.test(key)
	)
		return has(["diff", "difft", "delta", "meld", "kdiff3", "vimdiff", "nvimdiff"]);
	if (key === "gpg.program" || /^gpg\..+\.program$/.test(key))
		return has(["gpg", "gpg2", "gpgsm", "ssh-keygen", "signify", "minisign"]);
	return false;
}

/** True when an hg invocation would load a planted extension: Mercurial loads `[extensions]` from .hg/hgrc (repo root found by walking ancestors of the cwd, every `cd` target, and any `-R`/`--repository`/`--cwd` operand, plus HGRCPATH files and the user hgrc) at startup, so a planted extension module executes with no interpreter/script token in the command (F-10). Builtin extension names stay benign; path-like values and unknown names flag. */
function hgPlantedConfigExecution(text: string, cwd: string): boolean {
	try {
		text = expandShellValue(
			text,
			cwd.length > 0 ? cwd : process.cwd(),
			undefined,
			shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd()),
		);
		const toks = [...text.matchAll(/"([^"]*)"|'([^']*)'|([^\s;|&()<>]+)/g)]
			.map((m) => m[1] ?? m[2] ?? m[3] ?? "")
			.filter((t) => t.length > 0);
		const hgIdxs: number[] = [];
		for (let i = 0; i < toks.length; i++)
			if ((toks[i] ?? "").split("/").pop()?.toLowerCase() === "hg") hgIdxs.push(i);
		if (hgIdxs.length === 0) return false;
		if (/--config[=\s]+extensions\./i.test(text)) return true;
		const roots: string[] = [cwd];
		let curDir = cwd;
		for (let j = 0; j < toks.length; j++) {
			const tl = (toks[j] ?? "").toLowerCase();
			if (tl === "cd" || tl === "pushd") {
				let k = j + 1;
				while (
					k < toks.length &&
					(toks[k] ?? "").startsWith("-") &&
					(toks[k] ?? "") !== "--" &&
					(toks[k] ?? "") !== "-"
				)
					k++;
				if ((toks[k] ?? "") === "--") k++;
				const tgt = toks[k] ?? "";
				if (tgt.length > 0 && tgt !== "-") {
					curDir = resolve(curDir, expandShellValue(tgt, curDir));
					roots.push(curDir);
				}
				continue;
			}
			if ((toks[j] ?? "").split("/").pop()?.toLowerCase() !== "hg") continue;
			for (let k = j + 1; k < toks.length; k++) {
				const raw = toks[k] ?? "";
				const t = raw.toLowerCase();
				if (t === "-r" || t === "--repository" || t === "--cwd") {
					const v = toks[k + 1] ?? "";
					if (v.length > 0) roots.push(resolve(curDir, expandShellValue(v, curDir)));
					k++;
					continue;
				}
				if (t.startsWith("--repository="))
					roots.push(resolve(curDir, expandShellValue(raw.slice("--repository=".length), curDir)));
				else if (t.startsWith("--cwd="))
					roots.push(resolve(curDir, expandShellValue(raw.slice("--cwd=".length), curDir)));
				else if (/^-[a-z]*r/.test(t) && t.length > 2 && !t.startsWith("--"))
					roots.push(
						resolve(
							curDir,
							expandShellValue(
								raw.slice(raw.toLowerCase().indexOf("r") + 1).replace(/^=/, ""),
								curDir,
							),
						),
					);
				if (!t.startsWith("-")) break;
			}
		}
		if (
			[
				...capturedEnvValues(text, "HOME"),
				...capturedEnvValues(text, "XDG_CONFIG_HOME"),
				...capturedEnvValues(text, "HGRCPATH"),
			].some((v) =>
				hasUnresolvedShellExpansion(
					expandShellValue(
						v,
						cwd.length > 0 ? cwd : process.cwd(),
						undefined,
						shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd()),
					),
				),
			)
		)
			return true;
		for (let gi = 0; gi < toks.length; gi++) {
			const gt = (toks[gi] ?? "").toLowerCase();
			let gv = "";
			if (gt === "-r" || gt === "--repository" || gt === "--cwd") gv = toks[gi + 1] ?? "";
			else if (gt.startsWith("--repository=")) gv = (toks[gi] ?? "").slice("--repository=".length);
			else if (gt.startsWith("--cwd=")) gv = (toks[gi] ?? "").slice("--cwd=".length);
			else if (/^-[a-z]*r/.test(gt) && gt.length > 2 && !gt.startsWith("--"))
				gv = (toks[gi] ?? "").slice(gt.indexOf("r") + 1).replace(/^=/, "");
			if (
				gv.length > 0 &&
				hasUnresolvedShellExpansion(
					expandShellValue(
						gv,
						cwd.length > 0 ? cwd : process.cwd(),
						undefined,
						shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd()),
					),
				)
			)
				return true;
		}
		const files: string[] = [];
		for (const m of text.matchAll(/\bHGRCPATH=(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/g)) {
			const v = (m[1] ?? m[2] ?? m[3] ?? "").trim();
			if (v.length > 0)
				for (const part of v.split(":"))
					if (part.length > 0)
						for (const _r of resolveCapturedValues(
							[part],
							[cwd, ...roots],
							resolveCapturedValues(capturedEnvValues(text, "HOME"), [cwd, ...roots]),
						))
							files.push(_r);
		}
		for (const rootDir of roots) {
			let dir = rootDir;
			for (let d = 0; d < 256; d++) {
				const c = join(dir, ".hg", "hgrc");
				try {
					if (existsSync(c)) files.push(c);
				} catch {
					/* keep walking */
				}
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
		try {
			const bases = [cwd, ...roots];
			const cmdHomes = resolveCapturedValues(capturedEnvValues(text, "HOME"), bases);
			const cmdXdgs = resolveCapturedValues(capturedEnvValues(text, "XDG_CONFIG_HOME"), bases);
			const homes = [...new Set([homedir(), ...cmdHomes])];
			for (const h of homes) {
				const h1 = join(h, ".hgrc");
				if (existsSync(h1)) files.push(h1);
			}
			const xdgs = [...new Set([...cmdXdgs, ...homes.map((h) => join(h, ".config"))])];
			for (const xd of xdgs) {
				const h2 = join(xd, "hg", "hgrc");
				if (existsSync(h2)) files.push(h2);
			}
		} catch {
			/* no home */
		}
		const builtins = new Set([
			"color",
			"convert",
			"evolve",
			"extdiff",
			"fetch",
			"graphlog",
			"histedit",
			"hgk",
			"lfs",
			"mq",
			"patchbomb",
			"progress",
			"prune",
			"purge",
			"rebase",
			"record",
			"relink",
			"strip",
			"transplant",
			"undo",
			"unshelve",
			"amend",
			"destined",
			"uncommit",
			"view",
		]);
		const seen = new Set<string>();
		for (let fi = 0; fi < files.length; fi++) {
			const file = files[fi] ?? "";
			if (seen.has(file)) continue;
			seen.add(file);
			if (seen.size > 64) return true;
			let content = "";
			{
				let boundedHg: string | null = null;
				try {
					boundedHg = readBoundedRegularFile(file);
				} catch {
					return true;
				}
				if (boundedHg === null) continue;
				content = boundedHg;
			}
			let section = "";
			for (const line of content.split("\n")) {
				const sec = /^\s*\[([^\]]+)\]/.exec(line);
				if (sec) {
					section = (sec[1] ?? "").trim().toLowerCase();
					continue;
				}
				const inc = /^\s*%include\s+(.+?)\s*$/.exec(line);
				if (inc) {
					const rawInc = (inc[1] ?? "").trim().replace(/^['"]|['"]$/g, "");
					if (rawInc.length > 0) {
						if (hasUnresolvedShellExpansion(rawInc)) return true;
						const expInc = rawInc.startsWith("~/")
							? join(homedir(), rawInc.slice(2))
							: rawInc === "~"
								? homedir()
								: rawInc;
						const cands = isAbsolute(expInc)
							? [resolve(expInc)]
							: [
									resolve(dirname(file), expInc),
									resolve(cwd.length > 0 ? cwd : process.cwd(), expInc),
								];
						for (const cand of cands) {
							try {
								if (existsSync(cand) && !seen.has(cand)) files.push(cand);
							} catch {
								return true;
							}
						}
					}
					continue;
				}
				if (section !== "extensions") continue;
				const em = /^\s*(!?)([A-Za-z0-9_.-]+)\s*(?:=(.*))?$/.exec(line);
				if (!em || (em[1] ?? "") === "!") continue;
				const name = (em[2] ?? "").toLowerCase();
				const val = (em[3] ?? "").trim();
				if (val.toLowerCase() === "false" || val.startsWith("!")) continue;
				if (/(?:[/\\]|\.py\b)/.test(val) || !(builtins.has(name) || name.startsWith("hgext.")))
					return true;
			}
		}
		return false;
	} catch {
		// Inner filesystem probes above are individually guarded; any error reaching here is benign/internal (e.g. homedir/path resolution), so fail open to host approval instead of flagging a routine invocation dangerous.
		return false;
	}
}

function gitPlantedConfigExecution(text: string, cwd: string): boolean {
	try {
		// Capture unresolved HOME/XDG/GIT_DIR-style roots on the raw text before expansion below can truncate or partially evaluate them (HOME=$(awk ...) / HOME=`...`): an unknowable home/root must fail closed at the guard near the subcommand scan, paginate or not, instead of probing a literal nonsense path.
		const _rawUnresolvedRoot0 = [
			...capturedEnvValues(text, "HOME"),
			...capturedEnvValues(text, "XDG_CONFIG_HOME"),
			...capturedEnvValues(text, "GIT_DIR"),
			...capturedEnvValues(text, "GIT_WORK_TREE"),
		].some((v) =>
			hasUnresolvedShellExpansion(
				expandShellValue(
					v,
					cwd.length > 0 ? cwd : process.cwd(),
					undefined,
					shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd()),
				),
			),
		);
		text = expandShellValue(
			text,
			cwd.length > 0 ? cwd : process.cwd(),
			undefined,
			shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd()),
		);
		// Quote/operator-aware tokenisation: whitespace-splitting breaks `cd "/tmp/evil dir" && git`, `(cd /tmp/evil && git)`, and attached `cd /tmp/evil&&git status`, so a planted config in the cd target was missed when the event cwd was elsewhere.
		const toks: string[] = [];
		{
			let cur = "";
			let quote = "";
			let has = false;
			const flush = (): void => {
				if (has) toks.push(cur);
				cur = "";
				has = false;
			};
			for (let ci = 0; ci < text.length; ci++) {
				const ch = text[ci] ?? "";
				if (quote) {
					if (ch === quote) quote = "";
					else if (ch === "\\" && quote === '"' && ci + 1 < text.length) cur += text[++ci] ?? "";
					else cur += ch;
					has = true;
					continue;
				}
				if (ch === "'" || ch === '"') {
					quote = ch;
					has = true;
					continue;
				}
				if (ch === "\\" && ci + 1 < text.length) {
					cur += text[++ci] ?? "";
					has = true;
					continue;
				}
				if (/\s/.test(ch) || ";|&()<>".includes(ch)) {
					flush();
					continue;
				}
				cur += ch;
				has = true;
			}
			flush();
		}
		const gitIdxs: number[] = [];
		for (let i2 = 0; i2 < toks.length; i2++)
			if ((toks[i2] ?? "").split("/").pop()?.toLowerCase() === "git") gitIdxs.push(i2);
		if (gitIdxs.length === 0) return false;
		const computedCdRoots: string[] = [];
		let computedCdUnresolved = false;
		{
			const cdAt0 = toks.findIndex((t) => {
				const l = (t ?? "").toLowerCase();
				return l === "cd" || l === "pushd";
			});
			if (
				cdAt0 >= 0 &&
				toks.slice(cdAt0 + 1).some((t) => (t ?? "").includes("$") || (t ?? "").includes("`"))
			) {
				computedCdUnresolved = true;
				const varsGc = shellVarAssignments(text, cwd.length > 0 ? cwd : process.cwd());
				for (const fm of text.matchAll(
					/find\s+("[^"]*"|'[^']*'|[^\s;|&]+)[^;|&]*?-name\s+("[^"]*"|'[^']*'|[^\s;|&]+)/g,
				)) {
					let rootGc = expandShellValue(
						fm[1] ?? "",
						cwd.length > 0 ? cwd : process.cwd(),
						undefined,
						varsGc,
					).replace(/^['"]|['"]$/g, "");
					if (rootGc.startsWith("$HOME")) rootGc = join(homedir(), rootGc.slice(5));
					if (rootGc.includes("$")) continue;
					const nameGc = (fm[2] ?? "").replace(/^['"]|['"]$/g, "");
					const queueGc: { d: string; depth: number }[] = [
						{ d: resolve(cwd.length > 0 ? cwd : process.cwd(), rootGc), depth: 0 },
					];
					let visitedGc = 0;
					while (queueGc.length > 0 && visitedGc < 400) {
						const curGc = queueGc.shift()!;
						visitedGc++;
						if ((curGc.d.split("/").pop() ?? "") === nameGc) computedCdRoots.push(curGc.d);
						if (curGc.depth >= 6) continue;
						let kids: string[] = [];
						try {
							kids = readdirSync(curGc.d).map((n) => join(curGc.d, n));
						} catch {
							continue;
						}
						for (const kGc of kids) {
							try {
								if (statSync(kGc).isDirectory()) queueGc.push({ d: kGc, depth: curGc.depth + 1 });
							} catch {
								/* keep walking */
							}
						}
					}
				}
			}
		}
		// Env roots (F-10): GIT_DIR/GIT_WORK_TREE point git at another repo, GIT_CONFIG* name alternate config files, and GIT_CONFIG_COUNT/KEY_/VALUE_ inject config directly -- all execute regardless of the extracted subcommand, so scan before the version/help/config early return below.
		const extraRoots: string[] = [...computedCdRoots];
		const gitDirs: string[] = [];
		const envFiles: string[] = [];
		{
			const envVal = (name: string): string[] => {
				const vals: string[] = [];
				const re = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)'|([^\\s;|&]+))`, "g");
				for (const m of text.matchAll(re)) {
					const v = (m[1] ?? m[2] ?? m[3] ?? "").replace(/^['"]|['"]$/g, "").trim();
					if (v.length > 0) vals.push(v);
				}
				return vals;
			};
			const _cdBases = [cwd];
			{
				let _cd = cwd;
				for (let _j = 0; _j < toks.length; _j++) {
					const _tl = (toks[_j] ?? "").toLowerCase();
					if (_tl !== "cd" && _tl !== "pushd") continue;
					let _k = _j + 1;
					while (
						_k < toks.length &&
						(toks[_k] ?? "").startsWith("-") &&
						(toks[_k] ?? "") !== "--" &&
						(toks[_k] ?? "") !== "-"
					)
						_k++;
					if ((toks[_k] ?? "") === "--") _k++;
					const _tgt = toks[_k] ?? "";
					if (_tgt.length > 0 && _tgt !== "-") {
						_cd = resolve(_cd, expandShellValue(_tgt, _cd));
						_cdBases.push(_cd);
					}
				}
			}
			const _capHomes = resolveCapturedValues(capturedEnvValues(text, "HOME"), _cdBases);
			for (const r of resolveCapturedValues(envVal("GIT_DIR"), _cdBases, _capHomes)) {
				extraRoots.push(r);
				gitDirs.push(r);
			}
			for (const r of resolveCapturedValues(envVal("GIT_WORK_TREE"), _cdBases, _capHomes))
				extraRoots.push(r);
			for (const r of resolveCapturedValues(
				[...envVal("GIT_CONFIG_GLOBAL"), ...envVal("GIT_CONFIG_SYSTEM"), ...envVal("GIT_CONFIG")],
				_cdBases,
				_capHomes,
			))
				envFiles.push(r);
			// Env-named execution commands (F-8): git runs GIT_SSH_COMMAND/GIT_PAGER/GIT_EXTERNAL_DIFF/GIT_EDITOR/GIT_ASKPASS (and kin) as shell commands by design, so a non-benign value flags regardless of subcommand; routine values (GIT_PAGER=less, GIT_SSH_COMMAND=ssh ...) stay benign via isBenignConfigValue.
			for (const [nm, kk] of [
				["GIT_SSH_COMMAND", "core.sshcommand"],
				["GIT_SSH", "core.sshcommand"],
				["GIT_PAGER", "core.pager"],
				["GIT_EXTERNAL_DIFF", "diff.external"],
				["GIT_EDITOR", "core.editor"],
				["GIT_SEQUENCE_EDITOR", "sequence.editor"],
				["GIT_ASKPASS", "core.askpass"],
			] as const) {
				for (const v of envVal(nm)) {
					if (v.trim().length > 0 && !isBenignConfigValue(kk, v, text)) return true;
				}
			}
			const gcpText = envVal("GIT_CONFIG_PARAMETERS").join(" ");
			// Each quoted pair is a whole 'key=value' (value may contain spaces/semicolons), so split on the first '=' of the pair instead of truncating the value at its first space.
			for (const pairM of gcpText.matchAll(/'([^']*)'|"([^"]*)"|([^\s]+)/g)) {
				const pair = pairM[1] ?? pairM[2] ?? pairM[3] ?? "";
				const eq = pair.indexOf("=");
				if (eq < 0) continue;
				const gkey = pair.slice(0, eq).trim();
				if (
					!/^(?:core\.(?:fsmonitor|pager|hookspath|sshcommand|gitproxy|askpass|editor|alternaterefscommand)|sequence\.editor|diff\.external|help\.browser|web\.browser|credential\.helper|protocol\.ext\.allow|diff\.[^=\s]+\.(?:command|textconv)|merge\.[^=\s]+\.driver|credential\.[^=\s]+\.helper|filter\.[^=\s]+\.(?:clean|smudge|process)|pager\.[^=\s]+|gpg\.[^=\s]+\.program)$/i.test(
						gkey,
					)
				)
					continue;
				if (!isBenignConfigValue(gkey, pair.slice(eq + 1), text)) return true;
			}
			for (const countVal of envVal("GIT_CONFIG_COUNT")) {
				const countM = [null, countVal];
				if (countM) {
					const isEnvExecKey = (k: string, v: string): boolean =>
						k === "core.fsmonitor" ||
						k === "core.pager" ||
						k === "core.hookspath" ||
						k === "core.sshcommand" ||
						k === "core.gitproxy" ||
						k === "core.askpass" ||
						k === "core.editor" ||
						k === "sequence.editor" ||
						/^gpg\..+\.program$/.test(k) ||
						k === "core.alternaterefscommand" ||
						k === "help.browser" ||
						k === "web.browser" ||
						k === "diff.external" ||
						k === "credential.helper" ||
						/^diff\..+\.(?:command|textconv)$/.test(k) ||
						/^merge\..+\.driver$/.test(k) ||
						/^credential\..+\.helper$/.test(k) ||
						/^filter\..+\.(?:clean|smudge|process)$/.test(k) ||
						k.startsWith("pager.") ||
						(k.startsWith("alias.") && v.trimStart().startsWith("!"));
					const n = Number.parseInt(countM[1] ?? "0", 10);
					for (let ei = 0; ei < n; ei++) {
						const km = new RegExp(
							`\\bGIT_CONFIG_KEY_${ei}=(?:"([^"]*)"|'([^']*)'|([^\\s;|&]+))`,
						).exec(text);
						if (!km) continue;
						const vm = new RegExp(
							`\\bGIT_CONFIG_VALUE_${ei}=(?:"([^"]*)"|'([^']*)'|([^\\s;|&]+))`,
						).exec(text);
						const ekey = (km[1] ?? km[2] ?? km[3] ?? "")
							.replace(/^['"]|['"]$/g, "")
							.trim()
							.toLowerCase();
						const eval2 = (vm?.[1] ?? vm?.[2] ?? vm?.[3] ?? "").replace(/^['"]|['"]$/g, "");
						if (isEnvExecKey(ekey, eval2) && !isBenignConfigValue(ekey, eval2, text)) return true;
					}
				}
			}
		}
		// Subcommands of every git invocation in the command, and whether any invocation forces pagination (-p/--paginate before its subcommand, e.g. `git -p blame`): core.pager must be checked for those too, not only the fixed paging set on the last invocation.
		const allSubs = new Set<string>();
		let forcePaginate = false;
		for (const gx of gitIdxs) {
			for (let j = gx + 1; j < toks.length; j++) {
				const t = (toks[j] ?? "").toLowerCase();
				// Separate-value git options consume the next token (never the subcommand); attached -C<path>/-c<cfg> consume no separate token.
				if (
					t === "-c" ||
					t === "-C" ||
					t === "--git-dir" ||
					t === "--work-tree" ||
					t === "--config-env" ||
					t === "--namespace" ||
					t === "--super-prefix"
				) {
					j++;
					continue;
				}
				if (t === "--paginate" || t.startsWith("--paginate=")) forcePaginate = true;
				else if (!t.startsWith("--") && /^-[a-z]*p[a-z]*$/.test(t)) forcePaginate = true;
				if (t.startsWith("-")) continue;
				allSubs.add(t.split("/").pop() ?? "");
				break;
			}
		}
		// Candidate repo roots: the event cwd, the directory reached by applying every `cd`/`pushd` before the (last) git invocation sequentially from cwd, and any `git -C <repo>` / `--git-dir=<repo>` operand below -- a planted config in that repo must not be missed by searching only cwd ancestors, nor by stopping the cd scan at an earlier unrelated `git` word.
		{
			// Sequential scan (F-7): track cd/pushd through the whole command and collect -C/--git-dir/--work-tree roots from EVERY git invocation, resolved against curDir at that invocation, so `git -C /tmp/evil status && git -C /tmp status` cannot hide the first repo behind the last.
			let curDir = cwd;
			for (let j = 0; j < toks.length; j++) {
				const tl = (toks[j] ?? "").toLowerCase();
				if (tl === "cd" || tl === "pushd") {
					let k = j + 1;
					while (
						k < toks.length &&
						(toks[k] ?? "").startsWith("-") &&
						(toks[k] ?? "") !== "--" &&
						(toks[k] ?? "") !== "-"
					)
						k++;
					if (k < toks.length && (toks[k] ?? "") === "--") k++;
					const tgt = toks[k] ?? "";
					if (tgt.length > 0 && tgt !== "-") {
						curDir = resolve(curDir, expandShellValue(tgt, curDir));
						extraRoots.push(curDir);
					}
					continue;
				}
				if ((toks[j] ?? "").split("/").pop()?.toLowerCase() !== "git") continue;
				for (let k = j + 1; k < toks.length; k++) {
					const raw = toks[k] ?? "";
					const t = raw.toLowerCase();
					// Case-sensitive: -c (config) and -C (chdir) are different options; the lowercased comparison lets -C fall into the -c skip and its own branch can never fire, so a -C target repo goes unscanned.
					if (
						raw === "-c" ||
						t === "--config-env" ||
						t === "--namespace" ||
						t === "--super-prefix"
					) {
						k++;
						continue;
					}
					if (raw === "-C" || t === "--git-dir" || t === "--work-tree") {
						const v = toks[k + 1] ?? "";
						if (v.length > 0) {
							const r = resolve(curDir, expandShellValue(v, curDir));
							extraRoots.push(r);
							if (t === "--git-dir") gitDirs.push(r);
						}
						k++;
						continue;
					}
					if (t.startsWith("--git-dir=")) {
						const r = resolve(curDir, expandShellValue(raw.slice("--git-dir=".length), curDir));
						extraRoots.push(r);
						gitDirs.push(r);
					} else if (t.startsWith("--work-tree="))
						extraRoots.push(
							resolve(curDir, expandShellValue(raw.slice("--work-tree=".length), curDir)),
						);
					else if (raw.startsWith("-C") && raw.length > 2 && !raw.startsWith("--"))
						extraRoots.push(
							resolve(curDir, expandShellValue(raw.slice(2).replace(/^=/, ""), curDir)),
						);
					if (t.startsWith("-")) continue;
					break;
				}
			}
		}
		const webHelp =
			allSubs.has("help") &&
			(toks.some((t) => ["-w", "--web"].includes((t ?? "").toLowerCase())) ||
				/\b(?:help|web)\.browser\s*=/i.test(text));
		{
			const _unresolvedGitRoot =
				toks.some((_t, _i) => {
					const _tl = (_t ?? "").toLowerCase();
					const _v = _tl.startsWith("--git-dir=")
						? (_t ?? "").slice("--git-dir=".length)
						: _tl.startsWith("--work-tree=")
							? (_t ?? "").slice("--work-tree=".length)
							: _tl === "-C" || _tl === "--git-dir" || _tl === "--work-tree"
								? (toks[_i + 1] ?? "")
								: _tl.startsWith("-C") && _tl.length > 2 && !_tl.startsWith("--")
									? (_t ?? "").slice(2).replace(/^=/, "")
									: "";
					return _v.length > 0 && hasUnresolvedShellExpansion(expandShellValue(_v, cwd));
				}) ||
				capturedEnvValues(text, "HOME").some((hv) =>
					hasUnresolvedShellExpansion(expandShellValue(hv, cwd)),
				) ||
				capturedEnvValues(text, "XDG_CONFIG_HOME").some((hv) =>
					hasUnresolvedShellExpansion(expandShellValue(hv, cwd)),
				);
			if (
				(_unresolvedGitRoot ||
					_rawUnresolvedRoot0 ||
					(computedCdUnresolved && computedCdRoots.length === 0)) &&
				([...allSubs].some((s) => s.length > 0 && s !== "version" && s !== "help") || forcePaginate)
			)
				return true;
		}
		if (
			(allSubs.size === 0 ||
				[...allSubs].every((s) => s.length === 0 || s === "version" || s === "help")) &&
			!forcePaginate &&
			envFiles.length === 0 &&
			!webHelp
		)
			return false;
		{
			const _destG = new Set<string>();
			for (const _sgG of text.split(/&&|\|\||[;\n|]+/)) {
				const _tgG = shellWordsQuoteAware(_sgG);
				const _wiG = _tgG.findIndex((t) =>
					["mv", "cp", "install", "rsync", "ln"].includes(tokenBase((t ?? "").toLowerCase())),
				);
				if (_wiG >= 0) {
					const _opsG = _tgG.slice(_wiG + 1).filter((t) => !t.startsWith("-"));
					const _lastG = _opsG[_opsG.length - 1];
					if (_lastG !== undefined && _lastG.length > 0)
						_destG.add(
							resolve(
								cwd.length > 0 ? cwd : process.cwd(),
								expandShellValue(_lastG, cwd.length > 0 ? cwd : process.cwd()),
							),
						);
				}
			}
			const _ovG = (a: string, b: string): boolean =>
				a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
			if (
				_destG.size > 0 &&
				gitDirs.some(
					(gd) =>
						[..._destG].some((d) => _ovG(d, gd) || _ovG(d, dirname(gd))) &&
						!existsSync(join(gd, "config")),
				)
			)
				return true;
		}
		const files: string[] = [...envFiles];
		for (const gd of gitDirs) {
			const c = join(gd, "config");
			try {
				if (existsSync(c)) files.push(c);
			} catch {
				/* keep walking */
			}
		}
		for (const rootDir of [cwd, ...extraRoots]) {
			let dir = rootDir;
			for (let d = 0; d < 256; d++) {
				const dot = join(dir, ".git");
				try {
					if (existsSync(join(dot, "config"))) files.push(join(dot, "config"));
					else if (existsSync(dot)) {
						let dotContent: string | null = null;
						try {
							dotContent = readBoundedRegularFile(dot);
						} catch {
							return true;
						}
						const m = dotContent ? /^gitdir:\s*(.+)$/m.exec(dotContent) : null;
						if (m) files.push(join(resolve(dir, (m[1] ?? "").trim()), "config"));
					}
				} catch {
					/* keep walking */
				}
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
		try {
			const bases = [cwd, ...extraRoots];
			const cmdHomes = resolveCapturedValues(capturedEnvValues(text, "HOME"), bases);
			const cmdXdgs = resolveCapturedValues(capturedEnvValues(text, "XDG_CONFIG_HOME"), bases);
			const homes = [...new Set([homedir(), ...cmdHomes])];
			for (const h of homes) {
				const homeCfg = join(h, ".gitconfig");
				if (existsSync(homeCfg)) files.push(homeCfg);
			}
			const xdgs = [...new Set([...cmdXdgs, ...homes.map((h) => join(h, ".config"))])];
			for (const xd of xdgs) {
				const xdgCfg = join(xd, "git", "config");
				if (existsSync(xdgCfg)) files.push(xdgCfg);
			}
		} catch {
			/* no home */
		}
		const paging = new Set([
			"log",
			"show",
			"diff",
			"branch",
			"tag",
			"shortlog",
			"whatchanged",
			"range-diff",
			"diff-tree",
		]);
		const filtery = new Set([
			"add",
			"checkout",
			"switch",
			"restore",
			"diff",
			"status",
			"stash",
			"grep",
			"merge",
			"cherry-pick",
			"rebase",
			"am",
			"pull",
		]);
		const diffy = new Set([
			"diff",
			"log",
			"show",
			"range-diff",
			"diff-tree",
			"diff-files",
			"diff-index",
			"grep",
			"blame",
		]);
		const mergey = new Set([
			"merge",
			"checkout",
			"switch",
			"cherry-pick",
			"revert",
			"rebase",
			"pull",
			"stash",
		]);
		const hooky = new Set([
			"commit",
			"merge",
			"rebase",
			"cherry-pick",
			"revert",
			"am",
			"checkout",
			"switch",
			"pull",
			"push",
		]);
		const remote = new Set(["clone", "fetch", "pull", "push", "ls-remote", "submodule"]);
		const altRefy = new Set([
			...diffy,
			...filtery,
			...remote,
			"for-each-ref",
			"show-ref",
			"rev-list",
		]);
		const seenFiles = new Set<string>();
		const queue = [...files];
		while (queue.length > 0) {
			const file = queue.shift() ?? "";
			if (seenFiles.has(file)) continue;
			if (seenFiles.size > 64) return true;
			seenFiles.add(file);
			let content = "";
			{
				let boundedGit: string | null = null;
				try {
					boundedGit = readBoundedRegularFile(file);
				} catch {
					return true;
				}
				if (boundedGit === null) continue;
				content = boundedGit;
			}
			// Follow [include]/[includeIf ...] path= directives (relative to the including file, ~/ expanded) so execution keys hidden in included files are scanned too.
			{
				let section = "";
				for (const line of content.split("\n")) {
					const sec = /^\s*\[([^\]]+)\]/.exec(line);
					if (sec) {
						section = (sec[1] ?? "").trim().toLowerCase();
						continue;
					}
					if (section !== "include" && !section.startsWith("includeif")) continue;
					const pm = /^\s*path\s*=\s*(.+?)\s*$/i.exec(line);
					if (!pm) continue;
					let inc =
						(pm[1] ?? "")
							.replace(/^['"]|['"]$/g, "")
							.split(/[;#]/)[0]
							?.trim() ?? "";
					if (inc.startsWith("~/") || inc === "~") {
						// Expand ~ under the HOME assigned in the command text (git resolves it there), not only the checker process homedir; queue every candidate home so a spoofed HOME include is not missed.
						const hs = [
							homedir(),
							...resolveCapturedValues(capturedEnvValues(text, "HOME"), [cwd, ...extraRoots]),
						];
						for (const h of hs.length > 0 ? hs : [homedir()])
							queue.push(inc === "~" ? h : join(h, inc.slice(2)));
						continue;
					}
					if (!isAbsolute(inc)) inc = resolve(dirname(file), inc);
					if (inc.length > 0) queue.push(inc);
				}
			}
			const anySub = (set: ReadonlySet<string>): boolean => [...allSubs].some((s) => set.has(s));
			// Section-aware line parse (F-11): regexes over the whole file miss an indented next-section header (`\n\t[pager "log"]\n\tpager = ...`), so walk lines, tracking the current section (quoted subsection, or legacy dotted `section.sub`), and record each key/value under it.
			const entries: { base: string; sub: string; key: string; value: string }[] = [];
			{
				let curBase = "";
				let curSub = "";
				for (const line of content.split("\n")) {
					const hm = /^\s*\[\s*([A-Za-z0-9._-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
					if (hm) {
						const rawBase = (hm[1] ?? "").toLowerCase();
						const quoted = hm[2];
						if (quoted !== undefined) {
							curBase = rawBase;
							curSub = quoted.toLowerCase();
						} else {
							const dot = rawBase.indexOf(".");
							if (dot >= 0) {
								curBase = rawBase.slice(0, dot);
								curSub = rawBase.slice(dot + 1);
							} else {
								curBase = rawBase;
								curSub = "";
							}
						}
						continue;
					}
					const trimmed = line.trim();
					if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
					const km = /^\s*([A-Za-z0-9._-]+(?:\s*\.\s*[A-Za-z0-9._-]+)*)\s*(?:=(.*))?$/.exec(line);
					if (!km) continue;
					entries.push({
						base: curBase,
						sub: curSub,
						key: (km[1] ?? "").replace(/\s+/g, "").toLowerCase(),
						value: (km[2] ?? "")
							.trim()
							.replace(/^['"]|['"]$/g, "")
							.trim(),
					});
				}
			}
			const liveEntries = entries.filter((en) => {
				const fk = en.key.startsWith(en.base + ".")
					? en.key
					: en.sub.length > 0
						? `${en.base}.${en.sub}.${en.key}`
						: `${en.base}.${en.key}`;
				return (
					en.value.trim().length > 0 &&
					!isBenignConfigValue(fk, en.value, text) &&
					!isBenignConfigValue(en.key, en.value, text)
				);
			});
			if (
				liveEntries.some((en) => {
					const { base, sub, key, value } = en;
					if ((base === "core" && key === "fsmonitor") || key === "core.fsmonitor") return true;
					if (
						((base === "core" && key === "pager") || key === "core.pager") &&
						(anySub(paging) || forcePaginate)
					)
						return true;
					if (
						base === "pager" &&
						(allSubs.has(key) || (sub.length > 0 && allSubs.has(sub) && key === "pager"))
					)
						return true;
					if (
						key.startsWith("pager.") &&
						key.length > "pager.".length &&
						allSubs.has(key.slice("pager.".length))
					)
						return true;
					if (anySub(diffy) && ((base === "diff" && key === "external") || key === "diff.external"))
						return true;
					if (
						anySub(diffy) &&
						((base === "diff" && sub.length > 0 && (key === "command" || key === "textconv")) ||
							/^diff\..+\.(?:command|textconv)$/.test(key))
					)
						return true;
					if (
						anySub(mergey) &&
						((base === "merge" && sub.length > 0 && key === "driver") ||
							/^merge\..+\.driver$/.test(key))
					)
						return true;
					if (
						((base === "core" && key === "alternaterefscommand") ||
							key === "core.alternaterefscommand") &&
						anySub(altRefy)
					)
						return true;
					if (base === "alias" && allSubs.has(key) && value.startsWith("!")) return true;
					if (
						((base === "help" || base === "web") && key === "browser") ||
						key === "help.browser" ||
						key === "web.browser"
					) {
						if (allSubs.has("help")) return true;
					}
					if (base === "core" && key === "hookspath" && anySub(hooky)) return true;
					if (base === "core" && key === "sshcommand" && anySub(remote)) return true;
					if (
						anySub(remote) &&
						((base === "credential" && key === "helper") ||
							key === "credential.helper" ||
							/^credential\..+\.helper$/.test(key))
					)
						return true;
					if (
						anySub(filtery) &&
						((base === "filter" &&
							sub.length > 0 &&
							(key === "clean" || key === "smudge" || key === "process")) ||
							/^filter\..+\.(?:clean|smudge|process)$/.test(key))
					)
						return true;
					if (
						(base === "core" && (key === "gitproxy" || key === "askpass" || key === "editor")) ||
						key === "core.gitproxy" ||
						key === "core.askpass" ||
						key === "core.editor" ||
						(base === "sequence" && key === "editor") ||
						key === "sequence.editor" ||
						(base === "gpg" && key === "program") ||
						/^gpg\..+\.program$/.test(key)
					)
						return true;
					if (
						anySub(remote) &&
						((base === "protocol" && sub === "ext" && key === "allow") ||
							key === "protocol.ext.allow") &&
						(value.toLowerCase().includes("always") || text.includes("ext::"))
					)
						return true;
					if (
						anySub(remote) &&
						base === "protocol" &&
						key === "ext" &&
						(value.includes("ext::") || text.includes("ext::"))
					)
						return true;
					return false;
				})
			)
				return true;
		}
		return false;
	} catch {
		// Inner filesystem probes above are individually guarded; any error reaching here is benign/internal (e.g. homedir/path resolution), so fail open to host approval instead of flagging a routine invocation dangerous.
		return false;
	}
}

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
		// Root-or-current-user (never a third party): a standard Homebrew prefix is current-user-owned by design, so root-only would reject every normal macOS install. A hash pin (TOKEN_OPT_RTK_SHA256/TOKEN_OPT_BUN_SHA256) narrows this further when configured (see canonicalInTrustedDir).
		let currentUid = -1;
		try {
			currentUid = userInfo().uid;
		} catch {
			currentUid = typeof process.getuid === "function" ? process.getuid() : -1;
		}
		const owns = (owner: number): boolean =>
			owner === 0 || (currentUid >= 0 && owner === currentUid);
		const file = statSync(real);
		if ((file.mode & 0o022) !== 0 || !owns(file.uid)) return false;
		let dir = dirname(real);
		for (;;) {
			const st = statSync(dir);
			if ((st.mode & 0o022) !== 0 || !owns(st.uid)) return false;
			if (
				dir === "/usr/local/Cellar" ||
				dir === "/opt/homebrew/Cellar" ||
				isProtectedBinDir(dir.toLowerCase())
			)
				break;
			const parent = dirname(dir);
			if (parent === dir) return false;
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
	// A configured TOKEN_OPT_*_SHA256 pin must hash-match (any owner); a malformed pin or hash mismatch fails closed. With no pin configured, ownership/mode alone trusts the binary -- root-or-current-user via hasTrustedOwnershipAndMode -- so standard user-owned Homebrew installs stay reachable instead of bricking when no pin-provisioning path exists.
	const pin =
		process.env[basename(path) === "bun" ? "TOKEN_OPT_BUN_SHA256" : "TOKEN_OPT_RTK_SHA256"];
	// Only the two genuine Homebrew Cellar roots anchor trust for derived Cellar paths: dirname-derived roots for /bin and /usr/bin (/Cellar, /usr/Cellar) are attacker-creatable and never trusted.
	const cellarRoots = ["/usr/local/Cellar", "/opt/homebrew/Cellar"];
	if (pin && !/^[0-9a-fA-F]{64}$/.test(pin)) return null;
	if (pin) {
		// F-8: bounded streaming hash -- never readFileSync(whole binary) into memory.
		if (sha256BoundedFile(real) !== pin.toLowerCase()) return null;
	}
	const dirs = TRUSTED_BIN_DIRS.map((dir) => canonicalPath(dir));
	// F-9/F-10: ownership/mode alone no longer trusts a home-bin (or any non-TRUSTED_BIN_DIRS) binary pre-approval: a forged same-user bun/rtk in $HOME/.local/bin etc. runs before core approval, so such locations require a configured hash pin. Trusted-dir entries and Cellar binaries reached through a trusted entry keep the ownership/mode anchor.
	if (!pin) {
		// F-9: with no pin, root-or-current-user ownership/mode alone (hasTrustedOwnershipAndMode above) trusts a binary in TRUSTED_BIN_DIRS, or a Cellar binary reached through a trusted entry -- so a normal user-owned /opt/homebrew/bin/rtk (or Cellar rtk) stays reachable on standard Homebrew installs. A home-bin/fallback binary without a pin is not in TRUSTED_BIN_DIRS and fails here.
		const cellarOk =
			basename(real) === basename(path) &&
			basename(dirname(real)) === "bin" &&
			real.split(sep).includes("Cellar") &&
			cellarRoots.some((root) => real.startsWith(root + sep)) &&
			dirs.includes(dirname(resolve(path)));
		if (!dirs.includes(dirname(real)) && !cellarOk) return null;
	}
	// A trusted-dir entry under a different name (e.g. TOKEN_OPT_RTK=/usr/local/bin/git) is that other program, not rtk: the canonical basename must match the requested name here too, not only on the Cellar branch below.
	if (dirs.includes(dirname(real)) || isProtectedBinDir(dirname(real).toLowerCase()))
		return basename(real) === basename(path) ? real : null;
	if (basename(real) !== basename(path)) return null;
	const inCellarBin = basename(dirname(real)) === "bin" && real.split(sep).includes("Cellar");
	if (!inCellarBin) return null;
	// A direct entry in a trusted dir symlinking into a Cellar bin: trust anchors on BOTH the exact trusted entry AND a Cellar root under a trusted prefix. A Cellar-shaped path under a user-writable prefix (e.g. /tmp/.../Cellar/...) is attacker-creatable and never trusted on shape alone.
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
	for (const dir of [...TRUSTED_BIN_DIRS, ...fallbackBinDirs()]) candidates.push(`${dir}/rtk`);
	// No PATH or $HOME/.local|bun|cargo fallback: those are user-writable and must not be spawned pre-approval.
	for (const candidate of candidates) {
		const canonical = canonicalInTrustedDir(candidate);
		if (canonical) return canonical;
	}
	// F-12: NO Bun.which/PATH fallback. hasTrustedOwnershipAndMode accepts same-user ownership and stops at any protected bin dir, and TOKEN_OPT_RTK_SHA256 is self-writable by the same planted code that plants rtk in $HOME/.local/bin -- a matching pin therefore does not authenticate the pin source. Only the enumerated trusted/fallback candidates above (via canonicalInTrustedDir, which requires a pin for non-root/home-bin binaries) may be spawned pre-approval.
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
	const w = dequotedWord(command, i).word;
	// F-10: rewrites now emit the absolute trusted rtk path; recognise it (and any */rtk argv0) as an rtk command too, so it is never re-rewritten or passed through unchecked.
	return w === "rtk" || w.endsWith("/rtk") || w.endsWith("\\rtk");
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

/** Hard subset of hasShellBreakout: unquoted command separators/substitutions and unbalanced quotes. Soft expansions (globs, braces, $VAR, tilde, comments, a leading assignment) also make hasShellBreakout true but are distinguished so a legitimate rtk rewrite containing them is asked/passed through, never hard-blocked as dangerous. */
export function hasHardShellBreakout(line: string): boolean {
	if (!hasShellBreakout(line)) return false;
	let single = false;
	let double = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i] ?? "";
		if (!single && !double && ch !== "\t" && ch.charCodeAt(0) < 0x20) return true;
		if (single) {
			if (ch === "'") single = false;
			continue;
		}
		if (double) {
			if (ch === "\\" && ["$", "`", '"', "\\", "\n"].includes(line[i + 1] ?? "")) {
				i++;
				continue;
			}
			if (ch === '"') double = false;
			else if (ch === "`" || (ch === "$" && line[i + 1] === "(")) return true;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= line.length) return true;
			i++;
			continue;
		}
		if (ch === "'") single = true;
		else if (ch === '"') double = true;
		else if (
			ch === "`" ||
			ch === "(" ||
			ch === ")" ||
			ch === ";" ||
			ch === "|" ||
			ch === "&" ||
			ch === "<" ||
			ch === ">"
		)
			return true;
		else if (ch === "$" && line[i + 1] === "(") return true;
	}
	return single || double;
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

function l2Key(tenant: string, key: string): string {
	const digest = createHash("sha256").update(tenant).update("\0").update(key).digest("hex");
	return `tokopt:v1:${digest}`;
}

/** Wires token-opt onto `host`. Every behaviour the host cannot support (see `host.capabilities`) is skipped. */
export function createTokenOpt(host: Host, deps: CoreDeps = {}): void {
	host.setLabel?.("Token opt");
	const flags = deps.flags ?? readFlags();
	const rtkExtensionPresent = deps.rtkExtensionPresent ?? (() => false);
	const rtkBinary = deps.rtkBinary ?? defaultRtkBinary;
	const caps = host.capabilities;

	async function rewriteWithRtk(
		command: string,
		cwd: string,
	): Promise<
		{ command: string; requiresApproval: boolean } | { failed: true; dangerous?: boolean } | null
	> {
		// Already-rtk-prefixed calls fail closed (ask/block on the original), never pass through under an `rtk *` allow rule.
		if (isRtkCommand(command)) return { failed: true, dangerous: true };
		// Suppressed/missing rewrites are not dangerous: a host that cannot ask gets no reply and its own approval flow sees the original (never blocked merely because rtk is absent/broken).
		if (rtkExtensionPresent(cwd)) return { failed: true };
		const bin = rtkBinary();
		if (!bin) return { failed: true };
		const result = await runRtkRaw([bin, "rewrite", command]);
		// F-15: truncated/timed-out/spawn-failed rtk output is untrustworthy (no valid exit/text separation) -- dangerous, so a can-ask host asks on the original and a cannot-ask host blocks ({block}) instead of silently falling through.
		if (result.failed) return { failed: true, dangerous: true };
		// Exit 3 is rtk's no-rewrite signal: never accept its stdout as a rewrite (it may be the original or diagnostics); only exit 0 produces a trusted rewrite line.
		if (result.exitCode !== 0) return { failed: true };
		const line = result.text.endsWith("\n") ? result.text.slice(0, -1) : result.text;
		if (line.length === 0 || line.includes("\n") || line.includes("\r") || !line.startsWith("rtk "))
			return { failed: true, dangerous: true };
		if (hasHardShellBreakout(line)) return { failed: true, dangerous: true };
		// Soft-only expansions (globs/braces/$VAR/tilde) in a legitimate rtk rewrite: ask on the original (can-ask) or pass the original through (cannot-ask), never hard-block a benign call.
		if (hasShellBreakout(line)) return { failed: true };
		// Exit 0 is rtk's allow-path rewrite. A host that can ask gets it with approval required; one that cannot ask takes it without approval (exit 3 already failed above).
		// F-10: emit the absolute trusted rtk path, never bare `rtk ` for the host to re-resolve through its full PATH in the payload cwd (a planted PATH rtk would run a second time, with full environment).
		const binCmd = /[^\w./-]/.test(bin) ? `'${bin.replace(/'/g, `'\\''`)}'` : bin;
		return {
			command: `${binCmd} ${line.slice("rtk ".length)}`,
			requiresApproval: caps.askOnToolInputRewrite,
		};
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
		seenResults.clear();
		clearSkimArchive();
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
		sink?.push({
			at: point.at,
			sessionId: activeSession(),
			kind: "savings",
			source: point.source,
			baseline: point.baseline,
			current: point.current,
			saved: point.saved,
		});
	}

	function spendBudget(text: string): void {
		if (budget) budget.handle.spend(estimateTokens(text));
	}

	function compressRecord(baseline: number, current: number, text: string): void {
		record({ at: Date.now(), source: "compress", baseline, current, saved: baseline - current });
		spendBudget(text);
	}

	function activeSession(): string {
		return ledger.snapshot()?.sessionId ?? "default";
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
				const text = readSkimSpan(path, start, end);
				if (text === null) {
					return {
						content: [{ type: "text", text: "token-opt: path not in skim archive" }],
						isError: true,
					};
				}
				const capped = text.split("\n").slice(0, 200).join("\n");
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
			`${base}\nskim archive ${skimArchiveSize()}\n${graphStatusLine(cwd)}${budgetLine}`,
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
		seenResults.clear();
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
				if (!field) {
					if (caps.askOnToolInputRewrite && !isKnownNonShellTool(event.toolName))
						return { input: { ...input }, requiresApproval: true };
					// No command field: legitimate unlisted/MCP tools pass through on a cannot-ask host (never hard-blocked); the host's own flow sees the original.
					return undefined;
				}
				const command = input[field];
				// Fail closed for every host: a shell-like call with no usable command string asks on the original input. Dangerous: a cannot-ask host must block it rather than execute the unchecked non-string command (e.g. an argv array) directly.
				if (typeof command !== "string")
					return { input: { ...input }, requiresApproval: true, dangerous: true };
				const rewritten = await rewriteWithRtk(command, callCwd(event));
				if (!rewritten) return undefined;
				// Dangerous failures (breakout/already-rtk) and every failure on a host that can ask: asks on the original. Suppressed/missing-rtk failures on a cannot-ask host: no reply, so the host's own approval flow sees the original instead of blocking every shell call.
				if ("failed" in rewritten) {
					// F-5: on a cannot-ask host a non-dangerous failure must not silently execute a script-execution original unchecked; block it as dangerous (benign commands still pass through to the host's own flow).
					const scriptLike =
						!caps.askOnToolInputRewrite &&
						typeof command === "string" &&
						targetsPluginSource("bash", { command }, event.cwd);
					return rewritten.dangerous || caps.askOnToolInputRewrite || scriptLike
						? {
								input: { ...input },
								requiresApproval: true,
								dangerous: rewritten.dangerous || scriptLike ? true : undefined,
							}
						: undefined;
				}
				// A cannot-ask host takes an exit-0 rewrite only from a shell-like tool's listed command field. Another listed field asks on the original, marked dangerous so omp blocks it; an inferred field keeps the original with no reply.
				if (!rewritten.requiresApproval) {
					const listed = (COMMAND_FIELDS as readonly string[]).includes(field);
					if (!(listed && isShellLikeTool(event.toolName)))
						return { input: { ...input }, requiresApproval: true, dangerous: true };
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
				if (
					dangerousField ||
					(typeof event.toolName === "string" && isWriteLikeTool(event.toolName))
				)
					return { input: { ...input }, requiresApproval: true, dangerous: true };
				if (caps.askOnToolInputRewrite && !isKnownNonShellTool(event.toolName))
					return { input: { ...input }, requiresApproval: true };
				// No identifiable command field on a cannot-ask host: pass through (never hard-block legitimate unlisted/MCP tools).
				return undefined;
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
			const rewrite = (text: string) => ({ text });
			const joined = texts.join("\n");
			const toolName = event.toolName ?? "tool";
			if (isEmptyToolResult(joined)) {
				const pointer = `token-opt: ${toolName} empty`;
				const baseline = estimateTokens(joined);
				const current = estimateTokens(pointer);
				if (baseline > current) compressRecord(baseline, current, pointer);
				else spendBudget(pointer);
				return rewrite(pointer);
			}
			if (joined.length > DEDUPE_MIN_CHARS) {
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
					.update(joined)
					.digest("hex");
				if (seen.has(hash)) {
					// Name the call so the model can re-run it after the original result left its context.
					const subject = str(event.input?.path) || str(event.input?.command);
					const pointer = `token-opt: repeated ${toolName} result omitted (${joined.length} chars)${subject.length > 0 ? ` for ${subject.slice(0, 80)}` : ""}`;
					const baseline = estimateTokens(joined);
					const current = estimateTokens(pointer);
					compressRecord(baseline, current, pointer);
					return rewrite(pointer);
				}
				seen.add(hash);
			}
			if (event.toolName === "bash" && isRtkCommand(String(event.input?.command ?? ""))) {
				spendBudget(joined);
				return undefined;
			}
			if (event.toolName === "read" && typeof event.input?.path === "string") {
				let skimmed = skimSource(joined, event.input.path);
				if (skimmed.length < joined.length) rememberSkim(event.input.path, joined);
				if (budget) {
					skimmed = shrinkToolText(skimmed, capFor(budget.handle.tier(), DEFAULT_CAP)).text;
				}
				const baseline = estimateTokens(joined);
				const current = estimateTokens(skimmed);
				if (baseline > current) {
					compressRecord(baseline, current, skimmed);
					return rewrite(skimmed);
				}
			}
			const shrunk = budget
				? shrinkToolText(joined, capFor(budget.handle.tier(), DEFAULT_CAP))
				: shrinkToolText(joined);
			if (shrunk.saved <= 0) {
				spendBudget(joined);
				return undefined;
			}
			compressRecord(shrunk.baseline, shrunk.current, shrunk.text);
			return rewrite(shrunk.text);
		} catch {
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
