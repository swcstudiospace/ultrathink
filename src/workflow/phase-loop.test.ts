// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, type CompileWorkbookInput, type Workbook } from "../pstack/workbook.ts";
import { InMemoryStepStateStore, ingestStepEvent } from "../pstack/ingest.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore, isV3, type PhaseLoopRecord, type PhaseLoopStore } from "./phase-loop-store.ts";
import {
	attemptPhase,
	approveDecision,
	budgetLedgerFor,
	clearBudgetLedgers,
	type AuditRecord,
	checkpointPhaseLoop,
	cleanupPhaseLoop,
	type PhaseLoopState,
	confirmShip,
	deriveLifecycle,
	escalateHtilEntry,
	FsmError,
	FSM_SCHEMA_VERSION,
	isDecisionLive,
	isQuorumMet,
	isLegalPhaseTransition,
	nextEvents,
	nextPhaseStates,
	PHASE_LIFECYCLES,
	PHASE_STATE_MATRIX,
	phaseStateTransitions,
	replayPhaseLifecycle,
	isVisitedPhaseSequence,
	open,
	type OverrideDecision,
	type OverrideRevocation,
	PhaseLoopCorruptError,
	type PhaseName,
	phaseLoopStatus,
	recordAudit,
	recordOverrideDecision,
	resolve,
	revokeDecision,
	type RuntimeConnectedCheck,
	resetPhaseLoopStateForTests,
	repairRuntimeMarker,
	setActiveGraphContext,
	planAttemptDelta,
	restorePhaseLoop,
	type ShipConfirmationInput,
} from "./phase-loop.ts";
import { InvalidTransitionError } from "./fsm-strict.ts";

const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };
const CONNECTED: RuntimeConnectedCheck = () => true;
const DISCONNECTED: RuntimeConnectedCheck = () => false;
const AT = "2026-11-17T10:00:00.000Z";
const PASSING_AUDIT: AuditRecord = {
	id: "audit-1",
	kind: "audit",
	result: "pass",
	recordedAt: AT,
	evidenceRef: "ev-1",
};
const OWNER_OVERRIDE: OverrideDecision = {
	decisionId: "decision-1",
	owner: "alice",
	decidedAt: AT,
	reason: "ship without a passing audit",
};

/** A close input that cites the passing audit. */
function passing(): ShipConfirmationInput {
	return { afterVerify: true, audit: PASSING_AUDIT, auditId: PASSING_AUDIT.id };
}
/** Records the passing audit in the loop's ledger, so a close citing it is not missing. */
function recordPassing(runtimeId: string, store?: PhaseLoopStore): void {
	recordAudit(runtimeId, PASSING_AUDIT, store);
}

/** Returns values[index]; throws when it is missing, so an indexed read stays a string. */
function nth(values: readonly string[], index: number): string {
	const value = values[index];
	if (value === undefined) throw new Error(`no value at index ${index}`);
	return value;
}

/** Gate evidence for a phase attempt: Execute names its command, Verify cites its test run. */
function evidenceFor(phase: PhaseName): Record<string, string> {
	if (phase === "Execute") return { verificationCommand: "bun test src/workflow" };
	if (phase === "Verify") return { testRunId: "run-1" };
	return {};
}

function through(runtimeId: string, phase: PhaseName) {
	return attemptPhase(runtimeId, { phase, ...READY, ...evidenceFor(phase) }, CONNECTED).state;
}

