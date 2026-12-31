// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { consultPrecedent, type Ruling } from "./precedent.ts";

const RULINGS: Ruling[] = [
	{
		questionKey: "risky",
		question: "Is merging without all-green CI acceptable for the sweep?",
		ruling: "Yes — for the sweep only, CI state recorded per PR.",
		ruledBy: "owner",
		ruledAt: "2026-12-31",
		scope: "merge-all-sweep",
	},
	{
		questionKey: "risky",
		question: "Should the daemon be restarted to apply the cap change?",
		ruling: "No — the staged package stays untouched until the defect is fixed.",
		ruledBy: "owner",
		ruledAt: "2026-12-30",
	},
];

describe("consultPrecedent (feature 10)", () => {
	test("an exact settled question is answered from precedent, never re-asked", () => {
		const result = consultPrecedent(
			RULINGS,
			"risky",
			"is merging without all-green CI acceptable for the sweep?",
			"merge-all-sweep",
		);
		expect(result.hit?.grade).toBe("exact");
		expect(result.hit?.ruling.ruling).toContain("sweep only");
		expect(result.auditLine).toContain("not re-asked");
	});

	test("a ruling does not escape its scope", () => {
		const result = consultPrecedent(
			RULINGS,
			"risky",
			"Is merging without all-green CI acceptable for the sweep?",
			"some-other-programme",
		);
		expect(result.hit).toBeNull();
	});

	test("a similar question surfaces its precedent without silently applying it", () => {
		const result = consultPrecedent(
			RULINGS,
			"risky",
			"Should the daemon be restarted to apply the staged cap change now?",
		);
		expect(result.hit?.grade).toBe("similar");
		expect(result.auditLine).toContain("surfaced, not silently applied");
	});

	test("an unscoped query never inherits a scoped ruling (F-1)", () => {
		const result = consultPrecedent(
			RULINGS,
			"risky",
			"Is merging without all-green CI acceptable for the sweep?",
		);
		expect(result.hit).toBeNull();
	});

	test("a re-ruled question takes the MOST RECENT ruling (F-2)", () => {
		const reruled: Ruling[] = [
			{
				questionKey: "ship",
				question: "Ship on Fridays?",
				ruling: "No.",
				ruledBy: "owner",
				ruledAt: "2026-12-01",
			},
			{
				questionKey: "ship",
				question: "Ship on Fridays?",
				ruling: "Yes, with the checklist.",
				ruledBy: "owner",
				ruledAt: "2026-12-20",
			},
		];
		const result = consultPrecedent(reruled, "ship", "Ship on Fridays?");
		expect(result.hit?.ruling.ruling).toContain("checklist");
	});

	test("an unsettled question is a clean miss", () => {
		const result = consultPrecedent(RULINGS, "teachable", "Is this worth teaching?");
		expect(result.hit).toBeNull();
		expect(result.auditLine).toContain("may be asked");
	});
});
