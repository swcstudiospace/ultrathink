// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Escalation receipts (feature 14, SPE-51436): one durable, self-contained
 * record per NEW Wonder escalation, filed from the decision that created
 * the escalation record.
 *
 * A receipt answers, without replaying the router: which decision
 * escalated, which escalation record it created, when, at which tier and
 * model, which classifier decided it, from which signals, and with what
 * reasoning. Sticky continuations create no receipt — they inherit an
 * escalation, and they trace to the original through
 * `EscalationReceiptLedger.forEscalation` (their `escalationId` names the
 * receipt's escalation). A two-signal agreement downgraded by budget
 * creates no escalation record in the router, so it files no receipt:
 * `outcome` is the escalation that took effect, never a downgrade.
 *
 * This module is pure, like the rest of the router core: no fs, no clock,
 * no randomness. Hosts file the receipts (the corpus script writes them
 * beside its report); ids are derived from the escalation id, so the same
 * decision always files the same receipt.
 */
import type {
	DecidingClassifier,
	RouterTier,
	RoutingDecision,
	RoutingSignals,
} from "./types.ts";

/** The disposition a receipt records: the escalation took effect and the turn was served at the escalated tier. */
export type EscalationOutcome = "escalated";

/** One NEW Wonder escalation, as filed from its creating decision. */
export interface EscalationReceipt {
	/** Receipt id, derived from the escalation id (`rcpt-<escalationId>`): stable across replays of the same run. */
	id: string;
	/** The decision that created the escalation. */
	decisionId: string;
	/** The escalation record's id (`esc-<decisionId>` on router-issued decisions). */
	escalationId: string;
	/** When the escalation was created (the escalation record's `at`, ms epoch). */
	at: number;
	/** The tier the turn was escalated to (always "high" on a coherent escalation). */
	tier: RouterTier;
	/** Human label of the serving model, e.g. "Muse Wonder". */
	modelLabel: string;
	/** Omp selector spec of the serving model. */
	model: string;
	decidingClassifier: DecidingClassifier;
	/** The signals the decision was made from, as persisted on the decision record. */
	signals: RoutingSignals;
	/** The decision's recorded reasoning. */
	reasoning: string;
	outcome: EscalationOutcome;
}

/**
 * Builds the receipt for a decision, or undefined when the decision did
 * not itself create an escalation. Coherence is checked, not assumed
 * (the router core's fail-closed posture): the escalation must be the
 * decision's own — its `decisionId` names this decision, the decision's
 * `escalationId` names it back, the turn actually landed on the high
 * tier, and the decision is not a sticky continuation (a continuation
 * carries an inherited `escalationId` and never an `escalation` of its
 * own; one that nevertheless presents a record is grafted, not issued).
 */
export function receiptFromDecision(decision: RoutingDecision): EscalationReceipt | undefined {
	const escalation = decision.escalation;
	if (!escalation) return undefined;
	if (decision.tier !== "high") return undefined;
	if (decision.stickinessOverride) return undefined;
	if (escalation.decisionId !== decision.id) return undefined;
	if (decision.escalationId !== escalation.id) return undefined;
	return {
		id: `rcpt-${escalation.id}`,
		decisionId: decision.id,
		escalationId: escalation.id,
		at: escalation.at,
		tier: decision.tier,
		modelLabel: decision.modelLabel,
		model: decision.model,
		decidingClassifier: decision.decidingClassifier,
		signals: decision.signals,
		reasoning: decision.reasoning,
		outcome: "escalated",
	};
}

/**
 * A pure collector for escalation receipts, in filing order. Recording a
 * decision with no new escalation files nothing; recording the same
 * escalation twice files it once (the first receipt stands), so a host
 * may record every decision it sees without tracking which it filed.
 */
export class EscalationReceiptLedger {
	readonly #receipts: EscalationReceipt[] = [];
	readonly #byEscalationId = new Map<string, EscalationReceipt>();

	/** Files the decision's receipt when it created a new escalation; returns the filed (or already-filed) receipt, else undefined. */
	record(decision: RoutingDecision): EscalationReceipt | undefined {
		const receipt = receiptFromDecision(decision);
		if (!receipt) return undefined;
		const existing = this.#byEscalationId.get(receipt.escalationId);
		if (existing) return existing;
		this.#byEscalationId.set(receipt.escalationId, receipt);
		this.#receipts.push(receipt);
		return receipt;
	}

	/** Records every decision in order; returns the receipts filed by this call. */
	recordAll(decisions: Iterable<RoutingDecision>): EscalationReceipt[] {
		const filed: EscalationReceipt[] = [];
		for (const decision of decisions) {
			const before = this.#receipts.length;
			this.record(decision);
			if (this.#receipts.length > before) filed.push(this.#receipts[this.#receipts.length - 1]!);
		}
		return filed;
	}

	/** The receipt an escalation traces to — the lookup a sticky continuation's `escalationId` resolves through. */
	forEscalation(escalationId: string): EscalationReceipt | undefined {
		return this.#byEscalationId.get(escalationId);
	}

	/** All filed receipts, in filing order. */
	list(): readonly EscalationReceipt[] {
		return this.#receipts;
	}

	get size(): number {
		return this.#receipts.length;
	}
}
