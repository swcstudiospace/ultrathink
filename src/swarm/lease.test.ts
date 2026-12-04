// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_LEASE_MAX_ATTEMPTS,
	DEFAULT_LEASE_MS,
	claim,
	heartbeat,
	isExpired,
	sweepExpired,
} from "./lease.ts";
import type { SweepTask } from "./lease.ts";

describe("swarm lease heartbeat/requeue", () => {
	test("claim writes workerId, leaseUntil and heartbeatAt from the injected clock", () => {
		let now = 1_000;
		const lease = claim("worker-1", { now: () => now, leaseMs: 5_000 });
		expect(lease).toEqual({ workerId: "worker-1", leaseUntil: 6_000, heartbeatAt: 1_000 });

		now = 2_000;
		expect(claim("worker-2", { now: () => now })).toEqual({
			workerId: "worker-2",
			leaseUntil: 2_000 + DEFAULT_LEASE_MS,
			heartbeatAt: 2_000,
		});
	});

	test("heartbeat extends leaseUntil and advances heartbeatAt", () => {
		let now = 0;
		const leased = claim("worker-1", { now: () => now, leaseMs: 1_000 });
		now = 400;
		expect(heartbeat(leased, { now: () => now, leaseMs: 1_000 })).toEqual({
			workerId: "worker-1",
			leaseUntil: 1_400,
			heartbeatAt: 400,
		});
	});

	test("heartbeat is monotonic: a backwards clock never shortens the lease", () => {
		const leased = claim("worker-1", { now: 5_000, leaseMs: 1_000 });
		expect(heartbeat(leased, { now: 1_000, leaseMs: 1_000 })).toEqual(leased);
	});

	test("heartbeat is idempotent: repeating it at the same now changes nothing", () => {
		const leased = claim("worker-1", { now: 0, leaseMs: 1_000 });
		const once = heartbeat(leased, { now: 500, leaseMs: 1_000 });
		const twice = heartbeat(once, { now: 500, leaseMs: 1_000 });
		expect(twice).toEqual(once);
	});

	test("heartbeat and claim do not mutate their inputs", () => {
		const leased = claim("worker-1", { now: 0, leaseMs: 1_000 });
		heartbeat(leased, { now: 500, leaseMs: 1_000 });
		expect(leased).toEqual({ workerId: "worker-1", leaseUntil: 1_000, heartbeatAt: 0 });
	});

	test("isExpired is strict: leaseUntil < now", () => {
		const lease = claim("worker-1", { now: 0, leaseMs: 1_000 });
		expect(isExpired(lease, 999)).toBe(false);
		expect(isExpired(lease, 1_000)).toBe(false);
		expect(isExpired(lease, 1_001)).toBe(true);
	});

	test("sweeper requeues expired leases and leaves live ones active", () => {
		const expired: SweepTask = {
			taskId: "t-expired",
			lease: claim("worker-1", { now: 0, leaseMs: 1_000 }),
			attempts: 1,
			status: "leased",
		};
		const live: SweepTask = {
			taskId: "t-live",
			lease: claim("worker-2", { now: 5_000, leaseMs: 10_000 }),
			attempts: 1,
			status: "leased",
		};
		const queued: SweepTask = { taskId: "t-queued", lease: null, attempts: 0, status: "queued" };
		const result = sweepExpired([expired, live, queued], { now: 2_000 });
		expect(result.requeued).toEqual([
			{ taskId: "t-expired", lease: null, attempts: 2, status: "queued" },
		]);
		expect(result.degraded).toEqual([]);
		expect(result.active).toEqual([live, queued]);
		// Input list untouched.
		expect(expired.lease).not.toBeNull();
		expect(expired.attempts).toBe(1);
	});

	test("sweeper degrades expired tasks once attempts reach maxAttempts", () => {
		const task: SweepTask = {
			taskId: "t-tired",
			lease: claim("worker-1", { now: 0, leaseMs: 1_000 }),
			attempts: DEFAULT_LEASE_MAX_ATTEMPTS,
			status: "leased",
		};
		const result = sweepExpired([task], { now: 2_000 });
		expect(result.requeued).toEqual([]);
		expect(result.degraded).toEqual([
			{ taskId: "t-tired", lease: null, attempts: DEFAULT_LEASE_MAX_ATTEMPTS, status: "degraded" },
		]);
		expect(result.active).toEqual([]);
	});

	test("sweeper respects a custom maxAttempts", () => {
		const task: SweepTask = {
			taskId: "t-once",
			lease: claim("worker-1", { now: 0, leaseMs: 1_000 }),
			attempts: 1,
			status: "leased",
		};
		const result = sweepExpired([task], { now: 2_000, maxAttempts: 1 });
		expect(result.requeued).toEqual([]);
		expect(result.degraded).toHaveLength(1);
	});

	test("a heartbeated lease survives a sweep past its original expiry", () => {
		let now = 0;
		let lease = claim("worker-1", { now: () => now, leaseMs: 1_000 });
		now = 900;
		lease = heartbeat(lease, { now: () => now, leaseMs: 1_000 });
		const result = sweepExpired([{ taskId: "t1", lease, attempts: 1, status: "leased" }], {
			now: () => 1_500,
		});
		expect(result.requeued).toEqual([]);
		expect(result.active).toHaveLength(1);
	});

	test("invalid inputs fail fast", () => {
		expect(() => claim("", { now: 0 })).toThrow(TypeError);
		expect(() => claim("worker-1", { now: 0, leaseMs: 0 })).toThrow(RangeError);
		expect(() => heartbeat(claim("worker-1", { now: 0 }), { now: 0, leaseMs: -1 })).toThrow(
			RangeError,
		);
		expect(() => sweepExpired([], { now: 0, maxAttempts: 0 })).toThrow(RangeError);
	});
});
