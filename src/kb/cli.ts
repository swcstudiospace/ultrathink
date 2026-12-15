// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 *   ultrathink-kb status [--dir <path>] [--json]
 *   ultrathink-kb sync [--dir path] [--base-url url] [--repo org/name] [--branch name] [--daemon-notify] [--all] [--manifest path]
 *   ultrathink-kb reconcile [--dir <path>] [--base-url <url>] [--repo <org/name>] [--branch <name>]
 *   ultrathink-kb daemon (start [--interval-ms <ms>] [--once] | stop | status [--json]) [--dir <path>]
 *   ultrathink-kb gen bootstrap [--dir <path>] [--repo-root <path>]
 *   ultrathink-kb gen apply [--dir <path>] [--repo-root <path>] --base <sha> --head <sha>
 *   ultrathink-kb gen status [--dir <path>] [--json]
 *   ultrathink-kb gen verify [--dir <path>] --against <path> [--json]
 *   ultrathink-kb gen status-view [--dir <path>] [--repo-root <path>] [--repo-head <sha>] [--out <path>] [--json]
 *
 * `status` reports fresh/stale/missing/empty and exits 0 whatever the state (usage errors
 * exit 2). `sync` mirrors the kb catalog + docs into the local KB dir (see lifecycle.ts);
 * fetch/lock failures exit 1 with one actionable line and leave the last-known-good dir
 * untouched. `reconcile` is the post-merge hook: it syncs only on `--branch` (default
 * main) when the dir is stale/missing/empty, and skips (exit 0) everywhere else.
 * `sync --all` syncs every repo in the manifest (default `kb/repos.json`, or `--manifest path`)
 * into per-repo subdirs under the KB dir with a merged root index; null-branch repos
 * are skipped, and a repo failure exits 1 without aborting the rest.
 * `sync --daemon-notify` touches the daemon's kick file after a successful sync so a
 * running daemon rebuilds on its next poll. `daemon` supervises the unified-index
 * builder (see daemon.ts): `start` runs the single-flight loop until SIGINT/SIGTERM
 * (`--once` runs one supervised build and exits), `stop` SIGTERMs a live holder or
 * reclaims a stale lock, `status` reports running/parked/last-run/next-run.
 * `gen` manages incremental index generations (see generations.ts): `bootstrap`
 * full-builds generation 0, `apply` chains one `--base`..`--head` commit range
 * onto the current generation (the repo root must be checked out at `--head`),
 * `status` prints the generations pointer. `verify` runs the four-layer
 * equivalence harness (see harness.ts) over the current generation against an
 * independent full-build DB and exits non-zero unless the verdict is
 * EQUIVALENT. `status-view` renders the chain status (see status-view.ts).
 */
import {
	closeSync,
	constants,
	existsSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolve as resolvePath } from "node:path";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { defaultRun } from "../ship/run.ts";
import type { Run } from "../ship/types.ts";
import {
	Daemon,
	DAEMON_DEFAULT_INTERVAL_MS,
	DaemonLockError,
	daemonStatus,
	defaultDaemonBuild,
	notifyDaemon,
	stopSupervisedDaemon,
} from "./daemon.ts";
import { createEmbedClient, resolveEmbedConfig, type EmbedClient } from "./embed.ts";
import {
	applyGeneration,
	bootstrapGenerations,
	GenerationError,
	GenerationLockError,
	readGenerationPointer,
	isLiveGenerationEntry,
	isSafeSqliteDbFile,
	type GenerationManifest,
} from "./generations.ts";
import { verifyEquivalence } from "./harness.ts";
import {
	computeStatus,
	DEFAULT_KB_BASE_URL,
	KbFetchError,
	KbLockError,
	KbPathError,
	listLocalDocs,
	readGitInfo,
	readRegistryState,
	readState,
	resolveKbDir,
	syncKb,
	syncAllKb,
	type GitInfo,
	type KbFetch,
	type SyncAllKbResult,
} from "./lifecycle.ts";
import { buildStatusView, currentBundlePathForVerify } from "./status-view.ts";

const USAGE =
	"usage: ultrathink-kb status [--dir path] [--json] | ultrathink-kb sync [--dir path] [--base-url url] [--repo org/name] [--branch name] [--daemon-notify] [--all] [--manifest path] | ultrathink-kb reconcile [--dir path] [--base-url url] [--repo org/name] [--branch name] [--manifest path] | ultrathink-kb daemon (start [--interval-ms ms] [--once] [--manifest path] | stop | status [--json]) [--dir path] | ultrathink-kb gen bootstrap [--dir path] [--repo-root path] | ultrathink-kb gen apply [--dir path] [--repo-root path] --base sha --head sha | ultrathink-kb gen status [--dir path] [--json] | ultrathink-kb gen verify [--dir path] --against path [--json] | ultrathink-kb gen status-view [--dir path] [--repo-root path] [--repo-head sha] [--out path] [--json]";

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
	/** Embed client for `gen` commands; defaults to one built from the env config. */
	embedClient?: EmbedClient;
}

interface ParsedArgs {
	command: "status" | "sync" | "reconcile" | "daemon" | "gen";
	daemonAction?: "start" | "stop" | "status";
	genAction?: "bootstrap" | "apply" | "status" | "verify" | "status-view";
	dir?: string;
	baseUrl?: string;
	repo?: string;
	branch?: string;
	all?: boolean;
	manifest?: string;
	repoRoot?: string;
	base?: string;
	head?: string;
	against?: string;
	repoHead?: string;
	out?: string;
	intervalMs?: number;
	daemonNotify?: boolean;
	once?: boolean;
	json: boolean;
}

type ParseOutcome = { ok: true; args: ParsedArgs } | { ok: false; error: string };

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VALUE_FLAGS: Record<string, true> = {
	"--dir": true,
	"--base-url": true,
	"--repo": true,
	"--branch": true,
	"--manifest": true,
	"--interval-ms": true,
	"--repo-root": true,
	"--base": true,
	"--head": true,
	"--against": true,
	"--repo-head": true,
	"--out": true,
};

