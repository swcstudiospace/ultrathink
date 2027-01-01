// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Supervised sync daemon (ADR-0025, v1.37 phase 185).
 *
 * One component owns freshness end to end: an interval timer, a manual-kick
 * file (`.daemon.notify` inside the KB dir, written by `kb sync
 * --daemon-notify`), and the reconcile-on-startup trigger all funnel into
 * the same single-flight build job. Concurrent triggers coalesce; builders
 * never overlap.
 *
 * Single-flight + lock: the daemon holds `.daemon.lock` inside the KB dir
 * (O_EXCL, mirroring the `<dir>.lock` discipline) with a heartbeat. A second
 * starter whose heartbeat is fresher than `DAEMON_STALE_AFTER_MS` refuses with
 * `DaemonLockError` naming the holder; a stale lock is reclaimed and the
 * reclaim is logged. The lock file never carries secrets, only pid + times.
 *
 * Each run is a full `buildUnifiedIndex` (see `./code-index.ts`) with its
 * atomic swap, so last-known-good is preserved automatically: a failed build
 * leaves the serving DB and its sidecar byte-identical.
 *
 * Failure behavior: consecutive failures back off with jitter up to a stated
 * ceiling; after `maxRetries` consecutive failures the daemon parks with a
 * reason (cause + resume path) and schedules nothing further; never a
 * hot-loop. A builder-lock collision (`CodeIndexLockError`, e.g. a manual run
 * mid-build) is a skip, not a failure: it retries on the next tick. A manual
 * kick unparks.
 *
 * Logging is structured events (`run-start`, `run-done` with SHA/model/counts/
 * duration, `run-fail` with cause + resume path, `parked`, `skip-locked`);
 * build errors are already token-free by the embed/client contract and are
 * capped to one line, so no secrets or file contents reach the log.
 */
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildUnifiedIndex } from "./code-index.ts";
import { createEmbedClient, resolveEmbedConfig } from "./embed.ts";
import { formatProvenance, indexDbPath, readIndexState } from "./lifecycle.ts";
import {
	buildFreshness,
	noteBuildFailure,
	noteBuildParked,
	noteBuildRunStart,
	noteBuildSkippedLocked,
	noteBuildSuccess,
	noteBuildUnparked,
	type BuildFreshness,
} from "./build-node.ts";
import { drainPingsIfWired, type DrainDeps } from "./ping-consumer.ts";

/** A lock older than this (by heartbeat) is stale and reclaimed on start. */
const DAEMON_STALE_AFTER_MS = 5 * 60 * 1000;
/** Default interval between supervised builds when healthy. */
export const DAEMON_DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
/** Consecutive failures before the daemon parks instead of retrying. */
const DAEMON_DEFAULT_MAX_RETRIES = 5;
/** First backoff step; doubles per consecutive failure up to the ceiling. */
const DAEMON_BACKOFF_BASE_MS = 30 * 1000;
/** Upper bound for any single backoff step. */
const DAEMON_BACKOFF_CEILING_MS = 10 * 60 * 1000;
/** How often a running daemon refreshes its lock heartbeat. */
const DAEMON_HEARTBEAT_MS = 30 * 1000;
/** How often the loop re-checks triggers (interval due, notify file, parked). */
const DAEMON_POLL_MS = 15 * 1000;

/** Another daemon holds `.daemon.lock`; the message names the holder. */
export class DaemonLockError extends Error {
	readonly lockPath: string;
	readonly holder: string;
	constructor(lockPath: string, holder: string) {
		super(
			`kb daemon already running (lock ${lockPath} held by ${holder || "unknown holder"}); ` +
				`use \`ultrathink-kb daemon status\` to inspect it, or \`ultrathink-kb daemon stop\` to stop it. ` +
				`If no daemon is running, delete the lock file and retry`,
		);
		this.name = "DaemonLockError";
		this.lockPath = lockPath;
		this.holder = holder;
	}
}

/** Dotfiles inside the KB dir: the sandbox (ProtectSystem=strict, StateDirectory)
 * can only write inside the state dir, so sibling sidecars are undeployable. */
function daemonLockPath(dir: string): string {
	return join(resolve(dir), ".daemon.lock");
}

/** JSON supervision state (failures, parked, last/next run). */
function daemonStatePath(dir: string): string {
	return join(resolve(dir), ".daemon.state.json");
}

