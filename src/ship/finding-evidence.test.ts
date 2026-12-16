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

	test("a pure insertion marks the two lines it lands between", () => {
		expect(ranges.get("src/ins.ts")).toEqual([[7, 8]]);
	});

	test("a deleted file changes every old line; an added file has no raised-head lines", () => {
		expect(ranges.get("src/gone.ts")).toEqual([[1, 3]]);
		expect(ranges.has("src/new.ts")).toBe(false);
	});
});

describe("locationChanged", () => {
	const ranges = changedRangesFromDiff(DIFF);

	test("a line counts only inside a changed range of its own file", () => {
		expect(locationChanged(ranges, "src/a.ts", 11)).toBe(true);
		expect(locationChanged(ranges, "src/a.ts", 13)).toBe(false);
		expect(locationChanged(ranges, "src/b.ts", 11)).toBe(false);
	});

	test("a path-only finding never counts a change anywhere in its file", () => {
		expect(locationChanged(ranges, "src/a.ts", undefined)).toBe(false);
		expect(locationChanged(ranges, "src/b.ts", undefined)).toBe(false);
	});

	test("a removed '-- ' comment line is hunk body, not a file header", () => {
		const sql = changedRangesFromDiff(
			[
				"diff --git a/src/x.sql b/src/x.sql",
				"--- a/src/x.sql",
				"+++ b/src/x.sql",
				"@@ -1 +1 @@",
				"--- comment removed",
				"+select 1",
				"@@ -10 +10 @@",
				"-old",
				"+new",
			].join("\n"),
		);
		expect(sql.get("src/x.sql")).toEqual([
			[1, 1],
			[10, 10],
		]);
		expect(sql.has("comment removed")).toBe(false);
	});

	test("a pure insertion at file start marks line 1, never line 0", () => {
		const top = changedRangesFromDiff(
			[
				"diff --git a/src/top.ts b/src/top.ts",
				"--- a/src/top.ts",
				"+++ b/src/top.ts",
				"@@ -0,0 +1,1 @@",
				"+first",
			].join("\n"),
		);
		expect(top.get("src/top.ts")).toEqual([[1, 1]]);
		expect(locationChanged(top, "src/top.ts", 0)).toBe(false);
		expect(locationChanged(top, "src/top.ts", 1)).toBe(true);
	});

	test("no diff at all is no evidence", () => {
		expect(locationChanged(undefined, "src/a.ts", 11)).toBe(false);
	});
});
