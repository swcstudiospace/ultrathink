// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
	name?: string;
	private?: boolean;
	publishConfig?: { access?: string };
	bin?: Record<string, string>;
	files?: string[];
};

describe("package.json publish metadata", () => {
	test("is the public scoped CLI package", () => {
		expect(pkg.name).toBe("@swcstudio/ultrathink-cli");
		expect(pkg.private ?? false).toBe(false);
		expect(pkg.publishConfig?.access).toBe("public");
	});

	test("every bin target exists and is executable", () => {
		const bin = pkg.bin ?? {};
		expect(Object.keys(bin).sort()).toEqual(["ultrathink", "ultrathink-mcp", "ultrathink-review"]);
		for (const target of Object.values(bin)) {
			const path = join(ROOT, target);
			expect(existsSync(path)).toBe(true);
			expect(statSync(path).mode & 0o111).not.toBe(0);
		}
	});

	test("every files entry exists", () => {
		expect(pkg.files?.length).toBeGreaterThan(0);
		for (const entry of pkg.files ?? []) {
			expect(existsSync(join(ROOT, entry))).toBe(true);
		}
	});

	test("bin/ultrathink shim lands on the CLI flow", () => {
		const shim = readFileSync(join(ROOT, "bin/ultrathink"), "utf8");
		expect(shim).toContain("src/uplift/commands.ts");
	});
});
