// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { decisionRefusals } from "./phase-loop.ts";
import type { OverrideDecision, PhaseName } from "./phase-loop.ts";

/**
 * Precondition registry (E5): the FSM guards as named, pure declarations.
 * Each entry reads only its context, caller-supplied pure inputs, including
 * the workbook step-store read, and answers `{ok: true}` or
 * `{ok: false, reason}`, where `reason` is the refusal prose the loop has
 * always named. `phase-loop.ts` routes `attemptPhase` / `confirmShip` /
 * `open` through these entries so the bespoke guard code and the registry
 * cannot drift; the outcomes are identical to the pre-registry guards.
 */

/** Which caller input a precondition reads. */
type PreconditionInputSource =
	| "plan"
	| "ship"
	| "htil"
	| "override"
	| "workbook"
	| "budget"
	| "train";

/** One evaluation result: pass, or fail with the refusal reason it names. */
export type PreconditionOutcome = { ok: true } | { ok: false; reason: string };

/** One guard as a registry declaration: a name, the input it reads, and its pure evaluation. */
export interface Precondition<Context> {
	readonly name: string;
	readonly inputSource: PreconditionInputSource;
	evaluate(ctx: Context): PreconditionOutcome;
}

/** Persisted per-precondition outcome (schema v3): pass/fail plus the failing reason when not ok. */
interface PreconditionOutcomeRecord {
	ok: boolean;
	reason?: string;
}

/** Persisted precondition outcomes by precondition name (schema v3). */
export type PreconditionOutcomeMap = Record<string, PreconditionOutcomeRecord>;

/** The plan-gate context: the attempt's connection, the recorded order's legality, and the phase under attempt. `isNextPhase` is caller-computed from the recorded order (the pure phase-walk read). */
export interface PlanGateContext {
	inputSource: "plan";
	runtimeConnected: boolean;
	isNextPhase: boolean;
	phase: PhaseName;
}

/**
 * One ship-confirmation gate (schema-v3 record reasons are never routed here;
 * the audit record is validated by the loop's record derivation). Each
 * `check` is one of the reasons `applyShipConfirmation` has always named, in
 * the order it has always named them; callers evaluate each check in turn so
 * a close still names every failing reason.
 */
export type ShipConfirmationContext =
	| { inputSource: "ship"; check: "after-verify"; afterVerify: boolean }
	| { inputSource: "ship"; check: "verify-last"; verifyIsLast: boolean }
	| { inputSource: "ship"; check: "runtime-connected"; runtimeConnected: boolean }
	| { inputSource: "ship"; check: "close-record"; closedByPresent: boolean }
	| { inputSource: "ship"; check: "open-htil"; htilId: string };

/**
 * One HTIL `open` gate, in the order `open` has always checked them. The
 * `closed-loop` check is the early refusal (a Ship-closed loop takes entries
 * only through the reconcile); the rest accumulate.
 */
export type HtilSlaContext =
	| { inputSource: "htil"; check: "closed-loop"; closed: boolean; id: string }
	| { inputSource: "htil"; check: "needs-id"; id: string }
	| { inputSource: "htil"; check: "needs-owner"; id: string; owner: string }
	| { inputSource: "htil"; check: "duplicate"; id: string; exists: boolean }
	| {
			inputSource: "htil";
			check: "step";
			stepId: string;
			workbookDigest: string;
			stepFound: boolean;
			isManual: boolean;
	  };

/**
 * The override-quorum context: the effective decision and the caller clock.
 * `reported` carries reasons already named by an earlier evaluation of the
 * same decision, so repeated evaluation walks `decisionRefusals` in its
 * order and names every failing reason, exactly as the close path always did.
 */
export interface QuorumContext {
	inputSource: "override";
	decision: OverrideDecision;
	now?: string;
	reported?: ReadonlySet<string>;
}

/**
 * The budget gate context (UT-9): one check per refusal an Execute attempt
 * can meet on budget grounds. `blocked` reads the node's open budget entry
 * (caller-computed from the recorded human items); `scope-cut` is evaluated
 * only when a scope-cut exit is recorded for the node, and always refuses:
 * a cut node does not re-enter the loop.
 */
export type BudgetGateContext =
	| { inputSource: "budget"; check: "blocked"; nodeId: string; entryId: string; openEntry: boolean }
	| { inputSource: "budget"; check: "scope-cut"; nodeId: string; decisionId: string };

