// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// deslop / no-comments prose check (Phase 124, Wave 2 — see docs/poteto-gates.md).
// CI lint-style check, NOT an FSM gate: prose style has no phase-loop state to
// refuse on, so this never returns a GateOutcome. Follows the
// scripts/grep-gate.ts pure-predicate pattern: the exported predicate below is
// pure over in-memory file contents; the CLI main feeds it changed text files
// from `git diff`; tests feed it fixtures.
//
// Rule source (keep this list small; each rule cites it):
// adapters/pstack/skills/poteto-mode/SKILL.md — "Prose, your reply included ->
// unslop", "Before commit -> /deslop ... Before review -> no-comments", and
// "Writing the reply: short declarative sentences with no long dash ...".
//
// Rules:
// - long-dash: em/en dash anywhere (SKILL.md "no long dash"). Hyphen-minus is
//   fine; ranges and minus signs should use it or plain words.
// - delve / tapestry / game-changer: canonical filler nouns/verbs the /deslop
//   pass exists to remove (SKILL.md "unslop" trigger).
// - filler-transition: furthermore / moreover / additionally opening or padding
//   a sentence instead of a short declarative one (SKILL.md "Writing the reply").
// - throat-clearing: "it's important to note" / "it is worth noting" /
//   "in conclusion" and kin — hedging preamble, not a claim (same section).
// - empty-comment-marker: a bare TODO/FIXME/HACK/NOTE/XXX marker with no
//   explanation (the no-comments half: review must not meet unexplained
//   markers; a marker WITH an explanation passes).
//
// Scope: changed text files with the extensions in TEXT_EXTENSIONS. Paths in
// ALLOWLISTED_PATHS are skipped: this check and its test necessarily contain
// the banned phrases inside their own fixtures and patterns.

/** One file's path (repo-relative) and text. */
export interface DeslopFile {
	path: string;
	content: string;
}

/** One banned-pattern rule. `why` cites the SKILL.md wording above. */
export interface DeslopRule {
	name: string;
	pattern: RegExp;
	why: string;
}

