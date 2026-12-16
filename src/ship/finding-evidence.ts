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
 * Parses `git diff -U0 --no-renames` output. A pure insertion (`-N,0`) marks
 * the two lines it lands between as changed.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const ranges = new Map<string, Array<readonly [number, number]>>();
	let path: string | undefined;
	for (const line of diff.split("\n")) {
		if (line.startsWith("--- ")) {
			path = line === "--- /dev/null" ? undefined : OLD_FILE.exec(line)?.[1];
			continue;
		}
		const hunk = path === undefined ? null : HUNK.exec(line);
		if (!hunk || path === undefined) continue;
		const start = Number(hunk[1]);
		const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
		const range: readonly [number, number] =
			count === 0 ? [start, start + 1] : [start, start + count - 1];
		const existing = ranges.get(path);
		if (existing) existing.push(range);
		else ranges.set(path, [range]);
	}
	return ranges;
}

/**
 * True when the finding's location was changed. A path-only finding counts a
 * change anywhere in its file. Absent ranges (no diff available) never count:
 * missing evidence fails closed.
 */
export function locationChanged(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): boolean {
	const fileRanges = ranges?.get(path);
	if (!fileRanges) return false;
	if (line === undefined) return true;
	return fileRanges.some(([start, end]) => line >= start && line <= end);
}
