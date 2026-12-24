// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildGuardrailReport,
	RouterAccounting,
	type BucketTotals,
	type WonderTrace,
} from "./accounting.ts";
import { DEFAULT_ROUTER_CONFIG } from "./config.ts";
import { routeTurn } from "./router.ts";
import type { ClassifierOutcome } from "./types.ts";

const cfg = DEFAULT_ROUTER_CONFIG;
const ok = (
	tier: "high" | "medium" | "low",
	confidenceScore: number | null,
): ClassifierOutcome => ({
	status: "ok",
	tier,
	confidenceScore,
});

describe("accounting", () => {
	test("turns and tokens accumulate per tier, model and deciding classifier", () => {
		const accounting = new RouterAccounting();
		accounting.record(routeTurn({ prompt: "a", classifier: ok("high", 0.1) }, cfg, { id: "a" }), {
			inputTokens: 100,
			outputTokens: 50,
		});
		accounting.record(
			routeTurn({ prompt: "b", classifier: { status: "unavailable" } }, cfg, { id: "b" }),
			{ inputTokens: 10, outputTokens: 5 },
		);
		const totals = accounting.totals();
		const highBucket: BucketTotals = totals.byTier.high;
		expect(totals.turns).toBe(2);
		expect(highBucket.turns).toBe(1);
		expect(totals.byTier.high.inputTokens).toBe(100);
		expect(totals.byModel["Muse Wonder"]?.turns).toBe(1);
		expect(totals.byClassifier["classifier+confidence"]?.turns).toBe(1);
	});

	test("F-4: re-recording under one id with changed escalation confidence/timestamp is divergent", () => {
		const accounting = new RouterAccounting();
		const d = routeTurn({ prompt: "a", classifier: ok("high", 0.1) }, cfg, { id: "div1" });
		accounting.record(d);
		accounting.record({
			...d,
			timestamp: d.timestamp + 1,
			escalation: d.escalation ? { ...d.escalation, confidenceScore: 0.99 } : d.escalation,
		});
		expect(accounting.guardrail().violations.some((v) => v.includes("div1"))).toBe(true);
	});

	test("F-4: '|'-shifted fields cannot collide under the divergence key", () => {
		const accounting = new RouterAccounting();
		const genuine = routeTurn({ prompt: "a", classifier: ok("high", 0.1) }, cfg, { id: "pipe1" });
		accounting.record({ ...genuine, model: "x|y", modelLabel: "z" });
		accounting.record({ ...genuine, model: "x", modelLabel: "y|z" });
		expect(accounting.guardrail().violations.some((v) => v.includes("pipe1"))).toBe(true);
		expect(accounting.decisions[0]?.model).toBe("x");
	});

	test("recording the same decision twice does not double-count the turn", () => {
		const accounting = new RouterAccounting();
		const d = routeTurn({ prompt: "a", classifier: { status: "unavailable" } }, cfg, { id: "a" });
		accounting.record(d);
		accounting.record(d, { inputTokens: 7 });
		expect(accounting.totals().turns).toBe(1);
		expect(accounting.totals().inputTokens).toBe(7);
	});
});

