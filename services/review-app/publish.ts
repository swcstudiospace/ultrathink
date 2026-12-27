// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Publication (Phase 171): the canonical score becomes a GitHub check run plus one COMMENT review
 * per round. Conclusions are advisory (`neutral`, or `action_required` at a handoff) by default; a
 * `merge`-mode deployment (Phase 173, test repo first) passes `advisory: false` so the check the
 * merge gate consumes tells the truth (`success` only at a canonical 5/5). Pure planners (check
 * output, inline comments, thread reconciliation) are separated from the API calls so every publish
 * decision is testable without a network.
 *
 * Idempotency: the check run is adopted by `external_id = job:<jobId>` on retry instead of being
 * duplicated, reviews are looked up by commit + summary marker before creation, and inline threads
 * carry a stable-key marker so later rounds resolve, leave, or repost them without duplicates.
 */
import {
	ULTRATHINK_CHECK_NAME,
	renderConfidenceSummary,
	type ConfidenceScoreResult,
} from "../../src/review/confidence-score.ts";
import { wrapArtifact, type ReviewArtifact } from "../../src/review/artifact-store.ts";
import type { TokenBroker } from "./app-auth.ts";
import {
	GitHubApiError,
	type CheckAnnotation,
	type CheckRunAction,
	type CheckRunOutput,
	type CheckRunRecord,
	type GitHubClient,
	type ReviewCommentInput,
} from "./github-client.ts";
import type { ReviewPipelineOutcome } from "./review-pipeline.ts";
import { FIX_WITH_CLAUDE_ACTION_ID, type ReviewJob, type ReviewMode } from "./types.ts";

/** Marker on the one summary review per round; retries find their own review by it. */
const SUMMARY_MARKER = "<!-- ultrathink:confidence-score -->";
const FINDING_MARKER = /<!-- ultrathink:finding:([0-9a-f]{64}) -->/;
const GITHUB_TEXT_LIMIT = 65_535;
const ANNOTATIONS_PER_REQUEST = 50;

/** The one-click fix action offered on a completed scored check when a fix round may run. */
const FIX_WITH_CLAUDE_ACTION: CheckRunAction = {
	label: "Fix with Muse",
	identifier: FIX_WITH_CLAUDE_ACTION_ID,
	description: "Run one bounded fix round and re-review",
};

function truncateText(text: string, limit = GITHUB_TEXT_LIMIT): string {
	if (text.length <= limit) return text;
	const marker = "\n\n[truncated by publisher]";
	return `${text.slice(0, limit - marker.length)}${marker}`;
}

/** The stable key a prior inline comment carries, when it is one of ours. */
export function extractFindingKey(body: string): string | undefined {
	return FINDING_MARKER.exec(body)?.[1];
}

/** Check-visible auto-demotion notice for one scored result; undefined when the default stands. */
export function demotionNotice(result: ConfidenceScoreResult): string | undefined {
	const demotion = result.calibration.demotion;
	if (!demotion.demoted) return undefined;
	return `Demotion: ACTIVE - ${demotion.reason}`;
}

/**
 * Check output for one scored result. Advisory mode never emits success/failure conclusions.
 * The Fix with Muse action rides along only when a fix round may actually run: a sub-5/5
 * score in `fix`/`merge` mode, non-advisory, on a same-repo PR (unknown mode or fork identity
 * fails closed - no button is offered).
 */
export function toCheckRunOutput(
	result: ConfidenceScoreResult,
	opts: { advisory: boolean; mode?: ReviewMode; fork?: boolean },
): { title: string; conclusion: string; output: CheckRunOutput; actions?: CheckRunAction[] } {
	const annotations: CheckAnnotation[] = result.deducting.map((finding) => {
		const line = result.shame.lines.find((candidate) => candidate.id === finding.stableKey);
		const arithmetic = line
			? `${finding.severity} ${line.weight} x ${finding.proof} ${line.proofFactor} x cal ${line.calibrationFactor} = -${line.deduction.toFixed(2)}`
			: `${finding.severity}/${finding.proof} -${finding.deduction.toFixed(2)}`;
		return {
			path: finding.file,
			startLine: finding.lines[0],
			endLine: finding.lines[1],
			level:
				finding.severity === "blocker" || finding.severity === "major"
					? "failure"
					: finding.severity === "minor"
						? "warning"
						: "notice",
			message: `${finding.claim} (${arithmetic})`,
			title: `${finding.severity}/${finding.proof}`,
		};
	});
	const conclusion = opts.advisory
		? result.blockingQuestions.length > 0
			? "action_required"
			: "neutral"
		: result.isFive
			? "success"
			: result.blockingQuestions.length > 0
				? "action_required"
				: "failure";
	const fixPermitted =
		!opts.advisory &&
		(opts.mode === "fix" || opts.mode === "merge") &&
		opts.fork === false &&
		!result.isFive &&
		result.score < 5;
	return {
		title: `Confidence Score: ${result.score.toFixed(2)}/5`,
		conclusion,
		output: {
			title: `Confidence Score: ${result.score.toFixed(2)}/5`,
			summary: truncateText(
				[renderConfidenceSummary(result), demotionNotice(result)]
					.filter((part) => part !== undefined)
					.join("\n"),
			),
			annotations,
		},
		...(fixPermitted ? { actions: [{ ...FIX_WITH_CLAUDE_ACTION }] } : {}),
	};
}

