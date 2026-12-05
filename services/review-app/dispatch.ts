// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review dispatch (Phase 171): claims one verified (`reviewing`) job at a time, starts its check
 * run, prepares the pinned checkout, sends the bundle to the review worker over its Unix socket,
 * persists the artifact, and publishes the outcome. A publish or transport failure requeues the job
 * to a bounded attempt count - check adoption and review markers make the retry idempotent - and a
 * pipeline failure completes the check as `action_required` instead of inventing a score.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeArtifact } from "../../src/review/artifact-store.ts";
import { readLedger, type CalibrationRecord } from "../../src/review/calibration.ts";
import { redactSecrets } from "../../src/redact.ts";
import type { TokenBroker } from "./app-auth.ts";
import { prepareCheckout, type GitRunner } from "./checkout.ts";
import type { ReviewAppConfig } from "./config.ts";
import type { GitHubClient } from "./github-client.ts";
import { artifactHashOf, type Publisher } from "./publish.ts";
import type { ReviewStore } from "./store.ts";
import type { ReviewJob, ReviewMode } from "./types.ts";
import { dispatchReviewJob } from "./worker-protocol.ts";

const DISPATCH_LEASE_MS = 20 * 60 * 1000;
const MAX_DISPATCH_ATTEMPTS = 5;
const WORKER_TIMEOUT_MS = 15 * 60 * 1000;

export interface DispatchDeps {
	config: Pick<ReviewAppConfig, "mode" | "stateDir" | "workerSocketPath">;
	store: ReviewStore;
	broker: TokenBroker;
	github: GitHubClient;
	publisher: Publisher;
	now?: () => number;
	owner?: string;
	/** Test seams for checkout preparation and worker dispatch. */
	prepareCheckout?: typeof prepareCheckout;
	dispatch?: typeof dispatchReviewJob;
	runGit?: GitRunner;
}

export interface DispatchSummary {
	claimed: number;
	published: number;
	terminal: number;
	requeued: number;
}

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

function modeAllowsDispatch(mode: ReviewMode): boolean {
	return mode === "check" || mode === "fix" || mode === "merge";
}

