// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	budgetFor,
	canonicalPolicyJson,
	defaultRecallPolicy,
	validatePolicy,
	type RecallPolicy,
} from "./policy.ts";

function policyWith(overrides: Partial<RecallPolicy> | Record<string, unknown>): RecallPolicy {
	return { ...defaultRecallPolicy(), ...overrides };
}

describe("validatePolicy", () => {
	test("the default policy is valid", () => {
		const result = validatePolicy(defaultRecallPolicy());
		expect(result.ok).toBe(true);
	});

	test("an empty adapter order is refused", () => {
		const result = validatePolicy(policyWith({ adapterOrder: [] }));
		expect(result).toEqual({
			ok: false,
			reason: "empty_adapter_order",
			detail: "adapterOrder must be a non-empty array",
		});
	});

	test("a duplicate adapter is refused", () => {
		const result = validatePolicy(policyWith({ adapterOrder: ["knowledge", "knowledge"] }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("duplicate_adapter");
	});

	test("an unknown adapter is refused", () => {
		const result = validatePolicy(policyWith({ adapterOrder: ["knowledge", "carrier-pigeon"] }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("unknown_adapter");
	});

	test("an out-of-range per-adapter budget is refused", () => {
		const result = validatePolicy(
			policyWith({ budgets: { knowledge: { maxItems: 0, maxLatencyMs: 2500 } } }),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid_budget");
	});

	test("a fractional maxItems is refused", () => {
		const result = validatePolicy(
			policyWith({ totalBudget: { maxItems: 2.5, maxLatencyMs: 3000 } }),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid_total_budget");
	});

	test("an unknown dedup rule is refused", () => {
		const result = validatePolicy(
			policyWith({ merge: { dedupBy: "title", tieBreak: "adapterOrder" } }),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid_dedup");
	});

	test("an unknown tie-break is refused", () => {
		const result = validatePolicy(
			policyWith({ merge: { dedupBy: "sourceId", tieBreak: "vibes" } }),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid_tie_break");
	});

	test("a non-object candidate is refused, never throws", () => {
		expect(validatePolicy(undefined).ok).toBe(false);
		expect(validatePolicy(42).ok).toBe(false);
		expect(validatePolicy(null).ok).toBe(false);
	});
});

describe("canonicalPolicyJson", () => {
	test("is stable across key order", () => {
		const a = defaultRecallPolicy();
		const b: RecallPolicy = {
			merge: { tieBreak: a.merge.tieBreak, dedupBy: a.merge.dedupBy },
			totalBudget: { maxLatencyMs: a.totalBudget.maxLatencyMs, maxItems: a.totalBudget.maxItems },
			budgets: Object.fromEntries(
				Object.entries(a.budgets)
					.reverse()
					.map(([k, v]) => [k, { maxLatencyMs: v.maxLatencyMs, maxItems: v.maxItems }]),
			) as RecallPolicy["budgets"],
			adapterOrder: [...a.adapterOrder],
		};
		expect(canonicalPolicyJson(a)).toBe(canonicalPolicyJson(b));
		expect(canonicalPolicyJson(a)).toBe(JSON.stringify(JSON.parse(canonicalPolicyJson(a))));
	});

	test("changes when the policy changes", () => {
		const a = canonicalPolicyJson(defaultRecallPolicy());
		const b = canonicalPolicyJson(policyWith({ adapterOrder: ["lessons", "knowledge"] }));
		expect(a).not.toBe(b);
	});
});

describe("budgetFor", () => {
	test("falls back to the total budget for an unbudgeted adapter", () => {
		const policy = defaultRecallPolicy();
		expect(budgetFor(policy, "knowledge")).toEqual({ maxItems: 6, maxLatencyMs: 2500 });
		const sparse: RecallPolicy = { ...policy, budgets: {} };
		expect(budgetFor(sparse, "knowledge")).toEqual(policy.totalBudget);
	});
});
