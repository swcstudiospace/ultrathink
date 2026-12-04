// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { burnLabel, fabricOrLocalBurn, localBurn, orderByBurn } from "./burn.ts";
import { formatHitlAddendum, formatHitlEcho } from "./format.ts";
import type { Clarification } from "./types.ts";

interface Item {
	id: string;
	burn?: number;
	burnSource?: "fabric" | "local";
	createdAt?: number;
	ageMs?: number;
}

const items: Item[] = [
	{ id: "cold", burn: 0.5, createdAt: 100 },
	{ id: "hot", burn: 2.5, createdAt: 300 },
	{ id: "warm", burn: 1.5, createdAt: 200 },
];

describe("orderByBurn", () => {
	test("orders by burn descending, age as the tiebreak, and never mutates the input", () => {
		const ordered = orderByBurn(items, (item) => item.burn ?? 0);
		expect(ordered.map((item) => item.id)).toEqual(["hot", "warm", "cold"]);
		expect(items.map((item) => item.id)).toEqual(["cold", "hot", "warm"]);

		const tied: Item[] = [
			{ id: "newer", burn: 1, createdAt: 900 },
			{ id: "older", burn: 1, createdAt: 100 },
			{ id: "oldest", burn: 1, ageMs: 50_000 },
		];
		expect(orderByBurn(tied, (item) => item.burn ?? 0).map((item) => item.id)).toEqual([
			"oldest",
			"older",
			"newer",
		]);
	});
});

describe("fabricOrLocalBurn", () => {
	test("parity: the fabric number equals the local computation on a shared fixture", () => {
		const cases = [
			{ ageMs: 30_000, slaMs: 60_000 },
			{ ageMs: 90_000, slaMs: 60_000 },
			{ ageMs: 5_000, slaMs: 10_000 },
		];
		for (const { ageMs, slaMs } of cases) {
			const local = localBurn(ageMs, slaMs);
			const fabricFixture = ageMs / slaMs;
			expect(fabricOrLocalBurn(fabricFixture, local)).toEqual({
				burn: local,
				source: "fabric",
			});
			expect(fabricOrLocalBurn(undefined, local)).toEqual({ burn: local, source: "local" });
		}
	});
});

describe("burnLabel", () => {
	test("shows the burn that ordered the item, with its source", () => {
		expect(burnLabel({ burn: 2.5 })).toBe("burn 2.5");
		expect(burnLabel({ burn: 2.5, burnSource: "fabric" })).toBe("burn 2.5 (fabric)");
		expect(burnLabel({})).toBe("burn unknown");
	});

	test("the queue view orders by burn and cites it on every burned item", () => {
		const queue: Clarification[] = [
			{
				id: "q1",
				question: "Cold question?",
				header: "Cold",
				why: "w",
				options: [{ label: "A" }, { label: "B" }],
				blocking: true,
				burn: 0.5,
			},
			{
				id: "q2",
				question: "Hot question?",
				header: "Hot",
				why: "w",
				options: [{ label: "A" }, { label: "B" }],
				blocking: true,
				burn: 2.5,
				burnSource: "fabric",
			},
		];
		const addendum = formatHitlAddendum(queue);
		expect(addendum.indexOf("Hot question?")).toBeLessThan(addendum.indexOf("Cold question?"));
		expect(addendum).toContain("burn 2.5 (fabric)");
		expect(addendum).toContain("burn 0.5");
		const echo = formatHitlEcho(queue);
		expect(echo.indexOf("q2")).toBeLessThan(echo.indexOf("q1"));
		expect(echo).toContain("burn 2.5 (fabric)");
	});
});
