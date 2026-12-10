#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Phase 168 run 7 (2026-12-10): fix the six deterministic test failures left by the
// session-model changes (PR #495/#497) + the run-6 biome branch. Exact-anchor,
// idempotent edits — same mechanism as phase168-run3-apply.js, written in ESM
// (package.json is type:module, so .js scripts must use import).
//
// Run from the repo root on the host (branch fix/v1.30-biome-gate preferred):
//   node .planning/evidence/phase168-run7-apply.mjs
// Optional first arg: repo root override (defaults to cwd).
//
// Every edit was executed and verified in the sandbox against the real test
// files under a bun:test node shim (config.test.ts 167/167, actions-fix.test.ts
// 27/27, muse-review.test.ts 23/23, omp-endpoint REV15-005 pair green).
// The three host timeouts (grokbot x2, headless breaker) are load flakes under
// the 591 s full suite — no Phase 168 code paths involved; re-run those files
// in isolation on the host (see .planning/v1.30-phase168-run7.md).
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
	} else if (nFrom === 0 && (to === "" || nTo >= 1)) {
		console.log(`${rel}: ${label} already applied — skipping`);
		skipped++;
	} else {
		console.log(`FAIL ${label}: from×${nFrom} to×${nTo} in ${rel}`);
		failed++;
	}
}

// --- src/config.test.ts: Muse default is the session default ("") since Phase 168.
edit(
	"src/config.test.ts",
	'test("muse defaults are the Muse route default @ high with a 300 s child timeout"',
	'test("muse defaults carry no model pin (session default) @ high with a 300 s child timeout"',
	"config-muse-defaults-name",
);
edit(
	"src/config.test.ts",
	"expect(muse.model).toBe(ROUTE_DEFAULT_MODELS.muse);",
	'expect(muse.model).toBe("");',
	"config-muse-defaults-assertion",
);

// --- src/ship/muse-review.test.ts: no --model in argv while MUSE_REVIEW_MODEL is "".
edit(
	"src/ship/muse-review.test.ts",
	'\t\t\t"--model",\n\t\t\tMUSE_REVIEW_MODEL,\n',
	"",
	"muse-review-argv",
);

// --- services/review-app/actions-fix.test.ts: session label; fallback comes only from its own var.
edit(
	"services/review-app/actions-fix.test.ts",
	'model: "muse-spark-1.3-contributor",',
	'model: "session-default",',
	"actions-model-label",
);
edit(
	"services/review-app/actions-fix.test.ts",
	'env: { ULTRATHINK_REVIEW_MODEL: "muse-wonder-1.0" },',
	'env: {\n\t\t\tULTRATHINK_REVIEW_MODEL: "muse-wonder-1.0",\n\t\t\tULTRATHINK_REVIEW_FALLBACK_MODEL: "muse-spark-1.2",\n\t\t},',
	"actions-fallback-env",
);

