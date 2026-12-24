// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop sandbox hardening (Wave 3 W3a, SPE-47756).
 *
 * The runtime check executes PR code, so the child never runs as a
 * bare host-uid spawn: it runs inside bubblewrap (`--unshare-net/pid/
 * ipc/uts/user`, cleared env re-populated only from the allowlist,
 * host filesystem invisible except /usr, the interpreter dir, and the
 * run cwd bound at /work) - the same containment shape as
 * `services/review-app/sandbox.ts`. If bubblewrap is unavailable the
 * runner refuses (SandboxRefusal) rather than falling back to an
 * unsandboxed host spawn. Enforcement applied before any child exists:
 *  - ENV SCRUB: the child receives ONLY the allowlisted variable names
 *    from the parent environment (config `sandbox.envAllowlist`).
 *  - COMMAND ALLOWLIST: argv[0]'s basename must be on config
 *    `sandbox.commandAllowlist`, and inline-code interpreter flags
 *    (`bun -e`, `python3 -c`, …) are refused. The allowlist chooses
 *    the interpreter; bubblewrap above is the isolation boundary.
 *  - NO SUBSTRATE / CORE ACCESS: no network namespace route and no
 *    credential in the child's env (scrub above); host paths outside
 *    the binds (real HOME, checkout ancestors) do not exist inside.
 *  - PID NAMESPACE + `--die-with-parent`: a double-forked grandchild
 *    is reparented to the namespace init, not init(1), and dies with
 *    the namespace when the runner kills the group - the ppid chain
 *    escaping /proc enumeration (host-side) cannot survive it.
 *  - BUDGETS: wall-clock timeout, memory budget (RSS polling), and a
 *    captured-output cap enforced INCREMENTALLY: chunks beyond the
 *    per-stream cap are discarded (never accumulated), byte accounting
 *    sets `outputExceeded`, and the child's whole process group is
 *    killed (detached spawn) on timeout/memory/output breach so
 *    grandchildren do not survive the runner.
 */
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
	accessSync,
	constants as fsConstants,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	statfsSync,
	writeFileSync,
	type Dirent,
} from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import {
	readdir as readdirAsync,
	readlink as readlinkAsync,
	realpath as realpathAsync,
	stat as statAsync,
} from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
	dangerousInterpreterFlag,
	isCredentialEnvName,
	isForbiddenRequiredArtifact,
	type TrexSandboxConfig,
} from "./config.ts";
import { redactSecrets } from "../../../redact.ts";

// Bubblewrap turns a command killed by signal N into exit code 128+N, the
// code that a plain `exit(128+N)` also gives, so the number alone never says
// which one happened and is never mapped to a signal. Instead the command runs
// under this reporter, which sees the real wait status inside the sandbox and
// writes the signal number to a pipe that only it holds (closed on exec, so the
// command never gets it). It exits as bubblewrap would have. Perl is part of
// every Debian and Ubuntu base system and lies in the /usr bind; where it is
// missing the command runs bare and a signal death stays its exit code.
const SIGNAL_REPORTER_FD = 3;
const SIGNAL_REPORTER_BINARY = "/usr/bin/perl";
const SIGNAL_REPORTER = [
	SIGNAL_REPORTER_BINARY,
	"-e",
	[
		"use strict; use POSIX (); use Fcntl;",
		`open(my $report, ">&=", ${SIGNAL_REPORTER_FD}) or POSIX::_exit(126);`,
		"fcntl($report, F_SETFD, FD_CLOEXEC) or POSIX::_exit(126);",
		"my $pid = fork(); defined $pid or POSIX::_exit(126);",
		'if (!$pid) { exec { $ARGV[0] } @ARGV; print STDERR "exec $ARGV[0]: $!\n"; POSIX::_exit(127); }',
		"waitpid($pid, 0); my $signal = $? & 127;",
		"if ($signal) { syswrite($report, $signal); POSIX::_exit(128 + $signal); }",
		"POSIX::_exit($? >> 8);",
	].join(" "),
	"--",
] as const;

/** The signal that ended the command, or null for an ordinary exit. A report
 * counts only when the exit code agrees with it: the command runs under the
 * reporter's uid, so a forged report must not turn any other exit into one. */
function reportedSignal(exitCode: number | null, report: string): string | null {
	if (exitCode === null || !/^[1-9]\d?$/.test(report)) return null;
	const signo = Number(report);
	if (exitCode !== 128 + signo) return null;
	const named = Object.entries(osConstants.signals).find(([, value]) => value === signo);
	return named?.[0] ?? `signal ${signo}`;
}

export interface SandboxedRunResult {
	exitCode: number | null;
	/** Terminating signal when the child was signal-killed (exitCode null); e.g. a PR self-kill SIGKILL. Never an env gap. */
	signal?: string | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** True when the caller's AbortSignal killed the child (distinct from a wall-clock timeout: classified aborted, never a fixer-round timeout error). */
	aborted?: boolean;
	/** True when the memory budget killed the child. */
	memoryExceeded: boolean;
	/** True when output exceeded the per-stream cap (excess discarded, run killed). */
	outputExceeded?: boolean;
	/** True when spawn itself failed (e.g. ENOENT); an environment gap. */
	spawnFailed?: boolean;
	/** Trusted host-only flag: preflight found the configured binary absent on the host binds. Never set from PR-controlled output. */
	execFailed?: boolean;
	/** True when RSS polling was available (Linux /proc) for this run. */
	memoryEnforced: boolean;
	/** F-57: true when descendant enumeration failed (/proc restricted), so memory was NOT actually enforced. */
	memoryEnumerationFailed?: boolean;
	envNames: readonly string[];
	envStripped: number;
	durationMs: number;
}

export class SandboxRefusal extends Error {
	constructor(detail: string) {
		super(`trex sandbox refusal: ${detail}`);
		this.name = "SandboxRefusal";
	}
}

/** F-45: a value embedding credentials (URL user-info, user:pass@,
 * key=value credential assignments, or a recognised secret shape) is
 * stripped even when its name passed isCredentialEnvName -- *_HOSTS,
 * *_ENDPOINT and innocuous names routinely carry such values. */
