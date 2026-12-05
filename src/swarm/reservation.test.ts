// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm capacity reservations: no dispatch without a hold, idempotent
 * expiry/release (no-ops on terminal records), no double commit, stale
 * fencing after a re-hold, bounded fallback use, and reservation-aware
 * resume (committed work replays, expired holds re-hold with a new token).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_WIRE_VERSION } from "./contract.ts";
import { createPool } from "./pool.ts";
import { commitStep, createStepStore } from "./step-commit.ts";
import {
	DEFAULT_MAX_FALLBACKS,
	ReservationRefusedError,
	assertHoldForDispatch,
	commitStepWithReservation,
	createFallbackGraph,
	createReservationLedger,
	drainWithReservations,
	newCapacityMessage,
	newCommitMessage,
	newExpireMessage,
	newHoldMessage,
	newReleaseMessage,
	newUpdateMessage,
	parseReservationId,
	planResume,
	reservationIdFor,
	resolveFallbackRoute,
	resumeHolds,
	validateReservationMessage,
} from "./reservation.ts";

function ledger(capacity = 2) {
	let now = 1_000;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		led: createReservationLedger({ capacity, now: () => now }),
	};
}

function skillTree(...names: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-reservation-"));
	for (const name of names) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	return dir;
}

describe("reservation wire messages", () => {
	test("hold message stamps the pinned wire version and a deterministic id", () => {
		const message = newHoldMessage("unit-a", "worker-1", 1, 1, 31_000, {
			correlationId: "corr-1",
		});
		expect(message.wireVersion).toBe(CURRENT_WIRE_VERSION);
		expect(message.reservationId).toBe(reservationIdFor("unit-a", 1));
		expect(validateReservationMessage(message)).toEqual([]);
		expect(message.msgId).toBe(newHoldMessage("unit-a", "worker-1", 1, 1, 31_000, {
			correlationId: "corr-1",
		}).msgId);
		expect(message.msgId).not.toBe(newCommitMessage("unit-a", 1, { correlationId: "corr-1" }).msgId);
	});

	test("every kind conforms and non-records miss fields", () => {
		const capacity = newCapacityMessage(4, 1, 1, { correlationId: "corr-1" });
		const update = newUpdateMessage("unit-a", "unit-a", "unit-b", 1, 1, {
			correlationId: "corr-1",
		});
		expect(validateReservationMessage(capacity)).toEqual([]);
		expect(validateReservationMessage(update)).toEqual([]);
		expect(validateReservationMessage(null).length).toBeGreaterThan(0);
		expect(validateReservationMessage({ kind: "hold" }).length).toBeGreaterThan(1);
		expect(newReleaseMessage("unit-a", 1, { correlationId: "c" }).kind).toBe("release");
		expect(newExpireMessage("unit-a", 1, { correlationId: "c" }).kind).toBe("expire");
	});

	test("reservation ids round-trip; malformed ids are null", () => {
		expect(parseReservationId("unit-a#3")).toEqual({ unitId: "unit-a", fencingToken: 3 });
		expect(parseReservationId("nohash")).toBeNull();
		expect(parseReservationId("#2")).toBeNull();
		expect(parseReservationId("unit-a#0")).toBeNull();
	});

	test("hold builder validates unit, worker and weight", () => {
		expect(() => newHoldMessage("", "w", 1, 1, 1, { correlationId: "c" })).toThrow(TypeError);
		expect(() => newHoldMessage("u", "w", 1, 0, 1, { correlationId: "c" })).toThrow(RangeError);
	});
});

