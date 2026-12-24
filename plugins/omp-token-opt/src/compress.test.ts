import { describe, expect, test } from "bun:test";
import { balanceDirectionalIsolates, headTail, shrinkToolText } from "./compress.ts";

describe("shrinkToolText", () => {
	test("no-op under 4000 chars", () => {
		const text = "same log line\n".repeat(100);
		expect(text.length).toBeLessThan(4000);
		const out = shrinkToolText(text);
		expect(out.text).toBe(text);
		expect(out.saved).toBe(0);
		expect(out.current).toBe(out.baseline);
	});

	test("reduces a 20k repeated-log blob", () => {
		const blob = "ERROR connection reset by peer\n".repeat(700);
		expect(blob.length).toBeGreaterThan(20_000);
		const out = shrinkToolText(blob);
		expect(out.text.length).toBeLessThan(blob.length);
		expect(out.saved).toBeGreaterThan(0);
		expect(out.saved).toBe(out.baseline - out.current);
		expect(out.text).toContain("×");
	});

	test("does not rewrite hashline source", () => {
		const body = "const value = 1;\n".repeat(2000);
		const text = `[src/index.ts#A1B2]\n${body}`;
		expect(text.length).toBeGreaterThan(6000);
		const out = shrinkToolText(text);
		expect(out.text).toBe(text);
		expect(out.saved).toBe(0);
	});

	describe("cap parameter", () => {
		const varied = (lines: number): string =>
			Array.from({ length: lines }, (_, i) => `row ${i} value ${(i * 7919) % 10007}`).join("\n");

		test("custom cap keeps output within cap including the marker (F-2)", () => {
			const text = varied(300);
			expect(text.length).toBeGreaterThan(4000);
			const out = shrinkToolText(text, 500);
			expect(out.text.length).toBeLessThanOrEqual(500);
			expect(out.text).toContain("\n… omitted ");
			expect(out.text.startsWith(text.slice(0, 10))).toBe(true);
			expect(out.saved).toBe(out.baseline - out.current);
			expect(out.saved).toBeGreaterThan(0);
		});

		test("custom cap changes the truncation relative to the default", () => {
			const text = varied(300);
			expect(shrinkToolText(text, 500).text).not.toBe(shrinkToolText(text).text);
		});

		test("cap larger than the text leaves it unchanged", () => {
			const text = varied(300);
			const out = shrinkToolText(text, 100_000);
			expect(out.text).toBe(text);
			expect(out.saved).toBe(0);
		});

		test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
			"invalid cap %p falls back to the default",
			(cap) => {
				const text = varied(300);
				expect(shrinkToolText(text, cap)).toEqual(shrinkToolText(text));
			},
		);

		test("fractional cap floors instead of falling back (F-7)", () => {
			const text = varied(300);
			const out = shrinkToolText(text, 500.9);
			expect(out.text.length).toBeLessThanOrEqual(500);
			expect(out.text).toContain("… omitted");
		});
	});

	test("isolate-heavy text stays within cap at head and tail cuts (F-1)", () => {
		const text = "\u2066".repeat(10_000) + "\n" + "filler line\n".repeat(100);
		const out = shrinkToolText(text, 500).text;
		expect(out.length).toBeLessThan(600);
		const omitted = Number(out.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted).toBeGreaterThanOrEqual(0);
		const head = out.split("\n… omitted")[0] ?? "";
		const tail = out.slice(out.lastIndexOf("\n") + 1);
		const bal = (s: string) =>
			(s.match(/[\u2066\u2067\u2068]/g) ?? []).length === (s.match(/\u2069/g) ?? []).length;
		expect(bal(head)).toBe(true);
		expect(bal(tail)).toBe(true);
	});

	test("balanceDirectionalIsolates records stray-PDI boundaries under maxLen (F-5)", () => {
		expect(balanceDirectionalIsolates("\u2066a\u2069\u2069\u2066b", 4)).toBe("\u2066a\u2069");
		const text = "\u2069" + "\u2066x\u2069".repeat(200) + "\n" + "filler line\n".repeat(100);
		const out = shrinkToolText(text, 500).text;
		const omitted = Number(out.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted).toBeGreaterThanOrEqual(0);
		expect(out.length).toBeLessThan(600);
	});
	test("headTail omitted does not count stray PDIs dropped by balance in retained slices (F-3)", () => {
		// Head slice (300 of cap 500) is all stray PDIs: balance drops them, but they were
		// retained-range chars, not cut chars - omitted is only the 300 a's between cuts.
		const text = "\u2069".repeat(300) + "a".repeat(300) + "b".repeat(300);
		const out = shrinkToolText(text, 500).text;
		const omitted = Number(out.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted).toBe(417);
		// One stray PDI inside the retained head after 299 copied chars is likewise not omitted.
		const text2 = "a".repeat(299) + "\u2069".repeat(50) + "c".repeat(451);
		const out2 = shrinkToolText(text2, 500).text;
		const omitted2 = Number(out2.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted2).toBe(317);
	});

	test("balanceDirectionalIsolates stays within maxLen when a trailing PDI is trimmed (F-5)", () => {
		const out = balanceDirectionalIsolates("\u2066\u2066a\u2069", 3);
		expect(out).toBe("\u2066\u2069");
		expect(out.length).toBeLessThanOrEqual(3);
	});

	test("headTail respects non-positive and tiny caps (F-4)", () => {
		const text = "x".repeat(10000);
		expect(headTail(text, 0)).toBe("");
		expect(headTail(text, -1)).toBe("");
		expect(headTail(text, 5)).toBe("xxxxx");
		expect(headTail(text, 5).length).toBeLessThanOrEqual(5);
	});

	test("headTail floors fractional caps and keeps a marker below the full-marker length (F-7)", () => {
		const text = "x".repeat(10000);
		const fractional = headTail(text, 100.9);
		expect(fractional.length).toBeLessThanOrEqual(100);
		expect(fractional).toContain("… omitted");
		// Cap 20 is below the full marker (23 chars for a 5-digit count) but fits the compact one.
		const small = headTail(text, 20);
		expect(small.length).toBeLessThanOrEqual(20);
		expect(small).toContain("… omitted");
		expect(headTail(text, 0.5)).toBe("");
	});

	test("headTail output never exceeds cap for marker-sized caps (F-2)", () => {
		const text = "x".repeat(10000);
		for (const cap of [30, 100, 500, 6000]) {
			expect(headTail(text, cap).length).toBeLessThanOrEqual(cap);
		}
		expect(headTail(text, 100)).toContain("… omitted");
	});

	test("a cap below 4000 applies to results shorter than 4000 chars", () => {
		const text = Array.from({ length: 150 }, (_, i) => `row ${i} value ${(i * 7919) % 10007}`).join(
			"\n",
		);
		expect(text.length).toBeGreaterThan(1200);
		expect(text.length).toBeLessThan(4000);
		expect(shrinkToolText(text).saved).toBe(0);
		const out = shrinkToolText(text, 1200);
		expect(out.text).toContain("… omitted");
		expect(out.saved).toBeGreaterThan(0);
	});
});
