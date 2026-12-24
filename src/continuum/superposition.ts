// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Superposition over candidate next steps. Every branch starts with an integer seed weight, evidence
 * multiplies a branch by a rational factor, and the collapse takes the heaviest branch.
 *
 * Ported from the weight-update rule of CognitiveOS (Cosmo `cognitiveos/kernel.ex`, SPEC 1.0.0 §4.1 and
 * §5.2): exact arithmetic, largest-remainder rounding to SCALE, ties broken by branch id. The collapse
 * is deterministic: the same seeds and evidence always choose the same branch. Imports nothing.
 */

/** Weights of one superposition always sum to exactly this. */
export const SCALE = 1_000_000_000;

export interface Seed<Id extends string = string> {
	readonly id: Id;
	/** Positive integer prior. */
	readonly seed: number;
}

/** A likelihood ratio kept exact: `num / den`, both positive integers. */
interface Factor {
	readonly num: number;
	readonly den: number;
}

export interface Evidence<Id extends string = string> {
	readonly branch: Id;
	readonly factor: Factor;
	/** Where the factor came from, for the audit record. */
	readonly source: string;
}

export interface Weighted<Id extends string = string> {
	readonly id: Id;
	readonly weight: number;
}

interface Score<Id extends string> {
	readonly id: Id;
	readonly num: bigint;
	readonly den: bigint;
}

function positive(value: number, what: string): bigint {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${what} must be a positive integer, got ${value}`);
	}
	return BigInt(value);
}

/** Code-unit order, so the tie-break never depends on the host's locale. */
function byId<Id extends string>(a: { id: Id }, b: { id: Id }): number {
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

/** Shares of SCALE proportional to the exact scores; the leftover units go to the largest remainders. */
function normalise<Id extends string>(scores: readonly Score<Id>[]): Weighted<Id>[] {
	const sorted = [...scores].sort(byId);
	const total = sorted.reduce(
		(sum, score) => ({
			num: sum.num * score.den + score.num * sum.den,
			den: sum.den * score.den,
		}),
		{ num: 0n, den: 1n },
	);
	const rows = sorted.map((score) => {
		const numerator = score.num * total.den * BigInt(SCALE);
		const denominator = score.den * total.num;
		return {
			id: score.id,
			floor: numerator / denominator,
			remainder: numerator % denominator,
			denominator,
		};
	});
	const residue = BigInt(SCALE) - rows.reduce((sum, row) => sum + row.floor, 0n);
	const rounded = new Set(
		[...rows]
			.sort((a, b) => {
				const left = a.remainder * b.denominator;
				const right = b.remainder * a.denominator;
				if (left === right) return byId(a, b);
				return left > right ? -1 : 1;
			})
			.slice(0, Number(residue))
			.map((row) => row.id),
	);
	return rows.map((row) => ({
		id: row.id,
		weight: Number(row.floor) + (rounded.has(row.id) ? 1 : 0),
	}));
}

/** Opens a superposition from the seeds. Refuses an empty set and repeated ids. */
export function superpose<Id extends string>(seeds: readonly Seed<Id>[]): Weighted<Id>[] {
	if (seeds.length === 0) throw new RangeError("a superposition needs at least one branch");
	if (new Set(seeds.map((seed) => seed.id)).size !== seeds.length) {
		throw new RangeError("branch ids must be unique");
	}
	return normalise(
		seeds.map((seed) => ({ id: seed.id, num: positive(seed.seed, `seed of ${seed.id}`), den: 1n })),
	);
}

/** Weights as `superpose` or `accrue` produce them: unique ids, whole shares, not all zero. */
function checked<Id extends string>(weights: readonly Weighted<Id>[]): readonly Weighted<Id>[] {
	if (new Set(weights.map((branch) => branch.id)).size !== weights.length) {
		throw new RangeError("branch ids must be unique");
	}
	if (weights.some((branch) => !Number.isSafeInteger(branch.weight) || branch.weight < 0)) {
		throw new RangeError("a weight must be a whole number of shares");
	}
	if (!weights.some((branch) => branch.weight > 0)) {
		throw new RangeError("every branch has zero weight");
	}
	return weights;
}

/** Applies one batch of evidence and renormalises. Evidence for an unknown branch is refused. */
export function accrue<Id extends string>(
	weights: readonly Weighted<Id>[],
	evidence: readonly Evidence<Id>[],
): Weighted<Id>[] {
	const scores = new Map<Id, { num: bigint; den: bigint }>(
		checked(weights).map((branch) => [branch.id, { num: BigInt(branch.weight), den: 1n }]),
	);
	for (const item of evidence) {
		const score = scores.get(item.branch);
		if (!score) throw new RangeError(`evidence names an unknown branch: ${item.branch}`);
		score.num *= positive(item.factor.num, `factor numerator from ${item.source}`);
		score.den *= positive(item.factor.den, `factor denominator from ${item.source}`);
	}
	return normalise(
		weights.map((branch) => {
			// Every weight was seeded into the map above.
			const { num, den } = scores.get(branch.id) as { num: bigint; den: bigint };
			return { id: branch.id, num, den };
		}),
	);
}

/** The heaviest branch; a tie goes to the id that sorts first. */
export function collapse<Id extends string>(weights: readonly Weighted<Id>[]): Weighted<Id> {
	const [first, ...rest] = [...weights].sort(byId);
	if (!first) throw new RangeError("cannot collapse an empty superposition");
	return rest.reduce((best, branch) => (branch.weight > best.weight ? branch : best), first);
}
