// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CI driver for the Muse Code Review gate (ADR-0020). One run reviews a PR with
 * the Muse reviewer, runs the convergence-bounded fix loop (no round cap;
 * owner directive 2026-12-08 - do not reintroduce a cap) when the review does not pass
 * (fixes pushed to the PR head branch; authored as muse-code-review[bot] when
 * the Bot identity is configured, else github-actions[bot]), publishes the
 * terminal verdict as the `Ultrathink Muse Review` check run plus the one
 * living verdict comment, and hands a passing PR to GitHub auto-merge. The
 * merge itself is GitHub's:
 * from inside a workflow run the PR's own check is still in progress, so the
 * unchanged mergeGate can only be satisfied once the run completes — arming
 * auto-merge is the fail-safe form (a check that later fails simply never
 * merges). Fail closed throughout (REQ-MR-04/05): an auth or review failure,
 * or a check run that cannot be posted, blocks everything. Entry points: the
 * reference workflow (.github/workflows/muse-review.yml) and the GitHub App
 * host, both via `bun src/ship/muse-ci.ts` with REPO / PR_NUMBER / HEAD_REF
 * in the env.
 */
import { adoptAuthorMuseToken } from "../github-app/oauth-store.ts";
import { postFindingLineComments } from "./finding-comments.ts";
import {
	computeDriverScore,
	createLedger,
	findingEvidenceEligible,
	findingMatchKey,
	INCUMBENT_PROVENANCE,
	normaliseKind,
	normaliseSeverity,
	parseLedgerFromComment,
	reconcileRound,
	type FindingLedger,
	type RawFinding,
	type StageRun,
	type TouchedRange,
} from "./findings.ts";
import { createGithub, type Github } from "./github.ts";
import {
	buildKbRequestMarker,
	countKbOmittedFiles,
	countKbParts,
	deriveKbParts,
	readKbPackHeader,
	type KbContextRequest,
	type KbPackHeader,
} from "./kb-context.ts";
import { driverScoreGateMode, gateScoreLogLine, mergeGate, reviewPasses } from "./merge.ts";
import {
	botRun,
	mintMuseBotToken,
	museBotAuthor,
	MUSE_BOT_SLUG,
	resolveMuseBotConfig,
	scrubMuseBotSecrets,
} from "./muse-bot.ts";
import {
	isCheckAuthFailure,
	isGitAuthFailure,
	postMuseCheck,
	type MuseCheckResult,
} from "./muse-check.ts";
import {
	fixMuseFindings,
	runMuseFixLoop,
	type MuseFixAuthor,
	type MuseFixLoopOutcome,
} from "./muse-fix-loop.ts";
import { MUSE_REVIEW_TIMEOUT_MS, reviewWithMuse } from "./muse-review.ts";
import {
	createCiSuitesSession,
	type CiSuitesSeams,
	type CiSuitesSession,
	type CiSuitesVerdictInfo,
} from "./ci-suites.ts";
import {
	anyHierarchyLegCredentialed,
	createHierarchySession,
	hierarchyEnabled,
	reviewWithHierarchy,
} from "./review-hierarchy.ts";
import {
	buildEscalationTask,
	buildWorkOrderCheckText,
	detectCycling,
	workflowFilesIn,
	type WorkOrder,
} from "./muse-work-order.ts";
import {
	buildVerdictComment,
	readVerdictCommentBody,
	upsertVerdictComment,
} from "./muse-verdict-comment.ts";
import { defaultRun } from "./run.ts";
import { applyScaWaivers } from "./sca.ts";
import { runSecurityStages } from "./security.ts";
import {
	DEFAULT_SHIP_CONFIG,
	type PrStatus,
	type ReviewResult,
	type Run,
	type ShipConfig,
} from "./types.ts";

export interface MuseCiInput {
	run?: Run;
	cwd: string;
	/** owner/repo */
	repo: string;
	prNumber: number;
	/** PR head branch; fix commits are pushed here. Required for the fix loop. */
	headRef?: string;
	config?: ShipConfig;
	timeoutMs?: number;
	now?: () => number;
	/**
	 * The Muse Code Review App identity (identity cutover): when present, gh
	 * and git children carry its installation token and fix commits are
	 * authored as the Bot. Absent, everything runs under the caller's token
	 * exactly as before.
	 */
	bot?: {
		token: string;
		author: MuseFixAuthor;
		/** Epoch ms at which GitHub expires `token`, from the mint response. */
		expiresAt?: number;
		/**
		 * Mints a fresh installation token for the same App identity after a
		 * posting credential was rejected mid-run. GitHub installation tokens
		 * expire one hour after mint; a fix loop that outlives the hour used
		 * to lose its verdict to a terminal "Bad credentials (HTTP 401)" on
		 * the check POST (runs 49576356261 / 49576528801). Absent, the retry
		 * path re-posts with the same credential and then surfaces the loss.
		 * May return the fresh token alone (legacy) or with its expiry, so the
		 * caller can keep `expiresAt` current instead of the lapsed mint.
		 */
		remint?: () => Promise<string | { token: string; expiresAt?: number } | undefined>;
	};
	/** Test seams; the defaults are the real modules. */
	github?: Github;
	review?: (headSha: string) => Promise<ReviewResult>;
	postCheck?: typeof postMuseCheck;
	postVerdict?: typeof upsertVerdictComment;
	/**
	 * Reads the existing verdict comment body, to recover the findings
	 * ledger a previous run embedded there; the default shells out to `gh`.
	 * Returning undefined starts a fresh ledger.
	 */
	readVerdict?: () => string | undefined;
	/**
	 * Reads the KB context pack header on record for the PR (Greptile-Parity
	 * Phase 3), to record in the verdict and stamp onto findings raised this
	 * run; the default reads the host-posted pack comment via `gh`.
	 * Returning undefined records "no pack on record".
	 */
	readKbPack?: () => KbPackHeader | undefined;
	/** Posts line-level comments for located findings; the default shells out to `gh`. */
	postLineComments?: typeof postFindingLineComments;
	/**
	 * Runs the security stages for a round (Greptile-Parity Phase 4); the
	 * default is the real stage fan-out. Tests inject a stub so the
	 * incumbent pipeline's fixtures stay deterministic.
	 */
	securityStages?: typeof runSecurityStages;
	/** Env for the security stages' off-switches; defaults to process.env. */
	env?: Record<string, string | undefined>;
	/**
	 * Seams for the five-suite shadow wiring (panel/TREX/enforcement/
	 * calibration/KB feed); defaults are the real modules. Advisory
	 * only: no seam here can gate or alter the merge decision.
	 */
	ciSuites?: CiSuitesSeams;
	/** Arms GitHub auto-merge for the PR; the default shells out to `gh pr merge --auto`. */
	armAutoMerge?: (input: {
		prNumber: number;
		method: ShipConfig["mergeMethod"];
		/** Head the gate/verdict evaluated; arming must pin to it and refuse a moved head. */
		headSha: string;
	}) => { ok: true; merged: boolean } | { ok: false; error: string; mayHaveArmed?: boolean };
	/** Test seams for the CI wait; the defaults are a real timer and a `gh pr checks` query. */
	sleepMs?: (ms: number) => Promise<void>;
	failedChecks?: (prNumber: number) => string[];
	/**
	 * Backoff schedule (ms) for re-posting the verdict check after a failed
	 * attempt; each retry first tries to refresh the posting credential via
	 * `bot.remint`. Defaults to two retries (2 s, 5 s). Tests inject shorter.
	 */
	postRetryDelaysMs?: number[];
}

export type MuseCiOutcome =
	| { status: "merged"; headSha: string; rounds: ReviewResult[] }
	| { status: "armed"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "blocked"; headSha: string; rounds: ReviewResult[]; reason: string }
	| { status: "failed"; headSha: string; rounds: ReviewResult[]; reason: string };

/** One line of a failure message, at most 200 chars (postMuseCheck already redacts its own). */
function short(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * Parses a `gh api --jq` filename listing unambiguously (F-8): filenames
 * are attacker-controlled and may contain leading/trailing spaces or
 * embedded newlines, so raw newline-split + trim would forge entries
 * equal to a victim path. The listing is requested JSON-encoded
 * (`@json` per filename, or a whole JSON array); only JSON string
 * values are accepted, byte-for-byte, never a trimmed raw line.
 */
export function parseGhFilenameListing(stdout: string): string[] {
	try {
		const whole: unknown = JSON.parse(stdout);
		if (Array.isArray(whole)) return whole.filter((v): v is string => typeof v === "string");
	} catch {
		// Not a whole-array listing: fall through to per-line JSON.
	}
	const names: string[] = [];
	for (const line of stdout.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed === "string") names.push(parsed);
		} catch {
			// Raw (non-JSON) line: fail closed, contributes no evidence.
		}
	}
	return names;
}

/**
 * Parses a `gh api --jq '.files[] | @json'` listing robustly (F-14):
 * accepts a whole JSON array, a single object, one compact object per
 * line, or pretty-printed multi-line objects, by scanning for balanced
 * top-level `{...}` spans (string/escape aware) outside a whole parse.
 */
export function parseGhJsonObjects(stdout: string): unknown[] {
	try {
		const whole: unknown = JSON.parse(stdout);
		if (Array.isArray(whole)) return whole;
		if (typeof whole === "object" && whole !== null) return [whole];
		return [];
	} catch {
		// Not one JSON value: fall through to balanced-object scanning.
	}
	// F-25: strict unit scanner - only a sequence of JSON objects/arrays
	// separated by whitespace/commas counts; any other top-level char
	// stops the scan (units already collected stand, nothing after
	// log/forged text is ever accepted).
	const out: unknown[] = [];
	const scanSpan = (s: number): number => {
		let d = 0;
		let inS = false;
		let esc = false;
		for (let i = s; i < stdout.length; i++) {
			const c = stdout[i] as string;
			if (inS) {
				if (esc) esc = false;
				else if (c === "\\") esc = true;
				else if (c === '"') inS = false;
				continue;
			}
			if (c === '"') inS = true;
			else if (c === "{" || c === "[") d++;
			else if (c === "}" || c === "]") {
				d--;
				if (d === 0) return i + 1;
				if (d < 0) return -1;
			}
		}
		return -1;
	};
	let idx = 0;
	while (idx < stdout.length) {
		const c = stdout[idx] as string;
		if (/\s/.test(c) || c === ",") {
			idx++;
			continue;
		}
		if (c !== "{" && c !== "[") {
			// F-23: strict scanner - ANY non-JSON top-level char stops the
			// scan, including a leading log line. A forged/PR-controlled
			// line-start object after a log line must never be accepted
			// as a genuine gh listing; genuine listings are pure JSON.
			break;
		}
		const end = scanSpan(idx);
		if (end < 0) break;
		try {
			const v: unknown = JSON.parse(stdout.slice(idx, end));
			if (Array.isArray(v)) out.push(...v);
			else out.push(v);
		} catch {
			break;
		}
		idx = end;
	}
	return out;
}

/**
 * Parses `git diff --name-only -z` output: NUL-separated names, no
 * quoting and no trimming, so spaces/newlines in names stay exact.
 * Falls back to untrimmed newline lines only when no NUL is present.
 */
function parseLocalDiffNames(stdout: string): string[] {
	if (stdout.includes("\0")) return stdout.split("\0").filter((p) => p.length > 0);
	return stdout.split("\n").filter((p) => p.length > 0);
}

/** F-17/F-24: a path may key evidence records only if it is exact and control-free. */
function isSafeEvidencePath(p: unknown): p is string {
	return typeof p === "string" && p.length > 0 && p.trim() === p && !/[\u0000-\u001f\u007f]/.test(p);
}

/**
 * F-8/F-10: one single-line range per +/- changed line of each hunk, in
 * that line's own coordinate system ('-' = old side, '+' = new side).
 * Context lines emit nothing, and old/new spans are never merged into
 * one interval spanning the gap between coordinate systems. Added-file
 * hunks (@@ -0,0 +1,N @@) yield '+' ranges from line 1 and deletions
 * (@@ -N,M +0,0 @@) yield '-' ranges from their old lines, so neither
 * collapses to lineStart 0.
 * F-9: a pure-insertion fix (only '+' lines, e.g. adding a missing
 * bounds check before the flagged line) emits no '-' range, so it could
 * never overlap a raised-head finding. Each '+' line therefore ALSO
 * emits a LEFT range anchored in raised-head (old-side) coordinates at
 * its insertion point: the single old line [oldLine, oldLine] the
 * insertion precedes (1-wide, never the preceding line oldLine-1, so a
 * pure insertion cannot clear a finding on the unrelated line above it).
 * That anchor is
 * comparable to the finding's stale line however far insertions or
 * deletions above it shifted current-head coordinates. Insertions in
 * an added-file hunk (oldLine 0, no old side) emit no anchor.
 */
