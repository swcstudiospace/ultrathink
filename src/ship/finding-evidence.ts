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
		for (const b of encoder.encode(ch)) bytes.push(b);
		i++;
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

/**
 * Substantive form of changed lines: comments stripped (string-aware, so
 * `//`/`#` inside literals survive), then all whitespace removed. A
 * whitespace- or comment-only rewrite has the same substantive form on
 * both sides and produces no evidence range.
 */
function substantive(text: string): string {
	let out = "";
	let quote: string | undefined;
	let i = 0;
	const atLineStart = () => /^\s*$/.test(out.slice(out.lastIndexOf("\n") + 1));
	while (i < text.length) {
		const ch = text[i] as string;
		const next = text[i + 1] ?? "";
		if (quote) {
			out += ch;
			if (ch === "\\") {
				out += next;
				i += 2;
				continue;
			}
			if (ch === quote) quote = undefined;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
				if (text[i] === "\n") out += "\n";
				i++;
			}
			i += 2;
			continue;
		}
		// `#`/`--` comments only where a comment can start: line start or
		// after whitespace (never a `#include`, decrement, or in-string text).
		if (
			(ch === "#" || (ch === "-" && next === "-")) &&
			(i === 0 || /\s/.test(text[i - 1] as string) || atLineStart())
		) {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		out += ch;
		i++;
	}
	return out.replace(/\s+/g, "");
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
 * comment-only) emits none either. A partially-seen hunk body (truncated
 * stdout) is discarded; a header-only hunk (no body at all) keeps its
 * range, matching -U0 fixtures that carry no body lines.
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
		if (p.sawBody) {
			if (p.removed.length !== p.count || p.added.length !== p.newCount) return;
			if (substantive(p.removed.join("\n")) === substantive(p.added.join("\n"))) return;
		}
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
