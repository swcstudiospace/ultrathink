// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Per-node token/cost budgets + fallback visibility (program Phase 6).
 *
 * Standalone accounting module: no I/O, no imports. Hosts report per-node
 * usage via `recordSpend` (the seam they will call); derived warn/block
 * signals are computed here. HTIL pausing lives with the caller
 * (`phase-loop.ts` opens `budget:<nodeId>` through its `open` path on a
 * `block100` signal); this module only names that entry.
 *
 * UT-9 adds the economics record: every warn/block first crossing, every
 * recorded fallback, and every budget extension lands in a per-runtime
 * event history (`listBudgetEvents`) so the loop's economics are queryable
 * as events, not only as current signals. `extendBudget` is the ledger
 * half of the HTIL-approved extension exit: it merges the raised limits
 * and, when a limit actually changes, resets the node's warn/block
 * latches (latches are per budget version, so a later crossing of the
 * new limit signals again).
 */

/** Id of the HTIL entry a caller opens when `nodeId` crosses its budget block. */
export function budgetHtilId(nodeId: string): string {
	return `budget:${nodeId}`;
}

export interface NodeBudget {
	tokenLimit: number;
	costLimitUsd: number;
	modelClass: string;
}

interface NodeSpend {
	inputTokens: number;
	outputTokens: number;
	cacheTokens: number;
	costUsd: number;
}

export const DEFAULT_LOOP_BUDGET: NodeBudget = {
	tokenLimit: 250_000,
	costLimitUsd: 10,
	modelClass: "default",
};

type BudgetSignal =
	| { kind: "ok" }
	| { kind: "warn80"; usageRatio: number }
	| { kind: "block100"; usageRatio: number };

export type FallbackReason = "credits" | "timeout" | "upstream";

interface BudgetFallback {
	nodeId: string;
	provider: string;
	reason: FallbackReason;
}

interface BudgetNodeSummary {
	budgeted: NodeBudget;
	actual: NodeSpend;
	ratio: number;
	source: "recorded" | "loop-default";
}

/**
 * One recorded budget event (UT-9): a warn/block first crossing (with the
 * usage ratio that crossed), a provider fallback, or an applied extension
 * (with the usage ratio under the raised budget).
 */
interface BudgetEvent {
	nodeId: string;
	kind: "warn80" | "block100" | "fallback" | "extension";
	usageRatio?: number;
	provider?: string;
	reason?: FallbackReason;
}

export interface BudgetLedger {
	recordSpend(
		runtimeId: string,
		nodeId: string,
		spend: Partial<NodeSpend>,
		budget?: Partial<NodeBudget>,
	): BudgetSignal;
	getSpend(runtimeId: string, nodeId: string): NodeSpend;
	getBudget(runtimeId: string, nodeId: string): NodeBudget;
	recordFallback(runtimeId: string, nodeId: string, provider: string, reason: FallbackReason): void;
	listFallbacks(runtimeId: string): ReadonlyArray<BudgetFallback>;
	summarizeNode(runtimeId: string, nodeId: string): BudgetNodeSummary;
	extendBudget(runtimeId: string, nodeId: string, patch: Partial<NodeBudget>): NodeBudget;
	listBudgetEvents(runtimeId: string): ReadonlyArray<BudgetEvent>;
}

const WARN_RATIO = 0.8;
const BLOCK_RATIO = 1.0;

const ZERO_SPEND: NodeSpend = {
	inputTokens: 0,
	outputTokens: 0,
	cacheTokens: 0,
	costUsd: 0,
};

function ledgerKey(runtimeId: string, nodeId: string): string {
	return JSON.stringify([runtimeId, nodeId]);
}

function componentRatio(used: number, limit: number): number {
	if (!(limit > 0)) {
		return used > 0 ? Number.POSITIVE_INFINITY : 0;
	}
	return used / limit;
}

function usageRatio(spend: NodeSpend, budget: NodeBudget): number {
	const tokenTotal = spend.inputTokens + spend.outputTokens + spend.cacheTokens;
	return Math.max(
		componentRatio(tokenTotal, budget.tokenLimit),
		componentRatio(spend.costUsd, budget.costLimitUsd),
	);
}

function definedBudgetPatch(budget: Partial<NodeBudget>): Partial<NodeBudget> {
	const patch: Partial<NodeBudget> = {};
	if (budget.tokenLimit !== undefined) {
		patch.tokenLimit = budget.tokenLimit;
	}
	if (budget.costLimitUsd !== undefined) {
		patch.costLimitUsd = budget.costLimitUsd;
	}
	if (budget.modelClass !== undefined) {
		patch.modelClass = budget.modelClass;
	}
	return patch;
}

