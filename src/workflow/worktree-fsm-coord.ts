// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Home-level FSM session registry for Ultrathink runs (SPE-40315).
 *
 * Coordinates ownership per `runtimeId` across worktrees: two checkouts that
 * share a `runtimeId` (different `stateDir`) elect exactly one owner; the
 * parked side never runs the FSM body. This module complements the
 * per-worktree guard in `worktree-lock.ts` and holds that guard while it
 * owns a session: acquiring registry ownership also acquires the worktree
 * lock for the claimant's own worktree, and `startWorktreeHeartbeat` keeps
 * its `lastBeat` fresh for the whole hold. The registry keeps no heartbeat
 * of its own — liveness is judged on the holder's guard (`lastBeat` plus
 * pid liveness, via `electOwner`), so a busy owner that keeps beating is
 * never reclaimed, a dead owner is reclaimable at once, and a stopped
 * (SIGSTOP) owner is reclaimable once its beat goes stale. Releasing the
 * session stops the heartbeat first, then releases the lock by token.
 *
 * Registry file: `~/.ultrathink/worktree-sessions.json`
 * (`ULTRATHINK_HOME/worktree-sessions.json` when `ULTRATHINK_HOME` is set,
 * `registryPath` override in tests) holding
 * `{ version: 1, sessions: Record<runtimeId, FsmSessionRecord> }` where each
 * record is `{ worktreeDir, stateDir, runtimeId, owner, pid, startedAt }`
 * with `worktreeDir` canonicalized to an absolute realpath. Records written
 * by older builds may carry a `heartbeatAt`; it is ignored and dropped on
 * the next write.
 *
 * All registry mutations go through `updateJsonAtomic` (no new lock
 * primitive), so racing processes serialize on the registry's file lock plus
 * a fingerprint check. A parked contender's `apply` returns `undefined`,
 * writing nothing. Re-entry with the same `(worktreeDir, runtimeId, owner)`
 * refreshes the held guard's beat instead of self-parking. A corrupt
 * registry never parks forever: the raw bytes are kept aside as
 * `<registry>.corrupt-*` and the registry is rewritten from the claimant.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { updateJsonAtomic } from "../claude/atomic.ts";
import {
	acquireWorktreeLock,
	beatWorktreeLock,
	canonicalWorktreeDir,
	electOwner,
	releaseWorktreeLock,
	startWorktreeHeartbeat,
	type WorktreeLockHolder,
	type WorktreeLockOptions,
} from "./worktree-lock.ts";

/** File name of the home-level session registry. */
export const WORKTREE_SESSIONS_FILENAME = "worktree-sessions.json";

/** A worktree-lock heartbeat (`lastBeat`) older than this is reclaimable, by default. */
export const DEFAULT_HEARTBEAT_STALE_MS = 60_000;

const REGISTRY_VERSION = 1;

/** One claimed FSM session, keyed by `runtimeId` in the registry. */
export interface FsmSessionRecord {
	/** Canonicalized absolute realpath of the worktree. */
	worktreeDir: string;
	/** State directory this claimant runs the FSM against. */
	stateDir: string;
	/** Single-flight key: at most one live owner per runtime id. */
	runtimeId: string;
	/** Owner id of the claimant (same namespace as worktree-lock owners). */
	owner: string;
	pid: number;
	startedAt: number;
}

/** Identity a claimant presents when registering or unregistering. */
export interface FsmSessionInput {
	worktreeDir: string;
	stateDir: string;
	runtimeId: string;
	owner: string;
}