/** F-22: statically-false condition evaluator for simple constant forms (no eval). */
function staticallyFalseCondition(raw: string): boolean {
	let c = raw.trim();
	while (c.startsWith("(") && c.endsWith(")")) c = c.slice(1, -1).trim();
	const lit = (s: string): boolean | undefined => {
		const t = s.trim();
		if (["false", "0", "null", "undefined", "''", '""', "!true", "!1", "!!0", "!!false"].includes(t)) return true;
		if (["true", "1", "!!true", "!!1"].includes(t)) return false;
		return t !== "" && Number.isFinite(Number(t)) ? Number(t) === 0 : undefined;
	};
	const direct = lit(c);
	if (direct !== undefined) return direct;
	if (c.startsWith("!")) { const v = lit(c.slice(1)); if (v !== undefined) return !v; }
	const and = /^([^&]+)&&/.exec(c);
	if (and && lit(and[1] as string) === true) return true;
	const m = /^(false|true|0|1|null|undefined|\d+(?:\.\d+)?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(false|true|0|1|null|undefined|\d+(?:\.\d+)?)$/.exec(c);
	if (m) {
		const val = (s: string) => (s === "true" ? 1 : s === "false" || s === "null" || s === "undefined" ? 0 : Number(s));
		const a = val(m[1] as string); const b = val(m[3] as string); const op = m[2] as string;
		const res = op === ">" ? a > b : op === "<" ? a < b : op === ">=" ? a >= b : op === "<=" ? a <= b : op === "===" || op === "==" ? a === b : a !== b;
		return !res;
	}
	return false;
}
/** F-22: rest after a statically-dead if/while/for guard, else null. */
function deadGuardRest(inserted: string): string | null {
	const m = /^(?:if|while)\s*\(/.exec(inserted);
	if (m) {
		let depth = 0; const open = m[0].length - 1;
		for (let i = open; i < inserted.length; i++) {
			if (inserted[i] === "(") depth++;
			else if (inserted[i] === ")" && --depth === 0) {
				return staticallyFalseCondition(inserted.slice(open + 1, i)) ? inserted.slice(i + 1).trim() : null;
			}
		}
		return null;
	}
	const f = /^for\s*\(\s*[^;]*;\s*([^;]*);/.exec(inserted);
	if (f && staticallyFalseCondition(f[1] as string)) return inserted.slice(f[0].length).trim();
	return null;
}

/**
 * F-19: a `'` opens a string only when an unescaped closing `'` exists
 * later on the same physical line. An unmatched apostrophe (Rust
 * lifetime `&'a str`, digit separator, contraction) is an ordinary code
 * character, never a string opener that swallows a trailing comment.
 */
function hasClosingSingleQuote(text: string, start: number): boolean {
	for (let i = start + 1; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "\n") return false;
		if (c === "\\") {
			i++;
			continue;
		}
		if (c === "'") return true;
	}
	return false;
}

/**
 * F-18: end (exclusive) of the regex literal starting at `start`, or
 * null when no unescaped closing `/` exists on the same line (division
 * operator, comment - already handled by callers - or a `/` in code).
 * A `/` inside a `[...]` character class does not close the literal,
 * and quotes inside a regex never open string state.
 */
function regexLiteralEnd(text: string, start: number): number | null {
	let inClass = false;
	for (let i = start + 1; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "\n") return null;
		if (c === "\\") {
			i++;
			continue;
		}
		if (c === "[") inClass = true;
		else if (c === "]") inClass = false;
		else if (c === "/" && !inClass) {
			let end = i + 1;
			while (end < text.length && /[A-Za-z]/.test(text[end] as string)) end++;
			return end;
		}
	}
	return null;
}

const REGEX_ALLOWED_AFTER_KEYWORD = new Set([
	"return", "typeof", "case", "in", "of", "new", "delete", "void", "yield",
	"await", "else", "do", "instanceof",
]);

/**
 * F-18: a regex literal can only start where an operand is expected -
 * at the start of the token stream, after an operator/opening
 * punctuation, or after a keyword that takes an expression. After an
 * identifier, number, `)` or `]` a `/` is division.
 */
function regexAllowedAfter(out: string): boolean {
	if (out.length === 0) return true;
	const last = out[out.length - 1] as string;
	if (/[A-Za-z0-9_$]/.test(last)) {
		const word = /([A-Za-z_$][\w$]*)$/.exec(out)?.[1] ?? "";
		return REGEX_ALLOWED_AFTER_KEYWORD.has(word);
	}
	return "(,=:[!&|?{;+-*%<>^~}".includes(last);
}

/**
 * F-20: end (exclusive) of a C++ raw string (`R"delim(...)delim"`,
 * optionally `u8`/`u`/`U`/`L`-prefixed) starting at `start`, or null.
 * The whole literal is string content: `#`, quotes and `//` inside it
 * are never comment/string syntax.
 */
function rawStringEnd(text: string, start: number): number | null {
	if (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1] as string)) return null;
	const m = /^(?:u8|u|U|L)?R"([^"\\\n]{0,16})\(/.exec(text.slice(start));
	if (!m) return null;
	const term = `)${m[1]}"`;
	const idx = text.indexOf(term, start + m[0].length);
	return idx < 0 ? null : idx + term.length;
}

const HASH_DIRECTIVES = new Set([
	"define", "undef", "include", "include_next", "import", "if", "ifdef",
	"ifndef", "elif", "else", "endif", "error", "warning", "pragma", "line",
	"ident", "sccs", "assert", "region", "endregion",
]);

