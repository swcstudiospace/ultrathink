// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Wave 2 checkable-gate predicates (binding audit: `docs/poteto-gates.md`).
 *
 * Each predicate returns coded refusals for its rule: a stable
 * `RefusalCode` carried alongside the prose message, in the existing
 * `applyAttempt` / `closeRefusals` style: every message names the SKILL.md
 * rule, the current state, and the legal events / next action, and changes
 * nothing. An empty result means the gate passes. `phase-loop.ts` wires
 * these into its existing gate call sites (`applyAttempt`,
 * `closeRecord` / `closeRefusals`); there is no second gate framework.
 *
 * Presence flip: an ABSENT evidence input is refused exactly like a
 * present-but-blank one. `verificationCommand` missing on Execute,
 * `testRunId` missing on Verify, and `evidenceRef` missing on a Ship close
 * each refuse with a message naming the missing input. Grandfathering:
 * existing tests demand that pre-evidence records/inputs still pass
 * (see the legacy tests in `gates.test.ts`), so each gate keeps an
 * explicit, config-free escape - `allowAbsentVerificationCommand`,
 * `allowAbsentTestRunId`, `allowAbsentEvidenceRef` - that the caller must
 * pass deliberately. Absence without the escape never passes silently.
 */

/** SKILL.md rule: Verify against the real artifact before declaring done. */
export const PROVE_IT_WORKS = "prove-it-works";
/** SKILL.md rule: each unit ends in a check; order proves itself. */
export const SEQUENCE_VERIFIABLE_UNITS = "sequence-verifiable-units";
/** SKILL.md rule: tests assert observable behavior. */
export const TEST_BEHAVIOUR_NOT_IMPLEMENTATION = "test-behaviour-not-implementation";

/** Stable refusal codes carried alongside refusal prose on every gate outcome. */
export type RefusalCode =
	| "BUDGET_BLOCKED"
	| "BUDGET_SCOPE_CUT"
	| "TRAIN_PROOF_INVALID"
	| "TRAIN_VERIFICATION_FAILED"
	| "MISSING_VERIFICATION_COMMAND"
	| "BLANK_VERIFICATION_COMMAND"
	| "MISSING_TEST_RUN_ID"
	| "BLANK_TEST_RUN_ID"
	| "MISSING_EVIDENCE_REF"
	| "EVIDENCE_REF_MISMATCH"
	| "EVIDENCE_REF_UNRECORDED"
	| "RUNTIME_NOT_CONNECTED"
	| "PHASE_NOT_NEXT"
	| "SHIP_VIA_CONFIRM_ONLY"
	| "EXECUTE_GATES_UNMET"
	| "HTIL_OPEN"
	| "GATE_REFUSED";

/** One refusal: its stable code plus the human prose naming the reason. */
export interface CodedRefusal {
	code: RefusalCode;
	message: string;
}

/**
 * Stable code for a prose refusal produced outside the coded gate
 * predicates (legacy `phase-loop.ts` call sites and migrated ring
 * records). Known prose maps to its specific code; anything else is the
 * generic `GATE_REFUSED`, never a copy of the prose itself.
 */
export function refusalCodeForMessage(message: string): RefusalCode {
	if (message.startsWith("train verification failed")) return "TRAIN_VERIFICATION_FAILED";
	if (message.startsWith("train proof:")) return "TRAIN_PROOF_INVALID";
	if (message.includes("budget") && message.includes("scope-cut")) return "BUDGET_SCOPE_CUT";
	if (message.includes("budget") && message.includes("block")) return "BUDGET_BLOCKED";
	if (message === "runtime is not connected") return "RUNTIME_NOT_CONNECTED";
	if (message.endsWith("is not the next phase")) return "PHASE_NOT_NEXT";
	if (message === "Ship starts only through confirmShip") return "SHIP_VIA_CONFIRM_ONLY";
	if (message === "Execute gates are unmet") return "EXECUTE_GATES_UNMET";
	if (message.startsWith("open HTIL entry")) return "HTIL_OPEN";
	if (message.includes(SEQUENCE_VERIFIABLE_UNITS)) return "MISSING_VERIFICATION_COMMAND";
	if (message.includes(TEST_BEHAVIOUR_NOT_IMPLEMENTATION)) return "MISSING_TEST_RUN_ID";
	if (message.includes(PROVE_IT_WORKS)) return "MISSING_EVIDENCE_REF";
	return "GATE_REFUSED";
}

/** The evidence half of an audit close: what the close cites and what was recorded. */
export interface ShipEvidenceCheck {
	/** The audit snapshot the close presents, if it presents one. */
	presented?: { id: string; evidenceRef?: string };
	/** The id the close cites. */
	citedId?: string;
	/** The evidence reference the close input itself carries, if any. */
	inputEvidenceRef?: string;
	/** The recorded audit the cited id resolves to, if any. */
	stored?: { id: string; evidenceRef?: string };
}

/**
 * `prove-it-works`: the close must cite the Verify evidence the passing audit
 * was recorded against. Silent (no opinion) when no audit is presented, when
 * the cited id does not match the presented audit, or when the id resolves to
 * no recorded audit (those are the existing id-match / not-recorded refusals'
 * cases). Fully-absent evidence on both sides refuses `MISSING_EVIDENCE_REF`
 * unless the caller passes the explicit grandfathering escape
 * `allowAbsentEvidenceRef` (demanded by the pre-evidence legacy test).
 */
