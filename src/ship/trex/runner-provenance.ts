// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Provenance verification for the TREX runner-host rung (design
 * Amendment 2, 2026-12-18 owner ruling; PR #541 findings F-12/F-15).
 *
 * The rung used to activate on environment strings. Env strings are
 * settable by the very code under review (a parent process, a
 * `$GITHUB_ENV` write from an earlier step), so they cannot be a
 * trust boundary. This module is what the rung verifies instead:
 *
 * 1. **Driver-tree integrity.** The checkout containing the executing
 *    driver module (in CI: `.trusted-driver`, the pinned checkout the
 *    workflow runs the driver from) is a git worktree,
 *    pristine (`git status --porcelain` empty - no modified or
 *    untracked files, and no index masking flags: a skip-worktree /
 *    assume-unchanged bit would hide a tampered file from porcelain),
 *    with no replace refs or grafts, whose HEAD and committed tree
 *    equal the default branch's head SHA and tree SHA **of the driver
 *    tree's own repository** - resolved from the tree's `origin`
 *    remote - **as resolved from the GitHub API**. Two repositories
 *    are in play and must not be conflated (the first TREX pilot,
 *    2026-12-31, failed closed on exactly this): in the caller
 *    topology the driver tree is a checkout of the reviewer
 *    repository (e.g. `swcstudiospace/ultrathink` at the pin), while
 *    env `REPO` names the *reviewed* repository (e.g.
 *    `swcstudiospace/agent-substrate`). The head/tree comparison
 *    belongs to the driver repository; env `REPO` is used only for
 *    the same-repo PR check in point 2. Env
 *    supplies only the lookup coordinates (PR number, token);
 *    the answer comes from GitHub's servers, and a planted or
 *    modified driver tree fails the check whatever env claims.
 * 2. **Event facts from the API.** The PR under review is resolved
 *    through the GitHub API; the rung fires only when the API's PR
 *    object shows a same-repo PR (`head.repo == base.repo`). The
 *    event payload file (`GITHUB_EVENT_PATH`) is never consulted for
 *    a trust decision, so rewriting it manufactures nothing.
 *
 * Any failure, missing coordinate or unverifiable fact yields
 * `{ ok: false }` and the rung does not fire (fail-closed). On
 * success the verdict carries `recheckTree`, which re-runs only the
 * driver-tree half: the driver calls it after the TREX stage, and a
 * tree dirtied during execution fails the review closed - no verdict
 * is published from a tampered tree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../shared.ts";

/** Successful provenance: the rung may fire; `recheckTree` guards the verdict. */
export interface RunnerProvenanceOk {
	ok: true;
	/**
	 * Re-verifies driver-tree integrity only (pristine + HEAD still
	 * equal to the API-resolved default-branch head). Returns a
	 * failure detail, or undefined when the tree is intact.
	 */
	recheckTree: () => Promise<string | undefined>;
}

/** Provenance verdict: verified, or the reason it is not. */
export type RunnerProvenanceVerdict = RunnerProvenanceOk | { ok: false; reason: string };

/** Verifies that the runner-host rung may fire in this environment. */
export type VerifyRunnerProvenance = (
	env: Record<string, string | undefined>,
) => Promise<RunnerProvenanceVerdict>;

/** Test seams for the production verifier; production uses git + fetch. */
export interface RunnerProvenanceSeams {
	/** The driver tree to verify; defaults to the tree containing this module. */
	treeRoot?: string;
	/** Runs git in the tree; returns its exit status and stdout. */
	git?: (args: readonly string[], cwd: string) => { status: number | null; stdout: string };
	/** GETs a GitHub API path's JSON with the job token. */
	fetchJson?: (path: string, token: string) => Promise<unknown>;
}

