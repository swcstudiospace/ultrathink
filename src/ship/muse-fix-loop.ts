// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Muse fix loop for ship's review step (reviewer "muse" only). After each non-5/5
 * review the Omp-backed fixer (`muse exec` with writes on) applies the findings, the
 * fixes are committed, and the new head is re-reviewed. The loop is convergence-
 * bounded (it iterates while rounds are productive - the fixer pushes a fix commit,
 * or the score changes - and stops when a round produces neither: the fixer commits
 * nothing, or a fix returns to an already-reviewed head, the loop is cycling) AND
 * hard-capped at FIX_LOOP_MAX_ROUNDS rounds (owner directive, 2026-12-28,
 * superseding the no-cap directive of 2026-12-08 after uncapped runs hit the
 * usage limit). The cap mirrors the manual fix lane's round bound: the same env
 * (ULTRATHINK_REVIEW_MAX_ROUNDS) and the same default (5, SERVER_BUDGET_DEFAULTS
 * in services/review-app/repo-config.ts); the manual lane counts its rounds
 * cumulatively per PR from branch history, and so does this cap: the
 * CI driver seeds priorRounds from the review ledger's cumulative
 * round, so a re-invoked run resumes the count instead of resetting
 * it (F-1 on PR #628).
 * At the cap the loop stops as a terminal handoff (status needs-fixes,
 * capped: true, the cap named in the reason) - never a silent stop, and a
 * round that passes is never refused by the cap. Tier escalation
 * (ULTRATHINK-54) triggers at N=2 unresolved rounds, well before the cap;
 * the cap is the hard ceiling behind it. The remaining outer bound is the
 * platform job window (the workflow's 360-minute timeout).
 * Every round records one ShipAttempt for the audit trail. Commits are authored
 * as github-actions[bot] unless the caller passes another identity.
 *
 * Nothing here loops: review-run.machine.ts moves the run from step to step,
 * fix-loop-rules.ts holds the rules, and review-continuum.machine.ts records
 * the PR's rounds and decides a pass and the cap.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { QWEN_REVIEW_MODEL } from "../review/qwen.ts";
import { normaliseFindingPath } from "./findings.ts";
import type { AbsoluteCheckVerdict } from "./absolute-check.ts";
import {
	type FixLoopState,
	isQuietRound,
	judgeFix,
	judgeReview,
	latestRound,
	openFixLoop,
	type ReviewedRound,
	withRound,
} from "./fix-loop-rules.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import {
	createReviewContinuum,
	type ReviewContinuumEvent,
	sendReviewEvent,
} from "./review-continuum.machine.ts";
import { runReviewRun } from "./review-run.machine.ts";
import { resolveFixLoopMaxRoundsInput } from "./round-cap.ts";
import { defaultRun } from "./run.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

export {
	FIX_LOOP_MAX_ROUNDS_DEFAULT,
	FIX_LOOP_MAX_ROUNDS_ENV,
	resolveFixLoopMaxRounds,
	resolveFixLoopMaxRoundsInput,
} from "./round-cap.ts";

/** Bound on each fixer child process (muse exec, git), as for the review call. */
const MUSE_FIX_TIMEOUT_MS = 600_000;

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

/** Which fixer transport applied (or attempted) the round's fixes. */
type MuseFixer = "muse" | "omp" | "qwen";

export type MuseFixResult =
	| {
			ok: true;
			headSha: string;
			committed: boolean;
			fixer?: MuseFixer;
			/**
			 * Paths the fixer changed outside the round's findings that the
			 * verified-code freeze reverted before commit (fix-loop-overtake
			 * DESIGN §2.2); present only when non-empty.
			 */
			revertedPaths?: string[];
	  }
	| { ok: false; error: string };

/** Directory the review driver writes its own artifacts to; never part of a fix round's edit surface. */
const REVIEW_ARTIFACT_DIR = ".muse-review-artifacts";

/**
 * True when a path names a driver-generated review artifact (fix-loop-
 * overtake DESIGN §2.3, FM-3): such paths are excluded from the fixer's
 * edit surface, the reviewer's finding surface, and scoring. The check is
 * anchored at the repo root - the driver writes its artifacts only to the
 * root `.muse-review-artifacts/` - after lexical normalisation (`.`/`..`
 * resolved, `./` and backslashes collapsed by normaliseFindingPath), so
 * traversal and prefix variants of the real artifact tree are caught
 * while a nested same-named directory holding real code is not
 * suppressed (PR #546 findings F-1/F-21).
 */
export function isReviewArtifactPath(path: string | undefined): boolean {
	if (!path) return false;
	const normalised = normaliseFindingPath(path);
	return normalised === REVIEW_ARTIFACT_DIR || normalised.startsWith(`${REVIEW_ARTIFACT_DIR}/`);
}

/**
 * Canonical form of a repo-relative path as git emits it: empty and `.`
 * segments collapsed, nothing else touched (no trim, no backslash or
 * `..` handling - git paths never carry those). Applied to porcelain
 * paths so the freeze compares both sides in the same form (PR #546
 * finding F-10).
 */
function canonicalRepoPath(path: string): string {
	return path
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".")
		.join("/");
}