/** F-19/F-20: any non-whitespace source char before `i` on its line. */
function hasHashSourceBefore(text: string, i: number): boolean {
	const linePrefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
	return /\S/.test(linePrefix.replace(/\/\*[\s\S]*?\*\//g, ""));
}

/**
 * F-20: whether the `#` at `i` starts a comment. A `#` on a
 * preprocessor-directive line that began the line (stringification in
 * `#define S(x) #x`) and its continuations is code, as is a `#` headed
 * by `.` (member/private-field `this.#x`) and a CSS hex colour
 * (`color: #fff`) after `:`, `(`, `[` or `,`. A line-leading `#` heads
 * code when it is a directive, attribute (`#[...]`) or line marker.
 * Every other trailing `#` (`token=secret#old`, `x = 1 # note`) is a
 * comment - no source language is available to the patch scanner, so
 * these unambiguous non-comment contexts are carved out above.
 */
function hashStartsComment(
	text: string,
	i: number,
	lastSignificant: string,
	lineDirective: boolean,
): boolean {
	if (lineDirective) return false;
	if (!hasHashSourceBefore(text, i)) {
		const rest = text.slice(i + 1).split("\n")[0] ?? "";
		const word = /^\s*([A-Za-z_][A-Za-z0-9_]*)?/.exec(rest)?.[1] ?? "";
		const lead = rest.trimStart();
		return !(HASH_DIRECTIVES.has(word) || lead.startsWith("[") || /^\d/.test(lead));
	}
	if (text[i - 1] === ".") return false;
	const hex = /^([0-9a-fA-F]+)(?![0-9A-Za-z_])/.exec(text.slice(i + 1))?.[1] ?? "";
	if ([3, 4, 6, 8].includes(hex.length) && ":([,".includes(lastSignificant)) return false;
	return true;
}

const INTERIOR_CODE_KEYWORDS = new Set([
	"return", "const", "let", "var", "if", "else", "for", "while", "do",
	"switch", "case", "break", "continue", "throw", "new", "typeof",
	"delete", "void", "yield", "await", "async", "function", "class",
	"extends", "import", "export", "from", "public", "private", "protected",
	"static", "final", "int", "long", "short", "float", "double", "boolean",
	"char", "unsigned", "signed", "struct", "enum", "union", "typedef",
	"namespace", "using", "in", "of",
]);

/**
 * F-17: a line block whose every non-empty line is a block-comment
 * continuation (`* words`, no statement terminator or assignment) or
 * bare prose words (two or more, no punctuation, not starting with a
 * code keyword) can only be comment interior whose opener and closer
 * both sit outside the patch (`--unified=0`): as standalone code it
 * would not parse. Such a block is scanned seeded in-block even when
 * no `*/` terminator appears inside the patch text.
 */
function looksLikeBlockCommentInterior(text: string): boolean {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	if (lines.length === 0) return false;
	return lines.every((line) => {
		const star = /^\*(?:\s+(.*)|\s*)$/.exec(line);
		if (star) {
			const rest = star[1] ?? "";
			if (rest.includes(";")) return false;
			if (/^[A-Za-z_$][\w$]*\s*[-+*/%&|^<>=]?=[^=]/.test(rest)) return false;
			return true;
		}
		if (!/^[A-Za-z][A-Za-z0-9_]*(?:\s+[A-Za-z][A-Za-z0-9_]*)+$/.test(line)) return false;
		return !INTERIOR_CODE_KEYWORDS.has(line.split(/\s+/)[0] ?? "");
	});
}

/**
 * F-17 (round 2): collapse whitespace runs OUTSIDE string literals to a
 * single space (trimmed), preserving string contents - quotes included -
 * verbatim, so `'a  b'` vs `'a b'` stay distinct while `x  =  1` vs
 * `x = 1` normalize together. Template literals are preserved whole.
 * F-18/F-19/F-20: comments outside strings/regex/raw literals are
 * stripped (a trailing-comment change must not defeat exact-text
 * suppression), a quote inside a regex literal never opens string
 * state, an unmatched apostrophe never opens a string, and `#` follows
 * the same comment rules as scanNeutral.
 */
function collapseWhitespaceOutsideStrings(text: string): string {
	let out = "";
	let quote: string | null = null;
	let escaped = false;
	let pendingSpace = false;
	let lineDirective = false;
	const flushSpace = (): void => {
		if (pendingSpace && out.length > 0) out += " ";
		pendingSpace = false;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (quote !== null) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\n") {
			lineDirective = lineDirective && text[i - 1] === "\\";
			pendingSpace = true;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			i--;
			pendingSpace = true;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
			pendingSpace = true;
			continue;
		}
		if (ch === "/" && regexAllowedAfter(out.replace(/\s+$/, ""))) {
			const end = regexLiteralEnd(text, i);
			if (end !== null) {
				flushSpace();
				out += text.slice(i, end);
				i = end - 1;
				continue;
			}
		}
		if (ch === "R" || ch === "u" || ch === "U" || ch === "L") {
			const end = rawStringEnd(text, i);
			if (end !== null) {
				flushSpace();
				out += text.slice(i, end);
				i = end - 1;
				continue;
			}
		}
		if (ch === "#") {
			const lastSig = out.replace(/\s+$/, "").slice(-1);
			if (hashStartsComment(text, i, lastSig, lineDirective)) {
				while (i < text.length && text[i] !== "\n") i++;
				i--;
				pendingSpace = true;
				continue;
			}
			if (!hasHashSourceBefore(text, i)) lineDirective = true;
			flushSpace();
			out += ch;
			continue;
		}
		if (ch === '"' || ch === "`" || (ch === "'" && hasClosingSingleQuote(text, i))) {
			flushSpace();
			quote = ch;
			out += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			pendingSpace = true;
			continue;
		}
		flushSpace();
		out += ch;
	}
	return out;
}

/**
 * F-17 (round 2): token-stream key for the neutral-edit check - remove
 * whitespace and trailing `//` comments OUTSIDE string literals only,
 * preserving string contents (so a URL's `//` or `'a b'` -> `'ab'`
 * changes the key and is never suppressed as cosmetic).
 */
function scanNeutral(
	text: string,
	startsInBlock = false,
): { key: string; inBlock: boolean; strayClose: boolean } {
	let out = "";
	let quote: string | null = null;
	let escaped = false;
	let inBlock = startsInBlock;
	let inLineComment = false;
	// F-17: a `*/` seen while not in a block (and not in a string/line
	// comment) can only close a comment opened before this text began
	// (opener above the hunk / no context under --unified=0); the text
	// before it on this line is comment interior, not code.
	let strayClose = false;
	let lineStartOut = 0;
	let atLineStart = true;
	// F-20: true while scanning a preprocessor-directive line (or a
	// backslash continuation of one): a later `#` there is code
	// (stringification), never a trailing comment.
	let lineDirective = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (inLineComment) {
			if (ch === "\n") {
				inLineComment = false;
				lineDirective = false;
				lineStartOut = out.length;
				atLineStart = true;
			}
			continue;
		}
		if (inBlock) {
			if (ch === "*" && text[i + 1] === "/") {
				inBlock = false;
				i++;
				// Code after */ on this line is code; interior before it is not.
				atLineStart = false;
			} else if (ch === "\n") {
				lineDirective = false;
				lineStartOut = out.length;
			}
			continue;
		}
		if (quote !== null) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "*" && text[i + 1] === "/") {
			strayClose = true;
			out = out.slice(0, lineStartOut);
			atLineStart = false;
			i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			inLineComment = true;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			inBlock = true;
			i++;
			continue;
		}
		// F-18: a regex literal is preserved whole - a quote, `#` or
		// `//` inside it is literal content, never string/comment syntax.
		if (ch === "/" && regexAllowedAfter(out)) {
			const end = regexLiteralEnd(text, i);
			if (end !== null) {
				out += text.slice(i, end);
				i = end - 1;
				atLineStart = false;
				continue;
			}
		}
		// F-20: a C++ raw string is preserved whole for the same reason.
		if (ch === "R" || ch === "u" || ch === "U" || ch === "L") {
			const end = rawStringEnd(text, i);
			if (end !== null) {
				out += text.slice(i, end);
				i = end - 1;
				atLineStart = false;
				continue;
			}
		}
		if (ch === "#") {
			// F-19/F-20: '#' after code (even with no preceding space,
			// e.g. `token=secret#old`) starts a trailing comment, except
			// the non-comment contexts carved out in hashStartsComment
			// (directive-line stringification, member `#`, CSS hex).
			// A line-leading '#' that heads code (`#define MAX 4`) makes
			// the rest of its physical line a directive line.
			if (hashStartsComment(text, i, out.slice(-1), lineDirective)) {
				inLineComment = true;
				continue;
			}
			if (!hasHashSourceBefore(text, i)) lineDirective = true;
		}
		if (ch === "\n") {
			lineDirective = lineDirective && text[i - 1] === "\\";
			lineStartOut = out.length;
			atLineStart = true;
			continue;
		}
		// F-19: an unmatched apostrophe (lifetime, digit separator,
		// contraction) never opens string state.
		if (ch === '"' || ch === "`" || (ch === "'" && hasClosingSingleQuote(text, i))) {
			quote = ch;
			out += ch;
			atLineStart = false;
			continue;
		}
		if (/\s/.test(ch)) continue;
		out += ch;
		atLineStart = false;
	}
	return { key: out, inBlock, strayClose };
}
/**
 * F-17: scanNeutral plus the interior heuristic - a block that looks
 * like block-comment interior (continuation `*` lines or bare prose,
 * opener and closer both outside the patch) is scanned seeded in-block
 * even when no `*/` terminator appears in the text, and the resulting
 * in-block state carries to following lines.
 */
function scanNeutralWithInterior(
	text: string,
	startsInBlock = false,
): { key: string; inBlock: boolean; strayClose: boolean } {
	if (!startsInBlock && looksLikeBlockCommentInterior(text)) {
		return scanNeutral(text, true);
	}
	return scanNeutral(text, startsInBlock);
}

function neutralBlockKeyText(text: string, startsInBlock = false): string {
	const first = scanNeutralWithInterior(text, startsInBlock);
	// F-17: a stray close proves the block began inside a comment whose
	// opener is above the hunk, so earlier interior lines of the joined
	// block are comment too; rescan seeded in-block.
	if (!startsInBlock && first.strayClose) return scanNeutral(text, true).key;
	return first.key;
}

export function touchedRangesFromPatch(patch: string): {
	lineStart: number;
	lineEnd: number;
	side: "LEFT" | "RIGHT";
	anchor?: boolean;
}[] {
	const out: { lineStart: number; lineEnd: number; side: "LEFT" | "RIGHT"; anchor?: boolean }[] =
		[];
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	// F-11: insertion-block tracking by contiguous '+' runs, reset on ANY
	// non-'+' line (context, deletion, marker, hunk header) so anchors are
	// never suppressed or carried across hunk/block boundaries.
	let inInsertBlock = false;
	// F-10: a block anchors iff ANY line in the contiguous '+' block is
	// code (order-independent): buffer the block's anchor decision and
	// flush it at block end, so comment-first + code-second still anchors.
	let blockAnchorLine = 0;
	let blockHasCode = false;
	let oldAnchorMax = 0;
	let hasOldSide = false;
	// F-11: dead-guard block tracking: a statically-false guard's body
	// (same-line, braced block, or single following statement) is dead
	// code and must not set blockHasCode.
	let deadDepth = 0;
	let pendingDeadBody = false;
	let deadCondBuf: string[] | null = null;
	// Block-comment state across contiguous '+' lines (F-21).
	let inBlockComment = false;
	// F-18: whitespace-only edits must not emit LEFT evidence. Deletions
	// are placeholders suppressed when an added line in the same change
	// block has identical trimmed content.
	let pendingDeletes: { ref: { lineStart: number; lineEnd: number; side: "LEFT" }; text: string }[] =
		[];
	let pendingAdds: string[] = [];
	let pendingAddKeys: string[] = [];
	// F-16/F-17/F-18/F-19: patch-global neutral pools. A premature flush
	// (hunk/block boundary, '-' after '+') must not discard adds that a
	// later deletion - an upward move, a '#'-comment rewrite, or a
	// block-comment closing line in a mixed block - token-matches.
	// Deletes are matched against these pools at patch end by neutral
	// line key (comments stripped by scanNeutral on source adjacency),
	// falling back to exact collapsed text.
	const addKeyPool = new Map<string, number>();
	const addTextPool = new Map<string, number>();
	const allDeleteRecords: { ref: { lineStart: number; lineEnd: number; side: "LEFT" }; key: string; text: string }[] = [];
	// F-16: block-comment state carried across lines/hunks per side, and
	// the states at the current pending block's first line.
	let oldCommentState = false;
	let newCommentState = false;
	let blockStarted = false;
	let blockStartOld = false;
	let blockStartNew = false;
	const flushChangeBlock = (): void => {
		// F-19: a semantically neutral block edit (internal reformat,
		// trailing-comment change, or lines split/joined) whose TOKEN
		// stream is unchanged emits no LEFT evidence at all.
		// F-19: join with "" so splitting one line into two (or joining
		// two into one) yields the same token-stream key and is still
		// suppressed as semantically neutral.
		// F-16: key the JOINED block so /* */ state spans lines: rewriting
		// a multi-line block comment (opening + interior lines) with the
		// same code tokens is neutral and emits no '-' evidence.
		const blockKey = (texts: readonly string[], start: boolean): string =>
			neutralBlockKeyText(texts.join("\n"), start);
		const delTexts = pendingDeletes.map((d) => d.text);
		const delKey = blockKey(delTexts, blockStartOld);
		const lineKeys = (texts: readonly string[], start: boolean): string[] => {
			const keys: string[] = [];
			let st = start;
			for (const t of texts) {
				const s = scanNeutralWithInterior(t, st);
				keys.push(s.key);
				st = s.inBlock;
			}
			return keys.sort();
		};
		const reordered =
			pendingDeletes.length > 0 &&
			pendingDeletes.length === pendingAdds.length &&
			lineKeys(delTexts, blockStartOld).join("\0") ===
				lineKeys(pendingAdds, blockStartNew).join("\0");
		if (
			(delKey.length > 0 && delKey === blockKey(pendingAdds, blockStartNew)) ||
			reordered
		) {
			for (const d of pendingDeletes) d.ref.lineStart = 0;
			// Consume this block's adds from the global pools so a later
			// duplicate deletion cannot re-match them at patch end.
			for (const k of pendingAddKeys) addKeyPool.set(k, (addKeyPool.get(k) ?? 0) - 1);
			for (const t of pendingAdds) addTextPool.set(t, (addTextPool.get(t) ?? 0) - 1);
			pendingDeletes = [];
			pendingAdds = [];
			pendingAddKeys = [];
			blockStarted = false;
			return;
		}
		// Not neutral as a whole block: keep adds in the global pools and
		// deletes in allDeleteRecords; patch-end matching suppresses any
		// individually neutral line (comment-only, moved, closing-line).
		pendingDeletes = [];
		pendingAdds = [];
		pendingAddKeys = [];
		blockStarted = false;
	};
	const flushBlockAnchor = () => {
		// Emit a raised-head LEFT anchor for a code insertion block;
		// anchors never count as clearance evidence (rubric).
		if (blockHasCode && blockAnchorLine >= 1)
			out.push({ lineStart: blockAnchorLine, lineEnd: blockAnchorLine, side: "LEFT", anchor: true });
		inBlockComment = false;
		blockHasCode = false;
		blockAnchorLine = 0;
		inInsertBlock = false;
		deadDepth = 0;
		pendingDeadBody = false;
		deadCondBuf = null;
	};
	for (const line of patch.split("\n")) {
		const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (m) {
			// F-16: do NOT flush the change block on a hunk header - a
			// deletion/addition pair split across hunks (e.g. a --unified=0
			// supplement) must still token-compare, and block-comment
			// state carries across hunks.
			flushBlockAnchor();
			// F-9: a zero-count old hunk (-N,0) inserts AFTER line N, so
			// the insertion gap precedes line N+1 - anchor there, never
			// at N (which the insertion did not touch).
			oldLine = m[2] === "0" ? Number(m[1]) + 1 : Number(m[1]);
			newLine = Number(m[3]);
			inHunk = true;
			inInsertBlock = false;
			const oldCount = m[2] === undefined ? 1 : Number(m[2]);
			hasOldSide = !(Number(m[1]) === 0 && oldCount === 0);
			oldAnchorMax = Number(m[1]) + oldCount + (oldCount === 0 ? 1 : 0);
			continue;
		}
		if (!inHunk || line.length === 0) continue;
		if (line.startsWith("+")) {
			if (newLine >= 1) out.push({ lineStart: newLine, lineEnd: newLine, side: "RIGHT" });
			if (!blockStarted) {
				blockStarted = true;
				blockStartOld = oldCommentState;
				blockStartNew = newCommentState;
			}
			const addKey = neutralBlockKeyText(line.slice(1), newCommentState);
			newCommentState = scanNeutralWithInterior(line.slice(1), newCommentState).inBlock;
			pendingAddKeys.push(addKey);
			addKeyPool.set(addKey, (addKeyPool.get(addKey) ?? 0) + 1);
			const addText = collapseWhitespaceOutsideStrings(line.slice(1));
			addTextPool.set(addText, (addTextPool.get(addText) ?? 0) + 1);
			pendingAdds.push(addText);
			// F-9: raised-head anchor for this insertion (see doc above),
			// emitted once per insertion block at the next old line.
			// F-12: only a code insertion anchors; a blank/comment-only
			// insertion immediately before the flagged line is a no-op
			// and must not manufacture overlap evidence.
			const inserted = line.slice(1).trim();
			// F-10: '*' dereference (`*p = 1`) and '#' directives/macros
			// (`#define`, `#include`) are code; only block-comment
			// continuations (`* `, `*/`) and '#' comments (`# `, bare `#`)
			// are non-code.
			// F-10: obvious no-op insertions never anchor.
			// F-22: any statically-false guard is dead whatever follows.
			const deadRest = deadGuardRest(inserted);
			// F-25: a guard condition split across inserted lines
			// (`if (\nfalse\n)`) buffers until its closing paren.
			let splitDeadGuard = false;
			if (deadCondBuf !== null) {
				deadCondBuf.push(inserted);
				const joined = deadCondBuf.join(" ");
				const close = joined.indexOf(")", joined.indexOf("("));
				if (close >= 0) {
					splitDeadGuard = staticallyFalseCondition(
						joined.slice(joined.indexOf("(") + 1, close),
					);
					deadCondBuf = null;
				} else splitDeadGuard = true;
			} else if (
				deadRest === null &&
				/^(?:if|while)\s*\(/.test(inserted) &&
				(inserted.match(/\(/g)?.length ?? 0) > (inserted.match(/\)/g)?.length ?? 0)
			) {
				deadCondBuf = [inserted];
				splitDeadGuard = true;
			}
			const isNoOp =
				/^void\s+[\w$.]+\s*;?$/.test(inserted) ||
				deadRest !== null ||
				splitDeadGuard ||
				/^(0|true|false|null|undefined)\s*;$/.test(inserted) ||
				inserted === ";";
			// F-11: dead bodies of a multi-line statically-false guard
			// (`if (false) {` ... `}` or a bare `if (false)` + one
			// statement) never count as code either.
			const braceNet = (s: string): number =>
				(s.match(/\{/g)?.length ?? 0) - (s.match(/\}/g)?.length ?? 0);
			const deadGuard = deadRest !== null || splitDeadGuard;
			let inDeadBody = false;
			if (deadDepth > 0) {
				inDeadBody = true;
				deadDepth = Math.max(0, deadDepth + braceNet(inserted));
			} else if (pendingDeadBody) {
				inDeadBody = true;
				pendingDeadBody = false;
				if (braceNet(inserted) > 0) deadDepth = braceNet(inserted);
			} else if (deadGuard) {
				inDeadBody = true;
				const rest = (deadRest ?? "").replace(/\/\/.*$/, "").trim();
				if (rest.length === 0) pendingDeadBody = true;
				else if (braceNet(inserted) > 0) deadDepth = braceNet(inserted);
			}
			// F-21: strip /* */ segments (stateful across '+' lines) and
			// trailing // comments outside strings; only code outside a
			// block comment counts. Interior lines of a multi-line block
			// comment therefore never anchor, while code after */ does.
			let outside = "";
			{
				let q: string | null = null;
				let esc = false;
				for (let i = 0; i < inserted.length; i++) {
					const c = inserted[i] as string;
					if (inBlockComment) {
						if (c === "*" && inserted[i + 1] === "/") {
							inBlockComment = false;
							i++;
						}
						continue;
					}
					if (q !== null) {
						outside += c;
						if (esc) esc = false;
						else if (c === "\\") esc = true;
						else if (c === q) q = null;
						continue;
					}
					if (c === "/" && inserted[i + 1] === "/") break;
					if (c === "/" && inserted[i + 1] === "*") {
						inBlockComment = true;
						i++;
						continue;
					}
					if (c === '"' || c === "`" || (c === "'" && hasClosingSingleQuote(inserted, i))) q = c;
					outside += c;
				}
			}
			const codeText = outside.trim();
			const isCode =
				!inDeadBody &&
				!isNoOp &&
				codeText.length > 0 &&
				!codeText.startsWith("//") &&
				!codeText.startsWith("/*") &&
				!(codeText === "*" || codeText.startsWith("* ") || codeText.startsWith("*/")) &&
				!(codeText === "#" || codeText.startsWith("# ") || codeText.startsWith("#\t"));
			if (!inInsertBlock) {
				inInsertBlock = true;
				if (hasOldSide && oldLine >= 1 && oldLine <= oldAnchorMax) blockAnchorLine = oldLine;
			}
			if (isCode) blockHasCode = true;
			newLine++;
		} else if (line.startsWith("-")) {
			flushBlockAnchor();
			// F-16: do not flush between contiguous '-' lines - only a '-'
			// after '+' lines starts a new change block. Flushing here
			// would compare earlier deletions against no adds yet and
			// keep their LEFT range for a cosmetic multi-line reformat.
			// F-16: never flush on '-': an intervening deletion between
			// an upward move's '+' and its matching '-' must not discard
			// the pending adds before that '-' token-compares against
			// them in the same change block (and the patch-global pools
			// below). Flushing here manufactured LEFT for the moved line.
			if (!blockStarted) {
				blockStarted = true;
				blockStartOld = oldCommentState;
				blockStartNew = newCommentState;
			}
			const delKeyLine = neutralBlockKeyText(line.slice(1), oldCommentState);
			oldCommentState = scanNeutralWithInterior(line.slice(1), oldCommentState).inBlock;
			if (oldLine >= 1) {
				const ref = { lineStart: oldLine, lineEnd: oldLine, side: "LEFT" as const };
				out.push(ref);
				const delText = collapseWhitespaceOutsideStrings(line.slice(1));
				pendingDeletes.push({ ref, text: delText });
				allDeleteRecords.push({ ref, key: delKeyLine, text: delText });
			}
			oldLine++;
		} else if (line.startsWith(" ")) {
			// Do not flush the change block on context: a flagged line
			// moved across an adjacent context line has its '-' and '+'
			// in separate blocks and must still token-compare (F-20).
			// The insertion block does end here.
			flushBlockAnchor();
			oldCommentState = scanNeutralWithInterior(line.slice(1), oldCommentState).inBlock;
			newCommentState = scanNeutralWithInterior(line.slice(1), newCommentState).inBlock;
			oldLine++;
			newLine++;
		} else if (line.startsWith("\\")) {
			// F-18: "\ No newline at end of file" touches no line and must
			// not flush the change block between a '-' and its '+'.
			continue;
		} else {
			// F-11: any other non-'+' line ends the block.
			flushChangeBlock();
			flushBlockAnchor();
		}
		// "\\ No newline at end of file" markers touch no line.
	}
	flushBlockAnchor();
	flushChangeBlock();
	// F-16/F-17/F-18/F-19: patch-end per-line neutral matching. Any delete
	// whose neutral key (comments stripped on source adjacency, block
	// state carried / stray '*/' rescanned) matches an unconsumed add
	// anywhere in the patch is semantically neutral - trailing '#'
	// comment rewrite, block-comment interior/closing edit with no
	// in-patch opener, or a line moved up across hunks/context/flushes.
	for (const rec of allDeleteRecords) {
		if (rec.ref.lineStart < 1) continue;
		if (rec.text.length === 0) {
			rec.ref.lineStart = 0;
			continue;
		}
		const kc = addKeyPool.get(rec.key) ?? 0;
		if (kc > 0) {
			addKeyPool.set(rec.key, kc - 1);
			rec.ref.lineStart = 0;
			continue;
		}
		const tc = addTextPool.get(rec.text) ?? 0;
		if (tc > 0) {
			addTextPool.set(rec.text, tc - 1);
			rec.ref.lineStart = 0;
		}
	}
	return out.filter((r) => r.lineStart >= 1);
}

/**
 * F-12: disarm auto-merge after a post-arm hold, with one retry. A failed
 * disarm leaves auto-merge potentially armed on an unreviewed head, so it is
 * logged as an unsafe state (and surfaced in the outcome reason by callers),
 * never silently swallowed.
 */
function disableAutoMergeHold(
	run: Run,
	cwd: string,
	timeoutMs: number | undefined,
	prNumber: number,
): boolean {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const res = run(["gh", "pr", "merge", String(prNumber), "--disable-auto"], {
				cwd,
				timeoutMs,
			});
			if (res.exitCode === 0) return true;
			console.error(
				`muse-ci: auto-merge disable attempt ${attempt} failed (exit ${res.exitCode}): ${short(res.stderr || res.stdout)}; auto-merge may still be armed on the unreviewed head`,
			);
		} catch (error) {
			console.error(
				`muse-ci: auto-merge disable attempt ${attempt} threw: ${short(error instanceof Error ? error.message : String(error))}; auto-merge may still be armed on the unreviewed head`,
			);
		}
	}
	console.error(
		`muse-ci: UNSAFE: auto-merge on PR #${prNumber} could not be disabled after retries; it may still be armed on an unreviewed head - manual intervention required`,
	);
	return false;
}

