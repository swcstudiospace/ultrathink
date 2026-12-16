// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed. A finding is
 * raised against one head, at a line of that head; the diff from that head
 * to a later one, with zero context, lists exactly the raised-head lines
 * that were removed or rewritten. A review that merely stops mentioning a
 * finding is not evidence the code was fixed. Pure insertions change no
 * raised-head line, and whitespace/comment-only rewrites change no code
 * token: neither counts as evidence for a located finding.
 */

/** Per path, the inclusive raised-head line ranges a diff substantively changed. */
export type ChangedRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Decodes a git C-quoted path token (`"a/weird\"name"`); bytes are UTF-8, octal escapes allowed. */
function decodeQuoted(raw: string): string | undefined {
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	let i = 1;
	while (i < raw.length) {
		const ch = raw[i] as string;
		if (ch === '"') {
			return new TextDecoder().decode(new Uint8Array(bytes));
		}
		if (ch === "\\") {
			const next = raw[i + 1];
			if (next === undefined) return undefined;
			const simple: Record<string, number> = {
				a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34,
			};
			if (next in simple) {
				bytes.push(simple[next] as number);
				i += 2;
				continue;
			}
			if (/[0-7]/.test(next)) {
				let octal = "";
				let j = i + 1;
				while (j < raw.length && octal.length < 3 && /[0-7]/.test(raw[j] as string)) {
					octal += raw[j];
					j++;
				}
				bytes.push(Number.parseInt(octal, 8) & 0xff);
				i = j;
				continue;
			}
			return undefined;
		}
		const s = String.fromCodePoint(raw.codePointAt(i) as number);
		for (const b of encoder.encode(s)) bytes.push(b);
		i += s.length;
	}
	return undefined; // unterminated quote: malformed header, fail closed
}

/** Parses a `--- ` header to the old-side repo path; `/dev/null` (added file) yields undefined. */
function oldPathFromHeader(line: string): string | undefined {
	const raw = line.slice(4).replace(/\r$/, "");
	if (raw === "/dev/null") return undefined;
	// Unquoted: a tab separates the path from a trailing timestamp; spaces stay.
	const decoded = raw.startsWith('"') ? decodeQuoted(raw.split("\t")[0] as string) : raw.split("\t")[0];
	if (decoded === undefined || decoded === "/dev/null") return undefined;
	return decoded.startsWith("a/") ? decoded.slice(2) : decoded;
}

/** Extensions whose `--` / `;` token starts a comment (SQL/Lua/Haskell; Lisp/INI/Fortran). */
const DASH_COMMENT_EXTS = new Set(["sql", "lua", "hs", "lhs", "elm", "purs"]);
const SEMICOLON_COMMENT_EXTS = new Set([
	"lisp", "clj", "cljs", "cljc", "el", "scm", "ss", "rkt",
	"ini", "cfg", "conf", "properties", "f", "for", "f90", "f95",
]);
/** Words after which a quote or regex may open (a preceding operand would make it division/an apostrophe). */
const OPENING_KEYWORDS = new Set([
	"return", "throw", "case", "typeof", "delete", "void", "in", "of",
	"instanceof", "new", "yield", "await", "else", "do",
]);

/**
 * Substantive form of changed lines: comments stripped, whitespace outside
 * string/regex literals removed, whitespace inside literals preserved
 * verbatim (it can be the fix). String-aware (comment markers inside
 * literals survive) and regex-aware (`/` opens a regex only where an
 * operand may begin, so `/\/\//` and quotes inside a regex never desync
 * the scan). `#`, `//`, `/* */` and `<!-- -->` start a comment anywhere
 * outside a literal, attached or not (`eval(x)#old` is comment-only);
 * `--`/`;` do so in their comment languages (by extension) and at line
 * start or after whitespace elsewhere, which also keeps a JS decrement
 * `x--` substantive. A quote opens a literal only where one may begin,
 * so an apostrophe in a word (`don't`) stays code and cannot swallow the
 * rest of the line. A whitespace- or comment-only rewrite has the same
 * substantive form on both sides and produces no evidence range.
 */
