// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { createBudgetLedger, DEFAULT_LOOP_BUDGET } from "./budgets.ts";

describe("budget accounting math", () => {
	test("token total is input+output+cache over tokenLimit", () => {
		const ledger = createBudgetLedger();
		// 100k of 250k default = 0.4 -> ok, no warn.
		const signal = ledger.recordSpend("rt", "node", {
			inputTokens: 50_000,
			outputTokens: 30_000,
			cacheTokens: 20_000,
		});
		expect(signal).toEqual({ kind: "ok" });
		expect(ledger.getSpend("rt", "node")).toEqual({
			inputTokens: 50_000,
			outputTokens: 30_000,
			cacheTokens: 20_000,
			costUsd: 0,
		});
	});

	test("spend accumulates across calls", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 10 });
		ledger.recordSpend("rt", "n", { outputTokens: 20, costUsd: 1.5 });
		expect(ledger.getSpend("rt", "n")).toEqual({
			inputTokens: 10,
			outputTokens: 20,
			cacheTokens: 0,
			costUsd: 1.5,
		});
	});

	test("ratio is the max of token and cost ratios (cost drives)", () => {
		const ledger = createBudgetLedger();
		// Cost $9 of $10 = 0.9 warns even though tokens are ~0.
		const signal = ledger.recordSpend("rt", "n", { costUsd: 9 });
		expect(signal.kind).toBe("warn80");
		if (signal.kind === "warn80") {
			expect(signal.usageRatio).toBeCloseTo(0.9, 10);
		}
	});

	test("ratio is the max of token and cost ratios (tokens drive)", () => {
		const ledger = createBudgetLedger();
		// 200k of 250k = 0.8 warns; cost $1 of $10 = 0.1 does not.
		const signal = ledger.recordSpend("rt", "n", {
			inputTokens: 200_000,
			costUsd: 1,
		});
		expect(signal.kind).toBe("warn80");
		if (signal.kind === "warn80") {
			expect(signal.usageRatio).toBeCloseTo(0.8, 10);
		}
	});

	test("custom budget narrows the limit", () => {
		const ledger = createBudgetLedger();
		const signal = ledger.recordSpend("rt", "n", { inputTokens: 80 }, { tokenLimit: 100 });
		expect(signal.kind).toBe("warn80");
		expect(ledger.getBudget("rt", "n").tokenLimit).toBe(100);
	});
});

describe("warn80 fires once per (runtime,node)", () => {
	test("second crossing returns ok", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { inputTokens: 200_000 }).kind).toBe("warn80");
		expect(ledger.recordSpend("rt", "n", { inputTokens: 10_000 }).kind).toBe("ok");
		expect(ledger.recordSpend("rt", "n", { inputTokens: 1_000 }).kind).toBe("ok");
	});

	test("jump straight past warn still warns once, then ok below block", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { inputTokens: 225_000 }).kind).toBe("warn80");
		expect(ledger.recordSpend("rt", "n", { inputTokens: 1 }).kind).toBe("ok");
	});
});

describe("block100 fires once per (runtime,node)", () => {
	test("first reaching 1.0 blocks, repeats return ok", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { inputTokens: 200_000 }).kind).toBe("warn80");
		const blocked = ledger.recordSpend("rt", "n", { inputTokens: 50_000 });
		expect(blocked.kind).toBe("block100");
		if (blocked.kind === "block100") {
			expect(blocked.usageRatio).toBeCloseTo(1.0, 10);
		}
		expect(ledger.recordSpend("rt", "n", { inputTokens: 50_000 }).kind).toBe("ok");
	});

	test("jump straight to 100% blocks without a prior warn", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { inputTokens: 250_000 }).kind).toBe("block100");
		expect(ledger.recordSpend("rt", "n", { inputTokens: 1 }).kind).toBe("ok");
	});

	test("cost reaching 100% blocks", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { costUsd: 10 }).kind).toBe("block100");
	});
});

describe("node isolation", () => {
	test("warn/block on one node leaves other nodes and runtimes unaffected", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "hot", { inputTokens: 250_000 }).kind).toBe("block100");
		// Same runtime, different node: fresh counters, loop-default budget.
		expect(ledger.getSpend("rt", "cold")).toEqual({
			inputTokens: 0,
			outputTokens: 0,
			cacheTokens: 0,
			costUsd: 0,
		});
		expect(ledger.recordSpend("rt", "cold", { inputTokens: 1 }).kind).toBe("ok");
		// Same node id, different runtime: isolated too.
		expect(ledger.recordSpend("other-rt", "hot", { inputTokens: 1 }).kind).toBe("ok");
		// Blocked node stays blocked-silent (ok) while the cold node can still warn.
		expect(ledger.recordSpend("rt", "hot", { inputTokens: 1 }).kind).toBe("ok");
		expect(ledger.recordSpend("rt", "cold", { inputTokens: 199_999 }).kind).toBe("warn80");
	});
});

