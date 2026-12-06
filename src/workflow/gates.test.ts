// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { beforeEach, describe, expect, test } from "bun:test";
import {
	PROVE_IT_WORKS,
	SEQUENCE_VERIFIABLE_UNITS,
	TEST_BEHAVIOUR_NOT_IMPLEMENTATION,
	executeVerifyCommandRefusals,
	refusalCodeForMessage,
	shipEvidenceRefusals,
	verifyTestCitationRefusals,
} from "./gates.ts";
import {
	attemptPhase,
	confirmShip,
	recordAudit,
	type AuditRecord,
	resetPhaseLoopStateForTests,
	type RuntimeConnectedCheck,
} from "./phase-loop.ts";

const CONNECTED: RuntimeConnectedCheck = () => true;
const AT = "2026-11-17T10:00:00.000Z";
const READY = { completeUpliftCount: 1, unansweredBlockingClarifications: 0 };

function auditWith(id: string, evidenceRef?: string): AuditRecord {
	return {
		id,
		kind: "audit",
		result: "pass",
		recordedAt: AT,
		...(evidenceRef === undefined ? {} : { evidenceRef }),
	};
}

describe("refusal code classification (UT-9)", () => {
	test("budget prose maps to its stable codes, scope-cut before block", () => {
		expect(
			refusalCodeForMessage(
				"budget block: Execute attempt for node node-a is blocked by open HTIL entry budget:node-a (budget block100 for node node-a); resolve budget:node-a to unblock Execute",
			),
		).toBe("BUDGET_BLOCKED");
		expect(
			refusalCodeForMessage(
				"budget scope-cut: Execute attempt for node node-a is refused; node node-a was cut from scope by budget decision d1; a cut node does not re-enter this loop",
			),
		).toBe("BUDGET_SCOPE_CUT");
	});
});

