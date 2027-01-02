// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm TREX sandbox host contract (Greptile-Parity Phase 6, SPE-46306).
 *
 * The host-agnostic lifecycle every TREX sandbox honours: bounded slots,
 * explicit yield, and no preemption. A holder can only ever affect its
 * own handle; `killAll` is the separate, explicit kill switch (SPE-46309)
 * and never part of normal lifecycle. Expiry is clock-injected, so
 * every path is deterministic in tests.
 *
 * The Realm sandbox adapter (`realm-host.ts`, SPE-46304) implements this
 * interface over the sibling Realm daemon; the echo host below stands in
 * for tests and rehearsal. Nothing here invents the Realm API.
 */
export interface SandboxLimits {
	/** Maximum concurrent holders. */
	slots: number;
	/** Default handle lease in ms. */
	leaseMs: number;
}

export interface SandboxHandle {
	slot: number;
	/** Opaque holder token; presented on every operation. */
	token: string;
	workdir: string;
	issuedAt: number;
	expiresAt: number;
}

/**
 * One tracked file whose content the plan's own suite rewrote by
 * design during a run, attributed by the runner host under the
 * suite-rewrite ruling (owner ruling, 2027-01-02): the step's plan
 * declared the path as a suite output and a confirmation
 * re-execution of the same step demonstrably wrote it again.
 * Hosts that cannot attribute rewrites never set this.
 */
export interface SuiteRewriteRecord {
	/** Workdir-relative tracked path the suite rewrote. */
	path: string;
	/** OID of the pinned tree entry the file started from. */
	pinnedOid: string;
	/**
	 * Digest of the bytes the path carries once the run - including
	 * its attribution confirmation - has settled, in the same
	 * content-hash terms the host's pristine verification uses: the
	 * state later steps on the handle are judged against.
	 */
	finalDigest: string;
}

export interface SandboxRunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/**
	 * Suite-attributed tracked-content rewrites this run produced
	 * (suite-rewrite ruling, 2027-01-02). Present only when at
	 * least one declared path's content actually changed; the
	 * verdict a caller returns is the pinned tree's verdict PLUS
	 * this disclosure, never a silent substitution.
	 */
	suiteRewrites?: readonly SuiteRewriteRecord[];
}

export type SandboxErrorKind =
	| "no-slots"
	| "unknown-handle"
	| "expired"
	| "bad-command"
	| "bad-limits"
	| "bad-clock"
	| "filter"
	| "transport";

export class SandboxError extends Error {
	readonly retryAfterMs?: number;
	/** Stable machine-readable sub-code (e.g. "filter-driver"); never parse `message`. */
	readonly code?: string;
	constructor(
		readonly kind: SandboxErrorKind,
		detail: string,
		retryAfterMs?: number,
		code?: string,
	) {
		super(`sandbox ${kind}: ${detail}`);
		this.retryAfterMs = retryAfterMs;
		this.code = code;
	}
}

/** Minimal clock: epoch milliseconds, evaluated per call. */
export type SandboxClock = () => number;

export interface AcquireOptions {
	leaseMs?: number;
	now?: number | SandboxClock;
}

export interface RunOptions {
	timeoutMs: number;
	maxBytes?: number;
	now?: number | SandboxClock;
	/**
	 * Workdir-relative tracked paths the plan declares this step's
	 * own suite rewrites by design (suite-rewrite ruling, owner
	 * ruling 2027-01-02) - generated or measured artefacts the
	 * suite regenerates in place, e.g. a timings document its own
	 * test cycle rewrites. A declaration never excuses a change
	 * by itself: the runner host attributes a declared path's
	 * content change only when a confirmation re-execution of the
	 * same step writes the path again, and reports every
	 * attributed rewrite on the result. Undeclared tracked-content
	 * changes refuse exactly as before. Hosts without an
	 * attribution judgement ignore the field.
	 */
	suiteRewrites?: readonly string[];
}

/** The host contract. Implementations never preempt another holder's handle. */
export interface SandboxHost {
	readonly limits: SandboxLimits;
	acquire(workdir: string, options?: AcquireOptions): SandboxHandle;
	heartbeat(
		handle: SandboxHandle,
		options?: { leaseMs?: number; now?: number | SandboxClock },
	): SandboxHandle;
	yield(handle: SandboxHandle): void;
	run(
		handle: SandboxHandle,
		cmd: readonly string[],
		options: RunOptions,
	): Promise<SandboxRunResult>;
	kill(handle: SandboxHandle): void;
	/** Explicit kill switch: terminates every live handle. Never implicit. */
	killAll(): number;
	/** Live handle count, for caps and ladders. Sweeps expired leases first. */
	liveHandles(now?: number | SandboxClock): number;
}

function resolveNow(now: number | SandboxClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}

function resolveCheckedNow(now: number | SandboxClock | undefined, where: string): number {
	const resolved = resolveNow(now);
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new SandboxError("bad-clock", `expected a finite clock at ${where}`);
	}
	return resolved;
}
function checkedLease(leaseMs: number | undefined, fallback: number): number {
	const resolved = leaseMs ?? fallback;
	if (!Number.isFinite(resolved) || resolved <= 0) {
		throw new SandboxError("bad-limits", "expected a finite leaseMs > 0");
	}
	return resolved;
}

