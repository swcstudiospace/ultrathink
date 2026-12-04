// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Merging one recall round into one item list, under a `RecallPolicy` (policy.ts). Pure: the inputs are never mutated,
 * and the result depends only on the policy and the per-adapter items. The merge, in order:
 *
 * 1. Within each adapter, truncate to the adapter's `maxItems` (`adapter_budget`), and drop the whole adapter when its
 *    measured latency exceeds the adapter's `maxLatencyMs` (`adapter_latency`).
 * 2. Walk adapters in the policy's `adapterOrder` (an adapter not in the order sorts last, in input order) and items
 *    in their given order, deduping by source id then by content digest (`duplicate_id`, `duplicate_digest`).
 * 3. Truncate the survivors to the total budget's `maxItems` (`total_budget`).
 */
import { budgetFor, type RecallAdapterName, type RecallPolicy, validatePolicy } from "./policy.ts";

/** One recalled item. `id` is the source id; `digest` is the content digest used by the digest dedup rule. */
export interface RecallItem {
	id: string;
	digest?: string;
	score?: number;
}

/** One adapter's items for the round, with the latency it actually took, when measured. */
export interface AdapterItems {
	source: RecallAdapterName | string;
	items: readonly RecallItem[];
	latencyMs?: number;
}

type DropReason =
	| "adapter_budget"
	| "adapter_latency"
	| "duplicate_id"
	| "duplicate_digest"
	| "total_budget"
	| `invalid_policy:${string}`;

interface DroppedItem {
	source: string;
	reason: DropReason;
}

export interface MergeResult {
	items: RecallItem[];
	dropped: DroppedItem[];
}

function rankOf(policy: RecallPolicy, source: string): number {
	const index = policy.adapterOrder.indexOf(source as RecallAdapterName);
	return index === -1 ? policy.adapterOrder.length : index;
}

/**
 * Merge `perAdapter` under `policy`. An invalid policy merges nothing: every input item is dropped as
 * `invalid_policy:<reason>`, so a policy refusal is visible on the result rather than silently producing an empty list.
 * Never mutates `policy` or `perAdapter` (including their items arrays), and never aliases the caller's items.
 */
export function mergeRecall(
	policy: RecallPolicy,
	perAdapter: readonly AdapterItems[],
): MergeResult {
	const checked = validatePolicy(policy);
	if (!checked.ok) {
		return {
			items: [],
			dropped: perAdapter.flatMap((entry) =>
				entry.items.map(() => ({
					source: entry.source,
					reason: `invalid_policy:${checked.reason}` as DropReason,
				})),
			),
		};
	}

	// Order adapters by the policy, keeping input order within the same rank (unknown adapters last, stably).
	const ordered = perAdapter
		.map((entry, index) => ({ entry, index }))
		.sort(
			(a, b) =>
				rankOf(policy, a.entry.source) - rankOf(policy, b.entry.source) || a.index - b.index,
		)
		.map(({ entry }) => entry);

	const dropped: DroppedItem[] = [];
	const seenIds = new Set<string>();
	const seenDigests = new Set<string>();
	const items: RecallItem[] = [];
	// The source each survivor came through, parallel to `items`: attributes a total-budget drop to its adapter.
	const sources: string[] = [];

	for (const entry of ordered) {
		const budget = budgetFor(policy, entry.source as RecallAdapterName);
		if (entry.latencyMs !== undefined && entry.latencyMs > budget.maxLatencyMs) {
			entry.items.forEach(() => {
				dropped.push({ source: entry.source, reason: "adapter_latency" });
			});
			continue;
		}
		entry.items.slice(budget.maxItems).forEach(() => {
			dropped.push({ source: entry.source, reason: "adapter_budget" });
		});
		for (const item of entry.items.slice(0, budget.maxItems)) {
			if (seenIds.has(item.id)) {
				dropped.push({ source: entry.source, reason: "duplicate_id" });
				continue;
			}
			if (item.digest !== undefined && seenDigests.has(item.digest)) {
				dropped.push({ source: entry.source, reason: "duplicate_digest" });
				continue;
			}
			seenIds.add(item.id);
			if (item.digest !== undefined) seenDigests.add(item.digest);
			items.push({ ...item });
			sources.push(entry.source);
		}
	}

	const survivors = items.slice(0, policy.totalBudget.maxItems);
	sources.slice(policy.totalBudget.maxItems).forEach((source) => {
		dropped.push({ source, reason: "total_budget" });
	});

	return { items: survivors, dropped };
}
