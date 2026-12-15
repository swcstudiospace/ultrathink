// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Worktree-scoped single-owner lock for Ultrathink FSM runs (SPE-40315).
 *
 * Standalone: no imports from phase-loop modules. Callers compose this with
 * the FSM harness to elect one owner per worktree directory.
 *
 * Guard file: `<worktreeDir>/.ultrathink-fsm.lock` holding JSON
 * `{ owner, pid, startedAt, lastBeat, token?, pidStart? }`. Creation uses
 * `O_EXCL` (`wx` flag) so exactly one contender wins; reclaims and heartbeats
 * replace the guard via a temp-file rename so readers never see a partial body.
 * Contention never throws: every outcome is an explicit verdict (`acquired` vs `parked`,
 * `released` vs `noop`).
 *
 * Heartbeat notes (ADR-0017):
 * - Liveness is pid probe AND `lastBeat` freshness: a holder is live only
 *   while its process answers the probe (unrecycled) and `now - lastBeat`
 *   stays within `staleMs`. Either signal failing makes the guard reclaimable
 *   with bound ~= staleMs + poll; a dead pid reclaims immediately.
 * - The owner renews `lastBeat` via `beatWorktreeLock` / `startWorktreeHeartbeat`
 *   (or automatically inside `withWorktreeLock`) on an interval << staleMs
 *   (default `floor(staleMs / 5)`), so long builds are never reclaimed mid-run.
 * - Beats are token-guarded: a stale owner whose guard was reclaimed gets
 *   `false` and never overwrites the successor. Probe (or identity) failures
 *   are fail-closed: the holder reads as live.
 * Hardening notes:
 * - `worktreeDir` is canonicalized (absolute, realpath); relative or empty
 *   input throws instead of locking an unintended directory.
 * - Every acquire mints a random `token`. Release compares the caller's
 *   token (`opts.token`) against the guard's token when both are present, so
 *   a delayed release never unlinks a successor guard. Callers without a
 *   token keep the legacy owner-compare behavior; `withWorktreeLock` always
 *   threads the token through.
 * - A corrupt guard is quarantined aside as `<worktreeDir>/.corrupt-*`
 *   (bytes kept) before reclaim, never overwritten in place.
 * - `opts.identityOf` supplies the process start identity for `pid`;
 *   a recorded `pidStart` that no longer matches means the pid was recycled
 *   and the holder is dead. Probe failures fall back to `isAlive`.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Name of the guard file inside the worktree directory. */
export const WORKTREE_LOCK_FILENAME = ".ultrathink-fsm.lock";

/** Reclaim a holder this many milliseconds after `lastBeat` by default. */
const DEFAULT_STALE_MS = 30_000;

/** Identity recorded in the guard file. */
export interface WorktreeLockHolder {
	owner: string;
	pid: number;
	startedAt: number;
	/** Last owner heartbeat (ms since epoch); refreshed on an interval << staleMs. */
	lastBeat: number;
	/** Per-acquire random token; present on guards written by this module. */
	token?: string;
	/** Start identity of `pid` when the holder recorded it. */
	pidStart?: string;
}

export interface WorktreeLockOptions {
	/** Recorded pid; defaults to `process.pid`. Inject a fake pid in tests. */
	pid?: number;
	/** Recorded start time (ms since epoch); defaults to `now()`. */
	startedAt?: number;
	/** Recorded heartbeat (ms since epoch); defaults to `startedAt ?? now()`. Test seam. */
	lastBeat?: number;
	/** Stale threshold in ms (judged on `lastBeat`); defaults to 30_000. */
	staleMs?: number;
	/** Heartbeat tick in ms; defaults to `floor(staleMs / 5)` (min 250ms). */
	heartbeatMs?: number;
	/** Clock seam; defaults to `Date.now`. Injected in tests. */
	now?: () => number;
	/** Liveness probe; defaults to a `process.kill(pid, 0)` check. */
	isAlive?: (pid: number) => boolean;
	/**
	 * Presented on release: when both the caller and the guard carry a
	 * token they must match, otherwise release is a `not-owner` no-op.
	 * `withWorktreeLock` always passes the acquired holder's token.
	 */
	token?: string;
	/** Start identity recorded for `pid` at acquire; defaults to `identityOf(pid)`. */
	pidStart?: string;
	/**
	 * Returns the start identity of `pid` (e.g. `/proc` start time), or
	 * `undefined` when unreadable. A recorded `pidStart` that differs from
	 * the current identity means the pid was recycled: holder is dead.
	 */
	identityOf?: (pid: number) => string | undefined;
}