/** Manual-kick trigger file, touched by `kb sync --daemon-notify`. */
function daemonNotifyPath(dir: string): string {
	return join(resolve(dir), ".daemon.notify");
}

/** Parsed daemon lock content. Null times mean the lock is unparseable. */
interface DaemonLockInfo {
	pid: number | null;
	startedAt: string;
	heartbeatMs: number | null;
	raw: string;
}

function parseLockField(raw: string, key: string): string | null {
	const match = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(raw);
	if (!match) return null;
	return match[1] ?? null;
}

/** Reads the daemon lock; null when no lock file exists. Never throws. */
export function readDaemonLock(dir: string): DaemonLockInfo | null {
	let raw: string;
	try {
		raw = readFileSync(daemonLockPath(dir), "utf8");
	} catch {
		return null;
	}
	const trimmed = raw.trim().replace(/\s+/g, " ");
	const pidRaw = parseLockField(trimmed, "pid");
	const startedAt = parseLockField(trimmed, "startedAt") ?? "";
	const heartbeatRaw = parseLockField(trimmed, "heartbeat");
	const pid = pidRaw !== null && /^\d+$/.test(pidRaw) ? Number(pidRaw) : null;
	const heartbeatMs =
		heartbeatRaw !== null
			? Date.parse(heartbeatRaw)
			: startedAt
				? Date.parse(startedAt)
				: Number.NaN;
	return {
		pid,
		startedAt,
		heartbeatMs: heartbeatMs !== null && !Number.isNaN(heartbeatMs) ? heartbeatMs : null,
		raw: trimmed.slice(0, 200),
	};
}

function formatLockContent(pid: number, startedAt: string, heartbeat: string): string {
	return `pid=${pid} startedAt=${startedAt} heartbeat=${heartbeat}\n`;
}

interface AcquireDaemonLockOptions {
	now?: () => Date;
	pid?: number;
	staleAfterMs?: number;
}

interface DaemonLockHandle {
	lockPath: string;
	startedAt: string;
	reclaimed: boolean;
	release: () => void;
}

/**
 * Acquires the daemon lock (O_EXCL). A fresh lock throws `DaemonLockError`
 * naming the holder; a lock whose heartbeat is older than `staleAfterMs` is
 * reclaimed (`reclaimed: true`). The fd stays open until `release`.
 */
export function acquireDaemonLock(
	dir: string,
	opts: AcquireDaemonLockOptions = {},
): DaemonLockHandle {
	const now = opts.now ?? (() => new Date());
	const pid = opts.pid ?? process.pid;
	const staleAfterMs = opts.staleAfterMs ?? DAEMON_STALE_AFTER_MS;
	const lockPath = daemonLockPath(dir);
	mkdirSync(dirname(lockPath), { recursive: true });

	const writeContent = (fd: number): string => {
		const startedAt = now().toISOString();
		try {
			writeSync(fd, formatLockContent(pid, startedAt, startedAt));
		} catch {
			// Lock is held regardless; holder info is best-effort.
		}
		return startedAt;
	};

	try {
		const fd = openSync(lockPath, "wx");
		const startedAt = writeContent(fd);
		let released = false;
		return {
			lockPath,
			startedAt,
			reclaimed: false,
			release: () => {
				if (released) return;
				released = true;
				try {
					closeSync(fd);
				} catch {
					// Already closed; still try to unlink below.
				}
				rmSync(lockPath, { force: true });
			},
		};
	} catch (error) {
		const errnoCode = error instanceof Error && "code" in error ? error.code : undefined;
		if (errnoCode !== "EEXIST") throw error;
	}

	const existing = readDaemonLock(dir);
	if (existing !== null && isLockFresh(existing.heartbeatMs, now().getTime(), staleAfterMs)) {
		throw new DaemonLockError(lockPath, existing.raw);
	}
	rmSync(lockPath, { force: true });
	const fd = openSync(lockPath, "wx");
	const startedAt = writeContent(fd);
	let released = false;
	return {
		lockPath,
		startedAt,
		reclaimed: true,
		release: () => {
			if (released) return;
			released = true;
			try {
				closeSync(fd);
			} catch {
				// Already closed; still try to unlink below.
			}
			rmSync(lockPath, { force: true });
		},
	};
}

/**
 * Refreshes the heartbeat only when the lock still names this owner
 * (`pid` + `startedAt` prefix match). Returns false when the lock was lost
 * (reclaimed by another daemon), so the loser stops heartbeating instead of
 * clobbering the new owner's lock.
 */
