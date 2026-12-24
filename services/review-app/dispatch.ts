// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review dispatch (Phase 171) plus the run-until-5/5 fix loop with budget caps (Phase 178,
 * ADR-0021; was the VII 3-round bounded loop from Phase 172): claims one verified (`reviewing`)
 * job at a time, starts its check run, prepares the pinned checkout, sends the bundle to the
 * review worker over its Unix socket, persists the artifact, and publishes the outcome. In
 * `fix`/`merge` mode a sub-5/5 same-repo PR carrying the `ultrathink:fix` label then gets at most
 * one fix commit per job (CAS on the expected head) while rounds, per-PR invocations, and daily
 * invocations stay within budget; the next head re-enters through the webhook as a fresh job,
 * and bot rounds, patch hashes, and cumulative churn are accounted across jobs from
 * `fix.committed` audit events, with every model/transport call recorded as `model.invocation`.
 * A publish or transport failure requeues the job, held for a backoff, to a bounded attempt
 * count - check adoption and review markers make the retry idempotent. A running job heartbeats
 * its lease and stops before publishing or pushing once it no longer holds it, and a pipeline failure completes the check as
 * `action_required` instead of inventing a score. Any breached budget ends the loop in a
 * terminal `fix.handoff` naming the remaining blockers; a breach never merges.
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
import type { FixPipelineOutcome } from "./fix-pipeline.ts";
import { retryHoldMs } from "./scheduler.ts";
import type { ReviewStore } from "./store.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";
import {
	REPO_CONFIG_PATH,
	RepoConfigError,
	SERVER_BUDGET_DEFAULTS,
	effectiveMode,
	parseRepoConfig,
	type RepoReviewConfig,
	type ServerBudgets,
} from "./repo-config.ts";
import type { ReviewJob, ReviewMode, JobState } from "./types.ts";
import { dispatchFixJob, dispatchReviewJob, type WorkerModelSelection } from "./worker-protocol.ts";

const DISPATCH_LEASE_MS = 20 * 60 * 1000;
/** A job outlives one lease (review plus fix call), so the holder renews it while working. */
const DISPATCH_HEARTBEAT_MS = DISPATCH_LEASE_MS / 4;
const MAX_DISPATCH_ATTEMPTS = 5;
const WORKER_TIMEOUT_MS = 15 * 60 * 1000;

type LoopBudgets = ServerBudgets;

/** The job was superseded or reclaimed while this dispatch was working on it. */
class LeaseLostError extends Error {}

const MAX_ROUNDS_ENV = "ULTRATHINK_REVIEW_MAX_ROUNDS";
const MAX_INVOCATIONS_PER_PR_ENV = "ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_PR";
const MAX_INVOCATIONS_PER_DAY_ENV = "ULTRATHINK_REVIEW_MAX_INVOCATIONS_PER_DAY";

/** Rolling window for the per-day invocation ceiling. */
const INVOCATION_DAY_MS = 24 * 60 * 60 * 1000;

/** Audit event recording one model/transport call; every call decrements the budgets. */
const MODEL_INVOCATION_EVENT = "model.invocation";

/** Terminal handoff reason for an exhausted invocation budget (rounds keep HANDOFF_MAX_ROUNDS). */
const HANDOFF_BUDGET = "HANDOFF_BUDGET";

/** Every FSM state, so the per-day scan sees invocations on jobs in any state. */
const ALL_JOB_STATES: readonly JobState[] = [
	"queued",
	"leased",
	"reviewing",
	"fixing",
	"awaiting_ci",
	"gate_ready",
	"merging",
	"merged",
	"superseded",
	"cancelled",
	"needs_human",
	"terminal_failed",
];

function asBudgetInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Mirrors `parseBudget` in `config.ts`: unset or blank means the fallback; anything else must
 * be a positive integer, naming the variable (never a value) on failure.
 */
function parseBudgetEnv(name: string, fallback: number): number {
	const raw = process.env[name]?.trim();
	if (raw === undefined || raw === "") return fallback;
	if (!/^\d+$/.test(raw)) throw new RepoConfigError(`${name} must be a positive integer`);
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RepoConfigError(`${name} must be a positive integer`);
	}
	return value;
}

