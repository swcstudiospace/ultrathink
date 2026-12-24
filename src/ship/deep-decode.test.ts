// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	base32Decode,
	base64Decode,
	escapeDecode,
	findDeepSecret,
	hexDecode,
	reverseText,
	rot13,
} from "./deep-decode.ts";

const CREDENTIAL = "wJalrXUtnFEMI7MDENGbPxRfiCY";
const base64 = (text: string): string => Buffer.from(text).toString("base64");
const hex = (text: string): string => Buffer.from(text).toString("hex");
const percent = (text: string): string =>
	[...text].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
const base32 = (text: string): string => {
	const bits = [...Buffer.from(text)].map((byte) => byte.toString(2).padStart(8, "0")).join("");
	return (bits.match(/.{1,5}/g) ?? [])
		.map((group) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[Number.parseInt(group.padEnd(5, "0"), 2)])
		.join("");
};
const soon = (): number => Date.now() + 30_000;
/** Real source text: thousands of words with accidental hex, base64 and base32 in them. */
const SOURCE = readFileSync(join(import.meta.dir, "state.ts"), "utf8");

describe("the decoders", () => {
	test("each reads what its encoder prints", () => {
		expect(base64Decode(base64("plain text"))).toBe("plain text");
		expect(hexDecode(hex("plain text"))).toBe("plain text");
		expect(base32Decode(base32("plain text"))).toBe("plain text");
		expect(escapeDecode(percent("plain text"))).toBe("plain text");
		expect(escapeDecode("&#65;&#x42;\\x43\\u{44}\\u0045\uFF26")).toBe("ABCDEF");
		expect(rot13(rot13("Plain Text"))).toBe("Plain Text");
		expect(reverseText("abc")).toBe("cba");
	});

	test("text that is no encoding stays as it is", () => {
		expect(base32Decode("values")).toBe("values");
		expect(escapeDecode("&#99999999999;\\u{ffffffff}")).toBe("&#99999999999;\\u{ffffffff}");
	});
});

describe("findDeepSecret", () => {
	test("finds a credential under nine layers of mixed encodings in ordinary source", async () => {
		const layers = [base64, hex, reverseText, base32, rot13, base64, percent, base64, hex];
		const buried = layers.reduce((text, encode) => encode(text), CREDENTIAL);
		const text = `${SOURCE}\nconst key = "${buried}";\n`;
		expect(await findDeepSecret(text, [CREDENTIAL], soon())).toBe("leak");
		// CPU-bound for several seconds; a preload's default budget only reaches the first file.
	}, 30_000);

	test("finds a credential split into pieces that are encoded differently", async () => {
		const pieces = [
			base64(base64(base64(CREDENTIAL.slice(0, 9)))),
			hex(base32(hex(CREDENTIAL.slice(9, 18)))),
			reverseText(base64(hex(base64(CREDENTIAL.slice(18))))),
		];
		for (const order of [pieces, [...pieces].reverse()]) {
			const text = order.map((piece, i) => `const part${i} = "${piece}";`).join("\n");
			expect(await findDeepSecret(text, [CREDENTIAL], soon())).toBe("leak");
		}
	});

	test("finds a short stored value and one that contains spaces", async () => {
		const text = (value: string) => `const v = "${base64(hex(base64(hex(value))))}";`;
		expect(await findDeepSecret(text("q7#z"), ["q7#z"], soon())).toBe("leak");
		const phrase = "correct horse battery staple";
		expect(await findDeepSecret(text(phrase), [phrase], soon())).toBe("leak");
	});

	test("reads real source to the end on a host with many short stored values", async () => {
		const secrets = Array.from(
			{ length: 400 },
			(_, i) => `${(i * 7919 + 104729).toString(36)}#${i}`,
		);
		expect(await findDeepSecret(SOURCE, [CREDENTIAL, ...secrets], soon())).toBe("clean");
	});

	test("never calls a search clean that it could not finish", async () => {
		expect(await findDeepSecret(SOURCE, [CREDENTIAL], Date.now() - 1)).toBe("unfinished");
		expect(await findDeepSecret(SOURCE, [CREDENTIAL], soon(), 1_000)).toBe("unfinished");
	});
});