function isCredentialEnvValue(value: string, name?: string): boolean {
	if (
		name !== undefined &&
		/(login|username|passwd|password|credential|secret|token|b64|base64)/i.test(name) &&
		value.length > 0
	)
		return true;
	const trimmed = value.trim();
	// F-48: a bare long base64/base64url/hex blob under an innocuous name is a credential payload, not config.
	// F-50: short bare passwords/base64 credentials under innocuous names
	// (e.g. APP_X) are credentials too -- >=8 chars, no whitespace, mixing
	// letters with digits/symbols, and not path/version-like values.
	// F-50 (round 6): fail closed on short (<8), purely alphabetic, or
	// whitespace-containing values under innocuous names -- a credential
	// need not contain a digit/symbol or be >=8 chars to be reconstructable
	// from labelled fragments in published output. Only recognisably benign
	// config shapes survive (paths, versions, numbers, booleans/levels).
	const benignShort = new Set([
		"true",
		"false",
		"yes",
		"no",
		"on",
		"off",
		"debug",
		"info",
		"warn",
		"warning",
		"error",
		"trace",
		"test",
		"testing",
		"dev",
		"development",
		"prod",
		"production",
		"staging",
		"local",
		"linux",
		"darwin",
		"windows",
		"x64",
		"arm64",
	]);
	if (!trimmed) return false;
	if (benignShort.has(trimmed.toLowerCase())) return false;
	// F-65: pure numbers are benign only under recognisably numeric names; a numeric PIN under an innocuous allowlisted name is a credential.
	if (/^\d+(?:\.\d+)*$/.test(trimmed)) {
		const numericName =
			name !== undefined &&
			/(port|count|size|length|ttl|timeout|retries|workers|threads|mb|kb|bytes|ms|seconds|limit|max|min|interval|delay|batch|version|page|offset|index|level|ratio|factor|capacity|quota|width|height|depth|year|month|day|hour)/i.test(
				name,
			);
		if (numericName) return false;
		return trimmed.replace(/[^0-9]/g, "").length >= 4;
	}
	// F-45: fail closed -- only recognisably benign shapes survive, and a
	// path shape survives only under a path-shaped name. Previously the
	// symbol/blob checks exempted any URL/path-like value (so
	// `/S3cure!pw12` or `./a!b` passed), symbolCredential required
	// length>=8 (short symbol passwords passed), and a long bare word
	// with separators (no digit/symbol, >=24 chars, or dashed alpha)
	// passed. Now: symbol-bearing at ANY length, whitespace-bearing,
	// bare blobs, and any remaining bare token (>=12 alphabetic incl.
	// dashed/underscored/dotted forms) are credentials. Strict path
	// lists survive only for path-shaped names (PATH/HOME/..._DIR);
	// locale/TERM shapes survive only under their own names.
	if (
		/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/.test(value) ||
		/(^|[\s,;])[^\s/:@,;]+:[^\s/@,;]+@/.test(value) ||
		/(api[_-]?key|apikey|password|passwd|secret|token|authorization|cookie)\s*[:=]/i.test(value) ||
		redactSecrets(value) !== value
	)
		return true;
	// F-74: recognisably benign runtime shapes under their own names survive (LC_* locales, USER/LOGNAME, COLORTERM/TERM_PROGRAM, and space-bearing PATH lists under path names) instead of failing closed as whitespace/symbol/letters-only credentials.
	if (
		name !== undefined &&
		(/^LC_[A-Za-z]+$/.test(name) || name === "LANG" || name === "LANGUAGE") &&
		/^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?(\.[A-Za-z0-9]+(-[A-Za-z0-9]+)?)?$/.test(trimmed)
	)
		return false;
	if (
		name !== undefined &&
		(name === "USER" || name === "LOGNAME") &&
		/^[A-Za-z][A-Za-z0-9._-]*$/.test(trimmed)
	)
		return false;
	if (
		name !== undefined &&
		(name === "COLORTERM" || name === "TERM_PROGRAM") &&
		/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
	)
		return false;
	// F-73: name-aware benign config shapes survive by name class, not only exact-name exemptions: APP_MODE=production, REGION=us-east-1, BUILD_ID=abcd1234, NODE_OPTIONS-style flag lists. Innocuous names (APP_X) get no exemption and still fail closed below.
	if (name !== undefined) {
		const uname = name.toUpperCase();
		if (
			/(^|_)(OPTIONS|FLAGS|ARGS)$/.test(uname) &&
			/^--[A-Za-z][A-Za-z0-9-]*(=\S+)?(\s+--[A-Za-z][A-Za-z0-9-]*(=\S+)?)*$/.test(trimmed) &&
			!/(token|secret|password|passwd|credential|api[_-]?key|auth)/i.test(trimmed)
		)
			return false;
		if (
			/(^|_)(MODE|ENV|ENVIRONMENT|STAGE|PROFILE|TIER|STRATEGY|CHANNEL|FORMAT|ENGINE|DRIVER|PROTOCOL|RUNTIME)$/.test(
				uname,
			) &&
			/^[A-Za-z][A-Za-z0-9_-]*$/.test(trimmed)
		)
			return false;
		if (
			/(^|_)(REGION|ZONE|LOCATION|LOCALITY)$/.test(uname) &&
			/^[A-Za-z]{2,}[A-Za-z0-9-]*$/.test(trimmed)
		)
			return false;
		if (
			/(^|_)(BUILD_ID|BUILD_NUMBER|BUILD_VERSION|VERSION|RELEASE|RELEASE_ID|COMMIT|COMMIT_SHA|IMAGE_TAG)$/.test(
				uname,
			) &&
			/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
		)
			return false;
	}
	if (/\s/.test(trimmed)) {
		const spacedPathName =
			name !== undefined &&
			(name === "PATH" ||
				name === "HOME" ||
				name === "TMPDIR" ||
				name === "SHELL" ||
				/(?:^|_)(PATH|HOME|DIR|ROOT|BIN|PREFIX)$/i.test(name));
		if (
			spacedPathName &&
			!/[@\n]/.test(trimmed) &&
			!/^[^\s/:@,;]+:[^\s/@,;]+@/.test(trimmed) &&
			/^(\/|\.\.?\/)[^:\n]*(:(\/|\.\.?\/)[^:\n]*)*$/.test(trimmed)
		)
			return false;
		return true;
	}
	const pathishName =
		name !== undefined &&
		(name === "PATH" ||
			name === "HOME" ||
			name === "TMPDIR" ||
			name === "SHELL" ||
			/(?:^|_)(PATH|HOME|DIR|ROOT|BIN|PREFIX)$/i.test(name));
	const strictPathList =
		/^(\/|\.\.?\/)[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*(:(\/|\.\.?\/)[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*)*$/.test(
			trimmed,
		);
	if (strictPathList && pathishName) return false;
	if (
		name !== undefined &&
		(name === "LANG" || name === "LC_ALL" || name === "LANGUAGE") &&
		/^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?(\.[A-Za-z0-9]+(-[A-Za-z0-9]+)?)?$/.test(trimmed)
	)
		return false;
	if (
		name === "TERM" &&
		/^(xterm|screen|tmux|vt[0-9]+|linux|dumb|ansi|rxvt|st|alacritty|kitty|wezterm|foot|gnome|konsole|putty|cygwin|sun|hurd|cns|dtterm|aixterm|Eterm|mlterm|nsterm|iTerm|Apple_Terminal)(-[A-Za-z0-9_.]+)*$/i.test(
			trimmed,
		)
	)
		return false;
	// F-59: well-known benign config names survive their natural shapes
	// (TZ zone names carry '/'; HOSTNAME values are host/dotted names).
	if (name === "TZ" && /^[A-Za-z0-9_+\-/:.]+$/.test(trimmed)) return false;
	if (
		(name === "HOSTNAME" || name === "HOST") &&
		/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(trimmed)
	)
		return false;
	// Any remaining symbol-bearing token is treated as a credential.
	// F-59: short/medium plain tokens (TZ=UTC, any <=11-char alnum config)
	// are benign config under an allowlisted name, not credentials -- only
	// long bare words/blobs (>=12 chars, e.g. a 12-char pure-alphabetic or
	// long dashed token) fail closed here.
	if (/[^A-Za-z0-9_.-]/.test(trimmed)) return true;
	// F-56: fail closed on ANY remaining bare token >=12 chars under an
	// innocuous name -- pure-alphabetic, dashed/underscored/dotted, and
	// leading-digit/dot/slash forms are all reconstructable credential
	// payloads (APP_D=abcdefghijkl, APP_E=abcd-efgh-... must strip).
	// Recognisably benign shapes already returned above (short tokens,
	// numbers, booleans/levels, strict PATH lists under path names,
	// LANG/TERM/TZ/HOSTNAME under their own names).
	// F-65: an 8-11 char alphanumeric password (abcd1234) under an innocuous name is a credential even though <12.
	if (/[A-Za-z]/.test(trimmed) && /\d/.test(trimmed) && trimmed.length >= 4) return true;
	// F-60: letters-only (and letter/separator-only, no digit) bare tokens
	// >=6 chars are credentials too -- benign short words already returned
	// above (benignShort, LANG/TERM/TZ/HOSTNAME/PATH shapes).
	// F-64: 4-5 char bare tokens under innocuous names are credentials too (no fall-through survival).
	if (/^[A-Za-z]+$/.test(trimmed) && trimmed.length >= 4) return true;
	if (/^[A-Za-z][A-Za-z_-]*[A-Za-z]$/.test(trimmed) && trimmed.length >= 4) return true;
	// F-66: allowlist-shape fall-through (no length rule): short PIN-like
	// all-digit values under non-numeric names are credentials; other
	// short values, version strings, and dotted hostnames survive;
	// anything else reaching here fails closed.
	if (trimmed.length < 4)
		return (
			/^\d+$/.test(trimmed) &&
			!(
				name !== undefined &&
				/(port|count|size|length|ttl|timeout|retries|workers|threads|mb|kb|bytes|ms|seconds|limit|max|min|interval|delay|batch|version|page|offset|index|level|ratio|factor|capacity|quota|width|height|depth|year|month|day|hour)/i.test(
					name,
				)
			)
		);
	if (/^v?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.]+)?$/.test(trimmed)) return false;
	if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(trimmed)) return false;
	if (/^\d+(?:ms|s|m|h|mb|kb|gb|bytes?)$/i.test(trimmed)) return false;
	return true;
}

export function buildSandboxEnv(
	source: NodeJS.ProcessEnv,
	allowlist: readonly string[],
): { env: Record<string, string>; stripped: number } {
	const env: Record<string, string> = {};
	let stripped = 0;
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined) continue;
		if (
			allowlist.includes(name) &&
			!isCredentialEnvName(name) &&
			!isCredentialEnvValue(value, name)
		)
			env[name] = value;
		else stripped += 1;
	}
	return { env, stripped };
}

/** A writable required artifact: bare string (legacy) or explicit kind (F-46:
 * a missing artifact's file-vs-dir type must never be guessed from a dot). */
