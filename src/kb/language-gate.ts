// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB output language gate (Ultrathink /kb Language programme, Wave 4).
 *
 * The bar, from the owner's rulings on this programme: generated wiki prose
 * is written in one consistent English locale (en-AU, decided 2026-12-25),
 * and the acceptance scan is zero CJK characters in generated prose.
 * Verbatim quoted source material is exempt (owner Q3 ruling): file names,
 * symbol names and literal strings quoted from the code being documented
 * stay as they are. The exemption is strictly code spans and fenced code
 * blocks: bare quoted text outside backticks still counts as prose, so
 * verbatim material must be backticked to be exempt. Link destinations and
 * titles, autolinks, HTML markup and reference definitions are not prose
 * either and are stripped; link text (including image alt text) is prose.
 *
 * Two modes:
 *
 *   check       scan a wiki store directory and report, per page and per
 *               project, the CJK counts (raw, quoted-exempt, prose). Exit 1
 *               when any page carries CJK in prose. This is the gate W5
 *               (verification) and W6 (full re-ingest) run after each
 *               generation/refresh, before the Plane mirror sync reads the
 *               store: a non-zero exit stops the run for that batch.
 *
 *   quarantine  the withhold behaviour: pages failing the prose scan are
 *               moved, relative path preserved, into a quarantine directory
 *               so the mirror never serves them, and the run still exits 1
 *               so the withholding is never silent. The store is otherwise
 *               untouched; nothing is edited or translated in place.
 *
 * Usage:
 *   bun run src/kb/language-gate.ts <store-dir> [--quarantine <dir>] [--json]
 */
import {
	constants,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * CJK ranges the gate counts: Han incl. Extensions A–H (U+20000–U+2EE5F,
 * U+30000–U+323AF) and compatibility ideographs, Hiragana, Katakana
 * (incl. halfwidth U+FF66–U+FF9F), Hangul syllables and Jamo. The bar is
 * zero, so the ranges err wide rather than narrow.
 */
export const CJK_PATTERN =
	/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F\uAC00-\uD7AF\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF\u{20000}-\u{2A6DF}\u{2A700}-\u{2EE5F}\u{2F800}-\u{2FA1F}\u{30000}-\u{323AF}]/gu;

export function countCjk(text: string): number {
	CJK_PATTERN.lastIndex = 0;
	const matches = text.match(CJK_PATTERN);
	CJK_PATTERN.lastIndex = 0;
	return matches ? matches.length : 0;
}

/**
 * Reduce a generated markdown page to its prose: fenced code blocks, inline
 * code spans and HTML comments are removed. What remains is the generated
 * prose the language bar applies to; the removed spans are exactly where
 * verbatim quoted identifiers and literal strings live (the Q3 exemption).
 */
/**
 * Drop fenced code blocks line by line. CommonMark allows at most 3 spaces
 * of indent (a leading tab counts as one indent step); deeper indent is an
 * indented code block / list content, not a fence, so it must not open or
 * close one. A closing fence must use the opening fence's character.
 */
function stripFencedBlocks(markdown: string): string {
	const kept: string[] = [];
	let fenceChar = "";
	let fenceLen = 0;
	for (const line of markdown.split("\n")) {
		if (fenceChar) {
			const close = line.match(/^(?: {0,3}|\t)(`{3,}|~{3,})[ \t]*\r?$/);
			if (close?.[1]?.[0] === fenceChar && (close[1]?.length ?? 0) >= fenceLen) fenceChar = "";
			continue;
		}
		const open = line.match(/^(?: {0,3}|\t)(`{3,}|~{3,})(.*)$/);
		const run = open?.[1] ?? "";
		const info = open?.[2] ?? "";
		// A backtick fence's info string may not contain backticks (nor a
		// tilde fence's tildes); such a line is prose, not a fence.
		if (run && !(run.startsWith("`") && info.includes("`")) && !(run.startsWith("~") && info.includes("~"))) {
			fenceChar = run[0] ?? "";
			fenceLen = run.length;
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n");
}

/**
 * Drop inline code spans: a run of N backticks closes only on a run of
 * exactly N (CommonMark). A longer run does not close the span — its extra
 * backticks stay inside the would-be span — so an unmatched opener is prose.
 */
function stripInlineCode(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		if (text[i] !== "`") {
			out += text[i];
			i += 1;
			continue;
		}
		let j = i;
		while (j < text.length && text[j] === "`") j += 1;
		const runLen = j - i;
		let k = j;
		let closeEnd = -1;
		while (k < text.length) {
			if (text[k] === "`") {
				let m = k;
				while (m < text.length && text[m] === "`") m += 1;
				if (m - k === runLen) {
					closeEnd = m;
					break;
				}
				k = m;
			} else k += 1;
		}
		if (closeEnd === -1) {
			out += text.slice(i, j);
			i = j;
		} else {
			out += " ";
			i = closeEnd;
		}
	}
	return out;
}

export function proseOf(markdown: string): string {
	let text = stripInlineCode(stripFencedBlocks(markdown));
	text = text
		.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
		.replace(/^[ \t]{0,3}\[[^\]\n]+\]:[^\n]*$/gm, " ")
		.replace(
			/(\]\()\s*(?:<[^>\n]*>|[^\s)]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*\)/g,
			"$1)",
		)
		.replace(/<\/?[A-Za-z][^>\n]*>/g, " ")
		// CommonMark autolinks are <scheme:...> or <email>; a bare <…> span
		// (e.g. a CJK comparison in prose) is prose, not an autolink.
		.replace(/<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^>\s]*|[^>\s]+@[^>\s]+\.[^>\s]+)>/g, " ");
	return text;
}

