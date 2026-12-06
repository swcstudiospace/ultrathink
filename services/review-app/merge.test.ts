// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeArtifact, type ReviewArtifact } from "../../src/review/artifact-store.ts";
import {
	ULTRATHINK_CHECK_NAME,
	computeConfidenceScore,
	type ConfidenceScoreResult,
} from "../../src/review/confidence-score.ts";
import type { TokenBroker } from "./app-auth.ts";
import type { CheckRunRecord, GitHubClient, GitHubPullRequest } from "./github-client.ts";
import {
	appMergeGate,
	createMergeService,
	hasWaiverShape,
	headLabelAttachment,
	type MergeGateInput,
} from "./merge.ts";
import { openReviewStore } from "./store.ts";

const HEAD = "abc1234";
const BASE = "def4567";
const CI_CHECK = "Check and test (Bun latest)";
const DIFF = [
	"diff --git a/src/x.ts b/src/x.ts",
	"--- a/src/x.ts",
	"+++ b/src/x.ts",
	"@@ -1 +1 @@",
	"-old();",
	"+new();",
	"",
].join("\n");

function fiveResult(): ConfidenceScoreResult {
	return computeConfidenceScore({
		identity: {
			headSha: HEAD,
			baseSha: BASE,
			diffHash: "a".repeat(64),
			currentHeadSha: HEAD,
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
		deterministicGates: [{ name: CI_CHECK, ran: true, passed: true }],
		ledger: [],
	});
}

function checkRun(id: number, name: string, conclusion: string | null = "success"): CheckRunRecord {
	return { id, name, status: "completed", conclusion, headSha: HEAD };
}

function gateInput(overrides: Partial<MergeGateInput> = {}): MergeGateInput {
	return {
		result: fiveResult(),
		artifactHashValid: true,
		currentHeadSha: HEAD,
		requiredChecks: [CI_CHECK, ULTRATHINK_CHECK_NAME],
		checkRuns: [checkRun(1, CI_CHECK), checkRun(2, ULTRATHINK_CHECK_NAME)],
		openReviewThreads: 0,
		prState: "open",
		prMerged: false,
		draft: false,
		mergeable: true,
		fork: false,
		changesRequested: false,
		leaseCurrent: true,
		sensitivePathsTouched: false,
		botLineShare: 0,
		humanApproved: false,
		...overrides,
	};
}

describe("appMergeGate", () => {
	test("a complete canonical 5/5 for the current head passes", () => {
		expect(appMergeGate(gateInput())).toEqual({ ok: true, reasons: [] });
	});

	test("score, identity, coverage, and waiver clauses fail closed", () => {
		const five = fiveResult();
		expect(
			appMergeGate(gateInput({ result: { ...five, score: 4.99, isFive: false } })).reasons,
		).toContain("score_not_five");
		expect(appMergeGate(gateInput({ result: null })).reasons).toContain(
			"artifact_missing_or_invalid",
		);
		expect(appMergeGate(gateInput({ artifactHashValid: false })).reasons).toContain(
			"artifact_missing_or_invalid",
		);
		expect(appMergeGate(gateInput({ currentHeadSha: "9999999" })).reasons).toContain("stale_head");
		expect(
			appMergeGate(
				gateInput({ result: { ...five, coverage: { ...five.coverage, filesReviewed: 0 } } }),
			).reasons,
		).toContain("coverage_incomplete");
		expect(appMergeGate(gateInput({ waiverPresent: true })).reasons).toContain("waiver_present");
	});

	test("required checks must exist for this head and succeed, unless explicitly skippable", () => {
		expect(
			appMergeGate(gateInput({ checkRuns: [checkRun(2, ULTRATHINK_CHECK_NAME)] })).reasons,
		).toContain(`required_check_missing:${CI_CHECK}`);
		expect(appMergeGate(gateInput({ requiredChecks: ["none"] })).reasons).toContain(
			"required_checks_not_configured",
		);
		expect(
			appMergeGate(
				gateInput({
					checkRuns: [checkRun(1, CI_CHECK, "skipped"), checkRun(2, ULTRATHINK_CHECK_NAME)],
				}),
			).reasons,
		).toContain(`required_check_not_success:${CI_CHECK}`);
		expect(
			appMergeGate(
				gateInput({
					requiredChecks: [{ name: CI_CHECK, allowSkipped: true }, ULTRATHINK_CHECK_NAME],
					checkRuns: [checkRun(1, CI_CHECK, "skipped"), checkRun(2, ULTRATHINK_CHECK_NAME)],
				}),
			).ok,
		).toBe(true);
		expect(
			appMergeGate(
				gateInput({
					checkRuns: [
						{ ...checkRun(1, CI_CHECK), headSha: "9999999" },
						checkRun(2, ULTRATHINK_CHECK_NAME),
					],
				}),
			).reasons,
		).toContain(`required_check_missing:${CI_CHECK}`);
	});

	test("PR state, conversation, lease, and human-approval clauses fail closed", () => {
		expect(appMergeGate(gateInput({ draft: true })).reasons).toContain("pr_draft");
		expect(appMergeGate(gateInput({ fork: true })).reasons).toContain("fork_pr");
		expect(appMergeGate(gateInput({ openReviewThreads: 1 })).reasons).toContain(
			"open_review_threads",
		);
		expect(appMergeGate(gateInput({ changesRequested: true })).reasons).toContain(
			"changes_requested",
		);
		expect(appMergeGate(gateInput({ leaseCurrent: false })).reasons).toContain("lease_stale");
		expect(appMergeGate(gateInput({ sensitivePathsTouched: true })).reasons).toContain(
			"sensitive_paths_without_human_approval",
		);
		expect(appMergeGate(gateInput({ sensitivePathsTouched: true, humanApproved: true })).ok).toBe(
			true,
		);
		expect(appMergeGate(gateInput({ botLineShare: 0.51 })).reasons).toContain(
			"bot_line_share_without_human_approval",
		);
	});
});

const PR: GitHubPullRequest = {
	number: 9,
	nodeId: "PR_9",
	state: "open",
	draft: false,
	merged: false,
	mergeable: true,
	mergeableState: "clean",
	autoMergeEnabled: false,
	headSha: HEAD,
	baseSha: BASE,
	baseRef: "main",
	headRef: "feat/test",
	headRepoFullName: "swcstudiospace/ultrathink",
	fork: false,
	labels: [],
};

function artifact(result: ConfidenceScoreResult = fiveResult()): ReviewArtifact {
	return {
		headSha: HEAD,
		baseSha: BASE,
		diffHash: "a".repeat(64),
		score: result.score,
		confidence: result.modelConfidence,
		model: result.model,
		policyVersion: "confidence_score.v1",
		promptHash: "b".repeat(64),
		findings: [],
		hitlQuestions: [],
		verdict: "pass",
		at: new Date(1000).toISOString(),
		shame: result.shame,
		confidenceScore: result,
	};
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "review-merge-"));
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
			headSha: HEAD,
			baseSha: BASE,
		},
		1000,
		"test",
	);
	store.transitionJob(jobId, "gate_ready", {
		now: 1100,
		eventKind: "review.completed",
		eventDetail: "score 5.00",
	});
	writeArtifact(join(dir, "reviews"), artifact());
	const calls: string[] = [];
	const mergeInputs: { sha: string; mergeMethod: string }[] = [];
	const state = {
		pr: { ...PR },
		files: ["src/x.ts"],
		repoConfigText: null as string | null,
		rules: true,
		enableError: undefined as Error | undefined,
	};
	const github = {
		async getPullRequest() {
			calls.push("getPR");
			return state.pr;
		},
		async listPullRequestFiles() {
			return state.files;
		},
		async getPullRequestDiff() {
			return DIFF;
		},
		async listCheckRuns() {
			return [checkRun(1, CI_CHECK), checkRun(2, ULTRATHINK_CHECK_NAME)];
		},
		async listPullRequestReviews() {
			return [];
		},
		async listReviewThreads() {
			return [];
		},
		async getRepoFileText(_repo: string, path: string) {
			return path === ".github/security-policy.json"
				? JSON.stringify({ requiredChecks: [CI_CHECK] })
				: state.repoConfigText;
		},
		async branchRequiresCheck() {
			return state.rules;
		},
		async enableAutoMerge() {
			calls.push("enable");
			if (state.enableError) throw state.enableError;
			state.pr = { ...state.pr, autoMergeEnabled: true };
		},
		async disableAutoMerge() {
			calls.push("disable");
			state.pr = { ...state.pr, autoMergeEnabled: false };
		},
		async mergePullRequest(
			_repo: string,
			_number: number,
			input: { sha: string; mergeMethod: string },
		) {
			calls.push("merge");
			mergeInputs.push(input);
			return { sha: "merge123" };
		},
	} as unknown as GitHubClient;
	const broker: TokenBroker = {
		async mint() {
			return { token: "tok", expiresAt: Date.now() + 3_600_000, permissions: {} };
		},
	};
	const service = createMergeService({
		config: { mode: "merge", stateDir: dir, appId: 12345 },
		store,
		broker,
		github,
		now: () => 2000,
	});
	return { store, service, jobId, calls, mergeInputs, state };
}