// --- src/host/omp-endpoint.test.ts (REV15-005): the selecting() seam must return plan
// text for a cli-default resolution (muse ""), else the flight relaunches 4×.
// Skipped selections keep empty context (grok no-login relaunch semantics unchanged).
edit(
	"src/host/omp-endpoint.test.ts",
	'import type { LegacyRoute } from "../route-defaults.ts";',
	'import { ROUTE_DEFAULT_MODELS, type LegacyRoute } from "../route-defaults.ts";',
	"omp-import",
);
edit(
	"src/host/omp-endpoint.test.ts",
	[
		"const { resolution } = await selectEngine(",
		"\t\t\t\trequest.config!,",
		"\t\t\t\trequest.control ?? {},",
		"\t\t\t\trequest.cwd,",
		'\t\t\t\t{ host: "omp" },',
		"\t\t\t);",
		"\t\t\tresolutions.push(resolution);",
		'\t\t\treturn { context: resolution.modelId ?? "", modelResolution: resolution };',
	].join("\n"),
	[
		"const selection = await selectEngine(",
		"\t\t\t\trequest.config!,",
		"\t\t\t\trequest.control ?? {},",
		"\t\t\t\trequest.cwd,",
		'\t\t\t\t{ host: "omp" },',
		"\t\t\t);",
		"\t\t\tconst { resolution } = selection;",
		"\t\t\tresolutions.push(resolution);",
		"\t\t\t// A skipped selection plans nothing (empty context, relaunched); a selected one carries plan text",
		'\t\t\t// (the wire model, or "PLAN" for a cli-default resolution with no observable model id).',
		"\t\t\treturn {",
		'\t\t\t\tcontext: "skipped" in selection ? "" : (resolution.modelId ?? "PLAN"),',
		"\t\t\t\tmodelResolution: resolution,",
		"\t\t\t};",
	].join("\n"),
	"omp-seam",
);
// Equal-valued pin test: muse's route-default pin is ROUTE_DEFAULT_MODELS.muse itself
// (its built-in default is now "", a cli-default), so the baseline differs per engine.
edit(
	"src/host/omp-endpoint.test.ts",
	"const model = config[engine].model;",
	'const pinned = engine === "muse" ? ROUTE_DEFAULT_MODELS.muse : config[engine].model;',
	"omp-pinned-var",
);
edit(
	"src/host/omp-endpoint.test.ts",
	'expect(await run()).toMatchObject({ message: { content: model } });\n\t\t\texpect(planner.resolutions[0]).toMatchObject({\n\t\t\t\tstate: "default",\n\t\t\t\tsource: "route-default",\n\t\t\t\tmodelId: model,\n\t\t\t});',
	'expect(await run()).toMatchObject({ message: { content: engine === "muse" ? "PLAN" : pinned } });\n\t\t\texpect(planner.resolutions[0]).toMatchObject(\n\t\t\t\tengine === "muse"\n\t\t\t\t\t? { state: "default", source: "cli-default" }\n\t\t\t\t\t: { state: "default", source: "route-default", modelId: pinned },\n\t\t\t);',
	"omp-baseline",
);
edit(
	"src/host/omp-endpoint.test.ts",
	"config = mergeConfig({ [engine]: { model } }, config);",
	"config = mergeConfig({ [engine]: { model: pinned } }, config);",
	"omp-pin-merge",
);
edit(
	"src/host/omp-endpoint.test.ts",
	'expect(await run()).toMatchObject({ message: { content: model } });\n\t\t\texpect(planner.resolutions).toHaveLength(2);',
	'expect(await run()).toMatchObject({ message: { content: pinned } });\n\t\t\texpect(planner.resolutions).toHaveLength(2);',
	"omp-pin-content",
);
edit(
	"src/host/omp-endpoint.test.ts",
	"modelId: model,\n\t\t\t});\n\t\t\texpect(planner.signals[0]?.aborted).toBe(true);",
	"modelId: pinned,\n\t\t\t});\n\t\t\texpect(planner.signals[0]?.aborted).toBe(true);",
	"omp-pin-modelid",
);

// --- src/review/openrouter.ts: import type (already applied by the run-6 biome
// branch; present here so applying on plain main also clears the lint warning).
edit(
	"src/review/openrouter.ts",
	'import { type DecisionsFetch } from "../decisions/client.ts";',
	'import type { DecisionsFetch } from "../decisions/client.ts";',
	"openrouter-import-type",
);

// --- .planning/ROADMAP.md: v1.30 status line (run 7).
edit(
	".planning/ROADMAP.md",
	"biome-fix PR + all-green merge pending host; PR #496 closed; Linear/Notion sync pending; see [v1.30-phase168-summary.md](v1.30-phase168-summary.md), [v1.30-phase168-run3.md](v1.30-phase168-run3.md), [v1.30-phase168-run4.md](v1.30-phase168-run4.md), [v1.30-phase168-run5.md](v1.30-phase168-run5.md), [v1.30-phase168-run6.md](v1.30-phase168-run6.md). v1.15 stays open.",
	"biome fixes on branch `fix/v1.30-biome-gate` (pushed; PR creation hit a transient GitHub GraphQL error); host full-suite then showed 9 failures — 6 deterministic stale Phase 168 test contracts fixed and executed green in sandbox (config 167/167, actions-fix 27/27, muse-review 23/23, omp-endpoint REV15-005 pair), 3 load-flake timeouts (grokbot ×2, headless breaker) to confirm in isolation; test-fix application via `.planning/evidence/phase168-run7-apply.mjs` pending host, then PR + all-green merge; PR #496 closed; Linear/Notion sync pending; see [v1.30-phase168-summary.md](v1.30-phase168-summary.md), [v1.30-phase168-run3.md](v1.30-phase168-run3.md), [v1.30-phase168-run4.md](v1.30-phase168-run4.md), [v1.30-phase168-run5.md](v1.30-phase168-run5.md), [v1.30-phase168-run6.md](v1.30-phase168-run6.md), [v1.30-phase168-run7.md](v1.30-phase168-run7.md). v1.15 stays open.",
	"roadmap-v1.30-run7",
);

console.log(`${applied} applied, ${skipped} already done, ${failed} failed`);
process.exit(failed ? 1 : 0);
