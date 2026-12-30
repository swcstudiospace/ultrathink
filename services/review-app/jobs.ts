// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Job ingestion and reconciliation (Phase 169). Ingestion claims one queued job at a time, re-reads
 * the PR from the GitHub API (webhook payloads are hints, never truth), verifies identity and repo
 * config from the base branch, and moves the job to `reviewing` for the Phase 170 worker. Anything
 * that cannot be verified ends in a named terminal state - a job is never left leased by a crash
 * path, and a retryable API failure requeues the job, held until its backoff is due.
 *
 * The reconciler closes the missed-delivery gap (GitHub does not durably retry webhooks): it lists
 * open PRs per installed repository and enqueues heads the queue has never seen.
 */
import { redactSecrets } from "../../src/redact.ts";
import { AppAuthError, type TokenBroker } from "./app-auth.ts";
import type { ReviewAppConfig } from "./config.ts";
import { GitHubApiError, type GitHubClient } from "./github-client.ts";
import {
	RepoConfigError,
	effectiveMode,
	parseRepoConfig,
	type RepoReviewConfig,
} from "./repo-config.ts";
import { retryHoldMs } from "./scheduler.ts";
import type { ReviewStore } from "./store.ts";
import { recordProposedNodeForHead } from "./watchdog.ts";
import type { ReviewJob } from "./types.ts";

/** Lease length for one ingestion claim; a crashed claim becomes claimable again after this. */
const INGEST_LEASE_MS = 15 * 60 * 1000;
const MAX_INGEST_ATTEMPTS = 5;
const REPO_CONFIG_PATH = ".ultrathink/review.json";

export interface IngestionDeps {
	config: Pick<ReviewAppConfig, "mode">;
	store: ReviewStore;
	broker: TokenBroker;
	github: GitHubClient;
	now?: () => number;
	/** Lease owner name recorded on claims; one ingestion loop per process by default. */
	owner?: string;
	/** Operator log line sink; a watchdog recording failure lands here, never in the reconcile's way. */
	log?: (message: string) => void;
}

export interface IngestionSummary {
	claimed: number;
	verified: number;
	terminal: number;
	requeued: number;
}

export interface ReconcileSummary {
	installations: number;
	repositories: number;
	enqueued: number;
}

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

function isRetryable(error: unknown): boolean {
	if (error instanceof AppAuthError) {
		return error.status === 0 || error.status === 429 || error.status >= 500;
	}
	if (!(error instanceof GitHubApiError)) return false;
	return (
		error.status === 0 ||
		error.status === 429 ||
		error.status >= 500 ||
		error.retryAfterMs !== undefined
	);
}