interface DiffRange {
	start: number;
	end: number;
}

/** New-file line ranges per path from unified-diff hunk headers. */
export function parseDiffHunks(diff: string): Map<string, DiffRange[]> {
	const hunks = new Map<string, DiffRange[]>();
	let file: string | undefined;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ b/")) {
			file = line.slice("+++ b/".length).trim();
			continue;
		}
		if (line.startsWith("+++ ")) {
			file = undefined;
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk && file !== undefined) {
			const start = Number(hunk[1]);
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			if (count > 0) {
				const ranges = hunks.get(file) ?? [];
				ranges.push({ start, end: start + count - 1 });
				hunks.set(file, ranges);
			}
		}
	}
	return hunks;
}

function inHunks(ranges: DiffRange[] | undefined, lines: [number, number]): boolean {
	return (ranges ?? []).some((range) => lines[0] >= range.start && lines[1] <= range.end);
}

/**
 * Inline comments for deducting cards anchored inside a diff hunk (one off-diff line would 422 the
 * whole review); the rest are summary-only and named in `summaryOnlyKeys`.
 */
export function toReviewComments(
	result: ConfidenceScoreResult,
	diff: string,
	excludeKeys: ReadonlySet<string> = new Set(),
): { comments: ReviewCommentInput[]; summaryOnlyKeys: string[] } {
	const hunks = parseDiffHunks(diff);
	const comments: ReviewCommentInput[] = [];
	const summaryOnlyKeys: string[] = [];
	for (const finding of result.deducting) {
		if (excludeKeys.has(finding.stableKey)) continue;
		if (!inHunks(hunks.get(finding.file), finding.lines)) {
			summaryOnlyKeys.push(finding.stableKey);
			continue;
		}
		const line = result.shame.lines.find((candidate) => candidate.id === finding.stableKey);
		const arithmetic = line
			? `${finding.severity} ${line.weight} x ${finding.proof} ${line.proofFactor} x cal ${line.calibrationFactor} = -${line.deduction.toFixed(2)}`
			: `${finding.severity}/${finding.proof}`;
		comments.push({
			path: finding.file,
			line: finding.lines[1],
			...(finding.lines[0] !== finding.lines[1] ? { startLine: finding.lines[0] } : {}),
			body: `<!-- ultrathink:finding:${finding.stableKey} -->\n**${finding.severity}/${finding.proof}** - ${finding.claim}\n\n\`${arithmetic}\``,
		});
	}
	return { comments, summaryOnlyKeys };
}

export interface PriorThread {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	stableKey?: string;
}

export type ThreadAction =
	| { type: "resolve"; threadId: string; reply?: string }
	| { type: "repost"; threadId: string; stableKey: string }
	| { type: "leave"; threadId: string; stableKey?: string };

/**
 * Per prior own thread: gone or refuted -> reply + resolve; still present -> leave (no duplicate);
 * present but outdated -> repost at the new location and resolve the old thread. Foreign and
 * already-resolved threads are left alone.
 */