/** Default auto-merge arming: `gh pr merge --auto`, then confirm the request is armed (or already merged). */
function armAutoMergeWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
	method: ShipConfig["mergeMethod"];
	headSha: string;
}): { ok: true; merged: boolean } | { ok: false; error: string; mayHaveArmed?: boolean } {
	// F-11: the head pin is mandatory, never opt-in - arming without
	// --match-head-commit would arm whatever head is current at arm time.
	if (!input.headSha?.trim())
		return { ok: false, error: "auto-merge arm refused without a --match-head-commit pin" };
	const arm = input.run(
		[
			"gh",
			"pr",
			"merge",
			String(input.prNumber),
			"--auto",
			`--${input.method}`,
			"--match-head-commit",
			input.headSha,
		],
		{ cwd: input.cwd, timeoutMs: input.timeoutMs },
	);
	if (arm.exitCode !== 0) {
		// F-12: classify on the RAW stderr before short() collapses it
		// (collapsing would forge a first-line gh:/JSON auth shape out
		// of an echoed later line); report the canonical shape only on
		// a genuine credential rejection so armAndReport's remint fires.
		return {
			ok: false,
			error: isCheckAuthFailure(arm.stderr)
				? "gh: Bad credentials (HTTP 401)"
				: short(`gh pr merge --auto failed: ${arm.stderr || arm.stdout}`),
		};
	}
	// F-11: a throwing post-arm view must fail closed (disable + report),
	// never propagate with auto-merge possibly armed and unverified.
	let view: ReturnType<Run>;
	try {
		view = input.run(
			["gh", "pr", "view", String(input.prNumber), "--json", "state,autoMergeRequest,headRefOid"],
			{ cwd: input.cwd, timeoutMs: input.timeoutMs },
		);
	} catch (error) {
		return {
			ok: false,
			error: `gh pr view threw after auto-merge arm: ${short(error instanceof Error ? error.message : String(error))}`,
			mayHaveArmed: true,
		};
	}
	if (view.exitCode !== 0) {
		return {
			ok: false,
			error: short(`gh pr view failed: ${view.stderr || view.stdout}`),
			mayHaveArmed: true,
		};
	}
	try {
		const parsed = JSON.parse(view.stdout) as {
			state?: string;
			autoMergeRequest?: { commitOid?: unknown; commit?: { oid?: unknown } } | null;
			headRefOid?: unknown;
		};
		if (parsed.state === "MERGED") return { ok: true, merged: true };
		const req = parsed.autoMergeRequest;
		const armedOid =
			(typeof req?.commitOid === "string" ? req.commitOid : undefined) ??
			(typeof req?.commit?.oid === "string" ? req.commit.oid : undefined);
		if (armedOid) {
			if (armedOid.toLowerCase() === input.headSha.toLowerCase())
				return { ok: true, merged: false };
			return {
				ok: false,
				error: "auto-merge armed on a different commit than reviewed",
				mayHaveArmed: true,
			};
		}
		// F-20: no reported armed commit = unverified arm. Never trust
		// the --match-head-commit pin (or a matching/absent headRefOid)
		// alone: a seam/gh ignoring the pin, or propagation delay
		// hiding a mismatch, would return armed on an unreviewed head.
		// Fail closed with mayHaveArmed so the caller disables + holds.
		return {
			ok: false,
			error: "auto-merge arm could not be verified: no armed commit reported",
			mayHaveArmed: true,
		};
	} catch {
		// F-19: post-arm failure - flag mayHaveArmed so armAndReport performs
		// the single gated disable; pre-arm failures never disable.
		return { ok: false, error: "gh pr view returned unparseable output", mayHaveArmed: true };
	}
}

/** Names of the PR's failed checks, for the merge-held message; [] when the query fails. */
function failedCheckNamesWithGh(input: {
	run: Run;
	cwd: string;
	timeoutMs?: number;
	prNumber: number;
}): string[] {
	const reply = input.run(["gh", "pr", "checks", String(input.prNumber), "--json", "name,bucket"], {
		cwd: input.cwd,
		timeoutMs: input.timeoutMs,
	});
	if (reply.exitCode !== 0) return [];
	try {
		const rows = JSON.parse(reply.stdout) as { name?: unknown; bucket?: unknown }[];
		return rows
			.filter((row) => row.bucket === "fail" && typeof row.name === "string")
			.map((row) => row.name as string);
	} catch {
		return [];
	}
}

type CiWaitResult =
	| { state: "green"; noChecks: boolean }
	| { state: "failing" }
	| { state: "timeout" }
	| { state: "held"; reason: string };

/**
 * Polls the PR's check state until CI concludes, the head moves, or the merge
 * wait budget (config.mergeTimeoutMs) runs out. "passing" is the only instant
 * green: a "none" rollup is ambiguous (no CI vs checks not yet registered —
 * the gap swarm PR #117 slipped through), so it counts as green only after a
 * sustained 60 s absence, and an UNKNOWN mergeability keeps the wait going.
 * A head this run's own fix loop pushed gets no absence grace
 * (`allowNoChecks: false`): checks not having registered yet is the expected
 * state right after a push, and a push the token could not trigger workflows
 * for would otherwise read green on absence alone - the substrate #296 shape,
 * where the pushed head's CI never ran and the merge rode the previous
 * head's green.
 */
async function waitForCiGreen(input: {
	github: Github;
	prNumber: number;
	headSha: string;
	config: ShipConfig;
	now: () => number;
	sleepMs: (ms: number) => Promise<void>;
	initial: PrStatus;
	/** False for a head this run's fix loop pushed: a "none" rollup never counts as green there. */
	allowNoChecks?: boolean;
}): Promise<CiWaitResult> {
	const deadline = input.now() + input.config.mergeTimeoutMs;
	let noneSince: number | undefined;
	let current = input.initial;
	for (;;) {
		// One clock sample per iteration: the no-checks grace must measure a
		// sustained absence across polls, not two samples within one pass.
		const now = input.now();
		if (current.headSha !== input.headSha)
			return { state: "held", reason: "the PR head moved while waiting for CI" };
		if (current.state !== "OPEN")
			return {
				state: "held",
				reason: `the PR became ${current.state.toLowerCase()} while waiting for CI`,
			};
		if (current.mergeable === "CONFLICTING")
			return { state: "held", reason: "merge conflicts appeared while waiting for CI" };
		if (current.checks === "failing") return { state: "failing" };
		if (current.checks === "passing" && current.mergeable === "MERGEABLE")
			return { state: "green", noChecks: false };
		if (current.checks === "none") {
			if (input.allowNoChecks !== false) {
				if (noneSince === undefined) noneSince = now;
				if (now - noneSince >= 60_000) return { state: "green", noChecks: true };
			}
		} else {
			noneSince = undefined;
		}
		if (now >= deadline) return { state: "timeout" };
		await input.sleepMs(input.config.pollMs);
		const next = input.github.prStatus(input.prNumber);
		if (next) current = next;
	}
}

/**
 * Reviews the PR and drives it to a terminal outcome. The verdict check run is
 * posted before any merge step; when posting fails the outcome is `failed`
 * and nothing is armed (REQ-MR-05).
 */