describe("capacity ledger admission", () => {
	test("admits under capacity; over-capacity is rejected without throwing", () => {
		const { led, now } = ledger(2);
		const first = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		expect(first.verdict).toBe("admitted");
		expect(first.hold?.fencingToken).toBe(1);
		led.hold({ unitId: "unit-b", workerId: "w1" }, { now });
		const over = led.hold({ unitId: "unit-c", workerId: "w1" }, { now });
		expect(over.verdict).toBe("rejected");
		expect(over.hold).toBeUndefined();
		expect(led.usedCapacity({ now })).toBe(2);
		expect(led.availableCapacity({ now })).toBe(0);
	});

	test("commit frees capacity for the next admission", () => {
		const { led, now } = ledger(1);
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		expect(led.hold({ unitId: "unit-b", workerId: "w1" }, { now }).verdict).toBe("rejected");
		const committed = led.commit(held.hold!.reservationId, 1, { now });
		expect(committed.status).toBe("committed");
		expect(led.hold({ unitId: "unit-b", workerId: "w1" }, { now }).verdict).toBe("admitted");
	});

	test("weights price against capacity", () => {
		const { led, now } = ledger(3);
		expect(led.hold({ unitId: "unit-a", workerId: "w1", weight: 2 }, { now }).verdict).toBe("admitted");
		expect(led.hold({ unitId: "unit-b", workerId: "w1", weight: 2 }, { now }).verdict).toBe("rejected");
		expect(led.hold({ unitId: "unit-b", workerId: "w1", weight: 1 }, { now }).verdict).toBe("admitted");
	});

	test("full ledger with a fallback graph defers onto the bounded route", () => {
		const { led, now } = ledger(1);
		led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		const graph = createFallbackGraph([{ from: "unit-b", to: "unit-standby" }]);
		const deferred = led.hold(
			{ unitId: "unit-b", workerId: "w1" },
			{ now, fallbackGraph: graph },
		);
		expect(deferred.verdict).toBe("deferred");
		expect(deferred.fallback).toEqual({ to: "unit-standby", hop: 1 });
	});
});

describe("commit, fencing, idempotent release/expire", () => {
	test("double commit replays the same record: no double commit", () => {
		const { led, now } = ledger();
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		const first = led.commit(held.hold!.reservationId, 1, { now });
		const second = led.commit(held.hold!.reservationId, 1, { now });
		expect(second).toEqual(first);
		expect(led.get(held.hold!.reservationId)).toEqual(first);
	});

	test("commit without a live hold refuses typed", () => {
		const { led, now } = ledger();
		expect(() => led.commit("unit-ghost#1", 1, { now })).toThrow(ReservationRefusedError);
		try {
			led.commit("unit-ghost#1", 1, { now });
		} catch (error) {
			expect((error as ReservationRefusedError).code).toBe("RESERVATION_REFUSED");
		}
	});

	test("re-hold supersedes and bumps the fencing token; stale commits refuse", () => {
		const { led, now } = ledger();
		const first = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		const second = led.hold({ unitId: "unit-a", workerId: "w2" }, { now });
		expect(second.hold?.fencingToken).toBe(2);
		expect(led.get(first.hold!.reservationId)?.status).toBe("superseded");
		expect(() => led.commit(first.hold!.reservationId, 1, { now })).toThrow(ReservationRefusedError);
		try {
			led.commit(first.hold!.reservationId, 1, { now });
		} catch (error) {
			expect((error as ReservationRefusedError).code).toBe("FENCING_STALE");
		}
		expect(led.commit(second.hold!.reservationId, 2, { now }).status).toBe("committed");
	});

	test("release and expire are idempotent no-ops on terminal records", () => {
		const { led, now } = ledger();
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		const released = led.release(held.hold!.reservationId, { now });
		expect(released.status).toBe("released");
		expect(led.release(held.hold!.reservationId, { now })).toEqual(released);
		expect(led.expire(held.hold!.reservationId, { now })).toEqual(released);

		const second = led.hold({ unitId: "unit-b", workerId: "w1" }, { now });
		const expired = led.expire(second.hold!.reservationId, { now });
		expect(expired.status).toBe("expired");
		expect(led.expire(second.hold!.reservationId, { now })).toEqual(expired);
		expect(led.release(second.hold!.reservationId, { now })).toEqual(expired);
	});

	test("expire never un-commits a committed hold", () => {
		const { led, now } = ledger();
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now });
		const committed = led.commit(held.hold!.reservationId, 1, { now });
		expect(led.expire(held.hold!.reservationId, { now })).toEqual(committed);
	});

	test("expired holds cannot commit and sweep frees capacity", () => {
		const env = ledger(1);
		const held = env.led.hold({ unitId: "unit-a", workerId: "w1", ttlMs: 100 }, { now: env.now });
		env.advance(101);
		expect(() => env.led.commit(held.hold!.reservationId, 1, { now: env.now })).toThrow(
			ReservationRefusedError,
		);
		const swept = env.led.sweepExpired({ now: env.now });
		expect(swept.map((r) => r.reservationId)).toEqual([held.hold!.reservationId]);
		expect(env.led.hold({ unitId: "unit-b", workerId: "w1" }, { now: env.now }).verdict).toBe("admitted");
	});

	test("assertHoldForDispatch refuses a unit with no live hold", () => {
		const { led, now } = ledger();
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now }).hold!;
		expect(() => assertHoldForDispatch(led, held, { now })).not.toThrow();
		led.release(held.reservationId, { now });
		expect(() => assertHoldForDispatch(led, held, { now })).toThrow(ReservationRefusedError);
	});
});

