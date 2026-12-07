// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Regenerates the program closeout artefact
 * (contracts/loop-contract/program-closeout.json) from the execution
 * record in src/workflow/program-closeout.ts. The build compiles the
 * program's run as a graph, walks it through the reference FSM with
 * the program's own train proof presented, and builds the trace from
 * the walk, so a record change that the FSM refuses or the fabric
 * mirror rejects fails here before a stale artefact can be committed.
 * Run: bun run gen:program-closeout
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderProgramCloseoutArtefact } from "../src/workflow/program-closeout.ts";

const target = join(import.meta.dir, "..", "contracts", "loop-contract", "program-closeout.json");
const rendered = renderProgramCloseoutArtefact();
const artefact = JSON.parse(rendered) as { closeout: { closeoutHash: string }; digest: string };
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, rendered);
console.log(
	`program closeout written: closeout hash ${artefact.closeout.closeoutHash}, digest ${artefact.digest}`,
);