/** Drives a loop to Verify; evidence inputs use the new compliant fields. */
function reachVerify(runtimeId: string): void {
	expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
	expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
	expect(
		attemptPhase(
			runtimeId,
			{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
			CONNECTED,
		).accepted,
	).toBe(true);
	expect(
		attemptPhase(runtimeId, { phase: "Verify", ...READY, testRunId: "run-1" }, CONNECTED).accepted,
	).toBe(true);
}

describe("wave 2 gates", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("prove-it-works: a close stripping the recorded evidenceRef is refused with the rule code", () => {
		const runtimeId = "ship-strip";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1", "ev-1")).accepted).toBe(true);
		const refused = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1"), auditId: "audit-1" },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.some((reason) => reason.includes(PROVE_IT_WORKS))).toBe(true);
		expect(refused.state.closedBy).toBeUndefined();
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
	});

	test("prove-it-works: a close citing a mismatched evidenceRef is refused with the rule code", () => {
		const runtimeId = "ship-mismatch";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1", "ev-1")).accepted).toBe(true);
		const refused = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1", "ev-2"), auditId: "audit-1" },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.some((reason) => reason.includes(PROVE_IT_WORKS))).toBe(true);
		expect(refused.state.closedBy).toBeUndefined();
	});

	test("prove-it-works: a close citing evidence never recorded is refused with the rule code", () => {
		const runtimeId = "ship-unrecorded";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1")).accepted).toBe(true);
		const refused = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1", "ev-9"), auditId: "audit-1" },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.some((reason) => reason.includes(PROVE_IT_WORKS))).toBe(true);
		expect(refused.state.closedBy).toBeUndefined();
	});

	test("prove-it-works: a close citing the recorded evidenceRef completes", () => {
		const runtimeId = "ship-compliant";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1", "ev-1")).accepted).toBe(true);
		const closed = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1", "ev-1"), auditId: "audit-1" },
			CONNECTED,
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({ kind: "audit", recordId: "audit-1", recordedAt: AT });
	});

	test("prove-it-works: an input-level evidenceRef matching the record completes", () => {
		const runtimeId = "ship-input-evidence";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1", "ev-1")).accepted).toBe(true);
		const closed = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1"), auditId: "audit-1", evidenceRef: "ev-1" },
			CONNECTED,
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({ kind: "audit", recordId: "audit-1", recordedAt: AT });
	});

	test("prove-it-works: a pre-evidence audit close still completes only with the explicit grandfathering escape", () => {
		// Grandfathering demanded by this pre-evidence legacy behavior: the
		// escape is explicit and config-free (`allowAbsentEvidenceRef`).
		const runtimeId = "ship-legacy";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1")).accepted).toBe(true);
		const closed = confirmShip(
			runtimeId,
			{
				afterVerify: true,
				audit: auditWith("audit-1"),
				auditId: "audit-1",
				allowAbsentEvidenceRef: true,
			},
			CONNECTED,
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy).toEqual({ kind: "audit", recordId: "audit-1", recordedAt: AT });
	});

	test("prove-it-works: a close with an absent evidenceRef is refused naming the missing input", () => {
		const runtimeId = "ship-absent-evidence";
		reachVerify(runtimeId);
		expect(recordAudit(runtimeId, auditWith("audit-1")).accepted).toBe(true);
		const refused = confirmShip(
			runtimeId,
			{ afterVerify: true, audit: auditWith("audit-1"), auditId: "audit-1" },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusalCodes).toContain("MISSING_EVIDENCE_REF");
		expect(refused.refusals.some((reason) => reason.includes("missing evidenceRef"))).toBe(true);
		expect(refused.state.closedBy).toBeUndefined();
	});

	test("prove-it-works: an override close without evidence still completes (existing behavior)", () => {
		const runtimeId = "ship-override";
		reachVerify(runtimeId);
		const closed = confirmShip(
			runtimeId,
			{
				afterVerify: true,
				override: { decisionId: "decision-1", owner: "alice", decidedAt: AT, reason: "ship it" },
			},
			CONNECTED,
			undefined,
			{ at: AT },
		);
		expect(closed.accepted).toBe(true);
		expect(closed.state.closedBy?.recordId).toBe("decision-1");
	});

	test("sequence-verifiable-units: Execute presenting a blank verification command is refused", () => {
		const runtimeId = "exec-blank";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		const refused = attemptPhase(
			runtimeId,
			{ phase: "Execute", ...READY, verificationCommand: "  " },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals.some((reason) => reason.includes(SEQUENCE_VERIFIABLE_UNITS))).toBe(
			true,
		);
		expect(refused.state.executeStarts).toBe(0);
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan"]);
	});

	test("sequence-verifiable-units: Execute naming a verification command starts", () => {
		const runtimeId = "exec-compliant";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		const started = attemptPhase(
			runtimeId,
			{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
			CONNECTED,
		);
		expect(started.accepted).toBe(true);
		expect(started.state.executeStarts).toBe(1);
	});

	test("sequence-verifiable-units: Execute without the field still starts only with the explicit grandfathering escape", () => {
		const runtimeId = "exec-legacy";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		const started = attemptPhase(
			runtimeId,
			{ phase: "Execute", ...READY, allowAbsentVerificationCommand: true },
			CONNECTED,
		);
		expect(started.accepted).toBe(true);
		expect(started.state.executeStarts).toBe(1);
	});

	test("sequence-verifiable-units: Execute with an absent verification command is refused naming the missing input", () => {
		const runtimeId = "exec-absent";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		const refused = attemptPhase(runtimeId, { phase: "Execute", ...READY }, CONNECTED);
		expect(refused.accepted).toBe(false);
		expect(refused.refusalCodes).toEqual(["MISSING_VERIFICATION_COMMAND"]);
		expect(refused.refusals.some((reason) => reason.includes("missing verificationCommand"))).toBe(
			true,
		);
		expect(refused.state.executeStarts).toBe(0);
	});

	test("sequence-verifiable-units: the unmet-gates refusal is unchanged", () => {
		const runtimeId = "exec-gates";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		const refused = attemptPhase(
			runtimeId,
			{ phase: "Execute", completeUpliftCount: 0, unansweredBlockingClarifications: 0 },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["Execute gates are unmet"]);
	});

	test("test-behaviour-not-implementation: Verify presenting a blank test-run citation is refused", () => {
		const runtimeId = "verify-blank";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		expect(
			attemptPhase(
				runtimeId,
				{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
				CONNECTED,
			).accepted,
		).toBe(true);
		const refused = attemptPhase(
			runtimeId,
			{ phase: "Verify", ...READY, testRunId: "" },
			CONNECTED,
		);
		expect(refused.accepted).toBe(false);
		expect(refused.refusalCodes).toEqual(["BLANK_TEST_RUN_ID"]);
		expect(
			refused.refusals.some((reason) => reason.includes(TEST_BEHAVIOUR_NOT_IMPLEMENTATION)),
		).toBe(true);
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
	});

	test("test-behaviour-not-implementation: Verify citing a test run is accepted", () => {
		const runtimeId = "verify-compliant";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		expect(
			attemptPhase(
				runtimeId,
				{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
				CONNECTED,
			).accepted,
		).toBe(true);
		const verified = attemptPhase(
			runtimeId,
			{ phase: "Verify", ...READY, testRunId: "run-1" },
			CONNECTED,
		);
		expect(verified.accepted).toBe(true);
		expect(verified.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
	});

	test("test-behaviour-not-implementation: Verify without the field is still accepted only with the explicit grandfathering escape", () => {
		const runtimeId = "verify-legacy";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		expect(
			attemptPhase(
				runtimeId,
				{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
				CONNECTED,
			).accepted,
		).toBe(true);
		const verified = attemptPhase(
			runtimeId,
			{ phase: "Verify", ...READY, allowAbsentTestRunId: true },
			CONNECTED,
		);
		expect(verified.accepted).toBe(true);
		expect(verified.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute", "Verify"]);
	});

	test("test-behaviour-not-implementation: Verify with an absent test-run citation is refused naming the missing input", () => {
		const runtimeId = "verify-absent";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		expect(attemptPhase(runtimeId, { phase: "Plan", ...READY }, CONNECTED).accepted).toBe(true);
		expect(
			attemptPhase(
				runtimeId,
				{ phase: "Execute", ...READY, verificationCommand: "bun test src/workflow" },
				CONNECTED,
			).accepted,
		).toBe(true);
		const refused = attemptPhase(runtimeId, { phase: "Verify", ...READY }, CONNECTED);
		expect(refused.accepted).toBe(false);
		expect(refused.refusalCodes).toEqual(["MISSING_TEST_RUN_ID"]);
		expect(refused.refusals.some((reason) => reason.includes("missing testRunId"))).toBe(true);
		expect(refused.state.phaseOrder).toEqual(["Discuss", "Plan", "Execute"]);
	});

	test("phase order enforcement is unchanged: Verify is not next before Execute", () => {
		const runtimeId = "order";
		expect(attemptPhase(runtimeId, { phase: "Discuss", ...READY }, CONNECTED).accepted).toBe(true);
		const refused = attemptPhase(runtimeId, { phase: "Verify", ...READY }, CONNECTED);
		expect(refused.accepted).toBe(false);
		expect(refused.refusals).toEqual(["Verify is not the next phase"]);
	});

	test("gate predicates have no opinion off their path", () => {
		expect(
			executeVerifyCommandRefusals({ phase: "Verify", testRunId: "" }, { state: "executing" }),
		).toEqual([]);
		expect(
			verifyTestCitationRefusals(
				{ phase: "Execute", verificationCommand: "" },
				{ state: "planning" },
			),
		).toEqual([]);
		expect(
			shipEvidenceRefusals(
				{ presented: undefined, citedId: "audit-1", stored: undefined },
				{
					state: "verifying",
				},
			),
		).toEqual([]);
		expect(
			shipEvidenceRefusals(
				{
					presented: { id: "audit-1" },
					citedId: "audit-2",
					stored: { id: "audit-1" },
				},
				{ state: "verifying" },
			),
		).toEqual([]);
	});
});

describe("gate guard early returns (mutation kills)", () => {
	test("shipEvidenceRefusals stays silent on a cited-id mismatch even when evidence would otherwise refuse", () => {
		// Deleting the id-mismatch early return falls through to the
		// never-recorded refusal below; the guard must return [] first.
		expect(
			shipEvidenceRefusals(
				{
					presented: { id: "audit-1", evidenceRef: "ev-1" },
					citedId: "audit-2",
					stored: { id: "audit-1" },
				},
				{ state: "verifying" },
			),
		).toEqual([]);
	});

	test("shipEvidenceRefusals stays silent when the cited audit resolves to no recorded audit", () => {
		// Deleting the stored-undefined early return dereferences the absent
		// stored audit; the guard must return [] first.
		expect(
			shipEvidenceRefusals(
				{
					presented: { id: "audit-1", evidenceRef: "ev-1" },
					citedId: "audit-1",
					stored: undefined,
				},
				{ state: "verifying" },
			),
		).toEqual([]);
	});

	test("executeVerifyCommandRefusals stays silent off Execute even with a blank command", () => {
		// Deleting the phase early return falls through to the blank-command
		// refusal; the guard must return [] first.
		expect(
			executeVerifyCommandRefusals(
				{ phase: "Discuss", verificationCommand: "   " },
				{ state: "discussing" },
			),
		).toEqual([]);
	});
});
