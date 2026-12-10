// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createEchoSandboxHost, SandboxError, type SandboxHost } from "./host.ts";
import {
	createLadder,
	LADDER_LEVELS,
	LadderError,
	type KillSwitchResult,
	type LadderEvent,
	type LadderLedger,
	type LadderLevel,
	type LadderReasonKind,
	type LadderReservation,
	type LadderSnapshot,
} from "./ladder.ts";

function echoHost(slots = 2): SandboxHost {
	return createEchoSandboxHost({
		limits: { slots, leaseMs: 1_000 },
		onRun: () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
	});
}

function ladderError(error: unknown): LadderError {
	if (error instanceof LadderError) return error;
	throw new Error(`expected a LadderError, got ${String(error)}`);
}

function failing(fn: () => unknown): LadderError {
	try {
		fn();
	} catch (error) {
		return ladderError(error);
	}
	throw new Error("expected the call to throw");
}

interface FakeLedger extends LadderLedger {
	reserveCalls: { runId: string; phase: string; attempt: number; estimatedTokens: number }[];
	settled: { reservationId: number; actualTokens: number }[];
	abandoned: number[];
	headroomValue: { tokens: number; reason: string } | undefined;
	reserveError: unknown;
	nextId: number;
}

function fakeLedger(): FakeLedger {
	const ledger: FakeLedger = {
		reserveCalls: [],
		settled: [],
		abandoned: [],
		headroomValue: undefined,
		reserveError: undefined,
		nextId: 0,
		reserve(input) {
			ledger.reserveCalls.push({ ...input });
			if (ledger.reserveError !== undefined) throw ledger.reserveError;
			ledger.nextId += 1;
			return { reservationId: ledger.nextId };
		},
		settle(reservationId, actualTokens) {
			ledger.settled.push({ reservationId, actualTokens });
		},
		abandon(reservationId) {
			ledger.abandoned.push(reservationId);
		},
		headroom() {
			return ledger.headroomValue;
		},
	};
	return ledger;
}

function budgetLadder(ledger = fakeLedger()) {
	return {
		ledger,
		ladder: createLadder({ host: echoHost(), ledger, runId: "run-1", now: 100 }),
	};
}

