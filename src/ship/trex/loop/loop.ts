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
import { createHash } from "node:crypto";
import { redactSecrets } from "../../../redact.ts";
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	readlinkSync,
	readdirSync,
	type Dirent,
} from "node:fs";
import { join } from "node:path";
import { resolveRuntimeCheck, type TrexLoopConfig, type TrexRepoCheck } from "./config.ts";
import {
	extractErrors,
	missingArtifactError,
	trexErrorId,
	normaliseSignature,
	type TrexError,
} from "./errors.ts";
import { SandboxRefusal, type SandboxedRunResult, type TrexCommandRunner } from "./sandbox.ts";
import { buildTrexCommentBody, type CodeblockProvider, type TrexTrace } from "./comment.ts";
import {
	buildFixerSessionInput,
	type FixerResult,
	type FixerSessionInput,
	type TrexFixer,
} from "./fixer.ts";
import { toScoredFindings, trexGateContribution, type TrexScoredFinding } from "./scoring.ts";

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
	| "NO_ERRORS"
	| "NOT_RUNNABLE"
	| "ENV_GAP"
	| "RESOLVED"
	| "UNRESOLVED"
	| "RECURRED";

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
	codeblocks?: CodeblockProvider;
	/** Which required artifacts exist after a run; defaults to a filesystem existence check under cwd. */
	artifactChecker?: (cwd: string, paths: readonly string[]) => readonly string[];
	/** The caller's remaining shared review-round budget; the loop consumes at most this many fixer rounds. */
	roundBudget?: number;
	now?: () => number;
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
 * caught while `src/latest.ts`/`src/contest.ts` are not.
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
	"pyproject.toml",
	"pytest.ini",
	"setup.cfg",
	"setup.py",
	"tox.ini",
	"tsconfig.json",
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
	"setup",
	"mock",
	"mocks",
	"harness",
	"support",
	"helper",
	"helpers",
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
	"supporting",
	"helperimpl",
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
	if (segments.some((segment) => HARNESS_DIRS.has(segment) || HARNESS_DIRS.has(segment.replace(/^_+|_+$/g, "")))) return true;
	if (HARNESS_BASENAMES.has(base) || HARNESS_BASENAMES.has(path.split(/[\\/]/).pop()?.toLowerCase() ?? "")) return true;
	if (/^(jest|vitest|playwright|cypress)(\.config)?\./.test(base)) return true;
	if (/^tsconfig\..+\.json$/.test(base)) return true;
	if (/^(babel|webpack|vite|rollup)(\.config)?\./.test(base)) return true;
	if (/\.(test|spec)\.[^/]+$/.test(base) || base.endsWith(".snap")) return true;
	const words = normalized.split(/[^a-z0-9]+/).filter((word) => word.length > 0);
	if (words.some((word) => HARNESS_WORDS.has(word))) return true;
	const prefixWords = ["setup", "helper", "support", "harness", "fixture", "mock"];
	if (words.some((word) => prefixWords.some((p) => word.startsWith(p)) && !["settings", "setupjson"].includes(word))) return true;
	return words.some(
		(word) =>
			word === "testutils" ||
			word === "testutil" ||
			word === "testsetup" ||
			word === "setuptest" ||
			word === "setuptests",
	);
}
/** Max bytes content-hashed per file / per snapshot walk (F-19 budgets). */
const SNAPSHOT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_MAX_HASH_BYTES = 128 * 1024 * 1024;
const SNAPSHOT_MAX_ENTRIES = 50_000;
const SNAPSHOT_DEADLINE_MS = 10_000;

/** Streamed content hash capped at maxBytes (F-19/F-20). O_NOFOLLOW+fstat
 * refuse FIFOs/symlink swaps without blocking; a file growing past the
 * cap during the read falls back to a meta fingerprint (size/mtime/ino),
 * which still differs from the pre-run content hash so it is flagged. */
