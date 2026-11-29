// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Home-level FSM session registry for Ultrathink runs (SPE-40315).
 *
 * Coordinates ownership per `runtimeId` across worktrees: two checkouts that
 * share a `runtimeId` (different `stateDir`) elect exactly one owner; the
 * parked side never runs the FSM body. Complements the per-worktree guard in
 * `worktree-lock.ts`, which stays the single-worktree mechanism — this module
 * never reads or writes guard files.
 *
 * Registry file: `~/.ultrathink/worktree-sessions.json`
 * (`ULTRATHINK_HOME/worktree-sessions.json` when `ULTRATHINK_HOME` is set,
 * `registryPath` override in tests) holding
 * `{ version: 1, sessions: Record<runtimeId, FsmSessionRecord> }` where each
 * record is `{ worktreeDir, stateDir, runtimeId, owner, pid, startedAt,
 * heartbeatAt }` with `worktreeDir` canonicalized to an absolute realpath.
 *
 * All mutations go through `updateJsonAtomic` (no new lock primitive), so
 * racing processes serialize on the registry's file lock plus a fingerprint
 * check. A parked contender's `apply` returns `undefined`, writing nothing.
 * Re-entry with the same `(worktreeDir, runtimeId, owner)` refreshes the
 * heartbeat instead of self-parking. A corrupt registry never parks forever:
 * the raw bytes are kept aside as `<registry>.corrupt-*` and the registry is
 * rewritten from the claimant.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { updateJsonAtomic } from "../claude/atomic.ts";
import { canonicalWorktreeDir } from "./worktree-lock.ts";

/** File name of the home-level session registry. */
export const WORKTREE_SESSIONS_FILENAME = "worktree-sessions.json";

/** A heartbeat older than this is reclaimable, by default. */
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
	heartbeatAt: number;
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
	/** Heartbeat staleness threshold in ms. */
	staleMs?: number;
	/** Alias for `staleMs`; `staleMs` wins when both are set. */
	heartbeatStaleMs?: number;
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
export function resolveRegistryPath(opts: FsmCoordOptions = {}): string {
	return opts.registryPath ?? defaultRegistryPath();
}

/**
 * Registers (or refreshes) this claimant's session for `runtimeId`. The same
 * `(worktreeDir, runtimeId, owner)` re-entry refreshes the heartbeat and
 * stays owner; a live rival means `parked` with no write. A corrupt registry
 * is quarantined aside (bytes kept) and rewritten with this claimant as
 * owner, so corruption never parks forever.
 */
export function registerSession(input: FsmSessionInput, opts: FsmCoordOptions = {}): FsmVerdict {
	const registryPath = resolveRegistryPath(opts);
	const now = opts.now ?? Date.now;
	const me = claimantRecord(input, opts, now());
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
					...incumbent,
					stateDir: me.stateDir,
					pid: me.pid,
					heartbeatAt: me.heartbeatAt,
				};
				decision = { status: "owner", session };
				sessions[me.runtimeId] = session;
				return { version: REGISTRY_VERSION, sessions };
			}
			if (isSessionLive(incumbent, opts, now())) {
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
		return readVerdict(registryPath, me, opts, now());
	}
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
	const now = opts.now ?? Date.now;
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
	if (isSessionLive(incumbent, opts, now())) return { status: "parked", holder: incumbent };
	return { status: "owner", incumbent };
}

/**
 * Removes this claimant's session for `runtimeId`. Only the matching
 * `(worktreeDir, runtimeId, owner)` entry is removed: a successor that already
 * reclaimed the slot is left alone (`not-owner`), and a missing slot is
 * `absent`. Lets a crashed rival's replacement elect itself owner.
 */
export function unregisterSession(
	input: Pick<FsmSessionInput, "worktreeDir" | "runtimeId" | "owner">,
	opts: FsmCoordOptions = {},
): FsmUnregisterVerdict {
	assertNonEmpty(input.runtimeId, "runtimeId");
	assertNonEmpty(input.owner, "owner");
	const registryPath = resolveRegistryPath(opts);
	const dir = canonicalWorktreeDir(input.worktreeDir);
	let decision: FsmUnregisterVerdict = { status: "noop", reason: "absent" };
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
	return decision;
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
 * heartbeat is registered, `fn` runs, and the session is unregistered after
 * `fn` settles, even when `fn` throws.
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

/** True when the session's process is alive and its heartbeat is fresh. */
function isSessionLive(session: FsmSessionRecord, opts: FsmCoordOptions, at: number): boolean {
	const staleMs = opts.staleMs ?? opts.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS;
	if (!Number.isFinite(session.heartbeatAt) || !Number.isFinite(staleMs)) return true;
	if (at - session.heartbeatAt > staleMs) return false;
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
		heartbeatAt: at,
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
		if (isSessionRecord(value) && key === value.runtimeId) sessions[key] = value;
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
		"heartbeatAt" in value &&
		typeof value.worktreeDir === "string" &&
		typeof value.stateDir === "string" &&
		typeof value.runtimeId === "string" &&
		typeof value.owner === "string" &&
		typeof value.pid === "number" &&
		typeof value.startedAt === "number" &&
		typeof value.heartbeatAt === "number"
	);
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
			if (isSessionRecord(value) && key === value.runtimeId) valid[key] = value;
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
	at: number,
): FsmVerdict {
	const sessions = readSessions(registryPath);
	const incumbent = sessions?.[me.runtimeId];
	if (incumbent === undefined) return { status: "owner", session: me };
	if (sameClaimant(incumbent, me)) return { status: "owner", session: incumbent };
	if (isSessionLive(incumbent, opts, at)) return { status: "parked", holder: incumbent };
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
