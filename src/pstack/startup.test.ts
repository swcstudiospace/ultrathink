// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	STARTUP_PHASES,
	TamperError,
	budgetCheck,
	createCapsule,
	createStartupClock,
	resolveCapsule,
	validateCapsule,
} from "./startup.ts";

/** A fake clock reading the given instants in order (the last repeats). */
function fakeClock(instants: readonly number[]): () => number {
	let index = 0;
	return () => instants[Math.min(index++, instants.length - 1)]!;
}

describe("startup timing instrument", () => {
	test("records the five boundaries in order against the injected clock", () => {
		const clock = createStartupClock(fakeClock([100, 140, 160, 300, 310]));
		for (const phase of STARTUP_PHASES) clock.record(phase);
		expect(clock.entries()).toEqual([
			{ phase: "command", atMs: 100 },
			{ phase: "uplift-complete", atMs: 140 },
			{ phase: "fleet-resolved", atMs: 160 },
			{ phase: "host-live", atMs: 300 },
			{ phase: "first-dispatch", atMs: 310 },
		]);
	});

	test("a backwards clock reading clamps to the previous boundary", () => {
		const clock = createStartupClock(fakeClock([500, 200, 400]));
		clock.record("command");
		clock.record("uplift-complete");
		clock.record("fleet-resolved");
		expect(clock.entries().map((entry) => entry.atMs)).toEqual([500, 500, 500]);
	});

	test("entries() is a copy; clear() drops every entry", () => {
		const clock = createStartupClock(fakeClock([1, 2]));
		clock.record("command");
		const snapshot = clock.entries();
		clock.record("host-live");
		expect(snapshot).toHaveLength(1);
		clock.clear();
		expect(clock.entries()).toEqual([]);
	});

	test("budgetCheck: total span, slowest interval, and the budget verdict", () => {
		const entries = [
			{ phase: "command" as const, atMs: 100 },
			{ phase: "uplift-complete" as const, atMs: 140 },
			{ phase: "fleet-resolved" as const, atMs: 160 },
			{ phase: "host-live" as const, atMs: 300 },
			{ phase: "first-dispatch" as const, atMs: 310 },
		];
		expect(budgetCheck(entries, 250)).toEqual({
			ok: true,
			totalMs: 210,
			slowest: { phase: "host-live", durationMs: 140 },
		});
		expect(budgetCheck(entries, 200)).toMatchObject({ ok: false, totalMs: 210 });
	});

	test("budgetCheck: empty and single-entry edge cases are pure and exact", () => {
		expect(budgetCheck([], 100)).toEqual({ ok: false, totalMs: 0, slowest: null });
		expect(budgetCheck([{ phase: "command", atMs: 42 }], 0)).toEqual({
			ok: true,
			totalMs: 0,
			slowest: null,
		});
		expect(() => budgetCheck([], -1)).toThrow(RangeError);
	});
});

describe("warm-start capsule", () => {
	test("a sealed capsule validates and resolves warm", () => {
		const capsule = createCapsule("M-12::sess-abc", { stepStates: { s1: "done" }, n: 3 });
		expect(validateCapsule(capsule, "M-12::sess-abc")).toEqual({ ok: true, capsule });
		expect(resolveCapsule(capsule, "M-12::sess-abc")).toEqual({ mode: "warm", capsule });
	});

	test("key order does not change the seal", () => {
		const first = createCapsule("run-1", { a: 1, b: { c: 2, d: 3 } });
		const second = createCapsule("run-1", { b: { d: 3, c: 2 }, a: 1 });
		expect(second.digest).toBe(first.digest);
	});

	test("a tampered payload is detected and resolves cold for the expected run", () => {
		const capsule = createCapsule("run-1", { n: 1 });
		const tampered = { ...capsule, payload: { n: 2 } };
		const result = validateCapsule(tampered, "run-1");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toBeInstanceOf(TamperError);
		expect(result.error.code).toBe("E-CAPSULE-TAMPER");
		expect(result.error.reason).toBe("digest-mismatch");

		const resolution = resolveCapsule(tampered, "run-1");
		expect(resolution.mode).toBe("cold");
		if (resolution.mode !== "cold") return;
		expect(resolution.runId).toBe("run-1");
		expect(resolution.error.reason).toBe("digest-mismatch");
	});

	test("a foreign capsule refuses run-id-mismatch; a shapeless value refuses malformed", () => {
		const capsule = createCapsule("run-1", {});
		const foreign = validateCapsule(capsule, "run-2");
		expect(foreign.ok).toBe(false);
		if (!foreign.ok) expect(foreign.error.reason).toBe("run-id-mismatch");

		const malformed = validateCapsule({ runId: "run-1" }, "run-1");
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) expect(malformed.error.reason).toBe("malformed");
	});
});
