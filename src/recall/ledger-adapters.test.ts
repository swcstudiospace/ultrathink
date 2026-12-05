// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildLedgerEntry,
	LEDGER_ADAPTERS,
	metricRowsFor,
	policyVersionOf,
	writeDragonflyLedger,
	writeGreptimeLedger,
	writeHindsightLedger,
	writeLedgerEntry,
	writeLightragLedger,
	writeTimescaleLedger,
	type LedgerConfigs,
	type LedgerEntryInput,
	type MetricRow,
} from "./ledger-adapters.ts";
import { evaluateGolden } from "./golden.ts";
import { defaultRecallPolicy } from "./policy.ts";
import { buildProvenance } from "./provenance.ts";
import type { HindsightClient, HindsightResult, RetainItem } from "../hindsight/types.ts";

const GRAPH = "ut-mv10s1se-50878383";
const NOW = 1_700_000_000_000;
const provenance = buildProvenance([
	{ source: "knowledge", state: "ok", items: 3 },
	{ source: "hindsight", state: "timeout", items: 0 },
]);
const input: LedgerEntryInput = {
	graphId: GRAPH,
	policy: defaultRecallPolicy(),
	provenance,
	metrics: { recallAtK: 0.8, mrr: 0.5, p50: 300, p95: 300 },
};

function fakeHindsightClient(fail = false): { client: HindsightClient; retained: RetainItem[] } {
	const retained: RetainItem[] = [];
	const ok = <T>(value: T): HindsightResult<T> => ({ ok: true, value });
	const client: HindsightClient = {
		bank: "ultrathink",
		health: async () =>
			ok({ ok: true, apiVersion: "0.9.1", databaseConnected: true, features: {} }),
		ensureBank: async () => ok({ bankId: "ultrathink", created: false, extractionMode: "chunks" }),
		retain: async (item) => {
			retained.push(item);
			if (fail)
				return { ok: false, error: { kind: "server", message: "hindsight server: HTTP 503" } };
			return ok({ bankId: "ultrathink", documentId: item.documentId, itemsCount: 1 });
		},
		recall: async () => ok([]),
		getDocument: async () => ok(null),
		deleteDocument: async () => ok(true),
		setDocumentTags: async () => ok(true as const),
		deleteBank: async () => ok(true as const),
	};
	return { client, retained };
}

describe("policyVersionOf and buildLedgerEntry", () => {
	test("policyVersionOf is the digest of the canonical policy; a bump changes it", () => {
		const version = policyVersionOf(defaultRecallPolicy());
		expect(version).toHaveLength(64);
		expect(policyVersionOf(defaultRecallPolicy())).toBe(version);
		const bumped = { ...defaultRecallPolicy(), totalBudget: { maxItems: 6, maxLatencyMs: 3000 } };
		expect(policyVersionOf(bumped)).not.toBe(version);
	});

	test("the built entry carries graphId, policyVersion and a fresh copy of the provenance", () => {
		const entry = buildLedgerEntry(input);
		expect(entry.graphId).toBe(GRAPH);
		expect(entry.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
		expect(entry.provenance).toEqual(provenance);
		expect(entry.metrics).toEqual(input.metrics);
		entry.provenance[0]!.items = 99;
		expect(provenance[0]!.items).toBe(3);
	});
});

describe("gated writers refuse typed when their config is missing", () => {
	test("all five adapters refuse typed without any config", async () => {
		for (const adapter of LEDGER_ADAPTERS) {
			const result = await writeLedgerEntry(adapter, {}, input);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.adapter).toBe(adapter);
				expect(result.reason).toBe("missing_config");
				expect(result.detail.length).toBeGreaterThan(0);
			}
		}
	});

	test("a database endpoint without a contract is refused, never invented", async () => {
		const dragonfly = await writeDragonflyLedger({ endpoint: "redis://dragonfly:6379" }, input);
		expect(dragonfly).toMatchObject({ ok: false, reason: "missing_contract" });
		const greptime = await writeGreptimeLedger({ endpoint: "http://greptime:4000" }, input);
		expect(greptime).toMatchObject({ ok: false, reason: "missing_contract" });
		const timescale = await writeTimescaleLedger(
			{ endpoint: "postgres://timescale/recall" },
			input,
		);
		expect(timescale).toMatchObject({ ok: false, reason: "missing_contract" });
	});

	test("hindsight without a client or url+apiKey+bank is refused", async () => {
		const result = await writeHindsightLedger({ url: "http://hindsight:8888" }, input);
		expect(result).toMatchObject({ ok: false, reason: "missing_config" });
	});
});