export interface FsmCoordOptions {
	/** Registry file path; defaults to {@link defaultRegistryPath}. */
	registryPath?: string;
	/** Recorded pid; defaults to `process.pid`. Inject a fake pid in tests. */
	pid?: number;
	/** Recorded start time (ms since epoch); defaults to `now()`. */
	startedAt?: number;
	/** Clock; defaults to `Date.now`. Inject a fake clock in tests. */
	now?: () => number;
	/** Worktree-lock heartbeat staleness threshold in ms. */
	staleMs?: number;
	/** Alias for `staleMs`; `staleMs` wins when both are set. */
	heartbeatStaleMs?: number;
	/** Worktree-lock heartbeat tick in ms; defaults to `floor(staleMs / 5)` (min 250ms). */
	heartbeatMs?: number;
	/** Liveness probe; defaults to a `process.kill(pid, 0)` check. */
	isAlive?: (pid: number) => boolean;
}

export type FsmVerdict =
	| { status: "owner"; session: FsmSessionRecord }
	| { status: "parked"; holder: FsmSessionRecord };

export type FsmElectionVerdict =
	| { status: "owner"; incumbent?: FsmSessionRecord }
	| { status: "parked"; holder: FsmSessionRecord };

export type FsmUnregisterVerdict =
	| { status: "released"; session: FsmSessionRecord }
	| { status: "noop"; reason: "absent" | "not-owner" };
export type WithFsmVerdict<T> =
	| { status: "completed"; value: T; session: FsmSessionRecord }
	| { status: "parked"; holder: FsmSessionRecord };

/**
 * Default registry path: `$ULTRATHINK_HOME/worktree-sessions.json` when
 * `ULTRATHINK_HOME` is set, else `$HOME/.ultrathink/worktree-sessions.json`.
 */
export function defaultRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.ULTRATHINK_HOME?.trim();
	if (override) return join(override, WORKTREE_SESSIONS_FILENAME);
	const home = env.HOME?.trim() || homedir();
	return join(home, ".ultrathink", WORKTREE_SESSIONS_FILENAME);
}

/** Resolves the registry path for these options. */
function resolveRegistryPath(opts: FsmCoordOptions = {}): string {
	return opts.registryPath ?? defaultRegistryPath();
}

/** Maps coordinator options onto the worktree-lock seams, with the shared stale threshold. */
function lockOptions(opts: FsmCoordOptions): WorktreeLockOptions {
	const lockOpts: WorktreeLockOptions = {
		staleMs: opts.staleMs ?? opts.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS,
	};
	if (opts.pid !== undefined) lockOpts.pid = opts.pid;
	if (opts.startedAt !== undefined) lockOpts.startedAt = opts.startedAt;
	if (opts.heartbeatMs !== undefined) lockOpts.heartbeatMs = opts.heartbeatMs;
	if (opts.now !== undefined) lockOpts.now = opts.now;
	if (opts.isAlive !== undefined) lockOpts.isAlive = opts.isAlive;
	return lockOpts;
}

/** Placeholder owner used only to probe a guard's liveness without writing. */
const LOCK_PROBE_OWNER = "__fsm_coord_probe__";

interface HeldLock {
	holder: WorktreeLockHolder;
	stop: () => void;
	/** Claimant keys (`runtimeId\0owner`) sharing this one worktree lock. */
	claimants: Set<string>;
}

/** Worktree locks this process holds, keyed by `worktreeDir\0owner`. */
const heldLocks = new Map<string, HeldLock>();

/**
 * Acquires (or reuses) the worktree lock for a claimant and starts its
 * heartbeat. Same-owner re-acquire is idempotent in the lock, so a tracked
 * hold with the same token just gains the claimant and refreshes one beat;
 * a changed token (the guard was reclaimed and re-acquired) replaces the
 * stopped heartbeat. Returns the live rival holder when parked.
 */
