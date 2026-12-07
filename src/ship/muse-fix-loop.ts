// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse fix loop for ship's review step (reviewer "muse" only). After each non-5/5
 * review the Omp-backed fixer (`muse exec` with writes on) applies the findings, the
 * fixes are committed, and the new head is re-reviewed. The loop is bounded by a
 * round-count cap (`MUSE_FIX_LOOP_MAX_ROUNDS`, overridable per call via
 * `MuseFixLoopInput.maxRounds`) and by convergence: it iterates while rounds are
 * productive (the fixer pushes a fix commit and the score changes) and stops when
 * a round produces neither - the fixer commits nothing, a fix returns to an
 * already-reviewed head (the loop is cycling), or a re-review reports the same
 * score as the previous round. The platform job window (the workflow's
 * 360-minute timeout) remains as the outer bound.
 * Every round records one ShipAttempt for the audit trail. Commits are authored
 * as github-actions[bot] unless the caller passes another identity.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

/** Bound on each fixer child process (muse exec, git), as for the review call. */
const MUSE_FIX_TIMEOUT_MS = 600_000;

/** Bound on review rounds (including the initial review): the loop stops with needs-fixes once reached. */
export const MUSE_FIX_LOOP_MAX_ROUNDS = 10;

/** Cap on model steps per fix call: read the findings' files and apply the edits. */
const MUSE_FIX_MAX_MODEL_STEPS = 20;

/** Commit identity in CI; the caller may configure another author. */
export const MUSE_FIX_BOT_AUTHOR = {
	name: "github-actions[bot]",
	email: "github-actions[bot]@users.noreply.github.com",
} as const;

/** Who a fix commit is authored as. */
export interface MuseFixAuthor {
	name: string;
	email: string;
}

export type MuseFixResult =
	| { ok: true; headSha: string; committed: boolean }
	| { ok: false; error: string };

/** Applies findings and commits; the loop's default is the headless `muse exec` fixer. */
type MuseFix = (
	findings: ReviewComment[],
	headSha: string,
	round: number,
) => Promise<MuseFixResult>;

/** One line of a failure message, secrets redacted, at most 200 chars. */
function shortError(text: string): string {
	const line = redactSecrets(text).replace(/\s+/g, " ").trim();
	return line.slice(0, 200) || "unknown error";
}

/**
 * The fixer instruction for one round: the findings it must apply. The caller commits;
 * the child must not (no shell), must not push, and must keep the diff minimal.
 */
export function museFixPrompt(findings: ReviewComment[], headSha: string, round: number): string {
	const lines = findings.map((finding) => `- ${finding.body.split("\n")[0]}`.replace(/ +/g, " "));
	return [
		"You are fixing review findings in this repository checkout. The review scored below 5/5.",
		`Round ${round}: apply every finding below to the files it names, with the smallest edit that resolves it, then stop.`,
		"Do not commit, push, amend, or open pull requests; the caller commits. Do not use the network.",
		`Reviewed commit: ${headSha}.`,
		"Findings:",
		...lines,
		"Reply with one line per file you changed.",
	].join("\n");
}

/**
 * Applies the findings with the Omp-backed fixer and commits them. Exit non-zero, or a
 * git failure, is `{ ok: false }`; no workspace change is `{ ok: true, committed: false }`
 * and the loop stops (there is nothing to re-review).
 */
