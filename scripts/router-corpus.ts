// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the pre-recorded router corpus through the core and writes the
 * guardrail report (actual vs expected per case + the Wonder trace) to the
 * path given as argv[2], or stdout when no path is given.
 * Usage: bun scripts/router-corpus.ts [report-path]
 */
import { lstatSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { buildGuardrailReport, RouterAccounting } from "../src/router/accounting.ts";
import corpusCases from "../src/router/corpus-cases.json";
import { buildCorpusReport, runCorpus, validateCorpusCases } from "../src/router/corpus.ts";

const cases = validateCorpusCases(corpusCases);

/** Canonical path with symlinks resolved for the existing prefix/ancestors. A dangling symlink (realpath throws) resolves through its link target, so containment sees the real destination instead of the unresolved in-tree path (F-2). */
function canonicalize(p: string, depth = 0): string {
	if (depth > 40) throw new Error(`symlink loop resolving path: ${p}`);
	try {
		return realpathSync(p);
	} catch {
		try {
			if (lstatSync(p).isSymbolicLink()) {
				return canonicalize(resolve(dirname(p), readlinkSync(p)), depth + 1);
			}
		} catch { /* not a symlink: fall through to parent resolution */ }
		const parent = dirname(p);
		return parent === p ? p : `${canonicalize(parent, depth + 1)}${sep}${basename(p)}`;
	}
}

/** Report path must, after realpath() symlink resolution, stay inside the
 * working tree as a .md/.txt file — a symlink inside the tree pointing
 * outside must not let writeFileSync overwrite an outside .md/.txt. */
function validatedOutPath(arg: string): string {
	const cwd = canonicalize(process.cwd());
	const out = canonicalize(resolve(process.cwd(), arg));
	if (out !== cwd && !out.startsWith(cwd + sep)) throw new Error(`report path escapes work tree: ${arg}`);
	if (!/\.(md|markdown|txt)$/i.test(out)) throw new Error(`report path must be .md/.txt: ${arg}`);
	return out;
}
const decisions = runCorpus(cases);
const accounting = new RouterAccounting();
for (const decision of decisions.values()) accounting.record(decision);
const report = buildCorpusReport(
	cases,
	decisions,
	buildGuardrailReport(accounting, "Wonder-share guardrail report"),
);
const out = process.argv[2];
if (out) {
	const dest = validatedOutPath(out);
	writeFileSync(dest, report);
	console.log(`corpus report written to ${dest}`);
} else {
	console.log(report);
}
const guardrail = accounting.guardrail();
if (guardrail.violations.length > 0) {
	console.error(`guardrail violations: ${guardrail.violations.length}`);
	process.exit(1);
}
