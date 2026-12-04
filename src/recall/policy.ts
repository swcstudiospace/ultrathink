// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * One recall policy over many adapters, as data. The framework's call sites used to order adapters ad hoc; now one
 * `RecallPolicy` names the adapter order, the per-adapter and total budgets, and the merge rule, and every caller reads
 * the same value. Pure: validating a policy never touches the network, the clock, or the filesystem.
 *
 * Adapter names: `knowledge`, `lessons`, `moments` and `skills` are the engine's panel sources (engine.ts);
 * `substrate`, `hindsight` and `ragflow` are the backends behind the gateway (gateway/substrate.ts, hindsight/,
 * gateway/ragflow.ts). The policy governs how all of them are called; it does not rewrite their clients.
 */

const RECALL_ADAPTERS = [
	"knowledge",
	"lessons",
	"moments",
	"skills",
	"substrate",
	"hindsight",
	"ragflow",
] as const;
export type RecallAdapterName = (typeof RECALL_ADAPTERS)[number];

const DEDUP_RULES = ["sourceId", "contentDigest"] as const;
type DedupRule = (typeof DEDUP_RULES)[number];

const TIE_BREAKS = ["adapterOrder", "id", "score"] as const;
type TieBreak = (typeof TIE_BREAKS)[number];

/** What one adapter may contribute: how many items, and how long the caller waits for it, in milliseconds. */
export interface AdapterBudget {
	maxItems: number;
	maxLatencyMs: number;
}

interface MergeRule {
	/** Dedup by source id first, then by content digest (see merge.ts). */
	dedupBy: DedupRule;
	/** How equal-ranked items from different adapters are ordered. */
	tieBreak: TieBreak;
}

export interface RecallPolicy {
	/** Adapters in call/rank order. Every adapter the policy configures appears exactly once. */
	adapterOrder: RecallAdapterName[];
	/** Per-adapter budget; an adapter with no entry gets the total budget (see `budgetFor`). */
	budgets: Partial<Record<RecallAdapterName, AdapterBudget>>;
	/** The whole recall's budget, for the uplift prompt. */
	totalBudget: AdapterBudget;
	merge: MergeRule;
}

type PolicyRefusal =
	| "empty_adapter_order"
	| "duplicate_adapter"
	| "unknown_adapter"
	| "invalid_budget"
	| "invalid_total_budget"
	| "invalid_dedup"
	| "invalid_tie_break";

export type PolicyResult =
	| { ok: true; policy: RecallPolicy }
	| { ok: false; reason: PolicyRefusal; detail: string };

function isBudget(value: unknown): value is AdapterBudget {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const { maxItems, maxLatencyMs } = value as AdapterBudget;
	return (
		Number.isInteger(maxItems) &&
		maxItems >= 1 &&
		Number.isFinite(maxLatencyMs) &&
		maxLatencyMs >= 1
	);
}

/** The adapter's budget under `policy`, falling back to the total budget when the adapter has no entry. */
export function budgetFor(policy: RecallPolicy, adapter: RecallAdapterName): AdapterBudget {
	return policy.budgets[adapter] ?? policy.totalBudget;
}

/**
 * Validate `candidate` as a `RecallPolicy`. Never throws: a mistyped or out-of-range field is a typed refusal naming
 * the field, so a bad policy is rejected whole rather than half-applied.
 */
export function validatePolicy(candidate: unknown): PolicyResult {
	if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
		return { ok: false, reason: "unknown_adapter", detail: "policy must be an object" };
	}
	const policy = candidate as Partial<RecallPolicy>;

	if (!Array.isArray(policy.adapterOrder) || policy.adapterOrder.length === 0) {
		return {
			ok: false,
			reason: "empty_adapter_order",
			detail: "adapterOrder must be a non-empty array",
		};
	}
	const seen = new Set<string>();
	for (const name of policy.adapterOrder) {
		if (!(RECALL_ADAPTERS as readonly string[]).includes(name)) {
			return { ok: false, reason: "unknown_adapter", detail: `unknown adapter: ${String(name)}` };
		}
		if (seen.has(name)) {
			return { ok: false, reason: "duplicate_adapter", detail: `duplicate adapter: ${name}` };
		}
		seen.add(name);
	}

	if (!isBudget(policy.totalBudget)) {
		return {
			ok: false,
			reason: "invalid_total_budget",
			detail: "totalBudget needs integer maxItems >= 1 and maxLatencyMs >= 1",
		};
	}
	for (const [name, budget] of Object.entries(policy.budgets ?? {})) {
		if (!(RECALL_ADAPTERS as readonly string[]).includes(name)) {
			return {
				ok: false,
				reason: "unknown_adapter",
				detail: `unknown adapter in budgets: ${name}`,
			};
		}
		if (!isBudget(budget)) {
			return {
				ok: false,
				reason: "invalid_budget",
				detail: `budgets.${name} needs integer maxItems >= 1 and maxLatencyMs >= 1`,
			};
		}
	}

	const merge = policy.merge as Partial<MergeRule> | undefined;
	if (!merge || !(DEDUP_RULES as readonly string[]).includes(String(merge.dedupBy))) {
		return {
			ok: false,
			reason: "invalid_dedup",
			detail: `merge.dedupBy must be one of ${DEDUP_RULES.join(", ")}`,
		};
	}
	if (!merge || !(TIE_BREAKS as readonly string[]).includes(String(merge.tieBreak))) {
		return {
			ok: false,
			reason: "invalid_tie_break",
			detail: `merge.tieBreak must be one of ${TIE_BREAKS.join(", ")}`,
		};
	}

	return { ok: true, policy: policy as RecallPolicy };
}

/**
 * Canonical form of a validated policy: `JSON.stringify` over recursively key-sorted data, so two policies that mean
 * the same thing stringify identically regardless of how they were written. Deterministic across runs and machines.
 */
export function canonicalPolicyJson(policy: RecallPolicy): string {
	return JSON.stringify(sortKeys(policy));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, sortKeys(record[key])]),
		);
	}
	return value;
}

/** The policy the golden-set numbers were measured under. Adapter order is chosen from those numbers (see golden.ts). */
export function defaultRecallPolicy(): RecallPolicy {
	return {
		adapterOrder: [
			"knowledge",
			"lessons",
			"skills",
			"moments",
			"substrate",
			"hindsight",
			"ragflow",
		],
		budgets: {
			knowledge: { maxItems: 6, maxLatencyMs: 2500 },
			lessons: { maxItems: 6, maxLatencyMs: 2500 },
			skills: { maxItems: 4, maxLatencyMs: 2500 },
			moments: { maxItems: 4, maxLatencyMs: 2500 },
			substrate: { maxItems: 3, maxLatencyMs: 3000 },
			hindsight: { maxItems: 3, maxLatencyMs: 3000 },
			ragflow: { maxItems: 3, maxLatencyMs: 3000 },
		},
		totalBudget: { maxItems: 12, maxLatencyMs: 3000 },
		merge: { dedupBy: "sourceId", tieBreak: "adapterOrder" },
	};
}
