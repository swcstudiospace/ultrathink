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
 * (ULTRATHINK_REVIEW_MAX_ROUNDS) and the same default (10, SERVER_BUDGET_DEFAULTS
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
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MUSE_CONFIG } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { QWEN_REVIEW_MODEL } from "../review/qwen.ts";
import { normaliseFindingPath } from "./findings.ts";
import { SAFE_DIFF_FLAGS } from "./git-safe-diff.ts";
import { MUSE_REVIEW_MODEL } from "./muse-review.ts";
import { defaultRun } from "./run.ts";
import type { ReviewComment, ReviewResult, Run, ShipAttempt } from "./types.ts";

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

/** The fix loop's hard round-cap env - the same variable the manual fix lane budgets by. */
export const FIX_LOOP_MAX_ROUNDS_ENV = "ULTRATHINK_REVIEW_MAX_ROUNDS";
/** The cap's default: the manual fix lane's bound (SERVER_BUDGET_DEFAULTS.maxRounds). */
export const FIX_LOOP_MAX_ROUNDS_DEFAULT = 10;
/** Hard ceiling for any resolved cap: a huge env/injected value is fail-closed, never a de-facto uncapped loop. */
export const FIX_LOOP_MAX_ROUNDS_CEILING = 100;
/** Sentinel message marking a review-callback state-persistence failure (F-15/F-17); shared with the local lane. */
export const FIX_LOOP_STATE_WRITE_ERROR =
	"state write failed: the ship state file could not be written";

/** Typed state-write failure for review callbacks; detection walks causes, so wraps still match. */
export class FixLoopStateWriteError extends Error {
	constructor() {
		super(FIX_LOOP_STATE_WRITE_ERROR);
		this.name = "FixLoopStateWriteError";
	}
}

/**
 * True only when `error` (or a cause in its chain) is a typed
 * FixLoopStateWriteError. Message text is never trusted: an unrelated
 * error quoting the sentinel would otherwise be misclassified as a
 * state-write failure and mask the real review failure (F-21).
 */
export function isFixLoopStateWriteError(error: unknown): boolean {
	// Walk generic `cause`/`errors` properties (F-28): a typed error may be
	// wrapped in a non-Error object or an AggregateError's `errors` array
	// (persist -> writeReviewRound -> filesystem layers). The node bound is
	// documented at 32 visited nodes - far deeper than a real wrap chain -
	// and a visited set makes cyclic cause graphs terminate.
	const seen = new Set<unknown>();
	const stack: unknown[] = [error];
	for (let visited = 0; visited < 32 && stack.length > 0; visited++) {
		const current = stack.pop();
		if (current === undefined || current === null || seen.has(current)) continue;
		seen.add(current);
		if (current instanceof FixLoopStateWriteError) return true;
		if (typeof current !== "object" && typeof current !== "function") continue;
		const record = current as { cause?: unknown; errors?: unknown };
		if ("cause" in record) stack.push(record.cause);
		if (Array.isArray(record.errors)) stack.push(...record.errors);
	}
	return false;
}

/** Observable clamp (F-29): an oversized cap is honoured at the ceiling, never silently. */
function warnClampedMaxRounds(requested: number): void {
	console.warn(
		`ultrathink: ${FIX_LOOP_MAX_ROUNDS_ENV}=${requested} exceeds the ${FIX_LOOP_MAX_ROUNDS_CEILING}-round ceiling; clamping the fix-loop round cap to ${FIX_LOOP_MAX_ROUNDS_CEILING}`,
	);
}

/**
 * Resolves the hard round cap: ULTRATHINK_REVIEW_MAX_ROUNDS when it names
 * a positive integer, the manual lane's default of 10 when unset or
 * blank. A present-but-malformed value throws, fail-closed, matching
 * the manual lane (parseBudgetEnv/parseBudget): a typo such as
 * "10abc" must fail loud instead of silently tightening the cap to 10.
 */
