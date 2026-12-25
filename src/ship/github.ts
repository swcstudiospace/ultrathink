// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { redactSecrets } from "../redact.ts";
import { asObj, parseJson } from "../shared.ts";
import { MUSE_CHECK_NAME } from "./muse-check.ts";
import { defaultRun } from "./run.ts";
import type { PrRef, PrStatus, Run, ShipConfig } from "./types.ts";

/** A provider review thread on the PR, keyed by its first comment. Only threads by the selected provider's bot are returned. */
export interface ReviewThread {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	author: string;
	path?: string;
	line?: number;
	body: string;
}
export type ReviewThreads = { ok: true; threads: ReviewThread[] } | { ok: false; error: string };
/** Whether CodeRabbit finished reviewing one head commit. */
export type HeadReview = { ok: true; reviewed: boolean } | { ok: false; error: string };

/** Outcome of `deleteLocalBranch`: `kept` names why a local branch stayed; `ok: false` is an error. */
export interface LocalBranchDelete {
	ok: boolean;
	kept?: string;
	error?: string;
}

export interface Github {
	repo(): { name: string; defaultBranch: string } | undefined;
	push(branch: string): { ok: boolean; error?: string };
	findOpenPr(head: string): PrRef | undefined;
	createPr(input: {
		base: string;
		head: string;
		title: string;
		body: string;
	}): PrRef | { error: string };
	/** The repo's most recently created PR number (any state), for a creation-time threads presence probe; undefined on any doubt. */
	latestPrNumber(): { number: number } | undefined;
	/** Status of a PR in `repo` (owner/repo) when given, else in the cwd's repo; undefined on any doubt. */
	prStatus(number: number, repo?: string): PrStatus | undefined;
	/** Login of the authenticated GitHub user (`gh`), or undefined on any doubt. Optional so older fakes still typecheck; callers that need identity must fail closed when it is absent. */
	authenticatedUser?(): string | undefined;
	/** Alias of `authenticatedUser` accepted from fakes that name it `currentUser`. */
	currentUser?(): string | undefined;
	/** Merges without deleting the branch; ok only once GitHub reports the PR MERGED. */
	merge(input: { number: number; method: ShipConfig["mergeMethod"]; headSha: string }): {
		ok: boolean;
		error?: string;
	};
	/** Deletes the remote `branch` only while it still points at `headSha`; an already-deleted branch is ok. */
	deleteRemoteBranch(branch: string, headSha: string): { ok: boolean; error?: string };
	comment(number: number, body: string): { ok: boolean; error?: string };
	mergeMethods(): ShipConfig["mergeMethod"][];
	/** Fast-forwards the local `base` when no worktree has it checked out, then deletes the local `branch` when it is not checked out and is fully merged or its tip is `headSha`. */
	syncBase(input: { base: string; branch: string; headSha?: string }): {
		ok: boolean;
		error?: string;
	};
	/**
	 * Deletes the local `branch` after a merge that kept it. Only when its tip is exactly `headSha`; a worktree that
	 * has it checked out is detached first, and a dirty one keeps the branch. Returns ok with `kept` for a
	 * deliberate keep, and never touches a remote branch or any file.
	 */
	deleteLocalBranch(input: { branch: string; headSha: string }): LocalBranchDelete;
	/**
	 * The PR's review threads for the selected provider (default Greptile); fails on any doubt (errors, truncation)
	 * so callers can fail closed. With `opts.deadlineMs`, repository lookup and every page share the remaining
	 * wait budget; a response arriving after that deadline also fails closed.
	 */
	reviewThreads(prNumber: number, opts?: ReviewThreadsOptions): ReviewThreads;
	/**
	 * Positive evidence that CodeRabbit finished `headSha`: its own "Review completed" commit status, or a PR review
	 * it submitted on that commit. Optional so older fakes still typecheck; callers treat its absence as a failure.
	 */
	coderabbitReviewed?(prNumber: number, headSha: string, opts?: ReviewThreadsOptions): HeadReview;
}

/** Review provider whose bot threads `reviewThreads` returns. */
type ReviewThreadProvider = "greptile" | "coderabbit";

/** Bounds a `reviewThreads` page scan: the loop stops fail-closed once `now()` reaches `deadlineMs`. */
export interface ReviewThreadsOptions {
	/** Absolute timestamp on the `now` clock bounding the whole scan; unset scans without a bound. */
	deadlineMs?: number;
	/** Clock for the deadline check; defaults to `Date.now`. Injected in tests. */
	now?: () => number;
	/** Bot whose threads are returned; default "greptile" keeps the Greptile path unchanged. */
	provider?: ReviewThreadProvider;
}
const LONG_TIMEOUT_MS = 180_000;
const PR_FIELDS = "number,url,headRefName,baseRefName";
// The Greptile app's GraphQL login, and its `[bot]` form, lowercase. Own keys only: no other login counts as Greptile.
const GREPTILE_BOT_LOGINS: Record<string, true> = {
	"greptile-apps": true,
	"greptile-apps[bot]": true,
};
// The CodeRabbit app's GraphQL login, and its `[bot]` form, lowercase. Own keys only: no other login counts as CodeRabbit.
export const CODERABBIT_BOT_LOGINS: Record<string, true> = {
	coderabbitai: true,
	"coderabbitai[bot]": true,
};
/** Bot logins for a review-thread provider. */
const BOT_LOGINS_FOR: Record<ReviewThreadProvider, Record<string, true>> = {
	greptile: GREPTILE_BOT_LOGINS,
	coderabbit: CODERABBIT_BOT_LOGINS,
};
/** Commit-message markers that stop GitHub running CI for a head. */
const CI_SKIP_MARKER =
	/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks: *true/im;
