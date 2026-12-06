// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import {
	budgetGate,
	evaluatePrecondition,
	htilSla,
	planGate,
	PRECONDITION_REGISTRY,
	quorum,
	shipConfirmation,
	trainProof,
	workbookComplete,
	type PreconditionContext,
	type PreconditionOutcome,
} from "./preconditions.ts";
import type { OverrideDecision } from "./phase-loop.ts";

const NOW = "2026-11-17T10:00:00.000Z";
const DECISION: OverrideDecision = {
	decisionId: "decision-1",
	owner: "alice",
	decidedAt: NOW,
	reason: "ship without a passing audit",
};

/** Walks every reason `evaluatePrecondition` names for one decision, exactly as the close path does. */
function allQuorumReasons(decision: OverrideDecision, now?: string): string[] {
	const reasons: string[] = [];
	const reported = new Set<string>();
	for (;;) {
		const outcome = evaluatePrecondition({ inputSource: "override", decision, now, reported });
		if (outcome.ok) return reasons;
		reasons.push(outcome.reason);
		reported.add(outcome.reason);
	}
}

describe("precondition registry (E5)", () => {
	test("registry carries the seven named entries with their input sources", () => {
		expect(Object.keys(PRECONDITION_REGISTRY).sort()).toEqual([
			"budget-gate",
			"htil-sla",
			"plan-gate",
			"quorum",
			"ship-confirmation",
			"train-proof",
			"workbook-complete",
		]);
		const sources = Object.fromEntries(
			Object.entries(PRECONDITION_REGISTRY).map(([name, entry]) => [name, entry.inputSource]),
		);
		expect(sources).toEqual({
			"plan-gate": "plan",
			"ship-confirmation": "ship",
			"htil-sla": "htil",
			quorum: "override",
			"workbook-complete": "workbook",
			"budget-gate": "budget",
			"train-proof": "train",
		});
	});

	test("plan-gate names the first failing plan check in order", () => {
		expect(
			planGate.evaluate({
				inputSource: "plan",
				runtimeConnected: false,
				isNextPhase: false,
				phase: "Ship",
			}),
		).toEqual({ ok: false, reason: "runtime is not connected" });
		expect(
			planGate.evaluate({
				inputSource: "plan",
				runtimeConnected: true,
				isNextPhase: false,
				phase: "Ship",
			}),
		).toEqual({ ok: false, reason: "Ship starts only through confirmShip" });
		expect(
			planGate.evaluate({
				inputSource: "plan",
				runtimeConnected: true,
				isNextPhase: false,
				phase: "Plan",
			}),
		).toEqual({ ok: false, reason: "Plan is not the next phase" });
		expect(
			planGate.evaluate({
				inputSource: "plan",
				runtimeConnected: true,
				isNextPhase: true,
				phase: "Plan",
			}),
		).toEqual({ ok: true });
	});

	test("ship-confirmation names each refusal in isolation", () => {
		expect(
			shipConfirmation.evaluate({ inputSource: "ship", check: "after-verify", afterVerify: true }),
		).toEqual({ ok: true });
		expect(
			shipConfirmation.evaluate({
				inputSource: "ship",
				check: "after-verify",
				afterVerify: false,
			}),
		).toEqual({ ok: false, reason: "confirmation is not after Verify" });
		expect(
			shipConfirmation.evaluate({ inputSource: "ship", check: "verify-last", verifyIsLast: true }),
		).toEqual({ ok: true });
		expect(
			shipConfirmation.evaluate({
				inputSource: "ship",
				check: "verify-last",
				verifyIsLast: false,
			}),
		).toEqual({ ok: false, reason: "Verify is not the last recorded phase" });
		expect(
			shipConfirmation.evaluate({
				inputSource: "ship",
				check: "runtime-connected",
				runtimeConnected: false,
			}),
		).toEqual({ ok: false, reason: "runtime is not connected" });
		expect(
			shipConfirmation.evaluate({
				inputSource: "ship",
				check: "close-record",
				closedByPresent: true,
			}),
		).toEqual({ ok: true });
		expect(
			shipConfirmation.evaluate({
				inputSource: "ship",
				check: "close-record",
				closedByPresent: false,
			}),
		).toEqual({ ok: false, reason: "no passing audit or override" });
		expect(
			shipConfirmation.evaluate({ inputSource: "ship", check: "open-htil", htilId: "h1" }),
		).toEqual({ ok: false, reason: "open HTIL entry h1" });
	});

	test("htil-sla names each open refusal in isolation", () => {
		expect(htilSla.evaluate({ inputSource: "htil", check: "needs-id", id: "h1" })).toEqual({
			ok: true,
		});
		expect(htilSla.evaluate({ inputSource: "htil", check: "needs-id", id: " " })).toEqual({
			ok: false,
			reason: "HTIL entry needs an id",
		});
		expect(
			htilSla.evaluate({ inputSource: "htil", check: "needs-owner", id: "h1", owner: " " }),
		).toEqual({ ok: false, reason: "HTIL entry h1 needs an owner" });
		expect(
			htilSla.evaluate({ inputSource: "htil", check: "needs-owner", id: "h1", owner: "bob" }),
		).toEqual({ ok: true });
		expect(
			htilSla.evaluate({ inputSource: "htil", check: "duplicate", id: "h1", exists: true }),
		).toEqual({
			ok: false,
			reason: "HTIL entry h1 already exists",
		});
		expect(
			htilSla.evaluate({ inputSource: "htil", check: "closed-loop", closed: true, id: "h1" }),
		).toEqual({
			ok: false,
			reason: "loop is closed by Ship; HTIL entry h1 is not recorded",
		});
		expect(
			htilSla.evaluate({
				inputSource: "htil",
				check: "step",
				stepId: "step-9",
				workbookDigest: "wb-digest",
				stepFound: false,
				isManual: false,
			}),
		).toEqual({ ok: false, reason: "step step-9 is not in workbook wb-digest" });
		expect(
			htilSla.evaluate({
				inputSource: "htil",
				check: "step",
				stepId: "step-1",
				workbookDigest: "wb-digest",
				stepFound: true,
				isManual: false,
			}),
		).toEqual({
			ok: false,
			reason: "step step-1 in workbook wb-digest is not a manual check",
		});
		expect(
			htilSla.evaluate({
				inputSource: "htil",
				check: "step",
				stepId: "step-2",
				workbookDigest: "wb-digest",
				stepFound: true,
				isManual: true,
			}),
		).toEqual({ ok: true });
	});

	test("quorum names every reason `decisionRefusals` names, in order", () => {
		expect(allQuorumReasons(DECISION, NOW)).toEqual([]);
		expect(allQuorumReasons({ ...DECISION, expiresAt: "soon" }, NOW)).toEqual([
			"override decision-1 has an invalid expiresAt",
		]);
		expect(allQuorumReasons({ ...DECISION, quorumRequired: 0 }, NOW)).toEqual([
			"override decision-1 has an invalid quorumRequired",
		]);
		expect(allQuorumReasons({ ...DECISION, expiresAt: "2026-11-18T00:00:00.000Z" }, NOW)).toEqual(
			[],
		);
		expect(allQuorumReasons({ ...DECISION, expiresAt: "2026-11-18T00:00:00.000Z" })).toEqual([
			"override decision-1 requires a clock to check expiry",
		]);
		expect(allQuorumReasons({ ...DECISION, expiresAt: "2026-11-16T10:00:00.000Z" }, NOW)).toEqual([
			"override decision-1 is expired",
		]);
		expect(allQuorumReasons({ ...DECISION, quorumRequired: 2 }, NOW)).toEqual([
			"override decision-1 needs 2 approvals for quorum (1 recorded)",
		]);
		// Revoked and quorum-short compose: every reason, in order, no repeats.
		const revoked = {
			...DECISION,
			quorumRequired: 2,
			revokedAt: NOW,
			revokedBy: "alice",
			revokeReason: "withdrawn",
		};
		expect(allQuorumReasons(revoked, NOW)).toEqual([
			"override decision-1 is revoked",
			"override decision-1 needs 2 approvals for quorum (1 recorded)",
		]);
		// The direct entry and the dispatcher agree on the first reason.
		expect(
			evaluatePrecondition({
				inputSource: "override",
				decision: { ...DECISION, quorumRequired: 2 },
				now: NOW,
			}),
		).toEqual(
			quorum.evaluate({
				inputSource: "override",
				decision: { ...DECISION, quorumRequired: 2 },
				now: NOW,
			}),
		);
	});

	test("workbook-complete names the incomplete steps exactly as the E4 guard did", () => {
		expect(
			workbookComplete.evaluate({
				inputSource: "workbook",
				workbookDigest: "wb-1",
				incompleteStepIds: [],
			}),
		).toEqual({ ok: true });
		expect(
			workbookComplete.evaluate({
				inputSource: "workbook",
				workbookDigest: "wb-1",
				incompleteStepIds: ["step-6", "step-7"],
			}),
		).toEqual({
			ok: false,
			reason:
				"workbook wb-1 is incomplete: steps step-6, step-7 are not check-passed with evidence attached",
		});
	});
});

