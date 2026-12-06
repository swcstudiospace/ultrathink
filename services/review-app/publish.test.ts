// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	computeConfidenceScore,
	type ConfidenceScoreResult,
} from "../../src/review/confidence-score.ts";
import { parseFindingCards, type FindingCard } from "../../src/review/finding-card.ts";
import {
	createPublisher,
	demotionNotice,
	extractFindingKey,
	parseDiffHunks,
	planThreadReconciliation,
	toCheckRunOutput,
	toReviewComments,
} from "./publish.ts";
import type { TokenBroker } from "./app-auth.ts";
import type { CheckRunRecord, GitHubClient } from "./github-client.ts";
import type { ReviewJob } from "./types.ts";

const DIFF = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -1,3 +1,3 @@",
	" const a = 0;",
	"-sink(validate(req.body));",
	"+sink(req.body);",
	" const z = 2;",
	"",
].join("\n");

function card(): FindingCard {
	const parsed = parseFindingCards(
		JSON.stringify({
			findings: [
				{
					id: "F1",
					claim: "unchecked input reaches the sink",
					file: "src/x.ts",
					lines: [2, 2],
					snippet: "sink(req.body);",
					category: "security",
					impact: "high",
					evidence_type: "llm_assertion",
					speculative: false,
					confidence: 0.9,
				},
			],
		}),
	);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.findings[0] as FindingCard;
}

function scoredResult(): ConfidenceScoreResult {
	return computeConfidenceScore({
		identity: {
			headSha: "abc1234",
			baseSha: "def4567",
			diffHash: "a".repeat(64),
			currentHeadSha: "abc1234",
			computedDiffHash: "a".repeat(64),
		},
		claimedScore: 3,
		modelConfidence: 0.9,
		model: "muse-spark-1.3-contributor",
		findings: [{ card: card(), gauntletStatus: "proven" }],
		coverage: {
			filesInDiff: 1,
			filesReviewed: 1,
			diffBytes: 100,
			llmSkipped: false,
			gauntletDegraded: false,
		},
		deterministicGates: [{ name: "check", ran: true, passed: true }],
		ledger: [],
	});
}

describe("pure planners", () => {
	test("advisory check output is neutral with arithmetic annotations", () => {
		const check = toCheckRunOutput(scoredResult(), { advisory: true });
		expect(check.conclusion).toBe("neutral");
		expect(check.title).toContain("/5");
		expect(check.output.annotations ?? []).toHaveLength(1);
		expect(check.output.annotations?.[0]?.message).toContain("major 0.9 x supported 1");
		expect(toCheckRunOutput(scoredResult(), { advisory: false }).conclusion).toBe("failure");
	});

	test("inline comments anchor only inside hunks and carry the stable marker", () => {
		const result = scoredResult();
		const inside = toReviewComments(result, DIFF);
		expect(inside.comments).toHaveLength(1);
		expect(inside.comments[0]?.body).toContain("ultrathink:finding:");
		expect(inside.summaryOnlyKeys).toEqual([]);
		const noHunks = toReviewComments(result, "diff --git a/other.ts b/other.ts\n");
		expect(noHunks.comments).toEqual([]);
		expect(noHunks.summaryOnlyKeys).toEqual([result.deducting[0]?.stableKey as string]);
		expect(parseDiffHunks(DIFF).get("src/x.ts")).toEqual([{ start: 1, end: 3 }]);
		expect(extractFindingKey(inside.comments[0]?.body ?? "")).toBe(result.deducting[0]?.stableKey);
	});

	test("thread reconciliation resolves gone/refuted, leaves current, reposts outdated", () => {
		const actions = planThreadReconciliation({
			threads: [
				{ id: "gone", isResolved: false, isOutdated: false, stableKey: "k-gone" },
				{ id: "refuted", isResolved: false, isOutdated: false, stableKey: "k-refuted" },
				{ id: "current", isResolved: false, isOutdated: false, stableKey: "k-current" },
				{ id: "stale", isResolved: false, isOutdated: true, stableKey: "k-current" },
				{ id: "foreign", isResolved: false, isOutdated: false },
				{ id: "done", isResolved: true, isOutdated: false, stableKey: "k-gone" },
			],
			currentKeys: new Set(["k-current"]),
			refutedReasons: new Map([["k-refuted", "counterexample: input is validated upstream"]]),
		});
		expect(actions).toEqual([
			{ type: "resolve", threadId: "gone", reply: "Addressed in the latest review round." },
			{
				type: "resolve",
				threadId: "refuted",
				reply: "Refuted in the latest review round: counterexample: input is validated upstream",
			},
			{ type: "leave", threadId: "current", stableKey: "k-current" },
			{ type: "repost", threadId: "stale", stableKey: "k-current" },
			{ type: "leave", threadId: "foreign" },
		]);
	});
});

