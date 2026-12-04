// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, type CompileWorkbookInput, type Workbook } from "./workbook.ts";
import { InMemoryStepStateStore, ingestStepEvent } from "./ingest.ts";
import { evaluateWorkbook, verdictForFindings } from "./gate-intake.ts";

const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");
const EVIDENCE = "a".repeat(64);
const CRITERIA = ["bun test passes"];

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
			acceptanceCriteria: CRITERIA,
		},
	};
	return compileWorkbook(input);
}

describe("evaluateWorkbook", () => {
	test("complete pass: all steps evidenced and criteria bound passes", () => {
		const workbook = makeWorkbook();
		const result = evaluateWorkbook(
			workbook,
			{ "step-1": { digest: EVIDENCE, ok: true }, "step-2": EVIDENCE },
			CRITERIA,
		);
		expect(result.verdict).toBe("pass");
		expect(result.failedStepIds).toEqual([]);
		expect(result.findings).toEqual([]);
	});

	test("rework names the failed step ids", () => {
		const workbook = makeWorkbook();
		const result = evaluateWorkbook(
			workbook,
			{ "step-1": { digest: EVIDENCE, ok: false }, "step-2": { digest: EVIDENCE, ok: true } },
			CRITERIA,
		);
		expect(result.verdict).toBe("rework");
		expect(result.failedStepIds).toEqual(["step-1"]);
		expect(result.findings).toEqual([
			{ stepId: "step-1", code: "failed-evidence", message: "step step-1 evidence did not pass" },
		]);
	});

	test("missing evidence names the step ids and is partial", () => {
		const workbook = makeWorkbook();
		const result = evaluateWorkbook(workbook, { "step-1": EVIDENCE }, CRITERIA);
		expect(result.verdict).toBe("partial");
		expect(result.failedStepIds).toEqual(["step-2"]);
		expect(result.findings[0]?.code).toBe("missing-evidence");
		expect(result.findings[0]?.stepId).toBe("step-2");
	});

	test("no acceptance criteria cannot pass", () => {
		const workbook = makeWorkbook();
		const result = evaluateWorkbook(workbook, { "step-1": EVIDENCE, "step-2": EVIDENCE }, []);
		expect(result.verdict).toBe("partial");
		expect(result.findings).toContainEqual(
			expect.objectContaining({ code: "missing-acceptance-criteria" }),
		);
	});

	test("complete pass parity: fully ingested steps evaluate as passing", () => {
		const workbook = makeWorkbook();
		const store = new InMemoryStepStateStore();
		for (const step of workbook.steps) {
			for (const transition of ["started", "check-passed", "evidence-attached"] as const) {
				const result = ingestStepEvent(
					{
						workbookDigest: workbook.digest,
						stepId: step.id,
						transition,
						at: "2026-12-04T00:00:00Z",
						...(transition === "evidence-attached" ? { evidenceDigest: EVIDENCE } : {}),
					},
					store,
					workbook,
				);
				expect(result.ok).toBe(true);
			}
		}
		const evidenceByStepId: Record<string, string> = {};
		for (const step of workbook.steps) {
			const state = store.get(workbook.digest, step.id);
			if (state?.complete && state.evidenceDigest) evidenceByStepId[step.id] = state.evidenceDigest;
		}
		expect(evaluateWorkbook(workbook, evidenceByStepId, CRITERIA).verdict).toBe("pass");
	});
});

describe("verdictForFindings", () => {
	test("the shared rule: empty passes, failed evidence reworks, missing alone is partial", () => {
		expect(verdictForFindings([], []).verdict).toBe("pass");
		expect(
			verdictForFindings([{ stepId: "s", code: "failed-evidence", message: "m" }], ["s"]).verdict,
		).toBe("rework");
		expect(
			verdictForFindings([{ stepId: "s", code: "missing-evidence", message: "m" }], ["s"]).verdict,
		).toBe("partial");
	});
});
