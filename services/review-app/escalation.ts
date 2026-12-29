// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * PR review escalation: the host's answer to a review that never lands.
 *
 * The driver can only mark an escalation when it lives long enough to post a
 * check, so a cancelled, crashed or endlessly re-run review leaves nothing
 * behind. This tick reads GitHub state for every open PR and escalates:
 *
 *   - `silent_round`: no numeric verdict on the head after the silence limit.
 *   - `non_converge`: two or more rounds below 5/5 and the head is not 5/5.
 *
 * Each escalation is a work order through the existing emission path and ledger
 * plus one receipt comment on the PR. Silence is keyed `repo#pr@head:kind`, so
 * a driver-marked order is never doubled; non-convergence is one order per PR.
 * Additive only: no round cap, no verdict, no merge.
 *
 * Enablement is a baseline: PRs whose head and opening both predate the first
 * run are never escalated. Fails open per repo and per PR.
 */
import { MUSE_CHECK_NAME } from "../../src/ship/muse-check.ts";
import { ESCALATION_REQUIRES } from "../../src/ship/muse-work-order.ts";
import type { AppBroker } from "./app-auth.ts";
import type { GitHubClient, GitHubPullRequest, PullRequestCommitRecord } from "./github-client.ts";
import type { ReviewStore } from "./store.ts";
import { advanceNodeForWatchdog } from "./watchdog.ts";
import type { WorkOrder, WorkOrderService } from "./work-orders.ts";

export const ESCALATION_MARKER = "<!-- muse-escalation:v1 -->";
/** How long a head may go without a numeric verdict before the round counts as silent. */
export const SILENT_AFTER_MS = 20 * 60 * 1000;

const BASELINE_KEY = "escalation:baseline";
const WORKFLOW_PATH = ".github/workflows/muse-review.yml";
/** How long a repo's "runs Muse Review" answer is trusted. */
const WORKFLOW_TTL_MS = 60 * 60 * 1000;
/** Older commits of one PR whose verdicts are read for the round history. */
const MAX_HISTORY_COMMITS = 20;
const NO_FIX_LABEL = "muse:no-fix";
/** The Muse Bot, or the workflow token the driver falls back to without the Bot's secrets. */
const VERDICT_APP_SLUGS: readonly string[] = ["muse-code-review", "github-actions"];
const MUSE_BOT_LOGIN = "muse-code-review[bot]";
/** Git author names the driver commits fixes under (with and without the Bot identity). */
const FIX_AUTHORS: readonly string[] = [MUSE_BOT_LOGIN, "github-actions[bot]"];
const FIX_SUBJECT = "ship: address muse review findings";

type EscalationKind = "silent_round" | "non_converge";

/** The verdict check of one commit; `score` is null for a failed or skipped review. */
interface Verdict {
	conclusion: string | null;
	score: number | null;
}

interface Round {
	head: string;
	check_conclusion: string | null;
	score: number | null;
	bot_commit: boolean;
}

export interface EscalationSummary {
	checked: number;
	escalated: number;
	/** Nodes the watchdog advanced to held this tick (ULTRATHINK-62). */
	held: number;
}

export interface EscalationServiceDeps {
	store: ReviewStore;
	github: GitHubClient;
	/** The operator App's broker: its installations and read tokens. */
	broker: AppBroker;
	/** The work-order service: emission, the dedupe ledger and the Muse Bot identity. */
	orders: Pick<WorkOrderService, "escalate" | "botToken">;
	now?: () => number;
	log?: (message: string) => void;
}

