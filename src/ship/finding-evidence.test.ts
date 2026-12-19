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

	test("a pure insertion marks the line it precedes, and no other line", () => {
		expect(ranges.get("src/ins.ts")).toEqual([[8, 8]]);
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

	test("an insertion at the top of a file marks line 1", () => {
		const diff = [
			"diff --git a/t.ts b/t.ts",
			"--- a/t.ts",
			"+++ b/t.ts",
			"@@ -0,0 +1 @@",
			"+first",
		].join("\n");
		expect(changedRangesFromDiff(diff).get("t.ts")).toEqual([[1, 1]]);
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

describe("insertion seams", () => {
	test("an insertion evidences the line it precedes, never the line above it", () => {
		const guard = changedRangesFromDiff(
			["diff --git a/g.ts b/g.ts", "--- a/g.ts", "+++ b/g.ts", "@@ -10,0 +11 @@", "+guard();"].join(
				"\n",
			),
		);
		// The line above the insertion is untouched by it: no evidence.
		expect(locationChanged(guard, "g.ts", 10)).toBe(false);
		// The seam line itself is evidenced: a remedy prepended directly
		// above a flagged line is that line's fix shape (issue #542).
		expect(locationChanged(guard, "g.ts", 11)).toBe(true);
	});

	test("an unrelated insertion evidences only its own seam line, not nearby flagged lines", () => {
		const imports = changedRangesFromDiff(
			[
				"diff --git a/g.ts b/g.ts",
				"--- a/g.ts",
				"+++ b/g.ts",
				"@@ -2,0 +3 @@",
				'+import "x";',
			].join("\n"),
		);
		// A new import above line 3 does not reach a finding a line further down.
		expect(locationChanged(imports, "g.ts", 4)).toBe(false);
		expect(locationChanged(imports, "g.ts", 12)).toBe(false);
		// Accepted cost of the seam rule: the diff carries no intent, so the
		// same unrelated insertion does evidence the one line it precedes.
		expect(locationChanged(imports, "g.ts", 3)).toBe(true);
	});
});

describe("issue #542: the PR #135 insertion shapes", () => {
	test("F-73: a pre-step prepended to a migration evidences the finding citing line 1", () => {
		const diff = changedRangesFromDiff(
			[
				"diff --git a/console/drizzle/0028.sql b/console/drizzle/0028.sql",
				"--- a/console/drizzle/0028.sql",
				"+++ b/console/drizzle/0028.sql",
				"@@ -0,0 +1,26 @@",
			].join("\n"),
		);
		expect(locationChanged(diff, "console/drizzle/0028.sql", 1)).toBe(true);
	});

	test("F-79: a rename UPDATE prepended to a migration evidences the finding citing line 1", () => {
		const diff = changedRangesFromDiff(
			[
				"diff --git a/console/drizzle/0030.sql b/console/drizzle/0030.sql",
				"--- a/console/drizzle/0030.sql",
				"+++ b/console/drizzle/0030.sql",
				"@@ -0,0 +1,8 @@",
			].join("\n"),
		);
		expect(locationChanged(diff, "console/drizzle/0030.sql", 1)).toBe(true);
	});

	test("F-74: a file changed only by an insertion registers as changed, so a path-only finding can settle", () => {
		const diff = changedRangesFromDiff(
			[
				"diff --git a/.github/workflows/console-ci.yml b/.github/workflows/console-ci.yml",
				"--- a/.github/workflows/console-ci.yml",
				"+++ b/.github/workflows/console-ci.yml",
				"@@ -2,0 +3,2 @@",
				"+permissions:",
				"+  contents: read",
			].join("\n"),
		);
		// findings.ts settles a path-only finding on ranges.has(path); an
		// insertion-only change must put the file in the map.
		expect(diff.has(".github/workflows/console-ci.yml")).toBe(true);
		expect(diff.get(".github/workflows/console-ci.yml")).toEqual([[3, 3]]);
	});

	test("F-93 stays open: seams at old lines 6 and 10 do not evidence a citation at line 4", () => {
		const diff = changedRangesFromDiff(
			[
				"diff --git a/console/drizzle/0028.sql b/console/drizzle/0028.sql",
				"--- a/console/drizzle/0028.sql",
				"+++ b/console/drizzle/0028.sql",
				"@@ -6,0 +7,3 @@",
				"@@ -10,0 +14,2 @@",
			].join("\n"),
		);
		// A coarse citation two lines from the nearest seam is Cluster B's
		// shape; parts 1+2 do not close it (site fingerprints, part 3, or a
		// disposition marker remain its exits).
		expect(locationChanged(diff, "console/drizzle/0028.sql", 4)).toBe(false);
		expect(locationChanged(diff, "console/drizzle/0028.sql", 7)).toBe(true);
		expect(locationChanged(diff, "console/drizzle/0028.sql", 11)).toBe(true);
	});

	test("F-92 stays open: a rewrite of lines 4-6 does not evidence a citation at line 7", () => {
		const diff = changedRangesFromDiff(
			[
				"diff --git a/console/drizzle/0030.sql b/console/drizzle/0030.sql",
				"--- a/console/drizzle/0030.sql",
				"+++ b/console/drizzle/0030.sql",
				"@@ -4,3 +4,3 @@",
			].join("\n"),
		);
		expect(locationChanged(diff, "console/drizzle/0030.sql", 7)).toBe(false);
	});
});
