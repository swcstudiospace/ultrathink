// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed, for the findings
 * ledger. A finding is raised against one head, at a line of that head; the
 * diff from that head to a later one, with zero context, lists exactly the
 * raised-head lines that were removed or rewritten. A review that merely
 * stops mentioning a finding is not evidence the code was fixed.
 */

/**
 * Per path, the inclusive raised-head line ranges a diff removed or rewrote.
 * A path is present only when at least one raised-head line changed: the
 * `if (count > 0)` guard in `changedRangesFromDiff` records no range for a
 * pure insertion, so a file the diff only inserted into is absent.
 */
export type ChangedRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

const OLD_FILE = /^--- (?:a\/)?(.+?)\t?$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/**
 * Parses `git diff -U0 --no-renames` output into the raised-head lines each
 * file's hunks removed or rewrote. Ranges come from the old (`-`) side only;
 * the new-side position is ignored, and an omitted old count means one line,
 * so a deletion `@@ -3 +2,0 @@` records `[3, 3]`, not the new-side line 2. A
 * pure insertion (`-N,0`) removes no line, so it contributes nothing: the
 * lines around it are unchanged, and a guard added above a flagged line is
 * not evidence that the flagged line changed. A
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
 * True when the finding's line was changed. Insertions never count, not even
 * at the seam next to the line, because `changedRangesFromDiff` records no
 * range for them.
 *
 * A finding without a line has no location to check: a change elsewhere in
 * its file is not evidence the flagged construct changed. Absent ranges (no
 * diff available) never count: missing evidence fails closed.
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
