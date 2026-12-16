// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { changedRangesFromDiff, locationChanged } from "./finding-evidence.ts";

const DIFF = [
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -10,3 +10,4 @@ fn",
	"@@ -40 +41,0 @@",
	"diff --git a/src/ins.ts b/src/ins.ts",
	"--- a/src/ins.ts",
	"+++ b/src/ins.ts",
	"@@ -7,0 +8,2 @@",
	"diff --git a/src/new.ts b/src/new.ts",
	"--- /dev/null",
	"+++ b/src/new.ts",
	"@@ -0,0 +1,5 @@",
	"diff --git a/src/gone.ts b/src/gone.ts",
	"--- a/src/gone.ts",
	"+++ /dev/null",
	"@@ -1,3 +0,0 @@",
].join("\n");

describe("changedRangesFromDiff", () => {
	const ranges = changedRangesFromDiff(DIFF);

	test("reads old-side ranges, with a bare count meaning one line", () => {
		expect(ranges.get("src/a.ts")).toEqual([
			[10, 12],
			[40, 40],
		]);
	});

	test("a pure insertion changes no raised-head line", () => {
		expect(ranges.get("src/ins.ts")).toBeUndefined();
	});

	test("a whitespace/comment-only rewrite is not evidence; a substantive rewrite is", () => {
		const ws = changedRangesFromDiff(
			"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -3 +3 @@\n-  foo(1);\n+foo( 1 ); // note\n",
		);
		expect(ws.get("x.ts")).toBeUndefined();
		const real = changedRangesFromDiff(
			"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -3 +3 @@\n-old\n+new\n",
		);
		expect(real.get("x.ts")).toEqual([[3, 3]]);
	});

	test("a verbatim move of the flagged line is not evidence", () => {
		const moved = changedRangesFromDiff(
			"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -3 +3,0 @@\n-bad();\n@@ -9,0 +9 @@\n+bad();\n",
		);
		expect(moved.get("x.ts")).toBeUndefined();
	});

	test("git C-quoted paths are decoded before matching", () => {
		const quoted = changedRangesFromDiff(
			'diff --git "a/src/weird\\"name.ts" "b/src/weird\\"name.ts"\n--- "a/src/weird\\"name.ts"\n+++ "b/src/weird\\"name.ts"\n@@ -2 +2 @@\n-a\n+b\n',
		);
		expect(quoted.get('src/weird"name.ts')).toEqual([[2, 2]]);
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

	test("an insertion at the top of a file changes no raised-head line", () => {
		const diff = [
			"diff --git a/t.ts b/t.ts",
			"--- a/t.ts",
			"+++ b/t.ts",
			"@@ -0,0 +1 @@",
			"+first",
		].join("\n");
		expect(changedRangesFromDiff(diff).get("t.ts")).toBeUndefined();
	});
});

describe("locationChanged", () => {
	const ranges = changedRangesFromDiff(DIFF);

	test("a line counts only inside a changed range of its own file", () => {
		expect(locationChanged(ranges, "src/a.ts", 11)).toBe(true);
		expect(locationChanged(ranges, "src/a.ts", 13)).toBe(false);
		expect(locationChanged(ranges, "src/b.ts", 11)).toBe(false);
	});

	test("a finding without a line has no location to check", () => {
		expect(locationChanged(ranges, "src/a.ts", undefined)).toBe(false);
	});

	test("no diff at all is no evidence", () => {
		expect(locationChanged(undefined, "src/a.ts", 11)).toBe(false);
	});
});