export function createEscalationService(deps: EscalationServiceDeps): {
	runOnce(): Promise<EscalationSummary>;
} {
	const now = deps.now ?? Date.now;
	const log = deps.log ?? (() => undefined);
	const workflowSeen = new Map<string, { present: boolean; at: number }>();
	/** Per `repo#pr`, rebuilt when the head moves. */
	const commitsByPr = new Map<string, { head: string; commits: PullRequestCommitRecord[] }>();
	const historyByPr = new Map<string, { head: string; verdicts: Map<string, Verdict> }>();

	/**
	 * The installed repositories that can hold a reviewable pull request. Read from GitHub on every tick:
	 * the store learns installations only from install webhooks, which a host older than its database never
	 * receives, and listing pull requests in every installed repository would exhaust the rate limit.
	 */
	async function reposWithOpenWork(): Promise<
		{ installationId: number; id: number; fullName: string }[]
	> {
		const repos: { installationId: number; id: number; fullName: string }[] = [];
		const installationIds = await deps.broker.listInstallations().catch((error: unknown) => {
			log(
				`ultrathink-review escalation: ${error instanceof Error ? error.message : "unknown error"}`,
			);
			return [];
		});
		for (const installationId of installationIds) {
			try {
				const { token } = await deps.broker.mint({ installationId, role: "directory" });
				for (const repo of await deps.github.listInstallationRepositories(token)) {
					if (repo.hasOpenWork)
						repos.push({ installationId, id: repo.id, fullName: repo.fullName });
				}
			} catch (error) {
				log(
					`ultrathink-review escalation: installation ${installationId}: ${error instanceof Error ? error.message : "unknown error"}`,
				);
			}
		}
		return repos;
	}

	async function runsMuseReview(repo: string, ref: string, token: string): Promise<boolean> {
		const key = `${repo}@${ref}`;
		const seen = workflowSeen.get(key);
		if (seen && now() - seen.at < WORKFLOW_TTL_MS) return seen.present;
		const present = (await deps.github.getRepoFileText(repo, WORKFLOW_PATH, ref, token)) !== null;
		workflowSeen.set(key, { present, at: now() });
		return present;
	}

	/** The newest scored verdict on a commit, else the newest unscored one, else none. */
	async function verdictOf(repo: string, sha: string, token: string): Promise<Verdict | undefined> {
		const checks = await deps.github.listCheckRuns(repo, sha, token, MUSE_CHECK_NAME);
		let best: (Verdict & { id: number }) | undefined;
		for (const check of checks) {
			// The workflow's own job shares the name; only a verdict carries a "Muse review" title.
			if (check.name !== MUSE_CHECK_NAME || !check.title?.startsWith("Muse review")) continue;
			if (!check.appSlug || !VERDICT_APP_SLUGS.includes(check.appSlug)) continue;
			const match = /^Muse review ([0-5])\/5$/.exec(check.title);
			const next = {
				id: check.id,
				conclusion: check.conclusion,
				score: match ? Number(match[1]) : null,
			};
			const scored = next.score !== null;
			const bestScored = best !== undefined && best.score !== null;
			if (!best || (scored && !bestScored) || (scored === bestScored && next.id > best.id)) {
				best = next;
			}
		}
		return best && { conclusion: best.conclusion, score: best.score };
	}

	/**
	 * One non-convergence order per PR: the seat working it keeps pushing heads. An order the
	 * fix loop already opened for this head (`converge_stop`, `cycling`) is that escalation.
	 */
	function nonConvergeKey(prKey: string, head: string): string {
		const stateKey = `escalation:non_converge:${prKey}`;
		const chosen =
			deps.store.getWorkOrderState(stateKey) ??
			["converge_stop", "cycling"]
				.map((kind) => `${prKey}@${head}:${kind}`)
				.find((key) => deps.store.getWorkOrderEmission(key)?.orderRef) ??
			`${prKey}:non_converge`;
		deps.store.setWorkOrderState(stateKey, chosen);
		return chosen;
	}

	/** When the tick first saw this head ready for review; persisted so a restart keeps the clock. */
	function firstSeen(prKey: string, head: string): number {
		const key = `escalation:seen:${prKey}`;
		const [seenHead, since] = (deps.store.getWorkOrderState(key) ?? "").split(" ");
		if (seenHead === head) return Number(since);
		deps.store.setWorkOrderState(key, `${head} ${now()}`);
		return now();
	}

	async function checkPr(
		repo: { id: number; fullName: string },
		pr: GitHubPullRequest,
		token: string,
		baseline: number,
		summary: EscalationSummary,
	): Promise<void> {
		const prKey = `${repo.fullName}#${pr.number}`;
		let cached = commitsByPr.get(prKey);
		if (cached?.head !== pr.headSha) {
			cached = {
				head: pr.headSha,
				commits: await deps.github.listPullRequestCommits(repo.fullName, pr.number, token),
			};
			commitsByPr.set(prKey, cached);
		}
		const headCommit = cached.commits.find((commit) => commit.sha === pr.headSha);
		const committedAt = headCommit?.committedAt ?? 0;
		const openedAt = pr.createdAt ? Date.parse(pr.createdAt) : 0;
		if (Math.max(committedAt, openedAt) <= baseline) return;
		summary.checked += 1;
		const since = firstSeen(prKey, pr.headSha);
		const head = await verdictOf(repo.fullName, pr.headSha, token);
		if (head?.score === 5) return;
		const overdue = now() - since > SILENT_AFTER_MS;
		// A head still under review has no round to judge yet.
		if (!head && !overdue) return;

		let history = historyByPr.get(prKey);
		if (history?.head !== pr.headSha) {
			const verdicts = new Map<string, Verdict>();
			for (const commit of cached.commits.slice(-MAX_HISTORY_COMMITS)) {
				if (commit.sha === pr.headSha) continue;
				const verdict = await verdictOf(repo.fullName, commit.sha, token);
				if (verdict) verdicts.set(commit.sha, verdict);
			}
			history = { head: pr.headSha, verdicts };
			historyByPr.set(prKey, history);
		}
		const rounds: Round[] = [];
		for (const commit of cached.commits) {
			const verdict = commit.sha === pr.headSha ? head : history.verdicts.get(commit.sha);
			const botCommit =
				FIX_AUTHORS.includes(commit.authorName) && commit.message.startsWith(FIX_SUBJECT);
			if (!verdict && !botCommit && commit.sha !== pr.headSha) continue;
			rounds.push({
				head: commit.sha,
				check_conclusion: verdict?.conclusion ?? null,
				score: verdict?.score ?? null,
				bot_commit: botCommit,
			});
		}

		const reasons: { kind: EscalationKind; reason: string }[] = [];
		if (overdue && (head?.score ?? null) === null) {
			reasons.push({
				kind: "silent_round",
				reason: `No scored ${MUSE_CHECK_NAME} verdict on head ${pr.headSha.slice(0, 7)} after ${SILENT_AFTER_MS / 60_000} minutes${head ? " (the review failed)" : ""}.`,
			});
		}
		const botCommits = rounds.filter((round) => round.bot_commit).length;
		const subFive = rounds.filter((round) => round.score !== null && round.score < 5).length;
		if (!pr.labels.includes(NO_FIX_LABEL) && (botCommits >= 2 || subFive >= 2)) {
			reasons.push({
				kind: "non_converge",
				reason: `${botCommits} fix-loop commit(s) and ${subFive} verdict(s) below 5/5 without reaching 5/5.`,
			});
		}
		if (reasons.length === 0) return;

		const escalations: {
			kind: EscalationKind;
			reason: string;
			order: string;
			orderRef?: string;
		}[] = [];
		for (const { kind, reason } of reasons) {
			const order: WorkOrder = {
				engine: "wonder",
				repo: repo.fullName,
				ref: { kind: "pull_request", number: pr.number },
				head_sha: pr.headSha,
				task: [
					`Review escalation (${kind}) for ${repo.fullName} PR #${pr.number}: ${reason}`,
					"Work the PR from its current head; the review gate re-reviews every push, and the PR merges only on a genuine 5/5 with green CI.",
				].join("\n"),
				trigger: { kind, evidence: { reason, requires: [...ESCALATION_REQUIRES], rounds } },
				requester: "system",
			};
			const emission = await deps.orders.escalate({
				order,
				dedupeKey:
					kind === "non_converge"
						? nonConvergeKey(prKey, pr.headSha)
						: `${prKey}@${pr.headSha}:${kind}`,
				repoId: repo.id,
			});
			escalations.push({
				kind,
				reason,
				order: emission?.orderRef
					? `${emission.transport} \`${emission.orderRef}\``
					: "not opened yet (retried automatically)",
				...(emission?.orderRef ? { orderRef: emission.orderRef } : {}),
			});
		}

		// W4 (ULTRATHINK-62): the escalation also advances the PR's own
		// node to held, with the deduped work order as its hand-off
		// evidence. A node the driver is already acting on (gated, held,
		// landed) is never double-escalated; the advancement fails open.
		for (const escalation of escalations) {
			// PR #709 F-2: the hold's evidence is the work order that hands
			// the PR off, so a node is advanced only once its order
			// exists. An emission that failed ("not opened yet") retries
			// next tick; advancing now would strand the node at
			// already-held with the real reference never written.
			if (!escalation.orderRef) {
				log(
					`ultrathink-review escalation: ${prKey}: watchdog advance deferred, work order not opened yet`,
				);
				continue;
			}
			const outcome = advanceNodeForWatchdog(deps.store, {
				repo: repo.fullName,
				pr: pr.number,
				headSha: pr.headSha,
				kind: escalation.kind,
				detail: escalation.reason,
				...(escalation.orderRef ? { orderRef: escalation.orderRef } : {}),
				at: new Date(now()),
			});
			if (outcome === "held") summary.held += 1;
			else if (outcome === "failed" || outcome === "record-rejected") {
				log(`ultrathink-review escalation: ${prKey}: watchdog advance ${outcome}`);
			}
		}

		// One receipt per PR, rewritten only when what it escalates changes.
		const receiptKey = `escalation:receipt:${prKey}`;
		const signature = `${pr.headSha} ${escalations.map((e) => `${e.kind}=${e.order}`).join(" ")}`;
		if (deps.store.getWorkOrderState(receiptKey) === signature) return;
		const botToken = await deps.orders.botToken(repo, "escalationReceipt");
		if (!botToken) return;
		const body = receiptBody(escalations, rounds);
		const existing = (await deps.github.listIssueComments(repo.fullName, pr.number, botToken)).find(
			(comment) =>
				comment.authorLogin === MUSE_BOT_LOGIN && comment.body.includes(ESCALATION_MARKER),
		);
		if (existing) {
			await deps.github.updateIssueComment(repo.fullName, existing.id, body, botToken);
		} else {
			await deps.github.createIssueComment(repo.fullName, pr.number, body, botToken);
		}
		deps.store.setWorkOrderState(receiptKey, signature);
		summary.escalated += 1;
		log(
			`ultrathink-review escalation: ${prKey}@${pr.headSha} ${escalations.map((e) => e.kind).join(",")}`,
		);
	}

	return {
		async runOnce(): Promise<EscalationSummary> {
			const summary: EscalationSummary = { checked: 0, escalated: 0, held: 0 };
			const stored = deps.store.getWorkOrderState(BASELINE_KEY);
			const baseline = stored === null ? now() : Number(stored);
			if (stored === null) deps.store.setWorkOrderState(BASELINE_KEY, String(baseline));
			for (const repo of await reposWithOpenWork()) {
				try {
					const { token } = await deps.broker.mint({
						installationId: repo.installationId,
						repositoryId: repo.id,
						role: "ingestion",
					});
					for (const pr of await deps.github.listOpenPullRequests(repo.fullName, token)) {
						// A fork's run holds no credentials and its branch is never queued.
						if (pr.draft || pr.fork || pr.state !== "open") continue;
						try {
							if (!(await runsMuseReview(repo.fullName, pr.baseRef, token))) continue;
							// Without the Bot on the repo there is no review to miss.
							if (!(await deps.orders.botToken(repo, "escalationReceipt"))) continue;
							await checkPr(repo, pr, token, baseline, summary);
						} catch (error) {
							log(
								`ultrathink-review escalation: ${repo.fullName}#${pr.number}: ${error instanceof Error ? error.message : "unknown error"}`,
							);
						}
					}
				} catch (error) {
					log(
						`ultrathink-review escalation: ${repo.fullName}: ${error instanceof Error ? error.message : "unknown error"}`,
					);
				}
			}
			return summary;
		},
	};
}

function receiptBody(
	escalations: readonly { kind: EscalationKind; reason: string; order: string }[],
	rounds: readonly Round[],
): string {
	return [
		ESCALATION_MARKER,
		"### Muse review escalation",
		"",
		...escalations.map((e) => `- **${e.kind}**: ${e.reason} Work order: ${e.order}.`),
		"",
		"| Head | Fix-loop commit | Verdict check | Score |",
		"| --- | --- | --- | --- |",
		...rounds.map(
			(round) =>
				`| \`${round.head.slice(0, 7)}\` | ${round.bot_commit ? "yes" : "no"} | ${round.check_conclusion ?? "none"} | ${round.score === null ? "no score" : `${round.score}/5`} |`,
		),
		"",
		"Escalation is additive: the review gate is unchanged and nothing was merged.",
	].join("\n");
}