/**
 * The train-proof context (UT-8): the pure assessment of the ship proof a
 * close presents, computed by the caller from src/workflow/train-proof.ts.
 * `overridden` is the close record's kind: a close by a recorded override
 * decision (owner, reason, decidedAt) is the HTIL override that records why
 * a failed verification shipped anyway; an audit close has no such record.
 */
export type TrainProofContext =
	| { inputSource: "train"; check: "closeout-hash"; closeoutHashValid: boolean }
	| {
			inputSource: "train";
			check: "inclusion";
			inclusion: "verified" | "failed" | "not-cited";
			inclusionReason?: string;
			overridden: boolean;
	  }
	| {
			inputSource: "train";
			check: "joint-verdict";
			jointVerdictFailed: boolean;
			jointRoot: string;
			verdictAt: string;
			overridden: boolean;
	  };

/** The workbook-complete context: the declared workbook digest and the step ids not check-passed with evidence attached (caller-computed pure step-store read). */
export interface WorkbookCompleteContext {
	inputSource: "workbook";
	workbookDigest: string;
	incompleteStepIds: readonly string[];
}

/** Every precondition context the registry dispatches on. */
export type PreconditionContext =
	| PlanGateContext
	| ShipConfirmationContext
	| HtilSlaContext
	| QuorumContext
	| WorkbookCompleteContext
	| BudgetGateContext
	| TrainProofContext;

/** The plan gate: the runtime must be connected, Ship starts only through `confirmShip`, and the phase must be next in the recorded walk. First failure wins, as `applyAttempt` always returned the first. */
export const planGate: Precondition<PlanGateContext> = {
	name: "plan-gate",
	inputSource: "plan",
	evaluate(ctx) {
		if (!ctx.runtimeConnected) return { ok: false, reason: "runtime is not connected" };
		if (ctx.phase === "Ship") return { ok: false, reason: "Ship starts only through confirmShip" };
		if (!ctx.isNextPhase) return { ok: false, reason: `${ctx.phase} is not the next phase` };
		return { ok: true };
	},
};

/** The ship-confirmation gates, one `check` per refusal the close has always named. */
export const shipConfirmation: Precondition<ShipConfirmationContext> = {
	name: "ship-confirmation",
	inputSource: "ship",
	evaluate(ctx) {
		switch (ctx.check) {
			case "after-verify":
				return ctx.afterVerify
					? { ok: true }
					: { ok: false, reason: "confirmation is not after Verify" };
			case "verify-last":
				return ctx.verifyIsLast
					? { ok: true }
					: { ok: false, reason: "Verify is not the last recorded phase" };
			case "runtime-connected":
				return ctx.runtimeConnected
					? { ok: true }
					: { ok: false, reason: "runtime is not connected" };
			case "close-record":
				return ctx.closedByPresent
					? { ok: true }
					: { ok: false, reason: "no passing audit or override" };
			case "open-htil":
				return { ok: false, reason: `open HTIL entry ${ctx.htilId}` };
		}
	},
};

/** The HTIL `open` gates, one `check` per refusal `open` has always named. */
export const htilSla: Precondition<HtilSlaContext> = {
	name: "htil-sla",
	inputSource: "htil",
	evaluate(ctx) {
		switch (ctx.check) {
			case "closed-loop":
				return ctx.closed
					? { ok: false, reason: `loop is closed by Ship; HTIL entry ${ctx.id} is not recorded` }
					: { ok: true };
			case "needs-id":
				return ctx.id.trim() === ""
					? { ok: false, reason: "HTIL entry needs an id" }
					: { ok: true };
			case "needs-owner":
				return ctx.owner.trim() === ""
					? { ok: false, reason: `HTIL entry ${ctx.id} needs an owner` }
					: { ok: true };
			case "duplicate":
				return ctx.exists
					? { ok: false, reason: `HTIL entry ${ctx.id} already exists` }
					: { ok: true };
			case "step":
				if (!ctx.stepFound)
					return {
						ok: false,
						reason: `step ${ctx.stepId} is not in workbook ${ctx.workbookDigest}`,
					};
				if (!ctx.isManual)
					return {
						ok: false,
						reason: `step ${ctx.stepId} in workbook ${ctx.workbookDigest} is not a manual check`,
					};
				return { ok: true };
		}
	},
};