export interface PageScan {
	/** Path relative to the scanned store root, POSIX separators. */
	path: string;
	/** First path segment under the root (the project), or "" for root pages. */
	project: string;
	/** CJK characters in the page as stored. */
	cjkRaw: number;
	/** CJK characters inside quoted spans (exempt under the Q3 ruling). */
	cjkQuoted: number;
	/** CJK characters in generated prose. The gate bar is zero. */
	cjkProse: number;
}

export function scanPage(markdown: string, path: string): PageScan {
	const cjkRaw = countCjk(markdown);
	const cjkProse = countCjk(proseOf(markdown));
	const segments = path.split("/");
	return {
		path,
		project: segments.length > 1 ? (segments[0] ?? "") : "",
		cjkRaw,
		cjkQuoted: cjkRaw - cjkProse,
		cjkProse,
	};
}

function walkMarkdown(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		// Never follow symlinks: a planted link loop must not recurse
		// forever, and a link must not pull files outside the store in.
		if (entry.isSymbolicLink()) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkMarkdown(full, out);
		else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
	}
}

/** Scan every markdown page under a wiki store root, sorted by path. */
export function scanStore(root: string): PageScan[] {
	const files: string[] = [];
	walkMarkdown(root, files);
	return files
		.map((full) => {
			const rel = relative(root, full).split(sep).join("/");
			return scanPage(readFileSync(full, "utf8"), rel);
		})
		.sort((a, b) => a.path.localeCompare(b.path));
}

export interface GateResult {
	pass: boolean;
	pages: number;
	failing: PageScan[];
	byProject: Map<string, { pages: number; cjkProse: number }>;
}

export function evaluateGate(scans: PageScan[]): GateResult {
	const failing = scans.filter((s) => s.cjkProse > 0);
	const byProject = new Map<string, { pages: number; cjkProse: number }>();
	for (const s of scans) {
		const agg = byProject.get(s.project) ?? { pages: 0, cjkProse: 0 };
		agg.pages += 1;
		agg.cjkProse += s.cjkProse;
		byProject.set(s.project, agg);
	}
	return { pass: failing.length === 0, pages: scans.length, failing, byProject };
}

/** Resolve `relPath` under `base`, or null if it is absolute, empty, or escapes. */
function resolveUnder(base: string, relPath: string): string | null {
	if (!relPath || isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath)) return null;
	const segments = relPath.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
	if (segments.length === 0 || segments.includes("..")) return null;
	const resolved = resolve(base, ...segments);
	const rel = relative(resolve(base), resolved);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return resolved;
}

