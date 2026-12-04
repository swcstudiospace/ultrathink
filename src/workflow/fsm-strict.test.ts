// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { FsmError, PhaseLoopCorruptError, type PhaseLoopState } from "./phase-loop.ts";
import {
	assertTransition,
	FSM_EVENTS,
	FSM_STATES,
	FSM_TRANSITION_TABLE,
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

	describe("mutation-killing: corrupt-state identity is exact", () => {
		test("unknown string state yields corrupt-state with the exact state id, not a generic refusal", () => {
			let thrown: unknown;
			try {
				assertTransition("NOPE", "abort");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect((thrown as PhaseLoopCorruptError).quarantinedAs).toBe("fsm-strict:corrupt-state:NOPE");
			expect((thrown as PhaseLoopCorruptError).runtimeId).toBe("unknown");
		});

		test("gateTransition on unknown state names the corrupt state and the runtime", () => {
			let thrown: unknown;
			try {
				gateTransition(carrier(), "NOPE", "abort");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect((thrown as PhaseLoopCorruptError).quarantinedAs).toBe("fsm-strict:corrupt-state:NOPE");
			expect((thrown as PhaseLoopCorruptError).runtimeId).toBe("test-loop");
		});

		test("missing carrier runtimeId degrades to unknown, never undefined", () => {
			const { runtimeId: _dropped, ...rest } = carrier();
			expect(_dropped).toBe("test-loop");
			let thrown: unknown;
			try {
				gateTransition(rest as ReturnType<typeof carrier>, "NOPE", "abort");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect((thrown as PhaseLoopCorruptError).runtimeId).toBe("unknown");
		});

		test("non-string carrier runtimeId degrades to unknown, never leaks the value", () => {
			const bad = { ...carrier(), runtimeId: 42 as unknown as string };
			let thrown: unknown;
			try {
				gateTransition(bad, "NOPE", "abort");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect((thrown as PhaseLoopCorruptError).runtimeId).toBe("unknown");
			expect(String((thrown as Error).message)).not.toContain("42");
		});

		test("empty-string carrier runtimeId degrades to unknown", () => {
			const bad = { ...carrier(), runtimeId: "" };
			let thrown: unknown;
			try {
				gateTransition(bad, "NOPE", "abort");
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
			expect((thrown as PhaseLoopCorruptError).runtimeId).toBe("unknown");
		});
	});

	test("audit_recorded: legal only from EXECUTING/VERIFYING; illegal elsewhere and from terminals", () => {
		// Legal self-loops: present in `nextEvents`, pass strict and non-strict gates.
		for (const state of ["EXECUTING", "VERIFYING"] as const) {
			expect(nextEvents(state)).toContain("audit_recorded");
			expect(() => assertTransition(state, "audit_recorded")).not.toThrow();
			expect(gateTransition(carrier(), state, "audit_recorded").accepted).toBe(true);
			expect(gateTransition(carrier(), state, "audit_recorded", { strict: false }).accepted).toBe(
				true,
			);
		}

		// Illegal from every other non-terminal state: absent, strict throws, non-strict refuses.
		for (const state of ["IDLE", "PLANNING", "READY", "BLOCKED", "CI_WAIT"] as const) {
			expect(nextEvents(state)).not.toContain("audit_recorded");
			expect(() => assertTransition(state, "audit_recorded")).toThrow(InvalidTransitionError);
			const refused = gateTransition(carrier(), state, "audit_recorded", { strict: false });
			expect(refused.accepted).toBe(false);
			expect(refused.refusals.join(" ")).toContain("audit_recorded");
		}

		// Terminal states accept no events, including the new one.
		for (const state of ["MERGED", "FAILED"] as const) {
			expect(nextEvents(state)).toEqual([]);
			expect(isTerminal(state)).toBe(true);
			expect(() => assertTransition(state, "audit_recorded")).toThrow(InvalidTransitionError);
		}
	});

	test("blocker_raised: legal self-loop from IDLE/PLANNING/READY and EXECUTING/VERIFYING; terminals stay empty", () => {
		for (const state of ["IDLE", "PLANNING", "READY", "EXECUTING", "VERIFYING"] as const) {
			expect(nextEvents(state)).toContain("blocker_raised");
			expect(() => assertTransition(state, "blocker_raised")).not.toThrow();
			expect(gateTransition(carrier(), state, "blocker_raised").accepted).toBe(true);
			expect(gateTransition(carrier(), state, "blocker_raised", { strict: false }).accepted).toBe(
				true,
			);
		}
		for (const state of ["MERGED", "FAILED"] as const) {
			expect(nextEvents(state)).toEqual([]);
			expect(isTerminal(state)).toBe(true);
			expect(() => assertTransition(state, "blocker_raised")).toThrow(InvalidTransitionError);
		}
	});

	test("enumerates every state x event cell: table, strict and non-strict agree; terminals accept none", () => {
		for (const state of FSM_STATES) {
			for (const event of FSM_EVENTS) {
				const inTable = nextEvents(state).includes(event);
				expect(inTable, `[${state}, ${event}] table`).toBe(
					FSM_TRANSITION_TABLE[state].includes(event),
				);
				// Non-strict verdict matches the table on every cell.
				expect(
					gateTransition(carrier(), state, event, { strict: false }).accepted,
					`[${state}, ${event}] non-strict`,
				).toBe(inTable);
				// Strict mode agrees: legal passes, illegal throws InvalidTransitionError.
				if (inTable) {
					expect(() => assertTransition(state, event)).not.toThrow();
				} else {
					let thrown: unknown;
					try {
						assertTransition(state, event);
					} catch (error) {
						thrown = error;
					}
					expect(thrown).toBeInstanceOf(InvalidTransitionError);
					const err = thrown as InvalidTransitionError;
					expect(err.kind).toBe("rejection");
					expect(err.fromState).toBe(state);
					expect(err.from).toBe(state);
					expect(err.event).toBe(event);
					expect([...err.allowedEvents]).toEqual([...nextEvents(state)]);
					expect(err.allowed).toEqual(err.allowedEvents);
				}
				if (state === "MERGED" || state === "FAILED") {
					expect(inTable, `[${state}, ${event}] terminal`).toBe(false);
					expect(isTerminal(state)).toBe(true);
				}
			}
		}
	});
});
