// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { isCorrelationId, mintCorrelationId, parseCorrelationId } from "./correlation.ts";

describe("mintCorrelationId format", () => {
	test("matches corr_<9b36>_<4b36>", () => {
		expect(mintCorrelationId()).toMatch(/^corr_[0-9a-z]{9}_[0-9a-z]{4}$/);
	});

	test("embeds the supplied timestamp, zero-padded to 9 chars", () => {
		const id = mintCorrelationId(0);
		expect(id.startsWith("corr_000000000_")).toBe(true);
	});

	test("known timestamp encodes as base36", () => {
		const ms = 1761772800000;
		const expectedTime = ms.toString(36).padStart(9, "0");
		expect(mintCorrelationId(ms).startsWith(`corr_${expectedTime}_`)).toBe(true);
	});

	test("epoch edge: 35 ms renders trailing digit only", () => {
		expect(mintCorrelationId(35).startsWith("corr_00000000z_")).toBe(true);
	});

	test("large timestamps wrap to the low 9 chars and stay valid", () => {
		const id = mintCorrelationId(36 ** 9);
		expect(id.startsWith("corr_000000000_")).toBe(true);
		expect(isCorrelationId(id)).toBe(true);
	});

	test("omitted timestamp uses the current time", () => {
		const before = Date.now();
		const parsed = parseCorrelationId(mintCorrelationId());
		const after = Date.now();
		expect(parsed).not.toBeNull();
		expect(parsed!.mintedAtMs).toBeGreaterThanOrEqual(before);
		expect(parsed!.mintedAtMs).toBeLessThanOrEqual(after);
	});

	test("rejects negative timestamps", () => {
		expect(() => mintCorrelationId(-1)).toThrow(RangeError);
	});

	test("rejects NaN and Infinity", () => {
		expect(() => mintCorrelationId(Number.NaN)).toThrow(RangeError);
		expect(() => mintCorrelationId(Number.POSITIVE_INFINITY)).toThrow(RangeError);
	});

	test("floors fractional milliseconds", () => {
		expect(
			mintCorrelationId(1000.9).startsWith(`corr_${(1000).toString(36).padStart(9, "0")}_`),
		).toBe(true);
	});
});

describe("isCorrelationId validity", () => {
	test("accepts a minted id", () => {
		expect(isCorrelationId(mintCorrelationId())).toBe(true);
	});

	test("accepts a hand-built well-formed id", () => {
		expect(isCorrelationId("corr_000000000_0000")).toBe(true);
		expect(isCorrelationId("corr_zzzzzzzzz_zzzz")).toBe(true);
	});

	test("rejects empty and corr-only strings", () => {
		expect(isCorrelationId("")).toBe(false);
		expect(isCorrelationId("corr_")).toBe(false);
		expect(isCorrelationId("corr")).toBe(false);
	});

	test("rejects wrong prefix", () => {
		expect(isCorrelationId("core_000000000_0000")).toBe(false);
		expect(isCorrelationId("CORR_000000000_0000")).toBe(false);
		expect(isCorrelationId("corr-000000000-0000")).toBe(false);
	});

	test("rejects short or long parts", () => {
		expect(isCorrelationId("corr_00000000_0000")).toBe(false);
		expect(isCorrelationId("corr_0000000000_0000")).toBe(false);
		expect(isCorrelationId("corr_000000000_000")).toBe(false);
		expect(isCorrelationId("corr_000000000_00000")).toBe(false);
	});

	test("rejects uppercase and non-base36 characters", () => {
		expect(isCorrelationId("corr_00000000A_0000")).toBe(false);
		expect(isCorrelationId("corr_000000000_000!")).toBe(false);
		expect(isCorrelationId("corr_00000000-_0000")).toBe(false);
		expect(isCorrelationId("corr_000000000_000 ")).toBe(false);
	});

	test("rejects surrounding whitespace", () => {
		expect(isCorrelationId(" corr_000000000_0000")).toBe(false);
		expect(isCorrelationId("corr_000000000_0000\n")).toBe(false);
	});

	test("rejects non-strings", () => {
		expect(isCorrelationId(null)).toBe(false);
		expect(isCorrelationId(undefined)).toBe(false);
		expect(isCorrelationId(123)).toBe(false);
		expect(isCorrelationId({})).toBe(false);
		expect(isCorrelationId(["corr_000000000_0000"])).toBe(false);
	});

	test("rejects UUID-style transport ids", () => {
		expect(isCorrelationId("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
		expect(isCorrelationId("opaque-transport-id")).toBe(false);
	});
});

describe("parseCorrelationId", () => {
	test("extracts the embedded timestamp", () => {
		const ms = 1761772800000;
		const parsed = parseCorrelationId(mintCorrelationId(ms));
		expect(parsed).not.toBeNull();
		expect(parsed!.mintedAtMs).toBe(ms);
		expect(parsed!.mintedAtIso).toBe(new Date(ms).toISOString());
	});

	test("epoch parses to 1970-01-01", () => {
		const parsed = parseCorrelationId(mintCorrelationId(0));
		expect(parsed!.mintedAtMs).toBe(0);
		expect(parsed!.mintedAtIso).toBe("1970-01-01T00:00:00.000Z");
	});

	test("returns the random suffix separately from the time part", () => {
		const id = mintCorrelationId(1000);
		const parsed = parseCorrelationId(id);
		expect(parsed!.randomSuffix).toBe(id.slice(-4));
		expect(parsed!.randomSuffix).toMatch(/^[0-9a-z]{4}$/);
	});

	test("echoes the input id", () => {
		const id = mintCorrelationId(1000);
		expect(parseCorrelationId(id)!.correlationId).toBe(id);
	});

	test("returns null for malformed input", () => {
		expect(parseCorrelationId("")).toBeNull();
		expect(parseCorrelationId("corr_nope")).toBeNull();
		expect(parseCorrelationId("corr_00000000A_0000")).toBeNull();
		expect(parseCorrelationId("550e8400-e29b-41d4-a716-446655440000")).toBeNull();
	});
});

describe("ordering and uniqueness smoke", () => {
	test("increasing timestamps sort lexicographically", () => {
		const base = 1761772800000;
		const ids = [0, 1, 2, 1000, 3600000].map((dt) => mintCorrelationId(base + dt));
		expect([...ids].sort()).toEqual(ids);
	});

	test("distinct timestamps mint distinct ids", () => {
		const base = 1761772800000;
		const ids = new Set(Array.from({ length: 200 }, (_, i) => mintCorrelationId(base + i)));
		expect(ids.size).toBe(200);
	});

	test("same-millisecond mints draw fresh entropy", () => {
		const suffixes = new Set(
			Array.from({ length: 20 }, () => mintCorrelationId(1761772800000).slice(-4)),
		);
		expect(suffixes.size).toBeGreaterThan(1);
	});

	test("200 mints are all valid", () => {
		for (let i = 0; i < 200; i++) {
			expect(isCorrelationId(mintCorrelationId())).toBe(true);
		}
	});
});