const FAILED_CONCLUSIONS: Record<string, true> = {
	FAILURE: true,
	CANCELLED: true,
	TIMED_OUT: true,
	ACTION_REQUIRED: true,
	STARTUP_FAILURE: true,
};
const FAILED_STATES: Record<string, true> = { FAILURE: true, ERROR: true };
const DONE_STATUSES: Record<string, true> = { COMPLETED: true, SUCCESS: true };
// GitHub caps `first` at 100, so a larger pull request is read page by page, up to this many pages.
const MAX_THREAD_PAGES = 20;
const PAGINATION_STALLED = "review threads pagination did not advance";
const THREADS_DEADLINE_EXCEEDED = "review threads scan exceeded its deadline";
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
	repository(owner: $owner, name: $name) {
		pullRequest(number: $number) {
			reviewThreads(first: 100, after: $after) {
				pageInfo { hasNextPage endCursor }
				nodes { id isResolved isOutdated comments(first: 1) { nodes { author { login } path line originalLine body } } }
			}
		}
	}
}`;

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** First line of git's or gh's stderr (stdout when silent), masked before the cap so no credential reaches a detail. */
function errorOf(result: { stdout: string; stderr: string; exitCode: number }): string {
	const masked = redactSecrets(result.stderr.trim() || result.stdout.trim());
	const text = masked.split("\n")[0] ?? "";
	return text.slice(0, 300) || `exit ${result.exitCode}`;
}

function toPrRef(value: unknown): PrRef | undefined {
	const o = asObj(value);
	if (!o || typeof o.number !== "number") return undefined;
	const url = str(o.url);
	const head = str(o.headRefName);
	const base = str(o.baseRefName);
	if (!url || !head || !base) return undefined;
	return { number: o.number, url, head, base };
}

/** The name of the workflow every Muse Review caller runs under (`name:` in the caller template). */
const REVIEW_WORKFLOW_NAME = "Muse Review";

/**
 * Whether a rollup entry is one of the gate's own checks. The gate produces two, both named
 * `MUSE_CHECK_NAME`: the review job's own check (a CheckRun born by the review workflow) and the
 * verdict check the driver posts through the Checks API. Identity is exact-name plus provenance -
 * never a substring - so a like-named check from any other workflow still classifies as CI.
 */
function isGateCheck(o: Record<string, unknown>): boolean {
	if (str(o.__typename) !== "CheckRun" || str(o.name) !== MUSE_CHECK_NAME) return false;
	const workflow = str(o.workflowName);
	// The API-posted verdict check carries `workflowName: ""`, which `str`
	// normalizes to undefined; match the empty string explicitly as well so
	// the exclusion never depends on that coercion.
	if (workflow === REVIEW_WORKFLOW_NAME || workflow === undefined || o.workflowName === "")
		return true;
	// The verdict check is not always workflow-less: posted under the
	// workflow token, GitHub files it under whatever workflow's check suite
	// the token belongs to (Omega-Prime PR #147's degraded verdict reads
	// `workflowName: "ci"`), so the (name, workflow) pair alone misses it -
	// and counting it made that PR's 5/5 verdict read as failing CI
	// (check 154802940254, ACTION_REQUIRED, 2026-12-18). This arm is
	// deliberately narrow (PR #558, findings F-1/F-4/F-8): the rollup
	// carries no app provenance, so admission requires ALL the signals of
	// an API-posted check: (1) the exact gate name (checked above);
	// (2) the bare check page GitHub itself assigns an API-posted check -
	// `https://github.com/<owner>/<repo>/runs/<check-id>`, host and path
	// anchored, nothing after the id; (3) born completed -
	// `startedAt === completedAt`, because an API-posted check is created
	// in its terminal state while a workflow job always passes through
	// in-progress (check 154802940254: started and completed 00:46:35).
	// A workflow job's check fails (2) and (3); a like-named third-party
	// check with a custom details URL fails (2); a job-shaped entry with
	// the bare URL but a real duration fails (3). The residual is stated,
	// not hidden: an actor who can already post API checks in the repo
	// could forge all three signals - the same trust class the
	// workflowName:"" arm above has always admitted, since the verdict
	// check itself is API-posted by such an actor.
	const detailsUrl = str(o.detailsUrl);
	const startedAt = str(o.startedAt);
	const completedAt = str(o.completedAt);
	return (
		detailsUrl !== undefined &&
		/^https:\/\/github\.com\/[^/]+\/[^/]+\/runs\/\d+$/.test(detailsUrl) &&
		startedAt !== undefined &&
		startedAt === completedAt
	);
}

export function classifyChecks(rollup: unknown): PrStatus["checks"] {
	if (!Array.isArray(rollup) || rollup.length === 0) return "none";
	let pending = false;
	let sawCi = false;
	for (const entry of rollup) {
		const o = asObj(entry) ?? {};
		// The gate's own checks are not CI evidence. The review job's check stays in progress
		// for exactly as long as the driver runs, so counting it deadlocks the driver's CI wait
		// (substrate PRs #305/#309/#311 were hand-merged past it); the verdict check restates
		// the driver's own review, so counting it lets a head whose real CI never ran - a fixer
		// push the push token could not trigger workflows for - read as passing (substrate #296).
		if (isGateCheck(o)) continue;
		sawCi = true;
		const conclusion = str(o.conclusion)?.toUpperCase();
		const state = str(o.state)?.toUpperCase();
		const status = str(o.status)?.toUpperCase();
		if ((conclusion && FAILED_CONCLUSIONS[conclusion]) || (state && FAILED_STATES[state]))
			return "failing";
		// CheckRun carries `status`; StatusContext carries `state`.
		const progress = status ?? state;
		if (progress && !DONE_STATUSES[progress]) pending = true;
	}
	if (!sawCi) return "none";
	return pending ? "pending" : "passing";
}

/**
 * Names of the rollup's failed checks, gate checks excluded - the
 * merge-held message's evidence. `gh pr checks` cannot serve this: it
 * carries no provenance, so it reported Omega-Prime PR #147's blockers as
 * "Ultrathink Muse Review, Ultrathink Muse Review" (the gate naming
 * itself) while every real check was green.
 */