describe("degradation transitions", () => {
	test("starts at full with an empty record", () => {
		const ladder = createLadder({ host: echoHost(), now: 100 });
		expect(LADDER_LEVELS).toEqual(["full", "targeted-tests-only", "static-only"]);
		const initialLevel: LadderLevel = ladder.level();
		expect(initialLevel).toBe("full");
		const initialSnapshot: LadderSnapshot = ladder.snapshot();
		expect(initialSnapshot.liveReservations).toBe(0);
		expect(ladder.snapshot()).toEqual({
			level: "full",
			killed: false,
			events: [],
			liveReservations: 0,
		});
	});

	test("degrades full -> targeted-tests-only with a recorded reason", () => {
		const ladder = createLadder({ host: echoHost(), now: 100 });
		const reasonKind: LadderReasonKind = "manual";
		const event: LadderEvent = ladder.degrade("targeted-tests-only", "host load high", {
			now: 250,
			reasonKind,
		});
		expect(event).toEqual({
			kind: "degrade",
			level: "targeted-tests-only",
			reasonKind: "manual",
			reason: "host load high",
			at: 250,
		});
		expect(ladder.level()).toBe("targeted-tests-only");
		expect(ladder.snapshot().events).toEqual([event]);
	});

	test("degrades targeted-tests-only -> static-only and full -> static-only directly", () => {
		const ladder = createLadder({ host: echoHost(), now: 0 });
		ladder.degrade("targeted-tests-only", "load");
		const event = ladder.degrade("static-only", "budget gone", { now: 42 });
		expect(event.level).toBe("static-only");
		expect(ladder.snapshot().events).toHaveLength(2);

		const direct = createLadder({ host: echoHost(), now: 0 });
		direct.degrade("static-only", "straight to static");
		expect(direct.level()).toBe("static-only");
		expect(direct.snapshot().events).toHaveLength(1);
	});

	test("same-level degrade is a no-op keeping the first recorded reason", () => {
		const ladder = createLadder({ host: echoHost(), now: 10 });
		ladder.degrade("targeted-tests-only", "first reason");
		const again = ladder.degrade("targeted-tests-only", "second reason", { now: 99 });
		expect(again.reason).toBe("first reason");
		expect(again.at).toBe(10);
		expect(ladder.snapshot().events).toHaveLength(1);
	});

	test("degrading to full while still full records nothing", () => {
		const ladder = createLadder({ host: echoHost(), now: 10 });
		ladder.degrade("full", "no degradation needed");
		expect(ladder.level()).toBe("full");
		expect(ladder.snapshot().events).toHaveLength(0);
	});

	test("upward moves are rejected and leave the level unchanged", () => {
		const ladder = createLadder({ host: echoHost(), now: 10 });
		ladder.degrade("static-only", "done");
		expect(failing(() => ladder.degrade("full", "recover")).kind).toBe("bad-level");
		expect(failing(() => ladder.degrade("targeted-tests-only", "recover")).kind).toBe("bad-level");
		expect(ladder.level()).toBe("static-only");
		expect(ladder.snapshot().events).toHaveLength(1);
	});

	test("unknown levels and empty reasons are rejected", () => {
		const ladder = createLadder({ host: echoHost(), now: 10 });
		expect(failing(() => ladder.degrade("bogus" as never, "x")).kind).toBe("bad-level");
		expect(failing(() => ladder.degrade("static-only", "")).kind).toBe("bad-input");
		expect(ladder.level()).toBe("full");
		expect(ladder.snapshot().events).toHaveLength(0);
	});

	test("snapshot events are copies, not the live record", () => {
		const ladder = createLadder({ host: echoHost(), now: 10 });
		ladder.degrade("targeted-tests-only", "load");
		const snapshot: LadderSnapshot = ladder.snapshot();
		const [first] = snapshot.events;
		if (first) first.reason = "tampered";
		expect(ladder.snapshot().events[0]?.reason).toBe("load");
	});

	test("an injected clock function is evaluated per call", () => {
		let tick = 100;
		const ladder = createLadder({ host: echoHost(), now: () => tick });
		ladder.degrade("targeted-tests-only", "a");
		tick = 200;
		const event = ladder.degrade("static-only", "b");
		expect(event.at).toBe(200);
	});
});

describe("bad clocks and bad caps fail closed", () => {
	test("a non-finite clock refuses degrade, acquire, and reserve without side effects", () => {
		const host = echoHost();
		const { ledger, ladder } = budgetLadder();
		const bad = createLadder({ host, ledger, runId: "run-1", now: () => Number.NaN });
		expect(failing(() => bad.degrade("static-only", "x")).kind).toBe("bad-clock");
		expect(failing(() => bad.acquire("/w/1")).kind).toBe("bad-clock");
		expect(failing(() => bad.reserveBudget(10)).kind).toBe("bad-clock");
		expect(bad.level()).toBe("full");
		expect(bad.snapshot().events).toHaveLength(0);
		expect(host.liveHandles(0)).toBe(0);
		expect(ledger.reserveCalls).toHaveLength(0);
		expect(ladder.level()).toBe("full");
	});

	test("bad caps are rejected at construction", () => {
		for (const maxConcurrent of [0, -1, 1.5, Number.NaN]) {
			expect(failing(() => createLadder({ host: echoHost(2), maxConcurrent })).kind).toBe(
				"bad-cap",
			);
		}
		expect(failing(() => createLadder({ host: echoHost(2), maxConcurrent: 3 })).kind).toBe(
			"bad-cap",
		);
	});

	test("a host with bad slots is rejected at construction", () => {
		const broken = { ...echoHost(2), limits: { slots: 0, leaseMs: 1_000 } };
		expect(failing(() => createLadder({ host: broken })).kind).toBe("bad-cap");
	});

	test("a missing or malformed host is rejected", () => {
		expect(failing(() => createLadder({ host: undefined as never })).kind).toBe("bad-input");
		expect(failing(() => createLadder({ host: {} as never })).kind).toBe("bad-input");
	});

	test("caps are re-checked against the host on every acquire", () => {
		const limits = { slots: 2, leaseMs: 1_000 };
		const host: SandboxHost = { ...echoHost(2), limits };
		const ladder = createLadder({ host, now: 0 });
		limits.slots = 0;
		expect(failing(() => ladder.acquire("/w/1")).kind).toBe("bad-cap");
		expect(ladder.level()).toBe("full");
	});
});

