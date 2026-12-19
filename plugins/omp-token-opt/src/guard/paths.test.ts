import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldRoots, resolvesUnder } from "./paths.ts";

let tmp = "";
let tree = "";
let roots: string[] = [];

beforeAll(() => {
	tmp = mkdtempSync(join(tmpdir(), "guard-paths-"));
	tree = join(tmp, "tree");
	mkdirSync(join(tree, "src"), { recursive: true });
	writeFileSync(join(tree, "src", "core.ts"), "x");
	roots = foldRoots([tree]);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("resolvesUnder", () => {
	test("literal, relative, and home-relative spellings under the root resolve; siblings do not", () => {
		expect(resolvesUnder(join(tree, "src/core.ts"), "/", roots)).toBe(true);
		expect(resolvesUnder("src/core.ts", tree, roots)).toBe(true);
		expect(resolvesUnder("tree/src/core.ts", tmp, roots)).toBe(true);
		expect(resolvesUnder("~/tree/src/core.ts", "/", roots, tmp)).toBe(true);
		expect(resolvesUnder(join(tmp, "tree-other/x"), "/", roots)).toBe(false);
		expect(resolvesUnder("../x", tree, roots)).toBe(false);
	});

	test("a symlink to the tree, and a dangling symlink into it, resolve under the root", () => {
		const link = join(tmp, "link");
		symlinkSync(join(tree, "src"), link);
		expect(resolvesUnder(join(link, "core.ts"), "/", roots)).toBe(true);
		const dangling = join(tmp, "dangling");
		symlinkSync(join(tree, "src", "new-file.ts"), dangling);
		expect(resolvesUnder(dangling, "/", roots)).toBe(true);
	});

	test("a root reached through a symlinked spelling is protected under both names", () => {
		const alias = join(tmp, "alias");
		symlinkSync(tree, alias);
		const viaAlias = foldRoots([alias]);
		expect(resolvesUnder(join(tree, "src/core.ts"), "/", viaAlias)).toBe(true);
		expect(resolvesUnder(join(alias, "src/core.ts"), "/", roots)).toBe(true);
	});

	test("an empty value never resolves", () => {
		expect(resolvesUnder("", tree, roots)).toBe(false);
		expect(resolvesUnder('""', tree, roots)).toBe(false);
	});
});