export function failedCheckNames(rollup: unknown): string[] {
	if (!Array.isArray(rollup)) return [];
	const names: string[] = [];
	for (const entry of rollup) {
		const o = asObj(entry) ?? {};
		if (isGateCheck(o)) continue;
		const conclusion = str(o.conclusion)?.toUpperCase();
		const state = str(o.state)?.toUpperCase();
		if ((conclusion && FAILED_CONCLUSIONS[conclusion]) || (state && FAILED_STATES[state])) {
			const name = str(o.name) ?? str(o.context);
			if (name) names.push(name);
		}
	}
	return names;
}

type ThreadsPage =
	| { ok: true; threads: ReviewThread[]; next?: string }
	| { ok: false; error: string };

/** Parses one page of the reviewThreads response for `logins` (default Greptile); `next` is the cursor of the following page when there is one. Exported for provider-filter tests. */
export function parseThreadsPage(
	stdout: string,
	logins: Record<string, true> = GREPTILE_BOT_LOGINS,
): ThreadsPage {
	const root = asObj(parseJson(stdout));
	if (!root) return { ok: false, error: "unparseable review threads response" };
	const errors = root.errors;
	if (Array.isArray(errors) && errors.length > 0) {
		return { ok: false, error: str(asObj(errors[0])?.message)?.slice(0, 300) ?? "graphql error" };
	}
	const threads = asObj(asObj(asObj(asObj(root.data)?.repository)?.pullRequest)?.reviewThreads);
	if (!threads || !Array.isArray(threads.nodes))
		return { ok: false, error: "pull request review threads missing" };
	const pageInfo = asObj(threads.pageInfo);
	if (!pageInfo || typeof pageInfo.hasNextPage !== "boolean")
		return { ok: false, error: "malformed review threads pageInfo" };
	const next = pageInfo?.hasNextPage === true ? str(pageInfo.endCursor) : undefined;
	if (pageInfo?.hasNextPage === true && !next) return { ok: false, error: PAGINATION_STALLED };
	const out: ReviewThread[] = [];
	for (const node of threads.nodes) {
		const thread = asObj(node);
		const id = str(thread?.id);
		const comments = asObj(thread?.comments)?.nodes;
		const first = asObj(Array.isArray(comments) ? comments[0] : undefined);
		const author = str(asObj(first?.author)?.login);
		const body = str(first?.body);
		if (!thread || !id || !first) return { ok: false, error: "malformed review thread" };
		// A null author is GitHub's valid representation of a deleted account.
		if (first.author === null) continue;
		if (!author) return { ok: false, error: "malformed review thread" };
		if (!Object.hasOwn(logins, author.toLowerCase())) continue;
		if (!body || typeof thread.isResolved !== "boolean" || typeof thread.isOutdated !== "boolean") {
			return { ok: false, error: "malformed review thread" };
		}
		const entry: ReviewThread = {
			id,
			isResolved: thread.isResolved,
			isOutdated: thread.isOutdated,
			author,
			body,
		};
		const path = str(first.path);
		if (path) entry.path = path;
		const line = typeof first.line === "number" ? first.line : first.originalLine;
		if (typeof line === "number") entry.line = line;
		out.push(entry);
	}
	return next ? { ok: true, threads: out, next } : { ok: true, threads: out };
}

/** Paths of the worktrees with `ref` checked out, from `git worktree list --porcelain -z` (NUL-separated, so literal). */
function worktreesOn(porcelain: string, ref: string): string[] {
	const paths: string[] = [];
	let path: string | undefined;
	for (const field of porcelain.split("\0")) {
		if (field === "") path = undefined;
		else if (field.startsWith("worktree ")) path = field.slice("worktree ".length);
		else if (field === `branch ${ref}` && path !== undefined) paths.push(path);
	}
	return paths;
}

// Files and directories git leaves in a worktree's git dir while an operation is in progress.
const OPERATION_MARKERS = [
	"rebase-merge",
	"rebase-apply",
	"MERGE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_LOG",
];
const OPERATION_KEPT =
	"git operation in progress (rebase, merge, cherry-pick, revert or bisect), left alone";

/** HEAD of a worktree: the branch it names, detached, or the error git reported while reading it. */
type HeadState =
	| { kind: "branch"; ref: string }
	| { kind: "detached" }
	| { kind: "error"; error: string };

