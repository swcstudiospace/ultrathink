// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeConfidenceScore } from "../../src/review/confidence-score.ts";
import { parseFindingCards } from "../../src/review/finding-card.ts";
import type { TokenBroker } from "./app-auth.ts";
import { createDispatchService } from "./dispatch.ts";
import type { GitHubClient, GitHubPullRequest } from "./github-client.ts";
import type { Publisher } from "./publish.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";
import { openReviewStore } from "./store.ts";

const PR: GitHubPullRequest = {
	number: 9,
	nodeId: "PR_9",
	state: "open",
	draft: false,
	merged: false,
	mergeable: true,
	mergeableState: "clean",
	autoMergeEnabled: false,
	headSha: "abc1234",
	baseSha: "def4567",
	baseRef: "main",
	headRef: "feat/test",
	headRepoFullName: "swcstudiospace/ultrathink",
	fork: false,
	labels: [],
};

function scoredOutcome(): Extract<ReviewPipelineOutcome, { status: "scored" }> {
	const result = computeConfidenceScore({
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
			diffBytes: 10,
			llmSkipped: false,
			gauntletDegraded: false,
		},
		deterministicGates: [{ name: "check", ran: true, passed: true }],
		ledger: [],
	});
	return {
		status: "scored",
		result,
		tier: "T2",
		artifact: {
			headSha: "abc1234",
			baseSha: "def4567",
			diffHash: "a".repeat(64),
			score: result.score,
			confidence: 0.9,
			model: result.model,
			policyVersion: "confidence_score.v1",
			promptHash: "b".repeat(64),
			findings: [],
			hitlQuestions: [],
			verdict: "pass",
			at: "2026-12-05T00:00:00Z",
			shame: result.shame,
			confidenceScore: result,
		},
		gauntlet: {
			coverage: { total: 0, proven: 0, refuted: 0, unproven: 0, degraded: 0 },
			degraded: false,
			findings: [],
		},
	};
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "review-dispatch-"));
	const store = openReviewStore(join(dir, "review.sqlite"));
	store.upsertInstallation({
		id: 7,
		accountLogin: "swcstudiospace",
		accountType: "Organization",
		status: "active",
		permissions: {},
		now: 1,
	});
	const { jobId } = store.enqueueJob(
		{
			installationId: 7,
			repoId: 42,
			repoFullName: "swcstudiospace/ultrathink",
			prNumber: 9,
			headSha: "abc1234",
			baseSha: "def4567",
		},
		900,
		"test",
	);
	store.transitionJob(jobId, "reviewing", {
		now: 950,
		eventKind: "ingestion.verified",
		eventDetail: "test",
	});
	const broker: TokenBroker = {
		async mint() {
			return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
		},
	};
	const github = {
		async getPullRequest() {
			return PR;
		},
		async getPullRequestDiff() {
			return "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";
		},
		async listPullRequestFiles() {
			return ["src/x.ts"];
		},
		async getRepoFileText(_repo: string, path: string) {
			if (path === ".github/security-policy.json") {
				return JSON.stringify({
					requiredChecks: ["Check and test (Bun latest)", "Ultrathink / Confidence Score"],
				});
			}
			return "const x = 1;\n";
		},
		async listCheckRuns() {
			return [
				{
					id: 1,
					name: "Check and test (Bun latest)",
					status: "completed",
					conclusion: "success",
					headSha: "abc1234",
				},
				{
					id: 2,
					name: "Ultrathink / Confidence Score",
					status: "in_progress",
					conclusion: null,
					headSha: "abc1234",
				},
			];
		},
	} as unknown as GitHubClient;
	const published: string[] = [];
	const publisher: Publisher = {
		async startCheck() {
			published.push("start");
			return 55;
		},
		async failCheck() {
			published.push("fail");
			return 55;
		},
		async publishScored(input) {
			published.push(`scored:${input.outcome.result.score}`);
			return { checkRunId: 55, reviewId: 77 };
		},
	};
	let cleaned = false;
	let dispatchedGates: readonly { name: string; ran: boolean; passed: boolean }[] = [];
	const service = createDispatchService({
		config: { mode: "check", stateDir: dir, workerSocketPath: join(dir, "w.sock") },
		store,
		broker,
		github,
		publisher,
		now: () => 1000,
		prepareCheckout: async () => ({
			dir: join(dir, "checkout"),
			cleanup() {
				cleaned = true;
			},
		}),
		dispatch: async (input) => {
			dispatchedGates = input.request.input.deterministicGates;
			return scoredOutcome();
		},
	});
	return {
		dir,
		store,
		service,
		jobId,
		published,
		wasCleaned: () => cleaned,
		dispatchedGates: () => dispatchedGates,
	};
}

describe("dispatch service", () => {
	test("a verified job is dispatched, published, persisted, and gate-ready", async () => {
		const { dir, store, service, jobId, published, wasCleaned, dispatchedGates } = fixture();
		try {
			expect(await service.runOnce()).toEqual({
				claimed: 1,
				published: 1,
				terminal: 0,
				requeued: 0,
			});
			expect(store.getJob(jobId)).toMatchObject({
				state: "gate_ready",
				score: 5,
				checkRunId: 55,
				reviewId: 77,
			});
			expect(published).toEqual(["start", "scored:5"]);
			// The App's own in-progress check never gates its own score.
			expect(dispatchedGates()).toEqual([
				{ name: "Check and test (Bun latest)", ran: true, passed: true },
			]);
			expect(existsSync(join(dir, "reviews", "abc1234.json"))).toBe(true);
			expect(wasCleaned()).toBe(true);
			expect(store.listJobEvents(jobId).at(-1)?.kind).toBe("review.completed");
		} finally {
			store.close();
		}
	});

	test("shadow mode never claims a job", async () => {
		const { store, jobId } = fixture();
		try {
			const idle = createDispatchService({
				config: { mode: "shadow", stateDir: "/tmp", workerSocketPath: "/tmp/w.sock" },
				store,
				broker: {
					async mint() {
						throw new Error("must not mint in shadow");
					},
				},
				github: {} as GitHubClient,
				publisher: {} as Publisher,
			});
			expect(await idle.runOnce()).toEqual({ claimed: 0, published: 0, terminal: 0, requeued: 0 });
			expect(store.getJob(jobId)?.state).toBe("reviewing");
		} finally {
			store.close();
		}
	});
});

