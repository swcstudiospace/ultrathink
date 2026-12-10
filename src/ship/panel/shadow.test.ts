// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createLedger } from "../../../services/ultrathink/cost/ledger.ts";
import { openStore } from "../../../services/ultrathink/store/store.ts";
import { parsePanelBrief } from "./brief.ts";
import {
	type CostLedger,
	diffFindings,
	perLensPrecision,
	runShadow,
	type ShadowIncumbent,
	type ShadowReport,
	type ShadowSpend,
} from "./shadow.ts";
import type { LensAdapter } from "./waves.ts";

const HEAD = "f".repeat(40);
const SECRET = "shadow-test-secret-minimum";

function brief(lenses: string[] = ["ember", "adversary"]) {
	return parsePanelBrief({
		repo: "o/r",
		pr: 11,
		headSha: HEAD,
		base: "main",
		tier: "T2",
		lenses,
		perPrTokenCeiling: 1_000_000,
		runId: "run-11",
	});
}

function echo(lens: "ember" | "adversary", raws: string[] = [], estimate = 100): LensAdapter {
	return {
		lens,
		estimatedTokens: estimate,
		run: async () => ({
			stageRuns: [{ stage: lens, status: "ran" as const }],
			raws,
		}),
	};
}

describe("diffFindings", () => {
	test("partitions by finding identity", () => {
		const raw = (body: string) => ({
			body,
			severity: "major" as const,
			kind: "correctness" as const,
			provenance: "ember",
		});
		const diff = diffFindings([raw("a"), raw("b")], [raw("b"), raw("c")]);
		expect(diff.agreed).toHaveLength(1);
		expect(diff.panelOnly).toHaveLength(1);
		expect(diff.incumbentOnly).toHaveLength(1);
	});
});

describe("perLensPrecision", () => {
	test("scores precision and recall per lens", () => {
		const raw = (body: string) => ({
			body,
			severity: "major" as const,
			kind: "correctness" as const,
			provenance: "x",
		});
		const byLens = new Map([
			["ember", [raw("a"), raw("b")]],
			["claude", [raw("c")]],
		]);
		const [ember, claude] = perLensPrecision(byLens, [raw("a"), raw("d"), raw("e"), raw("f")]);
		expect(ember).toMatchObject({
			lens: "ember",
			raised: 2,
			matched: 1,
			precision: 0.5,
			recall: 0.25,
		});
		expect(claude).toMatchObject({
			lens: "claude",
			raised: 1,
			matched: 0,
			precision: 0,
			recall: 0,
		});
	});

	test("an empty lens scores perfect precision with zero recall", () => {
		const [lens] = perLensPrecision(new Map([["ember", []]]), []);
		expect(lens).toMatchObject({ precision: 1, recall: 0 });
	});
});

describe("runShadow", () => {
	test("compares panel and incumbent on one head", async () => {
		const adapters = [echo("ember", ["shared finding"]), echo("adversary", [])];
		const report = await runShadow(
			brief(),
			adapters,
			async (): Promise<ShadowIncumbent> => ({
				stageRuns: [{ stage: "incumbent", status: "ran" as const }],
				raws: [
					{
						body: "shared finding",
						severity: "major" as const,
						kind: "correctness" as const,
						provenance: "incumbent",
					},
				],
			}),
			"diff",
			["a.ts"],
			{ secret: SECRET, now: 100 },
		);
		expect(report.diff.agreed).toHaveLength(1);
		expect(report.perLens.find((entry) => entry.lens === "ember")?.precision).toBe(1);
		expect(report.verdict.briefHash).toBe(report.briefHash);
		expect(report.spend.meteredTokens).toBeUndefined();
		expect(report.spend.reservationId).toBeUndefined();
	});

	test("degrades to panel-only when the incumbent fails", async () => {
		const report = await runShadow(
			brief(["ember"]),
			[echo("ember", ["only"])],
			async () => {
				throw new Error("transport down");
			},
			"diff",
			[],
			{ secret: SECRET, now: 100 },
		);
		expect(report.diff.incumbentOnly).toHaveLength(0);
		expect(report.diff.panelOnly).toHaveLength(1);
		expect(report.incumbentStageRuns).toEqual([
			{ stage: "incumbent", status: "failed", detail: "transport down" },
		]);
	});

	test("records spend through the cost ledger", async () => {
		const store = openStore(":memory:");
		try {
			const stored = store.createRun({ ownerId: "test", request: "shadow", route: "panel" });
			const ledger: CostLedger = createLedger(
				store,
				{ runTokenCeiling: 0, dailyTokenCeiling: 0 },
				() => 100,
			);
			const report: ShadowReport = await runShadow(
				brief(["ember"]),
				[echo("ember", [], 500)],
				async () => ({ stageRuns: [{ stage: "incumbent", status: "ran" as const }], raws: [] }),
				"diff",
				[],
				{ secret: SECRET, now: 100, cost: { ledger, runId: stored.id } },
			);
			const spend: ShadowSpend = report.spend;
			expect(spend.reservationId).toBeGreaterThan(0);
			expect(ledger.spentForRun(stored.id)).toBe(500);
		} finally {
			store.db.close();
		}
	});

	test("a binding ceiling fails before any lens runs", async () => {
		const store = openStore(":memory:");
		try {
			const stored = store.createRun({ ownerId: "test", request: "shadow", route: "panel" });
			const ledger = createLedger(store, { runTokenCeiling: 100, dailyTokenCeiling: 0 }, () => 100);
			let ran = false;
			const adapters: LensAdapter[] = [
				{
					lens: "ember",
					estimatedTokens: 500,
					run: async () => {
						ran = true;
						return { stageRuns: [], raws: [] };
					},
				},
			];
			let caught: unknown;
			try {
				await runShadow(
					brief(["ember"]),
					adapters,
					async () => ({ stageRuns: [], raws: [] }),
					"diff",
					[],
					{
						secret: SECRET,
						now: 100,
						cost: { ledger, runId: stored.id },
					},
				);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(ran).toBe(false);
		} finally {
			store.db.close();
		}
	});
});