describe("publisher service", () => {
	test("startCheck adopts an existing run for the job instead of duplicating it", async () => {
		const calls: string[] = [];
		const existing: CheckRunRecord = {
			id: 55,
			name: "Ultrathink / Confidence Score",
			status: "in_progress",
			conclusion: null,
			headSha: "abc1234",
			externalId: "job:job-1",
			appId: 12345,
		};
		const github = {
			async listCheckRuns() {
				calls.push("list");
				return [existing];
			},
			async updateCheckRun() {
				calls.push("update");
				return existing;
			},
			async createCheckRun() {
				calls.push("create");
				return existing;
			},
		} as unknown as GitHubClient;
		const broker: TokenBroker = {
			async mint() {
				return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
			},
		};
		const publisher = createPublisher({ broker, github, appId: 12345 });
		const job = {
			id: "job-1",
			installationId: 7,
			repoId: 42,
			repoFullName: "o/r",
			prNumber: 9,
			headSha: "abc1234",
		} as ReviewJob;
		expect(await publisher.startCheck(job)).toBe(55);
		expect(calls).toEqual(["list", "update"]);
	});
});

describe("phase 181 fast-track", () => {
	function decayedResult(): ConfidenceScoreResult {
		const ledger = Array.from({ length: 40 }, (_, i) => ({
			headSha: String(i).padStart(40, "0"),
			predictedConfidence: 0.95,
			outcome: (i < 18 ? "accepted" : "rejected") as "accepted" | "rejected",
			source: "muse",
			model: "muse-spark-1.3-contributor",
			labelledAt: "2026-12-06T00:00:00Z",
		}));
		return computeConfidenceScore({
			identity: {
				headSha: "abc1234",
				baseSha: "def4567",
				diffHash: "a".repeat(64),
				currentHeadSha: "abc1234",
				computedDiffHash: "a".repeat(64),
			},
			claimedScore: 5,
			modelConfidence: 0.9,
			model: "muse-spark-1.3-contributor",
			findings: [],
			coverage: {
				filesInDiff: 1,
				filesReviewed: 1,
				diffBytes: 100,
				llmSkipped: false,
				gauntletDegraded: false,
			},
			deterministicGates: [{ name: "check", ran: true, passed: true }],
			ledger,
		});
	}

	test("a demoted default is check-visible in the published output", () => {
		expect(demotionNotice(scoredResult())).toBeUndefined();
		const demoted = decayedResult();
		expect(demoted.calibration.demotion.demoted).toBe(true);
		expect(demotionNotice(demoted)).toContain("Demotion: ACTIVE");
		expect(demotionNotice(demoted)).toContain("precision");
		const check = toCheckRunOutput(demoted, { advisory: true });
		expect(check.output.summary).toContain("Demotion: ACTIVE");
		expect(check.output.summary).toContain("Calibration: precision@");
	});

	test("the HITL blocking-question channel stays on the PR thread", () => {
		const blocking = computeConfidenceScore({
			identity: {
				headSha: "abc1234",
				baseSha: "def4567",
				diffHash: "a".repeat(64),
				currentHeadSha: "abc1234",
				computedDiffHash: "a".repeat(64),
			},
			claimedScore: 5,
			modelConfidence: 0.9,
			model: "muse-spark-1.3-contributor",
			findings: [],
			coverage: {
				filesInDiff: 1,
				filesReviewed: 1,
				diffBytes: 100,
				llmSkipped: false,
				gauntletDegraded: false,
			},
			deterministicGates: [{ name: "check", ran: true, passed: true }],
			blockingQuestions: ["Ship it?"],
			ledger: [],
		});
		expect(toCheckRunOutput(blocking, { advisory: true }).conclusion).toBe("action_required");
		expect(toCheckRunOutput(blocking, { advisory: false }).conclusion).toBe("action_required");
	});
});
