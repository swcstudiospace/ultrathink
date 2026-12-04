// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	HIGH_IMPACT_CLASSES,
	isHighImpactClass,
	proposeInheritance,
	resolveInheritance,
	shapeFingerprint,
} from "./shape.ts";

const question = {
	question: "Which database should we use?",
	options: [{ label: "Postgres" }, { label: "SQLite" }],
	impactClass: "plan",
	blocking: true,
};

describe("shapeFingerprint", () => {
	test("same decision, options and class share a fingerprint across nodes; different shapes do not", () => {
		const atNodeA = shapeFingerprint(question);
		const atNodeB = shapeFingerprint({
			...question,
			question: "which database should we use",
		});
		expect(atNodeB).toBe(atNodeA);
		expect(atNodeA).toMatch(/^shape-[0-9a-f]{8}$/);
		expect(shapeFingerprint({ ...question, question: "Which queue should we use?" })).not.toBe(
			atNodeA,
		);
		expect(
			shapeFingerprint({ ...question, options: [{ label: "SQLite" }, { label: "Postgres" }] }),
		).not.toBe(atNodeA);
		expect(shapeFingerprint({ ...question, impactClass: "knowledge" })).not.toBe(atNodeA);
		expect(shapeFingerprint(question)).toBe(atNodeA);
	});
});

describe("proposeInheritance", () => {
	test("a repeat shape proposes the prior answer; confirm takes it, override replaces it", () => {
		const proposal = proposeInheritance(question, [
			{
				nodeId: "node-1",
				answer: "Postgres",
				question: question.question,
				options: question.options,
				impactClass: "plan",
				blocking: true,
				provenance: "jev",
			},
		]);
		expect(proposal).toEqual({ inherit: true, priorNodeId: "node-1", priorAnswer: "Postgres" });
		expect(resolveInheritance(proposal, true)).toEqual({
			inherited: true,
			answer: "Postgres",
		});
		expect(resolveInheritance(proposal, false, "SQLite")).toEqual({
			inherited: false,
			answer: "SQLite",
		});
		expect(resolveInheritance(proposal, false)).toEqual({ inherited: false, answer: undefined });
	});

	test("no same-shape prior, or none at all, asks fresh", () => {
		expect(proposeInheritance(question, [])).toEqual({ inherit: false });
		expect(
			proposeInheritance(question, [
				{ nodeId: "node-1", answer: "x", question: "A different decision?" },
			]),
		).toEqual({ inherit: false });
		expect(resolveInheritance({ inherit: false }, true, "fresh")).toEqual({
			inherited: false,
			answer: "fresh",
		});
	});

	test("every high-impact class refuses inheritance and asks fresh", () => {
		expect([...HIGH_IMPACT_CLASSES]).toEqual(["data", "ship", "spend", "identity"]);
		for (const impactClass of HIGH_IMPACT_CLASSES) {
			expect(isHighImpactClass(impactClass)).toBe(true);
			expect(
				proposeInheritance({ ...question, impactClass }, [
					{ nodeId: "node-1", answer: "Postgres" },
				]),
			).toEqual({ inherit: false });
		}
		expect(isHighImpactClass("plan")).toBe(false);
		expect(isHighImpactClass(undefined)).toBe(false);
	});

	test("only jev/default/local-rubric priors participate", () => {
		const priors = [
			{ nodeId: "node-1", answer: "Postgres", provenance: "human" },
			{ nodeId: "node-2", answer: "SQLite", provenance: "local-rubric" },
		];
		expect(proposeInheritance(question, priors)).toEqual({
			inherit: true,
			priorNodeId: "node-2",
			priorAnswer: "SQLite",
		});
		expect(
			proposeInheritance(question, [{ nodeId: "node-1", answer: "x", provenance: "random" }]),
		).toEqual({ inherit: false });
	});
});
