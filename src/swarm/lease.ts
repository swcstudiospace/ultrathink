// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm lease primitive — clock-injected claim/heartbeat/sweep with no timers.
 *
 * A worker claims a task and receives a lease `{workerId, leaseUntil,
 * heartbeatAt}`. Heartbeats extend `leaseUntil` monotonically and
 * idempotently, so a live worker is never reaped and a repeated heartbeat
 * never double-extends. The caller drives {@link sweepExpired} whenever it
 * likes (after each drain step, on wake, on demand); expiry is purely a
 * function of the injected clock, which keeps every path deterministic in
 * tests. No timers are scheduled here.
 */

/** Default lease duration when none is requested: 30s. */
export const DEFAULT_LEASE_MS = 30_000;
/**
 * Default bounded attempts per task (mirrors pool MAX_TASK_ATTEMPTS):
 * two attempts total, then degraded — never infinite.
 */
export const DEFAULT_LEASE_MAX_ATTEMPTS = 2;

/** Injected clock: returns the current epoch milliseconds. */
export type LeaseClock = () => number;

/** Options shared by claim/heartbeat: lease duration and the clock. */
export interface LeaseOptions {
	/** Lease duration in milliseconds. Defaults to {@link DEFAULT_LEASE_MS}. */
	leaseMs?: number;
	/**
	 * Current time in epoch milliseconds, or a clock returning it.
	 * Defaults to `Date.now`, evaluated per call.
	 */
	now?: number | LeaseClock;
}

/** A task lease as written by {@link claim} and extended by {@link heartbeat}. */
export interface Lease {
	/** Worker holding the task. */
	workerId: string;
	/** Epoch ms at/after which the lease is expired unless heartbeated. */
	leaseUntil: number;
	/** Epoch ms of the last claim or heartbeat. */
	heartbeatAt: number;
}

/** Sweep-side task status: held, waiting to be claimed again, or exhausted. */
type LeaseTaskStatus = "leased" | "queued" | "degraded";

/** One task as seen by {@link sweepExpired}. */
export interface SweepTask {
	taskId: string;
	/** Current lease, or `null` when unclaimed/queued/degraded. */
	lease: Lease | null;
	/** Claims issued so far for this task. */
	attempts: number;
	status: LeaseTaskStatus;
}

/** Options for {@link sweepExpired}. */
export interface SweepOptions {
	/** Current time in epoch milliseconds, or a clock returning it. */
	now?: number | LeaseClock;
	/** Max claims per task before it degrades. Defaults to {@link DEFAULT_LEASE_MAX_ATTEMPTS}. */
	maxAttempts?: number;
}

/** Partitioned outcome of {@link sweepExpired}; inputs are never mutated. */
export interface SweepResult {
	/** Expired tasks returned to `queued` with their lease cleared. */
	requeued: SweepTask[];
	/** Expired tasks whose attempts reached `maxAttempts`. */
	degraded: SweepTask[];
	/** Tasks left untouched: unleased, or leased and unexpired. */
	active: SweepTask[];
}

function resolveNow(now: number | LeaseClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}

function resolveLeaseMs(leaseMs: number | undefined): number {
	const ms = leaseMs ?? DEFAULT_LEASE_MS;
	if (!Number.isFinite(ms) || ms <= 0) {
		throw new RangeError(`leaseMs must be a positive finite number, got ${ms}`);
	}
	return ms;
}

function resolveMaxAttempts(maxAttempts: number | undefined): number {
	const max = maxAttempts ?? DEFAULT_LEASE_MAX_ATTEMPTS;
	if (!Number.isInteger(max) || max <= 0) {
		throw new RangeError(`maxAttempts must be a positive integer, got ${max}`);
	}
	return max;
}

/**
 * Claim a task for `workerId`: write the lease with `heartbeatAt` at the
 * injected now and `leaseUntil` one lease duration later. Pure — returns a
 * fresh lease; the caller stores it.
 */
export function claim(workerId: string, opts: LeaseOptions = {}): Lease {
	if (workerId.trim() === "") {
		throw new TypeError("workerId must be a non-empty string");
	}
	const at = resolveNow(opts.now);
	const leaseMs = resolveLeaseMs(opts.leaseMs);
	return { workerId, leaseUntil: at + leaseMs, heartbeatAt: at };
}

/**
 * Heartbeat `lease` at the injected now: advance `heartbeatAt` to now and
 * `leaseUntil` to now plus one lease duration. Monotonic — a stale or
 * backwards clock never shortens either field — and idempotent — repeating
 * a heartbeat at the same now returns an equal lease. Pure.
 */
export function heartbeat(lease: Lease, opts: LeaseOptions = {}): Lease {
	const at = resolveNow(opts.now);
	const leaseMs = resolveLeaseMs(opts.leaseMs);
	return {
		workerId: lease.workerId,
		heartbeatAt: Math.max(lease.heartbeatAt, at),
		leaseUntil: Math.max(lease.leaseUntil, at + leaseMs),
	};
}

/** Whether `lease` is expired at `now`: strictly `leaseUntil < now`. */
export function isExpired(lease: Lease, now: number | LeaseClock = Date.now()): boolean {
	return lease.leaseUntil < resolveNow(now);
}

/**
 * Reap expired leases at the injected now: a `leased` task whose
 * `leaseUntil < now` and which no heartbeat extended is requeued (lease
 * cleared, attempts incremented) while attempts remain, and degraded
 * (lease cleared, status `degraded`) once the next attempt would exceed
 * `maxAttempts`. Unexpired and unleased tasks pass through in `active`.
 * Pure — returns new task objects and never mutates the input list.
 */
export function sweepExpired(tasks: readonly SweepTask[], opts: SweepOptions = {}): SweepResult {
	const at = resolveNow(opts.now);
	const maxAttempts = resolveMaxAttempts(opts.maxAttempts);
	const requeued: SweepTask[] = [];
	const degraded: SweepTask[] = [];
	const active: SweepTask[] = [];
	for (const task of tasks) {
		if (task.status !== "leased" || task.lease === null || !isExpired(task.lease, at)) {
			active.push(task);
			continue;
		}
		const attempts = task.attempts + 1;
		if (attempts > maxAttempts) {
			degraded.push({
				taskId: task.taskId,
				lease: null,
				attempts: task.attempts,
				status: "degraded",
			});
		} else {
			requeued.push({ taskId: task.taskId, lease: null, attempts, status: "queued" });
		}
	}
	return { requeued, degraded, active };
}