export function planThreadReconciliation(input: {
	threads: readonly PriorThread[];
	currentKeys: ReadonlySet<string>;
	refutedReasons: ReadonlyMap<string, string>;
}): ThreadAction[] {
	const actions: ThreadAction[] = [];
	for (const thread of input.threads) {
		if (thread.isResolved) continue;
		if (thread.stableKey === undefined) {
			actions.push({ type: "leave", threadId: thread.id });
			continue;
		}
		const refutedReason = input.refutedReasons.get(thread.stableKey);
		if (refutedReason !== undefined) {
			actions.push({
				type: "resolve",
				threadId: thread.id,
				reply: `Refuted in the latest review round: ${refutedReason}`,
			});
			continue;
		}
		if (!input.currentKeys.has(thread.stableKey)) {
			actions.push({
				type: "resolve",
				threadId: thread.id,
				reply: "Addressed in the latest review round.",
			});
			continue;
		}
		if (thread.isOutdated) {
			actions.push({ type: "repost", threadId: thread.id, stableKey: thread.stableKey });
			continue;
		}
		actions.push({ type: "leave", threadId: thread.id, stableKey: thread.stableKey });
	}
	return actions;
}

export interface PublisherDeps {
	broker: TokenBroker;
	github: GitHubClient;
	/** This App's integration id, when known; check-run adoption also matches on it. */
	appId?: number;
	/** Advisory conclusions stay `neutral`; false emits truthful success/failure (merge mode). */
	advisory?: boolean;
	/** Deployment mode; only `fix`/`merge` may offer the Fix with Muse check action. */
	mode?: ReviewMode;
}

export interface Publisher {
	/** Creates (or adopts) the in-progress check for a job. Returns the check run id. */
	startCheck(job: ReviewJob): Promise<number>;
	/** Completes the check with a failure outcome (no score exists). */
	failCheck(
		job: ReviewJob,
		input: { checkRunId?: number; title: string; summary: string; conclusion: string },
	): Promise<number>;
	/** Publishes check completion + review + thread reconciliation for one scored outcome. */
	publishScored(input: {
		job: ReviewJob;
		outcome: Extract<ReviewPipelineOutcome, { status: "scored" }>;
		diff: string;
		checkRunId?: number;
		/** Head/base repo identity from the live PR; absent or true suppresses the fix action. */
		fork?: boolean;
		/** Throws once the caller may no longer write; run before each write after the check. */
		requireLive?: () => void;
	}): Promise<{ checkRunId: number; reviewId?: number }>;
}

