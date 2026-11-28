// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Worktree-scoped single-owner lock for Ultrathink FSM runs (SPE-40315).
 *
 * Standalone: no imports from phase-loop modules. Callers compose this with
 * the FSM harness to elect one owner per worktree directory.
 *
 * Guard file: `<worktreeDir>/.ultrathink-fsm.lock` holding JSON
 * `{ owner, pid, startedAt }`. Creation uses `O_EXCL` (`wx` flag) so exactly
 * one contender wins. Contention never throws: every outcome is an explicit
 * verdict (`acquired` vs `parked`, `released` vs `noop`).
 */

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Name of the guard file inside the worktree directory. */
export const WORKTREE_LOCK_FILENAME = ".ultrathink-fsm.lock";

/** Reclaim a holder this many milliseconds after `startedAt` by default. */
const DEFAULT_STALE_MS = 30_000;

/** Identity recorded in the guard file. */
export interface WorktreeLockHolder {
	owner: string;
	pid: number;
	startedAt: number;
}

export interface WorktreeLockOptions {
	/** Recorded pid; defaults to `process.pid`. Inject a fake pid in tests. */
	pid?: number;
	/** Recorded start time (ms since epoch); defaults to `Date.now()`. */
	startedAt?: number;
	/** Stale threshold in ms; defaults to {@link DEFAULT_STALE_MS}. */
	staleMs?: number;
	/** Liveness probe; defaults to a `process.kill(pid, 0)` check. */
	isAlive?: (pid: number) => boolean;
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
 * Reads the current verdict for `ownerId` without writing: `owner` when no
 * live rival holds the guard (absent, dead, stale, or corrupt guard), `parked`
 * with the live holder otherwise.
 */
export function electOwner(
	worktreeDir: string,
	ownerId: string,
	opts: WorktreeLockOptions = {},
): ElectionVerdict {
	const incumbent = readHolder(worktreeDir);
	if (incumbent === undefined) return { status: "owner" };
	if (incumbent === null) return { status: "owner" };
	if (incumbent.owner === ownerId) return { status: "owner", incumbent };
	if (isLive(incumbent, opts)) return { status: "parked", holder: incumbent };
	return { status: "owner", incumbent };
}

/**
 * Tries to become the worktree owner. First contender wins via atomic
 * `O_EXCL` create; a rival with a dead process or a `startedAt` older than
 * `staleMs` is reclaimed. Never throws on contention.
 */
export function acquireWorktreeLock(
	worktreeDir: string,
	ownerId: string,
	opts: WorktreeLockOptions = {},
): AcquireVerdict {
	assertOwner(ownerId);
	const path = worktreeLockPath(worktreeDir);
	const holder: WorktreeLockHolder = {
		owner: ownerId,
		pid: opts.pid ?? process.pid,
		startedAt: opts.startedAt ?? Date.now(),
	};
	try {
		writeFileSync(path, serialize(holder), { flag: "wx" });
		return { status: "acquired", holder };
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
	const current = readHolder(worktreeDir);
	if (current === undefined) {
		// Lost a race with a release: retry once against the now-absent guard.
		try {
			writeFileSync(path, serialize(holder), { flag: "wx" });
			return { status: "acquired", holder };
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const retry = readHolder(worktreeDir);
			if (retry === undefined || retry === null) {
				overwriteHolder(path, holder);
				return { status: "acquired", holder };
			}
			if (retry.owner === ownerId) return { status: "acquired", holder: retry };
			if (isLive(retry, opts)) return { status: "parked", holder: retry };
			overwriteHolder(path, holder);
			return { status: "acquired", holder };
		}
	}
	if (current === null) {
		// Corrupt guard: no live owner can be established, so reclaim it.
		overwriteHolder(path, holder);
		return { status: "acquired", holder };
	}
	if (current.owner === ownerId) return { status: "acquired", holder: current };
	if (isLive(current, opts)) return { status: "parked", holder: current };
	overwriteHolder(path, holder);
	return { status: "acquired", holder };
}

/**
 * Releases the guard, but only when `ownerId` holds it. Missing guard,
 * foreign owner, and corrupt guard are idempotent no-ops, never errors.
 * Safe to call twice: the second call reports `noop` with `absent`.
 */
export function releaseWorktreeLock(
	worktreeDir: string,
	ownerId: string,
	_opts: WorktreeLockOptions = {},
): ReleaseVerdict {
	const path = worktreeLockPath(worktreeDir);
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
	try {
		unlinkSync(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { status: "noop", reason: "absent" };
		throw error;
	}
	return { status: "released", holder };
}

/**
 * Runs `fn` under the worktree lock. When a live rival holds the guard, `fn`
 * never runs and a `parked` verdict is returned. The lock is released after
 * `fn` settles, even when `fn` throws.
 */
export async function withWorktreeLock<T>(
	worktreeDir: string,
	ownerId: string,
	fn: (holder: WorktreeLockHolder) => T | Promise<T>,
	opts: WorktreeLockOptions = {},
): Promise<WithLockVerdict<T>> {
	const verdict = acquireWorktreeLock(worktreeDir, ownerId, opts);
	if (verdict.status === "parked") return verdict;
	try {
		const value = await fn(verdict.holder);
		return { status: "completed", value, holder: verdict.holder };
	} finally {
		releaseWorktreeLock(worktreeDir, ownerId, opts);
	}
}

/** True when the holder's process is alive and its lease has not gone stale. */
function isLive(holder: WorktreeLockHolder, opts: WorktreeLockOptions): boolean {
	const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
	if (
		Number.isFinite(holder.startedAt) &&
		Number.isFinite(staleMs) &&
		Date.now() - holder.startedAt > staleMs
	) {
		return false;
	}
	const alive = opts.isAlive ?? defaultIsAlive;
	try {
		return alive(holder.pid);
	} catch {
		return true;
	}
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

/**
 * Reads the guard file. `undefined` when absent, `null` when present but not
 * parseable as a holder record.
 */
function readHolder(worktreeDir: string): WorktreeLockHolder | undefined | null {
	let raw: string;
	try {
		raw = readFileSync(worktreeLockPath(worktreeDir), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	return parseHolder(raw);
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
	return { owner: record.owner, pid: record.pid, startedAt: record.startedAt };
}

function serialize(holder: WorktreeLockHolder): string {
	return JSON.stringify(holder);
}

/** Replaces the guard contents after an `EEXIST` showed a reclaimable holder. */
function overwriteHolder(path: string, holder: WorktreeLockHolder): void {
	writeFileSync(path, serialize(holder));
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
