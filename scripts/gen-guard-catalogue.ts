// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Regenerates the F1 guard catalogue artefact
 * (contracts/loop-contract/guard-catalogue.json) from the precondition
 * registry. The build validates every declared refusal against the live
 * guards, so a registry change that alters a refusal fails here before a
 * stale artefact can be committed. Run: bun run gen:guard-catalogue
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildGuardCatalogue } from "../src/workflow/guard-catalogue.ts";

const target = join(import.meta.dir, "..", "contracts", "loop-contract", "guard-catalogue.json");
const catalogue = buildGuardCatalogue();
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(catalogue, null, "\t")}\n`);
console.log(
	`guard catalogue written: ${catalogue.guards.length} guards, digest ${catalogue.digest}`,
);
