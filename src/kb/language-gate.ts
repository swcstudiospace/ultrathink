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
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * CJK ranges the gate counts: Han incl. Extensions A–H (U+20000–U+2EE5F,
 * U+30000–U+323AF) and compatibility ideographs, Hiragana, Katakana
 * (incl. halfwidth U+FF66–U+FF9F), Hangul syllables and Jamo. The bar is
 * zero, so the ranges err wide rather than narrow.
 */
export const CJK_PATTERN =
	/[\u3000-\u303F\u3100-\u312F\u3190-\u319F\u3130-\u318F\u31A0-\u31EF\u3200-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFE30-\uFE6F\uFF61-\uFF9F\uAC00-\uD7AF\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF\u2E80-\u2FDF\u2FF0-\u2FFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2EE5F}\u{2F800}-\u{2FA1F}\u{30000}-\u{323AF}]/gu;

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
		if (
			run &&
			!(run.startsWith("`") && info.includes("`")) &&
			!(run.startsWith("~") && info.includes("~"))
		) {
			fenceChar = run[0] ?? "";
			fenceLen = run.length;
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n");
}

/** A valid link reference definition only: destination plus optional title,
 * nothing else on the line. Anything looser is rendered prose. */
const REF_DEF =
	/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?(?:<[^>\n]*>|[^\s]+)(?:(?:[ \t]+|\r?\n[ \t]*)(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*\r?$/gm;

function decodeNumericRefs(text: string): string {
	return text.replace(
		/&#(?:x([0-9a-fA-F]+)|(\d+));?/g,
		(whole, hex: string | undefined, dec: string | undefined) => {
			const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
			return cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
				? String.fromCodePoint(cp)
				: whole;
		},
	);
}

/** Quote-aware scan for a tag starting at `rest[0]` === '<': a `>` or newline
 * inside a quoted attribute value does not end the tag. A blank line (or an
 * unterminated tag) rejects it, so tag stripping cannot span paragraphs. */
function scanTag(rest: string): string | null {
	if (!/^<\/?[A-Za-z]/.test(rest)) return null;
	let quote = "";
	for (let j = 1; j < rest.length; j += 1) {
		const c = rest[j] ?? "";
		if (c === "\n" && /^\n[ \t]*\r?\n/.test(rest.slice(j))) return null;
		if (quote) {
			if (c === quote) quote = "";
			continue;
		}
		if (c === '"' || c === "'") quote = c;
		else if (c === ">") return rest.slice(0, j + 1);
	}
	return null;
}

/**
 * Single left-to-right pass: whichever construct starts first wins. So a
 * backtick inside a comment/tag/link destination cannot pair with one in
 * prose, an escaped \` is never a delimiter, and a code span opener closes
 * only on an exact-length run within the same paragraph (no blank line).
 * Link destinations/titles, tags (except img alt, which is prose),
 * autolinks and comments are dropped; image/link text stays.
 */
function stripInlineAndMarkup(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const ch = text[i] ?? "";
		if (ch === "\\" && i + 1 < text.length) {
			out += text.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (ch === "`") {
			let j = i;
			while (j < text.length && text[j] === "`") j += 1;
			const runLen = j - i;
			const blankIndex = text.slice(j).match(/\n[ \t]*\r?\n/)?.index;
			const limit = blankIndex === undefined ? text.length : j + blankIndex;
			let k = j;
			let closeEnd = -1;
			while (k < limit) {
				// Backslash is literal inside a code span: it never escapes
				// the closing backtick run.
				if (text[k] === "`") {
					let m = k;
					while (m < text.length && text[m] === "`") m += 1;
					if (m - k === runLen && m <= limit) {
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
			continue;
		}
		if (ch === "<") {
			const rest = text.slice(i);
			if (rest.startsWith("<!--")) {
				const end = text.indexOf("-->", i + 4);
				out += " ";
				i = end === -1 ? text.length : end + 3;
				continue;
			}
			const tagText = scanTag(rest);
			if (tagText && /^<img(?=[\s/>])/i.test(tagText)) {
				const alt = tagText.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
				out += ` ${alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? ""} `;
				i += tagText.length;
				continue;
			}
			// CommonMark autolinks are <scheme:...> or <email>; a bare <…> span
			// (e.g. a CJK comparison in prose) is prose, not an autolink.
			const auto = rest.match(
				/^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^>\s]*|[^>\s]+@[^>\s]+\.[^>\s]+)>/,
			);
			const skip = auto?.[0] ?? tagText ?? undefined;
			if (skip) {
				out += " ";
				i += skip.length;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "]" && text[i + 1] === "(") {
			const dest = text
				.slice(i)
				.match(
					/^(\]\()[ \t]*(?:\r?\n[ \t]*)?(?:<[^>\n]*>|[^\s)]+)(?:(?:[ \t]+|\r?\n[ \t]*)(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*\)/,
				);
			if (dest?.[0]) {
				out += "]()";
				i += dest[0].length;
				continue;
			}
		}
		out += ch;
		i += 1;
	}
	return out;
}

export function proseOf(markdown: string): string {
	const text = stripFencedBlocks(markdown).replace(REF_DEF, " ");
	return decodeNumericRefs(stripInlineAndMarkup(text));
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
		// proseOf decodes numeric refs, so compare against the decoded raw
		// count; otherwise a refs-only page yields a negative exempt count.
		cjkQuoted: Math.max(0, countCjk(decodeNumericRefs(markdown)) - cjkProse),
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
		else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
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

/** Move without overwriting: hardlink (fails if dest exists), copy across
 * devices. If the source unlink fails after the destination was created,
 * the destination is removed again before the error propagates: the page
 * must never sit at both paths, and a retry must not die on EEXIST. */
export function moveNoOverwrite(from: string, to: string): void {
	try {
		linkSync(from, to);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EXDEV") throw err;
		copyFileSync(from, to, constants.COPYFILE_EXCL);
	}
	try {
		unlinkSync(from);
	} catch (err) {
		try {
			unlinkSync(to);
		} catch {
			// Destination rollback failed too; the original error governs.
		}
		throw err;
	}
}

const O_NOFOLLOW = (constants as unknown as Record<string, number>).O_NOFOLLOW ?? 0;
const O_DIRECTORY = (constants as unknown as Record<string, number>).O_DIRECTORY ?? 0;
/** Per-component O_NOFOLLOW dirfd traversal (via /proc/self/fd) closes the
 * check-to-move TOCTOU window on Linux; elsewhere fall back to path checks. */
const SECURE_MOVE = O_NOFOLLOW !== 0 && existsSync("/proc/self/fd");

function canonicalPath(abs: string): string {
	let cur = abs;
	const rest: string[] = [];
	for (;;) {
		try {
			const real = realpathSync(cur);
			return rest.length > 0 ? join(real, ...rest.reverse()) : real;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			rest.push(basename(cur));
			cur = parent;
		}
	}
}

function nearestExistingAncestor(abs: string): string {
	let cur = abs;
	for (;;) {
		try {
			lstatSync(cur);
			return cur;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return cur;
			cur = parent;
		}
	}
}

/** Create the quarantine root component by component (single-level mkdirs),
 * refusing a symlinked nearest existing ancestor, so a planted symlink can
 * never redirect creation outside the quarantine tree. Returns its canonical path. */
function ensureQuarantineRoot(quarantineAbs: string): string {
	const anc = nearestExistingAncestor(quarantineAbs);
	const ancStat = lstatSync(anc);
	if (ancStat.isSymbolicLink())
		throw new Error(`quarantine path traverses a symlink: ${quarantineAbs}`);
	if (!ancStat.isDirectory())
		throw new Error(`quarantine path is not a directory: ${quarantineAbs}`);
	const ancReal = realpathSync(anc);
	const remaining = relative(anc, quarantineAbs).split(sep).filter(Boolean);
	let cur = ancReal;
	for (const seg of remaining) {
		cur = join(cur, seg);
		let st: ReturnType<typeof lstatSync> | null = null;
		try {
			st = lstatSync(cur);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory())
				throw new Error(`quarantine path traverses a symlink: ${quarantineAbs}`);
		} else mkdirSync(cur);
	}
	return remaining.length > 0 ? join(ancReal, ...remaining) : ancReal;
}

function errnoCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException).code;
}

function openDirChain(baseAbs: string, segments: string[], create: boolean): number {
	let fd = openSync(baseAbs, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
	try {
		for (const seg of segments) {
			const path = `/proc/self/fd/${fd}/${seg}`;
			let next: number | null = null;
			try {
				next = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
			} catch (err) {
				if (create && errnoCode(err) === "ENOENT") {
					mkdirSync(path);
					next = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
				} else if (errnoCode(err) === "ELOOP") {
					throw new Error(`symlink component in path: ${seg}`);
				} else throw err;
			}
			closeSync(fd);
			fd = next;
		}
		return fd;
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

/** Move via dirfds held open with O_NOFOLLOW: a symlink swapped into any
 * component after validation is not followed, and the destination is
 * created O_EXCL relative to its parent dirfd. */
function moveSecure(
	rootBase: string,
	fromSegs: string[],
	quarantineBase: string,
	toSegs: string[],
	pagePath: string,
): void {
	const fromBase = fromSegs[fromSegs.length - 1] ?? "";
	const toBase = toSegs[toSegs.length - 1] ?? "";
	let srcDirFd = -1;
	let dstDirFd = -1;
	let srcFd = -1;
	let dstFd = -1;
	let dstCreated = false;
	try {
		srcDirFd = openDirChain(rootBase, fromSegs.slice(0, -1), false);
		try {
			srcFd = openSync(`/proc/self/fd/${srcDirFd}/${fromBase}`, constants.O_RDONLY | O_NOFOLLOW);
		} catch (err) {
			if (errnoCode(err) === "ELOOP")
				throw new Error(`refusing to quarantine non-regular file: ${pagePath}`);
			throw err;
		}
		const stat = fstatSync(srcFd);
		if (!stat.isFile()) throw new Error(`refusing to quarantine non-regular file: ${pagePath}`);
		dstDirFd = openDirChain(quarantineBase, toSegs.slice(0, -1), true);
		dstFd = openSync(
			`/proc/self/fd/${dstDirFd}/${toBase}`,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
			stat.mode & 0o7777,
		);
		dstCreated = true;
		const buf = Buffer.alloc(65536);
		for (;;) {
			const n = readSync(srcFd, buf, 0, buf.length, null);
			if (n === 0) break;
			let off = 0;
			while (off < n) {
				const w = writeSync(dstFd, buf, off, n - off, null);
				if (w <= 0) throw new Error(`short write quarantining: ${pagePath}`);
				off += w;
			}
		}
		closeSync(dstFd);
		dstFd = -1;
		closeSync(srcFd);
		srcFd = -1;
		unlinkSync(`/proc/self/fd/${srcDirFd}/${fromBase}`);
	} catch (err) {
		if (dstCreated && dstDirFd >= 0) {
			try {
				unlinkSync(`/proc/self/fd/${dstDirFd}/${toBase}`);
			} catch {
				// Best-effort cleanup of the partial destination.
			}
		}
		throw err;
	} finally {
		for (const fd of [dstFd, srcFd, dstDirFd, srcDirFd])
			if (fd >= 0) {
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
			}
	}
}

/** Single-level directory creation under `base`, refusing symlinked components. */
function ensureDirPath(base: string, target: string): void {
	const segs = relative(base, target).split(sep).filter(Boolean);
	let cur = base;
	for (const seg of segs) {
		cur = join(cur, seg);
		let st: ReturnType<typeof lstatSync> | null = null;
		try {
			st = lstatSync(cur);
		} catch (err) {
			if (errnoCode(err) !== "ENOENT") throw err;
		}
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory())
				throw new Error(`unsafe quarantine path: ${target}`);
		} else mkdirSync(cur);
	}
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
	if (failing.length === 0) return moved;
	const rootBase = canonicalPath(rootAbs);
	const quarantineCanon = canonicalPath(quarantineAbs);
	// Never serve withheld pages: a quarantine inside (or equal to) the
	// store root stays under the scanned/served tree. Reject before mkdir.
	if (isUnder(quarantineCanon, rootBase)) {
		const err = new Error(`quarantine dir is inside the store root: ${quarantineDir}`);
		for (const page of failing) onError?.(page.path, err);
		return moved;
	}
	let quarantineBase: string;
	try {
		quarantineBase = ensureQuarantineRoot(quarantineAbs);
	} catch (err) {
		for (const page of failing)
			onError?.(page.path, err instanceof Error ? err : new Error(String(err)));
		return moved;
	}
	for (const page of failing) {
		try {
			const from = resolveUnder(rootAbs, page.path);
			// Build the destination under the canonical quarantine base so
			// ensureDirPath/realpath checks in the fallback branch do not
			// see `..` segments from a symlinked path prefix (/var ->
			// /private/var) and reject a system symlink component.
			const to = resolveUnder(quarantineBase, page.path);
			if (!from || !to) throw new Error(`unsafe page path: ${page.path}`);
			if (SECURE_MOVE) {
				// Re-canonicalize in case a component was swapped since setup;
				// the dirfd/O_NOFOLLOW move below is what closes the race.
				if (isUnder(canonicalPath(quarantineAbs), rootBase))
					throw new Error(`quarantine dir is inside the store root: ${quarantineDir}`);
				const segs = page.path.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
				moveSecure(rootBase, segs, quarantineBase, segs, page.path);
			} else {
				const stat = lstatSync(from);
				if (stat.isSymbolicLink() || !stat.isFile())
					throw new Error(`refusing to quarantine non-regular file: ${page.path}`);
				if (!isUnder(realpathSync(from), realpathSync(rootAbs)))
					throw new Error(`page path escapes store root: ${page.path}`);
				ensureDirPath(quarantineBase, dirname(to));
				if (!isUnder(realpathSync(dirname(to)), quarantineBase))
					throw new Error(`quarantine path escapes quarantine dir: ${page.path}`);
				moveNoOverwrite(from, to);
			}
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
			if (!next || next.startsWith("--"))
				throw new Error(`--quarantine requires a directory (${usage})`);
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
	const rawArgv = process.argv.slice(2);
	// Detect --json before parsing so a parse failure after it still
	// reports the machine-readable JSON error a --json caller expects.
	const optEnd = rawArgv.indexOf("--");
	let json = rawArgv.slice(0, optEnd === -1 ? undefined : optEnd).includes("--json");
	try {
		const parsed = parseArgs(rawArgv);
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
