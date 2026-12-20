// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Escalation receipts (feature 14, SPE-51436) against the pre-recorded
 * corpus: the run's escalations are known independently of this module —
 * the guardrail record fixes exactly 2 new Wonder escalations (C07, C08)
 * and one sticky continuation (C14, tracing to C07's record). The ledger
 * must file exactly those two receipts, each fully populated, and C14
 * must trace through the ledger to C07's receipt without filing its own.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_ROUTER_CONFIG } from "./config.ts";
import corpusCases from "./corpus-cases.json";
import { runCorpus, type CorpusCase } from "./corpus.ts";
import { EscalationReceiptLedger, receiptFromDecision } from "./escalation-receipts.ts";
import type { RoutingDecision } from "./types.ts";

const cases = corpusCases as unknown as CorpusCase[];
const decisions = runCorpus(cases);

describe("escalation receipts over the pre-recorded corpus", () => {
	test("receipts == escalations: one per new escalation (C07, C08), none for any other case", () => {
		const ledger = new EscalationReceiptLedger();
		const filed = ledger.recordAll(decisions.values());
		const escalations = [...decisions.values()].filter((d) => d.escalation !== undefined);
		expect(escalations.map((d) => d.id)).toEqual(["C07", "C08"]);
		expect(filed.map((r) => r.decisionId)).toEqual(["C07", "C08"]);
		expect(ledger.size).toBe(escalations.length);
		expect(ledger.list().map((r) => r.id)).toEqual(["rcpt-esc-C07", "rcpt-esc-C08"]);
	});

	test("each receipt is fully populated from its creating decision", () => {
		const ledger = new EscalationReceiptLedger();
		ledger.recordAll(decisions.values());
		for (const receipt of ledger.list()) {
			const decision = decisions.get(receipt.decisionId)!;
			expect(receipt.escalationId).toBe(decision.escalation!.id);
			expect(receipt.at).toBe(decision.escalation!.at);
			expect(receipt.tier).toBe("high");
			expect(receipt.modelLabel).toBe(DEFAULT_ROUTER_CONFIG.tiers.high.label);
			expect(receipt.model).toBe(DEFAULT_ROUTER_CONFIG.tiers.high.model);
			expect(receipt.modelLabel).toBe(decision.modelLabel);
			expect(receipt.model).toBe(decision.model);
			expect(receipt.decidingClassifier).toBe(decision.decidingClassifier);
			expect(receipt.signals).toEqual(decision.signals);
			expect(receipt.signals.classifierTier).toBe("high");
			expect(receipt.signals.confidenceScore).not.toBeNull();
			expect(receipt.signals.confidenceScore!).toBeLessThanOrEqual(
				DEFAULT_ROUTER_CONFIG.adverseConfidenceAt,
			);
			expect(receipt.reasoning).toBe(decision.reasoning);
			expect(receipt.reasoning.length).toBeGreaterThan(0);
			expect(receipt.outcome).toBe("escalated");
		}
	});

	test("a sticky continuation files no receipt and traces to the original through the ledger", () => {
		const c14 = decisions.get("C14")!;
		expect(c14.stickinessOverride).toBe(true);
		expect(c14.escalation).toBeUndefined();
		expect(receiptFromDecision(c14)).toBeUndefined();
		const ledger = new EscalationReceiptLedger();
		ledger.recordAll(decisions.values());
		const traced = ledger.forEscalation(c14.escalationId!);
		expect(traced?.decisionId).toBe("C07");
		expect(traced?.escalationId).toBe(decisions.get("C07")!.escalation!.id);
	});

	test("a non-escalation decision files no receipt", () => {
		const plain = [...decisions.values()].find((d) => d.tier !== "high")!;
		expect(receiptFromDecision(plain)).toBeUndefined();
		const ledger = new EscalationReceiptLedger();
		expect(ledger.record(plain)).toBeUndefined();
		expect(ledger.size).toBe(0);
	});

	test("recording the same escalation twice files it once", () => {
		const c07 = decisions.get("C07")!;
		const ledger = new EscalationReceiptLedger();
		const first = ledger.record(c07);
		const second = ledger.record(c07);
		expect(first).toBeDefined();
		expect(second).toBe(first);
		expect(ledger.size).toBe(1);
	});

	test("an incoherent escalation record — one that disagrees with its decision — files no receipt", () => {
		const c07 = decisions.get("C07")!;
		// The escalation names a different creating decision.
		const mismatched: RoutingDecision = {
			...c07,
			escalation: { ...c07.escalation!, decisionId: "SOMEONE-ELSE" },
		};
		expect(receiptFromDecision(mismatched)).toBeUndefined();
		// The decision does not name the escalation back.
		const unreciprocated: RoutingDecision = { ...c07, escalationId: "esc-OTHER" };
		expect(receiptFromDecision(unreciprocated)).toBeUndefined();
		// An escalation record riding a non-high or sticky-shaped decision
		// is grafted, not issued: the router creates records only on a new
		// high-tier, non-sticky turn.
		expect(receiptFromDecision({ ...c07, tier: "medium" })).toBeUndefined();
		expect(receiptFromDecision({ ...c07, stickinessOverride: true })).toBeUndefined();
		const ledger = new EscalationReceiptLedger();
		expect(ledger.record(mismatched)).toBeUndefined();
		expect(ledger.size).toBe(0);
	});
});