interface TrexWritablePath {
	path: string;
	kind?: "file" | "directory";
}
export type WritablePathSpec = string | TrexWritablePath;
const KNOWN_DIR_STEMS = new Set([
	"dist",
	"build",
	"out",
	"output",
	"target",
	"bin",
	"obj",
	"coverage",
	"artifacts",
	"result",
	"results",
	"bundle",
]);
export function normalizeWritablePath(spec: WritablePathSpec): {
	path: string;
	kind?: "file" | "directory";
} {
	if (typeof spec !== "string")
		return {
			path: spec.path.replace(/\/+$/, ""),
			...(spec.kind
				? { kind: spec.kind }
				: spec.path.endsWith("/")
					? { kind: "directory" as const }
					: {}),
		};
	return {
		path: spec.replace(/\/+$/, ""),
		...(spec.endsWith("/") ? { kind: "directory" as const } : {}),
	};
}
/** Fallback kind for an absent, unannotated artifact (F-46): explicit kind or
 * trailing slash wins; otherwise known output-dir stems are directories and
 * dotted/other names are files. Callers that know the type must pass it. */
function guessedWritableKind(path: string): "file" | "directory" {
	const base = path.split("/").pop() ?? path;
	// F-48: only an exact known-dir basename is a directory; a pre-extension
	// stem (build.js, output.json) must not make a file artifact a directory.
	if (KNOWN_DIR_STEMS.has(base.toLowerCase())) return "directory";
	return "file";
}

export type TrexCommandRunner = (
	command: readonly string[],
	options: {
		cwd: string;
		writablePaths?: readonly WritablePathSpec[];
		signal?: AbortSignal;
		onSpawn?: (pid: number) => void;
	},
) => Promise<SandboxedRunResult>;

function readRssKb(pid: number): number | undefined {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
		return match ? Number(match[1]) : undefined;
	} catch {
		return undefined;
	}
}

/** Host-side descendants of rootPid, enumerated only along the descendant
 * tree via each task's children file under /proc (no full-/proc scan).
 * Per-pid errors are skipped individually (a process exiting
 * mid-enumeration must not abort it). */
function descendantPids(rootPid: number): { pids: number[]; complete: boolean } {
	const out: number[] = [];
	const seen = new Set<number>([rootPid]);
	const queue: number[] = [rootPid];
	let complete = true;
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		let tids: string[] = [];
		try {
			tids = readdirSync(`/proc/${pid}/task`);
		} catch (err) {
			// F-57/F-47: hidepid/restricted /proc (EACCES/EPERM) --
			// enumeration is incomplete, never silently claim full coverage
			// (memory budget evasion). A pid exiting mid-scan
			// (ENOENT/ESRCH) is a transient race, not restricted /proc.
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT" && code !== "ESRCH") complete = false;
			continue;
		}
		for (const tid of tids) {
			let text = "";
			try {
				text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
			} catch (err) {
				// F-54/F-47: a failed children read means descendants may be
				// missed; enumeration is incomplete, never silently complete.
				// A thread exiting mid-scan (ENOENT/ESRCH) is transient.
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "ENOENT" && code !== "ESRCH") complete = false;
				continue;
			}
			for (const token of text.split(/\s+/)) {
				const childPid = Number(token);
				if (!Number.isInteger(childPid) || childPid <= 0 || seen.has(childPid)) continue;
				seen.add(childPid);
				out.push(childPid);
				queue.push(childPid);
			}
		}
	}
	return { pids: out, complete };
}

/** In-sandbox scratch path backed by a dedicated empty host directory. */
const TREX_SANDBOX_TMP = "/tmp/scratch";

/** F-31: non-/usr interpreter files bind at this fixed in-sandbox dir, so no HOME-derived ancestor `--dir` entries (or PATH entries) ever materialize inside the sandbox. */
const TREX_SYNTHETIC_BIN = "/trex-bin";

/** F-28: a writable required-artifact path is bindable only when no
 * component of it (or any parent) is a symlink and its realpath stays
 * inside the realpath of cwd; otherwise a checkout symlink such as
 * `dist -> ~/.ssh` would bind the outside target writable at /work.
 * Returns the contained realpath to bind, or null to refuse the bind. */
function containedWritableRealpath(cwd: string, rel: string): string | null {
	const segments = rel.split("/").filter((s) => s.length > 0 && s !== ".");
	if (segments.some((s) => s === "..")) return null;
	if (segments.length === 0) return null;
	let cur = cwd;
	let missingFrom = -1;
	for (let i = 0; i < segments.length; i += 1) {
		cur = join(cur, segments[i] as string);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(cur);
		} catch {
			missingFrom = i;
			break;
		}
		if (stat.isSymbolicLink()) return null;
	}
	try {
		const cwdReal = realpathSync(cwd);
		const prefix = cwdReal.endsWith(sep) ? cwdReal : `${cwdReal}${sep}`;
		// F-29: a missing artifact binds NOTHING here -- never an existing
		// ancestor (that makes the ancestor's whole subtree writable and
		// enables transient overwrite-and-restore of siblings). The runner
		// pre-creates the exact artifact path (parents + empty file/dir)
		// before spawn, after which this returns that exact path only.
		if (missingFrom >= 0) return null;
		const real = realpathSync(join(cwd, rel));
		if (real === cwdReal) return null;
		if (!real.startsWith(prefix)) return null;
		return real;
	} catch {
		return null;
	}
}

/** Host dirs searched for an allowlisted binary (F-36): execPath dir,
 * PATH entries, /usr/local/bin, ~/.cargo/bin, ~/.local/bin, rustup
 * toolchain bins, /usr/bin, /bin. */
function binarySearchDirs(sourceEnv: NodeJS.ProcessEnv): string[] {
	const home = sourceEnv.HOME ?? homedir();
	const dirs = [
		dirname(process.execPath),
		...(sourceEnv.PATH ?? "").split(":").filter((d) => d.length > 0 && d.startsWith("/")),
		"/usr/local/bin",
		join(home, ".cargo", "bin"),
		join(home, ".local", "bin"),
		"/usr/bin",
		"/bin",
	];
	try {
		for (const tc of readdirSync(join(home, ".rustup", "toolchains"))) {
			dirs.push(join(home, ".rustup", "toolchains", tc, "bin"));
		}
	} catch {
		/* no rustup */
	}
	return [...new Set(dirs)];
}

/** Resolve an allowlisted bare binary name to its host path, or undefined. */
function resolveCommandBinary(
	binary: string,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
	for (const d of binarySearchDirs(sourceEnv)) {
		const candidate = join(d, binary);
		try {
			accessSync(candidate, fsConstants.X_OK);
			if (!lstatSync(candidate).isDirectory()) return candidate;
		} catch {
			/* try next */
		}
	}
	return undefined;
}

/** Bubblewrap argv containing PR code (mirrors services/review-app/sandbox.ts):
 * no network, pid/ipc/uts/user namespaces, cleared env, host fs invisible
 * except /usr, the interpreter dir, a size-bounded tmpfs at
 * TREX_SANDBOX_TMP, and the run cwd bound READ-ONLY at /work so PR code
 * can neither persist writes into the host checkout nor overwrite a
 * loaded module mid-run and restore it before exit (before/after
 * snapshot diffs cannot see that). Only explicitly listed existing
 * required-artifact paths (opts.writablePaths) are re-bound writable
 * over the read-only tree; scratch writes go to TREX_SANDBOX_TMP. The
 * host tmpdir as a whole is never bound:
 * other host /tmp files are invisible and nothing written inside the
 * sandbox persists on the host after the run. */