/**
 * A porcelain path is safe to restore/clean only as a plain repo-relative
 * target: never empty, `.`/`..`, absolute, or containing a `..` segment
 * (PR #546 finding F-12). An unsafe path is left untouched; the freeze's
 * re-read then fails the round closed.
 */
function isSafeRevertTarget(path: string): boolean {
	if (!path || path === "." || path === "..") return false;
	if (path.startsWith("/") || path.startsWith("../") || path.endsWith("/..")) return false;
	return !path.split("/").includes("..");
}

/**
 * Repo-relative paths from `git status --porcelain=v1 -z` output. The -z
 * form is verbatim: NUL-separated, unquoted, unescaped, so a path with
 * spaces or a literal ` -> ` in its name survives intact (porcelain v1
 * text parsing desynchronised the freeze from the files git actually
 * stages - PR #546 findings F-2/F-8/F-9). Rename/copy entries carry the
 * destination first and the source as the following field; BOTH are
 * reported, because renaming a verified file into an allowed path is an
 * edit of the verified file (F-7).
 */
function porcelainZPaths(stdout: string): string[] {
	const paths: string[] = [];
	const fields = stdout.split("\0");
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		if (!field || field.length < 4) continue;
		const path = field.slice(3);
		if (path) paths.push(canonicalRepoPath(path));
		const status = field.slice(0, 2);
		if ((status.includes("R") || status.includes("C")) && i + 1 < fields.length) {
			const source = fields[i + 1];
			if (source) paths.push(canonicalRepoPath(source));
			i++;
		}
	}
	return paths;
}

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
	// Findings carry their ledger ids (Greptile-Parity Phase 2): the fixer is
	// handed the ids it must address, so the round binds to records, not to
	// comment text. A finding without an id (a provider outside the ledger
	// path) renders as before.
	const lines = findings.map((finding) =>
		`- ${finding.findingId ? `[${finding.findingId}] ` : ""}${finding.body.split("\n")[0]}`.replace(
			/ +/g,
			" ",
		),
	);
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
 * and the loop stops (there is nothing to re-review). Batching invariant
 * (fix-loop-overtake DESIGN §2.1): the transport chain produces exactly ONE
 * commit per round - a fallback transport's edits fold into the same pending
 * commit, never a second one - and this function never pushes; the driver's
 * guarded fix callback is the only push site.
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
	/** CI uplift prefix (trusted, our own text) prepended to the fix prompt; absent = unchanged. */
	promptPrefix?: string;
	/**
	 * Editable set for a round whose findings are ALL unlocated: the files
	 * the caller already holds in scope for this change (the CI driver
	 * passes the PR's changed files). When provided (even empty), the
	 * verified-code freeze fences the round to it - an unlocated round
	 * with an empty fence fails closed. When omitted (the local ship CLI,
	 * whose review format is body-only), the round stays prompt-governed.
	 */
	fallbackEditablePaths?: readonly string[];
}): Promise<MuseFixResult> {
	const run = input.run ?? defaultRun;
	const timeoutMs = input.timeoutMs ?? MUSE_FIX_TIMEOUT_MS;
	const failed = (error: string): MuseFixResult => ({ ok: false, error: shortError(error) });
	// Fixer chain (hierarchy): the pinned muse fixer first; on ANY spawn
	// failure (throw or non-zero exit) the same fix prompt retries through
	// omp (`--approval-mode yolo`), then qwen (`--approval-mode auto-edit`),
	// both with writes allowed so the fallback can actually edit files.
	// ULTRATHINK_CHILD=1 marks every fixer child so hooks do not recurse.
	// Git handling below is unchanged whichever fixer applied the edits.
	const prompt = `${input.promptPrefix ? `${input.promptPrefix}\n\n` : ""}${museFixPrompt(input.findings, input.headSha, input.round)}`;
	// What is ignored before the fixer runs, checked against what it leaves visible.
	const ignored = run(
		[
			"git",
			"ls-files",
			"-z",
			"--full-name",
			"--others",
			"--ignored",
			"--exclude-standard",
			"--directory",
			"--",
			":/",
		],
		{ cwd: input.cwd, timeoutMs },
	);
	if (ignored.exitCode !== 0) return failed(`git ls-files failed: ${ignored.stderr}`);
	const ignoredBefore = ignored.stdout.split("\0").filter(Boolean);
	const dir = mkdtempSync(join(tmpdir(), "ultrathink-muse-fix-"));
	const promptFile = join(dir, "prompt.txt");
	try {
		writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 0o600 });
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		return failed(
			`muse fix prompt file failed (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	const attempts: { fixer: MuseFixer; argv: string[] }[] = [
		{
			fixer: "muse",
			argv: [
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
		},
		{
			fixer: "omp",
			argv: ["env", "ULTRATHINK_CHILD=1", "omp", "-p", prompt, "--approval-mode", "yolo"],
		},
		{
			fixer: "qwen",
			argv: [
				"env",
				"ULTRATHINK_CHILD=1",
				"qwen",
				"-p",
				prompt,
				"--approval-mode",
				"auto-edit",
				"-m",
				QWEN_REVIEW_MODEL,
			],
		},
	];
	let fixer: MuseFixer | undefined;
	const failures: string[] = [];
	try {
		for (const attempt of attempts) {
			let reply: { exitCode: number; stdout: string; stderr: string };
			try {
				reply = run(attempt.argv, { cwd: input.cwd, timeoutMs });
			} catch (error) {
				failures.push(
					`${attempt.fixer} spawn failed: ${error instanceof Error ? error.message : String(error)}`,
				);
				continue;
			}
			if (reply.exitCode !== 0) {
				failures.push(`${attempt.fixer} fix failed (exit ${reply.exitCode}): ${reply.stderr}`);
				continue;
			}
			fixer = attempt.fixer;
			break;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (!fixer) {
		return failed(`fixer failed on all transports: ${failures.join("; ")}`);
	}
	// Every untracked file is listed, so an exposed one is not hidden behind its directory.
	const status = run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		cwd: input.cwd,
		timeoutMs,
	});
	if (status.exitCode !== 0) return failed(`git status failed: ${status.stderr}`);
	if (!status.stdout.trim()) return { ok: true, headSha: input.headSha, committed: false, fixer };
	// Ignored files are safe from the clean and add below only while they stay ignored. Whatever the fixer
	// changed to expose one (an ignore file, git's exclude file or config, an index flag), stop before either.
	const exposed = porcelainZPaths(status.stdout).filter((path) =>
		ignoredBefore.some((entry) =>
			entry.endsWith("/") ? `${path}/`.startsWith(entry) : path === entry,
		),
	);
	if (exposed.length > 0) {
		return failed(`fixer exposed ignored files, review by hand: ${exposed.join(", ")}`);
	}
	// Verified-code freeze (fix-loop-overtake DESIGN §2.2, FM-2): the round's
	// editable file set is the set of files its findings name. Any other path
	// the fixer touched is reverted before commit, so code a completed round
	// already verified cannot be rewritten by a later round's fixer. Review
	// artifacts are outside the set even when a finding names them (§2.3).
	// A round whose findings are ALL unlocated fences to the caller's
	// fallback set instead (PR #546 findings F-18/F-22: prompt instruction
	// alone is not a fence) - the CI driver passes the PR's changed files,
	// so an unlocated round can edit the change's own files and nothing
	// else; an empty fallback fails the round closed. Without a fallback
	// (the local ship CLI's body-only review format) the freeze stays off
	// for such rounds, as before.
	const allowed = new Set<string>();
	for (const finding of input.findings) {
		if (finding.path && !isReviewArtifactPath(finding.path)) {
			allowed.add(canonicalRepoPath(normaliseFindingPath(finding.path)));
		}
	}
	if (allowed.size === 0 && input.fallbackEditablePaths !== undefined) {
		for (const path of input.fallbackEditablePaths) {
			if (!isReviewArtifactPath(path)) {
				allowed.add(canonicalRepoPath(normaliseFindingPath(path)));
			}
		}
	}
	const freezeActive =
		input.findings.length > 0 && (allowed.size > 0 || input.fallbackEditablePaths !== undefined);
	let revertedPaths: string[] | undefined;
	if (freezeActive) {
		const outOfSet = porcelainZPaths(status.stdout).filter((path) => !allowed.has(path));
		if (outOfSet.length > 0) {
			for (const path of outOfSet) {
				if (!isSafeRevertTarget(path)) continue;
				// Restore tracked state (staged + worktree, including renames
				// and deletions) from HEAD, then remove whatever is left
				// untracked (a formerly staged-new file becomes untracked
				// once restored out of the index). The re-read below is the
				// guarantee, not any single command (PR #546 finding F-3).
				run(["git", "restore", "--source=HEAD", "--staged", "--worktree", "--", path], {
					cwd: input.cwd,
					timeoutMs,
				});
				run(["git", "clean", "-fd", "--", path], { cwd: input.cwd, timeoutMs });
			}
			revertedPaths = outOfSet;
			const after = run(["git", "status", "--porcelain=v1", "-z"], { cwd: input.cwd, timeoutMs });
			if (after.exitCode !== 0) return failed(`git status failed: ${after.stderr}`);
			const remaining = porcelainZPaths(after.stdout);
			const survivors = remaining.filter((path) => !allowed.has(path));
			if (survivors.length > 0) {
				return failed(
					`fixer edits outside the round's findings could not be reverted: ${survivors.join(", ")}`,
				);
			}
			if (remaining.length === 0) {
				return {
					ok: true,
					headSha: input.headSha,
					committed: false,
					fixer,
					...(revertedPaths ? { revertedPaths } : {}),
				};
			}
		}
	}
	const author: MuseFixAuthor = input.author ?? MUSE_FIX_BOT_AUTHOR;
	// With the freeze active, stage exactly the round's editable set
	// (PR #546 finding F-19); the legacy whole-tree add remains only for
	// the no-findings direct-caller path.
	const add = freezeActive
		? run(["git", "add", "-A", "--", ...allowed], { cwd: input.cwd, timeoutMs })
		: run(["git", "add", "-A"], { cwd: input.cwd, timeoutMs });
	if (add.exitCode !== 0) return failed(`git add failed: ${add.stderr}`);
	const restaged = formatStagedFiles(run, input.cwd, timeoutMs);
	if (restaged) return failed(restaged);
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
	return {
		ok: true,
		headSha: head.stdout.trim(),
		committed: true,
		fixer,
		...(revertedPaths ? { revertedPaths } : {}),
	};
}