export function resolveFixLoopMaxRounds(
	env: Record<string, string | undefined> = process.env,
): number {
	// Mirror the manual lane's parseBudgetEnv exactly (trim, blank means
	// the fallback, decimal digits only, Number, safe integer, throw
	// naming the variable - never its value) so a value means the same
	// cap in both lanes and fails the same way in both.
	const rawText = env[FIX_LOOP_MAX_ROUNDS_ENV]?.trim() ?? "";
	if (rawText === "") return FIX_LOOP_MAX_ROUNDS_DEFAULT;
	if (!/^\d+$/.test(rawText)) {
		throw new Error(`${FIX_LOOP_MAX_ROUNDS_ENV} must be a positive integer`);
	}
	const raw = Number(rawText);
	if (!Number.isSafeInteger(raw) || raw < 1) {
		throw new Error(`${FIX_LOOP_MAX_ROUNDS_ENV} must be a positive integer`);
	}
	// Values above the ceiling were valid before the ceiling existed
	// (e.g. ULTRATHINK_REVIEW_MAX_ROUNDS=1000): clamp instead of adding
	// a new hard failure at the CI entrypoint (F-20).
	if (raw > FIX_LOOP_MAX_ROUNDS_CEILING) warnClampedMaxRounds(raw);
	return Math.min(raw, FIX_LOOP_MAX_ROUNDS_CEILING);
}

/**
 * Validates an injected round cap with the same positive-safe-integer
 * rule the env path gets; `undefined` means "resolve from the env".
 * Without this, maxRounds=0/negative/fractional would cap the loop
 * immediately (or never) instead of failing loud at the boundary.
 */
export function resolveFixLoopMaxRoundsInput(maxRounds: number | undefined): number {
	if (maxRounds === undefined) return resolveFixLoopMaxRounds();
	if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
		throw new Error("maxRounds must be a positive integer");
	}
	// Clamp oversized injected caps to the ceiling (F-20), never throw
	// for a value that was previously a safe positive integer.
	if (maxRounds > FIX_LOOP_MAX_ROUNDS_CEILING) warnClampedMaxRounds(maxRounds);
	return Math.min(maxRounds, FIX_LOOP_MAX_ROUNDS_CEILING);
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
	/** Reviews one head (round 2+): the same reviewer the first round used. */
	review: (headSha: string) => Promise<ReviewResult>;
	/** Applies findings and commits; defaults to the headless `muse exec` fixer. */
	fix?: MuseFix;
	/** The merge gate's review side: true when the review passes. */
	passes: (result: ReviewResult) => boolean;
	/** One-line audit detail per round; defaults to the review's error. */
	detail?: (result: ReviewResult) => string | undefined;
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
	/** True when a review callback threw and no result was recorded for that round. */
	reviewFailed?: boolean;
	/** True when the review failure was the state-write sentinel (F-15), as opposed to a failed review (F-17). */
	stateWriteFailed?: boolean;
}

/** Deadline for the two cheap git reads that fingerprint a head. */
const FINGERPRINT_TIMEOUT_MS = 30_000;

/**
 * A reviewed head's content fingerprint: its tree (what the files hold, whatever commit carries them)
 * and its author, sanitised because it is untrusted text that reaches the verdict. Undefined when git
 * cannot answer, so the guard fails open to the commit-SHA check instead of stopping a healthy loop.
 */
function headFingerprint(
	run: Run,
	cwd: string,
	sha: string,
): { tree: string; author: string } | undefined {
	const shown = run(["git", "show", "-s", "--format=%T%n%an", sha], {
		cwd,
		timeoutMs: FINGERPRINT_TIMEOUT_MS,
	});
	if (shown.exitCode !== 0) return undefined;
	const [tree = "", name = ""] = shown.stdout.split("\n");
	if (!/^[0-9a-f]{40,64}$/.test(tree.trim())) return undefined;
	const author = name
		.replace(/[^\p{L}\p{N} ._@[\]-]/gu, "")
		.trim()
		.slice(0, 60);
	return { tree: tree.trim(), author: author || "unknown" };
}

/**
 * Runs the review->fix->review loop to its end: the first passing round stops it; a
 * fixer that fails, commits nothing, or returns to an already-reviewed head stops it
 * with needs-fixes (convergence - nothing left to iterate on). A head is "already
 * reviewed" by commit SHA or by tree: two actors alternating the same change produce a
 * new commit every round but repeat a tree, and that is cycling too, reported with both
 * authors. Failed or timed-out reviews carry no findings, so the fixer never runs on
 * them. Every round records one ShipAttempt for the audit trail.
 */
