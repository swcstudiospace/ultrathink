// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Opengrep stage of the security trio (Greptile-Parity Phase 4,
 * SPE-46294): deterministic SAST pattern scanning of the PR diff with
 * Opengrep (the open-source Semgrep fork), running a small, curated,
 * vendored rule set (src/ship/opengrep-rules/, all rules authored for
 * this estate - see that directory's README for provenance and the
 * precision bar). The stage materialises the diff's changed files at
 * the PR head, scans them, and keeps only the matches that land on
 * lines the diff adds: a finding must point at code this PR wrote.
 *
 * The engine is pinned: version 2.1.0, and on linux-x64 the release
 * binary's SHA-256 is verified before it ever executes (a binary that
 * does not match the pin is never run). Resolution order: the
 * OPENGREP_BIN env var, an `opengrep` on PATH, then the pinned
 * download into a cache directory. Platforms without a pinned build
 * record the stage as failed with the reason - the stage degrades
 * loudly, never silently.
 *
 * Findings carry provenance "opengrep:<rule-id>", kind "security", the
 * matched location, and a severity the rule's author set in the rule's
 * metadata (muse_severity); the engine's own ERROR/WARNING/INFO scale
 * is only a fallback. The output parser is a pure function of the
 * recorded JSON (opengrepFindingsFromOutput), so the calibration
 * harness certifies the same code the driver runs.
 */
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	FINDING_SEVERITIES,
	type FindingSeverity,
	type RawFinding,
	type StageRun,
} from "./findings.ts";
import { defaultRun } from "./run.ts";
import type { PrDiff } from "./security.ts";
import type { Run } from "./types.ts";

/** Stage name used in StageRun records and the verdict's stage line. */
export const OPENGREP_STAGE = "opengrep";

/** Pinned Opengrep release. Bumping the pin is a deliberate, reviewed change. */
const OPENGREP_VERSION = "2.1.0";

/** Vendored rule corpus version (src/ship/opengrep-rules/README.md). */
const OPENGREP_RULES_VERSION = "1";

/**
 * Pinned release builds, keyed by `${platform}-${arch}`. Only the
 * estate's gate platform is pinned today; the SHA-256 was computed from
 * the official v2.1.0 release asset at pin time (2026-12-08).
 */
const PINNED_BUILDS: Readonly<Record<string, { asset: string; sha256: string }>> = {
	"linux-x64": {
		asset: "opengrep_linux_x86",
		sha256: "d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974",
	},
};

const RELEASE_URL = `https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}`;

/** Files larger than this are not materialised for scanning (the review diff cap is the same order). */
const MAX_SCAN_FILE_BYTES = 512 * 1024;

/** The scan never runs longer than this, whatever the round's budget is. */
const SCAN_TIMEOUT_CAP_MS = 240_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The authored rule id inside an engine check_id. Opengrep prefixes the
 * rule id with the config path's components (for example
 * "tmp.og-rules.muse.javascript.eval-usage"); every vendored id begins
 * "muse.", so the id is the substring from there. Undefined when the
 * check did not come from the vendored corpus.
 */
export function normaliseRuleId(checkId: string): string | undefined {
	const at = checkId.indexOf("muse.");
	return at >= 0 ? checkId.slice(at) : undefined;
}

/** The rule ids the vendored corpus defines, read from the rule files themselves. */
export function vendoredRuleIds(rulesDir: string): Set<string> {
	const ids = new Set<string>();
	let entries: string[];
	try {
		entries = readdirSync(rulesDir);
	} catch {
		return ids;
	}
	for (const entry of entries) {
		if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
		try {
			const text = readFileSync(join(rulesDir, entry), "utf8");
			for (const match of text.matchAll(/^\s*- id:\s*(muse\.\S+)\s*$/gm))
				ids.add(match[1] as string);
		} catch {
			// An unreadable rule file contributes no ids; the scan itself surfaces the problem.
		}
	}
	return ids;
}

/** One parsed engine match, before diff-line filtering. */
export interface OpengrepMatch {
	ruleId: string;
	path: string;
	line: number;
	message: string;
	severity: FindingSeverity;
	/** The matched source line, as the engine reports it. */
	lineText: string;
	cwe?: string;
}

/**
 * Parses `opengrep scan --json`. Throws on a malformed document and on
 * any engine-reported error: a broken rule or an unparseable target must
 * fail the stage loudly rather than read as "no findings".
 */
