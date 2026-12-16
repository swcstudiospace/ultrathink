// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Evidence that a finding's flagged code actually changed, for the findings
 * ledger. A finding is raised against one head, at a line of that head; the
 * diff from that head to a later one, with zero context, lists exactly the
 * raised-head lines that were removed or rewritten. A review that merely
 * stops mentioning a finding is not evidence the code was fixed.
 */

export type ChangedRanges = ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Decodes a git C-quoted path (`"a/foo\"bar"`, `\"`, `\\`, octal bytes); strips the `a/` prefix. Non-ASCII quoting is already off via core.quotePath=false, but quotes/backslashes/control bytes are always quoted by git. */
export function decodeGitPath(raw: string): string {
	let s = raw.split("\t")[0] ?? "";
	if (s.startsWith('"')) {
		const bytes: number[] = [];
		for (let i = 1; i < s.length; i++) {
			const c = s[i] as string;
			if (c === '"') break;
			if (c === "\\") {
				const n = s[++i] ?? "";
				const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
				if (n in simple) bytes.push(simple[n] as number);
				else if (/[0-7]/.test(n)) {
					let oct = n;
					while (/[0-7]/.test(s[i + 1] ?? "") && oct.length < 3) oct += s[++i];
					bytes.push(parseInt(oct, 8));
				} else bytes.push(n.charCodeAt(0));
			} else {
				for (const b of new TextEncoder().encode(c)) bytes.push(b);
			}
		}
		s = new TextDecoder().decode(new Uint8Array(bytes));
	}
	return s.startsWith("a/") ? s.slice(2) : s;
}

/** Normalises a line for substance comparison: drops `//` and trailing `/* */` comments, full-line `#` comments, and all whitespace. Heuristic, documented: a change whose normalised removed and added sequences match is whitespace/comment-only. */
export function normaliseForSubstance(lines: readonly string[]): string {
	let inBlock = false;
	const out: string[] = [];
	for (let line of lines) {
		let s = "";
		for (let i = 0; i < line.length; i++) {
			if (inBlock) { if (line.startsWith("*/", i)) { inBlock = false; i++; } continue; }
			if (line.startsWith("/*", i)) { inBlock = true; i++; continue; }
			if (line.startsWith("//", i)) break;
			s += line[i];
		}
		line = s;
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		const stripped = line.replace(/\s+/g, "");
		if (stripped) out.push(stripped);
	}
	return out.join("\n");
}

interface HunkAcc {
	start: number; count: number; bodyPresent: boolean;
	removed: { line: number; text: string }[]; added: string[];
}

/**
 * Parses `git diff -U0 --no-renames` output with a hunk-body state machine:
 * body lines are consumed by the hunk's old/new counts, so a `--- ` removed
 * line is never a header, a header after a truncated/missing `diff --git`
 * line starts a new file section instead of inheriting the previous path,
 * and binary/copy sections without hunks cannot mis-attribute ranges.
 * A pure insertion (`-N,0`) changes no raised-head line and yields no range.
 * A hunk whose body is present counts only when the change is substantive:
 * normalised removed != normalised added (not whitespace/comment-only), and
 * a pure deletion whose line reappears verbatim elsewhere in the file is a
 * move, not a fix. Header-only hunks (body omitted, e.g. truncated input)
 * fall back to the header range.
 */
