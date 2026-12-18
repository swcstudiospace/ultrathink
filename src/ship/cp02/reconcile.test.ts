// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cp02Export } from "./types.ts";
import { quantiseDecimal, reconcileCp02 } from "./reconcile.ts";
import { Cp02Invalid } from "./validate.ts";

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8")) as T;
}

function example(): Cp02Export {
	return fixture<Cp02Export>("CP02_example.json");
}

describe("quantiseDecimal - exact dp rendering", () => {
	test("dp=0 renders no decimal point or fractional part", () => {
		expect(quantiseDecimal(5n, 1n, 0)).toBe("5");
		expect(quantiseDecimal(0n, 1n, 0)).toBe("0");
		expect(quantiseDecimal(-5n, 1n, 0)).toBe("-5");
		expect(quantiseDecimal(15n, 10n, 0)).toBe("2");
		expect(quantiseDecimal(25n, 10n, 0)).toBe("2");
	});

	test("dp>0 still renders exactly dp fractional digits", () => {
		expect(quantiseDecimal(5n, 1n, 2)).toBe("5.00");
		expect(quantiseDecimal(1n, 3n, 6)).toBe("0.333333");
	});

	test("negative, fractional or NaN dp refuses with Cp02Invalid, never a raw RangeError", () => {
		expect(() => quantiseDecimal(5n, 1n, -1)).toThrow(Cp02Invalid);
		expect(() => quantiseDecimal(5n, 1n, 1.5)).toThrow(Cp02Invalid);
		expect(() => quantiseDecimal(5n, 1n, Number.NaN)).toThrow(Cp02Invalid);
	});
});

describe("reconcileCp02 - CP02 example fixture", () => {
	test("reconcile output deep-equals the pilot's shipped result", () => {
		expect(reconcileCp02(example())).toEqual(fixture("CP02_example_result.json"));
	});

	test("the cancelled and failed attempts are counted, not dropped", () => {
		const rec = reconcileCp02(example());
		expect(rec.attempt_count).toBe(6);
		expect(rec.accepted_tasks).toEqual(["t"]);
		expect(rec.stale_reviews).toEqual(["r1"]);
		expect(rec.usd_per_accepted_task).toBe("0.060000");
	});
});

