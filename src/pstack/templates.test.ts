// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	BUGFIX_TEMPLATE_V1,
	FEATURE_TEMPLATE_V1,
	REFACTOR_TEMPLATE_V1,
	RESEARCH_TEMPLATE_V1,
	DOCS_TEMPLATE_V1,
	TEMPLATE_REGISTRY,
	TEMPLATE_VERSION,
	TemplateError,
	diffTemplate,
	loadTemplate,
	recordDeviation,
	validateTemplate,
	type LoopTemplate,
	type TemplateDeviation,
} from "./templates.ts";
import { isWorkbookArchetype, type WorkbookArchetype } from "./archetypes.ts";
import { isVisitedPhaseSequence } from "../workflow/phase-loop.ts";
import { PRECONDITION_REGISTRY } from "../workflow/preconditions.ts";

const ARCHETYPES: readonly WorkbookArchetype[] = [
	"feature",
	"bugfix",
	"refactor",
	"research",
	"docs",
];

describe("loop templates", () => {
	test("every archetype loads a current-version bundle with a legal walk and registry gates", () => {
		for (const archetype of ARCHETYPES) {
			expect(isWorkbookArchetype(archetype)).toBe(true);
			const result = loadTemplate(archetype);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(result.template.archetype).toBe(archetype);
			expect(result.template.version).toBe(TEMPLATE_VERSION);
			expect(isVisitedPhaseSequence(result.template.phaseLoopShape)).toBe(true);
			for (const gate of result.template.gateSet) {
				expect(gate in PRECONDITION_REGISTRY).toBe(true);
			}
			expect(result.template.htilPolicy.length).toBeGreaterThan(0);
			expect(result.template.workbookSkeleton.stepSuffixes.length).toBeGreaterThan(0);
		}
	});

	test("load is case-insensitive but trims; unknown archetype refuses typed", () => {
		const upper = loadTemplate(" Feature ");
		expect(upper.ok).toBe(true);
		const unknown = loadTemplate("incident");
		expect(unknown.ok).toBe(false);
		if (unknown.ok) return;
		expect(unknown.error).toBeInstanceOf(TemplateError);
		expect(unknown.error.code).toBe("E-TEMPLATE");
		expect(unknown.error.reason).toBe("unknown-archetype");
		expect(unknown.error.archetype).toBe("incident");
	});

	test("validateTemplate refuses a newer version, an unknown gate, and an illegal walk", () => {
		const good = loadTemplate("feature");
		expect(good.ok).toBe(true);
		if (!good.ok) return;
		const base = good.template as unknown as Record<string, unknown>;

		const future = validateTemplate({ ...base, version: TEMPLATE_VERSION + 1 });
		expect(future.ok).toBe(false);
		if (!future.ok) expect(future.error.reason).toBe("unsupported-version");

		const badGate = validateTemplate({ ...base, gateSet: ["plan-gate", "no-such-gate"] });
		expect(badGate.ok).toBe(false);
		if (!badGate.ok) expect(badGate.error.reason).toBe("invalid-template");

		const badWalk = validateTemplate({ ...base, phaseLoopShape: ["Plan", "Ship"] });
		expect(badWalk.ok).toBe(false);
		if (!badWalk.ok) expect(badWalk.error.reason).toBe("invalid-template");

		const badPolicy = validateTemplate({ ...base, htilPolicy: ["whenever"] });
		expect(badPolicy.ok).toBe(false);
		if (!badPolicy.ok) expect(badPolicy.error.reason).toBe("invalid-template");

		const notObject = validateTemplate("feature");
		expect(notObject.ok).toBe(false);
	});

	test("registry templates are the shipped constants", () => {
		expect(TEMPLATE_REGISTRY.feature).toBe(FEATURE_TEMPLATE_V1);
		expect(TEMPLATE_REGISTRY.bugfix).toBe(BUGFIX_TEMPLATE_V1);
		expect(TEMPLATE_REGISTRY.refactor).toBe(REFACTOR_TEMPLATE_V1);
		expect(TEMPLATE_REGISTRY.research).toBe(RESEARCH_TEMPLATE_V1);
		expect(TEMPLATE_REGISTRY.docs).toBe(DOCS_TEMPLATE_V1);
	});

	test("diffTemplate: exact run has no deviations; differing fields name themselves", () => {
		const template = FEATURE_TEMPLATE_V1;
		expect(
			diffTemplate(template, {
				phaseLoopShape: template.phaseLoopShape,
				gateSet: template.gateSet,
				htilPolicy: template.htilPolicy,
				workbookSkeleton: template.workbookSkeleton,
			}),
		).toEqual([]);

		const deviations = diffTemplate(template, {
			gateSet: ["plan-gate"],
			htilPolicy: ["critical"],
		});
		expect(deviations).toHaveLength(2);
		expect(deviations.map((entry) => entry.field)).toEqual(["gateSet", "htilPolicy"]);
		for (const deviation of deviations) {
			expect(deviation.archetype).toBe("feature");
			expect(deviation.actual).not.toBe(deviation.expected);
		}
	});

	test("recordDeviation appends immutably to the milestone deviation list", () => {
		const seed: TemplateDeviation[] = [
			{
				archetype: "bugfix",
				field: "gateSet",
				expected: "plan-gate,htil-sla",
				actual: "plan-gate",
				reason: "quorum gate unavailable in this runtime",
			},
		];
		const grown = recordDeviation(seed, {
			archetype: "bugfix",
			field: "htilPolicy",
			expected: "high,normal",
			actual: "normal",
			reason: "",
		});
		expect(seed).toHaveLength(1);
		expect(grown).toHaveLength(2);
		expect(grown[1]).toMatchObject({ archetype: "bugfix", field: "htilPolicy" });
	});

	test("bugfix template records its Verify -> Execute rework loop in the shape", () => {
		const template: LoopTemplate = BUGFIX_TEMPLATE_V1;
		expect(template.phaseLoopShape).toEqual([
			"Discuss",
			"Plan",
			"Execute",
			"Verify",
			"Execute",
			"Verify",
			"Ship",
		]);
	});
});
