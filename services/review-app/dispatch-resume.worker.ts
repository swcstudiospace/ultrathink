// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Test worker for dispatch-resume.test.ts: `bun dispatch-resume.worker.ts <dir> <step>` runs the review dispatcher on
 * the store in <dir> and hangs at the given step, having printed `reached`, so the test can kill the service there. The
 * test process runs the same job through {@link openDispatch} afterwards.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeConfidenceScore } from "../../src/review/confidence-score.ts";
import { parseFindingCards } from "../../src/review/finding-card.ts";
import { createDispatchService, type DispatchDeps } from "./dispatch.ts";
import type { FixPipelineOutcome } from "./fix-pipeline.ts";
import type { GitHubClient } from "./github-client.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";
import { openReviewStore } from "./store.ts";

const HEAD = "abc1234";
const BASE = "def4567";
const GATE = "Check and test";

/** A call to something outside the dispatcher, in the order a run makes them. */
export type Step = "review" | "report" | "publish" | "fix" | "push";

/** Everything done outside the dispatcher, one step a line. It outlives any process, as a pushed commit does. */
export class Ledger {
	readonly #path: string;
	constructor(dir: string) {
		this.#path = join(dir, "steps.txt");
	}
	add(step: Step): void {
		appendFileSync(this.#path, `${step}\n`);
	}
	steps(): string[] {
		return existsSync(this.#path) ? readFileSync(this.#path, "utf8").split("\n").slice(0, -1) : [];
	}
}

/** A review with one proven finding, which the fix loop then works on. */
function reviewOutcome(): Extract<ReviewPipelineOutcome, { status: "scored" }> {
	const cards = parseFindingCards(
		JSON.stringify({
			findings: [
				{
					id: "F1",
					claim: "unchecked input reaches the sink",
					file: "src/x.ts",
					lines: [1, 1],
					snippet: "sink(req.body);",
					category: "security",
					impact: "high",
					evidence_type: "llm_assertion",
					speculative: false,
				},
			],
		}),
	);
	const card = cards.ok ? cards.findings[0] : undefined;
	if (!card) throw new Error("the finding does not parse");
	const diffHash = "a".repeat(64);
	const result = computeConfidenceScore({
		identity: {
			headSha: HEAD,
			baseSha: BASE,
			diffHash,
			currentHeadSha: HEAD,
			computedDiffHash: diffHash,
		},
		claimedScore: 3,
		modelConfidence: 0.9,
		model: "muse-spark-1.3-contributor",
		findings: [{ card, gauntletStatus: "proven" }],
		coverage: {
			filesInDiff: 1,
			filesReviewed: 1,
			diffBytes: 10,
			llmSkipped: false,
			gauntletDegraded: false,
		},
		deterministicGates: [{ name: GATE, ran: true, passed: true }],
		ledger: [],
	});
	return {
		status: "scored",
		result,
		tier: "T2",
		artifact: {
			headSha: HEAD,
			baseSha: BASE,
			diffHash,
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

const PATCHED: FixPipelineOutcome = {
	status: "patched",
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

interface Scenario {
	now: number;
	/** Runs ahead of each step; a throw is that step failing. */
	before?: (step: Step) => Promise<void> | void;
	/** What the required check on the head says. */
	gate?: "success" | "failure";
	fixOutcome?: FixPipelineOutcome;
	reviewFailure?: Extract<ReviewPipelineOutcome, { status: "failed" }>;
	limits?: Partial<DispatchDeps["config"]>;
}

/** The dispatcher on the store in `dir`, with one verified pull request to review and fix. */
export function openDispatch(dir: string, scenario: Scenario) {
	const {
		now,
		before,
		gate = "success",
		fixOutcome = PATCHED,
		reviewFailure,
		limits = {},
	} = scenario;
	const ledger = new Ledger(dir);
	const store = openReviewStore(join(dir, "review.sqlite"));
	const { jobId, created } = store.enqueueJob(
		{
			installationId: 7,
			repoId: 42,
			repoFullName: "acme/widgets",
			prNumber: 9,
			headSha: HEAD,
			baseSha: BASE,
		},
		900,
		"test",
	);
	if (created) {
		store.transitionJob(jobId, "reviewing", {
			now: 950,
			eventKind: "ingestion.verified",
			eventDetail: "test",
		});
	}
	const step = async <T>(name: Step, value: T): Promise<T> => {
		await before?.(name);
		ledger.add(name);
		return value;
	};
	const github: Partial<GitHubClient> = {
		getPullRequest: async () => ({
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
			headRepoFullName: "acme/widgets",
			fork: false,
			labels: ["ultrathink:fix"],
		}),
		getPullRequestDiff: async () => "diff --git a/src/x.ts b/src/x.ts\n+sink(req.body);\n",
		listPullRequestFiles: async () => ["src/x.ts"],
		getRepoFileText: async (_repo, path) => {
			if (path === ".github/security-policy.json")
				return JSON.stringify({ requiredChecks: [GATE] });
			return path === "src/x.ts" ? "sink(req.body);\n" : null;
		},
		listCheckRuns: async () => [
			{ id: 1, name: GATE, status: "completed", conclusion: gate, headSha: HEAD },
		],
		createCommitOnBranch: () => step("push", { oid: "9999999" }),
	};
	const service = createDispatchService({
		config: {
			mode: "fix",
			stateDir: dir,
			workerSocketPath: join(dir, "worker.sock"),
			maxRounds: 3,
			maxInvocationsPerPr: 10,
			maxInvocationsPerDay: 10,
			...limits,
		},
		store,
		broker: { mint: async () => ({ token: "t", expiresAt: now + 3_600_000, permissions: {} }) },
		github: github as GitHubClient,
		publisher: {
			startCheck: async () => 55,
			failCheck: () => step("report", 55),
			publishScored: () => step("publish", { checkRunId: 55, reviewId: 77 }),
		},
		now: () => now,
		// Each attempt gets its own checkout, as the real one does.
		prepareCheckout: async () => ({
			dir: join(dir, `checkout-${now}`),
			cleanup() {
				// The fake checkout owns nothing to remove.
			},
		}),
		dispatch: () => step("review", reviewFailure ?? reviewOutcome()),
		dispatchFix: () => step("fix", fixOutcome),
	});
	return { store, service, jobId, ledger };
}

if (import.meta.main) {
	const [dir, stopAt] = process.argv.slice(2);
	if (!dir || !stopAt) {
		process.stderr.write("usage: dispatch-resume.worker.ts <dir> <step>\n");
		process.exit(2);
	}
	await openDispatch(dir, {
		now: 1000,
		before: async (step) => {
			if (step !== stopAt) return;
			process.stdout.write("reached\n");
			await Bun.sleep(600_000);
		},
	}).service.runOnce();
}
