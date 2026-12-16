import { describe, expect, test } from "bun:test";
import { shrinkToolText } from "./compress.ts";

describe("flag-off escape-aware cuts (F-1)", () => {
	test("head cut inside a long OSC string does not emit its payload suffix", () => {
		const payload = "P".repeat(2000);
		const text = `${"a".repeat(250)}\x1b]8;;http://example/${payload}\x07${"b".repeat(2000)}`;
		const out = shrinkToolText(text, 500).text;
		expect(out).not.toContain(payload.slice(100));
		expect(out).not.toContain("http://example/");
	});

	test("tail cut inside a long OSC string does not emit its payload suffix", () => {
		const payload = "Q".repeat(2000);
		const text = `${"a".repeat(2000)}\x1b]8;;http://example/${payload}\x07${"b".repeat(250)}`;
		const out = shrinkToolText(text, 500, true).text;
		expect(out).not.toContain(payload.slice(100));
		expect(out).not.toContain("http://example/");
	});
});
