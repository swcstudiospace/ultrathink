import { describe, expect, test } from "bun:test";
import { balanceDirectionalIsolates, balanceInfo, copiedPrefixCoverage, shrinkToolText } from "./compress.ts";

describe("shrinkToolText", () => {
	test("no-op under 4000 chars", () => {
		const text = "same log line\n".repeat(100);
		expect(text.length).toBeLessThan(4000);
		const out = shrinkToolText(text);
		expect(out.text).toBe(text);
		expect(out.saved).toBe(0);
		expect(out.current).toBe(out.baseline);
	});

	test("balanceInfo stray-PDI coverage skips a lone surrogate at the trim boundary", () => {
		const text = "aaaaa\ud800\u2069bbbbb";
		const info = balanceInfo(text, 5);
		expect(info.retainedOut).toBe("aaaaa");
		expect(info.retainedInput).toBe(6);
	});

	test("copiedPrefixCoverage excludes lone surrogates before a stray PDI and before copied points (F-4)", () => {
		const text = "aaaaa\ud800\u2069bbbbb";
		expect(copiedPrefixCoverage(text, 5)).toBe(6);
		expect(copiedPrefixCoverage("aa\ud800bb", 3)).toBe(3);
	});

	test("balanceInfo drops lone surrogates/Cf inside escape payloads and coverage agrees (F-4)", () => {
		const text = "aa\u001b]8;;http://x\ud800\u200bzz\u0007bb";
		const info = balanceInfo(text);
		expect(info.retainedOut).not.toContain("\ud800");
		expect(info.retainedOut).not.toContain("\u200b");
		expect(info.retainedInput).toBe(text.length - 2);
		expect(copiedPrefixCoverage(text, info.retainedOut.length)).toBe(info.retainedInput);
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

	test("pure collapse under cap discloses dropped duplicates with a consistent marker (F-1)", () => {
		const text = Array.from({ length: 300 }, () => "duplicate log line xyz").join("\n");
		const out = shrinkToolText(text, 6000, true);
		const m = out.text.match(/\n… omitted (\d+) chars …\n$/);
		expect(m).not.toBeNull();
		const head = out.text.slice(0, out.text.lastIndexOf("\n… omitted"));
		expect(Number(m?.[1] ?? -1) + head.length).toBe(text.length);
		expect(out.saved).toBeGreaterThan(0);
	});

	test("pure collapse marker counts lone surrogates dropped from retained text (F-1)", () => {
		const line = "duplicate\ud800line xyz";
		const text = Array.from({ length: 300 }, () => line).join("\n");
		const out = shrinkToolText(text, 6000, true);
		const m = out.text.match(/\n… omitted (\d+) chars …\n$/);
		expect(m).not.toBeNull();
		const head = out.text.slice(0, out.text.lastIndexOf("\n… omitted"));
		// The retained collapsed line carries one lone surrogate that balance accounting excludes from retained input.
		expect(Number(m?.[1] ?? -1) + head.length - 1).toBe(text.length);
	});

	test("head/tail marker does not double-count lone surrogates in retained slices (F-1)", () => {
		// Distinct lines (no collapse) each carrying a lone surrogate: balance drops them from the retained head/tail slices, so headTail's retainedOut accounting already counts them once; the collapse extra must be the raw delta (0 here), not the retainedInput delta.
		const text = Array.from({ length: 300 }, (_, i) => `row ${i} value\ud800 ${(i * 7919) % 10007}`).join("\n");
		const out = shrinkToolText(text, 500, true).text;
		const m = out.match(/\n… omitted (\d+) chars …\n/);
		expect(m).not.toBeNull();
		const head = out.slice(0, out.indexOf("\n… omitted"));
		const tail = out.slice(out.indexOf("\n… omitted") + (m?.[0].length ?? 0));
		expect(Number(m?.[1] ?? -1) + head.length + tail.length).toBe(text.length);
	});

	test("does not rewrite hashline source", () => {
		const body = "const value = 1;\n".repeat(2000);
		const text = `[src/index.ts#A1B2]\n${body}`;
		expect(text.length).toBeGreaterThan(6000);
		const out = shrinkToolText(text);
		expect(out.text).toBe(text);
		expect(out.saved).toBe(0);
	});

	test("repeated identical tail RI orphan cut is judged per call (F-2)", () => {
		const make = (): string => `${"a".repeat(405)}${"\u{1f1e6}\u{1f1e7}"}${"x".repeat(189)}`;
		const first = shrinkToolText(make(), 500, true).text;
		const second = shrinkToolText(make(), 500, true).text;
		expect(second).toBe(first);
		expect(second.slice(second.lastIndexOf("\n") + 1).startsWith("x")).toBe(true);
	});

	describe("cap parameter", () => {
		const varied = (lines: number): string =>
			Array.from({ length: lines }, (_, i) => `row ${i} value ${(i * 7919) % 10007}`).join("\n");

		test("custom cap keeps exactly cap chars split 60/40 around the marker", () => {
			const text = varied(300);
			expect(text.length).toBeGreaterThan(4000);
			const out = shrinkToolText(text, 500);
			const omitted = text.length - 500;
			expect(out.text).toBe(
				`${text.slice(0, 300)}\n… omitted ${omitted} chars …\n${text.slice(-200)}`,
			);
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

		test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
			"invalid cap %p falls back to the default",
			(cap) => {
				const text = varied(300);
				expect(shrinkToolText(text, cap)).toEqual(shrinkToolText(text));
			},
		);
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

	test("isolates closed before the tail cut leave no spurious tail re-openers (F-2)", () => {
		const text = "\u2066".repeat(1500) + "\u2069".repeat(1500) + "a".repeat(1000) + "b".repeat(200);
		const out = shrinkToolText(text, 500).text;
		expect(out.endsWith("b".repeat(200))).toBe(true);
	});

	test("balanceDirectionalIsolates records stray-PDI boundaries under maxLen (F-5)", () => {
		expect(balanceDirectionalIsolates("\u2066a\u2069\u2069\u2066b", 4)).toBe("\u2066a\u2069");
		const text = "\u2069" + "\u2066x\u2069".repeat(200) + "\n" + "filler line\n".repeat(100);
		const out = shrinkToolText(text, 500).text;
		const omitted = Number(out.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted).toBeGreaterThanOrEqual(0);
		expect(out.length).toBeLessThan(600);
	});
	test("headTail omitted counts stray PDIs dropped by balance in retained slices (F-1)", () => {
		// Head slice (300 of cap 500) is all stray PDIs: balance drops them from the
		// emitted output, so they count as omitted (300 PDIs + 300 a's between cuts,
		// 200 b's retained in the tail) — the claim must match omission recomputed
		// from the emitted segments.
		const text = "\u2069".repeat(300) + "a".repeat(300) + "b".repeat(300);
		const out = shrinkToolText(text, 500).text;
		const omitted = Number(out.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted).toBe(700);
		// One stray PDI inside the retained head after 299 copied chars is likewise omitted.
		const text2 = "a".repeat(299) + "\u2069".repeat(50) + "c".repeat(451);
		const out2 = shrinkToolText(text2, 500).text;
		const omitted2 = Number(out2.match(/omitted (\d+) chars/)?.[1] ?? -1);
		expect(omitted2).toBe(301);
	});

	test("balanceDirectionalIsolates stays within maxLen when a trailing PDI is trimmed (F-5)", () => {
		const out = balanceDirectionalIsolates("\u2066\u2066a\u2069", 3);
		expect(out).toBe("\u2066\u2069");
		expect(out.length).toBeLessThanOrEqual(3);
	});

	test("balanceDirectionalIsolates trim is exact at stray-PDI boundaries (F-2)", () => {
		expect(balanceDirectionalIsolates("\u2069\u2066\u2066a\u2069\u2069b", 3)).toBe("\u2066\u2069");
		expect(balanceDirectionalIsolates("\u2066a\u2069\u2069\u2066b", 3)).toBe("\u2066a\u2069");
	});
	test("balanceDirectionalIsolates recomputes closers from the retained prefix (F-3)", () => {
		for (const [text, maxLen] of [
			["\u2066\u2066a\u2069\u2069", 4],
			["\u2066a\u2069\u2069\u2066\u2066b", 3],
			["\u2069\u2066\u2066\u2066abc\u2069", 2],
			["\u2066\u2066\u2066a\u2069\u2069\u2069b", 5],
			["ab\u2066cd\u2069ef\u2066gh", 4],
			["\u2066\u2066\u2066abc\u2069\u2069\u2069", 0],
			["\u2066\u2066\u2066abc\u2069\u2069\u2069", 1],
			["\u2066".repeat(10), 0],
		] as const) {
			const out = balanceDirectionalIsolates(text, maxLen);
			expect(out.length).toBeLessThanOrEqual(maxLen);
			let depth = 0;
			for (const ch of out) {
				if (ch === "\u2066" || ch === "\u2067" || ch === "\u2068") depth += 1;
				else if (ch === "\u2069") depth -= 1;
				expect(depth).toBeGreaterThanOrEqual(0);
			}
			expect(depth).toBe(0);
		}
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
