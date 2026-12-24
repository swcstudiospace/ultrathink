// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Merge controller (Phase 173): the only code path that may turn a 5/5 review into a merge. The
 * pure `appMergeGate` re-judges live facts (artifact, score, required checks, threads, PR state,
 * lease) at merge time; the service then arms GitHub auto-merge so GitHub re-evaluates required
 * checks again before merging. A head change disarms auto-merge first, the REST fallback always
 * passes the expected head `sha`, and there is no waiver input anywhere in this module - a caller
 * claiming one fails the gate instead of being honored.
 */
import { join } from "node:path";
import {
	artifactHashFor,
	readArtifact,
	type ReviewArtifact,
} from "../../src/review/artifact-store.ts";
import { headScoreLabelsForHead, type HeadScoreLabel } from "../../src/review/calibration.ts";
import {
	ULTRATHINK_CHECK_NAME,
	type ConfidenceScoreResult,
} from "../../src/review/confidence-score.ts";
import { redactSecrets } from "../../src/redact.ts";
import type { TokenBroker } from "./app-auth.ts";
import type { ReviewAppConfig } from "./config.ts";
import type {
	CheckRunRecord,
	GitHubClient,
	GitHubPullRequest,
	PullRequestReviewRecord,
} from "./github-client.ts";
import {
	RepoConfigError,
	effectiveMode,
	parseRepoConfig,
	type RepoReviewConfig,
} from "./repo-config.ts";
import type { ReviewStore } from "./store.ts";
import type { JobState, ReviewJob } from "./types.ts";

const MERGE_LEASE_MS = 5 * 60 * 1000;
const MAX_MERGE_ATTEMPTS = 240;

type MergeMethod = "MERGE" | "SQUASH" | "REBASE";

type RequiredCheckInput = string | { name: string; allowSkipped?: boolean };

/** Every fact `appMergeGate` judges; all are re-read live by the service at merge time. */
export interface MergeGateInput {
	result: ConfidenceScoreResult | null;
	artifactHashValid: boolean;
	currentHeadSha: string;
	requiredChecks: readonly RequiredCheckInput[];
	checkRuns: readonly CheckRunRecord[];
	openReviewThreads: number;
	prState: string;
	prMerged: boolean;
	draft: boolean;
	mergeable: boolean | null;
	fork: boolean;
	changesRequested: boolean;
	leaseCurrent: boolean;
	sensitivePathsTouched: boolean;
	/** Bot-written changed lines as a share of the PR diff, 0..1. */
	botLineShare: number;
	humanApproved: boolean;
	/** Any waiver presented to the gate: App mode has no waiver path, so this always fails. */
	waiverPresent?: boolean;
	/**
	 * Score labels attached to reviewed heads. Informational only: the gate
	 * carries them so a reviewed head shows the score it earned, but they
	 * never change the predicate outcome.
	 */
	headScoreLabels?: readonly HeadScoreLabel[];
}

export interface MergeGateResult {
	ok: boolean;
	/** Stable reason codes, one per failed clause; empty exactly when `ok`. */
	reasons: string[];
}

function normalizeRequiredChecks(
	checks: readonly RequiredCheckInput[],
): { name: string; allowSkipped: boolean }[] {
	const normalized: { name: string; allowSkipped: boolean }[] = [];
	const seen = new Set<string>();
	for (const check of checks) {
		const name = (typeof check === "string" ? check : check.name).trim();
		if (!name || name.toLowerCase() === "none" || seen.has(name)) continue;
		seen.add(name);
		normalized.push({
			name,
			allowSkipped: typeof check !== "string" && check.allowSkipped === true,
		});
	}
	return normalized;
}

/** Waiver-shaped keys: any truthy value under one of these fails the gate closed. */
const WAIVER_SHAPED_KEYS: Record<string, true> = {
	waiver: true,
	waivers: true,
	waiverpresent: true,
	override: true,
	overrides: true,
	overridecheck: true,
	bypass: true,
	bypassgate: true,
	skipchecks: true,
	skipgate: true,
	force: true,
	forcemerge: true,
	exception: true,
};