export function shipEvidenceRefusals(
	check: ShipEvidenceCheck,
	opts: { state: string; allowAbsentEvidenceRef?: boolean },
): readonly CodedRefusal[] {
	const { presented, citedId, inputEvidenceRef, stored } = check;
	if (presented === undefined) return [];
	if (presented.id !== citedId) return [];
	if (stored === undefined) return [];
	const cited = (inputEvidenceRef ?? presented.evidenceRef ?? "").trim();
	const recorded = (stored.evidenceRef ?? "").trim();
	const legal =
		"legal: confirmShip citing a passing recorded audit with its evidenceRef, or a live owner override";
	if (recorded === "" && cited === "") {
		if (opts.allowAbsentEvidenceRef === true) return [];
		return [
			{
				code: "MISSING_EVIDENCE_REF",
				message: `${PROVE_IT_WORKS}: close of audit ${presented.id} cites no evidenceRef (state: ${opts.state}); missing evidenceRef: cite the audit's recorded evidenceRef (${legal})`,
			},
		];
	}
	if (recorded === "") {
		return [
			{
				code: "EVIDENCE_REF_UNRECORDED",
				message: `${PROVE_IT_WORKS}: audit ${presented.id} cites evidenceRef ${cited} that was never recorded (state: ${opts.state}); re-record the audit carrying its Verify evidenceRef, then cite it (${legal})`,
			},
		];
	}
	if (cited === "") {
		return [
			{
				code: "MISSING_EVIDENCE_REF",
				message: `${PROVE_IT_WORKS}: close of audit ${presented.id} strips its recorded evidenceRef (state: ${opts.state}); missing evidenceRef: cite the audit's recorded evidenceRef (${legal})`,
			},
		];
	}
	if (cited !== recorded) {
		return [
			{
				code: "EVIDENCE_REF_MISMATCH",
				message: `${PROVE_IT_WORKS}: audit ${presented.id} cites evidenceRef ${cited} but the recorded audit carries ${recorded} (state: ${opts.state}); cite the recorded evidenceRef exactly (${legal})`,
			},
		];
	}
	return [];
}

/** The attempt input half of the Execute / Verify gates. */
export interface AttemptGateCheck {
	phase: string;
	verificationCommand?: string;
	testRunId?: string;
	/** Explicit grandfathering escape: an absent verificationCommand still attempts. */
	allowAbsentVerificationCommand?: boolean;
	/** Explicit grandfathering escape: an absent testRunId still attempts. */
	allowAbsentTestRunId?: boolean;
}

/**
 * `sequence-verifiable-units`: an Execute attempt must name the verification
 * command for the unit. Silent on other phases. An absent command refuses
 * `MISSING_VERIFICATION_COMMAND` and a present-but-blank one
 * `BLANK_VERIFICATION_COMMAND`, unless the caller passes the explicit
 * grandfathering escape `allowAbsentVerificationCommand`.
 */
export function executeVerifyCommandRefusals(
	input: AttemptGateCheck,
	opts: { state: string },
): readonly CodedRefusal[] {
	if (input.phase !== "Execute") return [];
	const legal =
		"legal: attempt(Execute) with >=1 complete uplift, 0 unanswered blocking clarifications, and verificationCommand";
	if (input.verificationCommand === undefined) {
		if (input.allowAbsentVerificationCommand === true) return [];
		return [
			{
				code: "MISSING_VERIFICATION_COMMAND",
				message: `${SEQUENCE_VERIFIABLE_UNITS}: Execute attempt names no verification command (state: ${opts.state}); missing verificationCommand: name the unit's verification command (${legal})`,
			},
		];
	}
	if (input.verificationCommand.trim() === "") {
		return [
			{
				code: "BLANK_VERIFICATION_COMMAND",
				message: `${SEQUENCE_VERIFIABLE_UNITS}: Execute attempt names no verification command (state: ${opts.state}); missing verificationCommand: name the unit's verification command (${legal})`,
			},
		];
	}
	return [];
}

/**
 * `test-behaviour-not-implementation`: a Verify attempt must cite the test run
 * covering the changed behavior. Silent on other phases. An absent citation
 * refuses `MISSING_TEST_RUN_ID` and a present-but-blank one
 * `BLANK_TEST_RUN_ID`, unless the caller passes the explicit grandfathering
 * escape `allowAbsentTestRunId`.
 */
export function verifyTestCitationRefusals(
	input: AttemptGateCheck,
	opts: { state: string },
): readonly CodedRefusal[] {
	if (input.phase !== "Verify") return [];
	if (input.testRunId === undefined) {
		if (input.allowAbsentTestRunId === true) return [];
		return [
			{
				code: "MISSING_TEST_RUN_ID",
				message: `${TEST_BEHAVIOUR_NOT_IMPLEMENTATION}: Verify attempt cites no test run (state: ${opts.state}); missing testRunId: cite the test run covering the changed behavior (legal: attempt(Verify) with testRunId)`,
			},
		];
	}
	if (input.testRunId.trim() === "") {
		return [
			{
				code: "BLANK_TEST_RUN_ID",
				message: `${TEST_BEHAVIOUR_NOT_IMPLEMENTATION}: Verify attempt cites no test run (state: ${opts.state}); missing testRunId: cite the test run covering the changed behavior (legal: attempt(Verify) with testRunId)`,
			},
		];
	}
	return [];
}
