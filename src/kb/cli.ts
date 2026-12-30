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
 *   ultrathink-kb reingest [--dir <path>] [--base-url <url>] [--manifest <path>] [--beside <path>] [--previous <path>] [--poll-ms <ms>] [--timeout-ms <ms>] [--json]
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
 * `reingest` regenerates every manifest project through the fixed-English
 * generator instance into a beside store and swaps it in only when every
 * project passes the language gate (see reingest.ts).
 */
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { resolve as resolvePath } from "node:path";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { redactSecretShapes } from "../redact.ts";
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
import {
	createInstanceClient,
	type ReingestFetch,
	type ReingestProject,
	runReingest,
} from "./reingest.ts";

const USAGE =
	"usage: ultrathink-kb status [--dir path] [--json] | ultrathink-kb sync [--dir path] [--base-url url] [--repo org/name] [--branch name] [--daemon-notify] [--all] [--manifest path] | ultrathink-kb reconcile [--dir path] [--base-url url] [--repo org/name] [--branch name] [--manifest path] | ultrathink-kb daemon (start [--interval-ms ms] [--once] [--manifest path] | stop | status [--json]) [--dir path] | ultrathink-kb gen bootstrap [--dir path] [--repo-root path] | ultrathink-kb gen apply [--dir path] [--repo-root path] --base sha --head sha | ultrathink-kb gen status [--dir path] [--json] | ultrathink-kb gen verify [--dir path] --against path [--json] | ultrathink-kb gen status-view [--dir path] [--repo-root path] [--repo-head sha] [--out path] [--json] | ultrathink-kb reingest [--dir path] [--base-url url] [--manifest path] [--beside path] [--previous path] [--poll-ms ms] [--timeout-ms ms] [--json]";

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
	command: "status" | "sync" | "reconcile" | "daemon" | "gen" | "reingest";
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
	beside?: string;
	previous?: string;
	pollMs?: number;
	timeoutMs?: number;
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
	"--beside": true,
	"--previous": true,
	"--poll-ms": true,
	"--timeout-ms": true,
};

/** F-20: the one `--name=value` splitter shared by the gen pre-action scan and the main parse, so the two passes cannot diverge on `=`-forms (incl. values containing `=` or equalling an action name). */
function splitEqFlag(arg: string): { name: string; value: string } | null {
	const m = /^--([^=]+)=(.*)$/.exec(arg);
	return m === null ? null : { name: `--${m[1] as string}`, value: m[2] as string };
}

