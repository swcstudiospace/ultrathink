// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Regenerates the F1 Loop Contract artefacts
 * (contracts/loop-contract/loop-contract.json and the README beside it)
 * from the FSM code. The build derives the contract from the live state
 * matrix and validates the derivation, so an FSM change that alters the
 * semantics fails here before a stale contract can be committed.
 * Run: bun run gen:loop-contract
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildConformanceCorpus } from "../src/workflow/conformance-corpus.ts";
import { buildLoopContract, renderLoopContractReadme } from "../src/workflow/loop-contract.ts";

const dir = join(import.meta.dir, "..", "contracts", "loop-contract");
const contract = buildLoopContract();
const corpus = buildConformanceCorpus();
const summary = {
	walks: corpus.walks.length,
	legal: corpus.walks.filter((walk) => walk.kind === "legal").length,
	illegal: corpus.walks.filter((walk) => walk.kind === "illegal").length,
};
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "loop-contract.json"), `${JSON.stringify(contract, null, "\t")}\n`);
writeFileSync(join(dir, "README.md"), renderLoopContractReadme(contract, summary));
console.log(
	`loop contract written: ${contract.transitions.length} transitions, digest ${contract.digest}`,
);