describe("gated writers write one entry carrying graphId, policyVersion and provenance", () => {
	test("hindsight retains the entry through its direct client", async () => {
		const { client, retained } = fakeHindsightClient();
		const result = await writeHindsightLedger({ client }, input);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.entry.graphId).toBe(GRAPH);
			expect(result.entry.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
			expect(result.receipt).toStartWith("hindsight:");
		}
		expect(retained).toHaveLength(1);
		const stored = JSON.parse(retained[0]!.content) as {
			graphId: string;
			policyVersion: string;
			provenance: unknown;
		};
		expect(stored.graphId).toBe(GRAPH);
		expect(stored.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
		expect(stored.provenance).toEqual(provenance);
		expect(retained[0]?.metadata).toEqual({
			graph_id: GRAPH,
			policy_version: policyVersionOf(defaultRecallPolicy()),
		});
	});
	test("a failed hindsight retain is a typed write_failed, never a throw", async () => {
		const { client } = fakeHindsightClient(true);
		const result = await writeHindsightLedger({ client }, input);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toBe("write_failed");
			expect(result.detail).toContain("503");
		}
	});

	test("lightrag emits the entry over the substrate route", async () => {
		const emitted: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
		const result = await writeLightragLedger(
			{
				emit: async (emitInput) => {
					emitted.push({ kind: emitInput.kind, payload: emitInput.payload });
					return true;
				},
			},
			input,
		);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.receipt).toBe("lightrag:recall.ledger.lightrag");
		expect(emitted).toHaveLength(1);
		expect(emitted[0]?.kind).toBe("recall.ledger.lightrag");
		expect(emitted[0]?.payload?.graph_id).toBe(GRAPH);
		expect(emitted[0]?.payload?.policy_version).toBe(policyVersionOf(defaultRecallPolicy()));
		expect(emitted[0]?.payload?.provenance).toEqual(provenance);
	});

	test("dragonfly sets the entry under a graph+policy key", async () => {
		const stored: Array<{ key: string; value: string }> = [];
		const result = await writeDragonflyLedger(
			{
				endpoint: "redis://dragonfly:6379",
				set: async (key, value) => {
					stored.push({ key, value });
				},
			},
			input,
		);
		expect(result.ok).toBe(true);
		expect(stored).toHaveLength(1);
		expect(stored[0]?.key).toBe(`recall-ledger:${GRAPH}:${policyVersionOf(defaultRecallPolicy())}`);
		const parsed = JSON.parse(stored[0]!.value) as {
			graphId: string;
			policyVersion: string;
			provenance: unknown;
		};
		expect(parsed.graphId).toBe(GRAPH);
		expect(parsed.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
		expect(parsed.provenance).toEqual(provenance);
	});

	test("the dispatch writes through each adapter's fixture sink", async () => {
		const rows: MetricRow[] = [];
		const result = await writeLedgerEntry(
			"timescale",
			{
				timescale: {
					endpoint: "postgres://timescale/recall",
					insertRows: async (inserted) => {
						rows.push(...inserted);
					},
				},
			},
			input,
		);
		expect(result.ok).toBe(true);
		expect(rows.map((row) => row.metric)).toEqual(["recall_at_k", "mrr", "p50", "p95"]);
	});
});

describe("metric writer fixture: recall numbers as time-series rows", () => {
	test("greptime and timescale record recall@k/MRR/p50/p95 as one row per metric", async () => {
		for (const adapter of ["greptime", "timescale"] as const) {
			const rows: MetricRow[] = [];
			const sink = async (inserted: readonly MetricRow[]): Promise<void> => {
				rows.push(...inserted);
			};
			const configs: LedgerConfigs =
				adapter === "greptime"
					? { greptime: { endpoint: "fixture://greptime", insertRows: sink } }
					: { timescale: { endpoint: "fixture://timescale", insertRows: sink } };
			const result = await writeLedgerEntry(adapter, configs, input);
			expect(result.ok).toBe(true);
			if (result.ok) expect(result.receipt).toBe(`${adapter}:4`);
			expect(rows).toEqual([
				{
					metric: "recall_at_k",
					value: 0.8,
					at: rows[0]!.at,
					graphId: GRAPH,
					policyVersion: policyVersionOf(defaultRecallPolicy()),
				},
				{
					metric: "mrr",
					value: 0.5,
					at: rows[0]!.at,
					graphId: GRAPH,
					policyVersion: policyVersionOf(defaultRecallPolicy()),
				},
				{
					metric: "p50",
					value: 300,
					at: rows[0]!.at,
					graphId: GRAPH,
					policyVersion: policyVersionOf(defaultRecallPolicy()),
				},
				{
					metric: "p95",
					value: 300,
					at: rows[0]!.at,
					graphId: GRAPH,
					policyVersion: policyVersionOf(defaultRecallPolicy()),
				},
			]);
			expect(Date.parse(rows[0]!.at)).toBeGreaterThan(0);
		}
	});

	test("metricRowsFor cites every row with graphId+policyVersion at the given time", () => {
		const rows = metricRowsFor(buildLedgerEntry(input), NOW);
		expect(rows.map((row) => row.metric)).toEqual(["recall_at_k", "mrr", "p50", "p95"]);
		for (const row of rows) {
			expect(row.at).toBe(new Date(NOW).toISOString());
			expect(row.graphId).toBe(GRAPH);
			expect(row.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
		}
	});

	test("a real golden-set run lands in the metric store with the graph id + policyVersion citation", async () => {
		const report = evaluateGolden(defaultRecallPolicy());
		const rows: MetricRow[] = [];
		const result = await writeGreptimeLedger(
			{
				endpoint: "fixture://greptime",
				insertRows: async (inserted) => {
					rows.push(...inserted);
				},
			},
			{
				graphId: GRAPH,
				policy: defaultRecallPolicy(),
				provenance,
				metrics: { recallAtK: report.recallAtK, mrr: report.mrr, p50: report.p50, p95: report.p95 },
			},
		);
		expect(result.ok).toBe(true);
		const byMetric = Object.fromEntries(rows.map((row) => [row.metric, row.value]));
		expect(byMetric.recall_at_k).toBe(report.recallAtK);
		expect(byMetric.mrr).toBe(report.mrr);
		expect(byMetric.p50).toBe(report.p50);
		expect(byMetric.p95).toBe(report.p95);
		for (const row of rows) {
			expect(row.graphId).toBe(GRAPH);
			expect(row.policyVersion).toBe(policyVersionOf(defaultRecallPolicy()));
		}
	});
});
