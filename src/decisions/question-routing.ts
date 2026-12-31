// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Decision cost routing (Ultrathink 40 feature 11). Pure: no I/O,
 * deterministic.
 *
 * Not every decision question deserves a frontier model. A
 * question's BLAST RADIUS — what breaks, for how long, and whether
 * it can be undone — decides its route:
 *
 *   - HIGH blast radius: escalates to the frontier decision path
 *     (Jev/frontier). The cost is justified by the consequence.
 *   - Anything else: takes its LOGGED DEFAULT — the default the
 *     question carries — and the routing record says so. No model
 *     is spent on a question whose wrong answer is cheap to undo.
 *
 * The routing itself is auditable: every question produces a
 * routing record naming the signals that scored it, the route it
 * took, and (for defaulted questions) the default it took. A
 * routing nobody can read back is a routing nobody can trust.
 *
 * Signals are DECLARED by the calling programme — this module
 * cannot attest them, and does not pretend to. The accountability
 * surface is the routing record itself: a caller that declares
 * "easily corrected" for an irreversible act writes that claim
 * into its own audit log, next to the route it bought. The hard
 * floor (irreversible / standing-rule changes) exists so the two
 * costliest lies cannot buy a default at any declared discount.
 */

export type BlastRadius = "high" | "medium" | "low";

export interface QuestionSignals {
	/** The decision, once taken, cannot be undone (a merge to main, a send, a spend). */
	irreversible: boolean;
	/** The decision spends money or consumes a scarce budget. */
	spendsMoney: boolean;
	/** The decision binds other programmes/repos, not just this one. */
	crossProgramme: boolean;
	/** The decision changes a standing rule, gate or safety parameter. */
	changesStandingRule: boolean;
	/** The decision is on the critical path: work waits on it. */
	blocking: boolean;
	/** A wrong answer is detectable and correctable within the same run. */
	easilyCorrected: boolean;
}

export interface DecisionQuestion {
	questionKey: string;
	question: string;
	/** The answer taken when the question is not escalated. Every routable question carries one. */
	defaultAnswer: string;
	signals: QuestionSignals;
}

export interface RoutingRecord {
	questionKey: string;
	blastRadius: BlastRadius;
	route: "frontier" | "logged-default";
	/** The signals that fired, named — the audit trail for the score. */
	firedSignals: string[];
	/** Set when the route is logged-default: the default that was taken. */
	defaultTaken?: string;
	auditLine: string;
}

const SIGNAL_LABELS: {
	key: keyof QuestionSignals;
	label: string;
	weight: number;
	hard?: boolean;
}[] = [
	{ key: "irreversible", label: "irreversible", weight: 3, hard: true },
	{ key: "changesStandingRule", label: "changes a standing rule or gate", weight: 3, hard: true },
	{ key: "spendsMoney", label: "spends money", weight: 2 },
	{ key: "crossProgramme", label: "binds other programmes", weight: 2 },
	{ key: "blocking", label: "blocks waiting work", weight: 1 },
	{ key: "easilyCorrected", label: "easily corrected", weight: -2 },
];

/** Score a question's blast radius from its declared signals. */
export function blastRadius(signals: QuestionSignals): { radius: BlastRadius; fired: string[] } {
	let score = 0;
	let hardFired = false;
	const fired: string[] = [];
	for (const { key, label, weight, hard } of SIGNAL_LABELS) {
		if (signals[key]) {
			score += weight;
			fired.push(label);
			if (hard) hardFired = true;
		}
	}
	// HARD FLOOR: an irreversible act or a standing-rule change is
	// high blast radius BY KIND — the "easily corrected" discount
	// may soften arithmetic on soft signals, but it can never talk
	// a hard-gated question down to a logged default. (An act that
	// is truly both irreversible and easily corrected is a
	// contradiction in the signals; the floor resolves it toward
	// the frontier, which is the safe direction.)
	const radius: BlastRadius = hardFired || score >= 3 ? "high" : score >= 1 ? "medium" : "low";
	return { radius, fired };
}

/**
 * Route one decision question. High blast radius escalates; the
 * rest take their logged default. The record is the audit: signals,
 * route, and the default taken when one was.
 */
export function routeQuestion(question: DecisionQuestion): RoutingRecord {
	const { radius, fired } = blastRadius(question.signals);
	if (radius === "high") {
		return {
			questionKey: question.questionKey,
			blastRadius: radius,
			route: "frontier",
			firedSignals: fired,
			auditLine: `routing: ${question.questionKey} scored HIGH blast radius (${fired.join(", ")}) — escalated to the frontier decision path`,
		};
	}
	return {
		questionKey: question.questionKey,
		blastRadius: radius,
		route: "logged-default",
		firedSignals: fired,
		defaultTaken: question.defaultAnswer,
		auditLine: `routing: ${question.questionKey} scored ${radius.toUpperCase()} blast radius (${fired.length > 0 ? fired.join(", ") : "no signals fired"}) — logged default taken, no model spent`,
	};
}
