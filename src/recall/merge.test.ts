// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mergeRecall, type AdapterItems } from "./merge.ts";
import { defaultRecallPolicy, type RecallPolicy } from "./policy.ts";

function policyWith(overrides: Partial<RecallPolicy>): RecallPolicy {
	return {
		...defaultRecallPolicy(),
		budgets: {
			knowledge: { maxItems: 10, maxLatencyMs: 2500 },
			lessons: { maxItems: 10, maxLatencyMs: 2500 },
		},
		totalBudget: { maxItems: 10, maxLatencyMs: 2500 },
		...overrides,
	};
}

describe("mergeRecall overlap fixture", () => {
	const fixture: AdapterItems[] = [
		{
			source: "knowledge",
			items: [
				{ id: "a", digest: "d1" },
				{ id: "b", digest: "d2" },
				{ id: "c", digest: "d3" },
			],
		},
		{
			source: "lessons",
			items: [
				{ id: "b", digest: "d9" },
				{ id: "d", digest: "d2" },
				{ id: "e", digest: "d5" },
			],
		},
	];

	test("two adapters' overlapping items dedup by source id first, then digest", () => {
		const result = mergeRecall(policyWith({}), fixture);
		expect(result.items.map((item) => item.id)).toEqual(["a", "b", "c", "e"]);
		expect(result.dropped).toEqual([
			{ source: "lessons", reason: "duplicate_id" },
			{ source: "lessons", reason: "duplicate_digest" },
		]);
	});

	test("adapters walk in policy order, not input order", () => {
		const reversed = mergeRecall(policyWith({ adapterOrder: ["lessons", "knowledge"] }), fixture);
		expect(reversed.items.map((item) => item.id)).toEqual(["b", "d", "e", "a", "c"]);
	});

	test("an adapter's items truncate to its budget", () => {
		const result = mergeRecall(
			policyWith({ budgets: { knowledge: { maxItems: 2, maxLatencyMs: 2500 } } }),
			[
				{
					source: "knowledge",
					items: [{ id: "a" }, { id: "b" }, { id: "c" }],
				},
			],
		);
		expect(result.items.map((item) => item.id)).toEqual(["a", "b"]);
		expect(result.dropped).toEqual([{ source: "knowledge", reason: "adapter_budget" }]);
	});

	test("the survivors truncate to the total budget", () => {
		const result = mergeRecall(policyWith({ totalBudget: { maxItems: 2, maxLatencyMs: 2500 } }), [
			{ source: "knowledge", items: [{ id: "a" }, { id: "b" }] },
			{ source: "lessons", items: [{ id: "c" }] },
		]);
		expect(result.items.map((item) => item.id)).toEqual(["a", "b"]);
		expect(result.dropped).toEqual([{ source: "lessons", reason: "total_budget" }]);
	});

	test("an adapter over its latency budget contributes nothing", () => {
		const result = mergeRecall(policyWith({}), [
			{ source: "knowledge", items: [{ id: "a" }], latencyMs: 2_501 },
			{ source: "lessons", items: [{ id: "b" }] },
		]);
		expect(result.items.map((item) => item.id)).toEqual(["b"]);
		expect(result.dropped).toEqual([{ source: "knowledge", reason: "adapter_latency" }]);
	});

	test("an invalid policy drops every item with its reason", () => {
		const result = mergeRecall(policyWith({ adapterOrder: [] }), fixture);
		expect(result.items).toEqual([]);
		expect(result.dropped.every((d) => d.reason.startsWith("invalid_policy:"))).toBe(true);
		expect(result.dropped).toHaveLength(6);
	});

	test("the inputs are not mutated", () => {
		const input = JSON.parse(JSON.stringify(fixture)) as AdapterItems[];
		const snapshot = JSON.stringify(input);
		mergeRecall(policyWith({}), input);
		expect(JSON.stringify(input)).toBe(snapshot);
	});

	test("returned items do not alias the caller's items", () => {
		const input: AdapterItems[] = [{ source: "knowledge", items: [{ id: "a" }] }];
		const result = mergeRecall(policyWith({}), input);
		result.items[0]!.id = "mutated";
		expect(input[0]!.items[0]!.id).toBe("a");
	});
});