/**
 * Formats the fixer's staged files with the checkout's own Biome so a bot commit
 * never turns the format gate red, then re-stages them. Best effort by design:
 * a missing binary or lint errors Biome cannot auto-fix leave the files as the
 * fixer wrote them (CI reports them); only a git failure is returned.
 */
function formatStagedFiles(run: Run, cwd: string, timeoutMs: number): string | undefined {
	const staged = run(
		["git", "diff", ...SAFE_DIFF_FLAGS, "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
		{
			cwd,
			timeoutMs,
		},
	);
	if (staged.exitCode !== 0) return `git diff --cached failed: ${staged.stderr}`;
	const files = staged.stdout.split("\0").filter(Boolean);
	if (files.length === 0) return undefined;
	run(
		[
			"node_modules/.bin/biome",
			"check",
			"--write",
			"--no-errors-on-unmatched",
			"--files-ignore-unknown=true",
			"--",
			...files,
		],
		{ cwd, timeoutMs },
	);
	const add = run(["git", "add", "-A"], { cwd, timeoutMs });
	return add.exitCode === 0 ? undefined : `git add failed: ${add.stderr}`;
}

/** One observable step of the fix loop, for the review continuum node's transition log (ULTRATHINK-53). */
type MuseFixLoopEvent =
	| { kind: "round"; round: number; headSha: string; score: number | null }
	| { kind: "fix"; round: number; headSha: string };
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
	/** Reviews one head (round 2+): the same reviewer the first round used. */
	review: (headSha: string) => Promise<ReviewResult>;
	/** Applies findings and commits; defaults to the headless `muse exec` fixer. */
	fix?: MuseFix;
	/** The merge gate's review side: true when the review passes. */
	passes: (result: ReviewResult) => boolean;
	/** One-line audit detail per round; defaults to the review's error. */
	detail?: (result: ReviewResult) => string | undefined;
	/**
	 * Heads a PRIOR run already reviewed for this PR (ULTRATHINK-53): the
	 * seen-heads and seen-trees sets start from the record, so a fresh run
	 * resuming after a kill recognises a fix that cycles back to an
	 * already-reviewed head or tree instead of re-reviewing it as new.
	 */
	priorReviewedHeads?: Iterable<string>;
	/**
	 * Observer for the loop's rounds and fixes (ULTRATHINK-53): the driver
	 * appends each event to the review node's transition log as it happens;
	 * the stop itself is recorded by the caller from the returned outcome.
	 * Advisory - a throwing observer never breaks the loop.
	 */
	onEvent?: (event: MuseFixLoopEvent) => void;
	/**
	 * Hard round cap for this run (default: resolveFixLoopMaxRounds()).
	 * When the rounds on record reach it, the loop stops as a terminal
	 * handoff (capped) instead of fixing again; a passing round is never
	 * refused by it.
	 */
	maxRounds?: number;
	/**
	 * Rounds already spent on this PR by earlier runs, counted against
	 * the cap, EXCLUDING this run's rounds: the loop counts `initial`
	 * in its own rounds (`roundsUsed = priorRounds + rounds.length`),
	 * so the caller passes only rounds from before this run - the CI
	 * driver passes `startRound - 1` (the ledger's `lastRound`;
	 * `startRound` is the 1-based number of this run's initial
	 * review) - so re-invoking the loop on the same PR resumes the
	 * count instead of resetting it. The manual lane counts the same
	 * way (cumulative per PR, from branch history). Default 0.
	 */
	priorRounds?: number;
	/**
	 * Asked before each fix: a reason why another automated round would not be a
	 * meaningful attempt stops the loop (the caller hands the PR to a surface).
	 * This is a convergence bound like the cycle checks, never a round cap.
	 */
	stop?: () => string | undefined;
	/**
	 * Candidate B's absolute check (VEYRA W4 pilot; adopted as the estate
	 * review policy 2027-01-01): asked for the head of a quiet round - a
	 * completed round that raised no new blocker or major finding and did
	 * not pass - before any fix is requested for it. A verdict ends the
	 * loop at that round (fix-loop-rules judgeReview): a pass accepts the
	 * head with the score recorded as achieved, a failure settles
	 * needs-fixes naming the checks red beyond the baseline-red set.
	 * Undefined means the check could not run, and the loop falls back to
	 * the baseline rule for that round: no acceptance is ever taken from
	 * a check that did not run. Absent (the local ship CLI), the loop is
	 * the baseline loop unchanged.
	 */
	absoluteCheck?: (headSha: string) => Promise<AbsoluteCheckVerdict | undefined>;
	/**
	 * Rounds this loop finished before it was killed, oldest first, when `initial` continues it. They are part of the
	 * outcome and count against the cap here, so `priorRounds` leaves them out.
	 */
	resumed?: readonly ReviewedRound[];
	/**
	 * Saves the run's rounds where they outlive this process. Asked after every round, before anything follows from
	 * it. When it rejects, the loop fixes nothing further: work built on an unsaved round could be repeated.
	 */
	save?: (rounds: readonly ReviewedRound[]) => Promise<void>;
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
	/** True when the loop stopped at the hard round cap - a terminal handoff, not convergence. */
	capped?: boolean;
	/**
	 * Candidate B's record when the loop ended at a quiet round: the round
	 * (1-based within this run's rounds) and the absolute check's verdict
	 * for its head. The status carries the verdict's effect (passed on a
	 * pass, needs-fixes on a failure); this record is the evidence.
	 */
	candidateB?: { round: number; verdict: AbsoluteCheckVerdict };
	/** True when the loop stopped because its last round could not be saved; a later run clears that by itself. */
	unsaved?: boolean;
}

