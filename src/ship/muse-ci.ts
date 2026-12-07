// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CI driver for the Muse Code Review gate (ADR-0020). One run reviews a PR with
 * the Muse reviewer, runs the convergence-bounded fix loop (no round cap;
 * owner directive 2026-12-08 - do not reintroduce a cap) when the review does not pass
 * (fixes pushed to the PR head branch, authored as github-actions[bot]),
 * publishes the terminal verdict as the `Ultrathink Muse Review` check run,
 * and hands a passing PR to GitHub auto-merge. The merge itself is GitHub's:
 * from inside a workflow run the PR's own check is still in progress, so the
 * unchanged mergeGate can only be satisfied once the run completes — arming
 * auto-merge is the fail-safe form (a check that later fails simply never
 * merges). Fail closed throughout (REQ-MR-04/05): an auth or review failure,
 * or a check run that cannot be posted, blocks everything. Entry points: the
 * reference workflow (.github/workflows/muse-review.yml) and the GitHub App
 * host, both via `bun src/ship/muse-ci.ts` with REPO / PR_NUMBER / HEAD_REF
 * in the env.
 */
import { adoptAuthorMuseToken } from "../github-app/oauth-store.ts";
import { createGithub, type Github } from "./github.ts";
import { mergeGate, reviewPasses } from "./merge.ts";
import { postMuseCheck } from "./muse-check.ts";
import { fixMuseFindings, runMuseFixLoop, type MuseFixLoopOutcome } from "./muse-fix-loop.ts";
import { MUSE_REVIEW_TIMEOUT_MS, reviewWithMuse } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import { DEFAULT_SHIP_CONFIG, type ReviewResult, type Run, type ShipConfig } from "./types.ts";

export interface MuseCiInput {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	/** PR head branch; fix commits are pushed here. Required for the fix loop. */
	headRef?: string;
	config?: ShipConfig;
	timeoutMs?: number;
	now?: () => number;
	/** Test seams; the defaults are the real modules. */
	github?: Github;
	review?: (headSha: string) => Promise<ReviewResult>;
	postCheck?: typeof postMuseCheck;
	/** Arms GitHub auto-merge for the PR; the default shells out to `gh pr merge --auto`. */
	armAutoMerge?: (input: {
		prNumber: number;
		method: ShipConfig["mergeMethod"];
	}) => { ok: true; merged: boolean } | { ok: false; error: string };
}

export type MuseCiOutcome =
	| { status: "merged"; headSha: string; rounds: ReviewResult[] }
	| { status: "armed"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "blocked"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "failed"; headSha: string; rounds: ReviewResult[]; reason: string };

