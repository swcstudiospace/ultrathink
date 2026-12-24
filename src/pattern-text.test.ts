// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { escapeRegExp, fillExportStars, fillPathStar } from "./pattern-text.ts";

describe("pattern text", () => {
	test("escaped text matches itself and nothing else", () => {
		for (const text of ["$cp", "a.b", String.raw`a\d`, String.raw`\\`, "[x](y)*+?{1}^|$", ""]) {
			const whole = new RegExp(`^${escapeRegExp(text)}$`);
			expect(whole.test(text), text).toBe(true);
			expect(whole.test(`${text}x`), text).toBe(false);
		}
		expect(new RegExp(`^${escapeRegExp(String.raw`a\d`)}$`).test("a1")).toBe(false);
	});

	test("a paths target takes the match at its first star, as plain text", () => {
		expect(fillPathStar("./src/*", "util/a")).toBe("./src/util/a");
		expect(fillPathStar("./src/*/x*.ts", "a")).toBe("./src/a/x*.ts");
		expect(fillPathStar("./src/index.ts", "a")).toBe("./src/index.ts");
		expect(fillPathStar("./src/*.ts", "$&$'")).toBe("./src/$&$'.ts");
	});

	test("an exports target takes the match at every star, as plain text", () => {
		expect(fillExportStars("./dist/*/*.js", "a")).toBe("./dist/a/a.js");
		expect(fillExportStars("./dist/*.js", "$&")).toBe("./dist/$&.js");
		expect(fillExportStars("./index.js", "a")).toBe("./index.js");
	});
});
