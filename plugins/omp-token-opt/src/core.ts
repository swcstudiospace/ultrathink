import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BoundedSet } from "./bounded-set.ts";
import { capFor, createSessionBudget, parseSessionBudget, type SessionBudget } from "./budget.ts";
import { DEFAULT_CAP, shrinkToolText } from "./compress.ts";
import { normalizeOutput, shapeAndShrink } from "./shape.ts";
import { estimateTokens } from "./estimate.ts";
import { type Flags, readFlags } from "./flags.ts";
import {
	clearSkimArchive,
	dropSkimEntry,
	liveSkimKeys,
	readSkimSpan,
	rememberSkim,
	skimArchiveSize,
	skimSpanReachesEnd,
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

async function runRtk(argv: string[], cwd?: string): Promise<string | null> {
	const killer = new AbortController();
	const timer = setTimeout(() => killer.abort(), RTK_TIMEOUT_MS);
	try {
		const proc = Bun.spawn(argv, {
			cwd,
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			signal: killer.signal,
		});
		const { text: stdout, truncated } = await readStream(proc.stdout, 65_536);
		const exitCode = await proc.exited;
		// A clipped output is incomplete: a clipped rewrite is a different command, and clipped JSON cannot parse.
		if (truncated || exitCode !== 0) return null;
		return stdout;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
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
	const rtkBinary = deps.rtkBinary ?? (() => Bun.which("rtk"));
	const caps = host.capabilities;

	async function rewriteWithRtk(command: string, cwd: string): Promise<string | null> {
		if (command.trimStart().startsWith("rtk ")) return null;
		if (rtkExtensionPresent(cwd)) return null;
		const bin = rtkBinary();
		if (!bin) return null;
		const stdout = await runRtk([bin, "rewrite", command], cwd);
		if (stdout === null) return null;
		const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
		if (line.length === 0 || line.includes("\n") || !line.startsWith("rtk ")) return null;
		return line;
	}

	async function readRtkTotalSaved(): Promise<number | null> {
		if (!caps.inProcess) return null;
		const bin = rtkBinary();
		if (!bin) return null;
		const stdout = await runRtk([bin, "gain", "--all", "--format", "json"]);
		return stdout === null ? null : parseRtkTotalSaved(stdout);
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
	// Per-instance random namespace: the skim archive is module-global, so two
	// instances in one process must not mint the same predictable recovery keys.
	const instanceNamespace = randomBytes(8).toString("hex");
	/** Live recovery keys emitted in visible text, with expiry mirroring the
	 * skim archive TTL. Keys are pruned against the archive on every use, so
	 * expiry/eviction (8 per owner, 64 global) bounds this map in step with
	 * the archive instead of growing for the whole session (F-20). */
	const liveRecoveryKeys = new Map<
		string,
		{ expiresAt: number; armed: boolean; origin: string }
	>();
	/** Set only by the user's own `/token-opt recover` command (F-28). */
	let recoveryConfirmed = false;
	const LIVE_RECOVERY_MAX = 8;
	const LIVE_RECOVERY_TTL_MS = 15 * 60 * 1000;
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
		// Capture both owners before installing the new session: the previous
		// owner's entries must be dropped, and any stale entries for the new
		// session id (from an earlier switch-away-and-back) must not revive.
		const previousOwner = archiveOwner();
		const nextOwner = `${instanceNamespace}:${sessionIdOf(event)}`;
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
		clearSkimArchive(previousOwner);
		if (nextOwner !== previousOwner) clearSkimArchive(nextOwner);
		liveRecoveryKeys.clear();
		recoveryConfirmed = false;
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

	/** Owner token scoping every skim-archive entry this instance writes or reads. */
	function archiveOwner(): string {
		return `${instanceNamespace}:${activeSession()}`;
	}

	/** Drop live keys that expired or whose archive entry was evicted/expired. */
	function pruneLiveRecoveryKeys(): void {
		const now = Date.now();
		const archived = new Set(liveSkimKeys(archiveOwner()));
		for (const [key, live] of [...liveRecoveryKeys]) {
			if (live.expiresAt <= now || !archived.has(key)) liveRecoveryKeys.delete(key);
		}
	}

	/** Track a just-archived key, bounded to the archive's per-owner cap. Keys start dormant (F-28). */
	function trackRecoveryKey(key: string, origin: string): void {
		pruneLiveRecoveryKeys();
		// F-25: rememberSkim may have evicted its own just-added entry (global
		// or per-owner cap); never track a key with no archive entry.
		if (!liveSkimKeys(archiveOwner()).includes(key)) return;
		liveRecoveryKeys.delete(key);
		liveRecoveryKeys.set(key, {
			expiresAt: Date.now() + LIVE_RECOVERY_TTL_MS,
			armed: false,
			origin,
		});
		while (liveRecoveryKeys.size > LIVE_RECOVERY_MAX) {
			const oldest = liveRecoveryKeys.keys().next().value;
			if (oldest === undefined) break;
			liveRecoveryKeys.delete(oldest);
		}
	}

	/** Burn every live key and its archive entry (F-18 structural burn). */
	function burnLiveRecoveryKeys(): void {
		for (const key of [...liveRecoveryKeys.keys()]) {
			liveRecoveryKeys.delete(key);
			dropSkimEntry(key, archiveOwner());
		}
	}

	/**
	 * Burn only armed keys (F-28): pending keys are dormant and unusable, so
	 * an instruction in the emitting result cannot harvest them as the next
	 * call, and ordinary later traffic need not destroy them before the user
	 * confirms recovery.
	 */
	function burnArmedRecoveryKeys(): void {
		for (const [key, live] of [...liveRecoveryKeys]) {
			if (!live.armed) continue;
			liveRecoveryKeys.delete(key);
			dropSkimEntry(key, archiveOwner());
		}
	}

	/** Arm every pending key; only the user's own command calls this (F-28). */
	function armRecoveryKeys(): number {
		pruneLiveRecoveryKeys();
		let armed = 0;
		for (const live of liveRecoveryKeys.values()) {
			if (!live.armed) {
				live.armed = true;
				armed += 1;
			}
		}
		recoveryConfirmed = true;
		return armed;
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
				// Only a still-live, user-armed key this instance tracked may
				// recover (F-18/F-20/F-28): burned, expired, evicted or merely
				// dormant keys fail even if asked for by name. Dormancy breaks
				// the two-stage harvest in which text beside the elided blob
				// instructs read_span as the very next call; the key is also
				// bound to its originating tool result (stored origin).
				pruneLiveRecoveryKeys();
				const live = liveRecoveryKeys.get(path);
				if (!live) {
					return {
						content: [{ type: "text", text: "token-opt: path not in skim archive" }],
						isError: true,
					};
				}
				if (!live.armed) {
					return {
						content: [
							{
								type: "text",
								text: "token-opt: recovery dormant; ask the user to run /token-opt recover",
							},
						],
						isError: true,
					};
				}
				const text = readSkimSpan(path, start, end, archiveOwner());
				if (text === null) {
					liveRecoveryKeys.delete(path);
					return {
						content: [{ type: "text", text: "token-opt: path not in skim archive" }],
						isError: true,
					};
				}
				// Consume only when text was actually returned and the span
				// reaches the end (F-19/F-29): an empty trailing window (e.g.
				// the blank line after a final newline) consumes nothing, so
				// that window can legitimately be served again.
				if (text.length > 0 && skimSpanReachesEnd(path, start, end, archiveOwner())) {
					dropSkimEntry(path, archiveOwner());
					liveRecoveryKeys.delete(path);
				}
				// Never serve raw terminal payloads, even if an entry was
				// archived before normalization-at-write (F-14).
				const visible = normalizeOutput(text);
				const capped = visible.split("\n").slice(0, 200).join("\n");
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
				if (sub === "recover") {
					// The user's own command is the F-28 confirmation that arms
					// dormant recovery keys; no tool result can arm them.
					const armed = armRecoveryKeys();
					notifySafe(ctx, `token-opt: recovery armed (${armed} key(s))`, "info");
					return;
				}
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
		burnLiveRecoveryKeys();
	});

	host.on("turnStart", () => {
		// F-28: a new turn closes any armed window unless the user's own
		// /token-opt recover just confirmed it; dormant keys stay dormant.
		if (recoveryConfirmed) {
			for (const live of liveRecoveryKeys.values()) live.armed = true;
			recoveryConfirmed = false;
		} else {
			burnArmedRecoveryKeys();
		}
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

	// The rtk rewrite spawns a local program and replaces the call's input.
	if (caps.rewriteToolInput && caps.inProcess) {
		host.on("toolCall", async (event) => {
			try {
				// F-24/F-28: any tool call other than read_span itself burns armed keys.
				if (event.toolName !== "read_span") burnArmedRecoveryKeys();
				if (event.toolName !== "bash") return undefined;
				const command = event.input?.command;
				if (typeof command !== "string") return undefined;
				const rewritten = await rewriteWithRtk(command, callCwd(event));
				if (!rewritten) return undefined;
				return { input: { ...event.input, command: rewritten } };
			} catch {
				return undefined;
			}
		});
	}

	host.on("toolResult", (event) => {
		try {
			if (event.toolName === "bash") void refreshRtkDelta();
			pruneLiveRecoveryKeys();
			// F-18: any later tool result burns every live key, regardless of
			// whether it reproduces the key verbatim, encodes it, or merely
			// refers to "the recovery key from the previous result" — content
			// scanning cannot cover paraphrase/encoding, structure can. The
			// emitting result is unaffected (its key is tracked after this
			// burn), and read_span's own results are exempt so pagination
			// windows survive. Legitimate recovery must therefore be the
			// next tool call after emission.
			if (event.toolName !== "read_span") burnArmedRecoveryKeys();
			if (event.isError) return undefined;
			// A host that cannot apply a replacement gets none, and no saving is booked for one.
			if (!caps.rewriteToolResult) return undefined;
			const texts = event.texts;
			if (!Array.isArray(texts) || texts.length === 0) return undefined;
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
			if (
				event.toolName === "bash" &&
				String(event.input?.command ?? "")
					.trimStart()
					.startsWith("rtk ")
			) {
				spendBudget(joined);
				return undefined;
			}
			if (event.toolName === "read" && typeof event.input?.path === "string") {
				// Archive always normalized; the visible skim uses it iff the flag is on.
				const archivedText = normalizeOutput(joined);
				const sourceText = flags.normalizeOutput ? archivedText : joined;
				let skimmed = skimSource(sourceText, event.input.path);
				let skimKey: string | null = null;
				if (skimmed.length < sourceText.length) {
					// Bind recovery to this result: archive under a random token emitted
					// only here, never the predictable file path.
					skimKey = `skim:${randomBytes(16).toString("hex")}`;
				}
				// F-13: shrink first, then append the recovery pointer, so a
				// tight budget cap cannot clip it and silently strand the
				// skimmed text. Mirrors shapeAndShrink's strip/re-append.
				if (budget) {
					skimmed = shrinkToolText(skimmed, capFor(budget.handle.tier(), DEFAULT_CAP)).text;
				}
				if (skimKey !== null && skimmed.replace(/\s+$/, "").length > 0) {
					skimmed = `${skimmed.replace(/\s+$/, "")}\nfull text: read_span path=${skimKey}`;
				} else {
					skimKey = null;
				}
				const baseline = estimateTokens(joined);
				const current = estimateTokens(skimmed);
				if (baseline > current) {
					// Archive only after the cap, and only if the recovery marker
					// verifiably survived it as the final line.
					if (
						skimKey !== null &&
						skimmed.replace(/\s+$/, "").endsWith(`full text: read_span path=${skimKey}`)
					) {
						rememberSkim(skimKey, archivedText, archiveOwner());
						trackRecoveryKey(skimKey, `read:${event.input.path}`);
					}
					compressRecord(baseline, current, skimmed);
					return rewrite(skimmed);
				}
			}
			const safeToolName = toolName.replace(/[^A-Za-z0-9_-]/g, "-") || "tool";
			// Per-result random token only: namespace/session stay in the internal
			// archive owner and are never emitted in the marker.
			const recoveryKey = `result:${safeToolName}:${randomBytes(16).toString("hex")}`;
			const cap = budget ? capFor(budget.handle.tier(), DEFAULT_CAP) : DEFAULT_CAP;
			const shaped = shapeAndShrink(joined, flags, cap, recoveryKey);
			if (shaped.current >= shaped.baseline && shaped.elided === 0) {
				spendBudget(joined);
				return undefined;
			}
			// shapeAndShrink zeroes elided when no marker survived; that is the
			// single archive gate (no redundant re-check here). F-26: a kept
			// marker is honoured even when it pushes current back to baseline.
			if (shaped.elided > 0) {
				rememberSkim(recoveryKey, shaped.archivableText, archiveOwner());
				trackRecoveryKey(
					recoveryKey,
					`${toolName}:${str(event.input?.path) || str(event.input?.command)}`,
				);
			}
			if (shaped.baseline > shaped.current)
				compressRecord(shaped.baseline, shaped.current, shaped.text);
			else spendBudget(shaped.text);
			return rewrite(shaped.text);
		} catch {
			return undefined;
		}
	});

	host.on("messageEnd", (event) => {
		try {
			const message = event.message;
			// F-28: a user/injected message closes an armed window unless the
			// user's own recover command just confirmed it; dormant keys stay dormant.
			if (
				message &&
				typeof message.role === "string" &&
				message.role !== "assistant" &&
				!recoveryConfirmed
			)
				burnArmedRecoveryKeys();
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