function isUnder(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Move without overwriting: hardlink (fails if dest exists), copy across devices. */
function moveNoOverwrite(from: string, to: string): void {
	try {
		linkSync(from, to);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EXDEV") throw err;
		copyFileSync(from, to, constants.COPYFILE_EXCL);
	}
	unlinkSync(from);
}

/**
 * Withhold failing pages: move each, relative path preserved, from the
 * store into `quarantineDir`. Returns the moved relative paths. A page
 * whose path escapes the root/quarantine dir, that is a symlink, whose
 * destination already exists, or whose move otherwise fails is reported
 * via `onError` and skipped; remaining pages are still attempted.
 */
export function quarantinePages(
	root: string,
	failing: PageScan[],
	quarantineDir: string,
	onError?: (path: string, error: Error) => void,
): string[] {
	const moved: string[] = [];
	const rootAbs = resolve(root);
	const quarantineAbs = resolve(quarantineDir);
	// Create the quarantine root before any realpath check so those checks
	// never race a not-yet-created (or just-created) destination tree.
	if (failing.length > 0) {
		try {
			mkdirSync(quarantineAbs, { recursive: true });
		} catch (err) {
			for (const page of failing)
				onError?.(page.path, err instanceof Error ? err : new Error(String(err)));
			return moved;
		}
	}
	for (const page of failing) {
		try {
			const from = resolveUnder(rootAbs, page.path);
			const to = resolveUnder(quarantineAbs, page.path);
			if (!from || !to) throw new Error(`unsafe page path: ${page.path}`);
			const stat = lstatSync(from);
			if (stat.isSymbolicLink() || !stat.isFile())
				throw new Error(`refusing to quarantine non-regular file: ${page.path}`);
			if (!isUnder(realpathSync(from), realpathSync(rootAbs)))
				throw new Error(`page path escapes store root: ${page.path}`);
			mkdirSync(dirname(to), { recursive: true });
			if (!isUnder(realpathSync(dirname(to)), realpathSync(quarantineAbs)))
				throw new Error(`quarantine path escapes quarantine dir: ${page.path}`);
			// Re-validate immediately before the move: narrows the window in
			// which a planted symlink component could redirect the move.
			const statAgain = lstatSync(from);
			if (statAgain.isSymbolicLink() || !statAgain.isFile())
				throw new Error(`refusing to quarantine non-regular file: ${page.path}`);
			if (!isUnder(realpathSync(from), realpathSync(rootAbs)))
				throw new Error(`page path escapes store root: ${page.path}`);
			if (!isUnder(realpathSync(dirname(to)), realpathSync(quarantineAbs)))
				throw new Error(`quarantine path escapes quarantine dir: ${page.path}`);
			moveNoOverwrite(from, to);
			moved.push(page.path);
		} catch (err) {
			onError?.(page.path, err instanceof Error ? err : new Error(String(err)));
		}
	}
	return moved;
}

export function parseArgs(argv: string[]): {
	root: string;
	quarantineDir: string | null;
	json: boolean;
} {
	const usage = "usage: language-gate <store-dir> [--quarantine <dir>|--quarantine=<dir>] [--json]";
	const positional: string[] = [];
	let quarantineDir: string | null = null;
	let json = false;
	let endOfOptions = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (endOfOptions) positional.push(arg);
		else if (arg === "--") endOfOptions = true;
		else if (arg === "--quarantine") {
			const next = argv[i + 1];
			if (!next || next.startsWith("--")) throw new Error(`--quarantine requires a directory (${usage})`);
			quarantineDir = next;
			i += 1;
		} else if (arg.startsWith("--quarantine=")) {
			// Equals form also accepts values starting with "--" (e.g. a
			// relative dir named --foo), which the space form cannot.
			const value = arg.slice("--quarantine=".length);
			if (!value) throw new Error(`--quarantine requires a directory (${usage})`);
			quarantineDir = value;
		} else if (arg === "--json") json = true;
		else if (arg.startsWith("--")) throw new Error(`unknown option ${arg} (${usage})`);
		else positional.push(arg);
	}
	const root = positional[0];
	if (!root || positional.length > 1) throw new Error(usage);
	return { root, quarantineDir, json };
}

if (import.meta.main) {
	let json = false;
	try {
		const parsed = parseArgs(process.argv.slice(2));
		json = parsed.json;
		const { root, quarantineDir } = parsed;
		const result = evaluateGate(scanStore(root));
		let withheld: string[] = [];
		const quarantineFailed: { path: string; error: string }[] = [];
		if (quarantineDir && !result.pass)
			withheld = quarantinePages(root, result.failing, quarantineDir, (path, error) =>
				quarantineFailed.push({ path, error: error.message }),
			);
		if (json) {
			console.log(
				JSON.stringify(
					{
						pass: result.pass && quarantineFailed.length === 0,
						pages: result.pages,
						failing: result.failing,
						byProject: Object.fromEntries(result.byProject),
						withheld,
						quarantineFailed,
					},
					null,
					2,
				),
			);
		} else {
			for (const [project, agg] of [...result.byProject.entries()].sort()) {
				console.log(`${project || "(root)"}: ${agg.pages} pages, ${agg.cjkProse} CJK in prose`);
			}
			for (const page of result.failing) {
				console.log(
					`FAIL ${page.path}: ${page.cjkProse} CJK in prose (${page.cjkQuoted} quoted-exempt)`,
				);
			}
			if (withheld.length > 0) console.log(`withheld ${withheld.length} page(s) to quarantine`);
			for (const f of quarantineFailed) console.log(`QUARANTINE FAILED ${f.path}: ${f.error}`);
			console.log(
				result.pass && quarantineFailed.length === 0
					? "GATE PASS: zero CJK in generated prose"
					: "GATE FAIL: CJK present in generated prose",
			);
		}
		process.exit(result.pass && quarantineFailed.length === 0 ? 0 : 1);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (json) console.log(JSON.stringify({ pass: false, error: message }, null, 2));
		else console.error(`language-gate: ${message}`);
		process.exit(1);
	}
}