describe("phase loop", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("AC-17 Execute starts only after 1 complete uplift and 0 unanswered clarifications; Ship stays 0 until confirmation", () => {
		const runtimeId = "claude";
		expect(through(runtimeId, "Discuss").phaseOrder).toEqual(["Discuss"]);
		expect(through(runtimeId, "Plan").phaseOrder).toEqual(["Discuss", "Plan"]);
		const blocked = attemptPhase(
			runtimeId,
			{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
			CONNECTED,
		).state;
		expect(blocked.executeStarts).toBe(0);
		expect(blocked.shipStarts).toBe(0);
		expect(blocked.phaseOrder).toEqual(["Discuss", "Plan"]);
		const started = through(runtimeId, "Execute");
		expect(started.executeStarts).toBe(1);
		expect(started.shipStarts).toBe(0);
		expect(started.operatorConfirmations).toBe(0);
		const refusedShip = attemptPhase(runtimeId, { phase: "Ship", ...READY }, CONNECTED).state;
		expect(refusedShip.shipStarts).toBe(0);
		expect(refusedShip.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expect(confirmShip(runtimeId, { afterVerify: false }, CONNECTED).state.shipStarts).toBe(0);
	});

	test("AC-18 one unanswered clarification => executeStarts 0", () => {
		const runtimeId = "cursor";
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		const held = attemptPhase(
			runtimeId,
			{ phase: "Execute", completeUpliftCount: 1, unansweredBlockingClarifications: 1 },
			CONNECTED,
		).state;
		expect(held.executeStarts).toBe(0);
		expect(held.phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("AC-19 after Verify with 0 confirmations, shipStarts 0 and phaseOrder is Discuss, Plan, Execute, Verify", () => {
		const runtimeId = "pi";
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		through(runtimeId, "Execute");
		const verified = through(runtimeId, "Verify");
		expect(verified.shipStarts).toBe(0);
		expect(verified.operatorConfirmations).toBe(0);
		expect(verified.executeStarts).toBe(1);
		expect(verified.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		const notYetShipped = attemptPhase(runtimeId, { phase: "Ship", ...READY }, CONNECTED).state;
		expect(notYetShipped.shipStarts).toBe(0);
		expect(notYetShipped.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
	});

	test("AC-20 one confirmation after Verify with a passing audit => shipStarts 1", () => {
		const runtimeId = "hermes";
		recordPassing(runtimeId);
		expect(confirmShip(runtimeId, passing(), CONNECTED).state.shipStarts).toBe(0);
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		through(runtimeId, "Execute");
		through(runtimeId, "Verify");
		const confirmed = confirmShip(runtimeId, passing(), CONNECTED).state;
		expect(confirmed.shipStarts).toBe(1);
		expect(confirmed.operatorConfirmations).toBe(1);
		expect(confirmed.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		const verifyAt = confirmed.phaseOrder.indexOf("Verify");
		const shipAt = confirmed.phaseOrder.indexOf("Ship");
		expect(shipAt).toBeGreaterThan(verifyAt);
	});

	test("Execute is refused on an unconnected runtime and accepted once it is connected", () => {
		const runtimeId = "claude";
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		const refused = attemptPhase(runtimeId, { phase: "Execute", ...READY }, DISCONNECTED).state;
		expect(refused.executeStarts).toBe(0);
		expect(refused.phaseOrder).toEqual(["Discuss", "Plan"]);
		const started = attemptPhase(
			runtimeId,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute") },
			CONNECTED,
		).state;
		expect(started.executeStarts).toBe(1);
		expect(started.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
	});

	test("a refused attempt names each refusal reason and leaves the state unchanged", () => {
		const runtimeId = "claude";
		const discussed = attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED);
		expect(discussed).toMatchObject({ accepted: true, refusals: [] });
		const planned = attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED);
		expect(planned.state.phaseOrder).toEqual(["Discuss", "Plan"]);
		const unmet = attemptPhase(
			runtimeId,
			{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 1 },
			CONNECTED,
		);
		expect(unmet.accepted).toBe(false);
		expect(unmet.refusals).toEqual(["Execute gates are unmet"]);
		expect(unmet.state.phaseOrder).toEqual(["Discuss", "Plan"]);
		const disconnected = attemptPhase(runtimeId, { phase: "Execute", ...READY }, DISCONNECTED);
		expect(disconnected.refusals).toEqual(["runtime is not connected"]);
		const shipped = attemptPhase(runtimeId, { phase: "Ship", ...READY }, CONNECTED);
		expect(shipped.refusals).toEqual(["Ship starts only through confirmShip"]);
		expect(shipped.state.shipStarts).toBe(0);
	});
});

describe("phase loop persistence and close gates (LIFE-01, LIFE-02, LIFE-04, LIFE-05)", () => {
	let root: string;
	let dir: string;

	beforeEach(() => {
		resetPhaseLoopStateForTests();
		root = mkdtempSync(join(tmpdir(), "phase-loop-"));
		dir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** Wraps the file store and counts saves, so a test can prove a call wrote nothing. */
	function countingStore(stateDir: string): { store: PhaseLoopStore; saves: () => number } {
		const inner = fileStore(stateDir);
		let count = 0;
		const store: PhaseLoopStore = {
			load: (runtimeId) => inner.load(runtimeId),
			save: (runtimeId, record) => {
				count += 1;
				inner.save(runtimeId, record);
			},
		};
		return { store, saves: () => count };
	}

	function storedRecord(stateDir: string, runtimeId: string): PhaseLoopRecord | undefined {
		const outcome = fileStore(stateDir).load(runtimeId);
		return outcome.status === "found" ? outcome.record : undefined;
	}

	function recordFiles(): string[] {
		return readdirSync(dir).filter((name) => name.endsWith(".json"));
	}

	function step(runtimeId: string, phase: PhaseName, store: PhaseLoopStore) {
		return attemptPhase(runtimeId, { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store)
			.state;
	}

	/** Returns what `run` threw, or undefined when it did not throw. */
	function captureError(run: () => unknown): unknown {
		try {
			run();
		} catch (error) {
			return error;
		}
		return undefined;
	}

	/** A store whose first CAS loses to a concurrent writer that has already recorded through Execute. */
	function concurrentOnceStore(stateDir: string): { store: PhaseLoopStore; saves: () => number } {
		const inner = fileStore(stateDir);
		let first = true;
		let saves = 0;
		const store: PhaseLoopStore = {
			load: (runtimeId) => inner.load(runtimeId),
			save: (runtimeId, record) => {
				inner.save(runtimeId, record);
			},
			digest: (runtimeId) => inner.digest?.(runtimeId),
			saveIfUnchanged: (runtimeId, record, expectedDigest) => {
				saves += 1;
				if (first) {
					first = false;
					inner.save(runtimeId, {
						runtimeId,
						phaseOrder: ["Discuss", "Plan", "Execute"],
						executeStarts: 1,
						shipStarts: 0,
						operatorConfirmations: 0,
						humanItems: [],
						runtimeSessionId: runtimeId,
					});
					return false;
				}
				return inner.saveIfUnchanged?.(runtimeId, record, expectedDigest) ?? false;
			},
		};
		return { store, saves: () => saves };
	}

	test("a repeated accepted event is refused instead of committed twice", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		const repeated = attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store);
		expect(repeated).toMatchObject({
			accepted: false,
			refusals: ["Discuss is not the next phase"],
		});
		expect(saves()).toBe(1);
		expect(storedRecord(dir, "claude")?.phaseOrder).toEqual(["Discuss"]);
	});

	test("a lost CAS race reloads and refuses the duplicate instead of applying it twice", () => {
		const physical = fileStore(dir);
		step("claude", "Discuss", physical);
		step("claude", "Plan", physical);
		const { store, saves } = concurrentOnceStore(dir);
		const result = attemptPhase(
			"claude",
			{ phase: "Execute", ...READY, ...evidenceFor("Execute") },
			CONNECTED,
			store,
		);
		expect(result).toMatchObject({
			accepted: false,
			refusals: ["Execute is not the next phase"],
		});
		expect(saves()).toBe(1);
		const stored = storedRecord(dir, "claude");
		expect(stored?.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
		expect(stored?.executeStarts).toBe(1);
	});

	test("a store save failure is classified as transient with the original cause", () => {
		const cause = new Error("disk full");
		const store: PhaseLoopStore = {
			load: () => ({ status: "absent" }),
			save: () => {
				throw cause;
			},
		};
		const error = captureError(() =>
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store),
		);
		expect(error).toBeInstanceOf(FsmError);
		const fsmError = error as FsmError;
		expect(fsmError.kind).toBe("transient");
		expect(fsmError.state).toBe("discussing");
		expect(fsmError.event).toBe("attempt(Discuss)");
		expect(fsmError.legalEvents).toEqual(["attempt(Plan)"]);
		expect(fsmError.message).toContain("disk full");
		expect(fsmError.cause).toBe(cause);
	});

	test("checkpoint and cleanup save failures are classified as transient", () => {
		const cause = new Error("write failed");
		const saveFails: PhaseLoopStore = {
			load: () => ({ status: "absent" }),
			save: () => {
				throw cause;
			},
		};
		const checkpointError = captureError(() =>
			checkpointPhaseLoop(saveFails, "claude", "pause", AT),
		);
		expect(checkpointError).toBeInstanceOf(FsmError);
		expect((checkpointError as FsmError).kind).toBe("transient");
		expect((checkpointError as FsmError).cause).toBe(cause);

		const completed: PhaseLoopRecord = {
			runtimeId: "claude",
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify", "Ship"],
			executeStarts: 1,
			shipStarts: 1,
			operatorConfirmations: 1,
			humanItems: [],
			closedBy: { kind: "audit", recordId: "audit-1", recordedAt: AT },
			schemaVersion: FSM_SCHEMA_VERSION,
		};
		const cleanupStore: PhaseLoopStore = {
			load: () => ({ status: "found", record: completed }),
			save: () => {
				throw cause;
			},
		};
		const cleanupError = captureError(() =>
			cleanupPhaseLoop(cleanupStore, "claude", "alice", AT, {
				actor: "alice",
				reason: "merge completed",
				allowedActors: ["alice"],
			}),
		);
		expect(cleanupError).toBeInstanceOf(FsmError);
		expect((cleanupError as FsmError).kind).toBe("transient");
		expect((cleanupError as FsmError).cause).toBe(cause);
	});

	test("an accepted transition is committed to the store before the call returns", () => {
		const { store, saves } = countingStore(dir);
		const returned = step("claude", "Discuss", store);
		expect(saves()).toBe(1);
		expect(storedRecord(dir, "claude")).toEqual(returned);
	});

	test("each accepted transition commits once, counter changes included", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		step("claude", "Plan", store);
		const execute = step("claude", "Execute", store);
		expect(saves()).toBe(3);
		expect(execute.executeStarts).toBe(1);
		expect(storedRecord(dir, "claude")).toEqual(execute);
	});

	test("a refused attempt writes nothing", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		const before = saves();
		attemptPhase(
			"claude",
			{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
			CONNECTED,
			store,
		);
		attemptPhase("claude", { phase: "Execute", ...READY }, DISCONNECTED, store);
		step("claude", "Verify", store);
		step("claude", "Ship", store);
		confirmShip("claude", { afterVerify: false }, CONNECTED, store);
		attemptPhase("fresh", { phase: "Execute", ...READY }, CONNECTED, store);
		expect(saves()).toBe(before);
		expect(storedRecord(dir, "claude")?.phaseOrder).toEqual(["Discuss"]);
		expect(storedRecord(dir, "fresh")).toBeUndefined();
	});

	test("a refused attempt writes no runtime marker; an accepted connected attempt writes it", () => {
		const { store, saves } = countingStore(dir);
		const refused = attemptPhase("claude", { phase: "Discuss", ...READY }, DISCONNECTED, store);
		expect(refused).toMatchObject({ accepted: false, refusals: ["runtime is not connected"] });
		expect(refused.state.runtimeSessionId).toBeUndefined();
		expect(saves()).toBe(0);
		expect(storedRecord(dir, "claude")).toBeUndefined();
		const accepted = attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store);
		expect(accepted.state.runtimeSessionId).toBe("claude");
		expect(storedRecord(dir, "claude")?.runtimeSessionId).toBe("claude");
	});

	test("a restart restores the same phase order and counts from the store", () => {
		const { store } = countingStore(dir);
		step("claude", "Discuss", store);
		step("claude", "Plan", store);
		step("claude", "Execute", store);
		const verified = step("claude", "Verify", store);
		resetPhaseLoopStateForTests();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.restored).toBe(true);
		expect(restored.quarantined).toBe(false);
		expect(restored.state).toEqual(verified);
		expect(restored.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		expect(restored.state.executeStarts).toBe(1);
		expect(restored.state.shipStarts).toBe(0);
		expect(restored.state.operatorConfirmations).toBe(0);
		recordPassing("claude", fileStore(dir));
		const shipped = confirmShip("claude", passing(), CONNECTED, fileStore(dir)).state;
		expect(shipped.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(shipped.shipStarts).toBe(1);
		expect(shipped.operatorConfirmations).toBe(1);
	});

	test("resume with no checkpoint reports restored false and the empty state", () => {
		expect(restorePhaseLoop(fileStore(dir), "claude")).toEqual({
			restored: false,
			quarantined: false,
			state: {
				runtimeId: "claude",
				phaseOrder: [],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
				humanItems: [],
			},
			lifecycle: "ready",
		});
	});

	test("a checkpoint writes its reason and time with the current state", () => {
		const { store } = countingStore(dir);
		const discussed = step("claude", "Discuss", store);
		checkpointPhaseLoop(store, "claude", "pause", AT);
		expect(storedRecord(dir, "claude")).toEqual({
			...discussed,
			checkpoint: { reason: "pause", at: AT },
		});
	});

	test("a restore after a checkpoint reports its reason and time", () => {
		const { store } = countingStore(dir);
		step("claude", "Discuss", store);
		step("claude", "Plan", store);
		checkpointPhaseLoop(store, "claude", "kill", AT);
		resetPhaseLoopStateForTests();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.restored).toBe(true);
		expect(restored.checkpoint).toEqual({ reason: "kill", at: AT });
		expect(restored.state.phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("a checkpoint with no prior record restores the empty state with its reason and time", () => {
		const { store } = countingStore(dir);
		checkpointPhaseLoop(store, "claude", "pause", AT);
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.restored).toBe(true);
		expect(restored.state.phaseOrder).toEqual([]);
		expect(restored.checkpoint).toEqual({ reason: "pause", at: AT });
	});

	test("a transition after a checkpoint clears the checkpoint field", () => {
		const { store } = countingStore(dir);
		step("claude", "Discuss", store);
		checkpointPhaseLoop(store, "claude", "pause", AT);
		const refused = step("claude", "Verify", store);
		expect(refused.phaseOrder).toEqual(["Discuss"]);
		expect(storedRecord(dir, "claude")?.checkpoint).toEqual({ reason: "pause", at: AT });
		const planned = step("claude", "Plan", store);
		expect(planned.phaseOrder).toEqual(["Discuss", "Plan"]);
		expect(storedRecord(dir, "claude")?.checkpoint).toBeUndefined();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.checkpoint).toBeUndefined();
		expect(restored.state.phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("a transition on a corrupt record throws PhaseLoopCorruptError and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		writeFileSync(join(dir, nth(recordFiles(), 0)), "{not json");
		const before = saves();
		const thrown = captureError(() => step("claude", "Plan", store));
		expect(thrown).toBeInstanceOf(PhaseLoopCorruptError);
		const error = thrown as PhaseLoopCorruptError;
		expect(error.runtimeId).toBe("claude");
		expect(readFileSync(error.quarantinedAs, "utf8")).toBe("{not json");
		expect(recordFiles()).toEqual([]);
		expect(saves()).toBe(before);
		const again = captureError(() => step("claude", "Discuss", store));
		expect(again).toBeInstanceOf(PhaseLoopCorruptError);
		expect((again as PhaseLoopCorruptError).quarantinedAs).toBe(error.quarantinedAs);
		expect(recordFiles()).toEqual([]);
		expect(saves()).toBe(before);
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.quarantined).toBe(true);
		expect(restored.restored).toBe(false);
		expect(restored.quarantinedAs).toBe(error.quarantinedAs);
	});

	test("a checkpoint over a corrupt record throws PhaseLoopCorruptError and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		writeFileSync(join(dir, nth(recordFiles(), 0)), "{not json");
		const before = saves();
		expect(captureError(() => checkpointPhaseLoop(store, "claude", "pause", AT))).toBeInstanceOf(
			PhaseLoopCorruptError,
		);
		expect(saves()).toBe(before);
		expect(recordFiles()).toEqual([]);
	});

	/** Runs Discuss through Verify on a store, each as an accepted attempt. */
	function reachVerify(runtimeId: string, store: PhaseLoopStore): void {
		for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
			step(runtimeId, phase, store);
		}
	}

	test("a close without an audit is refused, names the reason, and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		const before = saves();
		const refused = confirmShip("claude", { afterVerify: true }, CONNECTED, store);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["no passing audit or override"]);
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		expect(saves()).toBe(before);
		expect(storedRecord(dir, "claude")?.phaseOrder).toEqual([
			"Discuss",
			"Plan",
			"Execute",
			"Verify",
		]);
	});

	test("a failed audit refuses the close", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const failed = confirmShip(
			"claude",
			{ afterVerify: true, audit: { ...PASSING_AUDIT, result: "fail" }, auditId: "audit-1" },
			CONNECTED,
			store,
		);
		expect(failed.accepted).toBe(false);
		expect(failed.refusals).toEqual(["no passing audit or override", "audit audit-1 did not pass"]);
		expect(failed.state.phaseOrder).not.toContain("Ship");
	});

	test("a passing audit with a matching id accepts the close, and a second close is refused", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		const closed = confirmShip("claude", passing(), CONNECTED, store);
		expect(closed.accepted).toBe(true);
		expect(closed.refusals).toEqual([]);
		expect(closed.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(closed.state.shipStarts).toBe(1);
		expect(storedRecord(dir, "claude")).toEqual(closed.state);
		const before = saves();
		const again = confirmShip("claude", passing(), CONNECTED, store);
		expect(again.accepted).toBe(false);
		expect(again.refusals).toEqual(["Verify is not the last recorded phase"]);
		expect(saves()).toBe(before);
	});

	test("a passing audit with a mismatched id refuses the close", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const mismatched = confirmShip(
			"claude",
			{ afterVerify: true, audit: PASSING_AUDIT, auditId: "audit-2" },
			CONNECTED,
			store,
		);
		expect(mismatched.accepted).toBe(false);
		expect(mismatched.refusals).toEqual([
			"no passing audit or override",
			"audit audit-1 does not match cited audit-2",
		]);
	});

	test("a passing audit that was never recorded refuses the close and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		const before = saves();
		const refused = confirmShip("claude", passing(), CONNECTED, store);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"no passing audit or override",
			"audit audit-1 is not recorded",
		]);
		expect(refused.state.phaseOrder).not.toContain("Ship");
		expect(saves()).toBe(before);
		expect(storedRecord(dir, "claude")?.audits).toBeUndefined();
	});

	test("a recorded audit re-recorded as a fail is stale and refuses a close citing the old pass", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		recordAudit("claude", { ...PASSING_AUDIT, result: "fail" }, store);
		const refused = confirmShip("claude", passing(), CONNECTED, store);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"no passing audit or override",
			"audit audit-1 did not pass",
		]);
		expect(refused.state.phaseOrder).not.toContain("Ship");
	});

	test("a presented audit that differs from the recorded one is stale and refuses the close", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordAudit("claude", { ...PASSING_AUDIT, recordedAt: "2026-11-18T10:00:00.000Z" }, store);
		const refused = confirmShip("claude", passing(), CONNECTED, store);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"no passing audit or override",
			"audit audit-1 is stale; it does not match the recorded audit",
		]);
		expect(refused.state.phaseOrder).not.toContain("Ship");
	});

	test("an override needs a complete owner decision; a complete one closes without an audit", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const blankOwner = confirmShip(
			"claude",
			{ afterVerify: true, override: { ...OWNER_OVERRIDE, owner: "" } },
			CONNECTED,
			store,
		);
		expect(blankOwner.accepted).toBe(false);
		expect(blankOwner.refusals).toEqual([
			"no passing audit or override",
			"override is missing an owner decision field",
		]);
		const overridden = confirmShip(
			"claude",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(overridden.accepted).toBe(true);
		expect(overridden.state.phaseOrder).toContain("Ship");
	});

	test("an open HTIL entry blocks the close and the refusal names its id", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		expect(open("claude", { id: "h1", owner: "alice" }, store).accepted).toBe(true);
		const blocked = confirmShip("claude", passing(), CONNECTED, store);
		expect(blocked.accepted).toBe(false);
		expect(blocked.refusals).toEqual(["open HTIL entry h1"]);
		expect(blocked.state.phaseOrder).not.toContain("Ship");
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{ id: "h1", owner: "alice", state: "open", severity: "normal" },
		]);
	});

	test("a duplicate or ownerless HTIL entry is refused and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		const before = saves();
		expect(open("claude", { id: "h1", owner: "bob" }, store).refusals).toEqual([
			"HTIL entry h1 already exists",
		]);
		expect(open("claude", { id: "h2", owner: " " }, store).refusals).toEqual([
			"HTIL entry h2 needs an owner",
		]);
		expect(saves()).toBe(before);
	});

	test("a deferred entry with a decisionId lets the close pass", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		recordAudit("claude", { ...PASSING_AUDIT, id: "decision-2" }, store);
		open("claude", { id: "h1", owner: "alice" }, store);
		const deferred = resolve(
			"claude",
			"h1",
			{ state: "deferred", decisionId: "decision-2" },
			store,
		);
		expect(deferred.accepted).toBe(true);
		expect(deferred.state.humanItems).toEqual([
			{ id: "h1", owner: "alice", state: "deferred", decisionId: "decision-2", severity: "normal" },
		]);
		const closed = confirmShip("claude", passing(), CONNECTED, store);
		expect(closed.accepted).toBe(true);
		expect(closed.state.phaseOrder).toContain("Ship");
	});

	test("a deferred entry without a decisionId is refused and stays open", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		const refused = resolve("claude", "h1", { state: "deferred", decisionId: "" }, store);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["deferred HTIL entry h1 needs decisionId"]);
		expect(refused.state.humanItems).toEqual([
			{ id: "h1", owner: "alice", state: "open", severity: "normal" },
		]);
		expect(confirmShip("claude", passing(), CONNECTED, store).refusals).toEqual([
			"open HTIL entry h1",
		]);
	});

	test("a done entry needs evidenceId, is resolved only once, and then closes", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		expect(resolve("claude", "h1", { state: "done", evidenceId: " " }, store).refusals).toEqual([
			"done HTIL entry h1 needs evidenceId",
		]);
		expect(resolve("claude", "h9", { state: "done", evidenceId: "e9" }, store).refusals).toEqual([
			"HTIL entry h9 does not exist",
		]);
		const done = resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		expect(done.accepted).toBe(true);
		expect(done.state.humanItems).toEqual([
			{
				id: "h1",
				owner: "alice",
				state: "done",
				evidenceId: "e1",
				resolvedBy: "alice",
				resolvedAt: AT,
				severity: "normal",
			},
		]);
		expect(resolve("claude", "h1", { state: "done", evidenceId: "e2" }, store).refusals).toEqual([
			"HTIL entry h1 is already done",
		]);
		expect(confirmShip("claude", passing(), CONNECTED, store).accepted).toBe(true);
	});

	test("humanItems persist across a restart", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		resetPhaseLoopStateForTests();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.state.humanItems).toEqual([
			{
				id: "h1",
				owner: "alice",
				state: "done",
				evidenceId: "e1",
				resolvedBy: "alice",
				resolvedAt: AT,
				severity: "normal",
			},
		]);
		recordPassing("claude", fileStore(dir));
		expect(confirmShip("claude", passing(), CONNECTED, fileStore(dir)).accepted).toBe(true);
	});

	test("an old record without humanItems restores with an empty list", () => {
		const { store } = countingStore(dir);
		step("claude", "Discuss", store);
		writeFileSync(
			join(dir, nth(recordFiles(), 0)),
			JSON.stringify({
				runtimeId: "claude",
				phaseOrder: ["Discuss"],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
			}),
		);
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.restored).toBe(true);
		expect(restored.state.humanItems).toEqual([]);
	});

	test("open and resolve over a corrupt record throw PhaseLoopCorruptError and write nothing", () => {
		const { store, saves } = countingStore(dir);
		step("claude", "Discuss", store);
		writeFileSync(join(dir, nth(recordFiles(), 0)), "{not json");
		const before = saves();
		expect(captureError(() => open("claude", { id: "h1", owner: "alice" }, store))).toBeInstanceOf(
			PhaseLoopCorruptError,
		);
		expect(
			captureError(() => resolve("claude", "h1", { state: "done", evidenceId: "e1" }, store)),
		).toBeInstanceOf(PhaseLoopCorruptError);
		expect(saves()).toBe(before);
		expect(recordFiles()).toEqual([]);
	});

	test("an accepted audit close sets closedBy with kind audit and the audit's id", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		const closed = confirmShip("claude", passing(), CONNECTED, store);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({ kind: "audit", recordId: "audit-1", recordedAt: AT });
		expect(storedRecord(dir, "claude")?.closedBy).toEqual(closed.state.closedBy);
	});

	test("an accepted override close sets closedBy with kind override and the decisionId", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const closed = confirmShip(
			"claude",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({
			kind: "override",
			recordId: "decision-1",
			recordedAt: AT,
		});
	});

	test("a refused close leaves closedBy undefined", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const refused = confirmShip("claude", { afterVerify: true }, CONNECTED, store);
		expect(refused.accepted).toBe(false);
		expect(refused.state.closedBy).toBeUndefined();
		expect(storedRecord(dir, "claude")?.closedBy).toBeUndefined();
	});

	test("closedBy survives a restart", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		confirmShip("claude", passing(), CONNECTED, store);
		resetPhaseLoopStateForTests();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.restored).toBe(true);
		expect(restored.state.closedBy).toEqual({ kind: "audit", recordId: "audit-1", recordedAt: AT });
	});

	test("recording an audit again under the same id replaces it, and the record survives a restart", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordAudit("claude", { ...PASSING_AUDIT, result: "fail" }, store);
		expect(recordAudit("claude", PASSING_AUDIT, store).accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.audits).toEqual([PASSING_AUDIT]);
		resetPhaseLoopStateForTests();
		const restored = restorePhaseLoop(fileStore(dir), "claude");
		expect(restored.state.audits).toEqual([PASSING_AUDIT]);
		expect(confirmShip("claude", passing(), CONNECTED, fileStore(dir)).accepted).toBe(true);
	});

	test("an audit with a blank id is refused and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		const before = saves();
		expect(recordAudit("claude", { ...PASSING_AUDIT, id: " " }, store).refusals).toEqual([
			"audit record needs an id",
		]);
		expect(saves()).toBe(before);
		expect(storedRecord(dir, "claude")?.audits).toBeUndefined();
	});

	test("an accepted override close keeps its decision and reason; a refused one keeps none", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const refused = confirmShip(
			"claude",
			{ afterVerify: true, override: { ...OWNER_OVERRIDE, reason: "" } },
			CONNECTED,
			store,
		);
		expect(refused.accepted).toBe(false);
		expect(storedRecord(dir, "claude")?.overrides).toBeUndefined();
		const closed = confirmShip(
			"claude",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(closed.accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides).toEqual([OWNER_OVERRIDE]);
	});

	test("a done entry records who resolved it and when; a blank resolver is refused", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		const blankResolver = resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: " " },
			store,
		);
		expect(blankResolver.refusals).toEqual(["done HTIL entry h1 needs resolvedBy"]);
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{ id: "h1", owner: "alice", state: "open", severity: "normal" },
		]);
		const done = resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		expect(done.accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{
				id: "h1",
				owner: "alice",
				state: "done",
				evidenceId: "e1",
				resolvedBy: "alice",
				resolvedAt: AT,
				severity: "normal",
			},
		]);
	});

	test("after Ship is recorded, open is refused unless it is the merge gate's reconcile, resolve is refused unless the entry has that origin, and recordAudit is refused and writes nothing", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		expect(confirmShip("claude", passing(), CONNECTED, store).accepted).toBe(true);
		expect(open("claude", { id: "h2", owner: "alice" }, store).refusals).toEqual([
			"loop is closed by Ship; HTIL entry h2 is not recorded",
		]);
		const reconcile = open("claude", { id: "h2", owner: "alice" }, store, { afterShip: true });
		expect(reconcile.accepted).toBe(true);
		const before = saves();
		expect(resolve("claude", "h1", { state: "done", evidenceId: "e1" }, store).refusals).toEqual([
			"loop is closed by Ship; HTIL entry h1 is not resolved",
		]);
		expect(recordAudit("claude", { ...PASSING_AUDIT, id: "audit-2" }, store).refusals).toEqual([
			"loop is closed by Ship; audit audit-2 is not recorded",
		]);
		expect(saves()).toBe(before);
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{ id: "h2", owner: "alice", state: "open", severity: "normal", afterShip: true },
		]);
		expect(storedRecord(dir, "claude")?.audits).toEqual([PASSING_AUDIT]);
		const cleared = resolve(
			"claude",
			"h2",
			{ state: "done", evidenceId: "e2", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		expect(cleared.accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{
				id: "h2",
				owner: "alice",
				state: "done",
				evidenceId: "e2",
				resolvedBy: "alice",
				resolvedAt: AT,
				severity: "normal",
				afterShip: true,
			},
		]);
	});

	test("after Ship, a failing re-record of the audit the close cites is refused and the pass stands", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordAudit("claude", PASSING_AUDIT, store);
		expect(confirmShip("claude", passing(), CONNECTED, store).accepted).toBe(true);
		const replaced = recordAudit("claude", { ...PASSING_AUDIT, result: "fail" }, store);
		expect(replaced.accepted).toBe(false);
		expect(storedRecord(dir, "claude")?.audits).toEqual([PASSING_AUDIT]);
		expect(storedRecord(dir, "claude")?.closedBy).toEqual({
			kind: "audit",
			recordId: "audit-1",
			recordedAt: AT,
		});
	});

	test("P4 open with at sets createdAt and severity SLA dueAt (critical 4h, high 24h, normal 72h)", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		expect(
			open("claude", { id: "hc", owner: "alice" }, store, { severity: "critical" }, { at: AT })
				.accepted,
		).toBe(true);
		expect(
			open("claude", { id: "hh", owner: "alice" }, store, { severity: "high" }, { at: AT })
				.accepted,
		).toBe(true);
		expect(open("claude", { id: "hn", owner: "alice" }, store, {}, { at: AT }).accepted).toBe(true);
		expect(open("claude", { id: "hx", owner: "alice" }, store).accepted).toBe(true);
		const items = storedRecord(dir, "claude")?.humanItems ?? [];
		expect(items.find((i) => i.id === "hc")).toMatchObject({
			createdAt: AT,
			severity: "critical",
			dueAt: "2026-11-17T14:00:00.000Z",
		});
		expect(items.find((i) => i.id === "hh")).toMatchObject({
			createdAt: AT,
			severity: "high",
			dueAt: "2026-11-18T10:00:00.000Z",
		});
		expect(items.find((i) => i.id === "hn")).toMatchObject({
			createdAt: AT,
			severity: "normal",
			dueAt: "2026-11-20T10:00:00.000Z",
		});
		expect(items.find((i) => i.id === "hx")).toMatchObject({ severity: "normal" });
		expect(items.find((i) => i.id === "hx")?.createdAt).toBeUndefined();
		expect(items.find((i) => i.id === "hx")?.dueAt).toBeUndefined();
	});

	test("P4 done needs resolvedBy and resolvedAt; missing either is refused and stays open", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		expect(resolve("claude", "h1", { state: "done", evidenceId: "e1" }, store).refusals).toEqual([
			"done HTIL entry h1 needs resolvedBy",
		]);
		expect(
			resolve("claude", "h1", { state: "done", evidenceId: "e1", resolvedBy: "alice" }, store)
				.refusals,
		).toEqual(["done HTIL entry h1 needs resolvedAt"]);
		expect(storedRecord(dir, "claude")?.humanItems).toEqual([
			{ id: "h1", owner: "alice", state: "open", severity: "normal" },
		]);
		const done = resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		expect(done.accepted).toBe(true);
		expect(done.state.humanItems[0]).toMatchObject({
			state: "done",
			resolvedBy: "alice",
			resolvedAt: AT,
		});
	});

	test("P4 deferred needs a recorded decision; audit id and override decisionId are accepted", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		const unknown = resolve("claude", "h1", { state: "deferred", decisionId: "nope" }, store);
		expect(unknown.accepted).toBe(false);
		expect(unknown.refusals[0]).toContain("recorded decision");
		expect(unknown.refusals[0]).toContain("nope");
		expect(unknown.state.humanItems[0]?.state).toBe("open");
		expect(
			resolve("claude", "h1", { state: "deferred", decisionId: "audit-1" }, store).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.humanItems[0]?.state).toBe("deferred");
		// Override decisionId on a Ship-closed loop's reconcile entry.
		const { store: store2 } = countingStore(dir);
		reachVerify("bob", store2);
		expect(
			confirmShip("bob", { afterVerify: true, override: OWNER_OVERRIDE }, CONNECTED, store2, {
				at: AT,
			}).accepted,
		).toBe(true);
		open("bob", { id: "h2", owner: "alice" }, store2, { afterShip: true });
		expect(
			resolve("bob", "h2", { state: "deferred", decisionId: "decision-1" }, store2).accepted,
		).toBe(true);
	});

	test("P4 escalation moves owner, counts, logs transition, and refuses bad targets", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store, { severity: "high" }, { at: AT });
		expect(escalateHtilEntry("claude", "missing", "bob", store).refusals).toEqual([
			"HTIL entry missing does not exist",
		]);
		expect(escalateHtilEntry("claude", "h1", " ", store).accepted).toBe(false);
		expect(escalateHtilEntry("claude", "h1", "alice", store).refusals).toEqual([
			"HTIL entry h1 target owner is the same as its current owner",
		]);
		const first = escalateHtilEntry("claude", "h1", "bob", store, { at: AT });
		expect(first.accepted).toBe(true);
		expect(first.state.humanItems[0]).toMatchObject({
			owner: "bob",
			escalatedTo: "bob",
			escalationCount: 1,
		});
		expect(first.state.transitions?.map((t) => t.event)).toContain("escalate(HTIL h1)");
		const second = escalateHtilEntry("claude", "h1", "carol", store, { at: AT });
		expect(second.state.humanItems[0]).toMatchObject({
			owner: "carol",
			escalatedTo: "carol",
			escalationCount: 2,
		});
		resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "carol", resolvedAt: AT },
			store,
		);
		expect(escalateHtilEntry("claude", "h1", "dave", store).refusals).toEqual([
			"HTIL entry h1 is already done",
		]);
	});

	test("P4 escalation on a closed loop is refused", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		recordPassing("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store);
		resolve(
			"claude",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			store,
		);
		expect(confirmShip("claude", passing(), CONNECTED, store).accepted).toBe(true);
		expect(escalateHtilEntry("claude", "h1", "bob", store).accepted).toBe(false);
	});

	test("P4 status overdue lists open entries past dueAt, skips legacy entries without dueAt", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		open("claude", { id: "h1", owner: "alice" }, store, { severity: "high" }, { at: AT });
		const state = storedRecord(dir, "claude") as unknown as PhaseLoopState;
		const before = phaseLoopStatus(state, undefined, "2026-11-18T09:59:59.000Z");
		expect(before.signals.overdue).toBeUndefined();
		const after = phaseLoopStatus(state, undefined, "2026-11-18T10:00:01.000Z");
		expect(after.signals.overdue).toEqual([
			{ entryId: "h1", owner: "alice", severity: "high", dueAt: "2026-11-18T10:00:00.000Z" },
		]);
		expect(after.nextEvents).toEqual(["resolve(HTIL)", "escalate(HTIL)"]);
		const legacy: PhaseLoopState = {
			runtimeId: "legacy",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [{ id: "old", owner: "alice", state: "open" }],
		};
		expect(
			phaseLoopStatus(legacy, undefined, "2027-01-01T00:00:00.000Z").signals.overdue,
		).toBeUndefined();
		expect(phaseLoopStatus(legacy).lifecycle).toBe("awaiting-decision");
	});

	test("P4 legacy entry without escalation fields escalates from count zero", () => {
		const { store } = countingStore(dir);
		step("claude", "Discuss", store);
		writeFileSync(
			join(dir, nth(recordFiles(), 0)),
			JSON.stringify({
				runtimeId: "claude",
				phaseOrder: ["Discuss"],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
				humanItems: [{ id: "old", owner: "alice", state: "open" }],
			}),
		);
		const escalated = escalateHtilEntry("claude", "old", "bob", store, { at: AT });
		expect(escalated.accepted).toBe(true);
		expect(escalated.state.humanItems[0]).toMatchObject({
			owner: "bob",
			escalatedTo: "bob",
			escalationCount: 1,
		});
	});
});