export async function runMuseCiReview(input: MuseCiInput): Promise<MuseCiOutcome> {
	const baseRun = input.run ?? defaultRun;
	// Every gh/git child runs under the Bot's installation token when an
	// identity is configured. The token lives in a mutable slot: when a
	// posting credential is rejected mid-run (installation tokens expire an
	// hour after mint), the verdict-post retry path re-mints and every later
	// child - the re-post, the finding line comments, the verdict comment,
	// the auto-merge arm - picks up the live credential without any
	// consumer needing rewiring.
	let botRunner: Run | undefined = input.bot ? botRun(baseRun, input.bot.token) : undefined;
	// Unknown expiry (legacy mint without expiresAt): estimate ~1h from run
	// start - the token was minted just before this run - so the pre-expiry
	// refresh in ensureFreshBotToken still triggers instead of no-opping.
	// F-13: no synthetic expiry for a legacy bot without expiresAt - a
	// guessed now+1h turned a possibly-valid token into a hard failure
	// at the 1h boundary. Unknown stays undefined (see ensureFreshBotToken).
	let botExpiresAt = input.bot?.expiresAt;
	// F-12: whether botExpiresAt is authoritative (GitHub's stated expiry)
	// or a local estimate for a legacy mint without one. Only an
	// authoritative lapse fails closed; an estimated boundary crossed
	// with a transiently failing remint stays best-effort.
	let botExpiryEstimated = false;
	const run: Run = (argv, opts) => (botRunner ?? baseRun)(argv, opts);
	const postRetryDelaysMs = input.postRetryDelaysMs ?? [2_000, 5_000];
	const now = input.now ?? Date.now;
	// Conservative estimate (55 min, not GitHub's 60) for a mint of unknown
	// true expiry: absorbs clock skew / mint latency so the refresh fires
	// BEFORE any plausible real lapse. A bot with no remint seam keeps
	// unknown expiry (nothing could heal it anyway).
	const ESTIMATED_TOKEN_TTL_MS = 3_300_000;
	// F-14: no synthetic expiry for a pre-existing token of unknown mint
	// time - guessing now+55min could treat an already-lapsed legacy
	// token as valid for another 55 minutes and delay fail-closed.
	// ensureFreshBotToken instead refreshes an unknown-expiry mintable
	// token on first use, after which the estimate dates from that
	// actual mint.
	let unknownExpiryRefreshTried = false;
	// Re-mints the Bot's installation token after a credential rejection (or
	// just before its known expiry) and points every later gh/git child of
	// this run at the fresh one. No Bot identity, or no mint seam -> no-op.
	const refreshBotToken = async (): Promise<boolean> => {
		const remint = input.bot?.remint;
		if (!remint) return false;
		try {
			const fresh = await remint();
			if (fresh) {
				const token = typeof fresh === "string" ? fresh : fresh.token;
				botRunner = botRun(baseRun, token);
				// A legacy string remint (or an object without expiry) still
				// expires ~1h after mint: estimate it instead of clearing it,
				// or ensureFreshBotToken would never refresh again.
				if (typeof fresh === "string" || fresh.expiresAt === undefined) {
					botExpiryEstimated = true;
					botExpiresAt = now() + ESTIMATED_TOKEN_TTL_MS;
				} else {
					botExpiryEstimated = false;
					botExpiresAt = fresh.expiresAt;
				}
				// F-13: never mutate caller's bot object (shared/reused/concurrent).
				return true;
			}
			console.error("muse-ci: credential refresh returned no token; keeping the current one");
			return false;
		} catch (error) {
			console.error(
				`muse-ci: posting credential could not be re-minted: ${short(error instanceof Error ? error.message : String(error))}; retrying with the current one`,
			);
			return false;
		}
	};
	const config = input.config ?? DEFAULT_SHIP_CONFIG;
	const timeoutMs = input.timeoutMs ?? MUSE_REVIEW_TIMEOUT_MS;
	// Re-checks the (current, post-refresh) expiry with a 1-minute margin;
	// called before every terminal publication, not only the check POST.
	const ensureFreshBotToken = async (): Promise<boolean> => {
		if (!input.bot) return true;
		if (botExpiresAt === undefined) {
			// F-14: unknown mint time (no synthetic expiry invented at
			// run start). Refresh a mintable token once on first use so
			// publications never ride a possibly-lapsed legacy token;
			// if that remint fails, proceed best-effort (expiry is
			// unproven, not known-lapsed) and let the auth-failure
			// retry paths surface a genuine rejection.
			if (input.bot.remint && !unknownExpiryRefreshTried) {
				unknownExpiryRefreshTried = true;
				if (await refreshBotToken()) return true;
				console.error(
					"muse-ci: credential of unknown expiry could not be refreshed on first use; attempting publication with the current credential (auth-failure retries still apply)",
				);
			}
			return true;
		}
		if (now() >= botExpiresAt - 60_000) {
			if (!(await refreshBotToken())) {
				// Known lapsed and could not be refreshed: fail closed so
				// checkpoints surface verdict-post-auth-lost instead of
				// publishing with a dead credential. Inside the 60s
				// margin the credential is still valid, so a failed
				// (transient) remint stays best-effort and the callers'
				// auth-failure retry paths handle a genuine rejection.
				// F-18: only an authoritative (GitHub-stated) lapse fails
				// closed. An estimated 55-minute expiry crossed while a
				// remint transiently fails stays best-effort - the real
				// ~60-minute token may still be valid, and the callers'
				// auth-failure retry paths surface a genuine rejection.
				if (!botExpiryEstimated && now() >= botExpiresAt) return false;
				// F-20: an estimated lapse never fails closed (real token
				// lasts ~60min vs the 55min estimate); drop the estimate
				// to unknown so later publications stay best-effort
				// instead of re-latching on the guessed boundary.
				if (botExpiryEstimated) botExpiresAt = undefined;
				console.error(
					botExpiryEstimated
						? "muse-ci: credential refresh past estimated expiry failed; attempting publication with the current credential (estimated expiry is not an authoritative lapse)"
						: "muse-ci: credential refresh near expiry failed; attempting publication with the current credential",
				);
			}
		}
		return true;
	};
	const github = input.github ?? createGithub({ cwd: input.cwd, run });
	const postCheck = input.postCheck ?? postMuseCheck;
	const postVerdict = input.postVerdict ?? upsertVerdictComment;
	const arm =
		input.armAutoMerge ??
		(({ prNumber, method, headSha }) =>
			armAutoMergeWithGh({ run, cwd: input.cwd, timeoutMs, prNumber, method, headSha }));
	const sleepMs =
		input.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const failedChecks =
		input.failedChecks ??
		((prNumber: number) => failedCheckNamesWithGh({ run, cwd: input.cwd, timeoutMs, prNumber }));
	// Hierarchy default (owner decision): Muse > Qwen > OpenRouter, sticky
	// across this run's rounds, unless ULTRATHINK_REVIEW_HIERARCHY=off pins
	// the single Muse reviewer exactly as before.
	const hierarchySession = createHierarchySession();
	// Five-suite session (assigned below, after the PR status read and
	// before the first review): the review closure forwards its
	// per-spawn uplift prefix when ULTRATHINK_CI_UPLIFT is on. Absent
	// prefix = no behaviour change.
	let ciSuites: CiSuitesSession;
	const review =
		input.review ??
		(async (headSha: string) => {
			const promptPrefix = await ciSuites.prefixFor({ headSha, changedFiles: getPrFiles() });
			const upliftExtra: { promptPrefix?: string } = promptPrefix ? { promptPrefix } : {};
			return hierarchyEnabled(process.env)
				? reviewWithHierarchy({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						headSha,
						timeoutMs,
						env: process.env,
						openrouterModel: config.openrouterModel,
						session: hierarchySession,
						now,
						...upliftExtra,
					})
				: reviewWithMuse({
						run,
						cwd: input.cwd,
						repo: input.repo,
						prNumber: input.prNumber,
						headSha,
						timeoutMs,
						now,
						...upliftExtra,
					});
		});

	const status = github.prStatus(input.prNumber);
	if (!status) {
		return {
			status: "failed",
			headSha: "",
			rounds: [],
			reason: `could not read PR #${input.prNumber} status`,
		};
	}
	let head = status.headSha;
	// The head this run started on. A different final head means the fix loop
	// pushed during this run, and the merge decision must bind to that head's
	// own CI - never to this head's green (substrate #296).
	const startHead = head;
	const rounds: ReviewResult[] = [];
	// Five-suite shadow wiring (panel/TREX/enforcement/calibration/KB
	// feed + uplift/substrate seams): created once per run, fail-open
	// throughout. Its per-round outcome is recorded on the verdict;
	// it never gates, blocks, or throws into this driver.
	ciSuites = await createCiSuitesSession({
		cwd: input.cwd,
		repo: input.repo,
		prNumber: input.prNumber,
		env: input.env ?? process.env,
		headSha: head,
		stages: config.stages,
		timeoutMs,
		now,
		run,
		seams: input.ciSuites,
	});
	// Findings ledger (Greptile-Parity Phase 2): seeded from the ledger the
	// previous run embedded in the verdict comment, so finding ids stay
	// stable across runs of this PR. Fail-open like the workflow-file
	// pre-check: no readable prior verdict means a fresh ledger, and the run
	// proceeds exactly as before apart from the records it now keeps.
	let ledger: FindingLedger = createLedger(input.repo, input.prNumber);
	const readVerdict =
		input.readVerdict ??
		(() =>
			readVerdictCommentBody({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				timeoutMs,
			}));
	const priorVerdict = readVerdict();
	if (priorVerdict) {
		const prior = parseLedgerFromComment(priorVerdict);
		if (prior && prior.repo === input.repo && prior.pr === input.prNumber) ledger = prior;
	}
	// KB context pack (Greptile-Parity Phase 3): the pack the review host
	// assembled from Substrate for an earlier head of this PR, read back
	// from its living comment. Record-only in this phase: the pack is never
	// fed to the reviewer; its presence is recorded on the verdict and
	// stamped onto findings raised while it was on record (kbPackPresent).
	// Fail-open exactly like the ledger read above.
	const readKbPack =
		input.readKbPack ??
		(() =>
			readKbPackHeader({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				timeoutMs,
			}));
	const kbPack = readKbPack();
	// The PR's file list, memoised: the workflow-files pre-check and the KB
	// context request both read it, and the set does not change under the
	// fix loop's own pushes often enough to justify a second listing.
	// Fail-open: a listing failure returns no files, and both consumers
	// degrade exactly as they did before (no pre-check, no KB request).
	let prFilesCache: string[] | undefined;
	const getPrFiles = (): string[] => {
		if (prFilesCache !== undefined) return prFilesCache;
		try {
			const listed = run(
				[
					"gh",
					"api",
					`repos/${input.repo}/pulls/${input.prNumber}/files`,
					"--paginate",
					"--jq",
					".[].filename",
				],
				{ cwd: input.cwd, timeoutMs },
			);
			prFilesCache =
				listed.exitCode !== 0
					? []
					: listed.stdout
							.split("\n")
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
		} catch {
			prFilesCache = [];
		}
		return prFilesCache;
	};
	// The most recent round's security-stage run records, for the verdict's
	// stage line (Greptile-Parity Phase 4). Empty until a round reconciles.
	let lastStageRuns: StageRun[] = [];
	// The most recent round's five-suite record, for the verdict's
	// shadow section. Empty until a round reconciles.
	let lastCiSuitesInfo: CiSuitesVerdictInfo | undefined;
	// The round-1 fold's inputs, kept for the bounded verification re-fold
	// (SPE-47514, #506 arbitration): one later-round fold of the SAME data,
	// never a new review. Undefined until round 1 reconciles.
	let firstFold:
		| {
				headSha: string;
				raws: RawFinding[];
				touchedPathsByHead: Record<string, string[]>;
				touchedRangesByHead: Record<string, Record<string, TouchedRange[]>>;
		  }
		| undefined;
	// Findings the verification fold addressed; rendered as a verdict line.
	let verificationAddressed = 0;
	// The round number the verification fold used, for the verdict line.
	let verificationRound = 0;
	// Folds one completed round into the ledger: assigns finding ids, stamps
	// them back onto the round's comments (the fix loop binds to the ids),
	// and computes the round's driver score from the ledger's open findings.
	// The driver score is recorded on the round and rendered on the verdict;
	// since the Wave 2 flip (SPE-47511) the gate path reads it by default
	// (see `gatingScore` in merge.ts) - shadow mode
	// (`MUSE_DRIVER_SCORE_SHADOW=on` or `ship.driverScoreGate: "shadow"`)
	// is the one-release rollback that gates on the self-assessed score.
	const reconcile = async (result: ReviewResult, round: number): Promise<void> => {
		if (result.status !== "completed") return;
		const raws: RawFinding[] = result.comments.map((comment) => ({
			body: comment.body,
			...(comment.path ? { path: comment.path } : {}),
			...(comment.line ? { line: comment.line } : {}),
			severity: normaliseSeverity(comment.severity),
			kind: normaliseKind(comment.kind),
			provenance: INCUMBENT_PROVENANCE,
		}));
		// Security stages (Greptile-Parity Phase 4): run for the same head,
		// their findings folded into the SAME reconciliation as the
		// incumbent's, so one round's identity and disposition rules govern
		// every producer. A stage failure never fails the round - it
		// records a failed run and contributes no findings.
		const security = (input.securityStages ?? runSecurityStages)({
			run,
			cwd: input.cwd,
			repo: input.repo,
			prNumber: input.prNumber,
			headSha: result.headSha ?? head,
			timeoutMs,
			env: input.env ?? process.env,
			stages: config.stages,
			kbPackPresent: kbPack !== undefined,
		});
		raws.push(...security.raws);
		// Incumbent + security raws, captured for the panel shadow's
		// incumbent runner (the panel compares against this round's own
		// reconcile inputs; it never re-runs them).
		const shadowRaws: RawFinding[] = [...raws];
		lastStageRuns = security.stageRuns;
		const currentHead = result.headSha ?? head;
		// Touched-path evidence for every stale finding, same-round
		// (cross-run) and later-round alike: paths changed between each
		// finding's head and this head, via the compare API. Fail-closed:
		// any listing failure contributes nothing, so no clear.
		const touchedPathsByHead: Record<string, string[]> = Object.create(null);
		const touchedRangesByHead: Record<
			string,
			Record<string, { lineStart: number; lineEnd: number }[]>
		> = Object.create(null);
		const staleHeads = new Set(
			ledger.findings
				.filter(
					(f) =>
						f.disposition.status === "open" &&
						f.headSha &&
						f.headSha !== currentHead &&
						f.location?.path,
				)
				.map((f) => f.headSha),
		);
		for (const oldHead of staleHeads) {
			// F-17: heads come from a PR-comment ledger (attacker-influencable);
			// only interpolate hex SHAs into the API path, else fail closed.
			if (!/^[0-9a-f]{40,64}$/i.test(oldHead) || !/^[0-9a-f]{40,64}$/i.test(currentHead)) {
				console.error(
					`muse-ci: touched-path compare skipped for non-hex head(s) ${short(oldHead)}...${short(currentHead)}`,
				);
				continue;
			}
			const compareArgs = [
				"gh",
				"api",
				// F-9: two-dot diffs the old snapshot against the new one
				// directly; three-dot diffs from the merge-base and misses
				// oldHead-side changes after a force-push/rebase.
				`repos/${input.repo}/compare/${oldHead}..${currentHead}`,
				"--jq",
				".files[].filename | @json",
			];
			let listing: ReturnType<Run> | undefined;
			try {
				listing = run(compareArgs, { cwd: input.cwd, timeoutMs });
			} catch (error) {
				console.error(
					`muse-ci: touched-path compare ${oldHead}...${currentHead} failed: ${short(error instanceof Error ? error.message : String(error))}`,
				);
			}
			if (listing && listing.exitCode !== 0) {
				console.error(
					`muse-ci: touched-path compare ${oldHead}...${currentHead} failed: ${short(listing.stderr || listing.stdout)}`,
				);
			}
			// A lapsed Bot token (long fix loop) fails this listing like any
			// other gh call: refresh the credential via the same seam the
			// terminal publications use and retry the compare once, instead
			// of silently contributing no evidence and latching the finding.
			if ((!listing || listing.exitCode !== 0) && input.bot) {
				// F-10: classify on both streams on this failure path - gh
				// may print the credential rejection (plain or pretty JSON)
				// to stdout instead of stderr. This branch runs only on a
				// failed compare, where stdout is gh's error body, never a
				// successful @json filename listing, so PR-controlled
				// filenames cannot drive a remint here.
				// F-17: classify auth ONLY on stderr; stdout here is the
				// (failed) compare body and may echo PR-controlled text.
				const authFailure = listing !== undefined && isCheckAuthFailure(listing.stderr);
				// F-13/F-9: refresh only on auth failure, near-expiry, or
				// unknown expiry; replay the compare ONLY when a refresh
				// actually landed. A known-fresh non-auth failure is not
				// retried unchanged (it would mask a persistent error);
				// its original stderr classification above stands.
				// F-10: unknown expiry also refreshes (no-op without a remint
				// seam) so a missed classification cannot latch evidence.
				const nearExpiry = botExpiresAt === undefined ? true : now() >= botExpiresAt - 60_000;
				// F-13: only on positive auth evidence or a known near-expiry,
				// and never when run() threw (listing undefined) - a
				// deterministic local throw would just throw again.
				const shouldRefresh = listing !== undefined && (authFailure || nearExpiry);
				let refreshed = false;
				if (shouldRefresh) refreshed = await refreshBotToken();
				if (!refreshed && shouldRefresh)
					console.error(
						`muse-ci: touched-path compare ${oldHead}...${currentHead} not retried: credential refresh did not land (authFailure=${authFailure}); original failure stands: ${short(listing?.stderr || listing?.stdout || "compare run threw")}`,
					);
				if (refreshed) {
					try {
						const retry = run(compareArgs, { cwd: input.cwd, timeoutMs });
						if (retry.exitCode === 0) listing = retry;
						else
							console.error(
								`muse-ci: touched-path compare ${oldHead}...${currentHead} still failed after credential refresh: ${short(retry.stderr || retry.stdout)}`,
							);
					} catch (error) {
						console.error(
							`muse-ci: touched-path compare ${oldHead}...${currentHead} still failed after credential refresh: ${short(error instanceof Error ? error.message : String(error))}`,
						);
					}
				}
			}
			// Fail closed when still failing: no evidence entry, no address.
			if (listing?.exitCode === 0) {
				// F-8: filenames are JSON-encoded (@json), parsed exactly -
				// never newline-split/trimmed raw names (leading/trailing
				// spaces or embedded newlines would forge a victim path).
				const listedNames = parseGhFilenameListing(listing.stdout);
				const touched = new Set(listedNames.filter(isSafeEvidencePath));
				// F-15: saturation is judged on the RAW entry count (before
				// dedupe drops): >300 true files whose listing carries
				// duplicates must still supplement; exactly 300 is
				// indistinguishable from truncation, so it supplements too.
				const listingSaturated = listedNames.length >= 300;
				// F-8/F-10: GitHub's compare truncates `files` at 300, so a
				// saturated listing is supplemented by the unbounded local
				// two-dot diff when both objects are present. The
				// per-commit sweep runs ONLY when that local diff failed:
				// a successful local diff already determines the net
				// changed paths, and the sweep would only union in files
				// touched then reverted by intermediate commits.
				let localDiffOk = false;
				if (listingSaturated) {
					try {
						const local = run(["git", "diff", "--name-only", "-z", `${oldHead}..${currentHead}`], {
							cwd: input.cwd,
							timeoutMs,
						});
						if (local.exitCode === 0) {
							localDiffOk = true;
							for (const p of parseLocalDiffNames(local.stdout).filter(isSafeEvidencePath))
								touched.add(p);
						}
					} catch {
						// Local objects unavailable (shallow checkout): sweep below.
					}
				}
				// F-16: only when the listing saturated AND the net local diff
				// failed (common in shallow CI clones) does the per-commit API
				// sweep run, supplementing paths (and per-commit patch ranges,
				// merged below only where the net patch listing lacks them)
				// beyond the 300 truncation. Path evidence alone still cannot
				// clear a located finding without an overlapping hunk, so a
				// touched-then-reverted file gains no clearance from the sweep.
				// F-10: ranges swept from per-commit patches, used below only
				// for wanted paths lacking net-diff ranges.
				// F-16: per-commit sweep ranges are NOT collected - they are in
				// intermediate parents' coordinates, never net-diff evidence.
				if (listingSaturated && !localDiffOk) {
					try {
						const commits = run(
							[
								"gh",
								"api",
								`repos/${input.repo}/compare/${oldHead}..${currentHead}`,
								"--jq",
								".commits[].sha | @json",
							],
							{ cwd: input.cwd, timeoutMs },
						);
						if (commits.exitCode === 0) {
							// F-26: >100 commits would silently miss changes in
							// later commits - skip the sweep entirely (fail
							// closed) instead of supplying incomplete evidence.
							const sweepShas = parseGhFilenameListing(commits.stdout);
							if (sweepShas.length > 100)
								console.error(
									`muse-ci: per-commit sweep skipped: ${sweepShas.length} commits exceeds the 100-commit bound; swept-path evidence incomplete, failing closed`,
								);
							for (const sha of sweepShas.length > 100 ? [] : sweepShas) {
								if (!/^[0-9a-f]{40,64}$/i.test(sha)) continue;
								try {
									const detail = run(
										["gh", "api", `repos/${input.repo}/commits/${sha}`, "--jq", ".files[] | @json"],
										{ cwd: input.cwd, timeoutMs },
									);
									if (detail.exitCode !== 0) continue;
									for (const o of parseGhJsonObjects(detail.stdout)) {
										if (typeof o !== "object" || o === null) continue;
										const rec = o as { filename?: unknown; patch?: unknown };
										if (!isSafeEvidencePath(rec.filename)) continue;
										// F-10: actually supplement the truncated
										// listing - swept paths join touched, and
										// swept patch ranges are kept for wanted
										// paths with no net-diff range below.
										// F-16: paths only - never merge per-commit
										// LEFT ranges into net-diff evidence.
										touched.add(rec.filename);
									}
								} catch {
									// Fail closed for this commit.
								}
							}
						}
					} catch {
						// Fail closed: evidence stays at the truncated listing.
					}
				}
				// F-10: high-stakes findings need net-diff hunk ranges. Fetch the
				// compare's per-file patches (same two-dot net diff) only when a
				// stale high-stakes located finding exists for this head.
				const needsRanges = ledger.findings.some(
					(f) =>
						f.disposition.status === "open" &&
						f.headSha === oldHead &&
						typeof f.location?.path === "string" &&
						f.location.path.trim().length > 0,
				);
				if (needsRanges) {
					try {
						const patches = run(
							[
								"gh",
								"api",
								`repos/${input.repo}/compare/${oldHead}..${currentHead}`,
								"--jq",
								".files[] | @json",
							],
							{ cwd: input.cwd, timeoutMs },
						);
						if (patches.exitCode === 0) {
							const ranges: Record<
								string,
								{ lineStart: number; lineEnd: number; side: "LEFT" | "RIGHT" }[]
							> = Object.create(null);
							// F-14 (round 2): balanced-object parsing survives
							// pretty-printed multi-line `--jq @json` output that
							// per-line parsing would silently drop.
							const objs = parseGhJsonObjects(patches.stdout);
							for (const o of objs) {
								if (typeof o !== "object" || o === null) continue;
								const rec = o as { filename?: unknown; patch?: unknown };
								if (typeof rec.filename !== "string" || typeof rec.patch !== "string") continue;
								// F-11: patch objects never extend the touched-path
								// set (that comes only from the filename listing);
								// a forged patch-scan object cannot forge a path.
								if (!touched.has(rec.filename)) continue;
								const r = touchedRangesFromPatch(rec.patch);
								if (r.length > 0) (ranges[rec.filename] ??= []).push(...r);
							}
							// F-9: the compare patch listing truncates at 300
							// files, so a finding file past truncation has path
							// evidence (local diff above) but no patch. Supplement
							// its ranges from the local net diff for that path.
							if (listingSaturated) {
								const wanted = new Set(
									ledger.findings
										.filter(
											(f) =>
												f.disposition.status === "open" &&
												f.headSha === oldHead &&
												typeof f.location?.path === "string",
										)
										.map((f) => f.location?.path?.trim() ?? "")
										.filter((p) => p.length > 0),
								);
								for (const p of wanted) {
									if (Object.prototype.hasOwnProperty.call(ranges, p) && ranges[p]?.length) continue;
									// F-13: ledger paths are attacker-influencable; reject absolute, '..', leading-dash, drive, backslash, and control/NUL paths before use as a pathspec.
									if (
										!/^[0-9a-f]{40,64}$/i.test(oldHead) ||
										!/^[0-9a-f]{40,64}$/i.test(currentHead) ||
										/[\u0000-\u001f\u007f]/.test(p) ||
										p.startsWith(":") ||
										p.startsWith("-") ||
										p.startsWith("/") ||
										p.startsWith("\\") ||
										// F-25: pathspec magic/glob/range syntax never keys a local diff.
										p.includes(":(") ||
										/[*?[\]\\^]/.test(p) ||
										/^[a-zA-Z]:/.test(p) ||
										p.split("/").includes("..") ||
										// F-24: '.' / trailing-slash / empty-segment
										// and colon-magic segments ('::', ':^', ':!')
										// could widen the diff beyond one file.
										p.split("/").some(
											(seg) => seg === "" || seg === "." || seg.startsWith(":"),
										)
									)
										continue;
									try {
										const local = run(
											// F-12: literal pathspec - a ledger path
											// containing glob characters (e.g. `[1]`)
											// must match only that file, never a pattern.
											[
												"git",
												"diff",
												"--unified=0",
												`${oldHead}..${currentHead}`,
												"--",
												`:(literal)${p}`,
											],
											{ cwd: input.cwd, timeoutMs },
										);
										if (local.exitCode === 0) {
											const r = touchedRangesFromPatch(local.stdout);
											if (r.length > 0) ranges[p] = r;
										}
									} catch {
										// Fail closed: no range entry for this path.
									}
								}
								// F-16: swept per-commit ranges are in each
								// intermediate commit's parent coordinates and
								// must never be used as net-diff evidence.
							}
							// F-10: swept ranges merged above only where the
							// net/local diff supplied none for a wanted path.
							touchedRangesByHead[oldHead] = ranges;
						} else {
							// F-11: present-but-empty entry = ranges supplied
							// with no overlap, so located findings fail closed
							// instead of downgrading to touched-path evidence.
							touchedRangesByHead[oldHead] = Object.create(null);
							console.error(
								`muse-ci: touched-range patch listing ${oldHead}...${currentHead} failed: ${short(patches.stderr || patches.stdout)}; high-stakes findings fail closed`,
							);
						}
					} catch (error) {
						touchedRangesByHead[oldHead] = Object.create(null);
						console.error(
							`muse-ci: touched-range patch listing ${oldHead}...${currentHead} threw: ${short(error instanceof Error ? error.message : String(error))}; high-stakes findings fail closed`,
						);
					}
				}
				touchedPathsByHead[oldHead] = [...touched];
			} else {
				// F-8: listing still failed after classification/refresh.
				// Record present-but-empty per-head entries (not absent
				// ones) so this head's ranges count as supplied with no
				// overlap: fail closed, never downgrade to another
				// head's or union evidence.
				touchedPathsByHead[oldHead] = [];
				touchedRangesByHead[oldHead] = Object.create(null);
			}
		}
		const { raised } = reconcileRound(ledger, raws, {
			round,
			headSha: currentHead,
			touchedPathsByHead,
			touchedRangesByHead,
			excludeInsertionAnchors: true,
		});
		if (round === 1)
			firstFold = {
				headSha: currentHead,
				raws: shadowRaws,
				touchedPathsByHead,
				touchedRangesByHead,
			};
		// Accepted-risk waivers (Phase 4, SCA): applied to the reconciled
		// records before scoring, so a waived introduction is on the ledger
		// with its reason and out of the arithmetic - recorded, not skipped.
		applyScaWaivers(ledger, security.waivers, round);
		// Phase 3 record: findings (re)raised while a KB pack was on record
		// for the PR carry the mark. Co-presence only - the pack was not in
		// the reviewer's prompt; Phase 7's ablation reads this field.
		if (kbPack) {
			for (const finding of raised) finding.kbPackPresent = true;
		}
		const byKey = new Map(
			raised.map((finding) => [
				findingMatchKey({
					path: finding.location?.path,
					kind: finding.kind,
					body: finding.body,
				}),
				finding.id,
			]),
		);
		for (const comment of result.comments) {
			const id = byKey.get(
				findingMatchKey({
					path: comment.path,
					kind: normaliseKind(comment.kind),
					body: comment.body,
				}),
			);
			if (id) comment.findingId = id;
		}
		result.driverScore = computeDriverScore(ledger.findings, [
			{ stage: "incumbent", status: "ran" },
			...security.stageRuns,
		]);
		// Both scores on the run log every round: in gate mode this is the
		// audit trail for the score that judged the round; in shadow mode it
		// is the shadow contract itself (log both, gate on self-assessed).
		console.log(`muse-ci: round ${round}: ${gateScoreLogLine(config, result)}`);
		// Five-suite shadow wiring: panel/TREX/enforcement/calibration/
		// KB feed for this round, recorded on the verdict only. The
		// session records its own failures as skipped/failed stages;
		// this catch is the last-resort guard so advisory wiring can
		// never break the round it shadows.
		try {
			const suites = await ciSuites.runRound({
				round,
				headSha: result.headSha ?? head,
				changedFiles: getPrFiles(),
				incumbentRaws: shadowRaws,
				incumbentStageRuns: [{ stage: "incumbent", status: "ran" }, ...security.stageRuns],
				confidence: result.confidence,
			});
			lastCiSuitesInfo = suites.verdictInfo;
		} catch {
			// Recorded inside the session where possible; never fatal here.
		}
	};
	let stopNote: string | undefined;
	// The Session Lane escalation this run marks on its verdict check, when an
	// escalation trigger fires (DESIGN §7.2). The review host turns the mark
	// into a queued work order; the driver itself never talks to the queue.
	let workOrder: WorkOrder | undefined;
	// The parts the KB context request named on this run's verdict check,
	// for the verdict comment's KB section (Greptile-Parity Phase 3).
	let kbRequestedParts: string[] = [];
	const initial = await review(head);
	rounds.push(initial);
	await reconcile(initial, 1);
	// Bounded in-run verification fold (SPE-47514, #506 arbitration): the
	// synthetic refold carries no new review, so it clears ONLY
	// minor/nit non-security located findings on the evidence contract
	// (findingEvidenceEligible: moved head + own-head touched path +
	// overlapping '-' hunk). Blocker/major/security findings NEVER
	// clear here; they require a real later round. Unlocated and
	// path-only findings fail closed.
	// One single re-fold of the captured round-1 inputs, same raws/head/
	// evidence, no extra model call, never a loop.
	// Returns true when it addressed at least one finding.
	const verificationRefold = (): boolean => {
		const fold = firstFold;
		if (!fold) return false;
		// F-13: candidates first (reconcileRound's predicate, incl. F-8's
		// per-head touched path and a moved head), then the refold round is
		// strictly later than the CANDIDATES' rounds only - an unrelated
		// open finding raised at round 5 must not inflate it.
		// F-14: each candidate refolds at ITS OWN roundRaised+1 (no floor, no
		// max over all candidates inflating unrelated findings); F-13: the
		// candidate predicate mirrors reconcileRound at that exact round.
		// F-21: findingEvidenceEligible is a severity BAN, not merely an
		// evidence gate - blocker/major/security findings NEVER clear in
		// this synthetic refold (no new review), whatever the '-' overlap;
		// only minor/nit non-security located findings qualify, on moved
		// head + own-head touched path + overlapping '-' hunk. Unlocated
		// and path-only findings fail closed at every severity.
		const candidates = ledger.findings.filter(
			(f) =>
				f.disposition.status === "open" &&
				f.headSha !== fold.headSha &&
				findingEvidenceEligible(
					f,
					fold.touchedPathsByHead,
					fold.touchedRangesByHead,
					fold.headSha,
					f.roundRaised + 1,
				),
		);
		if (candidates.length === 0) return false;
		// F-9: fold each candidate at ITS OWN roundRaised+1 - the exact
		// round it was eligibility-checked at - one reconcileRound per
		// distinct round, never a single max-round fold.
		const groups = new Map<number, typeof candidates>();
		for (const f of candidates) {
			const r = f.roundRaised + 1;
			const g = groups.get(r);
			if (g) g.push(f);
			else groups.set(r, [f]);
		}
		const sortedGroups = [...groups.entries()].sort((a, b) => a[0] - b[0]);
		const boundedAddressed: typeof candidates = [];
		const boundedIds = new Set<string>();
		let addressedRound = 0;
		// F-13: reconcileRound re-evaluates the whole ledger; snapshot every
		// disposition so any non-candidate it addresses can be restored -
		// the refold stays bounded to candidates.
		// F-16: snapshot every field reconcileRound can mutate on re-raise
		// (headSha/location/roundRaised too, not only disposition), plus
		// nextId, so non-candidates are restored exactly and any finding
		// the synthetic fold creates is dropped.
		// A raw matching a waived/false-positive record would re-create it
		// under a fresh open id (only open/disputed records hold identity
		// across folds). Those dispositions are the human's, settled outside
		// any fold, so the re-fold input drops them.
		// Disputed records keep their identity and are left untouched by the
		// fold's auto-address rules either way.
		const terminatedKeys = new Set(
			ledger.findings
				.filter(
					(f) => f.disposition.status === "waived" || f.disposition.status === "false-positive",
				)
				.map((f) => findingMatchKey({ path: f.location?.path, kind: f.kind, body: f.body })),
		);
		for (const [groupRound, group] of sortedGroups) {
			const groupIds = new Set(group.map((f) => f.id));
			// F-18: snapshot EVERY field so a re-raised match cannot
			// permanently mutate a non-candidate's scoring fields
			// (severity/kind/body/title/provenance/evidence/...).
			const snap = new Map(
				ledger.findings.map((f) => [
					f.id,
					{
						...f,
						disposition: { ...f.disposition },
						location: f.location ? { ...f.location } : undefined,
					},
				]),
			);
			const snapNextId = ledger.nextId;
			const { addressed } = reconcileRound(
				ledger,
				fold.raws.filter((raw) => !terminatedKeys.has(findingMatchKey(raw))),
				{
					round: groupRound,
					headSha: fold.headSha,
					touchedPathsByHead: fold.touchedPathsByHead,
					touchedRangesByHead: fold.touchedRangesByHead,
					excludeInsertionAnchors: true,
				},
			);
			let groupAddressed = 0;
			for (const f of addressed) {
				if (groupIds.has(f.id) && !boundedIds.has(f.id)) {
					boundedAddressed.push(f);
					boundedIds.add(f.id);
					groupAddressed++;
				}
			}
			if (groupAddressed > 0) addressedRound = Math.max(addressedRound, groupRound);
			// Restore every non-bounded finding (incl. later groups'
			// candidates) exactly, before the next round's fold.
			ledger.findings = ledger.findings.filter((f) => snap.has(f.id));
			ledger.nextId = snapNextId;
			for (const f of ledger.findings) {
				if (boundedIds.has(f.id)) continue;
				const prior = snap.get(f.id);
				if (!prior) continue;
				for (const k of Object.keys(f))
					if (!(k in prior)) delete (f as Record<string, unknown>)[k];
				Object.assign(f, prior, {
					disposition: { ...prior.disposition },
					location: prior.location ? { ...prior.location } : undefined,
				});
				if (prior.location === undefined) delete f.location;
				if (prior.roundResolved === undefined) delete f.roundResolved;
				if (prior.evidence === undefined) delete f.evidence;
				if (prior.lineCommentId === undefined) delete f.lineCommentId;
				if (prior.kbPackPresent === undefined) delete f.kbPackPresent;
			}
		}
		const refoldRound = addressedRound || Math.max(...candidates.map((f) => f.roundRaised + 1));
		verificationAddressed = boundedAddressed.length;
		verificationRound = refoldRound;
		initial.driverScore = computeDriverScore(ledger.findings, [
			{ stage: "incumbent", status: "ran" },
			...lastStageRuns,
		]);
		console.log(
			`muse-ci: verification fold: ${boundedAddressed.length}/${candidates.length} seeded stale finding(s) addressed at round ${refoldRound}; ${gateScoreLogLine(config, initial)}`,
		);
		return boundedAddressed.length > 0;
	};

	// Terminal publication + merge hand-off for the loop's (or the single
	// review's) final round. Defined once so every path publishes exactly once.
	const finishOutcome = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const finalHead = latest.headSha ?? head;
		// KB context request (Greptile-Parity Phase 3): marked on the verdict
		// check next to any work order, for the review host to assemble the
		// Substrate pack from. The driver marks only - it cannot reach the
		// VPS from a runner, the same constraint the work-order marker lives
		// under. No file list, no request: the verdict records that honestly.
		// Re-list here: the memoised listing predates the fix loop, while
		// the request below promises this final head's parts.
		prFilesCache = undefined;
		const kbFiles = getPrFiles();
		const kbParts = deriveKbParts(kbFiles);
		kbRequestedParts = kbParts.map((entry) => entry.part);
		const totalKbParts = countKbParts(kbFiles);
		const omittedFiles = countKbOmittedFiles(kbFiles);
		const kbRequest: KbContextRequest | undefined =
			kbParts.length > 0
				? {
						repo: input.repo,
						ref: { kind: "pull_request", number: input.prNumber },
						head_sha: finalHead,
						parts: kbParts,
						...(totalKbParts > kbParts.length
							? { omitted_parts: totalKbParts - kbParts.length }
							: {}),
						...(omittedFiles > 0 ? { omitted_files: omittedFiles } : {}),
					}
				: undefined;
		// The Bot token minted at run start lapses an hour later; a long fix
		// loop used to hit the terminal publications exactly after that point
		// (runs 49576356261 / 49576528801: scored, then 401 at the verdict
		// post). Refresh with a minute of margin before the first terminal
		// publication so the common case never posts with a lapsed credential.
		if (!(await ensureFreshBotToken())) {
			const reason =
				"verdict check run could not be posted: posting credential rejected or expired and could not be refreshed [verdict-post-auth-lost: rerun the Ultrathink Muse Review workflow - the credential lapsed after scoring]";
			console.error(`muse-ci: ${reason}`);
			return { status: "failed", headSha: finalHead, rounds, reason };
		}
		const postArgs = {
			cwd: input.cwd,
			repo: input.repo,
			headSha: finalHead,
			review: latest,
			...(workOrder ? { workOrderText: buildWorkOrderCheckText(workOrder) } : {}),
			...(kbRequest ? { kbRequestText: buildKbRequestMarker(kbRequest) } : {}),
		};
		// F-16: a throwing/rejecting custom postCheck fails closed, never throws.
		const tryPost = async (): Promise<MuseCheckResult> => {
			try {
				return await postCheck({ run, ...postArgs });
			} catch (error) {
				// F-11: classify on the RAW message (postMuseCheck classifies on
				// raw stderr/stdout); short() collapses newlines and would turn a
				// bare later-line "Bad credentials" into a first-line match.
				// Collapse only for display.
				const raw = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					error: short(raw),
					...(isCheckAuthFailure(raw) ? { authFailure: true as const } : {}),
				};
			}
		};
		let posted: MuseCheckResult = await tryPost();
		// Verdict-post resilience (gate fix): a failed POST is retried on a
		// short backoff, refreshing the posting credential first whenever the
		// App identity is configured. GitHub installation tokens expire one
		// hour after mint, and a long fix loop used to lose its verdict to a
		// terminal 401 exactly there. On terminal failure the re-postable
		// payload is emitted to the job log - the verdict is never silently
		// lost - and the failure reason carries a distinct label the
		// orchestrator can rerun the workflow on.
		let sawAuthFailure = !posted.ok && posted.authFailure === true;
		if (!posted.ok) {
			let retries = 0;
			// F-13 (round 2): one credential refresh is reserved for an auth
			// loss whenever it arrives - even after non-auth retries have
			// consumed the schedule - so a healable late auth failure is not
			// abandoned without a refresh-and-repost.
			let authRefreshAttempted = false;
			while (!posted.ok) {
				const isAuth = posted.authFailure === true;
				if (isAuth) sawAuthFailure = true;
				const delayMs = postRetryDelaysMs[retries];
				// An empty schedule still gets ONE refresh-and-repost for an
				// auth loss; non-auth failures respect the caller's schedule.
				if (delayMs === undefined && !(isAuth && !authRefreshAttempted)) break;
				if (isAuth) {
					authRefreshAttempted = true;
					// No mint seam, or a failed remint: re-posting with the same
					// rejected credential cannot succeed - stop and let the
					// auth-lost label below (not retry exhaustion) name it.
					if (!input.bot?.remint) break;
					const refreshed = await refreshBotToken();
					if (!refreshed) break;
					const auth = run(["gh", "auth", "status", "--hostname", "github.com"], {
						cwd: input.cwd,
						timeoutMs,
					});
					if (auth.exitCode !== 0)
						console.error(
							`muse-ci: gh auth status after refresh: ${short(auth.stderr || auth.stdout)}`,
						);
				}
				console.error(
					`muse-ci: verdict check run post failed (${short(posted.error)}); re-posting after ${delayMs ?? 0}ms`,
				);
				await sleepMs(delayMs ?? 0);
				posted = await tryPost();
				retries++;
			}
		}
		if (!posted.ok) {
			// Never log the re-postable payload or its posting command: CI
			// logs are visible beyond the driver, and a complete verdict body
			// for this head_sha is a forgery/replay kit. Rerunning the
			// workflow regenerates the verdict; the outcome reason below
			// carries the (already redacted, first-line) gh error.
			console.error(
				`muse-ci: VERDICT-POST-LOST verdict for ${input.repo} #${input.prNumber} @ ${finalHead} could not be posted after retries; payload withheld from logs`,
			);
			console.error(`muse-ci: verdict post error: ${short(posted.error)}`);
			const note = `verdict scored but could not be published${sawAuthFailure ? " (posting credential rejected - rerun this workflow)" : ""}; rerun this workflow to regenerate the verdict`;
			console.log(
				`::error title=Ultrathink Muse Review::${note.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`,
			);
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `verdict check run could not be posted: ${posted.error}${sawAuthFailure ? " [verdict-post-auth-lost: rerun the Ultrathink Muse Review workflow - the credential lapsed after scoring]" : ""}`,
			};
		}
		if (latest.status !== "completed") {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: latest.error ?? `review ${latest.status}`,
			};
		}
		const fresh = github.prStatus(input.prNumber);
		if (!fresh) {
			return {
				status: "failed",
				headSha: finalHead,
				rounds,
				reason: `could not re-read PR #${input.prNumber} status before merge`,
			};
		}
		const gate = mergeGate({ config, status: fresh, latest });
		const pushedThisRun = finalHead !== startHead;
		const armAndReport = async (reason: string): Promise<MuseCiOutcome> => {
			if (!(await ensureFreshBotToken()))
				return {
					status: "failed",
					headSha: finalHead,
					rounds,
					reason:
						"auto-merge arm failed: posting credential rejected or expired and could not be refreshed [verdict-post-auth-lost: rerun the Ultrathink Muse Review workflow - the credential lapsed after scoring]",
				};
			// Re-validate after every credential-refresh await: a push during
			// the await must not arm auto-merge on an unreviewed head when the
			// verdict/gate describe finalHead.
			// F-20: ONE prStatus read per check (no sleep loop hammering a
			// lapsed-clock API). Tri-state: "unknown" (undefined/throw) is
			// distinct from an OBSERVED different head - pre-arm unknown
			// fails closed, but post-arm unknown never disables a
			// server-side --match-head-commit pinned arm.
			const headState = (): "same" | "different" | "unknown" => {
				try {
					const cur = github.prStatus(input.prNumber);
					if (cur === undefined) return "unknown";
					return cur.headSha === finalHead ? "same" : "different";
				} catch {
					return "unknown";
				}
			};
			const headUnchanged = async (): Promise<boolean> => headState() === "same";
			if (!(await headUnchanged()))
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason:
						"review passed; merge held: PR head moved before auto-merge arm; not armed on the unreviewed head",
				};
			let armed = arm({ prNumber: input.prNumber, method: config.mergeMethod, headSha: finalHead });
			if (!armed.ok && isCheckAuthFailure(armed.error) && (await refreshBotToken())) {
				if (!(await headUnchanged()))
					return {
						status: "blocked",
						headSha: finalHead,
						rounds,
						reason:
							"review passed; merge held: PR head moved before auto-merge arm; not armed on the unreviewed head",
					};
				armed = arm({ prNumber: input.prNumber, method: config.mergeMethod, headSha: finalHead });
			}
			if (!armed.ok) {
				// F-15: disable only when this run may have armed auto-merge
				// (post-arm failures flagged mayHaveArmed). A pre-arm failure
				// (validation, missing pin) armed nothing here, and disabling
				// could tear down a human/other workflow's pre-existing arm.
				let reason = armed.error;
				if (armed.mayHaveArmed) {
					const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
					if (!disabled)
						reason = `${armed.error}; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required`;
				}
				return { status: "failed", headSha: finalHead, rounds, reason };
			}
			if (armed.merged) return { status: "merged", headSha: finalHead, rounds };
			// F-11: verify the ARMED commit itself, not only the PR head
			// re-read (which races GitHub propagation). When GitHub reports
			// the auto-merge request's commit and it is not the reviewed
			// head, a seam ignored the pin: disable and hold. An
			// unparseable/absent report falls through to the re-read below.
			let view: ReturnType<Run> | undefined;
			try {
				view = run(
					[
						"gh",
						"pr",
						"view",
						String(input.prNumber),
						"--json",
						"state,autoMergeRequest,headRefOid",
					],
					{ cwd: input.cwd, timeoutMs },
				);
				if (view.exitCode !== 0) throw new Error("gh pr view failed after arm");
				{
					const parsed = JSON.parse(view.stdout) as {
						autoMergeRequest?: { commitOid?: unknown; commit?: { oid?: unknown } } | null;
						headRefOid?: unknown;
					};
					const req = parsed.autoMergeRequest;
					const armedOid =
						(typeof req?.commitOid === "string" ? req.commitOid : undefined) ??
						(typeof req?.commit?.oid === "string" ? req.commit.oid : undefined);
					// F-20: an absent armed commit is unverified, exactly as
					// armAutoMergeWithGh fails closed on it; never trust the
					// pin or an unchanged head re-read alone as proof the
					// server-side arm is pinned to the reviewed head.
					if (!armedOid) {
						const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
						return {
							status: disabled ? "blocked" : "failed",
							headSha: finalHead,
							rounds,
							reason: disabled
								? "review passed; merge held: auto-merge arm could not be verified: no armed commit reported; auto-merge disable attempted, not armed on the unreviewed head"
								: "review passed; merge held: auto-merge arm could not be verified: no armed commit reported; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required",
						};
					}
					if (armedOid.toLowerCase() !== finalHead.toLowerCase()) {
						const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
						return {
							// F-11: a failed disable is NOT a safe hold - report
							// "failed" so callers never treat a possibly-armed
							// unreviewed head as blocked/safe.
							status: disabled ? "blocked" : "failed",
							headSha: finalHead,
							rounds,
							reason: disabled
								? "review passed; merge held: PR head moved after auto-merge arm; auto-merge disable attempted, not armed on the unreviewed head"
								: "review passed; merge held: PR head moved after auto-merge arm; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required",
						};
					}
				}
			} catch {
				// F-11: any post-arm verification failure fails closed -
				// run() throwing (view undefined), non-zero exit, or
				// empty/unparseable stdout (JSON.parse throws) - disable
				// and hold instead of falling through to armed.
				{
					const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
					return {
						status: disabled ? "blocked" : "failed",
						headSha: finalHead,
						rounds,
						reason: disabled
							? "review passed; merge held: auto-merge arm could not be verified after arming; auto-merge disable attempted, not armed on the unreviewed head"
							: "review passed; merge held: auto-merge arm could not be verified after arming; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required",
					};
				}
			}
			// F-10: the pre-arm check above and the arm call are not atomic -
			// a push between them is pinned server-side only when the arm
			// impl honors headSha (--match-head-commit in the default gh
			// impl; injected seams must do the equivalent). Re-check after
			// the arm: if the head moved under a seam that ignored the pin,
			// best-effort disable the just-armed auto-merge and hold.
			// F-20: only an OBSERVED different head disables the pinned arm;
			// "unknown" relies on the server-side --match-head-commit pin.
			if (!armed.merged && headState() === "different") {
				const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
				return {
					// F-11: failed disable => "failed", never the safe-hold status.
					status: disabled ? "blocked" : "failed",
					headSha: finalHead,
					rounds,
					reason: disabled
						? "review passed; merge held: PR head moved after auto-merge arm; auto-merge disable attempted, not armed on the unreviewed head"
						: "review passed; merge held: PR head moved after auto-merge arm; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required",
				};
			}
			return { status: "armed", headSha: finalHead, rounds, reason };
		};
		if (gate.ok && fresh.checks === "passing" && !pushedThisRun)
			return armAndReport("gate passed; GitHub auto-merge armed");
		// Owner ruling (2026-12-08): the driver itself verifies CI before any
		// merge. No repo has required checks configured, so GitHub auto-merge
		// does NOT hold a merge for pending or failing checks - swarm PR #117
		// and OmpOS PR #75 merged at 5/5 over red/unfinished CI that way. When
		// the review side has passed, wait for the checks to conclude and arm
		// only on green; on red, hold the merge and name the failed checks.
		const reviewOk =
			reviewPasses(config, latest) &&
			(latest.headSha ?? finalHead) === fresh.headSha &&
			fresh.state === "OPEN" &&
			fresh.mergeable !== "CONFLICTING";
		if (reviewOk) {
			const heldOnCi = (label: string): MuseCiOutcome => {
				const names = failedChecks(input.prNumber);
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: names.length > 0 ? `${label}: ${names.join(", ")}` : label,
				};
			};
			if (fresh.checks === "failing") return heldOnCi("CI checks failing");
			const wait = await waitForCiGreen({
				github,
				prNumber: input.prNumber,
				headSha: fresh.headSha,
				config,
				now,
				sleepMs,
				initial: fresh,
				allowNoChecks: !pushedThisRun,
			});
			if (wait.state === "green") {
				// The wait only polls prStatus (head/state/mergeable/checks),
				// so re-read the PR and re-run the gate against the pre-wait
				// review snapshot before arming: a blocking change that landed
				// during the wait window must hold the merge, not be armed over.
				const current = github.prStatus(input.prNumber);
				if (!current) {
					return {
						status: "failed",
						headSha: finalHead,
						rounds,
						reason: `could not re-read PR #${input.prNumber} status before merge`,
					};
				}
				const recheck = mergeGate({ config, status: current, latest });
				if (!recheck.ok) {
					return {
						status: "blocked",
						headSha: finalHead,
						rounds,
						reason: `review passed; merge held: ${recheck.reason}`,
					};
				}
				return armAndReport(
					wait.noChecks
						? "review passed; no CI checks reported for this PR; GitHub auto-merge armed"
						: "review passed; CI checks green (verified by the driver); GitHub auto-merge armed",
				);
			}
			if (wait.state === "failing") return heldOnCi("CI checks failing");
			if (wait.state === "timeout")
				return {
					status: "blocked",
					headSha: finalHead,
					rounds,
					reason: `review passed; merge held: CI checks still pending after ${Math.round(config.mergeTimeoutMs / 1000)}s`,
				};
			return {
				status: "blocked",
				headSha: finalHead,
				rounds,
				reason: `review passed; merge held: ${wait.reason}`,
			};
		}
		return { status: "blocked", headSha: finalHead, rounds, reason: gate.reason };
	};

	const finish = async (latest: ReviewResult): Promise<MuseCiOutcome> => {
		const outcome = await finishOutcome(latest);
		// F-15: never return "armed" when the verdict comment could not be
		// posted for a lost credential - disable the arm and downgrade to a
		// safe hold (failed if the disable itself fails), so the next run
		// does not seed its ledger latch from a stale prior verdict while
		// auto-merge sits armed with no living comment.
		const holdArmedOutcome = async (o: MuseCiOutcome, note: string): Promise<MuseCiOutcome> => {
			// F-17: merged outcomes cannot be unmerged/disabled (verdict
			// loss is logged by the caller); only an armed outcome whose
			// head is still the reviewed head may be disabled - disabling
			// after the head moved could tear down a human re-arm.
			if (o.status !== "armed") return o;
			let currentHead: string | undefined;
			try {
				currentHead = github.prStatus(input.prNumber)?.headSha;
			} catch {
				currentHead = undefined;
			}
			if (currentHead !== o.headSha) {
				// F-19: a moved/unreadable head after arming must still
				// disable the arm - never leave auto-merge armed on an
				// unreviewed head.
				console.error(
					`muse-ci: ${note}; PR head moved or is unreadable after arming - disabling auto-merge fail-closed`,
				);
			}
			const disabled = disableAutoMergeHold(run, input.cwd, timeoutMs, input.prNumber);
			return {
				status: disabled ? "blocked" : "failed",
				headSha: o.headSha,
				rounds,
				reason: disabled
					? `review passed; merge held: ${note}; auto-merge disabled before verdict publication`
					: `review passed; merge held: ${note}; UNSAFE: auto-merge disable FAILED after retries - auto-merge may still be armed on the unreviewed head, manual intervention required`,
			};
		};
		// The one living verdict comment (owner request, 2026-12-08): posted on
		// every completed review, updated in place on later rounds. Best effort
		// only - the check run inside finishOutcome is the gating artifact, so
		// a comment failure is logged, never allowed to change the outcome.
		if (rounds.some((round) => round.status === "completed")) {
			// Line-level comments for the ledger's located findings, posted
			// before the verdict so the ledger embedded in it already carries
			// their comment ids. Best effort, like the verdict itself: a line
			// GitHub rejects (not in the diff) is a rendering loss, logged
			// here, never an outcome change.
			const postLines = input.postLineComments ?? postFindingLineComments;
			if (!(await ensureFreshBotToken())) {
				console.error(
					"muse-ci: posting credential rejected or expired and could not be refreshed [verdict-post-auth-lost]; skipping line comments and verdict comment",
				);
				await ciSuites.close();
				return holdArmedOutcome(
					outcome,
					"verdict comment could not be posted (credential lost) after arming",
				);
			}
			const lineResult = postLines({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				headSha: outcome.headSha,
				findings: ledger.findings,
				timeoutMs,
			});
			if (lineResult.failed > 0) {
				console.error(
					`muse-ci: ${lineResult.failed} finding line comment(s) could not be posted (line not in the diff or gh failure); the ledger in the verdict comment remains canonical`,
				);
			}
			const driverScore = [...rounds].reverse().find((round) => round.driverScore)?.driverScore;
			const verificationNote =
				verificationAddressed > 0
					? `**Verification fold:** ${verificationAddressed} seeded stale finding(s) addressed at round ${verificationRound} on moved-head touched evidence. No new review ran; the fold reused round 1's inputs.`
					: undefined;
			if (!(await ensureFreshBotToken())) {
				console.error(
					"muse-ci: posting credential rejected or expired and could not be refreshed [verdict-post-auth-lost]; skipping verdict comment",
				);
				await ciSuites.close();
				return holdArmedOutcome(
					outcome,
					"verdict comment could not be posted (credential lost) after arming",
				);
			}
			const verdict = postVerdict({
				run,
				cwd: input.cwd,
				repo: input.repo,
				prNumber: input.prNumber,
				body: buildVerdictComment({
					rounds,
					outcome,
					...(stopNote ? { stopNote } : {}),
					ledger,
					...(driverScore ? { driverScore } : {}),
					...(verificationNote ? { verificationNote } : {}),
					driverScoreGate: driverScoreGateMode(config),
					...(lastStageRuns.length > 0 ? { stages: lastStageRuns } : {}),
					...(lastCiSuitesInfo ? { ciSuites: lastCiSuitesInfo } : {}),
					kb: {
						requestedParts: kbRequestedParts,
						...(kbPack ? { pack: kbPack } : {}),
					},
				}),
			});
			if (!verdict.ok) {
				console.error(`muse-ci: could not post the verdict comment: ${verdict.error}`);
			}
		}
		// F-20: re-validate AFTER the last await (ciSuites.close) before
		// returning "armed" - a push during any publication await must
		// disarm, and an unreadable head fails closed into the same hold.
		await ciSuites.close();
		if (outcome.status === "armed") {
			let cur: string | undefined;
			try {
				cur = github.prStatus(input.prNumber)?.headSha;
			} catch {
				cur = undefined;
			}
			if (cur === undefined || cur !== outcome.headSha)
				return holdArmedOutcome(outcome, "PR head moved or unreadable after arming during publication");
		}
		return outcome;
	};

	// Builds the escalation order for one trigger from the rounds on record.
	// Marking is best-effort by construction: it only shapes the check text
	// finish() is about to post, and a malformed order is impossible here -
	// every field comes from this run's own state.
	const markEscalation = (input2: {
		kind: WorkOrder["trigger"]["kind"];
		reason: string;
		rounds: ReviewResult[];
		evidence?: Record<string, unknown>;
	}): void => {
		workOrder = {
			engine: "wonder",
			repo: input.repo,
			ref: { kind: "pull_request", number: input.prNumber },
			head_sha: head,
			task: buildEscalationTask({
				repo: input.repo,
				prNumber: input.prNumber,
				rounds: input2.rounds,
				reason: input2.reason,
				triggerKind: input2.kind,
			}),
			trigger: {
				kind: input2.kind,
				...(input2.evidence ? { evidence: input2.evidence } : {}),
			},
			requester: "system",
		};
		stopNote = `${input2.reason} Escalated to the Session Lane (Wonder): a work order is marked on the verdict check for the Muse session queue (trigger: ${input2.kind}).`;
	};

	if (initial.status === "completed" && reviewPasses(config, initial)) return finish(initial);
	if (initial.status !== "completed") return finish(initial);
	if (initial.comments.length === 0) {
		// Before declaring the convergence stop, try the bounded verification
		// fold: only a seeded line-located finding whose flagged lines an
		// overlapping '-' hunk touched on a moved head (evidence contract;
		// unlocated minor/nit non-security on a real later moved-head
		// round; path-only fails closed). One fold of the captured
		// round-1 inputs; if it lifts the gating score, the review
		// passes on its merits.
		if (verificationRefold() && reviewPasses(config, initial)) return finish(initial);
		// A completed sub-5/5 review with no findings leaves the loop nothing
		// to iterate on: the convergence stop, reached without a round.
		markEscalation({
			kind: "converge_stop",
			reason:
				"The review scored below 5/5 and listed no finding the fix loop could apply." +
				(verificationAddressed > 0
					? ` A verification fold addressed ${verificationAddressed} seeded stale finding(s); the round still did not pass.`
					: ""),
			rounds: [initial],
		});
		return finish(initial);
	}
	if (!input.headRef) {
		await ciSuites.close();
		return {
			status: "failed",
			headSha: head,
			rounds,
			reason: "no head branch given: the fix loop cannot push fixes",
		};
	}
	const headRef = input.headRef;
	// HARD RULE (DESIGN §7.2c): a PR touching .github/workflows/* routes to
	// the session lane from the start. GitHub refuses workflow-file pushes
	// from the App token, so the fix loop could never land a fix here; it
	// would spend rounds proving that. The review above still stands as the
	// verdict - only the fixing changes lanes.
	const workflowFiles = workflowFilesIn(getPrFiles());
	if (workflowFiles.length > 0) {
		markEscalation({
			kind: "workflow_files",
			reason: `The PR touches workflow files (${workflowFiles.join(", ")}), which the review App token cannot push fixes to. The fix loop was not entered.`,
			rounds: [initial],
			evidence: { files: workflowFiles },
		});
		return finish(initial);
	}
	const loop: MuseFixLoopOutcome = await runMuseFixLoop({
		run,
		cwd: input.cwd,
		initial,
		headSha: head,
		now,
		review: async (headSha) => {
			const result = await review(headSha);
			rounds.push(result);
			await reconcile(result, rounds.length);
			return result;
		},
		fix: async (findings, headSha, round) => {
			const promptPrefix = await ciSuites.prefixFor({ headSha, changedFiles: getPrFiles() });
			const fixed = await fixMuseFindings({
				run,
				cwd: input.cwd,
				findings,
				headSha,
				round,
				timeoutMs,
				...(input.bot ? { author: input.bot.author } : {}),
				...(promptPrefix ? { promptPrefix } : {}),
			});
			if (!fixed.ok || !fixed.committed) return fixed;
			if (input.bot) {
				// The checkout persisted the workflow token as an http
				// extraheader; it would win over the Bot credential helper
				// botRun installs, so remove it before pushing as the Bot.
				// Best effort: a checkout without the header has nothing
				// to remove.
				run(["git", "config", "--local", "--unset", "http.https://github.com/.extraheader"], {
					cwd: input.cwd,
					timeoutMs,
				});
			}
			let push = run(["git", "push", "origin", `HEAD:${headRef}`], {
				cwd: input.cwd,
				timeoutMs,
			});
			// The same hour-lapse that kills the verdict post would strand a
			// fix commit whose push is rejected mid-loop: refresh once and
			// retry before reporting the round as failed.
			// F-12: git reports credential failures on stderr; stdout is
			// not git's own anchored error stream.
			if (push.exitCode !== 0 && isGitAuthFailure(push.stderr)) {
				console.error(
					`muse-ci: credential rejected pushing fix round ${round}; re-minting and retrying`,
				);
				// Only replay when a fresh credential actually landed, and
				// only if HEAD is still the fix commit we meant to push.
				const refreshed = await refreshBotToken();
				if (refreshed) {
					const headNow = run(["git", "rev-parse", "HEAD"], { cwd: input.cwd, timeoutMs });
					const headShaNow = headNow.exitCode === 0 ? headNow.stdout.trim() : "";
					if (!/^[0-9a-f]{40,64}$/i.test(headShaNow)) {
						console.error(
							`muse-ci: could not verify HEAD (rev-parse returned "${headShaNow}") since fix round ${round} (${fixed.headSha}); not re-pushing`,
						);
					} else if (headShaNow.toLowerCase() !== fixed.headSha.toLowerCase()) {
						console.error(
							`muse-ci: HEAD moved (${headShaNow}) since fix round ${round} (${fixed.headSha}); not re-pushing`,
						);
					} else {
						push = run(["git", "push", "origin", `HEAD:${headRef}`], {
							cwd: input.cwd,
							timeoutMs,
						});
					}
				}
			}
			if (push.exitCode !== 0) {
				return {
					ok: false,
					// F-17: a retry push that still auth-fails keeps the
					// auth-lost signal instead of a generic push failure.
					error:
						short(`git push of fix round ${round} failed: ${push.stderr || push.stdout}`) +
						(isGitAuthFailure(push.stderr)
							? " [git-push-auth-lost: credential rejected on retry after refresh]"
							: ""),
				};
			}
			head = fixed.headSha;
			return fixed;
		},
		passes: (result) => reviewPasses(config, result),
		detail: (result) => result.error,
	});
	if (loop.status !== "passed") {
		// Never a silent stop: the convergence exit is stated plainly in the
		// verdict comment finish() is about to post, next to the verdict check.
		const lastRound = loop.rounds.at(-1) ?? initial;
		const lastScore =
			lastRound.score === null || lastRound.score === undefined
				? "no score"
				: `${lastRound.score}/5`;
		stopNote = `stopped at ${lastScore} after ${loop.rounds.length} round(s). The loop is convergence-bounded (no round cap): it iterates while a round pushes a fix commit or changes the score, and stops when a round produces neither. It stopped here: ${loop.reason ?? "the fixer had nothing further to apply"}. Nothing was merged or armed.`;
		// Every sub-5/5 stop escalates (DESIGN §7.2a/b): cycling when the same
		// finding survived two or more fix attempts (or the loop's own cycle
		// detector fired), converge-stop otherwise.
		const cycling =
			detectCycling(loop.rounds) ??
			(loop.reason?.includes("cycling") ? { finding: loop.reason, recurrences: 2 } : undefined);
		markEscalation({
			kind: cycling ? "cycling" : "converge_stop",
			reason: stopNote,
			rounds: loop.rounds,
			evidence: {
				rounds: loop.rounds.length,
				final_score: lastRound.score ?? null,
				...(cycling ? { cycling_finding: cycling.finding, recurrences: cycling.recurrences } : {}),
			},
		});
	}
	return finish(loop.rounds.at(-1) ?? initial);
}