export interface EchoHostOptions {
	limits?: Partial<SandboxLimits>;
	/** Scripted responder; defaults to a clean empty run. */
	onRun?: (cmd: readonly string[]) => SandboxRunResult | Promise<SandboxRunResult>;
}

interface LiveHandle extends SandboxHandle {
	killed: boolean;
}

/**
 * In-memory host for tests and rehearsal. Enforces slots, leases, and
 * no-preemption exactly like a real host; runs nothing, responds from
 * the scripted responder.
 */
export function createEchoSandboxHost(options: EchoHostOptions = {}): SandboxHost {
	const limits: SandboxLimits = {
		slots: options.limits?.slots ?? 2,
		leaseMs: options.limits?.leaseMs ?? 60_000,
	};
	if (!Number.isInteger(limits.slots) || limits.slots <= 0) {
		throw new SandboxError("bad-limits", "expected a positive integer slot count");
	}
	checkedLease(limits.leaseMs, 1);
	const live = new Map<number, LiveHandle>();
	const onRun = options.onRun ?? (() => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }));
	let tokenCounter = 0;

	function liveValid(handle: SandboxHandle, now: number): LiveHandle {
		const record = live.get(handle.slot);
		if (!record || record.token !== handle.token || record.killed) {
			throw new SandboxError("unknown-handle", "no live handle for this slot and token");
		}
		if (now >= record.expiresAt) {
			live.delete(handle.slot);
			throw new SandboxError("expired", "handle lease has expired");
		}
		return record;
	}

	function sweep(now: number): void {
		for (const [slot, record] of live) {
			if (now >= record.expiresAt) live.delete(slot);
		}
	}

	return {
		limits,
		acquire(workdir: string, acquireOptions: AcquireOptions = {}): SandboxHandle {
			if (typeof workdir !== "string" || workdir.length === 0) {
				throw new SandboxError("bad-limits", "expected a non-empty workdir");
			}
			const now = resolveCheckedNow(acquireOptions.now, "acquire");
			sweep(now);
			const free = Array.from({ length: limits.slots }, (_, slot) => slot).find(
				(slot) => !live.has(slot),
			);
			if (free === undefined) {
				const earliest = Math.min(...[...live.values()].map((record) => record.expiresAt));
				throw new SandboxError(
					"no-slots",
					"all sandbox slots are held",
					Math.max(earliest - now, 0),
				);
			}
			const leaseMs = checkedLease(acquireOptions.leaseMs, limits.leaseMs);
			tokenCounter += 1;
			const handle: LiveHandle = {
				slot: free,
				token: `echo-${tokenCounter}`,
				workdir,
				issuedAt: now,
				expiresAt: now + leaseMs,
				killed: false,
			};
			live.set(free, handle);
			const { killed: _killed, ...publicHandle } = handle;
			return publicHandle;
		},
		heartbeat(handle: SandboxHandle, heartbeatOptions = {}): SandboxHandle {
			const now = resolveCheckedNow(heartbeatOptions.now, "heartbeat");
			const record = liveValid(handle, now);
			const leaseMs = checkedLease(heartbeatOptions.leaseMs, record.expiresAt - record.issuedAt);
			record.expiresAt = now + leaseMs;
			record.issuedAt = now;
			const { killed: _killed, ...publicHandle } = { ...record };
			return publicHandle;
		},
		yield(handle: SandboxHandle): void {
			const record = live.get(handle.slot);
			if (!record || record.token !== handle.token) return;
			live.delete(handle.slot);
		},
		async run(
			handle: SandboxHandle,
			cmd: readonly string[],
			runOptions: RunOptions,
		): Promise<SandboxRunResult> {
			if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== "string")) {
				throw new SandboxError("bad-command", "expected a non-empty string command");
			}
			if (!Number.isFinite(runOptions.timeoutMs) || runOptions.timeoutMs <= 0) {
				throw new SandboxError("bad-command", "expected a finite timeoutMs > 0");
			}
			const maxBytes = runOptions.maxBytes;
			if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
				throw new SandboxError("bad-command", "expected a finite maxBytes > 0");
			}
			liveValid(handle, resolveCheckedNow(runOptions.now, "run"));
			const result = await onRun(cmd);
			return {
				...result,
				stdout: maxBytes === undefined ? result.stdout : result.stdout.slice(0, maxBytes),
				stderr: maxBytes === undefined ? result.stderr : result.stderr.slice(0, maxBytes),
			};
		},
		kill(handle: SandboxHandle): void {
			const record = live.get(handle.slot);
			if (!record || record.token !== handle.token) return;
			record.killed = true;
			live.delete(handle.slot);
		},
		killAll(): number {
			const count = live.size;
			live.clear();
			return count;
		},
		liveHandles(now?: number | SandboxClock): number {
			sweep(resolveCheckedNow(now, "liveHandles"));
			return live.size;
		},
	};
}