/**
 * Runs the review->fix->review cycle to its end: the first passing round stops it; a
 * fixer that fails, commits nothing, or returns to an already-reviewed head stops it
 * with needs-fixes (convergence - nothing left to iterate on). The rules are in
 * fix-loop-rules.ts; this gives the chart its hands.
 */
export async function runMuseFixLoop(input: MuseFixLoopInput): Promise<MuseFixLoopOutcome> {
	const run = input.run ?? defaultRun;
	const now = input.now ?? Date.now;
	const git = { run, cwd: input.cwd };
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
	const emit = (event: MuseFixLoopEvent) => {
		try {
			input.onEvent?.(event);
		} catch {
			// The node record is advisory; the loop's own outcome never
			// depends on its observer.
		}
	};
	const maxRounds = resolveFixLoopMaxRoundsInput(input.maxRounds);
	const priorRounds = input.priorRounds ?? 0;
	if (!Number.isSafeInteger(priorRounds) || priorRounds < 0) {
		throw new Error("priorRounds must be a non-negative integer");
	}
	const passes = (result: ReviewResult): boolean =>
		result.status === "completed" && input.passes(result);
	const attemptOf = ({ headSha, result }: ReviewedRound): ShipAttempt => {
		const detail = input.detail === undefined ? result.error : input.detail(result);
		return {
			at: now(),
			step: "review",
			headSha,
			outcome:
				result.status === "failed" || result.status === "timeout"
					? result.status
					: input.passes(result)
						? "passed"
						: "needs-fixes",
			score: result.score,
			...(detail === undefined ? {} : { detail }),
		};
	};

	const reviewed: ReviewedRound[] = [
		...(input.resumed ?? []),
		{ headSha: input.headSha, result: input.initial },
	];
	// Rebuilt from the rounds on every start and never stored, so its identity is only a label.
	const chart = createReviewContinuum({
		repo: input.cwd,
		pr: 0,
		headSha: (reviewed[0] as ReviewedRound).headSha,
		maxRounds,
		roundsUsed: priorRounds,
	});
	const tell = (event: ReviewContinuumEvent): void => {
		const told = sendReviewEvent(chart, event);
		if (!told.applied) {
			throw new Error(`the review chart refused ${event.eventId} in state ${told.state}`);
		}
	};
	const tellRound = (round: number, { headSha, result }: ReviewedRound): void => {
		if (chart.getSnapshot().context.headSha !== headSha) tellFix(round - 1, headSha);
		tell({
			type: "ROUND_COMPLETED",
			eventId: `round-${priorRounds + round}`,
			at: new Date(now()).toISOString(),
			round: priorRounds + round,
			passed: passes(result),
			score: result.driverScore?.score ?? result.score,
			findingsCount: result.comments.length,
		});
	};
	const tellFix = (round: number, headSha: string): void =>
		tell({
			type: "FIX_PUSHED",
			eventId: `fix-${priorRounds + round}`,
			at: new Date(now()).toISOString(),
			headSha,
		});
	for (const [index, round] of (input.resumed ?? []).entries()) tellRound(index + 1, round);

	const start: FixLoopState = openFixLoop(
		reviewed.map((round) => ({ round, attempt: attemptOf(round) })),
		input.priorReviewedHeads ?? [],
		git,
	);
	return runReviewRun(start, {
		async record(state) {
			const latest = latestRound(state);
			const round = state.rounds.length;
			tellRound(round, latest);
			emit({ kind: "round", round, headSha: latest.headSha, score: latest.result.score });
			try {
				await input.save?.(state.rounds);
				return undefined;
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error);
				return `round ${round} could not be saved, so nothing was built on it: ${shortError(why)}`;
			}
		},
		judge: async (state) => {
			// Candidate B: a quiet round that did not pass is judged by the
			// one absolute check at its head. The baseline judgement runs
			// first (PR #757 F-6): every settle it reaches without a
			// Candidate B verdict - a pass, a block, the caller's stop, the
			// round cap, the empty-findings settle - is final, and no
			// verdict is fetched only to be discarded by that precedence.
			// Only a round that would otherwise go to fix, and is quiet,
			// earns the check; an unavailable verdict (undefined) leaves
			// the baseline judgement standing.
			const first = judgeReview(state, chart, input.stop);
			if ("done" in first || input.absoluteCheck === undefined) return first;
			const latest = latestRound(state);
			if (passes(latest.result) || !isQuietRound(state)) return first;
			const verdict = await input.absoluteCheck(latest.headSha).catch(() => undefined);
			if (verdict === undefined || verdict.headSha !== latest.headSha) return first;
			return judgeReview(state, chart, input.stop, verdict);
		},
		fix: ({ findings, headSha, round }) => fix(findings, headSha, round),
		check(state, fixed) {
			const checked = judgeFix(state, fixed, git);
			if ("review" in checked) {
				emit({ kind: "fix", round: state.rounds.length, headSha: checked.review });
			}
			return checked;
		},
		async review(state, headSha) {
			const round = { headSha, result: await input.review(headSha) };
			return withRound(state, round, attemptOf(round));
		},
	});
}
