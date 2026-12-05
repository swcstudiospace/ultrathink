// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	BATCH_KIND,
	buildMetricBatch,
	buildReceiptProof,
	DEVNET_RPC_URL,
	EMPTY_ROOT,
	endpointPin,
	isPinnedEndpoint,
	merkleRootOf,
	METRIC_SCALE,
	reconcileBatch,
	reconcileCitation,
	replayDrill,
	scaleMetric,
	scaleRecallMetrics,
	SOLANA_NETWORK,
	type MetricBatch,
	type ReceiptProof,
} from "./solana-integrity.ts";

const GRAPH = "ut-mv10s1se-50878383";
const POLICY = "a".repeat(64);
const BASE58 = "5".repeat(87);
const READ_AT = "2026-12-04T12:00:00.000Z";
const metrics = { recallAtK: 0.8, mrr: 0.5, p50: 300, p95: 300 };

function batch(seq = 1, over: Partial<typeof metrics> = {}): MetricBatch {
	return buildMetricBatch({
		graphId: GRAPH,
		policyVersion: POLICY,
		seq,
		metrics: { ...metrics, ...over },
	});
}

function receiptFor(target: MetricBatch, over: Partial<ReceiptProof> = {}): ReceiptProof {
	return {
		...buildReceiptProof(target, {
			endpoint: DEVNET_RPC_URL,
			txRef: BASE58,
			slot: 12345,
			readAt: READ_AT,
		}),
		...over,
	};
}

describe("integer-scaled metric batch", () => {
	test("ratios become basis points and latencies become microseconds", () => {
		expect(scaleMetric("recall_at_k", 0.8)).toEqual({
			name: "recall_at_k",
			scaled: 8000,
			unit: "bp",
		});
		expect(scaleMetric("mrr", 0.5)).toEqual({ name: "mrr", scaled: 5000, unit: "bp" });
		expect(scaleMetric("p50", 300)).toEqual({ name: "p50", scaled: 300_000, unit: "us" });
		expect(scaleMetric("p95", 0.25)).toEqual({ name: "p95", scaled: 250, unit: "us" });
	});

	test("scaling rounds to integers and is canonical under key order", () => {
		const rounded = scaleMetric("recall_at_k", 0.123456);
		expect(rounded.scaled).toBe(1235);
		expect(Number.isInteger(rounded.scaled)).toBe(true);
		const a = batch(1);
		const b = buildMetricBatch({
			graphId: GRAPH,
			policyVersion: POLICY,
			seq: 1,
			metrics: { p95: 300, p50: 300, mrr: 0.5, recallAtK: 0.8 },
		});
		expect(a.root).toBe(b.root);
		expect(a.canonical).toBe(b.canonical);
		expect(a.leafCount).toBe(4);
		expect(a.entries.map((entry) => entry.name)).toEqual(["mrr", "p50", "p95", "recall_at_k"]);
		expect(scaleRecallMetrics(metrics).length).toBe(4);
		expect(METRIC_SCALE.ratioToBp).toBe(10_000);
	});

	test("non-finite, out-of-range and mistyped values never reach a leaf", () => {
		expect(() => scaleMetric("mrr", Number.NaN)).toThrow(TypeError);
		expect(() => scaleMetric("mrr", Number.POSITIVE_INFINITY)).toThrow(TypeError);
		expect(() => scaleMetric("mrr", 1.5)).toThrow(RangeError);
		expect(() => scaleMetric("recall_at_k", -0.1)).toThrow(RangeError);
		expect(() => scaleMetric("p50", -1)).toThrow(RangeError);
		expect(() => scaleMetric("nope", 1)).toThrow(RangeError);
		expect(() => batch(1, { mrr: Number.NaN })).toThrow();
		expect(() =>
			buildMetricBatch({ graphId: GRAPH, policyVersion: POLICY, seq: -1, metrics }),
		).toThrow();
		expect(() =>
			buildMetricBatch({ graphId: " ", policyVersion: POLICY, seq: 0, metrics }),
		).toThrow();
		expect(() =>
			buildMetricBatch({ graphId: GRAPH, policyVersion: "xyz", seq: 0, metrics }),
		).toThrow();
	});
});