describe("guardrail", () => {
	test("every Wonder turn traces to its escalation record; shares are computed", () => {
		const accounting = new RouterAccounting();
		const wonder = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, cfg, { id: "w1" });
		const sticky = routeTurn(
			{
				prompt: "log",
				trailingToolResult: true,
				previousDecision: wonder,
				classifier: { status: "unavailable" },
			},
			cfg,
			{ id: "w2" },
		);
		const plain = routeTurn(
			{ prompt: "What is TEI?", classifier: { status: "unavailable" } },
			cfg,
			{ id: "p1" },
		);
		for (const d of [wonder, sticky, plain]) accounting.record(d);
		const report = accounting.guardrail();
		expect(report.newEscalations).toBe(1);
		expect(report.wonderTurns).toBe(2);
		expect(report.newEscalationShare).toBeCloseTo(1 / 3, 10);
		expect(report.violations).toEqual([]);
		const vias: WonderTrace["via"][] = report.traces.map((t) => t.via);
		expect(vias).toEqual(["escalation", "sticky"]);
		const markdown = buildGuardrailReport(accounting, "Guardrail");
		expect(markdown).toContain("w1");
		expect(markdown).toContain("esc-w1");
	});

	test("round-10 F-3: persisted genuine records trace from the records alone", () => {
		const wonder = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, cfg, {
			id: "persist-w1",
		});
		const sticky = routeTurn(
			{
				prompt: "log",
				trailingToolResult: true,
				previousDecision: wonder,
				classifier: { status: "unavailable" },
			},
			cfg,
			{ id: "persist-w2" },
		);
		const accounting = new RouterAccounting();
		accounting.record(JSON.parse(JSON.stringify(wonder)));
		accounting.record(JSON.parse(JSON.stringify(sticky)));
		expect(accounting.guardrail().violations).toEqual([]);
		expect(accounting.guardrail().newEscalations).toBe(1);
	});

	test("round-11 F-5: guardrail trusts the recorded MAC under the effective config only, not the in-process ledger", () => {
		const keyed = { ...cfg, wonderTraceKey: "issuer-secret" };
		const wonder = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, keyed, {
			id: "mac-only-w1",
		});
		const persisted = JSON.parse(JSON.stringify(wonder));
		const wrong = new RouterAccounting({ config: { ...cfg, wonderTraceKey: "other-secret" } });
		wrong.record(persisted);
		expect(wrong.guardrail().violations.length).toBeGreaterThan(0);
		const right = new RouterAccounting({ config: keyed });
		right.record(JSON.parse(JSON.stringify(wonder)));
		expect(right.guardrail().violations).toEqual([]);
	});

	test("an escalation with a non-adverse or non-finite confidence score is a violation", () => {
		for (const [id, score] of [
			["bad-high", 0.99],
			["bad-nan", Number.NaN],
		] as const) {
			const accounting = new RouterAccounting();
			const base = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, cfg, { id });
			accounting.record({
				...base,
				escalation: base.escalation
					? { ...base.escalation, confidenceScore: score }
					: base.escalation,
			});
			const report = accounting.guardrail();
			expect(report.violations.length).toBeGreaterThan(0);
			expect(report.violations[0]).toContain(id);
		}
	});

	test("the adverse threshold is configurable on the accounting", () => {
		const accounting = new RouterAccounting({ adverseConfidenceAt: 0.95 });
		const wideCfg = { ...cfg, adverseConfidenceAt: 0.95 };
		accounting.record(
			routeTurn({ prompt: "hard", classifier: ok("high", 0.9) }, wideCfg, { id: "ok95" }),
		);
		expect(accounting.guardrail().violations).toEqual([]);
	});

	test("F-5/F-6: custom Wonder config traces clean; forged heir without linkage violates", () => {
		const custom = {
			...cfg,
			tiers: { ...cfg.tiers, high: { label: "Custom Wonder", model: "custom/wonder-1" } },
		};
		const accounting = new RouterAccounting({ config: custom });
		const wonder = routeTurn({ prompt: "hard", classifier: ok("high", 0.1) }, custom, {
			id: "cw1",
		});
		const sticky = routeTurn(
			{
				prompt: "log",
				trailingToolResult: true,
				previousDecision: wonder,
				classifier: { status: "unavailable" },
			},
			custom,
			{ id: "cw2" },
		);
		accounting.record(wonder);
		accounting.record(sticky);
		expect(accounting.guardrail().violations).toEqual([]);
		expect(accounting.guardrail(custom).violations).toEqual([]);
		const forged = new RouterAccounting({ config: custom });
		forged.record({ ...sticky, inheritedFromId: "ghost" });
		expect(forged.guardrail().violations.length).toBeGreaterThan(0);
	});

	test("a Wonder turn with no escalation record is a violation", () => {
		const accounting = new RouterAccounting();
		const rogue = {
			...routeTurn({ prompt: "x", classifier: { status: "unavailable" } }, cfg, { id: "rogue" }),
			// A Wonder turn in every other respect: only the escalation record is missing.
			tier: "high" as const,
			phase: "planning" as const,
			model: cfg.tiers.high.model,
			modelLabel: cfg.tiers.high.label,
			escalationId: undefined,
		};
		accounting.record(rogue);
		const report = accounting.guardrail();
		expect(report.wonderTurns).toBe(1);
		expect(report.violations.length).toBe(1);
		expect(report.violations[0]).toContain("rogue");
	});

	test("F-1: a forged record naming another creator cannot self-trace a Wonder turn", () => {
		const accounting = new RouterAccounting();
		const base = routeTurn({ prompt: "hard", classifier: ok("high", 0.2) }, cfg, { id: "forge" });
		accounting.record({
			...base,
			escalation: base.escalation
				? { ...base.escalation, decisionId: "someone-else" }
				: base.escalation,
		});
		const report = accounting.guardrail();
		expect(report.wonderTurns).toBe(1);
		expect(report.traces).toEqual([]);
		expect(report.violations.length).toBeGreaterThan(0);
	});
});
