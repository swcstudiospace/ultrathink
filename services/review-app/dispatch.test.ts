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
import { openReviewStore, type ReviewStore } from "./store.ts";
import type { WorkerFixRequest, WorkerReviewRequest } from "./worker-protocol.ts";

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
			if (path === ".ultrathink/review.json") return null;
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

describe("dispatch lease", () => {
	function leaseFixture(
		during: (
			store: ReviewStore,
			jobId: string,
			clock: { now: number },
			signal: AbortSignal,
		) => Promise<void>,
		/** A worker failure instead of a score, and what happens while its check is being closed. */
		failure?: {
			outcome: Extract<ReviewPipelineOutcome, { status: "failed" }>;
			onFailCheck: (store: ReviewStore) => void;
		},
	) {
		const base = fixture();
		const clock = { now: 1000 };
		const calls: string[] = [];
		const service = createDispatchService({
			config: { mode: "check", stateDir: base.dir, workerSocketPath: join(base.dir, "w.sock") },
			store: base.store,
			broker: {
				async mint() {
					return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
				},
			},
			github: {
				async getPullRequest() {
					return PR;
				},
				async getPullRequestDiff() {
					return "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";
				},
				async listPullRequestFiles() {
					return ["src/x.ts"];
				},
				async getRepoFileText() {
					return null;
				},
			} as unknown as GitHubClient,
			publisher: {
				async startCheck() {
					return 55;
				},
				async failCheck(_job, input) {
					calls.push(`fail:${input.title}`);
					failure?.onFailCheck(base.store);
					return 55;
				},
				async publishScored() {
					calls.push("scored");
					return { checkRunId: 55 };
				},
			},
			now: () => clock.now,
			heartbeatMs: 5,
			prepareCheckout: async () => ({
				dir: base.dir,
				cleanup() {
					// The fake checkout owns nothing to remove.
				},
			}),
			dispatch: async ({ signal }) => {
				await during(base.store, base.jobId, clock, signal as AbortSignal);
				return failure?.outcome ?? scoredOutcome();
			},
		});
		return { ...base, service, calls };
	}

	test("a long review keeps renewing its lease", async () => {
		let renewed: number | null | undefined;
		const { store, service } = leaseFixture(async (s, id, clock) => {
			clock.now = 500_000;
			await Bun.sleep(30);
			renewed = s.getJob(id)?.leaseExpiresAt;
		});
		try {
			expect(await service.runOnce()).toMatchObject({ published: 1 });
			expect(renewed).toBe(500_000 + 20 * 60 * 1000);
		} finally {
			store.close();
		}
	});

	test("a job superseded mid-review publishes no score and stays superseded", async () => {
		const { store, service, jobId, calls } = leaseFixture(async (s) => {
			s.enqueueJob(
				{
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "9999999",
				},
				1100,
				"test",
			);
		});
		try {
			expect(await service.runOnce(1)).toMatchObject({ claimed: 1, published: 0, terminal: 1 });
			expect(calls).toEqual(["fail:Review superseded"]);
			expect(store.getJob(jobId)?.state).toBe("superseded");
		} finally {
			store.close();
		}
	});

	test("a job superseded while its failure is reported stays superseded", async () => {
		const { store, service, jobId } = leaseFixture(async () => undefined, {
			outcome: { status: "failed", failureClass: "degraded_coverage", error: "boom" },
			onFailCheck: (s) => {
				s.enqueueJob(
					{
						installationId: 7,
						repoId: 42,
						repoFullName: "swcstudiospace/ultrathink",
						prNumber: 9,
						headSha: "9999999",
					},
					1100,
					"test",
				);
			},
		});
		try {
			expect(await service.runOnce(1)).toMatchObject({ claimed: 1, terminal: 1 });
			expect(store.getJob(jobId)?.state).toBe("superseded");
		} finally {
			store.close();
		}
	});

	describe("dispatch interruption", () => {
		/** A worker call that never answers: it ends only when the caller aborts it. */
		function unanswered(signal: AbortSignal): Promise<never> {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			return promise;
		}

		test("a supersede aborts the running worker call", async () => {
			const { store, service, jobId, calls } = leaseFixture(async (s, _id, _clock, signal) => {
				const aborted = unanswered(signal);
				s.enqueueJob(
					{
						installationId: 7,
						repoId: 42,
						repoFullName: "swcstudiospace/ultrathink",
						prNumber: 9,
						headSha: "9999999",
					},
					1100,
					"test",
				);
				await aborted;
			});
			try {
				expect(await service.runOnce(1)).toMatchObject({ claimed: 1, published: 0, terminal: 1 });
				expect(calls).toEqual(["fail:Review superseded"]);
				expect(store.getJob(jobId)?.state).toBe("superseded");
			} finally {
				store.close();
			}
		});

		test("a shutdown releases the job without publishing or using up an attempt", async () => {
			const stopping = new AbortController();
			const { store, service, jobId, calls } = leaseFixture(async (_s, _id, _clock, signal) => {
				const aborted = unanswered(signal);
				stopping.abort();
				await aborted;
			});
			try {
				expect(await service.runOnce(5, stopping.signal)).toMatchObject({
					claimed: 1,
					published: 0,
					requeued: 1,
				});
				expect(calls).toEqual([]);
				expect(store.getJob(jobId)).toMatchObject({
					state: "reviewing",
					attempts: 0,
					leaseOwner: null,
					heldUntil: null,
				});
			} finally {
				store.close();
			}
		});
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

describe("dispatch fix loop budgets (Phase 178)", () => {
	const BUDGET_ENV = [
		"ULTRATHINK_REVIEW_MAX_ROUNDS",
		"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR",
		"ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY",
	] as const;

	function clearBudgetEnv(): () => void {
		const saved = BUDGET_ENV.map((name) => [name, process.env[name]] as const);
		for (const name of BUDGET_ENV) delete process.env[name];
		return () => {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		};
	}

	function subFiveOutcome(): Extract<ReviewPipelineOutcome, { status: "scored" }> {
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
	}

	function startHarness(args: {
		repoConfigJson: string | null;
		reviewOutcome: ReviewPipelineOutcome;
		fixBehavior: "patched" | "throw";
		seedPrior?: { score: number; openFindings: string[] };
	}): {
		dir: string;
		store: ReviewStore;
		jobId: string;
		service: {
			runOnce(
				limit?: number,
			): Promise<{ claimed: number; published: number; terminal: number; requeued: number }>;
		};
		failSummaries: string[];
		commits: unknown[];
		fixCalls: () => number;
		reviewRequests: WorkerReviewRequest[];
		fixRequests: WorkerFixRequest[];
		repoConfigFetches: () => number;
	} {
		const dir = mkdtempSync(join(tmpdir(), "review-dispatch-budget-"));
		const store = openReviewStore(join(dir, "review.sqlite"));
		store.upsertInstallation({
			id: 7,
			accountLogin: "swcstudiospace",
			accountType: "Organization",
			status: "active",
			permissions: {},
			now: 1,
		});
		if (args.seedPrior) {
			const prior = store.enqueueJob(
				{
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "oldhead1",
					baseSha: "def4567",
				},
				900,
				"test",
			);
			store.transitionJob(prior.jobId, "reviewing", {
				now: 950,
				eventKind: "ingestion.verified",
				eventDetail: "test",
			});
			store.completeReviewJob(prior.jobId, {
				score: args.seedPrior.score,
				checkRunId: 55,
				now: 951,
				eventDetail: "seeded prior scored round",
			});
			store.appendJobEvent(
				prior.jobId,
				"fix.committed",
				JSON.stringify({
					patchHash: "p".repeat(64),
					files: ["src/x.ts"],
					lines: 2,
					newHead: "abc1234",
					openFindings: args.seedPrior.openFindings,
				}),
				952,
			);
		}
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
		const failSummaries: string[] = [];
		const commits: unknown[] = [];
		let fixCalls = 0;
		const reviewRequests: WorkerReviewRequest[] = [];
		const fixRequests: WorkerFixRequest[] = [];
		let repoConfigFetches = 0;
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
				if (path === ".ultrathink/review.json") {
					repoConfigFetches += 1;
					return args.repoConfigJson;
				}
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
				async failCheck(_job: unknown, input: { summary: string }) {
					failSummaries.push(input.summary);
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
			dispatch: async (input) => {
				reviewRequests.push(input.request);
				return args.reviewOutcome;
			},
			dispatchFix:
				args.fixBehavior === "throw"
					? async (input) => {
							fixCalls += 1;
							fixRequests.push(input.request);
							throw new Error("transport down");
						}
					: async (input) => {
							fixCalls += 1;
							fixRequests.push(input.request);
							return {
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
							};
						},
		});
		return {
			dir,
			store,
			jobId,
			service,
			failSummaries,
			commits,
			fixCalls: () => fixCalls,
			reviewRequests,
			fixRequests,
			repoConfigFetches: () => repoConfigFetches,
		};
	}

	function handoffReasons(store: ReviewStore, jobId: string): string[] {
		return store
			.listJobEvents(jobId)
			.filter((event) => event.kind === "fix.handoff")
			.map((event) => event.detail);
	}

	function invocationEvents(
		store: ReviewStore,
		jobId: string,
	): { phase: string; ok: boolean; error?: string }[] {
		return store
			.listJobEvents(jobId)
			.filter((event) => event.kind === "model.invocation")
			.map((event) => JSON.parse(event.detail) as { phase: string; ok: boolean; error?: string });
	}

	test("a tightened per-PR budget is respected: breach ends in HANDOFF_BUDGET with blockers, no new round", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			// Server default is 100; the repo tightens to 1, and the review call itself
			// consumes it before the fix round starts.
			repoConfigJson: JSON.stringify({ maxRounds: 3, maxInvocationsPerPr: 1 }),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toEqual({
				claimed: 1,
				published: 0,
				terminal: 1,
				requeued: 0,
			});
			expect(harness.fixCalls()).toBe(0);
			expect(harness.commits).toEqual([]);
			expect(handoffReasons(harness.store, harness.jobId)).toEqual(["HANDOFF_BUDGET"]);
			expect(harness.failSummaries).toHaveLength(1);
			expect(harness.failSummaries[0]).toContain("Remaining blockers:");
			expect(harness.failSummaries[0]).toContain("F1");
			expect(harness.failSummaries[0]).toContain("below 5/5");
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("an over-ceiling repo budget ends invalid_repo_config before any model call", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ maxRounds: 99 }),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toMatchObject({ claimed: 1, terminal: 1 });
			expect(harness.reviewRequests).toEqual([]);
			expect(harness.fixCalls()).toBe(0);
			expect(harness.commits).toEqual([]);
			expect(invocationEvents(harness.store, harness.jobId)).toEqual([]);
			expect(harness.store.getJob(harness.jobId)).toMatchObject({ state: "needs_human" });
			expect(
				harness.store
					.listJobEvents(harness.jobId)
					.filter((event) => event.kind === "dispatch.terminal")
					.map((event) => event.detail),
			).toEqual(["invalid_repo_config"]);
			expect(handoffReasons(harness.store, harness.jobId)).toEqual([]);
			expect(harness.failSummaries).toHaveLength(1);
			expect(harness.failSummaries[0]).toContain("invalid");
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("repo model fields are forwarded to both worker requests from one config snapshot", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({
				maxRounds: 3,
				model: "muse-ember-1.0",
				fallbackModel: "muse-spark-1.3",
			}),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toMatchObject({ claimed: 1, published: 1 });
			const selection = { model: "muse-ember-1.0", fallbackModel: "muse-spark-1.3" };
			expect(harness.reviewRequests).toHaveLength(1);
			expect(harness.reviewRequests[0]?.modelSelection).toEqual(selection);
			expect(harness.fixRequests).toHaveLength(1);
			expect(harness.fixRequests[0]?.modelSelection).toEqual(selection);
			expect(harness.repoConfigFetches()).toBe(1);
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("absent repo model fields omit the selection envelope on both worker requests", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ maxRounds: 3 }),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toMatchObject({ claimed: 1, published: 1 });
			expect(harness.reviewRequests).toHaveLength(1);
			expect(Object.keys(harness.reviewRequests[0] ?? {})).not.toContain("modelSelection");
			expect(harness.fixRequests).toHaveLength(1);
			expect(Object.keys(harness.fixRequests[0] ?? {})).not.toContain("modelSelection");
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("an unknown repo model ends invalid_repo_config with no review invocation", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ model: "muse-nope-9.9" }),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toMatchObject({ claimed: 1, terminal: 1 });
			expect(harness.reviewRequests).toEqual([]);
			expect(harness.fixCalls()).toBe(0);
			expect(invocationEvents(harness.store, harness.jobId)).toEqual([]);
			expect(harness.store.getJob(harness.jobId)).toMatchObject({ state: "needs_human" });
			expect(
				harness.store
					.listJobEvents(harness.jobId)
					.filter((event) => event.kind === "dispatch.terminal")
					.map((event) => event.detail),
			).toEqual(["invalid_repo_config"]);
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("a fix transport failure is recorded as a consumed invocation and requeues while budget remains", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ maxRounds: 3 }),
			reviewOutcome: subFiveOutcome(),
			fixBehavior: "throw",
		});
		try {
			expect(await harness.service.runOnce()).toEqual({
				claimed: 1,
				published: 0,
				terminal: 0,
				requeued: 1,
			});
			expect(harness.fixCalls()).toBe(1);
			expect(harness.commits).toEqual([]);
			// Both the successful review and the failed fix count against the budgets.
			expect(invocationEvents(harness.store, harness.jobId)).toEqual([
				{ phase: "review", ok: true },
				{ phase: "fix", ok: false, error: "Error: transport down" },
			]);
			expect(handoffReasons(harness.store, harness.jobId)).toEqual([]);
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("identical score and open findings after a pushed round end in HANDOFF_NO_PROGRESS", async () => {
		const restoreEnv = clearBudgetEnv();
		const live = subFiveOutcome();
		const openIds = live.result.deducting.map((finding) => finding.id);
		expect(openIds.length).toBeGreaterThan(0);
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ maxRounds: 3 }),
			reviewOutcome: live,
			fixBehavior: "patched",
			seedPrior: { score: live.result.score, openFindings: openIds },
		});
		try {
			expect(await harness.service.runOnce()).toMatchObject({ claimed: 1, terminal: 1 });
			expect(harness.fixCalls()).toBe(0);
			expect(harness.commits).toEqual([]);
			expect(handoffReasons(harness.store, harness.jobId)).toEqual(["HANDOFF_NO_PROGRESS"]);
			expect(harness.failSummaries).toHaveLength(1);
			expect(harness.failSummaries[0]).toContain("Remaining blockers:");
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});

	test("the empty-diff neutral skip consumes no budget", async () => {
		const restoreEnv = clearBudgetEnv();
		const harness = startHarness({
			repoConfigJson: JSON.stringify({ maxRounds: 3 }),
			reviewOutcome: { status: "failed", failureClass: "empty_diff", error: "diff is empty" },
			fixBehavior: "patched",
		});
		try {
			expect(await harness.service.runOnce()).toEqual({
				claimed: 1,
				published: 0,
				terminal: 1,
				requeued: 0,
			});
			expect(harness.fixCalls()).toBe(0);
			expect(invocationEvents(harness.store, harness.jobId)).toEqual([]);
			expect(harness.store.getJob(harness.jobId)).toMatchObject({ score: null });
		} finally {
			restoreEnv();
			harness.store.close();
		}
	});
});