describe("reconcileCp02 - validation refusals", () => {
	test("unknown envelope field refuses", () => {
		const bad = { ...example(), extra: 1 } as unknown as Cp02Export;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("unknown attempt field refuses", () => {
		const bad = example();
		(bad.attempts[0] as unknown as Record<string, unknown>).surprise = true;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("non-digest artifact refuses", () => {
		const bad = example();
		(bad.tasks[0] as { artifact: string }).artifact = "not-a-digest";
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("negative billing amount refuses", () => {
		const bad = example();
		(bad.billing[0] as { usd_micros: number }).usd_micros = -1;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("attempt revision beyond the task revision refuses", () => {
		const bad = example();
		(bad.attempts[0] as { revision: number }).revision = 99;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("completed attempt without an artifact refuses", () => {
		const bad = example();
		(bad.attempts[0] as { artifact: string | null }).artifact = null;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("identical duplicates collapse (pilot indexed semantics)", () => {
		const dup = example();
		dup.attempts.push(structuredClone(dup.attempts[0] as Cp02Export["attempts"][number]));
		expect(reconcileCp02(dup).attempt_count).toBe(6);
	});

	test("billing reference reused across attempts refuses", () => {
		const bad = example();
		const first = bad.billing[0] as { source: string; billing_id: string };
		const second = bad.billing[1] as { source: string; billing_id: string };
		second.source = first.source;
		second.billing_id = first.billing_id;
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});

	test("distinct billing pairs that concatenate alike do not collide (a+bc vs ab+c)", () => {
		const ok = example();
		ok.billing[0] = { ...ok.billing[0]!, source: "a", billing_id: "bc" };
		ok.billing[1] = { ...ok.billing[1]!, source: "ab", billing_id: "c" };
		expect(() => reconcileCp02(ok)).not.toThrow();
	});

	test("producer key does not merge distinct (task, revision) triples", () => {
		const same = "a".repeat(64);
		const rub = "c".repeat(64);
		const exp: Cp02Export = {
			scope: "s",
			inventory_complete: true,
			tasks: [
				{ task_id: "t1", revision: 23, artifact: same, rubric: rub },
				{ task_id: "t12", revision: 3, artifact: "b".repeat(64), rubric: rub },
			],
			attempts: [
				{
					attempt_id: "b-t1",
					task_id: "t1",
					revision: 23,
					artifact: same,
					principal: "maker",
					kind: "build",
					state: "completed",
					tokens: 1,
				},
				{
					attempt_id: "b-t12",
					task_id: "t12",
					revision: 3,
					artifact: same,
					principal: "other",
					kind: "build",
					state: "completed",
					tokens: 1,
				},
				{
					attempt_id: "v-t12",
					task_id: "t12",
					revision: 3,
					artifact: same,
					principal: "maker",
					kind: "review",
					state: "completed",
					tokens: 1,
				},
			],
			reviews: [
				{
					review_id: "r-t12",
					build_id: "b-t12",
					review_attempt_id: "v-t12",
					rubric: rub,
					artifact: same,
					evidence: "d".repeat(64),
					verdict: "pass",
				},
			],
			billing: ["b-t1", "b-t12", "v-t12"].map((attempt_id, i) => ({
				attempt_id,
				billing_id: `bill-${i}`,
				usd_micros: 1,
				source: "fixture",
			})),
		};
		expect(() => reconcileCp02(exp)).not.toThrow();
	});

	test("billing/token totals past the safe-integer range refuse instead of rounding", () => {
		const badBill = example();
		badBill.billing[0]!.usd_micros = Number.MAX_SAFE_INTEGER;
		badBill.billing[1]!.usd_micros = Number.MAX_SAFE_INTEGER;
		expect(() => reconcileCp02(badBill)).toThrow(Cp02Invalid);
		const badTokens = example();
		badTokens.attempts[0]!.tokens = Number.MAX_SAFE_INTEGER;
		badTokens.attempts[1]!.tokens = Number.MAX_SAFE_INTEGER;
		expect(() => reconcileCp02(badTokens)).toThrow(Cp02Invalid);
	});

	test("orphan review refuses", () => {
		const bad = example();
		(bad.reviews[0] as { build_id: string }).build_id = "nope";
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});
});

describe("reconcileCp02 - accounting honesty", () => {
	test("missing billing is reported as missing, and the per-accepted figure is withheld", () => {
		const partial = example();
		partial.billing = partial.billing.filter((b) => b.attempt_id !== "b2");
		const rec = reconcileCp02(partial);
		expect(rec.missing_billing).toEqual(["b2"]);
		expect(rec.billing_complete_for_declared_scope).toBe(false);
		expect(rec.usd_per_accepted_task).toBeNull();
	});

	test("missing tokens are reported as missing, never as zero", () => {
		const partial = example();
		(partial.attempts[0] as { tokens: number | null }).tokens = null;
		const rec = reconcileCp02(partial);
		expect(rec.missing_tokens).toEqual(["b1"]);
		expect(rec.known_tokens).toBe(365);
		expect(rec.tokens_complete_for_declared_scope).toBe(false);
	});

	test("contested task: pass and fail verdicts on the current artifact", () => {
		const contested = example();
		contested.attempts.push({
			attempt_id: "v3",
			task_id: "t",
			revision: 2,
			artifact: "b".repeat(64),
			principal: "checker-2",
			kind: "review",
			state: "completed",
			tokens: 10,
		});
		contested.billing.push({
			attempt_id: "v3",
			billing_id: "bill-v3",
			usd_micros: 10000,
			source: "fixture",
		});
		contested.reviews.push({
			review_id: "r3",
			build_id: "b2",
			review_attempt_id: "v3",
			rubric: "c".repeat(64),
			artifact: "b".repeat(64),
			evidence: "d".repeat(64),
			verdict: "fail",
		});
		const rec = reconcileCp02(contested);
		expect(rec.contested_tasks).toEqual(["t"]);
		expect(rec.accepted_tasks).toEqual([]);
	});

	test("one review attempt cannot issue multiple verdict records", () => {
		const bad = example();
		bad.reviews.push({
			review_id: "r3",
			build_id: "b2",
			review_attempt_id: "v2",
			rubric: "c".repeat(64),
			artifact: "b".repeat(64),
			evidence: "d".repeat(64),
			verdict: "fail",
		});
		expect(() => reconcileCp02(bad)).toThrow(Cp02Invalid);
	});
});