function acquireHeldLock(
	me: FsmSessionRecord,
	opts: FsmCoordOptions,
): { held: true } | { held: false; holder: WorktreeLockHolder } {
	const verdict = acquireWorktreeLock(me.worktreeDir, me.owner, lockOptions(opts));
	if (verdict.status === "parked") return { held: false, holder: verdict.holder };
	const key = `${me.worktreeDir}\0${me.owner}`;
	const existing = heldLocks.get(key);
	if (existing !== undefined && existing.holder.token === verdict.holder.token) {
		existing.claimants.add(`${me.runtimeId}\0${me.owner}`);
		beatWorktreeLock(me.worktreeDir, existing.holder, lockOptions(opts));
		return { held: true };
	}
	existing?.stop();
	const stop = startWorktreeHeartbeat(me.worktreeDir, verdict.holder, lockOptions(opts));
	heldLocks.set(key, {
		holder: verdict.holder,
		stop,
		claimants: new Set([`${me.runtimeId}\0${me.owner}`]),
	});
	return { held: true };
}

/**
 * Drops one claimant from its held lock; when the last claimant goes, the
 * heartbeat is stopped before the token-guarded release, so no beat can
 * land after release. Untracked holds (registered by another process)
 * release by owner match alone.
 */
function releaseHeldLock(
	input: Pick<FsmSessionInput, "worktreeDir" | "runtimeId" | "owner">,
	opts: FsmCoordOptions,
): void {
	const dir = canonicalWorktreeDir(input.worktreeDir);
	const key = `${dir}\0${input.owner}`;
	const existing = heldLocks.get(key);
	if (existing === undefined) {
		releaseWorktreeLock(dir, input.owner, lockOptions(opts));
		return;
	}
	existing.claimants.delete(`${input.runtimeId}\0${input.owner}`);
	if (existing.claimants.size > 0) return;
	existing.stop();
	heldLocks.delete(key);
	releaseWorktreeLock(dir, input.owner, { ...lockOptions(opts), token: existing.holder.token });
}

/** Session view of a lock holder, for parked verdicts with no registry entry. */
function sessionFromLockHolder(me: FsmSessionRecord, holder: WorktreeLockHolder): FsmSessionRecord {
	return {
		worktreeDir: me.worktreeDir,
		stateDir: me.stateDir,
		runtimeId: me.runtimeId,
		owner: holder.owner,
		pid: holder.pid,
		startedAt: holder.startedAt,
	};
}

/**
 * Registers (or refreshes) this claimant's session for `runtimeId`, holding
 * the claimant's worktree lock under a running heartbeat for as long as the
 * session is registered. The same `(worktreeDir, runtimeId, owner)` re-entry
 * beats the held guard and stays owner; a live rival — at the worktree lock
 * or in the registry — means `parked` with no registry write (and any lock
 * taken on the way is released again). A corrupt registry is quarantined
 * aside (bytes kept) and rewritten with this claimant as owner, so
 * corruption never parks forever.
 */
export function registerSession(input: FsmSessionInput, opts: FsmCoordOptions = {}): FsmVerdict {
	const registryPath = resolveRegistryPath(opts);
	const now = opts.now ?? Date.now;
	const me = claimantRecord(input, opts, now());
	const hold = acquireHeldLock(me, opts);
	if (!hold.held) {
		const incumbent = readSessions(registryPath)?.[me.runtimeId];
		return { status: "parked", holder: incumbent ?? sessionFromLockHolder(me, hold.holder) };
	}
	let decision: FsmVerdict | undefined;
	let quarantined = false;
	const written = updateJsonAtomic(
		registryPath,
		(current) => {
			const parsed = normalizeRegistry(current);
			const sessions = { ...parsed.sessions };
			if (parsed.corrupt !== undefined && !quarantined) {
				quarantined = true;
				quarantineCorruptRegistry(registryPath, parsed.corrupt);
			}
			const incumbent = sessions[me.runtimeId];
			if (incumbent === undefined) {
				const session = me;
				decision = { status: "owner", session };
				sessions[me.runtimeId] = session;
				return { version: REGISTRY_VERSION, sessions };
			}
			if (sameClaimant(incumbent, me)) {
				const session: FsmSessionRecord = {
					worktreeDir: incumbent.worktreeDir,
					stateDir: me.stateDir,
					runtimeId: incumbent.runtimeId,
					owner: incumbent.owner,
					pid: me.pid,
					startedAt: incumbent.startedAt,
				};
				decision = { status: "owner", session };
				sessions[me.runtimeId] = session;
				return { version: REGISTRY_VERSION, sessions };
			}
			if (isSessionLive(incumbent, opts)) {
				decision = { status: "parked", holder: incumbent };
				return undefined;
			}
			const session = me;
			decision = { status: "owner", session };
			sessions[me.runtimeId] = session;
			return { version: REGISTRY_VERSION, sessions };
		},
		{ initial: { version: REGISTRY_VERSION, sessions: {} }, createParent: true },
	);
	if (decision === undefined || !written) {
		// Busy (every attempt lost a race): fall back to a fresh read.
		const fallback = readVerdict(registryPath, me, opts);
		if (fallback.status === "parked") releaseHeldLock(me, opts);
		return fallback;
	}
	if (decision.status === "parked") releaseHeldLock(me, opts);
	return decision;
}

