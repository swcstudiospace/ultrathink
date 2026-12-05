// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review dispatch (Phase 171) plus the bounded fix loop (Phase 172): claims one verified
 * (`reviewing`) job at a time, starts its check run, prepares the pinned checkout, sends the bundle
 * to the review worker over its Unix socket, persists the artifact, and publishes the outcome. In
 * `fix`/`merge` mode a sub-5/5 same-repo PR carrying the `ultrathink:fix` label then gets at most
 * one bounded fix commit per job (CAS on the expected head); the next head re-enters through the
 * webhook as a fresh job, and bot rounds, patch hashes, and cumulative churn are accounted across
 * jobs from `fix.committed` audit events. A publish or transport failure requeues the job to a
 * bounded attempt count - check adoption and review markers make the retry idempotent - and a
 * pipeline failure completes the check as `action_required` instead of inventing a score.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeArtifact } from "../../src/review/artifact-store.ts";
import { readLedger, type CalibrationRecord } from "../../src/review/calibration.ts";
import { ULTRATHINK_CHECK_NAME } from "../../src/review/confidence-score.ts";
import { redactSecrets } from "../../src/redact.ts";
import type { TokenBroker } from "./app-auth.ts";
import { prepareCheckout, type GitRunner } from "./checkout.ts";
import type { ReviewAppConfig } from "./config.ts";
import type { GitHubClient, GitHubPullRequest } from "./github-client.ts";
import { artifactHashOf, type Publisher } from "./publish.ts";
import { evaluatePatch } from "./patch-policy.ts";
import type { ReviewStore } from "./store.ts";
import {
	RepoConfigError,
	effectiveMode,
	parseRepoConfig,
	type RepoReviewConfig,
} from "./repo-config.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";
import type { ReviewJob, ReviewMode } from "./types.ts";
import { dispatchFixJob, dispatchReviewJob } from "./worker-protocol.ts";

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
	dispatchFix?: typeof dispatchFixJob;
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
	const dispatchFix = deps.dispatchFix ?? dispatchFixJob;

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
					// The App's own check is in progress for this very job; it can never gate its own
					// score (the merge gate verifies it after publish instead).
					required = checks.filter(
						(name): name is string => typeof name === "string" && name !== ULTRATHINK_CHECK_NAME,
					);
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

	interface FixHistory {
		rounds: number;
		lines: number;
		files: string[];
		patchHashes: Set<string>;
		reverted: boolean;
		lastFix?: { job: ReviewJob; files: string[]; newHead?: string };
	}

	function fixHistory(job: ReviewJob): FixHistory {
		const history: FixHistory = {
			rounds: 0,
			lines: 0,
			files: [],
			patchHashes: new Set(),
			reverted: false,
		};
		const seenFiles = new Set<string>();
		for (const prior of deps.store.listJobsForPr(job.repoId, job.prNumber)) {
			for (const event of deps.store.listJobEvents(prior.id)) {
				if (event.kind === "fix.reverted") history.reverted = true;
				if (event.kind !== "fix.committed") continue;
				history.rounds += 1;
				try {
					const detail = JSON.parse(event.detail) as {
						patchHash?: string;
						files?: string[];
						lines?: number;
						newHead?: string;
					};
					if (detail.patchHash) history.patchHashes.add(detail.patchHash);
					for (const file of detail.files ?? []) seenFiles.add(file);
					history.lines += detail.lines ?? 0;
					history.lastFix = {
						job: prior,
						files: detail.files ?? [],
						...(detail.newHead ? { newHead: detail.newHead } : {}),
					};
				} catch {
					// A malformed audit detail still counts the round; it just carries no hash forward.
				}
			}
		}
		history.files = [...seenFiles];
		return history;
	}

	function priorScoredJob(job: ReviewJob): ReviewJob | undefined {
		const jobs = deps.store.listJobsForPr(job.repoId, job.prNumber);
		const index = jobs.findIndex((candidate) => candidate.id === job.id);
		for (let i = (index === -1 ? jobs.length : index) - 1; i >= 0; i -= 1) {
			const candidate = jobs[i] as ReviewJob;
			if (candidate.score !== null) return candidate;
		}
		return undefined;
	}

	function snippetOf(text: string | undefined, lines: [number, number]): string {
		if (text === undefined) return "";
		return text
			.split(/\r?\n/)
			.slice(lines[0] - 1, lines[1])
			.join("\n");
	}

	/**
	 * One bounded fix attempt for a published sub-5/5 result. Returns `none` when the loop does not
	 * engage (caller completes the job normally), `handled` when this function already recorded the
	 * outcome, and `terminal` for handoffs. The next head re-enters through the webhook as a new job.
	 */
	async function maybeFix(args: {
		job: ReviewJob;
		pr: GitHubPullRequest;
		outcome: Extract<ReviewPipelineOutcome, { status: "scored" }>;
		diff: string;
		files: readonly string[];
		fileTexts: Record<string, string>;
		checkoutDir: string;
		gates: { name: string; ran: boolean; passed: boolean }[];
		readToken: string;
		published: { checkRunId: number; reviewId?: number };
		at: number;
	}): Promise<"none" | "handled" | "terminal"> {
		const { job, pr, outcome, at } = args;
		const { result } = outcome;
		if (deps.config.mode !== "fix" && deps.config.mode !== "merge") return "none";
		if (result.isFive || pr.fork || !pr.labels.includes("ultrathink:fix")) return "none";

		const complete = (
			state: "gate_ready" | "awaiting_ci" | "needs_human" | "superseded",
			eventKind: string,
			eventDetail: string,
		): void => {
			deps.store.completeReviewJob(job.id, {
				score: result.score,
				checkRunId: args.published.checkRunId,
				...(args.published.reviewId !== undefined ? { reviewId: args.published.reviewId } : {}),
				now: at,
				state,
				eventKind,
				eventDetail,
			});
		};
		const handoff = async (reason: string, summary: string): Promise<"terminal"> => {
			const checkRunId = await deps.publisher.failCheck(job, {
				checkRunId: args.published.checkRunId,
				title: "Fix loop handoff",
				summary,
				conclusion: "action_required",
			});
			deps.store.completeReviewJob(job.id, {
				score: result.score,
				checkRunId,
				...(args.published.reviewId !== undefined ? { reviewId: args.published.reviewId } : {}),
				now: at,
				state: "needs_human",
				eventKind: "fix.handoff",
				eventDetail: reason,
			});
			return "terminal";
		};

		if (args.gates.some((gate) => !gate.ran)) {
			complete("awaiting_ci", "review.completed", `score ${result.score.toFixed(2)}; awaiting CI`);
			return "handled";
		}

		let repoConfig: RepoReviewConfig;
		try {
			const text = await deps.github.getRepoFileText(
				job.repoFullName,
				".ultrathink/review.json",
				pr.baseSha,
				args.readToken,
			);
			repoConfig = parseRepoConfig(text);
		} catch (error) {
			if (error instanceof RepoConfigError) {
				return handoff("invalid_repo_config", "The base-branch review config is invalid.");
			}
			throw error;
		}
		const effective = effectiveMode(deps.config.mode, repoConfig);
		if (effective !== "fix" && effective !== "merge") return "none";

		const history = fixHistory(job);
		const prior = priorScoredJob(job);
		if (
			prior !== undefined &&
			prior.score !== null &&
			result.score < prior.score &&
			history.rounds > 0
		) {
			if (!history.reverted && history.lastFix) {
				const additions: { path: string; contentsBase64: string }[] = [];
				const deletions: string[] = [];
				for (const file of history.lastFix.files) {
					const text = await deps.github.getRepoFileText(
						job.repoFullName,
						file,
						history.lastFix.job.headSha,
						args.readToken,
					);
					if (text === null) deletions.push(file);
					else additions.push({ path: file, contentsBase64: Buffer.from(text).toString("base64") });
				}
				const fixerToken = (
					await deps.broker.mint({
						installationId: job.installationId,
						repositoryId: job.repoId,
						role: "fixer",
					})
				).token;
				const revert = await deps.github.createCommitOnBranch(
					job.repoFullName,
					{
						branch: pr.headRef,
						expectedHeadOid: job.headSha,
						message: "revert(ultrathink): roll back regressed fix round",
						additions,
						deletions,
					},
					fixerToken,
				);
				deps.store.appendJobEvent(job.id, "fix.reverted", JSON.stringify({ oid: revert.oid }), at);
			}
			return handoff(
				"HANDOFF_REGRESSION",
				`Score regressed from ${prior.score?.toFixed(2)} to ${result.score.toFixed(2)} after a bot fix round.`,
			);
		}
		if (history.rounds >= repoConfig.maxRounds) {
			return handoff(
				"HANDOFF_MAX_ROUNDS",
				`Fix loop reached its ${repoConfig.maxRounds} round bound without reaching 5/5.`,
			);
		}
		const unprovenBlocker = result.deducting.some(
			(finding) =>
				(finding.severity === "blocker" || finding.severity === "major") &&
				finding.proof === "unproven",
		);
		if (unprovenBlocker) {
			return handoff(
				"HANDOFF_UNPROVEN_BLOCKER",
				"A blocker finding could not be proven; the fix loop never guesses at those.",
			);
		}
		const proven = result.deducting.filter((finding) => finding.proof === "supported");
		if (proven.length === 0) return "none";

		const fix = await dispatchFix({
			socketPath: deps.config.workerSocketPath,
			timeoutMs: WORKER_TIMEOUT_MS,
			request: {
				version: 1,
				id: randomUUID(),
				type: "fix",
				jobId: job.id,
				input: {
					findings: proven.map((finding) => ({
						id: finding.id,
						claim: finding.claim,
						file: finding.file,
						lines: finding.lines,
						snippet: snippetOf(args.fileTexts[finding.file], finding.lines),
					})),
					diff: args.diff,
					files: args.fileTexts,
					prFiles: args.files,
					checkoutDir: args.checkoutDir,
					...(repoConfig.testCommand ? { testCommand: repoConfig.testCommand } : {}),
					ciFailures: args.gates
						.filter((gate) => gate.ran && !gate.passed)
						.map((gate) => gate.name),
					cumulativeFiles: history.files,
					cumulativeLines: history.lines,
				},
			},
		});
		if (fix.status === "failed") throw new Error(`fix worker failed: ${fix.error}`);
		if (fix.status === "rejected") {
			complete("gate_ready", "fix.rejected", fix.reason);
			return "handled";
		}
		const controlEval = evaluatePatch({
			patch: fix.patch,
			prFiles: args.files,
			cumulativeFiles: history.files,
			cumulativeLines: history.lines,
		});
		if (!controlEval.ok) {
			complete("gate_ready", "fix.rejected", controlEval.reasons.join("; "));
			return "handled";
		}
		if (history.patchHashes.has(fix.patchHash)) {
			return handoff(
				"HANDOFF_NO_PROGRESS",
				"The fixer proposed a patch already pushed in an earlier round.",
			);
		}
		const fixerToken = (
			await deps.broker.mint({
				installationId: job.installationId,
				repositoryId: job.repoId,
				role: "fixer",
			})
		).token;
		const round = history.rounds + 1;
		const commit = await deps.github.createCommitOnBranch(
			job.repoFullName,
			{
				branch: pr.headRef,
				expectedHeadOid: job.headSha,
				message: [
					`fix(ultrathink): round ${round} - ${proven.map((finding) => finding.id).join(", ")}`,
					"",
					`Ultrathink-Round: ${round}`,
					`Ultrathink-Base-SHA: ${job.headSha}`,
					`Ultrathink-Artifact: ${artifactHashOf(outcome.artifact)}`,
				].join("\n"),
				additions: fix.files,
			},
			fixerToken,
		);
		complete(
			"superseded",
			"fix.committed",
			JSON.stringify({
				patchHash: fix.patchHash,
				files: fix.files.map((file) => file.path),
				lines: fix.changedLines,
				newHead: commit.oid,
			}),
		);
		return "handled";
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
			const fixOutcome = await maybeFix({
				job,
				pr,
				outcome,
				diff,
				files,
				fileTexts,
				checkoutDir: (checkout as NonNullable<typeof checkout>).dir,
				gates,
				readToken,
				published,
				at,
			});
			if (fixOutcome === "terminal") return "terminal";
			if (fixOutcome === "handled") return "published";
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