describe("dispatch fix.requested trigger", () => {
	function subFiveOutcome(): Extract<ReviewPipelineOutcome, { status: "scored" }> {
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
	}

	function requestedFixture(requestedOn: "current" | "prior") {
		const dir = mkdtempSync(join(tmpdir(), "review-dispatch-requested-"));
		const store = openReviewStore(join(dir, "review.sqlite"));
		store.upsertInstallation({
			id: 7,
			accountLogin: "swcstudiospace",
			accountType: "Organization",
			status: "active",
			permissions: {},
			now: 1,
		});
		if (requestedOn === "prior") {
			const { jobId: priorId } = store.enqueueJob(
				{
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "old1234",
					baseSha: "def4567",
				},
				800,
				"test",
			);
			store.completeReviewJob(priorId, {
				score: 3,
				checkRunId: 44,
				now: 850,
				eventDetail: "score 3.00",
			});
			store.appendJobEvent(
				priorId,
				"fix.requested",
				"check_run requested_action fix_with_claude head old1234",
				860,
			);
		}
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
		if (requestedOn === "current") {
			store.appendJobEvent(
				jobId,
				"fix.requested",
				"check_run requested_action fix_with_claude head abc1234",
				960,
			);
		}
		const commits: { branch: string; expectedHeadOid: string; message: string }[] = [];
		let fixCalls = 0;
		const github = {
			async getPullRequest() {
				return PR;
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
			dispatch: async () => subFiveOutcome(),
			dispatchFix: async () => {
				fixCalls += 1;
				return {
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
				};
			},
		});
		return { store, service, jobId, commits, fixCalls: () => fixCalls };
	}

	test("an unlabelled PR whose current job carries fix.requested gets one CAS fix commit", async () => {
		const { store, service, jobId, commits } = requestedFixture("current");
		try {
			expect(await service.runOnce()).toMatchObject({ claimed: 1, published: 1 });
			expect(commits).toMatchObject([{ branch: "feat/test", expectedHeadOid: "abc1234" }]);
			expect(store.listJobEvents(jobId).map((e) => e.kind)).toContain("fix.committed");
		} finally {
			store.close();
		}
	});

	test("a fix.requested recorded for an older head does not fire on the newer head", async () => {
		const { store, service, jobId, commits, fixCalls } = requestedFixture("prior");
		try {
			expect(await service.runOnce()).toMatchObject({ claimed: 1, published: 1 });
			expect(fixCalls()).toBe(0);
			expect(commits).toEqual([]);
			expect(store.getJob(jobId)?.state).toBe("gate_ready");
			expect(store.listJobEvents(jobId).map((e) => e.kind)).not.toContain("fix.committed");
		} finally {
			store.close();
		}
	});
});
