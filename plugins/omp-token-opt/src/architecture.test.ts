/**
 * The core must stay host-free so another host binding can run it. These checks read source text, because the property is
 * about what the files name, not how they behave.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = new URL(".", import.meta.url).pathname;

function source(relative: string): string {
	return readFileSync(join(SRC, relative), "utf8");
}

/** An import or dynamic import of the omp binding, by any relative spelling. */
const OMP_BINDING_IMPORT = /["'`][^"'`\n]*(?:\.\/|\/)omp(?:\.ts)?["'`]/;

describe("host-free core", () => {
	for (const file of ["core.ts", "host/types.ts"]) {
		describe(file, () => {
			const text = source(file);

			test("does not import the omp binding", () => {
				expect(text).not.toMatch(OMP_BINDING_IMPORT);
			});

			test("does not name PiLike", () => {
				expect(text).not.toMatch(/\bPiLike\b/);
			});

			test("has no omp home-directory path", () => {
				expect(text).not.toContain("~/.omp");
				expect(text).not.toMatch(/["'`]\.omp["'`]/);
			});
		});
	}

	test("core.ts does not reach the host except through its Host argument", () => {
		const text = source("core.ts");
		expect(text).not.toMatch(/\bpi\./);
		expect(text).not.toMatch(/from\s+["']\.\/index\.ts["']/);
	});

	test("host/types.ts uses no host's vocabulary", () => {
		const text = source("host/types.ts");
		expect(text).not.toMatch(/\bomp\b/i);
		expect(text).not.toMatch(/\bpi\b/i);
	});

	test("only the entry point imports the omp binding", () => {
		const files = [
			...readdirSync(SRC).filter((name) => name.endsWith(".ts")),
			...readdirSync(join(SRC, "host"))
				.filter((name) => name.endsWith(".ts"))
				.map((name) => `host/${name}`),
		].filter((name) => !name.endsWith(".test.ts") && name !== "index.ts");
		expect(files).toContain("core.ts");
		for (const file of files) {
			expect({ file, imports: OMP_BINDING_IMPORT.test(source(file)) }).toEqual({
				file,
				imports: false,
			});
		}
	});
});
