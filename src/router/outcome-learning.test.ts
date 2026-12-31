// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { PolicyBounds } from "./control-plane.ts";
import { type LearningRecord, proposeTuning, scoreOutcomes } from "./outcome-learning.ts";

const BOUNDS: PolicyBounds = {
	phaseBias: { min: 0, max: 1 },
	adverseConfidenceAt: { min: 0.1, max: 0.6 },
	favourableConfidenceAbove: { min: 0.5, max: 0.9 },
};

function records(spec: [boolean, boolean | null][]): LearningRecord[] {
	return spec.map(([escalated, gatePassed], i) => ({ id: `d${i}`, escalated, gatePassed }));
}

describe("scoreOutcomes (feature 15)", () => {
	test("counts the four cells and the two error rates", () => {
		const score = scoreOutcomes(
			records([
				[true, true],
				[true, false],
				[false, true],
				[false, false],
				[false, null],
			]),
		);
		expect(score.scored).toBe(4);
		expect(score.escalatedPassed).toBe(1);
		expect(score.defaultedFailed).toBe(1);
		expect(score.underEscalationRate).toBe(0.5);
		expect(score.escalationWasteRate).toBe(0.5);
	});
});

describe("proposeTuning", () => {
	test("under-escalation dominance proposes RAISING the adverse line", () => {
		// 12 scored: defaulted 2 pass / 6 fail (under-rate .75); escalated 4 pass / 0 fail (waste 0)
		const score = scoreOutcomes(
			records([
				[false, true],
				[false, true],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[true, true],
				[true, true],
				[true, true],
				[true, true],
			]),
		);
		const proposal = proposeTuning(score, 0.4, BOUNDS);
		expect(proposal?.to).toBe(0.45);
		expect(proposal?.basis).toContain("RAISING");
	});

	test("waste dominance proposes LOWERING, clamped at the bound", () => {
		const score = scoreOutcomes(
			records([
				[true, false],
				[true, false],
				[true, false],
				[true, false],
				[true, false],
				[true, false],
				[true, true],
				[true, true],
				[false, true],
				[false, true],
				[false, true],
				[false, true],
			]),
		);
		const proposal = proposeTuning(score, 0.12, BOUNDS);
		expect(proposal?.to).toBe(0.1);
	});

	test("thin evidence stays silent", () => {
		const score = scoreOutcomes(
			records([
				[false, false],
				[false, false],
			]),
		);
		expect(proposeTuning(score, 0.4, BOUNDS)).toBeNull();
	});

	test("at the bound, no proposal", () => {
		const score = scoreOutcomes(
			records([
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
				[false, false],
			]),
		);
		expect(proposeTuning(score, 0.6, BOUNDS)).toBeNull();
	});
});