export async function runMuseFixLoop(input: MuseFixLoopInput): Promise<MuseFixLoopOutcome> {
	const run = input.run ?? defaultRun;
	const now = input.now ?? Date.now;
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
	const maxRounds = resolveFixLoopMaxRoundsInput(input.maxRounds);
	if (
		input.priorRounds !== undefined &&
		(!Number.isSafeInteger(input.priorRounds) || input.priorRounds < 0)
	) {
		throw new Error("priorRounds must be a non-negative integer");
	}
	const priorRounds = input.priorRounds ?? 0;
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
	const seenTrees = new Map<string, { head: string; author: string }>();
	// Reviewed heads in order, so a repeated tree can name every actor in the cycle, not just its endpoints.
	const lineage: { head: string; author: string }[] = [];
	const first = headFingerprint(run, input.cwd, head);
	if (first) {
		seenTrees.set(first.tree, { head, author: first.author });
		lineage.push({ head, author: first.author });
	}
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
		const roundsUsed = priorRounds + rounds.length;
		// Cap before stop() (F-3) but after the passes() return above (F-6):
		// a passing round at/over the cap still passes; a non-passing round
		// at the cap is a capped handoff, never masked by a stop reason.
		if (roundsUsed >= maxRounds) {
			const exhaustedBeforeRun = priorRounds >= maxRounds;
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				capped: true,
				reason: exhaustedBeforeRun
					? `round cap reached: prior rounds (${priorRounds}) already exhausted the lowered cap of ${maxRounds} before this run (${FIX_LOOP_MAX_ROUNDS_ENV}); no fix was attempted in this run`
					: `round cap reached: ${Math.min(roundsUsed, maxRounds)}/${maxRounds} rounds used across all runs of this PR (${FIX_LOOP_MAX_ROUNDS_ENV}); the review hands off instead of iterating further`,
			};
		}
		const stopped = input.stop?.();
		if (stopped !== undefined) {
			return { rounds, attempts, headSha: head, status: "needs-fixes", reason: stopped };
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
		const fingerprint = headFingerprint(run, input.cwd, fixed.headSha);
		const repeated = fingerprint ? seenTrees.get(fingerprint.tree) : undefined;
		if (fingerprint && repeated) {
			const from = lineage.findIndex((entry) => entry.head === repeated.head);
			const actors = [
				...new Set([...lineage.slice(Math.max(from, 0)).map((e) => e.author), fingerprint.author]),
			];
			return {
				rounds,
				attempts,
				headSha: head,
				status: "needs-fixes",
				reason: `head ${fixed.headSha.slice(0, 8)} has the same tree as already-reviewed head ${repeated.head.slice(0, 8)}: the loop is cycling without converging; actors in the cycle: ${actors.join(", ")}`,
			};
		}
		if (fingerprint) {
			seenTrees.set(fingerprint.tree, { head: fixed.headSha, author: fingerprint.author });
			lineage.push({ head: fixed.headSha, author: fingerprint.author });
		}
		seenHeads.add(fixed.headSha);
		head = fixed.headSha;
		try {
			current = await input.review(head);
		} catch (error) {
			// Only the state-persistence sentinel (F-15, incl. wrapped/non-Error
			// throws) stays needs-fixes/stateWriteFailed. Any other review throw
			// (F-17: reconcile/verdict reads on CI) is a failed review: blocked +
			// reviewFailed, never scored from the stale prior round.
			if (isFixLoopStateWriteError(error)) {
				return {
					rounds,
					attempts,
					headSha: head,
					status: "needs-fixes",
					reviewFailed: true,
					stateWriteFailed: true,
					reason: FIX_LOOP_STATE_WRITE_ERROR,
				};
			}
			const message = error instanceof Error ? error.message : String(error);
			return {
				rounds,
				attempts,
				headSha: head,
				status: "blocked",
				reviewFailed: true,
				reason: `review failed: ${shortError(message || "review failed")}`,
			};
		}
		record(current);
	}
}