describe("merge service", () => {
	test("a gate-ready 5/5 arms auto-merge and waits in merging", async () => {
		const { store, service, jobId, calls } = fixture();
		try {
			expect(await service.runOnce()).toMatchObject({ claimed: 1, armed: 1, merged: 0 });
			expect(calls).toContain("enable");
			expect(calls).not.toContain("merge");
			expect(store.getJob(jobId)?.state).toBe("merging");
			expect(store.listJobEvents(jobId).map((event) => event.kind)).toContain(
				"merge.automerge_armed",
			);
		} finally {
			store.close();
		}
	});

	test("a merging job completes only when GitHub reports the PR merged", async () => {
		const { store, service, jobId, state } = fixture();
		try {
			store.transitionJob(jobId, "merging", {
				now: 1200,
				eventKind: "merge.automerge_armed",
				eventDetail: "method SQUASH",
			});
			state.pr = { ...state.pr, state: "closed", merged: true, autoMergeEnabled: false };
			expect(await service.runOnce()).toMatchObject({ claimed: 0, merged: 1 });
			expect(store.getJob(jobId)?.state).toBe("merged");
		} finally {
			store.close();
		}
	});

	test("a head change while merging disarms auto-merge before any merge call", async () => {
		const { store, service, jobId, calls, state } = fixture();
		try {
			store.transitionJob(jobId, "merging", {
				now: 1200,
				eventKind: "merge.automerge_armed",
				eventDetail: "method SQUASH",
			});
			state.pr = { ...state.pr, headSha: "9999999", autoMergeEnabled: true };
			expect(await service.runOnce()).toMatchObject({ disarmed: 1, terminal: 1 });
			expect(calls).toEqual(["getPR", "disable"]);
			expect(store.getJob(jobId)).toMatchObject({
				state: "superseded",
				terminalReason: "head_moved_while_merging",
			});
		} finally {
			store.close();
		}
	});

	test("a sensitive-path 5/5 waits for a human instead of arming", async () => {
		const { store, service, jobId, calls, state } = fixture();
		try {
			state.files = ["src/auth/token.ts"];
			state.repoConfigText = JSON.stringify({ sensitiveGlobs: ["src/auth/**"] });
			expect(await service.runOnce()).toMatchObject({ claimed: 1, terminal: 1, armed: 0 });
			expect(calls).not.toContain("enable");
			expect(store.getJob(jobId)).toMatchObject({
				state: "needs_human",
				terminalReason: "READY_NEEDS_HUMAN",
			});
		} finally {
			store.close();
		}
	});

	test("merge is refused when no ruleset requires the App check", async () => {
		const { store, service, jobId, calls, state } = fixture();
		try {
			state.rules = false;
			expect(await service.runOnce()).toMatchObject({ claimed: 1, terminal: 1 });
			expect(calls).not.toContain("enable");
			expect(store.getJob(jobId)).toMatchObject({
				state: "needs_human",
				terminalReason: "ruleset_missing",
			});
		} finally {
			store.close();
		}
	});

	test("the REST fallback merges with the expected head sha when auto-merge cannot arm", async () => {
		const { store, service, jobId, calls, mergeInputs, state } = fixture();
		try {
			state.enableError = new Error("auto-merge is disabled");
			expect(await service.runOnce()).toMatchObject({ claimed: 1, merged: 1 });
			expect(calls).toContain("merge");
			expect(mergeInputs).toEqual([{ sha: HEAD, mergeMethod: "SQUASH" }]);
			expect(store.getJob(jobId)?.state).toBe("merged");
		} finally {
			store.close();
		}
	});
});