function refreshDaemonHeartbeat(
	dir: string,
	pid: number,
	startedAt: string,
	now: () => Date = () => new Date(),
): boolean {
	try {
		const current = readFileSync(daemonLockPath(dir), "utf8").trim().replace(/\s+/g, " ");
		if (!current.startsWith(`pid=${pid} startedAt=${startedAt}`)) return false;
		writeFileSync(daemonLockPath(dir), formatLockContent(pid, startedAt, now().toISOString()));
		return true;
	} catch {
		return false;
	}
}

/**
 * Best-effort manual-kick trigger: touches the notify file so a running
 * daemon picks it up on its next poll. Never throws.
 */
export function notifyDaemon(dir: string, now: () => Date = () => new Date()): void {
	try {
		const path = daemonNotifyPath(dir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `notifiedAt=${now().toISOString()}\n`);
	} catch {
		// Best-effort: a failed kick must never fail the sync that sent it.
	}
}

function notifyTimeMs(dir: string): number | null {
	try {
		const atime = statSync(daemonNotifyPath(dir)).mtimeMs;
		return Number.isFinite(atime) ? atime : null;
	} catch {
		return null;
	}
}

/**
 * Backoff for the Nth consecutive failure (1-based): `base * 2^(n-1)` plus up
 * to 20% jitter, capped at `ceilingMs`. Monotonic in `n` before the cap.
 */
export function computeBackoffDelayMs(
	consecutiveFailures: number,
	opts: { baseMs?: number; ceilingMs?: number; random?: () => number } = {},
): number {
	const baseMs = opts.baseMs ?? DAEMON_BACKOFF_BASE_MS;
	const ceilingMs = opts.ceilingMs ?? DAEMON_BACKOFF_CEILING_MS;
	const random = opts.random ?? Math.random;
	const attempt = Math.max(1, Math.floor(consecutiveFailures));
	const exponential = baseMs * 2 ** (attempt - 1);
	const jitter = Math.floor(random() * baseMs * 0.2);
	return Math.min(ceilingMs, exponential + jitter);
}

/** One supervised build attempt, for status disclosure. */
interface DaemonLastRun {
	at: string;
	ok: boolean;
	buildSha: string;
	model: string;
	chunkCount: number;
	docCount: number;
	durationMs: number;
	error?: string;
}

/** Persisted supervision state beside the KB dir. */
export interface DaemonState {
	consecutiveFailures: number;
	parked: boolean;
	parkedReason: string;
	parkedAt: string | null;
	lastRun: DaemonLastRun | null;
	nextRunAt: string | null;
	updatedAt: string;
}

function initialDaemonState(now: () => Date = () => new Date()): DaemonState {
	return {
		consecutiveFailures: 0,
		parked: false,
		parkedReason: "",
		parkedAt: null,
		lastRun: null,
		nextRunAt: null,
		updatedAt: now().toISOString(),
	};
}

/** Reads the supervision state; null when absent or unusable. Never throws. */
export function readDaemonState(dir: string): DaemonState | null {
	try {
		const parsed = JSON.parse(readFileSync(daemonStatePath(dir), "utf8")) as Record<
			string,
			unknown
		>;
		if (
			typeof parsed.consecutiveFailures !== "number" ||
			typeof parsed.parked !== "boolean" ||
			typeof parsed.parkedReason !== "string" ||
			(parsed.parkedAt !== null && typeof parsed.parkedAt !== "string") ||
			(typeof parsed.lastRun !== "object" && parsed.lastRun !== null) ||
			(parsed.nextRunAt !== null && typeof parsed.nextRunAt !== "string") ||
			typeof parsed.updatedAt !== "string"
		) {
			return null;
		}
		return parsed as unknown as DaemonState;
	} catch {
		return null;
	}
}

