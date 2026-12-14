// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { extractErrors, normaliseSignature, trexErrorId } from "./errors.ts";

describe("trex stable error IDs", () => {
	test("the same error keeps the same ID across rounds", () => {
		const command = ["bun", "test"] as const;
		const a = extractErrors("error: expected total 1 to be 2 (src/pay.ts:12)", command);
		const b = extractErrors("error: expected total 1 to be 2 (src/pay.ts:12)", command);
		expect(a).toHaveLength(1);
		expect(a[0]!.id).toBe(b[0]!.id);
		expect(a[0]!.id).toMatch(/^trex-[0-9a-f]{16}$/);
	});

	test("volatile output (timestamps, hex, durations) normalises to the same ID", () => {
		const command = ["bun", "test"] as const;
		const a = extractErrors(
			"2026-12-11T01:02:03.123Z error: boom at 0xdeadbeef after 412ms (src/pay.ts:12)",
			command,
		);
		const b = extractErrors(
			"2026-12-11T04:55:59.999Z error: boom at 0x1234abcd after 9ms (src/pay.ts:12)",
			command,
		);
		expect(a[0]!.id).toBe(b[0]!.id);
	});

	test("a different file or command changes the ID", () => {
		const base = trexErrorId(normaliseSignature("error: boom"), "src/a.ts", "bun test");
		expect(trexErrorId(normaliseSignature("error: boom"), "src/b.ts", "bun test")).not.toBe(base);
		expect(trexErrorId(normaliseSignature("error: boom"), "src/a.ts", "bun run x")).not.toBe(base);
	});

	test("a line-number shift keeps the same ID (recurrence after fixer edits)", () => {
		const command = ["bun", "test"] as const;
		const a = extractErrors("error: expected total 1 to be 2 (src/pay.ts:12:3)", command);
		const b = extractErrors("error: expected total 1 to be 2 (src/pay.ts:13:1)", command);
		expect(a[0]!.id).toBe(b[0]!.id);
		expect(a[0]!.signature).not.toContain(":12");
	});

	test("identical lines dedup into one grouped error with an occurrence count", () => {
		const grouped = extractErrors(
			"error: same failure (src/a.ts:1)\nerror: same failure (src/a.ts:1)\nnoise line\nerror: other failure (src/b.ts:2)",
			["bun", "test"],
		);
		expect(grouped).toHaveLength(2);
		expect(grouped[0]!.occurrences).toBe(2);
	});
});