const devNull = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Environment for verifier git processes: no inherited GIT_* location
 * or config variables (a payload-planted value must not steer the
 * verifier's git), config pinned to the empty file, no prompts.
 * Mirrors the runner host's sanitised-git discipline.
 */
function sanitisedGitEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (
			key === "GIT_DIR" ||
			key === "GIT_WORK_TREE" ||
			key === "GIT_COMMON_DIR" ||
			key === "GIT_INDEX_FILE" ||
			key === "GIT_OBJECT_DIRECTORY" ||
			key === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ||
			key === "GIT_CONFIG" ||
			key === "GIT_CONFIG_GLOBAL" ||
			key === "GIT_CONFIG_SYSTEM" ||
			key === "GIT_CONFIG_PARAMETERS" ||
			key === "GIT_CONFIG_COUNT" ||
			key.startsWith("GIT_CONFIG_KEY_") ||
			key.startsWith("GIT_CONFIG_VALUE_") ||
			key === "GIT_ATTR_SOURCE" ||
			key === "GIT_SSH" ||
			key === "GIT_SSH_COMMAND" ||
			key === "GIT_ASKPASS"
		) {
			continue;
		}
		env[key] = value;
	}
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_SYSTEM = devNull;
	env.GIT_CONFIG_GLOBAL = devNull;
	env.GIT_NO_REPLACE_OBJECTS = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	// Local config is part of the tree under verification, so it must not
	// steer the verifier's own git: env-carried config outranks local
	// config, pinning the two keys that could make git execute planted
	// code (fsmonitor) or hooks during a status call (review F-9).
	env.GIT_CONFIG_COUNT = "2";
	env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
	env.GIT_CONFIG_VALUE_0 = "false";
	env.GIT_CONFIG_KEY_1 = "core.hooksPath";
	env.GIT_CONFIG_VALUE_1 = devNull;
	return env;
}

