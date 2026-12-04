// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The golden-set harness: frozen questions (golden-set.json) over this repo's recall, run against a checked-in corpus
 * fixture by a deterministic lexical ranker. No network, no adapter calls, no clock: the same policy and corpus always
 * give the same numbers, so a policy change re-runs to a comparable table.
 *
 * Metrics, per adapter and for the merged policy: recall@k (fraction of questions with an expected id in the top k;
 * k is the adapter's maxItems, or the total budget's for the merged row), MRR (mean reciprocal rank of the first
 * expected hit), and p50/p95 latency over the fixture's per-adapter latencies. A dead adapter scores zero and says
 * so in its row; it also drags its questions' merged recall to zero when the expected id only lives there.
 */
import { mergeRecall, type AdapterItems, type RecallItem } from "./merge.ts";
import { budgetFor, type RecallAdapterName, type RecallPolicy } from "./policy.ts";
import goldenSetJson from "./golden-set.json";

export interface GoldenQuestion {
	id: string;
	repo: string;
	query: string;
	expectedIds: string[];
}

/** One document of the checked-in corpus fixture: its id, which adapter serves it, and the keywords it answers to. */
export interface CorpusDoc {
	id: string;
	adapter: RecallAdapterName;
	keywords: readonly string[];
}

/** The corpus fixture: documents plus per-adapter latencies (ms) and the adapters that are dead in the fixture. */
export interface GoldenCorpus {
	docs: readonly CorpusDoc[];
	latencyMs: Partial<Record<RecallAdapterName, number>>;
	deadAdapters: readonly RecallAdapterName[];
}

interface GoldenAdapterRow {
	adapter: RecallAdapterName | "merged";
	hits: number;
	recallAtK: number;
	mrr: number;
	p50: number;
	p95: number;
	totalItems: number;
}

export interface GoldenReport {
	recallAtK: number;
	mrr: number;
	p50: number;
	p95: number;
	perAdapter: GoldenAdapterRow[];
}

/** The checked-in corpus: one doc per hand-curated concept in golden-set.json, keyed by the repo's real vocabulary. */
export const GOLDEN_CORPUS: GoldenCorpus = {
	docs: [
		{
			id: "k-recall-engine",
			adapter: "knowledge",
			keywords: ["recall", "engine", "plan", "trigger", "cooldown", "budget"],
		},
		{
			id: "k-panel-model",
			adapter: "knowledge",
			keywords: ["panel", "envelope", "item", "excluded", "missing"],
		},
		{
			id: "k-gates-dedupe",
			adapter: "knowledge",
			keywords: ["dedupe", "injected", "id", "digest"],
		},
		{
			id: "k-doctor-report",
			adapter: "knowledge",
			keywords: ["doctor", "findings", "report", "dead", "adapter"],
		},
		{
			id: "l-relevant-floor",
			adapter: "lessons",
			keywords: ["relevance", "floor", "lesson", "score", "confidence"],
		},
		{
			id: "l-cooldown-scope",
			adapter: "lessons",
			keywords: ["cooldown", "scope", "change", "window", "recall"],
		},
		{
			id: "s-recall-skill",
			adapter: "skills",
			keywords: ["skill", "authoring", "draft", "active", "recall"],
		},
		{
			id: "m-failure-second",
			adapter: "moments",
			keywords: ["failure", "second", "occurrence", "teachable", "moment"],
		},
		{ id: "sub-brief", adapter: "substrate", keywords: ["substrate", "brief", "cross", "agent"] },
		{ id: "sub-emit", adapter: "substrate", keywords: ["substrate", "event", "emit", "gateway"] },
		{
			id: "h-client",
			adapter: "hindsight",
			keywords: ["hindsight", "client", "memory", "retrieval"],
		},
		{ id: "r-client", adapter: "ragflow", keywords: ["ragflow", "retrieval", "client"] },
	],
	latencyMs: {
		knowledge: 120,
		lessons: 40,
		skills: 25,
		moments: 30,
		substrate: 180,
		hindsight: 260,
		ragflow: 300,
	},
	// LightRAG is down under Substrate ADR 0012 and RagFlow is unprovisioned in this fixture's environment: dead.
	deadAdapters: ["ragflow"],
};

/** Parse the checked-in golden set, failing loudly on a malformed entry instead of scoring a question wrong. */
function parseGoldenSet(raw: unknown): readonly GoldenQuestion[] {
	const questions: unknown =
		typeof raw === "object" && raw !== null && "questions" in raw ? raw.questions : undefined;
	if (!Array.isArray(questions)) throw new Error("golden-set.json: `questions` must be an array");
	return questions.map((entry, index) => {
		if (typeof entry !== "object" || entry === null) {
			throw new Error(`golden-set.json: questions[${index}] must be an object`);
		}
		const { id, repo, query, expectedIds } = entry as Partial<GoldenQuestion>;
		if (typeof id !== "string" || typeof repo !== "string" || typeof query !== "string") {
			throw new Error(`golden-set.json: questions[${index}] needs string id, repo and query`);
		}
		if (!Array.isArray(expectedIds) || !expectedIds.every((value) => typeof value === "string")) {
			throw new Error(
				`golden-set.json: questions[${index}].expectedIds must be an array of strings`,
			);
		}
		return { id, repo, query, expectedIds };
	});
}

