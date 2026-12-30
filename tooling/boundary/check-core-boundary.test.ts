// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { extractSpecifiers } from "./check-core-boundary.ts";

const specifiers = (text: string) => extractSpecifiers(text).map((found) => found.specifier);

describe("extractSpecifiers", () => {
	test("finds an import whose comment holds a quote, backtick or semicolon", () => {
		for (const comment of [
			"// the host's entry",
			"// first; then second",
			"// see `omp`",
			'/* the "omp" host; */',
		]) {
			const text = `import {\n\tx, ${comment}\n} from "../src/host/omp.ts";\n`;
			expect(specifiers(text)).toEqual(["../src/host/omp.ts"]);
		}
	});

	test("many comment lines with no from clause are scanned without backtracking blow-up", () => {
		const comments = "// a comment line that says nothing\n/* and a block one */\n".repeat(200);
		expect(specifiers(`export function f() {\n${comments};\n}\n`)).toEqual([]);
	});
});
