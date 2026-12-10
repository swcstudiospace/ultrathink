#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Phase 168 run 8 (2026-12-10): two headless-planner integration tests exceed
// bun's 5 s per-test default on this host (5189 ms / 5073 ms, reproduced in a
// 2-file isolated run). Root cause is proven, not a hang: the preload in
// src/test.setup.ts sets a 30 s default, but Bun discards a preload's
// setDefaultTimeout after the first test file (documented in that file), so
// every later file silently runs at 5 s. The two tests are legitimately heavy:
// 13 sequential planner starts, and 14 concurrent starts with 10 full plan
// pipelines, all through the real sqlite store/ledger/job-file IO path. Every
// wait inside is bounded (fake clock, abortableSleep(0) retry collapse via
// instantThink, external reaches disabled in server plans); the operations
// finish, they are just slow on this host. Per the convention stated in
// src/test.setup.ts ("suites that spawn children keep explicit budgets"), both
// tests get an explicit 30 s budget (the preload's own BASE_TIMEOUT_MS).
// No assertion changed.
//
// Run from the repo root on the host:
//   node .planning/evidence/phase168-run8-apply.mjs
// Optional first arg: repo root override (defaults to cwd).
// Idempotent: a second run reports 0 applied.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();
let applied = 0;
let skipped = 0;
let failed = 0;

function edit(rel, from, to, label) {
	const path = join(root, rel);
	let s;
	try {
		s = readFileSync(path, "utf8");
	} catch (error) {
		console.log(`FAIL ${label}: cannot read ${rel}: ${error.message}`);
		failed++;
		return;
	}
	const nFrom = s.split(from).length - 1;
	const nTo = to === "" ? 0 : s.split(to).length - 1;
	if (nFrom === 1 && nTo === 0) {
		writeFileSync(path, s.replace(from, to));
		console.log(`${rel}: ${label} patched`);
		applied++;
	} else if (to === "" ? nFrom === 0 : nTo >= 1) {
		// Already applied. (Insertion edits keep their `from` anchor inside `to`, so presence of `to` is the signal.)
		console.log(`${rel}: ${label} already applied — skipping`);
		skipped++;
	} else {
		console.log(`FAIL ${label}: from×${nFrom} to×${nTo} in ${rel}`);
		failed++;
	}
}

const FILE = "services/ultrathink/engine/headless.test.ts";

edit(
	FILE,
	'\ttest("refused calls leave the daily budget untouched, so planning works again once the breaker closes", async () => {',
	'\t// 13 sequential starts through the real store/ledger IO path exceed the 5 s default on a slow host (the preload\n\t// default timeout is discarded after the first test file — see src/test.setup.ts), so this test keeps an explicit budget.\n\ttest("refused calls leave the daily budget untouched, so planning works again once the breaker closes", async () => {',
	"breaker-comment",
);
edit(
	FILE,
	'\t\texpect(h.planner.upstream()).toEqual({ state: "closed", failures: 0 });\n\t});\n\n\ttest("a call that reached the backend and failed keeps its estimate counted while the refused ones add nothing", async () => {',
	'\t\texpect(h.planner.upstream()).toEqual({ state: "closed", failures: 0 });\n\t}, 30_000);\n\n\ttest("a call that reached the backend and failed keeps its estimate counted while the refused ones add nothing", async () => {',
	"breaker-timeout",
);
edit(
	FILE,
	'\ttest("saturation queues within a bound, answers busy with a retry hint, and still admits another principal", async () => {',
	'\t// 14 concurrent starts and 10 full plan pipelines through the real store/ledger exceed the 5 s default on a slow\n\t// host (same preload-default discard as the upstream-breaker test above), so this test keeps an explicit budget.\n\ttest("saturation queues within a bound, answers busy with a retry hint, and still admits another principal", async () => {',
	"saturation-comment",
);
edit(
	FILE,
	'\t\texpect(settled.filter((reply) => reply.ok)).toHaveLength(10);\n\t});\n\n\ttest("a queued start that waits out the queue answers busy with a retry hint", async () => {',
	'\t\texpect(settled.filter((reply) => reply.ok)).toHaveLength(10);\n\t}, 30_000);\n\n\ttest("a queued start that waits out the queue answers busy with a retry hint", async () => {',
	"saturation-timeout",
);

console.log(`${applied} applied, ${skipped} already done, ${failed} failed`);
process.exit(failed ? 1 : 0);
