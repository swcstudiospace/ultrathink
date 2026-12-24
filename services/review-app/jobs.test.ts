// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallationToken, TokenBroker } from "./app-auth.ts";
import { GitHubApiError, type GitHubClient, type GitHubPullRequest } from "./github-client.ts";
import { createIngestionService } from "./jobs.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";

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

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "review-jobs-"));
	const store = openReviewStore(join(dir, "review.sqlite"));
	store.upsertInstallation({
		id: 7,
		accountLogin: "swcstudiospace",
		accountType: "Organization",
		status: "active",
		permissions: { checks: "write" },
		now: 1,
	});
	const mintCalls: { installationId: number; repositoryId?: number; role: string }[] = [];
	const broker: TokenBroker = {
		async mint(input): Promise<InstallationToken> {
			mintCalls.push(input);
			return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
		},
	};
	const state: {
		pr: GitHubPullRequest;
		files: string[];
		configText: string | null;
		openPrs: GitHubPullRequest[];
		installationRepos: { id: number; fullName: string }[];
		prError?: Error;
		onPr?: () => void;
	} = {
		pr: PR,
		files: ["src/x.ts"],
		configText: null,
		openPrs: [],
		installationRepos: [{ id: 42, fullName: "swcstudiospace/ultrathink" }],
	};
	const github: GitHubClient = {
		async getPullRequest() {
			state.onPr?.();
			if (state.prError) throw state.prError;
			return state.pr;
		},
		async listOpenPullRequests() {
			return state.openPrs;
		},
		async listPullRequestFiles() {
			return state.files;
		},
		async listInstallationRepositories() {
			return state.installationRepos;
		},
		async getRepoFileText() {
			return state.configText;
		},
		async getPullRequestDiff() {
			throw new Error("unused in ingestion tests");
		},
		async listCheckRuns() {
			return [];
		},
		async createCheckRun() {
			throw new Error("unused in ingestion tests");
		},
		async updateCheckRun() {
			throw new Error("unused in ingestion tests");
		},
		async listPullRequestReviews() {
			return [];
		},
		async createPullRequestReview() {
			throw new Error("unused in ingestion tests");
		},
		async listReviewThreads() {
			return [];
		},
		async resolveReviewThread() {
			// Unused in ingestion tests; present only to satisfy the client surface.
		},
		async replyToReviewThread() {
			// Unused in ingestion tests; present only to satisfy the client surface.
		},
		async createCommitOnBranch() {
			throw new Error("unused in ingestion tests");
		},
		async branchRequiresCheck() {
			return false;
		},
		async enableAutoMerge() {
			throw new Error("unused in ingestion tests");
		},
		async disableAutoMerge() {
			throw new Error("unused in ingestion tests");
		},
		async mergePullRequest() {
			throw new Error("unused in ingestion tests");
		},
		async createIssue() {
			throw new Error("unused in ingestion tests");
		},
		async createLabel() {
			throw new Error("unused in ingestion tests");
		},
		async getCollaboratorPermission() {
			throw new Error("unused in ingestion tests");
		},
		async searchWorkOrderIssue() {
			throw new Error("unused in ingestion tests");
		},
		async listIssueComments() {
			throw new Error("unused in ingestion tests");
		},
		async createIssueComment() {
			throw new Error("unused in ingestion tests");
		},
		async updateIssueComment() {
			throw new Error("unused in ingestion tests");
		},
	};
	const clock = { now: 1000 };
	const service = createIngestionService({
		config: { mode: "shadow" },
		store,
		broker,
		github,
		now: () => clock.now,
		owner: "test-ingestion",
	});
	return { store, service, state, mintCalls, clock };
}

function enqueue(store: ReviewStore): string {
	return store.enqueueJob(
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
	).jobId;
}

describe("ingestion", () => {
	test("a verified PR moves queued -> leased -> reviewing with an audit trail", async () => {
		const { store, service, mintCalls } = fixture();
		try {
			const jobId = enqueue(store);
			const summary = await service.runOnce();
			expect(summary).toEqual({ claimed: 1, verified: 1, terminal: 0, requeued: 0 });
			expect(store.getJob(jobId)).toMatchObject({
				state: "reviewing",
				leaseOwner: null,
				attempts: 1,
			});
			expect(store.listJobEvents(jobId).map((e) => e.kind)).toEqual([
				"loop.queued",
				"lease.acquired",
				"ingestion.verified",
			]);
			expect(mintCalls).toEqual([{ installationId: 7, repositoryId: 42, role: "ingestion" }]);
		} finally {
			store.close();
		}
	});

	test("a moved head supersedes; an invalid base config needs a human", async () => {
		const moved = fixture();
		try {
			const jobId = enqueue(moved.store);
			moved.state.pr = { ...PR, headSha: "9999999" };
			expect((await moved.service.runOnce()).terminal).toBe(1);
			expect(moved.store.getJob(jobId)).toMatchObject({
				state: "superseded",
				terminalReason: "head_moved",
			});
		} finally {
			moved.store.close();
		}
		const invalid = fixture();
		try {
			const jobId = enqueue(invalid.store);
			invalid.state.configText = JSON.stringify({ maxRounds: 99 });
			expect((await invalid.service.runOnce()).terminal).toBe(1);
			expect(invalid.store.getJob(jobId)).toMatchObject({
				state: "needs_human",
				terminalReason: "invalid_repo_config",
			});
		} finally {
			invalid.store.close();
		}
	});

	test("a retryable failure does not resurrect a job superseded in flight", async () => {
		const { store, service, state } = fixture();
		try {
			const jobId = enqueue(store);
			state.prError = new GitHubApiError("github api request failed (503)", 503);
			state.onPr = () =>
				store.enqueueJob(
					{ installationId: 7, repoId: 42, repoFullName: "swcstudiospace/ultrathink", prNumber: 9, headSha: "9999999" },
					2000,
					"test",
				);
			await service.runOnce();
			expect(store.getJob(jobId)?.state).toBe("superseded");
		} finally {
			store.close();
		}
	});

	test("a retryable API failure is held, then verifies once due", async () => {
		const { store, service, state, clock } = fixture();
		try {
			const jobId = enqueue(store);
			state.prError = new GitHubApiError("github api request failed (503)", 503);
			expect(await service.runOnce()).toMatchObject({ claimed: 1, requeued: 1 });
			expect(store.getJob(jobId)).toMatchObject({ state: "queued", attempts: 1 });
			state.prError = undefined;
			expect(await service.runOnce()).toMatchObject({ claimed: 0 });
			clock.now += 60_000;
			expect(await service.runOnce()).toMatchObject({ claimed: 1, verified: 1 });
			expect(store.getJob(jobId)).toMatchObject({ state: "reviewing", attempts: 2 });
		} finally {
			store.close();
		}
	});
});

describe("reconciler", () => {
	test("open PRs are enqueued exactly once across runs", async () => {
		const { store, service, state } = fixture();
		try {
			state.openPrs = [PR, { ...PR, number: 10, headSha: "aaaaaaa", draft: true }];
			expect(await service.reconcileOnce()).toEqual({
				installations: 1,
				repositories: 1,
				enqueued: 1,
			});
			expect(await service.reconcileOnce()).toMatchObject({ enqueued: 0 });
			expect(store.listJobsForPr(42, 9)).toHaveLength(1);
			expect(store.listJobsForPr(42, 10)).toEqual([]);
		} finally {
			store.close();
		}
	});
});
