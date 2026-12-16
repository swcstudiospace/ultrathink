// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the pre-recorded router corpus through the core and writes the
 * guardrail report (actual vs expected per case + the Wonder trace) to the
 * path given as argv[2], or stdout when no path is given.
 * Usage: bun scripts/router-corpus.ts [report-path]
 */
import { writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { buildGuardrailReport, RouterAccounting } from "../src/router/accounting.ts";
import corpusCases from "../src/router/corpus-cases.json";
import { buildCorpusReport, runCorpus, validateCorpusCases } from "../src/router/corpus.ts";

const cases = validateCorpusCases(corpusCases);

/** F-12: report path must resolve inside the working tree to a .md/.txt file. */
function validatedOutPath(arg: string): string {
	const cwd = process.cwd();
	const out = resolve(cwd, arg);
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