describe("fallback route graph", () => {
	test("resolves one hop by default and refuses the second", () => {
		const graph = createFallbackGraph([
			{ from: "unit-a", to: "unit-b" },
			{ from: "unit-b", to: "unit-c" },
		]);
		expect(resolveFallbackRoute(graph, "unit-a")).toEqual({ to: "unit-b", hop: 1 });
		expect(resolveFallbackRoute(graph, "unit-a", { usedHops: DEFAULT_MAX_FALLBACKS })).toBeNull();
		expect(resolveFallbackRoute(graph, "unit-missing")).toBeNull();
	});

	test("cycles do not loop: a route back into visited is refused", () => {
		const graph = createFallbackGraph([{ from: "unit-a", to: "unit-b" }]);
		expect(resolveFallbackRoute(graph, "unit-a", { visited: ["unit-a", "unit-b"] })).toBeNull();
		const cycle = createFallbackGraph([
			{ from: "unit-a", to: "unit-b" },
			{ from: "unit-b", to: "unit-a" },
		]);
		expect(resolveFallbackRoute(cycle, "unit-a", { usedHops: 0, maxHops: 5 })).toEqual({
			to: "unit-b",
			hop: 1,
		});
	});

	test("first edge per unit wins deterministically", () => {
		const graph = createFallbackGraph([
			{ from: "unit-a", to: "unit-first" },
			{ from: "unit-a", to: "unit-second" },
		]);
		expect(resolveFallbackRoute(graph, "unit-a")?.to).toBe("unit-first");
	});
});