export function createDispatchService(deps: DispatchDeps): {
	runOnce(limit?: number): Promise<DispatchSummary>;
} {
	const now = deps.now ?? Date.now;
	const owner = deps.owner ?? "dispatch-main";
	const prepare = deps.prepareCheckout ?? prepareCheckout;
	const dispatch = deps.dispatch ?? dispatchReviewJob;

	function readLedgerRecords(): { ledger: CalibrationRecord[]; warning?: string } {
		const path = join(deps.config.stateDir, "review-calibration.jsonl");
		if (!existsSync(path)) return { ledger: [] };
		try {
			return { ledger: readLedger(readFileSync(path, "utf8")) };
		} catch {
			return { ledger: [], warning: "calibration ledger unreadable; confidence is advisory" };
		}
	}

	async function deterministicGates(
		job: ReviewJob,
		token: string,
		baseSha: string,
	): Promise<{ name: string; ran: boolean; passed: boolean }[]> {
		let required: string[] = [];
		try {
			const text = await deps.github.getRepoFileText(
				job.repoFullName,
				".github/security-policy.json",
				baseSha,
				token,
			);
			if (text !== null) {
				const parsed: unknown = JSON.parse(text);
				const checks =
					typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
						? (parsed as Record<string, unknown>).requiredChecks
						: undefined;
				if (Array.isArray(checks)) {
					required = checks.filter((name): name is string => typeof name === "string");
				}
			}
		} catch {
			required = [];
		}
		if (required.length === 0) return [];
		const runs = await deps.github.listCheckRuns(job.repoFullName, job.headSha, token);
		const latest = new Map<string, (typeof runs)[number]>();
		for (const run of runs) {
			if (!latest.has(run.name)) latest.set(run.name, run);
		}
		return required.map((name) => {
			const run = latest.get(name);
			return {
				name,
				ran: run !== undefined,
				passed: run !== undefined && run.status === "completed" && run.conclusion === "success",
			};
		});
	}

	async function processJob(
		job: ReviewJob,
		at: number,
	): Promise<"published" | "terminal" | "requeued"> {
		let checkRunId: number | undefined;
		let checkout: Awaited<ReturnType<typeof prepareCheckout>> | undefined;
		try {
			checkRunId = await deps.publisher.startCheck(job);
			const readToken = (
				await deps.broker.mint({
					installationId: job.installationId,
					repositoryId: job.repoId,
					role: "ingestion",
				})
			).token;
			const pr = await deps.github.getPullRequest(job.repoFullName, job.prNumber, readToken);
			if (pr.state !== "open" || pr.headSha !== job.headSha) {
				await deps.publisher.failCheck(job, {
					checkRunId,
					title: "Review superseded",
					summary: "The pull request head moved or the PR closed before review ran.",
					conclusion: "action_required",
				});
				deps.store.transitionJob(job.id, "superseded", {
					terminalReason: "head_moved_before_dispatch",
					now: at,
					eventKind: "dispatch.terminal",
					eventDetail: "head_moved_before_dispatch",
				});
				return "terminal";
			}
			const [diff, files, gates] = await Promise.all([
				deps.github.getPullRequestDiff(job.repoFullName, job.prNumber, readToken),
				deps.github.listPullRequestFiles(job.repoFullName, job.prNumber, readToken),
				deterministicGates(job, readToken, pr.baseSha),
			]);
			const fileTexts: Record<string, string> = {};
			for (const file of files) {
				const text = await deps.github.getRepoFileText(
					job.repoFullName,
					file,
					job.headSha,
					readToken,
				);
				if (text !== null) fileTexts[file] = text;
			}
			checkout = await prepare(
				{
					repoId: job.repoId,
					repoFullName: job.repoFullName,
					headSha: job.headSha,
					jobId: job.id,
					token: readToken,
				},
				{ stateDir: deps.config.stateDir, ...(deps.runGit ? { runGit: deps.runGit } : {}) },
			);
			const { ledger, warning } = readLedgerRecords();
			const outcome = await dispatch({
				socketPath: deps.config.workerSocketPath,
				timeoutMs: WORKER_TIMEOUT_MS,
				request: {
					version: 1,
					id: randomUUID(),
					type: "review",
					jobId: job.id,
					input: {
						diff,
						headSha: job.headSha,
						baseSha: pr.baseSha,
						repo: job.repoFullName,
						base: pr.baseRef,
						files,
						fileTexts,
						checkoutDir: checkout.dir,
						deterministicGates: gates,
						ledger,
						...(warning ? { ledgerWarning: warning } : {}),
					},
				},
			});
			if (outcome.status === "failed") {
				const isEmpty = outcome.failureClass === "empty_diff";
				const failedCheckRunId = await deps.publisher.failCheck(job, {
					checkRunId,
					title: isEmpty ? "No changes to review" : "Review could not complete",
					summary: isEmpty
						? "The pull request has no changed files; no score is claimed."
						: `Review failed closed (${outcome.failureClass}): ${outcome.error}`,
					conclusion: isEmpty ? "success" : "action_required",
				});
				if (isEmpty) {
					deps.store.completeReviewJob(job.id, {
						score: null,
						checkRunId: failedCheckRunId,
						now: at,
						eventDetail: "empty diff; no score claimed",
					});
				} else {
					deps.store.transitionJob(job.id, "needs_human", {
						terminalReason: outcome.failureClass,
						now: at,
						eventKind: "dispatch.terminal",
						eventDetail: outcome.failureClass,
					});
				}
				return "terminal";
			}
			writeArtifact(join(deps.config.stateDir, "reviews"), outcome.artifact);
			const published = await deps.publisher.publishScored({
				job,
				outcome,
				diff,
				checkRunId,
			});
			deps.store.completeReviewJob(job.id, {
				score: outcome.result.score,
				checkRunId: published.checkRunId,
				...(published.reviewId !== undefined ? { reviewId: published.reviewId } : {}),
				now: at,
				eventDetail: `score ${outcome.result.score.toFixed(2)} artifact ${artifactHashOf(outcome.artifact)}`,
			});
			return "published";
		} catch (error) {
			if (job.attempts < MAX_DISPATCH_ATTEMPTS) {
				deps.store.transitionJob(job.id, "reviewing", {
					now: at,
					eventKind: "dispatch.retryable",
					eventDetail: failureDetail(error),
				});
				return "requeued";
			}
			deps.store.transitionJob(job.id, "needs_human", {
				terminalReason: "dispatch_failed",
				now: at,
				eventKind: "dispatch.terminal",
				eventDetail: failureDetail(error),
			});
			return "terminal";
		} finally {
			checkout?.cleanup();
		}
	}

	return {
		async runOnce(limit = 5): Promise<DispatchSummary> {
			const summary: DispatchSummary = { claimed: 0, published: 0, terminal: 0, requeued: 0 };
			if (!modeAllowsDispatch(deps.config.mode)) return summary;
			const processed = new Set<string>();
			for (let i = 0; i < limit; i += 1) {
				const at = now();
				const job = deps.store.claimReviewingJob(owner, DISPATCH_LEASE_MS, at, [...processed]);
				if (!job) break;
				processed.add(job.id);
				summary.claimed += 1;
				const outcome = await processJob(job, at);
				if (outcome === "published") summary.published += 1;
				else if (outcome === "terminal") summary.terminal += 1;
				else summary.requeued += 1;
			}
			return summary;
		},
	};
}
