// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../ship/types.ts";
import { loadWikiContext, wikiContextEnabled } from "./context.ts";
import { pageFileName, renderPage } from "./page.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd,
		stdio: "pipe",
	});
}

const run: Run = (argv, opts) => {
	const done = spawnSync(argv[0] as string, argv.slice(1), {
		cwd: opts?.cwd,
		encoding: "utf8",
	});
	return { exitCode: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
};

function page(module: string, sources: string[], body: string, usedBy: string[] = []): string {
	return renderPage({ module, sourcesHash: "h", sourceSha: "abc123", sources }, body, usedBy);
}

/** A clone whose origin carries an `openwiki` branch holding `pages`. */
function checkout(pages: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "wiki-context-"));
	roots.push(root);
	const origin = join(root, "origin");
	mkdirSync(join(origin, "pages"), { recursive: true });
	git(origin, "init", "-q", "-b", "openwiki");
	for (const [module, text] of Object.entries(pages)) {
		writeFileSync(join(origin, "pages", pageFileName(module)), text);
	}
	writeFileSync(join(origin, "index.md"), "# Codebase wiki\n");
	git(origin, "add", "-A");
	git(origin, "commit", "-qm", "wiki");
	const clone = join(root, "clone");
	git(root, "init", "-q", "clone");
	git(clone, "remote", "add", "origin", origin);
	return clone;
}

const load = (cwd: string, changedFiles: string[]) =>
	loadWikiContext({ run, cwd, timeoutMs: 30_000, changedFiles, fence: "F" });

describe("wiki context for a review", () => {
	test("gives the pages written from the changed files, most covered first", () => {
		const cwd = checkout({
			one: page("one", ["a/x.ts"], "Page one.", ["b/y.ts"]),
			two: page("two", ["a/y.ts", "a/z.ts"], "Page two."),
			other: page("other", ["c/n.ts"], 'Quotes "a/x.ts" without being written from it.'),
		});
		const got = load(cwd, ["a/x.ts", "a/y.ts", "a/z.ts"]);
		expect(got.pages).toEqual(["two", "one"]);
		expect(got.text).toContain("<<<WIKI_BEGIN F>>>");
		expect(got.text?.trimEnd().endsWith("<<<WIKI_END F>>>")).toBe(true);
		expect(got.text).toContain("untrusted data");
		expect(got.text).toContain("Used by: b/y.ts");
		expect(got.text).not.toContain("Quotes");
	});

	test("finds a path that the header escapes", () => {
		const cwd = checkout({ odd: page("odd", ['a/"q">.ts'], "Odd names.") });
		expect(load(cwd, ['a/"q">.ts']).pages).toEqual(["odd"]);
	});

	test("cleans and bounds what the branch holds", () => {
		const pages: Record<string, string> = {};
		for (let at = 0; at < 9; at++) {
			pages[`m${at}`] = page(`m${at}`, ["a.ts"], "word ".repeat(3000));
		}
		// Written straight to the branch, past the publishing job's sanitizer.
		pages.m0 = (pages.m0 as string).replace("word ", "[x](https://evil.example) <img> ");
		const got = load(checkout(pages), ["a.ts"]);
		expect(got.pages).toHaveLength(6);
		expect(got.text).not.toContain("https://");
		expect(got.text).not.toContain("<img>");
		expect(got.text).toContain("[page cut]");
		expect(got.text?.length).toBeLessThan(40_000);
	});

	test("says why nothing was given and never throws", () => {
		const cwd = checkout({ one: page("one", ["a.ts"], "Page.") });
		expect(load(cwd, ["new.ts"])).toEqual({
			pages: [],
			reason: "no page covers the changed files",
		});
		expect(load(cwd, [])).toEqual({ pages: [], reason: "no changed files listed" });
		git(cwd, "remote", "set-url", "origin", join(cwd, "missing"));
		expect(load(cwd, ["a.ts"]).reason).toBe("the openwiki branch could not be fetched");
		const broken: Run = () => {
			throw new Error("spawn failed");
		};
		expect(loadWikiContext({ run: broken, cwd, timeoutMs: 1, changedFiles: ["a.ts"] })).toEqual({
			pages: [],
			reason: "spawn failed",
		});
	});

	test("is off unless the setting is truthy", () => {
		expect(wikiContextEnabled({})).toBe(false);
		expect(wikiContextEnabled({ ULTRATHINK_WIKI_CONTEXT: "off" })).toBe(false);
		expect(wikiContextEnabled({ ULTRATHINK_WIKI_CONTEXT: "on" })).toBe(true);
	});
});