function writeDaemonState(dir: string, state: DaemonState): void {
	const path = daemonStatePath(dir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(state, null, "\t")}\n`);
}

/** Status snapshot for `daemon status` (text + `--json`). Never throws. */
interface DaemonStatusReport {
	running: boolean;
	holder: string;
	lockPath: string;
	parked: boolean;
	parkedReason: string;
	lastRun: DaemonLastRun | null;
	nextRunAt: string | null;
	intervalMs: number;
	serving: { buildSha: string; builtAt: string; embedModel: string } | null;
	servingLine: string;
	/** The per-repo build node's freshness, from its phase records alone (ULTRATHINK-66). */
	buildNode: BuildFreshness;
}
/** Best-effort holder label from a builder lock error; "" when absent. */
function lockHolderOf(error: unknown): string {
	if (error instanceof Error && "holder" in error) {
		const holder: unknown = error.holder;
		return typeof holder === "string" ? holder : "";
	}
	return "";
}

/** True when a pid is alive (`kill 0` probe). Never throws. */
function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

type StopDaemonAction = "not-running" | "stopping" | "reclaimed";

interface StopDaemonResult {
	action: StopDaemonAction;
	pid: number | null;
	lockPath: string;
}

/**
 * `daemon stop` semantics without killing the caller's own process: no lock
 * means not running; a stale lock is reclaimed; a fresh lock owned by a live
 * pid gets SIGTERM (best-effort); a fresh lock with a dead or unknown pid is
 * reclaimed. Never throws.
 */
export function stopSupervisedDaemon(
	dir: string,
	opts: { now?: () => Date; staleAfterMs?: number } = {},
): StopDaemonResult {
	const lockPath = daemonLockPath(dir);
	const info = readDaemonLock(dir);
	if (info === null) return { action: "not-running", pid: null, lockPath };
	const staleAfterMs = opts.staleAfterMs ?? DAEMON_STALE_AFTER_MS;
	const nowMs = (opts.now ?? (() => new Date()))().getTime();
	const fresh = isLockFresh(info.heartbeatMs, nowMs, staleAfterMs);
	if (!fresh) {
		rmSync(lockPath, { force: true });
		return { action: "reclaimed", pid: info.pid, lockPath };
	}
	if (info.pid !== null && info.pid !== process.pid && isPidAlive(info.pid)) {
		try {
			process.kill(info.pid, "SIGTERM");
		} catch {
			// Best-effort: the operator can SIGKILL after inspecting status.
		}
		return { action: "stopping", pid: info.pid, lockPath };
	}
	if (info.pid !== null && info.pid !== process.pid && !isPidAlive(info.pid)) {
		rmSync(lockPath, { force: true });
		return { action: "reclaimed", pid: info.pid, lockPath };
	}
	return { action: "stopping", pid: info.pid, lockPath };
}

/**
 * A heartbeat counts as fresh when it is missing/unparseable (fail closed:
 * refuse) or newer than `staleAfterMs`.
 */
function isLockFresh(heartbeatMs: number | null, nowMs: number, staleAfterMs: number): boolean {
	if (heartbeatMs === null) return true;
	return nowMs - heartbeatMs <= staleAfterMs;
}

/** Status snapshot for `daemon status` (text + `--json`). Never throws. */
interface DaemonStatusSnapshotOptions {
	now?: () => Date;
	staleAfterMs?: number;
	intervalMs?: number;
}

export function daemonStatus(
	dir: string,
	opts: DaemonStatusSnapshotOptions = {},
): DaemonStatusReport {
	const nowMs = (opts.now ?? (() => new Date()))().getTime();
	const staleAfterMs = opts.staleAfterMs ?? DAEMON_STALE_AFTER_MS;
	const info = readDaemonLock(dir);
	const fresh = info !== null && isLockFresh(info.heartbeatMs, nowMs, staleAfterMs);
	const state = readDaemonState(dir);
	const serving = readIndexState(dir);
	return {
		running: info !== null && fresh,
		holder: info?.raw ?? "",
		lockPath: daemonLockPath(dir),
		parked: state?.parked ?? false,
		parkedReason: state?.parkedReason ?? "",
		lastRun: state?.lastRun ?? null,
		nextRunAt: state?.nextRunAt ?? null,
		intervalMs: opts.intervalMs ?? DAEMON_DEFAULT_INTERVAL_MS,
		serving,
		servingLine: formatProvenance(serving),
		buildNode: buildFreshness(dir),
	};
}

/** Structured log events; durations/counts/SHAs only, never secrets. */
export type DaemonLogEvent =
	| { event: "daemon-start"; dir: string; reclaimed: boolean; intervalMs: number }
	| { event: "run-start"; dir: string; attempt: number }
	| {
			event: "run-done";
			dir: string;
			buildSha: string;
			model: string;
			chunkCount: number;
			docCount: number;
			durationMs: number;
	  }
	| {
			event: "run-fail";
			dir: string;
			error: string;
			consecutiveFailures: number;
			nextRunAt: string | null;
			resume: string;
	  }
	| { event: "presync-fail"; dir: string; error: string }
	/** KB ping failures (Phase 191 §5): apply failure, incident surfaced, or a receiver reject (separate process, same shape). */
	| { event: "ping-apply-fail"; repo: string; error: string }
	| { event: "ping-incident"; repo: string; error: string }
	| { event: "ping-unwired"; repo: string; error: string }
	| { event: "follow-up-fail"; dir: string; error: string }
	| { event: "ping-reject"; repo: string; code: string }
	| { event: "skip-locked"; dir: string; holder: string; nextRunAt: string }
	| { event: "parked"; dir: string; reason: string; resume: string }
	| { event: "unparked"; dir: string; trigger: string }
	| { event: "daemon-stop"; dir: string };

type DaemonLogger = (event: DaemonLogEvent) => void;

function defaultLogger(event: DaemonLogEvent): void {
	process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

/** One-line, capped error text for logs and parked reasons (already token-free by contract). */
function oneLineError(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.replace(/\s+/g, " ").trim().slice(0, 500) || "unknown error";
}

/** Cause-specific resume path for the operator (no-silent-passes rule). */
function resumeHintFor(error: unknown): string {
	const name = error instanceof Error ? error.name : "";
	switch (name) {
		case "EmbedConfigError":
			return "set ULTRATHINK_SUBSTRATE_EMBED_URL (and the Substrate credential) then kick with `kb sync --daemon-notify`";
		case "EmbedNetworkError":
		case "EmbedTimeoutError":
		case "EmbedAuthError":
			return "check the Mac Mini embedding endpoint, then kick with `kb sync --daemon-notify`";
		case "OverBudgetError":
			return "raise the build budgets for this repo scale, then kick with `kb sync --daemon-notify`";
		case "CodeIndexCorruptError":
			return "inspect the serving DB with `bun:sqlite quick_check`, restore last-known-good if needed, then kick";
		default:
			return "inspect the run-fail line, then kick with `kb sync --daemon-notify` or restart the daemon";
	}
}

/** Successful build outcome consumed by status disclosure. */
interface DaemonBuildResult {
	buildSha: string;
	model: string;
	chunkCount: number;
	docCount: number;
}

export type DaemonBuild = () => Promise<DaemonBuildResult>;

interface DefaultDaemonBuildOptions {
	repoRoot: string;
	dbPath?: string;
	env?: Record<string, string | undefined>;
	now?: () => Date;
}

/**
 * Production build: full `buildUnifiedIndex` over `repoRoot` into the KB
 * dir's unified index DB (atomic swap, last-known-good preserved by the
 * builder). Throws typed errors with resume paths; never returns partial.
 */
export async function defaultDaemonBuild(
	dir: string,
	opts: DefaultDaemonBuildOptions,
): Promise<DaemonBuildResult> {
	const dbPath = opts.dbPath ?? indexDbPath(dir);
	const embed = createEmbedClient(resolveEmbedConfig(opts.env ?? process.env));
	const result = await buildUnifiedIndex({
		repoRoot: opts.repoRoot,
		dbPath,
		embed,
		now: opts.now,
	});
	return {
		buildSha: result.state.buildSha,
		model: result.state.model,
		chunkCount: result.chunkCount,
		docCount: result.docCount,
	};
}

interface DaemonOptions {
	dir: string;
	build: DaemonBuild;
	/** Optional pre-build sync (manifest repos); runs before every build cycle, fail-open. */
	presync?: () => Promise<{ changedDocs: number }>;
	/** Ping drain inputs (clone-URL manifest, env for embed and alerts). */
	drain?: Omit<DrainDeps, "log">;
	intervalMs?: number;
	staleAfterMs?: number;
	maxRetries?: number;
	backoffBaseMs?: number;
	backoffCeilingMs?: number;
	heartbeatMs?: number;
	pollMs?: number;
	now?: () => Date;
	pid?: number;
	random?: () => number;
	log?: DaemonLogger;
}

type DaemonRunOutcome =
	| { outcome: "ok"; result: DaemonBuildResult }
	| { outcome: "failed"; error: string }
	| { outcome: "skipped-locked"; holder: string }
	| { outcome: "parked"; reason: string }
	| { outcome: "coalesced" };

/**
 * The supervised single-flight build loop. Triggers (interval due, notify
 * file touched, startup reconcile) funnel into `runOnce`; overlap coalesces
 * into at most one follow-up run.
 */
export class Daemon {
	private readonly dir: string;
	private readonly build: DaemonBuild;
	private readonly presync: DaemonOptions["presync"];
	private readonly drain: DaemonOptions["drain"];
	private readonly intervalMs: number;
	private readonly staleAfterMs: number;
	private readonly maxRetries: number;
	private readonly backoffBaseMs: number;
	private readonly backoffCeilingMs: number;
	private readonly heartbeatMs: number;
	private readonly pollMs: number;
	private readonly now: () => Date;
	private readonly pid: number;
	private readonly random: () => number;
	private readonly log: DaemonLogger;

	private handle: DaemonLockHandle | null = null;
	private lockStartedAt = "";
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private pollTimer: NodeJS.Timeout | null = null;
	private inFlight = false;
	/** A follow-up owed after the run in flight; "trigger" is a kick or ping, which also unparks. */
	private pending: "due" | "trigger" | null = null;
	private lastNotifySeenMs: number | null = null;
	private deferred: NodeJS.Timeout[] = [];

	constructor(opts: DaemonOptions) {
		this.dir = resolve(opts.dir);
		this.build = opts.build;
		this.presync = opts.presync;
		this.drain = opts.drain;
		this.intervalMs = opts.intervalMs ?? DAEMON_DEFAULT_INTERVAL_MS;
		this.staleAfterMs = opts.staleAfterMs ?? DAEMON_STALE_AFTER_MS;
		this.maxRetries = opts.maxRetries ?? DAEMON_DEFAULT_MAX_RETRIES;
		this.backoffBaseMs = opts.backoffBaseMs ?? DAEMON_BACKOFF_BASE_MS;
		this.backoffCeilingMs = opts.backoffCeilingMs ?? DAEMON_BACKOFF_CEILING_MS;
		this.heartbeatMs = opts.heartbeatMs ?? DAEMON_HEARTBEAT_MS;
		this.pollMs = opts.pollMs ?? DAEMON_POLL_MS;
		this.now = opts.now ?? (() => new Date());
		this.pid = opts.pid ?? process.pid;
		this.random = opts.random ?? Math.random;
		this.log = opts.log ?? defaultLogger;
	}

	/** Acquires the lock and starts heartbeat + poll timers. Throws `DaemonLockError` when fresh-held. */
	start(opts: { runNow?: boolean } = {}): void {
		if (this.handle !== null) throw new DaemonLockError(daemonLockPath(this.dir), "self");
		const handle = acquireDaemonLock(this.dir, {
			now: this.now,
			pid: this.pid,
			staleAfterMs: this.staleAfterMs,
		});
		this.handle = handle;
		this.lockStartedAt = handle.startedAt;
		this.log({
			event: "daemon-start",
			dir: this.dir,
			reclaimed: handle.reclaimed,
			intervalMs: this.intervalMs,
		});
		if (handle.reclaimed) {
			// A reclaimed lock may shadow a parked state from the dead owner; surface it, don't hide it.
			const state = readDaemonState(this.dir) ?? initialDaemonState(this.now);
			if (state.nextRunAt === null && !state.parked) {
				state.nextRunAt = this.now().toISOString();
				state.updatedAt = this.now().toISOString();
				writeDaemonState(this.dir, state);
			}
		}
		this.heartbeatTimer = setInterval(() => {
			if (!refreshDaemonHeartbeat(this.dir, this.pid, this.lockStartedAt, this.now)) {
				this.log({
					event: "run-fail",
					dir: this.dir,
					error: "daemon lock lost; stopping heartbeats",
					consecutiveFailures: 0,
					nextRunAt: null,
					resume: "restart the daemon",
				});
				this.stopHeartbeat();
			}
		}, this.heartbeatMs);
		this.pollTimer = setInterval(() => {
			void this.tick().catch((error: unknown) => {
				this.log({
					event: "run-fail",
					dir: this.dir,
					error: oneLineError(error),
					consecutiveFailures: 0,
					nextRunAt: null,
					resume: resumeHintFor(error),
				});
			});
		}, this.pollMs);
		if (opts.runNow !== false) {
			this.defer();
		}
	}

	/** One-shot soon-tick tracked so `stop()` cancels work that has not fired yet. */
	private defer(): void {
		const timer = setTimeout(() => {
			this.deferred = this.deferred.filter((other) => other !== timer);
			void this.tick().catch(() => {
				// tick() records failures in state; the loop survives unexpected throws.
			});
		}, 0);
		this.deferred.push(timer);
	}

	/** Stops timers and releases the lock. Safe to call when not started. */
	stop(): void {
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		this.pending = null;
		for (const timer of this.deferred) clearTimeout(timer);
		this.deferred = [];
		this.stopHeartbeat();
		this.handle?.release();
		this.handle = null;
		this.log({ event: "daemon-stop", dir: this.dir });
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer !== null) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	/** Manual kick: unparks when parked, coalesces when a run is in flight, else runs soon. */
	kick(trigger = "kick"): void {
		const state = readDaemonState(this.dir) ?? initialDaemonState(this.now);
		const wasParked = state.parked;
		if (wasParked) {
			state.parked = false;
			state.consecutiveFailures = 0;
			state.parkedReason = "";
			state.parkedAt = null;
			state.nextRunAt = this.now().toISOString();
			state.updatedAt = this.now().toISOString();
			writeDaemonState(this.dir, state);
			this.log({ event: "unparked", dir: this.dir, trigger });
		}
		if (this.inFlight) {
			this.pending = "trigger";
		} else {
			this.defer();
		}
		// The node's RESUME is recorded once the kick is fully applied -
		// state written, follow-up scheduled - so the node never claims
		// an unpark the daemon did not complete (PR #710 F-7).
		if (wasParked) noteBuildUnparked(this.dir, this.now().toISOString());
	}

	/**
	 * One poll step: runs when the interval is due, the notify file was
	 * touched, or a parked daemon was kicked. Exposed for tests.
	 */
	async tick(): Promise<DaemonRunOutcome | null> {
		const state = readDaemonState(this.dir) ?? initialDaemonState(this.now);
		const notifyMs = notifyTimeMs(this.dir);
		const notifyFresh =
			notifyMs !== null && (this.lastNotifySeenMs === null || notifyMs > this.lastNotifySeenMs);
		if (notifyMs !== null) this.lastNotifySeenMs = notifyMs;

		if (state.parked) {
			if (!notifyFresh) return null;
			this.kick("notify");
			return this.runOnce();
		}
		if (notifyFresh) {
			// The notify mtime is consumed here, so a mid-run ping must be remembered.
			if (this.inFlight) this.kick("notify");
			return this.runOnce();
		}
		if (state.nextRunAt === null) return null;
		if (Date.parse(state.nextRunAt) > this.now().getTime()) return null;
		return this.runOnce();
	}

	/**
	 * Runs one supervised build under the single-flight guard. Build failures
	 * are recorded (backoff, then park); only unexpected internal errors throw.
	 */
	async runOnce(): Promise<DaemonRunOutcome> {
		if (this.inFlight) {
			this.pending ??= "due";
			return { outcome: "coalesced" };
		}
		const state = readDaemonState(this.dir) ?? initialDaemonState(this.now);
		if (state.parked) {
			return { outcome: "parked", reason: state.parkedReason };
		}
		let outcome: DaemonRunOutcome;
		this.inFlight = true;
		try {
			const startedMs = this.now().getTime();
			const attempt = state.consecutiveFailures + 1;
			this.log({ event: "run-start", dir: this.dir, attempt });
			noteBuildRunStart(this.dir, this.now().toISOString());
			if (this.presync !== undefined) {
				try {
					await this.presync();
				} catch (error) {
					this.log({ event: "presync-fail", dir: this.dir, error: oneLineError(error) });
				}
			}
			// Phase 191 (KB-42-02): drain `.kb-pings` through this single-flight
			// funnel. The consumer never throws, so ping handling can never take the
			// build loop down; a failed apply keeps the last-known generation serving.
			await drainPingsIfWired(this.dir, { ...this.drain, log: (event) => this.log(event) });
			try {
				const result = await this.build();
				const durationMs = Math.max(0, this.now().getTime() - startedMs);
				const next = new Date(this.now().getTime() + this.intervalMs).toISOString();
				const lastRun: DaemonLastRun = {
					at: this.now().toISOString(),
					ok: true,
					buildSha: result.buildSha,
					model: result.model,
					chunkCount: result.chunkCount,
					docCount: result.docCount,
					durationMs,
				};
				writeDaemonState(this.dir, {
					consecutiveFailures: 0,
					parked: false,
					parkedReason: "",
					parkedAt: null,
					lastRun,
					nextRunAt: next,
					updatedAt: this.now().toISOString(),
				});
				noteBuildSuccess(this.dir, this.now().toISOString(), result.buildSha);
				this.log({
					event: "run-done",
					dir: this.dir,
					buildSha: result.buildSha,
					model: result.model,
					chunkCount: result.chunkCount,
					docCount: result.docCount,
					durationMs,
				});
				outcome = { outcome: "ok", result };
			} catch (error) {
				if (error instanceof Error && error.name === "CodeIndexLockError") {
					const holder = lockHolderOf(error);
					const next = new Date(this.now().getTime() + this.intervalMs).toISOString();
					state.nextRunAt = next;
					state.updatedAt = this.now().toISOString();
					writeDaemonState(this.dir, state);
					noteBuildSkippedLocked(this.dir, this.now().toISOString(), holder);
					this.log({ event: "skip-locked", dir: this.dir, holder, nextRunAt: next });
					outcome = { outcome: "skipped-locked", holder };
				} else {
					const message = oneLineError(error);
					const resume = resumeHintFor(error);
					const failures = state.consecutiveFailures + 1;
					const durationMs = Math.max(0, this.now().getTime() - startedMs);
					const lastRun: DaemonLastRun = {
						at: this.now().toISOString(),
						ok: false,
						buildSha: "",
						model: "",
						chunkCount: 0,
						docCount: 0,
						durationMs,
						error: message,
					};
					noteBuildFailure(this.dir, this.now().toISOString(), {
						error: message,
						consecutiveFailures: failures,
					});
					if (failures >= this.maxRetries) {
						const reason = `parked after ${failures} consecutive failures: ${message}`;
						noteBuildParked(this.dir, this.now().toISOString(), reason);
						writeDaemonState(this.dir, {
							consecutiveFailures: failures,
							parked: true,
							parkedReason: reason,
							parkedAt: this.now().toISOString(),
							lastRun,
							nextRunAt: null,
							updatedAt: this.now().toISOString(),
						});
						this.log({
							event: "run-fail",
							dir: this.dir,
							error: message,
							consecutiveFailures: failures,
							nextRunAt: null,
							resume,
						});
						this.log({ event: "parked", dir: this.dir, reason, resume });
						outcome = { outcome: "failed", error: message };
					} else {
						const delay = computeBackoffDelayMs(failures, {
							baseMs: this.backoffBaseMs,
							ceilingMs: this.backoffCeilingMs,
							random: this.random,
						});
						const next = new Date(this.now().getTime() + delay).toISOString();
						writeDaemonState(this.dir, {
							consecutiveFailures: failures,
							parked: false,
							parkedReason: "",
							parkedAt: null,
							lastRun,
							nextRunAt: next,
							updatedAt: this.now().toISOString(),
						});
						this.log({
							event: "run-fail",
							dir: this.dir,
							error: message,
							consecutiveFailures: failures,
							nextRunAt: next,
							resume,
						});
						outcome = { outcome: "failed", error: message };
					}
				}
			}
		} finally {
			this.inFlight = false;
		}
		// Only after `inFlight` is cleared, or the follow-up would coalesce into itself.
		const pending = this.pending;
		this.pending = null;
		if (pending !== null) {
			const parked = outcome.outcome === "failed" && (readDaemonState(this.dir)?.parked ?? false);
			// A kick or ping unparks, the same as one arriving just after the park.
			if (parked && pending === "trigger") this.kick("coalesced");
			// Run the coalesced follow-up, but this call's caller observes THIS run's outcome.
			// Its failure is its own: it must not replace this run's outcome.
			else if (!parked)
				await this.runOnce().catch((error: unknown) => {
					this.log({ event: "follow-up-fail", dir: this.dir, error: oneLineError(error) });
				});
		}
		return outcome;
	}

	/** Live status: lock presence from this instance when started, else from disk. */
	status(): DaemonStatusReport {
		return daemonStatus(this.dir, {
			now: this.now,
			staleAfterMs: this.staleAfterMs,
			intervalMs: this.intervalMs,
		});
	}

	/** True while `start()` holds the lock. */
	get started(): boolean {
		return this.handle !== null;
	}
}