describe("concurrency gate", () => {
	test("acquires under the cap and honors a ladder cap below host slots", () => {
		const host = echoHost(4);
		const ladder = createLadder({ host, maxConcurrent: 1, now: 0 });
		const first = ladder.acquire("/w/1");
		expect(first.workdir).toBe("/w/1");
		expect(host.liveHandles(0)).toBe(1);
		const error = failing(() => ladder.acquire("/w/2"));
		expect(error.kind).toBe("over-cap");
		expect(ladder.level()).toBe("targeted-tests-only");
	});

	test("over-cap degrades one step and never preempts live holders", () => {
		const host = echoHost(2);
		const ladder = createLadder({ host, maxConcurrent: 2, now: 0 });
		const first = ladder.acquire("/w/1");
		ladder.acquire("/w/2");
		const error = failing(() => ladder.acquire("/w/3"));
		expect(error.kind).toBe("over-cap");
		expect(error.retryAfterMs).toBe(1_000);
		expect(ladder.level()).toBe("targeted-tests-only");
		const [event] = ladder.snapshot().events;
		expect(event?.reasonKind).toBe("concurrency-cap");
		// Both holders are untouched: still live, still able to heartbeat.
		expect(host.liveHandles(10)).toBe(2);
		expect(host.heartbeat(first, { now: 10 }).token).toBe(first.token);
	});

	test("a second over-cap at targeted-tests-only reaches static-only, then refuses as static-only", () => {
		const host = echoHost(2);
		const ladder = createLadder({ host, maxConcurrent: 1, now: 0 });
		ladder.acquire("/w/1");
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("over-cap");
		expect(ladder.level()).toBe("targeted-tests-only");
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("over-cap");
		expect(ladder.level()).toBe("static-only");
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("static-only");
		expect(host.liveHandles(0)).toBe(1);
	});

	test("the default cap is the host slot count", () => {
		const ladder = createLadder({ host: echoHost(1), now: 0 });
		ladder.acquire("/w/1");
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("over-cap");
		expect(ladder.level()).toBe("targeted-tests-only");
	});

	test("a host no-slots refusal degrades one step and surfaces as over-cap", () => {
		const inner = echoHost(2);
		const racing: SandboxHost = {
			...inner,
			liveHandles: () => 0,
			acquire: () => {
				throw new SandboxError("no-slots", "full", 500);
			},
		};
		const ladder = createLadder({ host: racing, now: 0 });
		const error = failing(() => ladder.acquire("/w/1"));
		expect(error.kind).toBe("over-cap");
		const cause: unknown = error.cause;
		expect(cause).toBeInstanceOf(SandboxError);
		if (cause instanceof SandboxError) expect(cause.kind).toBe("no-slots");
		expect(ladder.level()).toBe("targeted-tests-only");
	});

	test("non-no-slots host errors propagate unchanged", () => {
		const ladder = createLadder({ host: echoHost(2), now: 0 });
		let caught: unknown;
		try {
			ladder.acquire("/w/1", { leaseMs: 0 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SandboxError);
		if (caught instanceof SandboxError) expect(caught.kind).toBe("bad-limits");
		expect(ladder.level()).toBe("full");
	});

	test("empty workdirs are rejected before touching the host", () => {
		const host = echoHost();
		const ladder = createLadder({ host, now: 0 });
		expect(failing(() => ladder.acquire("")).kind).toBe("bad-input");
		expect(host.liveHandles(0)).toBe(0);
	});

	test("acquire at static-only level refuses without degrading further", () => {
		const host = echoHost();
		const ladder = createLadder({ host, now: 0 });
		ladder.degrade("static-only", "quiet period");
		expect(failing(() => ladder.acquire("/w/1")).kind).toBe("static-only");
		expect(host.liveHandles(0)).toBe(0);
		expect(ladder.snapshot().events).toHaveLength(1);
	});

	test("a freed slot can be acquired at the degraded level", () => {
		const host = echoHost(2);
		const ladder = createLadder({ host, maxConcurrent: 1, now: 0 });
		const first = ladder.acquire("/w/1");
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("over-cap");
		host.yield(first);
		const second = ladder.acquire("/w/2", { now: 5 });
		expect(second.workdir).toBe("/w/2");
		expect(ladder.level()).toBe("targeted-tests-only");
	});
});

describe("budget recording", () => {
	test("reserves and settles through the seam with auto attempts", () => {
		const { ledger, ladder } = budgetLadder();
		const first: LadderReservation = ladder.reserveBudget(500);
		const second = ladder.reserveBudget(300, { phase: "replay" });
		expect(first).toEqual({
			reservationId: 1,
			attempt: 1,
			phase: "trex",
			estimatedTokens: 500,
		});
		expect(second.attempt).toBe(2);
		expect(second.phase).toBe("replay");
		expect(ledger.reserveCalls).toEqual([
			{ runId: "run-1", phase: "trex", attempt: 1, estimatedTokens: 500 },
			{ runId: "run-1", phase: "replay", attempt: 2, estimatedTokens: 300 },
		]);
		expect(ladder.snapshot().liveReservations).toBe(2);
		ladder.settleBudget(first.reservationId, 450);
		expect(ledger.settled).toEqual([{ reservationId: 1, actualTokens: 450 }]);
		expect(ladder.snapshot().liveReservations).toBe(1);
		ladder.abandonBudget(second.reservationId);
		expect(ledger.abandoned).toEqual([2]);
		expect(ladder.snapshot().liveReservations).toBe(0);
	});

	test("explicit attempts are honored and the auto counter stays ahead", () => {
		const { ledger, ladder } = budgetLadder();
		ladder.reserveBudget(10, { attempt: 7 });
		const next = ladder.reserveBudget(10);
		expect(next.attempt).toBe(8);
		expect(ledger.reserveCalls.map((call) => call.attempt)).toEqual([7, 8]);
	});

	test("double settle, unknown settle, and bad amounts are rejected", () => {
		const { ledger, ladder } = budgetLadder();
		const reservation = ladder.reserveBudget(100);
		expect(failing(() => ladder.settleBudget(reservation.reservationId, -1)).kind).toBe(
			"bad-budget",
		);
		expect(failing(() => ladder.settleBudget(reservation.reservationId, 1.5)).kind).toBe(
			"bad-budget",
		);
		expect(failing(() => ladder.settleBudget(999, 1)).kind).toBe("bad-budget");
		ladder.settleBudget(reservation.reservationId, 90);
		expect(failing(() => ladder.settleBudget(reservation.reservationId, 1)).kind).toBe(
			"bad-budget",
		);
		expect(failing(() => ladder.abandonBudget(reservation.reservationId)).kind).toBe("bad-budget");
		expect(ledger.settled).toEqual([{ reservationId: 1, actualTokens: 90 }]);
	});

	test("bad estimates never reach the ledger", () => {
		const { ledger, ladder } = budgetLadder();
		for (const estimated of [0, -5, 1.5, Number.NaN]) {
			expect(failing(() => ladder.reserveBudget(estimated)).kind).toBe("bad-budget");
		}
		expect(ledger.reserveCalls).toHaveLength(0);
		expect(ladder.level()).toBe("full");
	});

	test("budget operations without a ledger fail as no-ledger", () => {
		const ladder = createLadder({ host: echoHost(), now: 0 });
		expect(failing(() => ladder.reserveBudget(10)).kind).toBe("no-ledger");
		expect(failing(() => ladder.settleBudget(1, 1)).kind).toBe("no-ledger");
		expect(failing(() => ladder.abandonBudget(1)).kind).toBe("no-ledger");
	});

	test("a ledger without a runId is rejected at construction", () => {
		expect(
			failing(() => createLadder({ host: echoHost(), ledger: fakeLedger(), now: 0 })).kind,
		).toBe("bad-input");
	});

	test("insufficient headroom breaches the ceiling: static-only, no reservation recorded", () => {
		const ledger = fakeLedger();
		ledger.headroomValue = { tokens: 10, reason: "run_token_ceiling" };
		const ladder = createLadder({ host: echoHost(), ledger, runId: "run-1", now: 500 });
		const error = failing(() => ladder.reserveBudget(11));
		expect(error.kind).toBe("budget-ceiling");
		expect(error.message).toContain("run_token_ceiling");
		expect(ladder.level()).toBe("static-only");
		const [event] = ladder.snapshot().events;
		expect(event?.reasonKind).toBe("budget-ceiling");
		expect(event?.at).toBe(500);
		expect(ledger.reserveCalls).toHaveLength(0);
		// Live work stays stopped afterwards.
		expect(failing(() => ladder.reserveBudget(1)).kind).toBe("static-only");
		expect(failing(() => ladder.acquire("/w/1")).kind).toBe("static-only");
	});

	test("an estimate exactly at headroom is allowed", () => {
		const ledger = fakeLedger();
		ledger.headroomValue = { tokens: 11, reason: "daily_token_ceiling" };
		const ladder = createLadder({ host: echoHost(), ledger, runId: "run-1", now: 0 });
		expect(ladder.reserveBudget(11).estimatedTokens).toBe(11);
		expect(ladder.level()).toBe("full");
	});

	test("a ceiling-shaped reserve refusal degrades to static-only with the cause kept", () => {
		const ledger = fakeLedger();
		const ceiling = Object.assign(new Error("token ceiling refused reservation"), {
			reason: "daily_token_ceiling",
		});
		ledger.reserveError = ceiling;
		const ladder = createLadder({ host: echoHost(), ledger, runId: "run-1", now: 7 });
		const error = failing(() => ladder.reserveBudget(100));
		expect(error.kind).toBe("budget-ceiling");
		expect(error.cause).toBe(ceiling);
		expect(ladder.level()).toBe("static-only");
		expect(ladder.snapshot().events[0]?.reason).toContain("daily_token_ceiling");
		expect(ladder.snapshot().liveReservations).toBe(0);
	});

	test("a generic ledger failure is a bad-budget wrap and does not degrade", () => {
		const ledger = fakeLedger();
		ledger.reserveError = new Error("disk on fire");
		const ladder = createLadder({ host: echoHost(), ledger, runId: "run-1", now: 7 });
		const error = failing(() => ladder.reserveBudget(100));
		expect(error.kind).toBe("bad-budget");
		expect(ladder.level()).toBe("full");
		expect(ladder.snapshot().events).toHaveLength(0);
	});

	test("a ledger returning a bad reservation id is rejected", () => {
		const ledger = fakeLedger();
		ledger.reserve = () => ({ reservationId: 0 });
		const ladder = createLadder({ host: echoHost(), ledger, runId: "run-1", now: 0 });
		expect(failing(() => ladder.reserveBudget(10)).kind).toBe("bad-budget");
		expect(ladder.snapshot().liveReservations).toBe(0);
	});

	test("settlement and abandonment stay available after degradation to static-only", () => {
		const { ledger, ladder } = budgetLadder();
		const reservation = ladder.reserveBudget(100);
		ladder.degrade("static-only", "quiet");
		ladder.settleBudget(reservation.reservationId, 80);
		expect(ledger.settled).toEqual([{ reservationId: 1, actualTokens: 80 }]);
	});
});

describe("kill switch", () => {
	test("kills every live handle, lands on static-only, and records the count", () => {
		const host = echoHost(4);
		const ladder = createLadder({ host, now: 30 });
		ladder.acquire("/w/1", { now: 31 });
		ladder.acquire("/w/2", { now: 32 });
		const result: KillSwitchResult = ladder.killSwitch("operator stop", { now: 40 });
		expect(result).toEqual({
			killed: 2,
			alreadyKilled: false,
			at: 40,
			level: "static-only",
		});
		expect(host.liveHandles(41)).toBe(0);
		expect(ladder.level()).toBe("static-only");
		expect(ladder.snapshot().killed).toBe(true);
		expect(ladder.snapshot().events).toEqual([
			{
				kind: "kill-switch",
				level: "static-only",
				reasonKind: "kill-switch",
				reason: "operator stop",
				at: 40,
				killedCount: 2,
			},
		]);
	});

	test("is idempotent: a second call does not re-invoke the host or re-record", () => {
		const inner = echoHost(2);
		let killAllCalls = 0;
		const counting: SandboxHost = {
			...inner,
			killAll: () => {
				killAllCalls += 1;
				return inner.killAll();
			},
		};
		const ladder = createLadder({ host: counting, now: 10 });
		ladder.acquire("/w/1");
		const first = ladder.killSwitch("stop");
		const second = ladder.killSwitch("stop again", { now: 99 });
		expect(first.killed).toBe(1);
		expect(second).toEqual({
			killed: 0,
			alreadyKilled: true,
			at: 10,
			level: "static-only",
		});
		expect(killAllCalls).toBe(1);
		expect(ladder.snapshot().events).toHaveLength(1);
	});

	test("after the kill, acquire and reserve refuse as killed while accounting still settles", () => {
		const { ledger, ladder } = budgetLadder();
		const reservation = ladder.reserveBudget(100);
		ladder.acquire("/w/1");
		ladder.killSwitch();
		expect(failing(() => ladder.acquire("/w/2")).kind).toBe("killed");
		expect(failing(() => ladder.reserveBudget(10)).kind).toBe("killed");
		ladder.settleBudget(reservation.reservationId, 60);
		expect(ledger.settled).toEqual([{ reservationId: 1, actualTokens: 60 }]);
	});

	test("kill with no live handles records zero and still blocks new work", () => {
		const ladder = createLadder({ host: echoHost(), now: 3 });
		const result = ladder.killSwitch();
		expect(result.killed).toBe(0);
		expect(result.alreadyKilled).toBe(false);
		expect(ladder.snapshot().events[0]?.reason).toBe("kill switch engaged");
		expect(failing(() => ladder.acquire("/w/1")).kind).toBe("killed");
	});

	test("a bad clock never blocks the kill itself", () => {
		const host = echoHost(2);
		const ladder = createLadder({ host, now: () => Number.NaN });
		// Acquire through the host directly: the ladder gate rightly refuses
		// new work on a bad clock, but the kill switch must still fire.
		host.acquire("/w/1", { now: 0 });
		const result = ladder.killSwitch("emergency", { now: () => Number.POSITIVE_INFINITY });
		expect(result.killed).toBe(1);
		expect(result.at).toBe(0);
		expect(host.liveHandles(0)).toBe(0);
		expect(ladder.snapshot().killed).toBe(true);
	});

	test("kill from a degraded level records a single kill event at static-only", () => {
		const host = echoHost(2);
		const ladder = createLadder({ host, now: 0 });
		ladder.degrade("targeted-tests-only", "load");
		ladder.acquire("/w/1");
		ladder.killSwitch("stop");
		const events = ladder.snapshot().events;
		expect(events).toHaveLength(2);
		expect(events[1]?.kind).toBe("kill-switch");
		expect(events[1]?.level).toBe("static-only");
	});
});
