// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	buildProvenance,
	deadAdapterFindings,
	formatAge,
	type AdapterOutcome,
} from "./provenance.ts";

const NOW = 1_700_000_000_000;

describe("buildProvenance", () => {
	test("one entry per outcome, copied, never aliased", () => {
		const outcomes: AdapterOutcome[] = [
			{ source: "knowledge", state: "ok", items: 3 },
			{ source: "ragflow", state: "circuit-broken", items: 0 },
		];
		const entries = buildProvenance(outcomes);
		expect(entries).toEqual(outcomes);
		entries[0]!.items = 99;
		expect(outcomes[0]!.items).toBe(3);
	});

	test("negative item counts clamp to zero", () => {
		expect(buildProvenance([{ source: "x", state: "ok", items: -4 }])[0]!.items).toBe(0);
	});
});

describe("deadAdapterFindings", () => {
	const provenance = buildProvenance([
		{ source: "knowledge", state: "ok", items: 2 },
		{ source: "substrate", state: "error", items: 0 },
		{ source: "hindsight", state: "timeout", items: 0 },
		{ source: "ragflow", state: "circuit-broken", items: 0 },
	]);

	test("dead-adapter fixture yields one finding per non-ok adapter, with last-success age", () => {
		const findings = deadAdapterFindings(
			provenance,
			{ substrate: NOW - 3 * 86_400_000, hindsight: NOW - 60_000 },
			NOW,
		);
		expect(findings).toEqual([
			`recall adapter "substrate" is error: last success 3d ago`,
			`recall adapter "hindsight" is timeout: last success 1m ago`,
			`recall adapter "ragflow" is circuit-broken: last success unknown ago`,
		]);
	});

	test("an all-ok round yields no findings", () => {
		expect(
			deadAdapterFindings(
				buildProvenance([{ source: "knowledge", state: "ok", items: 1 }]),
				{},
				NOW,
			),
		).toEqual([]);
	});
});

describe("formatAge", () => {
	test("buckets seconds, minutes, hours and days", () => {
		expect(formatAge(NOW, NOW - 30_000)).toBe("just now");
		expect(formatAge(NOW, NOW - 5 * 60_000)).toBe("5m");
		expect(formatAge(NOW, NOW - 2 * 3_600_000)).toBe("2h");
		expect(formatAge(NOW, NOW - 9 * 86_400_000)).toBe("9d");
		expect(formatAge(NOW, undefined)).toBe("unknown");
	});
});