describe("dispatch fix loop", () => {
	test("a labelled sub-5/5 PR gets one CAS fix commit and supersedes to the next head", async () => {
		const dir = mkdtempSync(join(tmpdir(), "review-dispatch-fix-"));
		const store = openReviewStore(join(dir, "review.sqlite"));
		try {
			store.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: {},
				now: 1,
			});
			const { jobId } = store.enqueueJob(
				{
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "abc1234",
					baseSha: "def4567",
				},
				900,
				"test",
			);
			store.transitionJob(jobId, "reviewing", {
				now: 950,
				eventKind: "ingestion.verified",
				eventDetail: "test",
			});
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
						},
					],
				}),
			);
			if (!parsed.ok) throw new Error(parsed.error);
			const result = computeConfidenceScore({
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
				findings: [{ card: parsed.findings[0] as never, gauntletStatus: "proven" }],
				coverage: {
					filesInDiff: 1,
					filesReviewed: 1,
					diffBytes: 10,
					llmSkipped: false,
					gauntletDegraded: false,
				},
				deterministicGates: [{ name: "Check and test (Bun latest)", ran: true, passed: true }],
				ledger: [],
			});
			const outcome: Extract<ReviewPipelineOutcome, { status: "scored" }> = {
				status: "scored",
				result,
				tier: "T2",
				artifact: {
					headSha: "abc1234",
					baseSha: "def4567",
					diffHash: "a".repeat(64),
					score: result.score,
					confidence: 0.9,
					model: result.model,
					policyVersion: "confidence_score.v1",
					promptHash: "b".repeat(64),
					findings: [],
					hitlQuestions: [],
					verdict: "fail",
					at: "2026-12-05T00:00:00Z",
					shame: result.shame,
					confidenceScore: result,
				},
				gauntlet: {
					coverage: { total: 1, proven: 1, refuted: 0, unproven: 0, degraded: 0 },
					degraded: false,
					findings: [],
				},
			};
			const commits: { branch: string; expectedHeadOid: string; message: string }[] = [];
			const github = {
				async getPullRequest() {
					return { ...PR, labels: ["ultrathink:fix"] };
				},
				async getPullRequestDiff() {
					return "diff --git a/src/x.ts b/src/x.ts\n+sink(req.body);\n";
				},
				async listPullRequestFiles() {
					return ["src/x.ts"];
				},
				async getRepoFileText(_repo: string, path: string) {
					if (path === ".github/security-policy.json") {
						return JSON.stringify({ requiredChecks: ["Check and test (Bun latest)"] });
					}
					if (path === ".ultrathink/review.json") return JSON.stringify({ maxRounds: 3 });
					return "sink(req.body);\n";
				},
				async listCheckRuns() {
					return [
						{
							id: 1,
							name: "Check and test (Bun latest)",
							status: "completed",
							conclusion: "success",
							headSha: "abc1234",
						},
					];
				},
				async createCommitOnBranch(
					_repo: string,
					input: { branch: string; expectedHeadOid: string; message: string },
				) {
					commits.push(input);
					return { oid: "9999999" };
				},
			} as unknown as GitHubClient;
			const service = createDispatchService({
				config: { mode: "fix", stateDir: dir, workerSocketPath: join(dir, "w.sock") },
				store,
				broker: {
					async mint() {
						return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
					},
				},
				github,
				publisher: {
					async startCheck() {
						return 55;
					},
					async failCheck() {
						return 55;
					},
					async publishScored() {
						return { checkRunId: 55, reviewId: 77 };
					},
				},
				now: () => 1000,
				prepareCheckout: async () => ({
					dir: join(dir, "checkout"),
					cleanup() {
						// The fake checkout owns nothing to remove.
					},
				}),
				dispatch: async () => outcome,
				dispatchFix: async () => ({
					status: "patched" as const,
					patch: "diff --git a/src/x.ts b/src/x.ts\n+sink(validate(req.body));\n",
					patchHash: "c".repeat(64),
					files: [
						{
							path: "src/x.ts",
							contentsBase64: Buffer.from("sink(validate(req.body));\n").toString("base64"),
						},
					],
					changedLines: 2,
					witnesses: [{ id: "F1", proven: true }],
					testsPassed: true,
				}),
			});
			expect(await service.runOnce()).toMatchObject({ claimed: 1, published: 1 });
			expect(commits).toMatchObject([
				{
					branch: "feat/test",
					expectedHeadOid: "abc1234",
					message: expect.stringContaining("Ultrathink-Round: 1"),
				},
			]);
			expect(store.getJob(jobId)).toMatchObject({ state: "superseded", checkRunId: 55 });
			expect(store.listJobEvents(jobId).map((e) => e.kind)).toContain("fix.committed");
		} finally {
			store.close();
		}
	});
});