/**
 * True when the gate input carries any waiver shape: the documented
 * `waiverPresent` flag or any waiver/override/bypass-shaped field with a
 * truthy value. App mode has no waiver path, so every shape fails closed
 * with the same `waiver_present` reason. Unknown future waiver shapes stay
 * blocked as long as they are named like a waiver.
 */
export function hasWaiverShape(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (typeof value !== "object") return false;
	for (const [key, entry] of Object.entries(value)) {
		if (entry === false || entry === undefined || entry === null || entry === "") continue;
		const normalized = key.toLowerCase().replace(/[-_\s]/g, "");
		if (normalized.includes("waiver") || WAIVER_SHAPED_KEYS[normalized] === true) return true;
	}
	return false;
}

/** Score labels attached to the reviewed head the gate judged. */
export interface HeadLabelAttachment {
	headSha: string;
	labelCount: number;
	labels: HeadScoreLabel[];
}

/**
 * The label attachment for the reviewed head: every score label recorded for
 * `currentHeadSha`. Informational only; the predicate outcome is unchanged
 * whether labels are attached or not.
 */
export function headLabelAttachment(
	input: Pick<MergeGateInput, "currentHeadSha" | "headScoreLabels">,
): HeadLabelAttachment {
	const labels = headScoreLabelsForHead(input.headScoreLabels ?? [], input.currentHeadSha);
	return { headSha: input.currentHeadSha, labelCount: labels.length, labels };
}

/**
 * The merge predicate. Every clause from the Phase 173 contract fails closed with a named reason;
 * `ok` requires the canonical 5/5 result for the *current* head, a hash-valid artifact, complete
 * coverage, zero open threads, every required check successful for this head, an open non-draft
 * mergeable same-repo PR with no outstanding changes-requested, a current lease, and a human
 * approval whenever sensitive paths or a bot majority of the diff are in play.
 */
export function appMergeGate(input: MergeGateInput): MergeGateResult {
	const reasons: string[] = [];
	const fail = (reason: string): void => {
		if (!reasons.includes(reason)) reasons.push(reason);
	};

	if (hasWaiverShape(input)) fail("waiver_present");
	const result = input.result;
	if (result === null || !input.artifactHashValid) fail("artifact_missing_or_invalid");
	if (result !== null) {
		if (result.headSha !== input.currentHeadSha) fail("stale_head");
		if (!result.isFive || result.score !== 5) fail("score_not_five");
		if (result.clauses.some((clause) => !clause.passed)) fail("predicate_clause_failed");
		const coverage = result.coverage;
		if (
			coverage.filesReviewed !== coverage.filesInDiff ||
			coverage.llmSkipped ||
			coverage.gauntletDegraded ||
			coverage.droppedFindingIds.length > 0
		) {
			fail("coverage_incomplete");
		}
		if (result.deducting.length > 0) {
			fail("deducting_findings_present");
			if (
				result.deducting.some(
					(finding) =>
						(finding.severity === "blocker" || finding.severity === "major") &&
						finding.proof === "unproven",
				)
			) {
				fail("unproven_blocker_present");
			}
		}
		if (result.blockingQuestions.length > 0) fail("blocking_questions_present");
		if (
			result.deterministicGates.length === 0 ||
			result.deterministicGates.some((gate) => !gate.ran || !gate.passed)
		) {
			fail("deterministic_gate_failed");
		}
	}
	if (input.openReviewThreads !== 0) fail("open_review_threads");

	const required = normalizeRequiredChecks(input.requiredChecks);
	if (required.length === 0) fail("required_checks_not_configured");
	const latestByName = new Map<string, CheckRunRecord>();
	for (const run of input.checkRuns) {
		if (run.headSha !== input.currentHeadSha) continue;
		const current = latestByName.get(run.name);
		if (current === undefined || run.id > current.id) latestByName.set(run.name, run);
	}
	for (const check of required) {
		const run = latestByName.get(check.name);
		if (run === undefined) {
			fail(`required_check_missing:${check.name}`);
			continue;
		}
		if (run.status !== "completed") {
			fail(`required_check_not_completed:${check.name}`);
			continue;
		}
		if (run.conclusion === "success") continue;
		if (check.allowSkipped && (run.conclusion === "skipped" || run.conclusion === "neutral")) {
			continue;
		}
		fail(`required_check_not_success:${check.name}`);
	}

	if (input.prMerged || input.prState !== "open") fail("pr_not_open");
	if (input.draft) fail("pr_draft");
	if (input.mergeable !== true) fail("pr_not_mergeable");
	if (input.changesRequested) fail("changes_requested");
	if (input.fork) fail("fork_pr");
	if (!input.leaseCurrent) fail("lease_stale");
	if (input.sensitivePathsTouched && !input.humanApproved) {
		fail("sensitive_paths_without_human_approval");
	}
	if (input.botLineShare > 0.5 && !input.humanApproved) {
		fail("bot_line_share_without_human_approval");
	}
	return { ok: reasons.length === 0, reasons };
}

