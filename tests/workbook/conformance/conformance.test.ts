// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Workbook conformance suite (E8 proof): every archetype workbook
 * (feature / bugfix / refactor / research / docs) selected via
 * `selectWorkbookForArchetype` must validate against the workbook schema,
 * compile deterministically (same digest across runs), and execute to a
 * gate-intake pass against a fixture step store. Runs in CI here; the
 * shared helper is `runWorkbookConformance` from
 * `src/pstack/workbook-conformance.ts`, exported for agent-swarm intake
 * reuse (pure function, no cross-repo dependency).
 */
import { describe, expect, test } from "bun:test";
import {
	selectWorkbookForArchetype,
	type WorkbookArchetype,
} from "../../../src/pstack/archetypes.ts";
import { compileWorkbook, validateWorkbook, type Workbook } from "../../../src/pstack/workbook.ts";
import { runWorkbookConformance } from "../../../src/pstack/workbook-conformance.ts";

export { runWorkbookConformance } from "../../../src/pstack/workbook-conformance.ts";

const ARCHETYPES: readonly WorkbookArchetype[] = [
	"feature",
	"bugfix",
	"refactor",
	"research",
	"docs",
];
const CRITERIA = ["bun test passes"];

function compileArchetypeWorkbook(archetype: WorkbookArchetype): Workbook {
	const result = selectWorkbookForArchetype({
		archetype,
		unit: "unit-1",
		graphId: "graph-1",
		dependencies: ["node-0"],
		acceptanceCriteria: CRITERIA,
	});
	if (!result.ok) throw new Error(`selection refused for ${archetype}: ${result.error.message}`);
	const { selection } = result;
	return compileWorkbook({
		playbook: selection.playbook,
		node: selection.node,
		steps: selection.steps,
		context: selection.context,
	});
}

describe("workbook conformance: every archetype", () => {
	for (const archetype of ARCHETYPES) {
		test(`${archetype}: validates, compiles deterministically, executes to gate pass`, () => {
			const workbook = compileArchetypeWorkbook(archetype);

			// Schema.
			expect(validateWorkbook(workbook).ok).toBe(true);

			// Determinism: recompiling the same selection gives the same digest.
			const again = compileArchetypeWorkbook(archetype);
			expect(again.digest).toBe(workbook.digest);
			expect(again).toEqual(workbook);

			// Shared conformance helper: schema + determinism + fixture
			// execution (ingest all steps to completion) + gate pass.
			const conformance = runWorkbookConformance(workbook);
			expect(conformance.ok).toBe(true);
			expect(conformance.workbookDigest).toBe(workbook.digest);
			expect(conformance.checks.map((check) => check.name)).toEqual([
				"schema",
				"determinism",
				"execution",
				"gate",
			]);
			expect(conformance.checks.every((check) => check.ok)).toBe(true);
			expect(conformance.completedStepIds).toEqual(workbook.steps.map((step) => step.id));
			expect(conformance.gateVerdict).toBe("pass");
		});
	}

	test("helper refuses a workbook with no bound acceptance criteria at the gate", () => {
		const result = selectWorkbookForArchetype({ archetype: "feature", unit: "unit-1" });
		if (!result.ok) throw new Error("selection refused");
		const workbook = compileWorkbook({
			playbook: result.selection.playbook,
			node: result.selection.node,
			steps: result.selection.steps,
			context: result.selection.context,
		});
		const conformance = runWorkbookConformance(workbook);
		expect(conformance.ok).toBe(false);
		expect(conformance.gateVerdict).toBe("partial");
		expect(conformance.checks.find((check) => check.name === "gate")?.ok).toBe(false);
	});
});
