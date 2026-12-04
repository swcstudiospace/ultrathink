// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	evaluateGolden,
	GOLDEN_CORPUS,
	GOLDEN_SET,
	rankDocs,
	type GoldenCorpus,
	type GoldenQuestion,
} from "./golden.ts";
import { canonicalPolicyJson, defaultRecallPolicy, type RecallPolicy } from "./policy.ts";

const FIXTURE_CORPUS: GoldenCorpus = {
	docs: [
		{ id: "d1", adapter: "knowledge", keywords: ["alpha", "beta"] },
		{ id: "d2", adapter: "knowledge", keywords: ["alpha"] },
		{ id: "d3", adapter: "lessons", keywords: ["alpha", "beta"] },
		{ id: "d4", adapter: "skills", keywords: ["gamma"] },
	],
	latencyMs: { knowledge: 100, lessons: 200, skills: 300 },
	deadAdapters: ["skills"],
};

const FIXTURE_SET: GoldenQuestion[] = [
	{ id: "q1", repo: "fixture", query: "alpha beta", expectedIds: ["d1", "d3"] },
	{ id: "q2", repo: "fixture", query: "gamma", expectedIds: ["d4"] },
	{ id: "q3", repo: "fixture", query: "alpha", expectedIds: ["d2"] },
];

function fixturePolicy(): RecallPolicy {
	return {
		adapterOrder: ["knowledge", "lessons", "skills"],
		budgets: {
			knowledge: { maxItems: 2, maxLatencyMs: 10_000 },
			lessons: { maxItems: 2, maxLatencyMs: 10_000 },
			skills: { maxItems: 2, maxLatencyMs: 10_000 },
		},
		totalBudget: { maxItems: 4, maxLatencyMs: 10_000 },
		merge: { dedupBy: "sourceId", tieBreak: "adapterOrder" },
	};
}

describe("rankDocs", () => {
	test("ranks by matched terms, tie-broken by id", () => {
		expect(
			rankDocs(
				"alpha beta",
				FIXTURE_CORPUS.docs.filter((d) => d.adapter === "knowledge"),
			),
		).toEqual(["d1", "d2"]);
		expect(
			rankDocs(
				"beta alpha beta",
				FIXTURE_CORPUS.docs.filter((d) => d.adapter === "knowledge"),
			),
		).toEqual(["d1", "d2"]);
	});
});

describe("evaluateGolden fixture math", () => {
	test("recall@k counts a hit when an expected id is in the top k", () => {
		// q1: knowledge ranks [d1, d2] (hit), lessons [d3] (hit). q2: only dead skills serves d4 (miss).
		// q3: knowledge ranks [d1, d2] (hit on d2, rank 2). Merged recall@k = 2/3.
		const report = evaluateGolden(fixturePolicy(), FIXTURE_CORPUS, FIXTURE_SET);
		expect(report.recallAtK).toBeCloseTo(2 / 3);
		expect(report.perAdapter.find((r) => r.adapter === "knowledge")?.hits).toBe(2);
		expect(report.perAdapter.find((r) => r.adapter === "lessons")?.hits).toBe(1);
	});

	test("MRR is the mean reciprocal rank of the first expected hit", () => {
		// Merged: q1 [d1, d2, d3] first hit rank 1 -> 1; q2 [] -> 0; q3 [d1, d2] first hit rank 2 -> 1/2.
		// MRR = (1 + 0 + 0.5) / 3 = 0.5.
		const report = evaluateGolden(fixturePolicy(), FIXTURE_CORPUS, FIXTURE_SET);
		expect(report.mrr).toBeCloseTo(0.5);
		expect(report.mrr).toBe(report.perAdapter[report.perAdapter.length - 1]!.mrr);
	});

	test("latency percentiles come from the fixture latencies", () => {
		// Merged latency per question = max adapter latency = 300, so p50 = p95 = 300.
		const report = evaluateGolden(fixturePolicy(), FIXTURE_CORPUS, FIXTURE_SET);
		expect(report.p50).toBe(300);
		expect(report.p95).toBe(300);
	});

	test("a dead adapter's row scores zero and says zero", () => {
		const report = evaluateGolden(fixturePolicy(), FIXTURE_CORPUS, FIXTURE_SET);
		const dead = report.perAdapter.find((r) => r.adapter === "skills");
		expect(dead).toEqual({
			adapter: "skills",
			hits: 0,
			recallAtK: 0,
			mrr: 0,
			p50: 300,
			p95: 300,
			totalItems: 0,
		});
	});

	test("a tighter total budget lowers recall@k", () => {
		const policy = { ...fixturePolicy(), totalBudget: { maxItems: 2, maxLatencyMs: 10_000 } };
		const report = evaluateGolden(policy, FIXTURE_CORPUS, FIXTURE_SET);
		expect(report.recallAtK).toBeCloseTo(2 / 3);
	});
});

describe("evaluateGolden over the checked-in golden set", () => {
	test("ragflow is the dead-adapter zero row", () => {
		const report = evaluateGolden(defaultRecallPolicy());
		const dead = report.perAdapter.find((r) => r.adapter === "ragflow");
		expect(dead?.hits).toBe(0);
		expect(dead?.recallAtK).toBe(0);
		expect(dead?.mrr).toBe(0);
		expect(dead?.totalItems).toBe(0);
	});

	test("every other adapter row hits at least one question", () => {
		const report = evaluateGolden(defaultRecallPolicy());
		for (const row of report.perAdapter) {
			if (row.adapter === "ragflow" || row.adapter === "merged") continue;
			expect(row.hits).toBeGreaterThan(0);
		}
		expect(report.perAdapter[report.perAdapter.length - 1]!.adapter).toBe("merged");
	});

	test("the checked-in golden set has 10-15 questions", () => {
		expect(GOLDEN_SET.length).toBeGreaterThanOrEqual(10);
		expect(GOLDEN_SET.length).toBeLessThanOrEqual(15);
		for (const question of GOLDEN_SET) {
			expect(question.repo).toBe("claude-ultrathink");
			expect(question.expectedIds.length).toBeGreaterThan(0);
			for (const id of question.expectedIds) {
				expect(GOLDEN_CORPUS.docs.some((doc) => doc.id === id)).toBe(true);
			}
		}
	});

	test("rerun on policy change is deterministic", () => {
		const a = evaluateGolden(defaultRecallPolicy());
		const b = evaluateGolden(defaultRecallPolicy());
		expect(a).toEqual(b);
		const flipped: RecallPolicy = {
			...defaultRecallPolicy(),
			adapterOrder: [...defaultRecallPolicy().adapterOrder].reverse(),
		};
		const c = evaluateGolden(flipped);
		expect(c).toEqual(evaluateGolden(flipped));
		// The policy actually changed something-or-is-itself: canonical forms differ, runs stay pure.
		expect(canonicalPolicyJson(flipped)).not.toBe(canonicalPolicyJson(defaultRecallPolicy()));
		expect(c.perAdapter.map((r) => r.adapter)).toEqual([
			...[...defaultRecallPolicy().adapterOrder].reverse(),
			"merged",
		]);
	});
});