export async function fixMuseFindings(input: {
	run?: Run;
	cwd: string;
	findings: ReviewComment[];
	/** Head the findings were reviewed on; the base of the fix commit. */
	headSha: string;
	/** 1-based round, named in the fix commit. */
	round: number;
	author?: MuseFixAuthor;
	/** Bound on each child process (muse exec, git). */
	timeoutMs?: number;
	now?: () => number;
}): Promise<MuseFixResult> {
	const run = input.run ?? defaultRun;
	const timeoutMs = input.timeoutMs ?? MUSE_FIX_TIMEOUT_MS;
	const failed = (error: string): MuseFixResult => ({ ok: false, error: shortError(error) });
	// Isolated child: ULTRATHINK_CHILD marks it so hooks do not recurse. Writes stay on
	// (the fixer edits files) while shell, web tools and interactive input stay off; the
	// approval mode is never, so a headless run cannot hang on a prompt. `muse exec`
	// reads the prompt from a file, hence the temp dir.
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-muse-fix-"));
	const promptFile = join(dir, "prompt.txt");
	try {
		writeFileSync(promptFile, museFixPrompt(input.findings, input.headSha, input.round), {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		return failed(
			`muse fix prompt file failed (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	let reply: { exitCode: number; stdout: string; stderr: string };
	try {
		reply = run(
			[
				"env",
				"ULTRATHINK_CHILD=1",
				"muse",
				"exec",
				"--json",
				"--disable-shell",
				"--disable-web-tools",
				"--disable-request-user-input",
				"--approval-mode",
				"never",
				"--max-model-steps",
				String(MUSE_FIX_MAX_MODEL_STEPS),
				"--model",
				MUSE_REVIEW_MODEL,
				"--reasoning-effort",
				DEFAULT_MUSE_CONFIG.reasoningEffort,
				"--prompt-file",
				promptFile,
			],
			{ cwd: input.cwd, timeoutMs },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (reply.exitCode !== 0) {
		return failed(`muse fix failed (exit ${reply.exitCode}): ${reply.stderr}`);
	}
	const status = run(["git", "status", "--porcelain"], { cwd: input.cwd, timeoutMs });
	if (status.exitCode !== 0) return failed(`git status failed: ${status.stderr}`);
	if (!status.stdout.trim()) return { ok: true, headSha: input.headSha, committed: false };
	const author: MuseFixAuthor = input.author ?? MUSE_FIX_BOT_AUTHOR;
	const add = run(["git", "add", "-A"], { cwd: input.cwd, timeoutMs });
	if (add.exitCode !== 0) return failed(`git add failed: ${add.stderr}`);
	const commit = run(
		[
			"git",
			"-c",
			`user.name=${author.name}`,
			"-c",
			`user.email=${author.email}`,
			"commit",
			"-m",
			`ship: address muse review findings (round ${input.round})`,
		],
		{ cwd: input.cwd, timeoutMs },
	);
	if (commit.exitCode !== 0) return failed(`git commit failed: ${commit.stderr}`);
	const head = run(["git", "rev-parse", "HEAD"], { cwd: input.cwd, timeoutMs });
	if (head.exitCode !== 0 || !head.stdout.trim()) {
		return failed(`git rev-parse HEAD failed: ${head.stderr}`);
	}
	return { ok: true, headSha: head.stdout.trim(), committed: true };
}

export interface MuseFixLoopInput {
	run?: Run;
	cwd: string;
	/** First review, already run by the review step: round 1, never re-run. */
	initial: ReviewResult;
	/** Head `initial` reviewed. */
	headSha: string;
	/** Commit identity; defaults to the CI bot. */
	author?: MuseFixAuthor;
	/** Bound on each child process (muse exec, git). */
	timeoutMs?: number;
	now?: () => number;
	/** Max review rounds (including `initial`); defaults to `MUSE_FIX_LOOP_MAX_ROUNDS`. */
	maxRounds?: number;
	/** Reviews one head (round 2+): the same reviewer the first round used. */
	review: (headSha: string) => Promise<ReviewResult>;
	/** Applies findings and commits; defaults to the headless `muse exec` fixer. */
	fix?: MuseFix;
	/** The merge gate's review side: true when the review passes. */
	passes: (result: ReviewResult) => boolean;
	/** One-line audit detail per round; defaults to the review's error. */
	detail?: (result: ReviewResult) => string | undefined;
}

export interface MuseFixLoopOutcome {
	/** Every review round in order, starting with `initial`. */
	rounds: ReviewResult[];
	/** One audit attempt per round, aligned with `rounds`. */
	attempts: ShipAttempt[];
	/** Head the last round reviewed. */
	headSha: string;
	/** "passed": a round passed; "blocked": the review itself blocked; "needs-fixes": the loop converged without passing. */
	status: "passed" | "blocked" | "needs-fixes";
	/** Why a non-passing loop stopped. */
	reason?: string;
}

/**
 * Runs the review->fix->review loop to its end: the first passing round stops it; a
 * fixer that fails, commits nothing, or returns to an already-reviewed head stops it
 * with needs-fixes (convergence - nothing left to iterate on), as does a re-review
 * whose score is unchanged from the previous round or reaching `maxRounds`.
 * Failed or timed-out reviews carry no findings, so the fixer never runs on them.
 * Every round records one ShipAttempt for the audit trail.
 */
export async function runMuseFixLoop(input: MuseFixLoopInput): Promise<MuseFixLoopOutcome> {
	const run = input.run ?? defaultRun;
	const now = input.now ?? Date.now;
	const maxRounds = input.maxRounds ?? MUSE_FIX_LOOP_MAX_ROUNDS;
	const fix: MuseFix =
		input.fix ??
		((findings, headSha, round) =>
			fixMuseFindings({
				run,
				cwd: input.cwd,
				findings,
				headSha,
				round,
				...(input.author !== undefined ? { author: input.author } : {}),
				timeoutMs: input.timeoutMs ?? MUSE_FIX_TIMEOUT_MS,
			}));
	const rounds: ReviewResult[] = [];
	const attempts: ShipAttempt[] = [];
	let head = input.headSha;
	const record = (result: ReviewResult): void => {
		rounds.push(result);
		const detail = input.detail === undefined ? result.error : input.detail(result);
		attempts.push({
			at: now(),
			step: "review",
			headSha: head,
			outcome:
				result.status === "failed" || result.status === "timeout"
					? result.status
					: input.passes(result)
						? "passed"
						: "needs-fixes",
			score: result.score,
			...(detail === undefined ? {} : { detail }),
		});
	};
	record(input.initial);
	const seenHeads = new Set<string>([head]);
	let current = input.initial;
	for (;;) {
		if (current.status === "completed" && input.passes(current)) {
			return { rounds, attempts, headSha: head, status: "passed" };
		}
		if (current.status === "blocked") {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "blocked",
				reason: current.error ?? "review blocked",
			};
		}
		if (current.status !== "completed") {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: current.error ?? `review ${current.status}`,
			};
		}
		if (current.comments.length === 0) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: "review did not list a finding to fix",
			};
		}
		if (rounds.length >= maxRounds) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `max rounds reached (${rounds.length}/${maxRounds})`,
			};
		}
		const fixed = await fix(current.comments, head, rounds.length);
		if (!fixed.ok) {
			return { rounds, attempts, headSha: head, status: "needs-fixes", reason: fixed.error };
		}
		if (!fixed.committed || fixed.headSha === head) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `fixer committed no changes for round ${rounds.length}`,
			};
		}
		if (seenHeads.has(fixed.headSha)) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `fixer returned to already-reviewed head ${fixed.headSha}: the loop is cycling without converging`,
			};
		}
		seenHeads.add(fixed.headSha);
		head = fixed.headSha;
		const previous = current;
		current = await input.review(head);
		record(current);
		if (
			current.status === "completed" &&
			previous.status === "completed" &&
			current.score === previous.score
		) {
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `score unchanged at ${current.score ?? "no score"}/5 after round ${rounds.length}: the loop is not converging`,
			};
		}
	}
}
