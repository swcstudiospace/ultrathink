// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed, for the findings
 * ledger. A finding is raised against one head, at a line of that head; the
 * diff from that head to a later one, with zero context, lists exactly the
 * raised-head lines that were removed or rewritten. A review that merely
 * stops mentioning a finding is not evidence the code was fixed.
 */

/** One `-U0` hunk: old-side start/count and new-side start/count. */
export interface ChangedHunk {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
}

/**
 * Per path, the inclusive raised-head line ranges a diff changed. `hunksByPath`
 * (when present, as `changedRangesFromDiff` sets it) carries the raw hunks so
 * a raised line can be mapped through them; ranges built by hand have no
 * hunks and therefore no moved-line evidence (fail closed).
 */
export interface ChangedRanges extends ReadonlyMap<string, ReadonlyArray<readonly [number, number]>> {
	hunksByPath?: ReadonlyMap<string, ReadonlyArray<ChangedHunk>>;
}

const OLD_FILE = /^--- (?:a\/)?(.+?)\t?$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Decodes a git C-style quoted string (surrounding quotes included) to bytes then UTF-8 text. */
function unquoteGitPath(token: string): string | undefined {
	if (!token.startsWith('"')) return token;
	const bytes: number[] = [];
	for (let i = 1; i < token.length; i++) {
		const ch = token[i] as string;
		if (ch === '"') return new TextDecoder().decode(new Uint8Array(bytes));
		if (ch !== "\\") {
			for (const b of new TextEncoder().encode(ch)) bytes.push(b);
			continue;
		}
		const next = token[++i];
		if (next === undefined) return undefined;
		if (next >= "0" && next <= "7") {
			let octal = next;
			while (octal.length < 3 && token[i + 1] >= "0" && token[i + 1] <= "7") octal += token[++i];
			bytes.push(Number.parseInt(octal, 8) & 0xff);
			continue;
		}
		const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
		const code = escapes[next];
		if (code === undefined) return undefined;
		bytes.push(code);
	}
	return undefined; // unterminated quote
}

/** Extracts the old-side path from a `--- ` header, unquoting git's C-quoted form when present. */
function oldPathFromHeader(line: string): string | undefined {
	const rest = line.slice(4);
	if (rest === "/dev/null") return undefined;
	if (rest.startsWith('"')) {
		const unquoted = unquoteGitPath(rest);
		if (unquoted === undefined) return undefined;
		return unquoted === "/dev/null" ? undefined : unquoted.replace(/^a\//, "");
	}
	return OLD_FILE.exec(line)?.[1];
}

/**
 * Parses `git diff -U0 --no-renames` output. A pure insertion (`-N,0`)
 * changes no raised-head line: it contributes no range, only a hunk, so the
 * preceding line (`@@ -40,0 +41 @@` leaves old line 40 byte-identical) never
 * counts as `locationChanged`, and lines after it are handled as moved lines
 * (`mapLineThroughHunks` shifts only `line > N`). Hunk bodies are tracked by
 * their old/new line counts, so a removed line whose content starts with
 * `-- ` (rendered `--- ...`) is body text, never a file header resetting the
 * path mid-file.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const ranges = new Map<string, Array<readonly [number, number]>>();
	const hunksByPath = new Map<string, ChangedHunk[]>();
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
			const newStart = Number(hunk[3]);
			const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
			newRemaining = newCount;
			oldRemaining = count;
			if (count > 0) {
				const range: readonly [number, number] = [start, start + count - 1];
				const existing = ranges.get(path);
				if (existing) existing.push(range);
				else ranges.set(path, [range]);
			}
			const hunks = hunksByPath.get(path);
			const parsed: ChangedHunk = { oldStart: start, oldCount: count, newStart, newCount };
			if (hunks) hunks.push(parsed);
			else hunksByPath.set(path, [parsed]);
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
			path = oldPathFromHeader(line);
		}
	}
	return Object.assign(ranges, { hunksByPath });
}

/**
 * Maps a raised-head line to its reviewed-head line through the file's hunks,
 * or undefined when the line was itself changed/removed by a hunk, or when no
 * hunk data is available for the file.
 */
export function mapLineThroughHunks(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): number | undefined {
	if (line === undefined) return undefined;
	const hunks = ranges?.hunksByPath?.get(path);
	if (!hunks) return undefined;
	let delta = 0;
	for (const hunk of hunks) {
		if (hunk.oldCount === 0) {
			if (line > hunk.oldStart) delta += hunk.newCount;
			continue;
		}
		if (line < hunk.oldStart) break;
		if (line >= hunk.oldStart + hunk.oldCount) delta += hunk.newCount - hunk.oldCount;
		else return undefined;
	}
	return line + delta;
}

/**
 * True when the hunks actually displace the raised line (its mapped line
 * differs). A change elsewhere in the file that leaves the line where it was
 * is not moved-line evidence.
 */
export function lineMovedThroughHunks(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): boolean {
	const mapped = mapLineThroughHunks(ranges, path, line);
	return mapped !== undefined && line !== undefined && mapped !== line;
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
