// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Regenerates the F3 conformance corpus artefact
 * (contracts/loop-contract/conformance-corpus.json) from the FSM state
 * matrix. The build executes every generated walk against the FSM's own
 * replay engine, so a matrix change that alters walk outcomes fails here
 * before a stale corpus can be committed.
 * Run: bun run gen:conformance-corpus
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildConformanceCorpus } from "../src/workflow/conformance-corpus.ts";

const target = join(import.meta.dir, "..", "contracts", "loop-contract", "conformance-corpus.json");
const corpus = buildConformanceCorpus();
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(corpus, null, "\t")}\n`);
console.log(`conformance corpus written: ${corpus.walks.length} walks, digest ${corpus.digest}`);
