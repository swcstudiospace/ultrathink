// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { checkCoverage, parseLcov, withoutDocKeys } from "./check-coverage.ts";

const FLOORS = {
	"src/workflow/budgets.ts": 97,
	"src/workflow/reconcile.ts": 58,
};

function lcovFor(entries: Array<{ path: string; hits: number[] }>): string {
	return entries
		.map(
			(e) => `SF:${e.path}\n${e.hits.map((h, i) => `DA:${i + 1},${h}`).join("\n")}\nend_of_record`,
		)
		.join("\n");
}

describe("parseLcov + checkCoverage", () => {
	test("all files above floors pass", () => {
		const lcov = lcovFor([
			{ path: "src/workflow/budgets.ts", hits: Array(100).fill(99) },
			{ path: "src/workflow/reconcile.ts", hits: Array(100).fill(60) },
		]);
		expect(checkCoverage(parseLcov(lcov), FLOORS)).toEqual({ ok: true });
	});

	test("one file below its floor fails naming the file with floor vs actual", () => {
		const lcov = lcovFor([
			{ path: "src/workflow/budgets.ts", hits: Array(100).fill(99) },
			{
				path: "src/workflow/reconcile.ts",
				hits: [...Array(50).fill(1), ...Array(50).fill(0)],
			},
		]);
		const result = checkCoverage(parseLcov(lcov), FLOORS);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.failures).toHaveLength(1);
			expect(result.failures[0]).toContain("src/workflow/reconcile.ts");
			expect(result.failures[0]).toContain("58");
			expect(result.failures[0]).toContain("50.00%");
		}
	});

	test("malformed lcov lines are tolerated", () => {
		const lcov = [
			"DA:1,1",
			"SF:src/workflow/budgets.ts",
			"DA:not-a-number",
			"DA:2,",
			"DA:2,3",
			"garbage line",
			"end_of_record",
			"SF:src/workflow/reconcile.ts",
			"DA:1,1",
			"end_of_record",
		].join("\n");
		const parsed = parseLcov(lcov);
		expect(parsed.get("src/workflow/budgets.ts")).toEqual({ found: 1, hit: 1 });
		// budgets 1/1 = 100 >= 97 passes; reconcile present so no missing-data failure.
		expect(checkCoverage(parsed, FLOORS).ok).toBe(true);
	});

	test("documentation keys starting with _ are dropped by the loader", () => {
		const parsed = parseLcov(lcovFor([{ path: "src/workflow/budgets.ts", hits: [1] }]));
		const raw = { _comment: "ratchet rule", "src/workflow/budgets.ts": 97 };
		expect(checkCoverage(parsed, withoutDocKeys(raw)).ok).toBe(true);
	});

	test("non-numeric non-doc values are rejected, not silently skipped", () => {
		expect(() => withoutDocKeys({ "src/workflow/budgets.ts": "97" as unknown as number })).toThrow(
			/coverage floors/,
		);
	});
});