function parseArgs(argv: string[]): ParseOutcome {
	const [command, ...rest] = argv;
	if (
		command !== "status" &&
		command !== "sync" &&
		command !== "reconcile" &&
		command !== "daemon" &&
		command !== "gen"
	)
		return { ok: false, error: command ? `unknown command ${command}` : "missing command" };
	const args: ParsedArgs = { command, json: false };
	let flags = rest;
	if (command === "daemon") {
		const [action, ...actionRest] = rest;
		if (action !== "start" && action !== "stop" && action !== "status")
			return {
				ok: false,
				error: action
					? `unknown daemon action ${action}`
					: "daemon needs an action: start|stop|status",
			};
		args.daemonAction = action;
		flags = actionRest;
	}
	if (command === "gen") {
		// Flags may precede the action (`gen --dir X apply ...`): the action is
		// the first token that is not a flag or a flag value.
		let actionIndex = -1;
		// Only gen-applicable value flags may precede the action; daemon/sync
		// flags are rejected here (same messages as the post-parse checks)
		// instead of passing the scan and failing later inconsistently.
		const genValueFlags = ["--dir", "--repo-root", "--base", "--head"];
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i] as string;
			if (token.startsWith("--")) {
				if (token.includes("=")) {
					const name = token.slice(0, token.indexOf("="));
					const value = token.slice(token.indexOf("=") + 1);
					// F-29: `=value` form of a boolean gen-inapplicable flag gets
					// the same message as the bare form, not "unknown argument".
					if (name === "--daemon-notify")
						return { ok: false, error: "--daemon-notify only applies to sync" };
					if (!(name in VALUE_FLAGS)) return { ok: false, error: `unknown argument ${name}` };
					if (!genValueFlags.includes(name))
						return { ok: false, error: `${name} does not apply to \`gen\`` };
					if (value === "" || value.startsWith("--"))
						return { ok: false, error: `${name} needs a value` };
					continue;
				}
				if (token in VALUE_FLAGS) {
					if (!genValueFlags.includes(token))
						return { ok: false, error: `${token} does not apply to \`gen\`` };
					const next = rest[i + 1];
					if (next === undefined || next.startsWith("--"))
						return { ok: false, error: `${token} needs a value` };
					i += 1;
					continue;
				}
				if (token === "--json") continue;
				if (token === "--all" || token === "--once")
					return { ok: false, error: `${token} does not apply to \`gen\`` };
				if (token === "--daemon-notify")
					return { ok: false, error: "--daemon-notify only applies to sync" };
				return { ok: false, error: `unknown argument ${token}` };
			}
			actionIndex = i;
			break;
		}
		const action = actionIndex >= 0 ? rest[actionIndex] : undefined;
		if (
			action !== "bootstrap" &&
			action !== "apply" &&
			action !== "status" &&
			action !== "verify" &&
			action !== "status-view"
		)
			return {
				ok: false,
				error: action
					? `unknown gen action ${action}`
					: "gen needs an action: bootstrap|apply|status|verify|status-view",
			};
		args.genAction = action;
		flags = rest.filter((_, i) => i !== actionIndex);
	}
	for (let i = 0; i < flags.length; i++) {
		const arg = flags[i] as string;
		const eqForm = /^--([^=]+)=(.*)$/.exec(arg);
		if (eqForm !== null) {
			const name = `--${eqForm[1] as string}`;
			const value = eqForm[2] as string;
			if (name === "--daemon-notify" && args.command === "gen")
				return { ok: false, error: "--daemon-notify only applies to sync" };
			if (!(name in VALUE_FLAGS)) return { ok: false, error: `unknown argument ${name}` };
			if (value === "" || value.startsWith("--"))
				return { ok: false, error: `${name} needs a value` };
			if (name === "--dir") args.dir = value;
			else if (name === "--base-url") args.baseUrl = value;
			else if (name === "--repo") args.repo = value;
			else if (name === "--repo-root") args.repoRoot = value;
			else if (name === "--base") args.base = value;
			else if (name === "--head") args.head = value;
			else if (name === "--interval-ms") {
				const intervalMs = Number(value);
				if (!Number.isInteger(intervalMs) || intervalMs <= 0)
					return { ok: false, error: `--interval-ms needs a positive integer of ms, got ${value}` };
				args.intervalMs = intervalMs;
			} else if (name === "--manifest") args.manifest = value;
			else if (name === "--against") args.against = value;
			else if (name === "--repo-head") args.repoHead = value;
			else if (name === "--out") args.out = value;
			else if (name === "--branch") args.branch = value;
			else return { ok: false, error: `unknown argument ${name}` };
			continue;
		}
		if (arg === "--json") {
			args.json = true;
			continue;
		}
		if (arg === "--daemon-notify") {
			args.daemonNotify = true;
			continue;
		}
		if (arg === "--once") {
			args.once = true;
			continue;
		}
		if (arg === "--all") {
			args.all = true;
			continue;
		}
		if (arg in VALUE_FLAGS) {
			const value = flags[++i];
			if (value === undefined || value.startsWith("--"))
				return { ok: false, error: `${arg} needs a value` };
			if (arg === "--dir") args.dir = value;
			else if (arg === "--base-url") args.baseUrl = value;
			else if (arg === "--repo") args.repo = value;
			else if (arg === "--repo-root") args.repoRoot = value;
			else if (arg === "--base") args.base = value;
			else if (arg === "--head") args.head = value;
			else if (arg === "--against") args.against = value;
			else if (arg === "--repo-head") args.repoHead = value;
			else if (arg === "--out") args.out = value;
			else if (arg === "--interval-ms") {
				const intervalMs = Number(value);
				if (!Number.isInteger(intervalMs) || intervalMs <= 0)
					return { ok: false, error: `--interval-ms needs a positive integer of ms, got ${value}` };
				args.intervalMs = intervalMs;
			} else if (arg === "--manifest") args.manifest = value;
			else if (arg === "--branch") args.branch = value;
			else return { ok: false, error: `unknown argument ${arg}` };
			continue;
		}
		// F-18: a bare token reaching here under `gen` is a second bare
		// token after the action (values are consumed above); report it on
		// the unknown-action path, matching the pre-action scan.
		return {
			ok: false,
			error: args.command === "gen" ? `unknown gen action ${arg}` : `unknown argument ${arg}`,
		};
	}
	if (args.daemonNotify === true && args.command !== "sync")
		return { ok: false, error: "--daemon-notify only applies to sync" };
	if (args.command === "gen") {
		if (args.baseUrl !== undefined)
			return { ok: false, error: "--base-url does not apply to `gen`" };
		if (args.repo !== undefined) return { ok: false, error: "--repo does not apply to `gen`" };
		if (args.branch !== undefined) return { ok: false, error: "--branch does not apply to `gen`" };
		if (args.manifest !== undefined)
			return { ok: false, error: "--manifest does not apply to `gen`" };
		if (args.all === true) return { ok: false, error: "--all does not apply to `gen`" };
		if (args.once === true) return { ok: false, error: "--once does not apply to `gen`" };
		if (args.intervalMs !== undefined)
			return { ok: false, error: "--interval-ms does not apply to `gen`" };
		if (
			args.json &&
			args.genAction !== "status" &&
			args.genAction !== "verify" &&
			args.genAction !== "status-view"
		)
			return {
				ok: false,
				error: "--json only applies to `gen status`, `gen verify`, or `gen status-view`",
			};
	}
	const genStart =
		args.command === "gen" &&
		(args.genAction === "bootstrap" ||
			args.genAction === "apply" ||
			args.genAction === "status-view");
	if (args.repoRoot !== undefined && !genStart)
		return {
			ok: false,
			error: "--repo-root only applies to `gen bootstrap`, `gen apply` and `gen status-view`",
		};
	if (args.against !== undefined && !(args.command === "gen" && args.genAction === "verify"))
		return { ok: false, error: "--against only applies to `gen verify`" };
	if (args.command === "gen" && args.genAction === "verify" && args.against === undefined)
		return { ok: false, error: "gen verify needs --against <full-build db path>" };
	if (
		(args.repoHead !== undefined || args.out !== undefined) &&
		!(args.command === "gen" && args.genAction === "status-view")
	)
		return { ok: false, error: "--repo-head and --out only apply to `gen status-view`" };
	if (args.repoHead !== undefined && !/^[0-9a-f]{40}$/.test(args.repoHead))
		return { ok: false, error: "--repo-head needs a full 40-hex commit sha" };
	if (
		(args.base !== undefined || args.head !== undefined) &&
		!(args.command === "gen" && args.genAction === "apply")
	)
		return { ok: false, error: "--base and --head only apply to `gen apply`" };
	if (args.command === "gen" && args.genAction === "apply") {
		if (args.base === undefined || !/^[0-9a-fA-F]{4,40}$/.test(args.base))
			return { ok: false, error: "--base needs a commit sha (4-40 hex)" };
		args.base = args.base.toLowerCase();
		if (args.head === undefined || !/^[0-9a-fA-F]{4,40}$/.test(args.head))
			return { ok: false, error: "--head needs a commit sha (4-40 hex)" };
		args.head = args.head.toLowerCase();
	}
	const daemonStart = args.command === "daemon" && args.daemonAction === "start";
	if (args.once === true && !daemonStart)
		return { ok: false, error: "--once only applies to `daemon start`" };
	if (args.intervalMs !== undefined && !daemonStart)
		return { ok: false, error: "--interval-ms only applies to `daemon start`" };
	if (args.all === true && args.command !== "sync")
		return { ok: false, error: "--all only applies to sync" };
	if (
		args.manifest !== undefined &&
		args.all !== true &&
		args.command !== "reconcile" &&
		!daemonStart
	)
		return { ok: false, error: "--manifest only applies with --all" };
	if (args.manifest !== undefined && args.manifest.trim() === "")
		return { ok: false, error: "--manifest needs a path" };
	if (args.all === true && args.repo !== undefined)
		return { ok: false, error: "--all conflicts with --repo" };
	if (args.command === "reconcile" && args.manifest !== undefined && args.repo !== undefined)
		return { ok: false, error: "--manifest conflicts with --repo" };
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
	// Scrub URL userinfo (embed-config URLs can carry credentials).
	text = text.replace(/(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1***@");
	// F-18: scrub header-style secrets embed/network errors may echo
	// (not URL userinfo): Authorization/Bearer and api-key values, plus
	// any env-configured embed token value.
	for (const v of [
		(deps.env ?? process.env).ULTRATHINK_EMBED_TOKEN,
		(deps.env ?? process.env).HF_TOKEN,
	]) {
		if (v) text = text.split(v).join("***");
	}
	text = text
		// F-30: quoted values may contain spaces (JSON bodies echoing
		// `"api_key": "secret with space"`): scrub to the closing quote
		// first so no tail of a spaced secret survives in the error line.
		.replace(
			/(\b(?:Authorization|x-api-key|api-key|apikey|api_key|api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*)(["'])[^"']*?\2/gi,
			"$1***",
		)
		.replace(/(\bBearer\s+["']?)[^\s"']+/gi, "$1***")
		.replace(/(\bAuthorization["']?\s*[:=]\s*["']?(?:Bearer\s+["']?)?)[^\s,;"']+/gi, "$1***")
		.replace(/(\b(?:x-api-key|api-key|apikey|api_key)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi, "$1***")
		.replace(
			/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi,
			"$1***",
		);
	// F-118: strip ANSI/C0-C1/bidi controls (via oneLine) so crafted error
	// text cannot inject terminal escapes or forged lines.
	return oneLine(text).replace(/\s+/g, " ").trim().slice(0, 500);
}

/** F-121: one safe line for untrusted text printed in non-JSON mode: strip ANSI/C0-C1/bidi controls. */
function oneLine(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function usageError(deps: KbCliDeps, error: string): number {
	const stderr = deps.stderr ?? deps.stdout;
	stderr(`${USAGE}\nultrathink-kb: ${error}\n`);
	return 2;
}

function runStatus(deps: KbCliDeps, args: ParsedArgs, dir: string, git: GitInfo | null): number {
	const status = computeStatus(dir, git);
	const state = readState(dir);
	const registry = readRegistryState(dir);
	const docCount = listLocalDocs(dir).length;
	const repos = registry !== null ? registry.repos : (state?.repos ?? null);
	if (args.json) {
		deps.stdout(`${JSON.stringify({ status, dir, state, repos, docCount, git })}\n`);
		return 0;
	}
	const lines = [
		`status: ${status}`,
		`dir: ${dir}`,
		`repo: ${state?.repo || "-"}`,
		`branch: ${state?.branch || "-"}`,
		`headSha: ${state?.headSha || "-"}`,
		`builtAt: ${state?.builtAt || "-"}`,
		`source: ${state?.source || "-"}`,
		`docCount: ${registry !== null ? registry.docCount : docCount}`,
	];
	if (registry !== null) lines.push(`repos: ${registry.repos.length}`);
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
		// Best-effort manual-kick trigger: a running daemon rebuilds on its next
		// poll. notifyDaemon never throws, so a kick can never fail the sync.
		if (args.daemonNotify === true) notifyDaemon(dir, deps.now);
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

type ManifestLoad =
	| { entries: { repo: string; branch: string | null | undefined }[] }
	| { error: string };

function loadManifest(manifestPath: string): ManifestLoad {
	let raw: string;
	try {
		raw = readFileSync(manifestPath, "utf8");
	} catch {
		return { error: `could not read manifest ${manifestPath}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { error: `manifest ${manifestPath} is not valid JSON` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return { error: `manifest ${manifestPath} must be an object with a repos array` };
	const rawRepos = "repos" in parsed ? parsed.repos : undefined;
	if (!Array.isArray(rawRepos) || rawRepos.length === 0)
		return { error: `manifest ${manifestPath} must list at least one repo under repos` };
	const entries: { repo: string; branch: string | null | undefined }[] = [];
	const seenRepos = new Set<string>();
	for (const [i, item] of rawRepos.entries()) {
		if (typeof item !== "object" || item === null || Array.isArray(item))
			return { error: `manifest entry ${i} is not an object` };
		const repo = "repo" in item ? item.repo : undefined;
		const branch = "branch" in item ? item.branch : undefined;
		if (typeof repo !== "string" || !REPO_PATTERN.test(repo))
			return { error: `manifest entry ${i} has invalid repo: expected org/name` };
		if (seenRepos.has(repo)) continue;
		seenRepos.add(repo);
		if (branch === null || branch === undefined) {
			entries.push({ repo, branch });
			continue;
		}
		if (
			typeof branch !== "string" ||
			branch.trim() === "" ||
			branch.startsWith("-") ||
			/\s/.test(branch)
		)
			return { error: `manifest entry ${i} (${repo}) has an invalid branch` };
		entries.push({ repo, branch });
	}
	return { entries };
}

async function runSyncAll(deps: KbCliDeps, args: ParsedArgs, dir: string) {
	const manifestPath = resolve(
		deps.cwd ?? process.cwd(),
		args.manifest ?? join("kb", "repos.json"),
	);
	const loaded = loadManifest(manifestPath);
	if ("error" in loaded) return usageError(deps, loaded.error);
	const repos: { repo: string; branch?: string }[] = [];
	const skipped: string[] = [];
	for (const entry of loaded.entries) {
		if (entry.branch === null) skipped.push(entry.repo);
		else repos.push({ repo: entry.repo, branch: entry.branch ?? undefined });
	}
	const baseUrl = args.baseUrl ?? DEFAULT_KB_BASE_URL;
	const stderr = deps.stderr ?? deps.stdout;
	let result: SyncAllKbResult;
	if (repos.length === 0) {
		result = {
			dir,
			synced: [],
			failed: [],
			docCount: readRegistryState(dir)?.docCount ?? 0,
		};
	} else {
		try {
			result = await syncAllKb({
				fetch: deps.fetch ?? defaultFetch,
				run: deps.run,
				dir,
				baseUrl,
				repos,
				branch: args.branch,
				cwd: deps.cwd,
				env: deps.env,
				now: deps.now,
			});
		} catch (error) {
			stderr(`ultrathink-kb: ${errorLine(deps, error)}\n`);
			return 1;
		}
	}
	if (args.json) {
		deps.stdout(
			`${JSON.stringify({
				status: result.failed.length > 0 ? "failed" : "synced",
				dir: result.dir,
				docCount: result.docCount,
				synced: result.synced,
				failed: result.failed,
				skipped,
			})}\n`,
		);
	} else {
		for (const entry of result.synced)
			deps.stdout(`synced ${entry.docCount} docs for ${entry.repo} into ${entry.dir}\n`);
		for (const repo of skipped) deps.stdout(`skipped ${repo} (no branch in manifest)\n`);
		for (const entry of result.failed)
			stderr(`ultrathink-kb: sync failed for ${entry.repo}: ${errorLine(deps, entry.error)}\n`);
		deps.stdout(
			`sync --all: ${result.synced.length} synced, ${result.failed.length} failed, ${skipped.length} skipped, ${result.docCount} docs in ${dir}\n`,
		);
	}
	if (result.synced.length > 0 && args.daemonNotify === true) notifyDaemon(dir, deps.now);
	return result.failed.length > 0 ? 1 : 0;
}

const defaultFetch: KbFetch = (url, init) => fetch(url, init);

function formatDaemonLastRun(
	lastRun: {
		at: string;
		ok: boolean;
		buildSha: string;
		model: string;
		chunkCount: number;
		docCount: number;
		durationMs: number;
		error?: string;
	} | null,
): string {
	if (lastRun === null) return "never";
	if (!lastRun.ok) return `fail ${lastRun.error ?? "unknown error"} at ${lastRun.at}`;
	return (
		`ok ${lastRun.buildSha || "unknown"} (${lastRun.model || "unknown model"}, ` +
		`${lastRun.chunkCount} chunks, ${lastRun.docCount} docs, ${lastRun.durationMs}ms) at ${lastRun.at}`
	);
}

/**
 * Daemon presync wiring: only when a manifest is explicitly named with
 * `--manifest`, sync every manifest repo before each build cycle, mirroring
 * the `sync --all` deps. Returns undefined when no manifest is named,
 * leaving build-only behavior unchanged (no auto-discovery of
 * `kb/repos.json` from cwd: the resolved KB dir can fall back to the shared
 * cross-checkout KB, so an untrusted checkout must not be able to poison it
 * by running a bare `daemon start`). The manifest is re-read each cycle so
 * edits apply without a restart. Manifest load errors and per-repo sync
 * failures throw, so the daemon logs `presync-fail` and builds on
 * last-known docs (fail-open). The changed total sums the additive per-repo
 * changed/removed doc lists when present, else 0.
 */
function daemonPresync(deps: KbCliDeps, args: ParsedArgs, dir: string) {
	if (args.manifest === undefined) return undefined;
	const cwd = deps.cwd ?? process.cwd();
	const manifestPath = resolve(cwd, args.manifest);
	return async () => {
		const loaded = loadManifest(manifestPath);
		if ("error" in loaded) throw new Error(loaded.error);
		const repos: { repo: string; branch?: string }[] = [];
		for (const entry of loaded.entries) {
			if (entry.branch !== null)
				repos.push({ repo: entry.repo, branch: entry.branch ?? undefined });
		}
		if (repos.length === 0) return { changedDocs: 0 };
		const result = await syncAllKb({
			fetch: deps.fetch ?? defaultFetch,
			run: deps.run,
			dir,
			baseUrl: args.baseUrl ?? DEFAULT_KB_BASE_URL,
			repos,
			branch: args.branch,
			cwd: deps.cwd,
			env: deps.env,
			now: deps.now,
		});
		if (result.failed.length > 0) {
			throw new Error(
				`presync sync failed for ${result.failed.map((entry) => entry.repo).join(", ")}`,
			);
		}
		let changedDocs = 0;
		for (const entry of result.synced) {
			const changed = entry as {
				changedDocs?: readonly string[];
				removedDocs?: readonly string[];
			};
			changedDocs += (changed.changedDocs?.length ?? 0) + (changed.removedDocs?.length ?? 0);
		}
		return { changedDocs };
	};
}

async function runDaemon(deps: KbCliDeps, args: ParsedArgs, dir: string): Promise<number> {
	const action = args.daemonAction ?? "status";
	if (action === "status") {
		const report = daemonStatus(dir, { now: deps.now });
		if (args.json) {
			deps.stdout(
				`${JSON.stringify({
					daemon: {
						running: report.running,
						holder: report.holder,
						parked: report.parked,
						parkedReason: report.parkedReason,
						lastRun: report.lastRun,
						nextRunAt: report.nextRunAt,
						intervalMs: report.intervalMs,
					},
					serving: report.serving,
					servingLine: report.servingLine,
				})}\n`,
			);
			return 0;
		}
		const lines = [
			`daemon: ${report.running ? "running" : "stopped"}`,
			`holder: ${report.holder || "-"}`,
			`parked: ${report.parked ? `yes (${report.parkedReason})` : "no"}`,
			`lastRun: ${formatDaemonLastRun(report.lastRun)}`,
			`nextRun: ${report.nextRunAt ?? (report.parked ? "parked" : "-")}`,
			`serving: ${report.servingLine}`,
		];
		deps.stdout(`${lines.join("\n")}\n`);
		return 0;
	}
	if (action === "stop") {
		const result = stopSupervisedDaemon(dir, { now: deps.now });
		if (result.action === "not-running") deps.stdout(`daemon: not running (${result.lockPath})\n`);
		else if (result.action === "stopping")
			deps.stdout(`daemon: stopping pid ${result.pid ?? "unknown"} (${result.lockPath})\n`);
		else
			deps.stdout(
				`daemon: reclaimed stale lock (pid ${result.pid ?? "unknown"}) at ${result.lockPath}\n`,
			);
		return 0;
	}
	const intervalMs = args.intervalMs ?? DAEMON_DEFAULT_INTERVAL_MS;
	const stderr = deps.stderr ?? deps.stdout;
	const presync = daemonPresync(deps, args, dir);
	let daemon: Daemon;
	try {
		daemon = new Daemon({
			dir,
			...(presync !== undefined ? { presync } : {}),
			build: () =>
				defaultDaemonBuild(dir, {
					repoRoot: deps.cwd ?? process.cwd(),
					env: deps.env,
					now: deps.now,
				}),
			intervalMs,
			now: deps.now,
			log: (event) => stderr(`${JSON.stringify(event)}\n`),
		});
		daemon.start({ runNow: args.once !== true });
	} catch (error) {
		if (error instanceof DaemonLockError) {
			stderr(`ultrathink-kb: ${errorLine(deps, error)}\n`);
			return 1;
		}
		stderr(`ultrathink-kb: daemon start failed: ${errorLine(deps, error)}\n`);
		return 1;
	}
	if (args.once === true) {
		const outcome = await daemon.runOnce();
		daemon.stop();
		if (outcome.outcome === "ok") {
			deps.stdout(
				`daemon: ran once ok ${outcome.result.buildSha || "unknown"} ` +
					`(${outcome.result.model || "unknown model"}, ${outcome.result.chunkCount} chunks, ` +
					`${outcome.result.docCount} docs)\n`,
			);
			return 0;
		}
		if (outcome.outcome === "skipped-locked") {
			stderr(`ultrathink-kb: build skipped, locked by ${outcome.holder || "unknown holder"}\n`);
			return 1;
		}
		const reason =
			outcome.outcome === "failed"
				? outcome.error
				: outcome.outcome === "parked"
					? outcome.reason
					: "another build is already running";
		stderr(`ultrathink-kb: daemon run failed: ${errorLine(deps, reason)}\n`);
		return 1;
	}
	deps.stdout(`daemon: started (interval ${intervalMs}ms). Send SIGTERM to stop.\n`);
	await new Promise<void>((resolve) => {
		const shutdown = (): void => resolve();
		process.once("SIGINT", shutdown);
		process.once("SIGTERM", shutdown);
	});
	daemon.stop();
	return 0;
}
function formatManifestLine(manifest: GenerationManifest): string {
	const escalation = manifest.escalatedToFullBuild
		? ` (escalated to full build: ${manifest.escalationReason ?? "oversize"})`
		: "";
	return (
		`generation ${manifest.generation} for ${manifest.repo}: ${manifest.baseSha || "none"}..${manifest.headSha} ` +
		`(${manifest.counts.filesAfter} files, ${manifest.counts.chunksAfter} chunks, ${manifest.changedSet.length} changed)${escalation}\n`
	);
}

async function runGen(deps: KbCliDeps, args: ParsedArgs, dir: string): Promise<number> {
	const action = args.genAction ?? "status";
	if (action === "status") {
		let pointer: ReturnType<typeof readGenerationPointer>;
		try {
			pointer = readGenerationPointer(dir);
		} catch (error) {
			if (error instanceof GenerationError) {
				(deps.stderr ?? deps.stdout)(`ultrathink-kb: gen status: ${errorLine(deps, error)}\n`);
				return 1;
			}
			throw error;
		}
		if (args.json) {
			deps.stdout(`${JSON.stringify(pointer)}\n`);
			return 0;
		}
		if (pointer === null) {
			deps.stdout(`generations: none in ${dir}\n`);
			return 0;
		}
		const lines = [
			`repo: ${pointer.repo}`,
			`currentGeneration: ${pointer.currentGeneration}`,
			`headSha: ${pointer.headSha}`,
			`updatedAt: ${pointer.updatedAt}`,
			...pointer.generations.map(
				(entry) =>
					`gen ${entry.generation}: ${entry.headSha} ${entry.bundleFile}${entry.pruned === true ? " (pruned)" : ""}`,
			),
		];
		deps.stdout(`${lines.join("\n")}\n`);
		return 0;
	}
	if (action === "status-view") {
		let built: ReturnType<typeof buildStatusView>;
		try {
			built = buildStatusView(dir, { repoRoot: args.repoRoot, repoHead: args.repoHead });
		} catch (error) {
			// Corrupt generations pointer is a failure, never the synthetic
			// empty view: no --json/--out output, exit 1.
			(deps.stderr ?? deps.stdout)(`ultrathink-kb: gen status-view: ${errorLine(deps, error)}\n`);
			return 1;
		}
		if (built === null) {
			// F-122: honour --out/--json on the no-generations path by falling
			// through with a synthetic empty view (same anchored --out write
			// and JSON printing as the built path); plain text is unchanged.
			built = {
				view: {
					repo: "",
					dir,
					currentGeneration: -1,
					indexedHead: "",
					repoHead:
						args.repoHead !== undefined && /^[0-9a-f]{40}$/.test(args.repoHead)
							? args.repoHead
							: null,
					lagCommits: null,
					updatedAt: "",
					generations: [],
					lastDrift: null,
					lastReconciliation: null,
					quarantinedGenerations: [],
				},
				markdown: `generations: none in ${oneLine(dir)}\n`,
			};
		}
		if (args.out !== undefined) {
			const outPath = resolvePath(args.out);
			// Refuse any symlinked parent component: a planted link must not
			// redirect the write outside the directory the caller named. Where
			// O_NOFOLLOW is unavailable (e.g. Windows) fall back to O_EXCL
			// alone below instead of refusing --out entirely.
			// F-99: a missing/unreadable ancestor is a refusal, not a pass:
			// continuing the walk on ENOENT let a missing-then-swapped
			// component redirect the later open undetected.
			// Canonicalise the caller-named parent instead of refusing every
			// symlinked ancestor (F-108: /tmp -> private/tmp on macOS, symlinked
			// $HOME tmpdirs are legitimate explicit paths). The anchored walk
			// below then uses canonical components with O_NOFOLLOW, so a
			// component swapped to a symlink after canonicalisation is refused.
			let canonicalParent: string;
			try {
				canonicalParent = realpathSync(dirname(outPath));
				if (!lstatSync(canonicalParent).isDirectory()) throw new Error("not a directory");
			} catch {
				(deps.stderr ?? deps.stdout)(
					`ultrathink-kb: --out ${oneLine(args.out)} parent directory is missing or unreadable; refusing\n`,
				);
				return 1;
			}
			// Single O_EXCL|O_NOFOLLOW open: no exists/stat pre-check to race,
			// and a symlink planted at --out (dangling or live) is refused
			// instead of followed. Refuse to silently overwrite anything.
			const flags =
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
			let fd: number;
			// Anchor creation to an opened parent-dir fd (via /proc/self/fd on
			// Linux) so a symlinked parent swapped in after the check above
			// cannot redirect the write; fall back to the plain path when
			// dir-fd anchoring is unavailable.
			let parentFd: number | undefined;
			try {
				// F-73: anchor component-by-component from "/" via
				// /proc/self/fd so an intermediate component swapped after
				// the lstat check cannot redirect the anchored open.
				const dirFlags =
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0);
				parentFd = openSync("/", dirFlags);
				for (const part of canonicalParent.split("/").filter((p) => p !== "")) {
					const next = openSync(join(`/proc/self/fd/${parentFd}`, part), dirFlags);
					closeSync(parentFd);
					parentFd = next;
				}
				if (!existsSync(`/proc/self/fd/${parentFd}`)) {
					closeSync(parentFd);
					parentFd = undefined;
				}
			} catch (error) {
				if (parentFd !== undefined) {
					try {
						closeSync(parentFd);
					} catch {
						// Already closed in the walk.
					}
					parentFd = undefined;
				}
				if (error instanceof Error && "code" in error && error.code === "ELOOP") {
					(deps.stderr ?? deps.stdout)(
						`ultrathink-kb: --out ${oneLine(args.out)} has a symlinked parent component; refusing\n`,
					);
					return 1;
				}
				// No /proc anchoring (non-Linux): fall back to the checked path.
			}
			try {
				if (parentFd === undefined || !existsSync(`/proc/self/fd/${parentFd}`)) {
					// F-114: no /proc anchoring (macOS/Windows): checked-path
					// fallback like generations writeJsonAtomic - re-verify the
					// canonical parent is a real directory, then O_EXCL|O_NOFOLLOW.
					const pst = lstatSync(canonicalParent);
					if (pst.isSymbolicLink() || !pst.isDirectory())
						throw new Error(`--out ${oneLine(args.out)} parent is not a directory; refusing`);
					fd = openSync(join(canonicalParent, basename(outPath)), flags);
				} else fd = openSync(join(`/proc/self/fd/${parentFd}`, basename(outPath)), flags);
				try {
					const bytes = Buffer.from(built.markdown, "utf8");
					let offset = 0;
					while (offset < bytes.length) {
						const written = writeSync(fd, bytes, offset, bytes.length - offset);
						// F-114: a zero/short write must fail, not spin forever.
						if (written <= 0) throw new Error("short write to --out file");
						offset += written;
					}
					closeSync(fd);
					fd = -1;
				} catch (writeError) {
					if (fd >= 0) {
						try {
							closeSync(fd);
						} catch {
							// Already closed; still unlink below.
						}
						fd = -1;
					}
					// F-114: remove the partial file so later runs do not
					// refuse it as pre-existing.
					try {
						rmSync(
							parentFd !== undefined
								? join(`/proc/self/fd/${parentFd}`, basename(outPath))
								: outPath,
							{ force: true },
						);
					} catch {
						// Best effort: the write error propagates either way.
					}
					if (parentFd !== undefined) {
						try {
							closeSync(parentFd);
						} catch {
							// Already closed.
						}
						parentFd = undefined;
					}
					throw writeError;
				}
				if (parentFd !== undefined) {
					closeSync(parentFd);
					parentFd = undefined;
				}
			} catch (error) {
				if (parentFd !== undefined) {
					try {
						closeSync(parentFd);
					} catch {
						// Already closed with fd above.
					}
				}
				if (
					error instanceof Error &&
					"code" in error &&
					(error.code === "EEXIST" || error.code === "ELOOP")
				) {
					(deps.stderr ?? deps.stdout)(
						`ultrathink-kb: --out ${oneLine(args.out)} already exists (or is a symlink); refusing to overwrite it\n`,
					);
					return 1;
				}
				(deps.stderr ?? deps.stdout)(
					`ultrathink-kb: could not write --out ${oneLine(args.out)}: ${errorLine(deps, error)}\n`,
				);
				return 1;
			}
		}
		deps.stdout(args.json ? `${JSON.stringify(built.view, null, "\t")}\n` : built.markdown);
		return 0;
	}
	const stderr = deps.stderr ?? deps.stdout;
	const repoRoot = args.repoRoot ?? deps.cwd ?? process.cwd();
	// Validate cheap inputs before resolving embed config, so config/network
	// errors never mask usage/checkout errors and no embed client is built
	// for a doomed invocation.
	if (!existsSync(repoRoot)) {
		stderr(`ultrathink-kb: gen ${action}: repoRoot ${repoRoot} does not exist\n`);
		return 1;
	}
	if (
		action === "apply" &&
		(args.base === undefined ||
			!/^[0-9a-fA-F]{4,40}$/.test(args.base) ||
			args.head === undefined ||
			!/^[0-9a-fA-F]{4,40}$/.test(args.head))
	)
		return usageError(deps, "gen apply needs --base and --head commit shas");
	// F-123: validate cheap verify inputs before resolving embed config so
	// a missing --against DB reports exit 1, not an embed-config exit.
	if (action === "verify") {
		const against = args.against;
		if (against === undefined) return usageError(deps, "gen verify needs --against <db path>");
		if (!existsSync(against)) {
			stderr(`ultrathink-kb: gen verify failed: --against ${oneLine(against)} does not exist\n`);
			return 1;
		}
	}
	let embed: EmbedClient;
	try {
		embed = deps.embedClient ?? createEmbedClient(resolveEmbedConfig(deps.env ?? process.env));
	} catch (error) {
		stderr(`ultrathink-kb: ${errorLine(deps, error)}\n`);
		return 1;
	}
	try {
		if (action === "bootstrap") {
			const manifest = await bootstrapGenerations(dir, repoRoot, {
				embed,
				now: deps.now,
			});
			deps.stdout(formatManifestLine(manifest));
			return 0;
		}
		if (action === "verify") {
			const against = args.against;
			if (against === undefined) return usageError(deps, "gen verify needs --against <db path>");
			if (!existsSync(against)) {
				stderr(`ultrathink-kb: gen verify failed: --against ${oneLine(against)} does not exist\n`);
				return 1;
			}
			let bundle: string | null;
			try {
				bundle = currentBundlePathForVerify(dir);
			} catch (error) {
				stderr(`ultrathink-kb: gen verify failed: ${errorLine(deps, error)}\n`);
				return 1;
			}
			if (bundle === null) {
				stderr(`ultrathink-kb: gen verify failed: no generations in ${dir}\n`);
				return 1;
			}
			// F-127: reject non-live current entries up front, before probes.
			try {
				const ptr = readGenerationPointer(dir);
				const cur = ptr?.generations.find((e) => e.generation === ptr.currentGeneration);
				if (cur === undefined || !isLiveGenerationEntry(cur)) {
					stderr(`ultrathink-kb: gen verify failed: current generation is not live in ${dir}\n`);
					return 1;
				}
			} catch (error) {
				stderr(`ultrathink-kb: gen verify failed: ${errorLine(deps, error)}\n`);
				return 1;
			}
			// F-69: gate both DBs on safe-regular-file before any SQLite open.
			if (!isSafeSqliteDbFile(bundle) || !isSafeSqliteDbFile(against)) {
				stderr(
					`ultrathink-kb: gen verify failed: --against and the current bundle must be regular files (not symlinks/FIFOs/devices) within the size limit\n`,
				);
				return 1;
			}
			{
				const bundleStat = lstatSync(bundle);
				const againstStat = lstatSync(against);
				let sameRealPath = false;
				try {
					sameRealPath = realpathSync(bundle) === realpathSync(against);
				} catch {
					// Lexical/dev-ino checks above still apply.
				}
				if (
					resolvePath(bundle) === resolvePath(against) ||
					sameRealPath ||
					(bundleStat.dev === againstStat.dev && bundleStat.ino === againstStat.ino)
				) {
					stderr(
						`ultrathink-kb: gen verify failed: --against must be a different file from the current bundle (independent full-build DB required)\n`,
					);
					return 1;
				}
			}
			stderr(
				`ultrathink-kb: warning: --against ${oneLine(against)} will be parsed in-process by SQLite; only verify databases from a trusted source\n`,
			);
			let report: Awaited<ReturnType<typeof verifyEquivalence>>;
			try {
				report = await verifyEquivalence({
					dbA: bundle,
					dbB: against,
					embed,
					chainDir: dir,
				});
			} catch (error) {
				stderr(`ultrathink-kb: gen verify failed: ${errorLine(deps, error)}\n`);
				return 1;
			}
			if (args.json) {
				deps.stdout(`${JSON.stringify(report, null, "\t")}\n`);
			} else {
				const lines = [
					`verdict: ${report.verdict}`,
					`structural: ${report.structural.ok ? "ok" : "FAILED"}`,
					`accounting: ${report.accounting.ok ? "ok" : "FAILED"}`,
					`exact: ${report.exact.ok ? "ok" : `FAILED (${report.exact.differingFiles.length} differing files, ${report.exact.filesOnlyInA.length + report.exact.filesOnlyInB.length} one-sided files)`}`,
					`probes: mean overlap ${report.meanProbeOverlap.toFixed(4)}, min ${report.minProbeOverlap.toFixed(4)} over ${report.probes.length} probes`,
					`chain: ${report.chain === null ? "not checked" : report.chain.ok ? "ok" : `FAILED (${report.chain.problems.map((p) => oneLine(p)).join("; ")})`}`,
				];
				deps.stdout(`${lines.join("\n")}\n`);
			}
			return report.verdict === "EQUIVALENT" ? 0 : 1;
		}
		if (
			args.base === undefined ||
			!/^[0-9a-fA-F]{4,40}$/.test(args.base) ||
			args.head === undefined ||
			!/^[0-9a-fA-F]{4,40}$/.test(args.head)
		)
			return usageError(deps, "gen apply needs --base and --head commit shas");
		const manifest = await applyGeneration(
			dir,
			{
				repoRoot,
				baseSha: (args.base as string).toLowerCase(),
				headSha: (args.head as string).toLowerCase(),
			},
			{ embed, now: deps.now },
		);
		deps.stdout(formatManifestLine(manifest));
		return 0;
	} catch (error) {
		if (error instanceof GenerationLockError) {
			stderr(
				`ultrathink-kb: gen ${action} refused: lock ${error.lockPath} held by pid ${error.holderPid ?? "unknown"}\n`,
			);
			return 1;
		}
		if (error instanceof GenerationError) {
			stderr(`ultrathink-kb: gen ${action}: ${errorLine(deps, error)}\n`);
			return 1;
		}
		stderr(`ultrathink-kb: gen ${action} failed: ${errorLine(deps, error)}\n`);
		return 1;
	}
}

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

	if (args.command === "daemon") {
		return runDaemon(deps, args, dir);
	}
	if (args.command === "gen") {
		return runGen(deps, args, dir);
	}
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
		if (args.manifest !== undefined) return runSyncAll(deps, args, dir);
		if (readRegistryState(dir) !== null) {
			// Never single-repo sync over a multi-repo registry root.
			deps.stdout(
				`reconcile skipped: multi-repo KB in ${dir} is ${status}; run bin/ultrathink-kb sync --all --manifest kb/repos.json to refresh it\n`,
			);
			return 0;
		}
		return runSync(deps, args, dir);
	}
	if (args.command === "sync" && args.all === true) return runSyncAll(deps, args, dir);
	if (args.command === "sync" && readRegistryState(dir) !== null) {
		// Never single-repo sync over a multi-repo registry root: it would
		// overwrite the registry and delete every subdir doc as "removed".
		const stderr = deps.stderr ?? deps.stdout;
		stderr(
			`ultrathink-kb: refusing single-repo sync over multi-repo KB in ${dir}; ` +
				`run bin/ultrathink-kb sync --all --manifest kb/repos.json to refresh it\n`,
		);
		return 1;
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