function parseArgs(argv: string[]): ParseOutcome {
	const [command, ...rest] = argv;
	if (
		command !== "status" &&
		command !== "sync" &&
		command !== "reconcile" &&
		command !== "daemon" &&
		command !== "gen" &&
		command !== "reingest"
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
		let sawJsonBeforeAction = false;
		let sawRepoRootBeforeAction = false;
		let sawBaseHeadBeforeAction = false;
		for (let i = 0; i < rest.length; i += 1) {
			const token = rest[i] as string;
			// F-19: `--` terminator: the next token (if any) is the action.
			if (token === "--") {
				actionIndex = i + 1;
				break;
			}
			if (token.startsWith("--")) {
				if (token.includes("=")) {
					const eq = splitEqFlag(token);
					if (eq === null) return { ok: false, error: `unknown argument ${token}` };
					const name = eq.name;
					const value = eq.value;
					// F-29: `=value` form of a boolean gen-inapplicable flag gets
					// the same message as the bare form, not "unknown argument".
					if (name === "--daemon-notify")
						return { ok: false, error: "--daemon-notify only applies to sync" };
					if (name === "--all" || name === "--once")
						return { ok: false, error: `${name} does not apply to \`gen\`` };
					if (name === "--json") return { ok: false, error: "--json does not take a value" };
					if (!(name in VALUE_FLAGS)) return { ok: false, error: `unknown argument ${name}` };
					if (!genValueFlags.includes(name))
						return { ok: false, error: `${name} does not apply to \`gen\`` };
					if (value === "" || value.startsWith("--"))
						return { ok: false, error: `${name} needs a value` };
					if (name === "--repo-root") sawRepoRootBeforeAction = true;
					if (name === "--base" || name === "--head") sawBaseHeadBeforeAction = true;
					continue;
				}
				if (token in VALUE_FLAGS) {
					if (!genValueFlags.includes(token))
						return { ok: false, error: `${token} does not apply to \`gen\`` };
					const next = rest[i + 1];
					if (next === undefined || next.startsWith("--"))
						return { ok: false, error: `${token} needs a value` };
					// F-18: a bare value equal to an action name is a value in
					// both passes (a dir literally named bootstrap/apply/status
					// is usable pre-action exactly as post-action); the action
					// is the first non-flag token after the consumed pair.
					if (token === "--repo-root") sawRepoRootBeforeAction = true;
					if (token === "--base" || token === "--head") sawBaseHeadBeforeAction = true;
					i += 1;
					continue;
				}
				if (token === "--json") {
					sawJsonBeforeAction = true;
					continue;
				}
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
		// F-20: validate a pre-action --json against the action here (same
		// message as the post-parse check) instead of only downstream.
		if (sawJsonBeforeAction && action !== "status")
			return { ok: false, error: "--json only applies to `gen status`" };
		// F-22: validate pre-action --repo-root/--base/--head here with the
		// same messages as the post-parse checks, instead of relying on
		// downstream checks after the gen-specific block.
		if (sawRepoRootBeforeAction && action === "status")
			return { ok: false, error: "--repo-root only applies to `gen bootstrap` and `gen apply`" };
		if (sawBaseHeadBeforeAction && action !== "apply")
			return { ok: false, error: "--base and --head only apply to `gen apply`" };
		flags = rest.filter(
			(_, i) => i !== actionIndex && !(rest[actionIndex - 1] === "--" && i === actionIndex - 1),
		);
	}
	for (let i = 0; i < flags.length; i++) {
		const arg = flags[i] as string;
		// F-19: `--` terminator with nothing after it is a no-op; a token
		// after it is an unexpected bare token (unknown gen action path).
		if (arg === "--") {
			// Trailing `--` is a no-op only under `gen` (whose pre-action
			// scan consumes the terminator); for non-gen commands it is an
			// unknown argument, as before, so malformed invocations exit 2.
			if (args.command !== "gen") return { ok: false, error: `unknown argument ${arg}` };
			const nxt = flags[i + 1];
			if (nxt !== undefined)
				return {
					ok: false,
					error: `unknown argument ${nxt}`,
				};
			continue;
		}
		const eqForm = splitEqFlag(arg);
		if (eqForm !== null) {
			const name = eqForm.name;
			const value = eqForm.value;
			if (name === "--daemon-notify" && args.command === "gen")
				return { ok: false, error: "--daemon-notify only applies to sync" };
			if ((name === "--all" || name === "--once") && args.command === "gen")
				return { ok: false, error: `${name} does not apply to \`gen\`` };
			if (name === "--all" || name === "--once" || name === "--json" || name === "--daemon-notify")
				return { ok: false, error: `${name} does not take a value` };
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
			else if (name === "--beside") args.beside = value;
			else if (name === "--previous") args.previous = value;
			else if (name === "--poll-ms") {
				const pollMs = Number(value);
				if (!Number.isInteger(pollMs) || pollMs <= 0)
					return { ok: false, error: `--poll-ms needs a positive integer of ms, got ${value}` };
				args.pollMs = pollMs;
			} else if (name === "--timeout-ms") {
				const timeoutMs = Number(value);
				if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
					return { ok: false, error: `--timeout-ms needs a positive integer of ms, got ${value}` };
				args.timeoutMs = timeoutMs;
			} else return { ok: false, error: `unknown argument ${name}` };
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
			else if (arg === "--beside") args.beside = value;
			else if (arg === "--previous") args.previous = value;
			else if (arg === "--poll-ms") {
				const pollMs = Number(value);
				if (!Number.isInteger(pollMs) || pollMs <= 0)
					return { ok: false, error: `--poll-ms needs a positive integer of ms, got ${value}` };
				args.pollMs = pollMs;
			} else if (arg === "--timeout-ms") {
				const timeoutMs = Number(value);
				if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
					return { ok: false, error: `--timeout-ms needs a positive integer of ms, got ${value}` };
				args.timeoutMs = timeoutMs;
			} else return { ok: false, error: `unknown argument ${arg}` };
			continue;
		}
		// F-18: a bare token reaching here under `gen` is a second bare
		// token after the action (values are consumed above); report it on
		// the unknown-action path, matching the pre-action scan.
		return {
			ok: false,
			error: `unknown argument ${arg}`,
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
		if (args.base === undefined || !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(args.base))
			return { ok: false, error: "--base needs a full commit sha (40 or 64 hex)" };
		args.base = args.base.toLowerCase();
		if (args.head === undefined || !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(args.head))
			return { ok: false, error: "--head needs a full commit sha (40 or 64 hex)" };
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
		args.command !== "reingest" &&
		!daemonStart
	)
		return { ok: false, error: "--manifest only applies with --all" };
	if (args.manifest !== undefined && args.manifest.trim() === "")
		return { ok: false, error: "--manifest needs a path" };
	if (
		(args.beside !== undefined ||
			args.previous !== undefined ||
			args.pollMs !== undefined ||
			args.timeoutMs !== undefined) &&
		args.command !== "reingest"
	)
		return {
			ok: false,
			error: "--beside, --previous, --poll-ms and --timeout-ms only apply to `reingest`",
		};
	if (args.command === "reingest" && args.repo !== undefined)
		return { ok: false, error: "--repo does not apply to `reingest`" };
	if (args.command === "reingest" && args.branch !== undefined)
		return { ok: false, error: "--branch does not apply to `reingest`" };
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

/** F-19: config harvested for error scrubbing is loaded once per cwd per process, not re-read on every error line. F-20: bounded (oldest evicted) so distinct cwds/rotations cannot leak entries forever on a long-lived daemon. */
const configCredCache = new Map<string, ReturnType<typeof loadConfig>>();
const CONFIG_CRED_CACHE_MAX = 16;
/** F-21: oversize identities are cacheable (dev/ino/size/mtime/ctime, no per-call nonce) so config/blocked-harvest caches hit; ctime changes on any content/metadata rewrite, so a swapped oversize file never reuses the prior identity. */
const blockedHarvestCache = new Map<string, string[]>();
const BLOCKED_HARVEST_CACHE_MAX = 16;
/** F-31/F-32: last content-hash identity per config path keyed by cheap fstat tuple, so unchanged files are not re-read/re-hashed (up to 16MiB) on every error line. Oversize/unstable/non-regular identities are never memoised (see call site). */
const configIdentityMemo = new Map<string, { tuple: string; id: string }>();
/** Identity for one config source without blocking on non-regular files: O_NONBLOCK fd-bound fstat + bounded read/hash for regular files; non-regular (FIFO/device) is reported blocked so loadConfig is skipped rather than risking a hang on the error path. */
function configSourceIdentity(p: string): { id: string; blocked: boolean } {
	let fd: number | undefined;
	try {
		// F-18: O_NOFOLLOW + a dynamically bounded read from the fd (not
		// the stale fstat size snapshot): a file growing/shrinking after
		// fstat cannot bypass the 1MiB cap or leave zero-filled tail
		// bytes in the hash. A post-read fstat mismatch marks the
		// identity blocked so loadConfig is skipped this call instead of
		// caching a torn snapshot.
		// F-16: follow a final-component symlink instead of O_NOFOLLOW:
		// the fd binds to the resolved target (fstat + bounded read on
		// the fd, regular-file check), so rotating/replacing a symlinked
		// config changes the content hash below. O_NOFOLLOW made every
		// symlink a constant `:missing` identity and the cached config
		// (and its harvested secrets) went stale indefinitely.
		fd = openSync(p, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile())
			return {
				id: `${p}:not-regular:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
				blocked: true,
			};
		// F-19/F-18: oversize identity must not be content-free fstat
		// (stale size/mtime collide across different oversize contents);
		// the dev/ino/size/mtime/ctime tuple binds it, and ctime changes
		// on any rewrite, so a swapped oversize file never reuses the
		// prior identity. F-29: no per-call nonce — a nonced id can never
		// hit configCredCache/blockedHarvestCache, forcing a reload and
		// a rescan of the blocked source on every error line.
		if (st.size > 16 * 1024 * 1024)
			return {
				id: `${p}:large:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
				blocked: true,
			};
		const chunks: Buffer[] = [];
		const hash = createHash("sha256");
		let hashing = false;
		const buf = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			let n: number;
			try {
				n = readSync(fd, buf, 0, buf.length, null);
			} catch (error) {
				const code = (error as { code?: string })?.code;
				if (code === "EAGAIN" || code === "EWOULDBLOCK")
					return { id: `${p}:blocked-eagain`, blocked: true };
				throw error;
			}
			if (n === 0) break;
			if (n < 0) return { id: `${p}:blocked-read`, blocked: true };
			total += n;
			// F-16: past the in-memory size, stream-hash the whole file
			// (identity bound to content, not size/mtime/ino); past a
			// hard cap, block the load this call rather than hash unbounded.
			if (total > 16 * 1024 * 1024)
				return {
					id: `${p}:large:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
					blocked: true,
				};
			if (hashing) hash.update(buf.subarray(0, n));
			else if (total > 1024 * 1024) {
				hashing = true;
				for (const c of chunks) hash.update(c);
				chunks.length = 0;
				hash.update(buf.subarray(0, n));
			} else chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		const after = fstatSync(fd);
		if (
			after.dev !== st.dev ||
			after.ino !== st.ino ||
			after.size !== st.size ||
			after.mtimeMs !== st.mtimeMs
		)
			return { id: `${p}:unstable:${after.size}:${after.mtimeMs}:${after.ino}`, blocked: true };
		return {
			id: `${p}:${hashing ? hash.digest("hex") : createHash("sha256").update(Buffer.concat(chunks)).digest("hex")}`,
			blocked: false,
		};
	} catch (error) {
		// Only ENOENT is a missing file. Permission/ELOOP/other failures
		// are blocked (loadConfig skipped this call) with an error-coded
		// identity, never the constant `:missing` cache key.
		const code = (error as { code?: string })?.code;
		if (code === "ENOENT") return { id: `${p}:missing`, blocked: false };
		return { id: `${p}:error-${code ?? "unknown"}`, blocked: true };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* already closed */
			}
		}
	}
}

/** One error line: whitespace collapsed, bearer token (if configured) scrubbed. */
function errorLine(deps: KbCliDeps, error: unknown): string {
	let text = error instanceof Error ? error.message : String(error);
	// F-18: never truncate before scrubbing: slicing first can cut a
	// secret in half so shape/header regexes miss the remainder, and a
	// partial tail then survives into the final 500-char slice (after
	// whitespace collapse). Scrubbing runs on the full text; the final
	// slice(0, 500) at the end is the only truncation.
	const token = (deps.env ?? process.env).ULTRATHINK_KB_TOKEN;
	// F-17: scrub the named KB token at >=4 chars like other strong env
	// secrets (shorter values get the boundary-only scrub below via the
	// strong-env path, never a substring split/join that corrupts words).
	// F-17: <4-char KB tokens take the boundary-only pass below (via the
	// strong-env path), never split/join, which would corrupt words/SHAs.
	if (token && token.length >= 4 && !/^-?\d+$/.test(token.trim()))
		text = text.split(token).join("***");
	// Scrub URL userinfo (embed-config URLs can carry credentials).
	text = text.replace(/(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1***@");
	// F-18: scrub header-style secrets embed/network errors may echo
	// (not URL userinfo): Authorization/Bearer and api-key values, plus
	// any env-configured embed token value.
	// F-19: scrub every credential-shaped env value (the full embed/KB
	// config surface, not only the three historically named vars): any
	// env var whose name carries a credential word contributes its exact
	// value, so a bare echoed key in an embed/network error body is gone.
	const envAll = deps.env ?? process.env;
	const secretValues: string[] = [];
	const shortSecretValues: string[] = [];
	// F-19: match credential words as whole `_`/`-` segments (AUTHOR must not
	// match AUTH) and only scrub values long enough to not corrupt diagnostics
	// (a 1-char value would replace every occurrence); header-shape scrubs
	// below still catch short secrets in Bearer/api-key forms, and EMBED_URL
	// endpoints are not credentials.
	const CRED_SEGMENTS = new Set([
		"TOKEN",
		"SECRET",
		"PASSWORD",
		"PASSWD",
		"CREDENTIAL",
		"CREDENTIALS",
		"AUTH",
		"AUTHORIZATION",
		"BEARER",
		// F-21: no bare "KEY" segment: MONKEY_*/TURKEY_*/KEY_LENGTH etc.
		// would over-scrub innocuous long values. KEY-shaped names are
		// caught by the endsWith/APIKEY checks below instead.
	]);
	// F-17: innocuous flag values carried by credential-named env vars
	// (AUTH_ENABLED=1/0/on/true/...) are never exact-scrubbed: replacing
	// every "1"/"0"/"on" would corrupt SHAs and numbers in diagnostics.
	const INNOCUOUS_VALUES = new Set([
		"0",
		"1",
		"on",
		"off",
		"true",
		"false",
		"yes",
		"no",
		"enabled",
		"disabled",
		"none",
		"null",
	]);
	// F-16: mode-like values carried by AUTH-only vars (AUTH_MODE=required,
	// AUTH_METHOD=basic) are diagnostic words, not secrets: exact-scrubbing
	// them would replace every occurrence in the error line.
	const AUTH_MODE_VALUES = new Set([
		"required",
		"optional",
		"mandatory",
		"basic",
		"digest",
		"bearer",
		"ntlm",
		"negotiate",
		"anonymous",
		"implicit",
		"explicit",
		"session",
		"cookie",
		"password",
		"form",
		"header",
		"query",
		"custom",
		"default",
		"auto",
		"automatic",
		"manual",
		"oauth",
		"oauth2",
		"openid",
		"saml",
		"kerberos",
		"jwt",
		"api-key",
		"api_key",
		"apikey",
		"token",
		"login",
		"prompt",
		"strict",
		"permissive",
		"system",
		"internal",
		"external",
		"public",
		"private",
		"local",
		"remote",
	]);
	// AUTH-only names whose trailing segment announces a mode, not a value.
	const AUTH_MODE_KEY_SEGMENTS = new Set([
		"MODE",
		"METHOD",
		"TYPE",
		"SCHEME",
		"STRATEGY",
		"PROVIDER",
		"DRIVER",
	]);
	for (const [k, v] of Object.entries(envAll)) {
		if (!v) continue;
		const upperKey = k.toUpperCase();
		const segments = upperKey.split(/[_-]/);
		// AUTH-only names are collected too, including compound forms
		// without a delimiter (OAUTH, AUTHKEY, MYAUTH) that are neither a
		// whole AUTH segment nor a strong TOKEN/SECRET/etc. segment. An
		// AUTHOR segment does not count.
		const hasAuthorSegment = segments.some(
			(s) =>
				s.startsWith("AUTHOR") && !s.startsWith("AUTHORIZATION") && !s.startsWith("AUTHORISATION"),
		);
		const hasAuthSubstring = upperKey.includes("AUTH") && !hasAuthorSegment;
		const strong =
			segments.some((s) =>
				["TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "CREDENTIALS"].includes(s),
			) ||
			/(?:^|[_-])API[_-]?KEY$/i.test(k) ||
			k.toUpperCase().endsWith("_KEY") ||
			k.toUpperCase().endsWith("APIKEY") ||
			// F-19: a bare KEY env var is a credential name too (exact name
			// only, so MONKEY_*/TURKEY_* stay out via the segment checks).
			k.toUpperCase() === "KEY";
		if (INNOCUOUS_VALUES.has(v.trim().toLowerCase())) continue;
		// F-19: metadata-named vars (TOKEN_COUNT, SECRET_LENGTH, ...) carry
		// counts/lengths, not the credential itself: never exact-scrub
		// their values, or every occurrence of e.g. "12345" vanishes from
		// diagnostics (SHAs, counts, sizes containing the substring).
		const lastSeg = segments[segments.length - 1] as string;
		if (["COUNT", "LENGTH", "SIZE", "BYTES", "VERSION"].includes(lastSeg)) continue;
		// F-17: endpoint/metadata names (OAUTH_TOKEN_URL, AUTHORITY_URL, *_ENDPOINT/HOST/URI) are not credentials even when the value is long/non-URL-shaped.
		if (["URL", "URI", "ENDPOINT", "HOST", "HOSTNAME", "PATH", "PORT", "ORIGIN"].includes(lastSeg))
			continue;
		if (segments.includes("AUTHORITY") && !segments.some((s) => s === "TOKEN" || s === "SECRET"))
			continue;
		// Purely numeric values are not exact-scrubbed either (the same
		// corruption for any credential-named numeric config): they go
		// to the boundary-only list below, so standalone echoes are
		// scrubbed while SHAs/words containing the digits survive, and
		// header-shape scrubs still catch Bearer/api-key forms.
		if (/^-?\d+$/.test(v.trim())) {
			// F-17: long numeric strong secrets exact-scrubbed so a bare echo embedded in a larger word/URL path cannot survive; short numerics stay boundary-only.
			if (strong && v.trim().length >= 6) secretValues.push(v);
			else shortSecretValues.push(v);
			continue;
		}
		// F-16: strong credential values of 4+ chars are exact-scrubbed
		// however short (a 4-7 char ULTRATHINK_EMBED_TOKEN echoed bare
		// must not leak); only <4 char values are skipped, as they would
		// replace every occurrence and corrupt diagnostics. Innocuous
		// flag values were already filtered above.
		if (strong && v.length < 4) {
			// F-17: boundary-only scrub for <4-char strong secrets:
			// exact split/join replaces every substring occurrence and
			// corrupts diagnostics (words/SHAs containing e.g. "abc").
			shortSecretValues.push(v);
			continue;
		}
		// F-16: AUTH-only matches (AUTH segment/substring, but no strong
		// TOKEN/SECRET/PASSWORD/CREDENTIAL/KEY segment and no BEARER/
		// AUTHORIZATION segment) carry modes as often as secrets, so only
		// exact-scrub them when the value looks secret-shaped: at least 8
		// chars, not a known mode word, not under a mode-named key, and
		// not a URL/SHA (mirroring harvestable() below).
		const authOnly =
			!strong &&
			!segments.includes("BEARER") &&
			!segments.includes("AUTHORIZATION") &&
			(segments.includes("AUTH") || hasAuthSubstring);
		if (authOnly) {
			const trimmed = v.trim();
			if (
				AUTH_MODE_VALUES.has(trimmed.toLowerCase()) ||
				segments.some((s) => AUTH_MODE_KEY_SEGMENTS.has(s)) ||
				trimmed.includes("://") ||
				/^[0-9a-f]{40}$/i.test(trimmed)
			)
				continue;
			// F-16: a short AUTH-only value that is not a known mode word /
			// mode-key / URL / SHA is still boundary-scrubbed (not skipped),
			// so a bare echo such as OAUTH='abc123' cannot leak verbatim.
			if (trimmed.length < 8) {
				shortSecretValues.push(v);
				continue;
			}
		}
		// BEARER/AUTHORIZATION-only names bypass both guards above (not
		// strong, and excluded from authOnly), so a 1-3 char value would
		// split/join-replace every occurrence and corrupt diagnostics
		// (AUTHORIZATION="x" replaces every "x"). Only exact-scrub long
		// (>=8) values here; header-shape scrubs below still catch short
		// secrets in Bearer/Authorization form.
		if (
			!strong &&
			(segments.includes("BEARER") || segments.includes("AUTHORIZATION")) &&
			v.length < 8
		) {
			// F-19: 4-7 char values are boundary-scrubbed like other short
			// secrets, so a bare echoed token cannot leak verbatim; <4
			// char values stay skipped (boundary hits would corrupt text).
			if (v.length >= 4) shortSecretValues.push(v);
			continue;
		}
		// Exact-scrub every non-innocuous credential value, however short
		// (F-21): a 4-7 char embed/KB token echoed bare must not leak;
		// innocuous flag values were filtered above so diagnostics stay intact.
		if (segments.some((s) => CRED_SEGMENTS.has(s)) || strong || hasAuthSubstring)
			secretValues.push(v);
	}
	// F-26: tokens supplied from a config file, a token file, or an injected
	// embed client are not env values: harvest their exact values too, so a
	// bare echoed copy is scrubbed like env-sourced tokens.
	// Harvested (non-env) values must be long, non-URL, non-SHA strings:
	// a short innocuous value (model name, endpoint, hex SHA) nested under
	// a credential-named key must not be exact-scrubbed out of diagnostics.
	const harvestable = (v: string): boolean =>
		v.length >= 1 &&
		!INNOCUOUS_VALUES.has(v.trim().toLowerCase()) &&
		!AUTH_MODE_VALUES.has(v.trim().toLowerCase()) &&
		!v.includes("://") &&
		!/^[0-9a-f]{40}$/i.test(v.trim());
	// F-20: harvested (non-env) values get the same numeric guard as env
	// secrets: a purely numeric value goes to the boundary-only list, never
	// exact split/join, so its digits inside SHAs/counts survive.
	const pushHarvested = (v: string): void => {
		// F-17: <4-char harvested values (like strong-env/KB-token ones)
		// go boundary-only, never exact split/join.
		(!/^-?\d+$/.test(v.trim()) && v.length >= 4 ? secretValues : shortSecretValues).push(v);
	};
	// F-18/F-17: recurse propagating credential context. Descriptor data
	// values only: never invoke getters on the injected client / loaded
	// config objects - error formatting must not execute arbitrary
	// getter side-effects (or hang/throw paths) from those objects.
	// Getter-backed fields are simply not harvested.
	const walkCred = (
		root: unknown,
		freshSeen?: Map<object, { depth: number; cred: boolean }>,
	): void => {
		// F-16: track the shallowest depth and strongest credential context
		// each object was visited under: a shared object first reached
		// non-credential (or deep) must be re-walked when later reached
		// under a credential key (or shallower), or its strings never enter
		// secretValues. Re-walks are bounded: depth strictly decreases or
		// cred flips false->true, at most once per object each way.
		const seen = freshSeen ?? new Map<object, { depth: number; cred: boolean }>();
		const walk = (o: unknown, depth: number, cred: boolean): void => {
			if (depth > 4 || typeof o !== "object" || o === null) return;
			const prev = seen.get(o);
			if (prev && prev.depth <= depth && (prev.cred || !cred)) return;
			seen.set(o, {
				depth: prev ? Math.min(prev.depth, depth) : depth,
				cred: cred || (prev?.cred ?? false),
			});
			cred = cred || (prev?.cred ?? false);
			// F-19: arrays are not keyed objects: harvest only string
			// elements under an already-credential context, never recurse
			// into indices/prototype structures of array values.
			if (Array.isArray(o)) {
				// F-19: recurse into object elements too, so credential keys
				// nested in arrays of objects ({items:[{apiKey:...}]}) are
				// harvested, not only direct strings under a cred context.
				for (const el of o) {
					if (typeof el === "string") {
						if (cred && harvestable(el)) pushHarvested(el);
					} else if (typeof el === "object" && el !== null) walk(el, depth + 1, cred);
				}
				return;
			}
			for (const k of Object.getOwnPropertyNames(o as Record<string, unknown>)) {
				const desc = Object.getOwnPropertyDescriptor(o, k);
				if (desc === undefined) continue;
				// F-17: an AUTHOR segment (author/authorName/AUTHOR_NAME, as
				// in the env path above) is not AUTH credential context, so
				// the bare `auth` alternative must not fire on it; other
				// credential words (token/secret/pass/...) still count.
				const keyParts = k
					.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
					.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
					.split(/[_-]+/)
					.filter(Boolean)
					.map((s) => s.toUpperCase());
				const hasAuthorPart = keyParts.some(
					(s) =>
						s === "AUTHOR" ||
						s === "AUTHORS" ||
						(s.startsWith("AUTHOR") &&
							!s.startsWith("AUTHORIZATION") &&
							!s.startsWith("AUTHORISATION")),
				);
				// F-17: segment-aware like the env path: whole camel/_/- segments
				// only (compass/passportNumber/tokenizerModel stay out), and a
				// trailing metadata segment (tokenCount, secretLength, ...) is
				// never credential context.
				const lastPart = keyParts[keyParts.length - 1];
				const isMetadataPart =
					lastPart !== undefined &&
					["COUNT", "LENGTH", "SIZE", "BYTES", "VERSION"].includes(lastPart);
				const segCred =
					keyParts.some((s) =>
						[
							"TOKEN",
							"SECRET",
							"PASSWORD",
							"PASSWD",
							"CREDENTIAL",
							"CREDENTIALS",
							"BEARER",
						].includes(s),
					) ||
					lastPart === "KEY" ||
					lastPart === "APIKEY";
				const isCred =
					cred ||
					(!isMetadataPart &&
						(segCred ||
							(!hasAuthorPart &&
								keyParts.some((s) =>
									["AUTH", "AUTHORIZATION", "AUTHORISATION", "OAUTH"].includes(s),
								))));
				// F-16: data-only harvesting: never invoke getters (desc.get) on
				// the injected client/config - a getter can hang or run side
				// effects/mutate on this read-only error path with no timeout.
				// Getter-backed credential fields are simply not harvested;
				// header-shape scrubs below still apply.
				let v: unknown;
				if ("value" in desc) v = desc.value;
				else continue;
				if (typeof v === "string") {
					if (isCred && harvestable(v)) pushHarvested(v);
				} else if (typeof v === "object" && v !== null) walk(v, depth + 1, isCred);
			}
		};
		walk(root, 0, false);
		// F-18: also walk the prototype chain (class clients carry data
		// fields there, invisible to own-property scan of the instance).
		try {
			let proto = typeof root === "object" && root !== null ? Object.getPrototypeOf(root) : null;
			while (proto !== null && proto !== Object.prototype) {
				// F-17: share the seen map across instance+prototype walks:
				// walk() already re-walks an object reached shallower or
				// under credential context, with depth/cred strictly
				// monotonic, so clearing discarded that memo and allowed
				// unbounded re-walks on cyclic/shared prototype graphs.
				walk(proto, 0, false);
				proto = Object.getPrototypeOf(proto);
			}
		} catch {
			// Best-effort harvest.
		}
	};
	try {
		walkCred(deps.embedClient);
	} catch {
		// Best-effort harvest; header-shape scrubs below still apply.
	}
	try {
		const tokenFile = envAll.SUBSTRATE_TOKEN_FILE?.trim();
		// Harvest even where O_NOFOLLOW is unavailable: skipping the open
		// would leave the file's token out of secretValues, so a bare echoed
		// copy could leak into the error line (only header-shape regexes
		// would remain) - fail-open for a redactor. The bounded read below
		// (O_NONBLOCK + fstat regular-file + size cap, via `(O_NOFOLLOW ?? 0)`
		// at the open) still applies, so a FIFO/device fails fast.
		if (tokenFile) {
			// Bind the read to the opened fd (mirroring readContainedRepoFile):
			// O_NONBLOCK so a path that is (or swaps to) a FIFO/device fails
			// fast instead of blocking error formatting, then fstat the fd
			// and bound the read from it (regular file, substrate reader's
			// 4096 cap). F-17: do NOT use O_NOFOLLOW: the common secrets-mount
			// layout is a symlink, and ELOOP there harvested nothing, leaving
			// a bare echoed token out of secretValues to leak. Following the
			// link is safe here (env-configured path, fd-bound fstat + cap).
			let fd: number | undefined;
			try {
				fd = openSync(tokenFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
				const st = fstatSync(fd);
				if (st.isFile() && st.size > 0 && st.size <= 4096) {
					const buf = Buffer.alloc(st.size);
					let total = 0;
					while (total < st.size) {
						const n = readSync(fd, buf, total, st.size - total, null);
						if (n <= 0) break;
						total += n;
					}
					const v = buf.subarray(0, total).toString("utf8").split(/\r?\n/)[0]?.trim();
					// F-18: only harvest secret-shaped values: a common-word
					// first line (hostname etc.) must not enter the scrub list.
					if (v && harvestable(v)) pushHarvested(v);
				}
			} finally {
				if (fd !== undefined) {
					try {
						closeSync(fd);
					} catch {
						// Already closed.
					}
				}
			}
		}
	} catch {
		// Unreadable/invalid token file: nothing to harvest.
	}
	// F-17: blocked config sources are excluded from loadConfig below, so
	// harvest them directly with a bounded fd-bound non-blocking read: try
	// a JSON parse (precise walkCred) and fall back to credential key/value
	// pairs found while streaming, so a bare echoed token defined only in
	// such a source is still scrubbed without risking a FIFO/oversize hang.
	const harvestBlockedSource = (p: string, cacheKey?: string): void => {
		// F-21: replay cached harvested values for an unchanged blocked
		// source instead of re-scanning up to 64MiB on every error line.
		if (cacheKey !== undefined) {
			const hit = blockedHarvestCache.get(cacheKey);
			if (hit !== undefined) {
				for (const v of hit) pushHarvested(v);
				return;
			}
		}
		const secretStart = secretValues.length;
		const shortStart = shortSecretValues.length;
		let fd: number | undefined;
		try {
			fd = openSync(p, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			// F-32: bound the blocked-source scan on the error path to the
			// parse cap; streaming up to 64MiB per blocked source per error
			// line is unbounded repeated I/O in daemon error loops.
			const parseCap = 4 * 1024 * 1024;
			const readCap = parseCap;
			const chunks: Buffer[] = [];
			let buffered = 0;
			let total = 0;
			let tail = "";
			const buf = Buffer.alloc(64 * 1024);
			for (;;) {
				let n: number;
				try {
					n = readSync(fd, buf, 0, buf.length, null);
				} catch (error) {
					const code = (error as { code?: string })?.code;
					if (code === "EAGAIN" || code === "EWOULDBLOCK") break;
					throw error;
				}
				if (n <= 0) break;
				total += n;
				const chunk = buf.subarray(0, n);
				if (buffered < parseCap) {
					const take = Math.min(chunk.length, parseCap - buffered);
					chunks.push(Buffer.from(chunk.subarray(0, take)));
					buffered += take;
				}
				const text = tail + chunk.toString("utf8");
				const pair = /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
				let m: RegExpExecArray | null;
				while ((m = pair.exec(text)) !== null) {
					// F-31: skip matches already fully inside the retained tail (seen last chunk); only crossing/new matches harvest, avoiding duplicate pushes and tail-rescan growth.
					if (m.index + m[0].length <= tail.length) continue;
					const unescapeJson = (raw: string): string => {
						try {
							return JSON.parse(`"${raw}"`) as string;
						} catch {
							return raw;
						}
					};
					const key = unescapeJson(m[1] as string);
					const value = unescapeJson(m[2] as string);
					const normalized = key
						.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
						.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
						.toLowerCase();
					const authorKey =
						normalized.includes("author") &&
						!normalized.includes("authorization") &&
						!normalized.includes("authorisation");
					const metaKey = /(?:^|_)(count|length|size|bytes|version)$/.test(normalized);
					const credKey =
						/(token|secret|password|passwd|credential|bearer|api[_-]?key|apikey|auth)/.test(
							normalized,
						);
					// Strong segments (token/secret/...) win over AUTHOR, as in
					// walkCred/env: authorToken/authorSecret are credentials,
					// only an auth-only author key (authorAuth) stays skipped.
					const strongCred =
						/(token|secret|password|passwd|credential|bearer|api[_-]?key|apikey)/.test(normalized);
					if (!metaKey && credKey && (!authorKey || strongCred) && harvestable(value))
						pushHarvested(value);
				}
				// F-19: wider tail plus numeric/boolean token values so escaped/long keys and non-string JSON credential values are harvested from blocked sources.
				for (const nm of text.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*(-?\d{4,}|true|false)/g)) {
					const key = nm[1] as string;
					const normalized = key
						.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
						.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
						.toLowerCase();
					const authorKey =
						normalized.includes("author") &&
						!normalized.includes("authorization") &&
						!normalized.includes("authorisation");
					const metaKey = /(?:^|_)(count|length|size|bytes|version)$/.test(normalized);
					const credKey =
						/(token|secret|password|passwd|credential|bearer|api[_-]?key|apikey|auth)/.test(
							normalized,
						);
					const strongCred =
						/(token|secret|password|passwd|credential|bearer|api[_-]?key|apikey)/.test(normalized);
					if (!metaKey && credKey && (!authorKey || strongCred)) {
						const val = nm[2] as string;
						if (val !== "true" && val !== "false") pushHarvested(val);
					}
				}
				tail = text.slice(-8192);
				if (total > readCap) break;
			}
			if (buffered === total) {
				try {
					walkCred(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
				} catch {
					// Torn/oversize JSON: the streaming pairs above already harvested.
				}
			}
		} catch {
			// Unreadable blocked source: nothing more to harvest.
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
			}
		}
		// F-31: dedup + cap this source's harvested values in place so a crafted oversize config cannot grow secretValues unboundedly on the error path.
		{
			const dedupSlice = (arr: string[], start: number): void => {
				const uniq = [...new Set(arr.slice(start))].slice(0, 512);
				arr.splice(start, arr.length - start, ...uniq);
			};
			dedupSlice(secretValues, secretStart);
			dedupSlice(shortSecretValues, shortStart);
		}
		if (cacheKey !== undefined) {
			const harvested = [
				...new Set([...secretValues.slice(secretStart), ...shortSecretValues.slice(shortStart)]),
			];
			blockedHarvestCache.set(cacheKey, harvested);
			while (blockedHarvestCache.size > BLOCKED_HARVEST_CACHE_MAX) {
				const oldest = blockedHarvestCache.keys().next().value;
				if (oldest === undefined) break;
				blockedHarvestCache.delete(oldest);
			}
		}
	};
	// F-18: loadConfig on every errorLine call re-reads/merges config (and
	// may throw/side-effect) even for unrelated errors. Harvest once per
	// env object + cwd and reuse; env/config changes get a fresh env object
	// or cwd from callers (tests inject fresh deps per case).
	{
		// F-18: harvest config fresh on every call: token files/config on
		// disk rotate between calls reusing the same env object, so a
		// WeakMap cache keyed by env+cwd missed rotated tokens and leaked
		// them in later error lines.
		const cwdKey = deps.cwd ?? process.cwd();
		try {
			// F-19/F-16: load the config once per cwd+config identity per
			// process and reuse it; reloading (with getter/file
			// side-effects) on every error formatting is a perf/DoS
			// regression on the error path. The identity covers the
			// injected env (paths derive from deps.env, not process.env)
			// and each config file's mtime/size, so a call under a
			// different HOME/XDG/CLAUDE_CONFIG_DIR or after a config
			// rotation never reuses the first config's harvested secrets.
			const configSources = claudeConfigPaths(cwdKey, envAll);
			// F-20: fd-bound non-blocking identity (no readFileSync on a possible FIFO/device).
			const identities = configSources.map((src) => {
				const p = typeof src === "string" ? src : src.path;
				// F-32: reuse the last content-hash identity when the cheap
				// fstat tuple is unchanged, instead of re-reading/re-hashing
				// up to 16MiB on every error line. F-31: oversize/unstable/
				// non-regular/EAGAIN identities are content-free fstat ids
				// that can collide across a same-tick same-size rewrite, so
				// they get a per-call nonce (never cacheable) and are never
				// memoised above.
				let tuple = "";
				try {
					const st = statSync(p);
					tuple = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
				} catch {
					// Missing/unstatable: fall through to the fd-bound identity.
				}
				if (tuple !== "") {
					const hit = configIdentityMemo.get(p);
					if (hit?.tuple === tuple) return { id: hit.id, blocked: hit.id.includes(":large:") };
				}
				const ident = configSourceIdentity(p);
				// F-29: never nonce a blocked identity: this id is the
				// configCredCache key and the harvestBlockedSource cache
				// key, so a per-call nonce makes both caches unreachable
				// and every error line reloads/rescans. The fstat-tuple
				// ids (dev/ino/size/mtime/ctime) already change on rewrite.
				if (
					ident.blocked ||
					/:(large|unstable|not-regular|blocked-eagain|blocked-read)(:|JSON)/.test(ident.id) ||
					ident.id.includes(":blocked-")
				)
					return ident;
				if (tuple !== "") {
					configIdentityMemo.set(p, { tuple, id: ident.id });
					while (configIdentityMemo.size > 16) {
						const oldest = configIdentityMemo.keys().next().value;
						if (oldest === undefined) break;
						configIdentityMemo.delete(oldest);
					}
				}
				return ident;
			});
			// F-17: include a digest of the injected env in the cache key:
			// loadConfig/claudeConfigPaths consume env-derived values
			// (token vars, HOME/XDG/CLAUDE_CONFIG_DIR, ...), so an env
			// rotation with unchanged config files must not reuse the
			// previously merged config (stale credential values).
			const envDigest = createHash("sha256")
				.update(
					JSON.stringify(
						Object.keys(envAll)
							.sort()
							.map((k) => [k, envAll[k] ?? null]),
					),
				)
				.digest("hex");
			const cacheKey = [cwdKey, envDigest, ...identities.map((i) => i.id)].join("\0");
			let cfg = configCredCache.get(cacheKey);
			// F-18: a blocked source (non-regular/oversize/unstable/EAGAIN)
			// must not suppress harvesting from the remaining readable
			// sources (loadConfig would hang/risk on the blocked one, so
			// load only the unblocked subset).
			const readableSources = configSources.filter((_, i) => !identities[i]?.blocked);
			// F-29: isolate the readable-config load/walk in its own try so
			// a throw there cannot skip the blocked-source harvest below
			// (a credential defined only in a blocked source would otherwise
			// survive bare into the error line).
			try {
				if (cfg === undefined && readableSources.length > 0) {
					cfg = loadConfig(readableSources);
					configCredCache.set(cacheKey, cfg);
					while (configCredCache.size > CONFIG_CRED_CACHE_MAX) {
						const oldest = configCredCache.keys().next().value;
						if (oldest === undefined) break;
						configCredCache.delete(oldest);
					}
				}
				if (cfg !== undefined) walkCred(cfg);
			} catch {
				// Unreadable readable-config: blocked harvest below still runs.
			}
			// F-17: harvest blocked sources too (bounded, above): excluding
			// them from loadConfig must not leave their bare echoed tokens
			// out of secretValues.
			configSources.forEach((src, i) => {
				if (identities[i]?.blocked)
					harvestBlockedSource(
						typeof src === "string" ? src : src.path,
						// F-28: never cache non-regular/blocked-read harvests: the
						// same FIFO/device inode can produce different content on
						// the next read (no metadata change), so a cached harvest
						// could replay a rotated credential. Oversize regular
						// files ARE cached (F-29): their fstat tuple, incl. ctime,
						// changes on any rewrite.
						identities[i]?.id.includes(":not-regular:") ||
							identities[i]?.id.includes(":blocked-eagain") ||
							identities[i]?.id.includes(":blocked-read")
							? undefined
							: [cwdKey, envDigest, identities[i]?.id].join("\0"),
					);
			});
		} catch {
			// Unreadable config: nothing to harvest.
		}
	}
	// Longest-first: a shorter secret prefixing a longer one must not
	// destroy the longer exact match and leave its tail in the error line.
	secretValues.sort((a, b) => b.length - a.length);
	for (const v of secretValues) text = text.split(v).join("***");
	// F-17: <4-char secrets (strong env, KB token, harvested config/client/
	// token-file values) scrub only standalone occurrences, so a bare echo
	// is gone without corrupting words/SHAs containing the same substring.
	shortSecretValues.sort((a, b) => b.length - a.length);
	for (const v of shortSecretValues) {
		if (!v) continue;
		// F-31: >=4-char non-numeric short secrets (AUTH-only, BEARER/AUTHORIZATION,
		// KB, embed, harvested) exact-scrub everywhere, including embedded in a URL
		// path or compound word; <4-char and short numeric values keep the boundary
		// scrub so diagnostics (words/SHAs) are not corrupted. Long numeric (>=6)
		// exact-scrubs like strong numeric env values above.
		const trimmedV = v.trim();
		const isNumeric = /^-?\d+$/.test(trimmedV);
		if ((trimmedV.length >= 4 && !isNumeric) || trimmedV.length >= 6) {
			text = text.split(v).join("***");
			continue;
		}
		const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, "g"), "***");
	}
	text = text
		// F-30: quoted values may contain spaces (JSON bodies echoing
		// `"api_key": "secret with space"`): scrub to the closing quote
		// first so no tail of a spaced secret survives in the error line.
		.replace(
			/(\b(?:Authorization|x-api-key|api-key|apikey|api_key|api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*)(["'])[^"']*?\2/gi,
			"$1***",
		)
		// F-19: quoted spaced secrets in Bearer/Authorization forms scrub
		// to the closing quote first, so no tail (e.g. `def` of
		// `Bearer "abc def"`) survives.
		.replace(
			/(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+)?)(["'])[^"']*?\2/gi,
			"$1***",
		)
		.replace(/(\bBearer\s+)(["'])[^"']*?\2/gi, "$1***")
		.replace(/(\bBearer\s+["']?)[^\s"']+/gi, "$1***")
		// F-16: a non-Bearer scheme (Basic <base64>, Digest k=v params, ...)
		// must not leave its credential payload behind: consume the scheme
		// plus the ENTIRE remaining header value to end-of-line, not one
		// whitespace-delimited token (which masked only the scheme word).
		.replace(
			/(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*["']?(?:[A-Za-z][A-Za-z0-9_-]*\s+["']?)?)(?:"[^"]*"|'[^']*'|[^\s,;"']+(?:\s*,\s*(?:[A-Za-z][\w-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;"']+)|[^\s,;"']+))*)/gi,
			"$1***",
		)
		.replace(/(\b(?:x-api-key|api-key|apikey|api_key)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi, "$1***")
		.replace(
			/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi,
			"$1***",
		);
	// F-19: final shape scrub (key prefixes, JWTs, header forms); the exact
	// env/config secrets were split/joined to "***" above, so no extra
	// exact-secret pass is needed here. Use redactSecretShapes, NOT
	// redactSecrets: the latter's bare `Bearer <word>` sweep would re-mask
	// the "Bearer ***" placeholder produced by the header regexes into
	// "[redacted]", destroying the scrub marker (F-20). Shapes leave the
	// placeholder alone (a masked value is not credential-shaped).
	text = redactSecretShapes(text);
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
	| { entries: { repo: string; branch: string | null | undefined; url?: string }[] }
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
	const entries: { repo: string; branch: string | null | undefined; url?: string }[] = [];
	const seenRepos = new Set<string>();
	for (const [i, item] of rawRepos.entries()) {
		if (typeof item !== "object" || item === null || Array.isArray(item))
			return { error: `manifest entry ${i} is not an object` };
		const repo = "repo" in item ? item.repo : undefined;
		const branch = "branch" in item ? item.branch : undefined;
		const url = "url" in item ? item.url : undefined;
		const entryUrl = typeof url === "string" && url.trim() !== "" ? url : undefined;
		if (typeof repo !== "string" || !REPO_PATTERN.test(repo))
			return { error: `manifest entry ${i} has invalid repo: expected org/name` };
		if (seenRepos.has(repo)) continue;
		seenRepos.add(repo);
		if (branch === null || branch === undefined) {
			entries.push({ repo, branch, url: entryUrl });
			continue;
		}
		if (
			typeof branch !== "string" ||
			branch.trim() === "" ||
			branch.startsWith("-") ||
			/\s/.test(branch)
		)
			return { error: `manifest entry ${i} (${repo}) has an invalid branch` };
		entries.push({ repo, branch, url: entryUrl });
	}
	return { entries };
}

/**
 * A manifest entry's url is trusted as the submission gitUrl only when it
 * is exactly the repo's GitHub https URL (a `.git` suffix or trailing
 * slash aside): anything else could point the generator at an arbitrary
 * repository or host.
 */
function isRepoGitUrl(url: string, repo: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return false;
	const path = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
	return path === `/${repo}`;
}

async function runReingestCommand(deps: KbCliDeps, args: ParsedArgs, dir: string) {
	const manifestPath = resolve(
		deps.cwd ?? process.cwd(),
		args.manifest ?? join("kb", "repos.json"),
	);
	const loaded = loadManifest(manifestPath);
	if ("error" in loaded) return usageError(deps, loaded.error);
	const projects: ReingestProject[] = [];
	const skipped: string[] = [];
	for (const entry of loaded.entries) {
		if (entry.url !== undefined && !isRepoGitUrl(entry.url, entry.repo))
			return usageError(
				deps,
				`manifest url for ${entry.repo} must be its https://github.com/${entry.repo} URL`,
			);
		// Re-ingestion pins a branch per project; an entry without one
		// (null or omitted) cannot be regenerated deterministically.
		if (entry.branch === null || entry.branch === undefined) skipped.push(entry.repo);
		else
			projects.push({
				repo: entry.repo,
				branch: entry.branch,
				gitUrl: entry.url ?? `https://github.com/${entry.repo}`,
			});
	}
	const stderr = deps.stderr ?? deps.stdout;
	if (skipped.length > 0) {
		// A beside store missing a manifest project must never be swapped in.
		stderr(
			`ultrathink-kb: reingest refuses to run: no branch in manifest for ${skipped.join(", ")}\n`,
		);
		return 1;
	}
	const storePath = resolve(dir);
	const besidePath = resolve(args.beside ?? `${dir}.next`);
	const previousPath = resolve(args.previous ?? `${dir}.previous`);
	const pathsCollide = (a: string, b: string): boolean =>
		a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
	if (
		pathsCollide(storePath, besidePath) ||
		pathsCollide(storePath, previousPath) ||
		pathsCollide(besidePath, previousPath)
	)
		return usageError(
			deps,
			"--dir, --beside and --previous must be three distinct paths, none inside another",
		);
	const baseUrl = args.baseUrl ?? DEFAULT_KB_BASE_URL;
	const env = deps.env ?? process.env;
	const fetchImpl = (deps.fetch ?? defaultFetch) as ReingestFetch;
	const instance = createInstanceClient({
		fetch: fetchImpl,
		baseUrl,
		token: env.ULTRATHINK_KB_TOKEN,
	});
	try {
		const manifest = await runReingest(
			{
				env,
				instance,
				fetch: fetchImpl,
				run: deps.run,
				cwd: deps.cwd,
				// In --json mode stdout carries the manifest alone; progress goes to stderr.
				log: (line) => (args.json ? stderr(`${line}\n`) : deps.stdout(`${line}\n`)),
			},
			{
				projects,
				baseUrl,
				storeDir: storePath,
				besideDir: besidePath,
				previousDir: previousPath,
				pollMs: args.pollMs,
				timeoutMs: args.timeoutMs,
			},
		);
		if (args.json) {
			deps.stdout(`${JSON.stringify(manifest)}\n`);
		} else {
			deps.stdout(
				`reingest: ${manifest.projects.length} projects, ${manifest.failures.length} failures, swapped=${manifest.swapped}\n`,
			);
		}
		return manifest.swapped ? 0 : 1;
	} catch (error) {
		stderr(`ultrathink-kb: ${errorLine(deps, error)}\n`);
		return 1;
	}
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
			drain: {
				manifestPath: resolve(deps.cwd ?? process.cwd(), args.manifest ?? join("kb", "repos.json")),
				env: deps.env,
				embed: deps.embedClient,
			},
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
// F-18/F-16: collapse whitespace/control characters in interpolated fields
// (repo from a crafted remote/dirname, escalationReason from stored meta,
// pointer repo/updatedAt in `gen status`) so they cannot inject extra
// lines into CLI output.
function formatManifestLine(manifest: GenerationManifest): string {
	const escalation = manifest.escalatedToFullBuild
		? ` (escalated to full build: ${oneLine(manifest.escalationReason ?? "oversize")})`
		: "";
	return (
		`generation ${manifest.generation} for ${oneLine(manifest.repo)}: ${manifest.baseSha || "none"}..${manifest.headSha} ` +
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
			// F-22: any pointer read failure (GenerationError or otherwise)
			// returns 1 with a scrubbed line, consistent with bootstrap/apply.
			(deps.stderr ?? deps.stdout)(`ultrathink-kb: gen status: ${errorLine(deps, error)}\n`);
			return 1;
		}
		if (args.json) {
			// F-17: emit only the fixed pointer contract, never the parsed object verbatim.
			deps.stdout(
				`${JSON.stringify(
					pointer === null
						? null
						: {
								repo: pointer.repo,
								currentGeneration: pointer.currentGeneration,
								headSha: pointer.headSha,
								updatedAt: pointer.updatedAt,
								generations: pointer.generations.map((e) => ({
									generation: e.generation,
									headSha: e.headSha,
									bundleFile: e.bundleFile,
									sha256: e.sha256,
									manifestFile: e.manifestFile,
									...(e.pruned !== undefined ? { pruned: e.pruned } : {}),
								})),
							},
				)}\n`,
			);
			return 0;
		}
		if (pointer === null) {
			deps.stdout(`generations: none in ${oneLine(dir)}\n`);
			return 0;
		}
		const lines = [
			`repo: ${oneLine(pointer.repo)}`,
			`currentGeneration: ${pointer.currentGeneration}`,
			`headSha: ${pointer.headSha}`,
			`updatedAt: ${oneLine(String(pointer.updatedAt ?? ""))}`,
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
	const repoRoot =
		args.repoRoot !== undefined
			? resolve(deps.cwd ?? process.cwd(), args.repoRoot)
			: (deps.cwd ?? process.cwd());
	// Validate cheap inputs before resolving embed config, so config/network
	// errors never mask usage/checkout errors and no embed client is built
	// for a doomed invocation.
	if (!existsSync(repoRoot)) {
		stderr(
			`ultrathink-kb: ${errorLine(deps, new Error(`gen ${action}: repoRoot ${repoRoot} does not exist`))}\n`,
		);
		return 1;
	}
	// --base/--head were already validated and lowercased by parseArgs
	// (the single validation site); do not re-validate here.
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
				baseSha: args.base as string,
				headSha: args.head as string,
			},
			{ embed, now: deps.now },
		);
		deps.stdout(formatManifestLine(manifest));
		return 0;
	} catch (error) {
		if (error instanceof GenerationLockError) {
			stderr(`ultrathink-kb: gen ${action} refused: ${errorLine(deps, error)}\n`);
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
	if (args.command === "reingest") {
		return runReingestCommand(deps, args, dir);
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