export function createPublisher(deps: PublisherDeps): Publisher {
	async function publisherToken(job: ReviewJob): Promise<string> {
		const minted = await deps.broker.mint({
			installationId: job.installationId,
			repositoryId: job.repoId,
			role: "publisher",
		});
		return minted.token;
	}

	async function adoptCheckRun(job: ReviewJob, token: string): Promise<CheckRunRecord | undefined> {
		const runs = await deps.github.listCheckRuns(job.repoFullName, job.headSha, token);
		return runs.find(
			(run) =>
				run.name === ULTRATHINK_CHECK_NAME &&
				run.externalId === `job:${job.id}` &&
				(deps.appId === undefined || run.appId === undefined || run.appId === deps.appId),
		);
	}

	async function startCheck(job: ReviewJob): Promise<number> {
		const token = await publisherToken(job);
		const existing = await adoptCheckRun(job, token);
		if (existing) {
			await deps.github.updateCheckRun(
				job.repoFullName,
				existing.id,
				{ status: "in_progress" },
				token,
			);
			return existing.id;
		}
		const created = await deps.github.createCheckRun(
			job.repoFullName,
			{
				name: ULTRATHINK_CHECK_NAME,
				headSha: job.headSha,
				status: "in_progress",
				externalId: `job:${job.id}`,
			},
			token,
		);
		return created.id;
	}

	async function completeCheck(
		job: ReviewJob,
		token: string,
		checkRunId: number | undefined,
		conclusion: string,
		output: CheckRunOutput,
		actions?: readonly CheckRunAction[],
	): Promise<number> {
		const annotations = output.annotations ?? [];
		const firstBatch = annotations.slice(0, ANNOTATIONS_PER_REQUEST);
		let id = checkRunId;
		let createdCompleted = false;
		if (id === undefined) {
			const existing = await adoptCheckRun(job, token);
			if (existing) id = existing.id;
			else {
				const created = await deps.github.createCheckRun(
					job.repoFullName,
					{
						name: ULTRATHINK_CHECK_NAME,
						headSha: job.headSha,
						status: "completed",
						externalId: `job:${job.id}`,
						conclusion,
						output: { ...output, annotations: firstBatch },
						...(actions !== undefined ? { actions: [...actions] } : {}),
					},
					token,
				);
				id = created.id;
				createdCompleted = true;
			}
		}
		if (!createdCompleted) {
			await deps.github.updateCheckRun(
				job.repoFullName,
				id as number,
				{
					status: "completed",
					conclusion,
					output: { ...output, annotations: firstBatch },
					...(actions !== undefined ? { actions: [...actions] } : {}),
				},
				token,
			);
		}
		for (let i = ANNOTATIONS_PER_REQUEST; i < annotations.length; i += ANNOTATIONS_PER_REQUEST) {
			await deps.github.updateCheckRun(
				job.repoFullName,
				id as number,
				{
					status: "completed",
					conclusion,
					output: {
						title: output.title,
						summary: output.summary,
						annotations: annotations.slice(i, i + ANNOTATIONS_PER_REQUEST),
					},
				},
				token,
			);
		}
		return id as number;
	}

	return {
		startCheck,

		async failCheck(job, input) {
			const token = await publisherToken(job);
			return completeCheck(job, token, input.checkRunId, input.conclusion, {
				title: input.title,
				summary: truncateText(input.summary),
				annotations: [],
			});
		},

		async publishScored({ job, outcome, diff, checkRunId, fork, requireLive }) {
			const token = await publisherToken(job);
			const { result } = outcome;
			const check = toCheckRunOutput(result, {
				advisory: deps.advisory ?? true,
				...(deps.mode !== undefined ? { mode: deps.mode } : {}),
				...(fork !== undefined ? { fork } : {}),
			});
			const completedCheckRunId = await completeCheck(
				job,
				token,
				checkRunId,
				check.conclusion,
				check.output,
				check.actions,
			);

			// Thread reconciliation against the previous round's own threads.
			const threads = await deps.github.listReviewThreads(job.repoFullName, job.prNumber, token);
			const priorThreads: PriorThread[] = threads.map((thread) => {
				const stableKey = extractFindingKey(thread.firstCommentBody);
				return {
					id: thread.id,
					isResolved: thread.isResolved,
					isOutdated: thread.isOutdated,
					...(stableKey !== undefined ? { stableKey } : {}),
				};
			});
			const refutedReasons = new Map(
				outcome.gauntlet.findings
					.filter((finding) => finding.status === "refuted")
					.map((finding) => [finding.stableKey, finding.reason ?? "refuted by the gauntlet"]),
			);
			const currentKeys = new Set(result.deducting.map((finding) => finding.stableKey));
			const actions = planThreadReconciliation({
				threads: priorThreads,
				currentKeys,
				refutedReasons,
			});
			const leaveKeys = new Set(
				actions.flatMap((action) =>
					action.type === "leave" && action.stableKey !== undefined ? [action.stableKey] : [],
				),
			);
			const { comments } = toReviewComments(result, diff, leaveKeys);

			// One review per (round, head): adopt our own prior review on this commit when present.
			const reviews = await deps.github.listPullRequestReviews(
				job.repoFullName,
				job.prNumber,
				token,
			);
			const existingReview = reviews.find(
				(review) => review.commitId === job.headSha && review.body.includes(SUMMARY_MARKER),
			);
			let reviewId = existingReview?.id;
			if (reviewId === undefined) {
				const body = truncateText(`${SUMMARY_MARKER}\n${renderConfidenceSummary(result)}`);
				requireLive?.();
				try {
					const created = await deps.github.createPullRequestReview(
						job.repoFullName,
						job.prNumber,
						{ commitId: job.headSha, body, comments },
						token,
					);
					reviewId = created.id;
				} catch (error) {
					if (!(error instanceof GitHubApiError && error.status === 422)) throw error;
					requireLive?.();
					const created = await deps.github.createPullRequestReview(
						job.repoFullName,
						job.prNumber,
						{ commitId: job.headSha, body, comments: [] },
						token,
					);
					reviewId = created.id;
				}
			}

			for (const action of actions) {
				requireLive?.();
				if (action.type === "resolve") {
					if (action.reply !== undefined) {
						await deps.github.replyToReviewThread(action.threadId, action.reply, token);
					}
					await deps.github.resolveReviewThread(action.threadId, token);
				} else if (action.type === "repost") {
					await deps.github.resolveReviewThread(action.threadId, token);
				}
			}
			return { checkRunId: completedCheckRunId, ...(reviewId !== undefined ? { reviewId } : {}) };
		},
	};
}

/** The artifact hash a published artifact carries; recorded with the job for later adoption. */
export function artifactHashOf(artifact: ReviewArtifact): string {
	return wrapArtifact(artifact).hash;
}
