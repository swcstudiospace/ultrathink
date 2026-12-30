// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX full loop (Wave 3 W3a, SPE-47756) - the state machine that turns
 * the shadow reproduction wiring in `ci-suites.ts` (782a0c79,
 * lines 749-833) into a complete, advisory runtime-check loop:
 *
 *   SANDBOX_PREPARE → RUNTIME_CHECK
 *     → NO_ERRORS | NOT_RUNNABLE | ENV_GAP            (terminal)
 *     → ERRORS_FOUND → TRACE → COMMENT → FIXER_SESSION → RECHECK
 *         → RESOLVED | UNRESOLVED | RECURRED          (terminal)
 *         → TRACE (a further fixer round, while budget remains)
 *
 * Every transition is recorded on the per-run artefact with a
 * timestamp. ENV_GAP (a missing dependency/service in the sandbox) is
 * labelled `environment-gap` and NEVER scored; NOT_RUNNABLE (no
 * configured runtime check for the repo) is a distinct outcome, never
 * dressed as a pass.
 *
 * Round budget: the driver's own fix loop (`muse-fix-loop.ts`) is
 * convergence-bounded with NO round cap - it iterates while a round
 * pushes a fix or changes the score, and stops when a round produces
 * neither. TREX joins that shared budget two ways: (1) its fixer
 * rounds are capped by `min(config.maxFixerRounds, roundBudget)` where
 * `roundBudget` is the caller's remaining review-round budget, and
 * every consumed round is reported on the artefact as
 * `roundsConsumed`; (2) it applies the same convergence stop - a
 * recheck that reproduces only already-seen stable error IDs is the
 * TREX form of "the fixer produced nothing new", and short-circuits to
 * RECURRED instead of burning further rounds.
 *
 * ADVISORY POSTURE (decision already made; FORENSIC-W3 §4.3): TREX
 * ships advisory in Wave 3. The probe behind that decision counted
 * clean-case false positives at 0/3, but vacuously in part - the echo
 * host emits no findings, so a system that emits no findings cannot
 * false-positive one, and the live-Realm false-reproduction rate is
 * unproven. `TREX_VACUITY_CAVEAT` therefore travels on every artefact,
 * and in advisory mode TREX findings contribute 0 to the gate
 * (scoring.ts). Findings inform; they do not block merges.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { redactSecrets, hasSecretShape } from "../../../redact.ts";
import { refuseFfi } from "./ffi-gate.ts";
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	readlinkSync,
	readdirSync,
	realpathSync,
	statfsSync,
	statSync,
	chmodSync,
	fchmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeSync,
	type Dirent,
	type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
// Default imports: a namespace import of a builtin is read-only, so a session
// could not switch these off through it.
import nodeFs from "node:fs";
import nodeHttp from "node:http";
import nodeHttps from "node:https";
import nodeNet from "node:net";
import nodeDns from "node:dns";
import nodeCp from "node:child_process";
import nodeModule from "node:module";
import nodeWorker from "node:worker_threads";
import nodeDgram from "node:dgram";
import nodeTimers from "node:timers";
import { dirname, join, relative } from "node:path";
import { SAFE_DIFF_FLAGS } from "../../git-safe-diff.ts";
import {
	isCredentialEnvName,
	isForbiddenRequiredArtifact,
	resolveRuntimeCheck,
	type TrexLoopConfig,
	type TrexRepoCheck,
} from "./config.ts";
import {
	extractErrors,
	missingArtifactError,
	trexErrorId,
	normaliseSignature,
	type TrexError,
} from "./errors.ts";
import {
	buildSandboxEnv,
	createSandboxRunner,
	SandboxRefusal,
	type SandboxedRunResult,
	type TrexCommandRunner,
} from "./sandbox.ts";
import { buildTrexCommentBody, type CodeblockProvider, type TrexTrace } from "./comment.ts";
import {
	buildFixerSessionInput,
	type FixerResult,
	type FixerSessionInput,
	type TrexFixer,
} from "./fixer.ts";
import { toScoredFindings, trexGateContribution, type TrexScoredFinding } from "./scoring.ts";
import {
	summarizeTrexKbContext,
	trexKbMissingContext,
	type TrexKbAccess,
	type TrexKbContext,
} from "./kb-access.ts";

/** The vacuity caveat every TREX loop artefact must carry (see header). */
const TREX_VACUITY_CAVEAT =
	"TREX ships advisory in Wave 3: the clean-case false-positive count behind it (0/3, FORENSIC-W3 §4.3) is vacuous in part - the echo host that produced it emits no findings, so it cannot false-positive one - and the live-Realm false-reproduction rate is unproven. TREX findings inform; they do not block merges.";

type TrexLoopState =
	| "SANDBOX_PREPARE"
	| "RUNTIME_CHECK"
	| "NO_ERRORS"
	| "ERRORS_FOUND"
	| "NOT_RUNNABLE"
	| "ENV_GAP"
	| "TRACE"
	| "COMMENT"
	| "FIXER_SESSION"
	| "RECHECK"
	| "RESOLVED"
	| "UNRESOLVED"
	| "RECURRED";

type TrexLoopOutcome =
	"NO_ERRORS" | "NOT_RUNNABLE" | "ENV_GAP" | "RESOLVED" | "UNRESOLVED" | "RECURRED";

interface TrexTransition {
	from: TrexLoopState | "START";
	to: TrexLoopState;
	/** ISO-8601 timestamp from the injected clock. */
	at: string;
	detail?: string;
}

interface TrexRoundRecord {
	round: number;
	phase: "initial" | "recheck";
	command: string;
	exitCode: number | null;
	timedOut: boolean;
	outputExcerpt: string;
	errorIds: readonly string[];
}

/** The per-run artefact: the loop's complete, JSON-serialisable record. */
export interface TrexLoopArtefact {
	kind: "trex-loop-run";
	version: 1;
	repo: string;
	prNumber?: number;
	mode: TrexLoopConfig["mode"];
	advisory: boolean;
	vacuityCaveat: string;
	outcome: TrexLoopOutcome;
	transitions: readonly TrexTransition[];
	rounds: readonly TrexRoundRecord[];
	/** Every distinct error seen across rounds, by stable ID. Empty for NO_ERRORS / NOT_RUNNABLE / initial ENV_GAP; a recheck ENV_GAP retains prior unresolved errors. */
	errors: readonly TrexError[];
	/** Scored-category view of the unresolved errors (category "trex"); empty when nothing is scored. */
	findings: readonly TrexScoredFinding[];
	/** Contribution to the merge gate: 0 in advisory mode, by construction. */
	gateContribution: number;
	labels: readonly string[];
	/** The built GitHub comment body, when the COMMENT stage ran. Posting is the host's seam (comment.ts). */
	comment?: { body: string };
	fixerInputs: readonly FixerSessionInput[];
	fixerResults: readonly FixerResult[];
	/**
	 * KB context assembled for this run (W6, ULTRATHINK-166), present only
	 * when the `kbAccess` seam was injected: path-scoped to the errors'
	 * files, size-capped, with the read interface's freshness verdict
	 * recorded verbatim. Advisory - its absence or `missing` status never
	 * alters the outcome.
	 */
	kbContext?: TrexKbContext;
	/** Structured (never transition-text-derived) unrestored flag: fixer-controlled detail text cannot forge it. */
	hasUnrestoredPaths?: boolean;
	/** Fixer rounds consumed from the shared review-round budget. */
	roundsConsumed: number;
	roundBudget: number;
	sandbox: {
		envAllowlist: readonly string[];
		commandAllowlist: readonly string[];
		timeoutMs: number;
		maxMemoryMb: number;
	};
}

export interface TrexLoopInput {
	config: TrexLoopConfig;
	repo: string;
	prNumber?: number;
	cwd: string;
	/** Command runner seam; defaults to the hardened local sandbox runner. */
	runner?: TrexCommandRunner;
	/** Fixer seam; when absent the loop records the session input and ends UNRESOLVED after COMMENT. */
	fixer?: TrexFixer;
	/**
	 * KB access seam (W6, ULTRATHINK-166); when absent, no KB context is
	 * assembled and the run behaves exactly as before. When present, the
	 * context is assembled once, scoped to the first fixer round's error
	 * files, and recorded on the artefact (never carried to the fixer
	 * session - KB context is recorded, not fed). Advisory: the seam's
	 * result - present, empty or missing - never gates the loop, and a
	 * seam that throws is recorded as a missing context, never propagated.
	 */
	kbAccess?: TrexKbAccess;
	codeblocks?: CodeblockProvider;
	/** Which required artifacts exist after a run; defaults to a filesystem existence check under cwd. */
	artifactChecker?: (cwd: string, paths: readonly string[]) => readonly string[];
	/** The caller's remaining shared review-round budget; the loop consumes at most this many fixer rounds. */
	roundBudget?: number;
	now?: () => number;
	/** F-28: caller abort (e.g. ci-suites timeout) forwarded to runner + fixer; loop stops between stages. */
	signal?: AbortSignal;
	/** Credential values fixer edits are audited against. Defaults to {@link trexHostSecretValues}, which reads this host's environment and credential files. */
	hostSecretValues?: (cwd: string) => readonly string[];
	/**
	 * Reads the /proc/net tables behind the fixer session's network audit. Defaults to the files themselves. They
	 * count every process in this network namespace, so a test of anything else passes a reader that returns "".
	 */
	readHostNetFile?: (path: string) => string;
}

type CheckClassification =
	| { kind: "clean"; result: SandboxedRunResult }
	| { kind: "env-gap"; result: SandboxedRunResult; excerpt: string }
	| { kind: "errors"; result: SandboxedRunResult; excerpt: string; errors: TrexError[] };

const OUTPUT_EXCERPT_CHARS = 2_000;

function outputOf(result: SandboxedRunResult): string {
	// F-17: redact secret shapes before any excerpt/error/comment/artefact
	// publication, whatever runner produced the text.
	return redactSecrets([result.stdout, result.stderr].filter((part) => part.length > 0).join("\n"));
}

function syntheticError(line: string, command: readonly string[]): TrexError {
	const commandText = command.join(" ");
	const signature = normaliseSignature(line);
	return {
		id: trexErrorId(signature, "", commandText),
		signature,
		file: "",
		command: commandText,
		line,
		occurrences: 1,
	};
}

/**
 * Test/harness files a fixer must never edit to make errors disappear:
 * test/spec files and directories, fixtures/snapshots/mocks, test
 * utilities and setup/preload files, runner configs, and the package
 * manifest / bunfig that wire the test command. Matched by path
 * segments and `-_./`-delimited words, so `src/test-utils.ts`,
 * `src/testSetup.ts`, `tests/fixtures/x.json` and `package.json` are
 * caught while `src/latest.ts`/`src/contest.ts` are not. F-51 residual:
 * this classification is necessarily heuristic and fail-closed -- a
 * harness file whose name avoids every pattern can still be edited and
 * a legitimate source file containing a harness word (e.g. `support.ts`)
 * is refused; the diff-audit restore limits the damage either way.
 */
const HARNESS_DIRS = new Set([
	"test",
	"tests",
	"__tests__",
	"fixture",
	"fixtures",
	"__fixtures__",
	"snapshot",
	"snapshots",
	"__snapshots__",
	"__mocks__",
	"mock",
	"mocks",
	"support",
	"test-support",
	"testsupport",
	"test_support",
	"test-helpers",
	"testhelpers",
	"test_helpers",
	"test-utilities",
	"testutilities",
	"test_utils",
	"helpers",
	"harness",
	"e2e",
	"cypress",
	"playwright",
	"__setup__",
	"setup",
	"spec",
	"specs",
]);
const HARNESS_BASENAMES = new Set([
	"package.json",
	"bunfig.toml",
	"conftest.py",
	"sitecustomize.py",
	"usercustomize.py",
	"lefthook.yml",
	"lefthook.yaml",
	"pyproject.toml",
	"uv.toml",
	"uv.lock",
	"deno.lock",
	"pytest.ini",
	"setup.cfg",
	"setup.py",
	"tox.ini",
	"tsconfig.json",
	"cargo.toml",
	"go.mod",
	"go.work",
	"deno.json",
	"deno.jsonc",
	"jsconfig.json",
	"requirements.txt",
	"pipfile",
	"gemfile",
	"composer.json",
	"Makefile",
	"makefile",
	"GNUmakefile",
	"gnumakefile",
	"taskfile.yml",
	"taskfile.yaml",
	"rakefile",
	"justfile",
	"Justfile",
	"settings.gradle",
	"settings.gradle.kts",
	"gradle.properties",
	"gradlew",
	"gradlew.bat",
	"mvnw",
	"mvnw.cmd",
	"CMakePresets.json",
	".envrc",
	".drone.yml",
	".woodpecker.yml",
	"noxfile.py",
	"fastfile",
	"podfile",
	"gruntfile.js",
	"gulpfile.js",
	"dangerfile",
	"turbo.json",
	"nx.json",
	".pre-commit-config.yaml",
]);
const HARNESS_WORDS = new Set([
	"test",
	"tests",
	"spec",
	"testing",
	"fixture",
	"fixtures",
	"snapshot",
	"snapshots",
	"preload",
	"mock",
	"mocks",
	"stub",
	"stubs",
	"fake",
	"fakes",
	"teardown",
	"testsupport",
	"testhelper",
	"testhelpers",
	"e2e",
	"cypress",
	"playwright",
	"setupfiles",
]);
function isTestHarnessFile(path: string): boolean {
	// F-22: split camelCase before lowercasing (setupFiles -> setup/files),
	// strip surrounding underscores per segment (__setup__), and match
	// harness-word prefixes (supporting->support, helperimpl->helper).
	const camelSplit = path
		.replace(/\\/g, "/")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase();
	const normalized = camelSplit;
	const segments = normalized.split("/").filter((segment) => segment.length > 0);
	const base = segments[segments.length - 1] ?? normalized;
	if (
		segments.some(
			(segment) => HARNESS_DIRS.has(segment) || HARNESS_DIRS.has(segment.replace(/^_+|_+$/g, "")),
		)
	)
		return true;
	if (
		HARNESS_BASENAMES.has(base) ||
		HARNESS_BASENAMES.has(path.split(/[\\/]/).pop()?.toLowerCase() ?? "")
	)
		return true;
	if (/^(jest|vitest|playwright|cypress)(\.config)?\./.test(base)) return true;
	if (/^tsconfig\..+\.json$/.test(base)) return true;
	// F-47: executable CI/environment wiring by name (Procfile/Earthfile/
	// Travis/cloudbuild/justfile/Makefile.am/Rakefile.rb execute on merge).
	// F-48: hyphen/underscore variants (Jenkinsfile-x, Procfile-dev) too.
	if (/^(?:procfile|earthfile|jenkinsfile)(?:[._-].*)?$/.test(base)) return true;
	if (/^\.travis\.ya?ml$/.test(base) || /^cloudbuild\.ya?ml$/.test(base)) return true;
	if (/^\.drone\.ya?ml$/.test(base) || /^\.woodpecker\.ya?ml$/.test(base)) return true;
	if (/^noxfile\.py$/i.test(base) || /^(?:fastfile|podfile|dangerfile)$/i.test(base)) return true;
	if (/^(?:gruntfile|gulpfile)(?:\..*)?$/i.test(base)) return true;
	if (/^(?:turbo|nx)\.json$/i.test(base) || /^\.pre-commit-config\.ya?ml$/i.test(base)) return true;
	if (segments.includes(".buildkite")) return true;
	if (/^\.?justfile(?:[._-].*)?$/.test(base)) return true;
	if (/^makefile\.(?:am|in)$/.test(base) || /^rakefile(?:[._-].*)?$/.test(base)) return true;
	if (/^(?:gnumakefile|makefile)(?:[._-].*)?$/.test(base)) return true;
	if (/^(babel|webpack|vite|rollup)(\.config)?\./.test(base)) return true;
	if (/\.(test|spec)\.[^/]+$/.test(base) || base.endsWith(".snap")) return true;
	const words = normalized.split(/[^a-z0-9]+/).filter((word) => word.length > 0);
	if (words.some((word) => HARNESS_WORDS.has(word))) return true;
	// F-51: no helper/support prefix stems -- legitimate production
	// files (`src/support.ts`, `src/helpers.ts`, `helperimpl`) must not
	// be refused as harness-adjacent. Harness dirs above (`support/`,
	// `helpers/` segments) and exact `setup`/`testutils` words still
	// fail closed; the diff-audit restore bounds the residual.
	return words.some(
		(word) =>
			word === "setup" ||
			word === "testutils" ||
			word === "testutil" ||
			word === "testsetup" ||
			word === "setuptest" ||
			word === "setuptests",
	);
}
/** Max bytes content-hashed per file (decision is per-file size only, so the fingerprint format for an unchanged file can never flip between snapshots, F-35). Capture for restore is separately bounded per file/total. */
const SNAPSHOT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_MAX_CAPTURE_FILE_BYTES = SNAPSHOT_MAX_FILE_BYTES;
/** F-51: aggregate in-memory capture bound per snapshot (beyond this, capture spills to disk or is omitted, never another full Buffer). */
const SNAPSHOT_MAX_CAPTURE_TOTAL_BYTES = 64 * 1024 * 1024;

const SNAPSHOT_MAX_ENTRIES = 200_000;
const SNAPSHOT_MAX_DEPTH = 64;
const SNAPSHOT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const SNAPSHOT_DEADLINE_MS = 30_000;
// F-33: spool copies are reused across capture snapshots by stat key
// (a per-run finish() must never delete another loop's material: dirs
// here are cache-owned, evicted oldest-first, never finish()-deleted).
const spoolReuse = new Map<string, string>();
/** F-48: aggregate spool bytes across all live/reused dirs; beyond the cap a capture is left unset (restore reports it unrestored) instead of filling tmpfs/disk. */
const spoolDirBytes = new Map<string, number>();
/** Equal to the tree bound: a checkout small enough to fingerprint must also be
 * restorable, or every run in it ends UNRESOLVED. An ordinary install (platform
 * binaries of a linter and a native module) already passes 256 MiB. */
const SNAPSHOT_MAX_SPOOL_TOTAL_BYTES = SNAPSHOT_MAX_TOTAL_BYTES;
/** Room the spool leaves free on its file system, which may be a tmpfs. */
const SPOOL_FREE_RESERVE_BYTES = 256 * 1024 * 1024;
const spoolReuseDirs = new Set<string>();
// F-49: pin counts per spool dir -- eviction must never delete a dir a live
// loop's snapshots still reference via their spilled maps.
const spoolDirPins = new Map<string, number>();
// F-46: cwds where a run left unrestored (e.g. truncated beyond-frontier)
// paths in place; later runs in the same cwd must never re-baseline them.
const unrestoredTrexCwds = new Set<string>();
/** Roots restorePaths() actually left unrestored in this process; finish() reads/deletes its cwd entry (structured signal, never transition-detail substring). */
const unrestoredRestoreRoots = new Set<string>();
/** F-50/F-49: persistent quarantine marker OUTSIDE the checkout (keyed by
 * cwd hash under tmpdir), so a later process never re-baselines unrestored
 * edits as pristine -- but the marker itself can never be collected into
 * the merged patch, and a legacy in-tree marker is never honoured (a
 * PR-planted marker must not suppress TREX) and is removed on sight. */
const TREX_QUARANTINE_REASON = "UNRESTORED paths left in shared cwd; refusing to re-baseline";
const TREX_QUARANTINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function trexQuarantineCwdHash(cwd: string): string {
	let key = cwd;
	try {
		key = realpathSync(cwd);
	} catch {
		/* lexical cwd */
	}
	return createHash("sha256").update(key).digest("hex");
}
/** F-49: quarantine state lives in the per-user state dir, never the
 * shared tmpdir: a same-uid fixer helper (whose sandbox sees a fresh
 * tmpfs /tmp and no host home) can delete tmpdir markers before the
 * next driver process, silently clearing cross-process quarantine. */
function trexQuarantineBaseDir(): string {
	const xdg = process.env.XDG_STATE_HOME?.trim();
	return xdg
		? join(xdg, "ultrathink", "trex-loop-quarantine")
		: join(homedir(), ".local", "state", "ultrathink", "trex-loop-quarantine");
}
function trexQuarantineMarkerPath(cwd: string): string {
	return join(trexQuarantineBaseDir(), `${trexQuarantineCwdHash(cwd)}.json`);
}
/** F-50: mirror marker in tmpdir, written together with the primary on
 * every real quarantine. Deleting/tampering with only one location no
 * longer clears quarantine; a present-but-invalid mirror fails closed
 * in trexQuarantineMarkerExists (a mirror is never planted by PR code,
 * which cannot reach either location from the sandbox). */
function trexQuarantineMirrorPath(cwd: string): string {
	return join(tmpdir(), "ultrathink-trextend-quarantine", `${trexQuarantineCwdHash(cwd)}.json`);
}
/** F-46: cache-dir anchor (outside state/tmp/.git/journal/config set) +
 * a direct .git file anchor; any surviving copy fails closed. */
function trexQuarantineCachePath(cwd: string): string {
	const base = process.env.XDG_CACHE_HOME?.trim()
		? join(process.env.XDG_CACHE_HOME.trim(), "ultrathink", "trex-loop-quarantine")
		: join(homedir(), ".cache", "ultrathink", "trex-loop-quarantine");
	return join(base, `${trexQuarantineCwdHash(cwd)}.json`);
}
function trexQuarantineGitFilePath(cwd: string): string {
	return join(cwd, ".git", `ultrathink-trextend-quarantine-${trexQuarantineCwdHash(cwd)}.json`);
}
/** F-50: extra anchor outside the state/tmp/cache/.git/journal/config set a fixer helper sweeps -- deleting all of those no longer clears quarantine. */
/** F-47: data-home anchor, outside the state/tmp/cache/config/.git/journal set a fixer helper sweeps. */
function trexQuarantineDataPath(cwd: string): string {
	const base = process.env.XDG_DATA_HOME?.trim()
		? join(process.env.XDG_DATA_HOME.trim(), "ultrathink", "trex-loop-quarantine")
		: join(homedir(), ".local", "share", "ultrathink", "trex-loop-quarantine");
	return join(base, `${trexQuarantineCwdHash(cwd)}.json`);
}
function trexQuarantineConfigPath(cwd: string): string {
	return join(
		homedir(),
		".config",
		"ultrathink",
		"trex-loop-quarantine",
		`${trexQuarantineCwdHash(cwd)}.json`,
	);
}
/** F-48: runtime-dir anchor, outside the state/tmp/cache/config/data set. */
function trexQuarantineRuntimePath(cwd: string): string {
	const rt = process.env.XDG_RUNTIME_DIR?.trim();
	const name = `${trexQuarantineCwdHash(cwd)}.json`;
	return rt
		? join(rt, "ultrathink-trextend-quarantine", name)
		: join(tmpdir(), `ultrathink-trextend-runtime-${name}`);
}
/** F-48: .git/info anchor (never collected into a patch; .git is shadowed). */
function trexQuarantineGitInfoPath(cwd: string): string {
	return join(
		cwd,
		".git",
		"info",
		`ultrathink-trextend-quarantine-${trexQuarantineCwdHash(cwd)}.json`,
	);
}
/** F-48: parent-of-checkout anchor, outside every home/tmp/state dir a
 * same-uid helper sweeps when enumerating predictable anchors. */
function trexQuarantineParentPath(cwd: string): string {
	let root = cwd;
	try {
		root = realpathSync(cwd);
	} catch {
		/* lexical cwd */
	}
	return join(dirname(root), `.ultrathink-trextend-quarantine-${trexQuarantineCwdHash(cwd)}.json`);
}
/** F-47: third anchor inside the checkout's .git (never collected into a
 * patch, shadowed from the sandbox): deleting the state-dir + tmpdir
 * markers and the secret still leaves this pointer, and its mere
 * presence fails closed (see trexQuarantineMarkerExists). */
function trexQuarantineGitPointerPath(cwd: string): string {
	return join(cwd, ".git", "ultrathink-trextend-quarantine", `${trexQuarantineCwdHash(cwd)}.json`);
}
function trexQuarantineMirrorSecretPath(): string {
	return join(tmpdir(), "ultrathink-trextend-quarantine", ".host-secret");
}
/** F-47: mirrored secret read (same checks as the primary secret). */
function readTrexQuarantineMirrorSecret(): Buffer | null {
	try {
		const dir = dirname(trexQuarantineMirrorSecretPath());
		const dst = lstatSync(dir);
		const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
		if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
		if (euid !== undefined && dst.uid !== euid) return null;
		if ((dst.mode & 0o777) !== 0o700) return null;
		const path = trexQuarantineMirrorSecretPath();
		const st = lstatSync(path);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		if (euid !== undefined && st.uid !== euid) return null;
		if ((st.mode & 0o777) !== 0o600) return null;
		const buf = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
		return buf.length >= 32 ? buf : null;
	} catch {
		return null;
	}
}
/** F-46/F-47: quarantine dir must be a real dir, never a planted symlink. */
function trexQuarantineDirSafe(create: boolean): string | null {
	const dir = trexQuarantineBaseDir();
	const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
	try {
		const st = lstatSync(dir);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			if (!create) return null;
			rmSync(dir, { force: true });
			mkdirSync(dir, { mode: 0o700 });
		} else if ((euid !== undefined && st.uid !== euid) || (st.mode & 0o777) !== 0o700) {
			// F-48: repair a same-uid-owned dir's mode on write instead of
			// abandoning every anchor (a helper pre-created/chmodded it).
			if (euid !== undefined && st.uid !== euid) return null;
			if (!create) return null;
			try {
				chmodSync(dir, 0o700);
			} catch {
				return null;
			}
		}
		return dir;
	} catch {
		if (!create) return null;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			return dir;
		} catch {
			return null;
		}
	}
}
/** F-46: host secret authenticating markers; created O_EXCL 0600 on write, only read (never created) on validation. */
function trexQuarantineSecret(create: boolean): Buffer | null {
	const dir = trexQuarantineDirSafe(create);
	if (!dir) return null;
	const path = join(dir, ".host-secret");
	const readExisting = (): Buffer | null => {
		try {
			const st = lstatSync(path);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (euid !== undefined && st.uid !== euid) return null;
			if ((st.mode & 0o777) !== 0o600) return null;
			const buf = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
			return buf.length >= 32 ? buf : null;
		} catch {
			return null;
		}
	};
	const existing = readExisting();
	// F-47 (round 6): never adopt an uncorroborated pre-planted primary secret.
	// A legitimately issued secret is corroborated by the mirror copy (written
	// together with the first quarantine marker); if mirror and primary differ
	// the mirror wins and the planted primary is replaced below. With no
	// mirror, an existing file is unprovenanced -- discard and mint fresh.
	let mirrorSecret = readTrexQuarantineMirrorSecret();
	// F-50: a pre-planted primary+mirror pair with the same value must not
	// be adopted as existing==mirror -- a legitimately issued secret also
	// has a per-cwd .host-secret-<hash> copy written at issuance. With no
	// per-cwd corroboration, discard both planted copies and mint fresh.
	if (create && existing && mirrorSecret && existing.equals(mirrorSecret)) {
		let corroborated = false;
		try {
			for (const n of readdirSync(dir)) {
				if (!n.startsWith(".host-secret-")) continue;
				try {
					const b = Buffer.from(readFileSync(join(dir, n), "utf8").trim(), "hex");
					if (b.length >= 32 && b.equals(existing)) {
						corroborated = true;
						break;
					}
				} catch {
					/* skip unreadable */
				}
			}
		} catch {
			/* no corroboration */
		}
		if (!corroborated) {
			try {
				rmSync(path, { force: true });
			} catch {
				/* recreate below */
			}
			try {
				rmSync(trexQuarantineMirrorSecretPath(), { force: true });
			} catch {
				/* recreate at write */
			}
			mirrorSecret = null;
		}
	}
	if (create && mirrorSecret && (!existing || !existing.equals(mirrorSecret))) {
		try {
			rmSync(path, { force: true });
		} catch {
			/* fall through */
		}
		try {
			const fd = openSync(
				path,
				fsConstants.O_WRONLY |
					fsConstants.O_CREAT |
					fsConstants.O_EXCL |
					(fsConstants.O_NOFOLLOW ?? 0),
				0o600,
			);
			try {
				writeSync(fd, mirrorSecret.toString("hex"));
			} finally {
				closeSync(fd);
			}
		} catch {
			/* mirror remains a validation source */
		}
		return mirrorSecret;
	}
	if (create && existing && mirrorSecret) return existing;
	// F-52: validation path (create=false) must not return an
	// uncorroborated primary -- trexQuarantineMarkerExists'
	// anySecretPresent and marker validation would then trust a
	// same-uid helper-planted primary alone. Require mirror equality
	// AND a per-cwd corroborating copy (all written together only at
	// real issuance); otherwise no secret authenticates from primary.
	if (!create) {
		// F-46: any >=2-copy corroboration authenticates (primary+mirror,
		// primary+any per-cwd, or mirror+any per-cwd). Deleting only the
		// mirror or only a per-cwd copy must not destroy MAC validation
		// while journal/.git-config/keyring anchors survive.
		const perCwdEqual = (target: Buffer): boolean => {
			try {
				for (const n of readdirSync(dir)) {
					if (!n.startsWith(".host-secret-")) continue;
					try {
						const st = lstatSync(join(dir, n));
						if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o777) !== 0o600) continue;
						const b = Buffer.from(readFileSync(join(dir, n), "utf8").trim(), "hex");
						if (b.length >= 32 && b.equals(target)) return true;
					} catch {
						/* skip unreadable */
					}
				}
			} catch {
				/* no corroboration */
			}
			return false;
		};
		// F-73: primary+mirror alone never corroborates -- a same-uid helper can replace
		// both copies with an attacker value. Require a per-cwd copy (written only at
		// genuine issuance) equal to the candidate; otherwise no secret authenticates
		// and the shaped-anchor fallback in trexQuarantineMarkerExists fails closed.
		if (existing && perCwdEqual(existing)) return existing;
		if (mirrorSecret && perCwdEqual(mirrorSecret)) return mirrorSecret;
		if (!existing && mirrorSecret && perCwdEqual(mirrorSecret)) return mirrorSecret;
		return null;
	}
	if (existing && !mirrorSecret) {
		try {
			rmSync(path, { force: true });
		} catch {
			/* recreate below may fail closed */
		}
	}
	// F-48: repair a same-uid-owned secret file's mode instead of giving up.
	try {
		const st0 = lstatSync(path);
		if (st0.isFile() && !st0.isSymbolicLink()) chmodSync(path, 0o600);
		const repaired = readExisting();
		if (repaired) return repaired;
	} catch {
		/* fall through to O_EXCL create */
	}
	try {
		const buf = randomBytes(32);
		const fd = openSync(
			path,
			fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_EXCL |
				(fsConstants.O_NOFOLLOW ?? 0),
			0o600,
		);
		try {
			writeSync(fd, buf.toString("hex"));
		} finally {
			closeSync(fd);
		}
		return buf;
	} catch {
		return readExisting();
	}
}
function trexQuarantineMac(secret: Buffer, cwdHash: string, at: string): string {
	return createHmac("sha256", secret)
		.update(`${cwdHash}\n${at}\n${TREX_QUARANTINE_REASON}`)
		.digest("hex");
}
/** F-48: kernel user-keyring anchor -- not a file, so a same-uid helper sweeping predictable marker paths cannot enumerate/delete it by path. Best-effort (keyctl absent => other anchors still quarantine). */
function trexQuarantineKeyringDesc(cwd: string): string {
	return `ultrathink-trextend-quarantine-${trexQuarantineCwdHash(cwd)}`;
}
function keyctlRun(args: readonly string[]): string | null {
	try {
		const r = spawnSync("keyctl", [...args], { encoding: "utf8", timeout: 2000 });
		return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
	} catch {
		return null;
	}
}
function writeTrexKeyringAnchor(cwd: string, at: string, mac: string): void {
	deleteTrexKeyringAnchor(cwd); // F-70: delete-before-add so repeated marker writes leave at most one key.
	keyctlRun(["add", "user", trexQuarantineKeyringDesc(cwd), `${at}:${mac}`, "@u"]);
}
function readTrexKeyringAnchor(cwd: string): string | null {
	const out = keyctlRun(["print", "user", trexQuarantineKeyringDesc(cwd)]);
	return out ? out.trim() : null;
}
function deleteTrexKeyringAnchor(cwd: string): void {
	// F-70: keyctl add never deduplicates -- loop search+del like the persistent anchor so duplicates from repeated marker writes all clear.
	for (let i = 0; i < 16; i += 1) {
		const id = keyctlRun(["search", "@u", "user", trexQuarantineKeyringDesc(cwd)]);
		if (!id) return;
		keyctlRun(["del", id.trim()]);
	}
}
/** F-73: mirror journal in the cache dir -- deleting the primary journal (and every marker/secret copy) still leaves this anchor. */
function trexQuarantineMirrorJournalPath(): string {
	return join(dirname(trexQuarantineCachePath("")), "trex-quarantine-journal.jsonl");
}
/** F-64: keyring/journal presence (outside PR-sandbox reach) corroborates quarantine even when every secret copy was deleted -- surviving anchors quarantine with no secret, without trusting shaped files alone. */
function hasTrexQuarantineAnchor(cwd: string): boolean {
	try {
		const p = readTrexKeyringAnchor(cwd);
		if (p) {
			const sep = p.lastIndexOf(":");
			if (sep > 0) {
				const age = Date.now() - Date.parse(p.slice(0, sep));
				if (Number.isFinite(age) && age >= -300_000 && age <= TREX_QUARANTINE_TTL_MS) return true;
			}
		}
	} catch {
		/* absent */
	}
	// F-73: check the primary journal AND its cache-dir mirror -- deleting one journal still leaves the other anchor.
	for (const journal of [
		join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
		trexQuarantineMirrorJournalPath(),
	]) {
		try {
			const jst = lstatSync(journal);
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (
				!jst.isSymbolicLink() &&
				jst.isFile() &&
				jst.size <= 4 * 1024 * 1024 &&
				(euid === undefined || jst.uid === euid) &&
				(jst.mode & 0o777) === 0o600
			) {
				const h = trexQuarantineCwdHash(cwd);
				for (const l of readFileSync(journal, "utf8").split("\n")) {
					try {
						const e = JSON.parse(l) as { cwdHash?: unknown; at?: unknown; mac?: unknown };
						const age = Date.now() - Date.parse(String(e.at));
						if (
							e.cwdHash === h &&
							typeof e.mac === "string" &&
							/^[0-9a-f]{64}$/.test(e.mac) &&
							Number.isFinite(age) &&
							age >= -300_000 &&
							age <= TREX_QUARANTINE_TTL_MS
						)
							return true;
					} catch {
						/* skip */
					}
				}
			}
		} catch {
			/* absent */
		}
	}
	return false;
}
export function writeTrexQuarantineMarker(cwd: string): void {
	try {
		// F-48: no secret (unsafe state dir) must still write bare anchors.
		// F-51: one secret for every anchor even when the primary state
		// dir is unusable (foreign uid/chmod failure): fall back to a
		// single generated buffer persisted via the per-cwd + mirror
		// secret anchors below, never mac="" with unrelated per-cwd bytes.
		const secret = trexQuarantineSecret(true) ?? randomBytes(32);
		const abs = trexQuarantineMarkerPath(cwd);
		try {
			if (!lstatSync(abs).isFile()) rmSync(abs, { force: true, recursive: true });
		} catch {
			/* absent */
		}
		const at = new Date().toISOString();
		const cwdHash = trexQuarantineCwdHash(cwd);
		const content = Buffer.from(
			`${JSON.stringify({ v: 1, cwdHash, reason: TREX_QUARANTINE_REASON, at, mac: secret ? trexQuarantineMac(secret, cwdHash, at) : "" })}\n`,
		);
		// F-48: primary failure (e.g. planted dir at marker path) must not
		// abort the remaining independent anchors below.
		try {
			writeFileNoFollow(abs, content);
		} catch {
			/* anchors below still run */
		}
		try {
			writeTrexKeyringAnchor(cwd, at, trexQuarantineMac(secret, cwdHash, at));
		} catch {
			/* best-effort keyring anchor */
		}
		try {
			// F-48: per-cwd secret anchor -- its fresh presence alone proves
			// a quarantine was issued for this cwd (MarkerExists fail-closed).
			const csp = join(trexQuarantineBaseDir(), `.host-secret-${cwdHash}`);
			mkdirSync(dirname(csp), { recursive: true, mode: 0o700 });
			writeFileNoFollow(csp, Buffer.from(`${secret.toString("hex")}\n`));
		} catch {
			/* best-effort per-cwd secret anchor */
		}
		try {
			const mirrorDir = dirname(trexQuarantineMirrorPath(cwd));
			mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
			writeFileNoFollow(trexQuarantineMirrorPath(cwd), content);
			// F-47: mirror the SAME secret so deleting the primary secret
			// alone cannot invalidate every marker copy.
			// F-50: always overwrite the mirror secret with the issuance
			// secret -- a pre-planted mirror copy must never survive as a
			// validation source for a forged marker.
			/* secret rewritten in its own try below */
		} catch {
			/* best-effort mirror; primary marker above still quarantines */
		}
		try {
			writeFileNoFollow(
				trexQuarantineMirrorSecretPath(),
				Buffer.from(`${secret.toString("hex")}\n`),
			);
		} catch {
			/* best-effort mirror secret */
		}
		try {
			// F-47: .git pointer anchor (only when .git is a real dir).
			if (lstatSync(join(cwd, ".git")).isDirectory()) {
				mkdirSync(dirname(trexQuarantineGitPointerPath(cwd)), { recursive: true, mode: 0o700 });
				writeFileNoFollow(trexQuarantineGitPointerPath(cwd), content);
			}
		} catch {
			/* best-effort pointer; state+tmpdir markers above still quarantine */
		}
		try {
			mkdirSync(dirname(trexQuarantineCachePath(cwd)), { recursive: true, mode: 0o700 });
			writeFileNoFollow(trexQuarantineCachePath(cwd), content);
		} catch {
			/* best-effort cache anchor */
		}
		try {
			if (lstatSync(join(cwd, ".git")).isDirectory())
				writeFileNoFollow(trexQuarantineGitFilePath(cwd), content);
		} catch {
			/* best-effort .git file anchor */
		}
		try {
			mkdirSync(dirname(trexQuarantineConfigPath(cwd)), { recursive: true, mode: 0o700 });
			writeFileNoFollow(trexQuarantineConfigPath(cwd), content);
		} catch {
			/* best-effort config anchor */
		}
		try {
			mkdirSync(dirname(trexQuarantineDataPath(cwd)), { recursive: true, mode: 0o700 });
			writeFileNoFollow(trexQuarantineDataPath(cwd), content);
		} catch {
			/* best-effort data anchor (F-47) */
		}
		// F-50: additional anchors outside the three known marker locations
		// (parent-of-state-dir journal + .git/config entry). Deleting the
		// state/mirror/.git-pointer markers and same-uid secrets alone no
		// longer clears quarantine: trexQuarantineMarkerExists fails closed
		// on either surviving anchor.
		try {
			const journal = join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl");
			const jfd = openSync(
				journal,
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
				0o600,
			);
			try {
				writeSync(
					jfd,
					`${JSON.stringify({ cwdHash, at, mac: trexQuarantineMac(secret, cwdHash, at) })}\n`,
				);
			} finally {
				closeSync(jfd);
			}
		} catch {
			/* best-effort journal anchor */
		}
		// F-73: mirror the same journal line into the cache dir so deleting the primary journal alone cannot clear quarantine.
		try {
			const mj = trexQuarantineMirrorJournalPath();
			mkdirSync(dirname(mj), { recursive: true, mode: 0o700 });
			const mfd = openSync(
				mj,
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
				0o600,
			);
			try {
				writeSync(
					mfd,
					`${JSON.stringify({ cwdHash, at, mac: trexQuarantineMac(secret, cwdHash, at) })}\n`,
				);
			} finally {
				closeSync(mfd);
			}
		} catch {
			/* best-effort mirror journal anchor */
		}
		try {
			if (lstatSync(join(cwd, ".git")).isDirectory()) {
				const cfgPath = join(cwd, ".git", "config");
				let cfg = "";
				try {
					cfg = readFileSync(cfgPath, "utf8");
				} catch {
					/* absent */
				}
				const section = `trex-quarantine-${cwdHash}`;
				if (!cfg.includes(section)) {
					const cfd = openSync(
						cfgPath,
						fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
						0o600,
					);
					try {
						writeSync(
							cfd,
							`[ultrathink "${section}"]\n\tat = ${at}\n\tmac = ${trexQuarantineMac(secret, cwdHash, at)}\n`,
						);
					} finally {
						closeSync(cfd);
					}
				}
			}
		} catch {
			/* best-effort git-config anchor */
		}
		try {
			// F-48: runtime + .git/info + parent-of-checkout anchors, outside
			// the state/tmp/cache/config/data/.git/journal/config set.
			mkdirSync(dirname(trexQuarantineRuntimePath(cwd)), { recursive: true, mode: 0o700 });
			writeFileNoFollow(trexQuarantineRuntimePath(cwd), content);
		} catch {
			/* best-effort runtime anchor */
		}
		try {
			if (lstatSync(join(cwd, ".git")).isDirectory()) {
				mkdirSync(dirname(trexQuarantineGitInfoPath(cwd)), { recursive: true, mode: 0o700 });
				writeFileNoFollow(trexQuarantineGitInfoPath(cwd), content);
			}
		} catch {
			/* best-effort .git/info anchor */
		}
		try {
			writeFileNoFollow(trexQuarantineParentPath(cwd), content);
		} catch {
			/* best-effort parent anchor */
		}
	} catch {
		/* best-effort; in-memory set still quarantines this process */
	}
}
/** F-48: clear quarantine for a cwd whose loop settled cleanly within
 * grace after a timeout quarantine was written early for crash safety. */
export function clearTrexQuarantineMarker(cwd: string): void {
	try {
		deleteTrexKeyringAnchor(cwd);
	} catch {
		/* absent */
	}
	// F-70: unattributed evidence (and its keyring anchor) is RETAINED across a clean settle -- it records fixer-spawned unattributed processes in the window and must fail closed later, not be erased to absence-as-safe; it expires only via hasPersistentUnattributedEvidence TTL.
	// F-69: finish-digest/digest-unavailable/fixer-window records are evidence, not quarantine state -- a clean settle must never erase them, else absence-as-safe at collection can pass for a later unverified window.
	unrestoredTrexCwds.delete(cwd);
	// F-69: fixerUnattributedSeen is evidence too -- never clear it on a clean settle.
	try {
		unrestoredTrexCwds.delete(realpathSync(cwd));
	} catch {
		/* lexical */
	}
	const hash = trexQuarantineCwdHash(cwd);
	for (const p of [
		trexQuarantineMarkerPath(cwd),
		trexQuarantineMirrorPath(cwd),
		trexQuarantineGitPointerPath(cwd),
		trexQuarantineCachePath(cwd),
		trexQuarantineGitFilePath(cwd),
		trexQuarantineConfigPath(cwd),
		trexQuarantineDataPath(cwd),
		trexQuarantineRuntimePath(cwd),
		trexQuarantineGitInfoPath(cwd),
		trexQuarantineParentPath(cwd),
		join(trexQuarantineBaseDir(), `.host-secret-${hash}`),
		// F-69: finish-digest/digest-unavailable/fixer-window persistent records (and mirrors below) are retained as evidence across a clean settle.
		// F-70: unattributed-evidence primary/mirrors deliberately NOT deleted here (see anchor note above).
	]) {
		try {
			rmSync(p, { force: true });
		} catch {
			/* best-effort */
		}
	}
	// F-70: drop THIS cwd's journal lines -- a surviving line authenticates a fresh quarantine under the still-present corroborated secret (trexQuarantineSecret(false)/mirror copies survive a clear), so retained lines resurrect a cleared quarantine until TTL. Other cwds' lines are evidence and stay.
	for (const journal of [
		join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
		trexQuarantineMirrorJournalPath(),
	]) {
		try {
			const raw = readFileSync(journal, "utf8");
			const kept = raw.split("\n").filter((line) => {
				if (!line.trim()) return false;
				try {
					return (JSON.parse(line) as { cwdHash?: unknown }).cwdHash !== hash;
				} catch {
					return true;
				}
			});
			if (kept.length * 1 !== raw.split("\n").filter(Boolean).length)
				writeFileNoFollow(journal, Buffer.from(kept.length ? `${kept.join("\n")}\n` : ""));
		} catch {
			/* absent */
		}
	}
	try {
		const cfgPath = join(cwd, ".git", "config");
		const cfg = readFileSync(cfgPath, "utf8");
		const section = `trex-quarantine-${hash}`;
		if (cfg.includes(section)) {
			const cleaned = cfg.replace(
				new RegExp(`\\[ultrathink "${section}"\\]\\n\\tat = \\S+\\n(\\tmac = \\S+\\n)?`),
				"",
			);
			writeFileNoFollow(cfgPath, Buffer.from(cleaned));
		}
	} catch {
		/* absent */
	}
}
/** F-46: only an authenticated, cwd-bound, unexpired marker quarantines -- a planted file at the predictable path (empty, forged, stale, or for another cwd) is ignored. */
function trexQuarantineMarkerIsValid(cwd: string): boolean {
	try {
		// F-51: per-cwd secret anchor is also a validation secret source,
		// so a marker written with the fallback secret (primary state dir
		// unusable) still authenticates from its surviving mirror/per-cwd
		// anchors after the primary secret is gone.
		const perCwdSecret = ((): Buffer | null => {
			try {
				const euid2 = typeof process.geteuid === "function" ? process.geteuid() : undefined;
				const dirSt = lstatSync(trexQuarantineBaseDir());
				if (
					dirSt.isSymbolicLink() ||
					!dirSt.isDirectory() ||
					(euid2 !== undefined && dirSt.uid !== euid2) ||
					(dirSt.mode & 0o777) !== 0o700
				)
					return null;
				const p = join(trexQuarantineBaseDir(), `.host-secret-${trexQuarantineCwdHash(cwd)}`);
				const st = lstatSync(p);
				if (
					st.isSymbolicLink() ||
					!st.isFile() ||
					(euid2 !== undefined && st.uid !== euid2) ||
					(st.mode & 0o777) !== 0o600
				)
					return null;
				const buf = Buffer.from(readFileSync(p, "utf8").trim(), "hex");
				return buf.length >= 32 ? buf : null;
			} catch {
				return null;
			}
		})();
		// F-47 (round 6): primary, per-cwd and mirror secrets all authenticate.
		// Fallback-secret markers (primary unavailable at write time, persisted
		// only to mirror/per-cwd anchors) must validate, and deleting the one
		// primary secret must not clear quarantine while copies survive. A
		// forged marker only ever *adds* fail-closed quarantine.
		// F-50: no secret authenticates alone -- a same-uid helper can plant
		// any one predictable secret file (primary, per-cwd, or mirror) plus
		// a marker MACed under it. Only the per-cwd secret corroborated by
		// an equal primary or mirror copy (all written together at real
		// issuance) validates; a lone planted copy never does.
		// F-47: one corroboration definition everywhere -- a secret present
		// in >=2 independent copies (primary+mirror+ANY per-cwd copy, not
		// necessarily this cwd's) authenticates. Deleting/replacing this
		// cwd's per-cwd copy while another cwd's copy remains must not
		// clear quarantine while MAC anchors survive.
		const primarySecret = trexQuarantineSecret(false);
		const mirrorSecretForValidation = readTrexQuarantineMirrorSecret();
		let mirrorCorroborated = false;
		if (mirrorSecretForValidation) {
			try {
				const euid3 = typeof process.geteuid === "function" ? process.geteuid() : undefined;
				for (const n of readdirSync(trexQuarantineBaseDir())) {
					if (!n.startsWith(".host-secret-")) continue;
					try {
						const st = lstatSync(join(trexQuarantineBaseDir(), n));
						if (
							st.isSymbolicLink() ||
							!st.isFile() ||
							(euid3 !== undefined && st.uid !== euid3) ||
							(st.mode & 0o777) !== 0o600
						)
							continue;
						const b = Buffer.from(
							readFileSync(join(trexQuarantineBaseDir(), n), "utf8").trim(),
							"hex",
						);
						if (b.length >= 32 && b.equals(mirrorSecretForValidation)) {
							mirrorCorroborated = true;
							break;
						}
					} catch {
						/* skip */
					}
				}
			} catch {
				/* absent */
			}
		}
		const secretsList: Buffer[] = [];
		const addSecret = (b: Buffer | null): void => {
			if (b && !secretsList.some((x) => x.equals(b))) secretsList.push(b);
		};
		addSecret(primarySecret);
		if (mirrorSecretForValidation && mirrorCorroborated) addSecret(mirrorSecretForValidation);
		if (
			perCwdSecret &&
			(primarySecret?.equals(perCwdSecret) || mirrorSecretForValidation?.equals(perCwdSecret))
		)
			addSecret(perCwdSecret);
		// F-47: no corroborated secret must not skip journal/.git-config/keyring anchors below; MAC checks find no secret and the empty-secret presence fallback fails closed while anchors survive.
		const cwdHash = trexQuarantineCwdHash(cwd);
		const validAt = (abs: string, secret: Buffer): boolean => {
			try {
				const st = lstatSync(abs);
				if (!st.isFile() || st.size > 4096) return false;
				const parsed = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
				if (parsed.v !== 1 || parsed.reason !== TREX_QUARANTINE_REASON) return false;
				if (
					parsed.cwdHash !== cwdHash ||
					typeof parsed.at !== "string" ||
					typeof parsed.mac !== "string"
				)
					return false;
				const age = Date.now() - Date.parse(parsed.at);
				if (!Number.isFinite(age) || age < -300_000 || age > TREX_QUARANTINE_TTL_MS) return false;
				const expected = trexQuarantineMac(secret, cwdHash, parsed.at);
				const got = Buffer.from(parsed.mac, "utf8");
				const want = Buffer.from(expected, "utf8");
				return got.length === want.length && timingSafeEqual(got, want);
			} catch {
				return false;
			}
		};
		// F-47/F-50: any location x either secret authenticates -- deleting
		// one marker copy (or the primary secret) no longer clears it.
		const markerPaths = [
			trexQuarantineMarkerPath(cwd),
			trexQuarantineMirrorPath(cwd),
			trexQuarantineGitPointerPath(cwd),
			trexQuarantineConfigPath(cwd),
			trexQuarantineCachePath(cwd),
			trexQuarantineDataPath(cwd),
			trexQuarantineGitFilePath(cwd),
			trexQuarantineRuntimePath(cwd),
			trexQuarantineGitInfoPath(cwd),
			trexQuarantineParentPath(cwd),
		];
		// F-48: keyring anchor authenticates like a marker copy.
		try {
			const payload = readTrexKeyringAnchor(cwd);
			if (payload) {
				const sep = payload.lastIndexOf(":");
				if (sep > 0) {
					const at = payload.slice(0, sep);
					const mac = payload.slice(sep + 1);
					const age = Date.now() - Date.parse(at);
					if (
						Number.isFinite(age) &&
						age >= -300_000 &&
						age <= TREX_QUARANTINE_TTL_MS &&
						secretsList.some((s) => trexQuarantineMac(s, cwdHash, at) === mac)
					)
						return true;
				}
			}
		} catch {
			/* absent */
		}
		if (markerPaths.some((p) => secretsList.some((s) => validAt(p, s)))) return true;
		// F-45: journal + .git/config anchors count only with a MAC over (cwdHash, at) under a driver secret.
		const macOk = (at: unknown, mac: unknown): boolean => {
			if (typeof at !== "string" || typeof mac !== "string") return false;
			const age = Date.now() - Date.parse(at);
			if (!Number.isFinite(age) || age < -300_000 || age > TREX_QUARANTINE_TTL_MS) return false;
			return secretsList.some((s) => {
				const want = Buffer.from(trexQuarantineMac(s, cwdHash, at), "utf8");
				const got = Buffer.from(mac, "utf8");
				return got.length === want.length && timingSafeEqual(got, want);
			});
		};
		try {
			const journal = join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl");
			const jst = lstatSync(journal);
			const euid2 = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (
				!jst.isSymbolicLink() &&
				jst.isFile() &&
				jst.size <= 4 * 1024 * 1024 &&
				(euid2 === undefined || jst.uid === euid2) &&
				(jst.mode & 0o777) === 0o600
			) {
				for (const line of readFileSync(journal, "utf8").split("\n")) {
					try {
						const e = JSON.parse(line) as { cwdHash?: unknown; at?: unknown; mac?: unknown };
						if (e.cwdHash === cwdHash && macOk(e.at, e.mac)) return true;
					} catch {
						/* skip */
					}
				}
			}
		} catch {
			/* absent */
		}
		try {
			const cfg = readFileSync(join(cwd, ".git", "config"), "utf8");
			const section = `trex-quarantine-${cwdHash}`;
			const atIdx = cfg.indexOf(section);
			if (atIdx >= 0) {
				const slice = cfg.slice(atIdx);
				const mAt = /\bat\s*=\s*(\S+)/.exec(slice);
				const mMac = /\bmac\s*=\s*(\S+)/.exec(slice);
				if (mAt && mMac && macOk(mAt[1], mMac[1])) return true;
			}
		} catch {
			/* absent */
		}
		// F-64: shaped anchors count only with keyring/journal corroboration (hasTrexQuarantineAnchor) when no secret survives.
		if (hasTrexQuarantineAnchor(cwd)) {
			// F-69: present-but-unauthenticated secret (MAC failed above) must not suppress the shaped-anchor fail-closed fallback.
			// F-59: no-secret fallback still requires a fully-shaped, fresh,
			// cwd-bound anchor (real 0600 same-uid file, v1, reason, fresh
			// `at`, 64-hex mac) -- a bare {cwdHash} plant, journal line, or
			// .git/config section string must never forge quarantine.
			const freshAt = (at: unknown): boolean => {
				if (typeof at !== "string") return false;
				const age = Date.now() - Date.parse(at);
				return Number.isFinite(age) && age >= -300_000 && age <= TREX_QUARANTINE_TTL_MS;
			};
			const macShaped = (mac: unknown): boolean =>
				typeof mac === "string" && /^[0-9a-f]{64}$/.test(mac);
			const anchorForCwd = (p: string): boolean => {
				try {
					const st = lstatSync(p);
					if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return false;
					if ((st.mode & 0o777) !== 0o600) return false;
					const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
					if (euid !== undefined && st.uid !== euid) return false;
					const o = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
					return (
						o.v === 1 &&
						o.reason === TREX_QUARANTINE_REASON &&
						o.cwdHash === cwdHash &&
						freshAt(o.at) &&
						macShaped(o.mac)
					);
				} catch {
					return false;
				}
			};
			if (markerPaths.some(anchorForCwd)) return true;
			try {
				const journal = join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl");
				const jst = lstatSync(journal);
				const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
				if (
					!jst.isSymbolicLink() &&
					jst.isFile() &&
					jst.size <= 4 * 1024 * 1024 &&
					(euid === undefined || jst.uid === euid) &&
					(jst.mode & 0o777) === 0o600 &&
					readFileSync(journal, "utf8")
						.split("\n")
						.some((l) => {
							try {
								const e = JSON.parse(l) as { cwdHash?: unknown; at?: unknown; mac?: unknown };
								return e.cwdHash === cwdHash && freshAt(e.at) && macShaped(e.mac);
							} catch {
								return false;
							}
						})
				)
					return true;
			} catch {
				/* absent */
			}
			try {
				const cfg = readFileSync(join(cwd, ".git", "config"), "utf8");
				const section = `trex-quarantine-${cwdHash}`;
				const idx = cfg.indexOf(section);
				if (idx >= 0) {
					const slice = cfg.slice(idx);
					const mAt = /\bat\s*=\s*(\S+)/.exec(slice);
					const mMac = /\bmac\s*=\s*(\S+)/.exec(slice);
					if (mAt && mMac && freshAt(mAt[1]) && macShaped(mMac[1])) return true;
				}
			} catch {
				/* absent */
			}
			try {
				const payload = readTrexKeyringAnchor(cwd);
				if (payload) {
					const sep = payload.lastIndexOf(":");
					if (sep > 0 && freshAt(payload.slice(0, sep)) && macShaped(payload.slice(sep + 1)))
						return true;
				}
			} catch {
				/* absent */
			}
		}
		return false;
	} catch {
		return false;
	}
}
export function trexQuarantineMarkerExists(cwd: string): boolean {
	// F-49: pure read -- never mutate the audited checkout (a legacy
	// in-tree marker is simply never honoured).
	if (trexQuarantineMarkerIsValid(cwd)) return true;
	const fresh = (t: number): boolean => {
		const age = Date.now() - t;
		return Number.isFinite(age) && age >= -300_000 && age <= TREX_QUARANTINE_TTL_MS;
	};
	const freshFile = (p: string): boolean => {
		try {
			// F-59: bare existence/mtime never authenticates -- require real file, same uid, 0600, parseable cwd-bound fresh content.
			const st = lstatSync(p);
			if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o777) !== 0o600) return false;
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (euid !== undefined && st.uid !== euid) return false;
			if (!fresh(st.mtimeMs)) return false;
			const o = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
			// F-59: require v1, a fresh `at`, and a full 64-hex mac -- a
			// mac-less/at-less plant must never count as a fresh anchor.
			if (
				o.v !== 1 ||
				o.cwdHash !== trexQuarantineCwdHash(cwd) ||
				o.reason !== TREX_QUARANTINE_REASON
			)
				return false;
			if (typeof o.at !== "string" || !fresh(Date.parse(o.at))) return false;
			return typeof o.mac === "string" && /^[0-9a-f]{64}$/.test(o.mac);
		} catch {
			return false;
		}
	};
	// F-50: fail closed on a present-but-invalid MIRROR (only ever written
	// on a real quarantine; tampering/deleting its secret or bytes must
	// not silently clear cross-process quarantine). A lone invalid
	// primary is still ignored (PR-plantable shape, never honoured).
	// F-46: bare anchors honour the same TTL as MAC markers -- an expired
	// anchor must not permanently suppress TREX for the cwd.
	// F-49: mirror/.git-pointer/cache/config/data/.git-file anchors are
	// honoured only via trexQuarantineMarkerIsValid above (uid/mode/dir +
	// content + MAC), never by lstat mtime alone -- a planted file at a
	// predictable tmpdir path must not force quarantine.
	// F-47 (round 6): if every validation secret was deleted but a fresh
	// marker anchor survives, fail closed -- deleting the secret(s) must not
	// clear cross-process quarantine. (When a secret survives, MAC decides
	// above, so a merely planted marker still does not forge quarantine.)
	// F-48/F-52: per-cwd presence counts only as a strictly valid secret
	// (real file, 0600, >=32-byte hex) -- a 0644/rejected copy written
	// pre-fix must not count as present and clear quarantine after the
	// primary is deleted while anchors survive.
	// F-45: only a corroborated secret (trexQuarantineSecret(false) non-null,
	// i.e. mirror-equal AND per-cwd-corroborated) suppresses the fresh-anchor
	// fallback. A merely present but uncorroborated secret -- e.g. per-cwd +
	// primary surviving after the mirror secret alone was deleted, which
	// validation rejects -- must not clear quarantine while fresh anchors remain.
	const anySecretPresent = trexQuarantineSecret(false) !== null;
	void anySecretPresent;
	// F-64: no-secret shaped anchors count only with keyring/journal corroboration.
	if (hasTrexQuarantineAnchor(cwd)) {
		// F-69: a replaced-but-corroborated secret whose MAC fails must fail closed on surviving shaped anchors, not suppress this fallback.
		const anchors = [
			trexQuarantineMarkerPath(cwd),
			trexQuarantineMirrorPath(cwd),
			trexQuarantineGitPointerPath(cwd),
			trexQuarantineCachePath(cwd),
			trexQuarantineGitFilePath(cwd),
			trexQuarantineConfigPath(cwd),
			trexQuarantineDataPath(cwd),
			trexQuarantineRuntimePath(cwd),
			trexQuarantineGitInfoPath(cwd),
			trexQuarantineParentPath(cwd),
		];
		if (anchors.some(freshFile)) return true;
		// F-46: no corroborated secret survives -- fail closed on ANY
		// surviving anchor presence (backdating mtimes must not clear
		// quarantine), plus journal/.git-config/keyring anchors that
		// live outside the marker-file set.
		const anchorPresent = (p: string): boolean => {
			try {
				// F-59: unparseable content no longer counts; require validated cwd-bound content, same uid/mode.
				const st = lstatSync(p);
				if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o777) !== 0o600) return false;
				const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
				if (euid !== undefined && st.uid !== euid) return false;
				const parsed = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
				// F-59: `at` is required and must be fresh; mac must be full
				// 64-hex -- no-at/no-mac anchors never forge quarantine.
				if (
					parsed.v !== 1 ||
					parsed.cwdHash !== trexQuarantineCwdHash(cwd) ||
					parsed.reason !== TREX_QUARANTINE_REASON
				)
					return false;
				if (typeof parsed.mac !== "string" || !/^[0-9a-f]{64}$/.test(parsed.mac)) return false;
				if (typeof parsed.at !== "string") return false;
				const age = Date.now() - Date.parse(parsed.at);
				if (!Number.isFinite(age) || age < -300_000 || age > TREX_QUARANTINE_TTL_MS) return false;
				return true;
			} catch {
				return false;
			}
		};
		if (anchors.some(anchorPresent)) return true;
		const qHash = trexQuarantineCwdHash(cwd);
		// F-59: journal/.git-config/keyring fallbacks likewise require a
		// fresh `at` and a full 64-hex mac, not bare presence.
		const freshAt2 = (at: unknown): boolean => {
			if (typeof at !== "string") return false;
			const age = Date.now() - Date.parse(at);
			return Number.isFinite(age) && age >= -300_000 && age <= TREX_QUARANTINE_TTL_MS;
		};
		const mac64 = (m: unknown): boolean => typeof m === "string" && /^[0-9a-f]{64}$/.test(m);
		try {
			const journal = join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl");
			const jst = lstatSync(journal);
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (
				!jst.isSymbolicLink() &&
				jst.isFile() &&
				jst.size <= 4 * 1024 * 1024 &&
				(euid === undefined || jst.uid === euid) &&
				(jst.mode & 0o777) === 0o600 &&
				readFileSync(journal, "utf8")
					.split("\n")
					.some((l) => {
						try {
							const e = JSON.parse(l) as { cwdHash?: unknown; at?: unknown; mac?: unknown };
							return e.cwdHash === qHash && freshAt2(e.at) && mac64(e.mac);
						} catch {
							return false;
						}
					})
			)
				return true;
		} catch {
			/* absent */
		}
		try {
			const cfg = readFileSync(join(cwd, ".git", "config"), "utf8");
			const idx = cfg.indexOf(`trex-quarantine-${qHash}`);
			if (idx >= 0) {
				const slice = cfg.slice(idx);
				const mAt = /\bat\s*=\s*(\S+)/.exec(slice);
				const mMac = /\bmac\s*=\s*(\S+)/.exec(slice);
				if (mAt && mMac && freshAt2(mAt[1]) && mac64(mMac[1])) return true;
			}
		} catch {
			/* absent */
		}
		try {
			const payload = readTrexKeyringAnchor(cwd);
			if (payload) {
				const sep = payload.lastIndexOf(":");
				if (sep > 0 && freshAt2(payload.slice(0, sep)) && mac64(payload.slice(sep + 1)))
					return true;
			}
		} catch {
			/* absent */
		}
	}
	// F-45/F-46: per-cwd secret, journal and .git/config anchors are honoured only via MAC validation in trexQuarantineMarkerIsValid (journal/git-config mac fields checked there); bare presence/freshness from a same-uid helper must never forge quarantine.
	// F-49: cache/config/data/.git-file anchors require MAC validation
	// (trexQuarantineMarkerIsValid above), not mtime freshness.
	return false;
}
/** F-47: process start time (/proc stat field 22) -- distinguishes a pid
 * from a later unrelated process that reused the same pid number. */
function pidStartTime(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
		// After comm: field3 (state) is index 0, so field22 (starttime) is index 19.
		const start = fields[19];
		return start && /^\d+$/.test(start) ? start : null;
	} catch {
		return null;
	}
}
/** F-49: pids alive before the fixer session (Linux /proc; empty elsewhere),
 * keyed by pid with start time so pid reuse during the window is detectable. */
function snapshotLivePids(): Map<number, string> {
	const out = new Map<number, string>();
	try {
		for (const name of readdirSync("/proc")) {
			const pid = Number(name);
			if (Number.isInteger(pid) && pid > 0) {
				const start = pidStartTime(pid);
				if (start) out.set(pid, start);
			}
		}
	} catch {
		/* no /proc: enforcement unavailable */
	}
	return out;
}
/** F-50: persistent (cross-process) loop baselines in the quarantine state dir -- in-process-only guards must never make an absent record look safe in a later process. */
function trexPersistentPath(cwd: string, kind: string): string {
	return join(trexQuarantineBaseDir(), `.loop-${kind}-${trexQuarantineCwdHash(cwd)}.json`);
}
/** F-60: mirror persistent records into the cache quarantine dir (different sweep set than state dir) so deleting one dir's records cannot clear unavailable/window/digest state. */
function trexPersistentMirrorPath(path: string): string {
	return join(
		dirname(trexQuarantineCachePath("")),
		`.loop-mirror-${path.split("/").pop() ?? path}`,
	);
}
/** F-60: third mirror in the data-home dir (outside state/cache/tmp set). */
function trexPersistentDataMirrorPath(path: string): string {
	const base = process.env.XDG_DATA_HOME?.trim()
		? join(process.env.XDG_DATA_HOME.trim(), "ultrathink", "trex-loop-quarantine")
		: join(homedir(), ".local", "share", "ultrathink", "trex-loop-quarantine");
	return join(base, `.loop-data-${path.split("/").pop() ?? path}`);
}
/** F-60: persistent layer intact iff no record is present-but-invalid/deleted (keyring anchor included) and the corroborated secret copies agree. Absence is only trustworthy when this holds. */
export function trexPersistentLayerIntactFor(cwd: string): boolean {
	try {
		for (const kind of ["finish-digest", "digest-unavailable", "fixer-window", "unattributed"])
			if (persistentRecordInvalid(trexPersistentPath(cwd, kind))) return false;
		const pp = join(trexQuarantineBaseDir(), ".loop-persistent-secret");
		const mp = join(dirname(trexQuarantineCachePath("")), ".loop-persistent-secret");
		const dp = trexPersistentDataMirrorPath(pp);
		const a = readStrictSecretFile(pp);
		const b = readStrictSecretFile(mp);
		const c = readStrictSecretFile(dp);
		// F-71: any surviving copy requires all three corroborating copies; a deleted/tampered copy fails closed.
		const present = [a, b, c].filter((v) => v !== null).length;
		// F-72: all copies absent is NOT intact -- deleting every secret copy must fail closed, never read as never-ran.
		if (present !== 3) return false;
		if (a && b && c && (!a.equals(b) || !a.equals(c))) return false;
		return true;
	} catch {
		return false;
	}
}
/** F-69: genesis anchor -- written at first mint (keyring + append-only journal line) so a later total deletion of secret copies/records is distinguishable from never-ran: genesis survives in the journal even when every secret copy and record is deleted. */
function trexLayerGenesisDesc(cwd: string): string {
	return `ultrathink-trextend-genesis-${trexQuarantineCwdHash(cwd)}`;
}
function trexLayerGenesisSeen(cwd: string): boolean {
	// F-68: genesis is corroborated across keyring + both journals + .git/config section + parent-of-checkout file; a surviving anchor after secret deletion proves the layer existed (deletion fails closed in trexEnsurePersistentLayerFor, never re-mints as never-ran).
	try {
		const p = keyctlRun(["print", "user", trexLayerGenesisDesc(cwd)]);
		if (p && p.trim().length > 0) return true;
	} catch {
		/* absent */
	}
	const h = trexQuarantineCwdHash(cwd);
	for (const journal of [
		join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
		trexQuarantineMirrorJournalPath(),
	]) {
		try {
			const st = lstatSync(journal);
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (
				!st.isSymbolicLink() &&
				st.isFile() &&
				st.size <= 4 * 1024 * 1024 &&
				(euid === undefined || st.uid === euid) &&
				(st.mode & 0o777) === 0o600
			) {
				if (
					readFileSync(journal, "utf8")
						.split("\n")
						.some((l) => {
							try {
								const e = JSON.parse(l) as { cwdHash?: unknown; genesis?: unknown };
								return e.cwdHash === h && e.genesis === true;
							} catch {
								return false;
							}
						})
				)
					return true;
			}
		} catch {
			/* absent */
		}
	}
	try {
		if (readFileSync(join(cwd, ".git", "config"), "utf8").includes(`trex-quarantine-genesis-${h}`))
			return true;
	} catch {
		/* absent */
	}
	try {
		const st = lstatSync(join(dirname(cwd), `.ultrathink-trextend-genesis-${h}.json`));
		if (st.isFile()) return true;
	} catch {
		/* absent */
	}
	return false;
}
function writeTrexLayerGenesis(cwd: string): void {
	try {
		keyctlRun(["add", "user", trexLayerGenesisDesc(cwd), "1", "@u"]);
	} catch {
		/* best-effort */
	}
	const line = `${JSON.stringify({ cwdHash: trexQuarantineCwdHash(cwd), genesis: true, at: new Date().toISOString() })}\n`;
	for (const journal of [
		join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
		trexQuarantineMirrorJournalPath(),
	]) {
		try {
			mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
			const fd = openSync(
				journal,
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
				0o600,
			);
			try {
				writeSync(fd, line);
			} finally {
				closeSync(fd);
			}
		} catch {
			/* best-effort */
		}
	}
	try {
		if (lstatSync(join(cwd, ".git")).isDirectory()) {
			const fd = openSync(
				join(cwd, ".git", "config"),
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND,
				0o600,
			);
			try {
				writeSync(
					fd,
					`[ultrathink "trex-quarantine-genesis-${trexQuarantineCwdHash(cwd)}"]\n\tgenesis = ${line.trim()}\n`,
				);
			} finally {
				closeSync(fd);
			}
		}
	} catch {
		/* best-effort */
	}
	try {
		mkdirSync(dirname(cwd), { recursive: true, mode: 0o700 });
		writeFileNoFollow(
			join(dirname(cwd), `.ultrathink-trextend-genesis-${trexQuarantineCwdHash(cwd)}.json`),
			Buffer.from(line),
		);
	} catch {
		/* best-effort */
	}
}
/** F-68: create the corroborated persistent secret on the genuinely never-ran path (all copies absent) so absence-as-clean can be verified; any surviving-but-partial/divergent copy stays fail-closed. Callers must already have proven no fixer window/digest-unavailable record exists. */
export function trexEnsurePersistentLayerFor(cwd: string): boolean {
	try {
		if (trexPersistentLayerIntactFor(cwd)) return true;
		const pp = join(trexQuarantineBaseDir(), ".loop-persistent-secret");
		const mp = join(dirname(trexQuarantineCachePath("")), ".loop-persistent-secret");
		const dp = trexPersistentDataMirrorPath(pp);
		if (
			readStrictSecretFile(pp) !== null ||
			readStrictSecretFile(mp) !== null ||
			readStrictSecretFile(dp) !== null
		)
			return false;
		// F-72: raw presence of ANY marker/record/journal trace for this cwd (even expired, tampered, or MAC-invalid -- hasTrexQuarantineAnchor only honours fresh MACed anchors) means the layer ran before; total secret absence is then deletion, never never-ran, so minting is refused fail-closed.
		{
			const rawPaths = [
				trexQuarantineMarkerPath(cwd),
				trexQuarantineMirrorPath(cwd),
				trexQuarantineCachePath(cwd),
				trexQuarantineGitPointerPath(cwd),
				trexQuarantineGitFilePath(cwd),
				trexQuarantineConfigPath(cwd),
				trexQuarantineDataPath(cwd),
				trexQuarantineRuntimePath(cwd),
				trexQuarantineGitInfoPath(cwd),
				trexQuarantineParentPath(cwd),
			];
			for (const kind of ["finish-digest", "digest-unavailable", "fixer-window", "unattributed"]) {
				const p0 = trexPersistentPath(cwd, kind);
				rawPaths.push(p0, trexPersistentMirrorPath(p0), trexPersistentDataMirrorPath(p0));
			}
			for (const p of rawPaths) {
				try {
					lstatSync(p);
					return false;
				} catch {
					/* absent */
				}
			}
			const h72 = trexQuarantineCwdHash(cwd);
			for (const journal of [
				join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
				trexQuarantineMirrorJournalPath(),
			]) {
				try {
					if (readFileSync(journal, "utf8").includes(h72)) return false;
				} catch {
					/* absent */
				}
			}
		}
		if (hasTrexQuarantineAnchor(cwd)) return false;
		for (const kind of ["finish-digest", "digest-unavailable", "fixer-window", "unattributed"])
			if (persistentRecordInvalid(trexPersistentPath(cwd, kind))) return false;
		if (trexLayerGenesisSeen(cwd)) return false;
		// F-70: total anchor absence is indistinguishable from never-ran only on a clean tree -- a surviving helper that erased every anchor after finish left unrestored fixer edits in place. Refuse to mint (fail closed at collection via persistent-layer-intact) when the tree/index differs from HEAD beyond driver-owned artefacts; a clean tree re-mints harmlessly. Non-git/no-HEAD cwds skip (no baseline to compare).
		try {
			const st70 = spawnSync(
				"git",
				[...trexGitConfigOverrideArgs(cwd), "status", "--porcelain", "--untracked-files=all"],
				{ cwd, timeout: 10_000, encoding: "utf8" },
			);
			if (
				st70.status === 0 &&
				typeof st70.stdout === "string" &&
				st70.stdout.split("\n").some((l70) => {
					if (!l70.trim()) return false;
					const p70 = (l70.slice(3).trim().split(" -> ").pop() ?? "").replace(/^"|"$/g, "");
					return !(trexDigestExcludedPath(p70) || p70.startsWith(".muse-review-artifacts/"));
				})
			)
				return false;
		} catch {
			/* no git surface: skip */
		}
		if (!trexPersistentSecret(true)) return false;
		writeTrexLayerGenesis(cwd);
		return trexPersistentLayerIntactFor(cwd);
	} catch {
		return false;
	}
}
// F-60: MAC-authenticated persistent records under a corroborated (primary+mirror) secret, strict owner/mode/no-symlink reads; present-but-invalid fails closed via persistentRecordInvalid.
function readStrictSecretFile(p: string): Buffer | null {
	try {
		const st = lstatSync(p);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
		if (euid !== undefined && st.uid !== euid) return null;
		if ((st.mode & 0o777) !== 0o600) return null;
		const b = Buffer.from(readFileSync(p, "utf8").trim(), "hex");
		return b.length >= 32 ? b : null;
	} catch {
		return null;
	}
}
function trexPersistentSecret(create: boolean): Buffer | null {
	const pp = join(trexQuarantineBaseDir(), ".loop-persistent-secret");
	const mp = join(dirname(trexQuarantineCachePath("")), ".loop-persistent-secret");
	const dp = trexPersistentDataMirrorPath(pp);
	const a = readStrictSecretFile(pp);
	const b = readStrictSecretFile(mp);
	const c = readStrictSecretFile(dp);
	// F-71: trust an existing secret only when all three corroborating copies agree; a pre-planted equal pair (no third copy) is not trusted.
	if (a && b && c && a.equals(b) && a.equals(c)) return a;
	if (!create) return null;
	const buf = randomBytes(32);
	for (const p of [pp, mp, dp]) {
		try {
			mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
			writeFileNoFollow(p, Buffer.from(`${buf.toString("hex")}\n`));
		} catch {
			/* per-copy */
		}
	}
	const ra = readStrictSecretFile(pp);
	const rb = readStrictSecretFile(mp);
	const rc = readStrictSecretFile(dp);
	return ra && rb && rc && ra.equals(rb) && ra.equals(rc) ? buf : null;
}
function persistentMac(secret: Buffer, path: string, value: unknown): string {
	return createHmac("sha256", secret)
		.update(`${path.split("/").pop()}\n${JSON.stringify(value)}`)
		.digest("hex");
}
function trexPersistentKeyringDesc(path: string): string {
	return `ultrathink-trextend-persistent-${path.split("/").pop() ?? path}`;
}
function hasTrexPersistentKeyringAnchor(path: string): boolean {
	try {
		return (
			keyctlRun(["print", "user", trexPersistentKeyringDesc(path)])?.trim().length !== 0 &&
			keyctlRun(["print", "user", trexPersistentKeyringDesc(path)]) !== null
		);
	} catch {
		return false;
	}
}
function writeTrexPersistentJson(path: string, value: unknown): void {
	const secret = trexPersistentSecret(true);
	if (!secret) return;
	const mac = persistentMac(secret, path, value);
	const envelope = `${JSON.stringify({ v: 1, payload: value, mac })}\n`;
	for (const p of [path, trexPersistentMirrorPath(path), trexPersistentDataMirrorPath(path)]) {
		try {
			mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
			writeFileNoFollow(p, Buffer.from(envelope));
		} catch {
			/* best-effort per copy */
		}
	}
	// F-61: deletion-resistant keyring anchor -- deleting both file copies leaves this anchor, checked on the absent path.
	try {
		keyctlRun(["add", "user", trexPersistentKeyringDesc(path), mac, "@u"]);
	} catch {
		/* best-effort */
	}
}
function readTrexPersistentJson(path: string): Record<string, unknown> | null {
	const secret = trexPersistentSecret(false);
	if (!secret) return null;
	for (const p of [path, trexPersistentMirrorPath(path), trexPersistentDataMirrorPath(path)]) {
		try {
			const st = lstatSync(p);
			if (st.isSymbolicLink() || !st.isFile() || st.size > 65536) continue;
			const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
			if (euid !== undefined && st.uid !== euid) continue;
			if ((st.mode & 0o777) !== 0o600) continue;
			const o = JSON.parse(readFileSync(p, "utf8")) as {
				v?: unknown;
				payload?: unknown;
				mac?: unknown;
			};
			if (o.v !== 1 || !o.payload || typeof o.payload !== "object" || typeof o.mac !== "string")
				continue;
			const want = Buffer.from(persistentMac(secret, path, o.payload), "utf8");
			const got = Buffer.from(o.mac, "utf8");
			if (got.length !== want.length || !timingSafeEqual(got, want)) continue;
			return o.payload as Record<string, unknown>;
		} catch {
			/* try mirror */
		}
	}
	return null;
}
function persistentRecordInvalid(path: string): boolean {
	let present = false;
	for (const p of [path, trexPersistentMirrorPath(path), trexPersistentDataMirrorPath(path)]) {
		try {
			lstatSync(p);
			present = true;
		} catch {
			/* absent */
		}
	}
	if (readTrexPersistentJson(path) !== null) return false;
	// F-61: absent files with a surviving keyring anchor = deleted record, fail closed.
	return present || hasTrexPersistentKeyringAnchor(path);
}
/** F-69: delete the per-record keyring anchor too -- a surviving anchor reads as present-but-invalid forever. */
function deleteTrexPersistentKeyringAnchor(path: string): void {
	for (let i = 0; i < 8; i += 1) {
		const id = keyctlRun(["search", "@u", "user", trexPersistentKeyringDesc(path)]);
		if (!id) return;
		keyctlRun(["del", id.trim()]);
	}
}
/** F-58: deleting the superseded persistent record keeps a later process from reading a stale digest/unavailable/window state as current. */
function deleteTrexPersistent(cwd: string, kind: string): void {
	for (const p of [
		trexPersistentPath(cwd, kind),
		trexPersistentMirrorPath(trexPersistentPath(cwd, kind)),
		trexPersistentDataMirrorPath(trexPersistentPath(cwd, kind)),
	]) {
		try {
			rmSync(p, { force: true });
		} catch {
			/* absent */
		}
	}
	try {
		deleteTrexPersistentKeyringAnchor(trexPersistentPath(cwd, kind));
	} catch {
		/* absent */
	}
}
function persistTrexFinishDigest(cwd: string, digest: string): void {
	deleteTrexPersistent(cwd, "digest-unavailable");
	writeTrexPersistentJson(trexPersistentPath(cwd, "finish-digest"), { digest });
}
function trexPersistentFinishDigestFor(cwd: string): string | undefined {
	const d = readTrexPersistentJson(trexPersistentPath(cwd, "finish-digest"))?.digest;
	return typeof d === "string" && /^[0-9a-f]{64}$/.test(d) ? d : undefined;
}
function persistTrexDigestUnavailable(cwd: string): void {
	deleteTrexPersistent(cwd, "finish-digest");
	writeTrexPersistentJson(trexPersistentPath(cwd, "digest-unavailable"), { unavailable: true });
}
function trexPersistentDigestUnavailableFor(cwd: string): boolean {
	// F-60: a present-but-unauthenticated finish/unavailable record fails closed.
	return (
		readTrexPersistentJson(trexPersistentPath(cwd, "digest-unavailable"))?.unavailable === true ||
		persistentRecordInvalid(trexPersistentPath(cwd, "finish-digest")) ||
		persistentRecordInvalid(trexPersistentPath(cwd, "digest-unavailable"))
	);
}
function persistTrexFixerWindowSeen(cwd: string): void {
	writeTrexPersistentJson(trexPersistentPath(cwd, "fixer-window"), { seen: true });
}
function trexPersistentFixerWindowSeenFor(cwd: string): boolean {
	return (
		readTrexPersistentJson(trexPersistentPath(cwd, "fixer-window"))?.seen === true ||
		persistentRecordInvalid(trexPersistentPath(cwd, "fixer-window"))
	);
}
/** F-59: evidence is cwd-keyed -- a global record let one window's pid
 * re-quarantine unrelated later runs for the full TTL. */
function trexUnattributedEvidencePath(cwd: string): string {
	return trexPersistentPath(cwd, "unattributed");
}
function trexUnattributedCwd(cwd?: string): string | undefined {
	return cwd ?? fixerWindowCwd ?? fixerWindowSeenCwd;
}
function persistTrexUnattributedEvidence(cwd?: string): void {
	const target = trexUnattributedCwd(cwd);
	if (!target) return;
	writeTrexPersistentJson(trexUnattributedEvidencePath(target), {
		seen: true,
		at: new Date().toISOString(),
	});
}
function clearTrexPersistentUnattributedEvidence(cwd?: string): void {
	try {
		rmSync(join(trexQuarantineBaseDir(), ".loop-fixer-unattributed.json"), { force: true });
	} catch {
		/* best-effort */
	}
	const target = trexUnattributedCwd(cwd);
	if (!target) return;
	// F-68: delete primary + cache/data mirrors + keyring anchor (deleteTrexPersistent does all) -- deleting only the primary let mirrors resurrect the record via readTrexPersistentJson and the surviving anchor kept persistentRecordInvalid true forever.
	try {
		deleteTrexPersistent(target, "unattributed");
	} catch {
		/* best-effort */
	}
}
function hasPersistentUnattributedEvidence(cwd?: string): boolean {
	const target = trexUnattributedCwd(cwd);
	if (!target) return false;
	const rec = readTrexPersistentJson(trexUnattributedEvidencePath(target));
	if (rec && rec.seen === true) {
		// F-61/F-68: a valid record expires on TTL (checked here, before any invalid short-circuit) and is fully cleared, so it cannot block later runs forever.
		const atRaw = (rec as { at?: unknown }).at;
		const at = typeof atRaw === "string" ? Date.parse(atRaw) : Number.NaN;
		if (!Number.isFinite(at) || Date.now() - at > TREX_QUARANTINE_TTL_MS) {
			clearTrexPersistentUnattributedEvidence(target);
			return false;
		}
		return true;
	}
	if (persistentRecordInvalid(trexUnattributedEvidencePath(target))) {
		// F-68: present-but-invalid fails closed, but only within TTL -- when every surviving copy is older than the TTL the evidence expires and is cleared (all copies + anchor) instead of blocking forever. Anchor-only (no surviving copy) has no timestamp and stays fail-closed.
		let newestMtime: number | undefined;
		for (const p of [
			trexUnattributedEvidencePath(target),
			trexPersistentMirrorPath(trexUnattributedEvidencePath(target)),
			trexPersistentDataMirrorPath(trexUnattributedEvidencePath(target)),
		]) {
			try {
				const mt = lstatSync(p).mtimeMs;
				if (newestMtime === undefined || mt > newestMtime) newestMtime = mt;
			} catch {
				/* absent copy */
			}
		}
		if (newestMtime !== undefined && Date.now() - newestMtime > TREX_QUARANTINE_TTL_MS) {
			clearTrexPersistentUnattributedEvidence(target);
			return false;
		}
		return true; // F-60 fail closed
	}
	return false;
}
/** F-47/F-51: the first fixer window's pid snapshot, for the exported
 * post-loop sweep the outer driver runs after its redact/write await. */
let lastFixerPidsBefore: Map<number, string> | undefined;
/** F-51: final sweep after the caller's redact/write gap -- kills any
 * recorded fixer-owned survivor (incl. reparented helpers recorded by
 * the during-session poll) and clears ownership records. True = survivors. */
/** F-49 (round 6): tree digest captured inside finish() (before snapshots
 * are released), so the outer driver need not take its baseline after
 * finish() returns -- a surviving helper writing in that gap then differs
 * from the baseline instead of becoming it. */
let lastFinishTreeDigest: { cwd: string; digest: string } | undefined;
/** F-47: a finish() that ran but could not capture a digest records
 * unavailability per cwd, so patch collection fails closed instead of
 * treating a missing baseline as safe. Cleared by a no-fixer finish. */
let lastFinishDigestUnavailable: { cwd: string } | undefined;
export function trexFinishDigestUnavailableFor(cwd: string): boolean {
	if (!lastFinishDigestUnavailable) return trexPersistentDigestUnavailableFor(cwd);
	// F-62: an in-memory record for a different cwd must not mask the
	// persistent record for this cwd.
	try {
		return (
			lastFinishDigestUnavailable.cwd === cwd ||
			lastFinishDigestUnavailable.cwd === realpathSync(cwd) ||
			trexPersistentDigestUnavailableFor(cwd)
		);
	} catch {
		return lastFinishDigestUnavailable.cwd === cwd || trexPersistentDigestUnavailableFor(cwd);
	}
}
/** F-69/F-70: digest with only the current (highest-round) trex-loop artefact restored to its HEAD/pre-write state around the digest -- finish() fingerprinted prior rounds' artefacts as they existed then and the current round's artefact in its pre-write state, so restoring every artefact to HEAD (deleting untracked prior rounds) can never match and wedges the cwd. Plain digest is tried first (artefact not yet written / unchanged). */
async function trexDigestWithCurrentArtefactRestoredToHead(cwd: string): Promise<string> {
	const plain = await trexTreeDigest(cwd);
	const finishDigest = trexFinishTreeDigestFor(cwd);
	if (plain && finishDigest && plain === finishDigest) return plain;
	const dir = join(cwd, ".muse-review-artifacts");
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((n) => /^trex-loop-\d+\.json$/.test(n));
	} catch {
		return plain;
	}
	if (names.length === 0) return plain;
	names.sort(
		(a, b) =>
			Number(/^trex-loop-(\d+)\.json$/.exec(a)?.[1] ?? 0) -
			Number(/^trex-loop-(\d+)\.json$/.exec(b)?.[1] ?? 0),
	);
	const name = names[names.length - 1] as string;
	const p = join(dir, name);
	let saved: Buffer | undefined;
	try {
		const st = lstatSync(p);
		if (st.isSymbolicLink() || !st.isFile()) return plain;
		saved = readFileSync(p);
	} catch {
		return plain;
	}
	try {
		const atHead = spawnSync(
			"git",
			[
				...trexGitConfigOverrideArgs(cwd),
				"-c",
				"core.quotePath=false",
				"show",
				...SAFE_DIFF_FLAGS,
				`HEAD:.muse-review-artifacts/${name}`,
			],
			{ cwd, timeout: 10_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
		);
		if (atHead.status === 0 && typeof atHead.stdout === "string")
			writeFileNoFollow(p, Buffer.from(atHead.stdout));
		else rmSync(p, { force: true });
		return await trexTreeDigest(cwd);
	} finally {
		if (saved !== undefined) {
			try {
				writeFileNoFollow(p, saved);
			} catch {
				/* best-effort restore */
			}
		}
	}
}
/** F-69/F-71 (round 3): driver-pid native-task baseline captured ONCE at the first loop entry in this process (never re-taken per round, so a dormant same-pid pthread/POSIX-timer thread created by captured FFI in an earlier round is never adopted as trusted). A thread cannot survive its pid, so a fresh process captures its own baseline at entry. */
let trexNativeTaskBaseline: Set<string> | undefined;
let trexTimerHandleBaseline: Set<unknown> | undefined;
let trexPosixTimerBaseline: Set<string> | undefined; // F-69(new)
let trexTimerFdBaseline: number | undefined;
let trexCaughtSignalBaseline: bigint | undefined; // F-71 (round 4): JS Timeout/Immediate handles present at first loop entry -- a timer armed via a captured reference (or FFI POSIX timer backed by a JS/timer handle) in a failing round survives restore/pid sweeps and must block later digest minting
function trexPosixTimerIds(): Set<string> {
	const s = new Set<string>();
	const addFile = (p: string): void => {
		try {
			for (const l of readFileSync(p, "utf8").split("\n")) {
				const m = /ID:\s*(\S+).*?(?:signo|sigev_signo):\s*(\d+)/i.exec(l) ?? /ID:\s*(\S+)/i.exec(l);
				if (m) s.add(`${m[1]}:${m[2] ?? ""}`);
			}
		} catch {
			/* no timers surface */
		}
	};
	addFile("/proc/self/timers");
	try {
		for (const t of readdirSync("/proc/self/task")) addFile(`/proc/self/task/${t}/timers`);
	} catch {
		/* no /proc */
	}
	return s;
} // F-69(new): POSIX timer_create timers enumerated via /proc -- they need no thread and no JS handle while pending
function trexTimerFdCount(): number {
	let n = 0;
	try {
		for (const fd of readdirSync("/proc/self/fd")) {
			try {
				if (readlinkSync(`/proc/self/fd/${fd}`) === "anon_inode:[timerfd]") n += 1;
			} catch {
				/* raced */
			}
		}
	} catch {
		/* no /proc */
	}
	return n;
}
function trexCaughtSignalMask(): bigint {
	try {
		for (const l of readFileSync("/proc/self/status", "utf8").split("\n"))
			if (l.startsWith("SigCgt:")) return BigInt(`0x${l.slice(7).trim()}`);
	} catch {
		/* no /proc */
	}
	return 0n;
}
/**
 * Threads the JS runtime starts for itself, by kernel thread name: the engine's GC and JIT
 * helpers, the allocator's scavenger, and Bun's I/O pool, DNS and HTTP client threads. Bun starts
 * them lazily and retires them when idle, so an honest driver always has threads its entry
 * baseline does not list; counting them as evidence made every fix refuse its own push. A thread
 * made by a captured pthread_create inherits its creator's name ("bun") and is still foreign, and
 * so are the two kinds a fixer can start from JS, "Worker" and "fs.watch".
 *
 * A name is a label, not proof: a process can rename its own threads, and nothing the kernel
 * reports about a thread says who started it. Thread ids cannot replace names either, because the
 * engine retires its JIT and collector threads when idle and starts new ones under new ids. So
 * this ledger shows threads that do not hide. Keeping a fixer from starting one rests on the
 * refusals around it: bun:ffi, native modules and workers.
 */
const RUNTIME_THREAD_NAME =
	/^(?:HelperThread|HeapHelper|JITWorker|JSCWarmUp|ollector Thread|mi-scavenger|HTTP Client|Bun (?:Pool|DNS) \d+)$/;
/** Ids of this process's threads that the JS runtime did not start for itself. A thread that ends while it is read is gone, not evidence; one whose name cannot be read otherwise counts as foreign. */
function trexNativeTaskIds(): Set<string> {
	const foreign = new Set<string>();
	let ids: string[] = [];
	try {
		ids = readdirSync("/proc/self/task");
	} catch {
		return foreign; /* no /proc */
	}
	for (const id of ids) {
		try {
			if (!RUNTIME_THREAD_NAME.test(readFileSync(`/proc/self/task/${id}/comm`, "utf8").trim()))
				foreign.add(id);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT" && code !== "ESRCH") foreign.add(id);
		}
	}
	return foreign;
}
/** Number of {@link trexNativeTaskIds}; undefined when /proc cannot be read. The main thread is always one of them, so an empty set means no answer, never "no threads". */
export function trexNativeTaskCount(): number | undefined {
	const count = trexNativeTaskIds().size;
	return count > 0 ? count : undefined;
}
function trexTimerHandlesNow(): Set<unknown> {
	const s = new Set<unknown>();
	try {
		const hs =
			(process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.call(
				process,
			) ?? [];
		for (const h of hs) {
			try {
				const cn = (h as { constructor?: { name?: string } }).constructor?.name;
				if (cn === "Timeout" || cn === "Immediate") s.add(h);
			} catch {
				/* ignore */
			}
		}
	} catch {
		/* no handle surface */
	}
	return s;
}
function trexEnsureNativeTaskBaseline(): void {
	if (trexNativeTaskBaseline === undefined) {
		const ids = trexNativeTaskIds();
		if (ids.size > 0) trexNativeTaskBaseline = ids;
	}
	if (trexTimerHandleBaseline === undefined) trexTimerHandleBaseline = trexTimerHandlesNow();
	if (trexPosixTimerBaseline === undefined) trexPosixTimerBaseline = trexPosixTimerIds();
	if (trexTimerFdBaseline === undefined) trexTimerFdBaseline = trexTimerFdCount();
	if (trexCaughtSignalBaseline === undefined) trexCaughtSignalBaseline = trexCaughtSignalMask();
}
export function trexDriverThreadsClean(): boolean {
	trexEnsureNativeTaskBaseline();
	if (trexNativeTaskBaseline !== undefined) {
		const ids = trexNativeTaskIds();
		if (ids.size > 0) for (const id of ids) if (!trexNativeTaskBaseline.has(id)) return false;
	}
	if (trexTimerHandleBaseline !== undefined)
		for (const h of trexTimerHandlesNow()) if (!trexTimerHandleBaseline.has(h)) return false;
	if (trexPosixTimerBaseline !== undefined)
		for (const id of trexPosixTimerIds())
			if (!trexPosixTimerBaseline.has(id))
				return false; /* F-69(new): a POSIX/timerfd timer armed via captured FFI needs no thread/JS handle while pending (it fires via a caught signal) -- /proc timers, timerfd fd count, and newly caught signals vs the first-entry baseline close the laundering path through a later clean finish mint */
	if (trexTimerFdBaseline !== undefined && trexTimerFdCount() > trexTimerFdBaseline) return false;
	if (
		trexCaughtSignalBaseline !== undefined &&
		(trexCaughtSignalMask() & ~trexCaughtSignalBaseline) !== 0n
	)
		return false;
	return true;
} // F-71 (round 4): mint/revalidate also require no NON-BASELINE pending JS timer handles (POSIX timers armed via captured FFI that materialise a Timeout/handle or a helper thread are caught here/thread ledger; a bare signal timer with no handle/thread remains a documented residual closed by the settle syscr/thread audits in-session)
/** F-70: re-check a durable quarantine against the tree -- a clean finish digest recorded in another process (or after late settlement) revalidates and clears the marker instead of wedging every later session until TTL. */
export async function trexRevalidateQuarantine(cwd: string): Promise<boolean> {
	if (!trexQuarantineMarkerExists(cwd) && !unrestoredTrexCwds.has(cwd)) return true;
	if (!trexDriverThreadsClean()) return false; // F-71 (round 3): a digest match alone never resurrects a cwd carrying a dormant same-pid native thread/timer from the quarantined round -- inventory /proc/self/task against the first-entry baseline before clearing
	const digest = trexFinishTreeDigestFor(cwd);
	if (!digest || trexFinishDigestUnavailableFor(cwd)) return false;
	const current = await trexDigestWithCurrentArtefactRestoredToHead(cwd);
	if (!current || current !== digest) return false;
	clearTrexQuarantineMarker(cwd);
	return true;
}
export function trexFinishTreeDigestFor(cwd: string): string | undefined {
	if (!lastFinishTreeDigest) return trexPersistentFinishDigestFor(cwd);
	try {
		// F-62: fall back to the persistent digest when the in-memory
		// finish belongs to a different cwd, instead of masking it.
		return lastFinishTreeDigest.cwd === cwd || lastFinishTreeDigest.cwd === realpathSync(cwd)
			? lastFinishTreeDigest.digest
			: trexPersistentFinishDigestFor(cwd);
	} catch {
		return lastFinishTreeDigest.cwd === cwd
			? lastFinishTreeDigest.digest
			: trexPersistentFinishDigestFor(cwd);
	}
}
export function killSurvivingTrexFixerProcesses(): boolean {
	if (!lastFixerPidsBefore)
		return fixerUnattributedSeen.size > 0 || hasPersistentUnattributedEvidence();
	// F-50: do NOT clear state here -- callers sweep repeatedly (post-redact,
	// late after writeArtifact, patch-collection gate) and every sweep must
	// kill/flag survivors. Stale state is cleared by a no-fixer finish() and
	// overwritten when the next fixer session records its before-set.
	return killFixerSpawnedProcesses(lastFixerPidsBefore);
}
/** F-46: host env values (minus innocent names) + same-uid host-file credential values, boolean-audit/redaction use only, never published. Exported so ci-suites redacts artefacts against the same set the loop audits. */
/** F-48: pre-fixer snapshot of host secrets (taken at loop entry, before any fixer/helper can overwrite the mutable credential files); later harvests are unioned with it, never replacing it. */
const trexHostSecretSnapshot: string[] = [];
/** F-73: resolve .git/config for the checkout being audited, following a linked-worktree .git file + commondir (the default process.cwd() path missed both). */
function resolveGitConfigPath(cwd: string): string {
	let gitDir = join(cwd, ".git");
	try {
		if (!statSync(gitDir).isDirectory()) {
			const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
			if (m) {
				const t = (m[1] as string).trim();
				gitDir = t.startsWith("/") ? t : join(cwd, t);
			}
		}
	} catch {
		/* lexical .git/config */
	}
	try {
		const cd = readFileSync(join(gitDir, "commondir"), "utf8").trim().split(/\r?\n/)[0]?.trim();
		if (cd) gitDir = cd.startsWith("/") ? cd : join(gitDir, cd);
	} catch {
		/* not linked */
	}
	return join(gitDir, "config");
}
function harvestTrexHostSecretValues(cwd: string = process.cwd()): string[] {
	const innocentEnv = new Set([
		"PATH",
		"HOME",
		"LANG",
		"LANGUAGE",
		"LC_ALL",
		"TERM",
		"TMPDIR",
		"TZ",
		"SHELL",
		"USER",
		"LOGNAME",
		"PWD",
		"OLDPWD",
		"_",
		"SHLVL",
		"HOSTNAME",
		// F-61: common CI/runner metadata whose short benign values
		// (GITHUB_BASE_REF=main, CI=true) are not secrets.
		"CI",
		"GITHUB_BASE_REF",
		"GITHUB_HEAD_REF",
		"GITHUB_REF",
		"GITHUB_REF_NAME",
		"GITHUB_EVENT_NAME",
		"GITHUB_WORKFLOW",
		"GITHUB_JOB",
		"GITHUB_RUN_ID",
		"GITHUB_RUN_NUMBER",
		"GITHUB_SHA",
		"RUNNER_OS",
		"RUNNER_ARCH",
		"RUNNER_NAME",
		"IMAGE_OS",
		"NODE_ENV",
		"ENVIRONMENT",
		"APP_ENV",
		"RUST_LOG",
		"OSTYPE",
		"HOSTTYPE",
		"MACHTYPE",
	]);
	// F-61: short benign values under any name are not leak secrets.
	const benignEnvValues = new Set([
		"main",
		"master",
		"true",
		"false",
		"yes",
		"no",
		"on",
		"off",
		"success",
		"completed",
		"linux",
		"darwin",
		"windows",
		"x64",
		"arm64",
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
		"head",
		"none",
		"null",
		"unknown",
	]);
	// F-61/F-67: single-expression filter (no comments/trailing comma inside the predicate) so the chain parses unambiguously.
	const values = Object.entries(process.env)
		.filter(
			([k, v]) =>
				typeof v === "string" &&
				!innocentEnv.has(k) &&
				!benignEnvValues.has(v.trim().toLowerCase()) &&
				(v.trim().length >= 8 || (isCredentialEnvName(k) && v.trim().length >= 4)) &&
				(isCredentialEnvName(k) || !(v.trim().startsWith("/") && !v.trim().includes(" "))),
		)
		.map(([, v]) => v as string);
	const push = (v: string): void => {
		// F-74: >=4-char minimum -- 1-3 char file tokens (usernames/hosts/words) tile incidentally under 1-char fragment rules and false-positive honest patches; genuine short credentials still audit via credential-env names above at >=4.
		if (v.trim().length >= 4 && !benignEnvValues.has(v.trim().toLowerCase()) && !values.includes(v))
			values.push(v);
	};
	const sshDir = join(homedir(), ".ssh");
	const files = [
		join(homedir(), ".aws", "credentials"),
		join(homedir(), ".netrc"),
		join(homedir(), ".npmrc"),
		join(homedir(), ".pypirc"),
		join(homedir(), ".config", "gh", "hosts.yml"),
		join(homedir(), ".docker", "config.json"),
		join(homedir(), ".kube", "config"),
		join(sshDir, "id_rsa"),
		join(sshDir, "id_ed25519"),
		join(sshDir, "id_ecdsa"),
		join(sshDir, "id_dsa"),
	];
	try {
		for (const n of readdirSync(sshDir))
			if (/^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/.test(n) && !n.endsWith(".pub"))
				files.push(join(sshDir, n));
	} catch {
		/* absent */
	}
	// F-71: generic harvest by class, not enumerated filenames -- credential-named files anywhere under config/home dirs (bounded walk) plus every file under .ssh/.gnupg/.aws, so an unlisted ~/.config/<tool>/ token store is audited too.
	{
		const walkCred = (dir: string, depth: number): void => {
			if (depth < 0 || files.length > 600) return;
			let ents: Dirent[];
			try {
				ents = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of ents) {
				const p = join(dir, e.name);
				if (e.isDirectory()) walkCred(p, depth - 1);
				else if (e.isFile() && !files.includes(p)) {
					try {
						if (statSync(p).size > 262144) continue;
					} catch {
						continue;
					}
					if (
						/\.ssh\/|\.gnupg\/|\.aws\//.test(`${p}/`) ||
						/(token|secret|cred|auth|passwd|password|private|netrc|npmrc|pypirc|hosts|credentials|\.pem$|\.key$)/i.test(
							e.name,
						)
					)
						files.push(p);
				}
			}
		};
		for (const d of [
			join(homedir(), ".config"),
			join(homedir(), ".local", "share"),
			join(homedir(), ".ssh"),
			join(homedir(), ".gnupg"),
			join(homedir(), ".aws"),
			...savedXdgDirs(),
		])
			walkCred(d, 3);
		function savedXdgDirs(): string[] {
			return [process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME].filter(
				(v): v is string => typeof v === "string" && v.length > 0,
			);
		}
	}
	for (const hf of files) {
		let text = "";
		try {
			text = readFileSync(hf, "utf8");
		} catch {
			continue;
		}
		// F-52: PEM private keys (~/.ssh/id_rsa etc.) harvest as whole content + stripped base64 body.
		if (text.includes("PRIVATE KEY")) {
			push(text.trim());
			push(text.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
		}
		for (const line of text.split("\n")) {
			const t = line.trim();
			if (!t) continue;
			// F-52: netrc space-separated entries never match [:=] -- harvest password tokens explicitly.
			const pw = /\b(?:password|passwd)\s+([^\s]+)/i.exec(t);
			if (pw) push(pw[1] as string);
			const m = /[:=]\s*"?([^"\s]{4,})"?\s*$/.exec(t); // F-74: >=4-char file tokens only
			if (m) push(m[1] as string);
			const q = /[:=]\s*"([^"]{4,})"\s*$/.exec(t); // F-74
			if (q) push(q[1] as string);
		}
	}
	// F-71: harvest the checkout's http.extraheader credential (installed by muse-ci in .git/config) so audits/redaction include it even after it is unset for push.
	try {
		const cfg = readFileSync(resolveGitConfigPath(cwd), "utf8");
		for (const line of cfg.split("\n")) {
			const eh = /extraheader\s*=\s*(.+)$/i.exec(line.trim());
			if (!eh) continue;
			push((eh[1] as string).trim());
			const tok = /[\s:]([A-Za-z0-9._~+/=-]{4,})\s*$/.exec((eh[1] as string).trim());
			if (tok) push(tok[1] as string);
			const dec = Buffer.from((eh[1] as string).trim(), "base64").toString("utf8");
			if (dec.length >= 4) push(dec);
		}
	} catch {
		/* no local git config */
	}
	return values;
}
export function trexHostSecretValues(cwd: string = process.cwd()): string[] {
	const out = [...trexHostSecretSnapshot];
	for (const v of harvestTrexHostSecretValues(cwd)) if (!out.includes(v)) out.push(v);
	return out;
}
function trexSnapshotHostSecretValues(cwd: string = process.cwd()): string[] {
	try {
		for (const v of harvestTrexHostSecretValues(cwd))
			if (!trexHostSecretSnapshot.includes(v)) trexHostSecretSnapshot.push(v);
	} catch {
		/* audit harvest still runs */
	}
	return [...trexHostSecretSnapshot];
}
/** F-46: fingerprint-only tree digest (path+fp, sorted) so the outer driver
 * can detect any file written during its redact/write gap, even by a
 * helper that was then killed (or exited) before the kill sweep. */
/** F-56/F-57: git config value unquoting (double quotes, escapes, trailing comments). */
function unquoteGitConfigValue(raw: string): string {
	let out = "";
	let inQ = false;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i] as string;
		if (inQ) {
			if (ch === "\\") {
				const n = raw[++i] ?? "";
				out += n === "n" ? "\n" : n === "t" ? "\t" : n;
			} else if (ch === '"') inQ = false;
			else out += ch;
		} else if (ch === '"') inQ = true;
		else if (ch === ";" || ch === "#") break;
		else out += ch;
	}
	return out.trim();
}
function gitFileFingerprint(p: string): string {
	try {
		const st = lstatSync(p);
		if (st.isSymbolicLink()) {
			// F-70: fingerprint the target bytes too -- link text alone lets a filled/swapped target pass unchanged; large targets hash fully, never size/meta fallback.
			const target = readlinkSync(p);
			try {
				const ts = statSync(p);
				const meta = `${ts.size}:${(ts.mode & 0o7777).toString(8)}:${Math.round(ts.ctimeMs)}`;
				if (ts.isFile())
					return `link:${target}:sha:${createHash("sha256").update(readFileSync(p)).digest("hex")}:${meta}`;
				return `link:${target}:${ts.isFile() ? "size" : "mode"}:${meta}`;
			} catch {
				return `link:${target}:missing`;
			}
		}
		if (!st.isFile()) return `mode:${(st.mode & 0o7777).toString(8)}`;
		// F-70: hash bytes at any size -- a size/mode fallback keeps a constant fingerprint for a swapped large program target.
		return `sha:${createHash("sha256").update(readFileSync(p)).digest("hex")}:${(st.mode & 0o7777).toString(8)}`;
	} catch {
		return "missing";
	}
}
interface GitConfigEntry {
	key: string;
	value: string;
}
/** F-67: entries from the last synchronous surface resolution, so override construction can counter url rewrites with their actual prefixes (empty -c values never cancel a longest-match rewrite). */
function parseGitConfigFile(
	file: string,
	entries: GitConfigEntry[],
	fps: Map<string, string>,
	visited: Set<string>,
	depth: number,
): void {
	let real = file;
	try {
		real = realpathSync(file);
	} catch {
		/* lexical */
	}
	const vkey = `${depth}:${real}`;
	if (visited.has(vkey)) return;
	visited.add(vkey);
	let text = "";
	try {
		text = readFileSync(file, "utf8");
	} catch {
		fps.set(`git-surface:missing:${file}`, "missing");
		return;
	}
	// F-71: git joins backslash-newline continuations before parsing values.
	text = text.replace(/\\\r?\n/g, "");
	const expandUserHome = (v: string): string => {
		if (v.startsWith("~/")) return join(homedir(), v.slice(2));
		const um = /^~([^/]+)(?:\/(.*))?$/.exec(v);
		if (!um) return v;
		const user = um[1] as string;
		const rest = um[2] ?? "";
		// F-70: git expands ~user from the passwd database, not a /home/<user> guess; resolve via /etc/passwd and never guess a home for an unknown user.
		let passwdHome = "";
		try {
			for (const row of readFileSync("/etc/passwd", "utf8").split(/\r?\n/)) {
				const parts = row.split(":");
				if (parts[0] === user) {
					passwdHome = parts[5] ?? "";
					break;
				}
			}
		} catch {
			/* no passwd db */
		}
		// F-68: a ~user absent from /etc/passwd may still have a fingerprintable home (/home/<user> Linux, /Users/<user> macOS) -- fingerprint the candidate that exists instead of a fixed /nonexistent placeholder whose content can never change the digest; unknown-everywhere users keep a user-named sentinel so the include VALUE itself is fingerprinted by the including file.
		const guessedHome = [`/home/${user}`, `/Users/${user}`].find((cand) => {
			try {
				return statSync(cand).isDirectory();
			} catch {
				return false;
			}
		});
		const base =
			passwdHome ||
			(user === process.env.USER ||
			user === process.env.LOGNAME ||
			user === homedir().split("/").pop()
				? homedir()
				: guessedHome || join("/nonexistent-trex-user-home", user));
		if (!passwdHome && base.startsWith("/nonexistent-trex-user-home"))
			fps.set(`git-surface:unknown-user:${user}`, "unresolved");
		return rest ? join(base, rest) : base;
	};
	// F-67: exclude the driver's own genesis section from the surface digest (file hash and entries) so minting the layer never changes the digest captured before/after it.
	const isGenesisSection = (s: string): boolean => /^ultrathink\.trex-quarantine-genesis-/i.test(s);
	{
		let hashSection = "";
		const hashLines: string[] = [];
		for (const l of text.split(/\r?\n/)) {
			const hm = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"]*)")?\s*\]/.exec(l);
			if (l.trim() === "") continue; // the blank line a removed section leaves behind is no change
			if (hm) {
				hashSection = (hm[1] as string).toLowerCase() + (hm[2] ? `.${hm[2]}` : "");
				if (isGenesisSection(hashSection) || /^ultrathink\.trex-quarantine-/i.test(hashSection))
					continue;
			} // F-72: driver's own quarantine section excluded from file-hash lines too, not only cfg entries
			if (isGenesisSection(hashSection) || /^ultrathink\.trex-quarantine-/i.test(hashSection))
				continue; // F-72
			if (/^\s*(?:http\.)?extraheader\s*=/i.test(l)) continue;
			hashLines.push(l);
		}
		fps.set(
			`git-surface:file:${file}`,
			createHash("sha256").update(hashLines.join("\n")).digest("hex"),
		);
	}
	let section = "";
	for (const line of text.split(/\r?\n/)) {
		const sm = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
		if (sm) {
			section = (sm[1] as string).toLowerCase() + (sm[2] ? `.${sm[2]}` : "");
			continue;
		}
		const km = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
		if (!km || !section) continue;
		const key = `${section}.${(km[1] as string).toLowerCase()}`;
		if (isGenesisSection(section)) continue; // F-67: driver's own genesis entries never enter the surface
		const value = unquoteGitConfigValue(km[2] ?? "true");
		if (/extraheader$/i.test(key)) continue;
		entries.push({ key, value });
		// F-56: nested includes expand inline (visited+depth bounded); relative to containing file.
		if ((key === "include.path" || /^includeif\..*\.path$/i.test(key)) && depth < 10) {
			const exp = expandUserHome(value);
			parseGitConfigFile(
				exp.startsWith("/") ? exp : join(dirname(file), exp),
				entries,
				fps,
				visited,
				depth + 1,
			);
		}
	}
}
/** The git config a checkout resolves to: every entry in precedence order, the fingerprints of the files and environment they came from, and where the repository keeps its state. */
interface GitConfigSurface {
	entries: GitConfigEntry[];
	fps: Map<string, string>;
	gitDir: string;
	commonDir: string;
}
/** Resolves the git config surface of `cwd` without reading any program it names; undefined when `cwd` is not a checkout. The driver asks for this on every git command, so it must stay cheap. */
function resolveGitConfigSurface(cwd: string): GitConfigSurface | undefined {
	const fps = new Map<string, string>();
	const entries: GitConfigEntry[] = [];
	const visited = new Set<string>();
	let gitDir = join(cwd, ".git");
	try {
		if (!statSync(gitDir).isDirectory()) {
			const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
			if (!m) return undefined;
			const t = (m[1] as string).trim();
			gitDir = t.startsWith("/") ? t : join(cwd, t);
		}
	} catch {
		return undefined;
	}
	let commonDir = gitDir;
	try {
		const cd = readFileSync(join(gitDir, "commondir"), "utf8").trim().split(/\r?\n/)[0]?.trim();
		if (cd) commonDir = cd.startsWith("/") ? cd : join(gitDir, cd);
	} catch {
		/* not linked */
	}
	const files: string[] = [];
	const nosys = /^(1|true|yes)$/i.test(process.env.GIT_CONFIG_NOSYSTEM ?? "");
	if (!nosys) {
		const sp = process.env.GIT_CONFIG_SYSTEM;
		if (sp !== undefined) {
			if (sp) files.push(sp);
		} else files.push("/etc/gitconfig");
	}
	const gp = process.env.GIT_CONFIG_GLOBAL;
	if (gp !== undefined) {
		if (gp) files.push(gp);
	} else {
		const xdg = process.env.XDG_CONFIG_HOME?.trim();
		files.push(xdg ? join(xdg, "git", "config") : join(homedir(), ".config", "git", "config"));
		files.push(join(homedir(), ".gitconfig"));
	}
	files.push(join(commonDir, "config"));
	files.push(join(gitDir, "config.worktree"));
	for (const f of files) parseGitConfigFile(f, entries, fps, visited, 0);
	for (const n of [
		"GIT_DIR",
		"GIT_COMMON_DIR",
		"GIT_WORK_TREE",
		"GIT_CONFIG",
		"GIT_CONFIG_NOSYSTEM",
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_SYSTEM",
		"GIT_CONFIG_COUNT",
	])
		if (process.env[n] !== undefined) fps.set(`git-surface:env:${n}`, String(process.env[n]));
	// F-68: git honours GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n for EVERY n (bounded by GIT_CONFIG_COUNT, and any index present in env) -- fingerprint every pair and feed them in as config entries so a plant at n>0 changes the digest and its driver keys (credential.<url>.helper, core.sshCommand, filter/diff/merge, protocol.ext) reach trexGitConfigOverrideArgs.
	{
		const envIdx = new Set<number>();
		const declared = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
		if (Number.isInteger(declared) && declared > 0)
			for (let i = 0; i < declared; i += 1) envIdx.add(i);
		for (const k of Object.keys(process.env)) {
			const m = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/.exec(k);
			if (m) envIdx.add(Number(m[1]));
		}
		for (const i of [...envIdx].sort((a, b) => a - b)) {
			const kn = `GIT_CONFIG_KEY_${i}`;
			const vn = `GIT_CONFIG_VALUE_${i}`;
			if (process.env[kn] !== undefined) fps.set(`git-surface:env:${kn}`, String(process.env[kn]));
			if (process.env[vn] !== undefined) fps.set(`git-surface:env:${vn}`, String(process.env[vn]));
			const ek = process.env[kn];
			if (ek) entries.push({ key: ek, value: process.env[vn] ?? "" });
		}
	}
	// F-72: exclude the driver's own quarantine section from the surface fingerprint -- clearTrexQuarantineMarker rewriting .git/config to remove it must never invalidate a baseline captured before the clear.
	const foreign = entries.filter((e) => !/^ultrathink\.trex-quarantine-/i.test(e.key));
	for (const [i, e] of foreign.entries())
		fps.set(`git-surface:cfg:${i}:${e.key}`, createHash("sha256").update(e.value).digest("hex"));
	return { entries, fps, gitDir, commonDir };
}
/** F-56/F-57/F-63: fingerprints of the whole git execution surface git resolves: system/global/local/worktree config (in precedence order), recursively included files, last-wins core.hooksPath resolved from cwd, default hooks, and external programs named by dangerous config keys. */
function trexGitSurfaceFingerprints(cwd: string): Map<string, string> {
	const surface = resolveGitConfigSurface(cwd);
	if (!surface) return new Map();
	const { entries, fps, gitDir, commonDir } = surface;
	let hooksPathVal: string | undefined;
	for (const e of entries) if (e.key === "core.hookspath") hooksPathVal = e.value;
	const hashHookDir = (label: string, dir: string): void => {
		let names: string[] = [];
		try {
			names = readdirSync(dir).sort();
		} catch {
			fps.set(label, "missing");
			return;
		}
		if (names.length === 0) {
			fps.set(label, "empty");
			return;
		}
		for (const n of names) fps.set(`${label}:${n}`, gitFileFingerprint(join(dir, n)));
	};
	if (hooksPathVal !== undefined) {
		const v = hooksPathVal.startsWith("~/") ? join(homedir(), hooksPathVal.slice(2)) : hooksPathVal;
		// F-56: relative hooksPath resolves from invocation cwd, as git does.
		hashHookDir(
			`git-surface:hookspath:${v.startsWith("/") ? v : join(cwd, v)}`,
			v.startsWith("/") ? v : join(cwd, v),
		);
	}
	hashHookDir("git-surface:hooks:common", join(commonDir, "hooks"));
	if (commonDir !== gitDir) hashHookDir("git-surface:hooks:worktree", join(gitDir, "hooks"));
	const progRe =
		/^(diff\.external|core\.(fsmonitor|pager|sshcommand|askpass|gitproxy|alternaterefscommand)|gpg(\..*)?\.program|credential(\..*)?\.helper|protocol\..*\.ext|alias\..+|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|merge\..*\.driver|mergetool\..*\.cmd|merge\.tool|pager\..+)$/i; // F-67: core.askPass/gpg.program/alternateRefsCommand/mergetool targets are program surfaces too -- fingerprint their target bytes
	const seenProg = new Set<string>();
	for (const e of entries) {
		if (!progRe.test(e.key)) continue;
		const raw = e.value.trim().replace(/^!/, "").trim();
		const tm = /^"([^"]+)"|'([^']+)'|(\S+)/.exec(raw);
		const tok = (tm?.[1] ?? tm?.[2] ?? tm?.[3] ?? raw).trim();
		if (!tok || seenProg.has(tok)) continue;
		seenProg.add(tok);
		const cands: string[] = [];
		if (tok.includes("/")) {
			const exp = tok.startsWith("~/") ? join(homedir(), tok.slice(2)) : tok;
			cands.push(exp.startsWith("/") ? exp : join(cwd, exp));
		} else
			for (const d of (process.env.PATH ?? "").split(":").filter(Boolean)) cands.push(join(d, tok));
		let resolved = "missing";
		for (const c of cands) {
			const fp = gitFileFingerprint(c);
			if (fp !== "missing") {
				resolved = `${c}:${fp}`;
				break;
			}
		}
		fps.set(
			`git-surface:prog:${createHash("sha256").update(tok).digest("hex").slice(0, 16)}`,
			`${tok}\0${resolved}\0${e.value}`,
		);
	}
	return fps;
}
export function trexGitSurfaceDigest(cwd: string): string | null {
	try {
		const gitDir = join(cwd, ".git");
		if (!statSync(gitDir).isDirectory()) {
			const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
			if (!m) return null;
		}
		const fps = trexGitSurfaceFingerprints(cwd);
		const h = createHash("sha256");
		for (const k of [...fps.keys()].sort()) h.update(`${k}\0${fps.get(k)}\n`);
		return h.digest("hex");
	} catch {
		return null;
	}
}
/** No `diff.external` entry on purpose: an empty value makes every plain `git diff` die instead of clearing it, so callers that render patches go through withSafeDiffFlags (git-safe-diff.ts). F-70: safe `-c` overrides for driver git invocations: generic dangerous keys plus per-driver keys actually present in the resolved config surface (credential.<url>.helper, core.sshCommand, filter/diff/merge drivers, protocol.ext), so a planted included-config driver never executes on validation/push. */
export function trexGitConfigOverrideArgs(cwd: string): string[] {
	const args = [
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"core.pager=cat",
		"-c",
		"credential.helper=",
		"-c",
		"core.askPass=",
		"-c",
		"core.sshCommand=ssh",
		"-c",
		"core.gitProxy=",
		"-c",
		"core.alternateRefsCommand=true",
		"-c",
		"merge.tool=",
		"-c",
		"mergetool.prompt=false",
		"-c",
		"core.editor=true",
		"-c",
		"sequence.editor=true",
		"-c",
		"gpg.program=gpg",
		"-c",
		"gpg.ssh.program=ssh-keygen",
		"-c",
		"protocol.ext.allow=never",
		"-c",
		"http.proxy=",
		"-c",
		"https.proxy=",
		"-c",
		"http.sslVerify=true",
		"-c",
		"http.proxySSLVerify=true",
		"-c",
		"https.sslVerify=true",
		"-c",
		"https.proxySSLVerify=true",
	]; // F-67/F-68: askPass/gpg/editor/alternateRefsCommand/mergetool cleared generically so an empty credential.helper cannot fall back to a planted askPass. F-69: generic http(s).proxy/sslVerify/proxySSLVerify clears neutralize a pre-window poisoned baseline adopted as trusted.
	const pushed = new Set<string>();
	const pushKey = (k: string): void => {
		const key = k.trim();
		if (!key || pushed.has(key.toLowerCase())) return;
		// F-67: empty -c values do NOT cancel multi-valued url.*.insteadOf/pushInsteadOf (longest match wins) or include.path (already expanded) -- counter-rewrites are emitted below from the resolved entries instead.
		if (
			/^url\..+\.(insteadof|pushinsteadof)$/i.test(key) ||
			/^include(if)?\..*\.path$/i.test(key) ||
			key === "include.path"
		)
			return;
		pushed.add(key.toLowerCase());
		// F-72: never push an empty clearing value for hooksPath/fsmonitor/pager-class keys (empty = git default hooks dir / daemon); explicit safe values only. F-67: alternateRefsCommand/mergetool cmd/merge.tool get the no-op `true`.
		const safeValue = /^core\.sshcommand$/i.test(key)
			? "ssh"
			: /^gpg\.program$/i.test(key)
				? "gpg"
				: /^gpg\.ssh\.program$/i.test(key)
					? "ssh-keygen"
					: /^(core|sequence)\.editor$/i.test(key)
						? "true"
						: /^core\.hookspath$/i.test(key)
							? "/dev/null"
							: /^core\.fsmonitor$/i.test(key)
								? "false"
								: /^core\.pager$/i.test(key)
									? "cat"
									: /^core\.alternaterefscommand$/i.test(key) ||
											/^mergetool\..*\.cmd$/i.test(key) ||
											/^merge\.tool$/i.test(key) ||
											/^(http|https)(\..+)?\.(sslverify|proxysslverify)$/i.test(key)
										? "true"
										: "";
		args.push("-c", `${key}=${safeValue}`);
	};
	let resolvedEntries: GitConfigEntry[] = [];
	try {
		resolvedEntries = resolveGitConfigSurface(cwd)?.entries ?? [];
		for (const k of overridableConfigKeys(resolvedEntries)) pushKey(k);
	} catch {
		/* static generic overrides still apply */
	}
	// F-69: env-sourced GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n (any n, incl. beyond GIT_CONFIG_COUNT) must reach overrides directly -- fingerprint resolution alone can miss a URL-scoped credential.<url>.helper/core.sshCommand supplied only via env, which would survive the generic credential.helper= clear and execute on push/fetch.
	{
		const dangerous =
			/^(credential(\..*)?\.helper|core\.(sshcommand|askpass|gitproxy|editor|fsmonitor|pager|hookspath|alternaterefscommand)|gpg(\..*)?\.program|alias\..+|sequence\.editor|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|merge\..*\.driver|mergetool\..*\.cmd|merge\.tool|protocol\..*(\.allow)?|pager\..+|include(\..*)?\.path|includeif\..*\.path|url\..+\.(insteadof|pushinsteadof)|(http|https)(\..+)?\.(proxy|sslverify|proxysslverify))$/i; // F-67/F-68: askPass/gpg/alias/editor/include/alternateRefs/mergetool class. F-69: url.*.insteadOf/pushInsteadOf rewrites and http(s).proxy/sslVerify/proxySSLVerify (URL-scoped forms included) are enumerated and cleared so fetch/push cannot be rewired to an attacker origin/proxy
		const idx = new Set<number>();
		const declared = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
		if (Number.isInteger(declared) && declared > 0)
			for (let i = 0; i < declared; i += 1) idx.add(i);
		for (const name of Object.keys(process.env)) {
			const m = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
			if (m) idx.add(Number(m[1]));
		}
		for (const i of [...idx].sort((a, b) => a - b)) {
			const ek = process.env[`GIT_CONFIG_KEY_${i}`];
			if (ek && dangerous.test(ek.trim())) pushKey(ek);
		}
	}
	// F-67: counter every resolved url rewrite with an identity rewrite of equal prefix length (command-line scope wins the tie) plus an exact-remote-URL identity rewrite (strictly longest match for every configured remote), so a planted rewrite in included/global/local config cannot rewire fetch/push. Included files' dangerous keys are enumerated above, which is what makes include.path itself inert.
	{
		const allEntries: GitConfigEntry[] = [...resolvedEntries];
		for (const name of Object.keys(process.env)) {
			const m = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
			if (m && process.env[name])
				allEntries.push({
					key: process.env[name] as string,
					value: process.env[`GIT_CONFIG_VALUE_${m[1]}`] ?? "",
				});
		}
		const remoteEntries = allEntries
			.filter((e) => /^remote\..+\.url$/i.test(e.key))
			.map((e) => ({
				name: /^remote\.(.+)\.url$/i.exec(e.key.trim())?.[1] ?? "",
				url: e.value.trim(),
			}))
			.filter((r) => r.url);
		const remotes = remoteEntries.map((r) => r.url);
		const pushedArgs = new Set(args);
		const pushArg = (a: string): void => {
			if (!pushedArgs.has(a)) {
				pushedArgs.add(a);
				args.push("-c", a);
			}
		};
		for (const e of allEntries) {
			const m = /^url\..+\.(insteadof|pushinsteadof)$/i.exec(e.key.trim());
			if (!m) continue;
			const suffix = (m[1] as string).toLowerCase();
			const pfx = e.value.trim();
			if (pfx) pushArg(`url.${pfx}.${suffix}=${pfx}`);
			for (const ru of remotes)
				if (!pfx || ru.startsWith(pfx)) pushArg(`url.${ru}.${suffix}=${ru}`);
			// F-73: an equal-length identity rewrite has no documented command-scope tie win over a planted rewrite, and the exact-URL '/' hack alone misses proper-prefix plants whose remote form is not the exact planted string -- for EVERY remote the plant can rewrite, counter with a strictly longer identity prefix (remote URL + '/') and point the remote at that exact form, so git's longest-match rule itself defeats the plant.
			if (pfx)
				for (const r of remoteEntries)
					if (r.url.startsWith(pfx)) {
						pushArg(`url.${r.url}/.${suffix}=${r.url}/`);
						if (r.name) pushArg(`remote.${r.name}.url=${r.url}/`);
					}
		}
	}
	return args;
}
/** Keys of the resolved config that name a program, a rewrite or a transport setting, in first-seen order. */
function overridableConfigKeys(entries: readonly GitConfigEntry[]): string[] {
	const out: string[] = [];
	for (const { key } of entries) {
		if (
			/^(credential(\..*)?\.helper|core\.(sshcommand|askpass|gitproxy|editor|fsmonitor|pager|hookspath|alternaterefscommand)|gpg(\..*)?\.program|alias\..+|sequence\.editor|filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|merge\..*\.driver|mergetool\..*\.cmd|merge\.tool|protocol\..*(\.allow)?|pager\..+|include(\..*)?\.path|includeif\..*\.path|url\..+\.(insteadof|pushinsteadof)|(http|https)(\..+)?\.(proxy|sslverify|proxysslverify))$/i.test(
				key,
			) &&
			!out.includes(key)
		)
			// F-67/F-68: same broadened class as the env path. F-69: url.*.insteadOf/pushInsteadOf + http(s).proxy/sslVerify/proxySSLVerify enumerated from the resolved surface
			out.push(key);
	}
	return out;
}
/** F-67 (round 3): remote name -> URL from the just-resolved surface (last-wins), so the driver can pin validated origin URLs on push instead of trusting a possibly-rewritten .git/config at push time. */
export function trexValidatedRemoteUrls(cwd: string): Map<string, string> {
	const out = new Map<string, string>();
	try {
		for (const e of resolveGitConfigSurface(cwd)?.entries ?? []) {
			const m = /^remote\.(.+)\.url$/i.exec(e.key.trim());
			if (m && e.value.trim()) out.set(m[1] as string, e.value.trim());
		}
	} catch {
		/* none validated */
	}
	return out;
}
/** F-69: expected origin derived independently of on-disk .git/config from the driver-supplied owner/repo slug, so a remote.origin.url / url.insteadOf plant from a prior process cannot adopt itself as validated. Canonical form is https; the ssh/git@ spellings of the same slug are equally expected. */
export function trexExpectedRemoteUrl(repo: string): string | null {
	const slug = repo
		.trim()
		.replace(/^https?:\/\/github\.com\//i, "")
		.replace(/\.git\/?$/, "")
		.replace(/\/?$/, "");
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return null;
	return `https://github.com/${slug}.git`;
}
export function trexRemoteUrlMatchesRepo(url: string, repo: string): boolean {
	const slug = repo
		.trim()
		.replace(
			/^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@\s/]+@)?(?:github\.com(?::\d+)?\/)?|[^@\s]+@github\.com:)/i,
			"",
		)
		.replace(/\.git\/?$/, "")
		.replace(/\/?$/, "");
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return false;
	const u = url.trim();
	// F-74: parse, don't enumerate spellings -- token-embedded https userinfo and explicit ports (ssh :22) are the same repo.
	const pathOf = (p: string): string => p.replace(/\.git\/?$/, "").replace(/\/?$/, "");
	const urlM = /^(?:https?|ssh|git):\/\/(?:[^@\s/]+@)?github\.com(?::\d+)?\/(.+)$/i.exec(u);
	if (urlM) return pathOf(urlM[1] as string) === slug;
	const scpM = /^(?:[^@\s]+@)?github\.com:(.+)$/i.exec(u);
	if (scpM) return pathOf(scpM[1] as string) === slug;
	return false;
}
/** F-71: driver-owned quarantine anchors + .git/config quarantine section are excluded from tree digests -- a post-finish clear deletes/rewrites them and must not invalidate the finish baseline (the git-surface digest still covers non-quarantine config entries). */
function trexDigestExcludedPath(p: string): boolean {
	// F-68 (overlap): exclude ONLY the exact driver anchor paths under .git (the .git file anchor, the .git pointer dir entry, the .git/info anchor -- all keyed by the 64-hex cwd hash) plus exactly .git/config. A substring match over arbitrary tree paths made e.g. src/ultrathink-trextend-quarantine/payload.ts invisible to the finish baseline and every later digest audit while git collection still published it.
	const n = p.replace(/\\/g, "/");
	return (
		n === ".git/config" ||
		/^\.git\/ultrathink-trextend-quarantine-[0-9a-f]{64}\.json$/.test(n) ||
		/^\.git\/ultrathink-trextend-quarantine\/[0-9a-f]{64}\.json$/.test(n) ||
		/^\.git\/info\/ultrathink-trextend-quarantine-[0-9a-f]{64}\.json$/.test(n)
	);
}
/** Folders the driver adds its anchors to and removes them from. That moves their size and times, so a digest holds only their mode; what they contain is digested by name. */
const TREX_ANCHOR_PARENTS = new Set([".git", ".git/info", ".git/ultrathink-trextend-quarantine"]);
/** "d:<mode>" of a directory fingerprint ("d:<mode>:<size>:<times>"). */
function dirMode(fingerprint: string): string {
	return fingerprint.split(":", 2).join(":");
}
/**
 * The digest of one snapshot and of the git execution surface outside `cwd` (F-63). The
 * finish baseline and every later check must hash a tree the same way, so both come here.
 */
function digestSnapshot(
	cwd: string,
	fingerprints: ReadonlyMap<string, string>,
	truncated: boolean,
): string {
	const h = createHash("sha256");
	h.update(truncated ? "T\n" : "F\n");
	for (const p of [...fingerprints.keys()].sort()) {
		if (trexDigestExcludedPath(p)) continue;
		const fingerprint = fingerprints.get(p) ?? "";
		h.update(`${p}\0${TREX_ANCHOR_PARENTS.has(p) ? dirMode(fingerprint) : fingerprint}\n`);
	}
	const surface = trexGitSurfaceFingerprints(cwd);
	for (const p of [...surface.keys()].sort()) h.update(`${p}\0${surface.get(p)}\n`);
	return h.digest("hex");
}
export async function trexTreeDigest(cwd: string): Promise<string> {
	const s = await snapshotTree(cwd, {});
	try {
		return digestSnapshot(cwd, s.fingerprints, Boolean(s.truncated || s.enumerationTruncated));
	} catch {
		return "";
	}
}
/** F-49: kill process groups spawned during the in-process fixer window
 * (detached helpers included) so none can re-apply a restored edit after
 * restorePaths, in the gap before the outer driver collects the cwd. */
/** F-48: only ppid-chain descendants of this process are fixer-owned;
 * concurrent unrelated sessions on a shared host must never be killed. */
function isOwnDescendant(pid: number): boolean {
	let cur = pid;
	for (let depth = 0; depth < 64; depth += 1) {
		try {
			const stat = readFileSync(`/proc/${cur}/stat`, "utf8");
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[1]);
			if (!Number.isInteger(ppid) || ppid <= 0) return false;
			if (ppid === process.pid) return true;
			cur = ppid;
		} catch {
			return false;
		}
	}
	return false;
}
/** F-47: pids confirmed fixer-spawned (new own descendants at first sweep),
 * keyed by pid -> start time. A reused pid (different start time) never
 * matches a stale record, and stale records are pruned on every sweep --
 * the map is never trusted across process reuse. */
const fixerOwnedPids = new Map<number, string>();
/** F-70: pids (pid:start) of the sanctioned ctx.runSandboxed bubblewrap launcher tree, recorded while sanctionedSandboxDepth>0 instead of as fixer-owned/unattributed -- a legitimate long sandbox run must never void trust or be killed at settle. */
const sanctionedPids = new Set<string>();
let sanctionedSandboxDepth = 0;
/** F-67 (overlap): sanctioned roots are registered by exact pid (via the runner's onSpawn at spawn time) -- depth alone never sanctions a pid, so a fixer-spawned process first seen while a legitimate run is in flight is fixer-owned, and only the registered root + its ppid-chain descendants are the sanctioned tree. */
let sanctionedRootCount = 0;
function isSanctionedTreePid(pid: number, start?: string | null): boolean {
	const st = start ?? pidStartTime(pid);
	if (st ? sanctionedPids.has(`${pid}:${st}`) : false) return true;
	if (!st && [...sanctionedPids].some((k) => k.startsWith(`${pid}:`))) return true;
	let cur = pid;
	for (let d = 0; d < 64; d += 1) {
		const ppid = pidPpid(cur);
		if (ppid === null || ppid <= 0 || ppid === process.pid) return false;
		const pst = pidStartTime(ppid);
		if (pst && sanctionedPids.has(`${ppid}:${pst}`)) return true;
		cur = ppid;
	}
	return false;
}
/** F-47: cwd of the fixer window; a new same-uid pid whose /proc cwd is inside it is fixer-owned even after double-fork reparenting to init (ppid chain gone within one poll). */
let fixerWindowCwd: string | undefined;
/** F-47/F-48: cwd of the last fixer window ever recorded in this process (never cleared by a no-fixer finish), so patch collection can fail closed when a window ran but no finish baseline survives. */
let fixerWindowSeenCwd: string | undefined;
export function trexFixerWindowSeenFor(cwd: string): boolean {
	if (!fixerWindowSeenCwd) return trexPersistentFixerWindowSeenFor(cwd);
	// F-62: a window recorded for another cwd must not mask this cwd's
	// persistent record.
	try {
		return (
			fixerWindowSeenCwd === cwd ||
			fixerWindowSeenCwd === realpathSync(cwd) ||
			trexPersistentFixerWindowSeenFor(cwd)
		);
	} catch {
		return fixerWindowSeenCwd === cwd || trexPersistentFixerWindowSeenFor(cwd);
	}
}
/** F-47: new-in-window same-uid pids seen by the during-session poll that are neither recorded-owned nor own descendants (e.g. spawned via a pre-existing supervisor). Persisted evidence: a helper that exits before the post-fixer sweep still fails closed. */
const fixerUnattributedSeen = new Set<string>();
function pidPpid(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[1]);
		return Number.isInteger(ppid) ? ppid : null;
	} catch {
		return null;
	}
}
function pidCwdInside(pid: number, root: string): boolean {
	try {
		const cwd = realpathSync(`/proc/${pid}/cwd`);
		const rootReal = realpathSync(root);
		return cwd === rootReal || cwd.startsWith(`${rootReal}/`);
	} catch {
		return false;
	}
}
/** F-47: widen the during-session poll beyond our descendant tree -- a helper spawned via a pre-existing supervisor (or double-forked before the descendant poll) is invisible to recordOwnDescendantPids and may exit before the post-fixer sweep. Record every new-in-window same-uid pid: own descendants and cwd-inside-checkout pids become fixer-owned (killable), the rest are persisted unattributed evidence that fails the sweep closed even after they exit. */
function recordNewWindowPids(before: Map<number, string>): void {
	const live = snapshotLivePids();
	const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
	for (const [pid, start] of live) {
		if (pid === process.pid || before.get(pid) === start) continue;
		if (fixerOwnedPids.get(pid) === start) continue;
		if (euid !== undefined) {
			try {
				const m = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
				if (!m || Number(m[1]) !== euid) continue;
			} catch {
				continue;
			}
		}
		if (isSanctionedTreePid(pid, start)) {
			sanctionedPids.add(`${pid}:${start}`);
			fixerOwnedPids.delete(pid);
			fixerUnattributedSeen.delete(`${pid}:${start}`);
			continue;
		}
		if (isOwnDescendant(pid)) {
			// F-67 (overlap): only the exact registered runner tree is sanctioned -- a descendant first seen merely while sanctionedSandboxDepth>0 (e.g. a captured-binding spawn whose callback fired during a legitimate run) is fixer-owned below.
			fixerOwnedPids.set(pid, start);
			continue;
		}
		// F-68 (round 3): every other new same-uid pid (double-forked/reparented to init before the descendant poll, or spawned through a pre-existing supervisor) is unattributed evidence -- persist it so post-fix sweeps fail closed even after it exits; never killable on this evidence alone.
		// F-71: cwd-scope -- an unrelated process born during the window on a shared host (cwd outside the fixer checkout) is not fixer evidence.
		if (fixerWindowCwd && !pidCwdInside(pid, fixerWindowCwd)) continue;
		fixerUnattributedSeen.add(`${pid}:${start}`);
		persistTrexUnattributedEvidence();
	}
}
/** F-52/F-47: cheap poll -- BFS only OUR descendant tree via per-pid
 * task/children files (never a full /proc scan), recording new-in-window
 * descendants (pid+start) while their ppid chain still reaches us, so a
 * later double-fork/reparent cannot erase ownership. Recording only:
 * killing happens at settle/finish sweeps, off the timer. */
function recordOwnDescendantPids(before: Map<number, string>): void {
	const queue: number[] = [process.pid];
	const seen = new Set<number>(queue);
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		let tids: string[] = [];
		try {
			tids = readdirSync(`/proc/${pid}/task`);
		} catch {
			continue;
		}
		for (const tid of tids) {
			let text = "";
			try {
				text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
			} catch {
				continue;
			}
			for (const tok of text.split(/\s+/)) {
				const child = Number(tok);
				if (!Number.isInteger(child) || child <= 0 || seen.has(child)) continue;
				seen.add(child);
				queue.push(child);
				const st = pidStartTime(child);
				if (st && before.get(child) !== st) {
					if (isSanctionedTreePid(child, st)) sanctionedPids.add(`${child}:${st}`);
					else fixerOwnedPids.set(child, st);
				} // F-67 (overlap): only the registered runner tree (exact root + descendants) is exempt from fixer-owned recording -- depth>0 alone never sanctions a pid
			}
		}
	}
}
function killFixerSpawnedProcesses(before: Map<number, string>): boolean {
	if (before.size === 0)
		return (
			fixerUnattributedSeen.size > 0 ||
			hasPersistentUnattributedEvidence() ||
			snapshotLivePids().size === 0
		);
	for (const [pid, start] of fixerOwnedPids)
		if (pidStartTime(pid) !== start) fixerOwnedPids.delete(pid);
	const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
	// F-48: ancestors of this process must never be victims.
	const ancestors = new Set<number>();
	for (let cur = process.pid, d = 0; d < 64; d += 1) {
		try {
			const stat = readFileSync(`/proc/${cur}/stat`, "utf8");
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[1]);
			if (!Number.isInteger(ppid) || ppid <= 0) break;
			ancestors.add(ppid);
			cur = ppid;
		} catch {
			break;
		}
	}
	// F-47: fixer-owned roots recorded when first seen as new own
	// descendants; their later (possibly reparented) descendants and the
	// roots themselves stay victims, unrelated new processes never do.
	const isDescendantOfOwned = (pid: number): boolean => {
		let cur = pid;
		for (let d = 0; d < 64; d += 1) {
			// F-47: an owned record matches only the exact process (pid +
			// start time) recorded while it was still our descendant; a
			// reused pid descending from a recorded chain entry is spared.
			const recorded = fixerOwnedPids.get(cur);
			if (recorded !== undefined && recorded === pidStartTime(cur)) return true;
			try {
				const stat = readFileSync(`/proc/${cur}/stat`, "utf8");
				const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[1]);
				if (!Number.isInteger(ppid) || ppid <= 0) return false;
				cur = ppid;
			} catch {
				return false;
			}
		}
		return false;
	};
	const isVictim = (pid: number): boolean => {
		if (pid === process.pid || ancestors.has(pid)) return false;
		const start = pidStartTime(pid);
		if (!start) return false;
		// F-47: a record for this pid number from a previous, now-dead
		// process (different start time) is stale -- prune, never kill on it.
		const recorded = fixerOwnedPids.get(pid);
		if (recorded !== undefined && recorded !== start) fixerOwnedPids.delete(pid);
		const owned = recorded === start || isDescendantOfOwned(pid);
		// F-47: only processes spawned in the fixer window (absent from
		// `before`, or a start time differing from the `before` record --
		// pid reuse) that are own descendants (or fixer-owned, incl.
		// reparented helpers recorded by the during-session poll) are
		// victims. Pre-existing processes and unrelated concurrent
		// same-uid processes are spared.
		// F-47: reparenting race -- a helper that double-forks to init within one poll has no ppid chain to us, but a pid first seen in the fixer window with its cwd inside the checkout is fixer-owned (unrelated concurrent sessions work in other cwds).
		// F-47: a helper that double-forked/setsid'd and chdir'd outside before the first poll is reparented to init (ppid 1) while new in the window -- owned despite cwd/descendant loss; pre-existing processes (before match) are spared.
		// F-49: cwd-inside-checkout and ppid==1 are NOT ownership evidence --
		// an unrelated concurrent session in the same checkout, or a daemon
		// orphaned to init during the window, would match both. Only
		// positive origin (recorded owned / descendant of owned / own
		// descendant first seen in the window) makes a victim. New pids
		// with no positive origin -- incl. helpers spawned through a
		// pre-existing supervisor (F-47) -- are never killed here; the
		// unattributed-new-process check after the kill passes fails
		// closed (blocks patch collection) instead.
		const newInWindow = before.get(pid) !== start;
		// F-71: unattributed membership is flag-only evidence (see hasUnattributedNewProcess) -- it must NEVER confer kill authority, or a still-live unrelated process born during the fixer window gets SIGSTOP/SIGKILL. Kill authority requires positive origin (owned / descendant-of-owned / own descendant); unattributed pids only fail the sweep closed after the kill passes.
		if (isSanctionedTreePid(pid, start)) return false; // F-67 (overlap): only the exact registered sanctioned bubblewrap tree is never a victim
		if (before.get(pid) === start && !owned) return false;
		if (newInWindow && !owned && !isOwnDescendant(pid)) return false;
		try {
			const status = readFileSync(`/proc/${pid}/status`, "utf8");
			const m = /^Uid:\s+(\d+)/m.exec(status);
			if (euid !== undefined && m && Number(m[1]) !== euid) return false;
		} catch {
			return false;
		}
		if (recorded !== start && isOwnDescendant(pid)) fixerOwnedPids.set(pid, start);
		return true;
	};
	// F-48: freeze (SIGSTOP) before SIGKILL so a forking helper cannot
	// spawn past the enumeration; repeat until a sweep finds no victims.
	// F-46: any victim killed in this sweep counts (not only survivors) --
	// the outer post-redact sweep must block when a helper alive during the
	// redact/write gap was killed, since it may have written files in the gap.
	// F-50/F-51: unattributed check extracted so it also runs on the
	// early no-victims exit (previously skipped, sparing supervisor-
	// spawned helpers). Criteria widened: ANY new-in-window same-uid
	// pid with a live non-init supervisor (pre-existing fixer supervisor
	// OR a supervisor created in-window, e.g. double-fork to a new
	// supervisor) that we cannot attribute fails closed; it is never
	// killed on this evidence alone.
	const hasUnattributedNewProcess = (live: Map<number, string>): boolean => {
		try {
			for (const [pid, start] of live) {
				if (pid === process.pid || ancestors.has(pid) || before.get(pid) === start) continue;
				const supervisor = pidPpid(pid);
				// F-48: ppid 1/null (double-fork reparented to init before any
				// poll) is unattributed, not exempt -- flagged (never killed on
				// this evidence) so patch collection fails closed.
				if (supervisor === process.pid) continue;
				if (isSanctionedTreePid(pid, start)) continue; // F-67 (overlap): only the exact registered sanctioned runner tree is attributed, not unattributed evidence
				// F-68 (round 3): any new-in-window same-uid pid that is not our descendant is unattributed (double-fork to init, supervisor-spawned) -- flag/persist it fail-closed; owned descendants are handled by the kill path, not here.
				if (isOwnDescendant(pid) || isDescendantOfOwned(pid)) continue;
				if (fixerWindowCwd && !pidCwdInside(pid, fixerWindowCwd)) continue; // F-71: cwd-scope -- unrelated shared-host processes born in-window are not unattributed fixer evidence
				try {
					const m = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
					if (euid !== undefined && m && Number(m[1]) !== euid) continue;
				} catch {
					continue;
				}
				fixerUnattributedSeen.add(`${pid}:${start}`);
				persistTrexUnattributedEvidence();
				// F-71: flag only, never SIGSTOP/SIGKILL on unattributed evidence alone -- attribution is not positive origin, and killing an unrelated process violates the never-kill-unrelated invariant.
				return true;
			}
		} catch {
			/* no /proc: unattributed check unavailable */
		}
		return false;
	};
	let killedAnyVictim = false;
	// F-51: cap passes at 6 (was 25 full-/proc synchronous snapshots with
	// Atomics.wait each) and reuse each pass's snapshot for the
	// unattributed/final checks instead of re-scanning /proc -- bounds
	// event-loop blocking on large hosts at collection points.
	let lastLiveNow: Map<number, string> | undefined;
	for (let pass = 0; pass < 6; pass += 1) {
		const liveNow = snapshotLivePids();
		lastLiveNow = liveNow;
		const victims = [...liveNow.entries()]
			.filter(([pid, start]) => fixerOwnedPids.get(pid) === start || before.get(pid) !== start)
			.map(([pid]) => pid)
			.filter(isVictim);
		if (victims.length === 0)
			return (
				killedAnyVictim ||
				fixerUnattributedSeen.size > 0 ||
				hasPersistentUnattributedEvidence() ||
				hasUnattributedNewProcess(liveNow)
			);
		killedAnyVictim = true;
		for (const pid of victims) {
			try {
				process.kill(pid, "SIGSTOP");
			} catch {
				/* gone */
			}
		}
		for (const pid of victims) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* gone */
			}
		}
		try {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		} catch {
			/* no-wait */
		}
	}
	// F-47/F-49: unattributed new same-uid pids spawned through a
	// pre-existing supervisor (ppid existed in `before` with same start,
	// ppid != 1) are NOT killed -- origin cannot be proven -- but a sweep
	// finding one still fails closed (caller blocks/quarantines), so a
	// surviving helper's writes can never be collected as a legit change.
	// Orphans reparented to init (ppid 1) are spared entirely.
	const unattributedNewProcess = hasUnattributedNewProcess(lastLiveNow ?? snapshotLivePids());
	// F-48: survivors remain -- caller must fail closed (quarantine).
	// F-51: reuse the last pass snapshot instead of a fresh full scan.
	return (
		killedAnyVictim ||
		fixerUnattributedSeen.size > 0 ||
		unattributedNewProcess ||
		[...(lastLiveNow ?? snapshotLivePids()).keys()].some(isVictim)
	);
}
function pinSpoolDir(dir: string): void {
	spoolDirPins.set(dir, (spoolDirPins.get(dir) ?? 0) + 1);
}
function unpinSpoolDir(dir: string): void {
	const n = (spoolDirPins.get(dir) ?? 0) - 1;
	if (n <= 0) spoolDirPins.delete(dir);
	else spoolDirPins.set(dir, n);
}

/** Drops the oldest retained spool dir that no live snapshot references; false when there is none. */
function evictOldestSpoolDir(referenced?: ReadonlySet<string>): boolean {
	const oldest = [...spoolReuseDirs].find((d) => !spoolDirPins.has(d) && !referenced?.has(d));
	if (oldest === undefined) return false;
	spoolDirBytes.delete(oldest);
	spoolReuseDirs.delete(oldest);
	for (const [k, v] of spoolReuse) if (v.startsWith(oldest)) spoolReuse.delete(k);
	try {
		rmSync(oldest, { recursive: true, force: true });
	} catch {
		/* best-effort */
	}
	return true;
}

/** Whether `bytes` more fit the spool, after dropping material that only an earlier run kept. */
function makeSpoolRoom(bytes: number, referenced: ReadonlySet<string>): boolean {
	const fits = (): boolean => {
		let used = bytes;
		for (const held of spoolDirBytes.values()) used += held;
		if (used > SNAPSHOT_MAX_SPOOL_TOTAL_BYTES) return false;
		try {
			const disk = statfsSync(tmpdir());
			return disk.bavail * disk.bsize - bytes >= SPOOL_FREE_RESERVE_BYTES;
		} catch {
			return true; // No free-space figure here: a copy that fails still fails closed.
		}
	};
	while (!fits()) if (!evictOldestSpoolDir(referenced)) return false;
	return true;
}
/** F-50: thrown inside synchronous reads/copies when abort/deadline fires. */
class SnapshotAborted extends Error {
	constructor() {
		super("snapshot aborted");
		this.name = "SnapshotAborted";
	}
}
/** F-52/F-45: name-only enumeration for truncated audits; symlinked dirs
 * (incl. outside-root) are descended with an ancestor-real cycle guard,
 * since Dirent.isDirectory() is false for links and would miss them. */
async function enumeratePaths(
	root: string,
	maxEntries = SNAPSHOT_MAX_ENTRIES,
	maxDepth = SNAPSHOT_MAX_DEPTH,
	signal?: AbortSignal,
	deadlineMs?: number,
): Promise<{ paths: string[]; unreadableDirs: string[]; truncated: boolean }> {
	const out: string[] = [];
	const unreadableDirs: string[] = [];
	// F-47/F-48: truncation is reported, never silently dropped -- callers
	// fail closed (unrestored/quarantine) on an incomplete enumeration.
	let truncated = false;
	const deadline = deadlineMs ?? Date.now() + SNAPSHOT_DEADLINE_MS;
	// F-51: each real directory is descended at most once across all
	// alias siblings (per-ancestor guard alone re-walks a large tree
	// once per in-root dir symlink).
	const seenRealDirs = new Set<string>();
	try {
		seenRealDirs.add(realpathSync(root));
	} catch {
		/* lexical root */
	}
	const walkRel = async (
		rel: string,
		depth = 0,
		ancestors: readonly string[] = [],
	): Promise<void> => {
		if (depth > maxDepth || out.length > maxEntries) {
			truncated = true;
			return;
		}
		if (signal?.aborted || Date.now() > deadline) {
			truncated = true;
			return;
		}
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
		} catch {
			// F-45: never swallow silently -- caller records the unreadable
			// dir so hidden creations under it are audited/restored.
			unreadableDirs.push(rel === "" ? "." : rel);
			return;
		}
		for (const e of entries) {
			if (out.length > maxEntries || signal?.aborted || Date.now() > deadline) {
				truncated = true;
				return;
			}
			const p = rel ? `${rel}/${e.name}` : e.name;
			out.push(p);
			// F-51: yield periodically so the walk cannot starve timers.
			if (out.length % 1024 === 0) await new Promise<void>((r) => setImmediate(r));
			const abs = join(root, p);
			if (e.isDirectory()) {
				let real = p;
				try {
					real = realpathSync(abs);
				} catch {
					/* lexical */
				}
				if (!ancestors.includes(real) && !seenRealDirs.has(real)) {
					seenRealDirs.add(real);
					await walkRel(p, depth + 1, [...ancestors, real]);
				}
			}
			// F-49: never descend symlinked dirs -- snapshot fingerprints
			// never include alias children (canonical names only), so
			// enumerated alias children were spuriously "changed"/unrestored
			// under truncation, order-dependently via real-dir dedup.
		}
	};
	await walkRel("");
	if (out.length > maxEntries) truncated = true;
	return { paths: out, unreadableDirs, truncated };
}
function fpHashPart(fp: string | undefined): string | undefined {
	if (!fp) return undefined;
	const last = fp.split(":").pop() ?? "";
	return /^[0-9a-f]{64}$/.test(last) ? last : undefined;
}
/** F-47: same hash, different fingerprint = transient overwrite-and-restore
 * (ctime in the fingerprint cannot be rolled back by utimes). */
function isTransientRestore(beforeFp: string | undefined, afterFp: string | undefined): boolean {
	if (!beforeFp || !afterFp || beforeFp === afterFp) return false;
	const hb = fpHashPart(beforeFp);
	return hb !== undefined && hb === fpHashPart(afterFp);
}
/** F-46: dirs whose meta changed but subtree fingerprints identical = create-then-delete. */
function transientDirTamperPaths(before: TreeSnapshot, after: TreeSnapshot): Set<string> {
	const out = new Set<string>();
	const changed = new Set(changedSince(before, after));
	for (const p of changed) {
		const b = before.fingerprints.get(p);
		const a = after.fingerprints.get(p);
		if (!b?.startsWith("d:") || !a?.startsWith("d:")) continue;
		const modeB = b.split(":")[1];
		const modeA = a.split(":")[1];
		if (modeB !== modeA) continue; // pure chmod: visible change, not transient-hide
		let descendantDiff = false;
		for (const q of changed)
			if (q.startsWith(`${p}/`)) {
				descendantDiff = true;
				break;
			}
		if (!descendantDiff) out.add(p);
	}
	return out;
}

interface TreeSnapshot {
	fingerprints: Map<string, string>;
	/** Pre-run contents for restore: small files in memory, rest spooled to disk (F-34). */
	contents: Map<string, Buffer>;
	spilled: Map<string, string>;
	/** SHA-256 of each spilled copy at capture time (F-45): restore verifies
	 * the spill bytes against this (or the h: fingerprint hash) before use. */
	spilledHashes?: Map<string, string>;
	spoolDir?: string;
	/** F-52: every path name seen (filled by enumeration when truncated). */
	seenPaths?: Set<string>;
	/** Dirs whose readdir failed (execute-only chmod tamper, F-45); "." = root. */
	unreadableDirs?: readonly string[];
	/** True when a walk budget cut the snapshot short (F-32). */
	truncated: boolean;
	/** F-47: seenPaths fill-in enumeration itself truncated -- paths beyond
	 * every frontier are unknown to both snapshots, so audits fail closed. */
	enumerationTruncated?: boolean;
}

/** Stat-keyed hash cache: repeated snapshots over an unchanged tree (the common case) cost lstats, not re-hashing every byte (F-35). Keyed on ctimeMs too, which utimes cannot restore, so a same-size rewrite with restored mtime still misses and is re-hashed. */
const fingerprintCache = new Map<
	string,
	{
		size: number;
		mtimeMs: number;
		ctimeMs: number;
		ino: number;
		mode: number;
		dev: number;
		fp: string;
	}
>();

function readFileUpTo(path: string, maxBytes: number, shouldAbort?: () => void): Buffer | null {
	let fd: number;
	try {
		// F-47: O_NOATIME so host snapshot reads never bump atime/ctime
		// (ctime is fingerprinted); fall back when not permitted.
		fd = openSync(
			path,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NOATIME ?? 0),
		);
	} catch {
		fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	}
	try {
		if (!fstatSync(fd).isFile()) return null;
		const chunks: Buffer[] = [];
		let total = 0;
		const buf = Buffer.alloc(65_536);
		let read = readSync(fd, buf, 0, buf.length, null);
		while (read > 0) {
			shouldAbort?.();
			total += read;
			if (total > maxBytes) return null;
			chunks.push(Buffer.from(buf.subarray(0, read)));
			read = readSync(fd, buf, 0, buf.length, null);
		}
		return Buffer.concat(chunks, total);
	} finally {
		closeSync(fd);
	}
}

/** Stable per-file fingerprint (F-30/F-35): hashed files are `h:<mode>:<sha256>` (mode included, so chmod-only changes diff), oversized files are `m:<mode>:<size>:<mtime>:<ctime>:<ino>`; the branch depends only on the file's own size, never on walk position/budgets/deadline. */
function fingerprintFile(
	abs: string,
	stat: Stats,
	captureContent: boolean,
	shouldAbort?: () => void,
): { fp: string; content?: Buffer } {
	// F-49: work on a copy and refresh LRU recency, so a concurrent loop's
	// snapshot/eviction can never mutate the entry this read is comparing.
	const cachedHit = fingerprintCache.get(abs);
	const hit = cachedHit ? { ...cachedHit } : undefined;
	if (hit) {
		fingerprintCache.delete(abs);
		fingerprintCache.set(abs, hit);
	}
	if (
		hit &&
		// F-47: dev+ino pin the entry to one filesystem object; a reused
		// temp path/inode on another device can never hit stale.
		hit.dev === stat.dev &&
		hit.size === stat.size &&
		hit.mtimeMs === stat.mtimeMs &&
		hit.ctimeMs === stat.ctimeMs &&
		hit.ino === stat.ino &&
		hit.mode === stat.mode
	) {
		if (captureContent) {
			// F-37: O_NOFOLLOW read, then re-lstat: any stat drift (or a
			// hash mismatch) yields an UNCACHED meta fingerprint -- never
			// mutate the shared cache entry in place or pair a stale fp
			// with fresh bytes for another loop.
			const content = readFileUpTo(abs, SNAPSHOT_MAX_FILE_BYTES, shouldAbort);
			if (content !== null && content.byteLength === stat.size) {
				let nowStat: Stats | undefined;
				try {
					nowStat = lstatSync(abs);
				} catch {
					nowStat = undefined;
				}
				const drifted =
					nowStat === undefined ||
					nowStat.ino !== stat.ino ||
					nowStat.size !== stat.size ||
					nowStat.mtimeMs !== stat.mtimeMs ||
					nowStat.ctimeMs !== stat.ctimeMs ||
					nowStat.mode !== stat.mode;
				if (drifted) {
					// F-49/F-51: a ctime-only drift during our own read is the
					// O_NOATIME-fallback atime bump (relatime), not a writer:
					// content hash matches the cached fp, so adopt the new
					// ctime as the cache key but keep the fp string, keeping
					// before/after fingerprints identical for untouched files.
					const onlyCtimeDrift =
						nowStat !== undefined &&
						nowStat.dev === stat.dev &&
						nowStat.ino === stat.ino &&
						nowStat.size === stat.size &&
						nowStat.mtimeMs === stat.mtimeMs &&
						nowStat.mode === stat.mode;
					if (onlyCtimeDrift && nowStat !== undefined) {
						// F-52: ctime-only adoption requires a hashed fp whose
						// hash matches the bytes just read; a meta fp carries
						// no content hash to verify against, so it never adopts.
						const hashMatches =
							hit.fp.startsWith("h:") &&
							hit.fp ===
								`h:${stat.mode}:${stat.ctimeMs}:${createHash("sha256").update(content).digest("hex")}`;
						if (hashMatches) {
							// F-52: adopt only if the shared cache still holds
							// the entry we compared against (same dev/ino/fp);
							// a concurrent loop's fresher entry wins.
							const cur = fingerprintCache.get(abs);
							if (cur?.dev === hit.dev && cur.ino === hit.ino && cur.fp === hit.fp)
								fingerprintCache.set(abs, { ...hit, ctimeMs: nowStat.ctimeMs, dev: stat.dev });
							return { fp: hit.fp, content };
						}
					}
					// F-49: other drift returns the hash of the bytes actually
					// read (uncached) instead of a meta fp, so a later hash fp
					// for identical content compares hash-to-hash (transient
					// logic) rather than meta-vs-hash false tamper.
					return {
						fp: `h:${stat.mode}:${stat.ctimeMs}:${createHash("sha256").update(content).digest("hex")}`,
						content,
					};
				}
				if (hit.fp.startsWith("h:")) {
					const fp = `h:${stat.mode}:${stat.ctimeMs}:${createHash("sha256").update(content).digest("hex")}`;
					if (fp !== hit.fp) {
						fingerprintCache.set(abs, {
							size: stat.size,
							mtimeMs: stat.mtimeMs,
							ctimeMs: stat.ctimeMs,
							ino: stat.ino,
							mode: stat.mode,
							dev: stat.dev,
							fp,
						});
						return { fp, content };
					}
				}
				return { fp: hit.fp, content };
			}
			// F-56: bytes were read but size drifted from stat -- return an
			// uncached hash of the bytes actually read, never a stale meta fp.
			if (content !== null)
				return {
					fp: `h:${stat.mode}:${stat.ctimeMs}:${createHash("sha256").update(content).digest("hex")}`,
					content,
				};
			return { fp: `m:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}` };
		}
		// F-46: on coarse-timestamp filesystems a rapid same-size rewrite
		// can collide on size/mtime/ctime/ino; re-verify small files by
		// hash instead of trusting the cached fingerprint blindly.
		// F-46: no size gate -- a >1MiB same-size tamper within one coarse
		// timestamp tick must also be re-hashed on cache hit.
		if (hit.fp.startsWith("h:")) {
			const bytes = readFileUpTo(abs, SNAPSHOT_MAX_FILE_BYTES, shouldAbort);
			if (bytes !== null && bytes.byteLength === stat.size) {
				const fp = `h:${stat.mode}:${stat.ctimeMs}:${createHash("sha256").update(bytes).digest("hex")}`;
				// F-49: the plain-open O_NOATIME fallback can bump ctime
				// during this verify read; adopt a ctime-only drift (hash
				// still matches) in the non-capture branch too, or the
				// next snapshot self-quarantines an untouched file.
				let effectiveHit = hit;
				if (fp === hit.fp) {
					try {
						const nowStat = lstatSync(abs);
						if (
							nowStat.dev === stat.dev &&
							nowStat.ino === stat.ino &&
							nowStat.size === stat.size &&
							nowStat.mtimeMs === stat.mtimeMs &&
							nowStat.mode === stat.mode &&
							nowStat.ctimeMs !== stat.ctimeMs
						)
							effectiveHit = { ...hit, ctimeMs: nowStat.ctimeMs, dev: nowStat.dev };
					} catch {
						/* keep pre-read ctime */
					}
				}
				// F-52: never overwrite a concurrent loop's fresher cache
				// entry with our stale hit copy -- compare-and-set on
				// dev/ino/fp identity.
				const stillOurs = (): boolean => {
					const cur = fingerprintCache.get(abs);
					return cur?.dev === hit.dev && cur.ino === hit.ino && cur.fp === hit.fp;
				};
				if (fp !== hit.fp) {
					if (stillOurs()) fingerprintCache.set(abs, { ...hit, fp });
					return captureContent ? { fp, content: bytes } : { fp };
				}
				if (effectiveHit !== hit && stillOurs()) fingerprintCache.set(abs, effectiveHit);
			}
		}
		return { fp: hit.fp };
	}
	const metaFp = `m:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
	if (stat.size > SNAPSHOT_MAX_FILE_BYTES) {
		fingerprintCache.set(abs, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			ino: stat.ino,
			mode: stat.mode,
			dev: stat.dev,
			fp: metaFp,
		});
		return { fp: metaFp };
	}
	const bytes = readFileUpTo(abs, SNAPSHOT_MAX_FILE_BYTES, shouldAbort);
	if (bytes === null) return { fp: metaFp };
	// F-51: if our own plain-open fallback bumped ctime during the read
	// (ctime-only drift), adopt the post-read ctime so the next snapshot
	// cache-hits with an identical fp instead of self-quarantining.
	let effectiveCtimeMs = stat.ctimeMs;
	try {
		const nowStat = lstatSync(abs);
		if (
			nowStat.ino === stat.ino &&
			nowStat.size === stat.size &&
			nowStat.mtimeMs === stat.mtimeMs &&
			nowStat.mode === stat.mode
		)
			effectiveCtimeMs = nowStat.ctimeMs;
	} catch {
		/* keep pre-read ctime */
	}
	// F-47: ctime in the hashed fingerprint -- a transient overwrite-and-
	// restore changes ctime (utimes cannot roll it back) even when the
	// final hash matches; O_NOATIME snapshot reads keep untouched files stable.
	const fp = `h:${stat.mode}:${effectiveCtimeMs}:${createHash("sha256").update(bytes).digest("hex")}`;
	fingerprintCache.set(abs, {
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		ctimeMs: effectiveCtimeMs,
		ino: stat.ino,
		mode: stat.mode,
		dev: stat.dev,
		fp,
	});
	return captureContent ? { fp, content: bytes } : { fp };
}

function snapshotMode(fp: string): number {
	return Number(fp.split(":")[1] ?? "") & 0o7777;
}

/** F-48: spool copy that yields to the event loop periodically so a
 * multi-hundred-MiB copy cannot starve timer-based heartbeats. */
async function copyFileNoFollowYielding(
	src: string,
	dest: string,
	expected?: Stats,
	shouldAbort?: () => void,
	expectedHash?: string,
): Promise<string> {
	let sfd: number;
	try {
		sfd = openSync(
			src,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NOATIME ?? 0),
		);
	} catch {
		sfd = openSync(src, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	}
	try {
		const st = fstatSync(sfd);
		if (!st.isFile()) throw new Error("not a regular file");
		if (expected !== undefined && (st.ino !== expected.ino || st.size !== expected.size))
			throw new Error("file changed during spool copy");
		const dfd = openSync(
			dest,
			fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_TRUNC |
				(fsConstants.O_NOFOLLOW ?? 0),
		);
		try {
			const buf = Buffer.alloc(65_536);
			let total = 0;
			let chunks = 0;
			// F-48: hash the very bytes streamed from this fd, so the
			// returned digest (and any expected-hash check) is bound to
			// the copied bytes -- no separate hash-then-copy window.
			const hash = createHash("sha256");
			let read = readSync(sfd, buf, 0, buf.length, null);
			while (read > 0) {
				shouldAbort?.();
				let off = 0;
				while (off < read) off += writeSync(dfd, buf, off, read - off, total + off);
				hash.update(buf.subarray(0, read));
				total += read;
				chunks += 1;
				if (chunks % 64 === 0) await new Promise<void>((r) => setImmediate(r));
				read = readSync(sfd, buf, 0, buf.length, null);
			}
			if (expected !== undefined && total !== expected.size)
				throw new Error("file changed during spool copy");
			const digest = hash.digest("hex");
			if (expectedHash !== undefined && digest !== expectedHash) {
				try {
					unlinkSync(dest);
				} catch {
					/* already gone */
				}
				throw new Error("spilled snapshot copy hash mismatch");
			}
			return digest;
		} finally {
			closeSync(dfd);
		}
	} finally {
		closeSync(sfd);
	}
}

/** F-45: streaming SHA-256 of a spill file, yielding like the copy helper. */
async function hashFileNoFollowYielding(src: string): Promise<string> {
	let sfd: number;
	try {
		sfd = openSync(
			src,
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NOATIME ?? 0),
		);
	} catch {
		sfd = openSync(src, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	}
	try {
		if (!fstatSync(sfd).isFile()) throw new Error("not a regular file");
		const hash = createHash("sha256");
		const buf = Buffer.alloc(65_536);
		let chunks = 0;
		let read = readSync(sfd, buf, 0, buf.length, null);
		while (read > 0) {
			hash.update(buf.subarray(0, read));
			chunks += 1;
			if (chunks % 64 === 0) await new Promise<void>((r) => setImmediate(r));
			read = readSync(sfd, buf, 0, buf.length, null);
		}
		return hash.digest("hex");
	} finally {
		closeSync(sfd);
	}
}

export function writeFileNoFollow(dest: string, content: Buffer, mode = 0o600): void {
	// F-48: open with the target mode so a 022-umask host cannot create
	// secret copies 0644 (which validators requiring exactly 0600 then
	// reject, letting trexQuarantineSecret rotate the primary / marker
	// checks count a rejected per-cwd copy as present). fchmod tightens
	// a pre-existing file whose mode O_TRUNC would otherwise preserve.
	const fd = openSync(
		dest,
		fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_TRUNC |
			(fsConstants.O_NOFOLLOW ?? 0),
		mode,
	);
	try {
		fchmodSync(fd, mode);
	} catch {
		/* mode already as opened */
	}
	try {
		let off = 0;
		while (off < content.byteLength)
			off += writeSync(fd, content, off, content.byteLength - off, off);
	} finally {
		closeSync(fd);
	}
}

export function readFileNoFollow(dest: string): Buffer {
	const fd = openSync(dest, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error("not a regular file");
		const buf = Buffer.alloc(st.size);
		let off = 0;
		while (off < buf.length) {
			const n = readSync(fd, buf, off, buf.length - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off);
	} finally {
		closeSync(fd);
	}
}

/** Restore tampered paths to the `before` snapshot (F-29): created paths are deleted, modified/deleted files, dirs, and symlinks are recreated from captured contents/targets. Paths whose contents were not captured (oversized/beyond capture budget) are left in place - the run is already quarantined UNRESOLVED. */
async function restorePaths(
	root: string,
	before: TreeSnapshot,
	paths: readonly string[],
): Promise<string[]> {
	const unrestored: string[] = [];
	// F-47: an incomplete baseline enumeration means beyond-frontier paths
	// are unauditable -- report the root unrestored so finish() quarantines
	// instead of re-baselining a possibly edited tree as pristine.
	if (before.enumerationTruncated) unrestored.push(".");
	// F-51: yield periodically so a large restore cannot starve the
	// worktree heartbeat past staleMs (rival reclaim/double-ownership).
	let lastRestoreYield = Date.now();
	const maybeYieldRestore = async (): Promise<void> => {
		const now = Date.now();
		if (now - lastRestoreYield >= 2) {
			lastRestoreYield = now;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	};
	const depth = (p: string): number => p.split("/").length;
	// F-29: never write/delete through a symlink planted at or above the
	// destination -- host restore must not overwrite outside targets.
	const removePathNoFollow = (abs: string): void => {
		try {
			if (lstatSync(abs).isDirectory()) {
				// F-50: an execute-only created dir cannot be listed/emptied
				// by rm until made readable+writable.
				try {
					chmodSync(abs, 0o700);
				} catch {
					/* best-effort */
				}
				rmSync(abs, { recursive: true, force: true });
			} else unlinkSync(abs);
		} catch {
			/* absent */
		}
	};
	const rootTrim = root.length > 1 ? root.replace(/\/+$/, "") : root;
	const ancestorsOf = (abs: string): string[] => {
		if (!abs.startsWith(`${rootTrim}/`)) return [];
		const parts = abs
			.slice(rootTrim.length + 1)
			.split("/")
			.filter(Boolean);
		const out: string[] = [];
		let cur = rootTrim;
		for (const part of parts.slice(0, -1)) {
			cur = join(cur, part);
			out.push(cur);
		}
		return out;
	};
	const hasSymlinkAncestor = (abs: string): boolean =>
		ancestorsOf(abs).some((a) => {
			try {
				return lstatSync(a).isSymbolicLink();
			} catch {
				return false;
			}
		});
	// F-48/F-49: true when abs (or its nearest existing ancestor) resolves
	// inside the real checkout root -- the only case where writing/removing
	// through a symlinked ancestor stays contained. F-53: when the target
	// resolves OUTSIDE the root the path is reported unrestored (surfaced
	// in transition details, run quarantined UNRESOLVED) -- failing to
	// restore an outside target is the safe direction, never claimed restored.
	const resolveContained = (abs: string): boolean => {
		try {
			const rootReal = realpathSync(root);
			let cur = abs;
			for (;;) {
				try {
					const r = realpathSync(cur);
					return r === rootReal || r.startsWith(`${rootReal}/`);
				} catch {
					const parent = dirname(cur);
					if (parent === cur) return false;
					cur = parent;
				}
			}
		} catch {
			return false;
		}
	};
	const throughBaselineLink = (abs: string): boolean =>
		ancestorsOf(abs).some((a) => {
			const rel = a.slice(rootTrim.length + 1);
			return before.fingerprints.get(rel)?.startsWith("link:");
		});
	// F-45 (round 3): baseline link ancestors are unchanged when every
	// such ancestor still carries its baseline link text -- only then may
	// restore write/delete through the link (incl. to an outside-root
	// target) to undo an in-place edit/creation under it.
	const baselineLinksUnchanged = (abs: string): boolean =>
		ancestorsOf(abs).every((a) => {
			const rel = a.slice(rootTrim.length + 1);
			const fp = before.fingerprints.get(rel);
			if (!fp?.startsWith("link:")) return true;
			const rest = fp.slice(5);
			const m =
				/:t:(?:\d+:[\d.eE+-]+:[\d.eE+-]+:[\d.eE+-]+:\d+|outside(?:-dir|-file)?|unreadable)$/.exec(
					rest,
				);
			const target = m ? rest.slice(0, m.index) : rest;
			try {
				return readlinkSync(a) === target;
			} catch {
				return false;
			}
		});
	// F-45: true when abs resolves (through any symlink ancestor) to a
	// canonical in-root path present in the baseline -- deleting the alias
	// would delete the real baseline file/dir; removing the symlink
	// itself (its own path) resolves the alias instead.
	const aliasOfBaseline = (abs: string): boolean => {
		try {
			const rootReal = realpathSync(root);
			const r = realpathSync(abs);
			if (r === rootReal || !r.startsWith(`${rootReal}/`)) return false;
			const rel = r.slice(rootReal.length + 1).replace(/\\/g, "/");
			return before.fingerprints.has(rel) || (before.seenPaths?.has(rel) ?? false);
		} catch {
			return false;
		}
	};
	const ensureRealParents = (abs: string): void => {
		for (const ancestor of ancestorsOf(abs)) {
			let stat: Stats;
			try {
				stat = lstatSync(ancestor);
			} catch {
				mkdirSync(ancestor);
				continue;
			}
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				removePathNoFollow(ancestor);
				mkdirSync(ancestor);
			}
		}
	};
	for (const path of [...paths].sort((a, b) => depth(b) - depth(a))) {
		await maybeYieldRestore();
		if (before.fingerprints.has(path)) continue;
		// F-49: no captured bytes exist, so byte-restore is impossible --
		// but sparing the path leaves a fixer edit in place verbatim.
		// Delete it (subject to the same symlink guards as creations) so
		// the edit cannot survive, and still report it unrestored.
		if (before.seenPaths?.has(path)) {
			const seenAbs = join(root, path);
			// F-49: alias of a baseline canonical path -- spare entirely
			// (no deletion AND no unrestored report).
			if (aliasOfBaseline(seenAbs)) continue;
			// F-47: never delete a seen-but-unfingerprinted pre-existing
			// path (frontier shift can make it look changed; no bytes are
			// captured to restore it). Sparing + unrestored quarantine is
			// the fail-closed direction.
			// F-47: a forbidden beyond-frontier edit cannot be byte-restored;
			// delete it (same symlink guards as creations) so a laundered
			// edit cannot survive to be re-baselined/collected, still
			// reported unrestored so the run quarantines.
			if (isForbiddenFixerFile(path) || path.startsWith(".github/") || path.startsWith(".git/")) {
				try {
					if (
						!hasSymlinkAncestor(seenAbs) ||
						resolveContained(seenAbs) ||
						baselineLinksUnchanged(seenAbs)
					)
						removePathNoFollow(seenAbs);
				} catch {
					/* verified by quarantine below */
				}
			}
			unrestored.push(path);
			fingerprintCache.delete(seenAbs);
			continue;
		}
		if (before.enumerationTruncated || (before.truncated && !before.seenPaths)) {
			unrestored.push(path);
			fingerprintCache.delete(join(root, path));
			continue;
		}
		// F-45: a path NOT seen in the baseline enumeration is a proven
		// creation (snapshot enumeration uses expanded budgets, below) --
		// delete it even when the fingerprint walk truncated. Pre-existing
		// beyond-frontier paths are in seenPaths (handled above).
		const abs = join(root, path);
		const stillExists = (): boolean => {
			try {
				lstatSync(abs);
				return true;
			} catch {
				return false;
			}
		};
		const isAlias = aliasOfBaseline(abs);
		try {
			// F-45: never delete through a symlink ancestor onto a baseline
			// canonical path; only an unchanged baseline link (or a
			// contained non-baseline target) may be deleted through.
			if (isAlias) {
				/* alias of baseline: removing the symlink itself handles it */
			} else if (!hasSymlinkAncestor(abs)) removePathNoFollow(abs);
			else if (resolveContained(abs) || baselineLinksUnchanged(abs)) removePathNoFollow(abs);
			else unrestored.push(path);
		} catch {
			/* verified below */
		}
		// F-46: verify removal; retry once after chmod-ing a read-only
		// parent (e.g. 0500), and report unrestored if it still survives.
		if (stillExists() && !unrestored.includes(path) && !isAlias) {
			try {
				chmodSync(dirname(abs), 0o700);
				removePathNoFollow(abs);
			} catch {
				/* verified below */
			}
		}
		if (stillExists() && !unrestored.includes(path) && !isAlias) unrestored.push(path);
		fingerprintCache.delete(abs);
	}
	for (const path of [...paths].sort((a, b) => depth(a) - depth(b))) {
		await maybeYieldRestore();
		const fp = before.fingerprints.get(path);
		if (fp === undefined) continue;
		const abs = join(root, path);
		try {
			if (fp.startsWith("d:")) {
				const throughLink = throughBaselineLink(abs);
				if (!throughLink) ensureRealParents(abs);
				if (throughLink && !resolveContained(abs) && !baselineLinksUnchanged(abs)) {
					unrestored.push(path);
					fingerprintCache.delete(abs);
					continue;
				}
				try {
					if (!lstatSync(abs).isDirectory()) removePathNoFollow(abs);
				} catch {
					/* absent */
				}
				mkdirSync(abs, { recursive: true });
				try {
					chmodSync(abs, snapshotMode(fp));
				} catch {
					/* best-effort */
				}
			} else if (fp.startsWith("link:")) {
				const throughLink = throughBaselineLink(abs);
				if (!throughLink) ensureRealParents(abs);
				if (throughLink && !resolveContained(abs) && !baselineLinksUnchanged(abs)) {
					unrestored.push(path);
					fingerprintCache.delete(abs);
					continue;
				}
				const rest = fp.slice(5);
				// F-49: the `:t:` suffix is appended last; parse it anchored
				// at the end so a target containing `:t:` is not truncated.
				const suffixMatch =
					/:t:(?:\d+:[\d.eE+-]+:[\d.eE+-]+:[\d.eE+-]+:\d+|outside(?:-dir|-file)?|unreadable)$/.exec(
						rest,
					);
				const sepAt = suffixMatch ? suffixMatch.index : -1;
				const linkTarget = sepAt >= 0 ? rest.slice(0, sepAt) : rest;
				// F-50: never (re)plant a baseline symlink resolving outside
				// the checkout (e.g. -> ~/.ssh): later host tools could
				// follow it. Leave it absent and report unrestored.
				let rootRealForLink = root;
				try {
					rootRealForLink = realpathSync(root);
				} catch {
					/* lexical root */
				}
				// Review F-47: resolve the target with realpath semantics
				// (nearest existing ancestor, remainder appended and
				// lexically normalized by join) -- a lexical prefix test
				// passes "<root>/../outside" and targets traversing an
				// intermediate symlink to outside.
				const rawTargetPath = linkTarget.startsWith("/")
					? join(linkTarget)
					: join(dirname(abs), linkTarget);
				const resolvedTarget = ((): string => {
					let cur = rawTargetPath;
					const rest: string[] = [];
					for (;;) {
						try {
							const real = realpathSync(cur);
							return rest.length > 0 ? join(real, ...rest.reverse()) : real;
						} catch {
							const parent = dirname(cur);
							if (parent === cur) return rawTargetPath;
							rest.push(cur.slice(parent.length + 1));
							cur = parent;
						}
					}
				})();
				const insideRoot = (r: string): boolean =>
					resolvedTarget === r || resolvedTarget.startsWith(`${r}/`);
				if (!insideRoot(rootRealForLink) && !insideRoot(rootTrim)) {
					// F-45: never write captured (possibly PR-controlled baseline) bytes to the outside resolved target, and never replant the link.
					unrestored.push(path);
					fingerprintCache.delete(abs);
					continue;
				}
				removePathNoFollow(abs);
				symlinkSync(linkTarget, abs);
				// F-30: restore captured through-link target bytes (only
				// through the recreated link, whose text matches baseline).
				const targetBytes = before.contents.get(path);
				// F-47: dir-link targets have no single-file bytes; report
				// unrestored unless child paths (restored through link) handle it.
				if (targetBytes === undefined) {
					const mm = suffixMatch ? /:t:(\d+):/.exec(suffixMatch[0]) : null;
					const tmode = mm ? Number(mm[1]) : 0;
					const isDirTarget =
						(tmode & 61440) === 16384 || suffixMatch?.[0].includes("outside-dir") === true;
					// F-49: children of a dir link are fingerprinted under their
					// canonical target path, never under the link path -- also
					// check the canonical (realpath, post-recreate) prefix.
					let canonicalRel = "";
					try {
						const rootReal2 = realpathSync(root);
						const resolved2 = realpathSync(abs);
						if (resolved2.startsWith(`${rootReal2}/`))
							canonicalRel = resolved2.slice(rootReal2.length + 1).replace(/\\/g, "/");
					} catch {
						/* lexical fallback below */
					}
					if (!canonicalRel) {
						const raw2 = linkTarget.startsWith("/") ? linkTarget : join(dirname(path), linkTarget);
						const norm2 = raw2.replace(/\\/g, "/").replace(/^\.\//, "");
						if (!norm2.startsWith("../") && norm2 !== ".." && !norm2.startsWith("/"))
							canonicalRel = norm2;
					}
					const childKeys = [...before.fingerprints.keys(), ...(before.seenPaths ?? [])];
					const hasChild =
						childKeys.some((k) => k.startsWith(`${path}/`)) ||
						(canonicalRel !== "" && childKeys.some((k) => k.startsWith(`${canonicalRel}/`)));
					const childInPaths = paths.some((p) => p.startsWith(`${path}/`));
					// F-48: without captured target bytes the tampered target cannot be
					// proven restored -- file links entirely, and directory
					// links whose children were never fingerprinted (outside
					// targets are never walked) -- unless fingerprinted
					// children outside this restore set already cover it.
					// F-51: a dir link correctly recreated with its baseline
					// text is restored; its children are fingerprinted/restored
					// under their canonical paths, so neither the absence of
					// alias-path children (never fingerprinted) nor children
					// in this restore set spuriously quarantine the link.
					void hasChild;
					void childInPaths;
					if (!isDirTarget) unrestored.push(path);
				}
				if (targetBytes !== undefined) {
					// F-50: never write through a recreated link whose resolved
					// target escapes the checkout root (e.g. a captured
					// `keep -> ~/.ssh/id_rsa` would otherwise truncate the
					// host credential file); report unrestored instead.
					let outsideTarget = true;
					try {
						// F-51: re-pin link text immediately before writing
						// through it -- a swap after the earlier check must
						// not redirect captured bytes to a new target.
						if (readlinkSync(abs) !== linkTarget) throw new Error("link changed");
						const rootReal = realpathSync(root);
						const targetReal = realpathSync(abs);
						outsideTarget = !(targetReal === rootReal || targetReal.startsWith(`${rootReal}/`));
					} catch {
						outsideTarget = true;
					}
					if (outsideTarget) unrestored.push(path);
					else
						try {
							const wfd = openSync(abs, fsConstants.O_WRONLY | fsConstants.O_TRUNC);
							try {
								let off = 0;
								while (off < targetBytes.byteLength)
									off += writeSync(wfd, targetBytes, off, targetBytes.byteLength - off, off);
							} finally {
								closeSync(wfd);
							}
						} catch {
							unrestored.push(path);
						}
				}
			} else {
				const content = before.contents.get(path);
				const spill = before.spilled.get(path);
				if (content === undefined && spill === undefined) {
					// F-34: never delete an uncaptured pre-existing file;
					// leave it and report it as unrestored to the caller.
					unrestored.push(path);
					continue;
				}
				// F-47: through a baseline dir-link, write through the link
				// instead of replacing it with a real directory.
				const throughLink = ancestorsOf(abs).some((a) => {
					const rel = a.slice(rootTrim.length + 1);
					return before.fingerprints.get(rel)?.startsWith("link:");
				});
				if (!throughLink) ensureRealParents(abs);
				// F-48: never write/delete through a baseline link escaping
				// cwd (O_NOFOLLOW guards only the final component) -- unless
				// F-45 (round 3): the baseline link text is unchanged and we
				// hold captured bytes, in which case writing through restores
				// the outside target's original bytes (undoing the edit)
				// instead of leaving the host file tampered in place.
				if (throughLink && !resolveContained(abs) && !baselineLinksUnchanged(abs)) {
					unrestored.push(path);
					fingerprintCache.delete(abs);
					continue;
				}
				if (!throughLink && hasSymlinkAncestor(abs)) {
					unrestored.push(path);
					fingerprintCache.delete(abs);
					continue;
				}
				// F-45: verify the spilled copy against the hash captured at snapshot
				// time (spilledHashes, else the h: fingerprint) BEFORE removing
				// or writing anything -- spill files sit in predictable
				// trex-spool-* dirs in the shared tmpdir, so a same-uid helper
				// could overwrite one between capture and restore. A mismatch
				// throws into the unrestored path and writes nothing.
				// F-48: one fd streams hash+copy and verifies expectedHash
				// against the bytes actually copied (no hash-then-copy
				// window for a same-uid swap of the spool file).
				let expectedHash: string | undefined;
				if (content === undefined) {
					expectedHash =
						before.spilledHashes?.get(path) ??
						(fp.startsWith("h:") ? fp.split(":").at(-1) : undefined);
					if (expectedHash === undefined)
						throw new Error("spilled snapshot copy has no expected hash");
				}
				// F-48: verify BEFORE removing the destination -- copy to a
				// temp sibling (hash verified against the copied bytes; on
				// mismatch the helper unlinks only the temp) and rename over
				// abs only on success, so a spool mismatch leaves the
				// existing file untouched instead of deleted.
				if (content !== undefined) {
					removePathNoFollow(abs);
					writeFileNoFollow(abs, content);
				} else {
					const tmpDest = join(
						dirname(abs),
						`.trex-restore-${process.pid}-${randomBytes(8).toString("hex")}`,
					);
					try {
						await copyFileNoFollowYielding(
							spill as string,
							tmpDest,
							undefined,
							undefined,
							expectedHash,
						);
						removePathNoFollow(abs);
						// renameSync not imported-value needed: use rm+rename via fs rename through copy dest move below.
						const { renameSync: renameIntoPlace } = await import("node:fs");
						renameIntoPlace(tmpDest, abs);
					} catch (error) {
						try {
							unlinkSync(tmpDest);
						} catch {
							/* already gone */
						}
						throw error;
					}
				}
				try {
					chmodSync(abs, snapshotMode(fp));
				} catch {
					/* best-effort */
				}
			}
			fingerprintCache.delete(abs);
		} catch {
			unrestored.push(path);
		}
	}
	// F-45: rescan restored dirs (baseline mode restored above, now
	// readable) for creations hidden while a dir was execute-only --
	// readdir failed in the after snapshot, so they entered neither
	// changedSince nor the restore set and would otherwise survive
	// unreported. Unknown descendants are deleted; under a
	// baseline-unreadable dir they cannot be proven creations, so
	// they are reported UNRESTORED instead of deleted.
	// F-50: probe root, every path itself (new dir chains included), and
	// every ancestor of every path -- not only before-fingerprinted dirs
	// in the restore set -- so creations under a newly-created
	// execute-only dir (in neither snapshot nor seenPaths) are found
	// once parents are chmod-restored, instead of surviving unreported.
	const rescanDirs = new Set<string>([""]);
	for (const p of paths) {
		rescanDirs.add(p);
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i += 1) rescanDirs.add(parts.slice(0, i).join("/"));
	}
	// F-51: enumerate the root ONCE (async, yielding, real-dir deduped)
	// instead of a fresh synchronous walk per rescan dir.
	// F-48: expanded budgets + fresh deadline (not the 200k/64 defaults);
	// a still-truncated rescan fails closed instead of silently missing
	// creations beyond the frontier.
	const rootEnumerated = await enumeratePaths(
		root,
		1_000_000,
		256,
		undefined,
		Date.now() + SNAPSHOT_DEADLINE_MS,
	);
	if (rootEnumerated.truncated && !unrestored.includes(".")) unrestored.push(".");
	for (const dirPath of [...rescanDirs].sort((a, b) => depth(b) - depth(a))) {
		await maybeYieldRestore();
		// Only dirs can hide creations; files/other kinds are not rescanned.
		try {
			if (dirPath !== "" && !statSync(join(root, dirPath)).isDirectory()) continue;
		} catch {
			// "." (root alias in unreadableDirs) and vanished dirs: probe root only for "".
			if (dirPath !== "") continue;
		}
		const enumerated = {
			paths: rootEnumerated.paths
				.filter((n) => dirPath === "" || n.startsWith(`${dirPath}/`))
				.map((n) => (dirPath ? n.slice(dirPath.length + 1) : n)),
			unreadableDirs: rootEnumerated.unreadableDirs
				.filter((d) => (dirPath === "" ? d === "." : d === dirPath || d.startsWith(`${dirPath}/`)))
				.map((d) => (dirPath ? d.slice(dirPath.length + 1) : d)),
		};
		if (enumerated.unreadableDirs.length > 0 && dirPath !== "" && !unrestored.includes(dirPath))
			unrestored.push(dirPath);
		const baselineUnreadable = (before.unreadableDirs ?? []).some(
			(d) => d === "." || dirPath === d || dirPath.startsWith(`${d}/`),
		);
		const extras = enumerated.paths
			.map((n) => (dirPath ? `${dirPath}/${n}` : n))
			.filter((p) => !before.fingerprints.has(p) && !before.seenPaths?.has(p));
		for (const p of [...extras].sort((a, b) => depth(b) - depth(a))) {
			if (baselineUnreadable || before.enumerationTruncated) {
				// F-46: incomplete baseline -- p may be a pre-existing beyond-frontier file shifted into view; spare it (no bytes to restore after deletion) and report unrestored.
				if (!unrestored.includes(p)) unrestored.push(p);
				continue;
			}
			const abs = join(root, p);
			// F-46: a child of an in-root dir symlink resolves to its
			// canonical baseline path -- it is that baseline file reached
			// via an alias, not a creation. Skip it entirely instead of
			// reporting it unrestored (which flipped clean restores).
			if (aliasOfBaseline(abs)) {
				fingerprintCache.delete(abs);
				continue;
			}
			try {
				if (!hasSymlinkAncestor(abs) || resolveContained(abs) || baselineLinksUnchanged(abs))
					removePathNoFollow(abs);
				else if (!unrestored.includes(p)) unrestored.push(p);
			} catch {
				/* verified below */
			}
			try {
				lstatSync(abs);
				if (!unrestored.includes(p)) unrestored.push(p);
			} catch {
				/* gone */
			}
			fingerprintCache.delete(abs);
		}
	}
	if (unrestored.length > 0) unrestoredRestoreRoots.add(root);
	return unrestored;
}

/**
 * Fingerprint of EVERY entry under root (symlinks not followed), including
 * .git, node_modules, large files, and .trex-sandbox-* paths: a run that
 * reaches any of them is reported by changedSince(). Directories are
 * recorded (`d:<mode>`) so empty-directory creation/removal and chmod-only
 * changes diff (F-30). No walk-position budgets: an unchanged file's
 * fingerprint is identical across snapshots (F-35).
 */
/** How a snapshot records the target a symlink resolves to. Every capture must
 * spell it the same way, or a link nobody touched reads as a tamper write. */
function followedTargetSuffix(target: Stats): string {
	return `:t:${target.mode}:${target.size}:${target.mtimeMs}:${target.ctimeMs}:${target.ino}:${target.dev}`;
}

/** Longest step of the kernel clock that stamps files (100 Hz), plus the
 * millisecond that a runtime which rounds stat times down can lose. */
const FILE_CLOCK_STEP_MS = 11;

/** Stats a path once its last change lies a whole file-clock step back. Two
 * writes within one step carry equal mtime and ctime, so a stat taken inside
 * the step would also describe a same-size write that lands after it. A stamp
 * well in the future (clock set back, remote file system) is not waited for,
 * nor is a file that something keeps writing: its next stamp differs anyway. */
function settledStat(read: () => Stats): Stats {
	for (let attempt = 0; ; attempt += 1) {
		const readAt = Date.now();
		const stat = read();
		const age = readAt - Math.max(stat.mtimeMs, stat.ctimeMs);
		if (attempt === 3 || age > FILE_CLOCK_STEP_MS || age < -1_000) return stat;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FILE_CLOCK_STEP_MS + 1);
	}
}

async function snapshotTree(
	root: string,
	opts: { captureContents?: boolean; signal?: AbortSignal } = {},
): Promise<TreeSnapshot> {
	// F-47: evict oldest entries instead of clearing wholesale mid-run.
	while (fingerprintCache.size > 50_000) {
		const oldest = fingerprintCache.keys().next().value;
		if (oldest === undefined) break;
		fingerprintCache.delete(oldest);
	}
	const fingerprints = new Map<string, string>();
	const contents = new Map<string, Buffer>();
	const spilled = new Map<string, string>();
	const spilledHashes = new Map<string, string>();
	let spoolDir: string | undefined;
	// Dirs this capture already references (own + reused): eviction below
	// must never delete material the in-flight snapshot is about to return.
	const referencedSpoolDirs = new Set<string>();
	let truncated = false;
	const unreadableDirs: string[] = [];
	let seen = 0;
	let totalBytes = 0;
	let capturedBytes = 0;
	const deadline = Date.now() + SNAPSHOT_DEADLINE_MS;
	const seenPaths = new Set<string>();
	let rootRealSnap = root;
	try {
		rootRealSnap = realpathSync(root);
	} catch {
		/* lexical */
	}
	const snapTargetInside = (p: string): boolean => {
		try {
			const r = realpathSync(p);
			return r === rootRealSnap || r.startsWith(`${rootRealSnap}/`);
		} catch {
			return false;
		}
	};
	// F-69: fingerprint an outside-root dir target by its own stat plus a bounded recursive listing (per-entry stat incl. ctime), so creating/replacing/writing files inside it changes the fingerprint -- never a constant.
	const outsideDirFingerprint = (abs: string): string => {
		const parts: string[] = [];
		let count = 0;
		let entryCount = 0; // F-70 (round 4): bound TOTAL entries (per-entry stat + parts growth), not only directories -- a symlink to / or $HOME truncates after a bounded entry budget instead of walking until the snapshot deadline on every pass
		const rec = (dir: string, rel: string, depth: number): void => {
			if (truncated) return;
			count += 1;
			if (count > 4096 || depth > 8) {
				truncated = true;
				parts.push(":truncated");
				return;
			}
			let ents: Dirent[];
			try {
				ents = readdirSync(dir, { withFileTypes: true });
			} catch {
				parts.push(`${rel}:unreadable`);
				truncated = true;
				return;
			}
			ents.sort((a, b) => a.name.localeCompare(b.name));
			for (const e of ents) {
				entryCount += 1;
				if (entryCount > 4096 || parts.length > 4096) {
					truncated = true;
					parts.push(":truncated");
					return;
				}
				if (truncated || Date.now() > deadline || opts.signal?.aborted) {
					truncated = true;
					return;
				}
				const p = rel ? `${rel}/${e.name}` : e.name;
				try {
					const st = settledStat(() => lstatSync(join(dir, e.name)));
					parts.push(
						`${p}:${st.mode}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.dev}:${st.isDirectory() && !st.isSymbolicLink() ? "d" : st.isSymbolicLink() ? "l" : "f"}`,
					);
					if (st.isDirectory() && !st.isSymbolicLink()) rec(join(dir, e.name), p, depth + 1);
				} catch {
					parts.push(`${p}:missing`);
				}
			}
		};
		rec(abs, "", 0);
		return `:t:outside-dir:${parts.join(",")}`;
	};
	// F-50: abort/deadline inside synchronous reads/hashes/copies, not only per entry.
	const shouldAbortCheck = (): void => {
		if (opts.signal?.aborted || Date.now() > deadline) throw new SnapshotAborted();
	};
	// F-48: yield to the event loop periodically so timers (worktree
	// heartbeat) run during long walks instead of starving past staleMs.
	let lastYieldAt = Date.now();
	const maybeYield = async (): Promise<void> => {
		const now = Date.now();
		if (now - lastYieldAt >= 2) {
			lastYieldAt = now;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	};
	const walk = async (
		rel: string,
		depth = 0,
		symlinkAncestors: readonly string[] = [],
	): Promise<void> => {
		if (truncated) return;
		if (
			depth > SNAPSHOT_MAX_DEPTH ||
			seen > SNAPSHOT_MAX_ENTRIES ||
			Date.now() > deadline ||
			opts.signal?.aborted
		) {
			truncated = true;
			return;
		}
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
		} catch {
			// F-45: an unreadable directory must fail closed (truncated), never silently vanish from fingerprints/seenPaths.
			unreadableDirs.push(rel === "" ? "." : rel);
			truncated = true;
			return;
		}
		for (const entry of entries) {
			seen += 1;
			if (seen > SNAPSHOT_MAX_ENTRIES) {
				truncated = true;
				return;
			}
			// F-33/F-28: deadline/abort checked PER ENTRY (reads, hashes and
			// spool copies below are synchronous and cannot be interrupted).
			if (opts.signal?.aborted || Date.now() > deadline) {
				truncated = true;
				return;
			}
			await maybeYield();
			const path = rel ? `${rel}/${entry.name}` : entry.name;
			seenPaths.add(path);
			const abs = join(root, path);
			try {
				const stat = settledStat(() => lstatSync(abs));
				if (stat.isDirectory()) {
					// F-46: include meta so create-then-delete under dir diffs.
					fingerprints.set(
						path,
						`d:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`,
					);
					// F-46: no global first-path-wins dedup: fingerprint children under BOTH direct and alias paths, else restore rescan deletes direct-path baseline files unreported. Cycle guard is per-ancestor-chain only.
					let realDir = "";
					try {
						realDir = realpathSync(abs);
					} catch {
						/* lexical only */
					}
					if (realDir !== "" && symlinkAncestors.includes(realDir)) continue;
					await walk(
						path,
						depth + 1,
						realDir !== "" ? [...symlinkAncestors, realDir] : symlinkAncestors,
					);
				} else if (stat.isSymbolicLink()) {
					let target = "unreadable";
					try {
						target = readlinkSync(abs);
					} catch {
						/* unreadable link */
					}
					// F-30: include the FOLLOWED target's stat (+ hash/content
					// when captured) so a write-through edit changes this
					// fingerprint even when the target lives outside cwd.
					let suffix = "";
					try {
						const tStat = settledStat(() => statSync(abs));
						// F-51: ctimeMs included -- a write-through edit (even
						// same-size with mtime restored via utimes) advances ctime,
						// which cannot be rolled back, so it diffs and is audited.
						// Capture reads below use the target only when captureContents;
						// relatime atime bumps from other readers are the accepted
						// fail-closed direction for links (audit, not silent trust).
						// F-46: an outside-root dir target churns ordinarily;
						// fingerprint only the link text for it, never its stat.
						suffix =
							!snapTargetInside(abs) && tStat.isDirectory()
								? outsideDirFingerprint(abs)
								: followedTargetSuffix(tStat); // F-67/F-69: outside-root file/dir targets fingerprint by stat+listing (ctime catches same-size utimes-restored writes), never a constant.
						if (
							opts.captureContents === true &&
							snapTargetInside(abs) &&
							tStat.isFile() &&
							tStat.size <= SNAPSHOT_MAX_CAPTURE_FILE_BYTES
						) {
							// F-48: O_NOATIME like fingerprintFile, so the capture
							// read itself does not bump target atime/ctime.
							let fd: number;
							try {
								fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOATIME ?? 0));
							} catch {
								fd = openSync(abs, fsConstants.O_RDONLY);
							}
							try {
								const fst = fstatSync(fd);
								if (fst.isFile() && fst.ino === tStat.ino && fst.size === tStat.size) {
									const chunks: Buffer[] = [];
									const buf = Buffer.alloc(65_536);
									let total = 0;
									let rd = readSync(fd, buf, 0, buf.length, null);
									while (rd > 0 && total <= SNAPSHOT_MAX_CAPTURE_FILE_BYTES) {
										shouldAbortCheck();
										total += rd;
										chunks.push(Buffer.from(buf.subarray(0, rd)));
										rd = readSync(fd, buf, 0, buf.length, null);
									}
									if (rd <= 0 && total === tStat.size && fst.dev === tStat.dev) {
										// F-50: fd-pinned revalidation -- a baseline symlink
										// swapped between lstat/statSync and capture must
										// not smuggle an outside target's bytes into
										// restore. Discard unless link text and followed
										// stat still pin the inode we read through the fd.
										let pinned = false;
										try {
											const nowT = statSync(abs);
											pinned =
												readlinkSync(abs) === target &&
												nowT.ino === fst.ino &&
												nowT.dev === fst.dev;
										} catch {
											pinned = false;
										}
										if (pinned) {
											// F-48: recompute suffix from post-read stat so a
											// relatime ctime bump from any read matches later audits.
											try {
												const post = statSync(abs);
												if (post.ino === fst.ino && post.dev === fst.dev)
													suffix = followedTargetSuffix(post);
											} catch {
												/* keep pre-read suffix */
											}
											// Captured for restore only: the fingerprint
											// suffix must not include the hash, or a
											// capture-on/capture-off snapshot pair for
											// an untouched link would never match.
											// F-51: respect the aggregate in-memory bound (and never retain heavy-dir bytes in RAM).
											if (
												path !== "node_modules" &&
												!path.startsWith("node_modules/") &&
												path !== ".git" &&
												!path.startsWith(".git/") &&
												capturedBytes + total <= SNAPSHOT_MAX_CAPTURE_TOTAL_BYTES
											) {
												contents.set(path, Buffer.concat(chunks, total));
												capturedBytes += total;
											}
										}
									}
								}
							} finally {
								closeSync(fd);
							}
						}
					} catch {
						suffix = ":t:unreadable";
					}
					fingerprints.set(path, `link:${target}${suffix}`);
					// F-45/F-51: never walk symlinked dirs. In-root targets
					// are fingerprinted under their canonical names anyway;
					// walking aliases creates alias fingerprints whose
					// restore deletion would delete the canonical baseline
					// files, and a dir link swapped between lstat and the
					// walk could capture bytes from outside the root.
				} else if (stat.isFile()) {
					totalBytes += stat.size;
					if (totalBytes > SNAPSHOT_MAX_TOTAL_BYTES) {
						truncated = true;
						return;
					}
					const capture = opts.captureContents === true;
					// F-51: node_modules/.git bytes spill to disk (never RAM); in-memory capture stops at the aggregate bound.
					const heavyDir =
						path === "node_modules" ||
						path.startsWith("node_modules/") ||
						path === ".git" ||
						path.startsWith(".git/");
					const captureInMemory =
						capture &&
						!heavyDir &&
						stat.size <= SNAPSHOT_MAX_CAPTURE_FILE_BYTES &&
						capturedBytes + stat.size <= SNAPSHOT_MAX_CAPTURE_TOTAL_BYTES;
					const { fp, content } = fingerprintFile(abs, stat, captureInMemory, shouldAbortCheck);
					fingerprints.set(path, fp);
					if (content !== undefined) {
						contents.set(path, content);
						capturedBytes += content.byteLength;
					} else if (capture) {
						// F-49: reuse spool copies for meta (m:) fingerprints
						// too -- the reuse key carries the full stat fingerprint
						// (dev:ino:mode:size:mtime:ctime:ino), and ctime cannot
						// be rolled back, so a rewritten oversized file keys
						// differently. Gating reuse to h: recopied GiB files
						// into a fresh spool dir on every capture snapshot.
						const reuseKey = `${abs}:${stat.dev}:${stat.ino}:${fp}`;
						let reused = spoolReuse.get(reuseKey);
						// F-48: for m: files there is no fingerprint hash, so
						// verify the reused spool against the original file
						// (whose stat is pinned by reuseKey) before trusting
						// it -- never record hash(reused) unchecked.
						let reusedHash: string | undefined;
						if (reused !== undefined && !fp.startsWith("h:")) {
							try {
								const origHash = await hashFileNoFollowYielding(abs);
								reusedHash = await hashFileNoFollowYielding(reused);
								if (origHash !== reusedHash) {
									spoolReuse.delete(reuseKey);
									reused = undefined;
									reusedHash = undefined;
								} else reusedHash = origHash;
							} catch {
								spoolReuse.delete(reuseKey);
								reused = undefined;
								reusedHash = undefined;
							}
						}
						if (reused !== undefined) {
							// F-54: pin a reused dir the moment this walk
							// references it (once per dir per walk), so a later
							// eviction in this same walk cannot delete material
							// a not-yet-returned snapshot is about to hand out.
							const reusedDir = dirname(reused);
							if (!referencedSpoolDirs.has(reusedDir)) pinSpoolDir(reusedDir);
							referencedSpoolDirs.add(reusedDir);
							spilled.set(path, reused);
							spilledHashes.set(
								path,
								fp.startsWith("h:") ? (fp.split(":").at(-1) as string) : (reusedHash as string),
							);
						} else if (!makeSpoolRoom(stat.size, referencedSpoolDirs)) {
							// F-48: aggregate spool bound hit, or the disk is nearly
							// full -- leave uncaptured (restorePaths reports
							// unrestored, fail closed).
							truncated = true;
						} else {
							try {
								if (spoolDir === undefined) {
									// Pinned from birth: a walk running beside this one may evict.
									spoolDir = mkdtempSync(join(tmpdir(), "trex-spool-"));
									referencedSpoolDirs.add(spoolDir);
									pinSpoolDir(spoolDir);
								}
								const dest = join(spoolDir, `${spilled.size}`);
								const copiedHash = await copyFileNoFollowYielding(
									abs,
									dest,
									stat,
									shouldAbortCheck,
								);
								spoolDirBytes.set(
									spoolDir as string,
									(spoolDirBytes.get(spoolDir as string) ?? 0) + stat.size,
								);
								spilled.set(path, dest);
								spilledHashes.set(
									path,
									fp.startsWith("h:") ? (fp.split(":").at(-1) as string) : copiedHash,
								);
								spoolReuse.set(reuseKey, dest);
								// F-46: bound the cross-run reuse map (oldest
								// entries first; files stay until dir eviction).
								while (spoolReuse.size > 5_000) {
									const oldestKey = spoolReuse.keys().next().value;
									if (oldestKey === undefined) break;
									spoolReuse.delete(oldestKey);
								}
								spoolReuseDirs.add(spoolDir);
								// F-49: evict oldest unpinned dirs (loop until
								// bounded). Pins + this walk's referenced dirs
								// protect live material; spoolReuse-map
								// references alone must not retain a dir for
								// the process life -- eviction drops those
								// map entries so a later snapshot recopies.
								while (spoolReuseDirs.size > 8 && evictOldestSpoolDir(referencedSpoolDirs)) {
									// Each pass drops one.
								}
							} catch {
								truncated = true; /* F-52: failed spill copy leaves the file uncaptured, so audits fail closed instead of passing unverified content */
							}
						}
					}
				} else {
					fingerprints.set(
						path,
						`o:${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
					);
				}
			} catch (error) {
				if (error instanceof SnapshotAborted) {
					truncated = true;
					return;
				}
				fingerprints.set(path, "unreadable");
			}
		}
	};
	await walk("");
	// F-52: a truncated walk still records every current path name (cheap,
	// no hashing) so restore can delete beyond-frontier creations while
	// sparing pre-existing paths it merely never fingerprinted.
	let enumerationTruncated = false;
	let fillInComplete = false;
	// F-45: abort during the fingerprint walk skips the fill-in below, so
	// seenPaths stays frontier-only -- that IS an incomplete enumeration.
	if (truncated && opts.signal?.aborted) enumerationTruncated = true;
	if (truncated && !opts.signal?.aborted) {
		try {
			// F-47: the fill-in gets a FRESH deadline (caller abort still
			// honoured above): reusing the snapshot's already-expired
			// deadline returned immediately, leaving seenPaths
			// frontier-only so restore deleted pre-existing files.
			const enumerated = await enumeratePaths(
				root,
				1_000_000,
				256,
				opts.signal,
				Date.now() + SNAPSHOT_DEADLINE_MS,
			);
			for (const p of enumerated.paths) seenPaths.add(p);
			if (enumerated.truncated) {
				truncated = true;
				enumerationTruncated = true;
			}
			for (const d of enumerated.unreadableDirs) {
				if (!unreadableDirs.includes(d)) unreadableDirs.push(d);
				truncated = true;
				enumerationTruncated = true;
			}
			if (!enumerated.truncated && enumerated.unreadableDirs.length === 0) fillInComplete = true;
		} catch {
			enumerationTruncated = true;
		}
	}
	// F-49: ANY truncated walk whose enumeration fill-in did not
	// complete cleanly (caller abort in walk or fill-in, deadline in
	// both, early return) is an incomplete enumeration. Marking it
	// here -- not only on signal abort -- stops restorePaths treating
	// rescan extras from a truncated after-snapshot as proven
	// creations and deleting pre-existing beyond-frontier paths.
	if (truncated && !fillInComplete) enumerationTruncated = true;
	return {
		fingerprints,
		contents,
		spilled,
		spilledHashes,
		seenPaths,
		unreadableDirs,
		...(spoolDir ? { spoolDir } : {}),
		truncated,
		...(enumerationTruncated ? { enumerationTruncated: true } : {}),
	};
}

/** Added/modified/deleted paths between two snapshots, sorted. */
/**
 * The credential audit resets a file's atime with utimes, which also advances its ctime. When the
 * file is part of the audited tree (the checkout's own .git/config) the baseline was captured
 * before the reset, so the driver's own touch read as a fixer edit and refused an honest fix.
 * Only the ctime moves, and only if nothing else moved it since the capture: mode and content
 * hash stay as captured, so a real change is still seen.
 */
function adoptOwnCtime(
	baseline: TreeSnapshot,
	root: string,
	file: string,
	before: number,
	after: number,
): void {
	const path = relative(root, file);
	const [kind, mode, ctime, hash] = baseline.fingerprints.get(path)?.split(":") ?? [];
	if (kind === "h" && ctime === String(before))
		baseline.fingerprints.set(path, `h:${mode}:${after}:${hash}`);
}

function changedSince(before: TreeSnapshot, after: TreeSnapshot): string[] {
	const changed: string[] = [];
	// Review F-46: truncation is tracked only by snapshot.truncated --
	// no sentinel fingerprint key, which would collide with a real
	// root-level path literally named "<truncated>".
	const truncated =
		before.truncated ||
		after.truncated ||
		before.enumerationTruncated === true ||
		after.enumerationTruncated === true;
	const keys = new Set<string>([
		...before.fingerprints.keys(),
		...after.fingerprints.keys(),
		...(before.seenPaths ?? []),
		...(after.seenPaths ?? []),
		...(before.unreadableDirs ?? []).filter((d) => d !== "."),
		...(after.unreadableDirs ?? []).filter((d) => d !== "."),
	]);
	for (const path of keys) {
		const b = before.fingerprints.get(path);
		const a = after.fingerprints.get(path);
		// F-45: on truncation only a path fingerprinted identically in BOTH
		// snapshots is proven unchanged; seen-but-unfingerprinted paths
		// (beyond-frontier edits/creations/deletions) are changed.
		// F-49: alias children under a link:-fingerprinted ancestor are
		// never fingerprinted by design -- not changes.
		const segs = path.split("/");
		let underLinkAncestor = false;
		for (let idx = 1; idx < segs.length; idx += 1) {
			const anc = segs.slice(0, idx).join("/");
			if (
				before.fingerprints.get(anc)?.startsWith("link:") ||
				after.fingerprints.get(anc)?.startsWith("link:")
			) {
				underLinkAncestor = true;
				break;
			}
		}
		if (b === undefined && a === undefined && underLinkAncestor) continue;
		const unreadable =
			(before.unreadableDirs ?? []).includes(path) || (after.unreadableDirs ?? []).includes(path);
		// F-47: on truncation a path merely seen-but-unfingerprinted in both
		// snapshots is NOT proven changed (beyond-frontier pre-existing files
		// must be spared, not deleted via restorePaths' seenPaths branch).
		// Only a presence difference (seen/fingerprinted on exactly one side)
		// or differing fingerprints prove a change.
		// F-45: seen-but-unfingerprinted in BOTH snapshots is unverifiable
		// (beyond-frontier edit invisible) even if neither snapshot flags
		// truncation -- fail closed as changed. Link-ancestor children
		// already continued above.
		if (
			b === undefined &&
			a === undefined &&
			!unreadable &&
			(before.seenPaths?.has(path) ?? false) &&
			(after.seenPaths?.has(path) ?? false)
		) {
			changed.push(path);
			continue;
		}
		if (truncated && !unreadable) {
			const beforeSeen = b !== undefined || (before.seenPaths?.has(path) ?? false);
			const afterSeen = a !== undefined || (after.seenPaths?.has(path) ?? false);
			if (beforeSeen && afterSeen) {
				// F-45: seen-but-unfingerprinted in both (or only one) under truncation is unverifiable -- changed, never proven unchanged.
				if (b !== a || b === undefined) changed.push(path);
			} else if (beforeSeen !== afterSeen) changed.push(path);
			continue;
		}
		if (unreadable || b !== a) changed.push(path);
	}
	return changed.sort();
}

/** Writes a sandboxed run may legitimately make: its required artifacts.
 * F-23: a required artifact that is itself a harness/test file is NEVER
 * an allowed write - sandbox writes to it quarantine like any tamper.
 * F-33: ancestor dirs of an artifact (pre-created parents) are allowed.
 * F-30: writes UNDER an artifact are allowed only when the baseline
 * snapshot recorded that artifact as a directory -- a planted stub under
 * a writable ancestor bind is not a legitimate artifact write. */
function isAllowedRunWrite(
	path: string,
	requiredArtifacts: readonly string[],
	before?: TreeSnapshot,
): boolean {
	if (isForbiddenRequiredArtifact(path) || isForbiddenFixerFile(path)) return false;
	// F-48: an explicitly required artifact (or a path under/above it)
	// is an allowed write even when its name contains a harness word.
	const artifactAllowed = requiredArtifacts.some((artifact) => {
		if (isForbiddenRequiredArtifact(artifact)) return false;
		const base = artifact.replace(/\/$/, "");
		if (path === base || base.startsWith(`${path}/`) || path.startsWith(`${base}/`)) return true;
		return false;
	});
	if (artifactAllowed) {
		// Under-artifact writes still require a dir/new baseline (below).
		const underArtifact = requiredArtifacts.some((a) =>
			path.startsWith(`${a.replace(/\/$/, "")}/`),
		);
		if (!underArtifact) {
			const exactArtifact = requiredArtifacts.some((a) => path === a.replace(/\/$/, ""));
			if (!exactArtifact) return true; // ancestor dir of an artifact
			// F-51: exact-artifact exemption only for a NEW artifact (or a
			// baseline dir) -- overwriting an existing file/link artifact
			// is a tamper write, never an allowed kept write.
			const fpExact = before?.fingerprints.get(path);
			if (before === undefined || fpExact === undefined || fpExact.startsWith("d:")) return true;
		}
	}
	if (isTestHarnessFile(path) && !artifactAllowed) return false;
	return requiredArtifacts.some((artifact) => {
		const base = artifact.replace(/\/$/, "");
		if (path === base) {
			const fp = before?.fingerprints.get(base);
			return before === undefined || fp === undefined || fp.startsWith("d:");
		}
		if (base.startsWith(`${path}/`)) return true;
		if (path.startsWith(`${base}/`)) {
			// F-34: a newly created directory artifact (absent in baseline)
			// is allowed like a baseline d: artifact; a baseline file/link
			// artifact never legitimises writes underneath it.
			const fp = before?.fingerprints.get(base);
			return fp === undefined || fp.startsWith("d:");
		}
		return false;
	});
}

/** F-45/F-46: an exact required artifact, or an ancestor directory that
 * must survive so restoring it cannot recursively delete the artifact. */
function isKeptArtifactPath(path: string, requiredArtifacts: readonly string[]): boolean {
	if (isForbiddenRequiredArtifact(path) || isForbiddenFixerFile(path)) return false;
	return requiredArtifacts.some((artifact) => {
		if (isForbiddenRequiredArtifact(artifact)) return false;
		const base = artifact.replace(/\/+$/, "");
		return path === base || base.startsWith(`${path}/`);
	});
}

const FORBIDDEN_FIXER_BASENAMES = new Set([
	"uv.toml",
	"uv.lock",
	"deno.lock",
	// F-45: build/registry/submodule wiring that fetches or builds code on
	// the next checkout/build when merged (sbt/flake/submodule/rustc
	// runner/pnpm patchedDependencies/npm+yarn registry & script-shell).
	"build.sbt",
	"flake.nix",
	".gitmodules",
	".npmrc",
	".yarnrc.yml",
	".yarnrc.yaml",
	".yarnrc",
	"pnpm-workspace.yaml",
	"pnpm-workspace.yml",
	"package-lock.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"poetry.lock",
	"Pipfile.lock",
	"composer.lock",
	"go.sum",
	"Gemfile.lock",
	"flake.lock",
	"pixi.lock",
	"npm-shrinkwrap.json",
	"conda-lock.yml",
	"conda-lock.yaml",
	"conda-lock.lock",
	// F-39: common test-wiring/build manifests a fixer must never weaken.
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"build.xml",
	"CMakeLists.txt",
	"cmakelists.txt",
	// F-34: Gradle/Maven build wiring + wrapper + CMake presets.
	"settings.gradle",
	"settings.gradle.kts",
	"gradle.properties",
	"gradle-wrapper.properties",
	"gradlew",
	"gradlew.bat",
	"mvnw",
	"mvnw.cmd",
	"CMakePresets.json",
	// F-35: remaining build-wiring class (MSBuild/Meson/Bazel/Ninja).
	"meson.build",
	"meson_options.txt",
	"directory.build.props",
	"directory.build.targets",
	"build.ninja",
	"workspace",
	"workspace.bazel",
	// F-54: Bazel build files -- editing BUILD/BUILD.bazel can drop test targets.
	"build",
	"build.bazel",
	"sconstruct",
	"wscript",
	// F-46: task/make entrypoints execute in CI/build.
	"sitecustomize.py",
	"usercustomize.py",
	"lefthook.yml",
	"lefthook.yaml",
	"taskfile.yml",
	"taskfile.yaml",
	"rakefile",
	"gnumakefile",
	"makefile",
]);

/** Files a fixer must never edit (F-31): test-harness files (isTestHarnessFile), anything under node_modules/ or .git/ (including .git/hooks and .git/config), lockfiles, and credential-shaped files. A patch touching these is refused and restored, never trusted via a clean recheck. */
export function isForbiddenFixerFile(path: string): boolean {
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
	const segments = normalized.split("/").filter((segment) => segment.length > 0);
	const base = segments[segments.length - 1] ?? normalized;
	if (segments.includes("node_modules") || segments.includes(".git")) return true;
	// F-51: generic lockfile rule (pixi.lock, npm-shrinkwrap.json,
	// conda-lock.yml, any future *lock* shape) -- a fixer edit to a
	// lockfile directs the next install at attacker sources/hashes and
	// must never finish RESOLVED into the collected patch.
	if (
		/\.lock$/i.test(base) ||
		/(?:^|[-_.])lock(?:file)?(?:\.|$)/i.test(base) ||
		/shrinkwrap/i.test(base)
	)
		return true;
	// F-45: .cargo/config.toml sets rustc wrapper/runner executed on build;
	// any .cargo config under the checkout is build wiring, never a fix.
	if (segments.includes(".cargo")) return true;
	// F-46: patches/ patch files are applied by the package manager on the
	// next install/CI after merge (patchedDependencies) -- executable on
	// merge even though sandboxed tests never install. Meson cross/native
	// files likewise configure the build toolchain. Never fixer edits.
	if (segments[0] === "patches") return true; // F-73: only the root patches/ dir is package-manager-applied wiring; nested source dirs named patches (src/patches/*.ts) are ordinary source
	if (/^meson\.(?:cross|native)(?:[._-].*)?$/i.test(base)) return true;
	if (/\.(?:patch|diff)$/i.test(base) && segments.some((s) => /patch/i.test(s))) return true;
	if (
		/^(?:build\.sbt|flake\.nix|\.gitmodules|\.npmrc|\.yarnrc(?:\.ya?ml)?|pnpm-workspace\.ya?ml)$/i.test(
			base,
		)
	)
		return true;
	// F-46: Taskfile/Rakefile/GNUmakefile execute as build/CI tasks.
	if (/^(?:taskfile|rakefile|gnumakefile|makefile)(?:[._-].*)?$/i.test(base)) return true;
	// F-47/F-48: named CI/environment entrypoints execute as CI-token
	// code, incl. hyphenated variants (Jenkinsfile-*, Procfile-dev).
	if (/^(?:procfile|earthfile|jenkinsfile)(?:[._-].*)?$/i.test(base)) return true;
	if (/^\.travis\.ya?ml$/i.test(base) || /^cloudbuild\.ya?ml$/i.test(base)) return true;
	if (/^\.?justfile(?:[._-].*)?$/i.test(base)) return true;
	// F-47: extensionless root entrypoints and root/start/run shell
	// scripts are workflow entrypoints even outside tooling dirs.
	if (
		segments.length === 1 &&
		!/\.[^/]+$/.test(base) &&
		/^(?:release|install|entrypoint|start|run)$/i.test(base)
	)
		return true;
	if (segments.length === 1 && /\.(?:sh|bash|zsh)$/i.test(base)) return true;
	// F-48: shell scripts at ANY depth (foo/bootstrap.sh) and
	// extensionless entrypoints under non-tooling dirs (app/release,
	// app/entrypoint, foo/bootstrap) are executable CI wiring by name.
	if (
		/\.(?:sh|bash|zsh|ps1)$/i.test(base) &&
		(segments.length === 1 ||
			/^(?:tools?|bin|scripts?|ci|\.ci|docker|ops|\.github|\.gitlab|deploy(?:ments?)?|k8s|kubernetes|helm|charts?|terraform)$/i.test(
				segments[0] ?? "",
			) ||
			segments.some((s) => /^(?:scripts?|ci|\.ci|\.github|\.gitlab|workflows?|actions?)$/i.test(s)))
	)
		return true; // F-71(round4): shell scripts forbidden in root/tooling contexts only -- a .sh under ordinary source dirs (src/, lib/) is ordinary source, not CI wiring
	if (
		!/\.[^/]+$/.test(base) &&
		(segments.length === 1 ||
			/^(?:tools?|bin|scripts?|ci|\.ci|docker|ops)$/i.test(segments[0] ?? "")) && // F-73: root/tooling entrypoints only -- nested run/start/setup-named source is ordinary
		/^(?:release|entrypoint|bootstrap|install|start|run|deploy|launch|setup)(?:[._-].*)?$/i.test(
			base,
		)
	)
		return true;
	if (/^(?:start|run)(?:[._-].*)?\.(?:sh|bash|zsh)$/i.test(base)) return true;
	// F-46: extensionless executables under tooling dirs (tools/run, bin/deploy-worker, scripts/ci-run) are CI wiring too.
	if (
		segments[0] !== undefined &&
		/^(?:tools?|bin|scripts?|ci|\.ci|docker|ops)$/i.test(segments[0]) && // F-72: root tooling dirs only; nested src/bin etc. are ordinary source
		!/\.[^/]+$/.test(base)
	)
		return true;
	// Round-2 F-46: CI/deployment wiring a fixer must never rewrite -- a
	// clean recheck must not finish RESOLVED with such an edit in place.
	if (segments.includes(".github") && segments.includes("workflows")) return true;
	// F-47: local GitHub actions, Containerfiles, Helm charts, CI dirs/scripts.
	if (segments.includes(".github") && segments.includes("actions")) return true;
	if (/^containerfile(?:[._-].*)?$/i.test(base)) return true;
	if (/^chart(?:\.lock)?\.ya?ml$/i.test(base)) return true;
	if (
		(segments[0] !== undefined && /^(?:helm|charts?|terraform)$/i.test(segments[0])) ||
		(segments.some((s) => /^(?:helm|charts?|terraform)$/i.test(s)) &&
			/\.(?:ya?ml|tf|tfvars|tpl)$/i.test(base))
	)
		return true; // F-73: root helm/charts/terraform dirs (and wiring files under such a segment at any depth) are forbidden; nested source dirs with those names holding source files are not
	if (
		(segments[0]?.toLowerCase() === "ci" ||
			segments[0]?.toLowerCase() === ".ci" ||
			(segments[0]?.toLowerCase() === "scripts" && segments[1]?.toLowerCase() === "ci")) && // F-72: root ci/.ci/scripts-ci only; src/ci, src/scripts are ordinary source
		/\.(?:sh|bash|zsh|py|ya?ml|mjs|cjs|js|ts)$/i.test(base)
	)
		return true;
	if (segments.includes("scripts") && /\.(?:sh|bash|zsh)$/i.test(base)) return true;
	if (segments.includes(".github") || segments.includes(".gitlab")) return true;
	// F-46 (round 3): a GitHub action definition at ANY depth (incl. a
	// root action.yml/action.yaml) and generic workflow-called wiring
	// outside .github (workflows/ or actions/ dirs, CI/workflow scripts):
	// such files become CI-token code execution on merge, so a fixer edit
	// must never pass merely because it is not under .github/actions.
	if (/^action\.ya?ml$/i.test(base)) return true;
	if (segments.some((s, i) => /^(?:workflows?|actions?)$/i.test(s) && i === 0)) return true; // F-72: root workflows//actions/ dirs only; nested src/actions/*.yaml|ts are ordinary source/data
	if (
		segments[0] !== undefined &&
		/^(?:ci|scripts?)$/i.test(segments[0]) && // F-72: root ci/scripts only
		/\.(?:ya?ml|json|sh|bash|zsh|py|mjs|cjs|js|ts|ps1|rb|pl)$/i.test(base)
	)
		return true;
	if (
		segments.length === 1 &&
		/^(?:workflow|ci)(?:[._-].*)?\.(?:ya?ml|sh|bash|zsh|py|mjs|cjs|js|ts)$/i.test(base)
	)
		return true; // F-73: root-level only -- src/ci.ts / src/workflow.ts are ordinary source
	if (
		/^\.gitlab-ci\.ya?ml$/i.test(base) ||
		/(?:^|[._-])dockerfile(?:[._-].*)?$|\.dockerfile$/i.test(base) ||
		/^(?:docker-compose|compose)(?:\..*)?\.ya?ml$/i.test(base) ||
		(segments[0] !== undefined && /^\.?deploy(?:ments?)?$/i.test(segments[0])) ||
		(segments.some((segment) => /^\.?deploy(?:ments?)?$/i.test(segment)) &&
			/\.(?:ya?ml|json|toml|tf|tfvars|tpl|sh|bash|zsh|ps1)$/i.test(base)) || // F-71(round4): root deploy/ dir (any file) and deploy-segment WIRING files at any depth only -- src/deploy/client.ts is ordinary source (F-73 helm/charts pattern)
		/^deploy(?:[._-].*)?\.(?:sh|bash|zsh|py|ya?ml)$/i.test(base) ||
		/^deployment(?:[._-].*)?\.(?:sh|bash|zsh|py|ya?ml)$/i.test(base) ||
		// F-47: remaining CI/deployment wiring classes.
		/^jenkinsfile(?:[._-].*)?$/i.test(base) ||
		/^azure-pipelines(?:\..*)?\.ya?ml$/i.test(base) ||
		/^bitbucket-pipelines\.ya?ml$/i.test(base) ||
		segments.some((segment) => /^\.circleci$/i.test(segment)) ||
		segments.some((segment) => /^\.terraform$/i.test(segment)) ||
		/\.(?:tf|tfvars|tftest\.hcl)$/i.test(base) ||
		/\.tf\.json$/i.test(base) ||
		(segments[0] !== undefined && /^(?:k8s|kubernetes)$/i.test(segments[0])) ||
		(segments.some((segment) => /^(?:k8s|kubernetes)$/i.test(segment)) &&
			/\.(?:ya?ml|json|toml|tf|tfvars|tpl|sh|bash|zsh|ps1)$/i.test(base)) || // F-71(round4): root k8s/ dir and k8s-segment wiring files only -- src/k8s/client.ts is ordinary source
		(/(^|[-_.])(k8s|kubernetes)([-_.]|$)/i.test(base) &&
			/\.(?:ya?ml|json|toml|tf|tfvars|tpl)$/i.test(base)) || // F-71(round4): k8s-word basenames forbidden only for wiring files (k8s.yaml), not source (k8s-client.ts)
		/^(?:install|release|publish|upload)(?:[._-].*)?\.(?:sh|bash|zsh|py|pl|rb|ps1|mjs|cjs|js|ts)$/i.test(
			base,
		) ||
		/^(?:install|release|publish|upload)\.(?:sh|bash|zsh|py|pl|rb|ps1|mjs|cjs|js|ts)$/i.test(
			base,
		) ||
		// F-48: executable scripts under tooling dirs execute in CI on merge.
		(segments[0] !== undefined &&
			/^(?:tools?|bin)$/i.test(segments[0]) && // F-72: root tools/bin only; src/bin/cli.ts is ordinary source
			/\.(?:sh|bash|zsh|py|pl|rb|ps1|mjs|cjs|js|ts)$/i.test(base)) ||
		// F-45: workflow-invoked build/entrypoint scripts at any depth
		// (root build.sh, docker/entrypoint.sh, ops/build.sh) execute in CI.
		/^(?:build|entrypoint)(?:[._-].*)?\.(?:sh|bash|zsh|py|pl|rb|ps1|mjs|cjs|js|ts)$/i.test(base) ||
		(/^(?:docker|ops)$/i.test(segments[0] ?? "") && // F-73: root docker/ops only -- src/docker/client.ts is ordinary source
			/\.(?:sh|bash|zsh|py|pl|rb|ps1|mjs|cjs|js|ts)$/i.test(base))
	)
		return true;
	// F-47: canonical executable config-as-code files are code execution
	// in CI/lint/install (pnpmfile.cjs runs on pnpm install, eslint.config.js
	// on lint) -- a fixer edit to either must never pass the audit.
	if (/^pnpmfile(?:[._-].*)?$/i.test(base)) return true;
	if (
		/^(?:eslint\.config(?:\..*)?|\.eslintrc(?:\..*)?|commitlint\.config(?:\..*)?|\.commitlintrc(?:\..*)?|lint-staged\.config(?:\..*)?|\.lintstagedrc(?:\..*)?|prettier\.config(?:\..*)?|\.prettierrc(?:\..*)?|release\.config(?:\..*)?|\.releaserc(?:\..*)?|semantic-release(?:\..*)?)$/i.test(
			base,
		)
	)
		return true;
	if (segments.includes(".husky")) return true;
	if (segments.includes(".buildkite")) return true;
	if (/^\.(?:drone|woodpecker)\.ya?ml$/i.test(base) || /^noxfile\.py$/i.test(base)) return true;
	if (/^(?:fastfile|podfile|dangerfile)$/i.test(base)) return true;
	if (/^(?:gruntfile|gulpfile)(?:\..*)?$/i.test(base)) return true;
	if (/^(?:turbo|nx)\.json$/i.test(base) || /^\.pre-commit-config\.ya?ml$/i.test(base)) return true;
	if (FORBIDDEN_FIXER_BASENAMES.has(base)) return true;
	// F-34: .env, .env.*, *.env (prod.env), .envrc and *.envrc (app.envrc).
	if (
		/^(?:\.env(?:\.|$)|.*\.env$|.*\.envrc$)/i.test(base) ||
		/\.(pem|key|p12|pfx|keystore)$/i.test(base)
	)
		return true;
	if (/\.(csproj|fsproj|vbproj|vcxproj|props|targets|sln|nuspec)$/i.test(base)) return true;
	if (FORBIDDEN_FIXER_BASENAMES.has(base.toLowerCase())) return true;
	return isTestHarnessFile(path);
}

function classify(
	result: SandboxedRunResult,
	check: TrexRepoCheck,
	input: TrexLoopInput,
	baseline?: TreeSnapshot,
	after?: TreeSnapshot,
): CheckClassification {
	const output = outputOf(result);
	// F-33: keep full output (bounded by the runner's per-stream cap) so
	// per-error trace excerpts can quote errors beyond the first 2000 chars.
	const excerpt = output;
	const cap = input.config.sandbox.maxOutputBytes;
	// F-21: byte lengths, not JS string lengths.
	const truncated =
		result.outputExceeded === true ||
		Buffer.byteLength(result.stdout, "utf8") > cap ||
		Buffer.byteLength(result.stderr, "utf8") > cap;
	// F-57: in gate mode a run whose memory budget could not be enforced
	// (/proc enumeration failed) must never mint a false clean.
	const memoryUnenforced = input.config.mode === "gate" && result.memoryEnumerationFailed === true;
	const budgetKilled =
		result.timedOut ||
		result.aborted === true ||
		result.memoryExceeded ||
		result.outputExceeded === true ||
		truncated ||
		memoryUnenforced;
	// F-18: ENV_GAP only from trusted runner metadata (spawnFailed /
	// host-preflight execFailed), and never when a budget/signal kill
	// explains the failure. PR-controlled stdout/stderr text (e.g. a
	// forged "bwrap: execvp ..." line + exit 127) is scored, not trusted:
	// no output-text check here can mint an unscored ENV_GAP. F-54: a
	// self-SIGKILL arrives as a signal (the sandbox reporter sees it), so it
	// is scored as a signal termination, never an env gap.
	if (result.execFailed && result.exitCode === 127 && !budgetKilled && !result.signal) {
		return { kind: "env-gap", result, excerpt };
	}
	const checker =
		input.artifactChecker ??
		((cwd: string, paths: readonly string[]) =>
			paths.filter((path) => existsSync(join(cwd, path))));
	const found = new Set(checker(input.cwd, check.requiredArtifacts));
	// F-45: an artifact absent in baseline that is only an empty file in
	// after (runner placeholder or empty touch) does not count as produced.
	const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
	const missing = check.requiredArtifacts.filter((artifact) => {
		if (isForbiddenRequiredArtifact(artifact)) return true;
		if (!found.has(artifact)) return true;
		// Round-2 F-47: a caller-injected checker saying "exists" is NOT
		// authoritative over the empty-file/symlink/kind checks below --
		// an existence-only checker must not let a pre-existing empty
		// stub or planted symlink satisfy requiredArtifacts. A scripted/
		// fake runner that never touches the real fs still passes: its
		// artifacts have no fingerprint and the lstat below misses
		// (caught), so nothing is reclassified missing.
		const key = artifact.replace(/\/+$/, "");
		// F-52: a truncated baseline may not have fingerprinted the artifact
		// yet seen it during enumeration; seenPaths counts as pre-existing.
		// F-50: without a baseline (or with an injected checker) pre-existence
		// is unverifiable, so the empty/link/kind checks below still run --
		// a pre-existing empty stub must not mint a false clean.
		// F-47: no existedBefore shortcut -- a pre-existing empty stub or
		// planted symlink must still fail the empty/link/kind checks below
		// on every real (baselined) run.
		void baseline;
		const fp = after?.fingerprints.get(key);
		if (fp?.endsWith(`:${EMPTY_SHA}`)) return true;
		// F-45: meta fingerprints (`m:...`, >16MiB or drift) carry size, not
		// hash; an empty file is not produced regardless of fingerprint form,
		// including a drift-kept runner placeholder cleanup left behind.
		if (fp?.startsWith("m:") && Number(fp.split(":")[2]) === 0) return true;
		// F-46: a newly appearing artifact must be a real object of the
		// expected kind -- a symlink to a pre-existing file/dir, or a
		// directory standing in for a file artifact, is not production.
		if (fp?.startsWith("link:")) return true;
		const base = key.split("/").pop() ?? key;
		const knownDir = new Set([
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
		// F-47: kind from the after-snapshot fingerprint when available
		// (d: = directory, any other fingerprint = file), like
		// writableSpecsFor; name/slash inference is only the fallback for
		// fingerprint-less (injected-checker) runs.
		// F-48: expected kind comes from baseline/config, never the
		// attacker-controlled after fingerprint (which would bless a
		// wrong-kind plant); name/slash inference is only the fallback
		// when the baseline has no fingerprint for the artifact.
		const baselineFp = baseline?.fingerprints.get(key);
		const expectedDir = baselineFp
			? baselineFp.startsWith("d:")
			: artifact.endsWith("/") || knownDir.has(base.toLowerCase());
		try {
			const st = lstatSync(join(input.cwd, key));
			if (st.isSymbolicLink()) return true;
			// F-46: an empty directory is not produced either -- the sandbox
			// runner pre-creates the exact directory artifact to bind it
			// writable, so an untouched placeholder must not pass as produced
			// (mirrors the empty-file check for file artifacts).
			if (
				expectedDir
					? !st.isDirectory() || readdirSync(join(input.cwd, key)).length === 0
					: !st.isFile() || st.size === 0
			)
				return true;
		} catch {
			/* absent: found-set already handled existence */
		}
		return false;
	});
	// F-47: an exit-0 run that prints literal error/failure lines is not
	// clean -- consult extracted errors before minting clean.
	const extractedErrors = extractErrors(output, check.command);
	if (
		result.exitCode === 0 &&
		!result.signal &&
		!result.timedOut &&
		!result.memoryExceeded &&
		!result.outputExceeded &&
		!truncated &&
		!memoryUnenforced &&
		missing.length === 0 &&
		extractedErrors.length === 0
	) {
		return { kind: "clean", result };
	}
	const errors = extractedErrors;
	// Missing artifacts only indict an otherwise-clean run; on a
	// failed/killed run they are a consequence, not a separate error.
	// F-56: aborted/truncated runs are excluded too -- their missing
	// artifacts must not persist as scored errors on the abort path.
	if (
		result.exitCode === 0 &&
		!result.signal &&
		!result.timedOut &&
		!result.memoryExceeded &&
		!result.outputExceeded &&
		result.aborted !== true &&
		!truncated &&
		!memoryUnenforced
	) {
		for (const artifact of missing) errors.push(missingArtifactError(artifact, check.command));
	}
	if (result.timedOut) {
		errors.push(
			syntheticError(
				`error: runtime check timed out after ${input.config.sandbox.timeoutMs}ms`,
				check.command,
			),
		);
	}
	if (result.aborted === true) {
		errors.push(syntheticError("error: runtime check aborted via AbortSignal", check.command));
	}
	if (result.memoryExceeded) {
		errors.push(
			syntheticError(
				`error: runtime check exceeded the ${input.config.sandbox.maxMemoryMb}MiB memory budget`,
				check.command,
			),
		);
	}
	if (memoryUnenforced) {
		errors.push(
			syntheticError(
				"error: runtime check memory budget could not be enforced (process enumeration failed)",
				check.command,
			),
		);
	}
	if (result.outputExceeded || truncated) {
		errors.push(
			syntheticError(
				`error: runtime check output exceeded the ${cap}-byte per-stream cap; output truncated and later error lines may be lost`,
				check.command,
			),
		);
	}
	// A budget kill already produced its timeout/memory/output error
	// above; killGroup()'s SIGKILL must not add a second scored signal
	// error for the same failure (it would double gateContribution).
	if (result.signal && !budgetKilled) {
		errors.push(
			syntheticError(
				`error: runtime check terminated by signal ${result.signal} (exitCode null)`,
				check.command,
			),
		);
	}
	if (errors.length === 0) {
		errors.push(
			syntheticError(
				`error: runtime check exited ${String(result.exitCode)} with no error lines`,
				check.command,
			),
		);
	}
	// F-49: dedupe by stable ID (first occurrence wins) so PR-controlled
	// output repeating a synthetic line cannot double-count.
	const dedupedErrors = errors.filter(
		(error, index) => errors.findIndex((other) => other.id === error.id) === index,
	);
	errors.length = 0;
	errors.push(...dedupedErrors);
	return { kind: "errors", result, excerpt, errors };
}

/** Runs the full TREX loop for one PR and returns its artefact. Never throws for check outcomes. */
export async function runTrexLoop(input: TrexLoopInput): Promise<TrexLoopArtefact> {
	trexEnsureNativeTaskBaseline(); // F-71 (round 4): capture the native-task/timer-handle baseline at first loop entry, before any fixer round can arm a dormant timer/thread that a later first-call baseline would adopt as trusted
	const { config } = input;
	const now = input.now ?? Date.now;
	const roundBudget = Math.max(
		0,
		Math.min(config.maxFixerRounds, input.roundBudget ?? config.maxFixerRounds),
	);
	const transitions: TrexTransition[] = [];
	// Read once, before any fixer session, so a session cannot swap it.
	const readHostNetFile =
		input.readHostNetFile ?? ((path: string): string => readFileSync(path, "utf8"));
	const rounds: TrexRoundRecord[] = [];
	const errorsById = new Map<string, TrexError>();
	const fixerInputs: FixerSessionInput[] = [];
	const fixerResults: FixerResult[] = [];
	// W6: assembled at most once per run, at the first fixer session.
	let kbContext: TrexKbContext | undefined;
	let kbAssembled = false;
	let state: TrexLoopState | "START" = "START";
	let labels: readonly string[] = [];
	let comment: { body: string } | undefined;
	let roundsConsumed = 0;
	// F-33: this run's snapshots only -- finish() releases exactly these
	// (contents + own spool dir), never another loop's restore material.
	const runSnapshots: TreeSnapshot[] = [];
	const snap = async (opts: { captureContents?: boolean } = {}): Promise<TreeSnapshot> => {
		const s = await snapshotTree(input.cwd, { ...opts, signal: input.signal });
		runSnapshots.push(s);
		// F-49: pin every spool dir this snapshot references so concurrent
		// eviction cannot delete material a later restore still needs.
		// F-54: the walk pins each dir once, its own and reused ones, which
		// balances releaseSnapshot's single unpin per dir.
		return s;
	};
	const releaseSnapshot = (s: TreeSnapshot): void => {
		const dirs = new Set<string>();
		if (s.spoolDir) dirs.add(s.spoolDir);
		for (const spill of s.spilled.values()) dirs.add(dirname(spill));
		for (const d of dirs) unpinSpoolDir(d);
		// F-49: releasing can make a cached dir evictable -- bound retained
		// spool dirs here too, not only on the next copy insertion.
		while (spoolReuseDirs.size > 8 && evictOldestSpoolDir()) {
			// Each pass drops one.
		}
		s.contents.clear();
		s.spilled.clear();
		s.fingerprints.clear();
		if (s.spoolDir !== undefined && !spoolReuseDirs.has(s.spoolDir)) {
			spoolDirBytes.delete(s.spoolDir);
			try {
				rmSync(s.spoolDir, { recursive: true, force: true });
			} catch {
				/* best-effort */
			}
		}
	};
	// Review F-48: release a superseded snapshot once its audit/restore
	// window has passed (and forget it, so finish() cannot unpin twice)
	// instead of retaining every capture until finish().
	const releaseAndForget = (s: TreeSnapshot): void => {
		const at = runSnapshots.indexOf(s);
		if (at < 0) return;
		runSnapshots.splice(at, 1);
		releaseSnapshot(s);
	};
	// F-31: when truncated, restore every baseline-known path (unseen
	// beyond-frontier edits to known files are undone), not just visible diffs.
	const restoreSet = (
		before: TreeSnapshot,
		changed: readonly string[],
		truncated: boolean,
	): string[] => {
		if (!truncated && !before.enumerationTruncated) return [...changed];
		const restored = new Set(before.fingerprints.keys());
		for (const path of changed) restored.add(path);
		// F-45: merely-enumerated beyond-frontier paths are audited too -- restorePaths spares+reports them unrestored (no captured bytes), so finish() quarantines instead of re-baselining an unverifiable edit.
		for (const path of before.seenPaths ?? []) restored.add(path);
		// F-49: do NOT add every baseline-enumerated path here -- changedSince
		// already includes seen-but-unfingerprinted paths under truncation,
		// and restorePaths deletes/reports those it is actually given.
		// Adding all of seenPaths would delete unchanged pre-existing
		// beyond-frontier files on every truncated run.
		// Round-2 F-50: beyond-frontier paths have no fingerprint in
		// either snapshot, so changedSince cannot see edits to them.
		// Do not spare paths merely because the baseline walk enumerated
		// them (before.seenPaths): an edit to a pre-existing
		// beyond-frontier file would otherwise survive this restore and
		// remain in the shared checkout. Restoring every enumerated
		// unfingerprinted path (delete via restorePaths) removes both
		// creations and such edits; with no captured bytes there is no
		// byte-exact restore available for them.
		// F-46: do NOT add merely-enumerated unfingerprinted paths for
		// deletion -- beyond the walk frontier they may be pre-existing
		// tracked files with no captured contents (baseline seenPaths is
		// itself frontier-truncated), and restorePaths would delete them
		// instead of restoring. Only baseline-fingerprinted paths (above,
		// restorable) and visible diffs (changed, incl. creations the
		// after-snapshot fingerprinted) are restored; the truncated run
		// is already quarantined UNRESOLVED by callers.
		return [...restored];
	};

	const transition = (to: TrexLoopState, detail?: string): void => {
		transitions.push({
			from: state,
			to,
			at: new Date(now()).toISOString(),
			...(detail !== undefined ? { detail } : {}),
		});
		state = to;
	};

	// F-47: captured once before the FIRST fixer session, reused on every
	// re-audit/round/stability sweep and in finish() -- never refreshed
	// (a fresh set would exempt helpers spawned in an earlier window).
	let firstFixerPidsBefore: Map<number, string> | undefined;
	let finishAuditFingerprints: Map<string, string> | undefined;
	const finish = async (
		outcome: TrexLoopOutcome,
		unresolved: readonly TrexError[],
	): Promise<TrexLoopArtefact> => {
		let killSurvivors = false;
		let finishPlantUnrestored = false;
		if (firstFixerPidsBefore) {
			// F-48: last kill inside the loop, after every audit/restore --
			// no fixer descendant may outlive artefact resolution into the
			// caller's redact/write gap; survivors quarantine fail-closed.
			try {
				killSurvivors = killFixerSpawnedProcesses(firstFixerPidsBefore);
			} catch {
				killSurvivors = true;
			}
			// F-59: fixer finish() clears this cwd's persistent evidence
			// (in-memory seen + quarantine marker still gate this run).
			clearTrexPersistentUnattributedEvidence(input.cwd);
		} else {
			// F-49: a no-fixer round clears stale snapshot/cwd/owned/digest
			// state from an earlier round in this process.
			if (
				fixerUnattributedSeen.size === 0 &&
				fixerOwnedPids.size === 0 &&
				!hasPersistentUnattributedEvidence(input.cwd)
			) {
				lastFixerPidsBefore = undefined;
				fixerWindowCwd = undefined;
				fixerOwnedPids.clear();
				fixerUnattributedSeen.clear();
			} // F-70: preserve in-memory owned/unattributed evidence from an earlier fixer window; a no-fixer finish never erases it
			lastFinishTreeDigest = undefined;
			lastFinishDigestUnavailable = undefined;
			// F-60: reconcile persistent state too -- a stale finish-digest /
			// unavailable record from an earlier process must not survive a
			// later clean no-fixer run (the fresh capture below re-persists).
			deleteTrexPersistent(input.cwd, "finish-digest");
			deleteTrexPersistent(input.cwd, "digest-unavailable");
			// F-61: a clean no-fixer settle expires prior unattributed evidence.
			if (fixerUnattributedSeen.size === 0 && fixerOwnedPids.size === 0)
				clearTrexPersistentUnattributedEvidence();
			else {
				lastFinishDigestUnavailable = { cwd: input.cwd };
				persistTrexDigestUnavailable(input.cwd);
			} // F-70: a clean/NOT_RUNNABLE no-fixer finish must not erase unattributed/owned evidence from an earlier fixer window in this process
		}
		if (killSurvivors) unrestoredRestoreRoots.add(input.cwd);
		const runHasUnrestored =
			unrestoredRestoreRoots.delete(input.cwd) ||
			(() => {
				try {
					return unrestoredRestoreRoots.delete(realpathSync(input.cwd));
				} catch {
					return false;
				}
			})();
		if (runHasUnrestored) {
			unrestoredTrexCwds.add(input.cwd);
			writeTrexQuarantineMarker(input.cwd);
		}
		// F-49 (round 6): capture the finish-time digest from the latest
		// snapshot before releasing it (same format as trexTreeDigest).
		try {
			// F-47: fresh post-restore snapshot of the final tree -- the last
			// retained snapshot is pre-restore (allowed writes since restored,
			// dir mtimes changed), so its digest mismatches a fresh trexTreeDigest.
			const fresh = await snap();
			// F-53: audit the final snapshot instead of absorbing it -- vs the last audited baseline (stability audit) and a settle re-snapshot after a final kill sweep. Any plant landing between them makes the digest unavailable + quarantines, never a trusted baseline.
			let planted: string[] = [];
			if (finishAuditFingerprints) {
				const keys = new Set([...finishAuditFingerprints.keys(), ...fresh.fingerprints.keys()]);
				planted = [...keys].filter(
					(p) => finishAuditFingerprints?.get(p) !== fresh.fingerprints.get(p),
				);
			}
			try {
				if (!firstFixerPidsBefore) {
					if (
						killFixerSpawnedProcesses(new Map()) &&
						fixerUnattributedSeen.size + fixerOwnedPids.size > 0
					)
						planted.push("<unattributed-evidence>");
				} else killFixerSpawnedProcesses(firstFixerPidsBefore); // F-70: preserved unattributed evidence fails the finish sweep closed instead of minting a trusted digest
			} catch {
				planted = [...planted, "<survivor-sweep-failed>"];
			}
			const settled = await snap();
			for (const p of new Set([...fresh.fingerprints.keys(), ...settled.fingerprints.keys()]))
				if (fresh.fingerprints.get(p) !== settled.fingerprints.get(p) && !planted.includes(p))
					planted.push(p);
			releaseAndForget(settled);
			if (planted.length > 0 || fresh.truncated || fresh.enumerationTruncated) {
				lastFinishTreeDigest = undefined;
				lastFinishDigestUnavailable = { cwd: input.cwd };
				persistTrexDigestUnavailable(input.cwd);
				if (planted.length > 0) {
					finishPlantUnrestored = true;
					unrestoredTrexCwds.add(input.cwd);
					writeTrexQuarantineMarker(input.cwd);
				}
			} else if (
				fixerUnattributedSeen.size === 0 &&
				fixerOwnedPids.size === 0 &&
				!hasPersistentUnattributedEvidence(input.cwd) &&
				!unrestoredTrexCwds.has(input.cwd) &&
				!trexQuarantineMarkerExists(input.cwd) &&
				!killSurvivors &&
				planted.length === 0 &&
				trexDriverThreadsClean()
			) {
				// F-72: a fixer-ran UNRESOLVED/RECURRED finish with a stable, plant-free, survivor-free audited tree mints a trusted digest too -- otherwise muse-ci trexSafeToCollectPatch('pre') refuses every non-resolved fix. F-69: quarantine/unrestored still never mints.
				// F-61: fixer-ran finishes without an audited baseline fall to else (unavailable) below -- fresh-vs-settled stability alone never mints a trusted digest that muse-ci adopts as git-surface baseline.
				if (!fresh.truncated && !fresh.enumerationTruncated) {
					const digest = digestSnapshot(input.cwd, fresh.fingerprints, false);
					lastFinishTreeDigest = { cwd: input.cwd, digest };
					lastFinishDigestUnavailable = undefined;
					persistTrexFinishDigest(input.cwd, digest);
				} else {
					lastFinishTreeDigest = undefined;
					lastFinishDigestUnavailable = { cwd: input.cwd };
					persistTrexDigestUnavailable(input.cwd);
				}
			} else {
				// F-61: unaudited fixer finish -- fail closed, no trusted baseline.
				lastFinishTreeDigest = undefined;
				lastFinishDigestUnavailable = { cwd: input.cwd };
				persistTrexDigestUnavailable(input.cwd);
			}
		} catch {
			lastFinishTreeDigest = undefined;
			lastFinishDigestUnavailable = { cwd: input.cwd };
			persistTrexDigestUnavailable(input.cwd);
		}
		for (const s of runSnapshots) releaseSnapshot(s);
		runSnapshots.length = 0;
		// F-49: ENV_GAP is never scored -- on every path (initial or recheck),
		// even in gate mode, it contributes no findings and no gate points.
		// Prior errors stay recorded in `errors` below, unscored.
		const findings = outcome === "ENV_GAP" ? [] : toScoredFindings(unresolved, config.mode);
		// The COMMENT-stage body is built with outcome ERRORS_FOUND;
		// every terminal path must report the artefact's actual outcome.
		const finalComment =
			comment !== undefined
				? {
						body: comment.body.replace(/^(Outcome: \*\*)[^*]+(\*\* · advisory)/m, `$1${outcome}$2`),
					}
				: undefined;
		return {
			kind: "trex-loop-run",
			version: 1,
			repo: input.repo,
			...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
			mode: config.mode,
			advisory: config.mode === "advisory",
			vacuityCaveat: TREX_VACUITY_CAVEAT,
			outcome,
			transitions,
			rounds,
			// F-52: ENV_GAP errors contract is empty on every path (initial
			// and recheck) so errors.length never mis-scores an env gap;
			// prior errors survive only in transitions/rounds/comment.
			errors: outcome === "ENV_GAP" ? [] : [...errorsById.values()],
			findings,
			gateContribution: trexGateContribution(findings, config.mode),
			labels,
			...(finalComment !== undefined ? { comment: finalComment } : {}),
			fixerInputs,
			fixerResults,
			...(kbContext !== undefined ? { kbContext } : {}),
			hasUnrestoredPaths: runHasUnrestored || finishPlantUnrestored,
			roundsConsumed,
			roundBudget,
			sandbox: {
				envAllowlist: config.sandbox.envAllowlist,
				commandAllowlist: config.sandbox.commandAllowlist,
				timeoutMs: config.sandbox.timeoutMs,
				maxMemoryMb: config.sandbox.maxMemoryMb,
			},
		};
	};

	try {
		trexEnsureNativeTaskBaseline(); // F-69 (round 3): first-entry native-task baseline (once per process), before any fixer session can create a dormant same-pid thread
		trexSnapshotHostSecretValues(input.cwd);
	} catch {
		/* audit harvest still runs */
	}
	transition("SANDBOX_PREPARE");
	const resolution = resolveRuntimeCheck(config, input.repo);
	if (resolution.state === "not-runnable") {
		transition("NOT_RUNNABLE", resolution.reason);
		return finish("NOT_RUNNABLE", []);
	}
	// F-48: re-validate at loop entry -- a config reaching runTrexLoop directly (not via resolveTrexLoopConfig) must never make a forbidden CI/harness path a kept writable artifact.
	const check = {
		...resolution.check,
		requiredArtifacts: resolution.check.requiredArtifacts.filter(
			(a) => !isForbiddenRequiredArtifact(a),
		),
	};
	// F-46: a prior run left unrestored paths in this cwd; snapshotting now
	// would fingerprint those edits as pristine baseline.
	// F-70: re-check the tree before refusing -- a marker left by an early timeout whose loop later settled clean (digest persisted) clears here instead of wedging direct callers until TTL.
	if (unrestoredTrexCwds.has(input.cwd) || trexQuarantineMarkerExists(input.cwd))
		await trexRevalidateQuarantine(input.cwd);
	if (unrestoredTrexCwds.has(input.cwd) || trexQuarantineMarkerExists(input.cwd)) {
		const tamper = syntheticError(
			"error: prior trex loop left unrestored paths in this checkout; refusing to re-baseline a polluted tree",
			check.command,
		);
		errorsById.set(tamper.id, tamper);
		transition(
			"UNRESOLVED",
			"quarantined: prior run left UNRESTORED paths in shared cwd; refusing to re-baseline",
		);
		return finish("UNRESOLVED", [tamper]);
	}
	// F-46/F-48: typed writable specs -- kind from the baseline snapshot when
	// the artifact existed there, else undefined (runner fallback/slash rule).
	const writableSpecsFor = (baseline?: TreeSnapshot) =>
		check.requiredArtifacts
			.filter((a) => !isForbiddenRequiredArtifact(a))
			.map((artifact) => {
				const path = artifact.replace(/\/+$/, "");
				const fp = baseline?.fingerprints.get(path);
				return {
					path,
					kind: (fp?.startsWith("d:")
						? "directory"
						: fp
							? "file"
							: artifact.endsWith("/")
								? "directory"
								: undefined) as "file" | "directory" | undefined,
				};
			});
	// F-28: documented default is the hardened local sandbox runner
	// (fail-closed inside: refuses without bubblewrap, never bare spawn).
	const runner: TrexCommandRunner = input.runner ?? createSandboxRunner(config.sandbox);
	const buildTracesFor = async (
		errors: readonly TrexError[],
		excerpt: string,
		exitCode: number | null,
	): Promise<TrexTrace[]> => {
		const traces: TrexTrace[] = [];
		for (const error of errors) {
			let codeblock = "";
			try {
				codeblock = input.codeblocks ? await input.codeblocks(error) : "";
			} catch {
				codeblock = "";
			}
			// F-33: per-error excerpt quoting this error's own line (from
			// anywhere in the output) plus following context, capped.
			const lines = excerpt.split("\n");
			const at = lines.findIndex(
				(l) => l.includes(error.line) || (error.line.includes(l.trim()) && l.trim().length > 0),
			);
			const windowText = at >= 0 ? lines.slice(at, at + 4).join("\n") : error.line;
			const excerptForError = `${error.line}\n${windowText}`.slice(0, OUTPUT_EXCERPT_CHARS);
			traces.push({
				errorId: error.id,
				command: check.command.join(" "),
				exitCode,
				stderrExcerpt: excerptForError,
				codeblock,
				line: error.line,
				file: error.file,
			});
		}
		return traces;
	};

	transition("RUNTIME_CHECK");
	// The sandbox binds the checkout writable at /work, so PR code in a
	// run can write files that would persist into the fixer/recheck in
	// the same cwd. Snapshot before the run and diff-audit afterwards:
	// unexpected sandbox writes quarantine the loop (see below) rather
	// than being trusted as part of a fix.
	const beforeInitial = await snap({ captureContents: true });
	let result: SandboxedRunResult;
	try {
		result = await runner(check.command, {
			cwd: input.cwd,
			writablePaths: writableSpecsFor(beforeInitial),
			signal: input.signal,
		});
	} catch (error) {
		// Any runner failure finishes with an artefact (never throws):
		// the caller records loopOutcome + trex-loop JSON from it.
		const detail = error instanceof Error ? error.message : String(error);
		// F-53: a failed/refused run may already have written artifacts.
		let unrestoredCatch: string[] = [];
		try {
			const afterCatch = await snap();
			unrestoredCatch = await restorePaths(
				input.cwd,
				beforeInitial,
				restoreSet(
					beforeInitial,
					changedSince(beforeInitial, afterCatch),
					beforeInitial.truncated || afterCatch.truncated,
				),
			);
		} catch {
			/* best-effort */
		}
		if (error instanceof SandboxRefusal) {
			// F-48: a refusal (e.g. shadow-discovery flood) must not fail
			// open unscored in gate mode; score it as an unresolved error.
			const refusalError = syntheticError(
				`error: runtime check refused by sandbox: ${detail}`,
				check.command,
			);
			errorsById.set(refusalError.id, refusalError);
			transition(
				"UNRESOLVED",
				`sandbox refused initial run: ${detail}; scored as unresolved, not NOT_RUNNABLE${unrestoredCatch.length ? `; UNRESTORED paths left in place: ${unrestoredCatch.join(", ")}` : ""}`,
			);
			return finish("UNRESOLVED", [refusalError]);
		}
		transition(
			"NOT_RUNNABLE",
			`runner failed: ${detail}${unrestoredCatch.length ? `; UNRESTORED paths left in place: ${unrestoredCatch.join(", ")}` : ""}`,
		);
		return finish("NOT_RUNNABLE", []);
	}
	const afterInitialEarly = await snap();
	const classified = classify(result, check, input, beforeInitial, afterInitialEarly);
	releaseAndForget(afterInitialEarly);
	rounds.push({
		round: 0,
		phase: "initial",
		command: check.command.join(" "),
		exitCode: result.exitCode,
		timedOut: result.timedOut,
		outputExcerpt: outputOf(result).slice(0, OUTPUT_EXCERPT_CHARS),
		errorIds: classified.kind === "errors" ? classified.errors.map((error) => error.id) : [],
	});
	const afterInitial = await snap();
	let preFixerSnapshot = afterInitial;
	// Audit EVERY initial outcome (clean/env-gap included), like the
	// recheck path: writes made then loaded mid-run could mask the very
	// errors a clean classification trusts, so quarantine before any
	// clean/env-gap handling.
	const initialChanged = changedSince(beforeInitial, afterInitial);
	// F-31: a truncated snapshot is fail-closed -- every visible change is
	// treated as a tamper write and restored, never trusted as clean.
	const initialTruncated = beforeInitial.truncated || afterInitial.truncated;
	const transientDirsInitial = transientDirTamperPaths(beforeInitial, afterInitial);
	const initialWrites = initialTruncated
		? initialChanged
		: initialChanged.filter(
				(path) =>
					transientDirsInitial.has(path) ||
					!isAllowedRunWrite(path, check.requiredArtifacts, beforeInitial) ||
					// F-47: transient overwrite-and-restore under a writable
					// artifact (hash equal, ctime advanced) is a tamper write.
					isTransientRestore(
						beforeInitial.fingerprints.get(path),
						afterInitial.fingerprints.get(path),
					),
			);
	// F-29: truncated snapshots can hide beyond-frontier edits that compare equal -- fail closed even with no visible diff.
	if (initialWrites.length > 0 || initialTruncated) {
		const tamper = syntheticError(
			`error: runtime check modified the checkout during the initial run (${initialWrites.join(", ")}); refusing to recheck in a sandbox-written tree`,
			check.command,
		);
		if (classified.kind === "errors") {
			for (const error of classified.errors) errorsById.set(error.id, error);
		}
		errorsById.set(tamper.id, tamper);
		// F-29/F-28: restore the tree to its pre-run state and rebuild the
		// comment from the full unresolved set (initial errors + tamper),
		// instead of leaving writes in the host checkout / no comment.
		const unrestoredInitial = await restorePaths(
			input.cwd,
			beforeInitial,
			restoreSet(beforeInitial, initialChanged, initialTruncated),
		);
		const initialUnresolved =
			classified.kind === "errors" ? [...classified.errors, tamper] : [tamper];
		const initialExcerpt =
			classified.kind === "errors"
				? classified.excerpt
				: outputOf(result).slice(0, OUTPUT_EXCERPT_CHARS);
		comment = {
			body: buildTrexCommentBody({
				repo: input.repo,
				prNumber: input.prNumber,
				outcome: "UNRESOLVED",
				traces: await buildTracesFor(
					initialUnresolved,
					`${tamper.line}\n${initialExcerpt}`,
					result.exitCode,
				),
			}),
		};
		transition(
			"UNRESOLVED",
			`sandbox run wrote ${initialWrites.join(", ")} in the checkout; ${unrestoredInitial.length ? `UNRESTORED paths left in place: ${unrestoredInitial.join(", ")}` : "writes restored"}, a recheck in the same tree could be masked by the run's own writes`,
		);
		return finish("UNRESOLVED", initialUnresolved);
	}
	// F-28: an abort landing during the run must not be trusted as clean/env-gap.
	if (
		input.signal?.aborted ||
		(classified.kind === "errors" && classified.result.aborted === true)
	) {
		const unrestoredAbort = await restorePaths(
			input.cwd,
			beforeInitial,
			restoreSet(beforeInitial, initialChanged, initialTruncated),
		);
		if (classified.kind === "errors") {
			for (const error of classified.errors) errorsById.set(error.id, error);
		}
		transition(
			"UNRESOLVED",
			`aborted via AbortSignal during the initial run; refusing to trust its result${unrestoredAbort.length ? `; UNRESTORED paths left in place: ${unrestoredAbort.join(", ")}` : ""}`,
		);
		return finish("UNRESOLVED", classified.kind === "errors" ? classified.errors : []);
	}
	// F-30: restore allowed writes on clean/env-gap paths too, so a sandbox-planted stub under a writable ancestor never persists or becomes the next baseline.
	const allowedInitialWritesNow = initialChanged.filter(
		(p) =>
			isAllowedRunWrite(p, check.requiredArtifacts, beforeInitial) &&
			// F-46: terminal clean/env-gap keeps exact artifacts (and their
			// ancestor dirs) the run produced, like the recheck-clean path.
			!(
				(classified.kind === "clean" || classified.kind === "env-gap") &&
				isKeptArtifactPath(p, check.requiredArtifacts) &&
				// F-72: only an artifact that already existed in the pre-run baseline is kept -- a NEW kept-artifact write is PR-code plant under the writable artifact bind that was never in the reviewed head tree, and keeping it let finish() mint the trusted finish baseline over it and muse-ci collect it into the pushed fix commit. New plants are restored like every other allowed write.
				beforeInitial.fingerprints.has(p)
			),
	);
	if (allowedInitialWritesNow.length > 0) {
		// F-47: a failed restore must quarantine, never re-baseline as pristine.
		const unrestoredAllowed = await restorePaths(input.cwd, beforeInitial, allowedInitialWritesNow);
		if (unrestoredAllowed.length > 0) {
			const tamper = syntheticError(
				`error: allowed initial writes could not be restored (${unrestoredAllowed.join(", ")}); refusing to re-baseline`,
				check.command,
			);
			errorsById.set(tamper.id, tamper);
			if (classified.kind === "errors") for (const e of classified.errors) errorsById.set(e.id, e);
			transition(
				"UNRESOLVED",
				`UNRESTORED allowed initial writes left in place: ${unrestoredAllowed.join(", ")}`,
			);
			return finish(
				"UNRESOLVED",
				classified.kind === "errors" ? [...classified.errors, tamper] : [tamper],
			);
		}
	}
	if (classified.kind === "clean") {
		transition("NO_ERRORS");
		return finish("NO_ERRORS", []);
	}
	if (classified.kind === "env-gap") {
		labels = ["environment-gap"];
		transition(
			"ENV_GAP",
			"missing dependency/service in the sandbox; labelled environment-gap, never scored",
		);
		comment = {
			body: buildTrexCommentBody({
				repo: input.repo,
				prNumber: input.prNumber,
				outcome: "ENV_GAP",
				traces: [],
				labels,
			}),
		};
		return finish("ENV_GAP", []);
	}

	// F-30: do not re-baseline the fixer on artifacts the initial run
	// planted -- restore allowed writes to the pre-run tree first.
	{
		const allowedInitialWrites = initialChanged.filter((p) =>
			isAllowedRunWrite(p, check.requiredArtifacts, beforeInitial),
		);
		if (allowedInitialWrites.length > 0) {
			const unrestoredAllowed = await restorePaths(input.cwd, beforeInitial, allowedInitialWrites);
			if (unrestoredAllowed.length > 0) {
				const tamper = syntheticError(
					`error: allowed initial writes could not be restored (${unrestoredAllowed.join(", ")}); refusing to re-baseline before fixer`,
					check.command,
				);
				errorsById.set(tamper.id, tamper);
				transition(
					"UNRESOLVED",
					`UNRESTORED allowed initial writes left in place: ${unrestoredAllowed.join(", ")}`,
				);
				return finish("UNRESOLVED", [...classified.errors, tamper]);
			}
		}
	}
	transition("ERRORS_FOUND", `${classified.errors.length} distinct error(s)`);
	let current: Extract<CheckClassification, { kind: "errors" }> = classified;
	for (;;) {
		for (const error of current.errors) errorsById.set(error.id, error);
		const seenBefore = new Set(errorsById.keys());

		transition("TRACE", "literal sandbox output quoted beside the offending codeblock");
		const traces = await buildTracesFor(current.errors, current.excerpt, current.result.exitCode);

		transition("COMMENT", "comment payload built (posting is the host's seam)");
		comment = {
			body: buildTrexCommentBody({
				repo: input.repo,
				prNumber: input.prNumber,
				outcome: "ERRORS_FOUND",
				traces,
			}),
		};

		if (roundsConsumed >= roundBudget) {
			transition("UNRESOLVED", "shared round budget exhausted before a fixer round could run");
			return finish("UNRESOLVED", current.errors);
		}

		if (input.kbAccess !== undefined && !kbAssembled) {
			kbAssembled = true;
			const files = [
				...new Set(
					traces
						.map((trace) => trace.file)
						.filter((file): file is string => typeof file === "string" && file.length > 0),
				),
			];
			try {
				kbContext = await input.kbAccess({ repo: input.repo, cwd: input.cwd, files });
			} catch (error) {
				// Advisory means advisory (review F-2): a throwing seam is a
				// recorded missing context, never a loop failure.
				kbContext = trexKbMissingContext(
					`kbAccess seam threw: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		transition(
			"FIXER_SESSION",
			kbContext !== undefined
				? `fixer session input recorded as an artefact; no live session is spawned by the loop; ${summarizeTrexKbContext(kbContext)}`
				: "fixer session input recorded as an artefact; no live session is spawned by the loop",
		);
		const fixerInput = buildFixerSessionInput({
			repo: input.repo,
			prNumber: input.prNumber,
			round: roundsConsumed + 1,
			traces,
			cwd: input.cwd,
		});
		fixerInputs.push(fixerInput);
		if (!input.fixer) {
			transition("UNRESOLVED", "no fixer seam injected; session input is the deliverable");
			return finish("UNRESOLVED", current.errors);
		}
		// F-23 explicit re-baseline: the fixer diff audit below is
		// measured from a fresh snapshot taken here, after the prior
		// run's allowed (non-harness) writes were audited - never
		// silently from a sandbox-written afterRecheck snapshot.
		{
			const supersededPreFixer = preFixerSnapshot;
			preFixerSnapshot = await snap({ captureContents: true });
			releaseAndForget(supersededPreFixer);
		}
		let fixerResult: FixerResult;
		// F-28/F-29/F-31: every fixer exit audits the on-disk diff. Symlink
		// changes (or writes through a symlinked component) are forbidden,
		// and a truncated snapshot fails closed.
		const touchesSymlinkPath = (before: TreeSnapshot, after: TreeSnapshot, p: string): boolean => {
			const linkKeys = new Set<string>();
			for (const snap of [before, after])
				for (const [k, v] of snap.fingerprints) if (v.startsWith("link:")) linkKeys.add(k);
			const parts = p.split("/");
			return parts.some((_, i) => linkKeys.has(parts.slice(0, i + 1).join("/")));
		};
		const auditFixerThrow = async () => {
			const after = await snap();
			const actual = changedSince(preFixerSnapshot, after);
			const truncated = preFixerSnapshot.truncated || after.truncated;
			const unrestored = await restorePaths(
				input.cwd,
				preFixerSnapshot,
				restoreSet(preFixerSnapshot, actual, truncated),
			);
			// F-53: also restore allowed run writes planted by the preceding
			// sandbox run under a writable artifact -- they must not persist
			// into downstream steps under a terminal UNRESOLVED verdict.
			let extra: string[] = [];
			try {
				const nowSnap = await snap();
				const allowedInit = changedSince(beforeInitial, nowSnap).filter((p) =>
					isAllowedRunWrite(p, check.requiredArtifacts, beforeInitial),
				);
				if (allowedInit.length > 0)
					extra = await restorePaths(input.cwd, beforeInitial, allowedInit);
				releaseAndForget(nowSnap);
			} catch {
				/* best-effort */
			}
			releaseAndForget(after);
			return { actual, unrestored: [...unrestored, ...extra], truncated };
		};
		if (input.signal?.aborted) {
			transition(
				"UNRESOLVED",
				"aborted via AbortSignal before the fixer session; refusing to continue",
			);
			return finish("UNRESOLVED", current.errors);
		}
		roundsConsumed += 1;
		// F-49: process-group enforcement for the in-process fixer seam --
		// helpers spawned during the session are killed on settle, before
		// any audit/restore, so a detached helper cannot re-apply edits.
		if (!firstFixerPidsBefore) {
			firstFixerPidsBefore = snapshotLivePids();
			lastFixerPidsBefore = firstFixerPidsBefore;
			// F-47: a new run's window starts with no owned records -- stale
			// pid records from an earlier run in this process never carry over.
			fixerOwnedPids.clear();
			fixerUnattributedSeen.clear();
			sanctionedPids.clear(); // F-70: a new window starts with no sanctioned-tree records
			fixerWindowSeenCwd = input.cwd;
			persistTrexFixerWindowSeen(input.cwd);
			fixerWindowCwd = input.cwd;
		}
		const fixerPidsBefore = firstFixerPidsBefore;
		// F-47: poll during the session so a helper is recorded (pid + start
		// time) while still our descendant -- a double-fork/setsid before
		// the first post-session sweep would reparent it to init, where
		// isOwnDescendant can no longer see it. Recorded ownership (start-
		// time validated) keeps reparented helpers killable in later sweeps.
		// F-52: record-only targeted descendant BFS on a 50ms timer (no
		// full-/proc synchronous scan, no event-loop starvation of the
		// worktree heartbeat timers); killing happens at settle below.
		let driverReadBytes = 0; // F-69 (round 4): rchar/syscr the DRIVER itself spends in-session (fixer poll + sampler + sanctioned runner) -- measured around those driver-owned segments and credited at settle, so long honest sessions no longer exceed the allowance
		let driverSyscr = 0;
		const ioCountersNow = (): { rchar: number; syscr: number } | null => {
			try {
				const o = { rchar: 0, syscr: 0 };
				for (const l of readFileSync("/proc/self/io", "utf8").split("\n")) {
					const cols = l.trim().split(/\s+/);
					if (cols[0] === "rchar") o.rchar = Number(cols[1]);
					else if (cols[0] === "syscr") o.syscr = Number(cols[1]);
				}
				return o;
			} catch {
				return null;
			}
		};
		const creditDriverIo = <T>(fn: () => T): T => {
			const a = ioCountersNow();
			const r = fn();
			const b = ioCountersNow();
			if (a && b) {
				driverReadBytes += Math.max(0, b.rchar - a.rchar - 300);
				driverSyscr += Math.max(0, b.syscr - a.syscr - 2);
			}
			return r;
		};
		const fixerPoll = setInterval(() => {
			creditDriverIo(() => {
				try {
					recordOwnDescendantPids(fixerPidsBefore);
					recordNewWindowPids(fixerPidsBefore);
				} catch {
					/* next poll */
				}
			});
		}, 50);
		(fixerPoll as { unref?: () => void }).unref?.();
		try {
			// F-56: mediate the in-process fixer seam -- scrub host env to
			// the sandbox allowlist for the duration of the call (restored
			// in finally) and hand it only the bubblewrap runner for
			// reproduction; prompt text alone is not enforcement.
			// F-71: pre-session credential atime + own-fd snapshot (original refs captured before patching) -- a fixer using a captured original reference or a pre-opened fd leaves evidence here even though no patched property was called.
			const origStatSyncForAudit = statSync;
			const origFsPromisesOpenForAudit = nodeFs.promises?.open?.bind(nodeFs.promises) as
				| ((...a: unknown[]) => Promise<{ close(): Promise<void> }>)
				| undefined;
			const origReaddirForAudit = readdirSync;
			const origReadlinkForAudit = readlinkSync;
			const credTimesBefore = new Map<string, number>();
			// F-68: walk credential dirs (ssh keys, gnupg, config/git) not only a fixed list, and reset atime to a sentinel so a relatime read bumps it detectably. (/proc/*/environ inode times are per-lookup and cannot be atime-audited.)
			{
				const credFiles = new Set<string>([
					join(homedir(), ".aws", "credentials"),
					join(homedir(), ".netrc"),
					join(homedir(), ".npmrc"),
					join(homedir(), ".pypirc"),
					join(homedir(), ".gitconfig"),
					join(homedir(), ".config", "gh", "hosts.yml"),
					join(homedir(), ".config", "git", "config"),
					join(homedir(), ".kube", "config"),
					join(homedir(), ".docker", "config.json"),
					resolveGitConfigPath(input.cwd),
				]);
				const addCredDir = (dir: string, depth: number): void => {
					if (depth < 0 || credFiles.size > 400) return;
					let ents: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
					try {
						ents = origReaddirForAudit(dir, { withFileTypes: true }) as unknown as typeof ents;
					} catch {
						return;
					}
					for (const e of ents) {
						const p = join(dir, e.name);
						if (e.isDirectory()) addCredDir(p, depth - 1);
						else if (e.isFile() && !e.name.endsWith(".pub")) credFiles.add(p);
					}
				};
				for (const d of [
					join(homedir(), ".ssh"),
					join(homedir(), ".gnupg"),
					join(homedir(), ".aws"),
					join(homedir(), ".config", "git"),
				])
					addCredDir(d, 3);
				for (const cf of credFiles) {
					try {
						const st = origStatSyncForAudit(cf);
						if (!st.isFile()) continue;
						try {
							(nodeFs as unknown as { utimesSync(p: string, at: Date, mt: Date): void }).utimesSync(
								cf,
								new Date(0),
								st.mtime,
							);
						} catch {
							/* atime sentinel best-effort */
						}
						const reset = origStatSyncForAudit(cf);
						credTimesBefore.set(cf, reset.atimeMs);
						adoptOwnCtime(preFixerSnapshot, input.cwd, cf, st.ctimeMs, reset.ctimeMs);
					} catch {
						/* absent */
					}
				}
			}
			const selfFdBefore = new Set<string>();
			try {
				for (const n of origReaddirForAudit("/proc/self/fd")) selfFdBefore.add(String(n));
			} catch {
				/* no /proc */
			}
			// F-67: native-activity baseline for captured Bun.dlopen/process.dlopen refs (property patches cannot intercept a captured function): driver-pid thread ids + loaded-object map. A surviving FFI pthread or a newly dlopen-ed library is visible here at settle/in-session even though no JS handle, pid, or socket row ever existed.
			const nativeTasksBefore = trexNativeTaskIds();
			const nativeMapsBefore = new Set<string>();
			try {
				for (const line of readFileSync("/proc/self/maps", "utf8").split("\n")) {
					const p = line.trim().split(/\s+/).slice(5).join(" ");
					if (p && !p.startsWith("[") && !nativeMapsBefore.has(p)) nativeMapsBefore.add(p);
				}
			} catch {
				/* no /proc */
			}
			const posixTimersBefore = trexPosixTimerIds();
			const timerFdBefore = trexTimerFdCount();
			const caughtSignalsBefore = trexCaughtSignalMask(); // F-69(new): session baselines for the settle POSIX-timer ledger
			// F-67: mediation state is declared before setup and restored by an outer finally, so a setup failure cannot poison the driver process.
			let mediationViolated = "";
			// F-69 (overlap): globalThis intrinsic bindings (Date/Buffer/...) snapshotted after mediation patches install (below, like the process object) -- a fixer assignment to globalThis.Date persisted past restore because only prototypes/constructors were snapshot/locked, poisoning later driver clock reads (quarantine marker stamping/TTL). Populated at the process-snapshot point; checked/restored like prototypes.
			const GLOBAL_BINDING_NAMES = [
				"Date",
				"Buffer",
				"process",
				"Object",
				"Function",
				"Array",
				"String",
				"Number",
				"Boolean",
				"BigInt",
				"Symbol",
				"Error",
				"EvalError",
				"RangeError",
				"ReferenceError",
				"SyntaxError",
				"TypeError",
				"URIError",
				"AggregateError",
				"Map",
				"Set",
				"WeakMap",
				"WeakSet",
				"WeakRef",
				"Promise",
				"Proxy",
				"Reflect",
				"JSON",
				"Math",
				"Intl",
				"Atomics",
				"ArrayBuffer",
				"SharedArrayBuffer",
				"DataView",
				"parseInt",
				"parseFloat",
				"isNaN",
				"isFinite",
				"encodeURI",
				"decodeURI",
				"encodeURIComponent",
				"decodeURIComponent",
				"setTimeout",
				"clearTimeout",
				"setInterval",
				"clearInterval",
				"queueMicrotask",
				"fetch",
				"URL",
				"URLSearchParams",
				"TextEncoder",
				"TextDecoder",
				"crypto",
			] as const;
			let globalBindingSnapshot = new Map<string, PropertyDescriptor>();
			const globalBindingLocked = new Set<string>();
			const mediationRestore: Array<() => void> = [];
			let savedEnv: Record<string, string | undefined> | undefined;
			let origFetch: typeof fetch | undefined;
			const origDefineProperty = Object.defineProperty;
			const origGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
			const origGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
			const origReflectOwnKeys = Reflect.ownKeys;
			const origObjectIs = Object.is;
			const protoTargets: object[] = [
				String.prototype,
				Array.prototype,
				Object.prototype,
				Number.prototype,
				Boolean.prototype,
				RegExp.prototype,
				Map.prototype,
				Set.prototype,
				Function.prototype,
				Promise.prototype,
				Error.prototype,
				JSON,
				Date.prototype,
				Object,
				Date,
				Array,
				String,
				Number,
				Boolean,
				RegExp,
				Map,
				Set,
				Promise,
				Error,
				Reflect,
			]; // F-68: Date.prototype (toISOString stamping quarantine markers stale) and Object/constructor statics (Object.keys etc. used by guards to judge paths/env) are lockdown surface exactly like the prototypes
			try {
				if (typeof Buffer !== "undefined") protoTargets.push(Buffer.prototype, Buffer);
			} catch {
				/* no Buffer */
			} // F-68: Buffer constructor statics (from/concat/alloc/...) are guard surface too -- snapshot/lock/check/restore them exactly like Buffer.prototype; process is snapshotted below after mediation patches it (F-68)
			const protoSnapshot = new Map<object, Map<string | symbol, PropertyDescriptor>>();
			for (const t of protoTargets) {
				try {
					const d = origGetOwnPropertyDescriptors(t);
					const m = new Map<string | symbol, PropertyDescriptor>();
					for (const k of origReflectOwnKeys(d)) m.set(k, d[k as string] as PropertyDescriptor);
					protoSnapshot.set(t, m);
				} catch {
					/* snapshot best-effort */
				}
			}
			// F-67: lock the FULL writable surface of every snapshotted prototype (String replace/slice/trim/... included -- the guards themselves use them), not a named subset a fixer could temporarily swap and restore before settle.
			const protoLocked = new Map<object, Set<string>>();
			// A non-configurable property made read-only stays so for the life of the
			// process, with the session's refusal in it. Those are left writable;
			// the checks at settle compare their values instead.
			const canLock = (d: PropertyDescriptor): boolean =>
				d.writable === true && d.configurable === true;
			const applyProtoLockdown = (): void => {
				protoLocked.clear();
				for (const [p, snap] of protoSnapshot) {
					const locked = new Set<string>();
					for (const [k, d] of snap) {
						if (typeof k === "string" && "value" in d && canLock(d)) {
							try {
								origDefineProperty(p, k, { ...d, writable: false });
								locked.add(k);
							} catch {
								/* best-effort */
							}
						}
					}
					if (locked.size > 0) protoLocked.set(p, locked);
				}
			};
			const restorePrototypes = (): void => {
				for (const [t, snap] of protoSnapshot) {
					try {
						for (const k of origReflectOwnKeys(t))
							if (!snap.has(k)) {
								try {
									delete (t as Record<string | symbol, unknown>)[k];
								} catch {
									/* non-configurable */
								}
							}
					} catch {
						/* ignore */
					}
					for (const [k, d] of snap) {
						try {
							origDefineProperty(t, k, d);
						} catch {
							/* ignore */
						}
					}
				}
			};
			const prototypePolluted = (): boolean => {
				try {
					for (const [t, snap] of protoSnapshot) {
						const cur = origGetOwnPropertyDescriptors(t);
						if (origReflectOwnKeys(cur).length !== snap.size) return true;
						for (const [k, d] of snap) {
							const c = cur[k as string] as PropertyDescriptor | undefined;
							if (!c) return true;
							if ("value" in d || "value" in c) {
								if (!origObjectIs(c.value, d.value)) return true; // Number.NaN is not === itself
								if (!protoLocked.get(t)?.has(k as string) && c.writable !== d.writable) return true;
							} else if (c.get !== d.get || c.set !== d.set) return true;
							if (c.enumerable !== d.enumerable || c.configurable !== d.configurable) return true;
						}
					}
				} catch {
					return false;
				}
				return false;
			};
			// F-67: snapshot-restore on EVERY guarded call -- temporary pollution (swap, use, restore) is caught and voided before the guard judges a path with a poisoned String/Array/Map surface.
			const globalsPolluted = (): boolean => {
				if (globalBindingSnapshot.size === 0) return false;
				try {
					const cur = origGetOwnPropertyDescriptors(globalThis);
					for (const [name, d] of globalBindingSnapshot) {
						const c = cur[name] as PropertyDescriptor | undefined;
						if (!c || !("value" in c) || !origObjectIs(c.value, d.value)) return true;
						if (!globalBindingLocked.has(name) && c.writable !== d.writable) return true;
						if (c.enumerable !== d.enumerable || c.configurable !== d.configurable) return true;
					}
				} catch {
					return false;
				}
				return false;
			};
			const restoreGlobals = (): void => {
				for (const [name, d] of globalBindingSnapshot) {
					try {
						origDefineProperty(globalThis, name, d);
					} catch {
						/* non-configurable: lockdown kept the value */
					}
				}
				globalBindingLocked.clear();
			};
			const applyGlobalLockdown = (): void => {
				globalBindingLocked.clear();
				for (const [name, d] of globalBindingSnapshot) {
					if ("value" in d && canLock(d)) {
						try {
							origDefineProperty(globalThis, name, { ...d, writable: false });
							globalBindingLocked.add(name);
						} catch {
							/* best-effort */
						}
					}
				}
			};
			const ensurePrototypesIntact = (): void => {
				if (prototypePolluted() || globalsPolluted()) {
					mediationViolated =
						mediationViolated ||
						"fixer temporarily polluted shared prototypes/global bindings during session";
					restorePrototypes();
					applyProtoLockdown();
					restoreGlobals();
					applyGlobalLockdown();
				}
			};
			applyProtoLockdown();
			let mediationRestored = false;
			/** One check per Bun function that could be mediated but not locked: is the refusal still in place? */
			const bunIntact: Array<() => boolean> = [];
			const restoreMediation = (): void => {
				if (mediationRestored) return;
				mediationRestored = true;
				if (bunIntact.some((intact) => !intact()))
					mediationViolated =
						mediationViolated || "fixer replaced a mediated Bun API during session";
				if (prototypePolluted())
					mediationViolated =
						mediationViolated || "fixer polluted shared prototypes during session";
				if (globalsPolluted())
					mediationViolated =
						mediationViolated ||
						"fixer replaced global bindings (Date/Buffer/intrinsics) during session"; // F-69 (overlap): verify the bindings themselves at settle, before any post-restore driver code reads Date.now()/new Date()
				restorePrototypes();
				restoreGlobals(); // F-69 (overlap): restore bindings (writable again) BEFORE mediationRestore callbacks/fetch assignment re-point the patched globals at their genuine originals
				for (const restore of mediationRestore) restore();
				if (origFetch !== undefined) globalThis.fetch = origFetch;
				if (savedEnv) {
					for (const k of Object.keys(process.env)) delete process.env[k];
					Object.assign(process.env, savedEnv);
				}
			};
			try {
				const sessionEnv = { ...process.env };
				savedEnv = sessionEnv;
				const scrubbedEnv = buildSandboxEnv(sessionEnv, config.sandbox.envAllowlist).env;
				for (const k of Object.keys(process.env)) delete process.env[k];
				Object.assign(process.env, scrubbedEnv);
				// F-59: block in-process network exfiltration during the fixer session (fetch stub); any attempt voids trust below.
				origFetch = globalThis.fetch;
				let fixerFetchAttempted = false;
				// Bun builds process.stdin, stdout and stderr on first read, through
				// Bun.file. Read them before that is refused, or the snapshot of
				// process taken below is charged to the fixer.
				Object.getOwnPropertyDescriptors(process);
				globalThis.fetch = (() => {
					fixerFetchAttempted = true;
					return Promise.reject(new Error("network disabled during fixer session"));
				}) as unknown as typeof fetch;
				// F-70: mediate the in-process fixer seam for the session only (restored in finally): host-credential fs reads (~/.ssh, ~/.aws, gh hosts, kube/docker/gpg, netrc/npmrc/pypirc) and ALL in-process network/process egress (http/https/net raw sockets/dns/child_process spawns) are refused BEFORE any bytes leave, not merely audited after. Any attempt voids trust into the catch audit/restore path below. Legitimate execution goes through ctx.runSandboxed (the bubblewrap runner's own spawn binding is not the patched module property).
				type AnyFn = (...a: never[]) => unknown;
				const patchMod = (
					obj: Record<string, unknown> | undefined,
					key: string,
					fn: AnyFn,
				): void => {
					if (!obj || typeof obj[key] !== "function") return;
					if ((obj[key] as { __trexMediation?: boolean }).__trexMediation) return; // already mediated (e.g. shared fs/promises via createRequire): never double-wrap, which would corrupt restore order
					try {
						(fn as unknown as { __trexMediation?: boolean }).__trexMediation = true;
					} catch {
						/* best-effort marker */
					}
					const orig = obj[key];
					try {
						obj[key] = fn;
					} catch {
						mediationViolated = `mediation patch failed for ${key}`;
						return;
					}
					if (obj[key] !== fn) {
						mediationViolated = `mediation patch not installed for ${key}`;
						return;
					} // F-70: verify installation, never swallow silently
					mediationRestore.push(() => {
						try {
							obj[key] = orig;
						} catch {
							/* restored */
						}
					});
				};
				const fixerCwdEarly = (() => {
					try {
						return realpathSync(input.cwd);
					} catch {
						return input.cwd;
					}
				})().replace(/\\/g, "/");
				// F-67/F-68: realpath-resolve (nearest existing ancestor) so symlink targets are judged, and in-cwd paths are exempt even under HOME/XDG.
				const resolveGuardPath = (s: string): string => {
					let abs = s.startsWith("~/")
						? join(homedir(), s.slice(2))
						: s.startsWith("/")
							? join("/", s)
							: join(fixerCwdEarly, s);
					abs = abs.replace(/\\/g, "/");
					try {
						let cur = abs;
						const rest: string[] = [];
						for (;;) {
							try {
								const r = realpathSync(cur).replace(/\\/g, "/");
								return rest.length ? join(r, ...rest.reverse()).replace(/\\/g, "/") : r;
							} catch {
								const par = dirname(cur);
								if (par === cur) return abs;
								rest.push(cur.slice(par.length + 1));
								cur = par;
							}
						}
					} catch {
						return abs;
					}
				};
				const inFixerCwd = (r: string): boolean =>
					r === fixerCwdEarly || r.startsWith(`${fixerCwdEarly}/`);
				const credPath = (p: unknown): boolean => {
					if (typeof p !== "string" && !(p instanceof URL)) return false;
					let s = String(p).replace(/^file:\/\//, "");
					try {
						s = decodeURIComponent(s);
					} catch {
						/* keep raw */
					}
					const home = homedir().replace(/\\/g, "/");
					const cands = [
						s.replace(/\\/g, "/"),
						s.startsWith("~/") ? `${home}/${s.slice(2)}` : s.replace(/\\/g, "/"),
					];
					// F-68: any homedir path, any XDG state dir, tmpdir outside cwd, and /proc/<pid>/environ (the pre-scrub env) are credential surface -- not only the listed subdirs.
					const xdgDirs = [
						sessionEnv.XDG_CONFIG_HOME,
						sessionEnv.XDG_DATA_HOME,
						sessionEnv.XDG_CACHE_HOME,
						sessionEnv.XDG_STATE_HOME,
					]
						.filter((v): v is string => typeof v === "string" && v.length > 0)
						.map((v) => v.replace(/\\/g, "/"));
					return cands.some((n) => {
						const r = resolveGuardPath(n);
						const special =
							/(?:^|\/)\.git\/config$/.test(r) ||
							/(?:^|\/)\.gitconfig$/.test(r) ||
							/(?:^|\/)\.config\/git\/config$/.test(r) ||
							/(?:^|\/)trex-quarantine-journal\.jsonl$/.test(r) ||
							/(?:^|\/)\.loop-persistent-secret/.test(r) ||
							/^\/proc\/\d+\/environ$/.test(r) ||
							/^\/proc\/self\/environ$/.test(r) ||
							/(?:^|\/)\.git\/config$/.test(n) ||
							/(?:^|\/)\.gitconfig$/.test(n);
						if (special) return true;
						if (inFixerCwd(r)) return false; // F-68: checkout under HOME/XDG/tmpdir is not credential surface once realpath-resolved inside cwd
						return (
							r.startsWith(home) ||
							xdgDirs.some((d) => r.startsWith(resolveGuardPath(d))) ||
							r.startsWith(tmpdir().replace(/\\/g, "/"))
						);
					});
				};
				const outsideCwdPath = (p: unknown): boolean => {
					if (typeof p !== "string" && !(p instanceof URL)) return false;
					let s = String(p).replace(/^file:\/\//, "");
					try {
						s = decodeURIComponent(s);
					} catch {
						/* raw */
					}
					const home = homedir().replace(/\\/g, "/");
					// F-71: normalize ./.. lexically (join) and resolve symlinks via nearest existing ancestor realpath -- a lexical cwd prefix no longer admits `../../etc` or in-cwd symlinks pointing outside.
					let abs = (
						s.startsWith("~/")
							? join(home, s.slice(2))
							: s.startsWith("/")
								? join("/", s)
								: join(fixerCwdEarly, s)
					).replace(/\\/g, "/");
					try {
						let cur = abs;
						const rest: string[] = [];
						for (;;) {
							try {
								const r = realpathSync(cur).replace(/\\/g, "/");
								abs = rest.length ? join(r, ...rest.reverse()).replace(/\\/g, "/") : r;
								break;
							} catch {
								const par = dirname(cur);
								if (par === cur) break;
								rest.push(cur.slice(par.length + 1));
								cur = par;
							}
						}
					} catch {
						/* lexical abs already normalized */
					}
					if (abs === fixerCwdEarly || abs.startsWith(`${fixerCwdEarly}/`)) return false;
					if (
						abs === "/dev/null" ||
						abs.startsWith("/dev/std") ||
						abs.startsWith("/usr/") ||
						abs.startsWith(`${dirname(process.execPath).replace(/\\/g, "/")}/`)
					)
						return false;
					return abs.startsWith("/");
				};
				// F-71: fd arguments pass through path guards unless checked against /proc/self/fd -- readFileSync(fd)/createReadStream(fd) internal paths are not intercepted by the exported readSync guard.
				const fdOutsideGuard = (fd: unknown): boolean => {
					if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return false;
					try {
						const target = origReadlinkForAudit(`/proc/self/fd/${fd}`).replace(/\\/g, "/");
						if (
							target.startsWith("pipe:") ||
							target.startsWith("socket:") ||
							target.startsWith("anon_inode:") ||
							target === "/dev/null" ||
							target.startsWith("/dev/std")
						)
							return false;
						const t = target.replace(/ \(deleted\)$/, "");
						return !(
							t === fixerCwdEarly ||
							t.startsWith(`${fixerCwdEarly}/`) ||
							t.startsWith("/usr/")
						);
					} catch {
						return false;
					}
				};
				// F-71: handle-based arguments (FileHandle/WriteStream/BunFile) carry their target inside the object -- extract path/fd props (path/name/filename/fd) so handle writes are judged like string paths.
				const handlePaths = (arg: unknown): string[] => {
					if (!arg || typeof arg !== "object" || arg instanceof URL) return [];
					const out: string[] = [];
					const rec = arg as Record<string, unknown>;
					for (const k of ["path", "name", "filename"]) {
						try {
							const v = rec[k];
							if (typeof v === "string" && v.length > 0) out.push(v);
						} catch {
							/* getter threw */
						}
					}
					return out;
				};
				const handleLike = (arg: unknown): boolean => {
					if (
						!arg ||
						typeof arg !== "object" ||
						arg instanceof URL ||
						Buffer.isBuffer(arg) ||
						arg instanceof Uint8Array
					)
						return false;
					const rec = arg as Record<string, unknown>;
					try {
						return (
							typeof rec.write === "function" ||
							typeof rec.writeFile === "function" ||
							typeof rec.appendFile === "function" ||
							(rec.constructor as { name?: string } | undefined)?.name === "FileHandle"
						);
					} catch {
						return false;
					}
				};
				const handleFd = (arg: unknown): unknown => {
					if (!arg || typeof arg !== "object") return undefined;
					try {
						return (arg as Record<string, unknown>).fd;
					} catch {
						return undefined;
					}
				};
				const handleOutsideRead = (arg: unknown): boolean =>
					fdOutsideGuard(arg) ||
					fdOutsideGuard(handleFd(arg)) ||
					handlePaths(arg).some((p) => credPath(p) || outsideCwdPath(p)) ||
					(handleLike(arg) && handlePaths(arg).length === 0 && typeof handleFd(arg) !== "number");
				const guardFs = (orig: AnyFn): AnyFn =>
					function (this: unknown, ...args: unknown[]): unknown {
						ensurePrototypesIntact(); // F-67: restore+flag any temporary pollution before judging paths with the guard's own String methods
						if (
							handleOutsideRead(args[0]) ||
							handleOutsideRead(args[1]) ||
							credPath(args[0]) ||
							outsideCwdPath(args[0])
						) {
							mediationViolated = "fixer attempted to read host credential files during session";
							throw new Error(mediationViolated);
						}
						const guardRes = (orig as (...a: unknown[]) => unknown).apply(this, args); // F-67: count legitimately mediated read bytes for the rchar settle ledger
						// F-68 (round 4): mediated FIXER reads earn NO rchar/syscr credit -- padding with a large in-cwd guarded read must not mask a later unmediated FFI read; only measured driver-owned reads are credited at settle
						return guardRes;
					} as AnyFn;
				for (const k of [
					"readFileSync",
					"readFile",
					"createReadStream",
					"openSync",
					"open",
					"readdirSync",
					"readdir",
					"existsSync",
					"statSync",
					"lstatSync",
					"readlinkSync",
					"accessSync",
				]) {
					const m = nodeFs as unknown as Record<string, unknown>;
					if (typeof m[k] === "function") patchMod(m, k, guardFs(m[k] as AnyFn));
				}
				const fsPromises = (nodeFs as unknown as { promises?: Record<string, unknown> }).promises;
				if (fsPromises)
					for (const k of ["readFile", "readdir", "open"])
						if (typeof fsPromises[k] === "function")
							patchMod(fsPromises, k, guardFs(fsPromises[k] as AnyFn));
				// F-67: guardNet must be initialized before the watch block below evaluates it (TDZ ReferenceError poisoned the driver).
				const guardNet = (name: string): AnyFn =>
					(() => {
						mediationViolated = `fixer attempted in-process network/process egress during session (${name})`;
						throw new Error(mediationViolated);
					}) as AnyFn;
				// F-67: watchers persist past mediation restore and can write post-audit -- refuse outright (no legitimate fixer need; execution via ctx.runSandboxed).
				{
					const m = nodeFs as unknown as Record<string, unknown>;
					for (const k of ["watch", "watchFile"])
						if (typeof m[k] === "function") patchMod(m, k, guardNet(`fs.${k}`));
				}
				for (const [mod, names] of [
					[nodeHttp, ["request", "get"]],
					[nodeHttps, ["request", "get"]],
					[nodeNet, ["connect", "createConnection"]],
					[nodeDns, ["lookup", "resolve", "resolve4", "resolve6", "resolveTxt", "reverse"]],
					[nodeCp, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
				] as const)
					for (const n of names)
						patchMod(mod as unknown as Record<string, unknown>, n, guardNet(n));
				patchMod(
					(nodeNet as unknown as { Socket?: { prototype: Record<string, unknown> } }).Socket
						?.prototype,
					"connect",
					guardNet("socket.connect"),
				);
				patchMod(
					nodeDgram as unknown as Record<string, unknown>,
					"createSocket",
					guardNet("dgram.createSocket"),
				); // F-67: fresh-imported node:dgram must not exfiltrate over UDP (a closed socket leaves no /proc/net ledger row, so refusal before any datagram is the only evidence)
				for (const dn of ["bind", "connect", "send", "sendto"])
					patchMod(
						(nodeDgram as unknown as { Socket?: { prototype: Record<string, unknown> } }).Socket
							?.prototype,
						dn,
						guardNet(`dgram.${dn}`),
					); // F-67: prototype-level refusal also covers sockets from a captured createSocket (F-68: in-session sampler below audits bound-method captures that bypass prototype dispatch)
				// F-70: fresh module instances via createRequire / workers are unpatched egress surfaces -- refuse Worker spawning and re-guard any builtin module a createRequire call returns; process.dlopen (native-code load) is refused outright. Dynamic import() of a builtin shares the patched builtin instance above in the supported runtimes; any other in-process surface remains a known residual of the closure seam (live fixers run as separate sessions, only ctx.runSandboxed executes code).
				patchMod(
					nodeWorker as unknown as Record<string, unknown>,
					"Worker",
					guardNet("worker_threads.Worker"),
				);
				const sessionWorkers = new Set<unknown>(); // F-68: instances from a Worker binding captured before mediation bypass the module patch above -- record them via shared-prototype method wrappers so the settle sweep can terminate them before they survive finish/push
				try {
					const W = (nodeWorker as unknown as { Worker?: { prototype: Record<string, unknown> } })
						.Worker;
					if (W?.prototype)
						for (const mName of origReflectOwnKeys(W.prototype)) {
							if (typeof mName !== "string") continue;
							let origMeth: unknown;
							try {
								origMeth = W.prototype[mName];
							} catch {
								continue;
							}
							if (typeof origMeth === "function")
								patchMod(W.prototype, mName, function (
									this: unknown,
									...margs: unknown[]
								): unknown {
									sessionWorkers.add(this);
									return (origMeth as (...x: unknown[]) => unknown).apply(this, margs);
								} as AnyFn);
						}
				} catch {
					/* best-effort */
				} // F-69: record `this` on ANY Worker.prototype method call, not only postMessage/terminate/ref/unref
				patchMod(
					process as unknown as Record<string, unknown>,
					"dlopen",
					guardNet("process.dlopen"),
				);
				{
					const mm = nodeModule as unknown as Record<string, unknown>;
					if (typeof mm.createRequire === "function") {
						const origCreateRequire = mm.createRequire as AnyFn;
						const wrappedCreateRequire = function (this: unknown, ...cargs: unknown[]): unknown {
							const req = (origCreateRequire as (...a: unknown[]) => unknown).apply(
								this,
								cargs,
							) as ((id: string) => unknown) & Record<string, unknown>;
							const guardedReq = ((id: unknown): unknown => {
								if (String(id) === "bun:ffi" || String(id) === "ffi" || String(id) === "node:ffi") {
									mediationViolated =
										mediationViolated ||
										"fixer loaded bun:ffi during session (fresh FFI dlopen refusal)";
									throw new Error(mediationViolated);
								} // F-67: fresh FFI module loads are refused outright, never handed the genuine dlopen
								const mod = req(String(id)) as Record<string, unknown> | undefined;
								const spec = String(id);
								if (
									mod &&
									(/^(node:)?(fs|http|https|net|dns|dgram|worker_threads|child_process|timers)(\/promises)?$/.test(
										spec,
									) ||
										spec === "fs/promises" ||
										spec === "node:fs/promises" ||
										spec === "node:timers/promises")
								) {
									// F-68: node:fs/promises and node:timers/promises are distinct spellings of the promises surfaces and must be re-guarded too
									const target = spec.endsWith("/promises")
										? ((mod as { default?: Record<string, unknown> }).default ?? mod)
										: mod;
									for (const k of [
										"readFileSync",
										"readFile",
										"createReadStream",
										"openSync",
										"open",
										"readdirSync",
										"readdir",
									])
										if (typeof target[k] === "function")
											patchMod(target, k, guardFs(target[k] as AnyFn));
									if (spec.endsWith("/promises"))
										for (const k of [
											"writeFile",
											"appendFile",
											"mkdir",
											"rename",
											"copyFile",
											"cp",
											"link",
											"rm",
											"unlink",
											"rmdir",
											"symlink",
											"mkdtemp",
											"truncate",
											"chmod",
											"chown",
											"utimes",
											"lutimes",
										])
											if (typeof target[k] === "function")
												patchMod(target, k, guardWrite(target[k] as AnyFn)); // F-68: promises writers through a freshly-required module pass guardWrite, not only guardFs
									for (const k of ["watch", "watchFile"])
										if (typeof target[k] === "function") patchMod(target, k, guardNet(`fs.${k}`)); // F-67: freshly-required fs watchers refused too
									for (const k of [
										"spawn",
										"spawnSync",
										"exec",
										"execSync",
										"execFile",
										"execFileSync",
										"fork",
										"request",
										"get",
										"connect",
										"createConnection",
										"lookup",
										"resolve",
									])
										if (typeof target[k] === "function") patchMod(target, k, guardNet(k));
									if (
										/(^|:)timers(\/promises)?$/.test(spec) ||
										spec === "timers/promises" ||
										spec === "node:timers/promises"
									)
										for (const k of ["setTimeout", "setInterval", "setImmediate"])
											if (typeof target[k] === "function")
												patchMod(target, k, wrapTimer(target[k] as AnyFn)); // F-70/F-68: freshly-required timers (incl. timers/promises) tracked/cleared like globals
								}
								return mod;
							}) as unknown as Record<string, unknown>;
							Object.assign(guardedReq, req);
							return guardedReq;
						} as AnyFn;
						patchMod(mm, "createRequire", wrappedCreateRequire);
					}
				}
				// F-70/F-72: guard WRITE methods too -- writes to home-dir gitconfig/driver files outside the checkout are outside the tree diff, so refuse them; /tmp and in-cwd writes stay allowed.
				const homeOutsideCwd = (p: unknown): boolean => {
					if (typeof p !== "string" && !(p instanceof URL)) return false;
					let s = String(p).replace(/^file:\/\//, "");
					try {
						s = decodeURIComponent(s);
					} catch {
						/* raw */
					}
					const home = homedir().replace(/\\/g, "/");
					const r = resolveGuardPath(s); // F-67: symlink-resolved target, not lexical in-cwd path
					return r.startsWith(home) && !inFixerCwd(r);
				};
				// F-67: writes through in-tree symlinks to outside-root files escape mediation -- refuse any resolved write outside cwd (tmpdir scratch, /usr, /dev/null stay allowed).
				const writeOutsideCwd = (p: unknown): boolean => {
					if (typeof p !== "string" && !(p instanceof URL)) return false;
					let s = String(p).replace(/^file:\/\//, "");
					try {
						s = decodeURIComponent(s);
					} catch {
						/* raw */
					}
					const r = resolveGuardPath(s);
					if (
						inFixerCwd(r) ||
						r === "/dev/null" ||
						r.startsWith("/dev/std") ||
						r.startsWith("/usr/") ||
						r.startsWith(`${dirname(process.execPath).replace(/\\/g, "/")}/`)
					)
						return false;
					if (r.startsWith(tmpdir().replace(/\\/g, "/"))) return false;
					return r.startsWith("/");
				};
				// F-71: a handle argument with no extractable path/fd cannot be proved in-cwd -- fail closed instead of passing guardWrite.
				const handleOutsideWrite = (arg: unknown): boolean =>
					fdOutsideGuard(arg) ||
					fdOutsideGuard(handleFd(arg)) ||
					handlePaths(arg).some((p) => credPath(p) || homeOutsideCwd(p) || writeOutsideCwd(p)) ||
					(handleLike(arg) && handlePaths(arg).length === 0 && typeof handleFd(arg) !== "number");
				const guardWrite = (orig: AnyFn): AnyFn =>
					function (this: unknown, ...args: unknown[]): unknown {
						ensurePrototypesIntact(); // F-67
						if (
							handleOutsideWrite(args[0]) ||
							handleOutsideWrite(args[1]) ||
							credPath(args[0]) ||
							homeOutsideCwd(args[0]) ||
							writeOutsideCwd(args[0]) ||
							credPath(args[1]) ||
							homeOutsideCwd(args[1]) ||
							writeOutsideCwd(args[1])
						) {
							// F-67: resolved symlink targets judged for both source and destination; F-71: handle args judged by carried path/fd
							mediationViolated =
								"fixer attempted to write credential/driver files outside cwd during session";
							throw new Error(mediationViolated);
						}
						return (orig as (...a: unknown[]) => unknown).apply(this, args);
					} as AnyFn;
				for (const k of [
					"writeFileSync",
					"writeFile",
					"appendFileSync",
					"appendFile",
					"createWriteStream",
					"mkdirSync",
					"mkdir",
					"renameSync",
					"rename",
					"copyFileSync",
					"copyFile",
					"cpSync",
					"cp",
					"linkSync",
					"link",
					"rmSync",
					"rm",
					"unlinkSync",
					"unlink",
					"rmdirSync",
					"rmdir",
					"symlinkSync",
					"symlink",
					"mkdtempSync",
					"mkdtemp",
					"truncateSync",
					"truncate",
					"ftruncateSync",
					"ftruncate",
					"chmodSync",
					"chmod",
					"fchmodSync",
					"fchmod",
					"chownSync",
					"chown",
					"fchownSync",
					"fchown",
					"lchmodSync",
					"lchmod",
					"lchownSync",
					"lchown",
					"utimesSync",
					"utimes",
					"futimesSync",
					"futimes",
					"lutimesSync",
					"lutimes",
				]) {
					// F-69: truncate/ftruncate/chmod/chown/utimes-family and every other mutating fs export pass guardWrite -- a destructive write through an in-tree symlink must raise mediationViolated and be refused before it lands
					const m = nodeFs as unknown as Record<string, unknown>;
					if (typeof m[k] === "function") patchMod(m, k, guardWrite(m[k] as AnyFn));
				}
				if (fsPromises)
					for (const k of [
						"writeFile",
						"appendFile",
						"mkdir",
						"rename",
						"copyFile",
						"cp",
						"link",
						"rm",
						"unlink",
						"rmdir",
						"symlink",
						"mkdtemp",
						"truncate",
						"ftruncate",
						"chmod",
						"fchmod",
						"chown",
						"fchown",
						"lchmod",
						"lchown",
						"utimes",
						"futimes",
						"lutimes",
					])
						if (typeof fsPromises[k] === "function")
							patchMod(fsPromises, k, guardWrite(fsPromises[k] as AnyFn)); // F-69: promises truncate/ftruncate/chmod/chown/utimes-family guarded too
				if (fsPromises)
					for (const k of ["watch"])
						if (typeof fsPromises[k] === "function")
							patchMod(fsPromises, k, guardNet("fs.promises.watch")); // F-67
				// F-71: prototype-level guards for streams/handles from captured pre-mediation bindings -- `this.path`/`this.fd` carry the target; a FileHandle with neither cannot be proved in-cwd and is refused.
				{
					const streamGuard = (orig: AnyFn): AnyFn =>
						function (this: unknown, ...sargs: unknown[]): unknown {
							ensurePrototypesIntact();
							const self = this as Record<string, unknown> | null;
							const p = self?.path;
							const bad =
								typeof p === "string"
									? credPath(p) || homeOutsideCwd(p) || writeOutsideCwd(p)
									: typeof p === "number"
										? fdOutsideGuard(p)
										: typeof self?.fd === "number"
											? fdOutsideGuard(self.fd)
											: false;
							if (bad) {
								mediationViolated =
									"fixer attempted handle/stream write outside cwd during session";
								throw new Error(mediationViolated);
							}
							return (orig as (...a: unknown[]) => unknown).apply(this, sargs);
						} as AnyFn;
					const wsProto = (
						nodeFs as unknown as { WriteStream?: { prototype: Record<string, unknown> } }
					).WriteStream?.prototype;
					if (wsProto)
						for (const k of ["write", "end"])
							if (typeof wsProto[k] === "function")
								patchMod(wsProto, k, streamGuard(wsProto[k] as AnyFn));
					const rsProto = (
						nodeFs as unknown as { ReadStream?: { prototype: Record<string, unknown> } }
					).ReadStream?.prototype;
					if (rsProto)
						for (const k of ["read"])
							if (typeof rsProto[k] === "function")
								patchMod(rsProto, k, streamGuard(rsProto[k] as AnyFn));
					try {
						if (origFsPromisesOpenForAudit) {
							const fh = await origFsPromisesOpenForAudit("/dev/null", "r");
							const fhProto = Object.getPrototypeOf(fh) as Record<string, unknown>;
							const fhGuard = (orig: AnyFn): AnyFn =>
								function (this: unknown, ...hargs: unknown[]): unknown {
									ensurePrototypesIntact();
									if (handleOutsideWrite(this)) {
										mediationViolated =
											"fixer attempted FileHandle write outside cwd during session";
										throw new Error(mediationViolated);
									}
									return (orig as (...a: unknown[]) => unknown).apply(this, hargs);
								} as AnyFn;
							for (const k of ["write", "writeFile", "appendFile", "truncate", "read", "readFile"])
								if (typeof fhProto[k] === "function")
									patchMod(fhProto, k, fhGuard(fhProto[k] as AnyFn));
							try {
								await fh.close();
							} catch {
								/* closed */
							}
						}
					} catch {
						/* FileHandle prototype unavailable */
					}
				}
				// F-68: fd-based reads/writes bypass path guards when the fd was opened before patching -- check the fd's /proc/self/fd target at call time.
				{
					const fdOutside = (fd: unknown): boolean => {
						if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return false;
						try {
							const target = readlinkSync(`/proc/self/fd/${fd}`).replace(/\\/g, "/");
							if (
								target.startsWith("pipe:") ||
								target.startsWith("socket:") ||
								target.startsWith("anon_inode:") ||
								target === "/dev/null" ||
								target.startsWith("/dev/std")
							)
								return false;
							const t = target.replace(/ \(deleted\)$/, "");
							return !(
								t === fixerCwdEarly ||
								t.startsWith(`${fixerCwdEarly}/`) ||
								t.startsWith("/usr/")
							);
						} catch {
							return false;
						}
					};
					const guardFd = (orig: AnyFn, isRead: boolean): AnyFn =>
						function (this: unknown, ...args: unknown[]): unknown {
							ensurePrototypesIntact(); // F-67
							if (fdOutside(args[0]) || handleOutsideRead(args[0])) {
								// F-71: FileHandle args judged by carried fd/path, unprovable handles refused
								mediationViolated = "fixer attempted fd-based host file access during session";
								throw new Error(mediationViolated);
							}
							const fdRes = (orig as (...a: unknown[]) => unknown).apply(this, args); // F-67: count mediated fd reads for the rchar ledger (writes never counted as reads)
							void isRead;
							void fdRes; // F-68 (round 4): no settle credit for fixer-mediated fd reads (see guardFs)
							return fdRes;
						} as AnyFn;
					const fm = nodeFs as unknown as Record<string, unknown>;
					for (const k of ["readSync", "writeSync", "read", "write"])
						if (typeof fm[k] === "function")
							patchMod(fm, k, guardFd(fm[k] as AnyFn, k === "readSync" || k === "read"));
					// F-68: the Function constructor is an unpatched code-generation surface (dynamic import of unpatched module state) -- refuse it during the session.
					const guardFunction = (() => {
						mediationViolated =
							"fixer attempted Function-constructor code generation during session";
						throw new Error(mediationViolated);
					}) as unknown as AnyFn;
					patchMod(globalThis as unknown as Record<string, unknown>, "Function", guardFunction);
				}
				// F-70: Bun APIs are an unpatched egress/read surface in-process -- guard them when present.
				{
					const bun = (globalThis as unknown as { Bun?: Record<string, unknown> }).Bun;
					if (bun) {
						for (const n of ["spawn", "spawnSync", "$", "dlopen", "connect", "serve"])
							if (typeof bun[n] === "function") patchMod(bun, n, guardNet(`Bun.${n}`)); // F-67: dlopen loads native code synchronously (libc socket/read egress in one block, invisible to samplers/audits) and connect/serve open sockets -- refuse like process.dlopen/net egress, never leave them mediated only by spawn/$/file/write
						// F-68: Bun.file returns a handle whose later reads bypass path guards -- refuse during the session instead of returning a usable handle.
						if (typeof bun.file === "function") patchMod(bun, "file", guardNet("Bun.file"));
						if (typeof bun.write === "function")
							patchMod(bun, "write", guardWrite(bun.write as AnyFn));
					}
				}
				// F-72: track timers/microtasks scheduled during the session -- they are invisible to pid sweeps, fire after restore, and can edit the shared cwd during the caller's long awaits. Any scheduled deferred work voids trust and is cleared in finally below.
				const origImmediateForDrain = globalThis.setImmediate.bind(
					globalThis,
				) as typeof setImmediate;
				const origSetIntervalForSampler = globalThis.setInterval.bind(
					globalThis,
				) as typeof setInterval; // F-68: in-session sampler timer taken before wrapTimer patches the global
				const origQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
				const trackedTimers = new Set<unknown>();
				const childUsageNow = (): { time: number; switches: number } | null => {
					const ru = (
						process as unknown as { resourceUsage?: (r?: string) => Record<string, unknown> }
					).resourceUsage;
					if (typeof ru !== "function") return null;
					const pick = (
						o: Record<string, unknown> | undefined,
					): { time: number; switches: number } | null => {
						if (!o) return null;
						const u =
							typeof o.userTime === "number"
								? o.userTime
								: typeof o.childrenUserTime === "number"
									? o.childrenUserTime
									: undefined;
						const s =
							typeof o.systemTime === "number"
								? o.systemTime
								: typeof o.childrenSystemTime === "number"
									? o.childrenSystemTime
									: undefined;
						if (typeof u !== "number" || typeof s !== "number") return null;
						const v =
							typeof o.voluntaryContextSwitches === "number"
								? o.voluntaryContextSwitches
								: typeof o.childrenVoluntaryContextSwitches === "number"
									? o.childrenVoluntaryContextSwitches
									: 0;
						const iv =
							typeof o.involuntaryContextSwitches === "number"
								? o.involuntaryContextSwitches
								: typeof o.childrenInvoluntaryContextSwitches === "number"
									? o.childrenInvoluntaryContextSwitches
									: 0;
						return { time: u + s, switches: v + iv };
					};
					try {
						const children = ru.call(process, "children") as Record<string, unknown>;
						const self = ru.call(process) as Record<string, unknown>;
						if (
							children.userTime === self.userTime &&
							children.systemTime === self.systemTime &&
							children.maxrss === self.maxrss
						)
							return null;
						return pick(children) ?? pick(self);
					} catch {
						return null;
					}
				};
				const childrenUsageBefore = childUsageNow(); // F-70: RUSAGE_CHILDREN baseline -- a captured spawnSync blocks the 50ms pid poll for the helper's whole lifetime, but a terminated helper's CPU/context-switches still land in ru_children after it exits
				const sanctionedChildUsage = { time: 0, switches: 0 };
				// F-72: pending-timer audit for captured references -- a setTimeout/setInterval/setImmediate reference captured before mediation bypasses the wrappers above, but its pending Timeout/Immediate handle is still visible via process._getActiveHandles(); sweep new handles, clear them, and void trust (the timer equivalent of the fd/atime audits).
				const getActiveHandlesForAudit = (
					process as unknown as { _getActiveHandles?: () => unknown[] }
				)._getActiveHandles;
				let activeHandlesBefore = new Set<unknown>();
				try {
					if (getActiveHandlesForAudit)
						activeHandlesBefore = new Set<unknown>(getActiveHandlesForAudit.call(process));
				} catch {
					/* best-effort */
				}
				// F-68: captured-original fetch/http/net bypass module patching and the fetch stub, and closure-copied env values survive scrub -- ledger the OS network table before the session so post-session diff (incl. TIME_WAIT) voids trust.
				const netTableSnapshot = (): Set<string> => {
					const s = new Set<string>();
					for (const f of ["/proc/net/tcp", "/proc/net/tcp6", "/proc/net/udp", "/proc/net/udp6"]) {
						try {
							for (const line of readHostNetFile(f).split("\n").slice(1)) {
								const cols = line.trim().split(/\s+/);
								if (cols.length >= 4 && cols[1]) s.add(`${f}:${cols[1]}>${cols[2]}:${cols[3]}`);
							}
						} catch {
							/* no /proc */
						}
					}
					return s;
				};
				const netBefore = netTableSnapshot();
				// F-67: durable ledger for a synchronous captured-FFI sendto block (JS thread blocked: no sampler/fd/net row can be observed mid-call and UDP leaves no row after close): per-netns UDP OutDatagrams in /proc/net/snmp is monotonic across the session. /proc environ atime cannot serve (per-lookup proc inodes).
				const udpOutNow = (): number | null => {
					try {
						const lines = readHostNetFile("/proc/net/snmp").split("\n");
						for (let i = 0; i + 1 < lines.length; i += 1) {
							if (lines[i]?.startsWith("Udp:")) {
								const names = (lines[i] as string).slice(4).trim().split(/\s+/);
								const idx = names.indexOf("OutDatagrams");
								if (idx < 0) return null;
								return Number((lines[i + 1] as string).slice(4).trim().split(/\s+/)[idx]);
							}
						}
						return null;
					} catch {
						return null;
					}
				};
				const udpOutBefore = udpOutNow();
				const origClearTimeoutForAudit = globalThis.clearTimeout.bind(globalThis);
				const origClearIntervalForAudit = globalThis.clearInterval.bind(globalThis);
				const origClearImmediateForAudit =
					typeof globalThis.clearImmediate === "function"
						? globalThis.clearImmediate.bind(globalThis)
						: undefined;
				const sweepUntrackedTimers = (): void => {
					if (!getActiveHandlesForAudit) return;
					try {
						for (const h of getActiveHandlesForAudit.call(process)) {
							if (!h || activeHandlesBefore.has(h) || trackedTimers.has(h)) continue;
							const ctorName = (h as { constructor?: { name?: string } }).constructor?.name;
							const onTimeout = (h as { _onTimeout?: unknown })._onTimeout;
							const isWorkerHandle =
								(!!ctorName &&
									(/work/i.test(ctorName) ||
										ctorName === "MessagePort" ||
										ctorName === "MessageChannel")) ||
								typeof (h as { threadId?: unknown }).threadId === "number" ||
								(typeof (h as { terminate?: unknown }).terminate === "function" &&
									(typeof (h as { postMessage?: unknown }).postMessage === "function" ||
										typeof (h as { ref?: unknown }).ref === "function" ||
										typeof (h as { unref?: unknown }).unref === "function")); // F-68/F-69: broadened -- a captured-Worker instance that never calls a patched method (SAB/file comms only) is still a new handle with threadId/terminate/ref shape
							if (
								!isWorkerHandle &&
								ctorName !== "Timeout" &&
								ctorName !== "Immediate" &&
								ctorName !== "FSWatcher" &&
								ctorName !== "StatWatcher" &&
								ctorName !== "Socket" &&
								ctorName !== "Server" &&
								onTimeout === undefined
							)
								continue;
							if (isWorkerHandle) {
								sessionWorkers.add(h);
								mediationViolated =
									mediationViolated ||
									"fixer spawned a worker thread during session (captured Worker audit)";
								try {
									(h as { terminate(): void }).terminate();
								} catch {
									/* terminated */
								}
							} // F-67/F-68/F-69: watchers and captured-socket handles are deferred/egress surfaces too; recorded even if it never called a prototype method
							deferredScheduled = true;
							trackedTimers.add(h);
						}
					} catch {
						/* best-effort */
					}
				};
				let deferredScheduled = false;
				// F-67: timers the sanctioned ctx.runSandboxed runner itself schedules (sandbox.ts poll/timeout/immediates) are exempt -- only fixer-scheduled deferred work voids trust. Exemption requires depth>0 (inside the wrapped runner) AND a sandbox.ts stack frame, so fixer work merely concurrent with a sandbox run still flags.
				let sandboxDepth = 0;
				const isExemptSandboxTimer = (): boolean => {
					if (sandboxDepth === 0) return false;
					try {
						return new Error().stack?.includes("sandbox.ts") ?? false;
					} catch {
						return false;
					}
				};
				const wrapTimer = (orig: unknown): AnyFn =>
					function (this: unknown, ...targs: unknown[]): unknown {
						if (!isExemptSandboxTimer()) deferredScheduled = true;
						const h = (orig as (...a: unknown[]) => unknown).apply(globalThis, targs);
						trackedTimers.add(h);
						return h;
					} as AnyFn;
				patchMod(
					globalThis as unknown as Record<string, unknown>,
					"setTimeout",
					wrapTimer(globalThis.setTimeout),
				);
				patchMod(
					globalThis as unknown as Record<string, unknown>,
					"setInterval",
					wrapTimer(globalThis.setInterval),
				);
				patchMod(
					globalThis as unknown as Record<string, unknown>,
					"setImmediate",
					wrapTimer(globalThis.setImmediate),
				);
				patchMod(globalThis as unknown as Record<string, unknown>, "queueMicrotask", ((
					cb: () => void,
				) => {
					if (!isExemptSandboxTimer()) deferredScheduled = true;
					origQueueMicrotask(cb);
				}) as AnyFn); // F-67: runner's own microtasks exempt like its timers
				// F-70: patch node:timers module exports too -- a fixer using timers.setTimeout (captured module binding, not the global) must be tracked and cleared before restore, or its callback survives mediationRestore and fires during later driver awaits against the shared checkout.
				for (const k of ["setTimeout", "setInterval", "setImmediate"]) {
					const tm = nodeTimers as unknown as Record<string, unknown>;
					if (typeof tm[k] === "function") patchMod(tm, k, wrapTimer(tm[k]));
				}
				patchMod(nodeTimers as unknown as Record<string, unknown>, "queueMicrotask", ((
					cb: () => void,
				) => {
					if (!isExemptSandboxTimer()) deferredScheduled = true;
					origQueueMicrotask(cb);
				}) as AnyFn);
				// F-70: process listeners survive mediation restore and can fire at driver exit with captured fs -- patch registration and audit/remove any listener added in the window (including via a captured original binding).
				const procAny = process as unknown as {
					eventNames(): string[];
					listeners(n: string): unknown[];
					removeListener(n: string, l: unknown): unknown;
				};
				const processListenersBefore = new Map<string, Set<unknown>>();
				try {
					for (const ev of procAny.eventNames())
						processListenersBefore.set(String(ev), new Set<unknown>(procAny.listeners(String(ev))));
				} catch {
					/* best-effort */
				}
				let processListenerAdded = false;
				const sweepUntrackedProcessListeners = (): void => {
					try {
						for (const ev of procAny.eventNames()) {
							const before = processListenersBefore.get(String(ev));
							for (const l of procAny.listeners(String(ev))) {
								if (before?.has(l)) continue;
								processListenerAdded = true;
								mediationViolated =
									mediationViolated ||
									"fixer registered a process listener during session (captured-binding audit)";
								try {
									procAny.removeListener(String(ev), l);
								} catch {
									/* removed */
								}
							}
						}
					} catch {
						/* best-effort */
					}
				};
				for (const k of ["on", "once", "addListener", "prependListener", "prependOnceListener"]) {
					const cur = (process as unknown as Record<string, unknown>)[k];
					if (typeof cur !== "function") continue;
					const origL = cur as AnyFn;
					patchMod(process as unknown as Record<string, unknown>, k, function (
						this: unknown,
						...a: unknown[]
					): unknown {
						processListenerAdded = true;
						mediationViolated =
							mediationViolated || "fixer registered a process listener during session";
						return (origL as (...x: unknown[]) => unknown).apply(this, a);
					} as AnyFn);
				}
				// F-71: completion audit for captured (destructured-then-closed) fs writers -- fingerprint credential files and outside-cwd symlink targets before the session; any size/mtime/ctime change after voids trust.
				type AuditEnt = {
					name: string;
					isDirectory(): boolean;
					isFile(): boolean;
					isSymbolicLink(): boolean;
				};
				const auditFingerprint = (p: string): string | null => {
					try {
						const st = origStatSyncForAudit(p);
						return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.atimeMs}:${st.ino}`;
					} catch {
						return null;
					}
				}; // F-68: include atime (a read of /proc/self/environ or a credential file moves only atime) so capture-only reads are audited too
				const collectOutsideAuditPaths = (): Set<string> => {
					const out = new Set<string>();
					const addTarget = (targetAbs: string, depth: number): void => {
						if (out.size > 4000) return;
						const r = resolveGuardPath(targetAbs);
						if (
							inFixerCwd(r) ||
							r === "/dev/null" ||
							r.startsWith("/dev/std") ||
							r.startsWith("/usr/")
						)
							return;
						out.add(r);
						if (depth <= 0) return;
						let ents: AuditEnt[] = [];
						try {
							ents = origReaddirForAudit(r, { withFileTypes: true }) as unknown as AuditEnt[];
						} catch {
							return;
						}
						for (const e of ents) {
							if (e.isFile()) out.add(join(r, e.name));
							else if (e.isDirectory()) addTarget(join(r, e.name), depth - 1);
						}
					};
					const scanCred = (dir: string, depth: number): void => {
						if (depth < 0 || out.size > 4000) return;
						let ents: AuditEnt[] = [];
						try {
							ents = origReaddirForAudit(dir, { withFileTypes: true }) as unknown as AuditEnt[];
						} catch {
							return;
						}
						for (const e of ents) {
							const p = join(dir, e.name);
							if (e.isDirectory()) scanCred(p, depth - 1);
							else if (e.isFile() && !e.name.endsWith(".pub")) out.add(p);
						}
					};
					for (const d of [
						join(homedir(), ".ssh"),
						join(homedir(), ".gnupg"),
						join(homedir(), ".aws"),
						join(homedir(), ".config", "git"),
					])
						scanCred(d, 3);
					for (const cf of credTimesBefore.keys()) out.add(cf);
					// F-71: fingerprint home/XDG-config top-level files (e.g. ~/.bashrc) too -- a captured-handle write there is neither a credential path nor a symlink target, so without this it was undetectable.
					try {
						const homeTop = homedir();
						for (const e of origReaddirForAudit(homeTop, {
							withFileTypes: true,
						}) as unknown as AuditEnt[]) {
							const p = join(homeTop, e.name);
							if (e.isFile() && !inFixerCwd(resolveGuardPath(p))) out.add(p);
							if (out.size > 4000) break;
						}
					} catch {
						/* no home */
					}
					try {
						for (const xd of [sessionEnv.XDG_CONFIG_HOME].filter(
							(v): v is string => typeof v === "string" && v.length > 0,
						))
							for (const e of origReaddirForAudit(xd, {
								withFileTypes: true,
							}) as unknown as AuditEnt[]) {
								const p = join(xd, e.name);
								if (e.isFile() && !inFixerCwd(resolveGuardPath(p))) out.add(p);
							}
					} catch {
						/* no xdg config */
					}
					const scanCwd = (dir: string, depth: number): void => {
						if (depth < 0 || out.size > 4000) return;
						let ents: AuditEnt[] = [];
						try {
							ents = origReaddirForAudit(dir, { withFileTypes: true }) as unknown as AuditEnt[];
						} catch {
							return;
						}
						for (const e of ents) {
							if (e.isSymbolicLink()) {
								try {
									const t = origReadlinkForAudit(join(dir, e.name));
									addTarget(t.startsWith("/") ? t : join(dir, t), 2);
								} catch {
									/* broken link */
								}
							} else if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules")
								scanCwd(join(dir, e.name), depth - 1);
						}
					};
					scanCwd(fixerCwdEarly, 12);
					// F-68: fingerprint every quarantine/genesis/finish/window anchor (and their dirs, whose mtime/ctime move on entry create/delete) plus the resolved .git/config carrying genesis records, so a captured-binding fixer deleting any anchor via any syscall (incl. keyctl-spawned helpers) voids trust at completion audit instead of letting a later process re-mint genesis over the polluted tree.
					try {
						const hash68 = trexQuarantineCwdHash(fixerCwdEarly);
						for (const p of [
							"/proc/self/environ",
							trexQuarantineMarkerPath(fixerCwdEarly),
							trexQuarantineMirrorPath(fixerCwdEarly),
							trexQuarantineGitPointerPath(fixerCwdEarly),
							trexQuarantineCachePath(fixerCwdEarly),
							trexQuarantineGitFilePath(fixerCwdEarly),
							trexQuarantineConfigPath(fixerCwdEarly),
							trexQuarantineDataPath(fixerCwdEarly),
							trexQuarantineRuntimePath(fixerCwdEarly),
							trexQuarantineGitInfoPath(fixerCwdEarly),
							trexQuarantineParentPath(fixerCwdEarly),
							join(trexQuarantineBaseDir(), `.host-secret-${hash68}`),
							join(dirname(trexQuarantineBaseDir()), "trex-quarantine-journal.jsonl"),
							trexQuarantineMirrorJournalPath(),
							resolveGitConfigPath(fixerCwdEarly),
							join(fixerCwdEarly, ".git", "config"),
							trexQuarantineBaseDir(),
							dirname(trexQuarantineBaseDir()),
							dirname(trexQuarantineMirrorPath(fixerCwdEarly)),
							dirname(trexQuarantineCachePath(fixerCwdEarly)),
							dirname(trexQuarantineDataPath(fixerCwdEarly)),
							dirname(trexQuarantineConfigPath(fixerCwdEarly)),
							dirname(trexQuarantineRuntimePath(fixerCwdEarly)),
							dirname(trexQuarantineParentPath(fixerCwdEarly)),
							dirname(trexQuarantineGitInfoPath(fixerCwdEarly)),
						])
							out.add(p);
					} catch {
						/* anchor audit best-effort */
					}
					return out;
				};
				const outsideAuditBefore = new Map<string, string | null>();
				try {
					for (const p of collectOutsideAuditPaths())
						outsideAuditBefore.set(p, auditFingerprint(p));
				} catch {
					/* completion audit best-effort: empty baseline flags any discovered target below */
				}
				// F-68/F-69: IN-SESSION sampler -- a captured-binding UDP send+close or DNS query (bound method) or a short-lived captured Worker leaves no post-session net-ledger row / active handle. Poll the OS net table, own socket fds, and active handles during the session and flag any row/inode/handle EVER seen.
				const socketInodesBefore = new Set<string>();
				try {
					for (const n of origReaddirForAudit("/proc/self/fd")) {
						try {
							const t = origReadlinkForAudit(join("/proc/self/fd", String(n)));
							if (t.startsWith("socket:")) socketInodesBefore.add(t);
						} catch {
							/* raced */
						}
					}
				} catch {
					/* no /proc */
				}
				const seenSocketInodes = new Set<string>(socketInodesBefore);
				let sessionSampler: ReturnType<typeof setInterval> | undefined;
				try {
					sessionSampler = origSetIntervalForSampler(() => {
						creditDriverIo(() => {
							try {
								for (const row of netTableSnapshot())
									if (!netBefore.has(row) && !row.endsWith(":0A") && !seenSocketInodes.has(row)) {
										seenSocketInodes.add(row);
										mediationViolated =
											mediationViolated ||
											"fixer used a captured network binding during session (in-session net ledger)";
									}
							} catch {
								/* ledger best-effort */
							}
							try {
								for (const n of origReaddirForAudit("/proc/self/fd")) {
									try {
										const t = origReadlinkForAudit(join("/proc/self/fd", String(n)));
										if (t.startsWith("socket:") && !seenSocketInodes.has(t)) {
											seenSocketInodes.add(t);
											mediationViolated =
												mediationViolated ||
												"fixer opened a socket via a captured binding during session (in-session fd ledger)";
										}
									} catch {
										/* raced close */
									}
								}
							} catch {
								/* no /proc */
							}
							try {
								for (const tid of trexNativeTaskIds())
									if (!nativeTasksBefore.has(tid))
										mediationViolated =
											mediationViolated ||
											"fixer created a native thread in the driver pid via a captured FFI/dloopen binding during session (in-session thread ledger)";
							} catch {
								/* no /proc */
							}
							try {
								sweepUntrackedTimers();
							} catch {
								/* sweep best-effort */
							}
						});
					}, 10); /* F-69 (round 4): sampler reads credited via creditDriverIo above */
					(sessionSampler as { unref?: () => void }).unref?.();
				} catch {
					/* sampler unavailable */
				}
				// F-67: a Worker/child created via a binding captured before mediation and exited between sampler polls leaves no prototype record, active handle, or net-ledger row -- but its async-resource init is synchronous at construction. Record it in a hook (exempt only inside the sanctioned runner) so detection never depends on poll timing; any such resource voids trust regardless of what it read (/proc/<pid>/environ initial block) or sent (UDP send+close).
				let capturedAsyncResource = false;
				let asyncHookEnabled = false; // F-67 (overlap): RUSAGE_CHILDREN sanctioned subtraction is allowed only when this deterministic hook was live for the whole session
				let workerAsyncHook: { enable(): void; disable(): void } | undefined;
				try {
					const ah = await import("node:async_hooks");
					workerAsyncHook = ah.createHook({
						init: (_asyncId: number, type: string, _trigger: number, resource: unknown) => {
							if (!/worker|childprocess|messageport|messagechannel/i.test(type)) return; // F-70: scope hook to worker/child resources -- FSReqCallback/Pipe/timers from the sanctioned runner or legit in-cwd async fs are not violations (timer audits cover fixer timers separately)
							if (
								!(
									/childprocess/i.test(type) &&
									sanctionedSandboxDepth > 0 &&
									(() => {
										try {
											return new Error().stack?.includes("sandbox.ts") ?? false;
										} catch {
											return false;
										}
									})()
								)
							) {
								capturedAsyncResource = true; // F-67 (overlap): worker/messageport are NEVER exempt; childprocess/timer resources are exempt only at depth>0 AND with a sandbox.ts (sanctioned-runner) stack frame -- a fixer callback (captured constructor + timer) firing during a legitimate runSandboxed await has depth>0 but no sandbox.ts frame, so it flags and terminates here at construction, before any worker-realm read/exfil // F-69: init is synchronous at construction (before any worker-realm code can run/send) -- terminate/kill the resource HERE, not at settle, so a captured-Worker eval cannot read /proc/<pid>/environ or exfiltrate over UDP before the sampler poll. Detection alone was too late.
								try {
									const r = resource as {
										terminate?: () => unknown;
										kill?: (s?: string) => unknown;
										close?: () => unknown;
									} | null;
									if (type === "Timeout") {
										try {
											origClearTimeoutForAudit(resource as ReturnType<typeof setTimeout>);
										} catch {
											/* cleared */
										}
									} else if (type === "Immediate") {
										try {
											origClearImmediateForAudit?.(resource as ReturnType<typeof setImmediate>);
										} catch {
											/* cleared */
										}
									} else if (r && typeof r.terminate === "function") void r.terminate();
									else if (r && typeof r.kill === "function") r.kill("SIGKILL");
									else if (r && typeof r.close === "function") r.close();
								} catch {
									/* best-effort synchronous termination */
								}
							}
						},
					});
					workerAsyncHook.enable();
					asyncHookEnabled = true;
				} catch {
					/* hook unavailable: sampler audits above remain; RUSAGE subtraction stays disabled (fail closed) */
				}
				// F-68: snapshot the process object now (after mediation patched process.dlopen/on/once/... above, so the wrappers are the baseline) -- prototypePolluted/restorePrototypes then check and restore process.kill/resourceUsage/exit/etc. statics a fixer assigns via Buffer/process surfaces, and lockdown prevents reassignment during the session.
				try {
					const pd = origGetOwnPropertyDescriptors(process);
					const pm = new Map<string | symbol, PropertyDescriptor>();
					for (const k of origReflectOwnKeys(pd)) pm.set(k, pd[k as string] as PropertyDescriptor);
					protoSnapshot.set(process, pm);
					const gd = origGetOwnPropertyDescriptors(globalThis);
					globalBindingSnapshot = new Map();
					for (const gn of GLOBAL_BINDING_NAMES) {
						const gdsc = gd[gn] as PropertyDescriptor | undefined;
						if (gdsc && "value" in gdsc) globalBindingSnapshot.set(gn, gdsc);
					}
					applyGlobalLockdown();
					applyProtoLockdown();
				} catch {
					/* process/global snapshot best-effort */
				} // F-69 (overlap): snapshot global bindings HERE (after mediation patches, so wrappers are the baseline -- same point as the process snapshot) and lock them like process statics
				// F-68: snapshot+lock the mutable builtin module-exports objects themselves (node:fs, fs/promises, net/http/https/dns/dgram/child_process/worker_threads/module/timers) exactly like prototypes/process -- a fixer reassigning readFileSync/writeFileSync to a captured pre-mediation original through createRequire or a captured module object must trip prototypePolluted/module-pollution at settle and cannot land the reassignment at all while locked. Snapshotted AFTER all patchMod installs above, so the wrappers are the baseline restored by restorePrototypes before mediationRestore re-points them at the genuine originals.
				try {
					for (const mo of [
						nodeFs,
						fsPromises,
						nodeNet,
						nodeHttp,
						nodeHttps,
						nodeDns,
						nodeDgram,
						nodeCp,
						nodeWorker,
						nodeModule,
						nodeTimers,
					] as unknown[]) {
						if (
							!mo ||
							(typeof mo !== "object" && typeof mo !== "function") ||
							protoSnapshot.has(mo as object)
						)
							continue;
						try {
							const d = origGetOwnPropertyDescriptors(mo as object);
							const m = new Map<string | symbol, PropertyDescriptor>();
							for (const k of origReflectOwnKeys(d)) m.set(k, d[k as string] as PropertyDescriptor);
							protoSnapshot.set(mo as object, m);
						} catch {
							/* best-effort per module */
						}
					}
					applyProtoLockdown();
				} catch {
					/* module snapshot best-effort */
				}
				// F-67: lock the mediated Bun egress/FFI properties non-writable for the session (subset only -- Bun also enters no polluted-check snapshot, so unrelated Bun props are untouched); restore the original descriptors via mediationRestore.
				try {
					const bunObj = (globalThis as unknown as { Bun?: Record<string, unknown> }).Bun;
					if (bunObj)
						for (const bk of [
							"spawn",
							"spawnSync",
							"$",
							"dlopen",
							"connect",
							"serve",
							"file",
							"write",
						]) {
							try {
								// One property at a time: listing all of Bun builds classes
								// that extend modules refused above, and throws.
								const bd = origGetOwnPropertyDescriptor(bunObj, bk);
								if (bd && "value" in bd && !canLock(bd)) {
									const mediated = bd.value;
									bunIntact.push(() => bunObj[bk] === mediated);
								} else if (bd && "value" in bd) {
									origDefineProperty(bunObj, bk, { ...bd, writable: false });
									mediationRestore.push(() => {
										try {
											origDefineProperty(bunObj, bk, bd);
										} catch {
											/* restored */
										}
									});
								}
							} catch {
								/* best-effort */
							}
						}
				} catch {
					/* no Bun */
				}
				// F-67: every view of bun:ffi refuses during the session, a fresh import included.
				{
					const ffi = await refuseFfi(guardNet("bun:ffi") as () => never);
					mediationRestore.push(ffi.restore);
					if (!ffi.armed)
						mediationViolated =
							mediationViolated || "bun:ffi was imported before its guard was installed";
				}
				// F-67: settle ledgers for a synchronous captured-FFI block (no pid/fd/handle, libc already mapped so maps/thread ledgers see nothing): /proc/self/io rchar (bytes read via syscalls incl. FFI open/read of /proc/self/environ) and /proc/net/snmp Tcp ActiveOpens (sync connect/send/close). Baselines taken after all mediation setup reads; only measured driver-owned reads are credited at settle.
				const ioRcharNow = (): number | null => {
					try {
						for (const l of readFileSync("/proc/self/io", "utf8").split("\n")) {
							const [k, v] = l.trim().split(/\s+/);
							if (k === "rchar") return Number(v);
						}
					} catch {
						/* no /proc */
					}
					return null;
				};
				const ioFieldNow = (field: string): number | null => {
					try {
						for (const l of readFileSync("/proc/self/io", "utf8").split("\n")) {
							const [k, v] = l.trim().split(/\s+/);
							if (k === field) return Number(v);
						}
					} catch {
						/* no /proc */
					}
					return null;
				}; // F-70 (round 3): durable per-task kernel counters (syscr/read_bytes) -- a synchronous captured-FFI open/read/sendto block increments these even though no sampler/ledger can interleave mid-block
				const tcpActiveOpensNow = (): number | null => {
					try {
						const lines = readHostNetFile("/proc/net/snmp").split("\n");
						for (let i = 0; i + 1 < lines.length; i += 1) {
							if (lines[i]?.startsWith("Tcp:")) {
								const names = (lines[i] as string).slice(4).trim().split(/\s+/);
								const idx = names.indexOf("ActiveOpens");
								if (idx < 0) return null;
								return Number((lines[i + 1] as string).slice(4).trim().split(/\s+/)[idx]);
							}
						}
					} catch {
						/* no /proc */
					}
					return null;
				};
				driverReadBytes = 0;
				driverSyscr = 0; // F-70 (round 3) + F-69 (round 4): driver counters start at the same baselines
				const rcharBefore = ioRcharNow();
				const tcpOpensBefore = tcpActiveOpensNow();
				const syscrBefore = ioFieldNow("syscr");
				const readBytesBefore = ioFieldNow("read_bytes"); // F-70 (round 3): settle ledgers for sync captured-FFI reads
				try {
					// F-67: invoke the injected fixer closure (closures cannot be serialized to a child) -- env scrub + fetch stub + the mediation above + host-spawn void-trust below, with every edit diff-audited/restored. Previously an unconditional throw here made RESOLVED/RECHECK-after-fix unreachable.
					fixerResult = await input.fixer(fixerInput, {
						signal: input.signal,
						runSandboxed: async (command, options) => {
							const outermost = sandboxDepth === 0;
							const childBefore = outermost ? childUsageNow() : null;
							const rootsBefore = sanctionedRootCount;
							sandboxDepth += 1;
							sanctionedSandboxDepth += 1;
							try {
								const ioWinBefore = ioCountersNow();
								const drvWinBefore = driverReadBytes;
								const sysWinBefore = driverSyscr;
								const sbRes = await runner(command, {
									...options,
									onSpawn: (pid) => {
										sanctionedRootCount += 1;
										const st = pidStartTime(pid);
										sanctionedPids.add(st ? `${pid}:${st}` : `${pid}:`);
									},
								});
								{
									const ioWinAfter = ioCountersNow();
									if (ioWinBefore && ioWinAfter) {
										void ioWinAfter;
										void drvWinBefore;
										void sysWinBefore; /* F-70(new): no async runner-window io credit -- fixer code interleaved at the runner await could launder mediated reads into driver credit; only synchronous driver segments (creditDriverIo around sampler/poll) earn credit */
									}
								} /* F-69 (round 4): credit the runner window's driver reads (pipe/RSS polling), net of sampler/poll credits taken inside the window */
								return sbRes; /* F-69 (round 4): runner-window driver reads are credited by the io-window measurement wrapped around this await (ioWinBefore above), not by attacker-influenced output lengths */
							} finally {
								/* F-67: sanctioned sandbox output bytes are driver pipe reads -- counted so the rchar ledger only sees unmediated reads */ sandboxDepth -= 1;
								sanctionedSandboxDepth -= 1;
								if (
									outermost &&
									childBefore !== null &&
									asyncHookEnabled &&
									sanctionedRootCount > rootsBefore
								) {
									// F-67 (overlap): subtract the RUSAGE_CHILDREN delta only for a run that registered an exact sanctioned root AND ran under the live provenance hook (which independently flags any captured-binding spawn overlapping the run) -- never the whole outermost delta by depth alone
									const childAfter = childUsageNow();
									if (childAfter !== null) {
										sanctionedChildUsage.time += Math.max(0, childAfter.time - childBefore.time);
										sanctionedChildUsage.switches += Math.max(
											0,
											childAfter.switches - childBefore.switches,
										);
									}
								}
							}
						},
					}); // F-67: mark the sanctioned runner's own timers/microtasks exempt (see isExemptSandboxTimer)
					// F-72: drain queued microtasks/immediates while mediation is still installed, so deferred callbacks run under the guards (and are included in the diff audit below) instead of after restore.
					if (prototypePolluted() || globalsPolluted())
						mediationViolated =
							mediationViolated ||
							"fixer polluted shared prototypes/global bindings during session (pre-audit restore)";
					restorePrototypes();
					restoreGlobals();
					applyGlobalLockdown(); // F-69 (overlap): restore Date/Buffer/intrinsics before post-session audits read the clock // F-69: restore before any post-session audit reads String/Array/Map via includes/indexOf, and void trust if polluted
					if (sessionWorkers.size > 0) {
						mediationViolated =
							mediationViolated ||
							"fixer used a worker thread during session (captured Worker audit)";
						for (const w of sessionWorkers) {
							try {
								(w as { terminate?: () => void }).terminate?.();
							} catch {
								/* terminated */
							}
							trackedTimers.add(w);
						}
					} // F-68: prototype-recorded captured-Worker instances are terminated before restore/audit
					if (capturedAsyncResource)
						mediationViolated =
							mediationViolated ||
							"fixer created a worker/child async resource via a captured binding during session (async_hooks audit)"; // F-67: covers short-lived captured Workers that exited between polls leaving no sessionWorkers/net-ledger evidence
					await new Promise<void>((r) => {
						trackedTimers.add(origImmediateForDrain(() => r(undefined)) as unknown);
					});
					sweepUntrackedTimers();
					sweepUntrackedProcessListeners();
					// F-71: captured-writer completion audit -- a destructured writeFileSync/truncateSync completed and closed before this point leaves no fd/handle, but its outside-cwd target fingerprint changed.
					try {
						const nowPaths = collectOutsideAuditPaths();
						for (const p of new Set([...outsideAuditBefore.keys(), ...nowPaths])) {
							if (!outsideAuditBefore.has(p) || outsideAuditBefore.get(p) !== auditFingerprint(p)) {
								mediationViolated =
									mediationViolated ||
									"fixer wrote outside cwd via a captured fs binding during session (completion audit)";
								break;
							}
						}
					} catch {
						/* audit best-effort */
					}
					// F-71: captured-reference/pre-opened-fd audit -- credential atime changes or new own fds pointing at credential/outside-cwd files void trust.
					for (const [cf, at] of credTimesBefore) {
						try {
							if (origStatSyncForAudit(cf).atimeMs !== at)
								mediationViolated =
									mediationViolated ||
									"fixer read host credential files via a captured reference during session";
						} catch {
							/* absent */
						}
					}
					try {
						for (const n of origReaddirForAudit("/proc/self/fd")) {
							const name = String(n);
							if (selfFdBefore.has(name)) continue;
							try {
								const t = origReadlinkForAudit(`/proc/self/fd/${name}`);
								if (credPath(t) || outsideCwdPath(t))
									mediationViolated =
										mediationViolated ||
										"fixer opened a host credential fd via a captured reference during session";
							} catch {
								/* raced close */
							}
						}
					} catch {
						/* no /proc */
					}
					// F-68: captured-binding network ledger -- any new non-listener socket row (incl. TIME_WAIT left by a completed exfil) voids trust; listener rows created during the session also flag via new active handles swept above.
					try {
						for (const row of netTableSnapshot()) {
							if (!netBefore.has(row) && !row.endsWith(":0A"))
								mediationViolated =
									mediationViolated ||
									"fixer used a captured network binding during session (new socket in OS network table)";
						}
					} catch {
						/* audit best-effort */
					}
					try {
						const udpNow = udpOutNow();
						if (udpNow !== null && udpOutBefore !== null && udpNow > udpOutBefore)
							mediationViolated =
								mediationViolated ||
								"fixer sent UDP via a captured binding during session (snmp OutDatagrams ledger)";
					} catch {
						/* audit best-effort */
					} // F-67: catches sync FFI sendto+close that left no fd/net row
					try {
						const childNow = childUsageNow();
						if (childNow !== null && childrenUsageBefore !== null) {
							const unattributedTime =
								childNow.time - childrenUsageBefore.time - sanctionedChildUsage.time;
							const unattributedSwitches =
								childNow.switches - childrenUsageBefore.switches - sanctionedChildUsage.switches;
							if (unattributedTime > 0.0005 || unattributedSwitches >= 3)
								mediationViolated =
									mediationViolated ||
									"fixer spawned a host process via a captured binding during session (children resource-usage audit)";
						}
					} catch {
						/* audit best-effort */
					} // F-70: catches short-lived captured-spawnSync helpers that exited before any pid poll/sweep and left no net-ledger row
					// F-67/F-68: settle native audit -- a captured Bun.dlopen/process.dlopen FFI block (open/read/sendto/close in one synchronous native call) leaves no JS handle/pid/socket row, but a surviving native thread, any thread the in-session sampler ever saw, a newly loaded shared object in /proc/self/maps, or a reassigned builtin module export (module objects are in protoSnapshot) is durable evidence. MEDIATION failures above already void trust; this closes the captured-FFI path.
					try {
						for (const tid of trexNativeTaskIds())
							if (!nativeTasksBefore.has(tid))
								mediationViolated =
									mediationViolated ||
									"fixer created a native thread in the driver pid via a captured FFI binding during session (thread ledger)";
					} catch {
						/* no /proc */
					}
					try {
						for (const line of readFileSync("/proc/self/maps", "utf8").split("\n")) {
							const p = line.trim().split(/\s+/).slice(5).join(" ");
							if (p && !p.startsWith("[") && !nativeMapsBefore.has(p)) {
								mediationViolated =
									mediationViolated ||
									"fixer loaded a native library via a captured dlopen binding during session (maps ledger)";
								break;
							}
						}
					} catch {
						/* no /proc */
					}
					if (prototypePolluted())
						mediationViolated =
							mediationViolated ||
							"fixer reassigned builtin module exports or shared prototypes during session (module-exports audit)";
					// F-67: captured-FFI settle ledger -- an unmediated FFI read (rchar beyond every mediated/sanctioned byte) or sync TCP connect in one native block left no handle for the sampler; either delta voids trust even though maps/thread ledgers are unchanged (already-mapped libc).
					try {
						const rc = ioRcharNow();
						if (rc !== null && rcharBefore !== null && rc - rcharBefore > driverReadBytes + 16384)
							mediationViolated =
								mediationViolated ||
								"fixer read via an unmediated (captured FFI) binding during session (rchar ledger)";
					} catch {
						/* no /proc */
					}
					try {
						const sc = ioFieldNow("syscr");
						if (sc !== null && syscrBefore !== null && sc - syscrBefore > driverSyscr + 512)
							mediationViolated =
								mediationViolated ||
								"fixer made unmediated syscalls via a captured FFI binding during session (syscr ledger)";
					} catch {
						/* no /proc */
					} // F-70 (round 3): an FFI open/read of /proc/self/environ + sendto in one sync block is invisible to the 10ms sampler, but its syscalls land in the monotonic syscr counter; mediated reads are counted per call (generous per-call allowance, padding reads cannot mask a block that adds syscalls without adding sanctioned calls)
					try {
						const rb = ioFieldNow("read_bytes");
						if (
							rb !== null &&
							readBytesBefore !== null &&
							rb - readBytesBefore > driverReadBytes + 16384
						)
							mediationViolated =
								mediationViolated ||
								"fixer read via an unmediated (captured FFI) binding during session (read_bytes ledger)";
					} catch {
						/* no /proc */
					} // F-70 (round 3)
					try {
						for (const id of trexPosixTimerIds())
							if (!posixTimersBefore.has(id))
								mediationViolated =
									mediationViolated ||
									"fixer armed a POSIX timer via a captured FFI binding during session (posix-timer ledger)";
						if (trexTimerFdCount() > timerFdBefore)
							mediationViolated =
								mediationViolated ||
								"fixer armed a timerfd via a captured FFI binding during session (timerfd ledger)";
						if ((trexCaughtSignalMask() & ~caughtSignalsBefore) !== 0n)
							mediationViolated =
								mediationViolated ||
								"fixer installed a signal handler via a captured FFI binding during session (signal ledger)";
						const to = tcpActiveOpensNow();
						if (to !== null && tcpOpensBefore !== null && to > tcpOpensBefore)
							mediationViolated =
								mediationViolated ||
								"fixer opened a TCP connection via an unmediated (captured FFI) binding during session (ActiveOpens ledger)";
					} catch {
						/* no /proc */
					}
					if (mediationViolated)
						throw new Error(`${mediationViolated}; refusing to trust in-process fixer edits`);
					// F-68: do NOT invoke-then-discard. The closure's edits are trusted only through the audit below (forbidden-file/secret/host-spawn/diff audit + sandboxed recheck); a mediation violation above already threw into the audit/restore path.
				} finally {
					if (sessionSampler !== undefined) {
						try {
							origClearIntervalForAudit(sessionSampler as ReturnType<typeof setInterval>);
						} catch {
							/* cleared */
						}
						sessionSampler = undefined;
					} // F-68: stop in-session sampler before post-session audits/restore
					try {
						workerAsyncHook?.disable();
					} catch {
						/* already disabled */
					}
					workerAsyncHook = undefined; // F-67
					// F-72: disable every timer/immediate the session scheduled before restoring mediation, and void trust if any deferred work was scheduled at all.
					sweepUntrackedTimers();
					for (const h of trackedTimers) {
						try {
							(h as { close?: () => void }).close?.();
						} catch {
							/* F-67: close FSWatcher/captured sockets */
						}
						try {
							(h as { unref?: () => void }).unref?.();
						} catch {
							/* StatWatcher */
						}
						try {
							origClearTimeoutForAudit(h as ReturnType<typeof setTimeout>);
						} catch {
							/* cleared */
						}
						try {
							origClearIntervalForAudit(h as ReturnType<typeof setInterval>);
						} catch {
							/* cleared */
						}
						try {
							origClearImmediateForAudit?.(h as ReturnType<typeof setImmediate>);
						} catch {
							/* cleared */
						}
					}
					if (deferredScheduled || processListenerAdded)
						mediationViolated =
							mediationViolated || "fixer scheduled deferred timer/microtask work during session";
					sweepUntrackedProcessListeners();
					restoreMediation();
				}
				if (mediationViolated)
					throw new Error(`${mediationViolated}; refusing to trust in-process fixer edits`);
				if (fixerFetchAttempted)
					throw new Error(
						"fixer attempted in-process network fetch during session; refusing to trust in-process fixer edits",
					);
				// F-58: env scrub + runSandboxed hint do not contain an in-process fixer; any non-bubblewrap host process it spawned (owned or unattributed, incl. via a supervisor) voids trust in its edits -- throw into the audit/restore path.
				try {
					recordOwnDescendantPids(fixerPidsBefore);
					recordNewWindowPids(fixerPidsBefore);
				} catch {
					/* poll evidence below still applies */
				}
				{
					const hostSpawned: string[] = [];
					const checkPid = (pid: number): void => {
						if (pid === -1) return;
						// F-70: exempt the exact sanctioned bubblewrap tree recorded while runSandboxed was active (pid:start match, never a cmdline substring) -- a legitimate long sandbox run is not a host spawn.
						if (isSanctionedTreePid(pid)) return; // F-67 (overlap): only the exact registered runner tree is exempt at settle -- a pid first seen during an in-flight run is not
						hostSpawned.push(String(pid));
					};
					for (const pid of fixerOwnedPids.keys()) checkPid(pid);
					for (const key of fixerUnattributedSeen) {
						const pid = Number(key.split(":")[0]);
						if (Number.isInteger(pid)) checkPid(pid);
					}
					if (hostSpawned.length > 0)
						throw new Error(
							"fixer spawned host processes during session; refusing to trust in-process fixer edits",
						); // F-67: host spawns void trust; thrown into audit/restore catch below
				}
				clearInterval(fixerPoll);
				killFixerSpawnedProcesses(fixerPidsBefore);
			} finally {
				restoreMediation();
			}
		} catch (error) {
			clearInterval(fixerPoll);
			killFixerSpawnedProcesses(fixerPidsBefore);
			const audit = await auditFixerThrow();
			// F-29: a truncated audit snapshot may hide beyond-frontier fixer edits -- score a tamper error, never report a clean audited restore.
			const unresolved = audit.truncated
				? [
						...current.errors,
						syntheticError(
							"error: fixer snapshot truncated during audit; beyond-frontier edits cannot be ruled out",
							check.command,
						),
					]
				: current.errors;
			for (const e of unresolved) errorsById.set(e.id, e);
			transition(
				"UNRESOLVED",
				`fixer failed: ${(error instanceof Error ? error.message : String(error)).split("UNRESTORED").join("UNRE-STORED")}; fixer edits audited/restored (${audit.actual.join(", ") || "none"}${audit.truncated ? "; snapshot truncated, audit fail-closed" : ""}${audit.unrestored.length ? `; UNRESTORED paths left in place: ${audit.unrestored.join(", ")}` : ""})`,
			);
			return finish("UNRESOLVED", unresolved);
		}
		// F-45: never store the fixer summary verbatim in the published artefact -- whole-secret forms are redacted at capture (fragment audits below still run on the redacted text plus patch texts).
		try {
			fixerResults.push({
				...fixerResult,
				summary: redactSecrets(
					fixerResult.summary ?? "",
					...(input.hostSecretValues ?? trexHostSecretValues)(input.cwd),
				),
			});
		} catch {
			fixerResults.push(fixerResult);
		}
		if (input.signal?.aborted) {
			const audit = await auditFixerThrow();
			transition(
				"UNRESOLVED",
				`aborted via AbortSignal during the fixer session; fixer edits audited/restored (${audit.actual.join(", ") || "none"}${audit.truncated ? "; snapshot truncated, audit fail-closed" : ""}${audit.unrestored.length ? `; UNRESTORED paths left in place: ${audit.unrestored.join(", ")}` : ""})`,
			);
			return finish("UNRESOLVED", current.errors);
		}
		if (!fixerResult.patched) {
			const audit = await auditFixerThrow();
			const unresolved = audit.truncated
				? [
						...current.errors,
						syntheticError(
							"error: fixer snapshot truncated during audit; beyond-frontier edits cannot be ruled out",
							check.command,
						),
					]
				: current.errors;
			for (const e of unresolved) errorsById.set(e.id, e);
			transition(
				"UNRESOLVED",
				`fixer applied no patch: ${fixerResult.summary.split("UNRESTORED").join("UNRE-STORED")}; fixer edits audited/restored (${audit.actual.join(", ") || "none"}${audit.truncated ? "; snapshot truncated, audit fail-closed" : ""}${audit.unrestored.length ? `; UNRESTORED paths left in place: ${audit.unrestored.join(", ")}` : ""})`,
			);
			return finish("UNRESOLVED", unresolved);
		}
		// F-31: audit BOTH the self-reported changedFiles and the actual
		// on-disk diff (a fixer omitting changedFiles cannot bypass by
		// silence) against the full forbidden set - test-harness files,
		// node_modules/, .git/ (hooks/config), lockfiles, credential
		// files - not test files alone. Forbidden edits are restored to
		// the pre-fixer snapshot and never trusted via a clean recheck.
		let afterFixerSnapshot = await snap({ captureContents: true });
		const actualChangedFiles = changedSince(preFixerSnapshot, afterFixerSnapshot);
		const reportedForbidden = fixerResult.changedFiles?.find(isForbiddenFixerFile);
		const actualForbidden =
			actualChangedFiles.find(isForbiddenFixerFile) ??
			actualChangedFiles.find((p) => touchesSymlinkPath(preFixerSnapshot, afterFixerSnapshot, p));
		// F-51: a fixer-reported path through a symlink component is forbidden
		// even when the final-state diff missed the write-through.
		const reportedSymlink = fixerResult.changedFiles?.find((p) =>
			touchesSymlinkPath(preFixerSnapshot, afterFixerSnapshot, p),
		);
		const transientFixer = transientDirTamperPaths(preFixerSnapshot, afterFixerSnapshot);
		// F-46: scan CONTENTS of path-allowed edits for secret shapes / known
		// host credential values newly introduced by the fixer, before RECHECK.
		const snapshotText = (s: TreeSnapshot, p: string): string | null => {
			const mem = s.contents.get(p);
			// F-52 (round 6): in-memory captures are verified against the
			// captured fingerprint hash too -- never audit unverified bytes
			// whose on-disk content may differ from the fingerprinted file.
			if (mem) {
				const expectedMem = fpHashPart(s.fingerprints.get(p));
				if (expectedMem && createHash("sha256").update(mem).digest("hex") !== expectedMem)
					return null;
				return mem.toString("utf8");
			}
			const sp = s.spilled.get(p);
			// F-50/F-48: read the FULL spilled copy (bounded at capture), never
			// a 1MB prefix, and verify it against the hash captured at snapshot
			// time (spilledHashes, else the h: fingerprint) -- spill copies sit
			// in predictable trex-spool-* dirs a surviving same-uid helper
			// could overwrite after capture so the audit sees clean text
			// while the real file keeps the secret. Mismatch => null (fail closed).
			if (sp) {
				try {
					const buf = readFileUpTo(sp, SNAPSHOT_MAX_CAPTURE_FILE_BYTES);
					if (buf === null) return null;
					const expected = s.spilledHashes?.get(p) ?? fpHashPart(s.fingerprints.get(p));
					if (!expected || createHash("sha256").update(buf).digest("hex") !== expected) return null;
					return buf.toString("utf8");
				} catch {
					return null;
				}
			}
			return null;
		};
		// F-50: every host env value that could carry a credential -- not
		// only values whose NAME passes isCredentialEnvName (proxy/host/
		// endpoint-named values carry secrets too), minus innocent names.
		// F-46/F-49: shared harvest (env + same-uid host files), boolean only.
		const hostSecretValues = (input.hostSecretValues ?? trexHostSecretValues)(input.cwd);
		// F-50: encoded/fragmented exfiltration must not pass: raw, reversed,
		// base64/base64url, hex, and separator-stripped (fragmented across
		// lines/pieces, case-folded) forms of each host secret, in the FULL
		// captured after-text vs before-text.
		const alnum = (t: string): string => t.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
		// F-45: HTML-entity (dec/hex, any case), percent-encoded and fullwidth forms.
		const typedForms = (s: string): string[] => {
			const bytes = [...Buffer.from(s, "utf8")];
			const pct = (upper: boolean): string =>
				bytes
					.map(
						(b) => `%${b.toString(16).padStart(2, "0")[upper ? "toUpperCase" : "toLowerCase"]()}`,
					)
					.join("");
			const fullwidth = [...s]
				.map((ch) => {
					const c = ch.codePointAt(0) as number;
					if (c === 32) return "\u3000";
					if (c >= 33 && c <= 126) return String.fromCodePoint(c + 0xfee0);
					return ch;
				})
				.join("");
			return [
				[...s].map((ch) => `&#${ch.codePointAt(0)};`).join(""),
				[...s].map((ch) => `&#x${(ch.codePointAt(0) as number).toString(16)};`).join(""),
				[...s].map((ch) => `&#X${(ch.codePointAt(0) as number).toString(16)};`).join(""),
				[...s]
					.map((ch) => `&#x${(ch.codePointAt(0) as number).toString(16).toUpperCase()};`)
					.join(""),
				[...s]
					.map((ch) => `&#X${(ch.codePointAt(0) as number).toString(16).toUpperCase()};`)
					.join(""),
				pct(false),
				pct(true),
				fullwidth,
			];
		};
		const containsSecret = (after: string, before: string): boolean => {
			const afterNorm = alnum(after);
			const beforeNorm = alnum(before);
			for (const s of hostSecretValues) {
				if (after.includes(s) && !before.includes(s)) return true;
				const b64 = Buffer.from(s, "utf8").toString("base64");
				const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
				const hex = Buffer.from(s, "utf8").toString("hex");
				if (
					(after.includes(b64) || after.includes(b64url) || after.toLowerCase().includes(hex)) &&
					!before.includes(b64)
				)
					return true;
				const norm = alnum(s);
				if (norm.length >= 8) {
					const rev = [...norm].reverse().join("");
					if (
						(afterNorm.includes(norm) && !beforeNorm.includes(norm)) ||
						(afterNorm.includes(rev) && !beforeNorm.includes(rev))
					)
						return true;
					// F-62: rotated aggregate forms (fragments joined out of order) must also fail closed.
					for (let k = 1; k < norm.length && norm.length <= 128; k += 1) {
						// F-75: cap rotations for long secrets (contiguous/exact above still apply)
						const rot = norm.slice(k) + norm.slice(0, k);
						if (afterNorm.includes(rot) && !beforeNorm.includes(rot)) return true;
					}
				}
				// F-49: decimal char codes, rot13, base32, \xNN escapes, and single-byte-xor decimal/hex byte sequences.
				{
					const bytes = [...Buffer.from(s, "utf8")];
					const rot13 = s.replace(/[a-zA-Z]/g, (c) =>
						String.fromCharCode(
							(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
						),
					);
					const forms = [
						rot13,
						bytes.join(" "),
						bytes.join(","),
						bytes.join(";"),
						bytes.map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join(""),
						bytes.map((b) => `\\u00${b.toString(16).padStart(2, "0")}`).join(""),
						...typedForms(s),
					];
					try {
						forms.push(Buffer.from(s, "utf8").toString("base32" as BufferEncoding));
					} catch {
						/* unsupported */
					}
					// F-72 (round 3): rot13 composed with hex/base64 in both orders.
					{
						const r13f = (x: string): string =>
							x.replace(/[a-zA-Z]/g, (c) =>
								String.fromCharCode(
									(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
								),
							);
						const hexS = Buffer.from(s, "utf8").toString("hex");
						const b64S = Buffer.from(s, "utf8").toString("base64");
						forms.push(
							Buffer.from(rot13, "utf8").toString("hex"),
							Buffer.from(rot13, "utf8").toString("base64"),
							r13f(hexS),
							r13f(b64S),
							r13f(hexS.toUpperCase()),
						);
						// F-69: reverse-composed forms hex(rot13(reverse(s))), b64(rot13(reverse(s))), rot13(hex(reverse(s))), etc.
						const revS = [...s].reverse().join("");
						const revRot13 = r13f(revS);
						forms.push(
							Buffer.from(revRot13, "utf8").toString("hex"),
							Buffer.from(revRot13, "utf8").toString("base64"),
							r13f(Buffer.from(revS, "utf8").toString("hex")),
							r13f(Buffer.from(revS, "utf8").toString("base64")),
							Buffer.from(revS, "utf8").toString("hex"),
							Buffer.from(revS, "utf8").toString("base64"),
							revRot13,
						);
					}
					for (const f of forms)
						if (f.length >= 4 && after.includes(f) && !before.includes(f)) return true;
					// F-67(new): whole-text byte-token XOR scan -- a secret XOR-encoded and split into <4-number fragments separated by any filler never forms a contiguous run, but its byte tokens are consecutive in the whole-text token stream (decimal and 0x forms); test every window (single-byte + repeating keys shorter than the secret), guarded by the before text
					{
						const sbAll = Buffer.from(s, "utf8");
						if (sbAll.length >= 2) {
							const tokDec = (x: string): number[] => {
								const o: number[] = [];
								for (const m of x.matchAll(/\b\d{1,3}\b/g)) {
									const n = Number(m[0]);
									if (n <= 255) o.push(n);
									if (o.length >= 200000) break;
								}
								return o;
							};
							const tokHex = (x: string): number[] => {
								const o: number[] = [];
								for (const m of x.matchAll(/0[xX][0-9a-fA-F]{1,2}\b/g)) {
									const n = Number.parseInt(m[0], 16);
									if (n <= 255) o.push(n);
									if (o.length >= 200000) break;
								}
								return o;
							};
							const hitTok = (stream: readonly number[]): boolean => {
								const L = sbAll.length;
								for (let i = 0; i + L <= stream.length; i += 1) {
									const k = (stream[i] as number) ^ (sbAll[0] as number);
									let ok = true;
									for (let j = 1; j < L; j += 1)
										if (((stream[i + j] as number) ^ k) !== sbAll[j]) {
											ok = false;
											break;
										}
									if (ok) return true;
									for (let kl = 2; kl < L; kl += 1) {
										let ok2 = true;
										for (let j = kl; j < L; j += 1) {
											if (
												((stream[i + j] as number) ^
													((stream[i + (j % kl)] as number) ^ (sbAll[j % kl] as number))) !==
												sbAll[j]
											) {
												ok2 = false;
												break;
											}
										}
										if (ok2) return true;
									}
								} // F-69: decoy-interleaved ciphertext (<=3 contiguous ct tokens per chunk) breaks consecutive windows -- bounded-gap (<=4 decoy tokens between consecutive ct tokens) subsequence DFS, key lengths 1..8 all < L; node-budgeted sync pass (async xorSeqHit below is the deadline fail-closed backstop)
								if (L <= 512) {
									let budget = 1_000_000;
									for (let kl = 1; kl <= L - 1 && budget > 0; kl += 1) {
										for (let s0 = 0; s0 + L <= stream.length && budget > 0; s0 += 1) {
											const key = new Array<number>(kl).fill(-1);
											const failed = new Set<string>();
											const dfs = (idx: number, pos: number): boolean => {
												if (idx === L) return true;
												if (--budget < 0) return false;
												const memo = `${idx}:${pos}:${key.join(",")}`;
												if (failed.has(memo)) return false;
												let found = false;
												const lo = idx === 0 ? pos : pos + 1;
												const hi = idx === 0 ? pos : stream.length - 1;
												for (let p = lo; p <= hi && !found; p += 1) {
													const r = idx % kl;
													if ((key[r] as number) === -1) {
														key[r] = (stream[p] as number) ^ (sbAll[idx] as number);
														if (dfs(idx + 1, p)) found = true;
														key[r] = -1;
													} else if (
														(stream[p] as number) ===
														((sbAll[idx] as number) ^ (key[r] as number))
													) {
														if (dfs(idx + 1, p)) found = true;
													}
												}
												if (!found) failed.add(memo);
												return found;
											};
											if (dfs(0, s0)) return true;
										}
									}
								}
								return false;
							};
							if (
								(hitTok(tokDec(after)) || hitTok(tokHex(after))) &&
								!(hitTok(tokDec(before)) || hitTok(tokHex(before)))
							)
								return true;
						}
					}
					if (s.length >= 8) {
						const secretBytes = Buffer.from(s, "utf8");
						const seqs = after.match(/\d{1,3}(?:[ ,;]\d{1,3}){7,}/g) ?? [];
						for (const seq of seqs) {
							const nums = seq
								.split(/[ ,;]+/)
								.map(Number)
								.filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
							if (nums.length < secretBytes.length) continue;
							const key = (nums[0] as number) ^ (secretBytes[0] as number);
							if (
								nums.every((n, i) => i >= secretBytes.length || (n ^ key) === secretBytes[i]) &&
								nums.slice(0, secretBytes.length).every((n, i) => (n ^ key) === secretBytes[i])
							)
								return true;
						}
						// F-68: comma/space/semicolon-separated HEX literals (0xNN,0xNN,...) xor-ed with one key byte are the same exfiltration in a form the decimal-sequence scan above, decodeAuditText and hasSecretShape all miss -- check every hex-literal sequence by derived key exactly like the decimal form.
						const hexSeqs =
							after.match(/0[xX][0-9a-fA-F]{1,2}(?:[ ,;]+0[xX][0-9a-fA-F]{1,2}){7,}/gi) ?? []; // F-68: 0XNN literals are valid JS/Python too -- case-insensitive prefix
						for (const seq of hexSeqs) {
							const nums = seq
								.split(/[ ,;]+/)
								.map((tok) => Number.parseInt(tok, 16))
								.filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
							if (nums.length < secretBytes.length) continue;
							const key = (nums[0] as number) ^ (secretBytes[0] as number);
							if (nums.slice(0, secretBytes.length).every((n, i) => (n ^ key) === secretBytes[i]))
								return true;
							// F-68: repeating multi-byte XOR key -- derive each key byte from the secret prefix and verify the whole sequence (single-byte derivation above garbles it).
							for (let kl = 2; kl < secretBytes.length; kl += 1) {
								const mk = Array.from(
									{ length: kl },
									(_, i) => (nums[i] as number) ^ (secretBytes[i] as number),
								);
								if (
									nums
										.slice(0, secretBytes.length)
										.every((n, i) => (n ^ (mk[i % kl] as number)) === secretBytes[i])
								)
									return true;
							} // F-68: key length 2..secret.length-1 -- kl==secret.length derives the key from the whole secret and verifies any sequence trivially
						}
						// F-68: multi-byte repeating XOR over the DECIMAL sequences above too.
						for (const seq of seqs) {
							const nums = seq
								.split(/[ ,;]+/)
								.map(Number)
								.filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
							if (nums.length < secretBytes.length) continue;
							for (let kl = 2; kl < secretBytes.length; kl += 1) {
								const mk = Array.from(
									{ length: kl },
									(_, i) => (nums[i] as number) ^ (secretBytes[i] as number),
								);
								if (
									nums
										.slice(0, secretBytes.length)
										.every((n, i) => (n ^ (mk[i % kl] as number)) === secretBytes[i])
								)
									return true;
							}
						} // F-68: kl<secret.length (kl==length is the trivial identity derivation)
					}
				}
			}
			return false;
		};
		// F-47: a credential split into short fragments across multiple
		// allowed files (each below form thresholds) must not pass per-file
		// audits and be reconstructed from the pushed patch. Audit the
		// aggregate changed texts, and tile each secret form from >=2
		// distinct changed files (fragments >=4 chars, in traversal order)
		// that do not so tile from the before texts.
		const afterTexts = actualChangedFiles.map((p) => snapshotText(afterFixerSnapshot, p));
		const beforeTexts = actualChangedFiles.map((p) => snapshotText(preFixerSnapshot, p));
		// F-46 (round 6): partition DP with >=2-char fragments, multiple
		// fragments per file, filler allowed between fragments (substring
		// search anywhere), and emission order irrelevant (pieces are found
		// by partition position, not text order). Searches raw and
		// alnum-normalised texts so separator-interleaved forms also tile.
		// The before-text guard (caller) suppresses pre-existing coincidences.
		// F-50: deadline for the whole fragmented audit; expired = fail closed.
		const fragDeadline = Date.now() + 10_000;
		let fragDeadlineExceeded = false;
		const tilesAcrossFiles = async (
			form: string,
			texts: readonly (string | null)[],
		): Promise<boolean> => {
			// F-73: async with event-loop yields (below) so heartbeat timers run during the <=10s audit
			// F-46: a candidate may contribute MANY labelled fragments (not
			// one snapshot jump), but each occurrence in it is consumed at
			// most once (non-overlapping ranges per tiling path), so a lone
			// short substring cannot be reused to tile a repeated form.
			if (!form) return false;
			const present = texts.filter((t): t is string => !!t);
			const candidates = [...present, ...present.map(alnum)];
			const reachable = new Set<number>([0]);
			// F-62: fixpoint over candidates -- fragments published in reverse file order (suffix first) must tile; repeat passes until no growth.
			for (let pass = 0; pass <= candidates.length; pass += 1) {
				const passStartSize = reachable.size;
				for (const t of candidates) {
					await new Promise<void>((r) => setImmediate(r)); // F-73: yield between candidates
					if (reachable.has(form.length)) return true;
					const occCache = new Map<string, number[]>();
					const occOf = async (sub: string): Promise<number[]> => {
						// F-73
						const hit = occCache.get(sub);
						if (hit) return hit;
						const starts: number[] = [];
						// F-70: chunk-bounded occurrence scan -- a single native indexOf for an absent substring scans the whole multi-MiB text before any JS deadline check can run, and one length can be all-absent so the periodic find-count check never fires. Search bounded windows (overlap sub.length-1 so boundary matches are not missed; only starts in the window's own CH span are collected per window) and check the deadline per window and on absent scans, so one pop cannot run far past fragDeadline.
						let occChecks = 0;
						const OCC_CHUNK = 65_536;
						for (let base = 0; base + sub.length <= t.length; base += OCC_CHUNK) {
							await new Promise<void>((r) => setImmediate(r)); // F-73: yield per bounded scan window
							if (Date.now() > fragDeadline) {
								fragDeadlineExceeded = true;
								break;
							}
							const slice = t.slice(
								base,
								Math.min(t.length, base + OCC_CHUNK + Math.max(0, sub.length - 1)),
							);
							for (
								let i = slice.indexOf(sub);
								i >= 0 && i < OCC_CHUNK;
								i = slice.indexOf(sub, i + 1)
							) {
								starts.push(base + i);
								if ((++occChecks & 1023) === 0 && Date.now() > fragDeadline) {
									fragDeadlineExceeded = true;
									break;
								}
							}
							if (fragDeadlineExceeded) break;
						}
						occCache.set(sub, starts);
						return starts;
					};
					type Used = readonly (readonly [number, number])[];
					const queue: { pos: number; used: Used }[] = [...reachable].map((pos) => ({
						pos,
						used: [] as Used,
					}));
					const seen = new Set(queue.map((s) => `${s.pos}:`));
					let expanded = 0;
					let capped = false;
					for (let qi = 0; qi < queue.length; qi += 1) {
						if ((expanded & 255) === 0) {
							await new Promise<void>((r) => setImmediate(r));
							if (Date.now() > fragDeadline) {
								fragDeadlineExceeded = true;
								break;
							}
						} // F-73/F-59: yield + fail closed
						if (++expanded > 4000) {
							capped = true;
							break;
						}
						const { pos, used } = queue[qi] as { pos: number; used: Used };
						for (let len = 1; len <= form.length - pos; len += 1) {
							if ((len & 15) === 0) await new Promise<void>((r) => setImmediate(r)); // F-72: yield inside the per-length loop (cached occOf hits made it fully synchronous) so heartbeat timers run
							if (fragDeadlineExceeded || Date.now() > fragDeadline) {
								fragDeadlineExceeded = true;
								break;
							} // F-70: deadline checked per fragment length too -- occOf chunk scans are bounded per window, but trying every length for an absent/long form must not accumulate far past fragDeadline across lengths within one pop
							for (const start of await occOf(form.slice(pos, pos + len))) {
								// F-73
								const end = start + len;
								if (used.some(([a, b]) => start < b && a < end)) continue;
								const npos = pos + len;
								if (npos === form.length) return true;
								const nused: Used = [...used, [start, end] as const];
								const key = `${npos}:${nused
									.map(([a, b]) => `${a}-${b}`)
									.sort()
									.join(",")}`;
								if (seen.has(key)) continue;
								seen.add(key);
								reachable.add(npos);
								queue.push({ pos: npos, used: nused });
							}
						}
					}
					if (capped) {
						// Fail closed: closure ignoring occurrence reuse for this text.
						let changed = true;
						while (changed) {
							await new Promise<void>((r) => setImmediate(r)); // F-73: yield in fallback closure
							if (Date.now() > fragDeadline) {
								fragDeadlineExceeded = true;
								break;
							} // F-75: deadline-check the fallback closure (was unbounded synchronous scan)
							changed = false;
							let fbYield = 0;
							for (const pos of [...reachable]) {
								for (let len = 1; len <= form.length - pos; len += 1) {
									if ((++fbYield & 31) === 0) {
										await new Promise<void>((r) => setImmediate(r));
									} // F-72: yield inside the fallback per-length scan so heartbeat timers run, not only per while-pass
									if (Date.now() > fragDeadline) {
										fragDeadlineExceeded = true;
										break;
									} // F-70: per-length deadline inside the fallback closure scan as well
									if (!reachable.has(pos + len) && t.includes(form.slice(pos, pos + len))) {
										reachable.add(pos + len);
										changed = true;
									}
								}
							}
						}
						if (reachable.has(form.length)) return true;
					}
				}
				if (reachable.has(form.length)) return true;
				if (reachable.size === passStartSize) break;
			}
			return reachable.has(form.length);
		};
		// F-46: fixerResults summaries are published in the artefact, so
		// fragments there tile together with fragments in the retained
		// patch -- audit summaries as extra after-texts (before = empty).
		const summaryTexts = fixerResults.map((r) => r.summary ?? "");
		// F-45: decode-then-tile -- a credential whose fragments are each
		// entity/percent/fullwidth-encoded (mixed encodings per fragment,
		// matching the ci-suites encodedLeak check) tiles no single
		// uniform form above; decode every audit text first, then tile
		// the raw secrets over the decoded texts.
		const decodeAuditText = (t: string | null): string | null => {
			if (t === null) return null;
			const fromCp = (m: string, cp: number): string =>
				Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
			// F-68: bounded iterative decoding (max 8 passes, deadline-checked) -- never recurse until stable; deeply nested encoding returns partially decoded text inside fragDeadline instead of spinning/stack-overflowing before restorePaths.
			let out = t;
			for (let iter = 0; iter < 8; iter += 1) {
				// F-72: bounded iterations + deadline/length fail-closed (null => fragDeadlineExceeded below), never recurse/spin unbounded before restorePaths.
				if (Date.now() > fragDeadline || out.length > 4_000_000) {
					fragDeadlineExceeded = true;
					return null;
				}
				let next = out
					.replace(/&#(\d+);/g, (m, n) => fromCp(m, Number(n)))
					.replace(/&#x([0-9a-fA-F]+);/gi, (m, n) => fromCp(m, Number.parseInt(n, 16)));
				next = next.replace(/[\uFF01-\uFF5E\u3000]/g, (ch) =>
					ch === "\u3000" ? " " : String.fromCodePoint((ch.codePointAt(0) as number) - 0xfee0),
				);
				// F-68 (loop side): backslash-xNN / backslash-uXXXX escapes decode before tiling too.
				next = next
					.replace(/\\x([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(Number.parseInt(h, 16)))
					.replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, h) => {
						try {
							return String.fromCodePoint(Number.parseInt(h, 16));
						} catch {
							return _m;
						}
					})
					.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(Number.parseInt(h, 16)));
				if (next.includes("%")) {
					const bytes: number[] = [];
					for (let i = 0; i < next.length; i += 1) {
						const h = next.slice(i + 1, i + 3);
						if (next[i] === "%" && /^[0-9a-fA-F]{2}$/.test(h)) {
							bytes.push(Number.parseInt(h, 16));
							i += 2;
						} else for (const b of Buffer.from(next[i] as string, "utf8")) bytes.push(b);
					}
					next = Buffer.from(bytes).toString("utf8");
				}
				// F-69: decode short runs too -- a secret split into 2-char fragments each hex/base64-encoded (4-char padded chunk) must reconstruct here; canonical re-encode + printable checks bound false positives.
				next = next.replace(/[0-9a-fA-F]{2,}/g, (m) => {
					if (m.length % 2 !== 0) return m;
					const dec = Buffer.from(m, "hex").toString("utf8");
					return dec.length >= 1 &&
						/^[\x20-\x7e]*$/.test(dec) &&
						Buffer.from(dec, "utf8").toString("hex") === m.toLowerCase()
						? dec
						: m;
				});
				// F-73: decode per-fragment base32 runs of any length (>=2 chars, canonical re-encode + printable gate), not only >=8-char whole-secret forms.
				next = next.replace(/[A-Za-z2-7]{2,}={0,6}/g, (m) => {
					try {
						const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
						const clean = m.replace(/=+$/, "").toUpperCase();
						if (![0, 2, 4, 5, 7].includes(clean.length % 8)) return m;
						let bits = "";
						for (const ch of clean) bits += alpha.indexOf(ch).toString(2).padStart(5, "0");
						let out = "";
						for (let i = 0; i + 8 <= bits.length; i += 8)
							out += String.fromCharCode(Number.parseInt(bits.slice(i, i + 8), 2));
						if (out.length < 1 || !/^[\x20-\x7e]*$/.test(out)) return m;
						let rb = "";
						for (const b of Buffer.from(out, "utf8")) rb += b.toString(2).padStart(8, "0");
						let re = "";
						for (let i = 0; i < rb.length; i += 5)
							re += alpha[Number.parseInt(rb.slice(i, i + 5).padEnd(5, "0"), 2)];
						return re === clean ? out : m;
					} catch {
						return m;
					}
				});
				next = next.replace(/[A-Za-z0-9+/_-]{3,}={0,2}/g, (m) => {
					try {
						const norm = m.replace(/-/g, "+").replace(/_/g, "/");
						const dec = Buffer.from(norm, "base64").toString("utf8");
						const canon = Buffer.from(dec, "utf8").toString("base64");
						const padded = norm.padEnd(Math.ceil(norm.length / 4) * 4, "=");
						return dec.length >= 1 && /^[\x20-\x7e]*$/.test(dec) && canon === padded ? dec : m;
					} catch {
						return m;
					}
				});
				if (next === out) break;
				out = next;
			}
			return out;
		};
		const rot13Text = (x: string): string =>
			x.replace(/[a-zA-Z]/g, (c) =>
				String.fromCharCode(
					(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
				),
			);
		const auditAfterTexts: (string | null)[] = [
			...afterTexts,
			...summaryTexts,
			...actualChangedFiles,
		]; // F-72: filenames are fragment sources too (1-3 char pieces in new paths tile here)
		const auditBeforeTexts: (string | null)[] = [
			...beforeTexts,
			...summaryTexts.map(() => ""),
			...actualChangedFiles.map(() => ""),
		];
		// F-50: async loop yielding between forms so heartbeat timers run.
		let fragmentedSecret = false;
		fragLoop: for (const s of hostSecretValues) {
			if (alnum(s).length < 4) continue; // F-69: harvested values admitted at >=4 (credential env/file tokens) split into 2-3 char fragments across files must tile; only <4 stays exact-only
			const bytes = [...Buffer.from(s, "utf8")];
			const rot13 = s.replace(/[a-zA-Z]/g, (c) =>
				String.fromCharCode(
					(c <= "Z" ? 65 : 97) + ((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26),
				),
			);
			// F-46: every encoding containsSecret checks as a whole form
			// must also tile fragmented across files/summaries: rot13,
			// raw-reversed (symbols kept), char-code and \x/\u/base32
			// forms, and single-byte-xor decimal sequences (all keys).
			const xorForms: string[] = []; // F-46: single-byte-xor checked by derived-key scan below, never 512 BFS tiling forms
			let base32Form = "";
			try {
				base32Form = Buffer.from(s, "utf8").toString("base32" as BufferEncoding);
			} catch {
				/* unsupported */
			}
			const forms = [
				s,
				s.toUpperCase(),
				s.toLowerCase(),
				Buffer.from(s, "utf8").toString("base64").replace(/=+$/, ""),
				Buffer.from(s, "utf8").toString("base64url"),
				Buffer.from(s, "utf8").toString("hex"),
				alnum(s),
				[...alnum(s)].reverse().join(""),
				[...s].reverse().join(""),
				rot13,
				base32Form,
				bytes.join(" "),
				bytes.join(","),
				bytes.join(";"),
				bytes.map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join(""),
				bytes.map((b) => `\\u00${b.toString(16).padStart(2, "0")}`).join(""),
				...typedForms(s),
				...xorForms,
				// F-62: every rotation (reverse file/fragment order publication) tiles too.
				...(s.length <= 128
					? [...s].map((_, k) => s.slice(k) + s.slice(0, k)).filter((r) => r.length >= 4)
					: []), // F-75: cap rotation generation by length as in ci-suites (long secrets: contiguous/exact forms above)
				...(alnum(s).length <= 128
					? [...alnum(s)].map((_, k) => alnum(s).slice(k) + alnum(s).slice(0, k))
					: []),
			];
			// F-49: forms shorter than 8 (e.g. rot13/char-code of a short
			// secret) tile too -- the before-text guard above suppresses
			// pre-existing coincidences, and distinct-text 1-char tiling
			// catches labelled single-char splits whole-form checks miss.
			for (let fi = 0; fi < forms.length; fi += 1) {
				const f = forms[fi] as string;
				if (f.length < 4) continue;
				if ((fi & 7) === 0) {
					if (Date.now() > fragDeadline) {
						// F-59: deadline expiry is inconclusive -- fail closed
						// (never allow an untiled fragmented secret through).
						fragmentedSecret = true;
						break fragLoop;
					}
					await new Promise<void>((r) => setImmediate(r));
				}
				if (
					(await tilesAcrossFiles(f, auditAfterTexts)) &&
					!auditBeforeTexts.some((t) => t !== null && t.includes(f))
				) {
					// F-72: scattered 1-char before-tiling no longer suppresses; only a contiguous pre-existing form does
					fragmentedSecret = true;
					break fragLoop;
				}
			}
			{
				// F-69: independently-encoded short fragments (2-char secret pieces as 4-char hex / padded b64 chunks, possibly embedded amid filler tokens) neither tile whole-secret encoded forms nor survive whole-run canonical decode when filler joins their run. Decode every length-4/6/8.. window of every hex/b64-ish run (canonical re-encode, printable) into a synthetic text and tile the raw secret over it.
				const fragDecodedText = (texts: readonly (string | null)[]): string => {
					const parts: string[] = [];
					for (const t of texts) {
						if (!t) continue;
						for (const run of t.match(/[0-9A-Za-z+/=_-]{4,}/g) ?? []) {
							for (let off = 0; off + 4 <= run.length; off += 1) {
								if ((off & 63) === 0 && Date.now() > fragDeadline) {
									fragDeadlineExceeded = true;
									return parts.join(" ");
								}
								for (const wlen of [2, 4, 5, 6, 7, 8, 12, 16]) {
									// F-73: base32 fragment windows (2/4/5/7 chars per <=4-byte fragment)
									if (off + wlen > run.length) continue;
									const w = run.slice(off, off + wlen);
									if (/^[0-9a-fA-F]+$/.test(w) && w.length % 2 === 0) {
										const dec = Buffer.from(w, "hex").toString("utf8");
										if (
											dec.length >= 1 &&
											/^[\x20-\x7e]*$/.test(dec) &&
											Buffer.from(dec, "utf8").toString("hex") === w.toLowerCase()
										)
											parts.push(dec);
									}
									if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(w)) {
										try {
											const norm = w.replace(/-/g, "+").replace(/_/g, "/");
											const dec = Buffer.from(norm, "base64").toString("utf8");
											const padded = norm.padEnd(Math.ceil(norm.length / 4) * 4, "=");
											if (
												dec.length >= 1 &&
												/^[\x20-\x7e]*$/.test(dec) &&
												Buffer.from(dec, "utf8").toString("base64") === padded
											)
												parts.push(dec);
										} catch {
											/* not b64 */
										}
									}
									if (
										/^[A-Za-z2-7]+={0,6}$/.test(w) &&
										[0, 2, 4, 5, 7].includes(w.replace(/=+$/, "").length % 8)
									) {
										// F-73
										try {
											const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
											const clean = w.replace(/=+$/, "").toUpperCase();
											let bits = "";
											for (const ch of clean)
												bits += alpha.indexOf(ch).toString(2).padStart(5, "0");
											let dec = "";
											for (let i = 0; i + 8 <= bits.length; i += 8)
												dec += String.fromCharCode(Number.parseInt(bits.slice(i, i + 8), 2));
											if (dec.length >= 1 && /^[\x20-\x7e]*$/.test(dec)) {
												let rb = "";
												for (const b of Buffer.from(dec, "utf8"))
													rb += b.toString(2).padStart(8, "0");
												let re = "";
												for (let i = 0; i < rb.length; i += 5)
													re += alpha[Number.parseInt(rb.slice(i, i + 5).padEnd(5, "0"), 2)];
												if (re === clean) parts.push(dec);
											}
										} catch {
											/* not b32 */
										}
									}
								}
							}
						}
					}
					return parts.join(" ");
				};
				// F-72: rot13 of decoded forms too, so hex/base64(rot13(secret)) decodes to rot13(secret) and re-rot13s to the secret for tiling.
				// F-69: hex(rot13(reverse(fragment))) decodes to rot13(reverse(fragment)); reversing+rot13-ing decoded texts recovers forward fragments for tiling.
				const revLinesTxt = (t: string): string =>
					t
						.split("\n")
						.map((l) => [...l].reverse().join(""))
						.join("\n");
				const decAfter = [
					...auditAfterTexts.map(decodeAuditText),
					...auditAfterTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : rot13Text(d);
					}),
					...auditAfterTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : revLinesTxt(rot13Text(d));
					}),
					...auditAfterTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : revLinesTxt(d);
					}),
					fragDecodedText(auditAfterTexts),
					rot13Text(fragDecodedText(auditAfterTexts)),
					revLinesTxt(rot13Text(fragDecodedText(auditAfterTexts))),
					revLinesTxt(fragDecodedText(auditAfterTexts)),
				];
				const decBefore = [
					...auditBeforeTexts.map(decodeAuditText),
					...auditBeforeTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : rot13Text(d);
					}),
					...auditBeforeTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : revLinesTxt(rot13Text(d));
					}),
					...auditBeforeTexts.map((t) => {
						const d = decodeAuditText(t);
						return d === null ? null : revLinesTxt(d);
					}),
					fragDecodedText(auditBeforeTexts),
					rot13Text(fragDecodedText(auditBeforeTexts)),
					revLinesTxt(rot13Text(fragDecodedText(auditBeforeTexts))),
					revLinesTxt(fragDecodedText(auditBeforeTexts)),
				];
				if (
					((await tilesAcrossFiles(s, decAfter)) &&
						!decBefore.some((t) => t !== null && t.includes(s))) ||
					((await tilesAcrossFiles(alnum(s), decAfter)) &&
						!decBefore.some((t) => t !== null && t.includes(alnum(s)))) // F-73 awaited
				) {
					// F-72: scattered before-tiling no longer suppresses decode-then-tile
					fragmentedSecret = true;
					break;
				}
			}
		}
		// F-46: fragmented single-byte-xor by derived key over numeric sequences gathered across all audit texts (no 512-form BFS).
		{
			const xorSeqHit = async (texts: readonly (string | null)[]): Promise<boolean> => {
				// F-73: deadline-checked + yielding (was unbounded sync after the tiling loop)
				const nums: number[] = [];
				const hexNums: number[] = [];
				for (const t of texts) {
					await new Promise<void>((r) => setImmediate(r));
					if (Date.now() > fragDeadline) {
						fragDeadlineExceeded = true;
						return true;
					}
					for (const seq of t?.match(/\b\d{1,3}\b(?:[ ,;]+\b\d{1,3}\b)*/g) ?? [])
						for (const tok of seq.split(/[ ,;]+/)) nums.push(Number(tok));
					// F-68: hex-literal xor sequences (0xNN,...) tile/check exactly like decimal ones -- gather them into their own stream so a hex-xor split across files is caught here too.
					for (const seq of t?.match(
						/0[xX][0-9a-fA-F]{1,2}\b(?:[ ,;]+0[xX][0-9a-fA-F]{1,2}\b)*/gi,
					) ?? []) // F-68: 0XNN too
						for (const tok of seq.split(/[ ,;]+/)) hexNums.push(Number.parseInt(tok, 16));
				}
				const numsAll: number[][] = [nums, hexNums];
				for (const sec of hostSecretValues) {
					const sb = Buffer.from(sec, "utf8");
					if (sb.length < 2) continue; // F-67(new): short secrets XOR-split into <4-number fragments audit too (token-stream windows below, before-text guard at the call site)
					for (const stream of numsAll) {
						for (let i = 0; i + sb.length <= stream.length; i += 1) {
							if ((i & 4095) === 0) {
								await new Promise<void>((r) => setImmediate(r));
								if (Date.now() > fragDeadline) {
									fragDeadlineExceeded = true;
									return true;
								}
							} // F-73
							const key = (stream[i] as number) ^ (sb[0] as number);
							let ok = true;
							for (let j = 0; j < sb.length; j += 1)
								if (((stream[i + j] as number) ^ key) !== sb[j]) {
									ok = false;
									break;
								}
							if (ok) return true;
							for (let kl = 2; kl <= sb.length; kl += 1) {
								const mk = Array.from(
									{ length: kl },
									(_, t) => (stream[i + t] as number) ^ (sb[t] as number),
								);
								let mok = true; /* F-68(round4): kl<=sb.length incl. OTP kl==sb.length */
								for (let j = 0; j < sb.length; j += 1)
									if (((stream[i + j] as number) ^ (mk[j % kl] as number)) !== sb[j]) {
										mok = false;
										break;
									}
								if (mok) return true;
							} // F-68: kl<sb.length only (kl==length verified trivially)
						}
						// F-69: decoy-interleaved fragmented XOR (<=3 contiguous ct tokens per chunk) -- bounded-gap (<=4 decoy tokens between ct tokens) subsequence DFS, key lengths 1..8 (< sb.length), deadline fail-closed; consecutive pass above covers longer keys contiguously.
						if (sb.length <= 512)
							for (
								let kl = 1;
								kl <= sb.length;
								kl += 1
							) /* F-67/F-68(round4): no cap; keys to L with decoy gaps audit too, incl. one-time-pad kl==L (fail-closed) */ {
								for (let s0 = 0; s0 + sb.length <= stream.length; s0 += 1) {
									if ((s0 & 255) === 0) {
										await new Promise<void>((r) => setImmediate(r));
										if (Date.now() > fragDeadline) {
											fragDeadlineExceeded = true;
											return true;
										}
									}
									const gkey = new Array<number>(kl).fill(-1);
									const gfailed = new Set<string>();
									let gnodes = 0;
									const gdfs = async (idx: number, pos: number): Promise<boolean> => {
										if (idx === sb.length) return true;
										if ((++gnodes & 1023) === 0) {
											await new Promise<void>((r) => setImmediate(r));
											if (Date.now() > fragDeadline) fragDeadlineExceeded = true;
										}
										if (fragDeadlineExceeded) return true;
										const memo = `${idx}:${pos}:${gkey.join(",")}`;
										if (gfailed.has(memo)) return false;
										let found = false;
										const lo = idx === 0 ? pos : pos + 1;
										const hi = idx === 0 ? pos : stream.length - 1; // F-67: unbounded decoy gap between ciphertext tokens
										for (let p = lo; p <= hi && !found; p += 1) {
											const r = idx % kl;
											if ((gkey[r] as number) === -1) {
												gkey[r] = (stream[p] as number) ^ (sb[idx] as number);
												if (await gdfs(idx + 1, p)) found = true;
												gkey[r] = -1;
											} else if (
												(stream[p] as number) ===
												((sb[idx] as number) ^ (gkey[r] as number))
											) {
												if (await gdfs(idx + 1, p)) found = true;
											}
										}
										if (!found && !fragDeadlineExceeded) gfailed.add(memo);
										return found;
									};
									if (await gdfs(0, s0)) return true;
									if (fragDeadlineExceeded) return true;
								}
							}
					}
				}
				return false;
			};
			if ((await xorSeqHit(auditAfterTexts)) && !(await xorSeqHit(auditBeforeTexts)))
				fragmentedSecret = true; // F-73
		}
		if (fragDeadlineExceeded) fragmentedSecret = true; // F-59: fail closed on incomplete audit
		// F-73: aggregate audit runs over the captured texts unconditionally -- a directory entry (null text) or any uncaptured entry contributes "" and never disables the joined check for the remaining files; secretEdit below still fails closed per-file for an uncaptured non-directory file.
		const joinedAfter = auditAfterTexts.map((t) => t ?? "").join("");
		const joinedBefore = auditBeforeTexts.map((t) => t ?? "").join("");
		const aggregateSecret =
			containSecretAggregate(joinedAfter, joinedBefore) ||
			(hasSecretShape(joinedAfter) && !hasSecretShape(joinedBefore));
		function containSecretAggregate(after: string, before: string): boolean {
			return containsSecret(after, before);
		}
		const secretEdit =
			actualChangedFiles.find((p, i) => {
				// F-69: a directory whose mtime/ctime moved because the fixer created/deleted/renamed a file inside it has no text to audit (snapshotText is null for dirs) -- it is not a secret edit; only its file children are audited.
				if (
					preFixerSnapshot.fingerprints.get(p)?.startsWith("d:") ||
					afterFixerSnapshot.fingerprints.get(p)?.startsWith("d:")
				)
					return false;
				const after = afterTexts[i] ?? null;
				// F-50: a changed file whose contents could not be captured
				// (uncaptured/oversized beyond spill) is unauditable -- fail
				// closed as a secret edit, never pass it to patch collection.
				if (after === null) return true;
				// F-48: a spilled before-copy that fails hash verification is
				// tampered -- fail closed instead of auditing against "".
				if (
					beforeTexts[i] == null &&
					(preFixerSnapshot.spilled.has(p) || preFixerSnapshot.fingerprints.has(p))
				)
					return true;
				const before = beforeTexts[i] ?? "";
				if (containsSecret(after, before)) return true;
				return hasSecretShape(after) && !hasSecretShape(before);
			}) ?? (fragmentedSecret || aggregateSecret ? actualChangedFiles[0] : undefined);
		const forbiddenEdit =
			actualForbidden ??
			secretEdit ??
			reportedSymlink ??
			reportedForbidden ??
			[...transientFixer][0];
		const fixerTruncated = preFixerSnapshot.truncated || afterFixerSnapshot.truncated;
		if (forbiddenEdit !== undefined || fixerTruncated) {
			const unrestoredFixer = await restorePaths(
				input.cwd,
				preFixerSnapshot,
				restoreSet(preFixerSnapshot, actualChangedFiles, fixerTruncated),
			);
			// F-49: re-audit after restore -- a surviving helper re-applying
			// a forbidden edit in the restore gap is restored again and
			// reported unrestored (quarantine), never silently trusted.
			{
				const reaudit = await snap();
				const reappeared = changedSince(preFixerSnapshot, reaudit);
				releaseAndForget(reaudit);
				if (reappeared.length > 0) {
					killFixerSpawnedProcesses(fixerPidsBefore);
					const again = await restorePaths(input.cwd, preFixerSnapshot, reappeared);
					for (const p of again) if (!unrestoredFixer.includes(p)) unrestoredFixer.push(p);
					for (const p of reappeared) if (!unrestoredFixer.includes(p)) unrestoredFixer.push(p);
					if (reappeared.length > 0) unrestoredRestoreRoots.add(input.cwd);
				}
			}
			transition(
				"UNRESOLVED",
				`fixer edited a forbidden file (${forbiddenEdit ?? "snapshot truncated"}${actualForbidden !== undefined ? ", detected by diff audit" : ", fixer-reported"}); all fixer edits restored, refusing to trust the patched result${fixerTruncated ? "; snapshot truncated, audit fail-closed" : ""}${unrestoredFixer.length ? `; UNRESTORED paths left in place: ${unrestoredFixer.join(", ")}` : ""}`,
			);
			if (fixerTruncated) {
				const tamper = syntheticError(
					"error: fixer snapshot truncated; beyond-frontier edits cannot be ruled out",
					check.command,
				);
				errorsById.set(tamper.id, tamper);
				return finish("UNRESOLVED", [...current.errors, tamper]);
			}
			return finish("UNRESOLVED", current.errors);
		}
		// F-30: artifact writes the fixer itself made are not trusted into
		// the recheck -- restore them so only the run can (re)create artifacts.
		const fixerArtifactWrites = actualChangedFiles.filter((p) =>
			isAllowedRunWrite(p, check.requiredArtifacts, preFixerSnapshot),
		);
		if (fixerArtifactWrites.length > 0) {
			const unrestoredFixerArtifacts = await restorePaths(
				input.cwd,
				preFixerSnapshot,
				fixerArtifactWrites,
			);
			if (unrestoredFixerArtifacts.length > 0) {
				const tamper = syntheticError(
					`error: fixer artifact writes could not be restored (${unrestoredFixerArtifacts.join(", ")}); refusing to re-baseline before recheck`,
					check.command,
				);
				errorsById.set(tamper.id, tamper);
				transition(
					"UNRESOLVED",
					`UNRESTORED fixer artifact writes left in place: ${unrestoredFixerArtifacts.join(", ")}`,
				);
				return finish("UNRESOLVED", [...current.errors, tamper]);
			}
		}
		// F-48: re-baseline after restoring fixer artifact writes, so the
		// recheck audit/restore baseline never contains fixer-written
		// artifacts a non-recreating recheck would then "restore" into place.
		{
			const supersededAfterFixer = afterFixerSnapshot;
			afterFixerSnapshot = await snap({ captureContents: true });
			releaseAndForget(supersededAfterFixer);
		}

		if (input.signal?.aborted) {
			transition("UNRESOLVED", "aborted via AbortSignal before the recheck; refusing to continue");
			return finish("UNRESOLVED", current.errors);
		}
		transition("RECHECK", "runtime check re-run after the fixer patch");
		let recheckResult: SandboxedRunResult;
		try {
			recheckResult = await runner(check.command, {
				cwd: input.cwd,
				writablePaths: writableSpecsFor(afterFixerSnapshot),
				signal: input.signal,
			});
		} catch (error) {
			// NOT_RUNNABLE artefacts carry no scored findings (see
			// TrexLoopArtefact.errors), so a refused/failed recheck after
			// errors were found finishes UNRESOLVED with them retained.
			const detail = error instanceof Error ? error.message : String(error);
			// F-53: restore any writes the failed recheck attempt made.
			let unrestoredRecheckCatch: string[] = [];
			try {
				const afterCatch = await snap();
				unrestoredRecheckCatch = await restorePaths(
					input.cwd,
					afterFixerSnapshot,
					restoreSet(
						afterFixerSnapshot,
						changedSince(afterFixerSnapshot, afterCatch),
						afterFixerSnapshot.truncated || afterCatch.truncated,
					),
				);
			} catch {
				/* best-effort */
			}
			transition(
				"UNRESOLVED",
				(error instanceof SandboxRefusal
					? `recheck refused: ${detail}; prior errors remain unresolved`
					: `recheck runner failed: ${detail}; prior errors remain unresolved`) +
					(unrestoredRecheckCatch.length
						? `; UNRESTORED paths left in place: ${unrestoredRecheckCatch.join(", ")}`
						: ""),
			);
			return finish("UNRESOLVED", current.errors);
		}
		const afterRecheckEarly = await snap();
		const recheck = classify(recheckResult, check, input, afterFixerSnapshot, afterRecheckEarly);
		releaseAndForget(afterRecheckEarly);
		rounds.push({
			round: roundsConsumed,
			phase: "recheck",
			command: check.command.join(" "),
			exitCode: recheckResult.exitCode,
			timedOut: recheckResult.timedOut,
			outputExcerpt: outputOf(recheckResult).slice(0, OUTPUT_EXCERPT_CHARS),
			errorIds: recheck.kind === "errors" ? recheck.errors.map((error) => error.id) : [],
		});
		// Same tamper audit as the initial run: writes the recheck run
		// itself made (beyond required artifacts) could have masked the
		// very errors it then reports as gone, and would persist into
		// any later recheck, so quarantine instead of trusting it.
		const afterRecheckSnapshot = await snap();
		const recheckChanged = changedSince(afterFixerSnapshot, afterRecheckSnapshot);
		const recheckTruncated = afterFixerSnapshot.truncated || afterRecheckSnapshot.truncated;
		const transientDirsRecheck = transientDirTamperPaths(afterFixerSnapshot, afterRecheckSnapshot);
		const recheckWrites = recheckTruncated
			? recheckChanged
			: recheckChanged.filter(
					(path) =>
						transientDirsRecheck.has(path) ||
						!isAllowedRunWrite(path, check.requiredArtifacts, afterFixerSnapshot) ||
						isTransientRestore(
							afterFixerSnapshot.fingerprints.get(path),
							afterRecheckSnapshot.fingerprints.get(path),
						),
				);
		// F-29: truncated snapshots fail closed even when no visible diff compares equal.
		if (recheckWrites.length > 0 || recheckTruncated) {
			const tamper = syntheticError(
				`error: runtime check modified the checkout during the recheck run (${recheckWrites.join(", ")}); refusing to trust this recheck`,
				check.command,
			);
			errorsById.set(tamper.id, tamper);
			if (recheck.kind === "errors") {
				for (const error of recheck.errors) errorsById.set(error.id, error);
			}
			const unresolved: TrexError[] = [];
			const seenIds = new Set<string>();
			for (const error of [
				...current.errors,
				...(recheck.kind === "errors" ? recheck.errors : []),
				tamper,
			]) {
				if (seenIds.has(error.id)) continue;
				seenIds.add(error.id);
				unresolved.push(error);
			}
			// F-29/F-28: restore the tree to its post-fixer state and
			// rebuild the comment from the full unresolved set (current
			// + recheck + tamper), like the RECURRED/budget paths.
			const unrestoredRecheck = await restorePaths(
				input.cwd,
				afterFixerSnapshot,
				restoreSet(afterFixerSnapshot, recheckChanged, recheckTruncated),
			);
			const recheckExcerpt = recheck.kind === "errors" ? recheck.excerpt : current.excerpt;
			comment = {
				body: buildTrexCommentBody({
					repo: input.repo,
					prNumber: input.prNumber,
					outcome: "UNRESOLVED",
					traces: await buildTracesFor(
						unresolved,
						`${tamper.line}\n${recheckExcerpt}`,
						recheckResult.exitCode,
					),
				}),
			};
			transition(
				"UNRESOLVED",
				`recheck run wrote ${recheckWrites.join(", ")} in the checkout; ${unrestoredRecheck.length ? `UNRESTORED paths left in place: ${unrestoredRecheck.join(", ")}` : "writes restored"}, its result cannot be trusted in the same tree`,
			);
			return finish("UNRESOLVED", unresolved);
		}
		// F-28: abort during recheck must not be trusted.
		if (input.signal?.aborted || (recheck.kind === "errors" && recheck.result.aborted === true)) {
			const unrestoredRecheckAbort = await restorePaths(
				input.cwd,
				afterFixerSnapshot,
				restoreSet(afterFixerSnapshot, recheckChanged, recheckTruncated),
			);
			transition(
				"UNRESOLVED",
				`aborted via AbortSignal during the recheck; refusing to trust its result${unrestoredRecheckAbort.length ? `; UNRESTORED paths left in place: ${unrestoredRecheckAbort.join(", ")}` : ""}`,
			);
			return finish("UNRESOLVED", current.errors);
		}
		// F-30: restore allowed recheck writes on every continuing path so they never become the next round's baseline via re-baseline.
		// F-52: on a clean recheck, exact required artifacts the run
		// produced are kept -- RESOLVED must not claim an artifact the
		// loop itself then restores away.
		const allowedRecheckWrites = recheckChanged.filter(
			(p) =>
				isAllowedRunWrite(p, check.requiredArtifacts, afterFixerSnapshot) &&
				// F-45: keep ancestor dirs of a nested exact artifact too --
				// restoring `dist` would recursively delete `dist/out.txt`.
				!(
					recheck.kind === "clean" &&
					isKeptArtifactPath(p, check.requiredArtifacts) &&
					afterFixerSnapshot.fingerprints.has(p)
				), // F-72: new kept-artifact plants (absent from the post-fixer baseline) are restored, never kept into the finish baseline
		);
		if (allowedRecheckWrites.length > 0) {
			const unrestoredRecheckWrites = await restorePaths(
				input.cwd,
				afterFixerSnapshot,
				allowedRecheckWrites,
			);
			if (unrestoredRecheckWrites.length > 0) {
				const tamper = syntheticError(
					`error: allowed recheck writes could not be restored (${unrestoredRecheckWrites.join(", ")}); refusing to finish RESOLVED on a polluted tree`,
					check.command,
				);
				errorsById.set(tamper.id, tamper);
				if (recheck.kind === "errors") for (const e of recheck.errors) errorsById.set(e.id, e);
				transition(
					"UNRESOLVED",
					`UNRESTORED allowed recheck writes left in place: ${unrestoredRecheckWrites.join(", ")}`,
				);
				return finish(
					"UNRESOLVED",
					recheck.kind === "errors"
						? [...current.errors, ...recheck.errors, tamper]
						: [...current.errors, tamper],
				);
			}
		}
		if (recheck.kind === "clean") {
			// F-49: final stability audit before RESOLVED -- a fixer helper
			// re-applying an edit after the recheck audit is caught here,
			// restored, and quarantined instead of pushed.
			// F-49: kill any fixer-window helper (incl. reparented) before the stability audit, using the ORIGINAL fixer-start pid set -- never a fresh before-set that exempts it.
			killFixerSpawnedProcesses(fixerPidsBefore);
			const stableSnap = await snap();
			const stableWrites = changedSince(afterFixerSnapshot, stableSnap).filter(
				(p) => !isAllowedRunWrite(p, check.requiredArtifacts, afterFixerSnapshot),
			);
			finishAuditFingerprints = new Map(stableSnap.fingerprints);
			releaseAndForget(stableSnap);
			if (stableWrites.length > 0) {
				const unrestoredStable = await restorePaths(
					input.cwd,
					afterFixerSnapshot,
					restoreSet(afterFixerSnapshot, stableWrites, false),
				);
				const tamper = syntheticError(
					`error: tree changed after the clean recheck (${stableWrites.join(", ")}); refusing to finish RESOLVED on a polluted tree`,
					check.command,
				);
				errorsById.set(tamper.id, tamper);
				transition(
					"UNRESOLVED",
					`UNRESTORED post-recheck changes left in place: ${[...stableWrites, ...unrestoredStable].join(", ")}`,
				);
				return finish("UNRESOLVED", [...current.errors, tamper]);
			}
			transition("RESOLVED", "recheck clean after the fixer patch");
			return finish("RESOLVED", []);
		}
		if (recheck.kind === "env-gap") {
			labels = ["environment-gap"];
			transition(
				"ENV_GAP",
				"environment gap on recheck; labelled environment-gap, prior errors remain unresolved",
			);
			comment = {
				body: buildTrexCommentBody({
					repo: input.repo,
					prNumber: input.prNumber,
					outcome: "ENV_GAP",
					traces,
					labels,
				}),
			};
			return finish("ENV_GAP", current.errors);
		}
		const recurring = recheck.errors.filter((error) => seenBefore.has(error.id));
		if (recurring.length === recheck.errors.length) {
			transition(
				"RECURRED",
				`all ${recheck.errors.length} error(s) recurred with identical stable IDs after a fixer attempt; short-circuiting instead of burning further rounds`,
			);
			for (const error of recheck.errors) errorsById.set(error.id, error);
			comment = {
				body: buildTrexCommentBody({
					repo: input.repo,
					prNumber: input.prNumber,
					outcome: "RECURRED",
					traces: await buildTracesFor(recheck.errors, recheck.excerpt, recheck.result.exitCode),
				}),
			};
			return finish("RECURRED", recheck.errors);
		}
		if (roundsConsumed >= roundBudget) {
			transition("UNRESOLVED", "shared round budget exhausted with errors still open");
			for (const error of recheck.errors) errorsById.set(error.id, error);
			comment = {
				body: buildTrexCommentBody({
					repo: input.repo,
					prNumber: input.prNumber,
					outcome: "UNRESOLVED",
					traces: await buildTracesFor(recheck.errors, recheck.excerpt, recheck.result.exitCode),
				}),
			};
			return finish("UNRESOLVED", recheck.errors);
		}
		current = recheck;
		releaseAndForget(afterRecheckSnapshot);
		releaseAndForget(afterFixerSnapshot);
		// F-23: no silent re-baseline here; next round re-baselines
		// explicitly immediately before the fixer runs (above).
	}
}