describe("merkle root", () => {
	test("one tampered value changes the root; a stale receipt root mismatches", () => {
		const target = batch(1);
		const tampered = batch(1, { mrr: 0.51 });
		expect(tampered.root).not.toBe(target.root);
		const stale = receiptFor(tampered);
		const result = reconcileBatch(target, stale);
		expect(result.verdict).toBe("root_mismatch");
		expect(result.blocks).toBe(true);
	});
	test("empty roots to zeros and odd leaves are never duplicated", () => {
		expect(merkleRootOf([])).toBe(EMPTY_ROOT);
		const a = merkleRootOf(["a"]);
		const ab = merkleRootOf(["a", "b"]);
		const abc = merkleRootOf(["a", "b", "c"]);
		const abcc = merkleRootOf(["a", "b", "c", "c"]);
		expect(abc).not.toBe(abcc);
		expect(abc).not.toBe(ab);
		expect(a).toHaveLength(64);
		expect(merkleRootOf(["a", "b"])).toBe(merkleRootOf(["a", "b"]));
	});
});

describe("devnet endpoint pin and safety interlocks", () => {
	const OTHER = `https://api.${"main" + "net"}.solana.com`;

	test("only the pinned devnet endpoint is accepted", () => {
		expect(SOLANA_NETWORK).toBe("devnet");
		expect(isPinnedEndpoint(DEVNET_RPC_URL)).toBe(true);
		expect(isPinnedEndpoint(`${DEVNET_RPC_URL}/`)).toBe(true);
		expect(isPinnedEndpoint(OTHER)).toBe(false);
		expect(isPinnedEndpoint("http://api.devnet.solana.com")).toBe(false);
		expect(isPinnedEndpoint("app.devnet.solana.com")).toBe(false);
		expect(isPinnedEndpoint(undefined)).toBe(false);
		expect(endpointPin(DEVNET_RPC_URL)).toEqual({ ok: true });
		expect(endpointPin(OTHER).ok).toBe(false);
	});

	test("network substitution fails closed, never builds a receipt", () => {
		expect(() =>
			buildReceiptProof(batch(), { endpoint: OTHER, txRef: BASE58, slot: 1, readAt: READ_AT }),
		).toThrow(RangeError);
		const substituted = receiptFor(batch(), { endpoint: OTHER, network: "main" + "net" });
		const result = reconcileBatch(batch(), substituted);
		expect(result.verdict).toBe("network_mismatch");
		expect(result.blocks).toBe(true);
	});

	test("no path to the other network or to custody material exists in the module", () => {
		const source = readFileSync(new URL("./solana-integrity.ts", import.meta.url), "utf8");
		const forbidden = ["main" + "net", "solana-" + "mainnet", "api." + "mainnet"];
		for (const needle of forbidden) expect(source.toLowerCase()).not.toContain(needle);
		expect(source).toContain("devnet");
		expect(source).toContain(DEVNET_RPC_URL);
		const custody = [
			"private" + "Key",
			"mnemonic",
			"key" + "pair",
			"sign" + "ing",
			"seed" + "Phrase",
		];
		for (const needle of custody) expect(source.toLowerCase()).not.toContain(needle.toLowerCase());
		expect(source).not.toContain("fetch(");
		expect(source).not.toContain("crypto.subtle");
	});

	test("receipt building rejects garbage transaction refs, slots and stamps", () => {
		const target = batch();
		expect(() =>
			buildReceiptProof(target, {
				endpoint: DEVNET_RPC_URL,
				txRef: "0xzz",
				slot: 1,
				readAt: READ_AT,
			}),
		).toThrow(TypeError);
		expect(() =>
			buildReceiptProof(target, {
				endpoint: DEVNET_RPC_URL,
				txRef: BASE58,
				slot: 1.5,
				readAt: READ_AT,
			}),
		).toThrow(RangeError);
		expect(() =>
			buildReceiptProof(target, {
				endpoint: DEVNET_RPC_URL,
				txRef: BASE58,
				slot: 1,
				readAt: "when?",
			}),
		).toThrow(TypeError);
		const hex = buildReceiptProof(target, {
			endpoint: DEVNET_RPC_URL,
			txRef: "b".repeat(64),
			slot: 0,
			readAt: READ_AT,
		});
		expect(hex.txRef).toBe("b".repeat(64));
	});
});