export function buildTrexSandboxArgs(
	command: readonly string[],
	opts: {
		cwd: string;
		env: Record<string, string>;
		bunDir?: string;
		tmpDirPath?: string;
		shadowPaths?: readonly string[];
		writablePaths?: readonly WritablePathSpec[];
		binaryPaths?: readonly string[];
		/** Argv placed before the command, to report how it ended. */
		reporter?: readonly string[];
	},
): string[] {
	const bunDir = opts.bunDir ?? dirname(process.execPath);
	// F-31: bind only the interpreter/command executable FILES, never the
	// whole interpreter directory (which may be a broad dir such as $HOME
	// holding credentials). Ancestor --dir entries let bwrap place them.
	const interpreterFiles = [
		...new Set([
			...(opts.binaryPaths ?? []),
			...(command[0] && !command[0].includes("/") && !command[0].includes("\\")
				? [join(bunDir, command[0])]
				: []),
			join(bunDir, basename(process.execPath)),
			process.execPath,
		]),
	];
	// F-31: /usr files bind in place (already public); every other file binds
	// to /trex-bin/<basename> so HOME-derived ancestor dirs/PATH never appear
	// in-sandbox. First file wins per destination basename (F-55:
	// binaryPaths are listed first, so the resolved command binary wins
	// any basename collision; the execPath fallback shares a basename
	// only when it is the same tool).
	const seenDest = new Set<string>();
	const bunBindArgs: string[] = [];
	let needsSynthetic = false;
	for (const f of interpreterFiles) {
		const dest = f.startsWith("/usr/") ? f : `${TREX_SYNTHETIC_BIN}/${basename(f)}`;
		if (dest.startsWith(`${TREX_SYNTHETIC_BIN}/`)) needsSynthetic = true;
		if (seenDest.has(dest)) continue;
		seenDest.add(dest);
		bunBindArgs.push("--ro-bind-try", f, dest);
	}
	if (needsSynthetic) bunBindArgs.unshift("--dir", TREX_SYNTHETIC_BIN);
	const sandboxPath = [
		...new Set([
			...(needsSynthetic ? [TREX_SYNTHETIC_BIN] : []),
			...(opts.binaryPaths ?? []).filter((f) => f.startsWith("/usr/")).map((f) => dirname(f)),
			...(bunDir.startsWith("/usr/") ? [bunDir] : []),
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
		]),
	].join(":");
	const args = [
		"--die-with-parent",
		"--unshare-net",
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		// Exact --unshare-user (not -try): bubblewrap rejects
		// --disable-userns paired with --unshare-user-try.
		"--unshare-user",
		"--disable-userns",
		"--hostname",
		"ultrathink-trextend",
		"--clearenv",
		"--setenv",
		"HOME",
		"/tmp/home",
		"--setenv",
		"PATH",
		sandboxPath,
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		// F-53: both tmpfs mounts are size-bounded; a bare --tmpfs is
		// unbounded (half of RAM) and PR code could fill RAM via /tmp.
		// bwrap has no inline `:size=` dest suffix (it would mount at the
		// literal path "/tmp:size=64m"); the size comes from a preceding
		// --size flag, verified against bwrap 0.9.
		"--size",
		`${64 * 1024 * 1024}`,
		"--tmpfs",
		"/tmp",
		// Size-bounded tmpfs (RAM-backed, never host disk) instead of a
		// writable host-directory bind that PR code could use to fill disk.
		"--size",
		`${64 * 1024 * 1024}`,
		"--tmpfs",
		TREX_SANDBOX_TMP,
		"--dir",
		"/tmp/home",
		"--ro-bind",
		"/usr",
		"/usr",
		"--symlink",
		"usr/bin",
		"/bin",
		"--symlink",
		"usr/lib",
		"/lib",
		"--symlink",
		"usr/lib64",
		"/lib64",
		...bunBindArgs,
		"--ro-bind",
		opts.cwd,
		"/work",
		"--chdir",
		"/work",
	];
	// Only explicitly listed, already-existing required-artifact paths
	// themselves are writable, re-bound over the read-only /work tree
	// (F-32/F-29): an exact file (or exact directory artifact) only, never
	// a parent/ancestor, so siblings stay read-only.
	const boundWritable = new Set<string>();
	const boundWritableRel: string[] = [];
	for (const rawRel of opts.writablePaths ?? []) {
		const rel = normalizeWritablePath(rawRel).path;
		if (!rel || rel.includes("..") || rel.startsWith("/") || isForbiddenRequiredArtifact(rel))
			continue;
		// F-28: refuse symlink components / paths escaping cwd; a bind of
		// the symlink target would persist sandbox writes on the host.
		const contained = containedWritableRealpath(opts.cwd, rel);
		if (!contained) continue;
		const segments = rel.split("/").filter((s) => s.length > 0 && s !== ".");
		let existing = segments.length;
		for (let i = 0; i < segments.length; i += 1) {
			try {
				lstatSync(join(opts.cwd, ...segments.slice(0, i + 1)));
			} catch {
				existing = i;
				break;
			}
		}
		if (existing !== segments.length) continue;
		const inside = `/work/${segments.join("/")}`;
		if (boundWritable.has(inside)) continue;
		boundWritable.add(inside);
		boundWritableRel.push(segments.join("/"));
		args.push("--bind", contained, inside);
	}
	// Shadow host secrets/.git inside the writable /work bind (F-17), by
	// host shape: a directory takes a tmpfs mount, while a regular file or
	// symlink (a linked worktree's .git is a gitfile) takes a read-only
	// /dev/null bind, because tmpfs over a non-directory fails bubblewrap
	// setup and a file bind over a directory fails the other way.
	const pushShadow = (rel: string): void => {
		if (!rel || rel.includes("..") || rel.startsWith("/")) return;
		let isDir: boolean;
		try {
			// Follow symlinks for shape: a symlink-to-dir needs the tmpfs
			// shadow, a file/gitfile symlink gets the /dev/null bind.
			isDir = statSync(join(opts.cwd, rel)).isDirectory();
		} catch {
			// Absent on the host under the read-only /work bind: nothing to
			// shadow. But under a WRITABLE artifact bind the runner can
			// create this path mid-run, so shadow it anyway (F-38): the
			// writable mount lets bubblewrap materialise the dest.
			const underWritable = boundWritableRel.some((b) => rel === b || rel.startsWith(`${b}/`));
			if (!underWritable) return;
			// F-54: guess the absent path's shape from the writable spec
			// covering it when known (an exact file artifact shadows as a
			// file bind), else known credential dirs vs everything else
			// (env/credential files shadow as /dev/null file binds).
			const base = rel.split("/").pop() ?? "";
			const coveringSpec = (opts.writablePaths ?? [])
				.map((s) => normalizeWritablePath(s))
				.filter((s) => rel === s.path || rel.startsWith(`${s.path}/`))
				.sort((a, b) => b.path.length - a.path.length)[0];
			if (coveringSpec?.kind)
				isDir = coveringSpec.kind === "directory" && rel === coveringSpec.path;
			else if (
				[".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", ".azure"].includes(base)
			)
				isDir = true;
			else isDir = false;
		}
		if (isDir) args.push("--tmpfs", `/work/${rel}`);
		else args.push("--ro-bind", "/dev/null", `/work/${rel}`);
	};
	for (const rel of [
		".git",
		".env",
		".ssh",
		".aws",
		".gnupg",
		".kube",
		".docker",
		...(opts.shadowPaths ?? []),
	])
		pushShadow(rel);
	for (const [name, value] of Object.entries(opts.env)) {
		if (name === "PATH" || name === "HOME") continue;
		args.push("--setenv", name, name === "TMPDIR" ? TREX_SANDBOX_TMP : value);
	}
	args.push("--", ...(opts.reporter ?? []), ...command);
	return args;
}

const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".mts",
	".cts",
	".py",
	".rb",
	".go",
	".rs",
	".java",
	".kt",
	".kts",
	".c",
	".h",
	".cpp",
	".cc",
	".cs",
	".php",
	".swift",
	".scala",
	".sh",
	".bash",
	".zsh",
	".md",
	".mdx",
]);

/** Basenames that must never be readable inside the sandbox even under /work (F-17/F-33).
 * F-30: legitimate source modules (token.ts, secret.ts, credentials.ts,
 * a secrets/ module dir) are NOT sensitive: source extensions are exempt
 * and bare-word matching applies only to non-directory, non-source files. */
