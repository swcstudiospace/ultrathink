// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Regenerates the committed projection fixtures from the canonical record.
 * The fixtures pin the generator's byte output so CI fails on drift; they are
 * not hand-edited (hand edits fail the freshness gate by design).
 *
 *   bun policy/projection-fixtures/regenerate.ts
 *
 * Regenerating is idempotent: a second run writes byte-identical files.
 * generatedAt is fixed (not now) so output is stable across runs and hosts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectPhaseLoop } from "../../src/workflow/projection.ts";

const GENERATED_AT = "2026-11-30T00:00:00.000Z";

const dir = dirname(fileURLToPath(import.meta.url));
const record = JSON.parse(readFileSync(join(dir, "record.json"), "utf8"));
const rendered = projectPhaseLoop(record, { generatedAt: GENERATED_AT });
writeFileSync(join(dir, "STATE.fragment.md"), rendered.stateFragment);
writeFileSync(join(dir, "ROADMAP.fragment.md"), rendered.roadmapFragment);
console.log("fixtures regenerated: STATE.fragment.md ROADMAP.fragment.md");
