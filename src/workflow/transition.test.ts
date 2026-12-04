// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { PhaseLoopCorruptError, type PhaseLoopState } from "./phase-loop.ts";
import { FSM_EVENTS, FSM_STATES, FsmError, InvalidTransitionError } from "./fsm-strict.ts";
import { sanitizedTransition, transition } from "./transition.ts";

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

describe("transition (single sanitized entry, E4)", () => {
	test("legal [state,event] is accepted in strict and non-strict modes", () => {
		const row = carrier();
		const strict = transition(row, "EXECUTING", "ingest_acked");
		expect(strict.accepted).toBe(true);
		expect(strict.state).toBe(row);
		expect(strict.refusals).toEqual([]);
		const lax = transition(row, "EXECUTING", "ingest_acked", { strict: false });
		expect(lax.accepted).toBe(true);
		expect(sanitizedTransition(row, "EXECUTING", "ingest_acked")).toEqual(strict);
	});

	test("strict illegal throws InvalidTransitionError with kind=rejection, from/event/allowed", () => {
		let thrown: unknown;
		try {
			transition(carrier(), "EXECUTING", "verify_pass");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InvalidTransitionError);
		expect(thrown).toBeInstanceOf(FsmError);
		const err = thrown as InvalidTransitionError;
		expect(err.kind).toBe("rejection");
		expect(err.fromState).toBe("EXECUTING");
		expect(err.from).toBe("EXECUTING");
		expect(err.event).toBe("verify_pass");
		expect([...err.allowedEvents]).toContain("ingest_acked");
		expect(err.allowed).toEqual(err.allowedEvents);
		expect(err.allowedEvents).not.toContain("verify_pass");
	});

	test("non-strict illegal returns a GateOutcome refusal and never throws", () => {
		const row = carrier();
		const refused = transition(row, "EXECUTING", "verify_pass", { strict: false });
		expect(refused.accepted).toBe(false);
		expect(refused.state).toBe(row);
		expect(refused.refusals.join(" ")).toContain("verify_pass");
		expect(refused.refusals.join(" ")).toContain("EXECUTING");
	});

	test("corrupt input throws PhaseLoopCorruptError in both modes, never InvalidTransitionError", () => {
		for (const badState of ["NOPE", "", null, undefined, 42]) {
			expect(() => transition(carrier(), badState, "abort")).toThrow(PhaseLoopCorruptError);
			expect(() => transition(carrier(), badState, "abort", { strict: false })).toThrow(
				PhaseLoopCorruptError,
			);
		}
		for (const badEvent of [null, undefined, 7, ""]) {
			expect(() => transition(carrier(), "EXECUTING", badEvent)).toThrow(PhaseLoopCorruptError);
			expect(() => transition(carrier(), "EXECUTING", badEvent, { strict: false })).toThrow(
				PhaseLoopCorruptError,
			);
		}
		expect(() => transition(null as unknown as PhaseLoopState, "EXECUTING", "abort")).toThrow(
			PhaseLoopCorruptError,
		);
	});

	test("enumerates every state x event cell: accept matches the table, terminals accept none", () => {
		for (const state of FSM_STATES) {
			for (const event of FSM_EVENTS) {
				const legal = transition(carrier(), state, event, { strict: false }).accepted;
				if (state === "MERGED" || state === "FAILED") {
					expect(legal, `[${state}, ${event}]`).toBe(false);
				}
				// Strict mode agrees with the non-strict verdict on every cell.
				if (legal) {
					expect(() => transition(carrier(), state, event)).not.toThrow();
				} else {
					expect(() => transition(carrier(), state, event)).toThrow(InvalidTransitionError);
				}
			}
		}
	});
});
