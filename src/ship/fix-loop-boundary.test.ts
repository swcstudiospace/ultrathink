// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Every module a file pulls in at run time (type-only imports are erased), and the packages they name. */
function runtimeImports(entry: string): { files: Set<string>; packages: Set<string> } {
	const scanner = new Bun.Transpiler({ loader: "ts" });
	const files = new Set<string>();
	const packages = new Set<string>();
	const pending = [entry];
	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (files.has(file) || !existsSync(file)) continue;
		files.add(file);
		for (const { path } of scanner.scanImports(readFileSync(file, "utf8"))) {
			if (path.startsWith(".")) pending.push(resolve(dirname(file), path));
			else if (!path.startsWith("node:") && !path.startsWith("bun:") && path !== "bun") {
				packages.add(path);
			}
		}
	}
	return { files, packages };
}

describe("the no-install boundary", () => {
	test("the local ship CLI reaches no npm package, so a plugin install needs no bun install", () => {
		const { files, packages } = runtimeImports(resolve(import.meta.dir, "cli.ts"));
		expect(files.has(resolve(import.meta.dir, "fix-loop-rules.ts"))).toBe(true);
		expect([...packages]).toEqual([]);
	});

	test("the CI driver does reach XState, so the scan can see it", () => {
		const { packages } = runtimeImports(resolve(import.meta.dir, "muse-fix-machine.ts"));
		expect([...packages]).toEqual(["xstate"]);
	});
});
