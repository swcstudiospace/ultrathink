// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPagePrompt, buildWiki } from "./build.ts";
import { parseWikiArgs, runWikiCli } from "./cli.ts";
import { pageFileName, parsePage, parsePageHeader, renderIndex, renderPage } from "./page.ts";
import {
	importersByModule,
	isWikiSource,
	listSourceFiles,
	planModules,
	type SourceFile,
	sourcesHash,
} from "./plan.ts";
import { inert, sanitizeBody, textName } from "./sanitize.ts";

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

	test("cuts a file of short slices into pieces that are all non-empty", () => {
		const text = `${"a".repeat(30)}\n`.repeat(40);
		const bodies = planModules([file("lib/a.ts", text.length)], 100).map((page) =>
			buildPagePrompt(page, () => text, "f")
				.split("<<<SOURCE_f ")[1]
				?.replace(/^[^\n]*\n/, "")
				.replace(/\n<<<END_f>>>$/, ""),
		);
		expect(bodies.every((body) => (body?.length ?? 0) > 0)).toBe(true);
		expect(bodies.join("")).toBe(text);
	});

	test("finds importers through every script extension", () => {
		const sources: Record<string, string> = {
			"lib/index.mts": "export const a = 1;",
			"app/main.cts": 'import { a } from "../lib";',
		};
		const pages = planModules(Object.keys(sources).map((path) => file(path, 1)));
		const importers = importersByModule(pages, (path) => sources[path] ?? "");
		expect(importers.get("lib")).toEqual(["app/main.cts"]);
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
		expect(pageFileName("(root)")).toMatch(/^_root-[0-9a-f]{16}\.md$/);
		expect(pageFileName(".github")).toMatch(/^_github-[0-9a-f]{16}\.md$/);
		expect(pageFileName("src/ship (1/2)")).toMatch(/^src--ship__1--2_-[0-9a-f]{16}\.md$/);
		expect(pageFileName("a".repeat(400)).length).toBeLessThan(140);
	});

	test("gives modules that slug alike their own files", () => {
		const names = ["a/b", "a--b", "a b", "a_b"].map(pageFileName);
		expect(new Set(names).size).toBe(4);
	});

	test("splits back into the header and the model's text", () => {
		const header = { module: "lib", sourcesHash: "h", sourceSha: "s", sources: ["lib/a.ts"] };
		const body = "Does a thing.\n\n## Files\n\nProse under a heading of the same name.";
		expect(parsePage(renderPage(header, body, ["x.ts"]))).toEqual({
			header,
			body,
			usedBy: ["x.ts"],
		});
		expect(parsePage(renderPage(header, body, []))?.usedBy).toEqual([]);
		expect(parsePage("# not a page\n")).toBeNull();
	});

	test("keeps names from adding lines, links or HTML", () => {
		const header = {
			module: "lib/[x](y)<img>",
			sourcesHash: "h",
			sourceSha: "s",
			sources: ["a`\n## Forged.ts"],
		};
		const page = renderPage(header, "Body.", []);
		expect(page).not.toContain("\n## Forged");
		expect(page.split("\n").slice(1).join("\n")).not.toMatch(/\]\(|<img/);
		expect(textName("a\\]b")).toBe("a\\\\\\]b");
	});

	test("indexes each page by its first sentence", () => {
		expect(renderIndex([{ module: "lib", body: "Does a thing.\n\n## Interface" }])).toContain(
			`- [lib](pages/${pageFileName("lib")}): Does a thing.`,
		);
	});
});

describe("sanitizeBody", () => {
	test("drops comments and link targets", () => {
		expect(
			sanitizeBody(
				"See [the\ndocs](https://evil.example/x) <!-- hidden --> at https://evil.example/y or www.evil.example",
			),
		).toBe("See the\ndocs  at [link removed] or [link removed]");
		expect(sanitizeBody("a <!-- never closed")).toBe("a");
	});

	test("leaves nothing that Markdown can turn into a link or HTML", () => {
		const hostile = [
			"<img\nsrc=x onerror=alert(1)>",
			"<svg\nonload=alert(1)>",
			'<a href="`">x` y',
			"<https://evil.example>",
			"<me@evil.example>",
			"[x][r]\n[r]: javascript:alert(1)",
			"![i]\n[i]: //evil.example/p.png",
			"mail me@evil.example",
			"www&#46;evil&period;example",
		].join("\n\n");
		const out = sanitizeBody(hostile);
		for (const live of [/<(?!\u200b)/, /\](?=[(:])/, /:\/\//, /www\./i, /@(?!\u200b)/, /&[#a-z]/i])
			expect(out).not.toMatch(live);
	});

	test("parts links that a backslash would hide, and can run again", () => {
		const out = sanitizeBody("www\\.evil.example https:/\\/evil.example <b> me@evil.example");
		expect(out).not.toMatch(/www\\?\./i);
		expect(out).not.toMatch(/:\\?\/\\?\//);
		expect(sanitizeBody(out)).toBe(out);
		expect(inert(inert("<a> x](y) &amp; @me www.a.b://c"))).toBe(
			inert("<a> x](y) &amp; @me www.a.b://c"),
		);
	});

	test("keeps code readable", () => {
		const out = sanitizeBody("`Array<string>` and `a[0]` in `src/a.ts`");
		expect(out.replaceAll("\u200b", "")).toBe("`Array<string>` and `a[0]` in `src/a.ts`");
		expect(inert("plain words")).toBe("plain words");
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
		expect(readFileSync(join(out, "index.md"), "utf8")).toContain(`pages/${pageFileName("lib")}`);

		const again = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(again.written).toEqual([]);

		commit(root, { "lib/a.ts": "export const a = 2;", "app/b.ts": null });
		const third = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(third.written).toEqual(["lib"]);
		expect(third.removed).toEqual([pageFileName("app")]);
		expect(existsSync(join(out, "pages", pageFileName("app")))).toBe(false);
	});

	test("refreshes who uses a module without asking the model again", async () => {
		const root = repo({ "lib/a.ts": "export const a = 1;", "app/b.ts": "export const b = 1;" });
		const out = scratch();
		await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		commit(root, { "app/b.ts": 'import { a } from "../lib/a.ts";' });
		const report = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(report.written).toEqual(["app"]);
		expect(report.refreshed).toEqual(["lib"]);
		expect(page(out, "lib")).toContain("## Used by\n\n- `app/b.ts`");
		expect(page(out, "lib")).toContain("Covers Module: lib.");
		const again = await buildWiki({ repoRoot: root, outDir: out, complete: echo });
		expect(again.refreshed).toEqual([]);
		expect(again.unchanged.sort()).toEqual(["app", "lib"]);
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

	test("a redacted secret cannot turn into a link", async () => {
		const out = scratch();
		const token = `ghp_${"a1B2".repeat(9)}`;
		await buildWiki({
			repoRoot: repo({ "lib/a.ts": "1" }),
			outDir: out,
			complete: async () => `Token ${token}(//evil.example/x) end.`,
		});
		const written = page(out, "lib");
		expect(written).not.toContain(token);
		expect(written).not.toMatch(/\]\(/);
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
