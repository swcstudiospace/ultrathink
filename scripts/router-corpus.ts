// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runs the pre-recorded router corpus through the core and writes the
 * guardrail report (actual vs expected per case + the Wonder trace) to the
 * path given as argv[2], or stdout when no path is given.
 * Usage: bun scripts/router-corpus.ts [report-path]
 */
import { writeFileSync } from "node:fs";
import { buildGuardrailReport, RouterAccounting } from "../src/router/accounting.ts";
import corpusCases from "../src/router/corpus-cases.json";
import { buildCorpusReport, runCorpus, type CorpusCase } from "../src/router/corpus.ts";

const cases = corpusCases as unknown as CorpusCase[];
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
	writeFileSync(out, report);
	console.log(`corpus report written to ${out}`);
} else {
	console.log(report);
}
const guardrail = accounting.guardrail();
if (guardrail.violations.length > 0) {
	console.error(`guardrail violations: ${guardrail.violations.length}`);
	process.exit(1);
}