export function isSensitiveName(name: string, isDir = false): boolean {
	const lower = name.toLowerCase();
	// F-45/F-59: a directory is sensitive for hard credential-dir shapes AND
	// compound credential-word names (token-store, secrets-prod): contents
	// of such dirs are shadowed whole, since innocuous file names inside
	// (data.bin, prod.json) would otherwise stay readable at /work. Bare
	// source dirs named exactly secrets/credentials are NOT shadowed whole
	// (their contents are checked individually by the discovery walk) --
	// shadowing them made in-sandbox imports read empty.
	if (isDir) {
		if (
			[".git", ".env", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", ".azure"].includes(
				lower,
			) ||
			lower.startsWith(".env.")
		)
			return true;
		if (
			lower === "secrets" ||
			lower === "secret" ||
			lower === "credentials" ||
			lower === "credential"
		)
			return false;
		return /(^|[-_.])(credentials?|secrets?|tokens?|passwords?|passwd|vaults?|api[-_]?keys?|service[-_]?accounts?|private[-_]?keys?)([-_.]|$)/i.test(
			name,
		);
	}
	// F-52: a source module named like a key file (id_rsa.ts) is readable
	// source, not key material; the hard id_* shapes below apply only to
	// non-source names (real keys carry no source extension).
	const earlyDot = name.lastIndexOf(".");
	if (
		earlyDot > 0 &&
		SOURCE_EXTENSIONS.has(name.slice(earlyDot).toLowerCase()) &&
		/^id_(rsa|ed25519|ecdsa|dsa)/i.test(name)
	)
		return false;
	// Hard credential shapes first (any extension): env files, key material,
	// exact credential files, SSH private-key files.
	if (
		lower.endsWith(".envrc") ||
		lower.endsWith(".env") ||
		lower.startsWith(".env.") ||
		/\.(pem|key|p12|pfx|keystore)$/i.test(name) ||
		[".npmrc", ".netrc", ".pypirc", "credentials", "credential", ".git-credentials"].includes(
			lower,
		) ||
		lower.startsWith("id_rsa") ||
		lower.startsWith("id_ed25519") ||
		lower.startsWith("id_ecdsa") ||
		lower.startsWith("id_dsa")
	)
		return true;
	// F-32: source-extension exemption BEFORE credential-word matching, so
	// token.ts/secret.ts/password.ts/apiKey.ts/CredentialsManager.ts source
	// modules are readable in-sandbox; data-shaped files (token.json,
	// credentials.yaml) still shadow via the word checks below.
	const dot = name.lastIndexOf(".");
	if (!isDir && dot > 0 && SOURCE_EXTENSIONS.has(name.slice(dot).toLowerCase())) return false;
	if (
		/(^|[-_.])(credentials?|secrets?|tokens?|passwords?|passwd|api[-_]?keys?|service[-_]?accounts?)([-_.]|$)/i.test(
			name,
		) ||
		/credentials?/i.test(name)
	)
		return true;
	if (isDir) {
		return (
			[".git", ".env", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", ".azure"].includes(
				name,
			) ||
			/(secret|credential|passwd|password|vault|api[-_]?key|service[-_]?account|private[-_]?key)/i.test(
				name,
			)
		);
	}
	return (
		name === ".git" ||
		name === ".env" ||
		name.startsWith(".env.") ||
		name === ".ssh" ||
		name === ".aws" ||
		name === ".gnupg" ||
		name === ".kube" ||
		name === ".docker" ||
		name === ".config" ||
		name === ".azure" ||
		name === ".npmrc" ||
		name === ".netrc" ||
		name === ".pypirc" ||
		name === "credentials" ||
		name.startsWith("id_rsa") ||
		name.startsWith("id_ed25519") ||
		name.startsWith("id_ecdsa") ||
		name.startsWith("id_dsa") ||
		/\.(pem|key|p12|pfx|keystore)$/i.test(name) ||
		/(^|[-_.])(credentials?|secrets?|tokens?|passwords?|passwd|api[-_]?keys?|service[-_]?accounts?)([-_.]|$)/i.test(
			name,
		)
	);
}

const SHADOW_MAX_DEPTH = 32;
const SHADOW_MAX_ENTRIES = 50_000;
/** Cap on emitted shadow binds so argv+envp can never approach ARG_MAX (E2BIG). */
const SHADOW_MAX_EMITTED = 512;

/** Bounded discovery (F-32) of sensitive paths under cwd to shadow inside /work. Descends everywhere except node_modules/.git (shadowed/huge); symlinks with a sensitive name or sensitive target basename are shadowed too. */
export function discoverShadowPaths(cwd: string): string[] {
	const out: string[] = [];
	let seen = 0;
	// F-50: bounded wall-clock for the synchronous walk (the async runner
	// path additionally yields between its two discoveries).
	const shadowDeadline = Date.now() + 10_000;
	// F-45: no arbitrary depth cap -- credentials nested beyond the old
	// 32 levels were simply never discovered. The entry/emitted budgets
	// (which throw) bound the walk instead; real directories cannot cycle.
	void SHADOW_MAX_DEPTH;
	// F-51: inheritedSensitive propagates through bare secrets/credentials
	// dirs (not sensitive by name alone) so innocuous-named data files
	// inside them (secrets/prod.json) are shadowed whole.
	const bareSensitiveDir = (name: string): boolean =>
		["secrets", "secret", "credentials", "credential"].includes(name.toLowerCase());
	const walk = (
		rel: string,
		depth = 0,
		inheritedSensitive = false,
		ancestorReals: readonly string[] = [],
	): void => {
		// F-32: truncation is a refusal, never a partial shadow list -- a
		// flooded walk must not leave a host secret readable at /work.
		if (seen > SHADOW_MAX_ENTRIES)
			throw new SandboxRefusal("shadow discovery truncated (entry budget); refusing run");
		if (seen % 512 === 0 && Date.now() > shadowDeadline)
			throw new SandboxRefusal("shadow discovery deadline exceeded; refusing run");
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(cwd, rel) : cwd, { withFileTypes: true });
		} catch (error) {
			// F-45: an unreadable directory must refuse, never silently
			// skip (its credential files would stay readable at /work).
			// ENOENT (vanished mid-walk) is the only safe skip.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw new SandboxRefusal(
				`shadow discovery unreadable directory "${rel || "."}"; refusing run`,
			);
		}
		for (const entry of entries) {
			seen += 1;
			if (seen > SHADOW_MAX_ENTRIES)
				throw new SandboxRefusal("shadow discovery truncated (entry budget); refusing run");
			// F-49: deadline checked per entry, not only on walk entry, so a
			// single huge directory cannot block the event loop (and starve
			// the worktree-ownership heartbeat) until the walk returns.
			if (Date.now() > shadowDeadline)
				throw new SandboxRefusal("shadow discovery deadline exceeded; refusing run");
			const path = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) {
				let targetBase = "";
				let targetText = "";
				try {
					targetText = readlinkSync(join(cwd, path));
					targetBase = targetText.split(/[\\/]/).pop() ?? "";
				} catch {
					/* unreadable link */
				}
				// F-51: sensitivity must propagate through the link target's
				// whole path (any component), not only its basename, and
				// through innocuous-named symlinked dirs into their children.
				let targetReal = "";
				let targetIsDir = false;
				try {
					targetReal = realpathSync(join(cwd, path));
					targetIsDir = statSync(join(cwd, path)).isDirectory();
				} catch {
					/* broken link */
				}
				const targetSegs = [...targetText.split(/[\\/]/), ...targetReal.split(/[\\/]/)].filter(
					Boolean,
				);
				const targetSensitive =
					isSensitiveName(targetBase) ||
					targetSegs.some((s) => bareSensitiveDir(s)) ||
					targetSegs.some((s) => isSensitiveName(s, true)) ||
					// F-52 (round 3): any sensitive-word component in the
					// target path (not only bare secrets/credentials)
					// makes the reached file sensitive.
					targetSegs.some((s) =>
						/(secret|credential|passwd|password|vault|token|api[-_]?key|private[-_]?key)/i.test(s),
					);
				if (
					inheritedSensitive ||
					isSensitiveName(entry.name, targetIsDir) ||
					isSensitiveName(entry.name) ||
					targetSensitive
				) {
					if (out.length >= SHADOW_MAX_EMITTED)
						throw new SandboxRefusal("shadow discovery truncated (emitted budget); refusing run");
					out.push(path);
					continue;
				}
				if (targetIsDir && !ancestorReals.includes(targetReal))
					walk(
						path,
						depth + 1,
						inheritedSensitive ||
							bareSensitiveDir(entry.name) ||
							/(secret|credential|passwd|password|vault|token)/i.test(entry.name) ||
							targetSegs.some(
								(s) =>
									bareSensitiveDir(s) || /(secret|credential|passwd|password|vault|token)/i.test(s),
							),
						[...ancestorReals, targetReal],
					);
				continue;
			}
			if (inheritedSensitive || isSensitiveName(entry.name, entry.isDirectory())) {
				if (out.length >= SHADOW_MAX_EMITTED)
					throw new SandboxRefusal("shadow discovery truncated (emitted budget); refusing run");
				out.push(path);
				continue;
			}
			if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
				let dirReal = path;
				try {
					dirReal = realpathSync(join(cwd, path));
				} catch {
					/* lexical */
				}
				if (!ancestorReals.includes(dirReal))
					walk(
						path,
						depth + 1,
						inheritedSensitive ||
							bareSensitiveDir(entry.name) ||
							/(secret|credential|passwd|password|vault|token)/i.test(entry.name),
						[...ancestorReals, dirReal],
					);
			}
		}
	};
	walk("");
	return out;
}