function substantive(text: string, path?: string): string {
	const ext = /\.([^./]+)$/.exec(path ?? "")?.[1]?.toLowerCase();
	const dashComment = ext !== undefined && DASH_COMMENT_EXTS.has(ext);
	const semicolonComment = ext !== undefined && SEMICOLON_COMMENT_EXTS.has(ext);
	let out = "";
	let quote: string | undefined;
	let prevChar = "";
	let i = 0;
	const lastWord = () => /[A-Za-z_$][A-Za-z0-9_$]*$/.exec(out)?.[0] ?? "";
	const opensLiteral = () =>
		OPENING_KEYWORDS.has(lastWord()) ||
		prevChar === "" ||
		"(,=:[!&|?;{}+-*/%<>~^\"'`".includes(prevChar);
	const opensRegex = () =>
		OPENING_KEYWORDS.has(lastWord()) ||
		prevChar === "" ||
		"(,=:[!&|?;{}+-*/%<>~^".includes(prevChar);
	const blankLinePrefix = () =>
		/^\s*$/.test(text.slice(text.lastIndexOf("\n", i - 1) + 1, i));
	const skipLineComment = (): void => {
		while (i < text.length && text[i] !== "\n") i++;
	};
	while (i < text.length) {
		const ch = text[i] as string;
		const next = text[i + 1] ?? "";
		if (quote) {
			if (text.startsWith(quote, i)) {
				out += quote;
				prevChar = quote[quote.length - 1] as string;
				i += quote.length;
				quote = undefined;
				continue;
			}
			out += ch;
			if (ch === "\\") {
				out += next;
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			// Backtick literals (templates, command substitution, quoted
			// identifiers) open anywhere; `'`/`"` only where a literal may
			// begin, so apostrophes and digit separators stay code.
			if (ch === "`" || opensLiteral()) {
				const triple =
					ch !== "`" && text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
				quote = triple;
				out += triple;
				i += triple.length;
				continue;
			}
		}
		if (ch === "/" && next === "/") {
			skipLineComment();
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 2;
			continue;
		}
		if (text.startsWith("<!--", i)) {
			const end = text.indexOf("-->", i + 4);
			i = end < 0 ? text.length : end + 3;
			continue;
		}
		if (ch === "/" && opensRegex()) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < text.length) {
				const c = text[j] as string;
				if (c === "\\") {
					j += 2;
					continue;
				}
				if (c === "\n") break;
				if (c === "[") inClass = true;
				else if (c === "]") inClass = false;
				else if (c === "/" && !inClass) {
					closed = true;
					j++;
					break;
				}
				j++;
			}
			if (closed) {
				while (j < text.length && /[a-z]/i.test(text[j] as string)) j++;
				out += text.slice(i, j);
				prevChar = "/";
				i = j;
				continue;
			}
			// Unterminated `/`: not a regex after all; emit it as code.
		}
		if (ch === "#") {
			skipLineComment();
			continue;
		}
		if (
			ch === "-" &&
			next === "-" &&
			(dashComment || blankLinePrefix() || (i > 0 && /\s/.test(text[i - 1] as string)))
		) {
			skipLineComment();
			continue;
		}
		if (ch === ";" && (semicolonComment || blankLinePrefix())) {
			skipLineComment();
			continue;
		}
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		out += ch;
		prevChar = ch;
		i++;
	}
	return out;
}

interface PendingHunk {
	path: string | undefined;
	start: number;
	count: number;
	newCount: number;
	removed: string[];
	added: string[];
	sawBody: boolean;
}