export type AcquireVerdict =
	| { status: "acquired"; holder: WorktreeLockHolder }
	| { status: "parked"; holder: WorktreeLockHolder };

export type ElectionVerdict =
	| { status: "owner"; incumbent?: WorktreeLockHolder }
	| { status: "parked"; holder: WorktreeLockHolder };

export type ReleaseVerdict =
	| { status: "released"; holder: WorktreeLockHolder }
	| { status: "noop"; reason: "absent" | "not-owner" | "corrupt" };

export type WithLockVerdict<T> =
	| { status: "completed"; value: T; holder: WorktreeLockHolder }
	| { status: "parked"; holder: WorktreeLockHolder };

/** Absolute path of the guard file for a worktree directory. */
export function worktreeLockPath(worktreeDir: string): string {
	return join(worktreeDir, WORKTREE_LOCK_FILENAME);
}

/**
 * Canonicalizes a worktree directory: must be a non-empty absolute path,
 * resolved through symlinks. Throws otherwise, so callers never lock an
 * unintended directory. The directory must exist (`realpathSync` throws
 * on missing paths).
 */
export function canonicalWorktreeDir(worktreeDir: string): string {
	if (typeof worktreeDir !== "string" || worktreeDir.trim().length === 0) {
		throw new Error("worktreeDir must be a non-empty string");
	}
	if (!isAbsolute(worktreeDir)) {
		throw new Error("worktreeDir must be absolute");
	}
	return realpathSync(worktreeDir);
}

/**
 * Reads the current verdict for `ownerId` without writing: `owner` when no
 * live rival holds the guard (absent, dead, recycled, stale, or corrupt
 * guard), `parked` with the live holder otherwise.
 */
export function electOwner(
	worktreeDir: string,
	ownerId: string,
	opts: WorktreeLockOptions = {},
): ElectionVerdict {
	const dir = canonicalWorktreeDir(worktreeDir);
	const guard = readGuard(dir);
	if (guard.status === "absent") return { status: "owner" };
	if (guard.status === "corrupt") return { status: "owner" };
	if (guard.holder.owner === ownerId) return { status: "owner", incumbent: guard.holder };
	if (isLive(guard.holder, opts)) return { status: "parked", holder: guard.holder };
	return { status: "owner", incumbent: guard.holder };
}

/**
 * Tries to become the worktree owner. First contender wins via atomic
 * `O_EXCL` create; a rival with a dead or recycled process or a `lastBeat`
 * older than `staleMs` is reclaimed via an atomic temp-file rename. A corrupt
 * guard is quarantined aside as `.corrupt-*` (bytes kept) before reclaim.
 * Never throws on contention.
 */
