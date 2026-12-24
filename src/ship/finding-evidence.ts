// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed, for the findings
 * ledger. A finding is raised against one head, at a line of that head; the
 * diff from that head to a later one, with zero context, lists exactly the
 * raised-head lines that were removed or rewritten. A review that merely
 * stops mentioning a finding is not evidence the code was fixed.
 */

/** Per path, the inclusive raised-head line ranges a diff changed. */
export type ChangedRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

const OLD_FILE = /^--- (?:a\/)?(.+?)\t?$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/**
 * Parses `git diff -U0 --no-renames` output into the raised-head lines each
 * file's hunks removed or rewrote. A pure insertion (`-N,0`) removes no line,
 * so it contributes nothing: the lines around it are unchanged, and a guard
 * added above a flagged line is not evidence that the flagged line changed. A
 * `--- ` line counts as a file header only before the file's first hunk: a
 * removed line whose text starts with `-- ` renders the same way and is body.
 * Paths git would quote (quotes, backslashes, control bytes) are not decoded;
 * they never match a finding's path, so they fail closed.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const ranges = new Map<string, Array<readonly [number, number]>>();
	let path: string | undefined;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			path = undefined;
			inHunk = false;
			continue;
		}
		const hunk = path === undefined ? null : HUNK.exec(line);
		if (hunk && path !== undefined) {
			inHunk = true;
			const start = Number(hunk[1]);
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			// A pure insertion removes no raised-head line: it contributes nothing.
			if (count > 0) {
				const range: readonly [number, number] = [start, start + count - 1];
				const existing = ranges.get(path);
				if (existing) existing.push(range);
				else ranges.set(path, [range]);
			}
			continue;
		}
		if (!inHunk && line.startsWith("--- ")) {
			path = line === "--- /dev/null" ? undefined : OLD_FILE.exec(line)?.[1];
		}
	}
	return ranges;
}

/**
 * True when the finding's line was changed. A finding without a line has no
 * location to check: a change elsewhere in its file is not evidence the
 * flagged construct changed. Absent ranges (no diff available) never count:
 * missing evidence fails closed.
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

const NEW_FILE = /^\+\+\+ (?:b\/)?(.+?)\t?$/;

/**
 * Per path (new side), the trimmed text of every line a `git diff -U0
 * --no-renames` output added. Used to check a reviewer's claim that a note was
 * fixed: the line it quotes must be one the diff since that note really added.
 */
export function addedLinesFromDiff(diff: string): ReadonlyMap<string, ReadonlySet<string>> {
	const added = new Map<string, Set<string>>();
	let path: string | undefined;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			path = undefined;
			inHunk = false;
			continue;
		}
		if (line.startsWith("@@ ")) {
			inHunk = true;
			continue;
		}
		if (!inHunk) {
			if (line.startsWith("+++ ")) {
				path = line === "+++ /dev/null" ? undefined : NEW_FILE.exec(line)?.[1];
			}
			continue;
		}
		if (path === undefined || !line.startsWith("+")) continue;
		const lines = added.get(path);
		if (lines) lines.add(line.slice(1).trim());
		else added.set(path, new Set([line.slice(1).trim()]));
	}
	return added;
}

/** A quoted line this short (ignoring spaces) is a brace or a keyword, not evidence. */
const MIN_EVIDENCE_CHARS = 12;
const COMMENT_ONLY = /^(?:\/\/|\/\*|\*|#|<!--|--\s|;)/;

/**
 * True when `quoted` is, exactly, a line of code the diff added in `path`.
 * Short and comment-only lines never count: neither shows that code changed.
 */
export function addedCodeLine(
	added: ReadonlyMap<string, ReadonlySet<string>> | undefined,
	path: string,
	quoted: string,
): boolean {
	const line = quoted.trim();
	if (line.replace(/\s+/g, "").length < MIN_EVIDENCE_CHARS || COMMENT_ONLY.test(line)) return false;
	return added?.get(path)?.has(line) === true;
}