/** Env-driven entry: REPO, PR_NUMBER, HEAD_REF (the head SHA is re-read live). Exit 0 on merge/armed. */
export async function main(env: Record<string, string | undefined>): Promise<number> {
	const repo = env.REPO ?? "";
	const prNumber = Number(env.PR_NUMBER ?? "");
	const headRef = env.HEAD_REF ?? "";
	if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
		console.error("muse-ci: REPO and a positive PR_NUMBER are required");
		return 2;
	}
	// Decoupled auth (W1c): with no shared secret in the env, adopt the PR
	// author's own enrolled Muse token from the host store. Fail closed when
	// no leg of the active reviewer can run: with the hierarchy on (the
	// default) that means NO leg credentialed (Muse token, qwen auth, or an
	// OpenRouter key); with it off, the Muse token alone decides, as before.
	const source = adoptAuthorMuseToken({ env, login: env.PR_AUTHOR_LOGIN });
	if (hierarchyEnabled(env)) {
		if (!anyHierarchyLegCredentialed(env)) {
			console.error(
				"muse-ci: no review credentials available for any hierarchy leg (no MUSE_OAUTH_TOKEN, no qwen auth, and no OpenRouter key); refusing to review",
			);
			return 2;
		}
	} else if (!env.MUSE_OAUTH_TOKEN) {
		console.error(
			"muse-ci: no Muse OAuth token available (no MUSE_OAUTH_TOKEN secret and the PR author is not enrolled); refusing to review",
		);
		return 2;
	}
	if (env.MUSE_OAUTH_TOKEN) {
		console.log(`muse-ci: Muse token source: ${source ?? "shared"}`);
	}
	// Identity cutover: with the Bot's org secrets present, post and push as
	// muse-code-review[bot]; absent, keep the workflow-token identity. A Bot
	// that is configured but cannot mint fails closed - posting under the
	// wrong identity silently is worse than not posting at all.
	const botConfig = resolveMuseBotConfig(env);
	let bot:
		| {
				token: string;
				expiresAt?: number;
				author: MuseFixAuthor;
				remint?: () => Promise<string | { token: string; expiresAt?: number } | undefined>;
		  }
		| undefined;
	if (botConfig) {
		try {
			const minted = await mintMuseBotToken({ config: botConfig, repo });
			bot = {
				token: minted.token,
				expiresAt: minted.expiresAt,
				author: museBotAuthor(botConfig.appId),
				// A lapsed installation token mid-run is healed by minting a
				// fresh one from the same (still-secret-backed) App config.
				remint: async () => {
					const minted = await mintMuseBotToken({ config: botConfig, repo });
					return { token: minted.token, expiresAt: minted.expiresAt };
				},
			};
			console.log(`muse-ci: posting identity: ${MUSE_BOT_SLUG}[bot] (app ${botConfig.appId})`);
		} catch (error) {
			console.error(
				`muse-ci: Muse Bot identity is configured but its installation token could not be minted: ${short(error instanceof Error ? error.message : String(error))}; refusing to review`,
			);
			return 2;
		}
	} else {
		console.log("muse-ci: posting identity: workflow token (github-actions[bot])");
	}
	// The App private key (inline or by path) must never reach model-generated
	// `muse exec` children via `defaultRun`'s inherited env: minting above
	// copied what it needs into `botConfig`/`bot`, so scrub the secrets here.
	scrubMuseBotSecrets(env);
	const outcome = await runMuseCiReview({
		cwd: process.cwd(),
		repo,
		prNumber,
		...(headRef ? { headRef } : {}),
		...(bot ? { bot } : {}),
	});
	for (const [index, round] of outcome.rounds.entries()) {
		const roundScore =
			round.score === null || round.score === undefined ? "no score" : `${round.score}/5`;
		console.log(`muse-ci: round ${index + 1}: ${roundScore} (${round.status})`);
	}
	const last = outcome.rounds.at(-1);
	const score = last?.score === null || last?.score === undefined ? "no score" : `${last.score}/5`;
	if (outcome.status === "merged" || outcome.status === "armed") {
		console.log(
			`Ultrathink Muse Review: ${score}; PR #${prNumber} ${outcome.status} at ${outcome.headSha}`,
		);
		return 0;
	}
	console.error(`Ultrathink Muse Review: ${score}; ${outcome.status}: ${outcome.reason}`);
	return 1;
}

if (import.meta.main) {
	process.exit(await main(process.env));
}