function defaultGit(
	args: readonly string[],
	cwd: string,
): { status: number | null; stdout: string } {
	const result = spawnSync("git", [...args], {
		cwd,
		env: sanitisedGitEnv(),
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 10 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout ?? "" };
}

async function defaultFetchJson(path: string, token: string): Promise<unknown> {
	const response = await fetch(`https://api.github.com${path}`, {
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
		},
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) {
		throw new Error(`GitHub API ${path} answered ${response.status}`);
	}
	return (await response.json()) as unknown;
}

/** The tree containing this module: `<tree>/src/ship/trex/runner-provenance.ts`. */
function defaultTreeRoot(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Resolves a git remote URL to its `owner/repo` slug, but only for
 * github.com remotes in the shapes `actions/checkout` and ordinary
 * clones produce. Anything else (another host, embedded credentials,
 * a local path) returns undefined and the caller fails closed: the
 * driver repository must be a GitHub repository the API can speak for.
 */
export function parseGitHubRemoteUrl(url: string): string | undefined {
	const trimmed = url.trim();
	// https and ssh forms only (PR #747 review F-1): the unauthenticated
	// git:// form is deliberately not accepted.
	const patterns = [
		/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/,
		/^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/,
		/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(trimmed);
		if (!match) continue;
		const slug = `${match[1]}/${match[2]}`;
		// "." / ".." components are not GitHub names and would turn the
		// API path into a traversal (PR #747 review F-7).
		if (match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
			return undefined;
		}
		return REPO_SLUG.test(slug) ? slug : undefined;
	}
	return undefined;
}

/**
 * Local git configuration the verifier's own git calls must never
 * honour (review F-3/F-16): filter drivers are commands git runs
 * while hashing worktree content, config includes pull further
 * files into force, and a redirected attributes file can assign
 * those filters. core.fsmonitor / core.hooksPath are deliberately
 * absent: the sanitised env already outranks them.
 */
function localConfigProblem(stdout: string): string | undefined {
	for (const entry of stdout.split("\0")) {
		const key = entry.split("\n")[0]?.trim().toLowerCase() ?? "";
		if (!key) continue;
		if (key.startsWith("filter.") && /\.(clean|smudge|process)$/.test(key)) {
			return `the executing driver tree local git config defines an executable filter driver: ${key}`;
		}
		if (key.startsWith("include.") || key.startsWith("includeif.")) {
			return `the executing driver tree local git config includes further config files: ${key}`;
		}
		if (key === "core.attributesfile" || key === "core.excludesfile") {
			return `the executing driver tree local git config redirects git metadata: ${key}`;
		}
		if (key.startsWith("url.") && /\.(insteadof|pushinsteadof)$/.test(key)) {
			return `the executing driver tree local git config rewrites remote URLs: ${key}`;
		}
		if (/^diff\..*\.(command|textconv)$/.test(key) || /^merge\..*\.driver$/.test(key)) {
			return `the executing driver tree local git config defines an executable driver: ${key}`;
		}
	}
	return undefined;
}

/**
 * Builds the production provenance verifier. The verifier is pure
 * verification: it reads git state and the GitHub API, and changes
 * nothing.
 */
export function createRunnerProvenanceVerifier(
	seams: RunnerProvenanceSeams = {},
): VerifyRunnerProvenance {
	const treeRoot = seams.treeRoot ?? defaultTreeRoot();
	const git = seams.git ?? defaultGit;
	const fetchJson = seams.fetchJson ?? defaultFetchJson;

	/** Driver-tree half: pristine worktree at the expected head + tree. Detail or undefined. */
	const treeProblem = (expectedHead: string, expectedTree: string): string | undefined => {
		try {
			const inside = git(["rev-parse", "--is-inside-work-tree"], treeRoot);
			if (inside.status !== 0 || inside.stdout.trim() !== "true") {
				return "the executing driver tree is not a git worktree";
			}
			const head = git(["rev-parse", "HEAD"], treeRoot);
			if (head.status !== 0) return "the executing driver tree has no readable HEAD";
			if (head.stdout.trim() !== expectedHead) {
				return "the executing driver tree HEAD does not match the default-branch head resolved from the GitHub API";
			}
			const tree = git(["rev-parse", "HEAD^{tree}"], treeRoot);
			if (tree.status !== 0) return "the executing driver tree has no readable HEAD tree";
			if (tree.stdout.trim() !== expectedTree) {
				return "the executing driver tree committed tree does not match the default-branch tree resolved from the GitHub API";
			}
			const status = git(["status", "--porcelain"], treeRoot);
			if (status.status !== 0) return "the executing driver tree status is unreadable";
			if (status.stdout.trim() !== "") {
				return `the executing driver tree is not pristine: ${short(status.stdout)}`;
			}
			// Porcelain trusts the index: a skip-worktree / assume-unchanged
			// bit hides a tampered file from it (review F-3/F-10). Every
			// tracked entry must carry the plain cached tag "H".
			const flags = git(["ls-files", "-v"], treeRoot);
			if (flags.status !== 0) return "the executing driver tree index is unreadable";
			for (const line of flags.stdout.split("\n")) {
				if (line !== "" && !line.startsWith("H ")) {
					return `the executing driver tree index carries a masking flag: ${short(line)}`;
				}
			}
			// Object-graph substitutions (review F-5): replace refs and
			// grafts rewrite what HEAD names without moving HEAD itself.
			const replacements = git(["replace", "-l"], treeRoot);
			if (replacements.status !== 0) {
				return "the executing driver tree replace refs are unreadable";
			}
			if (replacements.stdout.trim() !== "") {
				return "the executing driver tree carries git replace refs";
			}
			const localConfig = git(["config", "--local", "--null", "--list"], treeRoot);
			if (localConfig.status !== 0) {
				return "the executing driver tree local git config is unreadable";
			}
			const configProblem = localConfigProblem(localConfig.stdout);
			if (configProblem) return configProblem;
			const attributesPath = git(["rev-parse", "--git-path", "info/attributes"], treeRoot);
			if (attributesPath.status === 0 && attributesPath.stdout.trim() !== "") {
				const attributesFile = resolve(treeRoot, attributesPath.stdout.trim());
				if (existsSync(attributesFile) && readFileSync(attributesFile, "utf8").trim() !== "") {
					return "the executing driver tree carries a non-empty .git/info/attributes";
				}
			}
			const graftsPath = git(["rev-parse", "--git-path", "info/grafts"], treeRoot);
			if (graftsPath.status === 0 && graftsPath.stdout.trim() !== "") {
				const graftsFile = resolve(treeRoot, graftsPath.stdout.trim());
				if (existsSync(graftsFile) && readFileSync(graftsFile, "utf8").trim() !== "") {
					return "the executing driver tree carries git grafts";
				}
			}
			return undefined;
		} catch (error) {
			return `driver-tree verification failed: ${short(error instanceof Error ? error.message : String(error))}`;
		}
	};

	return async (env) => {
		const repo = env.REPO?.trim();
		const prNumber = env.PR_NUMBER?.trim();
		const token = env.GH_TOKEN?.trim();
		if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
			return { ok: false, reason: "REPO coordinate missing or malformed" };
		}
		if (!prNumber || !/^\d+$/.test(prNumber)) {
			return { ok: false, reason: "PR_NUMBER coordinate missing or malformed" };
		}
		if (!token) {
			return { ok: false, reason: "GH_TOKEN coordinate missing" };
		}
		// The head/tree comparison belongs to the driver tree's OWN
		// repository, resolved from its origin remote - never to
		// env.REPO, which names the reviewed repository and coincides
		// with the driver repository only in the dogfood topology.
		// The origin of the trusted checkout is set by the workflow's
		// checkout step (its `repository:` input), not by tree content;
		// two anchors keep the resolution from being self-asserted by a
		// tampered tree (PR #747 review F-3/F-5): the remote must be a
		// github.com https/ssh remote, and the driver repository must
		// sit in the SAME owner/org as the reviewed repository - the
		// estate's reviewer is always the org's own repository, so a
		// tree repointed at an attacker-controlled repository under a
		// different owner fails closed here.
		let driverRepo: string | undefined;
		let remoteStatus: number | null = null;
		let remoteReadable = false;
		try {
			// Read the RAW configured URL (`git config --get`), never
			// `git remote get-url`: the latter expands url.<base>.insteadOf
			// rewrites, so a planted local config could make it report a
			// different repository than the one configured (PR #747
			// review F-3, round 2). The sanitised git env pins global /
			// system config to the empty file, so this reads the tree's
			// local config only; treeProblem additionally fails the tree
			// outright if that config carries an insteadOf rewrite.
			const remote = git(["config", "--local", "--get", "remote.origin.url"], treeRoot);
			remoteStatus = remote.status;
			if (remote.status === 0) {
				remoteReadable = true;
				driverRepo = parseGitHubRemoteUrl(remote.stdout);
			}
		} catch {
			remoteReadable = false;
		}
		if (!remoteReadable) {
			return {
				ok: false,
				reason: `the executing driver tree origin remote is unreadable (git config --get remote.origin.url exited ${remoteStatus ?? "with an error"})`,
			};
		}
		if (!driverRepo) {
			return {
				ok: false,
				reason:
					"the executing driver tree origin remote does not resolve to a GitHub repository",
			};
		}
		// GitHub owner names are case-insensitive (PR #747 review F-6).
		if (driverRepo.split("/")[0]?.toLowerCase() !== repo.split("/")[0]?.toLowerCase()) {
			return {
				ok: false,
				reason:
					"the executing driver tree origin does not name a repository in the reviewed repository's owner/org",
			};
		}
		try {
			const repoInfo = await fetchJson(`/repos/${driverRepo}`, token);
			if (!isRecord(repoInfo) || typeof repoInfo.default_branch !== "string") {
				return {
					ok: false,
					reason: "the GitHub API did not resolve the driver repository default branch",
				};
			}
			const branch = await fetchJson(
				`/repos/${driverRepo}/branches/${encodeURIComponent(repoInfo.default_branch)}`,
				token,
			);
			const branchCommit = isRecord(branch) ? branch.commit : undefined;
			const expectedHead =
				isRecord(branchCommit) && typeof branchCommit.sha === "string"
					? branchCommit.sha
					: undefined;
			if (!expectedHead) {
				return { ok: false, reason: "the GitHub API did not resolve the default-branch head" };
			}
			const commitInfo = await fetchJson(`/repos/${driverRepo}/commits/${expectedHead}`, token);
			const expectedTree =
				isRecord(commitInfo) &&
				isRecord(commitInfo.commit) &&
				isRecord(commitInfo.commit.tree) &&
				typeof commitInfo.commit.tree.sha === "string"
					? commitInfo.commit.tree.sha
					: undefined;
			if (!expectedTree) {
				return { ok: false, reason: "the GitHub API did not resolve the default-branch tree" };
			}
			const problem = treeProblem(expectedHead, expectedTree);
			if (problem) return { ok: false, reason: problem };
			const pr = await fetchJson(`/repos/${repo}/pulls/${prNumber}`, token);
			const headRepo =
				isRecord(pr) && isRecord(pr.head) && isRecord(pr.head.repo)
					? pr.head.repo.full_name
					: undefined;
			const baseRepo =
				isRecord(pr) && isRecord(pr.base) && isRecord(pr.base.repo)
					? pr.base.repo.full_name
					: undefined;
			if (headRepo !== repo || baseRepo !== repo) {
				return {
					ok: false,
					reason: "the GitHub API does not show a same-repo pull request for this review",
				};
			}
			return {
				ok: true,
				recheckTree: async () => treeProblem(expectedHead, expectedTree),
			};
		} catch (error) {
			return {
				ok: false,
				reason: `provenance lookup failed: ${short(error instanceof Error ? error.message : String(error))}`,
			};
		}
	};
}

/** The production verifier (real git + GitHub API, this module's tree). */
export const defaultVerifyRunnerProvenance: VerifyRunnerProvenance =
	createRunnerProvenanceVerifier();
