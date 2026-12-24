// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPagePrompt, buildWiki, sanitizeBody } from "./build.ts";
import { parseWikiArgs, runWikiCli } from "./cli.ts";
import { pageFileName, parsePageHeader, renderIndex, renderPage } from "./page.ts";
import {
	importersByModule,
	isWikiSource,
	listSourceFiles,
	planModules,
	type SourceFile,
	sourcesHash,
} from "./plan.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "openwiki-"));
	roots.push(root);
	return root;
}

function git(root: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd: root,
		stdio: "pipe",
	});
}

function commit(root: string, files: Record<string, string | null>): void {
	for (const [path, text] of Object.entries(files)) {
		if (text === null) rmSync(join(root, path));
		else {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
	}
	git(root, "add", "-A");
	git(root, "commit", "-qm", "change");
}

function repo(files: Record<string, string>): string {
	const root = scratch();
	git(root, "init", "-q");
	commit(root, files);
	return root;
}

const file = (path: string, bytes: number, digest = "d"): SourceFile => ({ path, bytes, digest });

const echo = async (_system: string, user: string): Promise<string> =>
	`Covers ${user.split("\n")[0]}.`;

describe("plan", () => {
	test("documents source and workflows, not tests, fixtures, vendored or generated files", () => {
		expect(isWikiSource("src/a.ts")).toBe(true);
		expect(isWikiSource(".github/workflows/ci.yml")).toBe(true);
		for (const path of [
			"src/a.test.ts",
			"test/a.ts",
			"src/fixtures/a.ts",
			"vendor/a.go",
			"db/Migrations/001.cs",
			"a.min.js",
			"README.md",
			"config.yml",
		])
			expect(isWikiSource(path)).toBe(false);
	});

	test("splits a big directory by sizeable subdirectory and folds the small ones", () => {
		const pages = planModules(
			[file("src/a.ts", 10), file("src/big/a.ts", 90), file("src/small/a.ts", 5)],
			100,
			50,
		);
		expect(pages.map((page) => [page.key, page.files.map((f) => f.path)])).toEqual([
			["src", ["src/a.ts", "src/small/a.ts"]],
			["src/big", ["src/big/a.ts"]],
		]);
	});

	test("splits oversized content into numbered pages and slices a file bigger than a page", () => {
		const pages = planModules([file("lib/a.ts", 250), file("lib/b.ts", 60)], 100);
		expect(pages.map((page) => page.key)).toEqual([
			"lib (1/4)",
			"lib (2/4)",
			"lib (3/4)",
			"lib (4/4)",
		]);
		expect(pages.every((page) => page.area === "lib")).toBe(true);
		expect(pages.flatMap((page) => page.files.map((f) => f.slice?.count ?? 1))).toEqual([
			3, 3, 3, 1,
		]);
	});

	test("the slices of a file together carry every line of it", () => {
		const text = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
		const sent = planModules([file("lib/a.ts", 250)], 100)
			.map((page) => buildPagePrompt(page, () => text))
			.join("\n");
		for (let i = 0; i < 10; i++) expect(sent).toContain(`line ${i}`);
	});

	test("slices a file of one very long line without losing or emptying a slice", () => {
		const text = "x".repeat(299);
		const bodies = planModules([file("lib/a.ts", 299)], 100).map(
			(page) => buildPagePrompt(page, () => text, "f").split("\n")[3],
		);
		expect(bodies.every((body) => (body?.length ?? 0) > 0 && (body?.length ?? 0) <= 100)).toBe(
			true,
		);
		expect(bodies.join("")).toBe(text);
	});

	test("orders numbered pages numerically", () => {
		const keys = planModules([file("lib/a.ts", 1200)], 100).map((page) => page.key);
		expect(keys.slice(0, 3)).toEqual(["lib (1/12)", "lib (2/12)", "lib (3/12)"]);
	});

	test("the source hash follows content, membership and the prompt version", () => {
		const [page] = planModules([file("lib/a.ts", 1, "one")]);
		const [edited] = planModules([file("lib/a.ts", 1, "two")]);
		if (page === undefined || edited === undefined) throw new Error("no page");
		expect(sourcesHash(page, "v1")).not.toBe(sourcesHash(edited, "v1"));
		expect(sourcesHash(page, "v1")).not.toBe(sourcesHash(page, "v2"));
	});

	test("finds who imports an area through relative paths", () => {
		const sources: Record<string, string> = {
			"lib/a.ts": "export const a = 1;",
			"lib/index.ts": 'export * from "./a.ts";',
			"app/main.ts": 'import { a } from "../lib";\nawait import("../lib/a");',
		};
		const pages = planModules(Object.keys(sources).map((path) => file(path, 1)));
		const importers = importersByModule(pages, (path) => sources[path] ?? "");
		expect(importers.get("lib")).toEqual(["app/main.ts"]);
		expect(importers.has("app")).toBe(false);
	});

	test("hashes the bytes on disk, so an uncommitted edit counts", () => {
		const root = repo({ "src/a.ts": "one" });
		const before = listSourceFiles(root)[0]?.digest;
		writeFileSync(join(root, "src/a.ts"), "two");
		expect(listSourceFiles(root)[0]?.digest).not.toBe(before);
	});

	test("lists tracked files only", () => {
		const root = repo({ "src/a.ts": "export {};" });
		writeFileSync(join(root, "src/untracked.ts"), "export {};");
		expect(listSourceFiles(root).map((f) => f.path)).toEqual(["src/a.ts"]);
	});
});

describe("page", () => {
	test("round-trips its header, even with a comment terminator in a path", () => {
		const header = { module: "a-->b", sourcesHash: "h", sourceSha: "s", sources: ["a--!>b/c.ts"] };
		const page = renderPage(header, "Body.", ["x.ts"]);
		expect(parsePageHeader(page)).toEqual(header);
		expect(page.split("\n")[0]?.indexOf(">")).toBe((page.split("\n")[0]?.length ?? 0) - 1);
		expect(page).toContain("## Used by\n\n- `x.ts`");
		expect(parsePageHeader("# just markdown\n")).toBeNull();
	});

	test("names pages without hidden or nested files", () => {
		expect(pageFileName("(root)")).toBe("_root.md");
		expect(pageFileName(".github")).toBe("_github.md");
		expect(pageFileName("src/ship (1/2)")).toBe("src--ship__1--2_.md");
	});

	test("indexes each page by its first sentence", () => {
		expect(renderIndex([{ module: "lib", page: "\nDoes a thing.\n\n## Interface" }])).toContain(
			"- [lib](pages/lib.md): Does a thing.",
		);
	});
});

describe("sanitizeBody", () => {
	test("drops comments, quotes HTML as code and removes link targets", () => {
		const out = sanitizeBody(
			"See [the docs](https://evil.example/x) <!-- hidden --> <img src=x> at https://evil.example/y",
		);
		expect(out).toBe("See the docs  `<img src=x>` at [link removed]");
		expect(sanitizeBody("a <!-- never closed")).toBe("a");
	});
});

describe("buildWiki", () => {
	const page = (out: string, key: string): string =>
		readFileSync(join(out, "pages", pageFileName(key)), "utf8");

	test("writes once, rewrites only what changed, and removes pages of deleted code", async () => {
		const root = repo({ "lib/a.ts": "export const a = 1;", "app/b.ts": "export const b = 1;" });
		const out = scratch();
		const first = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(first.written.sort()).toEqual(["app", "lib"]);
		expect(page(out, "lib")).toContain("Covers Module: lib.");
		expect(readFileSync(join(out, "index.md"), "utf8")).toContain("pages/lib.md");

		const again = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(again.written).toEqual([]);

		commit(root, { "lib/a.ts": "export const a = 2;", "app/b.ts": null });
		const third = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(third.written).toEqual(["lib"]);
		expect(third.removed).toEqual(["app.md"]);
		expect(existsSync(join(out, "pages", "app.md"))).toBe(false);
	});

	test("a capped run writes the most recently changed code first and defers the rest", async () => {
		const root = repo({ "alpha/a.ts": "1", "zeta/z.ts": "1" });
		commit(root, { "zeta/z.ts": "2" });
		const report = await buildWiki({
			repoRoot: root,
			outDir: scratch(),
			complete: echo,
			maxPages: 1,
		});
		expect(report.written).toEqual(["zeta"]);
		expect(report.deferred).toEqual(["alpha"]);
	});

	test("stops after three failures in a row and keeps the old page", async () => {
		const root = repo({ "a/x.ts": "1", "b/x.ts": "1", "c/x.ts": "1", "d/x.ts": "1" });
		let calls = 0;
		const report = await buildWiki({
			repoRoot: root,
			outDir: scratch(),
			complete: async () => {
				calls++;
				throw new Error("out of allowance");
			},
		});
		expect(calls).toBe(3);
		expect(report.failed).toHaveLength(3);
		expect(report.deferred).toHaveLength(1);
	});

	test("a dry run writes nothing and calls no model", async () => {
		const out = join(scratch(), "wiki");
		const report = await buildWiki({
			repoRoot: repo({ "lib/a.ts": "1" }),
			outDir: out,
			complete: async () => {
				throw new Error("must not be called");
			},
			dryRun: true,
		});
		expect(report.written).toEqual(["lib"]);
		expect(existsSync(out)).toBe(false);
	});
});

describe("cli", () => {
	test("rejects missing and malformed options", () => {
		expect(parseWikiArgs([])).toEqual({ error: "--out is required" });
		expect(parseWikiArgs(["--out"])).toEqual({ error: "--out needs a value" });
		expect(parseWikiArgs(["--out", "x", "--max-pages", "0"])).toHaveProperty("error");
		expect(parseWikiArgs(["--nope", "1"])).toEqual({ error: "unknown option --nope" });
	});

	test("exits 2 on bad usage, 1 when a page fails and 0 otherwise", async () => {
		const root = repo({ "lib/a.ts": "1" });
		const lines: string[] = [];
		const print = (line: string): void => void lines.push(line);
		const args = ["--repo", root, "--out", scratch()];
		expect(await runWikiCli([], print, echo)).toBe(2);
		expect(await runWikiCli(args, print, async () => "")).toBe(1);
		expect(await runWikiCli(args, print, echo)).toBe(0);
		expect(await runWikiCli(["--repo", scratch(), "--out", scratch()], print, echo)).toBe(3);
		expect(lines.join("\n")).toContain("wrote lib");
	});
});
