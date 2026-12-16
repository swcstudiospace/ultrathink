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
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses `git diff -U0 --no-renames` output. A pure insertion (`-N,0`) marks
 * the two lines it lands between as changed, clamped to real (1-based) lines:
 * an insertion at the top (`-0,0`) marks line 1 only, never a nonexistent
 * line 0. Hunk bodies are tracked by their old/new line counts, so a removed
 * line whose content starts with `-- ` (rendered `--- ...`) is body text,
 * never a file header resetting the path mid-file.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const ranges = new Map<string, Array<readonly [number, number]>>();
	let path: string | undefined;
	let oldRemaining = 0;
	let newRemaining = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			path = undefined;
			oldRemaining = 0;
			newRemaining = 0;
			continue;
		}
		const hunk = path === undefined ? null : HUNK.exec(line);
		if (hunk && path !== undefined) {
			const start = Number(hunk[1]);
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
			oldRemaining = count;
			const range: readonly [number, number] =
				count === 0
					? [Math.max(1, start), start + 1]
					: [start, start + count - 1];
			const existing = ranges.get(path);
			if (existing) existing.push(range);
			else ranges.set(path, [range]);
			continue;
		}
		if (oldRemaining > 0 || newRemaining > 0) {
			if (line.startsWith("-")) oldRemaining = Math.max(0, oldRemaining - 1);
			else if (line.startsWith("+")) newRemaining = Math.max(0, newRemaining - 1);
			else if (line.startsWith(" ") || line === "") {
				oldRemaining = Math.max(0, oldRemaining - 1);
				newRemaining = Math.max(0, newRemaining - 1);
			}
			continue;
		}
		if (line.startsWith("--- ")) {
			path = line === "--- /dev/null" ? undefined : OLD_FILE.exec(line)?.[1];
		}
	}
	return ranges;
}

/**
 * True when the finding's location was changed. A path-only finding (no line)
 * never counts: any change anywhere in its file is not evidence the flagged
 * construct changed. Absent ranges (no diff available) never count either:
 * missing evidence fails closed.
 */
export function locationChanged(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): boolean {
	const fileRanges = ranges?.get(path);
	if (!fileRanges) return false;
	if (line === undefined) return false;
	return fileRanges.some(([start, end]) => line >= start && line <= end);
}