/**
 * Parses `git diff -U0 --no-renames` output, fail-closed. Only a section
 * opened by `diff --git` may attribute ranges; a `--- ` header mid-hunk or
 * a second header marks the section invalid and its hunks are dropped, so
 * ranges never bleed across files (combined/truncated output included).
 * Pure insertions (`-N,0`) emit no range: they change no raised-head line.
 * A hunk whose removed/added substantive forms match (whitespace- or
 * comment-only) emits none either. A hunk with no verified body at all
 * (header-only, truncated stdout) is discarded too: a real -U0 hunk with
 * a nonzero count always carries its body lines, so a header alone is
 * never evidence.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const ranges = new Map<string, Array<readonly [number, number]>>();
	let path: string | undefined;
	let validSection = false;
	let seenHeader = false;
	let pending: PendingHunk | undefined;

	const finalize = (): void => {
		if (!pending) return;
		const p = pending;
		pending = undefined;
		if (p.path === undefined || p.count === 0 || p.start < 1) return;
		if (!p.sawBody) return;
		if (p.removed.length !== p.count || p.added.length !== p.newCount) return;
		if (
			substantive(p.removed.join("\n"), p.path) ===
			substantive(p.added.join("\n"), p.path)
		)
			return;
		const range: readonly [number, number] = [p.start, p.start + p.count - 1];
		const existing = ranges.get(p.path);
		if (existing) existing.push(range);
		else ranges.set(p.path, [range]);
	};

	for (const line of diff.split("\n")) {
		if (
			line.startsWith("diff --git ") ||
			line.startsWith("diff --cc ") ||
			line.startsWith("diff --combined ")
		) {
			finalize();
			path = undefined;
			seenHeader = false;
			validSection = line.startsWith("diff --git ");
			continue;
		}
		if (pending) {
			const remainingOld = pending.count - pending.removed.length;
			const remainingNew = pending.newCount - pending.added.length;
			if (line.startsWith("\\")) continue;
			if (line.startsWith("-") && remainingOld > 0) {
				pending.removed.push(line.slice(1));
				pending.sawBody = true;
				if (pending.removed.length === pending.count && pending.added.length === pending.newCount)
					finalize();
				continue;
			}
			if (line.startsWith("+") && remainingNew > 0) {
				pending.added.push(line.slice(1));
				pending.sawBody = true;
				if (pending.removed.length === pending.count && pending.added.length === pending.newCount)
					finalize();
				continue;
			}
			if (line.startsWith(" ") && remainingOld > 0 && remainingNew > 0) {
				pending.removed.push(line.slice(1));
				pending.added.push(line.slice(1));
				pending.sawBody = true;
				if (pending.removed.length === pending.count && pending.added.length === pending.newCount)
					finalize();
				continue;
			}
			// Non-body line while a hunk is open: truncated/malformed; the
			// finalize below discards a partial body, then we reprocess.
			const midHunk = pending.sawBody;
			finalize();
			if (midHunk && line.startsWith("--- ")) {
				path = undefined;
				validSection = false;
				seenHeader = false;
				continue;
			}
		}
		if (line.startsWith("--- ")) {
			if (!validSection || seenHeader) {
				path = undefined;
				validSection = false;
				continue;
			}
			seenHeader = true;
			path = oldPathFromHeader(line);
			continue;
		}
		const hunk = HUNK.exec(line);
		if (hunk && seenHeader) {
			finalize();
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			pending = {
				path,
				start: Number(hunk[1]),
				count,
				newCount: hunk[4] === undefined ? 1 : Number(hunk[4]),
				removed: [],
				added: [],
				sawBody: false,
			};
			if (count === 0 && pending.newCount === 0) finalize();
		}
	}
	finalize();
	return ranges;
}

/**
 * True when the finding's line was substantively changed. A finding without
 * a line has no location to check. Absent ranges never count: missing
 * evidence fails closed.
 */
export function locationChanged(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): boolean {
	const fileRanges = ranges?.get(path);
	if (!fileRanges || line === undefined) return false;
	return fileRanges.some(([start, end]) => line >= start && line <= end);
}