function hashFileContent(path: string, maxBytes: number = SNAPSHOT_MAX_FILE_BYTES): string {
	const hash = createHash("sha256");
	const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return `other:${st.mode}:${st.ino}:${st.size}:${st.mtimeMs}`;
		if (st.size > maxBytes) return `meta:${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}`;
		const buf = Buffer.alloc(65_536);
		let total = 0;
		let read = readSync(fd, buf, 0, buf.length, null);
		while (read > 0) {
			total += read;
			if (total > maxBytes) return `meta:${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}`;
			hash.update(buf.subarray(0, read));
			read = readSync(fd, buf, 0, buf.length, null);
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

/**
 * Content fingerprint of EVERY file under root (symlinks not followed),
 * including .git, node_modules, large files, and .trex-sandbox-* paths:
 * a run that reaches any of them is reported by changedSince().
 */
function snapshotTree(root: string): Map<string, string> {
	// F-19 bounded walk (entry/byte/time budgets; beyond them files get
	// meta fingerprints - still change-detecting - instead of unbounded
	// content hashing) and F-20: non-regular entries (FIFO/socket/device)
	// are fingerprinted via lstat, never skipped or opened.
	const out = new Map<string, string>();
	const started = Date.now();
	let entriesSeen = 0;
	let hashedBytes = 0;
	const metaOf = (path: string): string => {
		try {
			const s = lstatSync(join(root, path));
			if (s.isFile()) return `meta:${s.size}:${s.mtimeMs}:${s.ino}:${s.mode}`;
			return `other:${s.mode}:${s.ino}:${s.size}:${s.mtimeMs}`;
		} catch {
			return "unreadable";
		}
	};
	const walk = (rel: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = rel ? `${rel}/${entry.name}` : entry.name;
			entriesSeen += 1;
			const over = entriesSeen > SNAPSHOT_MAX_ENTRIES || Date.now() - started > SNAPSHOT_DEADLINE_MS;
			if (entry.isDirectory()) {
				if (over) out.set(path, metaOf(path));
				else walk(path);
			} else if (entry.isSymbolicLink()) {
				try {
					out.set(path, `link:${readlinkSync(join(root, path))}`);
				} catch {
					out.set(path, "link:unreadable");
				}
			} else if (entry.isFile()) {
				if (over) { out.set(path, metaOf(path)); continue; }
				try {
					const stat = lstatSync(join(root, path));
					if (!stat.isFile() || stat.size > SNAPSHOT_MAX_FILE_BYTES || hashedBytes + stat.size > SNAPSHOT_MAX_HASH_BYTES) {
						out.set(path, `meta:${stat.size}:${stat.mtimeMs}:${stat.ino}:${stat.mode}`);
					} else {
						hashedBytes += stat.size;
						out.set(path, hashFileContent(join(root, path)));
					}
				} catch {
					out.set(path, metaOf(path));
				}
			} else {
				out.set(path, metaOf(path));
			}
		}
	};
	walk("");
	return out;
}

/** Added/modified/deleted paths between two snapshots, sorted. */
function changedSince(before: Map<string, string>, after: Map<string, string>): string[] {
	const changed: string[] = [];
	for (const path of new Set([...before.keys(), ...after.keys()])) {
		if (before.get(path) !== after.get(path)) changed.push(path);
	}
	return changed.sort();
}

/** Writes a sandboxed run may legitimately make: its required artifacts.
 * F-23: a required artifact that is itself a harness/test file is NEVER
 * an allowed write - sandbox writes to it quarantine like any tamper. */
function isAllowedRunWrite(path: string, requiredArtifacts: readonly string[]): boolean {
	if (isTestHarnessFile(path)) return false;
	return requiredArtifacts.some((artifact) => {
		const base = artifact.replace(/\/$/, "");
		return path === base || path.startsWith(`${base}/`);
	});
}

function classify(
	result: SandboxedRunResult,
	check: TrexRepoCheck,
	input: TrexLoopInput,
): CheckClassification {
	const output = outputOf(result);
	const excerpt = output.slice(0, OUTPUT_EXCERPT_CHARS);
	const cap = input.config.sandbox.maxOutputBytes;
	// F-21: byte lengths, not JS string lengths.
	const truncated =
		result.outputExceeded === true ||
		Buffer.byteLength(result.stdout, "utf8") > cap ||
		Buffer.byteLength(result.stderr, "utf8") > cap;
	const budgetKilled =
		result.timedOut || result.memoryExceeded || result.outputExceeded === true || truncated;
	// F-18: ENV_GAP only from trusted runner metadata (spawnFailed /
	// host-preflight execFailed), and never when a budget/signal kill
	// explains the failure. PR-controlled stdout/stderr text (e.g. a
	// forged "bwrap: execvp ..." line + exit 127) is scored, not trusted:
	// no output-text check here can mint an unscored ENV_GAP.
	if ((result.spawnFailed || result.execFailed) && !budgetKilled && !result.signal) {
		return { kind: "env-gap", result, excerpt };
	}
	const checker =
		input.artifactChecker ??
		((cwd: string, paths: readonly string[]) =>
			paths.filter((path) => existsSync(join(cwd, path))));
	const found = new Set(checker(input.cwd, check.requiredArtifacts));
	const missing = check.requiredArtifacts.filter((artifact) => !found.has(artifact));
	if (
		result.exitCode === 0 &&
		!result.signal &&
		!result.timedOut &&
		!result.memoryExceeded &&
		!result.outputExceeded &&
		!truncated &&
		missing.length === 0
	) {
		return { kind: "clean", result };
	}
	const errors = extractErrors(output, check.command);
	// Missing artifacts only indict an otherwise-clean run; on a
	// failed/killed run they are a consequence, not a separate error.
	if (
		result.exitCode === 0 &&
		!result.signal &&
		!result.timedOut &&
		!result.memoryExceeded &&
		!result.outputExceeded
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
	if (result.memoryExceeded) {
		errors.push(
			syntheticError(
				`error: runtime check exceeded the ${input.config.sandbox.maxMemoryMb}MiB memory budget`,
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
	return { kind: "errors", result, excerpt, errors };
}

/** Runs the full TREX loop for one PR and returns its artefact. Never throws for check outcomes. */
export async function runTrexLoop(input: TrexLoopInput): Promise<TrexLoopArtefact> {
	const { config } = input;
	const now = input.now ?? Date.now;
	const runner = input.runner;
	const roundBudget = Math.max(
		0,
		Math.min(config.maxFixerRounds, input.roundBudget ?? config.maxFixerRounds),
	);
	const transitions: TrexTransition[] = [];
	const rounds: TrexRoundRecord[] = [];
	const errorsById = new Map<string, TrexError>();
	const fixerInputs: FixerSessionInput[] = [];
	const fixerResults: FixerResult[] = [];
	let state: TrexLoopState | "START" = "START";
	let labels: readonly string[] = [];
	let comment: { body: string } | undefined;
	let roundsConsumed = 0;

	const transition = (to: TrexLoopState, detail?: string): void => {
		transitions.push({
			from: state,
			to,
			at: new Date(now()).toISOString(),
			...(detail !== undefined ? { detail } : {}),
		});
		state = to;
	};

	const finish = (outcome: TrexLoopOutcome, unresolved: readonly TrexError[]): TrexLoopArtefact => {
		const findings = toScoredFindings(unresolved, config.mode);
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
			errors: [...errorsById.values()],
			findings,
			gateContribution: trexGateContribution(findings, config.mode),
			labels,
			...(finalComment !== undefined ? { comment: finalComment } : {}),
			fixerInputs,
			fixerResults,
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

	transition("SANDBOX_PREPARE");
	if (!runner) {
		// Fail closed: the local runner is not FS/network isolation, so
		// the loop never defaults to executing PR code unsandboxed.
		transition("NOT_RUNNABLE", "no isolated command runner injected (fail-closed)");
		return finish("NOT_RUNNABLE", []);
	}
	const resolution = resolveRuntimeCheck(config, input.repo);
	if (resolution.state === "not-runnable") {
		transition("NOT_RUNNABLE", resolution.reason);
		return finish("NOT_RUNNABLE", []);
	}
	const check = resolution.check;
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
			traces.push({
				errorId: error.id,
				command: check.command.join(" "),
				exitCode,
				stderrExcerpt: excerpt,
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
	const beforeInitial = snapshotTree(input.cwd);
	let result: SandboxedRunResult;
	try {
		result = await runner(check.command, { cwd: input.cwd });
	} catch (error) {
		// Any runner failure finishes with an artefact (never throws):
		// the caller records loopOutcome + trex-loop JSON from it.
		const detail = error instanceof Error ? error.message : String(error);
		if (error instanceof SandboxRefusal) {
			transition("NOT_RUNNABLE", detail);
			return finish("NOT_RUNNABLE", []);
		}
		transition("NOT_RUNNABLE", `runner failed: ${detail}`);
		return finish("NOT_RUNNABLE", []);
	}
	const classified = classify(result, check, input);
	rounds.push({
		round: 0,
		phase: "initial",
		command: check.command.join(" "),
		exitCode: result.exitCode,
		timedOut: result.timedOut,
		outputExcerpt: outputOf(result).slice(0, OUTPUT_EXCERPT_CHARS),
		errorIds: classified.kind === "errors" ? classified.errors.map((error) => error.id) : [],
	});
	const afterInitial = snapshotTree(input.cwd);
	let preFixerSnapshot = afterInitial;
	// Audit EVERY initial outcome (clean/env-gap included), like the
	// recheck path: writes made then loaded mid-run could mask the very
	// errors a clean classification trusts, so quarantine before any
	// clean/env-gap handling.
	const initialWrites = changedSince(beforeInitial, afterInitial).filter(
		(path) => !isAllowedRunWrite(path, check.requiredArtifacts),
	);
	if (initialWrites.length > 0) {
		const tamper = syntheticError(
			`error: runtime check modified the checkout during the initial run (${initialWrites.join(", ")}); refusing to recheck in a sandbox-written tree`,
			check.command,
		);
		if (classified.kind === "errors") {
			for (const error of classified.errors) errorsById.set(error.id, error);
		}
		errorsById.set(tamper.id, tamper);
		transition(
			"UNRESOLVED",
			`sandbox run wrote ${initialWrites.join(", ")} in the checkout; a recheck in the same tree could be masked by the run's own writes`,
		);
		return finish(
			"UNRESOLVED",
			classified.kind === "errors" ? [...classified.errors, tamper] : [tamper],
		);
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

		transition(
			"FIXER_SESSION",
			"fixer session input recorded as an artefact; no live session is spawned by the loop",
		);
		const fixerInput = buildFixerSessionInput({
			repo: input.repo,
			prNumber: input.prNumber,
			round: roundsConsumed + 1,
			traces,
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
		preFixerSnapshot = snapshotTree(input.cwd);
		roundsConsumed += 1;
		let fixerResult: FixerResult;
		try {
			fixerResult = await input.fixer(fixerInput);
		} catch (error) {
			transition(
				"UNRESOLVED",
				`fixer failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return finish("UNRESOLVED", current.errors);
		}
		fixerResults.push(fixerResult);
		if (!fixerResult.patched) {
			transition("UNRESOLVED", `fixer applied no patch: ${fixerResult.summary}`);
			return finish("UNRESOLVED", current.errors);
		}
		const testEdit = fixerResult.changedFiles?.find(isTestHarnessFile);
		if (testEdit !== undefined) {
			transition(
				"UNRESOLVED",
				`fixer reported editing a test file (${testEdit}); refusing to trust the patched result`,
			);
			return finish("UNRESOLVED", current.errors);
		}
		// Independent diff audit: a fixer that omits changedFiles (the
		// field is optional) cannot bypass the test-edit refusal by
		// silence - files it actually changed on disk are audited here.
		// The whole diff is inspected (not just self-reported files)
		// before a patched+clean recheck can be trusted.
		const afterFixerSnapshot = snapshotTree(input.cwd);
		const actualChangedFiles = changedSince(preFixerSnapshot, afterFixerSnapshot);
		const actualTestEdit = actualChangedFiles.find(isTestHarnessFile);
		if (actualTestEdit !== undefined) {
			transition(
				"UNRESOLVED",
				`fixer edited a test file (${actualTestEdit}, detected by diff audit); refusing to trust the patched result`,
			);
			return finish("UNRESOLVED", current.errors);
		}

		transition("RECHECK", "runtime check re-run after the fixer patch");
		let recheckResult: SandboxedRunResult;
		try {
			recheckResult = await runner(check.command, { cwd: input.cwd });
		} catch (error) {
			// NOT_RUNNABLE artefacts carry no scored findings (see
			// TrexLoopArtefact.errors), so a refused/failed recheck after
			// errors were found finishes UNRESOLVED with them retained.
			const detail = error instanceof Error ? error.message : String(error);
			transition(
				"UNRESOLVED",
				error instanceof SandboxRefusal
					? `recheck refused: ${detail}; prior errors remain unresolved`
					: `recheck runner failed: ${detail}; prior errors remain unresolved`,
			);
			return finish("UNRESOLVED", current.errors);
		}
		const recheck = classify(recheckResult, check, input);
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
		const afterRecheckSnapshot = snapshotTree(input.cwd);
		const recheckWrites = changedSince(afterFixerSnapshot, afterRecheckSnapshot).filter(
			(path) => !isAllowedRunWrite(path, check.requiredArtifacts),
		);
		if (recheckWrites.length > 0) {
			const tamper = syntheticError(
				`error: runtime check modified the checkout during the recheck run (${recheckWrites.join(", ")}); refusing to trust this recheck`,
				check.command,
			);
			errorsById.set(tamper.id, tamper);
			if (recheck.kind === "errors") {
				for (const error of recheck.errors) errorsById.set(error.id, error);
			}
			transition(
				"UNRESOLVED",
				`recheck run wrote ${recheckWrites.join(", ")} in the checkout; its result cannot be trusted in the same tree`,
			);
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
			return finish("UNRESOLVED", unresolved);
		}
		if (recheck.kind === "clean") {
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
		// F-23: no silent re-baseline here; next round re-baselines
		// explicitly immediately before the fixer runs (above).
	}
}
