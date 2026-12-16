// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	changedRangesFromDiff,
	lineMovedThroughHunks,
	locationChanged,
	mapLineThroughHunks,
} from "./finding-evidence.ts";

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

	test("a pure insertion changes no raised-head line (no manufactured range)", () => {
		expect(ranges.has("src/ins.ts")).toBe(false);
		expect(locationChanged(ranges, "src/ins.ts", 7)).toBe(false);
		expect(locationChanged(ranges, "src/ins.ts", 8)).toBe(false);
		expect(lineMovedThroughHunks(ranges, "src/ins.ts", 7)).toBe(false);
		expect(lineMovedThroughHunks(ranges, "src/ins.ts", 8)).toBe(true);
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

	test("an insertion after line 40 leaves line 40 unchanged and unmoved", () => {
		const after40 = changedRangesFromDiff(
			[
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -40,0 +41 @@",
				"+inserted",
			].join("\n"),
		);
		expect(after40.has("src/a.ts")).toBe(false);
		expect(locationChanged(after40, "src/a.ts", 40)).toBe(false);
		expect(mapLineThroughHunks(after40, "src/a.ts", 40)).toBe(40);
		expect(lineMovedThroughHunks(after40, "src/a.ts", 40)).toBe(false);
		expect(mapLineThroughHunks(after40, "src/a.ts", 41)).toBe(42);
		expect(lineMovedThroughHunks(after40, "src/a.ts", 41)).toBe(true);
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
		expect(top.has("src/top.ts")).toBe(false);
		expect(locationChanged(top, "src/top.ts", 0)).toBe(false);
		expect(locationChanged(top, "src/top.ts", 1)).toBe(false);
		expect(lineMovedThroughHunks(top, "src/top.ts", 1)).toBe(true);
	});

	test("no diff at all is no evidence", () => {
		expect(locationChanged(undefined, "src/a.ts", 11)).toBe(false);
	});

	test("C-quoted old-side paths are unquoted to the reviewer's path", () => {
		const quoted = changedRangesFromDiff(
			[
				'diff --git "a/src/weird\\"name.ts" "b/src/weird\\"name.ts"',
				'--- "a/src/weird\\"name.ts"',
				'+++ "b/src/weird\\"name.ts"',
				"@@ -12 +12 @@",
				"-old",
				"+new",
				'diff --git "a/src/back\\\\slash.ts" "b/src/back\\\\slash.ts"',
				'--- "a/src/back\\\\slash.ts"',
				'+++ "b/src/back\\\\slash.ts"',
				"@@ -3 +3 @@",
				"-old",
				"+new",
			].join("\n"),
		);
		expect(quoted.get('src/weird"name.ts')).toEqual([[12, 12]]);
		expect(locationChanged(quoted, 'src/weird"name.ts', 12)).toBe(true);
		expect(quoted.get("src/back\\slash.ts")).toEqual([[3, 3]]);
		expect(locationChanged(quoted, "src/back\\slash.ts", 3)).toBe(true);
	});

	test("a raised line maps through hunks only when the hunks displace it", () => {
		const inserted = changedRangesFromDiff(
			[
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -0,0 +1,2 @@",
				"+x",
				"+y",
			].join("\n"),
		);
		expect(mapLineThroughHunks(inserted, "src/a.ts", 12)).toBe(14);
		expect(lineMovedThroughHunks(inserted, "src/a.ts", 12)).toBe(true);
		const sameSizeAbove = changedRangesFromDiff(
			[
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -1,2 +1,2 @@",
				"-a",
				"-b",
				"+a",
				"+b",
			].join("\n"),
		);
		expect(mapLineThroughHunks(sameSizeAbove, "src/a.ts", 12)).toBe(12);
		expect(lineMovedThroughHunks(sameSizeAbove, "src/a.ts", 12)).toBe(false);
	});
});