export function changedRangesFromDiff(diff: string): ChangedRanges {
	const hunksByPath = new Map<string, HunkAcc[]>();
	let path: string | undefined;
	let remainingOld = 0, remainingNew = 0;
	let cur: HunkAcc | undefined;
	let curPath: string | undefined;
	const finishHunk = () => {
		if (cur && curPath !== undefined) {
			const arr = hunksByPath.get(curPath) ?? [];
			arr.push(cur); hunksByPath.set(curPath, arr);
		}
		cur = undefined; remainingOld = 0; remainingNew = 0;
	};
	for (const line of diff.split("\n")) {
		if (remainingOld > 0 || remainingNew > 0) {
			if (line.startsWith("-") && cur) {
				cur.bodyPresent = true;
				cur.removed.push({ line: cur.start + cur.removed.length + (cur.count - remainingOld) - (cur.removed.length), text: line.slice(1) });
				// recompute exact old line from consumed count:
				cur.removed[cur.removed.length - 1]!.line = cur.start + (cur.count - remainingOld);
				remainingOld--; continue;
			}
			if (line.startsWith("+") && cur) { cur.bodyPresent = true; cur.added.push(line.slice(1)); remainingNew--; continue; }
			if (line === "" && remainingOld > 0 && remainingNew > 0) { cur!.bodyPresent = true; remainingOld--; remainingNew--; continue; }
			if (line.startsWith(" ") && cur) { cur.bodyPresent = true; remainingOld--; remainingNew--; continue; }
			if (line.startsWith("\\")) continue;
			// Not a body line: hunk body was omitted/truncated; fall through.
			remainingOld = 0; remainingNew = 0;
		}
		if (line.startsWith("diff --git ")) { finishHunk(); path = undefined; continue; }
		const hunk = HUNK.exec(line);
		if (hunk && path !== undefined) {
			finishHunk();
			const start = Number(hunk[1]);
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			cur = { start, count, bodyPresent: false, removed: [], added: [] };
			curPath = path;
			remainingOld = count;
			remainingNew = hunk[4] === undefined ? 1 : Number(hunk[4]);
			continue;
		}
		if (hunk && path === undefined) {
			// New/deleted-side section with no old path: consume counts so its body is not parsed as headers.
			const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
			cur = { start: Number(hunk[1]), count, bodyPresent: false, removed: [], added: [] };
			curPath = undefined; remainingOld = count; remainingNew = hunk[4] === undefined ? 1 : Number(hunk[4]);
			continue;
		}
		if (line.startsWith("--- ")) {
			finishHunk();
			path = line === "--- /dev/null" ? undefined : decodeGitPath(line.slice(4));
			continue;
		}
	}
	finishHunk();
	const ranges = new Map<string, Array<readonly [number, number]>>();
	for (const [p, hunks] of hunksByPath) {
		const addedNormSet = new Set<string>();
		for (const h of hunks) for (const a of normaliseForSubstance(h.added).split("\n")) if (a) addedNormSet.add(a);
		const lines: number[] = [];
		for (const h of hunks) {
			if (h.count === 0) continue;
			if (!h.bodyPresent) { for (let ln = h.start; ln < h.start + h.count; ln++) lines.push(ln); continue; }
			if (h.removed.length === 0) continue;
			const removedNorm = normaliseForSubstance(h.removed.map((r) => r.text));
			if (h.added.length === 0) {
				for (const r of h.removed) {
					const n = normaliseForSubstance([r.text]);
					if (n && !addedNormSet.has(n)) lines.push(r.line);
				}
			} else if (removedNorm !== normaliseForSubstance(h.added)) {
				for (const r of h.removed) if (normaliseForSubstance([r.text])) lines.push(r.line);
			}
		}
		lines.sort((a, b) => a - b);
		const merged: Array<readonly [number, number]> = [];
		for (const ln of lines) {
			const last = merged[merged.length - 1];
			if (last && ln === last[1] + 1) merged[merged.length - 1] = [last[0], ln];
			else if (!last || ln > last[1]) merged.push([ln, ln]);
		}
		if (merged.length) ranges.set(p, merged);
	}
	return ranges;
}

export function locationChanged(
	ranges: ChangedRanges | undefined,
	path: string,
	line: number | undefined,
): boolean {
	const fileRanges = ranges?.get(path);
	if (!fileRanges || line === undefined) return false;
	return fileRanges.some(([start, end]) => line >= start && line <= end);
}