describe("reservation-aware drain", () => {
	const FULL = ["how", "architect", "arena", "tdd", "interrogate", "no-comments"];

	test("no dispatch without a hold: run is never invoked for an unheld unit", async () => {
		const dir = skillTree(...FULL);
		try {
			const created = createPool({ skillsDir: dir, size: 2 });
			expect(created.ok).toBe(true);
			if (!created.ok) return;
			const { led, now } = ledger(4);
			const calls: string[] = [];
			const run = async (_worker: unknown, task: { id: string }) => {
				calls.push(task.id);
				return true;
			};
			const results = await drainWithReservations(
				created.pool,
				[
					{ id: "unit-held", stage: "execute" },
					{ id: "unit-unheld", stage: "execute" },
				],
				// biome-ignore lint/suspicious/noExplicitAny: test stub mirrors the pool seam
				run as never,
				{
					ledger: led,
					now,
				holdFor: (task) => (task.id === "unit-held" ? { unitId: task.id, workerId: "w1" } : null),
				},
			);
			expect(calls).toEqual(["unit-held"]);
			expect(results[0]?.status).toBe("running");
			expect(results[0]?.fencingToken).toBe(1);
			expect(results[1]?.status).toBe("blocked");
			expect(results[1]?.attempts).toBe(0);
			expect(results[1]?.admission.reason).toContain("no dispatch without a hold");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("success commits exactly once; failure releases the hold", async () => {
		const dir = skillTree(...FULL);
		try {
			const created = createPool({ skillsDir: dir, size: 1 });
			expect(created.ok).toBe(true);
			if (!created.ok) return;
			const { led, now } = ledger(4);
			const run = async (_worker: unknown, task: { id: string }) => task.id === "unit-ok";
			const results = await drainWithReservations(
				created.pool,
				[
					{ id: "unit-ok", stage: "execute" },
					{ id: "unit-fail", stage: "execute" },
				],
				run as never,
				{ ledger: led, now, holdFor: (task) => ({ unitId: task.id, workerId: "w1" }) },
			);
			expect(results[0]?.status).toBe("running");
			expect(results[1]?.status).toBe("degraded");
			expect(led.activeHoldFor("unit-ok", { now })).toBeUndefined();
			expect(led.activeHoldFor("unit-fail", { now })).toBeUndefined();
			expect(led.snapshot().filter((r) => r.status === "committed")).toHaveLength(1);
			expect(led.snapshot().filter((r) => r.status === "released")).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejected admission blocks with run untouched", async () => {
		const dir = skillTree(...FULL);
		try {
			const created = createPool({ skillsDir: dir, size: 1 });
			expect(created.ok).toBe(true);
			if (!created.ok) return;
			const { led, now } = ledger(1);
			led.hold({ unitId: "unit-blocker", workerId: "w1" }, { now });
			let called = false;
			const results = await drainWithReservations(
				created.pool,
				[{ id: "unit-waiting", stage: "execute" }],
				(async () => {
					called = true;
					return true;
				}) as never,
				{ ledger: led, now, holdFor: (task) => ({ unitId: task.id, workerId: "w1" }) },
			);
			expect(called).toBe(false);
			expect(results[0]?.status).toBe("blocked");
			expect(results[0]?.admission.verdict).toBe("rejected");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("reservation-aware resume", () => {
	test("committed units replay; fresh units re-hold with a bumped fencing token", () => {
		let now = 1_000;
		const led = createReservationLedger({ capacity: 4, now: () => now });
		let store = createStepStore();
		store = commitStep(store, { unitId: "unit-done", stepSeq: 1, payload: "x" }).store;
		const plans = planResume(store, led, ["unit-done", "unit-fresh"], { now: () => now });
		expect(plans[0]).toMatchObject({ unitId: "unit-done", action: "replay-committed", nextSeq: 2 });
		expect(plans[1]).toMatchObject({ unitId: "unit-fresh", action: "rehold-required" });

		const resumed = resumeHolds(led, plans, { workerId: "w1", now: () => now });
		expect(resumed[1]?.admission.verdict).toBe("admitted");
		expect(resumed[1]?.fencingToken).toBe(1);
		expect(led.activeHoldFor("unit-fresh", { now: () => now })?.fencingToken).toBe(1);
	});

	test("a live hold resumes with its token; an expired hold re-holds with a new one", () => {
		let now = 1_000;
		const led = createReservationLedger({ capacity: 4, now: () => now });
		const store = createStepStore();
		const first = led.hold({ unitId: "unit-a", workerId: "w1", ttlMs: 100 }, { now: () => now });
		let plans = planResume(store, led, ["unit-a"], { now: () => now });
		expect(plans[0]).toMatchObject({ action: "resume-with-hold", fencingToken: 1 });

		now += 101; // the pre-crash hold expires
		plans = planResume(store, led, ["unit-a"], { now: () => now });
		expect(plans[0]).toMatchObject({ action: "rehold-required" });
		const resumed = resumeHolds(led, plans, { workerId: "w2", now: () => now });
		expect(resumed[0]?.fencingToken).toBe(2);
		expect(() => led.commit(first.hold!.reservationId, 1, { now: () => now })).toThrow(
			ReservationRefusedError,
		);
		expect(led.commit(resumed[0]!.reservationId, 2, { now: () => now }).status).toBe("committed");
	});

	test("step commits through the ledger gate refuse without a live hold", () => {
		let now = 1_000;
		const led = createReservationLedger({ capacity: 2, now: () => now });
		const store = createStepStore();
		const held = led.hold({ unitId: "unit-a", workerId: "w1" }, { now: () => now }).hold!;
		const landed = commitStepWithReservation(
			store,
			{ unitId: "unit-a", stepSeq: 1, payload: "x" },
			led,
			held,
			{ now: () => now },
		);
		expect(landed.entry.payload).toBe("x");
		led.release(held.reservationId, { now: () => now });
		expect(() =>
			commitStepWithReservation(
				landed.store,
				{ unitId: "unit-a", stepSeq: 2, payload: "y" },
				led,
				held,
				{ now: () => now },
			),
		).toThrow(ReservationRefusedError);
	});
});