export function acquireWorktreeLock(
	worktreeDir: string,
	ownerId: string,
	opts: WorktreeLockOptions = {},
): AcquireVerdict {
	assertOwner(ownerId);
	const dir = canonicalWorktreeDir(worktreeDir);
	const path = worktreeLockPath(dir);
	const pid = opts.pid ?? process.pid;
	const now = opts.now?.() ?? Date.now();
	const startedAt = opts.startedAt ?? now;
	const holder: WorktreeLockHolder = {
		owner: ownerId,
		pid,
		startedAt,
		lastBeat: opts.lastBeat ?? startedAt,
		token: randomBytes(16).toString("hex"),
	};
	const pidStart = opts.pidStart ?? tryIdentity(opts.identityOf, pid);
	if (pidStart !== undefined) holder.pidStart = pidStart;
	try {
		writeFileSync(path, serialize(holder), { flag: "wx" });
		return { status: "acquired", holder };
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
	const current = readGuard(dir);
	if (current.status === "absent") {
		// Lost a race with a release: retry once against the now-absent guard.
		try {
			writeFileSync(path, serialize(holder), { flag: "wx" });
			return { status: "acquired", holder };
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			return settleContended(dir, path, readGuard(dir), holder, ownerId, opts);
		}
	}
	return settleContended(dir, path, current, holder, ownerId, opts);
}

/**
 * Releases the guard, but only when `ownerId` holds it. Missing guard,
 * foreign owner, and corrupt guard are idempotent no-ops, never errors.
 * When the caller presents `opts.token` and the guard carries one, they must
 * match: a stale release never unlinks a successor guard. Safe to call
 * twice: the second call reports `noop` with `absent`.
 */
export function releaseWorktreeLock(
	worktreeDir: string,
	ownerId: string,
	opts: WorktreeLockOptions = {},
): ReleaseVerdict {
	const dir = canonicalWorktreeDir(worktreeDir);
	const path = worktreeLockPath(dir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { status: "noop", reason: "absent" };
		throw error;
	}
	const holder = parseHolder(raw);
	if (holder === null) return { status: "noop", reason: "corrupt" };
	if (holder.owner !== ownerId) return { status: "noop", reason: "not-owner" };
	if (opts.token !== undefined && holder.token !== undefined && opts.token !== holder.token) {
		return { status: "noop", reason: "not-owner" };
	}
	try {
		unlinkSync(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { status: "noop", reason: "absent" };
		throw error;
	}
	return { status: "released", holder };
}

/**
 * Owner heartbeat: refreshes `lastBeat` to `now()` via an atomic rename, but
 * only while the guard still carries our token (and owner). Returns `false`
 * without writing when ownership was lost, the guard is absent/corrupt, or a
 * successor already holds it — a stale owner never overwrites a successor.
 * Renew on an interval << staleMs.
 */
export function beatWorktreeLock(
	worktreeDir: string,
	holder: WorktreeLockHolder,
	opts: WorktreeLockOptions = {},
): boolean {
	const dir = canonicalWorktreeDir(worktreeDir);
	const path = worktreeLockPath(dir);
	const current = readGuard(dir);
	if (current.status !== "held") return false;
	if (current.holder.owner !== holder.owner) return false;
	if (
		holder.token !== undefined &&
		current.holder.token !== undefined &&
		current.holder.token !== holder.token
	) {
		return false;
	}
	const next: WorktreeLockHolder = { ...current.holder, lastBeat: opts.now?.() ?? Date.now() };
	atomicReclaim(path, next);
	holder.lastBeat = next.lastBeat;
	return true;
}

/**
 * Starts an interval that calls {@link beatWorktreeLock} every `heartbeatMs`
 * (default `floor(staleMs / 5)`, min 250ms). Stops itself once the beat is
 * refused (ownership lost) and returns a stop function. The timer is unref'd
 * so it never holds the event loop open.
 */
export function startWorktreeHeartbeat(
	worktreeDir: string,
	holder: WorktreeLockHolder,
	opts: WorktreeLockOptions = {},
): () => void {
	const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
	const interval = opts.heartbeatMs ?? Math.max(250, Math.floor(staleMs / 5));
	// F-56: beat immediately (never wait a full first interval, which
	// under load can exceed the stale window) and tolerate transient
	// refused beats -- stop only after repeated refusals, which mean
	// ownership was genuinely lost, not one raced guard read.
	let refusedBeats = 0;
	let errorBeats = 0;
	// F-46: a thrown transient IO error is not a refused beat -- retry
	// indefinitely on the next ticks; only genuine refusals (ownership
	// lost) count toward stopping, or a brief IO fault would go stale
	// and let a rival reclaim from a still-live owner.
	const beatOnce = (): "ok" | "refused" | "error" => {
		try {
			return beatWorktreeLock(worktreeDir, holder, opts) ? "ok" : "refused";
		} catch {
			return "error";
		}
	};
	// F-58: the synchronous first beat does NOT count toward refusals --
	// it can race the acquirer's own first flush, and counting it (plus
	// two short interval beats) would stop heartbeating a live owner.
	// F-54: count the first beat instead of discarding it, and bound
	// consecutive error beats -- a permanently throwing beat (guard/dir
	// gone) must stop the interval, not leak it for the session.
	const firstBeat = beatOnce();
	if (firstBeat === "refused") refusedBeats = 1;
	else if (firstBeat === "error") errorBeats = 1;
	const timer = setInterval(() => {
		const beat = beatOnce();
		if (beat === "ok") {
			refusedBeats = 0;
			errorBeats = 0;
			return;
		}
		if (beat === "error") {
			errorBeats += 1;
			if (errorBeats >= 3) clearInterval(timer);
			return;
		}
		refusedBeats += 1;
		if (refusedBeats >= 3) clearInterval(timer);
	}, interval);
	// reason: Bun and Node timers both expose unref but type it differently; probe it.
	const timerHandle: unknown = timer;
	if (
		typeof timerHandle === "object" &&
		timerHandle !== null &&
		"unref" in timerHandle &&
		typeof timerHandle.unref === "function"
	) {
		timerHandle.unref();
	}
	return () => clearInterval(timer);
}

/**
 * Runs `fn` under the worktree lock. When a live rival holds the guard, `fn`
 * never runs and a `parked` verdict is returned. While `fn` runs, a heartbeat
 * keeps the guard fresh (interval << staleMs), so long builds are never
 * reclaimed mid-run; the beat stops when `fn` settles. The lock is released
 * after `fn` settles (with the acquired token, so the release cannot unlink a
 * successor), even when `fn` throws.
 */
export async function withWorktreeLock<T>(
	worktreeDir: string,
	ownerId: string,
	fn: (holder: WorktreeLockHolder) => T | Promise<T>,
	opts: WorktreeLockOptions = {},
): Promise<WithLockVerdict<T>> {
	const verdict = acquireWorktreeLock(worktreeDir, ownerId, opts);
	if (verdict.status === "parked") return verdict;
	const stop = startWorktreeHeartbeat(worktreeDir, verdict.holder, opts);
	try {
		const value = await fn(verdict.holder);
		return { status: "completed", value, holder: verdict.holder };
	} finally {
		stop();
		releaseWorktreeLock(worktreeDir, ownerId, { ...opts, token: verdict.holder.token });
	}
}

/** Settles contention after `O_EXCL` lost: reclaim when allowed, park otherwise. */
function settleContended(
	dir: string,
	path: string,
	guard: GuardRead,
	holder: WorktreeLockHolder,
	ownerId: string,
	opts: WorktreeLockOptions,
): AcquireVerdict {
	if (guard.status === "absent") {
		atomicReclaim(path, holder);
		return { status: "acquired", holder };
	}
	if (guard.status === "corrupt") {
		quarantineCorrupt(dir, guard.raw);
		atomicReclaim(path, holder);
		return { status: "acquired", holder };
	}
	if (guard.holder.owner === ownerId) return { status: "acquired", holder: guard.holder };
	if (isLive(guard.holder, opts)) return { status: "parked", holder: guard.holder };
	atomicReclaim(path, holder);
	return { status: "acquired", holder };
}

/** True when the holder's process is alive, unrecycled, and its heartbeat is fresh. */
function isLive(holder: WorktreeLockHolder, opts: WorktreeLockOptions): boolean {
	if (opts.identityOf !== undefined) {
		let current: string | undefined;
		try {
			current = opts.identityOf(holder.pid);
		} catch {
			// Probe transport failure: holder liveness is unknown, so treat as
			// live (fail-closed). This applies whether or not `pidStart` was
			// recorded — a throwing probe must never trigger reclaim on its own.
			return true;
		}
		if (holder.pidStart !== undefined && current !== undefined && current !== holder.pidStart) {
			return false;
		}
	}
	const alive = opts.isAlive ?? defaultIsAlive;
	try {
		if (!alive(holder.pid)) return false;
	} catch {
		return true;
	}
	const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
	const lastBeat = holder.lastBeat ?? holder.startedAt;
	const now = opts.now?.() ?? Date.now();
	if (Number.isFinite(lastBeat) && Number.isFinite(staleMs) && now - lastBeat > staleMs) {
		return false;
	}
	return true;
}

/** Default liveness probe: `true` unless the kernel reports no such process. */
function defaultIsAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "ESRCH") return false;
		// EPERM (and anything unexpected): a process exists but is unsignallable.
		return true;
	}
}

