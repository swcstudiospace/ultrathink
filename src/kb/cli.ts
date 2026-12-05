// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ultrathink-kb: local knowledge-base lifecycle.
 *
 *   ultrathink-kb status [--dir <path>] [--json]
 *   ultrathink-kb sync [--dir <path>] [--base-url <url>] [--repo <org/name>] [--branch <name>]
 *   ultrathink-kb reconcile [--dir <path>] [--base-url <url>] [--repo <org/name>] [--branch <name>]
 *
 * `status` reports fresh/stale/missing/empty and exits 0 whatever the state (usage errors
 * exit 2). `sync` mirrors the kb catalog + docs into the local KB dir (see lifecycle.ts);
 * fetch/lock failures exit 1 with one actionable line and leave the last-known-good dir
 * untouched. `reconcile` is the post-merge hook: it syncs only on `--branch` (default
 * main) when the dir is stale/missing/empty, and skips (exit 0) everywhere else.
 */
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { defaultRun } from "../ship/run.ts";
import type { Run } from "../ship/types.ts";
import {
	computeStatus,
	DEFAULT_KB_BASE_URL,
	KbFetchError,
	KbLockError,
	KbPathError,
	listLocalDocs,
	readGitInfo,
	readState,
	resolveKbDir,
	syncKb,
	type GitInfo,
	type KbFetch,
} from "./lifecycle.ts";

const USAGE =
	"usage: ultrathink-kb status [--dir <path>] [--json] | ultrathink-kb sync [--dir <path>] [--base-url <url>] [--repo <org/name>] [--branch <name>] | ultrathink-kb reconcile [--dir <path>] [--base-url <url>] [--repo <org/name>] [--branch <name>]";

export interface KbCliDeps {
	/** Ship-style synchronous exec for git; never throws. */
	run: Run;
	/** Fetch seam for the kb HTTP API; defaults to global fetch. */
	fetch?: KbFetch;
	stdout: (text: string) => void;
	stderr?: (text: string) => void;
	cwd?: string;
	env?: Record<string, string | undefined>;
	now?: () => Date;
	/** The merged config's `hitl.knowledgeDir`; dir precedence is `--dir` > env > this > default. */
	knowledgeDir?: string;
}

interface ParsedArgs {
	command: "status" | "sync" | "reconcile";
	dir?: string;
	baseUrl?: string;
	repo?: string;
	branch?: string;
	json: boolean;
}

type ParseOutcome = { ok: true; args: ParsedArgs } | { ok: false; error: string };

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VALUE_FLAGS: Record<string, true> = {
	"--dir": true,
	"--base-url": true,
	"--repo": true,
	"--branch": true,
};

function parseArgs(argv: string[]): ParseOutcome {
	const [command, ...rest] = argv;
	if (command !== "status" && command !== "sync" && command !== "reconcile")
		return { ok: false, error: command ? `unknown command ${command}` : "missing command" };
	const args: ParsedArgs = { command, json: false };
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] as string;
		if (arg === "--json") {
			args.json = true;
			continue;
		}
		if (arg in VALUE_FLAGS) {
			const value = rest[++i];
			if (value === undefined || value.startsWith("--"))
				return { ok: false, error: `${arg} needs a value` };
			if (arg === "--dir") args.dir = value;
			else if (arg === "--base-url") args.baseUrl = value;
			else if (arg === "--repo") args.repo = value;
			else args.branch = value;
			continue;
		}
		return { ok: false, error: `unknown argument ${arg}` };
	}
	if (args.repo !== undefined && !REPO_PATTERN.test(args.repo))
		return { ok: false, error: `--repo must be org/name, got ${args.repo}` };
	if (
		args.branch !== undefined &&
		(args.branch.trim() === "" || args.branch.startsWith("-") || /\s/.test(args.branch))
	)
		return { ok: false, error: `--branch is not a usable branch name: ${args.branch}` };
	if (args.baseUrl !== undefined) {
		let parsed: URL;
		try {
			parsed = new URL(args.baseUrl);
		} catch {
			return { ok: false, error: `--base-url is not a valid URL: ${args.baseUrl}` };
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
			return { ok: false, error: `--base-url must be http(s), got ${args.baseUrl}` };
	}
	return { ok: true, args };
}

/**
 * Extracts `org/name` from a git remote URL: scp-style ssh (`git@github.com:org/name.git`),
 * `ssh://`, `https://`, and `git://` forms, with or without a `.git` suffix. Null when the
 * URL does not end in two usable path segments.
 */
export function parseGitRemote(url: string): string | null {
	const trimmed = url.trim();
	if (trimmed === "") return null;
	let pathPart: string;
	const scpLike = /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:(.+)$/.exec(trimmed);
	if (scpLike) {
		pathPart = scpLike[1] as string;
	} else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
		try {
			pathPart = new URL(trimmed).pathname;
		} catch {
			return null;
		}
	} else {
		return null;
	}
	const segments = pathPart
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.split("/")
		.filter((segment) => segment !== "");
	if (segments.length < 2) return null;
	const org = segments[segments.length - 2] as string;
	const name = segments[segments.length - 1] as string;
	const repo = `${org}/${name}`;
	return REPO_PATTERN.test(repo) ? repo : null;
}

function resolveRepo(deps: KbCliDeps, repoFlag: string | undefined): string | null {
	if (repoFlag !== undefined) return repoFlag;
	try {
		const remote = deps.run(["git", "remote", "get-url", "origin"], { cwd: deps.cwd });
		if (remote.exitCode !== 0) return null;
		return parseGitRemote(remote.stdout);
	} catch {
		return null;
	}
}