export function parseOpengrepOutput(stdout: string): OpengrepMatch[] {
	const value: unknown = JSON.parse(stdout);
	if (!isRecord(value) || !Array.isArray(value.results))
		throw new Error("opengrep output carries no results array");
	if (Array.isArray(value.errors) && value.errors.length > 0) {
		const first = value.errors[0];
		const message =
			isRecord(first) && typeof first.message === "string" ? first.message : "unknown error";
		throw new Error(
			`opengrep reported ${value.errors.length} error(s); first: ${message.slice(0, 160)}`,
		);
	}
	const matches: OpengrepMatch[] = [];
	for (const result of value.results) {
		if (!isRecord(result)) continue;
		const ruleId =
			typeof result.check_id === "string" ? normaliseRuleId(result.check_id) : undefined;
		if (!ruleId) continue;
		const path = typeof result.path === "string" ? result.path.replace(/^\.\//, "") : "";
		const line =
			isRecord(result.start) && typeof result.start.line === "number" ? result.start.line : 0;
		if (!path || line <= 0) continue;
		const extra = isRecord(result.extra) ? result.extra : {};
		const metadata = isRecord(extra.metadata) ? extra.metadata : {};
		const authored = metadata.muse_severity;
		const severity: FindingSeverity =
			typeof authored === "string" && (FINDING_SEVERITIES as readonly string[]).includes(authored)
				? (authored as FindingSeverity)
				: extra.severity === "ERROR"
					? "major"
					: extra.severity === "WARNING"
						? "minor"
						: "nit";
		matches.push({
			ruleId,
			path,
			line,
			message:
				typeof extra.message === "string" ? extra.message : `Opengrep rule ${ruleId} matched`,
			severity,
			lineText: typeof extra.lines === "string" ? extra.lines : "",
			...(typeof metadata.cwe === "string" ? { cwe: metadata.cwe } : {}),
		});
	}
	return matches;
}

/**
 * The stage's pure core: engine output in, findings out. Only matches on
 * lines the diff adds survive, and only matches from the vendored corpus
 * (a check id outside it means the scan read some other configuration).
 */
export function opengrepFindingsFromOutput(
	stdout: string,
	addedLines: ReadonlyMap<string, ReadonlySet<number>>,
	knownRuleIds?: ReadonlySet<string>,
): { raws: RawFinding[]; matches: number; kept: number } {
	const parsed = parseOpengrepOutput(stdout);
	const raws: RawFinding[] = [];
	for (const match of parsed) {
		if (knownRuleIds && !knownRuleIds.has(match.ruleId)) continue;
		if (!addedLines.get(match.path)?.has(match.line)) continue;
		const lineText = match.lineText.replace(/\s+/g, " ").trim().slice(0, 200);
		raws.push({
			body: lineText ? `${match.message}\n\nMatched line: \`${lineText}\`` : match.message,
			path: match.path,
			line: match.line,
			severity: match.severity,
			kind: "security",
			provenance: `opengrep:${match.ruleId}`,
			evidence: `Opengrep ${OPENGREP_VERSION}, rule corpus v${OPENGREP_RULES_VERSION}${match.cwe ? `; ${match.cwe}` : ""}`,
		});
	}
	return { raws, matches: parsed.length, kept: raws.length };
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export type OpengrepBinary =
	| { ok: true; path: string; source: "env" | "path" | "pinned-download" | "cache" }
	| { ok: false; error: string };

/**
 * Resolves the engine binary: OPENGREP_BIN, then PATH, then the pinned
 * release (downloaded once into the cache dir, SHA-256 verified on
 * every use - a cached binary whose hash drifted is re-downloaded, and
 * a download whose hash mismatches is never executed).
 */
function resolveOpengrepBinary(input: {
	run?: Run;
	env?: Record<string, string | undefined>;
	timeoutMs: number;
}): OpengrepBinary {
	const run = input.run ?? defaultRun;
	const env = input.env ?? process.env;
	const fromEnv = env.OPENGREP_BIN;
	if (fromEnv) {
		const probe = run([fromEnv, "--version"], { timeoutMs: 30_000 });
		return probe.exitCode === 0
			? { ok: true, path: fromEnv, source: "env" }
			: {
					ok: false,
					error: `OPENGREP_BIN (${fromEnv}) did not run: ${probe.stderr.trim().slice(0, 120)}`,
				};
	}
	const onPath = run(["opengrep", "--version"], { timeoutMs: 30_000 });
	if (onPath.exitCode === 0) return { ok: true, path: "opengrep", source: "path" };
	const key = `${process.platform}-${process.arch}`;
	const pinned = PINNED_BUILDS[key];
	if (!pinned) {
		return {
			ok: false,
			error: `no opengrep on PATH and no pinned ${OPENGREP_VERSION} build for ${key}`,
		};
	}
	const cacheDir = env.MUSE_OPENGREP_CACHE ?? join(tmpdir(), `muse-opengrep-${OPENGREP_VERSION}`);
	const binary = join(cacheDir, pinned.asset);
	try {
		if (existsSync(binary) && sha256File(binary) === pinned.sha256) {
			return { ok: true, path: binary, source: "cache" };
		}
		mkdirSync(cacheDir, { recursive: true });
		const download = run(
			[
				"curl",
				"-fsSL",
				"--retry",
				"2",
				"-o",
				`${binary}.download`,
				`${RELEASE_URL}/${pinned.asset}`,
			],
			{ timeoutMs: input.timeoutMs },
		);
		if (download.exitCode !== 0) {
			return {
				ok: false,
				error: `pinned opengrep download failed (exit ${download.exitCode}): ${download.stderr.trim().slice(0, 160)}`,
			};
		}
		if (sha256File(`${binary}.download`) !== pinned.sha256) {
			return {
				ok: false,
				error: "pinned opengrep download failed SHA-256 verification; not executed",
			};
		}
		renameSync(`${binary}.download`, binary);
		chmodSync(binary, 0o755);
		return { ok: true, path: binary, source: "pinned-download" };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export interface OpengrepStageResult {
	run: StageRun;
	raws: RawFinding[];
}

const UNSCANNABLE =
	/(^|\/)node_modules\/|\.min\.js$|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp4|wasm)$/i;

/**
 * The Opengrep stage, end to end: materialise the diff's changed files
 * at the head, scan them with the vendored corpus, keep the matches on
 * added lines. Any failure becomes a "failed" stage run with the
 * reason; the review proceeds.
 */
export function runOpengrepStage(input: {
	run?: Run;
	cwd: string;
	headSha: string;
	diff: PrDiff;
	timeoutMs: number;
	env?: Record<string, string | undefined>;
	/** Test seam: replaces binary resolution. */
	binary?: OpengrepBinary;
	/** Test seam: overrides the vendored rules directory. */
	rulesDir?: string;
}): OpengrepStageResult {
	const run = input.run ?? defaultRun;
	const failed = (detail: string): OpengrepStageResult => ({
		run: { stage: OPENGREP_STAGE, status: "failed", detail },
		raws: [],
	});
	const candidates = input.diff.changedFiles.filter((file) => !UNSCANNABLE.test(file));
	if (candidates.length === 0) {
		return {
			run: { stage: OPENGREP_STAGE, status: "ran", detail: "no scannable files in the diff" },
			raws: [],
		};
	}
	const binary =
		input.binary ?? resolveOpengrepBinary({ run, env: input.env, timeoutMs: input.timeoutMs });
	if (!binary.ok) return failed(binary.error);
	const rulesDir = input.rulesDir ?? join(import.meta.dir, "opengrep-rules");
	const scanDir = join(tmpdir(), `ultrathink-opengrep-${input.headSha.slice(0, 12)}-${Date.now()}`);
	try {
		const scanned: string[] = [];
		for (const file of candidates) {
			const shown = run(["git", "show", `${input.headSha}:${file}`], {
				cwd: input.cwd,
				timeoutMs: input.timeoutMs,
			});
			if (shown.exitCode !== 0) continue; // deleted at head, or not a blob
			if (shown.stdout.length > MAX_SCAN_FILE_BYTES || shown.stdout.includes("\0")) continue;
			const target = join(scanDir, file);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, shown.stdout, "utf8");
			scanned.push(file);
		}
		if (scanned.length === 0) {
			return {
				run: { stage: OPENGREP_STAGE, status: "ran", detail: "no scannable files at the PR head" },
				raws: [],
			};
		}
		const reply = run(
			[
				binary.path,
				"scan",
				"--config",
				rulesDir,
				"--json",
				"--quiet",
				"--timeout",
				"120",
				"--",
				...scanned,
			],
			{ cwd: scanDir, timeoutMs: Math.min(input.timeoutMs, SCAN_TIMEOUT_CAP_MS) },
		);
		if (reply.exitCode !== 0 && reply.exitCode !== 1) {
			return failed(
				`opengrep scan exited ${reply.exitCode}: ${(reply.stderr || reply.stdout).replace(/\s+/g, " ").trim().slice(0, 160)}`,
			);
		}
		const { raws, matches } = opengrepFindingsFromOutput(
			reply.stdout,
			input.diff.addedLines,
			vendoredRuleIds(rulesDir),
		);
		return {
			run: {
				stage: OPENGREP_STAGE,
				status: "ran",
				detail: `${raws.length} finding(s) from ${matches} match(es) on added lines (${scanned.length} file(s) scanned, engine ${binary.source})`,
			},
			raws,
		};
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	} finally {
		rmSync(scanDir, { recursive: true, force: true });
	}
}