function tryIdentity(
	identityOf: ((pid: number) => string | undefined) | undefined,
	pid: number,
): string | undefined {
	if (identityOf === undefined) return undefined;
	try {
		return identityOf(pid);
	} catch {
		return undefined;
	}
}

type GuardRead =
	| { status: "absent" }
	| { status: "held"; holder: WorktreeLockHolder }
	| { status: "corrupt"; raw: string };

/**
 * Reads the guard file. `absent` when missing, `corrupt` (with the raw body)
 * when present but not parseable as a holder record.
 */
function readGuard(worktreeDir: string): GuardRead {
	let raw: string;
	try {
		raw = readFileSync(worktreeLockPath(worktreeDir), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { status: "absent" };
		throw error;
	}
	const holder = parseHolder(raw);
	if (holder === null) return { status: "corrupt", raw };
	return { status: "held", holder };
}

/** Parses a guard body, or `null` when it is not a holder record. */
function parseHolder(raw: string): WorktreeLockHolder | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const record = parsed as Record<string, unknown>;
	if (typeof record.owner !== "string" || record.owner.length === 0) return null;
	if (typeof record.pid !== "number" || typeof record.startedAt !== "number") return null;
	if (record.token !== undefined && typeof record.token !== "string") return null;
	if (record.pidStart !== undefined && typeof record.pidStart !== "string") return null;
	if (
		record.lastBeat !== undefined &&
		(typeof record.lastBeat !== "number" || !Number.isFinite(record.lastBeat))
	)
		return null;
	const holder: WorktreeLockHolder = {
		owner: record.owner,
		pid: record.pid,
		startedAt: record.startedAt,
		lastBeat:
			typeof record.lastBeat === "number" && Number.isFinite(record.lastBeat)
				? record.lastBeat
				: record.startedAt,
	};
	if (typeof record.token === "string") holder.token = record.token;
	if (typeof record.pidStart === "string") holder.pidStart = record.pidStart;
	return holder;
}

