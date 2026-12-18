// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The pilot's 14 acceptance tests (pilot-handoff/test_compare.py),
 * reproduced case-for-case: same names, same fixture mutations on
 * CP02_example.json, same assertions. The pilot's setUp builds the
 * candidate arm by re-scoping the example, prefixing its billing ids
 * with "c-" and setting every row to 5000 micros; the cohort is the
 * single task "t" under rubric c*64 in family "demo".
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cp02Cohort, Cp02Export } from "./types.ts";
import { compareCp02 } from "./compare.ts";
import { Cp02Invalid } from "./validate.ts";

function fixture<T>(name: string): T {
	return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8")) as T;
}

const C64 = "c".repeat(64);

function arms(): { b: Cp02Export; c: Cp02Export; h: Cp02Cohort } {
	const b = fixture<Cp02Export>("CP02_example.json");
	const c = structuredClone(b);
	c.scope = "candidate-demo";
	for (const bill of c.billing) {
		bill.billing_id = `c-${bill.billing_id}`;
		bill.usd_micros = 5000;
	}
	const h: Cp02Cohort = {
		cohort_id: "synthetic-pair",
		tasks: [{ task_id: "t", rubric: C64, family: "demo" }],
	};
	return { b, c, h };
}

describe("compareCp02 - the pilot's 14 tests", () => {
	test("test_valid", () => {
		const { b, c, h } = arms();
		const x = compareCp02(h, b, c);
		expect(x.status).toBe("READY_FOR_EVALUATOR_REVIEW");
		expect(x.declared_billing_cost_per_accepted_change_pct).toBe("-50.00");
	});

	test("test_missing_bill", () => {
		const { b, c, h } = arms();
		c.billing.pop();
		const x = compareCp02(h, b, c);
		expect(x.status).toBe("BLOCKED_INCOMPLETE_ACCOUNTING");
		expect(x.declared_billing_cost_per_accepted_change_pct).toBeNull();
	});

	test("test_incomplete_inventory", () => {
		const { b, c, h } = arms();
		c.inventory_complete = false;
		expect(compareCp02(h, b, c).status).toBe("BLOCKED_INCOMPLETE_ACCOUNTING");
	});

	test("test_omitted_task", () => {
		const { b, c, h } = arms();
		h.tasks.push({ task_id: "u", rubric: C64, family: "demo" });
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("test_rubric_change", () => {
		const { b, c, h } = arms();
		(c.tasks[0] as { rubric: string }).rubric = "d".repeat(64);
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("test_shared_bill", () => {
		const { b, c, h } = arms();
		c.billing[0] = structuredClone(b.billing[0] as Cp02Export["billing"][number]);
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("test_no_correct", () => {
		const { b, c, h } = arms();
		(c.reviews[1] as { verdict: string }).verdict = "fail";
		expect(compareCp02(h, b, c).status).toBe("BLOCKED_NO_COMPARABLE_ACCEPTED_OUTPUT");
	});

	test("test_worker_self_review", () => {
		const { b, c, h } = arms();
		(c.attempts[3] as { principal: string }).principal = "builder";
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("test_stale_revision", () => {
		const { b, c, h } = arms();
		(c.tasks[0] as { revision: number }).revision = 3;
		expect(compareCp02(h, b, c).status).toBe("BLOCKED_NO_COMPARABLE_ACCEPTED_OUTPUT");
	});

	test("test_duplicate_conflict", () => {
		const { b, c, h } = arms();
		const t = structuredClone(c.attempts[0] as Cp02Export["attempts"][number]);
		t.tokens = 99;
		c.attempts.push(t);
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("test_running", () => {
		const { b, c, h } = arms();
		(c.attempts[c.attempts.length - 1] as { state: string }).state = "running";
		expect(compareCp02(h, b, c).status).toBe("BLOCKED_INCOMPLETE_ACCOUNTING");
	});

	test("test_family_regression", () => {
		const { b, c, h } = arms();
		// Add same second task to both arms; only baseline gets qualifying reviews.
		for (const arm of [b, c]) {
			arm.tasks.push({ task_id: "u", revision: 1, artifact: "b".repeat(64), rubric: C64 });
		}
		h.tasks.push({ task_id: "u", rubric: C64, family: "other" });
		b.attempts.push(
			{
				attempt_id: "u-b",
				task_id: "u",
				revision: 1,
				artifact: "b".repeat(64),
				principal: "builder",
				kind: "build",
				state: "completed",
				tokens: 10,
			},
			{
				attempt_id: "u-v",
				task_id: "u",
				revision: 1,
				artifact: "b".repeat(64),
				principal: "checker",
				kind: "review",
				state: "completed",
				tokens: 10,
			},
		);
		b.reviews.push({
			review_id: "u-r",
			build_id: "u-b",
			review_attempt_id: "u-v",
			rubric: C64,
			artifact: "b".repeat(64),
			evidence: "d".repeat(64),
			verdict: "pass",
		});
		for (const aid of ["u-b", "u-v"]) {
			b.billing.push({
				attempt_id: aid,
				billing_id: `bill-${aid}`,
				usd_micros: 10000,
				source: "fixture",
			});
		}
		const x = compareCp02(h, b, c);
		expect(x.status).toBe("HOLD_REGRESSION_OR_CONTESTED");
		expect(x.lost_baseline_tasks).toEqual(["u"]);
	});

	test("test_explicit_zero_not_missing", () => {
		const { b, c, h } = arms();
		for (const bill of c.billing) bill.usd_micros = 0;
		expect(compareCp02(h, b, c).declared_billing_cost_per_accepted_change_pct).toBe("-100.00");
	});

	test("test_duplicate_cohort", () => {
		const { b, c, h } = arms();
		h.tasks = [...h.tasks, ...h.tasks];
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});
});

describe("compareCp02 - demo fixture + compare-level refusals", () => {
	test("demo cohort output deep-equals the pilot's shipped demo_result.json", () => {
		const cohort = fixture<Cp02Cohort>("demo_cohort.json");
		const baseline = fixture<Cp02Export>("demo_baseline.json");
		const candidate = fixture<Cp02Export>("demo_candidate.json");
		expect(compareCp02(cohort, baseline, candidate)).toEqual(fixture("demo_result.json"));
	});

	test("arms with equal scopes refuse (distinct from the shared-billing refusal)", () => {
		const { b, c, h } = arms();
		c.scope = b.scope;
		expect(() => compareCp02(h, b, c)).toThrow(Cp02Invalid);
	});

	test("family '__proto__' is a real key and can regress", () => {
		const { b, c, h } = arms();
		h.tasks[0]!.family = "__proto__";
		(c.reviews[1] as { verdict: string }).verdict = "fail";
		const x = compareCp02(h, b, c);
		expect(Object.hasOwn(x.families, "__proto__")).toBe(true);
		expect(new Map(Object.entries(x.families)).get("__proto__")?.tasks).toBe(1);
		expect(x.regressed_families).toEqual(["__proto__"]);
	});

	test("distinct billing pairs that concatenate alike do not collide across arms", () => {
		const { b, c, h } = arms();
		b.billing[0] = { ...b.billing[0]!, source: "a", billing_id: "bc" };
		c.billing[0] = { ...c.billing[0]!, source: "ab", billing_id: "c" };
		expect(compareCp02(h, b, c).status).toBe("READY_FOR_EVALUATOR_REVIEW");
	});

	test("empty cohort refuses", () => {
		const { b, c } = arms();
		expect(() => compareCp02({ cohort_id: "x", tasks: [] }, b, c)).toThrow(Cp02Invalid);
	});
});