/**
 * Reads the current verdict for `runtimeId` without writing: `owner` when no
 * live rival holds the slot (absent, dead, stale, malformed, or corrupt
 * registry), `parked` with the live holder otherwise. Pass `worktreeDir` and
 * `owner` so a claimant recognizes its own live entry as `owner`.
 */
export function electFsmOwner(
	runtimeId: string,
	opts: FsmCoordOptions & { worktreeDir?: string; owner?: string } = {},
): FsmElectionVerdict {
	assertNonEmpty(runtimeId, "runtimeId");
	const registryPath = resolveRegistryPath(opts);
	const sessions = readSessions(registryPath);
	if (sessions === undefined) return { status: "owner" };
	const incumbent = sessions[runtimeId];
	if (incumbent === undefined) return { status: "owner" };
	if (opts.worktreeDir !== undefined && opts.owner !== undefined) {
		let dir: string;
		try {
			dir = canonicalWorktreeDir(opts.worktreeDir);
		} catch {
			return { status: "owner", incumbent };
		}
		if (incumbent.worktreeDir === dir && incumbent.owner === opts.owner) {
			return { status: "owner", incumbent };
		}
	}
	if (isSessionLive(incumbent, opts)) return { status: "parked", holder: incumbent };
	return { status: "owner", incumbent };
}

/**
 * Removes this claimant's session for `runtimeId`. Only the matching
 * `(worktreeDir, runtimeId, owner)` entry is removed: a successor that already
 * reclaimed the slot is left alone (`not-owner`), and a missing slot is
 * `absent`. Lets a crashed rival's replacement elect itself owner. On a real
 * release the held worktree lock is released too — heartbeat stopped first,
 * then the token-guarded unlock — while no-op unregisters touch no lock.
 */
export function unregisterSession(
	input: Pick<FsmSessionInput, "worktreeDir" | "runtimeId" | "owner">,
	opts: FsmCoordOptions = {},
): FsmUnregisterVerdict {
	assertNonEmpty(input.runtimeId, "runtimeId");
	assertNonEmpty(input.owner, "owner");
	const registryPath = resolveRegistryPath(opts);
	const dir = canonicalWorktreeDir(input.worktreeDir);
	let decision: FsmUnregisterVerdict | undefined;
	let quarantined = false;
	updateJsonAtomic(
		registryPath,
		(current) => {
			const parsed = normalizeRegistry(current);
			const sessions = { ...parsed.sessions };
			if (parsed.corrupt !== undefined && !quarantined) {
				quarantined = true;
				quarantineCorruptRegistry(registryPath, parsed.corrupt);
				decision = { status: "noop", reason: "absent" };
				return { version: REGISTRY_VERSION, sessions };
			}
			const incumbent = sessions[input.runtimeId];
			if (incumbent === undefined) {
				decision = { status: "noop", reason: "absent" };
				return undefined;
			}
			if (incumbent.worktreeDir !== dir || incumbent.owner !== input.owner) {
				decision = { status: "noop", reason: "not-owner" };
				return undefined;
			}
			decision = { status: "released", session: incumbent };
			delete sessions[input.runtimeId];
			return { version: REGISTRY_VERSION, sessions };
		},
		{ initial: { version: REGISTRY_VERSION, sessions: {} }, createParent: true },
	);
	const result: FsmUnregisterVerdict = decision ?? { status: "noop", reason: "absent" };
	if (result.status === "released") {
		releaseHeldLock({ worktreeDir: dir, runtimeId: input.runtimeId, owner: input.owner }, opts);
	}
	return result;
}

