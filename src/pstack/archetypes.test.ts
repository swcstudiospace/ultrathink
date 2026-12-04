// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkbook, validateWorkbook } from "./workbook.ts";
import { renderBrief } from "./brief.ts";
import {
	ArchetypeError,
	isWorkbookArchetype,
	selectWorkbookForArchetype,
	type WorkbookArchetype,
} from "./archetypes.ts";

const UNIT = "node-1";

function select(archetype: string) {
	return selectWorkbookForArchetype({
		archetype,
		unit: UNIT,
		graphId: "graph-1",
		phase: "execute",
		dependencies: ["node-0"],
		acceptanceCriteria: ["bun test passes"],
	});
}

const EXPECTED: ReadonlyArray<{
	archetype: WorkbookArchetype;
	playbook: string;
	stepIds: string[];
}> = [
	{
		archetype: "feature",
		playbook: "feature",
		stepIds: [
			`${UNIT}-implement`,
			`${UNIT}-deslop`,
			`${UNIT}-no-comments`,
			`${UNIT}-test`,
			`${UNIT}-record`,
		],
	},
	{
		archetype: "bugfix",
		playbook: "feature",
		stepIds: [
			`${UNIT}-reproduce`,
			`${UNIT}-fix`,
			`${UNIT}-deslop`,
			`${UNIT}-no-comments`,
			`${UNIT}-test`,
		],
	},
	{
		archetype: "refactor",
		playbook: "feature",
		stepIds: [
			`${UNIT}-characterize`,
			`${UNIT}-refactor`,
			`${UNIT}-deslop`,
			`${UNIT}-no-comments`,
			`${UNIT}-test`,
		],
	},
	{
		archetype: "research",
		playbook: "investigation",
		stepIds: [`${UNIT}-survey`, `${UNIT}-synthesize`],
	},
	{ archetype: "docs", playbook: "feature", stepIds: [`${UNIT}-draft`, `${UNIT}-check`] },
];

describe("selectWorkbookForArchetype: five archetypes", () => {
	for (const fixture of EXPECTED) {
		test(`${fixture.archetype} selects playbook ${fixture.playbook} with its step shape in order`, () => {
			const result = select(fixture.archetype);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const { selection } = result;
			expect(selection.archetype).toBe(fixture.archetype);
			expect(selection.playbook.name).toBe(fixture.playbook);
			expect(selection.playbook.version).toBe("1");
			expect(selection.playbook.digest).toBe(
				createHash("sha256").update(`${fixture.playbook}@1`).digest("hex"),
			);
			expect(selection.node).toEqual({ graphId: "graph-1", nodeId: UNIT, phase: "execute" });
			expect(selection.context.dependencies).toEqual(["node-0"]);
			expect(selection.context.acceptanceCriteria).toEqual(["bun test passes"]);
			expect(selection.context.graphPosition).toEqual({ phase: "execute", nodeId: UNIT });
			// Ordered step shape.
			expect(selection.steps.map((step) => step.id)).toEqual(fixture.stepIds);
			for (const step of selection.steps) {
				expect(step.instructionRef).toBe(`playbook:${fixture.playbook}#${step.id}`);
				expect(step.requiredTools).toEqual([]);
				expect(step.requiredSkills).toEqual([]);
			}
			// Override relative to the generic unit step: replaced by the lead step, omitted.
			expect(selection.override).toEqual({
				replaces: UNIT,
				included: fixture.stepIds,
				renamed: { [UNIT]: fixture.stepIds[0]! },
				omitted: [UNIT],
			});
			// Compile-ready: compiles and validates, brief carries the steps in order.
			const workbook = compileWorkbook({
				playbook: selection.playbook,
				node: selection.node,
				steps: selection.steps,
				context: selection.context,
			});
			expect(validateWorkbook(workbook).ok).toBe(true);
			const brief = renderBrief(workbook);
			const positions = fixture.stepIds.map((id) =>
				brief.indexOf(`### ${fixture.stepIds.indexOf(id) + 1}. ${id}`),
			);
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
		});
	}

	test("code-flavored archetypes carry a command check; read-only ones are manual throughout", () => {
		for (const archetype of ["feature", "bugfix", "refactor"]) {
			const result = select(archetype);
			if (!result.ok) throw new Error(`expected ok for ${archetype}`);
			const testStep = result.selection.steps.find((step) => step.id === `${UNIT}-test`);
			expect(testStep?.check).toEqual({ kind: "command", command: "bun test" });
			expect(testStep?.evidenceSlot.artifact).toBe("test-report");
		}
		for (const archetype of ["research", "docs"]) {
			const result = select(archetype);
			if (!result.ok) throw new Error(`expected ok for ${archetype}`);
			for (const step of result.selection.steps) {
				expect(step.check.kind).toBe("manual");
			}
		}
	});

	test("the feature record step closes under the dispatcher exit criteria wording", () => {
		const result = select("feature");
		if (!result.ok) throw new Error("expected ok for feature");
		const record = result.selection.steps[result.selection.steps.length - 1];
		expect(record?.id).toBe(`${UNIT}-record`);
		expect(record?.exitCriteria).toBe("unit outcome recorded on the dispatch record");
		expect(record?.evidenceSlot.artifact).toBe(`dispatch:${UNIT}`);
	});
});

describe("selectWorkbookForArchetype: refusals", () => {
	test("an unknown archetype refuses typed and never throws", () => {
		const result = select("hotfix");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(ArchetypeError);
			expect(result.error.code).toBe("E-ARCHETYPE");
			expect(result.error.reason).toBe("unknown-archetype");
			expect(result.error.archetype).toBe("hotfix");
		}
	});

	test("a blank unit refuses typed as invalid-unit", () => {
		const result = selectWorkbookForArchetype({ archetype: "feature", unit: "  " });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.reason).toBe("invalid-unit");
	});

	test("archetype matching is case-insensitive and trimmed", () => {
		const result = selectWorkbookForArchetype({ archetype: " BugFix ", unit: UNIT });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.selection.archetype).toBe("bugfix");
	});

	test("isWorkbookArchetype guards the five archetypes", () => {
		for (const archetype of ["feature", "bugfix", "refactor", "research", "docs"]) {
			expect(isWorkbookArchetype(archetype)).toBe(true);
		}
		expect(isWorkbookArchetype("hotfix")).toBe(false);
		expect(isWorkbookArchetype(null)).toBe(false);
	});
});
