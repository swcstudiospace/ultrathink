// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWLISTED_PATHS, checkDeslop, parseAddedLines } from "./check-deslop.ts";

describe("checkDeslop", () => {
	test("a banned phrase is rejected naming file:line and rule", () => {
		const result = checkDeslop([
			{ path: "docs/guide.md", content: "Welcome.\nWe delve into the details.\nDone.\n" },
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.violations).toHaveLength(1);
			expect(result.violations[0]).toContain("docs/guide.md:2");
			expect(result.violations[0]).toContain("[delve]");
		}
	});

	test("clean prose passes", () => {
		const result = checkDeslop([
			{
				path: "docs/guide.md",
				content: "Welcome.\nThis page lists the flags.\nRun the check before commit.\n",
			},
		]);
		expect(result).toEqual({ ok: true });
	});

	test("each rule fires: long dash, filler, throat-clearing, hype", () => {
		const result = checkDeslop([
			{
				path: "docs/notes.md",
				// Line 1: em dash. Line 2: filler transition. Line 3: throat-clearing.
				content: "one \u2014 two\nFurthermore, it ships.\nIt is important to note the limit.\n",
			},
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.violations.join("\n")).toContain("[long-dash]");
			expect(result.violations.join("\n")).toContain("[filler-transition]");
			expect(result.violations.join("\n")).toContain("[throat-clearing]");
		}
	});

	test("bare marker comments fail but explained markers pass", () => {
		const bad = checkDeslop([{ path: "src/a.ts", content: "const x = 1;\n// TODO\n" }]);
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.violations[0]).toContain("[empty-comment-marker]");

		const good = checkDeslop([
			{ path: "src/a.ts", content: "// TODO: retry on 429, see SPE-1\nconst x = 1;\n" },
		]);
		expect(good).toEqual({ ok: true });
	});

	test("allowlisted paths are skipped even with banned phrases", () => {
		for (const path of ALLOWLISTED_PATHS) {
			const result = checkDeslop([
				{ path, content: "We delve into the tapestry, game-changer. Furthermore done.\n" },
			]);
			expect(result).toEqual({ ok: true });
		}
	});

	test("word boundaries hold: leveraging does not match, delve does", () => {
		const result = checkDeslop([{ path: "src/b.ts", content: "leveraging the cache\ntapestry\n" }]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.violations).toHaveLength(1);
			expect(result.violations[0]).toContain("src/b.ts:2");
		}
	});
});

describe("parseAddedLines", () => {
	test("added lines are numbered from the new-file hunk start", () => {
		const diff = [
			"diff --git a/docs/g.md b/docs/g.md",
			"--- a/docs/g.md",
			"+++ b/docs/g.md",
			"@@ -1,2 +1,3 @@",
			" keep",
			"+We delve into it.",
			" keep2",
			"@@ -10 +11,2 @@",
			"+tapestry here",
			"+done",
		].join("\n");
		const added = parseAddedLines(diff);
		expect([...(added.get("docs/g.md") ?? [])].sort((a, b) => a - b)).toEqual([2, 11, 12]);
	});

	test("context and deletion lines advance nothing; +++ headers ignored", () => {
		const diff = [
			"diff --git a/x.md b/x.md",
			"--- a/x.md",
			"+++ b/x.md",
			"@@ -5,3 +5,2 @@",
			"-removed delve line",
			" context",
			"+kept tapestry line",
		].join("\n");
		const added = parseAddedLines(diff);
		expect([...(added.get("x.md") ?? [])]).toEqual([6]);
	});

	test("a C-quoted path is decoded, octal UTF-8 bytes included", () => {
		const diff = [String.raw`+++ "b/caf\303\251 \"x\"\t.md"`, "@@ -0,0 +1 @@", "+text"].join("\n");
		expect([...parseAddedLines(diff).keys()]).toEqual(['café "x"\t.md']);
	});

	test("files without hunks and unknown files yield empty or absent sets", () => {
		const added = parseAddedLines("diff --git a/y.md b/y.md\n");
		expect(added.get("y.md")).toBeUndefined();
		expect(added.get("never.md") ?? new Set()).toEqual(new Set());
	});
});

describe("check-deslop CLI", () => {
	test("scans changed files whose names hold spaces or non-ASCII characters", () => {
		const dir = mkdtempSync(join(tmpdir(), "deslop-names-"));
		try {
			const git = (...args: string[]) => {
				const run = Bun.spawnSync(
					["git", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
					{ cwd: dir },
				);
				expect(run.exitCode).toBe(0);
			};
			git("init", "--quiet");
			git("commit", "--quiet", "--allow-empty", "-m", "base");
			for (const name of ["my notes.md", "caf\u00e9.md"])
				writeFileSync(join(dir, name), "a \u2014 b\n");
			git("add", ".");
			git("commit", "--quiet", "-m", "change");
			const env = { ...process.env, GITHUB_EVENT_NAME: "push" };
			const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "check-deslop.ts")], {
				cwd: dir,
				env,
				stderr: "pipe",
			});
			expect(run.exitCode).toBe(1);
			const errors = run.stderr.toString();
			expect(errors).toContain("my notes.md:1 [long-dash]");
			expect(errors).toContain("caf\u00e9.md:1 [long-dash]");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
