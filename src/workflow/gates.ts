// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Wave 2 checkable-gate predicates (binding audit: `docs/poteto-gates.md`).
 *
 * Each predicate returns the refusal strings for its rule, in the existing
 * `applyAttempt` / `closeRefusals` string style: every refusal names the
 * SKILL.md rule, the current state, and the legal events / next action, and
 * changes nothing. An empty result means the gate passes. `phase-loop.ts`
 * wires these into its existing gate call sites (`applyAttempt`,
 * `closeRecord` / `closeRefusals`); there is no second gate framework.
 *
 * Migration note: the three evidence inputs (`AuditRecord.evidenceRef`,
 * `ShipConfirmationInput.evidenceRef`, `PhaseAttemptInput.verificationCommand`,
 * `PhaseAttemptInput.testRunId`) are optional, so records and inputs written
 * before the evidence rule stay loadable and still pass (same
 * backward-compat precedent as `OverrideDecision` in `phase-loop.ts`. A gate
 * fires only once evidence is present: present-but-blank or mismatched
 * evidence is refused, fully-absent evidence is grandfathered. Follow-up:
 * once fixtures are migrated, flip the `=== undefined` arms below to refuse
 * and require presence everywhere.
 */

/** SKILL.md rule: Verify against the real artifact before declaring done. */
export const PROVE_IT_WORKS = "prove-it-works";
/** SKILL.md rule: each unit ends in a check; order proves itself. */
export const SEQUENCE_VERIFIABLE_UNITS = "sequence-verifiable-units";
/** SKILL.md rule: tests assert observable behavior. */
export const TEST_BEHAVIOUR_NOT_IMPLEMENTATION = "test-behaviour-not-implementation";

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
 * cases. Fully-absent evidence on both sides is the pre-evidence legacy record
 * and still passes.
 */
export function shipEvidenceRefusals(
	check: ShipEvidenceCheck,
	opts: { state: string },
): readonly string[] {
	const { presented, citedId, inputEvidenceRef, stored } = check;
	if (presented === undefined) return [];
	if (presented.id !== citedId) return [];
	if (stored === undefined) return [];
	const cited = (inputEvidenceRef ?? presented.evidenceRef ?? "").trim();
	const recorded = (stored.evidenceRef ?? "").trim();
	if (recorded === "" && cited === "") return [];
	const legal =
		"legal: confirmShip citing a passing recorded audit with its evidenceRef, or a live owner override";
	if (recorded === "") {
		return [
			`${PROVE_IT_WORKS}: audit ${presented.id} cites evidenceRef ${cited} that was never recorded (state: ${opts.state}); re-record the audit carrying its Verify evidenceRef, then cite it (${legal})`,
		];
	}
	if (cited === "") {
		return [
			`${PROVE_IT_WORKS}: close of audit ${presented.id} strips its recorded evidenceRef (state: ${opts.state}); cite the audit's recorded evidenceRef (${legal})`,
		];
	}
	if (cited !== recorded) {
		return [
			`${PROVE_IT_WORKS}: audit ${presented.id} cites evidenceRef ${cited} but the recorded audit carries ${recorded} (state: ${opts.state}); cite the recorded evidenceRef exactly (${legal})`,
		];
	}
	return [];
}

/** The attempt input half of the Execute / Verify gates. */
export interface AttemptGateCheck {
	phase: string;
	verificationCommand?: string;
	testRunId?: string;
}

/**
 * `sequence-verifiable-units`: an Execute attempt must name the verification
 * command for the unit. Silent on other phases. An omitted command is a
 * pre-gate input and still attempts; a present-but-blank one is refused.
 */
export function executeVerifyCommandRefusals(
	input: AttemptGateCheck,
	opts: { state: string },
): readonly string[] {
	if (input.phase !== "Execute") return [];
	if (input.verificationCommand === undefined) return [];
	if (input.verificationCommand.trim() === "") {
		return [
			`${SEQUENCE_VERIFIABLE_UNITS}: Execute attempt names no verification command (state: ${opts.state}); name the unit's verification command (legal: attempt(Execute) with >=1 complete uplift, 0 unanswered blocking clarifications, and verificationCommand)`,
		];
	}
	return [];
}

/**
 * `test-behaviour-not-implementation`: a Verify attempt must cite the test run
 * covering the changed behavior. Silent on other phases. An omitted citation
 * is a pre-gate input and still attempts; a present-but-blank one is refused.
 */
export function verifyTestCitationRefusals(
	input: AttemptGateCheck,
	opts: { state: string },
): readonly string[] {
	if (input.phase !== "Verify") return [];
	if (input.testRunId === undefined) return [];
	if (input.testRunId.trim() === "") {
		return [
			`${TEST_BEHAVIOUR_NOT_IMPLEMENTATION}: Verify attempt cites no test run (state: ${opts.state}); cite the test run covering the changed behavior (legal: attempt(Verify) with testRunId)`,
		];
	}
	return [];
}