/** Live server ceilings: explicit dispatch config, then env, then canonical defaults. */
function resolveServerBudgets(
	input: {
		maxRounds?: unknown;
		maxInvocationsPerPr?: unknown;
		maxInvocationsPerDay?: unknown;
	} = {},
): ServerBudgets {
	return {
		maxRounds:
			asBudgetInt(input.maxRounds) ??
			parseBudgetEnv(MAX_ROUNDS_ENV, SERVER_BUDGET_DEFAULTS.maxRounds),
		maxInvocationsPerPr:
			asBudgetInt(input.maxInvocationsPerPr) ??
			parseBudgetEnv(MAX_INVOCATIONS_PER_PR_ENV, SERVER_BUDGET_DEFAULTS.maxInvocationsPerPr),
		maxInvocationsPerDay:
			asBudgetInt(input.maxInvocationsPerDay) ??
			parseBudgetEnv(MAX_INVOCATIONS_PER_DAY_ENV, SERVER_BUDGET_DEFAULTS.maxInvocationsPerDay),
	};
}

/**
 * Resolves the effective loop ceilings. The server half comes from `resolveServerBudgets`;
 * the repo half only tightens via min(), so a PR head can never weaken its own gate
 * (base-branch-only rule, enforced again by `parseRepoConfig` with live ceilings).
 */
function resolveLoopBudgets(
	input: {
		server?: {
			maxRounds?: unknown;
			maxInvocationsPerPr?: unknown;
			maxInvocationsPerDay?: unknown;
		};
		repo?: { maxRounds?: unknown; maxInvocationsPerPr?: unknown; maxInvocationsPerDay?: unknown };
	} = {},
): LoopBudgets {
	const server = resolveServerBudgets(input.server ?? {});
	const tighten = (ceiling: number, repoValue: unknown): number => {
		const parsed = asBudgetInt(repoValue);
		return parsed === undefined ? ceiling : Math.min(ceiling, parsed);
	};
	return {
		maxRounds: tighten(server.maxRounds, input.repo?.maxRounds),
		maxInvocationsPerPr: tighten(server.maxInvocationsPerPr, input.repo?.maxInvocationsPerPr),
		maxInvocationsPerDay: tighten(server.maxInvocationsPerDay, input.repo?.maxInvocationsPerDay),
	};
}
/**
 * Names the first breached ceiling, or undefined when the loop may proceed. Rounds,
 * per-PR invocations, and per-day invocations are each hard stops.
 */
function budgetBreach(input: {
	budgets: LoopBudgets;
	roundsUsed: number;
	prUsed: number;
	dayUsed: number;
}): string | undefined {
	if (input.roundsUsed >= input.budgets.maxRounds) {
		return `round budget exhausted (${input.roundsUsed}/${input.budgets.maxRounds})`;
	}
	if (input.prUsed >= input.budgets.maxInvocationsPerPr) {
		return `per-PR invocation budget exhausted (${input.prUsed}/${input.budgets.maxInvocationsPerPr})`;
	}
	if (input.dayUsed >= input.budgets.maxInvocationsPerDay) {
		return `daily invocation budget exhausted (${input.dayUsed}/${input.budgets.maxInvocationsPerDay})`;
	}
	return undefined;
}

/** Records one model/transport call (success or failure) against the invocation budgets. */
function recordModelInvocation(
	store: ReviewStore,
	jobId: string,
	phase: "review" | "fix",
	ok: boolean,
	at: number,
	error?: string,
): void {
	store.appendJobEvent(
		jobId,
		MODEL_INVOCATION_EVENT,
		JSON.stringify({ phase, ok, ...(error ? { error } : {}) }),
		at,
	);
}

/** Counts recorded model/transport calls across every job for one PR (failures included). */
function countPrInvocations(store: ReviewStore, job: ReviewJob): number {
	let count = 0;
	for (const prior of store.listJobsForPr(job.repoId, job.prNumber)) {
		for (const event of store.listJobEvents(prior.id)) {
			if (event.kind === MODEL_INVOCATION_EVENT) count += 1;
		}
	}
	return count;
}

/**
 * Counts recorded model/transport calls in the trailing 24 h across all jobs (failures
 * included). Stops scanning once the ceiling is reached; the caller only needs to know
 * whether the budget is breached.
 */