export function createBudgetLedger(): BudgetLedger {
	const spends = new Map<string, NodeSpend>();
	const budgetPatches = new Map<string, Partial<NodeBudget>>();
	const recorded = new Set<string>();
	const warned = new Set<string>();
	const blocked = new Set<string>();
	const fallbacks = new Map<string, BudgetFallback[]>();
	const events = new Map<string, BudgetEvent[]>();

	function recordEvent(runtimeId: string, event: BudgetEvent): void {
		const list = events.get(runtimeId) ?? [];
		list.push(event);
		events.set(runtimeId, list);
	}

	function readSpend(runtimeId: string, nodeId: string): NodeSpend {
		const stored = spends.get(ledgerKey(runtimeId, nodeId));
		return stored === undefined ? { ...ZERO_SPEND } : { ...stored };
	}

	function readBudget(runtimeId: string, nodeId: string): NodeBudget {
		const patch = budgetPatches.get(ledgerKey(runtimeId, nodeId));
		return { ...DEFAULT_LOOP_BUDGET, ...patch };
	}

	return {
		recordSpend(runtimeId, nodeId, spend, budget): BudgetSignal {
			const key = ledgerKey(runtimeId, nodeId);
			const current = spends.get(key) ?? { ...ZERO_SPEND };
			current.inputTokens += spend.inputTokens ?? 0;
			current.outputTokens += spend.outputTokens ?? 0;
			current.cacheTokens += spend.cacheTokens ?? 0;
			current.costUsd += spend.costUsd ?? 0;
			spends.set(key, current);
			recorded.add(key);
			if (budget !== undefined) {
				const prev = budgetPatches.get(key) ?? {};
				budgetPatches.set(key, { ...prev, ...definedBudgetPatch(budget) });
			}
			const ratio = usageRatio(current, readBudget(runtimeId, nodeId));
			if (ratio >= BLOCK_RATIO) {
				if (blocked.has(key)) {
					return { kind: "ok" };
				}
				blocked.add(key);
				warned.add(key);
				recordEvent(runtimeId, { nodeId, kind: "block100", usageRatio: ratio });
				return { kind: "block100", usageRatio: ratio };
			}
			if (ratio >= WARN_RATIO) {
				if (warned.has(key)) {
					return { kind: "ok" };
				}
				warned.add(key);
				recordEvent(runtimeId, { nodeId, kind: "warn80", usageRatio: ratio });
				return { kind: "warn80", usageRatio: ratio };
			}
			return { kind: "ok" };
		},

		getSpend(runtimeId, nodeId): NodeSpend {
			return readSpend(runtimeId, nodeId);
		},

		getBudget(runtimeId, nodeId): NodeBudget {
			return readBudget(runtimeId, nodeId);
		},

		recordFallback(runtimeId, nodeId, provider, reason): void {
			const list = fallbacks.get(runtimeId) ?? [];
			list.push({ nodeId, provider, reason });
			fallbacks.set(runtimeId, list);
			recordEvent(runtimeId, { nodeId, kind: "fallback", provider, reason });
		},

		listFallbacks(runtimeId): ReadonlyArray<BudgetFallback> {
			return [...(fallbacks.get(runtimeId) ?? [])];
		},

		summarizeNode(runtimeId, nodeId): BudgetNodeSummary {
			const budgeted = readBudget(runtimeId, nodeId);
			const actual = readSpend(runtimeId, nodeId);
			return {
				budgeted,
				actual,
				ratio: usageRatio(actual, budgeted),
				source: recorded.has(ledgerKey(runtimeId, nodeId)) ? "recorded" : "loop-default",
			};
		},

		extendBudget(runtimeId, nodeId, patch): NodeBudget {
			const key = ledgerKey(runtimeId, nodeId);
			const before = readBudget(runtimeId, nodeId);
			const prev = budgetPatches.get(key) ?? {};
			budgetPatches.set(key, { ...prev, ...definedBudgetPatch(patch) });
			const after = readBudget(runtimeId, nodeId);
			if (after.tokenLimit !== before.tokenLimit || after.costLimitUsd !== before.costLimitUsd) {
				// A changed limit is a new budget version: the warn/block
				// latches reset, so a later crossing of the new limit
				// signals (and records) again.
				warned.delete(key);
				blocked.delete(key);
			}
			recordEvent(runtimeId, {
				nodeId,
				kind: "extension",
				usageRatio: usageRatio(readSpend(runtimeId, nodeId), after),
			});
			return after;
		},

		listBudgetEvents(runtimeId): ReadonlyArray<BudgetEvent> {
			return [...(events.get(runtimeId) ?? [])];
		},
	};
}