describe("budget defaults merge", () => {
	test("DEFAULT_LOOP_BUDGET is the locked loop default", () => {
		expect(DEFAULT_LOOP_BUDGET).toEqual({
			tokenLimit: 250_000,
			costLimitUsd: 10,
			modelClass: "default",
		});
	});

	test("untouched node returns the loop default", () => {
		const ledger = createBudgetLedger();
		expect(ledger.getBudget("rt", "fresh")).toEqual(DEFAULT_LOOP_BUDGET);
	});

	test("partial budget merges over the default and persists", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 1 }, { tokenLimit: 1_000 });
		expect(ledger.getBudget("rt", "n")).toEqual({
			tokenLimit: 1_000,
			costLimitUsd: 10,
			modelClass: "default",
		});
		// Later spend without a budget keeps the stored override.
		ledger.recordSpend("rt", "n", { inputTokens: 1 });
		expect(ledger.getBudget("rt", "n").tokenLimit).toBe(1_000);
	});

	test("modelClass override merges, other fields stay default", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", {}, { modelClass: "reasoning" });
		expect(ledger.getBudget("rt", "n")).toEqual({
			tokenLimit: 250_000,
			costLimitUsd: 10,
			modelClass: "reasoning",
		});
	});

	test("getSpend/getBudget return copies, not live references", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 5 }, { tokenLimit: 100 });
		const spend = ledger.getSpend("rt", "n");
		spend.inputTokens = 999_999;
		expect(ledger.getSpend("rt", "n").inputTokens).toBe(5);
		const budget = ledger.getBudget("rt", "n");
		budget.tokenLimit = 1;
		expect(ledger.getBudget("rt", "n").tokenLimit).toBe(100);
	});
});

describe("fallback list", () => {
	test("records and lists fallbacks per runtime in order", () => {
		const ledger = createBudgetLedger();
		ledger.recordFallback("rt", "a", "prov-x", "credits");
		ledger.recordFallback("rt", "b", "prov-y", "timeout");
		ledger.recordFallback("rt", "a", "prov-z", "upstream");
		expect(ledger.listFallbacks("rt")).toEqual([
			{ nodeId: "a", provider: "prov-x", reason: "credits" },
			{ nodeId: "b", provider: "prov-y", reason: "timeout" },
			{ nodeId: "a", provider: "prov-z", reason: "upstream" },
		]);
	});

	test("runtimes are isolated and empty runtimes list empty", () => {
		const ledger = createBudgetLedger();
		ledger.recordFallback("rt-1", "a", "p", "credits");
		expect(ledger.listFallbacks("rt-2")).toEqual([]);
		expect(ledger.listFallbacks("rt-1")).toHaveLength(1);
	});
});

describe("summarizeNode shapes", () => {
	test("untouched node reports loop-default source with zero actual", () => {
		const ledger = createBudgetLedger();
		expect(ledger.summarizeNode("rt", "fresh")).toEqual({
			budgeted: DEFAULT_LOOP_BUDGET,
			actual: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0 },
			ratio: 0,
			source: "loop-default",
		});
	});

	test("recorded node reports budgeted vs actual with ratio and recorded source", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 100_000, costUsd: 5 });
		const summary = ledger.summarizeNode("rt", "n");
		expect(summary.source).toBe("recorded");
		expect(summary.budgeted).toEqual(DEFAULT_LOOP_BUDGET);
		expect(summary.actual).toEqual({
			inputTokens: 100_000,
			outputTokens: 0,
			cacheTokens: 0,
			costUsd: 5,
		});
		// max(100k/250k = 0.4, 5/10 = 0.5)
		expect(summary.ratio).toBeCloseTo(0.5, 10);
	});

	test("summary honors a custom budget", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 50 }, { tokenLimit: 100, modelClass: "fast" });
		const summary = ledger.summarizeNode("rt", "n");
		expect(summary.budgeted.tokenLimit).toBe(100);
		expect(summary.budgeted.modelClass).toBe("fast");
		expect(summary.ratio).toBeCloseTo(0.5, 10);
		expect(summary.source).toBe("recorded");
	});
});

describe("budget events and extensions (UT-9)", () => {
	test("warn, block, and fallback land in the event history in order, once per crossing", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 800 }, { tokenLimit: 1000 });
		ledger.recordSpend("rt", "n", { inputTokens: 10 }, { tokenLimit: 1000 });
		ledger.recordFallback("rt", "n", "grok", "timeout");
		ledger.recordSpend("rt", "n", { inputTokens: 300 }, { tokenLimit: 1000 });
		ledger.recordSpend("rt", "n", { inputTokens: 10 }, { tokenLimit: 1000 });
		expect(ledger.listBudgetEvents("rt")).toEqual([
			{ nodeId: "n", kind: "warn80", usageRatio: 0.8 },
			{ nodeId: "n", kind: "fallback", provider: "grok", reason: "timeout" },
			{ nodeId: "n", kind: "block100", usageRatio: 1.11 },
		]);
		expect(ledger.listBudgetEvents("other")).toEqual([]);
	});

	test("extendBudget raises the budget, recomputes the ratio, and records the extension", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 1000 }, { tokenLimit: 1000 });
		const after = ledger.extendBudget("rt", "n", { tokenLimit: 2000 });
		expect(after.tokenLimit).toBe(2000);
		expect(ledger.summarizeNode("rt", "n").ratio).toBeCloseTo(0.5, 10);
		expect(ledger.listBudgetEvents("rt").at(-1)).toEqual({
			nodeId: "n",
			kind: "extension",
			usageRatio: 0.5,
		});
	});

	test("a changed limit is a new budget version: crossings of the new limit signal again", () => {
		const ledger = createBudgetLedger();
		expect(ledger.recordSpend("rt", "n", { inputTokens: 1000 }, { tokenLimit: 1000 }).kind).toBe(
			"block100",
		);
		ledger.extendBudget("rt", "n", { tokenLimit: 2000 });
		expect(ledger.recordSpend("rt", "n", { inputTokens: 700 }).kind).toBe("warn80");
		expect(ledger.recordSpend("rt", "n", { inputTokens: 400 }).kind).toBe("block100");
	});

	test("an extension that changes no limit keeps the latches", () => {
		const ledger = createBudgetLedger();
		ledger.recordSpend("rt", "n", { inputTokens: 1000 }, { tokenLimit: 1000 });
		ledger.extendBudget("rt", "n", { tokenLimit: 1000 });
		expect(ledger.recordSpend("rt", "n", { inputTokens: 10 }).kind).toBe("ok");
	});
});