function globToRegExp(glob: string): RegExp {
	let pattern = "^";
	for (let i = 0; i < glob.length; i += 1) {
		if (glob.startsWith("**/", i)) {
			pattern += "(?:.*/)?";
			i += 2;
		} else if (glob.startsWith("**", i)) {
			pattern += ".*";
			i += 1;
		} else if (glob[i] === "*") {
			pattern += "[^/]*";
		} else if (glob[i] === "?") {
			pattern += "[^/]";
		} else {
			pattern += (glob[i] as string).replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`${pattern}$`);
}

function touchesSensitivePath(files: readonly string[], globs: readonly string[]): boolean {
	if (globs.length === 0) return false;
	const matchers = globs.map((glob) => globToRegExp(glob.replace(/^\.\//, "")));
	return files.some((file) => matchers.some((matcher) => matcher.test(file.replace(/^\.\//, ""))));
}

function changedLineCount(diff: string): number {
	let count = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+") || line.startsWith("-")) count += 1;
	}
	return count;
}

function reviewVerdicts(reviews: readonly PullRequestReviewRecord[]): {
	changesRequested: boolean;
	humanApproved: boolean;
} {
	const latestByUser = new Map<string, string>();
	for (const review of reviews) {
		const login = review.userLogin;
		if (!login || review.userType === "Bot" || login.toLowerCase().endsWith("[bot]")) continue;
		const state = review.state.toUpperCase();
		if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") {
			latestByUser.set(login, state);
		}
	}
	const states = [...latestByUser.values()];
	return {
		changesRequested: states.includes("CHANGES_REQUESTED"),
		humanApproved: states.includes("APPROVED"),
	};
}

class MergeConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MergeConfigError";
	}
}

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

export interface MergeDeps {
	config: Pick<ReviewAppConfig, "mode" | "stateDir" | "appId">;
	store: ReviewStore;
	broker: TokenBroker;
	github: GitHubClient;
	now?: () => number;
	owner?: string;
	mergeMethod?: MergeMethod;
	/** Test seam; defaults to the hash-validating artifact store under the state dir. */
	loadArtifact?: (headSha: string) => ReviewArtifact;
}

export interface MergeSummary {
	claimed: number;
	armed: number;
	merged: number;
	terminal: number;
	requeued: number;
	disarmed: number;
}

const TERMINAL_GATE_REASONS: readonly string[] = [
	"artifact_missing_or_invalid",
	"score_not_five",
	"stale_head",
	"predicate_clause_failed",
	"coverage_incomplete",
	"deducting_findings_present",
	"unproven_blocker_present",
	"blocking_questions_present",
	"deterministic_gate_failed",
	"waiver_present",
	"fork_pr",
	"required_checks_not_configured",
];

export function createMergeService(deps: MergeDeps): {
	runOnce(limit?: number, signal?: AbortSignal): Promise<MergeSummary>;
	verifyMergeMode(): Promise<{ ok: boolean; checked: number; failures: string[] }>;
} {
	const now = deps.now ?? Date.now;
	const owner = deps.owner ?? "merge-main";
	const mergeMethod = deps.mergeMethod ?? "SQUASH";
	const loadArtifact =
		deps.loadArtifact ??
		((headSha: string) => readArtifact(join(deps.config.stateDir, "reviews"), headSha));
	let running = false;

	async function token(job: ReviewJob, role: "ingestion" | "merger"): Promise<string> {
		const minted = await deps.broker.mint({
			installationId: job.installationId,
			repositoryId: job.repoId,
			role,
		});
		return minted.token;
	}

	function leaseCurrent(jobId: string, at: number): boolean {
		const job = deps.store.getJob(jobId);
		return (
			job !== null &&
			job.state === "leased" &&
			job.leaseOwner === owner &&
			job.leaseExpiresAt !== null &&
			job.leaseExpiresAt > at
		);
	}

	function transitionLeased(
		job: ReviewJob,
		state: JobState,
		opts: { terminalReason?: string; eventKind: string; eventDetail: string },
	): boolean {
		return deps.store.transitionJobIf(job.id, { state: "leased", leaseOwner: owner }, state, {
			...opts,
			now: now(),
		});
	}

	function transitionMerging(
		job: ReviewJob,
		state: JobState,
		opts: { terminalReason?: string; eventKind: string; eventDetail: string },
	): boolean {
		return deps.store.transitionJobIf(job.id, { state: "merging" }, state, {
			...opts,
			now: now(),
		});
	}

	async function disarmIfNeeded(
		job: ReviewJob,
		pr: GitHubPullRequest,
		summary: MergeSummary,
	): Promise<void> {
		if (!pr.autoMergeEnabled) return;
		if (!pr.nodeId) throw new Error("pull request node id missing; cannot disarm auto-merge");
		const mergerToken = await token(job, "merger");
		await deps.github.disableAutoMerge(pr.nodeId, mergerToken);
		summary.disarmed += 1;
	}

	function botChangedLines(job: ReviewJob): number {
		let lines = 0;
		for (const prior of deps.store.listJobsForPr(job.repoId, job.prNumber)) {
			for (const event of deps.store.listJobEvents(prior.id)) {
				if (event.kind !== "fix.committed") continue;
				try {
					const detail = JSON.parse(event.detail) as { lines?: number };
					if (typeof detail.lines === "number" && detail.lines > 0) lines += detail.lines;
				} catch {
					// A malformed audit detail carries no line count forward; the round itself is in dispatch.
				}
			}
		}
		return lines;
	}

	async function requiredChecks(
		job: ReviewJob,
		readToken: string,
		baseSha: string,
	): Promise<{ name: string; allowSkipped?: boolean }[]> {
		const text = await deps.github.getRepoFileText(
			job.repoFullName,
			".github/security-policy.json",
			baseSha,
			readToken,
		);
		const names: string[] = [];
		const skippable = new Set<string>();
		if (text !== null) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new MergeConfigError(".github/security-policy.json is not valid JSON");
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				throw new MergeConfigError(".github/security-policy.json is not an object");
			}
			const record = parsed as Record<string, unknown>;
			for (const [key, sink] of [
				["requiredChecks", names],
				["skippableChecks", skippable],
			] as const) {
				const value = record[key];
				if (value === undefined) continue;
				if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
					throw new MergeConfigError(`.github/security-policy.json ${key} is not a string array`);
				}
				for (const entry of value as string[]) {
					if (sink instanceof Set) sink.add(entry);
					else sink.push(entry);
				}
			}
		}
		const unique = [...new Set([...names, ULTRATHINK_CHECK_NAME])];
		return unique.map((name) => ({
			name,
			...(skippable.has(name) ? { allowSkipped: true } : {}),
		}));
	}

	async function verifyMergeMode(): Promise<{ ok: boolean; checked: number; failures: string[] }> {
		const failures: string[] = [];
		let checked = 0;
		if (deps.config.mode !== "merge") return { ok: true, checked, failures };
		if (deps.config.appId === undefined) {
			return { ok: false, checked, failures: ["github app id is not configured"] };
		}
		for (const installation of deps.store.listInstallations()) {
			if (installation.status !== "active") continue;
			for (const repo of deps.store.listInstallationRepositories(installation.id)) {
				checked += 1;
				try {
					const minted = await deps.broker.mint({
						installationId: installation.id,
						repositoryId: repo.id,
						role: "ingestion",
					});
					const required = await deps.github.branchRequiresCheck(
						repo.fullName,
						"main",
						ULTRATHINK_CHECK_NAME,
						deps.config.appId,
						minted.token,
					);
					if (!required) {
						failures.push(`${repo.fullName}@main does not require ${ULTRATHINK_CHECK_NAME}`);
					}
				} catch (error) {
					failures.push(`${repo.fullName}@main rules check failed: ${failureDetail(error)}`);
				}
			}
		}
		return { ok: failures.length === 0, checked, failures };
	}

	async function processMerging(job: ReviewJob, summary: MergeSummary): Promise<void> {
		try {
			const readToken = await token(job, "ingestion");
			const pr = await deps.github.getPullRequest(job.repoFullName, job.prNumber, readToken);
			if (pr.merged) {
				if (
					transitionMerging(job, "merged", {
						eventKind: "merge.completed",
						eventDetail: `merged head ${job.headSha}`,
					})
				) {
					summary.merged += 1;
				}
				return;
			}
			if (pr.state !== "open") {
				if (
					transitionMerging(job, "cancelled", {
						terminalReason: "pr_closed",
						eventKind: "merge.blocked",
						eventDetail: "pr_closed",
					})
				) {
					summary.terminal += 1;
				}
				return;
			}
			if (pr.headSha !== job.headSha) {
				await disarmIfNeeded(job, pr, summary);
				if (
					transitionMerging(job, "superseded", {
						terminalReason: "head_moved_while_merging",
						eventKind: "merge.superseded",
						eventDetail: `head moved ${job.headSha} -> ${pr.headSha}; auto-merge disarmed first`,
					})
				) {
					summary.terminal += 1;
				}
				return;
			}
			if (!pr.autoMergeEnabled) {
				if (
					transitionMerging(job, "gate_ready", {
						eventKind: "merge.disarmed",
						eventDetail: "auto-merge no longer armed; re-evaluating",
					})
				) {
					summary.requeued += 1;
				}
			}
		} catch (error) {
			summary.requeued += 1;
			deps.store.appendJobEvent(job.id, "merge.retryable", failureDetail(error), now());
		}
	}

	function blockOrWait(
		job: ReviewJob,
		pr: GitHubPullRequest,
		reasons: readonly string[],
	): "terminal" | "requeued" {
		const detail = reasons.join(", ");
		if (reasons.every((reason) => reason.endsWith("_without_human_approval"))) {
			transitionLeased(job, "needs_human", {
				terminalReason: "READY_NEEDS_HUMAN",
				eventKind: "merge.blocked",
				eventDetail: detail,
			});
			return "terminal";
		}
		if (reasons.includes("pr_not_mergeable") && pr.mergeable === false) {
			transitionLeased(job, "needs_human", {
				terminalReason: "merge_conflict",
				eventKind: "merge.blocked",
				eventDetail: detail,
			});
			return "terminal";
		}
		const terminalReason = reasons.find((reason) => TERMINAL_GATE_REASONS.includes(reason));
		if (terminalReason !== undefined) {
			transitionLeased(job, "needs_human", {
				terminalReason,
				eventKind: "merge.blocked",
				eventDetail: detail,
			});
			return "terminal";
		}
		if (job.attempts >= MAX_MERGE_ATTEMPTS) {
			transitionLeased(job, "needs_human", {
				terminalReason: "merge_stalled",
				eventKind: "merge.blocked",
				eventDetail: detail,
			});
			return "terminal";
		}
		transitionLeased(job, "gate_ready", {
			eventKind: "merge.waiting",
			eventDetail: detail,
		});
		return "requeued";
	}

	async function processGateReady(
		job: ReviewJob,
		summary: MergeSummary,
	): Promise<"armed" | "merged" | "terminal" | "requeued"> {
		try {
			if (!leaseCurrent(job.id, now())) return "requeued";
			let artifact: ReviewArtifact | undefined;
			let artifactHashValid = false;
			try {
				artifact = loadArtifact(job.headSha);
				artifactHashValid = artifact.headSha === job.headSha;
			} catch {
				artifact = undefined;
			}
			const result = artifactHashValid ? (artifact?.confidenceScore ?? null) : null;

			const readToken = await token(job, "ingestion");
			const pr = await deps.github.getPullRequest(job.repoFullName, job.prNumber, readToken);
			if (pr.merged) {
				transitionLeased(job, "merged", {
					eventKind: "merge.completed",
					eventDetail: `already merged head ${job.headSha}`,
				});
				return "merged";
			}
			if (pr.state !== "open") {
				transitionLeased(job, "cancelled", {
					terminalReason: "pr_closed",
					eventKind: "merge.blocked",
					eventDetail: "pr_closed",
				});
				return "terminal";
			}
			if (pr.headSha !== job.headSha) {
				await disarmIfNeeded(job, pr, summary);
				transitionLeased(job, "superseded", {
					terminalReason: "head_moved_before_merge",
					eventKind: "merge.superseded",
					eventDetail: `head moved ${job.headSha} -> ${pr.headSha}; auto-merge disarmed first`,
				});
				return "terminal";
			}

			const [files, diff, checkRuns, reviews, threads] = await Promise.all([
				deps.github.listPullRequestFiles(job.repoFullName, job.prNumber, readToken),
				deps.github.getPullRequestDiff(job.repoFullName, job.prNumber, readToken),
				deps.github.listCheckRuns(job.repoFullName, pr.headSha, readToken),
				deps.github.listPullRequestReviews(job.repoFullName, job.prNumber, readToken),
				deps.github.listReviewThreads(job.repoFullName, job.prNumber, readToken),
			]);

			let repoConfig: RepoReviewConfig;
			try {
				const text = await deps.github.getRepoFileText(
					job.repoFullName,
					".ultrathink/review.json",
					pr.baseSha,
					readToken,
				);
				repoConfig = parseRepoConfig(text);
			} catch (error) {
				if (error instanceof RepoConfigError) {
					transitionLeased(job, "needs_human", {
						terminalReason: "invalid_repo_config",
						eventKind: "merge.blocked",
						eventDetail: "invalid_repo_config",
					});
					return "terminal";
				}
				throw error;
			}
			const effective = effectiveMode(deps.config.mode, repoConfig);
			if (effective !== "merge") {
				transitionLeased(job, "needs_human", {
					terminalReason: "repo_mode_below_merge",
					eventKind: "merge.blocked",
					eventDetail: `effective mode ${effective}`,
				});
				return "terminal";
			}

			let required: { name: string; allowSkipped?: boolean }[];
			try {
				required = await requiredChecks(job, readToken, pr.baseSha);
			} catch (error) {
				if (error instanceof MergeConfigError) {
					transitionLeased(job, "needs_human", {
						terminalReason: "invalid_security_policy",
						eventKind: "merge.blocked",
						eventDetail: failureDetail(error),
					});
					return "terminal";
				}
				throw error;
			}

			const appId = deps.config.appId;
			const rulesOk =
				appId !== undefined &&
				(await deps.github.branchRequiresCheck(
					job.repoFullName,
					pr.baseRef || "main",
					ULTRATHINK_CHECK_NAME,
					appId,
					readToken,
				));
			if (!rulesOk) {
				transitionLeased(job, "needs_human", {
					terminalReason: "ruleset_missing",
					eventKind: "merge.blocked",
					eventDetail:
						appId === undefined
							? "github app id is not configured"
							: `no branch rule requires ${ULTRATHINK_CHECK_NAME} from this app`,
				});
				return "terminal";
			}

			const verdicts = reviewVerdicts(reviews);
			const totalLines = changedLineCount(diff);
			const botLines = botChangedLines(job);
			const gate = appMergeGate({
				result,
				artifactHashValid,
				currentHeadSha: pr.headSha,
				requiredChecks: required,
				checkRuns,
				openReviewThreads: threads.filter((thread) => !thread.isResolved).length,
				prState: pr.state,
				prMerged: pr.merged,
				draft: pr.draft,
				mergeable: pr.mergeable,
				fork: pr.fork,
				changesRequested: verdicts.changesRequested,
				leaseCurrent: leaseCurrent(job.id, now()),
				sensitivePathsTouched: touchesSensitivePath(files, repoConfig.sensitiveGlobs),
				botLineShare: totalLines === 0 ? (botLines > 0 ? 1 : 0) : botLines / totalLines,
				humanApproved: verdicts.humanApproved,
			});
			if (!gate.ok) return blockOrWait(job, pr, gate.reasons);

			// Final identity re-read: nothing may merge a head other than the one just gated.
			const fresh = await deps.github.getPullRequest(job.repoFullName, job.prNumber, readToken);
			if (fresh.headSha !== job.headSha) {
				await disarmIfNeeded(job, fresh, summary);
				transitionLeased(job, "superseded", {
					terminalReason: "head_moved_before_merge",
					eventKind: "merge.superseded",
					eventDetail: `head moved ${job.headSha} -> ${fresh.headSha}; auto-merge disarmed first`,
				});
				return "terminal";
			}
			if (!leaseCurrent(job.id, now())) return "requeued";
			if (!fresh.nodeId) {
				transitionLeased(job, "needs_human", {
					terminalReason: "pr_node_id_missing",
					eventKind: "merge.blocked",
					eventDetail: "pr_node_id_missing",
				});
				return "terminal";
			}
			const mergerToken = await token(job, "merger");
			const artifactDetail = artifact ? ` artifact ${artifactHashFor(artifact)}` : "";
			try {
				await deps.github.enableAutoMerge(fresh.nodeId, mergeMethod, mergerToken);
			} catch (enableError) {
				const after = await deps.github
					.getPullRequest(job.repoFullName, job.prNumber, readToken)
					.catch((): GitHubPullRequest | undefined => undefined);
				if (after !== undefined && after.headSha !== job.headSha) {
					await disarmIfNeeded(job, after, summary);
					transitionLeased(job, "superseded", {
						terminalReason: "head_moved_before_merge",
						eventKind: "merge.superseded",
						eventDetail: `head moved ${job.headSha} -> ${after.headSha}; auto-merge disarmed first`,
					});
					return "terminal";
				}
				if (after?.autoMergeEnabled === true) {
					transitionLeased(job, "merging", {
						eventKind: "merge.automerge_armed",
						eventDetail: `method ${mergeMethod} (already armed)${artifactDetail}`,
					});
					return "armed";
				}
				void enableError;
				const merged = await deps.github.mergePullRequest(
					job.repoFullName,
					job.prNumber,
					{ sha: job.headSha, mergeMethod },
					mergerToken,
				);
				transitionLeased(job, "merged", {
					eventKind: "merge.completed",
					eventDetail: `merge ${merged.sha}${artifactDetail}`,
				});
				return "merged";
			}
			transitionLeased(job, "merging", {
				eventKind: "merge.automerge_armed",
				eventDetail: `method ${mergeMethod}${artifactDetail}`,
			});
			return "armed";
		} catch (error) {
			if (job.attempts < MAX_MERGE_ATTEMPTS) {
				transitionLeased(job, "gate_ready", {
					eventKind: "merge.retryable",
					eventDetail: failureDetail(error),
				});
				return "requeued";
			}
			transitionLeased(job, "needs_human", {
				terminalReason: "merge_failed",
				eventKind: "merge.blocked",
				eventDetail: failureDetail(error),
			});
			return "terminal";
		}
	}

	return {
		verifyMergeMode,
		async runOnce(limit = 5, signal?: AbortSignal): Promise<MergeSummary> {
			const summary: MergeSummary = {
				claimed: 0,
				armed: 0,
				merged: 0,
				terminal: 0,
				requeued: 0,
				disarmed: 0,
			};
			if (deps.config.mode !== "merge" || running) return summary;
			running = true;
			try {
				for (const job of deps.store.listJobsByState("merging").slice(0, limit)) {
					if (signal?.aborted) break;
					await processMerging(job, summary);
				}
				const processed = new Set<string>();
				for (let i = 0; i < limit && !signal?.aborted; i += 1) {
					const job = deps.store.claimGateReadyJob(owner, MERGE_LEASE_MS, now(), [...processed]);
					if (!job) break;
					processed.add(job.id);
					summary.claimed += 1;
					const outcome = await processGateReady(job, summary);
					if (outcome === "armed") summary.armed += 1;
					else if (outcome === "merged") summary.merged += 1;
					else if (outcome === "terminal") summary.terminal += 1;
					else summary.requeued += 1;
				}
				return summary;
			} finally {
				running = false;
			}
		},
	};
}