describe("FSM lifecycle, status, audit trail and cleanup", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	function localRecord(stateDir: string, runtimeId: string): PhaseLoopRecord | undefined {
		const outcome = fileStore(stateDir).load(runtimeId);
		return outcome.status === "found" ? outcome.record : undefined;
	}

	test("T2 full lifecycle drives ready->discussing->planning->executing->verifying->completed in order", () => {
		const id = "claude";
		expect(
			phaseLoopStatus(attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED).state).lifecycle,
		).toBe("discussing");
		through(id, "Plan");
		through(id, "Execute");
		through(id, "Verify");
		recordPassing(id);
		confirmShip(id, passing(), CONNECTED);
		const state = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED).state;
		expect(state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(deriveLifecycle(state)).toBe("completed");
	});

	test("T3 illegal transition names state, event and legal events and leaves state unchanged", () => {
		const id = "claude";
		const before = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED).state;
		const refused = attemptPhase(id, { phase: "Execute", ...READY }, CONNECTED);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.length).toBeGreaterThan(0);
		expect(refused.state.phaseOrder).toEqual(before.phaseOrder);
		expect(nextEvents(deriveLifecycle(before))).toEqual(["attempt(Plan)"]);
	});

	test("T4 awaiting-decision blocks close until HTIL resolves; status names blocker and next events", () => {
		const id = "claude";
		through(id, "Discuss");
		through(id, "Plan");
		open(id, { id: "h1", owner: "alice" });
		const waiting = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute") },
			CONNECTED,
		).state;
		const status = phaseLoopStatus(waiting);
		expect(status.lifecycle).toBe("awaiting-decision");
		expect(status.blocker).toEqual({ id: "h1", owner: "alice" });
		expect(status.nextEvents).toEqual(["resolve(HTIL)", "escalate(HTIL)"]);
		resolve(id, "h1", { state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT });
		const after = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute") },
			CONNECTED,
		).state;
		expect(deriveLifecycle(after)).toBe("executing");
	});

	test("T4 paused is derived from the stored checkpoint and resumes via restore", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-paused-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store);
			checkpointPhaseLoop(store, "claude", "pause", AT);
			const restored = restorePhaseLoop(store, "claude");
			expect(phaseLoopStatus(restored.state, restored.checkpoint).lifecycle).toBe("paused");
			expect(restored.restored).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("T5 schema version migrates on first accepted transition; legacy record loads unchanged", () => {
		const id = "claude";
		expect(attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED).state.schemaVersion).toBe(
			FSM_SCHEMA_VERSION,
		);
		const root = mkdtempSync(join(tmpdir(), "phase-loop-legacy-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store);
			const record = localRecord(dir, "claude");
			expect(record?.schemaVersion).toBe(FSM_SCHEMA_VERSION);
			// A legacy record without schemaVersion parses and migrates on next accepted transition.
			const legacy: PhaseLoopRecord = {
				runtimeId: "legacy",
				phaseOrder: ["Discuss"],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
				humanItems: [],
			};
			store.save("legacy", legacy);
			expect(restorePhaseLoop(store, "legacy").restored).toBe(true);
			expect(
				attemptPhase("legacy", { phase: "Plan", ...READY }, CONNECTED, store).state.schemaVersion,
			).toBe(FSM_SCHEMA_VERSION);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("T5b legacy v1 record keeps its lifecycle and migrates on the first accepted transition", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-v2-migrate-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			const recordFile = (): string => {
				const found = readdirSync(dir).find((name) => name.endsWith(".json"));
				if (found === undefined) throw new Error("no record file");
				return join(dir, found);
			};
			const legacy: PhaseLoopRecord = {
				runtimeId: "legacy",
				phaseOrder: ["Discuss"],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
				humanItems: [],
				runtimeSessionId: "legacy",
				schemaVersion: 1,
				transitions: [
					{
						at: AT,
						from: "ready",
						event: "attempt(Discuss)",
						to: "discussing",
						accepted: true,
						refusals: [],
					},
				],
			};
			store.save("legacy", legacy);
			const rawBefore = readFileSync(recordFile(), "utf8");
			const loaded = localRecord(dir, "legacy");
			expect(loaded?.schemaVersion).toBe(3);
			// Migration is in-memory only: the file is untouched until a save.
			expect(isV3(loaded as PhaseLoopRecord)).toBe(true);
			expect(loaded?.preconditionOutcomes).toEqual({});
			expect(deriveLifecycle(loaded as PhaseLoopState)).toBe(
				deriveLifecycle(legacy as PhaseLoopState),
			);
			expect(readFileSync(recordFile(), "utf8")).toBe(rawBefore);
			const next = attemptPhase("legacy", { phase: "Plan", ...READY }, CONNECTED, store, {
				at: AT,
			});
			expect(next.accepted).toBe(true);
			const stored = localRecord(dir, "legacy");
			expect(stored?.schemaVersion).toBe(3);
			expect(stored?.transitionStats?.attempts).toBe(stored?.transitionSeq);
			expect(stored?.transitionStats).toEqual({ attempts: 2, accepted: 2, refused: 0 });
			expect(deriveLifecycle(stored as PhaseLoopState)).toBe("planning");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("T6 accepted attempts with a timestamp append a bounded transition audit trail; refusals record nothing", () => {
		const id = "claude";
		attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED, undefined, { at: AT });
		const refused = attemptPhase(id, { phase: "Execute", ...READY }, CONNECTED, undefined, {
			at: AT,
		});
		expect(refused.accepted).toBe(false);
		const state = attemptPhase(id, { phase: "Plan", ...READY }, CONNECTED, undefined, {
			at: AT,
		}).state;
		expect(state.transitions?.map((item) => item.event)).toEqual([
			"attempt(Discuss)",
			"attempt(Plan)",
		]);
		expect(state.transitions?.[0]).toMatchObject({
			at: AT,
			from: "ready",
			to: "discussing",
			accepted: true,
		});
	});

	test("P3 refused attempt without recordRefusals leaves the persisted store unchanged", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-p3-unchanged-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store, { at: AT });
			const file = readdirSync(dir).find((name) => name.endsWith(".json"));
			if (file === undefined) throw new Error("no record file");
			const before = readFileSync(join(dir, file), "utf8");
			const refused = attemptPhase("claude", { phase: "Execute", ...READY }, CONNECTED, store, {
				at: AT,
			});
			expect(refused.accepted).toBe(false);
			expect(readFileSync(join(dir, file), "utf8")).toBe(before);
			expect(localRecord(dir, "claude")?.transitions).toHaveLength(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("P3 refused attempt with at + recordRefusals persists seq/source/traceId/refusalCodes without moving counters", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-p3-refused-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store, { at: AT });
			const refused = attemptPhase("claude", { phase: "Execute", ...READY }, CONNECTED, store, {
				at: AT,
				recordRefusals: true,
				source: "omp",
				traceId: "trace-1",
			});
			expect(refused.accepted).toBe(false);
			expect(refused.refusalCodes).toEqual(["PHASE_NOT_NEXT"]);
			const stored = localRecord(dir, "claude");
			expect(stored?.phaseOrder).toEqual(["Discuss"]);
			expect(stored?.executeStarts).toBe(0);
			expect(stored?.transitions).toHaveLength(2);
			expect(stored?.transitions?.at(-1)).toMatchObject({
				event: "attempt(Execute)",
				accepted: false,
				seq: 2,
				source: "omp",
				traceId: "trace-1",
				refusalCodes: ["PHASE_NOT_NEXT"],
				refusals: ["Execute is not the next phase"],
			});
			expect(stored?.transitionSeq).toBe(2);
			expect(stored?.transitionStats).toEqual({ attempts: 2, accepted: 1, refused: 1 });
			expect(refused.state.transitions?.at(-1)).toMatchObject({ seq: 2, source: "omp" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("P3 60 timestamped attempts keep the ring at 50 while status totals reach 60", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-p3-sixty-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			const stamp = (index: number) => `2026-11-17T10:00:${String(index).padStart(2, "0")}.000Z`;
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store, { at: stamp(0) });
			for (let index = 1; index < 60; index++) {
				attemptPhase("claude", { phase: "Execute", ...READY }, CONNECTED, store, {
					at: stamp(index),
					recordRefusals: true,
					source: "direct",
				});
			}
			const stored = localRecord(dir, "claude");
			expect(stored?.transitions?.length).toBeLessThanOrEqual(50);
			expect(stored?.transitions).toHaveLength(50);
			expect(stored?.transitionSeq).toBe(60);
			expect(stored?.transitionStats).toEqual({ attempts: 60, accepted: 1, refused: 59 });
			const status = phaseLoopStatus(stored as PhaseLoopState);
			expect(status.transitionMetrics).toEqual({ attempts: 60, accepted: 1, refused: 59 });
			expect(status.recentTransitions).toHaveLength(5);
			expect(status.recentTransitions.at(-1)).toMatchObject({ seq: 60, accepted: false });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("P3 snapshot deep-copies transition refusals arrays", () => {
		const id = "claude";
		const first = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED, undefined, {
			at: AT,
		}).state;
		(first.transitions?.[0]?.refusals as string[] | undefined)?.push("tampered");
		const second = attemptPhase(id, { phase: "Plan", ...READY }, CONNECTED, undefined, {
			at: AT,
		}).state;
		expect(second.transitions?.[0]?.refusals).toEqual([]);
	});

	test("P3 legacy transitions migrate counters on the next recorded attempt", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-p3-legacy-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			store.save("legacy", {
				runtimeId: "legacy",
				phaseOrder: ["Discuss"],
				executeStarts: 0,
				shipStarts: 0,
				operatorConfirmations: 0,
				humanItems: [],
				runtimeSessionId: "legacy",
				transitions: [
					{
						at: AT,
						from: "ready",
						event: "attempt(Discuss)",
						to: "discussing",
						accepted: true,
						refusals: [],
					},
					{
						at: AT,
						from: "discussing",
						event: "attempt(Execute)",
						to: "discussing",
						accepted: false,
						refusals: ["Execute is not the next phase"],
					},
				],
			});
			const legacyStatus = phaseLoopStatus(localRecord(dir, "legacy") as PhaseLoopState);
			expect(legacyStatus.transitionMetrics).toEqual({ attempts: 2, accepted: 1, refused: 1 });
			attemptPhase("legacy", { phase: "Plan", ...READY }, CONNECTED, store, { at: AT });
			const stored = localRecord(dir, "legacy");
			expect(stored?.transitionStats).toEqual({ attempts: 3, accepted: 2, refused: 1 });
			expect(stored?.transitionSeq).toBe(3);
			expect(stored?.transitions?.at(-1)).toMatchObject({ event: "attempt(Plan)", seq: 3 });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("P3 repairRuntimeMarker sets the marker and records a repairRuntime transition", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-p3-repair-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			const seed = (runtimeId: string, extra?: Partial<PhaseLoopRecord>): void =>
				store.save(runtimeId, {
					runtimeId,
					phaseOrder: ["Discuss"],
					executeStarts: 0,
					shipStarts: 0,
					operatorConfirmations: 0,
					humanItems: [],
					...extra,
				});
			seed("legacy");
			const repaired = repairRuntimeMarker(store, "legacy", {
				reason: "owner confirmed the session",
				at: AT,
			});
			expect(repaired.accepted).toBe(true);
			const stored = localRecord(dir, "legacy");
			expect(stored?.runtimeSessionId).toBe("legacy");
			expect(stored?.runtimeRepair).toEqual({ reason: "owner confirmed the session", at: AT });
			expect(stored?.schemaVersion).toBe(FSM_SCHEMA_VERSION);
			expect(stored?.transitions?.at(-1)).toMatchObject({
				event: "repairRuntime",
				accepted: true,
				at: AT,
			});
			const again = repairRuntimeMarker(store, "legacy", { reason: "second", at: AT });
			expect(again.accepted).toBe(false);
			expect(again.refusals.join(" ")).toContain("already");
			expect(localRecord(dir, "legacy")?.runtimeRepair?.reason).toBe("owner confirmed the session");
			seed("blank-reason");
			const blankReason = repairRuntimeMarker(store, "blank-reason", { reason: "  ", at: AT });
			expect(blankReason.accepted).toBe(false);
			expect(blankReason.refusals.join(" ")).toContain("reason");
			expect(localRecord(dir, "blank-reason")?.runtimeSessionId).toBeUndefined();
			seed("blank-at");
			const blankAt = repairRuntimeMarker(store, "blank-at", { reason: "owner", at: "" });
			expect(blankAt.accepted).toBe(false);
			expect(blankAt.refusals.join(" ")).toContain("at");
			expect(localRecord(dir, "blank-at")?.runtimeSessionId).toBeUndefined();
			seed("cleaned", { cleanedUpAt: AT, cleanedUpBy: "alice" });
			const cleaned = repairRuntimeMarker(store, "cleaned", { reason: "owner", at: AT });
			expect(cleaned.accepted).toBe(false);
			expect(cleaned.refusals.join(" ")).toContain("cleaned-up");
			expect(localRecord(dir, "cleaned")?.runtimeSessionId).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("terminal completed accepts no phase events; cleanup requires completed+audited and is itself terminal", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-cleanup-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
				attemptPhase("claude", { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store);
			}
			// Guard: not completed yet.
			const early = (() => {
				try {
					cleanupPhaseLoop(store, "claude", "alice", AT, {
						actor: "alice",
						reason: "merge completed",
						allowedActors: ["alice"],
					});
				} catch (error) {
					return error;
				}
				return undefined;
			})();
			expect(early).toBeInstanceOf(FsmError);
			expect((early as FsmError).kind).toBe("guard");
			recordPassing("claude", store);
			confirmShip("claude", passing(), CONNECTED, store);
			cleanupPhaseLoop(store, "claude", "alice", AT, {
				actor: "alice",
				reason: "merge completed",
				allowedActors: ["alice"],
			});
			const cleaned = localRecord(dir, "claude");
			expect(cleaned?.cleanedUpBy).toBe("alice");

			expect(deriveLifecycle(cleaned as never)).toBe("cleaned-up");
			expect(nextEvents("cleaned-up")).toEqual([]);
			// Second cleanup is a rejection; no phase events accepted after cleanup.
			expect(
				attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store).accepted,
			).toBe(false);
			expect(recordAudit("claude", PASSING_AUDIT, store).accepted).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("status derives transition metrics, duplicate accepted events and stuck signals", () => {
		const row: PhaseLoopState = {
			runtimeId: "claude",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
			transitions: [
				{
					at: AT,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
				},
				{
					at: AT,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
				},
			],
		};
		const status = phaseLoopStatus(row, undefined, "2026-11-20T10:00:00.000Z");
		expect(status.transitionMetrics).toEqual({ attempts: 2, accepted: 2, refused: 0 });
		expect(status.recentTransitions).toHaveLength(2);
		expect(status.signals).toEqual({
			duplicateAccepted: { event: "attempt(Discuss)", count: 2, at: AT },
			stuck: { lifecycle: "discussing", since: AT },
		});
	});

	test("cleanup validates actor authorization and records the reason", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-cleanup-auth-"));
		try {
			const dir = join(root, "state");
			const store = fileStore(dir);
			for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
				attemptPhase("claude", { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store);
			}
			recordPassing("claude", store);
			confirmShip("claude", passing(), CONNECTED, store);
			const captureError = (run: () => unknown): unknown => {
				try {
					run();
				} catch (error) {
					return error;
				}
				return undefined;
			};
			const unauthorized = captureError(() =>
				cleanupPhaseLoop(store, "claude", "maillory", AT, {
					actor: "maillory",
					reason: "cleanup",
					allowedActors: ["alice"],
				}),
			);
			expect(unauthorized).toBeInstanceOf(FsmError);
			expect((unauthorized as FsmError).kind).toBe("guard");
			expect((unauthorized as FsmError).message).toContain("cleanup actor is not authorized");
			const blankReason = captureError(() =>
				cleanupPhaseLoop(store, "claude", "alice", AT, {
					actor: "alice",
					reason: "   ",
					allowedActors: ["alice"],
				}),
			);
			expect(blankReason).toBeInstanceOf(FsmError);
			expect((blankReason as FsmError).message).toContain("cleanup needs a reason");
			cleanupPhaseLoop(store, "claude", "alice", AT, {
				actor: "alice",
				reason: "merge completed",
				allowedActors: ["alice"],
			});
			const cleaned = localRecord(dir, "claude");
			expect(cleaned?.cleanedUpBy).toBe("alice");
			expect(cleaned?.cleanedUpReason).toBe("merge completed");
			expect(cleaned?.transitions?.at(-1)).toMatchObject({
				event: "cleanup",
				accepted: true,
				at: AT,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("budget signals stay absent until a tracked node warns, blocks, or falls back", () => {
		const row: PhaseLoopState = {
			runtimeId: "budget-quiet",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		const status = phaseLoopStatus(row);
		expect(status.signals.budget).toBeUndefined();
		expect("budget" in status.signals).toBe(false);
	});

	test("spend past 80% warns once and status names only that node", () => {
		const id = "budget-warn";
		const ledger = budgetLedgerFor(id);
		const first = ledger.recordSpend(id, "node-a", { inputTokens: 800 }, { tokenLimit: 1000 });
		expect(first.kind).toBe("warn80");
		const repeat = ledger.recordSpend(id, "node-a", { inputTokens: 10 }, { tokenLimit: 1000 });
		expect(repeat).toEqual({ kind: "ok" });
		ledger.recordSpend(id, "node-b", { inputTokens: 10 }, { tokenLimit: 1000 });
		const row: PhaseLoopState = {
			runtimeId: id,
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		expect(phaseLoopStatus(row).signals.budget).toEqual({
			warned: ["node-a"],
			blocked: [],
			fallbacks: [],
		});
	});

	test("budget block100 auto-opens its HTIL entry once, gates that node's Execute, and only a declared extension unblocks it", () => {
		const id = "budget-auto-block";
		through(id, "Discuss");
		through(id, "Plan");
		const ledger = budgetLedgerFor(id);
		expect(ledger.recordSpend(id, "node-a", { inputTokens: 1000 }, { tokenLimit: 1000 }).kind).toBe(
			"block100",
		);
		// A repeat spend stays over budget but the signal (and the entry) fire once.
		expect(ledger.recordSpend(id, "node-a", { inputTokens: 100 }).kind).toBe("ok");
		const gated = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-a" },
			CONNECTED,
		);
		expect(gated.accepted).toBe(false);
		expect(gated.refusalCodes).toEqual(["BUDGET_BLOCKED"]);
		expect(gated.refusals.join(" ")).toContain("budget block");
		expect(gated.refusals.join(" ")).toContain("budget:node-a");
		expect(gated.state.executeStarts).toBe(0);
		expect(gated.state.humanItems.filter((item) => item.id === "budget:node-a")).toEqual([
			expect.objectContaining({ id: "budget:node-a", owner: "operator", state: "open" }),
		]);
		expect(phaseLoopStatus(gated.state).blocker).toEqual({
			id: "budget:node-a",
			owner: "operator",
		});
		// UT-9: a generic resolve is no longer an exit from the budget-exceeded
		// state; the entry leaves only by a declared budget exit.
		const generic = resolve(id, "budget:node-a", {
			state: "done",
			evidenceId: "e1",
			resolvedBy: "operator",
			resolvedAt: AT,
		});
		expect(generic.accepted).toBe(false);
		expect(generic.refusals.join(" ")).toContain("needs a declared budget exit");
		const resolved = resolve(id, "budget:node-a", {
			state: "done",
			evidenceId: "e1",
			resolvedBy: "operator",
			resolvedAt: AT,
			budgetExit: { kind: "extension", tokenLimit: 2000 },
		});
		expect(resolved.accepted).toBe(true);
		expect(phaseLoopStatus(resolved.state).blocker).toBeUndefined();
		// The extension is recorded on the entry and applied to the ledger, so
		// the spend signal (1100 of the raised 2000) clears with the block.
		expect(
			resolved.state.humanItems.find((item) => item.id === "budget:node-a")?.budgetExit,
		).toEqual({ kind: "extension", tokenLimit: 2000 });
		expect(ledger.getBudget(id, "node-a").tokenLimit).toBe(2000);
		expect(phaseLoopStatus(resolved.state).signals.budget).toBeUndefined();
		const unblocked = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-a" },
			CONNECTED,
		);
		expect(unblocked.accepted).toBe(true);
		expect(unblocked.state.executeStarts).toBe(1);
	});

	test("UT-9 fixture: a node exhausts its budget and the FSM decides what happens next", () => {
		const id = "budget-fixture";
		through(id, "Discuss");
		through(id, "Plan");
		const ledger = budgetLedgerFor(id);

		// node-a exhausts its budget: the block100 signal opens its entry and
		// the registry budget-gate (not an exception) refuses its Execute.
		expect(ledger.recordSpend(id, "node-a", { inputTokens: 1000 }, { tokenLimit: 1000 }).kind).toBe(
			"block100",
		);
		const gated = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-a" },
			CONNECTED,
			undefined,
			{ at: AT, recordRefusals: true },
		);
		expect(gated.accepted).toBe(false);
		expect(gated.refusalCodes).toEqual(["BUDGET_BLOCKED"]);
		expect(gated.state.executeStarts).toBe(0);
		expect(gated.state.preconditionOutcomes?.["budget-gate"]).toEqual({
			ok: false,
			reason:
				"budget block: Execute attempt for node node-a is blocked by open HTIL entry budget:node-a (budget block100 for node node-a); resolve budget:node-a to unblock Execute",
		});

		// No undeclared exits: a generic resolve and a deferral both refuse,
		// and an extension must name a limit that raises the held budget.
		expect(
			resolve(id, "budget:node-a", {
				state: "done",
				evidenceId: "e1",
				resolvedBy: "operator",
				resolvedAt: AT,
			}).accepted,
		).toBe(false);
		expect(
			resolve(id, "budget:node-a", { state: "deferred", decisionId: "d1" }).refusals.join(" "),
		).toContain("does not defer");
		expect(
			resolve(id, "budget:node-a", {
				state: "done",
				evidenceId: "e1",
				resolvedBy: "operator",
				resolvedAt: AT,
				budgetExit: { kind: "extension" },
			}).refusals.join(" "),
		).toContain("names no raised limit");
		expect(
			resolve(id, "budget:node-a", {
				state: "done",
				evidenceId: "e1",
				resolvedBy: "operator",
				resolvedAt: AT,
				budgetExit: { kind: "extension", tokenLimit: 1000 },
			}).refusals.join(" "),
		).toContain("does not raise the node's budget");

		// The extension exit: recorded on the entry, applied to the ledger,
		// and Execute runs again under the raised budget.
		const extended = resolve(id, "budget:node-a", {
			state: "done",
			evidenceId: "e1",
			resolvedBy: "operator",
			resolvedAt: AT,
			budgetExit: { kind: "extension", tokenLimit: 2000 },
		});
		expect(extended.accepted).toBe(true);
		expect(
			extended.state.humanItems.find((item) => item.id === "budget:node-a")?.budgetExit,
		).toEqual({ kind: "extension", tokenLimit: 2000 });
		expect(ledger.getBudget(id, "node-a").tokenLimit).toBe(2000);
		const ran = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-a" },
			CONNECTED,
		);
		expect(ran.accepted).toBe(true);
		expect(ran.state.executeStarts).toBe(1);

		// node-b exhausts its own budget; its exit is a scope-cut, which needs
		// a decision recorded on the loop.
		expect(ledger.recordSpend(id, "node-b", { inputTokens: 500 }, { tokenLimit: 500 }).kind).toBe(
			"block100",
		);
		expect(
			attemptPhase(id, { phase: "Verify", ...READY, ...evidenceFor("Verify") }, CONNECTED).accepted,
		).toBe(true);
		recordAudit(id, { ...PASSING_AUDIT, id: "audit-cut" });
		expect(
			resolve(id, "budget:node-b", {
				state: "done",
				evidenceId: "e2",
				resolvedBy: "operator",
				resolvedAt: AT,
				budgetExit: { kind: "scope-cut", decisionId: "decision-nope" },
			}).refusals.join(" "),
		).toContain("needs recorded decision decision-nope");
		const cut = resolve(id, "budget:node-b", {
			state: "done",
			evidenceId: "e2",
			resolvedBy: "operator",
			resolvedAt: AT,
			budgetExit: { kind: "scope-cut", decisionId: "audit-cut" },
		});
		expect(cut.accepted).toBe(true);
		expect(cut.state.humanItems.find((item) => item.id === "budget:node-b")?.budgetExit).toEqual({
			kind: "scope-cut",
			decisionId: "audit-cut",
		});

		// The cut is permanent for this loop; other nodes still run.
		const cutAttempt = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-b" },
			CONNECTED,
		);
		expect(cutAttempt.accepted).toBe(false);
		expect(cutAttempt.refusalCodes).toEqual(["BUDGET_SCOPE_CUT"]);
		const other = attemptPhase(
			id,
			{ phase: "Execute", ...READY, ...evidenceFor("Execute"), nodeId: "node-c" },
			CONNECTED,
		);
		expect(other.accepted).toBe(true);
		expect(other.state.executeStarts).toBe(2);

		// The economics are queryable as events, and a provider fallback
		// surfaces the same way: as a recorded event, not a surprise.
		ledger.recordFallback(id, "node-c", "grok", "credits");
		expect(ledger.listBudgetEvents(id).map((event) => `${event.kind}:${event.nodeId}`)).toEqual([
			"block100:node-a",
			"extension:node-a",
			"block100:node-b",
			"fallback:node-c",
		]);
		expect(phaseLoopStatus(other.state).signals.budget?.fallbacks).toEqual([
			{ nodeId: "node-c", provider: "grok", reason: "credits" },
		]);
	});

	test("a budget exit on a non-budget entry is refused", () => {
		const id = "budget-exit-misuse";
		through(id, "Discuss");
		expect(open(id, { id: "h-1", owner: "operator" }).accepted).toBe(true);
		const refused = resolve(id, "h-1", {
			state: "done",
			evidenceId: "e1",
			resolvedBy: "operator",
			resolvedAt: AT,
			budgetExit: { kind: "extension", tokenLimit: 10 },
		});
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.join(" ")).toContain("is not a budget entry");
	});

	test("a recorded fallback surfaces in status without any spend", () => {
		const id = "budget-fallback";
		budgetLedgerFor(id).recordFallback(id, "node-c", "grok", "timeout");
		const row: PhaseLoopState = {
			runtimeId: id,
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		expect(phaseLoopStatus(row).signals.budget).toEqual({
			warned: [],
			blocked: [],
			fallbacks: [{ nodeId: "node-c", provider: "grok", reason: "timeout" }],
		});
	});

	test("clearBudgetLedgers hides the signals again", () => {
		const id = "budget-clear";
		budgetLedgerFor(id).recordSpend(id, "node-a", { inputTokens: 900 }, { tokenLimit: 1000 });
		const row: PhaseLoopState = {
			runtimeId: id,
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		expect(phaseLoopStatus(row).signals.budget?.warned).toEqual(["node-a"]);
		clearBudgetLedgers(id);
		expect(phaseLoopStatus(row).signals.budget).toBeUndefined();
		expect("budget" in phaseLoopStatus(row).signals).toBe(false);
	});
});

describe("override quorum, expiry, and revocation (SPE-39906)", () => {
	let root: string;
	let dir: string;

	beforeEach(() => {
		resetPhaseLoopStateForTests();
		root = mkdtempSync(join(tmpdir(), "phase-loop-decision-"));
		dir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function countingStore(stateDir: string): { store: PhaseLoopStore; saves: () => number } {
		const inner = fileStore(stateDir);
		let count = 0;
		const store: PhaseLoopStore = {
			load: (runtimeId) => inner.load(runtimeId),
			save: (runtimeId, record) => {
				count += 1;
				inner.save(runtimeId, record);
			},
		};
		return { store, saves: () => count };
	}

	function storedRecord(stateDir: string, runtimeId: string): PhaseLoopRecord | undefined {
		const outcome = fileStore(stateDir).load(runtimeId);
		return outcome.status === "found" ? outcome.record : undefined;
	}

	function step(runtimeId: string, phase: PhaseName, store: PhaseLoopStore) {
		return attemptPhase(runtimeId, { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store)
			.state;
	}

	function reachVerify(runtimeId: string, store: PhaseLoopStore): void {
		for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
			step(runtimeId, phase, store);
		}
	}

	test("a legacy override without new fields still closes", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		const closed = confirmShip(
			"claude",
			{ afterVerify: true, override: OWNER_OVERRIDE },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({
			kind: "override",
			recordId: "decision-1",
			recordedAt: AT,
		});
		expect(storedRecord(dir, "claude")?.overrides).toEqual([OWNER_OVERRIDE]);
		expect(isDecisionLive(OWNER_OVERRIDE)).toBe(true);
		expect(isQuorumMet(OWNER_OVERRIDE)).toBe(true);
	});

	test("a legacy record on disk still defers and closes", () => {
		const store = fileStore(dir);
		mkdirSync(dir, { recursive: true });
		const legacy = {
			runtimeId: "legacy",
			phaseOrder: ["Discuss", "Plan", "Execute", "Verify"],
			executeStarts: 1,
			shipStarts: 0,
			operatorConfirmations: 0,
			runtimeSessionId: "legacy",
			overrides: [{ decisionId: "old-1", owner: "alice", decidedAt: AT, reason: "old" }],
		};
		writeFileSync(
			join(dir, `${Buffer.from("legacy", "utf8").toString("hex")}.json`),
			JSON.stringify(legacy),
		);
		expect(open("legacy", { id: "h1", owner: "alice" }, store).accepted).toBe(true);
		expect(
			resolve("legacy", "h1", { state: "deferred", decisionId: "old-1" }, store, { at: AT })
				.accepted,
		).toBe(true);
		expect(
			confirmShip(
				"legacy",
				{
					afterVerify: true,
					override: { decisionId: "old-1", owner: "alice", decidedAt: AT, reason: "old" },
				},
				CONNECTED,
				store,
				{ at: AT },
			).accepted,
		).toBe(true);
	});

	test("a quorum decision closes only after enough distinct approvals", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("claude", store);
		const decision: OverrideDecision = {
			...OWNER_OVERRIDE,
			decisionId: "quorum-1",
			quorumRequired: 2,
		};
		expect(recordOverrideDecision("claude", decision, store, { at: AT }).accepted).toBe(true);
		const before = saves();
		const short = confirmShip(
			"claude",
			{ afterVerify: true, override: decision },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(short.accepted).toBe(false);
		expect(short.refusals).toEqual([
			"no passing audit or override",
			"override quorum-1 needs 2 approvals for quorum (1 recorded)",
		]);
		expect(saves()).toBe(before);
		expect(approveDecision("claude", "quorum-1", "alice", store, { at: AT }).accepted).toBe(true);
		// A repeated approval is accepted without inflating the quorum.
		expect(approveDecision("claude", "quorum-1", "alice", store, { at: AT }).accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides?.[0]?.approvals).toEqual(["alice"]);
		expect(approveDecision("claude", "quorum-1", "bob", store, { at: AT }).accepted).toBe(true);
		const closed = confirmShip(
			"claude",
			{ afterVerify: true, override: decision },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({
			kind: "override",
			recordId: "quorum-1",
			recordedAt: AT,
		});
		// The recorded decision is authoritative and kept as-is, not duplicated.
		expect(storedRecord(dir, "claude")?.overrides).toHaveLength(1);
		expect(storedRecord(dir, "claude")?.overrides?.[0]?.approvals).toEqual(["alice", "bob"]);
	});

	test("an expired override is refused with its reason; expiry needs the caller clock", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("exp-a", store);
		reachVerify("exp-b", store);
		const decision: OverrideDecision = {
			...OWNER_OVERRIDE,
			decisionId: "exp-1",
			expiresAt: "2026-11-18T00:00:00.000Z",
		};
		const before = saves();
		const refused = confirmShip(
			"exp-a",
			{ afterVerify: true, override: decision },
			CONNECTED,
			store,
			{ at: "2026-11-19T00:00:00.000Z" },
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["no passing audit or override", "override exp-1 is expired"]);
		expect(saves()).toBe(before);
		// Without a caller clock the close fails closed: expiry cannot be evaluated.
		const noClock = confirmShip(
			"exp-b",
			{ afterVerify: true, override: decision },
			CONNECTED,
			store,
		);
		expect(noClock.accepted).toBe(false);
		expect(noClock.refusals).toEqual([
			"no passing audit or override",
			"override exp-1 requires a clock to check expiry",
		]);
		expect(isDecisionLive(decision, "2026-11-17T00:00:00.000Z")).toBe(true);
		expect(isDecisionLive(decision, "2026-11-18T00:00:00.000Z")).toBe(false);
		expect(isDecisionLive(decision)).toBe(true);
		expect(isDecisionLive({ ...OWNER_OVERRIDE, revokedAt: AT })).toBe(false);
		expect(isQuorumMet({ ...OWNER_OVERRIDE, quorumRequired: 2 })).toBe(false);
	});

	test("a revoked override never closes or defers again, but its close stands", () => {
		const { store } = countingStore(dir);
		reachVerify("claude", store);
		expect(recordOverrideDecision("claude", OWNER_OVERRIDE, store, { at: AT }).accepted).toBe(true);
		expect(
			confirmShip("claude", { afterVerify: true, override: OWNER_OVERRIDE }, CONNECTED, store, {
				at: AT,
			}).accepted,
		).toBe(true);
		const revocation: OverrideRevocation = {
			revokedBy: "alice",
			revokeReason: "superseded",
			revokedAt: AT,
		};
		// A revocation after close is refused by the lifecycle guard; the close stands.
		expect(revokeDecision("claude", "decision-1", revocation, store, { at: AT }).refusals).toEqual([
			"loop is completed; override decision-1 revocation is not recorded",
		]);
		expect(storedRecord(dir, "claude")?.closedBy).toEqual({
			kind: "override",
			recordId: "decision-1",
			recordedAt: AT,
		});
		expect(storedRecord(dir, "claude")?.overrides?.[0]?.revokedAt).toBeUndefined();
		open("claude", { id: "h1", owner: "alice" }, store, { afterShip: true });
		// The stored record is authoritative: the same snapshot is refused on its own loop.
		reachVerify("claude2", store);
		recordOverrideDecision("claude2", { ...OWNER_OVERRIDE, decisionId: "rev-2" }, store, {
			at: AT,
		});
		revokeDecision(
			"claude2",
			"rev-2",
			{ revokedBy: "alice", revokeReason: "mistake", revokedAt: AT },
			store,
			{ at: AT },
		);
		const refused = confirmShip(
			"claude2",
			{ afterVerify: true, override: { ...OWNER_OVERRIDE, decisionId: "rev-2" } },
			CONNECTED,
			store,
			{ at: AT },
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["no passing audit or override", "override rev-2 is revoked"]);
		expect(approveDecision("claude2", "rev-2", "bob", store, { at: AT }).refusals).toEqual([
			"override rev-2 is revoked",
		]);
		expect(revokeDecision("claude2", "rev-2", revocation, store, { at: AT }).refusals).toEqual([
			"override rev-2 is already revoked",
		]);
		open("claude2", { id: "h2", owner: "alice" }, store);
		const deferred = resolve("claude2", "h2", { state: "deferred", decisionId: "rev-2" }, store, {
			at: AT,
		});
		expect(deferred.accepted).toBe(false);
		expect(deferred.refusals).toEqual(["deferred HTIL entry h2 cites revoked override rev-2"]);
	});

	test("deferred cites enforce liveness and quorum of the recorded override", () => {
		const store = fileStore(dir);
		recordOverrideDecision(
			"claude",
			{ ...OWNER_OVERRIDE, decisionId: "quorum-1", quorumRequired: 2 },
			store,
			{ at: AT },
		);
		recordOverrideDecision(
			"claude",
			{ ...OWNER_OVERRIDE, decisionId: "exp-1", expiresAt: "2026-11-18T00:00:00.000Z" },
			store,
			{ at: AT },
		);
		recordOverrideDecision("claude", { ...OWNER_OVERRIDE, decisionId: "live-1" }, store, {
			at: AT,
		});
		open("claude", { id: "h1", owner: "alice" }, store);
		open("claude", { id: "h2", owner: "alice" }, store);
		open("claude", { id: "h3", owner: "alice" }, store);
		const short = resolve("claude", "h1", { state: "deferred", decisionId: "quorum-1" }, store, {
			at: AT,
		});
		expect(short.accepted).toBe(false);
		expect(short.refusals).toEqual([
			"deferred HTIL entry h1 cites override quorum-1 without quorum (1/2 approvals)",
		]);
		const expired = resolve("claude", "h2", { state: "deferred", decisionId: "exp-1" }, store, {
			at: "2026-11-19T00:00:00.000Z",
		});
		expect(expired.accepted).toBe(false);
		expect(expired.refusals).toEqual(["deferred HTIL entry h2 cites expired override exp-1"]);
		expect(approveDecision("claude", "quorum-1", "alice", store, { at: AT }).accepted).toBe(true);
		expect(approveDecision("claude", "quorum-1", "bob", store, { at: AT }).accepted).toBe(true);
		expect(
			resolve("claude", "h1", { state: "deferred", decisionId: "quorum-1" }, store, { at: AT })
				.accepted,
		).toBe(true);
		expect(
			resolve("claude", "h3", { state: "deferred", decisionId: "live-1" }, store, { at: AT })
				.accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.humanItems.map((item) => item.state)).toEqual([
			"deferred",
			"open",
			"deferred",
		]);
	});

	test("approve and revoke transitions are logged and auditable", () => {
		const store = fileStore(dir);
		const decision: OverrideDecision = {
			...OWNER_OVERRIDE,
			decisionId: "audit-1",
			quorumRequired: 2,
		};
		recordOverrideDecision("claude", decision, store, { at: AT, traceId: "t-1" });
		approveDecision("claude", "audit-1", "alice", store, { at: AT, traceId: "t-2" });
		revokeDecision(
			"claude",
			"audit-1",
			{ revokedBy: "alice", revokeReason: "mistake", revokedAt: AT },
			store,
			{ at: AT },
		);
		const transitions = storedRecord(dir, "claude")?.transitions ?? [];
		const governance = transitions.filter((item) => item.event.includes("Override"));
		expect(governance.map((item) => item.event)).toEqual([
			"recordOverride(audit-1)",
			"approveOverride(audit-1)",
			"revokeOverride(audit-1)",
		]);
		expect(governance.every((item) => item.accepted)).toBe(true);
		const seqs = governance.map((item) => item.seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => (a ?? 0) - (b ?? 0)));
		expect(storedRecord(dir, "claude")?.overrides?.[0]).toMatchObject({
			decisionId: "audit-1",
			approvals: ["alice"],
			revokedBy: "alice",
			revokeReason: "mistake",
			revokedAt: AT,
		});
	});

	test("invalid, duplicate, and post-ship proposals are refused and write nothing", () => {
		const { store, saves } = countingStore(dir);
		expect(
			recordOverrideDecision("claude", { ...OWNER_OVERRIDE, quorumRequired: 0 }, store, {
				at: AT,
			}).refusals,
		).toEqual(["override decision-1 has an invalid quorumRequired"]);
		expect(
			recordOverrideDecision(
				"claude",
				{ ...OWNER_OVERRIDE, decisionId: "bad-exp", expiresAt: "soon" },
				store,
				{ at: AT },
			).refusals,
		).toEqual(["override bad-exp has an invalid expiresAt"]);
		expect(
			recordOverrideDecision("claude", { ...OWNER_OVERRIDE, owner: " " }, store).refusals,
		).toEqual(["override decision-1 is missing an owner decision field"]);
		expect(recordOverrideDecision("claude", OWNER_OVERRIDE, store, { at: AT }).accepted).toBe(true);
		expect(recordOverrideDecision("claude", OWNER_OVERRIDE, store, { at: AT }).refusals).toEqual([
			"override decision-1 already exists",
		]);
		reachVerify("claude", store);
		const beforeClose = saves();
		expect(
			confirmShip("claude", { afterVerify: true, override: OWNER_OVERRIDE }, CONNECTED, store, {
				at: AT,
			}).accepted,
		).toBe(true);
		expect(
			recordOverrideDecision("claude", { ...OWNER_OVERRIDE, decisionId: "late" }, store).refusals,
		).toEqual(["loop is closed by Ship; override late is not recorded"]);
		expect(saves()).toBe(beforeClose + 1);
	});

	test("unknown, blank, and untimed approve/revoke transitions are refused", () => {
		const store = fileStore(dir);
		expect(approveDecision("claude", "missing", "alice", store).refusals).toEqual([
			"override missing is not recorded",
		]);
		recordOverrideDecision("claude", OWNER_OVERRIDE, store, { at: AT });
		expect(approveDecision("claude", "decision-1", " ", store).refusals).toEqual([
			"override decision-1 needs an approver",
		]);
		expect(
			revokeDecision(
				"claude",
				"missing",
				{ revokedBy: "alice", revokeReason: "mistake", revokedAt: AT },
				store,
			).refusals,
		).toEqual(["override missing is not recorded"]);
		expect(
			revokeDecision(
				"claude",
				"decision-1",
				{ revokedBy: " ", revokeReason: "mistake", revokedAt: AT },
				store,
			).refusals,
		).toEqual(["override decision-1 revocation needs revokedBy"]);
		expect(
			revokeDecision(
				"claude",
				"decision-1",
				{ revokedBy: "alice", revokeReason: " ", revokedAt: AT },
				store,
			).refusals,
		).toEqual(["override decision-1 revocation needs a revokeReason"]);
		expect(
			revokeDecision("claude", "decision-1", { revokedBy: "alice", revokeReason: "mistake" }, store)
				.refusals,
		).toEqual(["override decision-1 revocation needs a revokedAt timestamp"]);
		// The transition clock supplies the timestamp when the revocation omits it.
		expect(
			revokeDecision(
				"claude",
				"decision-1",
				{ revokedBy: "alice", revokeReason: "mistake" },
				store,
				{ at: AT },
			).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides?.[0]).toMatchObject({
			revokedBy: "alice",
			revokeReason: "mistake",
			revokedAt: AT,
		});
	});

	test("same-record concurrent writers serialize through CAS without lost updates", () => {
		const inner = fileStore(dir);
		reachVerify("claude", inner);
		recordOverrideDecision("claude", { ...OWNER_OVERRIDE, decisionId: "race-1" }, inner, {
			at: AT,
		});
		let raced = false;
		const store: PhaseLoopStore = {
			load: (runtimeId) => inner.load(runtimeId),
			save: (runtimeId, record) => inner.save(runtimeId, record),
			digest: (runtimeId) => inner.digest?.(runtimeId),
			saveIfUnchanged: (runtimeId, record, expectedDigest) => {
				if (!raced) {
					raced = true;
					// A concurrent writer lands its own approval between our load and our save.
					const loaded = inner.load(runtimeId);
					if (loaded.status === "found") {
						const first = loaded.record.overrides?.[0];
						if (first !== undefined) {
							inner.save(runtimeId, {
								...loaded.record,
								overrides: [{ ...first, approvals: ["carol"] }],
							});
						}
					}
					return false;
				}
				return inner.saveIfUnchanged?.(runtimeId, record, expectedDigest) ?? false;
			},
		};
		expect(approveDecision("claude", "race-1", "alice", store, { at: AT }).accepted).toBe(true);
		expect(approveDecision("claude", "race-1", "bob", store, { at: AT }).accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides?.[0]?.approvals).toEqual([
			"carol",
			"alice",
			"bob",
		]);
	});

	test("different sessions write under different record guards and leave no residue", () => {
		const store = fileStore(dir);
		recordOverrideDecision("s1", { ...OWNER_OVERRIDE, decisionId: "d-s1" }, store, { at: AT });
		recordOverrideDecision("s2", { ...OWNER_OVERRIDE, decisionId: "d-s2" }, store, { at: AT });
		expect(approveDecision("s1", "d-s1", "alice", store, { at: AT }).accepted).toBe(true);
		expect(approveDecision("s2", "d-s2", "bob", store, { at: AT }).accepted).toBe(true);
		expect(storedRecord(dir, "s1")?.overrides?.[0]?.approvals).toEqual(["alice"]);
		expect(storedRecord(dir, "s2")?.overrides?.[0]?.approvals).toEqual(["bob"]);
		expect(
			readdirSync(dir).filter((name) => name.includes("guard") || name.includes("lock")),
		).toEqual([]);
	});
});

describe("fail-closed clock, strict ISO, trim, lifecycle guard, and load validation", () => {
	let root: string;
	let dir: string;

	beforeEach(() => {
		resetPhaseLoopStateForTests();
		root = mkdtempSync(join(tmpdir(), "phase-loop-clock-"));
		dir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function countingStore(stateDir: string): { store: PhaseLoopStore; saves: () => number } {
		const inner = fileStore(stateDir);
		let count = 0;
		const store: PhaseLoopStore = {
			load: (runtimeId) => inner.load(runtimeId),
			save: (runtimeId, record) => {
				count += 1;
				inner.save(runtimeId, record);
			},
		};
		return { store, saves: () => count };
	}

	function storedRecord(stateDir: string, runtimeId: string): PhaseLoopRecord | undefined {
		const outcome = fileStore(stateDir).load(runtimeId);
		return outcome.status === "found" ? outcome.record : undefined;
	}

	function step(runtimeId: string, phase: PhaseName, store: PhaseLoopStore) {
		return attemptPhase(runtimeId, { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store)
			.state;
	}

	function reachVerify(runtimeId: string, store: PhaseLoopStore): void {
		for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
			step(runtimeId, phase, store);
		}
	}

	test("strict ISO: lenient expiresAt forms are invalid at write time; canonical forms pass", () => {
		const store = fileStore(dir);
		for (const expiresAt of ["2026-11-18", "soon", "2026-11-18 10:00:00", "2026-13-40T10:00:00Z"]) {
			expect(
				recordOverrideDecision(
					"claude",
					{ ...OWNER_OVERRIDE, decisionId: "iso-x", expiresAt },
					store,
					{ at: AT },
				).refusals,
			).toEqual(["override iso-x has an invalid expiresAt"]);
		}
		for (const [id, expiresAt] of [
			["iso-nofrac", "2026-11-18T10:00:00Z"],
			["iso-nosec", "2026-11-18T10:00Z"],
			["iso-offset", "2026-11-18T10:00:00+02:00"],
			["iso-offset2", "2026-11-18T10:00:00-0500"],
		] as const) {
			expect(
				recordOverrideDecision("claude", { ...OWNER_OVERRIDE, decisionId: id, expiresAt }, store, {
					at: AT,
				}).accepted,
			).toBe(true);
		}
	});

	test("direct isDecisionLive keeps the legacy preview: no clock reads live; date-only expiry never is", () => {
		const decision: OverrideDecision = {
			...OWNER_OVERRIDE,
			decisionId: "prev-1",
			expiresAt: "2026-11-18T00:00:00Z",
		};
		expect(isDecisionLive(decision)).toBe(true);
		expect(isDecisionLive({ ...decision, expiresAt: "2026-11-18" })).toBe(false);
	});

	test("approveDecision fails closed without a clock for a stored expiring decision", () => {
		const store = fileStore(dir);
		recordOverrideDecision(
			"claude",
			{ ...OWNER_OVERRIDE, decisionId: "clock-1", expiresAt: "2026-11-18T00:00:00Z" },
			store,
			{ at: AT },
		);
		expect(approveDecision("claude", "clock-1", "bob", store).refusals).toEqual([
			"override clock-1 requires a clock to check expiry",
		]);
		expect(
			approveDecision("claude", "clock-1", "bob", store, { at: "2026-11-17T12:00:00Z" }).accepted,
		).toBe(true);
		expect(
			approveDecision("claude", "clock-1", "carol", store, { at: "2026-11-19T00:00:00Z" }).refusals,
		).toEqual(["override clock-1 is expired"]);
	});

	test("revokeDecision fails closed without any timestamp for a stored expiring decision", () => {
		const store = fileStore(dir);
		recordOverrideDecision(
			"claude",
			{ ...OWNER_OVERRIDE, decisionId: "clock-2", expiresAt: "2026-11-18T00:00:00Z" },
			store,
			{ at: AT },
		);
		expect(
			revokeDecision("claude", "clock-2", { revokedBy: "alice", revokeReason: "mistake" }, store)
				.refusals,
		).toEqual(["override clock-2 requires a clock to check expiry"]);
		// The revocation's own timestamp counts as the clock.
		expect(
			revokeDecision(
				"claude",
				"clock-2",
				{ revokedBy: "alice", revokeReason: "mistake", revokedAt: "2026-11-17T12:00:00Z" },
				store,
			).accepted,
		).toBe(true);
	});

	test("status without a clock names the missing clock; live keeps the legacy preview", () => {
		const store = fileStore(dir);
		recordOverrideDecision(
			"claude",
			{ ...OWNER_OVERRIDE, decisionId: "stat-1", expiresAt: "2026-11-18T00:00:00Z" },
			store,
			{ at: AT },
		);
		const state = storedRecord(dir, "claude");
		if (state === undefined) throw new Error("expected a stored record");
		const status = phaseLoopStatus(state);
		expect(status.signals.decisions?.[0]?.live).toBe(true);
		expect(status.signals.decisions?.[0]?.refusals).toEqual([
			"override stat-1 requires a clock to check expiry",
		]);
	});

	test("ids and owners are trimmed on write; blanks still refuse", () => {
		const store = fileStore(dir);
		expect(
			recordAudit("claude", { ...PASSING_AUDIT, id: "  audit-pad  " }, store, { at: AT }).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.audits?.[0]?.id).toBe("audit-pad");
		expect(recordAudit("claude", { ...PASSING_AUDIT, id: "   " }, store).refusals).toEqual([
			"audit record needs an id",
		]);
		expect(open("claude", { id: "  h-pad  ", owner: "  alice  " }, store).accepted).toBe(true);
		expect(storedRecord(dir, "claude")?.humanItems[0]).toMatchObject({
			id: "h-pad",
			owner: "alice",
		});
		expect(
			recordOverrideDecision(
				"claude",
				{ ...OWNER_OVERRIDE, decisionId: "  dec-pad  ", owner: "  alice  " },
				store,
				{ at: AT },
			).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides?.[0]).toMatchObject({
			decisionId: "dec-pad",
			owner: "alice",
		});
		expect(approveDecision("claude", "  dec-pad  ", "  bob  ", store, { at: AT }).accepted).toBe(
			true,
		);
		expect(storedRecord(dir, "claude")?.overrides?.[0]?.approvals).toEqual(["bob"]);
		expect(
			revokeDecision(
				"claude",
				"  dec-pad  ",
				{ revokedBy: "  alice  ", revokeReason: "mistake", revokedAt: AT },
				store,
				{ at: AT },
			).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.overrides?.[0]).toMatchObject({
			revokedBy: "alice",
			revokedAt: AT,
		});
	});

	test("correlationId and traceId are trimmed on write; blanks store nothing", () => {
		const store = fileStore(dir);
		expect(
			attemptPhase("claude", { phase: "Discuss", ...READY }, CONNECTED, store, {
				at: AT,
				correlationId: "  corr-1  ",
				traceId: "  t-1  ",
			}).accepted,
		).toBe(true);
		expect(storedRecord(dir, "claude")?.correlationId).toBe("corr-1");
		expect(storedRecord(dir, "claude")?.transitions?.at(-1)?.traceId).toBe("t-1");
		const blank = attemptPhase("claude2", { phase: "Discuss", ...READY }, CONNECTED, store, {
			at: AT,
			correlationId: "   ",
			traceId: "   ",
		});
		expect(blank.accepted).toBe(true);
		expect(storedRecord(dir, "claude2")?.correlationId).toBeUndefined();
		expect(storedRecord(dir, "claude2")?.transitions?.at(-1)?.traceId).toBeUndefined();
	});

	test("lifecycle guard: terminal loops refuse ledger writes (recorded) and checkpoint throws guard", () => {
		const { store, saves } = countingStore(dir);
		reachVerify("term-1", store);
		recordOverrideDecision("term-1", { ...OWNER_OVERRIDE, decisionId: "term-dec" }, store, {
			at: AT,
		});
		expect(
			confirmShip(
				"term-1",
				{ afterVerify: true, override: { ...OWNER_OVERRIDE, decisionId: "term-dec" } },
				CONNECTED,
				store,
				{ at: AT },
			).accepted,
		).toBe(true);
		const before = saves();
		expect(
			approveDecision("term-1", "term-dec", "bob", store, { at: AT, recordRefusals: true })
				.refusals,
		).toEqual(["loop is completed; override term-dec approval is not recorded"]);
		expect(saves()).toBe(before + 1);
		expect(
			revokeDecision(
				"term-1",
				"term-dec",
				{ revokedBy: "alice", revokeReason: "mistake", revokedAt: AT },
				store,
				{ at: AT, recordRefusals: true },
			).refusals,
		).toEqual(["loop is completed; override term-dec revocation is not recorded"]);
		let checkpointError: unknown;
		try {
			checkpointPhaseLoop(store, "term-1", "pause", AT);
		} catch (error) {
			checkpointError = error;
		}
		expect(checkpointError).toBeInstanceOf(FsmError);
		expect((checkpointError as FsmError).kind).toBe("guard");
		expect((checkpointError as FsmError).state).toBe("completed");
		cleanupPhaseLoop(store, "term-1", "alice", AT, { actor: "alice", reason: "done" });
		const cleaned = saves();
		expect(
			recordAudit("term-1", { ...PASSING_AUDIT, id: "audit-x" }, store, {
				at: AT,
				recordRefusals: true,
			}).refusals,
		).toEqual(["loop is closed by Ship; audit audit-x is not recorded"]);
		expect(saves()).toBe(cleaned + 1);
		expect(
			recordOverrideDecision("term-1", { ...OWNER_OVERRIDE, decisionId: "late" }, store, {
				at: AT,
				recordRefusals: true,
			}).refusals,
		).toEqual(["loop is closed by Ship; override late is not recorded"]);
		let cleanedError: unknown;
		try {
			checkpointPhaseLoop(store, "term-1", "kill", AT);
		} catch (error) {
			cleanedError = error;
		}
		expect(cleanedError).toBeInstanceOf(FsmError);
		expect((cleanedError as FsmError).kind).toBe("guard");
		expect((cleanedError as FsmError).state).toBe("cleaned-up");
	});

	test("load validation: a non-prefix phaseOrder is corrupt on snapshot", () => {
		const record: PhaseLoopRecord = {
			runtimeId: "bad-1",
			phaseOrder: ["Ship", "Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		const store: PhaseLoopStore = {
			load: () => ({ status: "found", record }),
			save: () => undefined,
		};
		expect(() => checkpointPhaseLoop(store, "bad-1", "pause", AT)).toThrow(PhaseLoopCorruptError);
	});
});

describe("FSM Slice 1 decision status surfacing (SPE-40093)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	const LATER = "2026-11-19T10:00:00.000Z";

	function reachVerifyState(runtimeId: string): PhaseLoopState {
		let state = through(runtimeId, "Discuss");
		for (const phase of ["Plan", "Execute", "Verify"] as const) {
			state = through(runtimeId, phase);
		}
		return state;
	}

	test("a quorum-short decision reports liveness with its quorum shortfall", () => {
		const id = "slice-quorum-short";
		reachVerifyState(id);
		const recorded = recordOverrideDecision(
			id,
			{ ...OWNER_OVERRIDE, decisionId: "quorum-short", quorumRequired: 2 },
			undefined,
			{ at: AT },
		);
		expect(recorded.accepted).toBe(true);
		const status = phaseLoopStatus(recorded.state, undefined, AT);
		expect(status.signals.decisions).toHaveLength(1);
		expect(status.signals.decisions?.[0]).toMatchObject({
			decisionId: "quorum-short",
			live: true,
			quorumHave: 1,
			quorumRequired: 2,
			revoked: false,
		});
		expect(status.signals.decisions?.[0]?.refusals.join(" ")).toContain(
			"needs 2 approvals for quorum (1 recorded)",
		);
	});

	test("an expired decision reports as not live with its expiry refusal", () => {
		const id = "slice-expired";
		reachVerifyState(id);
		const recorded = recordOverrideDecision(
			id,
			{ ...OWNER_OVERRIDE, decisionId: "expiring", expiresAt: "2026-11-18T10:00:00.000Z" },
			undefined,
			{ at: AT },
		);
		expect(recorded.accepted).toBe(true);
		const status = phaseLoopStatus(recorded.state, undefined, LATER);
		expect(status.signals.decisions?.[0]).toMatchObject({
			decisionId: "expiring",
			live: false,
			revoked: false,
			expiresAt: "2026-11-18T10:00:00.000Z",
		});
		expect(status.signals.decisions?.[0]?.refusals.join(" ")).toContain("is expired");
	});

	test("a revoked decision reports as revoked and not live", () => {
		const id = "slice-revoked";
		reachVerifyState(id);
		expect(
			recordOverrideDecision(id, { ...OWNER_OVERRIDE, decisionId: "revoked-1" }, undefined, {
				at: AT,
			}).accepted,
		).toBe(true);
		const revoked = revokeDecision(
			id,
			"revoked-1",
			{ revokedBy: "alice", revokeReason: "mistake" },
			undefined,
			{ at: AT },
		);
		expect(revoked.accepted).toBe(true);
		const status = phaseLoopStatus(revoked.state, undefined, AT);
		expect(status.signals.decisions?.[0]).toMatchObject({
			decisionId: "revoked-1",
			live: false,
			revoked: true,
		});
		expect(status.signals.decisions?.[0]?.refusals.join(" ")).toContain("is revoked");
	});

	test("a legacy record without overrides reports no decisions and no closedBy", () => {
		const row: PhaseLoopState = {
			runtimeId: "slice-legacy",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		const status = phaseLoopStatus(row);
		expect(status.signals.decisions).toBeUndefined();
		expect("decisions" in status.signals).toBe(false);
		expect(status.closedBy).toBeUndefined();
		expect("closedBy" in status).toBe(false);
	});

	test("an accepted override close echoes closedBy in the status", () => {
		const id = "slice-closed-by";
		reachVerifyState(id);
		const decision: OverrideDecision = { ...OWNER_OVERRIDE, decisionId: "close-1" };
		expect(recordOverrideDecision(id, decision, undefined, { at: AT }).accepted).toBe(true);
		const open = phaseLoopStatus(
			recordOverrideDecision(id, { ...OWNER_OVERRIDE, decisionId: "close-2" }, undefined, {
				at: AT,
			}).state,
		).closedBy;
		expect(open).toBeUndefined();
		const closed = confirmShip(
			id,
			{ afterVerify: true, override: decision },
			CONNECTED,
			undefined,
			{
				at: AT,
			},
		);
		expect(closed.accepted).toBe(true);
		const status = phaseLoopStatus(closed.state, undefined, AT);
		expect(status.closedBy).toEqual({
			kind: "override",
			recordId: "close-1",
			recordedAt: AT,
		});
		expect(status.closedBy).toEqual(closed.state.closedBy);
		expect(status.signals.decisions?.find((item) => item.decisionId === "close-1")).toMatchObject({
			live: true,
			revoked: false,
			refusals: [],
		});
	});
});

describe("correlation id (program Phase 4)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	const CORR_A = "corr_m3k7qx9a1_2b8f";
	const CORR_B = "corr_z9y8x7w6v_5c4d";

	test("a legacy record without correlationId reports no correlationId in the status", () => {
		const row: PhaseLoopState = {
			runtimeId: "corr-legacy",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
		};
		const status = phaseLoopStatus(row);
		expect(status.correlationId).toBeUndefined();
		expect("correlationId" in status).toBe(false);
		expect("correlationId" in row).toBe(false);
	});

	test("the first accepted transition stamps the id; later ids never overwrite it", () => {
		const id = "corr-first-write";
		const first = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED, undefined, {
			correlationId: CORR_A,
		});
		expect(first.accepted).toBe(true);
		expect(first.state.correlationId).toBe(CORR_A);
		const second = attemptPhase(id, { phase: "Plan", ...READY }, CONNECTED, undefined, {
			correlationId: CORR_B,
		});
		expect(second.accepted).toBe(true);
		expect(second.state.correlationId).toBe(CORR_A);
		expect(phaseLoopStatus(second.state).correlationId).toBe(CORR_A);
	});

	test("a refused transition stamps nothing", () => {
		const id = "corr-refused";
		const refused = attemptPhase(id, { phase: "Plan", ...READY }, CONNECTED, undefined, {
			correlationId: CORR_A,
		});
		expect(refused.accepted).toBe(false);
		expect(refused.state.correlationId).toBeUndefined();
		const later = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED);
		expect(later.accepted).toBe(true);
		expect(later.state.correlationId).toBeUndefined();
		expect("correlationId" in phaseLoopStatus(later.state)).toBe(false);
	});

	test("a blank correlationId is ignored but the transition still accepts", () => {
		const id = "corr-blank";
		const outcome = attemptPhase(id, { phase: "Discuss", ...READY }, CONNECTED, undefined, {
			correlationId: "   ",
		});
		expect(outcome.accepted).toBe(true);
		expect(outcome.state.correlationId).toBeUndefined();
	});

	test("a stamped id persists through the store and reloads", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-corr-"));
		try {
			const store = fileStore(join(root, "state"));
			const outcome = attemptPhase(
				"corr-stored",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				store,
				{ at: AT, correlationId: CORR_A },
			);
			expect(outcome.accepted).toBe(true);
			const loaded = store.load("corr-stored");
			expect(loaded.status).toBe("found");
			if (loaded.status !== "found") throw new Error("expected a stored record");
			expect(loaded.record.correlationId).toBe(CORR_A);
			expect(phaseLoopStatus(loaded.record).correlationId).toBe(CORR_A);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("ambient graph context (mutation kills)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	function graphOutDir(graphId: string, digest: string): string {
		const dir = mkdtempSync(join(tmpdir(), "phase-loop-graph-"));
		writeFileSync(
			join(dir, "manifest.json"),
			JSON.stringify({ files: {}, graph: { digest, id: graphId } }),
		);
		return dir;
	}

	function manifestPointer(dir: string): Record<string, unknown> | undefined {
		const parsed = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
			pointer?: Record<string, unknown>;
		};
		return parsed.pointer;
	}

	test("an ambient context pins the graph id, digest pointer, and manifest", () => {
		const dir = graphOutDir("g-ambient", "d-ambient");
		try {
			setActiveGraphContext("rt-graph-ambient", {
				graphDigest: "d-ambient",
				graphId: "g-ambient",
				outDir: dir,
			});
			const outcome = attemptPhase(
				"rt-graph-ambient",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			expect(outcome.state.graphId).toBe("g-ambient");
			const last = outcome.state.transitions?.[outcome.state.transitions.length - 1];
			expect(last?.graphPtr).toEqual({
				at: AT,
				graphDigest: "d-ambient",
				graphId: "g-ambient",
				loopSeq: outcome.state.transitionSeq ?? 0,
			});
			expect(manifestPointer(dir)).toEqual({
				at: AT,
				graphDigest: "d-ambient",
				graphId: "g-ambient",
				loopSeq: outcome.state.transitionSeq ?? 0,
			});
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("clearing the ambient context leaves later transitions graph-less", () => {
		const dir = graphOutDir("g-cleared", "d-cleared");
		try {
			setActiveGraphContext("rt-graph-cleared", {
				graphDigest: "d-cleared",
				graphId: "g-cleared",
				outDir: dir,
			});
			setActiveGraphContext("rt-graph-cleared", undefined);
			const outcome = attemptPhase(
				"rt-graph-cleared",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			expect(outcome.state.graphId).toBeUndefined();
			expect(manifestPointer(dir)).toBeUndefined();
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("an ambient context for another runtime does not leak into this one", () => {
		const dir = graphOutDir("g-other", "d-other");
		try {
			setActiveGraphContext("rt-graph-owner", {
				graphDigest: "d-other",
				graphId: "g-other",
				outDir: dir,
			});
			const outcome = attemptPhase(
				"rt-graph-stranger",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(outcome.accepted).toBe(true);
			expect(outcome.state.graphId).toBeUndefined();
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("a blank graphId or blank outDir disables the ambient context", () => {
		const dir = graphOutDir("g-blank", "d-blank");
		try {
			setActiveGraphContext("rt-graph-blank-id", {
				graphDigest: "d-blank",
				graphId: "   ",
				outDir: dir,
			});
			const blankId = attemptPhase(
				"rt-graph-blank-id",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(blankId.state.graphId).toBeUndefined();
			setActiveGraphContext("rt-graph-blank-out", {
				graphDigest: "d-blank",
				graphId: "g-blank",
				outDir: "   ",
			});
			const blankOut = attemptPhase(
				"rt-graph-blank-out",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(blankOut.state.graphId).toBeUndefined();
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("a blank graphDigest disables the ambient context; an absent digest pins without one", () => {
		const dir = graphOutDir("g-digest", "d-digest");
		try {
			setActiveGraphContext("rt-graph-blank-digest", {
				graphDigest: "   ",
				graphId: "g-digest",
				outDir: dir,
			});
			const blank = attemptPhase(
				"rt-graph-blank-digest",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(blank.state.graphId).toBeUndefined();
			setActiveGraphContext("rt-graph-no-digest", { graphId: "g-digest", outDir: dir });
			const absent = attemptPhase(
				"rt-graph-no-digest",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{ at: AT },
			);
			expect(absent.state.graphId).toBe("g-digest");
			const last = absent.state.transitions?.[absent.state.transitions.length - 1];
			expect(last?.graphPtr?.graphId).toBe("g-digest");
			expect(last?.graphPtr?.graphDigest).toBeUndefined();
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("an explicit graph wins over the ambient context", () => {
		const dir = graphOutDir("g-ambient", "d-ambient");
		try {
			setActiveGraphContext("rt-graph-explicit", {
				graphDigest: "d-ambient",
				graphId: "g-ambient",
				outDir: dir,
			});
			const seen: Array<{ graphId: string; graphDigest?: string }> = [];
			const outcome = attemptPhase(
				"rt-graph-explicit",
				{ phase: "Discuss", ...READY },
				CONNECTED,
				undefined,
				{
					at: AT,
					graph: {
						commit: (pointer) => {
							seen.push(pointer);
							return true;
						},
						graphDigest: "d-explicit",
						graphId: "g-explicit",
					},
				},
			);
			expect(outcome.accepted).toBe(true);
			expect(outcome.state.graphId).toBe("g-explicit");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.graphId).toBe("g-explicit");
			expect(seen[0]?.graphDigest).toBe("d-explicit");
			expect(manifestPointer(dir)).toBeUndefined();
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});
});

describe("strict FSM gate wiring (Wave C)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	/** Drives a runtime to a completed (Ship-closed) loop without recording transitions. */
	function completed(runtimeId: string): void {
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		through(runtimeId, "Execute");
		through(runtimeId, "Verify");
		recordPassing(runtimeId);
		expect(confirmShip(runtimeId, passing(), CONNECTED).accepted).toBe(true);
	}

	test("acting on a terminal loop via attemptPhase is refused, recorded once, and changes no lifecycle", () => {
		completed("fsm-terminal-attempt");
		const refused = attemptPhase(
			"fsm-terminal-attempt",
			{ phase: "Discuss", ...READY },
			CONNECTED,
			undefined,
			{ at: AT, recordRefusals: true },
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["Discuss is not the next phase"]);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(refused.state.transitionStats).toEqual({ attempts: 1, accepted: 0, refused: 1 });
		expect(refused.state.transitions).toHaveLength(1);
		expect(refused.state.transitions?.[0]).toMatchObject({
			event: "attempt(Discuss)",
			accepted: false,
			from: "completed",
			to: "completed",
		});
	});

	test("acting on a terminal loop via confirmShip is refused, recorded once, and changes no lifecycle", () => {
		completed("fsm-terminal-ship");
		const refused = confirmShip("fsm-terminal-ship", passing(), CONNECTED, undefined, {
			at: AT,
			recordRefusals: true,
		});
		expect(refused.accepted).toBe(false);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(refused.state.shipStarts).toBe(1);
		expect(refused.state.transitionStats).toEqual({ attempts: 1, accepted: 0, refused: 1 });
		expect(refused.state.transitions).toHaveLength(1);
		expect(refused.state.transitions?.[0]).toMatchObject({
			event: "confirmShip",
			accepted: false,
			from: "completed",
			to: "completed",
		});
	});

	test("legal gated transitions keep their exact prior outcome", () => {
		const started = attemptPhase(
			"fsm-legal-attempt",
			{ phase: "Discuss", ...READY },
			CONNECTED,
			undefined,
			{ at: AT },
		);
		expect(started.accepted).toBe(true);
		expect(started.refusals).toEqual([]);
		expect(started.refusalCodes).toEqual([]);
		expect(started.state.phaseOrder).toEqual(["Discuss"]);
		expect(started.state.transitionStats).toEqual({ attempts: 1, accepted: 1, refused: 0 });
		expect(started.state.transitions?.[0]).toMatchObject({
			event: "attempt(Discuss)",
			accepted: true,
			from: "ready",
			to: "discussing",
		});

		through("fsm-legal-resolve", "Discuss");
		through("fsm-legal-resolve", "Plan");
		through("fsm-legal-resolve", "Execute");
		through("fsm-legal-resolve", "Verify");
		expect(open("fsm-legal-resolve", { id: "h1", owner: "alice" }).accepted).toBe(true);
		const resolved = resolve(
			"fsm-legal-resolve",
			"h1",
			{ state: "done", evidenceId: "e1", resolvedBy: "alice", resolvedAt: AT },
			undefined,
			{ at: AT },
		);
		expect(resolved.accepted).toBe(true);
		expect(resolved.refusals).toEqual([]);
		expect(resolved.refusalCodes).toEqual([]);
		expect(resolved.state.humanItems).toEqual([
			expect.objectContaining({ id: "h1", state: "done", evidenceId: "e1" }),
		]);
	});

	test("strict opt-in throws InvalidTransitionError on a terminal loop and changes nothing", () => {
		completed("fsm-strict-terminal");
		expect(() =>
			attemptPhase("fsm-strict-terminal", { phase: "Discuss", ...READY }, CONNECTED, undefined, {
				strict: true,
			}),
		).toThrow(InvalidTransitionError);
		expect(() =>
			confirmShip("fsm-strict-terminal", passing(), CONNECTED, undefined, { strict: true }),
		).toThrow(InvalidTransitionError);
		// Neither throw recorded or mutated anything: the first recorded attempt
		// afterwards is this probe, and the loop is still completed.
		const probe = attemptPhase(
			"fsm-strict-terminal",
			{ phase: "Discuss", ...READY },
			CONNECTED,
			undefined,
			{ at: AT, recordRefusals: true },
		);
		expect(deriveLifecycle(probe.state)).toBe("completed");
		expect(probe.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Ship"]);
		expect(probe.state.transitionStats).toEqual({ attempts: 1, accepted: 0, refused: 1 });

		// A legal strict attempt does not throw.
		const started = attemptPhase(
			"fsm-strict-legal",
			{ phase: "Discuss", ...READY },
			CONNECTED,
			undefined,
			{ at: AT, strict: true },
		);
		expect(started.accepted).toBe(true);
		expect(started.state.phaseOrder).toEqual(["Discuss"]);
	});

	test("open on a terminal loop is refused, recorded once, and changes no lifecycle; a legal open is unchanged", () => {
		completed("fsm-terminal-open");
		const refused = open(
			"fsm-terminal-open",
			{ id: "h-late", owner: "alice" },
			undefined,
			{},
			{ at: AT, recordRefusals: true },
		);
		expect(refused.accepted).toBe(false);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.humanItems.some((item) => item.id === "h-late")).toBe(false);
		expect(refused.state.transitionStats).toEqual({ attempts: 1, accepted: 0, refused: 1 });
		expect(refused.state.transitions).toHaveLength(1);
		expect(refused.state.transitions?.[0]).toMatchObject({
			event: "open(HTIL h-late)",
			accepted: false,
			from: "completed",
			to: "completed",
		});
		// Strict terminal open throws instead of returning the refusal.
		expect(() =>
			open(
				"fsm-terminal-open",
				{ id: "h-strict", owner: "alice" },
				undefined,
				{},
				{ strict: true },
			),
		).toThrow(InvalidTransitionError);

		// Legal opens keep their prior outcome: gated from Verify (VERIFYING)
		// and gated before Execute too (`blocker_raised` self-loops on
		// IDLE/PLANNING/READY, so pre-Execute opens pass the FSM gate).
		through("fsm-legal-open", "Discuss");
		through("fsm-legal-open", "Plan");
		through("fsm-legal-open", "Execute");
		through("fsm-legal-open", "Verify");
		const opened = open("fsm-legal-open", { id: "h1", owner: "alice" }, undefined, {}, { at: AT });
		expect(opened.accepted).toBe(true);
		expect(opened.refusals).toEqual([]);
		expect(opened.state.humanItems).toEqual([
			expect.objectContaining({ id: "h1", owner: "alice", state: "open" }),
		]);
		const early = open("fsm-early-open", { id: "h0", owner: "alice" }, undefined, {}, { at: AT });
		expect(early.accepted).toBe(true);
		expect(early.state.humanItems).toEqual([
			expect.objectContaining({ id: "h0", owner: "alice", state: "open" }),
		]);
	});

	test("escalate on a terminal loop is refused, recorded once, and changes no lifecycle; a legal escalate is unchanged", () => {
		// An entry resolved before Ship lets the loop complete; escalating it after Ship is terminal.
		through("fsm-terminal-escalate", "Discuss");
		through("fsm-terminal-escalate", "Plan");
		through("fsm-terminal-escalate", "Execute");
		through("fsm-terminal-escalate", "Verify");
		recordPassing("fsm-terminal-escalate");
		expect(open("fsm-terminal-escalate", { id: "h1", owner: "alice" }).accepted).toBe(true);
		expect(
			resolve("fsm-terminal-escalate", "h1", {
				state: "done",
				evidenceId: "e1",
				resolvedBy: "alice",
				resolvedAt: AT,
			}).accepted,
		).toBe(true);
		expect(confirmShip("fsm-terminal-escalate", passing(), CONNECTED).accepted).toBe(true);
		const refused = escalateHtilEntry("fsm-terminal-escalate", "h1", "bob", undefined, {
			at: AT,
			recordRefusals: true,
		});
		expect(refused.accepted).toBe(false);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.humanItems[0]).toMatchObject({ id: "h1", owner: "alice", state: "done" });
		expect(refused.state.transitionStats).toEqual({ attempts: 1, accepted: 0, refused: 1 });
		expect(refused.state.transitions).toHaveLength(1);
		expect(refused.state.transitions?.[0]).toMatchObject({
			event: "escalate(HTIL h1)",
			accepted: false,
			from: "completed",
			to: "completed",
		});
		expect(() =>
			escalateHtilEntry("fsm-terminal-escalate", "h1", "bob", undefined, { strict: true }),
		).toThrow(InvalidTransitionError);

		through("fsm-legal-escalate", "Discuss");
		through("fsm-legal-escalate", "Plan");
		through("fsm-legal-escalate", "Execute");
		through("fsm-legal-escalate", "Verify");
		expect(open("fsm-legal-escalate", { id: "h1", owner: "alice" }).accepted).toBe(true);
		const escalated = escalateHtilEntry("fsm-legal-escalate", "h1", "bob", undefined, { at: AT });
		expect(escalated.accepted).toBe(true);
		expect(escalated.refusals).toEqual([]);
		expect(escalated.state.humanItems[0]).toMatchObject({
			id: "h1",
			owner: "bob",
			escalatedTo: "bob",
			escalationCount: 1,
			state: "open",
		});
	});

	/** Drives a runtime to a completed loop closed on a recorded owner decision; the timestamped close records one accepted transition. */
	function closedWithDecision(runtimeId: string, decisionId: string): void {
		through(runtimeId, "Discuss");
		through(runtimeId, "Plan");
		through(runtimeId, "Execute");
		through(runtimeId, "Verify");
		const decision = { ...OWNER_OVERRIDE, decisionId };
		expect(recordOverrideDecision(runtimeId, decision).accepted).toBe(true);
		expect(
			confirmShip(runtimeId, { afterVerify: true, override: decision }, CONNECTED, undefined, {
				at: AT,
			}).accepted,
		).toBe(true);
	}

	test("approve on a terminal loop is refused, recorded once, and changes no lifecycle; a legal approve is unchanged", () => {
		closedWithDecision("fsm-terminal-approve", "d-term-approve");
		const refused = approveDecision("fsm-terminal-approve", "d-term-approve", "bob", undefined, {
			at: AT,
			recordRefusals: true,
		});
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"loop is completed; override d-term-approve approval is not recorded",
		]);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.overrides?.[0]?.approvals ?? []).toEqual([]);
		expect(refused.state.transitionStats).toEqual({ attempts: 2, accepted: 1, refused: 1 });
		expect(refused.state.transitions).toHaveLength(2);
		expect(refused.state.transitions?.at(-1)).toMatchObject({
			event: "approveOverride(d-term-approve)",
			accepted: false,
			from: "completed",
			to: "completed",
		});
		expect(() =>
			approveDecision("fsm-terminal-approve", "d-term-approve", "bob", undefined, {
				strict: true,
			}),
		).toThrow(InvalidTransitionError);

		// An unknown decision keeps its own refusal ungated, even on a terminal loop.
		const unknown = approveDecision("fsm-terminal-approve", "no-such-decision", "bob", undefined, {
			at: AT,
		});
		expect(unknown.refusals).toEqual(["override no-such-decision is not recorded"]);

		// A legal approve is unchanged: recorded at Verify with no open entry to probe.
		through("fsm-legal-approve", "Discuss");
		through("fsm-legal-approve", "Plan");
		through("fsm-legal-approve", "Execute");
		through("fsm-legal-approve", "Verify");
		expect(
			recordOverrideDecision(
				"fsm-legal-approve",
				{ ...OWNER_OVERRIDE, decisionId: "d-legal" },
				undefined,
				{
					at: AT,
				},
			).accepted,
		).toBe(true);
		const approved = approveDecision("fsm-legal-approve", "d-legal", "bob", undefined, { at: AT });
		expect(approved.accepted).toBe(true);
		expect(approved.refusals).toEqual([]);
		expect(approved.state.overrides?.[0]?.approvals).toEqual(["bob"]);
		expect(approved.state.transitions?.at(-1)).toMatchObject({
			event: "approveOverride(d-legal)",
			accepted: true,
		});
		expect(
			approveDecision("fsm-legal-approve", "d-legal", "carol", undefined, { strict: true })
				.accepted,
		).toBe(true);
	});

	test("revoke on a terminal loop is refused, recorded once, and changes no lifecycle; a legal revoke is unchanged", () => {
		const revocation = { revokedBy: "alice", revokeReason: "mistake" };
		closedWithDecision("fsm-terminal-revoke", "d-term-revoke");
		// Revoking the decision that closed the loop is refused by the lifecycle
		// guard: the close stands and the decision is unchanged.
		const refused = revokeDecision("fsm-terminal-revoke", "d-term-revoke", revocation, undefined, {
			at: AT,
			recordRefusals: true,
		});
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"loop is completed; override d-term-revoke revocation is not recorded",
		]);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.closedBy?.recordId).toBe("d-term-revoke");
		expect(refused.state.overrides?.[0]).toMatchObject({ decisionId: "d-term-revoke" });
		expect(refused.state.overrides?.[0]?.revokedAt).toBeUndefined();
		expect(refused.state.overrides?.[0]?.revokedBy).toBeUndefined();
		expect(refused.state.transitionStats).toEqual({ attempts: 2, accepted: 1, refused: 1 });
		expect(refused.state.transitions).toHaveLength(2);
		expect(refused.state.transitions?.at(-1)).toMatchObject({
			event: "revokeOverride(d-term-revoke)",
			accepted: false,
			from: "completed",
			to: "completed",
		});
		// Unknown decisions keep their own refusal ungated, and `strict` never
		// throws for an ungated revoke; a recorded decision on a terminal loop
		// is refused again by the lifecycle guard.
		const unknown = revokeDecision(
			"fsm-terminal-revoke",
			"no-such-decision",
			revocation,
			undefined,
			{
				at: AT,
			},
		);
		expect(unknown.refusals).toEqual(["override no-such-decision is not recorded"]);
		const againTerminal = revokeDecision(
			"fsm-terminal-revoke",
			"d-term-revoke",
			revocation,
			undefined,
			{ at: AT, strict: true },
		);
		expect(againTerminal.refusals).toEqual([
			"loop is completed; override d-term-revoke revocation is not recorded",
		]);

		// An already-revoked decision keeps its own refusal ungated.
		through("fsm-revoked-again", "Discuss");
		through("fsm-revoked-again", "Plan");
		through("fsm-revoked-again", "Execute");
		through("fsm-revoked-again", "Verify");
		expect(
			recordOverrideDecision(
				"fsm-revoked-again",
				{ ...OWNER_OVERRIDE, decisionId: "d-revoke-again" },
				undefined,
				{ at: AT },
			).accepted,
		).toBe(true);
		expect(
			revokeDecision("fsm-revoked-again", "d-revoke-again", revocation, undefined, { at: AT })
				.accepted,
		).toBe(true);
		const again = revokeDecision("fsm-revoked-again", "d-revoke-again", revocation, undefined, {
			at: AT,
		});
		expect(again.refusals).toEqual(["override d-revoke-again is already revoked"]);

		// A legal revoke is unchanged.
		through("fsm-legal-revoke", "Discuss");
		through("fsm-legal-revoke", "Plan");
		through("fsm-legal-revoke", "Execute");
		through("fsm-legal-revoke", "Verify");
		expect(
			recordOverrideDecision(
				"fsm-legal-revoke",
				{ ...OWNER_OVERRIDE, decisionId: "d-legal-revoke" },
				undefined,
				{ at: AT },
			).accepted,
		).toBe(true);
		const revoked = revokeDecision("fsm-legal-revoke", "d-legal-revoke", revocation, undefined, {
			at: AT,
		});
		expect(revoked.accepted).toBe(true);
		expect(revoked.state.overrides?.[0]).toMatchObject({
			decisionId: "d-legal-revoke",
			revokedBy: "alice",
			revokeReason: "mistake",
		});
		expect(revoked.state.transitions?.at(-1)).toMatchObject({
			event: "revokeOverride(d-legal-revoke)",
			accepted: true,
		});
	});

	test("recordAudit is gated on terminal (closed-loop refusal first, strict throws) and legal at Execute/Verify; pre-Execute audits stay ungated", () => {
		completed("fsm-audit-terminal");
		// Non-strict keeps its own closed-loop refusal first (gate converts
		// only would-be acceptances, and `apply` already refuses here).
		const refused = recordAudit("fsm-audit-terminal", { ...PASSING_AUDIT, id: "audit-late" });
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["loop is closed by Ship; audit audit-late is not recorded"]);
		expect(deriveLifecycle(refused.state)).toBe("completed");
		expect(refused.state.audits?.some((audit) => audit.id === "audit-late")).toBe(false);
		// Strict turns the terminal `audit_recorded` gate into a throw; it
		// records nothing and mutates nothing.
		expect(() =>
			recordAudit("fsm-audit-terminal", { ...PASSING_AUDIT, id: "audit-late-strict" }, undefined, {
				strict: true,
			}),
		).toThrow(InvalidTransitionError);
		const after = recordAudit("fsm-audit-terminal", {
			...PASSING_AUDIT,
			id: "audit-after-strict",
		});
		expect(deriveLifecycle(after.state)).toBe("completed");
		expect(after.state.audits?.some((audit) => audit.id === "audit-late-strict")).toBe(false);
		expect(after.state.audits?.some((audit) => audit.id === "audit-after-strict")).toBe(false);

		// Legal at Verify: gated `audit_recorded` self-loop, outcome unchanged.
		through("fsm-audit-legal", "Discuss");
		through("fsm-audit-legal", "Plan");
		through("fsm-audit-legal", "Execute");
		through("fsm-audit-legal", "Verify");
		const legal = recordAudit("fsm-audit-legal", PASSING_AUDIT, undefined, { at: AT });
		expect(legal.accepted).toBe(true);
		expect(legal.refusals).toEqual([]);
		expect(legal.state.transitions?.at(-1)).toMatchObject({
			event: "recordAudit(audit-1)",
			accepted: true,
		});
		expect(
			recordAudit("fsm-audit-legal", { ...PASSING_AUDIT, id: "audit-2" }, undefined, {
				strict: true,
			}).accepted,
		).toBe(true);

		// Legal at Execute too (the other `audit_recorded` source state).
		through("fsm-audit-execute", "Discuss");
		through("fsm-audit-execute", "Plan");
		through("fsm-audit-execute", "Execute");
		expect(
			recordAudit("fsm-audit-execute", { ...PASSING_AUDIT, id: "audit-exec" }, undefined, {
				at: AT,
				strict: true,
			}).accepted,
		).toBe(true);

		// Pre-Execute audits have no legal `audit_recorded` source state and
		// stay ungated (even strict does not throw).
		expect(
			recordAudit("fsm-audit-early", { ...PASSING_AUDIT, id: "audit-early" }, undefined, {
				at: AT,
				strict: true,
			}).accepted,
		).toBe(true);
	});

	test("status fsm summary reports counts and recent refusals, and is empty-safe for a legacy record", () => {
		completed("fsm-status");
		const refused = open(
			"fsm-status",
			{ id: "h-late", owner: "alice" },
			undefined,
			{},
			{ at: AT, recordRefusals: true },
		);
		const status = phaseLoopStatus(refused.state);
		expect(status.fsm?.attempts).toBe(status.transitionMetrics.attempts);
		expect(status.fsm).toMatchObject({ attempts: 1, accepted: 0, refused: 1 });
		expect(status.fsm?.recentRefusals).toHaveLength(1);
		expect(status.fsm?.recentRefusals[0]).toMatchObject({
			at: AT,
			event: "open(HTIL h-late)",
			refusals: refused.refusals,
		});
		expect(Array.isArray(status.fsm?.recentRefusals[0]?.refusalCodes)).toBe(true);

		const legacy: PhaseLoopState = {
			runtimeId: "fsm-status-legacy",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [{ id: "old", owner: "alice", state: "open" }],
		};
		const legacyStatus = phaseLoopStatus(legacy);
		expect(legacyStatus.fsm).toEqual({ attempts: 0, accepted: 0, refused: 0, recentRefusals: [] });
		// Existing fields are unchanged in shape.
		expect(legacyStatus.transitionMetrics).toEqual({ attempts: 0, accepted: 0, refused: 0 });
		expect(legacyStatus.recentTransitions).toEqual([]);
	});

	test("open on pre-Execute progression states passes the blocker_raised gate, including strict", () => {
		const idle = open(
			"fsm-open-idle",
			{ id: "h-idle", owner: "alice" },
			undefined,
			{},
			{ at: AT, strict: true },
		);
		expect(idle.accepted).toBe(true);
		expect(idle.state.phaseOrder).toEqual([]);
		through("fsm-open-planning", "Discuss");
		const planning = open(
			"fsm-open-planning",
			{ id: "h-planning", owner: "alice" },
			undefined,
			{},
			{ at: AT, strict: true },
		);
		expect(planning.accepted).toBe(true);
		expect(planning.state.phaseOrder).toEqual(["Discuss"]);
		through("fsm-open-ready", "Discuss");
		through("fsm-open-ready", "Plan");
		const ready = open(
			"fsm-open-ready",
			{ id: "h-ready", owner: "alice" },
			undefined,
			{},
			{ at: AT, strict: true },
		);
		expect(ready.accepted).toBe(true);
		expect(ready.state.phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("restorePhaseLoop with a digest lookup reports blocked on a stale pointer, derived on a fresh one, and unchanged without a lookup", () => {
		const record: PhaseLoopRecord = {
			runtimeId: "claude",
			phaseOrder: ["Discuss"],
			executeStarts: 0,
			shipStarts: 0,
			operatorConfirmations: 0,
			humanItems: [],
			transitions: [
				{
					at: AT,
					from: "ready",
					event: "attempt(Discuss)",
					to: "discussing",
					accepted: true,
					refusals: [],
					graphPtr: { graphId: "g1", loopSeq: 1, at: AT, graphDigest: "abc123" },
				},
			],
		};
		const store: PhaseLoopStore = {
			load: () => ({ status: "found", record }),
			save: () => {
				// reason: fixture is load-only; restore never saves
			},
		};
		const stale = restorePhaseLoop(store, "claude", () => "def456");
		expect(stale.restored).toBe(true);
		expect(stale.lifecycle).toBe("blocked");
		const fresh = restorePhaseLoop(store, "claude", () => "abc123");
		expect(fresh.lifecycle).toBe("discussing");
		const noLookup = restorePhaseLoop(store, "claude");
		expect(noLookup.lifecycle).toBe("discussing");
		expect(noLookup.state).toEqual(fresh.state);
		expect(deriveLifecycle(noLookup.state, noLookup.checkpoint)).toBe("discussing");
	});
});

describe("phase-state matrix (E5)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("matrix covers every lifecycle and its events match nextEvents on every cell", () => {
		expect(Object.keys(PHASE_STATE_MATRIX).sort()).toEqual([...PHASE_LIFECYCLES].sort());
		const allEvents = new Set<string>();
		for (const lifecycle of PHASE_LIFECYCLES) {
			const events = phaseStateTransitions(lifecycle).map((entry) => entry.event);
			expect(events, lifecycle).toEqual([...nextEvents(lifecycle)]);
			for (const event of events) allEvents.add(event);
			// Every lifecycle x event cell: legal iff the matrix lists it.
			for (const event of allEvents) {
				expect(isLegalPhaseTransition(lifecycle, event)).toBe(events.includes(event));
			}
			// Every transition is recorded: state never moves without recording.
			for (const entry of phaseStateTransitions(lifecycle)) {
				expect(entry.recorded).toBe(true);
				expect(entry.to.length).toBeGreaterThan(0);
			}
		}
		// Re-check the full grid now that the event universe is complete.
		for (const lifecycle of PHASE_LIFECYCLES) {
			for (const event of allEvents) {
				expect(isLegalPhaseTransition(lifecycle, event)).toBe(
					phaseStateTransitions(lifecycle).some((entry) => entry.event === event),
				);
			}
		}
	});

	test("terminals accept none; completed is the audited equivalent whose only move is cleanup", () => {
		expect(phaseStateTransitions("failed")).toEqual([]);
		expect(phaseStateTransitions("cleaned-up")).toEqual([]);
		expect(nextPhaseStates("failed")).toEqual([]);
		expect(nextPhaseStates("cleaned-up")).toEqual([]);
		expect(phaseStateTransitions("completed")).toEqual([
			{ event: "cleanup", to: ["cleaned-up"], recorded: true },
		]);
		expect(nextPhaseStates("completed")).toEqual(["cleaned-up"]);
		expect(replayPhaseLifecycle("completed", [{ event: "cleanup", recorded: true }])).toBe(
			"cleaned-up",
		);
		expect(() =>
			replayPhaseLifecycle("cleaned-up", [{ event: "cleanup", recorded: true }]),
		).toThrow(FsmError);
		expect(() => replayPhaseLifecycle("failed", [{ event: "restore", recorded: true }])).toThrow(
			FsmError,
		);
	});

	test("re-entry is legal only from blocked-on-HITL (awaiting-decision) and needs an answer id", () => {
		for (const lifecycle of PHASE_LIFECYCLES) {
			const reEntry = phaseStateTransitions(lifecycle).filter(
				(entry) => entry.requiresAnswerId === true,
			);
			if (lifecycle === "awaiting-decision") {
				expect(reEntry.map((entry) => entry.event)).toEqual(["resolve(HTIL)"]);
			} else {
				expect(reEntry, lifecycle).toEqual([]);
			}
			expect(isLegalPhaseTransition(lifecycle, "resolve(HTIL)")).toBe(
				lifecycle === "awaiting-decision",
			);
		}
		// Without an answer id the re-entry is refused as a rejection.
		let thrown: unknown;
		try {
			replayPhaseLifecycle("awaiting-decision", [{ event: "resolve(HTIL)", recorded: true }]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(FsmError);
		expect((thrown as FsmError).kind).toBe("rejection");
		expect((thrown as FsmError).state).toBe("awaiting-decision");
		// With an answer id it re-enters the underlying progression state.
		expect(
			replayPhaseLifecycle("awaiting-decision", [
				{ event: "resolve(HTIL)", answerId: "evidence-1", to: "verifying", recorded: true },
			]),
		).toBe("verifying");
	});

	test("legal replay walks the recorded sequence; state never moves without recording", () => {
		const final = replayPhaseLifecycle("ready", [
			{ event: "attempt(Discuss)", recorded: true },
			{ event: "attempt(Plan)", recorded: true },
			{ event: "attempt(Execute)", recorded: true },
			{ event: "attempt(Verify)", recorded: true },
			{ event: "recordAudit", recorded: true },
			{ event: "confirmShip", recorded: true },
			{ event: "cleanup", recorded: true },
		]);
		expect(final).toBe("cleaned-up");
		// An unrecorded step does not move state, even for a legal event.
		expect(replayPhaseLifecycle("ready", [{ event: "attempt(Discuss)", recorded: false }])).toBe(
			"ready",
		);
		// Illegal cells and illegal destinations are rejections.
		expect(() => replayPhaseLifecycle("ready", [{ event: "confirmShip", recorded: true }])).toThrow(
			FsmError,
		);
		expect(() =>
			replayPhaseLifecycle("ready", [
				{ event: "attempt(Discuss)", to: "verifying", recorded: true },
			]),
		).toThrow(FsmError);
		// Unknown initial state is corrupt, never a rejection.
		expect(() => replayPhaseLifecycle("NOPE" as never, [])).toThrow(PhaseLoopCorruptError);
	});

	test("afterShip refusal is preserved: non-afterShip open on a Ship-closed loop is refused, afterShip stays accepted", () => {
		through("matrix-aftershp", "Discuss");
		through("matrix-aftershp", "Plan");
		through("matrix-aftershp", "Execute");
		through("matrix-aftershp", "Verify");
		recordPassing("matrix-aftershp");
		expect(confirmShip("matrix-aftershp", passing(), CONNECTED).accepted).toBe(true);
		const refused = open("matrix-aftershp", { id: "h-late", owner: "alice" });
		expect(refused.accepted).toBe(false);
		expect(refused.state.humanItems.some((item) => item.id === "h-late")).toBe(false);
		const reconcile = open("matrix-aftershp", { id: "h-reconcile", owner: "alice" }, undefined, {
			afterShip: true,
		});
		expect(reconcile.accepted).toBe(true);
		expect(reconcile.state.humanItems.some((item) => item.id === "h-reconcile")).toBe(true);
	});
});

describe("workbook-aware FSM + delta rework (E4)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");
	const digest = (ch: string) => ch.repeat(64);

	function makeSevenStepWorkbook(): Workbook {
		const input: CompileWorkbookInput = {
			playbook: { name: "feature", version: "1", digest: PLAYBOOK_DIGEST },
			node: { graphId: "graph-1", nodeId: "node-1", phase: "execute" },
			steps: ["1", "2", "3", "4", "5", "6", "7"].map((n) => ({
				id: `step-${n}`,
				instructionRef: `playbook:feature#step-${n}`,
				requiredTools: [],
				requiredSkills: [],
				// step-2 is the manual gate; the rest check by command.
				check:
					n === "2"
						? ({ kind: "manual" } as const)
						: ({ kind: "command", command: "bun test" } as const),
				evidenceSlot: { artifact: `evidence-${n}`, digestField: "sha256" },
				exitCriteria: "step done",
			})),
			context: {
				graphPosition: { phase: "execute", nodeId: "node-1" },
				dependencies: [],
				acceptanceCriteria: ["bun test passes"],
			},
		};
		return compileWorkbook(input);
	}

	function ingest(
		workbook: Workbook,
		store: InMemoryStepStateStore,
		stepId: string,
		transition: "started" | "check-passed" | "check-failed" | "evidence-attached",
		at: string,
		evidenceDigest?: string,
	) {
		const result = ingestStepEvent(
			{
				workbookDigest: workbook.digest,
				stepId,
				transition,
				at,
				...(evidenceDigest === undefined ? {} : { evidenceDigest }),
			},
			store,
			workbook,
		);
		if (!result.ok) throw new Error(`ingest refused: ${result.error.message}`);
	}

	/** Completes steps 1-5, fails step 6, leaves step 7 pending (2 of 7 open). */
	function seedFiveOfSeven(workbook: Workbook, store: InMemoryStepStateStore): void {
		for (const n of ["1", "2", "3", "4", "5"]) {
			ingest(workbook, store, `step-${n}`, "started", AT);
			ingest(workbook, store, `step-${n}`, "check-passed", AT);
			ingest(workbook, store, `step-${n}`, "evidence-attached", AT, digest(n));
		}
		ingest(workbook, store, "step-6", "started", AT);
		ingest(workbook, store, "step-6", "check-failed", AT);
	}

	test("2-of-7 delta: loop-back reopens exactly the failed steps and carries the rest by digest", () => {
		const workbook = makeSevenStepWorkbook();
		const steps = new InMemoryStepStateStore();
		seedFiveOfSeven(workbook, steps);
		const carriedBefore = steps.get(workbook.digest, "step-1");

		// Reach Verify without a guard, then loop back with the guarded delta.
		through("e4-loop", "Discuss");
		through("e4-loop", "Plan");
		through("e4-loop", "Execute");
		expect(through("e4-loop", "Verify").phaseOrder).toEqual([
			"Discuss",
			"Plan",
			"Execute",
			"Verify",
		]);
		const looped = attemptPhase(
			"e4-loop",
			{ phase: "Execute", ...READY, verificationCommand: "bun test" },
			CONNECTED,
			undefined,
			{ workbookGuard: { workbook, stepStateStore: steps } },
		);
		expect(looped.accepted).toBe(true);
		expect(looped.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify", "Execute"]);
		expect(looped.state.executeStarts).toBe(2);
		const delta = looped.state.attemptHistory?.at(-1);
		expect(delta?.failedStepIds).toEqual(["step-6", "step-7"]);
		expect(delta?.carriedStepIds).toEqual(["step-1", "step-2", "step-3", "step-4", "step-5"]);
		expect(delta?.carriedEvidenceByStepId["step-1"]).toBe(digest("1"));
		// Pure plan agrees with the recorded delta (a reset failed step now
		// reads pending, which is still in the re-open set).
		expect(planAttemptDelta(workbook, steps)).toMatchObject({
			failedStepIds: ["step-6", "step-7"],
			carriedStepIds: ["step-1", "step-2", "step-3", "step-4", "step-5"],
		});
		// Carried evidence stands: the carried step record is untouched ...
		expect(steps.get(workbook.digest, "step-1")).toEqual(carriedBefore);
		// ... and it is not re-executed: a second started is a duplicate.
		const again = ingestStepEvent(
			{ workbookDigest: workbook.digest, stepId: "step-1", transition: "started", at: AT },
			steps,
			workbook,
		);
		expect(again.ok).toBe(false);
		// The failed step is re-opened: it reads pending and can start again.
		expect(steps.get(workbook.digest, "step-6")).toMatchObject({
			status: "pending",
			transitions: [],
			complete: false,
		});
		ingest(workbook, steps, "step-6", "started", AT);
		expect(steps.get(workbook.digest, "step-6")?.status).toBe("started");
		// The re-Verify completes the cycle.
		const reverify = attemptPhase(
			"e4-loop",
			{ phase: "Verify", ...READY, testRunId: "run-2" },
			CONNECTED,
		);
		expect(reverify.accepted).toBe(true);
		expect(reverify.state.phaseOrder).toEqual([
			"Discuss",
			"Plan",
			"Execute",
			"Verify",
			"Execute",
			"Verify",
		]);
	});

	test("guard: an incomplete workbook refuses Execute -> Verify byte-identical", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-e4-guard-"));
		try {
			const store = fileStore(join(root, "state"));
			const workbook = makeSevenStepWorkbook();
			const steps = new InMemoryStepStateStore();
			ingest(workbook, steps, "step-1", "started", AT);
			ingest(workbook, steps, "step-1", "check-passed", AT);
			ingest(workbook, steps, "step-1", "evidence-attached", AT, digest("1"));
			const recordFile = () => {
				const names = readdirSync(join(root, "state")).filter((name) => name.endsWith(".json"));
				if (names.length !== 1) throw new Error("expected one record file");
				return join(root, "state", nth(names, 0));
			};
			attemptPhase("e4-guard", { phase: "Discuss", ...READY }, CONNECTED, store);
			attemptPhase("e4-guard", { phase: "Plan", ...READY }, CONNECTED, store);
			attemptPhase(
				"e4-guard",
				{ phase: "Execute", ...READY, verificationCommand: "bun test" },
				CONNECTED,
				store,
			);
			const before = readFileSync(recordFile());
			const refused = attemptPhase(
				"e4-guard",
				{ phase: "Verify", ...READY, testRunId: "run-1" },
				CONNECTED,
				store,
				{ workbookGuard: { workbook, stepStateStore: steps } },
			);
			expect(refused.accepted).toBe(false);
			expect(refused.refusals.join(" ")).toContain("workbook");
			expect(readFileSync(recordFile())).toEqual(before);
			// A complete workbook admits the same attempt.
			for (const n of ["2", "3", "4", "5", "6", "7"]) {
				ingest(workbook, steps, `step-${n}`, "started", AT);
				ingest(workbook, steps, `step-${n}`, "check-passed", AT);
				ingest(workbook, steps, `step-${n}`, "evidence-attached", AT, digest(n));
			}
			const admitted = attemptPhase(
				"e4-guard",
				{ phase: "Verify", ...READY, testRunId: "run-1" },
				CONNECTED,
				store,
				{ workbookGuard: { workbook, stepStateStore: steps } },
			);
			expect(admitted.accepted).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("guard: an incomplete workbook refuses Verify -> Ship byte-identical", () => {
		const root = mkdtempSync(join(tmpdir(), "phase-loop-e4-ship-"));
		try {
			const store = fileStore(join(root, "state"));
			const workbook = makeSevenStepWorkbook();
			const steps = new InMemoryStepStateStore();
			seedFiveOfSeven(workbook, steps);
			const recordFile = () => {
				const names = readdirSync(join(root, "state")).filter((name) => name.endsWith(".json"));
				if (names.length !== 1) throw new Error("expected one record file");
				return join(root, "state", nth(names, 0));
			};
			attemptPhase("e4-ship", { phase: "Discuss", ...READY }, CONNECTED, store);
			attemptPhase("e4-ship", { phase: "Plan", ...READY }, CONNECTED, store);
			attemptPhase(
				"e4-ship",
				{ phase: "Execute", ...READY, verificationCommand: "bun test" },
				CONNECTED,
				store,
			);
			attemptPhase("e4-ship", { phase: "Verify", ...READY, testRunId: "run-1" }, CONNECTED, store);
			recordPassing("e4-ship", store);
			const before = readFileSync(recordFile());
			const refused = confirmShip("e4-ship", passing(), CONNECTED, store, {
				workbookGuard: { workbook, stepStateStore: steps },
			});
			expect(refused.accepted).toBe(false);
			expect(refused.refusals.join(" ")).toContain("workbook");
			expect(readFileSync(recordFile())).toEqual(before);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("HTIL: a manual-gate step raises its entry with step context; the answer lands on it", () => {
		const workbook = makeSevenStepWorkbook();
		const opened = open("e4-manual", { id: "manual-step-2", owner: "alice" }, undefined, {
			workbookStep: { workbook, stepId: "step-2" },
		});
		expect(opened.accepted).toBe(true);
		const entry = opened.state.humanItems.find((item) => item.id === "manual-step-2");
		expect(entry?.stepContext).toEqual({
			workbookDigest: workbook.digest,
			workbookId: workbook.id,
			stepId: "step-2",
			artifact: "evidence-2",
			digestField: "sha256",
		});
		const resolved = resolve("e4-manual", "manual-step-2", {
			state: "done",
			evidenceId: digest("2"),
			resolvedBy: "alice",
			resolvedAt: AT,
		});
		expect(resolved.accepted).toBe(true);
		const done = resolved.state.humanItems.find((item) => item.id === "manual-step-2");
		expect(done?.evidenceId).toBe(digest("2"));
		expect(done?.stepContext?.stepId).toBe("step-2");
		// A command-check step does not raise a manual-gate entry.
		const refused = open("e4-manual", { id: "manual-step-1", owner: "alice" }, undefined, {
			workbookStep: { workbook, stepId: "step-1" },
		});
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.join(" ")).toContain("not a manual check");
	});

	test("visited-sequence walk admits the loop-back and rejects illegal orders", () => {
		expect(
			isVisitedPhaseSequence(["Discuss", "Plan", "Execute", "Verify", "Execute", "Verify"]),
		).toBe(true);
		expect(isVisitedPhaseSequence(["Discuss", "Plan", "Execute", "Verify", "Ship"])).toBe(true);
		expect(isVisitedPhaseSequence(["Ship", "Discuss"])).toBe(false);
		expect(isVisitedPhaseSequence(["Discuss", "Plan", "Verify"])).toBe(false);
	});
});

describe("precondition registry and schema v3 (E5)", () => {
	let root: string;
	let dir: string;

	beforeEach(() => {
		resetPhaseLoopStateForTests();
		root = mkdtempSync(join(tmpdir(), "phase-loop-e5-"));
		dir = join(root, "state");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function recordBytes(): string {
		const found = readdirSync(dir).find((name) => name.endsWith(".json"));
		if (found === undefined) throw new Error("no record file");
		return readFileSync(join(dir, found), "utf8");
	}

	function storedRuntime(runtimeId: string): PhaseLoopRecord | undefined {
		const outcome = fileStore(dir).load(runtimeId);
		return outcome.status === "found" ? outcome.record : undefined;
	}

	const E5_PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");
	/** A fake sha256 hex digest for evidence attachments (64 hex chars). */
	const e5Digest = (ch: string) => ch.repeat(64);

	/** Deterministic PRNG so the illegal-sequence property test is reproducible. */
	function mulberry32(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	test("a fresh accepted attempt persists as v3 with plan-gate outcomes only", () => {
		const store = fileStore(dir);
		const accepted = attemptPhase("e5", { phase: "Discuss", ...READY }, CONNECTED, store, {
			at: AT,
		});
		expect(accepted.accepted).toBe(true);
		expect(accepted.state.schemaVersion).toBe(FSM_SCHEMA_VERSION);
		expect(FSM_SCHEMA_VERSION).toBe(3);
		expect(accepted.state.preconditionOutcomes).toEqual({
			"plan-gate": { ok: true },
		});
		expect(accepted.state.workbookRef).toBeUndefined();
		expect(isV3(storedRuntime("e5") as PhaseLoopRecord)).toBe(true);
		expect(storedRuntime("e5")?.preconditionOutcomes).toEqual(accepted.state.preconditionOutcomes);
	});

	// Property: no illegal sequence, in any order, mutates persisted state.
	// Unrecorded refusals (no timestamp) commit nothing, so the record's bytes
	// must stay exactly as they were.
	test("illegal sequences never mutate persisted state (byte-compare)", () => {
		const store = fileStore(dir);
		attemptPhase("e5", { phase: "Discuss", ...READY }, CONNECTED, store, { at: AT });
		const before = recordBytes();
		const next = mulberry32(0xe5);
		const phases: readonly PhaseName[] = ["Discuss", "Execute", "Verify", "Ship"];
		for (let i = 0; i < 30; i++) {
			const phase = phases[Math.floor(next() * phases.length)];
			if (phase === undefined) throw new Error("no phase at index");
			// Every one of these is illegal here: out of order, or Ship via attempt.
			expect(
				attemptPhase("e5", { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store).accepted,
			).toBe(false);
			// A close with no record, a duplicate/blank HTIL entry, and a
			// disconnected attempt are likewise refused without a timestamp.
			expect(confirmShip("e5", { afterVerify: true }, CONNECTED, store).accepted).toBe(false);
			expect(open("e5", { id: "h1", owner: "alice" }, store).accepted).toBe(i === 0);
			expect(open("e5", { id: "h1", owner: "bob" }, store).accepted).toBe(false);
			expect(open("e5", { id: "h2", owner: " " }, store).accepted).toBe(false);
			expect(attemptPhase("e5", { phase: "Plan", ...READY }, DISCONNECTED, store).accepted).toBe(
				false,
			);
		}
		// The only committed change is the single accepted `open` of h1.
		const after = storedRuntime("e5");
		expect(after?.phaseOrder).toEqual(["Discuss"]);
		expect(after?.executeStarts).toBe(0);
		expect(after?.shipStarts).toBe(0);
		expect(after?.humanItems.map((item) => item.id)).toEqual(["h1"]);
		// One recorded refusal DOES persist (plan-gate outcome + ring); after
		// it, unrecorded refusals must leave the record's bytes exactly as
		// they were. resetPhaseLoopStateForTests is module state only.
		const recordedRefusal = attemptPhase(
			"e5",
			{ phase: "Verify", ...READY, ...evidenceFor("Verify") },
			CONNECTED,
			store,
			{ at: AT, recordRefusals: true },
		);
		expect(recordedRefusal.accepted).toBe(false);
		expect(storedRuntime("e5")?.preconditionOutcomes?.["plan-gate"]).toEqual({
			ok: false,
			reason: "Verify is not the next phase",
		});
		const stable = recordBytes();
		expect(stable).not.toBe(before);
		for (let i = 0; i < 10; i++) {
			expect(
				attemptPhase(
					"e5",
					{ phase: "Verify", ...READY, ...evidenceFor("Verify") },
					CONNECTED,
					store,
				).accepted,
			).toBe(false);
			expect(recordBytes()).toBe(stable);
		}
	});

	test("a recorded refusal keeps phase progress and persists the failing outcomes", () => {
		const store = fileStore(dir);
		attemptPhase("e5", { phase: "Discuss", ...READY }, CONNECTED, store, { at: AT });
		const refused = attemptPhase(
			"e5",
			{ phase: "Execute", ...READY, ...evidenceFor("Execute") },
			CONNECTED,
			store,
			{ at: AT, recordRefusals: true },
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["Execute is not the next phase"]);
		const stored = storedRuntime("e5");
		expect(stored?.phaseOrder).toEqual(["Discuss"]);
		expect(stored?.preconditionOutcomes?.["plan-gate"]).toEqual({
			ok: false,
			reason: "Execute is not the next phase",
		});
		expect(stored?.transitionStats).toEqual({ attempts: 2, accepted: 1, refused: 1 });
	});

	test("a refused override close persists the quorum failure it names", () => {
		const store = fileStore(dir);
		for (const phase of ["Discuss", "Plan", "Execute", "Verify"] as const) {
			attemptPhase("e5", { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store, { at: AT });
		}
		const refused = confirmShip(
			"e5",
			{ afterVerify: true, override: { ...OWNER_OVERRIDE, quorumRequired: 2 } },
			CONNECTED,
			store,
			{ at: AT, recordRefusals: true },
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual([
			"no passing audit or override",
			"override decision-1 needs 2 approvals for quorum (1 recorded)",
		]);
		const stored = storedRuntime("e5");
		expect(stored?.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
		expect(stored?.preconditionOutcomes?.["ship-confirmation"]).toEqual({
			ok: false,
			reason: "no passing audit or override",
		});
		expect(stored?.preconditionOutcomes?.quorum).toEqual({
			ok: false,
			reason: "override decision-1 needs 2 approvals for quorum (1 recorded)",
		});
	});

	function makeCompleteWorkbook(): { workbook: Workbook; steps: InMemoryStepStateStore } {
		const input: CompileWorkbookInput = {
			playbook: { name: "feature", version: "1", digest: E5_PLAYBOOK_DIGEST },
			node: { graphId: "graph-1", nodeId: "node-1", phase: "execute" },
			steps: ["1"].map((n) => ({
				id: `step-${n}`,
				instructionRef: `playbook:feature#step-${n}`,
				requiredTools: [],
				requiredSkills: [],
				check: { kind: "command", command: "bun test" } as const,
				evidenceSlot: { artifact: `evidence-${n}`, digestField: "sha256" },
				exitCriteria: "step done",
			})),
			context: {
				graphPosition: { phase: "execute", nodeId: "node-1" },
				dependencies: [],
				acceptanceCriteria: ["bun test passes"],
			},
		};
		const workbook = compileWorkbook(input);
		const steps = new InMemoryStepStateStore();
		for (const transition of ["started", "check-passed"] as const) {
			const result = ingestStepEvent(
				{ workbookDigest: workbook.digest, stepId: "step-1", transition, at: AT },
				steps,
				workbook,
			);
			if (!result.ok) throw new Error("ingest refused");
		}
		const attached = ingestStepEvent(
			{
				workbookDigest: workbook.digest,
				stepId: "step-1",
				transition: "evidence-attached",
				at: AT,
				evidenceDigest: e5Digest("1"),
			},
			steps,
			workbook,
		);
		if (!attached.ok) throw new Error("ingest refused");
		return { workbook, steps };
	}

	test("a guard-bound accepted transition persists workbookRef and workbook outcomes", () => {
		const { workbook, steps } = makeCompleteWorkbook();
		const store = fileStore(dir);
		for (const phase of ["Discuss", "Plan", "Execute"] as const) {
			attemptPhase("e5", { phase, ...READY, ...evidenceFor(phase) }, CONNECTED, store, { at: AT });
		}
		const verified = attemptPhase(
			"e5",
			{ phase: "Verify", ...READY, ...evidenceFor("Verify") },
			CONNECTED,
			store,
			{ at: AT, workbookGuard: { workbook, stepStateStore: steps } },
		);
		expect(verified.accepted).toBe(true);
		expect(verified.state.workbookRef).toBe(workbook.digest);
		expect(verified.state.preconditionOutcomes).toEqual({
			"plan-gate": { ok: true },
			"workbook-complete": { ok: true },
		});
		const stored = storedRuntime("e5");
		expect(stored?.workbookRef).toBe(workbook.digest);
	});

	test("an accepted open persists the htil-sla outcome", () => {
		const opened = open("e5", { id: "h1", owner: "alice" }, fileStore(dir), {}, { at: AT });
		expect(opened.accepted).toBe(true);
		expect(opened.state.preconditionOutcomes).toEqual({
			"htil-sla": { ok: true },
		});
		expect(storedRuntime("e5")?.preconditionOutcomes).toEqual({
			"htil-sla": { ok: true },
		});
	});
});