/** F-50: async shadow discovery -- yields every 256 entries so timers (worktree-lock heartbeat) fire during large walks. Mirrors discoverShadowPaths budgets/refusals. */
async function discoverShadowPathsAsync(cwd: string): Promise<string[]> {
	const out: string[] = [];
	let seen = 0;
	const deadline = Date.now() + 10_000;
	const bareSensitiveDir = (name: string): boolean =>
		["secrets", "secret", "credentials", "credential"].includes(name.toLowerCase());
	const yieldNow = async (): Promise<void> => {
		await new Promise<void>((r) => setImmediate(r));
	};
	const walk = async (
		rel: string,
		inheritedSensitive = false,
		ancestorReals: readonly string[] = [],
	): Promise<void> => {
		if (seen > SHADOW_MAX_ENTRIES)
			throw new SandboxRefusal("shadow discovery truncated (entry budget); refusing run");
		let entries: Dirent<string>[];
		try {
			entries = await readdirAsync(rel ? join(cwd, rel) : cwd, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw new SandboxRefusal(
				`shadow discovery unreadable directory "${rel || "."}"; refusing run`,
			);
		}
		for (const entry of entries) {
			seen += 1;
			if (seen > SHADOW_MAX_ENTRIES)
				throw new SandboxRefusal("shadow discovery truncated (entry budget); refusing run");
			if (seen % 256 === 0) {
				if (Date.now() > deadline)
					throw new SandboxRefusal("shadow discovery deadline exceeded; refusing run");
				await yieldNow();
			}
			const path = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) {
				let targetBase = "";
				let targetText = "";
				let targetReal = "";
				let targetIsDir = false;
				try {
					targetText = await readlinkAsync(join(cwd, path));
					targetBase = targetText.split(/[\\/]/).pop() ?? "";
				} catch {
					/* ignore */
				}
				try {
					targetReal = await realpathAsync(join(cwd, path));
					targetIsDir = (await statAsync(join(cwd, path))).isDirectory();
				} catch {
					/* broken */
				}
				const targetSegs = [...targetText.split(/[\\/]/), ...targetReal.split(/[\\/]/)].filter(
					Boolean,
				);
				const targetSensitive =
					isSensitiveName(targetBase) ||
					targetSegs.some((s) => bareSensitiveDir(s)) ||
					targetSegs.some((s) => isSensitiveName(s, true)) ||
					targetSegs.some((s) =>
						/(secret|credential|passwd|password|vault|token|api[-_]?key|private[-_]?key)/i.test(s),
					);
				if (
					inheritedSensitive ||
					isSensitiveName(entry.name, targetIsDir) ||
					isSensitiveName(entry.name) ||
					targetSensitive
				) {
					if (out.length >= SHADOW_MAX_EMITTED)
						throw new SandboxRefusal("shadow discovery truncated (emitted budget); refusing run");
					out.push(path);
					continue;
				}
				if (targetIsDir && !ancestorReals.includes(targetReal))
					await walk(
						path,
						inheritedSensitive ||
							bareSensitiveDir(entry.name) ||
							/(secret|credential|passwd|password|vault|token)/i.test(entry.name) ||
							targetSegs.some(
								(s) =>
									bareSensitiveDir(s) || /(secret|credential|passwd|password|vault|token)/i.test(s),
							),
						[...ancestorReals, targetReal],
					);
				continue;
			}
			if (inheritedSensitive || isSensitiveName(entry.name, entry.isDirectory())) {
				if (out.length >= SHADOW_MAX_EMITTED)
					throw new SandboxRefusal("shadow discovery truncated (emitted budget); refusing run");
				out.push(path);
				continue;
			}
			if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
				let dirReal = path;
				try {
					dirReal = await realpathAsync(join(cwd, path));
				} catch {
					/* lexical */
				}
				if (!ancestorReals.includes(dirReal))
					await walk(
						path,
						inheritedSensitive ||
							bareSensitiveDir(entry.name) ||
							/(secret|credential|passwd|password|vault|token)/i.test(entry.name),
						[...ancestorReals, dirReal],
					);
			}
		}
	};
	await walk("");
	return out;
}