/** Error code of a filesystem error, or `undefined` when it has none. */
function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	if (!("code" in error)) return undefined;
	const code: unknown = error.code;
	return typeof code === "string" ? code : undefined;
}

/** True for the same claimant: same worktree, runtime, and owner. */
function sameClaimant(a: FsmSessionRecord, b: FsmSessionRecord): boolean {
	return a.worktreeDir === b.worktreeDir && a.runtimeId === b.runtimeId && a.owner === b.owner;
}

/**
 * Runs `fn` under registry ownership for `runtimeId`. When a live rival holds
 * the slot, `fn` never runs and a `parked` verdict is returned. Otherwise the
 * session is registered with its worktree lock held under a running
 * `startWorktreeHeartbeat`, `fn` runs, and on settle the session is
 * unregistered — stopping the heartbeat and releasing the lock — even when
 * `fn` throws.
 */
export async function withFsmOwnership<T>(
	input: FsmSessionInput,
	fn: (session: FsmSessionRecord) => T | Promise<T>,
	opts: FsmCoordOptions = {},
): Promise<WithFsmVerdict<T>> {
	const verdict = registerSession(input, opts);
	if (verdict.status === "parked") return verdict;
	try {
		const value = await fn(verdict.session);
		return { status: "completed", value, session: verdict.session };
	} finally {
		unregisterSession(
			{ worktreeDir: input.worktreeDir, runtimeId: input.runtimeId, owner: input.owner },
			opts,
		);
	}
}

/**
 * True when the session still owns a live worktree lock: its guard is held
 * by the session's owner with a fresh `lastBeat` and a live pid (the lock's
 * own verdict, probed read-only). A guard the session owns but that is
 * stale or dead is not live — that is the dead/SIGSTOP reclaim path. With
 * no guard at all (a record written without a lock), pid liveness alone
 * decides, fail-closed when the probe throws.
 */
function isSessionLive(session: FsmSessionRecord, opts: FsmCoordOptions): boolean {
	try {
		const probe = electOwner(session.worktreeDir, LOCK_PROBE_OWNER, lockOptions(opts));
		if (probe.status === "parked") return probe.holder.owner === session.owner;
		const self = electOwner(session.worktreeDir, session.owner, lockOptions(opts));
		if (self.status === "owner" && self.incumbent !== undefined) return false;
	} catch {
		// reason: an unreadable guard (e.g. worktree removed) cannot prove
		// liveness either way; fall through to the pid probe below
	}
	const alive = opts.isAlive ?? defaultIsAlive;
	try {
		return alive(session.pid);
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
		if (errorCode(error) === "ESRCH") return false;
		return true;
	}
}

function claimantRecord(
	input: FsmSessionInput,
	opts: FsmCoordOptions,
	at: number,
): FsmSessionRecord {
	assertNonEmpty(input.stateDir, "stateDir");
	assertNonEmpty(input.runtimeId, "runtimeId");
	assertNonEmpty(input.owner, "owner");
	return {
		worktreeDir: canonicalWorktreeDir(input.worktreeDir),
		stateDir: input.stateDir,
		runtimeId: input.runtimeId,
		owner: input.owner,
		pid: opts.pid ?? process.pid,
		startedAt: opts.startedAt ?? at,
	};
}