export const GOLDEN_SET: readonly GoldenQuestion[] = parseGoldenSet(goldenSetJson);

function terms(query: string): string[] {
	return query
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((term) => term.length > 0);
}

/** Lexical rank of one adapter's docs for a query: more matched terms first, ties broken by id. Deterministic. */
export function rankDocs(query: string, docs: readonly CorpusDoc[]): string[] {
	const queryTerms = terms(query);
	return docs
		.map((doc) => {
			const matched = queryTerms.reduce(
				(count, term) => count + (doc.keywords.includes(term) ? 1 : 0),
				0,
			);
			return { id: doc.id, matched };
		})
		.filter((doc) => doc.matched > 0)
		.sort((a, b) => b.matched - a.matched || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((doc) => doc.id);
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const rank = (p / 100) * (sorted.length - 1);
	const low = Math.floor(rank);
	const high = Math.ceil(rank);
	if (low === high) return sorted[low]!;
	return sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
}

function rowFor(
	adapter: GoldenAdapterRow["adapter"],
	rankedLists: readonly (readonly string[])[],
	latencies: readonly number[],
	expectedIds: readonly (readonly string[])[],
	k: number,
): GoldenAdapterRow {
	let hits = 0;
	let mrr = 0;
	let totalItems = 0;
	rankedLists.forEach((list, index) => {
		const top = list.slice(0, k);
		totalItems += top.length;
		const expected = new Set(expectedIds[index]);
		const first = top.findIndex((id) => expected.has(id));
		if (first !== -1) {
			hits += 1;
			mrr += 1 / (first + 1);
		}
	});
	const n = rankedLists.length || 1;
	const sorted = [...latencies].sort((a, b) => a - b);
	return {
		adapter,
		hits,
		recallAtK: hits / n,
		mrr: mrr / n,
		p50: percentile(sorted, 50),
		p95: percentile(sorted, 95),
		totalItems,
	};
}

/**
 * Evaluate `policy` over `goldenSet` on `corpus`. Pure and deterministic: the merged row comes from `mergeRecall`
 * under the policy, and the per-adapter rows from the same ranked lists, so the table explains the merged number.
 */
export function evaluateGolden(
	policy: RecallPolicy,
	corpus: GoldenCorpus = GOLDEN_CORPUS,
	goldenSet: readonly GoldenQuestion[] = GOLDEN_SET,
): GoldenReport {
	const expected = goldenSet.map((question) => question.expectedIds);
	const dead = new Set(corpus.deadAdapters);

	// Rank once per (adapter, question): dead adapters rank nothing (they score zero and say zero).
	const ranked = new Map<RecallAdapterName, string[][]>();
	for (const adapter of policy.adapterOrder) {
		ranked.set(
			adapter,
			dead.has(adapter)
				? goldenSet.map(() => [])
				: goldenSet.map((question) =>
						rankDocs(
							question.query,
							corpus.docs.filter((doc) => doc.adapter === adapter),
						),
					),
		);
	}

	const perAdapter: GoldenAdapterRow[] = policy.adapterOrder.map((adapter) => {
		const lists = ranked.get(adapter) ?? [];
		return rowFor(
			adapter,
			lists,
			goldenSet.map(() => corpus.latencyMs[adapter] ?? 0),
			expected,
			budgetFor(policy, adapter).maxItems,
		);
	});

	// The merged row: mergeRecall over each question's per-adapter items.
	const mergedLists: string[][] = [];
	const mergedLatencies: number[] = goldenSet.map(() =>
		Math.max(0, ...policy.adapterOrder.map((a) => corpus.latencyMs[a] ?? 0)),
	);
	goldenSet.forEach((_question, index) => {
		const adapterItems: AdapterItems[] = policy.adapterOrder.map((adapter) => {
			const items: RecallItem[] = (ranked.get(adapter)?.[index] ?? []).map((id) => ({ id }));
			return { source: adapter, items, latencyMs: corpus.latencyMs[adapter] ?? 0 };
		});
		mergedLists.push(mergeRecall(policy, adapterItems).items.map((item) => item.id));
	});
	const merged = rowFor(
		"merged",
		mergedLists,
		mergedLatencies,
		expected,
		policy.totalBudget.maxItems,
	);

	return {
		recallAtK: merged.recallAtK,
		mrr: merged.mrr,
		p50: merged.p50,
		p95: merged.p95,
		perAdapter: [...perAdapter, merged],
	};
}