/** One error line: whitespace collapsed, bearer token (if configured) scrubbed. */
function errorLine(deps: KbCliDeps, error: unknown): string {
	let text = error instanceof Error ? error.message : String(error);
	const token = (deps.env ?? process.env).ULTRATHINK_KB_TOKEN;
	if (token) text = text.split(token).join("***");
	return text.replace(/\s+/g, " ").trim().slice(0, 500);
}

function usageError(deps: KbCliDeps, error: string): number {
	const stderr = deps.stderr ?? deps.stdout;
	stderr(`${USAGE}\nultrathink-kb: ${error}\n`);
	return 2;
}

function runStatus(deps: KbCliDeps, args: ParsedArgs, dir: string, git: GitInfo | null): number {
	const status = computeStatus(dir, git);
	const state = readState(dir);
	const docCount = listLocalDocs(dir).length;
	if (args.json) {
		deps.stdout(`${JSON.stringify({ status, dir, state, docCount, git })}\n`);
		return 0;
	}
	const lines = [
		`status: ${status}`,
		`dir: ${dir}`,
		`repo: ${state?.repo ?? "-"}`,
		`branch: ${state?.branch ?? "-"}`,
		`headSha: ${state?.headSha || "-"}`,
		`builtAt: ${state?.builtAt ?? "-"}`,
		`source: ${state?.source ?? "-"}`,
		`docCount: ${docCount}`,
	];
	if (git !== null) lines.push(`gitHeadSha: ${git.headSha}`);
	deps.stdout(`${lines.join("\n")}\n`);
	return 0;
}

async function runSync(deps: KbCliDeps, args: ParsedArgs, dir: string): Promise<number> {
	const repo = resolveRepo(deps, args.repo);
	if (repo === null)
		return usageError(
			deps,
			"could not determine the repository from git remote origin; pass --repo <org/name>",
		);
	const baseUrl = args.baseUrl ?? DEFAULT_KB_BASE_URL;
	try {
		const result = await syncKb({
			fetch: deps.fetch ?? defaultFetch,
			run: deps.run,
			dir,
			baseUrl,
			repo,
			branch: args.command === "sync" ? args.branch : undefined,
			cwd: deps.cwd,
			env: deps.env,
			now: deps.now,
		});
		if (args.json) {
			deps.stdout(
				`${JSON.stringify({
					status: result.alreadyCurrent ? "alreadyCurrent" : "synced",
					dir: result.dir,
					docCount: result.docCount,
					state: result.state,
				})}\n`,
			);
		} else if (result.alreadyCurrent) {
			deps.stdout(
				`already current: ${result.docCount} docs for ${repo}@${result.state.headSha || "unknown"} in ${dir}\n`,
			);
		} else {
			deps.stdout(
				`synced ${result.docCount} docs for ${repo}@${result.state.headSha || "unknown"} from ${baseUrl} into ${dir}\n`,
			);
		}
		return 0;
	} catch (error) {
		const stderr = deps.stderr ?? deps.stdout;
		if (
			error instanceof KbLockError ||
			error instanceof KbFetchError ||
			error instanceof KbPathError
		) {
			stderr(`ultrathink-kb: ${errorLine(deps, error)}\n`);
			return 1;
		}
		stderr(`ultrathink-kb: sync failed: ${errorLine(deps, error)}\n`);
		return 1;
	}
}

const defaultFetch: KbFetch = (url, init) => fetch(url, init);

export async function runKbCli(argv: string[], deps: KbCliDeps): Promise<number> {
	const parsed = parseArgs(argv);
	if (!parsed.ok) return usageError(deps, parsed.error);
	const args = parsed.args;
	const dir = resolveKbDir({
		dir: args.dir,
		knowledgeDir: deps.knowledgeDir,
		env: deps.env,
		cwd: deps.cwd,
	});

	if (args.command === "status") {
		return runStatus(deps, args, dir, readGitInfo(deps.run, deps.cwd));
	}
	if (args.command === "reconcile") {
		const targetBranch = args.branch ?? "main";
		const git = readGitInfo(deps.run, deps.cwd);
		if (git === null || git.branch !== targetBranch) {
			deps.stdout(`reconcile skipped: not on ${targetBranch}\n`);
			return 0;
		}
		const status = computeStatus(dir, git);
		if (status === "fresh") {
			deps.stdout(`reconcile: already fresh at ${git.headSha} in ${dir}\n`);
			return 0;
		}
		return runSync(deps, args, dir);
	}
	return runSync(deps, args, dir);
}

async function main(): Promise<number> {
	const cwd = process.cwd();
	// Mirror the other commands' merged-config load; a broken config must never
	// crash `status`, so any load failure just leaves knowledgeDir unset.
	let knowledgeDir: string | undefined;
	try {
		knowledgeDir = loadConfig(claudeConfigPaths(cwd)).hitl.knowledgeDir;
	} catch {
		knowledgeDir = undefined;
	}
	return runKbCli(process.argv.slice(2), {
		run: defaultRun,
		fetch: defaultFetch,
		stdout: (text) => process.stdout.write(text),
		stderr: (text) => process.stderr.write(text),
		cwd,
		env: process.env,
		knowledgeDir,
	});
}
if (import.meta.main) {
	process.exit(await main());
}
