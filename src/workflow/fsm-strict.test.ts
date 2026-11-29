// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { FsmError, PhaseLoopCorruptError, type PhaseLoopState } from "./phase-loop.ts";
import {
	assertTransition,
	gateTransition,
	InvalidTransitionError,
	isTerminal,
	nextEvents,
} from "./fsm-strict.ts";

/** Minimal carrier for `GateOutcome.state`; the gate never mutates it. */
function carrier(): PhaseLoopState {
	return {
		runtimeId: "test-loop",
		phaseOrder: [],
		executeStarts: 0,
		shipStarts: 0,
		operatorConfirmations: 0,
		humanItems: [],
	};
}

describe("fsm-strict", () => {
	test("strict-throw: illegal [state,event] throws InvalidTransitionError", () => {
		const allowed = nextEvents("EXECUTING");
		expect(allowed).not.toContain("verify_pass");

		let thrown: unknown;
		try {
			assertTransition("EXECUTING", "verify_pass");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InvalidTransitionError);
		expect(thrown).toBeInstanceOf(FsmError);
		const err = thrown as InvalidTransitionError;
		expect(err.name).toBe("InvalidTransitionError");
		expect(err.kind).toBe("rejection");
		expect(err.fromState).toBe("EXECUTING");
		expect(err.event).toBe("verify_pass");
		expect([...err.allowedEvents]).toEqual([...allowed]);

		// The throwing gate also rejects; the throwing itself changes nothing.
		expect(() => gateTransition(carrier(), "EXECUTING", "verify_pass")).toThrow(
			InvalidTransitionError,
		);
		expect([...nextEvents("EXECUTING")]).toEqual([...allowed]);

		// Legal transitions pass in strict mode.
		expect(() => assertTransition("EXECUTING", "ingest_acked")).not.toThrow();
		const accepted = gateTransition(carrier(), "EXECUTING", "ingest_acked");
		expect(accepted.accepted).toBe(true);
		expect(accepted.refusals).toEqual([]);
	});

	test("non-strict-refusal: illegal transition returns a GateOutcome refusal, no throw", () => {
		const row = carrier();
		const outcome = gateTransition(row, "EXECUTING", "verify_pass", { strict: false });
		expect(outcome.accepted).toBe(false);
		expect(outcome.state).toBe(row);
		expect(outcome.refusals.length).toBeGreaterThan(0);

		// Legal transitions are still accepted when non-strict.
		const ok = gateTransition(row, "EXECUTING", "ingest_acked", { strict: false });
		expect(ok.accepted).toBe(true);
		expect(ok.refusals).toEqual([]);
	});

	test("terminal-empty: MERGED and FAILED allow no events", () => {
		expect(nextEvents("MERGED")).toEqual([]);
		expect(nextEvents("FAILED")).toEqual([]);
		expect(isTerminal("MERGED")).toBe(true);
		expect(isTerminal("FAILED")).toBe(true);
		expect(isTerminal("EXECUTING")).toBe(false);

		let thrown: unknown;
		try {
			assertTransition("MERGED", "abort");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InvalidTransitionError);
		expect((thrown as InvalidTransitionError).allowedEvents).toEqual([]);
	});

	test("corrupt-path: corrupt input throws PhaseLoopCorruptError, never InvalidTransitionError", () => {
		const badStates: readonly unknown[] = ["NOPE", "", null, undefined, 42];
		for (const bad of badStates) {
			let strictThrown: unknown;
			try {
				assertTransition(bad, "abort");
			} catch (error) {
				strictThrown = error;
			}
			expect(strictThrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect(strictThrown).not.toBeInstanceOf(InvalidTransitionError);

			// Corrupt input throws even when non-strict: no refusal downgrade.
			let laxThrown: unknown;
			try {
				gateTransition(carrier(), bad, "abort", { strict: false });
			} catch (error) {
				laxThrown = error;
			}
			expect(laxThrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect(laxThrown).not.toBeInstanceOf(InvalidTransitionError);
		}

		// A missing/non-string event on a well-formed state is corrupt, not illegal.
		for (const badEvent of [null, undefined, 7, ""]) {
			let thrown: unknown;
			try {
				assertTransition("EXECUTING", badEvent);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect(thrown).not.toBeInstanceOf(InvalidTransitionError);
		}
	});
});
