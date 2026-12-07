// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { trainBlocksShip } from "../completion-report.ts";
import { validateEnvelopeEvent } from "../pstack/envelope.ts";
import { compileGraph } from "../think/compile.ts";
import { resetPhaseLoopStateForTests } from "./phase-loop.ts";
import {
	buildProgramCloseout,
	buildProgramCloseoutArtefact,
	buildProgramTrace,
	PROGRAM_CI_RECEIPTS,
	PROGRAM_CLOSEOUT_AT,
	PROGRAM_GRAPH_ID,
	PROGRAM_MILESTONE,
	PROGRAM_PHASES,
	PROGRAM_PROJECT,
	PROGRAM_TRACE_ID,
	PROGRAM_TREE_HASH,
	programGraph,
	renderProgramCloseoutArtefact,
	runProgramWalk,
} from "./program-closeout.ts";
import {
	assessTrainProof,
	ciVerdictHashOf,
	closeoutHashOf,
	verifyInclusionProof,
	type TrainCitation,
} from "./train-proof.ts";

/**
 * SB-6's dry-run citation for this project, copied from the dry-run
 * record (agent-substrate, .planning/fsm-loop-contract/phases/SB-6/
 * dry-run-record.json): the leaf it cites is the closeout shape struck
 * before any program had closed, not this program's closeout.
 */
const DRY_RUN_SHAPE_LEAF = "d4cfc7002e591b15bab2622008568cf1833ab36643cb8d6f043345bc4ed75b3e";
const DRY_RUN_CITATION: TrainCitation = {
	jointRoot: "9064ac1fe1490b81fb0d77fc09efc7b3856691d31f5b53735d8d1b1959ab6067",
	position: 3,
	inclusionProof: [
		"87c91b3edba1f19f6a407758cfeef115537e471efec453329bdbb699125f8a61",
		"aa531b3986e4ada5a6d21132f6bf7288259297325a7ffb8360b83648c387c399",
		"f2c0170e8c3121ca55f3d33422be45cb0452f74776a9bd06c6643551d2f3ad21",
	],
	verificationEntryPoint: "train_citation",
};

describe("the program execution record (UT-10)", () => {
	test("ten phases in order, nine shipped with receipts, UT-10 the filing act", () => {
		expect(PROGRAM_PHASES.map((phase) => phase.id)).toEqual([
			"UT-1",
			"UT-2",
			"UT-3",
			"UT-4",
			"UT-5",
			"UT-6",
			"UT-7",
			"UT-8",
			"UT-9",
			"UT-10",
		]);
		const shipped = PROGRAM_PHASES.filter((phase) => phase.pr !== undefined);
		expect(shipped).toHaveLength(9);
		for (const phase of shipped) {
			expect(phase.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
			expect(phase.mergedAt).toBeTruthy();
			expect(phase.ci).toBe("18 pass / 0 fail");
		}
		const capstone = PROGRAM_PHASES[PROGRAM_PHASES.length - 1];
		expect(capstone?.id).toBe("UT-10");
		expect(capstone?.pr).toBeUndefined();
		expect(PROGRAM_CI_RECEIPTS.map((receipt) => receipt.number)).toEqual([
			415, 416, 417, 419, 420, 421, 422, 423, 424,
		]);
		for (const receipt of PROGRAM_CI_RECEIPTS) {
			expect(receipt.state).toBe("MERGED");
			expect(receipt.checks).toBe("passing");
			expect(receipt.headSha).toMatch(/^[0-9a-f]{40}$/);
		}
		// Merge instants increase with PR number: the receipts read in the run's order.
		const byPr = [...shipped].sort((a, b) => (a.pr as number) - (b.pr as number));
		const mergedAts = byPr.map((phase) => phase.mergedAt as string);
		expect([...mergedAts].sort()).toEqual(mergedAts);
	});
});

describe("the program closeout (UT-10)", () => {
	test("the record carries the train format and the hash recomputes", () => {
		const closeout = buildProgramCloseout();
		expect(closeout.record.project).toBe("claude-ultrathink");
		// The train's declared milestone string, long dash and all (escaped here for the prose gate).
		expect(closeout.record.milestone).toBe("FSM Program \u2014 Loop Contract");
		expect(closeout.record.milestone).toBe(PROGRAM_MILESTONE);
		expect(closeout.record.treeHash).toBe(PROGRAM_TREE_HASH);
		expect(closeout.record.ciVerdictHash).toBe(ciVerdictHashOf(PROGRAM_CI_RECEIPTS));
		expect(closeout.closeoutHash).toBe(closeoutHashOf(closeout.record));
		expect(buildProgramCloseout().closeoutHash).toBe(closeout.closeoutHash);
	});
});

describe("the program graph, compiled by its own compiler (UT-10)", () => {
	test("all ten phases level exactly once, nothing folded, the declared critical path", () => {
		const compiled = compileGraph(programGraph());
		expect(compiled.mergedNodes).toHaveLength(10);
		const levelled = compiled.waves.flatMap((wave) => wave.ids);
		expect([...levelled].sort()).toEqual(PROGRAM_PHASES.map((phase) => phase.id).sort());
		expect(compiled.annotations.filter((note) => note.type === "cycle")).toEqual([]);
		expect(compiled.annotations.filter((note) => note.type === "folded")).toEqual([]);
		expect(compiled.criticalPath).toEqual(["UT-1", "UT-3", "UT-6", "UT-10"]);
		expect(compiled.makespan).toBe(4);
	});
});

describe("the program walk and its trace (UT-10)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("the FSM ships the program on its own train proof, dry-run assessed in the loop", () => {
		const closeout = buildProgramCloseout();
		const walk = runProgramWalk(closeout);
		expect(walk.refusals).toEqual([]);
		expect(walk.shipAccepted).toBe(true);
		expect(walk.shipStarts).toBe(1);
		expect(walk.finalLifecycle).toBe("completed");
		expect(walk.trainProofOutcome).toEqual({ ok: true });
	});

	test("every lifecycle transition builds a validated envelope event, in order", () => {
		const closeout = buildProgramCloseout();
		const walk = runProgramWalk(closeout);
		const trace = buildProgramTrace(walk, closeout);
		expect(trace.graphId).toBe(PROGRAM_GRAPH_ID);
		expect(trace.events.map((event) => event.phase)).toEqual([
			"discuss",
			"plan",
			"execute",
			"verify",
			"ship",
		]);
		for (const event of trace.events) {
			expect(event.action).toBe("loop.transition");
			expect(event.source).toBe("emitted");
			expect(event.graph_id).toBe(PROGRAM_GRAPH_ID);
			expect(event.wall_ts).toBe(PROGRAM_CLOSEOUT_AT);
			expect(validateEnvelopeEvent(event).ok).toBe(true);
		}
		const seqs = trace.events.map((event) => event.seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
		expect(new Set(seqs).size).toBe(seqs.length);
		// The trace chains: each transition starts where the last one ended.
		expect(trace.events[0]?.from_state).toBe("ready");
		expect(trace.events[trace.events.length - 1]?.to_state).toBe("completed");
		for (let i = 1; i < trace.events.length; i++) {
			expect(trace.events[i]?.from_state).toBe(trace.events[i - 1]?.to_state);
		}
		// Every record on the ring became an event: nothing was dropped.
		expect(trace.events).toHaveLength(walk.transitions.length);
		expect(trace.nonTransitionRecords).toEqual([]);
		expect(trace.audit.evidenceRef).toBe(closeout.closeoutHash);
	});
});