describe("phase 181 fast-track", () => {
	test("any waiver-shaped input fails closed with a named waiver_present reason", () => {
		expect(hasWaiverShape(gateInput())).toBe(false);
		expect(hasWaiverShape(gateInput({ waiverPresent: true }))).toBe(true);
		for (const shaped of [
			{ waiver: true },
			{ waivers: ["owner-approval"] },
			{ override: "break-glass" },
			{ bypassGate: 1 },
			{ skip_checks: true },
			{ forceMerge: "yes" },
		] as const) {
			expect(hasWaiverShape({ ...gateInput(), ...shaped })).toBe(true);
			expect(appMergeGate({ ...gateInput(), ...shaped }).reasons).toContain("waiver_present");
		}
		expect(appMergeGate(gateInput({ waiverPresent: true })).ok).toBe(false);
	});

	test("falsy waiver-shaped fields do not fail the gate", () => {
		expect(hasWaiverShape({ ...gateInput(), waiver: false })).toBe(false);
		expect(appMergeGate({ ...gateInput(), waiver: false } as MergeGateInput).ok).toBe(true);
	});

	test("head score labels attach to the reviewed head without changing the predicate", () => {
		const labels = [
			{
				headSha: HEAD,
				score: 5,
				modelConfidence: 0.9,
				isFive: true,
				model: "muse-spark-1.3-contributor",
				labelledAt: "2026-12-06T00:00:00Z",
			},
		];
		expect(headLabelAttachment({ currentHeadSha: HEAD, headScoreLabels: labels })).toEqual({
			headSha: HEAD,
			labelCount: 1,
			labels,
		});
		expect(headLabelAttachment({ currentHeadSha: "other00", headScoreLabels: labels })).toEqual({
			headSha: "other00",
			labelCount: 0,
			labels: [],
		});
		expect(appMergeGate(gateInput({ headScoreLabels: labels })).ok).toBe(true);
	});
});
