// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, type CompileWorkbookInput, type Workbook } from "./workbook.ts";
import {
	InMemoryStepStateStore,
	IngestError,
	type IngestReason,
	ingestStepEvent,
	progressOf,
	type IngestResult,
	type StepEvent,
} from "./ingest.ts";

const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");
const EVIDENCE = "a".repeat(64);

function makeWorkbook(): Workbook {
	const input: CompileWorkbookInput = {
		playbook: { name: "feature", version: "1", digest: PLAYBOOK_DIGEST },
		node: { graphId: "graph-1", nodeId: "node-1", phase: "execute", correlationId: "corr-1" },
		steps: [
			{
				id: "step-1",
				instructionRef: "playbook:feature#step-1",
				requiredTools: [],
				requiredSkills: [],
				check: { kind: "command", command: "bun test" },
				evidenceSlot: { artifact: "test-report", digestField: "sha256" },
				exitCriteria: "bun test passes",
			},
			{
				id: "step-2",
				instructionRef: "playbook:feature#step-2",
				requiredTools: [],
				requiredSkills: [],
				check: { kind: "manual" },
				evidenceSlot: { artifact: "dispatch:node-1", digestField: "digest" },
				exitCriteria: "unit outcome recorded on the dispatch record",
			},
		],
		context: {
			graphPosition: { phase: "execute", nodeId: "node-1", wave: 1, index: 0 },
			dependencies: [],
			acceptanceCriteria: ["bun test passes"],
		},
	};
	return compileWorkbook(input);
}

function event(workbook: Workbook, stepId: string, transition: StepEvent["transition"]): StepEvent {
	const base: StepEvent = {
		workbookDigest: workbook.digest,
		stepId,
		transition,
		at: "2026-12-04T00:00:00Z",
	};
	if (transition === "evidence-attached") base.evidenceDigest = EVIDENCE;
	return base;
}

function expectRefusal(reason: IngestReason, result: IngestResult) {
	expect(result.ok).toBe(false);
	if (!result.ok) {
		expect(result.error).toBeInstanceOf(IngestError);
		expect(result.error.code).toBe("E-INGEST");
		expect(result.error.reason).toBe(reason);
	}
}

describe("ingestStepEvent", () => {
	test("a step completes in order: started, check-passed, evidence-attached", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		expect(ingestStepEvent(event(workbook, "step-1", "started"), store, workbook).ok).toBe(true);
		expect(ingestStepEvent(event(workbook, "step-1", "check-passed"), store, workbook).ok).toBe(
			true,
		);
		const done = ingestStepEvent(event(workbook, "step-1", "evidence-attached"), store, workbook);
		expect(done.ok).toBe(true);
		if (done.ok) {
			expect(done.state.complete).toBe(true);
			expect(done.state.status).toBe("complete");
		}
		expect(progressOf(workbook, store).map((entry) => [entry.stepId, entry.status])).toEqual([
			["step-1", "complete"],
			["step-2", "pending"],
		]);
	});

	test("skip-check: evidence before a check refuses", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		expect(ingestStepEvent(event(workbook, "step-1", "started"), store, workbook).ok).toBe(true);
		expectRefusal(
			"skip-check",
			ingestStepEvent(event(workbook, "step-1", "evidence-attached"), store, workbook),
		);
	});

	test("complete-with-failing-check: evidence after a failed check refuses", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		ingestStepEvent(event(workbook, "step-1", "started"), store, workbook);
		ingestStepEvent(event(workbook, "step-1", "check-failed"), store, workbook);
		expectRefusal(
			"complete-with-failing-check",
			ingestStepEvent(event(workbook, "step-1", "evidence-attached"), store, workbook),
		);
	});

	test("out-of-order: a check before started refuses; starting step-2 before step-1 completes refuses", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		expectRefusal(
			"out-of-order",
			ingestStepEvent(event(workbook, "step-1", "check-passed"), store, workbook),
		);
		expectRefusal(
			"out-of-order",
			ingestStepEvent(event(workbook, "step-2", "started"), store, workbook),
		);
	});

	test("duplicate: the same transition twice refuses", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		expect(ingestStepEvent(event(workbook, "step-1", "started"), store, workbook).ok).toBe(true);
		expectRefusal(
			"duplicate",
			ingestStepEvent(event(workbook, "step-1", "started"), store, workbook),
		);
	});

	test("stale: an event citing another digest refuses", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		const stale = { ...event(workbook, "step-1", "started"), workbookDigest: "b".repeat(64) };
		expectRefusal("stale-digest", ingestStepEvent(stale, store, workbook));
	});

	test("unknown step and malformed events refuse without throwing", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		expectRefusal(
			"unknown-step",
			ingestStepEvent(event(workbook, "nope", "started"), store, workbook),
		);
		expectRefusal(
			"invalid-event",
			ingestStepEvent(
				{ workbookDigest: workbook.digest, stepId: "step-1", transition: "done" as never, at: "" },
				store,
				workbook,
			),
		);
	});
});

describe("progressOf", () => {
	test("without a store every step reads pending in workbook order", () => {
		const workbook = makeWorkbook();
		expect(progressOf(workbook).map((entry) => [entry.stepId, entry.status])).toEqual([
			["step-1", "pending"],
			["step-2", "pending"],
		]);
	});
});