export function createGithub(input: { cwd: string; run?: Run }): Github {
	const run = input.run ?? defaultRun;
	const cwd = input.cwd;
	const exec = (argv: string[], opts: { timeoutMs?: number; stdin?: string } = {}) =>
		run(argv, { cwd, ...opts });
	const repo = (timeoutMs?: number) => {
		const r = exec(["gh", "repo", "view", "--json", "nameWithOwner,defaultBranchRef"], {
			timeoutMs,
		});
		if (r.exitCode !== 0) return undefined;
		const o = asObj(parseJson(r.stdout));
		const name = str(o?.nameWithOwner);
		const defaultBranch = str(asObj(o?.defaultBranchRef)?.name);
		return name && defaultBranch ? { name, defaultBranch } : undefined;
	};

	// A name beginning with `-` would be parsed by git as an option; full refspecs keep every other name a positional.
	const badBranch = (branch: string) =>
		branch.startsWith("-") ? `refusing branch name ${JSON.stringify(branch)}` : undefined;

	// `rev-parse --verify --quiet` exits 1 with no output only when the ref is missing; any other failure is an error.
	const readRef = (ref: string): { sha?: string; error?: string } => {
		const r = exec(["git", "rev-parse", "--verify", "--quiet", ref]);
		if (r.exitCode === 0) return { sha: r.stdout.trim() };
		if (r.exitCode === 1 && r.stderr.trim() === "") return {};
		return { error: errorOf(r) };
	};

	// `symbolic-ref -q` exits 1 with no output exactly when HEAD is detached; any other failure is an error.
	const headState = (wt: string): HeadState => {
		const r = exec(["git", "-C", wt, "symbolic-ref", "-q", "HEAD"]);
		if (r.exitCode === 0) return { kind: "branch", ref: r.stdout.trim() };
		if (r.exitCode === 1 && r.stderr.trim() === "") return { kind: "detached" };
		return { kind: "error", error: errorOf(r) };
	};
	// Whether a git operation is in progress in any of `paths`, read from each worktree's own git dir.
	const operationIn = (paths: string[]): { busy: boolean; error?: string } => {
		for (const wt of paths) {
			const r = exec(["git", "-C", wt, "rev-parse", "--git-dir"]);
			if (r.exitCode !== 0) return { busy: false, error: errorOf(r) };
			const gitDir = resolve(wt, r.stdout.trim());
			if (OPERATION_MARKERS.some((name) => existsSync(join(gitDir, name)))) return { busy: true };
		}
		return { busy: false };
	};

	// `path` with symlinks resolved, as `git worktree list` reports them; `path` itself when it cannot be resolved.
	const realOrSelf = (path: string): string => {
		try {
			return realpathSync(path);
		} catch {
			return path;
		}
	};
	// Whether `wt` is this session's own worktree: the one the command runs in, or a directory inside it. Both sides
	// are resolved through symlinks, since `git worktree list` reports real paths.
	const mine = (wt: string): boolean => {
		const here = realOrSelf(resolve(cwd));
		const path = realOrSelf(resolve(wt));
		return here === path || here.startsWith(`${path}${sep}`);
	};

	// `git config -z --local --get-regexp` prints `key\nvalue\0` per setting (a bare boolean has no newline) and exits 1
	// with no output when nothing matches. Only the keys of the local `branch.<name>` section are kept: removal deletes
	// exactly that section, and a variable name has no dot, so a dot after the name marks another subsection.
	const readSettings = (branch: string): { entries: [string, string][]; error?: string } => {
		const r = exec(["git", "config", "-z", "--local", "--get-regexp", "^branch\\."]);
		if (r.exitCode === 1 && r.stderr.trim() === "") return { entries: [] };
		if (r.exitCode !== 0) return { entries: [], error: errorOf(r) };
		const prefix = `branch.${branch}.`;
		const entries: [string, string][] = [];
		for (const record of r.stdout.split("\0")) {
			const newline = record.indexOf("\n");
			const key = newline < 0 ? record : record.slice(0, newline);
			const value = newline < 0 ? "true" : record.slice(newline + 1);
			if (key.startsWith(prefix) && !key.slice(prefix.length).includes("."))
				entries.push([key, value]);
		}
		return { entries };
	};
	// Removes the whole `branch.<name>` section; a missing section is fine. Returns the failure, if any.
	const removeSettings = (branch: string): string | undefined => {
		const r = exec(["git", "config", "--remove-section", `branch.${branch}`]);
		if (r.exitCode === 0 || /no such section/i.test(r.stderr)) return undefined;
		return errorOf(r);
	};
	// Writes saved settings back after a refused delete; attempts every key and returns the first failure.
	const restoreSettings = (entries: [string, string][]): string | undefined => {
		let failure: string | undefined;
		for (const [key, value] of entries) {
			const r = exec(["git", "config", "--add", key, value]);
			if (r.exitCode !== 0 && failure === undefined) failure = `${key}: ${errorOf(r)}`;
		}
		return failure;
	};

	const authenticatedUser = (): string | undefined => {
		const r = exec(["gh", "api", "user", "--jq", ".login"]);
		// Keep a present-but-empty/whitespace login as "" (exit 0) so callers can
		// fail closed on it instead of conflating it with the no-endpoint bot path.
		return r.exitCode === 0 ? r.stdout.trim() : undefined;
	};
	const gh: Github = {
		repo,
		authenticatedUser,
		currentUser: authenticatedUser,
		push(branch) {
			const bad = badBranch(branch);
			if (bad) return { ok: false, error: bad };
			const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
			const r = exec(["git", "push", "-u", "origin", refspec], { timeoutMs: LONG_TIMEOUT_MS });
			return r.exitCode === 0 ? { ok: true } : { ok: false, error: errorOf(r) };
		},
		findOpenPr(head) {
			const r = exec([
				"gh",
				"pr",
				"list",
				"--head",
				head,
				"--state",
				"open",
				"--json",
				PR_FIELDS,
				"--limit",
				"1",
			]);
			if (r.exitCode !== 0) return undefined;
			const list = parseJson(r.stdout);
			return Array.isArray(list) ? toPrRef(list[0]) : undefined;
		},
		latestPrNumber() {
			const r = exec(["gh", "pr", "list", "--state", "all", "--limit", "1", "--json", "number"]);
			if (r.exitCode !== 0) return undefined;
			const list = parseJson(r.stdout);
			if (!Array.isArray(list)) return undefined;
			const number = asObj(list[0])?.number;
			return typeof number === "number" && Number.isFinite(number) ? { number } : undefined;
		},
		createPr({ base, head, title, body }) {
			const created = exec(
				[
					"gh",
					"pr",
					"create",
					"--base",
					base,
					"--head",
					head,
					"--title",
					title,
					"--body-file",
					"-",
				],
				{ stdin: body, timeoutMs: LONG_TIMEOUT_MS },
			);
			if (created.exitCode !== 0) return { error: errorOf(created) };
			const url = created.stdout
				.trim()
				.split("\n")
				.reverse()
				.find((line) => line.startsWith("http"));
			if (!url) return { error: "gh pr create printed no PR url" };
			const view = exec(["gh", "pr", "view", url.trim(), "--json", PR_FIELDS]);
			if (view.exitCode !== 0) return { error: errorOf(view) };
			return toPrRef(parseJson(view.stdout)) ?? { error: "could not parse created PR" };
		},
		prStatus(number, repo) {
			const view = (fields: string) =>
				exec([
					"gh",
					"pr",
					"view",
					String(number),
					...(repo ? ["--repo", repo] : []),
					"--json",
					fields,
				]);
			// F-7: older gh rejects unknown fields - drop only the fields gh actually
			// rejects (named in its error, else the newest fork fields first) and retry,
			// so author/base/headRepo/isCrossRepository/mergedAt/mergeSha survive when
			// gh supports them instead of one all-or-nothing legacy set losing them all.
			// Any other failure (auth, network, not-found, rate-limit) returns undefined
			// instead of doubling the call and masking the real error (F-9).
			let fields = [
				"state",
				"headRefOid",
				"baseRefName",
				"mergeable",
				"statusCheckRollup",
				"url",
				"author",
				"mergedAt",
				"mergeCommit",
				"isCrossRepository",
				"headRepository",
			];
			let r = view(fields.join(","));
			// F-4: the retry budget is the initial field count, fixed before drops
			// shrink the list; bounding by the shrinking fields.length stopped
			// retries after about six drops and never reached the core field set.
			const fieldBudget = fields.length;
			const triedProbes = new Set<string>();
			// F-8: every cumulative (named or fallback) drop is recorded
			// here and excluded from all subsequent probe trial fields.
			const dropped = new Set<string>();
			// F-8: budget must cover every single-drop probe sweep plus a
			// cumulative drop per extra culprit (mergeCommit+headRepository,
			// baseRefName alone), not just one outer iteration per field.
			for (let attempt = 0; r.exitCode !== 0 && attempt < fieldBudget * 4; attempt++) {
				const text = `${r.stderr}\n${r.stdout}`;
				if (!/unknown.*field|invalid.*field/i.test(text)) return undefined;
				const named = new Set(
					[...text.matchAll(/"([A-Za-z][A-Za-z0-9]*)"/g)]
						.map((m) => m[1])
						.filter(
							(n): n is string =>
								n !== undefined &&
								fields.includes(n) &&
								// F-15/F-8: required fields are never dropped, named
								// or not; baseRefName is optional in the result, so
								// a gh rejecting only it must be able to drop it
								// (last-resort probe below) instead of failing all.
								n !== "state" &&
								n !== "headRefOid" &&
								n !== "author" &&
								n !== "url",
						),
				);
				if (named.size === 0) {
					// F-8: unnamed rejection - probe dropping exactly ONE field
					// from the full set per candidate, so the actual culprit
					// (mergeCommit/author/fork field on an older gh) is dropped
					// alone and innocent author/base/mergedAt survive, instead of
					// cumulative drops in fixed order losing required fields first.
					// Only if no single drop succeeds (multiple culprits) fall
					// back to cumulative drops.
					// F-10/F-22: never probe-drop author/baseRefName (dropping
					// them made legitimate PRs unverifiable on older gh).
					// F-15: author/baseRefName are never probe-dropped (and
					// never named-dropped below): dropping them made
					// legitimate PRs unverifiable on older gh.
					// F-8: baseRefName is droppable as the LAST probe: it is
					// optional in the returned status, so a gh rejecting only
					// it (unnamed error) recovers by dropping it alone while
					// author/mergedAt/mergeSha/fork fields survive. Author is
					// never probed (statuses without it fail every caller).
					// F-8: author/baseRefName are never probe-dropped (above).
					const candidates = [
						"mergeCommit",
						"headRepository",
						"isCrossRepository",
						"statusCheckRollup",
						"mergeable",
						"mergedAt",
						// F-7: baseRefName is the LAST probe (optional in the result):
						// a gh rejecting only it must recover by dropping it alone.
						"baseRefName",
						// F-10: author is NEVER probed/dropped: a status without
						// it fails every authorOk caller, so probing it only
						// multiplies gh calls on an author-rejecting gh.
					].filter((f) => fields.includes(f) && !triedProbes.has(f) && !dropped.has(f));
					let probed = false;
					for (const cand of candidates) {
						const trial = fields.filter((f) => f !== cand && !dropped.has(f));
						if (!trial.includes("state") || !trial.includes("headRefOid") || !trial.includes("url"))
							continue;
						triedProbes.add(cand);
						const probe = view(trial.join(","));
						// F-22: a probe failure that is not an unknown-field
						// rejection (auth/network/rate-limit) aborts instead of
						// masking the real error by probing further fields.
						if (
							probe.exitCode !== 0 &&
							!/unknown.*field|invalid.*field/i.test(`${probe.stderr}\n${probe.stdout}`)
						)
							return undefined;
						if (probe.exitCode === 0) {
							fields = trial;
							r = probe;
							probed = true;
							break;
						}
					}
					// F-7: no single drop worked - probe PAIRS before any permanent
					// drop, so a two-culprit rejection drops exactly the culprits
					// (e.g. mergeCommit+headRepository, or either + baseRefName)
					// and never sacrifices innocent mergeable/statusCheckRollup.
					if (!probed) {
						for (let i = 0; i < candidates.length && !probed; i++) {
							for (let j = i + 1; j < candidates.length && !probed; j++) {
								const trial = fields.filter(
									(f) => f !== candidates[i] && f !== candidates[j] && !dropped.has(f),
								);
								triedProbes.add(candidates[i]!);
								triedProbes.add(candidates[j]!);
								const probe = view(trial.join(","));
								if (
									probe.exitCode !== 0 &&
									!/unknown.*field|invalid.*field/i.test(`${probe.stderr}\n${probe.stdout}`)
								)
									return undefined;
								if (probe.exitCode === 0) {
									fields = trial;
									r = probe;
									probed = true;
								}
							}
						}
					}
					if (probed) break;
					// Multiple culprits: every single drop still contains
					// another culprit. Permanently drop the lowest-priority
					// candidate and restart the single-drop sweep on the
					// reduced set (triedProbes cleared for the new sweep);
					// never fail while an untried candidate remains.
					// F-6: permanent multi-culprit drops sacrifice least-critical fields first, never fork/merge/author before pipeline fields.
					// F-8: sacrifice only the newest fork/merge fields first;
					// never author/baseRefName, and pipeline fields
					// (statusCheckRollup/mergeable) only after them, so an
					// exhausted fallback retains checks/mergeable/author.
					let drop: string | undefined;
					{
						// F-10: author is always kept (never in the optional rebuild list).
						const optional = [
							"headRepository",
							"isCrossRepository",
							"mergedAt",
							"mergeCommit",
							"baseRefName",
							"statusCheckRollup",
							"mergeable",
						].filter((f) => fields.includes(f) && !dropped.has(f));
						const kept = fields.filter((f) => !optional.includes(f));
						let trialR = view(kept.join(","));
						if (
							trialR.exitCode !== 0 &&
							!/unknown.*field|invalid.*field/i.test(`${trialR.stderr}\n${trialR.stdout}`)
						)
							return undefined;
						for (const f of optional) {
							const probe = view(fields.filter((x) => x === f || kept.includes(x)).join(","));
							if (
								probe.exitCode !== 0 &&
								!/unknown.*field|invalid.*field/i.test(`${probe.stderr}\n${probe.stdout}`)
							)
								return undefined;
							if (probe.exitCode === 0) {
								kept.push(f);
								trialR = probe;
							} else dropped.add(f);
						}
						fields = fields.filter((f) => kept.includes(f));
						r = trialR;
						// Only a successful rebuilt probe ends the sweep; a
						// failed kept-only probe falls through to legacy sets.
						drop = trialR.exitCode === 0 ? "__rebuilt__" : undefined;
					}
					if (!drop) {
						// F-6: every droppable field is exhausted: degrade first
						// to an expanded legacy set preserving checks/mergeable/
						// author/base/mergedAt (only fork+mergeCommit fields
						// dropped), and only then to the core set - never jump
						// straight to state/headRefOid/url and regress pipeline
						// callers to checks=none/mergeable=UNKNOWN.
						for (const legacyFields of [
							"state,headRefOid,baseRefName,mergeable,statusCheckRollup,url,author,mergedAt",
							"state,headRefOid,url,author",
						]) {
							const legacy = view(legacyFields);
							if (legacy.exitCode === 0) {
								fields = legacyFields.split(",");
								r = legacy;
								break;
							}
							if (!/unknown.*field|invalid.*field/i.test(`${legacy.stderr}\n${legacy.stdout}`))
								return undefined;
						}
						if (r.exitCode !== 0) return undefined;
						break;
					}
					triedProbes.clear();
					named.add(drop);
				}
				for (const f of named) dropped.add(f);
				fields = fields.filter((f) => !named.has(f) && !dropped.has(f));
				if (!fields.includes("state") || !fields.includes("headRefOid") || !fields.includes("url"))
					return undefined;
				r = view(fields.join(","));
			}
			if (r.exitCode !== 0) return undefined;
			const o = asObj(parseJson(r.stdout));
			const state = str(o?.state);
			const headSha = str(o?.headRefOid);
			const url = str(o?.url);
			if (!o || !headSha || !url || (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED"))
				return undefined;
			const m = str(o.mergeable);
			const mergeable = m === "MERGEABLE" || m === "CONFLICTING" ? m : "UNKNOWN";
			const author = str(asObj(o.author)?.login);
			const headRepo = str(asObj(o.headRepository)?.nameWithOwner);
			let checks = classifyChecks(o.statusCheckRollup);
			// An empty rollup can also mean CI was held back (a fork awaiting approval, a skip marker),
			// so only a head known to have neither counts as having no CI.
			if (checks === "none" && state === "OPEN") {
				if (o.isCrossRepository === true) checks = "pending";
				else {
					const message = exec([
						"gh",
						"api",
						`repos/{owner}/{repo}/commits/${headSha}`,
						"--jq",
						".commit.message",
					]);
					if (message.exitCode !== 0 || CI_SKIP_MARKER.test(message.stdout)) checks = "pending";
				}
			}
			return {
				state,
				headSha,
				mergeable,
				checks,
				url,
				...(author ? { author } : {}),
				...(str(o.baseRefName) ? { base: str(o.baseRefName) } : {}),
				...(headRepo ? { headRepo } : {}),
				...(typeof o.isCrossRepository === "boolean"
					? { isCrossRepository: o.isCrossRepository }
					: {}),
				...(str(o.mergedAt) ? { mergedAt: str(o.mergedAt) } : {}),
				...(() => {
					const oid = str(asObj(o.mergeCommit)?.oid) ?? str(o.mergeCommit);
					return oid ? { mergeSha: oid, mergeCommitSha: oid } : {};
				})(),
			};
		},
		merge({ number, method, headSha }) {
			const r = exec(
				["gh", "pr", "merge", String(number), `--${method}`, "--match-head-commit", headSha],
				{
					timeoutMs: LONG_TIMEOUT_MS,
				},
			);
			const state = gh.prStatus(number)?.state;
			if (state === "MERGED") return { ok: true };
			if (r.exitCode !== 0) return { ok: false, error: errorOf(r) };
			return {
				ok: false,
				error: state === undefined ? "state unverified after merge" : `PR is ${state} after merge`,
			};
		},
		deleteRemoteBranch(branch, headSha) {
			const bad = badBranch(branch);
			if (bad) return { ok: false, error: bad };
			const ref = `refs/heads/${branch}`;
			const r = exec(["git", "push", `--force-with-lease=${ref}:${headSha}`, "origin", `:${ref}`], {
				timeoutMs: LONG_TIMEOUT_MS,
			});
			if (r.exitCode === 0) return { ok: true };
			// A lease on a missing ref reports "stale info" too, so the remote says which case this is.
			const remote = exec(["git", "ls-remote", "--exit-code", "origin", ref], {
				timeoutMs: LONG_TIMEOUT_MS,
			});
			if (remote.exitCode === 2) return { ok: true };
			if (remote.exitCode === 0 && !remote.stdout.startsWith(headSha))
				return { ok: false, error: "remote branch kept: it moved past the merged head" };
			return { ok: false, error: errorOf(r) };
		},
		comment(number, body) {
			const r = exec(["gh", "pr", "comment", String(number), "--body-file", "-"], { stdin: body });
			return r.exitCode === 0 ? { ok: true } : { ok: false, error: errorOf(r) };
		},
		mergeMethods() {
			const r = exec([
				"gh",
				"repo",
				"view",
				"--json",
				"squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed",
			]);
			const o = r.exitCode === 0 ? asObj(parseJson(r.stdout)) : undefined;
			if (!o) return [];
			const methods: ShipConfig["mergeMethod"][] = [];
			if (o.squashMergeAllowed === true) methods.push("squash");
			if (o.mergeCommitAllowed === true) methods.push("merge");
			if (o.rebaseMergeAllowed === true) methods.push("rebase");
			return methods;
		},
		syncBase({ base, branch, headSha }) {
			const bad = badBranch(branch) ?? badBranch(base);
			if (bad) return { ok: false, error: bad };
			// A base that a worktree has checked out is left alone: the user's working tree is never touched. Otherwise
			// its local ref fast-forwards by fetch, which refuses anything that is not a fast-forward.
			const current = exec(["git", "rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
			const listed = exec(["git", "worktree", "list", "--porcelain", "-z"]);
			if (listed.exitCode !== 0) return { ok: false, error: errorOf(listed) };
			if (worktreesOn(listed.stdout, `refs/heads/${base}`).length === 0) {
				const update = exec(["git", "fetch", "origin", `refs/heads/${base}:refs/heads/${base}`], {
					timeoutMs: LONG_TIMEOUT_MS,
				});
				if (update.exitCode !== 0) return { ok: false, error: errorOf(update) };
			}
			const tip = exec(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
			if (tip.exitCode !== 0 || current === branch) return { ok: true };
			// A squash/rebase merge leaves the branch "unmerged" for `-d`; its tip being exactly the merged head proves
			// nothing local is lost. Otherwise `-d` refuses unmerged commits (a later amend or commit) and is never forced.
			const safe = headSha !== undefined && tip.stdout.trim() === headSha;
			const deleted = exec(["git", "branch", safe ? "-D" : "-d", branch]);
			return deleted.exitCode === 0 ? { ok: true } : { ok: false, error: errorOf(deleted) };
		},
		deleteLocalBranch({ branch, headSha }) {
			const bad = badBranch(branch);
			if (bad) return { ok: false, error: bad };
			const ref = `refs/heads/${branch}`;
			const found = readRef(ref);
			if (found.error !== undefined) return { ok: false, error: found.error };
			if (found.sha === undefined) return { ok: true };
			if (found.sha !== headSha) return { ok: true, kept: "tip differs from merged head" };
			const listed = exec(["git", "worktree", "list", "--porcelain", "-z"]);
			if (listed.exitCode !== 0) return { ok: false, error: errorOf(listed) };
			const holders = worktreesOn(listed.stdout, ref);
			// Another session's worktree is left alone: a checkout there could detach a branch that session is on, and
			// the re-checks below could not put it back. Only this session's own worktree is detached.
			if (holders.length > 1 || !holders.every(mine)) {
				return { ok: true, kept: "shared worktree, left alone" };
			}
			// An operation in progress detaches HEAD and hides the branch from the scan, so it is checked per holder too.
			const scanOp = operationIn(holders);
			if (scanOp.error !== undefined) return { ok: false, error: scanOp.error };
			if (scanOp.busy) return { ok: true, kept: OPERATION_KEPT };
			// Check every holder before detaching any, so a dirty one leaves all worktrees untouched.
			for (const wt of holders) {
				const status = exec(["git", "-C", wt, "status", "--porcelain"]);
				if (status.exitCode !== 0) return { ok: false, error: errorOf(status) };
				if (status.stdout.trim() !== "") return { ok: true, kept: "worktree dirty" };
			}
			for (const wt of holders) {
				// Re-read HEAD right before the detach. Git has no lock between a read and a checkout, so these checks
				// narrow the window for a branch switch but do not close it.
				const state = headState(wt);
				if (state.kind === "error") return { ok: false, error: state.error };
				// Already detached: this worktree no longer holds the branch, so there is nothing to detach.
				if (state.kind === "detached") continue;
				if (state.ref !== ref) return { ok: true, kept: "worktree no longer on the branch" };
				const detached = exec(["git", "-C", wt, "checkout", "--detach"]);
				if (detached.exitCode !== 0) return { ok: false, error: errorOf(detached) };
				const head = exec(["git", "-C", wt, "rev-parse", "--verify", "--quiet", "HEAD"]);
				if (head.exitCode !== 0) return { ok: false, error: errorOf(head) };
				// Not detached at the merged head: report it and delete nothing, rather than restoring a checkout.
				const after = headState(wt);
				if (after.kind === "error") return { ok: false, error: after.error };
				if (after.kind !== "detached" || head.stdout.trim() !== headSha) {
					return { ok: false, error: "worktree did not detach at the merged head" };
				}
			}
			// Git cannot stop a checkout after this re-read: update-ref, unlike `branch -D`, does not refuse a branch
			// another session has checked out, so the worktrees are re-read right before the delete.
			const relisted = exec(["git", "worktree", "list", "--porcelain", "-z"]);
			if (relisted.exitCode !== 0) return { ok: false, error: errorOf(relisted) };
			if (worktreesOn(relisted.stdout, ref).length > 0) {
				return { ok: true, kept: "checked out in a worktree" };
			}
			// Checked again right before the delete: an operation started after the scan also detaches its holder.
			const lateOp = operationIn(holders);
			if (lateOp.error !== undefined) return { ok: false, error: lateOp.error };
			if (lateOp.busy) return { ok: true, kept: OPERATION_KEPT };
			// Saved first so a refused delete can restore them, and removed before the delete so that a branch another
			// session recreates after a successful delete keeps the settings it sets.
			const settings = readSettings(branch);
			if (settings.error !== undefined) return { ok: false, error: settings.error };
			const removed = removeSettings(branch);
			if (removed !== undefined) return { ok: false, error: removed };
			// Deletes only while the ref still points at headSha; a commit that landed since the tip check keeps it.
			const deleted = exec(["git", "update-ref", "-d", ref, headSha]);
			if (deleted.exitCode === 0) return { ok: true };
			const restoreError = restoreSettings(settings.entries);
			if (restoreError !== undefined) {
				return { ok: false, error: `could not restore branch settings: ${restoreError}` };
			}
			const moved = readRef(ref);
			if (moved.error !== undefined) return { ok: false, error: moved.error };
			if (moved.sha === undefined) return { ok: true };
			if (moved.sha !== headSha) return { ok: true, kept: "tip differs from merged head" };
			return { ok: false, error: errorOf(deleted) };
		},
		reviewThreads(prNumber, opts = {}) {
			const now = opts.now ?? Date.now;
			let remaining = opts.deadlineMs === undefined ? undefined : opts.deadlineMs - now();
			if (remaining !== undefined && remaining <= 0)
				return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
			const [owner, name] = repo(remaining)?.name.split("/") ?? [];
			if (opts.deadlineMs !== undefined && now() >= opts.deadlineMs)
				return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
			if (!owner || !name) return { ok: false, error: "could not resolve GitHub repo" };
			const threads: ReviewThread[] = [];
			const seen = new Set<string>();
			let after: string | undefined;
			for (let page = 1; page <= MAX_THREAD_PAGES; page++) {
				remaining = opts.deadlineMs === undefined ? undefined : opts.deadlineMs - now();
				if (remaining !== undefined && remaining <= 0)
					return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
				const r = exec(
					[
						"gh",
						"api",
						"graphql",
						"-f",
						`query=${THREADS_QUERY}`,
						"-f",
						`owner=${owner}`,
						"-f",
						`name=${name}`,
						"-F",
						`number=${prNumber}`,
						...(after === undefined ? [] : ["-f", `after=${after}`]),
					],
					{ timeoutMs: remaining },
				);
				if (opts.deadlineMs !== undefined && now() >= opts.deadlineMs)
					return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
				if (r.exitCode !== 0) return { ok: false, error: errorOf(r) };
				const parsed = parseThreadsPage(r.stdout, BOT_LOGINS_FOR[opts.provider ?? "greptile"]);
				if (!parsed.ok) return parsed;
				threads.push(...parsed.threads);
				if (!parsed.next) return { ok: true, threads };
				if (seen.has(parsed.next)) return { ok: false, error: PAGINATION_STALLED };
				seen.add(parsed.next);
				after = parsed.next;
			}
			return { ok: false, error: `more than ${MAX_THREAD_PAGES * 100} review threads` };
		},
		coderabbitReviewed(prNumber, headSha, opts = {}) {
			const now = opts.now ?? Date.now;
			const api = (args: string[]) => {
				const timeoutMs = opts.deadlineMs === undefined ? undefined : opts.deadlineMs - now();
				if (timeoutMs !== undefined && timeoutMs <= 0) return undefined;
				return exec(["gh", "api", ...args], { timeoutMs });
			};
			// Newest first, so the first CodeRabbit entry is its current state.
			const statuses = api([`repos/{owner}/{repo}/commits/${headSha}/statuses?per_page=100`]);
			if (!statuses) return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
			if (statuses.exitCode !== 0) return { ok: false, error: errorOf(statuses) };
			const list = parseJson(statuses.stdout);
			if (!Array.isArray(list)) return { ok: false, error: "unparseable commit statuses response" };
			// Newest first: the first CodeRabbit entry governs, so a re-run's
			// pending/failed entry supersedes an older completed one (any
			// CodeRabbit context variant counts; the bot login is provenance).
			const status = list
				.map((entry) => asObj(entry))
				.find(
					(o) =>
						o !== undefined &&
						/^coderabbit/i.test(str(o.context) ?? "") &&
						Object.hasOwn(
							CODERABBIT_BOT_LOGINS,
							(str(asObj(o.creator)?.login) ?? "").toLowerCase(),
						),
				);
			const failedState = str(status?.state)?.toLowerCase();
			if (failedState === "error" || failedState === "failure")
				return {
					ok: false,
					error: `CodeRabbit review failed on this head: ${str(status?.description) ?? status?.state}`,
				};
			if (status?.state === "pending") return { ok: true, reviewed: false };
			// A skipped or rate-limited review also ends in "success"; only the description tells them apart.
			// It is CodeRabbit's verdict on the head, so no review on the commit can overrule it.
			if (status?.state === "success")
				return { ok: true, reviewed: /^review completed/i.test(str(status.description) ?? "") };
			const reviews = api([
				"--paginate",
				`repos/{owner}/{repo}/pulls/${prNumber}/reviews?per_page=100`,
				"--jq",
				".[] | [.commit_id, .user.login, .state, (.body | length)] | @tsv",
			]);
			if (!reviews) return { ok: false, error: THREADS_DEADLINE_EXCEEDED };
			if (reviews.exitCode !== 0) return { ok: false, error: errorOf(reviews) };
			// A reply in a thread is also a review, with an empty body.
			const reviewed = reviews.stdout.split("\n").some((line) => {
				const [commit, login = "", state, bodyLength] = line.split("\t");
				return (
					commit === headSha &&
					Object.hasOwn(CODERABBIT_BOT_LOGINS, login.toLowerCase()) &&
					(state === "APPROVED" ||
						((state === "COMMENTED" || state === "CHANGES_REQUESTED") && Number(bodyLength) > 0))
				);
			});
			return { ok: true, reviewed };
		},
	};
	return gh;
}