export const DESLOP_RULES: DeslopRule[] = [
	{
		name: "long-dash",
		pattern: /[—–]/,
		why: 'SKILL.md "Writing the reply": no long dash',
	},
	{
		name: "delve",
		pattern: /\bdelv(e|es|ed|ing)\b/i,
		why: 'SKILL.md "unslop": canonical filler verb',
	},
	{
		name: "tapestry",
		pattern: /\btapestry\b/i,
		why: 'SKILL.md "unslop": canonical filler noun',
	},
	{
		name: "game-changer",
		pattern: /\bgame[- ]chang(er|ers|ing)\b/i,
		why: 'SKILL.md "unslop": hype filler',
	},
	{
		name: "filler-transition",
		pattern: /\b(furthermore|moreover|additionally)\b/i,
		why: 'SKILL.md "Writing the reply": short declarative sentences, not padded transitions',
	},
	{
		name: "throat-clearing",
		pattern:
			/\bit['’]s (important|worth) to note\b|\bit is (important|worth) (to note|noting)\b|\bin conclusion\b|\bit is worth mentioning\b/i,
		why: 'SKILL.md "Writing the reply": lead with what changes, not hedging preamble',
	},
	{
		name: "empty-comment-marker",
		pattern: /^\s*(?:\/\/|#|<!--)\s*(?:todo|fixme|hack|xxx|note)\s*:?\s*(?:-->)?\s*$/i,
		why: 'SKILL.md "no-comments before review": no unexplained markers at review time',
	},
];

/** Changed-file text extensions this check scans. */
export const TEXT_EXTENSIONS = [
	"md",
	"mdx",
	"txt",
	"ts",
	"tsx",
	"mts",
	"cts",
	"js",
	"jsx",
	"py",
	"sh",
	"json",
	"yaml",
	"yml",
];

/**
 * Paths never scanned: this check and its test embed the banned phrases in
 * their own patterns and fixtures.
 */
export const ALLOWLISTED_PATHS: readonly string[] = [
	"scripts/check-deslop.ts",
	"scripts/check-deslop.test.ts",
];

export type DeslopResult = { ok: true } | { ok: false; violations: string[] };

/**
 * Pure predicate: returns one `path:line [rule] text` violation per matched
 * (line, rule) pair, skipping allowlisted paths. Line numbers are 1-based.
 */
export function checkDeslop(files: DeslopFile[]): DeslopResult {
	const violations: string[] = [];
	for (const file of files) {
		if (ALLOWLISTED_PATHS.includes(file.path)) continue;
		const lines = file.content.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] ?? "";
			for (const rule of DESLOP_RULES) {
				// Reset lastIndex: patterns are module-level and must stay stateless.
				rule.pattern.lastIndex = 0;
				if (rule.pattern.test(line)) {
					violations.push(`${file.path}:${i + 1} [${rule.name}] ${line.trim()}`);
				}
			}
		}
	}
	return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * Parses `git diff -U0` output into added (new-file) line numbers per path.
 * Only `+` content lines count (never `+++` headers); hunk headers give the
 * starting line. Files without hunks map to an empty set (untracked = skip).
 */
export function parseAddedLines(diffText: string): Map<string, Set<number>> {
	const added = new Map<string, Set<number>>();
	let path: string | undefined;
	let line = 0;
	for (const raw of diffText.split("\n")) {
		const fileMatch = /^\+{3} b\/(.*)$/.exec(raw);
		if (fileMatch !== null) {
			path = fileMatch[1];
			if (path !== undefined && !added.has(path)) added.set(path, new Set());
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
		if (hunk !== null) {
			line = Number(hunk[1]);
			continue;
		}
		if (raw.startsWith("+") && !raw.startsWith("+++") && path !== undefined) {
			added.get(path)?.add(line);
			line += 1;
		} else if (raw.startsWith(" ") && path !== undefined) {
			line += 1;
		}
	}
	return added;
}

// CLI mode: `bun scripts/check-deslop.ts` scans ADDED LINES of changed text files
// (PRs diff against the base branch; pushes diff against the previous commit).
// Legacy text elsewhere in a touched file is not flagged: only lines the change
// adds are checked. Exits 1 listing file:line + matched rule per violation.
if (import.meta.main) {
	const eventName = process.env.GITHUB_EVENT_NAME;
	const baseRef = process.env.GITHUB_BASE_REF;
	let range: string[];
	if (eventName === "pull_request" && baseRef) {
		range = [`origin/${baseRef}...HEAD`];
	} else {
		const hasParent = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD~1"]);
		range = hasParent.success ? ["HEAD~1", "HEAD"] : [await getEmptyTree(), "HEAD"];
	}
	const globs = TEXT_EXTENSIONS.map((ext) => `*.${ext}`);
	const diffProc = Bun.spawnSync(["git", "diff", "-U0", "--no-color", ...range, "--", ...globs]);
	if (!diffProc.success) {
		console.error("check-deslop FAIL: could not diff changed files");
		process.exit(1);
	}
	const addedByFile = parseAddedLines(new TextDecoder().decode(diffProc.stdout));
	const paths = [...addedByFile.keys()].filter((p) => !ALLOWLISTED_PATHS.includes(p));
	const files: DeslopFile[] = [];
	for (const p of paths) {
		const f = Bun.file(p);
		if (await f.exists()) files.push({ path: p, content: await f.text() });
	}
	const result = checkDeslop(files);
	const violations = !result.ok
		? result.violations.filter((v) => {
				const m = /^(.+):(\d+) \[/.exec(v);
				if (m === null) return true;
				return addedByFile.get(m[1] ?? "")?.has(Number(m[2])) ?? true;
			})
		: [];
	if (violations.length > 0) {
		for (const v of violations) console.error(`check-deslop FAIL: ${v}`);
		process.exit(1);
	}
	console.log(`check-deslop OK: ${files.length} changed text files scanned, added lines only`);
}

async function getEmptyTree(): Promise<string> {
	const proc = Bun.spawnSync(["git", "hash-object", "-t", "tree", "/dev/null"]);
	return new TextDecoder().decode(proc.stdout).trim();
}
