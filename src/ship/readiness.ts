// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The ship-readiness oracle (Ultrathink 40 feature 25): one pre-merge
 * verdict that combines the five states a merge actually depends on
 * — the review gate's score, CI, the findings ledger, the round
 * budget, and the Realm binding status — into a single READY /
 * NOT READY answer with the blockers and warnings named. Before this
 * module those states were printed in five different places on the
 * verdict comment (and the binding status nowhere), and "can this
 * merge?" had to be assembled by a reader under time pressure.
 *
 * The oracle is a pure combiner over caller-supplied state: it
 * fetches nothing and fabricates nothing. A state the caller cannot
 * supply is passed as `unknown` and treated fail-closed for CI and
 * the gate (an unverifiable merge is not a ready merge) and as a
 * warning for the binding, whose posture is an estate-level ruling
 * (Realm is currently OFF by owner ruling; an oracle that blocked
 * every merge on that would be crying wolf, and one that hid it
 * would be lying — so it is recorded as a warning, never a pass).
 * The verdict is advisory record: it is rendered on the verdict
 * comment next to the score and changes no gate behaviour.
 */
import { escapeInlineText } from "./finding-clusters.ts";
import { GREPTILE_MAX_SCORE } from "./types.ts";

export interface ReadinessInputs {
	/** The review gate: the incumbent score against the merge threshold. */
	gate: { score: number | null; threshold: number };
	/** CI rollup for the head being judged. */
	ci: {
		state: "green" | "red" | "pending" | "unknown";
		failingChecks: readonly string[];
	};
	/** The findings ledger, counted on scoring openness. */
	ledger: { openBlockers: number; openMajors: number; openTotal: number };
	/** The fix-loop round budget: used against the cap. */
	budget: { roundsUsed: number; maxRounds: number };
	/**
	 * Executable acceptance criteria (feature 9), when the caller has
	 * compiled and evaluated them: failing checks block; checks that
	 * were never run warn — a gate does not certify what it has not
	 * seen. Absent entirely when the spec carried no criteria.
	 */
	acceptance?: { total: number; passing: number; failing: number; unrun: number };
	/** Realm binding status for the workspace, as declared by the caller. */
	binding: { status: "pass" | "fail" | "off" | "unknown" };
}

export interface ReadinessVerdict {
	ready: boolean;
	blockers: string[];
	warnings: string[];
}

/** Combines the five states into one readiness verdict. Pure and deterministic. */
export function assessReadiness(input: ReadinessInputs): ReadinessVerdict {
	const blockers: string[] = [];
	const warnings: string[] = [];
	if (input.gate.score === null) {
		blockers.push("no gate score recorded for this head");
	} else if (input.gate.score < input.gate.threshold) {
		blockers.push(
			`gate score ${input.gate.score}/${GREPTILE_MAX_SCORE} is below the merge threshold ${input.gate.threshold}/${GREPTILE_MAX_SCORE}`,
		);
	}
	switch (input.ci.state) {
		case "red":
			// Check names come from the rollup — untrusted strings in
			// a bot-authored comment, escaped like every other
			// rendered name in this codebase.
			blockers.push(
				input.ci.failingChecks.length > 0
					? `CI failing: ${input.ci.failingChecks.slice(0, 3).map(escapeInlineText).join(", ")}${input.ci.failingChecks.length > 3 ? ` (+${input.ci.failingChecks.length - 3} more)` : ""}`
					: "CI failing",
			);
			break;
		case "pending":
			blockers.push("CI has not settled for this head");
			break;
		case "unknown":
			blockers.push("CI state could not be verified for this head");
			break;
		case "green":
			break;
	}
	if (input.ledger.openBlockers > 0) {
		blockers.push(`${input.ledger.openBlockers} blocker finding(s) still open on the ledger`);
	}
	if (input.acceptance) {
		if (input.acceptance.failing > 0) {
			blockers.push(`${input.acceptance.failing} acceptance check(s) failing`);
		}
		if (input.acceptance.unrun > 0) {
			warnings.push(`${input.acceptance.unrun} acceptance check(s) not yet run`);
		}
	}

	if (input.budget.roundsUsed >= input.budget.maxRounds && input.ledger.openTotal > 0) {
		blockers.push(
			`round budget exhausted (${input.budget.roundsUsed}/${input.budget.maxRounds}) with ${input.ledger.openTotal} finding(s) still open`,
		);
	}
	if (input.binding.status === "fail") {
		blockers.push("Realm binding check failed for this workspace");
	}
	if (input.ledger.openMajors > 0) {
		warnings.push(`${input.ledger.openMajors} major finding(s) still open on the ledger`);
	}
	if (
		input.budget.maxRounds > 0 &&
		input.budget.roundsUsed < input.budget.maxRounds &&
		input.budget.roundsUsed >= Math.ceil(input.budget.maxRounds * 0.8)
	) {
		warnings.push(
			`round budget nearly exhausted (${input.budget.roundsUsed}/${input.budget.maxRounds})`,
		);
	}
	if (input.binding.status === "off") {
		warnings.push("Realm binding is OFF (estate posture; recorded, not gated)");
	} else if (input.binding.status === "unknown") {
		warnings.push("Realm binding status not declared for this run");
	}
	return { ready: blockers.length === 0, blockers, warnings };
}

/** One-line rendering of the verdict for the verdict comment. */
export function renderReadinessLine(verdict: ReadinessVerdict): string {
	if (verdict.ready) {
		const warnings =
			verdict.warnings.length > 0 ? ` Warnings: ${verdict.warnings.join("; ")}.` : "";
		return `**Ship readiness:** READY.${warnings}`;
	}
	const warnings = verdict.warnings.length > 0 ? ` Warnings: ${verdict.warnings.join("; ")}.` : "";
	return `**Ship readiness:** NOT READY — blockers: ${verdict.blockers.join("; ")}.${warnings}`;
}
