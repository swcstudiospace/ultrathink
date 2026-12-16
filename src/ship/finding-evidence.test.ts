// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { changedRangesFromDiff, locationChanged } from "./finding-evidence.ts";

const DIFF = [
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -10,3 +10,4 @@ fn",
	"-a",
	"-b",
	"-c",
	"+a2",
	"+b2",
	"+c2",
	"+d",
	"@@ -40 +41,0 @@",
	"-old40",
	"diff --git a/src/ins.ts b/src/ins.ts",
	"--- a/src/ins.ts",
	"+++ b/src/ins.ts",
	"@@ -7,0 +8,2 @@",
	"+inserted",
	"+lines",
	"diff --git a/src/new.ts b/src/new.ts",
	"--- /dev/null",
	"+++ b/src/new.ts",
	"@@ -0,0 +1,5 @@",
	"diff --git a/src/gone.ts b/src/gone.ts",
	"--- a/src/gone.ts",
	"+++ /dev/null",
	"@@ -1,3 +0,0 @@",
	"-one",
	"-two",
	"-three",
].join("\n");

describe("changedRangesFromDiff", () => {
	const ranges = changedRangesFromDiff(DIFF);

	test("reads old-side ranges, with a bare count meaning one line", () => {
		expect(ranges.get("src/a.ts")).toEqual([
			[10, 12],
			[40, 40],
		]);
	});

	test("a pure insertion changes no raised-head line and marks neither flank", () => {
		expect(ranges.has("src/ins.ts")).toBe(false);
		expect(locationChanged(ranges, "src/ins.ts", 7)).toBe(false);
		expect(locationChanged(ranges, "src/ins.ts", 8)).toBe(false);
	});

	test("an insertion immediately after the flagged line does not clear it", () => {
		const diff = [
			"diff --git a/src/ins.ts b/src/ins.ts",
			"--- a/src/ins.ts",
			"+++ b/src/ins.ts",
			"@@ -40,0 +41 @@",
			"+after flagged line 40",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(locationChanged(r, "src/ins.ts", 40)).toBe(false);
		expect(locationChanged(r, "src/ins.ts", 41)).toBe(false);
	});

	test("a deleted file changes every old line; an added file has no raised-head lines", () => {
		expect(ranges.get("src/gone.ts")).toEqual([[1, 3]]);
		expect(ranges.has("src/new.ts")).toBe(false);
	});
});

describe("changedRangesFromDiff edge cases", () => {
	test("a removed line starting with `-- ` is hunk body, not a file header", () => {
		const diff = [
			"diff --git a/q.sql b/q.sql",
			"--- a/q.sql",
			"+++ b/q.sql",
			"@@ -5,2 +5,1 @@",
			"--- drop me",
			"-keep?",
			"+x",
			"@@ -20 +19 @@",
			"-y",
			"+z",
		].join("\n");
		expect(changedRangesFromDiff(diff).get("q.sql")).toEqual([
			[5, 6],
			[20, 20],
		]);
	});

	test("an insertion at the top of a file marks no raised-head line", () => {
		const diff = [
			"diff --git a/t.ts b/t.ts",
			"--- a/t.ts",
			"+++ b/t.ts",
			"@@ -0,0 +1 @@",
			"+first",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(r.has("t.ts")).toBe(false);
		expect(locationChanged(r, "t.ts", 1)).toBe(false);
	});

	test("a comment-only edit on the flagged line is not a substantive change", () => {
		const diff = [
			"diff --git a/src/v.ts b/src/v.ts",
			"--- a/src/v.ts",
			"+++ b/src/v.ts",
			"@@ -9 +9 @@",
			"-eval(x); // unsafe",
			"+eval(x); // safe now",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(locationChanged(r, "src/v.ts", 9)).toBe(false);
	});

	test("a whitespace-only rewrite is not a substantive change", () => {
		const diff = [
			"diff --git a/src/v.ts b/src/v.ts",
			"--- a/src/v.ts",
			"+++ b/src/v.ts",
			"@@ -9 +9 @@",
			"-  foo( 1 )",
			"+foo(1)",
		].join("\n");
		expect(locationChanged(changedRangesFromDiff(diff), "src/v.ts", 9)).toBe(false);
	});

	test("a C-quoted path is decoded and matches the finding path", () => {
		const diff = [
			'diff --git "a/src/weird\\"name.ts" "b/src/weird\\"name.ts"',
			'--- "a/src/weird\\"name.ts"',
			'+++ "b/src/weird\\"name.ts"',
			"@@ -2 +2 @@",
			"-old",
			"+new",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(r.get('src/weird"name.ts')).toEqual([[2, 2]]);
		expect(locationChanged(r, 'src/weird"name.ts', 2)).toBe(true);
	});

	test("a file section without diff --git fails closed instead of bleeding paths", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"--- a/src/evil.ts",
			"+++ b/src/evil.ts",
			"@@ -5 +5 @@",
			"-x",
			"+y",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(r.get("src/a.ts")).toEqual([[1, 1]]);
		expect(r.has("src/evil.ts")).toBe(false);
	});

	test("a header-only hunk (no body at all) is discarded, never evidence from the header alone", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -3,2 +3,2 @@",
			"diff --git a/src/b.ts b/src/b.ts",
			"--- a/src/b.ts",
			"+++ b/src/b.ts",
			"@@ -5 +5 @@",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(r.has("src/a.ts")).toBe(false);
		expect(r.has("src/b.ts")).toBe(false);
	});

	test("attached comment markers are comment-only: #, -- (SQL), ; (Lisp), HTML", () => {
		const cases: Array<[string, string, string]> = [
			["src/e.py", "eval(x)#old", "eval(x)#new"],
			["src/q.sql", "SELECT 1--old", "SELECT 1--new"],
			["src/e.clj", "(eval x);old", "(eval x);new"],
			["src/p.html", "<p>x</p><!--old-->", "<p>x</p><!--new-->"],
		];
		for (const [path, removed, added] of cases) {
			const diff = [
				`diff --git a/${path} b/${path}`,
				`--- a/${path}`,
				`+++ b/${path}`,
				"@@ -9 +9 @@",
				`-${removed}`,
				`+${added}`,
			].join("\n");
			expect(locationChanged(changedRangesFromDiff(diff), path, 9)).toBe(false);
		}
	});

	test("whitespace inside a string literal is substantive; an apostrophe or regex cannot desync the scan", () => {
		const mk = (removed: string, added: string) =>
			[
				"diff --git a/src/v.ts b/src/v.ts",
				"--- a/src/v.ts",
				"+++ b/src/v.ts",
				"@@ -9 +9 @@",
				`-${removed}`,
				`+${added}`,
			].join("\n");
		// Only the spacing inside the literal changed: that can be the fix.
		expect(
			locationChanged(changedRangesFromDiff(mk('foo("a b")', 'foo("a  b")')), "src/v.ts", 9),
		).toBe(true);
		// Comment-only edits beside a regex containing // and a quote, and an
		// apostrophe in a word, stay comment-only.
		for (const [removed, added] of [
			["const r = /\\/\\/;/ //old", "const r = /\\/\\/;/ //new"],
			["const r = /'/; eval(x); //old", "const r = /'/; eval(x); //new"],
			["let t = don't; //old", "let t = don't; //new"],
		] as const) {
			expect(locationChanged(changedRangesFromDiff(mk(removed, added)), "src/v.ts", 9)).toBe(
				false,
			);
		}
	});

	test("a quoted path with a non-BMP character decodes by code point and matches", () => {
		const diff = [
			'diff --git "a/src/😀.ts" "b/src/😀.ts"',
			'--- "a/src/😀.ts"',
			'+++ "b/src/😀.ts"',
			"@@ -2 +2 @@",
			"-old",
			"+new",
		].join("\n");
		const r = changedRangesFromDiff(diff);
		expect(r.get("src/😀.ts")).toEqual([[2, 2]]);
		expect(locationChanged(r, "src/😀.ts", 2)).toBe(true);
	});

	test("a truncated hunk body is discarded", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -3,2 +3 @@",
			"-only one of two removed lines",
		].join("\n");
		expect(changedRangesFromDiff(diff).has("src/a.ts")).toBe(false);
	});
});

describe("locationChanged", () => {
	const ranges = changedRangesFromDiff(DIFF);

	test("a line counts only inside a changed range of its own file", () => {
		expect(locationChanged(ranges, "src/a.ts", 11)).toBe(true);
		expect(locationChanged(ranges, "src/a.ts", 13)).toBe(false);
		expect(locationChanged(ranges, "src/b.ts", 11)).toBe(false);
	});

	test("a finding without a line has no line to match", () => {
		expect(locationChanged(ranges, "src/a.ts", undefined)).toBe(false);
	});

	test("no diff at all is no evidence", () => {
		expect(locationChanged(undefined, "src/a.ts", 11)).toBe(false);
	});
});