describe("the closeout artefact and its report (UT-10)", () => {
	beforeEach(() => {
		resetPhaseLoopStateForTests();
	});

	test("the train section states the dry run exactly: not cited, never blocking", () => {
		const artefact = buildProgramCloseoutArtefact();
		const train = artefact.report.train;
		expect(train.state).toBe("dry-run");
		expect(train.inclusion).toBe("not-cited");
		expect(train.blocked).toBe(false);
		expect(train.jointRoot).toBeUndefined();
		expect(train.closeoutHash).toBe(artefact.closeout.closeoutHash);
		expect(trainBlocksShip(train)).toBe(false);
		expect(artefact.trainContext.dryRun.submitted).toBe(false);
		expect(artefact.trainContext.gate.state).toBe("unanswered");
		expect(artefact.struckAt).toBe(PROGRAM_CLOSEOUT_AT);
		expect(artefact.project).toBe(PROGRAM_PROJECT);
		expect(artefact.runTrace.traceId).toBe(PROGRAM_TRACE_ID);
	});

	test("the digest recomputes over the body", () => {
		const artefact = buildProgramCloseoutArtefact();
		const { digest, ...body } = artefact;
		expect(createHash("sha256").update(JSON.stringify(body)).digest("hex")).toBe(digest);
	});

	test("the committed artefact is the fresh build, byte for byte", () => {
		const committed = readFileSync(
			join(import.meta.dir, "..", "..", "contracts", "loop-contract", "program-closeout.json"),
			"utf8",
		);
		expect(renderProgramCloseoutArtefact()).toBe(committed);
	});

	test("the rendered artefact is ASCII text whose parsed values stay byte-exact", () => {
		const rendered = renderProgramCloseoutArtefact();
		expect(/^[ -~\t\n]*$/.test(rendered)).toBe(true);
		const parsed = JSON.parse(rendered) as { milestone: string };
		expect(parsed.milestone).toBe(PROGRAM_MILESTONE);
		expect(parsed.milestone).toContain("\u2014");
	});
});

describe("the dry-run citation, honestly read (UT-10)", () => {
	test("SB-6's dry-run citation verifies against its shape leaf", () => {
		expect(verifyInclusionProof(DRY_RUN_SHAPE_LEAF, DRY_RUN_CITATION)).toEqual({ ok: true });
	});

	test("the same citation does not verify against this program's real closeout", () => {
		const assessment = assessTrainProof({
			closeout: buildProgramCloseout(),
			citation: DRY_RUN_CITATION,
		});
		expect(assessment.closeoutHashValid).toBe(true);
		expect(assessment.inclusion).toBe("failed");
	});
});
