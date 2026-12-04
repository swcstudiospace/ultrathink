// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * CI staleness check for the generated `.planning/STATE.md` (U8, phase 144).
 *
 * Regenerates STATE.md from FSM records + git truth (via
 * `collectInputs`/`renderState` in generate-state.ts) and compares it
 * byte-for-byte against the committed file. A mismatch means STATE.md
 * is stale (or hand-edited) and fails with exit 1, printing the diff.
 * A missing committed STATE.md also fails , the projection must exist.
 *
 * Usage: `bun check-state.ts [--root <dir>]`. Exit 0 = fresh, 1 = stale.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectInputs, renderState } from "./generate-state.ts";

/** Result of one staleness comparison. */
export interface StateCheckResult {
	ok: boolean;
	/** Unified-style line diff of committed vs regenerated; empty when fresh. */
	diff: string;
}

/** One unified-style diff hunk line. */
interface DiffLine {
	kind: "-" | " " | "+";
	text: string;
}

function diffLines(expected: string, actual: string): DiffLine[] {
	const expectedLines = expected.split("\n");
	const actualLines = actual.split("\n");
	const m = expectedLines.length;
	const n = actualLines.length;
	// LCS dynamic programming; STATE.md is small (tens of lines), so the
	// O(m*n) table is trivial and keeps the check dependency-free.
	const lcs: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			lcs[i]![j] =
				expectedLines[i] === actualLines[j]
					? (lcs[i + 1]![j + 1] as number) + 1
					: Math.max(lcs[i + 1]![j] as number, lcs[i]![j + 1] as number);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (expectedLines[i] === actualLines[j]) {
			out.push({ kind: " ", text: expectedLines[i] as string });
			i++;
			j++;
		} else if ((lcs[i + 1]![j] as number) >= (lcs[i]![j + 1] as number)) {
			out.push({ kind: "-", text: expectedLines[i] as string });
			i++;
		} else {
			out.push({ kind: "+", text: actualLines[j] as string });
			j++;
		}
	}
	while (i < m) out.push({ kind: "-", text: expectedLines[i++] as string });
	while (j < n) out.push({ kind: "+", text: actualLines[j++] as string });
	return out;
}

/**
 * Compares committed STATE.md bytes against a fresh regeneration.
 * `committed === null` means no STATE.md exists, which is stale by
 * definition. Pure: callers supply the bytes, so fixtures can plant
 * staleness without a worktree.
 */
export function checkStateText(committed: string | null, generated: string): StateCheckResult {
	if (committed === generated) return { diff: "", ok: true };
	const lines =
		committed === null
			? [{ kind: "+" as const, text: "(committed STATE.md missing)" }]
			: diffLines(committed, generated);
	const diff = lines
		.filter((line) => line.kind !== " ")
		.map((line) => `${line.kind}${line.text}`)
		.join("\n");
	return { diff, ok: false };
}

/** Regenerates STATE.md for `root` and checks the committed bytes. */
export function checkStateRoot(root: string, generatedAt?: string): StateCheckResult {
	const resolved = resolve(root);
	const inputs = collectInputs(resolved, { generatedAt });
	const generated = renderState(inputs);
	const statePath = join(resolved, ".planning", "STATE.md");
	const committed = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
	return checkStateText(committed, generated);
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	let root = process.cwd();
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--root") root = argv[++i] ?? root;
		else {
			console.error("usage: bun check-state.ts [--root <dir>]");
			process.exit(2);
		}
	}
	try {
		const result = checkStateRoot(root);
		if (result.ok) {
			console.log(`${join(resolve(root), ".planning", "STATE.md")}: fresh`);
			process.exit(0);
		}
		console.log(`
--- committed STATE.md (stale)
+++ regenerated from FSM records + git truth
${result.diff}`);
		process.exit(1);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