describe("cross-ledger reconciler", () => {
	test("a matching receipt reconciles ok and cites itself", () => {
		const target = batch(7);
		const result = reconcileBatch(target, receiptFor(target));
		expect(result).toMatchObject({ verdict: "ok", blocks: false, seq: 7 });
		expect(reconcileCitation(result)).toContain("ok seq 7");
	});

	test("pending and missing receipts never block", () => {
		const target = batch(2);
		expect(reconcileBatch(target, undefined)).toMatchObject({ verdict: "not-yet", blocks: false });
		expect(reconcileBatch(target, null)).toMatchObject({ verdict: "not-yet", blocks: false });
		for (const state of ["pending", "not-yet", "unreachable"] as const) {
			const result = reconcileBatch(target, receiptFor(target, { anchorState: state }));
			expect(result.verdict).toBe("pending");
			expect(result.blocks).toBe(false);
		}
	});

	test("metric units and batch identity are checked", () => {
		const target = batch(3);
		const units = receiptFor(target, { units: { ratio: "bp", latency: "bp", count: "count" } });
		expect(reconcileBatch(target, units)).toMatchObject({ verdict: "unit_mismatch", blocks: true });
		const wrongGraph = receiptFor(target, { graphId: "other" });
		expect(reconcileBatch(target, wrongGraph)).toMatchObject({ verdict: "replay", blocks: true });
		const wrongSeq = receiptFor(target, { seq: target.seq + 1 });
		expect(reconcileBatch(target, wrongSeq)).toMatchObject({ verdict: "replay", blocks: true });
		const shortLeaf = receiptFor(target, { leafCount: 3 });
		expect(reconcileBatch(target, shortLeaf)).toMatchObject({
			verdict: "root_mismatch",
			blocks: true,
		});
	});
});

describe("weird encodings", () => {
	test("coerced numbers, floats, uppercase and 0x roots are all encoding errors", () => {
		const target = batch(4);
		const good = receiptFor(target);
		const variants: Record<string, unknown>[] = [
			{ ...good, slot: "12345" },
			{ ...good, slot: 1.5 },
			{ ...good, slot: -1 },
			{ ...good, seq: "4" },
			{ ...good, root: target.root.toUpperCase() },
			{ ...good, root: `0x${target.root}` },
			{ ...good, txRef: "has space" },
			{ ...good, readAt: "not-a-date" },
			{ ...good, anchorState: "anchored-ish" },
			{ ...good, kind: BATCH_KIND },
		];
		for (const variant of variants) {
			const result = reconcileBatch(target, variant);
			expect(result.verdict).toBe("encoding_error");
			expect(result.blocks).toBe(true);
		}
		expect(reconcileBatch(target, "receipt")).toMatchObject({
			verdict: "encoding_error",
			blocks: true,
		});
		expect(reconcileBatch(target, [good])).toMatchObject({
			verdict: "encoding_error",
			blocks: true,
		});
	});
});

describe("replay and drill", () => {
	test("an already-reconciled sequence is a blocking replay", () => {
		const target = batch(5);
		expect(reconcileBatch(target, receiptFor(target), { lastSeq: 5 })).toMatchObject({
			verdict: "replay",
			blocks: true,
		});
		expect(reconcileBatch(target, receiptFor(target), { lastSeq: 4 })).toMatchObject({
			verdict: "ok",
			blocks: false,
		});
	});

	test("drill replay is idempotent and catches a duplicated sequence", () => {
		const inputs = [
			{ graphId: GRAPH, policyVersion: POLICY, seq: 1, metrics },
			{ graphId: GRAPH, policyVersion: POLICY, seq: 2, metrics: { ...metrics, mrr: 0.6 } },
		];
		const receipts = inputs.map((input) => receiptFor(buildMetricBatch(input), { seq: input.seq }));
		// rebuild receipts so their roots track each batch's own seq
		const rebuilt = inputs.map((input) => {
			const built = buildMetricBatch(input);
			return receiptFor(built, { seq: built.seq });
		});
		void receipts;
		const drill = { batches: inputs, receipts: rebuilt };
		const first = replayDrill(drill);
		const second = replayDrill(drill);
		expect(first.ok).toBe(true);
		expect(first.footprint).toEqual([1, 2]);
		expect(second.footprint).toEqual(first.footprint);
		expect(second.steps.map((step) => step.result.verdict)).toEqual(["ok", "ok"]);

		const duplicated = replayDrill({
			batches: [inputs[0]!, inputs[0]!],
			receipts: [rebuilt[0]!, rebuilt[1]!],
		});
		expect(duplicated.steps[1]?.result.verdict).toBe("replay");
		expect(duplicated.ok).toBe(false);
	});
});
