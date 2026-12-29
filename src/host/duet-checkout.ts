// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Which commit a folder is on, and whether the ultrathink checkout that is about to run is really `main`. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface Checkout {
	commit?: string;
	branch?: string;
	/** Undefined when it cannot be told: an installed copy with no git history. */
	onMain?: boolean;
	/** Tracked files differ from the commit. */
	modified?: boolean;
}

const GIT_TIMEOUT_MS = 10_000;

/** One read-only git command in `dir`; undefined when git, the repository or the answer is missing. */
function git(dir: string, ...args: string[]): string | undefined {
	const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
	const result = spawnSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
		env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
		stdio: ["ignore", "pipe", "ignore"],
	});
	return result.status === 0 ? result.stdout.trim() : undefined;
}

export function headOf(dir: string): Pick<Checkout, "commit" | "branch"> {
	const commit = git(dir, "rev-parse", "--verify", "HEAD");
	const branch = git(dir, "symbolic-ref", "--short", "HEAD");
	return { ...(commit ? { commit } : {}), ...(branch ? { branch } : {}) };
}

/** A checkout counts as main on the branch itself, or on any commit `origin/main` already holds. */
export function ultrathinkCheckout(root: string): Checkout {
	// An installed copy inside some other repository must not be judged by that repository.
	const head = git(root, "rev-parse", "--show-prefix") === "" ? headOf(root) : {};
	// A checkout that git cannot read (no git, another owner, a broken repository) is not taken for an installed copy.
	if (!head.commit) return existsSync(join(root, ".git")) ? { onMain: false } : {};
	return {
		...head,
		onMain:
			head.branch === "main" ||
			git(root, "merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main") !== undefined,
		modified: git(root, "status", "--porcelain", "--untracked-files=no") !== "",
	};
}