function serialize(holder: WorktreeLockHolder): string {
	return JSON.stringify(holder);
}

/**
 * Replaces the guard contents via a temp-file rename, so concurrent readers
 * see the old guard or the new one and never a partial body.
 */
function atomicReclaim(path: string, holder: WorktreeLockHolder): void {
	const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tmp, serialize(holder));
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// reason: the temporary file may not exist yet; the original error is rethrown
		}
		throw error;
	}
}

/**
 * Moves a corrupt guard's bytes aside as `<worktreeDir>/.corrupt-*` before a
 * reclaim overwrites it. Best effort: reclaim still proceeds when the copy
 * fails, and never throws.
 */
function quarantineCorrupt(worktreeDir: string, raw: string): void {
	try {
		const name = `.corrupt-${Date.now()}-${process.pid}-${WORKTREE_LOCK_FILENAME}`;
		writeFileSync(join(worktreeDir, name), raw);
	} catch {
		// reason: quarantine is evidence preservation only; the reclaim below still proceeds
	}
}

function assertOwner(ownerId: string): void {
	if (typeof ownerId !== "string" || ownerId.length === 0) {
		throw new Error("ownerId must be a non-empty string");
	}
}

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as Record<string, unknown>).code;
	return typeof code === "string" ? code : undefined;
}