/** The override-quorum gate: the next unnamed reason `decisionRefusals` names for the decision (completeness is checked by the loop before it routes here). */
export const quorum: Precondition<QuorumContext> = {
	name: "quorum",
	inputSource: "override",
	evaluate(ctx) {
		const reasons = decisionRefusals(ctx.decision, ctx.now);
		const reason =
			ctx.reported === undefined ? reasons[0] : reasons.find((item) => !ctx.reported?.has(item));
		return reason === undefined ? { ok: true } : { ok: false, reason };
	},
};

/** The declared-workbook guard (E4): every step must be check-passed with evidence attached. */
export const workbookComplete: Precondition<WorkbookCompleteContext> = {
	name: "workbook-complete",
	inputSource: "workbook",
	evaluate(ctx) {
		if (ctx.incompleteStepIds.length === 0) return { ok: true };
		return {
			ok: false,
			reason: `workbook ${ctx.workbookDigest} is incomplete: steps ${ctx.incompleteStepIds.join(", ")} are not check-passed with evidence attached`,
		};
	},
};

/** The budget gate (UT-9): an open budget entry blocks the node's Execute; a recorded scope-cut refuses it permanently. The refusal prose is the prose `applyAttempt` has always named for the block. */
export const budgetGate: Precondition<BudgetGateContext> = {
	name: "budget-gate",
	inputSource: "budget",
	evaluate(ctx) {
		switch (ctx.check) {
			case "blocked":
				return ctx.openEntry
					? {
							ok: false,
							reason: `budget block: Execute attempt for node ${ctx.nodeId} is blocked by open HTIL entry ${ctx.entryId} (budget block100 for node ${ctx.nodeId}); resolve ${ctx.entryId} to unblock Execute`,
						}
					: { ok: true };
			case "scope-cut":
				return {
					ok: false,
					reason: `budget scope-cut: Execute attempt for node ${ctx.nodeId} is refused; node ${ctx.nodeId} was cut from scope by budget decision ${ctx.decisionId}; a cut node does not re-enter this loop`,
				};
		}
	},
};

/**
 * The train-proof guard (UT-8): a close presenting a ship proof in the train
 * format is verified against it. A closeout hash that does not recompute from
 * the record it cites is a malformed proof and never closes, override or not
 * (the LIFE-02 treatment of a snapshot-mismatched audit). A failed inclusion
 * or joint verdict refuses unless the close is by a recorded override
 * decision, which is the HTIL override that records why.
 */
export const trainProof: Precondition<TrainProofContext> = {
	name: "train-proof",
	inputSource: "train",
	evaluate(ctx) {
		switch (ctx.check) {
			case "closeout-hash":
				return ctx.closeoutHashValid
					? { ok: true }
					: {
							ok: false,
							reason: "train proof: closeout hash does not match the closeout record it cites",
						};
			case "inclusion":
				if (ctx.inclusion !== "failed" || ctx.overridden) return { ok: true };
				return {
					ok: false,
					reason: `train verification failed: the closeout hash is not included in the joint root (${ctx.inclusionReason ?? "the inclusion path does not verify"}); ship is blocked until an HTIL override records why`,
				};
			case "joint-verdict":
				if (!ctx.jointVerdictFailed || ctx.overridden) return { ok: true };
				return {
					ok: false,
					reason: `train verification failed: the joint anchor verification for root ${ctx.jointRoot} failed at ${ctx.verdictAt}; ship is blocked until an HTIL override records why`,
				};
		}
	},
};

/** Every registry entry by name, for enumeration. */
export const PRECONDITION_REGISTRY = {
	"plan-gate": planGate,
	"ship-confirmation": shipConfirmation,
	"htil-sla": htilSla,
	quorum,
	"workbook-complete": workbookComplete,
	"budget-gate": budgetGate,
	"train-proof": trainProof,
} as const;

/** Evaluates one precondition context by its input source. Pure: same context, same outcome. */
export function evaluatePrecondition(ctx: PreconditionContext): PreconditionOutcome {
	switch (ctx.inputSource) {
		case "plan":
			return planGate.evaluate(ctx);
		case "ship":
			return shipConfirmation.evaluate(ctx);
		case "htil":
			return htilSla.evaluate(ctx);
		case "override":
			return quorum.evaluate(ctx);
		case "workbook":
			return workbookComplete.evaluate(ctx);
		case "budget":
			return budgetGate.evaluate(ctx);
		case "train":
			return trainProof.evaluate(ctx);
	}
}