/** One line of a failure message, at most 200 chars (postMuseCheck already redacts its own). */
function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/** Default auto-merge arming: `gh pr merge --auto`, then confirm the request is armed (or already merged). */
function armAutoMergeWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
	method: ShipConfig["mergeMethod"];
}): { ok: true; merged: boolean } | { ok: false; error: string } {
	const arm = input.run(
		["gh", "pr", "merge", String(input.prNumber), "--auto", `--${input.method}`],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (arm.exitCode !== 0) {
		return { ok: false, error: short(`gh pr merge --auto failed: ${arm.stderr || arm.stdout}`) };
	}
	const view = input.run(
		["gh", "pr", "view", String(input.prNumber), "--json", "state,autoMergeRequest"],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (view.exitCode !== 0) {
		return { ok: false, error: short(`gh pr view failed: ${view.stderr || view.stdout}`) };
	}
	try {
		const parsed = JSON.parse(view.stdout) as { state?: string; autoMergeRequest?: unknown };
		if (parsed.state === "MERGED") return { ok: true, merged: true };
		if (parsed.autoMergeRequest) return { ok: true, merged: false };
		return { ok: false, error: "auto-merge was not armed on the PR" };
	} catch {
		return { ok: false, error: "gh pr view returned unparseable output" };
	}
}

/**
 * Reviews the PR and drives it to a terminal outcome. The verdict check run is
 * posted before any merge step; when posting fails the outcome is `failed`
 * and nothing is armed (REQ-MR-05).
 */
export async function runMuseCiReview(input: MuseCiInput): Promise<MuseCiOutcome> {
	const run = input.run ?? defaultRun;
	const config = input.config ?? DEFAULT_SHIP_CONFIG;
	const timeoutMs = input.timeoutMs ?? MUSE_REVIEW_TIMEOUT_MS;
	const now = input.now ?? Date.now;
	const github = input.github ?? createGithub({ cwd: input.cwd, run });
	const postCheck = input.postCheck ?? postMuseCheck;
	const arm =
		input.armAutoMerge ??
		(({ prNumber, method }: { prNumber: number; method: ShipConfig["mergeMethod"] }) =>
			armAutoMergeWithGh({ run, cwd: input.cwd, timeoutMs, prNumber, method }));
	const review =
		input.review ??
		((headSha: string) =>
			reviewWithMuse({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				headSha,
				timeoutMs,
				now,
			}));

	const status = github.prStatus(input.prNumber);
	if (!status) {
		return {
			status: "failed",
			headSha: "",
			rounds: [],
			reason: `could not read PR #${input.prNumber} status`,
		};
	}
	let head = status.headSha;
	const rounds: ReviewResult[] = [];
	const initial = await review(head);
	rounds.push(initial);

	// Terminal publication + merge hand-off for the loop's (or the single
	// review's) final round. Defined once so every path publishes exactly once.
	const finish = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const finalHead = latest.headSha ?? head;
		const posted = postCheck({
			run,
			cwd: input.cwd,
			repo: input.repo,
			headSha: finalHead,
			review: latest,
		});
		if (!posted.ok) {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `verdict check run could not be posted: ${posted.error}`,
			};
		}
		if (latest.status !== "completed") {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: latest.error ?? `review ${latest.status}`,
			};
		}
		const fresh = github.prStatus(input.prNumber);
		if (!fresh) {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `could not re-read PR #${input.prNumber} status before merge`,
			};
		}
		const gate = mergeGate({ config, status: fresh, latest });
		if (gate.ok) {
			const armed = arm({ prNumber: input.prNumber, method: config.mergeMethod });
			if (!armed.ok) return { status: "failed", headSha: finalHead, rounds, reason: armed.error };
			if (armed.merged) return { status: "merged", headSha: finalHead, rounds };
			return {
				status: "armed",
				headSha: finalHead,
				rounds,
				reason: "gate passed; GitHub auto-merge armed",
			};
		}
		// The one gate failure auto-merge exists for: the review side passed but
		// checks (this run's own included) have not concluded. GitHub holds the
		// merge until they pass and never merges on a failure.
		const reviewSidePassed =
			reviewPasses(config, latest) &&
			(latest.headSha ?? finalHead) === fresh.headSha &&
			fresh.state === "OPEN" &&
			fresh.mergeable !== "CONFLICTING" &&
			fresh.checks !== "failing";
		if (gate.reason === "CI checks pending" && reviewSidePassed) {
			const armed = arm({ prNumber: input.prNumber, method: config.mergeMethod });
			if (!armed.ok) return { status: "failed", headSha: finalHead, rounds, reason: armed.error };
			if (armed.merged) return { status: "merged", headSha: finalHead, rounds };
			return {
				status: "armed",
				headSha: finalHead,
				rounds,
				reason: "review passed; GitHub auto-merge armed while checks conclude",
			};
		}
		return { status: "blocked", headSha: finalHead, rounds, reason: gate.reason };
	};

	if (initial.status === "completed" && reviewPasses(config, initial)) return finish(initial);
	if (initial.status !== "completed" || initial.comments.length === 0) return finish(initial);
	if (!input.headRef) {
		return {
			status: "failed",
			headSha: head,
			rounds,
			reason: "no head branch given: the fix loop cannot push fixes",
		};
	}
	const headRef = input.headRef;
	const loop: MuseFixLoopOutcome = await runMuseFixLoop({
		run,
		cwd: input.cwd,
		initial,
		headSha: head,
		now,
		review: async (headSha) => {
			const result = await review(headSha);
			rounds.push(result);
			return result;
		},
		fix: async (findings, headSha, round) => {
			const fixed = await fixMuseFindings({
				run,
				cwd: input.cwd,
				findings,
				headSha,
				round,
				timeoutMs,
			});
			if (!fixed.ok || !fixed.committed) return fixed;
			const push = run(["git", "push", "origin", `HEAD:${headRef}`], {
				cwd: input.cwd,
				timeoutMs,
			});
			if (push.exitCode !== 0) {
				return {
					ok: false,
					error: short(`git push of fix round ${round} failed: ${push.stderr || push.stdout}`),
				};
			}
			head = fixed.headSha;
			return fixed;
		},
		passes: (result) => reviewPasses(config, result),
		detail: (result) => result.error,
	});
	if (loop.status !== "passed") {
		// Never a silent stop: the convergence exit is stated plainly on the PR,
		// alongside the verdict check finish() is about to post.
		const lastRound = loop.rounds.at(-1) ?? initial;
		const lastScore =
			lastRound.score === null || lastRound.score === undefined
				? "no score"
				: `${lastRound.score}/5`;
		const body = [
			`## Ultrathink Muse Review: ${lastScore} after ${loop.rounds.length} round(s) - fix loop stopped`,
			"",
			`The fix loop is convergence-bounded (no round cap): it iterates while a round pushes a fix commit or changes the score, and stops when a round produces neither. It stopped here: ${loop.reason ?? "the fixer had nothing further to apply"}.`,
			"",
			"The verdict check on the final head carries the findings. Nothing was merged or armed.",
		].join("\n");
		const commented = run(
			["gh", "pr", "comment", String(input.prNumber), "--repo", input.repo, "--body", body],
			{ cwd: input.cwd, timeoutMs },
		);
		if (commented.exitCode !== 0) {
			console.error(
				`muse-ci: could not post the loop summary comment: ${commented.stderr || commented.stdout}`,
			);
		}
	}
	return finish(loop.rounds.at(-1) ?? initial);
}

