import { describe, expect, test } from "bun:test";
import { BLOB_MIN_CHARS, elideBlobs } from "./elide.ts";

function b64(chars: number, seed = 7): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let state = seed;
	let out = "";
	for (let i = 0; i < chars; i += 1) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		out += alphabet[(state >>> 16) % alphabet.length];
	}
	return out;
}

function wrap(text: string, width: number): string {
	const rows: string[] = [];
	for (let i = 0; i < text.length; i += width) rows.push(text.slice(i, i + width));
	return rows.join("\n");
}

describe("elideBlobs", () => {
	test("a single-line blob becomes one marker that names its line, and the rest of the line stays", () => {
		const blob = b64(1200);
		const text = `header\ndata=${blob} trailer\nfooter`;
		const r = elideBlobs(text, () => "blob:k1");
		expect(r.count).toBe(1);
		expect(r.text).toBe(
			"header\ndata=[token-opt: blob of 1200 chars elided; read_span path=blob:k1 start=2 end=2] trailer\nfooter",
		);
		expect(text.split("\n")[1]).toContain(blob);
	});

	test("a wrapped dump longer than one read_span splits into span-sized markers that cover every line", () => {
		const body = wrap(b64(64 * 300), 64);
		const text = `-----BEGIN-----\n${body}\n-----END-----`;
		const r = elideBlobs(text, () => "blob:k2");
		expect(r.count).toBe(1);
		expect(r.text).toBe(
			[
				"-----BEGIN-----",
				"[token-opt: blob of 5888 chars elided; read_span path=blob:k2 start=2 end=93]",
				"[token-opt: blob of 5888 chars elided; read_span path=blob:k2 start=94 end=185]",
				"[token-opt: blob of 5888 chars elided; read_span path=blob:k2 start=186 end=277]",
				"[token-opt: blob of 1536 chars elided; read_span path=blob:k2 start=278 end=301]",
				"-----END-----",
			].join("\n"),
		);
		const lines = text.split("\n");
		const spans = [...r.text.matchAll(/start=(\d+) end=(\d+)\]/g)].map((m) =>
			lines.slice(Number(m[1]) - 1, Number(m[2])).join("\n"),
		);
		for (const span of spans) expect(span.length).toBeLessThanOrEqual(6000);
		expect(spans.join("\n")).toBe(body);
	});

	test("hex runs are elided and the key is requested once for several blobs", () => {
		const hex = "0123456789abcdef".repeat(40);
		let calls = 0;
		const r = elideBlobs(`a ${hex}\nb ${hex}`, () => {
			calls += 1;
			return "blob:k3";
		});
		expect(r.count).toBe(2);
		expect(calls).toBe(1);
		expect(r.text).not.toContain(hex);
	});

	test("short runs, separator lines, prose and two-line near misses come back unchanged", () => {
		const cases = [
			b64(BLOB_MIN_CHARS - 1),
			"-".repeat(900),
			"=".repeat(900),
			"word ".repeat(300),
			`${b64(60)}\n${b64(60)}\nplain line`,
		];
		for (const text of cases) {
			const r = elideBlobs(text, () => {
				throw new Error("key must not be requested without a blob");
			});
			expect(r).toEqual({ text, count: 0 });
		}
	});
});