export function createIngestionService(deps: IngestionDeps): {
	runOnce(limit?: number): Promise<IngestionSummary>;
	reconcileOnce(): Promise<ReconcileSummary>;
} {
	const now = deps.now ?? Date.now;
	const owner = deps.owner ?? "ingestion";
	const configCache = new Map<string, RepoReviewConfig>();

	async function repoConfig(
		job: ReviewJob,
		token: string,
		baseSha: string,
	): Promise<RepoReviewConfig> {
		const key = `${job.repoId}:${baseSha}`;
		const cached = configCache.get(key);
		if (cached) return cached;
		const text = await deps.github.getRepoFileText(
			job.repoFullName,
			REPO_CONFIG_PATH,
			baseSha,
			token,
		);
		const parsed = parseRepoConfig(text);
		configCache.set(key, parsed);
		return parsed;
	}

	function finish(
		job: ReviewJob,
		state: "cancelled" | "superseded" | "needs_human" | "terminal_failed",
		reason: string,
		at: number,
	): void {
		deps.store.transitionJob(job.id, state, {
			terminalReason: reason,
			now: at,
			eventKind: "ingestion.terminal",
			eventDetail: reason,
		});
	}

	async function processJob(
		job: ReviewJob,
		at: number,
	): Promise<"verified" | "terminal" | "requeued"> {
		const installation = deps.store.getInstallation(job.installationId);
		if (!installation) {
			finish(job, "terminal_failed", "installation_missing", at);
			return "terminal";
		}
		if (installation.status !== "active") {
			finish(job, "needs_human", "installation_not_active", at);
			return "terminal";
		}
		try {
			const token = await deps.broker.mint({
				installationId: job.installationId,
				repositoryId: job.repoId,
				role: "ingestion",
			});
			const pr = await deps.github.getPullRequest(job.repoFullName, job.prNumber, token.token);
			if (pr.state !== "open") {
				finish(job, "cancelled", "pr_not_open", at);
				return "terminal";
			}
			if (pr.headSha !== job.headSha) {
				finish(job, "superseded", "head_moved", at);
				return "terminal";
			}
			if (pr.draft) {
				finish(job, "cancelled", "pr_draft", at);
				return "terminal";
			}
			const config = await repoConfig(job, token.token, pr.baseSha);
			if (effectiveMode(deps.config.mode, config) === "off") {
				finish(job, "cancelled", "repo_disabled", at);
				return "terminal";
			}
			const files = await deps.github.listPullRequestFiles(
				job.repoFullName,
				job.prNumber,
				token.token,
			);
			deps.store.transitionJob(job.id, "reviewing", {
				now: at,
				eventKind: "ingestion.verified",
				eventDetail: `files ${files.length} fork=${pr.fork} base ${pr.baseSha}`,
			});
			return "verified";
		} catch (error) {
			if (error instanceof RepoConfigError) {
				finish(job, "needs_human", "invalid_repo_config", at);
				return "terminal";
			}
			if (isRetryable(error) && job.attempts < MAX_INGEST_ATTEMPTS) {
				const failedAt = now();
				deps.store.transitionJob(job.id, "queued", {
					now: failedAt,
					heldUntil: failedAt + retryHoldMs(job.attempts, error),
					eventKind: "ingestion.retryable",
					eventDetail: failureDetail(error),
				});
				return "requeued";
			}
			finish(job, "needs_human", `ingestion_failed: ${failureDetail(error)}`, at);
			return "terminal";
		}
	}

	return {
		async runOnce(limit = 10): Promise<IngestionSummary> {
			const summary: IngestionSummary = { claimed: 0, verified: 0, terminal: 0, requeued: 0 };
			const processed = new Set<string>();
			for (let i = 0; i < limit; i += 1) {
				const at = now();
				const job = deps.store.claimNextJob(owner, INGEST_LEASE_MS, at, [...processed]);
				if (!job) break;
				processed.add(job.id);
				summary.claimed += 1;
				const outcome = await processJob(job, at);
				if (outcome === "verified") summary.verified += 1;
				else if (outcome === "terminal") summary.terminal += 1;
				else summary.requeued += 1;
			}
			return summary;
		},

		async reconcileOnce(): Promise<ReconcileSummary> {
			const at = now();
			const summary: ReconcileSummary = { installations: 0, repositories: 0, enqueued: 0 };
			for (const installation of deps.store.listInstallations()) {
				if (installation.status !== "active") continue;
				summary.installations += 1;
				let repos = deps.store.listInstallationRepositories(installation.id);
				if (repos.length === 0) {
					const installationToken = await deps.broker.mint({
						installationId: installation.id,
						role: "ingestion",
					});
					repos = await deps.github.listInstallationRepositories(installationToken.token);
					deps.store.setInstallationRepositories(installation.id, repos);
				}
				for (const repo of repos) {
					summary.repositories += 1;
					const token = await deps.broker.mint({
						installationId: installation.id,
						repositoryId: repo.id,
						role: "ingestion",
					});
					const prs = await deps.github.listOpenPullRequests(repo.fullName, token.token);
					for (const pr of prs) {
						if (pr.draft || pr.state !== "open") continue;
						const result = deps.store.enqueueJob(
							{
								installationId: installation.id,
								repoId: repo.id,
								repoFullName: repo.fullName,
								prNumber: pr.number,
								headSha: pr.headSha,
								baseSha: pr.baseSha,
							},
							at,
							"reconciler",
						);
						if (result.created) {
							summary.enqueued += 1;
							// W4 (ULTRATHINK-63): the enqueued head also gets
							// its proposed node, before any review starts.
							// A recording failure is the caller's log line
							// (PR #709 F-3), never a reconcile failure.
							const nodeOutcome = recordProposedNodeForHead(deps.store, {
								repo: repo.fullName,
								pr: pr.number,
								headSha: pr.headSha,
								at: new Date(at),
							});
							if (nodeOutcome === "failed") {
								(deps.log ?? (() => undefined))(
									`ultrathink-review reconcile: ${repo.fullName}#${pr.number}@${pr.headSha}: proposed node recording failed`,
								);
							}
						}
					}
				}
			}
			return summary;
		},
	};
}
