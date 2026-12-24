// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { accrue, collapse, SCALE, superpose } from "./superposition.ts";

const total = (weights: readonly { weight: number }[]): number =>
	weights.reduce((sum, branch) => sum + branch.weight, 0);

describe("superpose", () => {
	test("shares the scale by seed, and the weights sum to it exactly", () => {
		const weights = superpose([
			{ id: "fix", seed: 3 },
			{ id: "hand_off", seed: 1 },
		]);
		expect(weights).toEqual([
			{ id: "fix", weight: 750_000_000 },
			{ id: "hand_off", weight: 250_000_000 },
		]);
	});

	test("gives the leftover unit to the largest remainder, ties to the first id", () => {
		const weights = superpose([
			{ id: "c", seed: 1 },
			{ id: "a", seed: 1 },
			{ id: "b", seed: 1 },
		]);
		expect(weights).toEqual([
			{ id: "a", weight: 333_333_334 },
			{ id: "b", weight: 333_333_333 },
			{ id: "c", weight: 333_333_333 },
		]);
		expect(total(weights)).toBe(SCALE);
	});

	test("refuses an empty set, a repeated id and a seed that is not a positive integer", () => {
		expect(() => superpose([])).toThrow("at least one branch");
		expect(() =>
			superpose([
				{ id: "a", seed: 1 },
				{ id: "a", seed: 2 },
			]),
		).toThrow("unique");
		for (const seed of [0, -1, 1.5, Number.NaN]) {
			expect(() => superpose([{ id: "a", seed }])).toThrow("positive integer");
		}
	});
});

describe("accrue and collapse", () => {
	const prior = superpose([
		{ id: "fix", seed: 3 },
		{ id: "hand_off", seed: 1 },
	]);

	test("evidence moves weight and keeps the sum", () => {
		const weights = accrue(prior, [
			{ branch: "hand_off", factor: { num: 4, den: 1 }, source: "stale" },
		]);
		expect(total(weights)).toBe(SCALE);
		expect(collapse(weights).id).toBe("hand_off");
	});

	test("factors on one branch compound exactly", () => {
		const once = accrue(prior, [{ branch: "fix", factor: { num: 1, den: 6 }, source: "a" }]);
		const twice = accrue(prior, [
			{ branch: "fix", factor: { num: 1, den: 2 }, source: "a" },
			{ branch: "fix", factor: { num: 1, den: 3 }, source: "b" },
		]);
		expect(twice).toEqual(once);
	});

	test("a tie collapses to the id that sorts first", () => {
		const weights = accrue(prior, [
			{ branch: "hand_off", factor: { num: 3, den: 1 }, source: "stale" },
		]);
		expect(weights.map((branch) => branch.weight)).toEqual([SCALE / 2, SCALE / 2]);
		expect(collapse(weights).id).toBe("fix");
	});

	test("refuses evidence for an unknown branch and a zero factor", () => {
		expect(() =>
			accrue(prior, [{ branch: "wait" as "fix", factor: { num: 1, den: 1 }, source: "x" }]),
		).toThrow("unknown branch");
		expect(() =>
			accrue(prior, [{ branch: "fix", factor: { num: 0, den: 1 }, source: "x" }]),
		).toThrow("positive integer");
		expect(() => collapse([])).toThrow("empty superposition");
	});
});