function countDayInvocations(store: ReviewStore, at: number, ceiling: number): number {
	const cutoff = at - INVOCATION_DAY_MS;
	let count = 0;
	const seen = new Set<string>();
	for (const state of ALL_JOB_STATES) {
		for (const job of store.listJobsByState(state)) {
			if (seen.has(job.id)) continue;
			seen.add(job.id);
			for (const event of store.listJobEvents(job.id)) {
				if (event.kind === MODEL_INVOCATION_EVENT && event.createdAt >= cutoff) {
					count += 1;
					if (count >= ceiling) return count;
				}
			}
		}
	}
	return count;
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((id) => set.has(id));
}

function capFirst(text: string): string {
	return text.length === 0 ? text : (text[0] as string).toUpperCase() + text.slice(1);
}

export interface DispatchDeps {
	config: Pick<ReviewAppConfig, "mode" | "stateDir" | "workerSocketPath"> & {
		/**
		 * Phase 178 server-ceiling overrides (env names and plan defaults fill whatever is
		 * absent). The base-branch repo config may still only tighten below these.
		 */
		maxRounds?: number;
		maxInvocationsPerPr?: number;
		maxInvocationsPerDay?: number;
	};
	store: ReviewStore;
	broker: TokenBroker;
	github: GitHubClient;
	publisher: Publisher;
	now?: () => number;
	owner?: string;
	/** Lease renewal interval while a job is processing. */
	heartbeatMs?: number;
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

/**
 * The worker envelope for a repo config model selection, or undefined when the config
 * names no model (the worker then uses its server resolution).
 */
function modelSelectionOf(repoConfig: RepoReviewConfig): WorkerModelSelection | undefined {
	if (repoConfig.model === undefined && repoConfig.fallbackModel === undefined) return undefined;
	return {
		...(repoConfig.model !== undefined ? { model: repoConfig.model } : {}),
		...(repoConfig.fallbackModel !== undefined ? { fallbackModel: repoConfig.fallbackModel } : {}),
	};
}

export function createDispatchService(deps: DispatchDeps): {
	runOnce(limit?: number, signal?: AbortSignal): Promise<DispatchSummary>;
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
		lastFix?: { job: ReviewJob; files: string[]; newHead?: string; openFindings?: string[] };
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
						openFindings?: unknown;
					};
					if (detail.patchHash) history.patchHashes.add(detail.patchHash);
					for (const file of detail.files ?? []) seenFiles.add(file);
					history.lines += detail.lines ?? 0;
					// Pre-178 audit rows carry no open-findings list; the identical-set
					// no-progress check simply skips those rounds.
					const openFindings = Array.isArray(detail.openFindings)
						? detail.openFindings.filter((id): id is string => typeof id === "string")
						: undefined;
					history.lastFix = {
						job: prior,
						files: detail.files ?? [],
						...(detail.newHead ? { newHead: detail.newHead } : {}),
						...(openFindings ? { openFindings } : {}),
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
	 * One run-until-5/5 fix attempt for a published sub-5/5 result (Phase 178, ADR-0021): the
	 * 5/5 predicate, not a round count, decides when the loop ends; the three budgets decide when
	 * it must stop trying. Returns `none` when the loop does not engage (caller completes the
	 * job normally), `handled` when this function already recorded the outcome, and `terminal`
	 * for handoffs. Every budget breach ends in a terminal `fix.handoff` naming the remaining
	 * blockers, never a push and never a silent stop. The next head re-enters through the
	 * webhook as a new job.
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
		repoConfig: RepoReviewConfig;
		serverBudgets: ServerBudgets;
		at: number;
		requireLease: () => void;
	}): Promise<"none" | "handled" | "terminal"> {
		const { job, pr, outcome, at } = args;
		const { result } = outcome;
		if (deps.config.mode !== "fix" && deps.config.mode !== "merge") return "none";
		// A `fix.requested` event on THIS job is the check-run button opt-in for this exact head:
		// the webhook records it only on the job it enqueues for that head, so a request made on an
		// older head can never fire on a newer one, and the job completing here consumes it once.
		const fixRequested = deps.store
			.listJobEvents(job.id)
			.some((event) => event.kind === "fix.requested");
		if (result.isFive || pr.fork || (!pr.labels.includes("ultrathink:fix") && !fixRequested)) {
			return "none";
		}

		const complete = (
			state: "gate_ready" | "awaiting_ci" | "needs_human" | "superseded",
			eventKind: string,
			eventDetail: string,
		): void => {
			// An active state written without the lease would revive a superseded job.
			if (state === "gate_ready" || state === "awaiting_ci") args.requireLease();
			const written = deps.store.completeReviewJobIf(
				job.id,
				{
					state: "leased",
					leaseOwner: owner,
					leaseToken: job.leaseToken,
					now: now(),
				},
				{
					score: result.score,
					checkRunId: args.published.checkRunId,
					...(args.published.reviewId !== undefined ? { reviewId: args.published.reviewId } : {}),
					now: at,
					state,
					eventKind,
					eventDetail,
				},
			);
			if (!written) {
				if (state === "superseded" && deps.store.getJob(job.id)?.state === "superseded") {
					deps.store.appendJobEvent(job.id, eventKind, eventDetail, at);
					return;
				}
				throw new LeaseLostError();
			}
		};
		const handoff = async (
			reason: string,
			summary: string,
			blockers: readonly string[] = [],
		): Promise<"terminal"> => {
			const blockerLine = blockers.length > 0 ? ` Remaining blockers: ${blockers.join("; ")}.` : "";
			const checkRunId = await deps.publisher.failCheck(job, {
				checkRunId: args.published.checkRunId,
				title: "Fix loop handoff",
				summary: `${summary}${blockerLine}`,
				conclusion: "action_required",
			});
			if (
				!deps.store.completeReviewJobIf(
					job.id,
					{
						state: "leased",
						leaseOwner: owner,
						leaseToken: job.leaseToken,
						now: now(),
					},
					{
						score: result.score,
						checkRunId,
						...(args.published.reviewId !== undefined ? { reviewId: args.published.reviewId } : {}),
						now: at,
						state: "needs_human",
						eventKind: "fix.handoff",
						eventDetail: reason,
					},
				)
			)
				throw new LeaseLostError();
			return "terminal";
		};

		if (args.gates.some((gate) => !gate.ran)) {
			complete("awaiting_ci", "review.completed", `score ${result.score.toFixed(2)}; awaiting CI`);
			return "handled";
		}

		// The caller loaded this snapshot once from the base branch before the review ran
		// (live server ceilings applied there); the fix round reuses it and never fetches
		// or parses the repo file again.
		const repoConfig = args.repoConfig;
		const serverBudgets = args.serverBudgets;
		const modelSelection = modelSelectionOf(repoConfig);
		const effective = effectiveMode(deps.config.mode, repoConfig);
		if (effective !== "fix" && effective !== "merge") return "none";

		const history = fixHistory(job);
		const prior = priorScoredJob(job);
		const budgets = resolveLoopBudgets({ server: serverBudgets, repo: repoConfig });
		// Every terminal handoff names what still blocks 5/5: open finding IDs with their
		// severity/proof, failing deterministic gates, and the score gap itself.
		const blockers: string[] = [
			...result.deducting.map((finding) => `${finding.id} (${finding.severity}, ${finding.proof})`),
			...args.gates
				.filter((gate) => gate.ran && !gate.passed)
				.map((gate) => `ci:${gate.name} failing`),
			`score ${result.score.toFixed(2)} below 5/5`,
		];
		// The review invocation for this head is already recorded by the caller, so these
		// counts include it; dayUsed advances alongside prUsed below as this round records.
		let prUsed = countPrInvocations(deps.store, job);
		let dayUsed = countDayInvocations(deps.store, at, budgets.maxInvocationsPerDay);
		const noteInvocation = (phase: "review" | "fix", ok: boolean, error?: string): void => {
			recordModelInvocation(deps.store, job.id, phase, ok, at, error);
			prUsed += 1;
			dayUsed += 1;
		};
		const budgetHandoff = async (breach: string): Promise<"terminal"> =>
			handoff(HANDOFF_BUDGET, `${capFirst(breach)}; the run stops here.`, blockers);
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
				args.requireLease();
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
				blockers,
			);
		}
		// Round-start budget gate: run-until-5/5 still stops at the round budget, and at either
		// invocation ceiling. A breach here consumes no further invocation.
		const roundBreach = budgetBreach({
			budgets,
			roundsUsed: history.rounds,
			prUsed,
			dayUsed,
		});
		if (roundBreach !== undefined) {
			if (history.rounds >= budgets.maxRounds) {
				return handoff(
					"HANDOFF_MAX_ROUNDS",
					`Fix loop reached its ${budgets.maxRounds} round bound without reaching 5/5.`,
					blockers,
				);
			}
			return budgetHandoff(roundBreach);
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
				blockers,
			);
		}
		// No-progress: the same score and the same open-finding set as the round just pushed.
		// Pre-178 audit rows carry no open-findings list, so those rounds skip this check.
		const openIds = result.deducting.map((finding) => finding.id);
		const lastOpen = history.lastFix?.openFindings;
		if (
			prior !== undefined &&
			prior.score !== null &&
			result.score === prior.score &&
			history.rounds > 0 &&
			lastOpen !== undefined &&
			sameIdSet(lastOpen, openIds)
		) {
			return handoff(
				"HANDOFF_NO_PROGRESS",
				"Open findings and score are unchanged after a fix round.",
				blockers,
			);
		}
		const proven = result.deducting.filter((finding) => finding.proof === "supported");
		if (proven.length === 0) return "none";

		args.requireLease();
		let fix: FixPipelineOutcome;
		try {
			fix = await dispatchFix({
				socketPath: deps.config.workerSocketPath,
				timeoutMs: WORKER_TIMEOUT_MS,
				request: {
					version: 1,
					id: randomUUID(),
					type: "fix",
					jobId: job.id,
					...(modelSelection === undefined ? {} : { modelSelection }),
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
						// Worker-side round-start gate: the control plane already checked, and
						// re-checks before push; this snapshot keeps a raced worker from spending.
						budgets: {
							roundsUsed: history.rounds,
							maxRounds: budgets.maxRounds,
							invocationsUsed: prUsed,
							maxInvocations: budgets.maxInvocationsPerPr,
						},
					},
				},
			});
		} catch (error) {
			// Transport/model failures decrement the invocation budget too.
			noteInvocation("fix", false, failureDetail(error));
			const breach = budgetBreach({
				budgets,
				roundsUsed: history.rounds,
				prUsed,
				dayUsed,
			});
			if (breach !== undefined) return budgetHandoff(breach);
			throw error;
		}
		noteInvocation(
			"fix",
			fix.status === "patched",
			fix.status === "rejected" ? fix.reason : fix.status === "failed" ? fix.error : undefined,
		);
		if (fix.status === "failed") {
			const breach = budgetBreach({
				budgets,
				roundsUsed: history.rounds,
				prUsed,
				dayUsed,
			});
			if (breach !== undefined) return budgetHandoff(breach);
			throw new Error(`fix worker failed: ${fix.error}`);
		}
		if (fix.status === "rejected") {
			// The worker already refused to spend on a breached snapshot; surface that as the
			// terminal budget handoff instead of another round, never as a silent stop.
			if (fix.reason.startsWith("budget_exhausted")) return budgetHandoff(fix.reason);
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
				blockers,
			);
		}
		// Pre-push gate: a breach after the model call still never reaches the branch.
		const prePushBreach = budgetBreach({
			budgets,
			roundsUsed: history.rounds,
			prUsed,
			dayUsed,
		});
		if (prePushBreach !== undefined) return budgetHandoff(prePushBreach);
		const fixerToken = (
			await deps.broker.mint({
				installationId: job.installationId,
				repositoryId: job.repoId,
				role: "fixer",
			})
		).token;
		args.requireLease();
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
				// Feeds the identical-set no-progress check on the next head.
				openFindings: openIds,
			}),
		);
		return "handled";
	}

	const leaseTokens = new Map<string, string | null>();
	function holdsLease(jobId: string): boolean {
		if (!leaseTokens.has(jobId)) return false;
		return deps.store.heartbeatJob(jobId, owner, DISPATCH_LEASE_MS, now(), leaseTokens.get(jobId));
	}

	function requireLease(jobId: string): void {
		if (!holdsLease(jobId)) throw new LeaseLostError();
	}

	/**
	 * Leaves a job this dispatch no longer holds to whoever does, writing no state. A superseded
	 * head still gets its unfinished check run closed.
	 */
	async function abandon(
		job: ReviewJob,
		openCheckRunId: number | undefined,
	): Promise<"terminal" | "requeued"> {
		const current = deps.store.getJob(job.id);
		const superseded = current?.state === "superseded";
		const leasedToOther =
			current?.state === "leased" &&
			(current.leaseOwner !== owner || current.leaseToken !== (job.leaseToken ?? null));
		deps.store.appendJobEvent(job.id, "dispatch.lease_lost", "stopped without publishing", now());
		if ((superseded || leasedToOther) && openCheckRunId !== undefined) {
			try {
				await deps.publisher.failCheck(job, {
					checkRunId: openCheckRunId,
					title: "Review superseded",
					summary: "The pull request head moved while the review was running.",
					conclusion: "action_required",
				});
			} catch (error) {
				deps.store.appendJobEvent(job.id, "dispatch.lease_lost", failureDetail(error), now());
			}
		}
		return superseded || leasedToOther ? "terminal" : "requeued";
	}

	async function processJob(
		job: ReviewJob,
		at: number,
	): Promise<"published" | "terminal" | "requeued"> {
		let checkRunId: number | undefined;
		let checkout: Awaited<ReturnType<typeof prepareCheckout>> | undefined;
		let scorePublished = false;
		leaseTokens.set(job.id, job.leaseToken ?? null);
		const heartbeat = setInterval(
			() => holdsLease(job.id),
			deps.heartbeatMs ?? DISPATCH_HEARTBEAT_MS,
		);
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
				if (
					!deps.store.transitionJobIf(
						job.id,
						{ state: "leased", leaseOwner: owner, leaseToken: job.leaseToken, now: now() },
						"superseded",
						{
							terminalReason: "head_moved_before_dispatch",
							now: at,
							eventKind: "dispatch.terminal",
							eventDetail: "head_moved_before_dispatch",
						},
					)
				)
					throw new LeaseLostError();
				return "terminal";
			}
			// One base-branch config snapshot governs this job: it is loaded once here,
			// before any model call, and the same snapshot drives the model selection
			// below and the fix loop. Live server ceilings come from explicit dispatch
			// config, then the ULTRATHINK_REVIEW_* env names, then the canonical plan
			// defaults; the repo file is judged against these, so a base-branch config
			// that loosens any ceiling is invalid, never a silent min().
			const serverBudgets = resolveServerBudgets({
				maxRounds: deps.config.maxRounds,
				maxInvocationsPerPr: deps.config.maxInvocationsPerPr,
				maxInvocationsPerDay: deps.config.maxInvocationsPerDay,
			});
			let repoConfig: RepoReviewConfig;
			try {
				const text = await deps.github.getRepoFileText(
					job.repoFullName,
					REPO_CONFIG_PATH,
					pr.baseSha,
					readToken,
				);
				repoConfig = parseRepoConfig(text, serverBudgets);
			} catch (error) {
				if (!(error instanceof RepoConfigError)) throw error;
				await deps.publisher.failCheck(job, {
					checkRunId,
					title: "Invalid review config",
					summary: "The base-branch review config is invalid.",
					conclusion: "action_required",
				});
				if (
					!deps.store.transitionJobIf(
						job.id,
						{ state: "leased", leaseOwner: owner, leaseToken: job.leaseToken, now: now() },
						"needs_human",
						{
							terminalReason: "invalid_repo_config",
							now: at,
							eventKind: "dispatch.terminal",
							eventDetail: "invalid_repo_config",
						},
					)
				)
					throw new LeaseLostError();
				return "terminal";
			}
			const modelSelection = modelSelectionOf(repoConfig);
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
			// Every review call decrements the invocation budget, success or failure; the
			// empty-diff neutral skip ran no model call, so it consumes no budget.
			let outcome: ReviewPipelineOutcome;
			try {
				outcome = await dispatch({
					socketPath: deps.config.workerSocketPath,
					timeoutMs: WORKER_TIMEOUT_MS,
					request: {
						version: 1,
						id: randomUUID(),
						type: "review",
						jobId: job.id,
						...(modelSelection === undefined ? {} : { modelSelection }),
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
			} catch (error) {
				recordModelInvocation(deps.store, job.id, "review", false, at, failureDetail(error));
				throw error;
			}
			if (outcome.status === "failed") {
				const isEmpty = outcome.failureClass === "empty_diff";
				if (!isEmpty) {
					recordModelInvocation(
						deps.store,
						job.id,
						"review",
						false,
						at,
						`${outcome.failureClass}: ${outcome.error}`,
					);
				}
				const failedCheckRunId = await deps.publisher.failCheck(job, {
					checkRunId,
					title: isEmpty ? "No changes to review" : "Review could not complete",
					summary: isEmpty
						? "The pull request has no changed files; no score is claimed."
						: `Review failed closed (${outcome.failureClass}): ${outcome.error}`,
					conclusion: isEmpty ? "success" : "action_required",
				});
				if (isEmpty) {
					requireLease(job.id);
					if (
						!deps.store.completeReviewJobIf(
							job.id,
							{ state: "leased", leaseOwner: owner, leaseToken: job.leaseToken, now: now() },
							{
								score: null,
								checkRunId: failedCheckRunId,
								now: at,
								eventDetail: "empty diff; no score claimed",
							},
						)
					)
						throw new LeaseLostError();
				} else if (
					!deps.store.transitionJobIf(
						job.id,
						{ state: "leased", leaseOwner: owner, leaseToken: job.leaseToken, now: now() },
						"needs_human",
						{
							terminalReason: outcome.failureClass,
							now: at,
							eventKind: "dispatch.terminal",
							eventDetail: outcome.failureClass,
						},
					)
				) {
					throw new LeaseLostError();
				}
				return "terminal";
			}
			recordModelInvocation(deps.store, job.id, "review", true, at);
			writeArtifact(join(deps.config.stateDir, "reviews"), outcome.artifact);
			requireLease(job.id);
			const published = await deps.publisher.publishScored({
				job,
				outcome,
				diff,
				checkRunId,
				fork: pr.fork,
			});
			scorePublished = true;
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
				repoConfig,
				serverBudgets,
				at,
				requireLease: () => requireLease(job.id),
			});
			if (fixOutcome === "terminal") return "terminal";
			if (fixOutcome === "handled") return "published";
			requireLease(job.id);
			if (
				!deps.store.completeReviewJobIf(
					job.id,
					{
						state: "leased",
						leaseOwner: owner,
						leaseToken: job.leaseToken,
						now: now(),
					},
					{
						score: outcome.result.score,
						checkRunId: published.checkRunId,
						...(published.reviewId !== undefined ? { reviewId: published.reviewId } : {}),
						now: at,
						eventDetail: `score ${outcome.result.score.toFixed(2)} artifact ${artifactHashOf(outcome.artifact)}`,
					},
				)
			) {
				throw new LeaseLostError();
			}
			return "published";
		} catch (error) {
			const current = deps.store.getJob(job.id);
			const tokenHeld =
				current !== null &&
				current.state === "leased" &&
				current.leaseOwner === owner &&
				current.leaseToken === (job.leaseToken ?? null);
			const stillHolds = tokenHeld && (current.leaseExpiresAt ?? 0) > now();
			if (!stillHolds) {
				return abandon(job, scorePublished ? undefined : checkRunId);
			}
			if (job.attempts < MAX_DISPATCH_ATTEMPTS) {
				const failedAt = now();
				const moved = deps.store.transitionJobIf(
					job.id,
					{
						state: "leased",
						leaseOwner: owner,
						leaseToken: job.leaseToken,
						now: failedAt,
					},
					"reviewing",
					{
						now: failedAt,
						heldUntil: failedAt + retryHoldMs(job.attempts, error),
						eventKind: "dispatch.retryable",
						eventDetail: failureDetail(error),
					},
				);
				if (!moved) return abandon(job, scorePublished ? undefined : checkRunId);
				return "requeued";
			}
			const moved = deps.store.transitionJobIf(
				job.id,
				{
					state: "leased",
					leaseOwner: owner,
					leaseToken: job.leaseToken,
					now: now(),
				},
				"needs_human",
				{
					terminalReason: "dispatch_failed",
					now: at,
					eventKind: "dispatch.terminal",
					eventDetail: failureDetail(error),
				},
			);
			if (!moved) return abandon(job, scorePublished ? undefined : checkRunId);
			return "terminal";
		} finally {
			clearInterval(heartbeat);
			leaseTokens.delete(job.id);
			checkout?.cleanup();
		}
	}

	return {
		async runOnce(limit = 5, signal?: AbortSignal): Promise<DispatchSummary> {
			const summary: DispatchSummary = { claimed: 0, published: 0, terminal: 0, requeued: 0 };
			if (!modeAllowsDispatch(deps.config.mode)) return summary;
			const processed = new Set<string>();
			for (let i = 0; i < limit && !signal?.aborted; i += 1) {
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