/** Env-driven entry: REPO, PR_NUMBER, HEAD_REF (the head SHA is re-read live). Exit 0 on merge/armed. */
export async function main(env: Record<string, string | undefined>): Promise<number> {
	const repo = env.REPO ?? "";
	const prNumber = Number(env.PR_NUMBER ?? "");
	const headRef = env.HEAD_REF ?? "";
	if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
		console.error("muse-ci: REPO and a positive PR_NUMBER are required");
		return 2;
	}
	// Decoupled auth (W1c): with no shared secret in the env, adopt the PR
	// author's own enrolled Muse token from the host store. Fail closed when
	// neither exists — a review never runs unauthenticated or on a guess.
	const source = adoptAuthorMuseToken({ env, login: env.PR_AUTHOR_LOGIN });
	if (!env.MUSE_OAUTH_TOKEN) {
		console.error(
			"muse-ci: no Muse OAuth token available (no MUSE_OAUTH_TOKEN secret and the PR author is not enrolled); refusing to review",
		);
		return 2;
	}
	console.log(`muse-ci: Muse token source: ${source ?? "shared"}`);
	const outcome = await runMuseCiReview({
		cwd: process.cwd(),
		repo,
		prNumber,
		...(headRef ? { headRef } : {}),
	});
	for (const [index, round] of outcome.rounds.entries()) {
		const roundScore =
			round.score === null || round.score === undefined ? "no score" : `${round.score}/5`;
		console.log(`muse-ci: round ${index + 1}: ${roundScore} (${round.status})`);
	}
	const last = outcome.rounds.at(-1);
	const score = last?.score === null || last?.score === undefined ? "no score" : `${last.score}/5`;
	if (outcome.status === "merged" || outcome.status === "armed") {
		console.log(
			`Ultrathink Muse Review: ${score}; PR #${prNumber} ${outcome.status} at ${outcome.headSha}`,
		);
		return 0;
	}
	console.error(`Ultrathink Muse Review: ${score}; ${outcome.status}: ${outcome.reason}`);
	return 1;
}

if (import.meta.main) {
	process.exit(await main(process.env));
}
