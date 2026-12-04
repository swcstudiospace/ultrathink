// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { attachProvenance, DECISION_PROVENANCES, isDecisionProvenance } from "./provenance.ts";
import type { DecisionRecord } from "./types.ts";
import type { ThoughtNode } from "../think/types.ts";

function record(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
	return {
		point: "plan",
		outcome: "ok",
		model: "typesafe/jev-1.13-20260917",
		p: 0.97,
		probabilities: { plan_worthy: 0.97 },
		threshold: 0.2,
		action: "skip-plan",
		latencyMs: 12,
		attempts: 1,
		at: 1_700_000_000_000,
		...overrides,
	};
}

describe("DecisionProvenance", () => {
	test("exactly three provenances: jev, default, local-rubric", () => {
		expect([...DECISION_PROVENANCES]).toEqual(["jev", "default", "local-rubric"]);
	});

	test("the guard accepts each provenance and rejects anything else", () => {
		for (const kind of DECISION_PROVENANCES) expect(isDecisionProvenance(kind)).toBe(true);
		for (const other of ["", "JEV", "human", "defaulted", 0, null, undefined]) {
			expect(isDecisionProvenance(other)).toBe(false);
		}
	});
});

describe("attachProvenance", () => {
	test("is pure: the input is never mutated and a new object comes back", () => {
		const input = record();
		const attached = attachProvenance(input, "default");
		expect(attached).not.toBe(input);
		expect(input.decisionProvenance).toBeUndefined();
		expect(attached.decisionProvenance).toBe("default");
		expect(attached).toMatchObject({ point: "plan", action: "skip-plan", p: 0.97 });
	});

	test("labels each kind exactly as given, preserving the rest", () => {
		for (const kind of DECISION_PROVENANCES) {
			const attached = attachProvenance(record({ action: "fail-open" }), kind);
			expect(attached.decisionProvenance).toBe(kind);
			expect(attached.action).toBe("fail-open");
		}
	});

	test("the same field rides on a graph node, so the node can carry it too", () => {
		const node: ThoughtNode = {
			id: "n1",
			title: "Understand",
			kind: "understand",
			question: "Is this plan-worthy?",
			dependsOn: [],
		};
		const attached = attachProvenance(node, "local-rubric");
		expect(attached.decisionProvenance).toBe("local-rubric");
		expect(node.decisionProvenance).toBeUndefined();
	});
});
