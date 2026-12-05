// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { highestCommonVersion, negotiateVersion } from "./negotiate.ts";

describe("version negotiation", () => {
	test("picks the highest common version", () => {
		expect(negotiateVersion("omp", [1])).toEqual({ ok: true, fabric: "omp", version: 1 });
		expect(highestCommonVersion([1, 2, 3], [3, 2])).toBe(3);
		expect(highestCommonVersion([1, 2], [5])).toBeUndefined();
	});

	test("unknown fabric refuses without a version", () => {
		const result = negotiateVersion("nope", [1]);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("unknown_fabric");
	});

	test("empty or non-integer offers are invalid, never silently defaulted", () => {
		for (const offered of [[], [1.5], [0]] as const) {
			const result = negotiateVersion("omp", [...offered]);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toBe("invalid_offer");
		}
	});

	test("disjoint versions refuse and name both sets", () => {
		const result = negotiateVersion("omp", [2, 3]);
		expect(result).toEqual({
			ok: false,
			fabric: "omp",
			reason: "no_common_version",
			detail: "fabric supports [1], offered [2, 3]",
		});
	});
});