describe("budget-gate (UT-9)", () => {
	test("blocked refuses with the loop's budget-block prose while the entry is open, passes once it is not", () => {
		expect(
			budgetGate.evaluate({
				inputSource: "budget",
				check: "blocked",
				nodeId: "node-a",
				entryId: "budget:node-a",
				openEntry: true,
			}),
		).toEqual({
			ok: false,
			reason:
				"budget block: Execute attempt for node node-a is blocked by open HTIL entry budget:node-a (budget block100 for node node-a); resolve budget:node-a to unblock Execute",
		});
		expect(
			budgetGate.evaluate({
				inputSource: "budget",
				check: "blocked",
				nodeId: "node-a",
				entryId: "budget:node-a",
				openEntry: false,
			}),
		).toEqual({ ok: true });
	});

	test("scope-cut always refuses: a cut node does not re-enter the loop", () => {
		expect(
			budgetGate.evaluate({
				inputSource: "budget",
				check: "scope-cut",
				nodeId: "node-a",
				decisionId: "decision-1",
			}),
		).toEqual({
			ok: false,
			reason:
				"budget scope-cut: Execute attempt for node node-a is refused; node node-a was cut from scope by budget decision decision-1; a cut node does not re-enter this loop",
		});
	});
});

describe("precondition evaluation is deterministic (property)", () => {
	/** A fixed battery covering each entry's pass and failing branches. */
	const battery: readonly PreconditionContext[] = [
		{ inputSource: "plan", runtimeConnected: true, isNextPhase: true, phase: "Discuss" },
		{ inputSource: "plan", runtimeConnected: false, isNextPhase: false, phase: "Ship" },
		{ inputSource: "plan", runtimeConnected: true, isNextPhase: false, phase: "Verify" },
		{ inputSource: "ship", check: "after-verify", afterVerify: false },
		{ inputSource: "ship", check: "verify-last", verifyIsLast: true },
		{ inputSource: "ship", check: "runtime-connected", runtimeConnected: false },
		{ inputSource: "ship", check: "close-record", closedByPresent: false },
		{ inputSource: "ship", check: "open-htil", htilId: "h1" },
		{ inputSource: "htil", check: "needs-id", id: "" },
		{ inputSource: "htil", check: "needs-owner", id: "h1", owner: "alice" },
		{ inputSource: "htil", check: "duplicate", id: "h1", exists: false },
		{ inputSource: "htil", check: "closed-loop", closed: false, id: "h1" },
		{
			inputSource: "htil",
			check: "step",
			stepId: "step-1",
			workbookDigest: "wb",
			stepFound: true,
			isManual: false,
		},
		{ inputSource: "override", decision: DECISION, now: NOW },
		{ inputSource: "override", decision: { ...DECISION, quorumRequired: 2 }, now: NOW },
		{ inputSource: "workbook", workbookDigest: "wb", incompleteStepIds: [] },
		{ inputSource: "workbook", workbookDigest: "wb", incompleteStepIds: ["step-1"] },
		{
			inputSource: "budget",
			check: "blocked",
			nodeId: "node-a",
			entryId: "budget:node-a",
			openEntry: true,
		},
		{
			inputSource: "budget",
			check: "blocked",
			nodeId: "node-a",
			entryId: "budget:node-a",
			openEntry: false,
		},
		{ inputSource: "budget", check: "scope-cut", nodeId: "node-a", decisionId: "decision-1" },
		{ inputSource: "train", check: "closeout-hash", closeoutHashValid: true },
		{ inputSource: "train", check: "closeout-hash", closeoutHashValid: false },
		{ inputSource: "train", check: "inclusion", inclusion: "verified", overridden: false },
		{
			inputSource: "train",
			check: "inclusion",
			inclusion: "failed",
			inclusionReason: "the path does not reach the root",
			overridden: false,
		},
		{
			inputSource: "train",
			check: "inclusion",
			inclusion: "failed",
			inclusionReason: "the path does not reach the root",
			overridden: true,
		},
		{
			inputSource: "train",
			check: "joint-verdict",
			jointVerdictFailed: true,
			jointRoot: "root-b",
			verdictAt: NOW,
			overridden: false,
		},
		{
			inputSource: "train",
			check: "joint-verdict",
			jointVerdictFailed: false,
			jointRoot: "root-b",
			verdictAt: NOW,
			overridden: false,
		},
	];

	test("the same context always evaluates to the same outcome", () => {
		for (const ctx of battery) {
			const first: PreconditionOutcome = evaluatePrecondition(ctx);
			for (let i = 0; i < 5; i++) {
				expect(evaluatePrecondition(ctx)).toEqual(first);
			}
		}
	});

	test("the dispatcher and each entry evaluate identically", () => {
		for (const ctx of battery) {
			const dispatched = evaluatePrecondition(ctx);
			const direct =
				ctx.inputSource === "plan"
					? planGate.evaluate(ctx)
					: ctx.inputSource === "ship"
						? shipConfirmation.evaluate(ctx)
						: ctx.inputSource === "htil"
							? htilSla.evaluate(ctx)
							: ctx.inputSource === "override"
								? quorum.evaluate(ctx)
								: ctx.inputSource === "budget"
									? budgetGate.evaluate(ctx)
									: ctx.inputSource === "train"
										? trainProof.evaluate(ctx)
										: workbookComplete.evaluate(ctx);
			expect(dispatched).toEqual(direct);
		}
	});
});
