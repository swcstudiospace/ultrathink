// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed, for the findings
 * ledger. A finding is raised against one head, at a line of that head; the
 * diff from that head to a later one, with zero context, lists exactly the
 * raised-head lines that were removed or rewritten, plus the seam line each
 * pure insertion precedes. A review that merely stops mentioning a finding
 * is not evidence the code was fixed.
 */

/** Per path, the inclusive raised-head line ranges a diff changed. */
export type ChangedRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

const OLD_FILE = /^--- (?:a\/)?(.+?)\t?$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/**
 * Parses `git diff -U0 --no-renames` output into the raised-head lines each
 * file's hunks removed or rewrote. A pure insertion (`-N,0`) removes no
 * line, but it is not nothing: it records a point range at the line it
 * precedes (`start + 1`; `-0,0` precedes line 1), because a remedy
 * prepended directly above a flagged line (a migration pre-step, a guard
 * at the top of a file) is the fix shape for a finding citing that line,
 * and because the file must register as changed at all for the path-only
 * rule ("a finding citing only a file settles on any change in it") to see
 * insertion-only changes. An insertion is never evidence for any other
 * line: the lines around the seam are unchanged. The seam carries no
 * intent, so an unrelated insertion landing directly above a flagged line
 * (a new import, a comment) evidences that line too; that is the accepted
 * cost of the #542 remedy shape, bounded to the one seam line. A `--- `
 * line counts as a file header only before the file's first hunk: a
 * removed line whose text starts with `-- ` renders the same way and is
 * body. Paths git would quote (quotes, backslashes, control bytes) are not
 * decoded; they never match a finding's path, so they fail closed.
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
			const range: readonly [number, number] =
				count > 0 ? [start, start + count - 1] : [start + 1, start + 1];
			const existing = ranges.get(path);
			if (existing) existing.push(range);
			else ranges.set(path, [range]);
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