function assertNonEmpty(value: string, name: string): void {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${name} must be a non-empty string`);
	}
}

interface NormalizedRegistry {
	sessions: Record<string, FsmSessionRecord>;
	/** Raw bytes when the registry file is present but not parseable. */
	corrupt?: string;
}

/**
 * Normalizes whatever `updateJsonAtomic` hands over: the initial value when
 * missing, the raw text when unparseable, or the parsed JSON. Malformed
 * entries are dropped; an unusable top level reports `corrupt` with the raw
 * bytes so the caller can quarantine them before rewriting.
 */
function normalizeRegistry(current: unknown): NormalizedRegistry {
	if (typeof current === "string") return { sessions: {}, corrupt: current };
	if (typeof current !== "object" || current === null || !("sessions" in current)) {
		return { sessions: {}, corrupt: "" };
	}
	const candidates: unknown = current.sessions;
	if (typeof candidates !== "object" || candidates === null) {
		return { sessions: {}, corrupt: "" };
	}
	const sessions: Record<string, FsmSessionRecord> = {};
	for (const [key, value] of Object.entries(candidates)) {
		if (isSessionRecord(value) && key === value.runtimeId) sessions[key] = cleanSession(value);
	}
	return { sessions };
}

function isSessionRecord(value: unknown): value is FsmSessionRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		"worktreeDir" in value &&
		"stateDir" in value &&
		"runtimeId" in value &&
		"owner" in value &&
		"pid" in value &&
		"startedAt" in value &&
		typeof value.worktreeDir === "string" &&
		typeof value.stateDir === "string" &&
		typeof value.runtimeId === "string" &&
		typeof value.owner === "string" &&
		typeof value.pid === "number" &&
		typeof value.startedAt === "number"
	);
}

/** Drops legacy fields (the retired registry `heartbeatAt`) from a record. */
function cleanSession(value: FsmSessionRecord): FsmSessionRecord {
	return {
		worktreeDir: value.worktreeDir,
		stateDir: value.stateDir,
		runtimeId: value.runtimeId,
		owner: value.owner,
		pid: value.pid,
		startedAt: value.startedAt,
	};
}

/** Reads the registry without writing; `undefined` when absent or unusable. */
function readSessions(registryPath: string): Record<string, FsmSessionRecord> | undefined {
	let raw: string;
	try {
		raw = readFileSync(registryPath, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || !("sessions" in parsed)) {
			return undefined;
		}
		const sessions: unknown = parsed.sessions;
		if (typeof sessions !== "object" || sessions === null) return undefined;
		const valid: Record<string, FsmSessionRecord> = {};
		for (const [key, value] of Object.entries(sessions)) {
			if (isSessionRecord(value) && key === value.runtimeId) valid[key] = cleanSession(value);
		}
		return valid;
	} catch {
		return undefined;
	}
}

/** Fresh-read fallback when a mutation loses every race: never invents ownership. */
function readVerdict(
	registryPath: string,
	me: FsmSessionRecord,
	opts: FsmCoordOptions,
): FsmVerdict {
	const sessions = readSessions(registryPath);
	const incumbent = sessions?.[me.runtimeId];
	if (incumbent === undefined) return { status: "owner", session: me };
	if (sameClaimant(incumbent, me)) return { status: "owner", session: incumbent };
	if (isSessionLive(incumbent, opts)) return { status: "parked", holder: incumbent };
	return { status: "owner", session: me };
}

/**
 * Keeps a corrupt registry's bytes aside as `<registry>.corrupt-*` before it
 * is rewritten. Best effort, never throws.
 */
function quarantineCorruptRegistry(registryPath: string, raw: string): void {
	try {
		const name = `${registryPath}.corrupt-${Date.now()}-${process.pid}`;
		writeFileSync(name, raw);
	} catch {
		// reason: quarantine is evidence preservation only; the rewrite still proceeds
	}
}
