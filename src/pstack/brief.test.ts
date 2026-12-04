// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, type CompileWorkbookInput } from "./workbook.ts";
import { renderBrief } from "./brief.ts";

const PLAYBOOK_DIGEST = createHash("sha256").update("feature@1").digest("hex");

function makeWorkbook(overrides: Partial<CompileWorkbookInput> = {}) {
	return compileWorkbook({
		playbook: { name: "feature", version: "1", digest: PLAYBOOK_DIGEST },
		node: { graphId: "graph-1", nodeId: "node-1", phase: "execute", correlationId: "corr-1" },
		steps: [
			{
				id: "step-one",
				instructionRef: "playbook:feature#step-one",
				requiredTools: ["read"],
				requiredSkills: ["how"],
				check: { kind: "manual" },
				evidenceSlot: { artifact: "survey-notes", digestField: "digest" },
				exitCriteria: "notes written",
			},
			{
				id: "step-two",
				instructionRef: "playbook:feature#step-two",
				requiredTools: ["edit"],
				requiredSkills: ["tdd"],
				check: { kind: "command", command: "bun test" },
				evidenceSlot: { artifact: "test-report", digestField: "sha256" },
				exitCriteria: "bun test passes",
			},
			{
				id: "step-three",
				instructionRef: "playbook:feature#step-three",
				requiredTools: [],
				requiredSkills: [],
				check: { kind: "manual" },
				evidenceSlot: { artifact: "dispatch:node-1", digestField: "digest" },
				exitCriteria: "unit outcome recorded on the dispatch record",
			},
		],
		context: {
			graphPosition: { phase: "execute", nodeId: "node-1", wave: 2, index: 1 },
			dependencies: ["node-0"],
			acceptanceCriteria: ["bun test passes", "no regressions"],
		},
		...overrides,
	});
}

describe("renderBrief", () => {
	test("one document: header, context section, then every step id in order", () => {
		const workbook = makeWorkbook();
		const brief = renderBrief(workbook);
		expect(brief).toContain("# Workbook brief: graph-1/node-1");
		expect(brief).toContain("Playbook: feature@1");
		expect(brief).toContain(`Digest: ${workbook.digest}`);
		expect(brief).toContain(`Handle: wb:${workbook.digest}`);
		expect(brief).not.toContain("Predecessor:");
		// Context section header carries graph position, dependencies, acceptance criteria.
		expect(brief).toContain("## Context");
		expect(brief).toContain("Graph position: phase=execute node=node-1 wave=2 index=1");
		expect(brief).toContain("Node: graph-1/node-1 (phase execute)");
		expect(brief).toContain("Dependencies: node-0");
		expect(brief).toContain("- bun test passes");
		expect(brief).toContain("- no regressions");
		// Ordered fixture: every step id appears in compilation order.
		const headings = [...brief.matchAll(/^### \d+\. (\S+)$/gm)].map((match) => match[1]);
		expect(headings).toEqual(["step-one", "step-two", "step-three"]);
		const positions = headings.map((id) => brief.indexOf(`### ${headings.indexOf(id) + 1}. ${id}`));
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
		const contextIndex = brief.indexOf("## Context");
		const stepsIndex = brief.indexOf("## Steps");
		expect(contextIndex).toBeGreaterThan(-1);
		expect(stepsIndex).toBeGreaterThan(contextIndex);
	});

	test("each step renders its instruction, tools, skills, check, evidence and exit criteria", () => {
		const brief = renderBrief(makeWorkbook());
		expect(brief).toContain("- Instruction: playbook:feature#step-one");
		expect(brief).toContain("- Required tools: read");
		expect(brief).toContain("- Required skills: how");
		expect(brief).toContain("- Check: manual");
		expect(brief).toContain("- Evidence: survey-notes (digest field: digest)");
		expect(brief).toContain("- Exit criteria: notes written");
		expect(brief).toContain("- Instruction: playbook:feature#step-two");
		expect(brief).toContain("- Check: command `bun test`");
		expect(brief).toContain("- Evidence: test-report (digest field: sha256)");
		expect(brief).toContain("- Required tools: none");
		expect(brief).toContain("- Required skills: none");
		expect(brief).toContain("- Exit criteria: unit outcome recorded on the dispatch record");
	});

	test("a superseding workbook cites its predecessor", () => {
		const first = makeWorkbook();
		const second = makeWorkbook({ predecessor: first.digest });
		expect(renderBrief(second)).toContain(`Predecessor: ${first.digest}`);
		expect(renderBrief(first)).not.toContain("Predecessor:");
	});

	test("the same workbook renders the same brief", () => {
		const workbook = makeWorkbook();
		expect(renderBrief(workbook)).toBe(renderBrief(workbook));
	});
});