export function createSandboxRunner(
	config: TrexSandboxConfig,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): TrexCommandRunner {
	return async (command, options) => {
		const started = Date.now();
		const rawBinary = command[0] ?? "";
		if (rawBinary.includes("/") || rawBinary.includes("\\")) {
			throw new SandboxRefusal(
				`executable "${rawBinary}" must be a bare allowlisted name, not a path (fail-closed)`,
			);
		}
		const binary = rawBinary;
		if (command.length === 0 || !config.commandAllowlist.includes(binary)) {
			throw new SandboxRefusal(
				`executable "${binary || "(empty)"}" is not on the sandbox command allowlist`,
			);
		}
		const dangerous = dangerousInterpreterFlag(binary, command.slice(1));
		if (dangerous) {
			throw new SandboxRefusal(
				`inline-code interpreter flag "${dangerous}" for "${binary}" is refused; the command allowlist is not a sandbox boundary`,
			);
		}
		const { env, stripped } = buildSandboxEnv(sourceEnv, config.envAllowlist);
		// HOME/PATH are pinned inside bubblewrap (buildTrexSandboxArgs); the
		// host home is never bound in, so credential files there don't exist.
		const cap = config.maxOutputBytes;
		// Trusted host preflight (F-18): binary absence on the host binds
		// is the ONLY exec-failure env-gap signal; PR stdout/stderr text
		// claiming a bwrap exec failure is scored, never trusted.
		const resolvedBinary = resolveCommandBinary(binary, sourceEnv);
		{
			const found = resolvedBinary !== undefined;
			if (!found) {
				return {
					exitCode: 127,
					stdout: "",
					stderr: "",
					timedOut: false,
					memoryExceeded: false,
					outputExceeded: false,
					spawnFailed: true,
					execFailed: true,
					memoryEnforced: false,
					// F-47: report the scrubbed env buildSandboxEnv() computed, like the E2BIG path.
					envNames: Object.keys(env).sort(),
					envStripped: stripped,
					durationMs: Date.now() - started,
				};
			}
		}
		// F-29: pre-create the EXACT artifact path (contained parents plus
		// an empty file for dotted basenames, a dir otherwise) so exactly
		// that path can be bound writable -- never an ancestor subtree.
		// Refused when any existing component is a symlink.
		// F-45: track runner-created placeholders; untouched ones are
		// removed before settle so classify() cannot count them as produced.
		const precreated: {
			abs: string;
			kind: "file" | "directory";
			ino: number;
			mtimeMs: number;
			ctimeMs: number;
		}[] = [];
		// F-45: parent dirs created for nested artifacts are tracked too,
		// so an aborted/refused run leaves no empty dirs in the checkout.
		const precreatedDirs: { abs: string; ino: number; mtimeMs: number; ctimeMs: number }[] = [];
		const cleanupPrecreated = (): void => {
			for (const p of [...precreated].reverse()) {
				try {
					const st = lstatSync(p.abs);
					if (st.ino !== p.ino || st.mtimeMs !== p.mtimeMs || st.ctimeMs !== p.ctimeMs) continue;
					if (p.kind === "file") {
						if (st.size === 0) rmSync(p.abs, { force: true });
					} else if (st.isDirectory() && readdirSync(p.abs).length === 0)
						rmSync(p.abs, { force: true });
				} catch {
					/* already gone */
				}
			}
			for (const p of [...precreatedDirs].reverse()) {
				try {
					const st = lstatSync(p.abs);
					if (
						st.ino !== p.ino ||
						st.mtimeMs !== p.mtimeMs ||
						st.ctimeMs !== p.ctimeMs ||
						!st.isDirectory() ||
						st.isSymbolicLink() ||
						readdirSync(p.abs).length !== 0
					)
						continue;
					rmSync(p.abs, { force: true });
				} catch {
					/* already gone */
				}
			}
		};
		for (const rawSpec of options.writablePaths ?? []) {
			const spec = normalizeWritablePath(rawSpec);
			const rel = spec.path;
			const segs = rel.split("/").filter((s) => s.length > 0 && s !== ".");
			if (segs.length === 0 || segs.some((s) => s === "..") || isForbiddenRequiredArtifact(rel))
				continue;
			let cur = options.cwd;
			let symlinked = false;
			for (const seg of segs) {
				cur = join(cur, seg);
				try {
					if (lstatSync(cur).isSymbolicLink()) symlinked = true;
				} catch {
					break;
				}
			}
			if (symlinked) continue;
			try {
				if (segs.length > 1) {
					const missingParents: string[] = [];
					let parentCur = options.cwd;
					for (const seg of segs.slice(0, -1)) {
						parentCur = join(parentCur, seg);
						try {
							lstatSync(parentCur);
						} catch {
							missingParents.push(parentCur);
						}
					}
					mkdirSync(join(options.cwd, ...segs.slice(0, -1)), { recursive: true });
					for (const parentAbs of missingParents) {
						try {
							const st = lstatSync(parentAbs);
							if (st.isDirectory() && !st.isSymbolicLink())
								precreatedDirs.push({
									abs: parentAbs,
									ino: st.ino,
									mtimeMs: st.mtimeMs,
									ctimeMs: st.ctimeMs,
								});
						} catch {
							/* best-effort */
						}
					}
				}
				const dest = join(options.cwd, ...segs);
				try {
					lstatSync(dest);
				} catch {
					// F-46: explicit kind (or trailing slash) decides; the dot
					// heuristic alone created dist.v1 as a file and bare
					// extensionless files (out) as directories.
					const kind = spec.kind ?? guessedWritableKind(rel);
					if (kind === "file") writeFileSync(dest, "");
					else mkdirSync(dest, { recursive: true });
					try {
						const st = lstatSync(dest);
						precreated.push({
							abs: dest,
							kind,
							ino: st.ino,
							mtimeMs: st.mtimeMs,
							ctimeMs: st.ctimeMs,
						});
					} catch {
						/* best-effort */
					}
				}
			} catch {
				/* no bind emitted for an uncreatable artifact */
			}
		}
		// F-55: no host scratch directory is created under cwd (or anywhere
		// on the host) per run -- buildTrexSandboxArgs mounts a size-bounded
		// tmpfs at /tmp and /tmp/scratch, so nothing host-side persists or
		// leaks into the snapshot/restore tree on process death.
		// F-45: re-validate every writable bind immediately before spawn
		// (after pre-create, where a symlink swap would land): no symlink
		// component, contained realpath, and pre-created inodes unchanged.
		// Any drift refuses the run instead of binding through a swapped link.
		for (const rawSpec of options.writablePaths ?? []) {
			const rel = normalizeWritablePath(rawSpec).path;
			const segs = rel.split("/").filter((s) => s.length > 0 && s !== ".");
			if (segs.length === 0 || segs.some((s) => s === "..")) continue;
			if (!containedWritableRealpath(options.cwd, rel)) {
				// F-45: a simply-missing/uncreatable artifact gets no bind
				// (exact-bind-only, as in buildTrexSandboxArgs), not a full
				// refusal; only a symlink component (drift/escape) refuses.
				let cur = options.cwd;
				let symlinked = false;
				let missing = false;
				for (const seg of segs) {
					cur = join(cur, seg);
					try {
						if (lstatSync(cur).isSymbolicLink()) symlinked = true;
					} catch {
						missing = true;
						break;
					}
				}
				if (missing && !symlinked) continue;
				cleanupPrecreated();
				throw new SandboxRefusal(
					`writable artifact "${rel}" failed pre-spawn containment revalidation (symlink/escape/drift); refusing run`,
				);
			}
			const pre = precreated.find((p) => p.abs === join(options.cwd, ...segs));
			if (pre) {
				try {
					const st = lstatSync(pre.abs);
					if (st.isSymbolicLink() || st.ino !== pre.ino)
						throw new SandboxRefusal(
							`writable artifact "${rel}" changed between pre-create and spawn; refusing run`,
						);
				} catch (e) {
					cleanupPrecreated();
					throw e instanceof SandboxRefusal
						? e
						: new SandboxRefusal(
								`writable artifact "${rel}" failed pre-spawn revalidation; refusing run`,
							);
				}
			}
		}
		// F-45: no host scratch dir is created -- buildTrexSandboxArgs mounts
		// a fresh tmpfs at /tmp and /tmp/scratch (TMPDIR remapped there), so a
		// host mkdtemp dir would be unused dead weight leaking on process death.
		return await new Promise<SandboxedRunResult>((resolve, reject) => {
			const start = async (): Promise<void> => {
				let child: ReturnType<typeof spawn>;
				try {
					// F-45: discover shadow binds, build args, then re-discover
					// and re-validate writable containment immediately before
					// spawn; any drift (new/vanished shadow path, symlink swap)
					// refuses instead of binding a stale snapshot of the tree.
					// F-50: yield so worktree-ownership heartbeat timers run
					// between the two synchronous shadow discoveries.
					await new Promise<void>((r) => setImmediate(r));
					// F-49: ONE synchronous discovery per run (was two, with only
					// a setImmediate between them -- neither yield protects the
					// heartbeat during a walk). The per-entry deadline inside
					// discoverShadowPaths bounds the single walk; a second walk
					// doubled the worst-case event-loop block.
					const shadowPaths = await discoverShadowPathsAsync(options.cwd);
					const reporter = existsSync(SIGNAL_REPORTER_BINARY) ? SIGNAL_REPORTER : [];
					const bwrapArgs = buildTrexSandboxArgs(command, {
						cwd: options.cwd,
						env,
						bunDir: dirname(process.execPath),
						shadowPaths,
						writablePaths: options.writablePaths ?? [],
						binaryPaths: resolvedBinary ? [resolvedBinary] : [],
						reporter,
					});
					for (const rawSpec of options.writablePaths ?? []) {
						const rel = normalizeWritablePath(rawSpec).path;
						if (!rel || containedWritableRealpath(options.cwd, rel)) continue;
						// F-45: missing artifact => no bind only; symlink => refuse.
						const segs2 = rel.split("/").filter((s) => s.length > 0 && s !== ".");
						let cur2 = options.cwd;
						let symlinked2 = false;
						for (const seg of segs2) {
							cur2 = join(cur2, seg);
							try {
								if (lstatSync(cur2).isSymbolicLink()) symlinked2 = true;
							} catch {
								break;
							}
						}
						if (symlinked2)
							throw new SandboxRefusal(
								`writable artifact "${rel}" failed spawn-time revalidation; refusing run`,
							);
					}
					child = spawn("bwrap", bwrapArgs, {
						cwd: options.cwd,
						env: {},
						// The last pipe is SIGNAL_REPORTER_FD.
						stdio: ["ignore", "pipe", "pipe", "pipe"],
						detached: true,
					});
					if (child.pid !== undefined) {
						try {
							options.onSpawn?.(child.pid);
						} catch {
							/* spawn-pid registration is best-effort provenance */
						}
					} // F-67 (overlap): report the exact sanctioned launcher pid synchronously at spawn so the fixer mediation can exempt only the real runner tree (root + its descendants), never any pid first seen while a run is merely in flight
				} catch (error) {
					cleanupPrecreated();
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "E2BIG") {
						// PR-tree-forced argv overflow is scored, never a trusted env gap.
						resolve({
							exitCode: null,
							stdout: "",
							stderr: "Error: spawn bwrap E2BIG argument list too long",
							timedOut: false,
							memoryExceeded: false,
							outputExceeded: false,
							spawnFailed: false,
							memoryEnforced: false,
							envNames: Object.keys(env).sort(),
							envStripped: stripped,
							durationMs: Date.now() - started,
						});
						return;
					}
					reject(error instanceof Error ? error : new Error(String(error)));
					return;
				}
				let stdout = "";
				let stderr = "";
				// F-34: stateful decoders buffer partial multibyte sequences
				// across pipe chunks (and the cap slice) instead of corrupting
				// them into U+FFFD per independent chunk decode.
				const stdoutDecoder = new StringDecoder("utf8");
				const stderrDecoder = new StringDecoder("utf8");
				let stdoutBytes = 0;
				let stderrBytes = 0;
				let timedOut = false;
				let aborted = false;
				let memoryExceeded = false;
				let outputExceeded = false;
				let spawnFailed = false;
				let memoryEnforced = false;
				let memoryEnumerationFailed = false;
				let settled = false;
				let killSent = false;
				let termSignal: string | null = null;
				let signalReport = "";
				const reportPipe = child.stdio[SIGNAL_REPORTER_FD] as Readable | null | undefined;
				// Bun opens a pipe past stderr as a socket, and a failed open arrives
				// later as an "error" event, which unhandled ends the whole process
				// (seen on Bun 1.2: ENOENT "Failed to connect"). The report is then
				// lost and a signal death stays its exit code, as without Perl.
				reportPipe?.on("error", () => {
					// The report is lost with its pipe; the child's exit code stands.
				});
				let grace: ReturnType<typeof setTimeout> | undefined;
				const killGroup = (): void => {
					if (killSent) return;
					killSent = true;
					termSignal = "SIGKILL";
					// Kill every known descendant (incl. detached grandchildren
					// in their own process group) by pid, best-effort via /proc.
					// Inside the pid namespace a double-forked grandchild is
					// reparented to the ns init and dies with the namespace too.
					if (child.pid !== undefined) {
						for (const pid of descendantPids(child.pid).pids.reverse()) {
							try {
								process.kill(pid, "SIGKILL");
							} catch {
								// Already exited between enumeration and kill.
							}
						}
						try {
							process.kill(-child.pid, "SIGKILL");
						} catch {
							// Process group already gone.
						}
					}
					try {
						child.kill("SIGKILL");
					} catch {
						// Child already settled.
					}
					child.stdout?.destroy();
					child.stderr?.destroy();
					reportPipe?.destroy();
					// F-53: do not settle on a fixed 250ms grace while a
					// setsid/reparented grandchild may still be alive and
					// writing to writable binds. Re-kill enumerated
					// descendants until none remain (bounded at 2s); inside
					// the pid namespace they also die with the namespace.
					const graceDeadline = Date.now() + 2_000;
					const graceTick = (): void => {
						if (settled) return;
						if (child.pid !== undefined) {
							const { pids: remaining } = descendantPids(child.pid);
							for (const pid of remaining.reverse()) {
								try {
									process.kill(pid, "SIGKILL");
								} catch {
									/* already exited */
								}
							}
							if (remaining.length > 0 && Date.now() < graceDeadline) {
								grace = setTimeout(graceTick, 50);
								return;
							}
						}
						finish(null);
					};
					grace = setTimeout(graceTick, 50);
				};
				const onAbort = (): void => {
					if (settled) return;
					aborted = true;
					killGroup();
				};
				const finish = (exitCode: number | null, signal: string | null = null) => {
					if (settled) return;
					settled = true;
					// F-45: never leak the abort listener -- a later abort on a
					// reused signal must not re-enter killGroup() for a settled run.
					options.signal?.removeEventListener("abort", onAbort);
					// A signal the host saw, or our own kill, outranks the report.
					// Only a reported signal voids the numeric exit code, which
					// is then bubblewrap's spelling of that signal.
					const reported = (signal ?? termSignal) ? null : reportedSignal(exitCode, signalReport);
					const mappedSignal = signal ?? termSignal ?? reported;
					const effectiveExitCode = reported === null ? exitCode : null;
					// F-45: no cleanupPrecreated() here -- untouched placeholders
					// are removed by the loop's restore handling AFTER
					// classify(), so a legitimately produced empty artifact
					// (e.g. an empty dir) is not deleted before classify sees it.
					if (grace !== undefined) clearTimeout(grace);
					clearTimeout(timer);
					clearInterval(poll);
					// F-58: a secret straddling the byte cap is sliced mid-token
					// and its fragment no longer matches redaction patterns.
					// On overflow, drop the trailing partial line/word (the
					// cap-edge fragment) before redaction/publication.
					const dropCapFragment = (s: string): string => {
						if (!outputExceeded) return s;
						const cut = Math.max(s.lastIndexOf("\n"), s.lastIndexOf(" "));
						return cut > 0 ? s.slice(0, cut) : "";
					};
					resolve({
						exitCode: effectiveExitCode,
						signal: mappedSignal,
						stdout: redactSecrets(dropCapFragment(stdout)),
						stderr: redactSecrets(dropCapFragment(stderr)),
						timedOut,
						aborted,
						memoryExceeded,
						outputExceeded,
						spawnFailed,
						memoryEnforced,
						memoryEnumerationFailed,
						envNames: Object.keys(env).sort(),
						envStripped: stripped,
						durationMs: Date.now() - started,
					});
				};
				const timer = setTimeout(() => {
					timedOut = true;
					killGroup();
				}, config.timeoutMs);
				const poll = setInterval(() => {
					if (child.pid === undefined) return;
					// F-75: writable artifact binds are host-backed with no bwrap size quota; poll their host size and kill past 64MiB so a run cannot fill runner disk before post-run restore.
					if (options.writablePaths && options.writablePaths.length > 0) {
						let total = 0;
						let seenEntries = 0;
						const walkSize = (p: string): void => {
							if (total > 67_108_864 || seenEntries > 10_000) return;
							seenEntries += 1;
							let st: ReturnType<typeof lstatSync>;
							try {
								st = lstatSync(p);
							} catch {
								return;
							}
							if (st.isSymbolicLink()) return;
							if (st.isFile()) {
								total += st.size;
								return;
							}
							if (st.isDirectory()) {
								let names: string[] = [];
								try {
									names = readdirSync(p);
								} catch {
									return;
								}
								for (const n of names) walkSize(join(p, n));
							}
						};
						for (const spec of options.writablePaths)
							walkSize(join(options.cwd, normalizeWritablePath(spec).path));
						// F-71: host-backed binds have no bwrap quota -- kill on byte cap, entry/node cap, or a nearly-full runner filesystem, not bytes alone.
						if (total > 67_108_864 || seenEntries > 10_000) {
							outputExceeded = true;
							killGroup();
							return;
						}
						try {
							const fsStat = statfsSync(options.cwd);
							if (fsStat.bavail * fsStat.bsize < 268_435_456) {
								outputExceeded = true;
								killGroup();
								return;
							}
						} catch {
							/* statfs unavailable */
						}
					}
					// Sum RSS over the whole descendant tree: a detached
					// grandchild must not evade the memory budget.
					let totalKb = 0;
					let seen = false;
					const { pids: descendants, complete } = descendantPids(child.pid);
					// F-47: reflect THIS poll only -- a transient incomplete poll
					// must not latch unenforced across later complete polls.
					memoryEnumerationFailed = !complete;
					for (const pid of [child.pid, ...descendants]) {
						const rssKb = readRssKb(pid);
						if (rssKb !== undefined) {
							seen = true;
							totalKb += rssKb;
						}
						// F-52: an unreadable RSS for an enumerated pid is usually
						// the normal race of a short-lived descendant exiting
						// between enumeration and read -- skip that pid only. Only
						// tree-enumeration failure (!complete above) marks memory
						// unenforced, never a per-pid read race.
					}
					if (!seen) return;
					memoryEnforced = !memoryEnumerationFailed;
					if (totalKb / 1024 > config.maxMemoryMb) {
						memoryExceeded = true;
						killGroup();
					}
				}, 50);
				options.signal?.addEventListener("abort", onAbort, { once: true });
				if (options.signal?.aborted) onAbort();
				const onData = (isStdout: boolean, chunk: Buffer): void => {
					// F-21: cap accounting is in BYTES (chunk.byteLength), not
					// decoded-string characters (multibyte UTF-8 is up to
					// 4 bytes/char); slicing is by byte subarray.
					const curBytes = isStdout ? stdoutBytes : stderrBytes;
					const exceedsCap = curBytes + chunk.byteLength > cap;
					if (curBytes < cap) {
						const kept = (isStdout ? stdoutDecoder : stderrDecoder).write(
							chunk.subarray(0, cap - curBytes),
						);
						if (isStdout) stdout += kept;
						else stderr += kept;
					}
					if (isStdout) stdoutBytes += chunk.byteLength;
					else stderrBytes += chunk.byteLength;
					if (exceedsCap) {
						outputExceeded = true;
						killGroup();
					}
				};
				child.stdout?.on("data", (chunk: Buffer) => onData(true, chunk));
				child.stderr?.on("data", (chunk: Buffer) => onData(false, chunk));
				reportPipe?.on("data", (chunk: Buffer) => {
					// Two digits at most; a longer report is not one of ours.
					if (signalReport.length < 3) signalReport += chunk.subarray(0, 3).toString("latin1");
				});
				child.on("error", (error) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT" && !settled) {
						// bubblewrap missing: fail closed, never fall back to a
						// bare host-uid spawn of PR code.
						settled = true;
						options.signal?.removeEventListener("abort", onAbort);
						// F-47: like finish()/sync-throw, drop runner placeholders.
						cleanupPrecreated();
						clearTimeout(timer);
						clearInterval(poll);
						reject(
							new SandboxRefusal("bubblewrap unavailable; refusing unsandboxed run (fail-closed)"),
						);
						return;
					}
					// E2BIG (PR-forced ARG_MAX overflow) is scored, not an env gap.
					if ((error as NodeJS.ErrnoException).code !== "E2BIG") spawnFailed = true;
					if (stderr.length < cap)
						stderr = `${stderr}${error.name}: ${error.message}`.slice(0, cap);
					finish(null);
				});
				child.on("close", (code, signal) => {
					// The report was written before the exit, so it is in the pipe:
					// where "close" does not wait for extra pipes, drain it first.
					if (code === null || code <= 128 || !reportPipe || reportPipe.readableEnded)
						return finish(code, signal);
					const settle = (): void => finish(code, signal);
					reportPipe.once("end", settle);
					reportPipe.once("close", settle);
					setTimeout(settle, 250);
				});
			};
			start().catch(reject);
		});
	};
}
