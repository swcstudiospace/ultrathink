// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	parseDiffAddedLines,
	parseDiffChangedFiles,
	runSecurityStages,
	securityStageEnabled,
} from "./security.ts";

const DIFF = [
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1,3 +1,4 @@",
	" const one = 1;",
	"-const two = 2;",
	"+const two = 20;",
	"+const three = 3;",
	" const four = 4;",
	"diff --git a/bun.lock b/bun.lock",
	"--- a/bun.lock",
	"+++ b/bun.lock",
	"@@ -10,1 +10,2 @@",
	' "lodash": ["lodash@4.17.20"],',
	'+  "newdep": ["newdep@1.0.0"],',
].join("\n");

describe("parseDiffChangedFiles", () => {
	test("lists the b-side paths", () => {
		expect(parseDiffChangedFiles(DIFF)).toEqual(["src/a.ts", "bun.lock"]);
	});
});

describe("parseDiffAddedLines", () => {
	test("tracks RIGHT-side line numbers of added lines per file", () => {
		const added = parseDiffAddedLines(DIFF);
		expect([...(added.get("src/a.ts") ?? [])].sort((a, b) => a - b)).toEqual([2, 3]);
		expect([...(added.get("bun.lock") ?? [])]).toEqual([11]);
	});
});

describe("diff headers", () => {
	const file = (header: string, path: string, ...body: string[]) => [
		`diff --git ${header}`,
		"--- /dev/null",
		`+++ ${path}`,
		`@@ -0,0 +1,${body.length} @@`,
		...body,
	];

	test("`--- ` / `+++ ` lines are content inside a hunk and headers after it, without `diff --git`", () => {
		const diff = [
			"--- a/one.sql",
			"+++ b/one.sql",
			"@@ -1,2 +1,3 @@",
			" select 1;",
			"--- old comment",
			"+++ counter;",
			"+eval(x)",
			"\\ No newline at end of file",
			"--- a/two.ts",
			"+++ b/two.ts ",
			"@@ -1 +1,2 @@",
			" const b = 2;",
			"+const c = 3;",
		].join("\n");
		expect(parseDiffChangedFiles(diff)).toEqual(["one.sql", "two.ts"]);
		expect(parseDiffAddedLines(diff)).toEqual(
			new Map([
				["one.sql", new Set([2, 3])],
				["two.ts", new Set([2])],
			]),
		);
	});

	test("reads paths with spaces and quoted paths, and treats `++ ` in a hunk as content", () => {
		const diff = [
			...file("a/my pkg/package.json b/my pkg/package.json", "b/my pkg/package.json\t", "+{}"),
			...file('"a/caf\\303\\251.js" "b/caf\\303\\251.js"', '"b/caf\\303\\251.js"', "+x"),
			...file("a/app.js b/app.js", "b/app.js", "+// one", "+++ b/elsewhere", "+eval(x)"),
		].join("\n");
		expect(parseDiffChangedFiles(diff)).toEqual(["my pkg/package.json", "café.js", "app.js"]);
		// CRLF endings and a tab-terminated spaced path survive.
		const crlf = [
			...file("a/my pkg/package.json b/my pkg/package.json", "b/my pkg/package.json\t\r", "+{}"),
		].join("\n");
		expect(parseDiffChangedFiles(crlf)).toEqual(["my pkg/package.json"]);
		expect(parseDiffAddedLines(diff)).toEqual(
			new Map([
				["my pkg/package.json", new Set([1])],
				["café.js", new Set([1])],
				["app.js", new Set([1, 2, 3])],
			]),
		);
	});
});

describe("securityStageEnabled", () => {
	test("unset means on; off / 0 / false / no mean off", () => {
		expect(securityStageEnabled({}, "MUSE_SECURITY_SCA")).toBe(true);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: "on" }, "MUSE_SECURITY_SCA")).toBe(true);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: "off" }, "MUSE_SECURITY_SCA")).toBe(false);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: "0" }, "MUSE_SECURITY_SCA")).toBe(false);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: " FALSE " }, "MUSE_SECURITY_SCA")).toBe(false);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: "no" }, "MUSE_SECURITY_SCA")).toBe(false);
		expect(securityStageEnabled({ MUSE_SECURITY_SCA: "banana" }, "MUSE_SECURITY_SCA")).toBe(false);
	});
});

describe("runSecurityStages", () => {
	test("disabled stages record skipped with the switches named, and compute no diff", async () => {
		const outcome = await runSecurityStages({
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: {
				MUSE_SECURITY_SCA: "off",
				MUSE_SECURITY_OPENGREP: "off",
				MUSE_SECURITY_AI: "off",
			},
		});
		expect(outcome.stageRuns).toEqual([
			{ stage: "sca", status: "skipped", detail: "disabled by MUSE_SECURITY_SCA" },
			{ stage: "opengrep", status: "skipped", detail: "disabled by MUSE_SECURITY_OPENGREP" },
			{ stage: "ai-security", status: "skipped", detail: "disabled by MUSE_SECURITY_AI" },
		]);
		expect(outcome.raws).toEqual([]);
	});

	test("a diff failure fails the enabled stages with the reason", async () => {
		const outcome = await runSecurityStages({
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: {},
			diff: { error: "git diff failed: boom" },
		});
		expect(outcome.stageRuns).toEqual([
			{ stage: "sca", status: "failed", detail: "git diff failed: boom" },
			{ stage: "opengrep", status: "failed", detail: "git diff failed: boom" },
			{ stage: "ai-security", status: "failed", detail: "git diff failed: boom" },
		]);
	});

	test("getPrDiff keeps git's quoted raw diff and decodes café/special-char paths", async () => {
		const argvs: string[][] = [];
		const rawDiff = [
			'diff --git "a/caf\\303\\251 \\"x\\".js" "b/caf\\303\\251 \\"x\\".js"',
			"--- /dev/null",
			'+++ "b/caf\\303\\251 \\"x\\".js"',
			"@@ -0,0 +1 @@",
			"+x",
		].join("\n");
		const outcome = await runSecurityStages({
			run: (argv) => {
				argvs.push([...argv]);
				if (argv[0] === "gh") return { exitCode: 0, stdout: '{"baseRefName":"main"}', stderr: "" };
				if (argv.includes("fetch")) return { exitCode: 0, stdout: "", stderr: "" };
				if (argv.includes("diff")) return { exitCode: 0, stdout: rawDiff, stderr: "" };
				return { exitCode: 127, stdout: "", stderr: "unexpected" };
			},
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: { MUSE_SECURITY_OPENGREP: "off", MUSE_SECURITY_AI: "off" },
		});
		const diffCall = argvs.find((a) => a.includes("diff"));
		expect(diffCall).toBeDefined();
		expect(diffCall).not.toContain("core.quotePath=false");
		// The decoded (unquoted) path reaches the stages: no dependency
		// manifest matched, so SCA ran clean without invoking an audit.
		expect(outcome.stageRuns[0]).toMatchObject({ stage: "sca", status: "ran" });
		// The raw field itself is the verbatim quoted diff for `+++ b/` parsers.
		expect(parseDiffChangedFiles(rawDiff)).toEqual(['café "x".js']);
	});

	test("a diff with no dependency changes runs SCA clean", async () => {
		const outcome = await runSecurityStages({
			run: () => ({ exitCode: 127, stdout: "", stderr: "no git calls expected" }),
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: { HOME: "/nonexistent-security-home" },
			diff: {
				base: "main",
				diff: DIFF,
				changedFiles: ["src/a.ts"],
				addedLines: new Map(),
			},
		});
		expect(outcome.stageRuns[0]).toMatchObject({ stage: "sca", status: "ran" });
		expect(outcome.raws).toEqual([]);
	});

	test("config disables a stage naming ship.stages, beating env on", async () => {
		const outcome = await runSecurityStages({
			run: () => ({ exitCode: 127, stdout: "", stderr: "boom" }),
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: { MUSE_SECURITY_SCA: "on", MUSE_SECURITY_OPENGREP: "off", MUSE_SECURITY_AI: "off" },
			stages: { sca: false },
			diff: {
				base: "main",
				diff: DIFF,
				changedFiles: ["src/a.ts"],
				addedLines: new Map(),
			},
		});
		expect(outcome.stageRuns).toEqual([
			{ stage: "sca", status: "skipped", detail: "disabled by ship.stages.sca" },
			{ stage: "opengrep", status: "skipped", detail: "disabled by MUSE_SECURITY_OPENGREP" },
			{ stage: "ai-security", status: "skipped", detail: "disabled by MUSE_SECURITY_AI" },
		]);
	});
	test("config true beats env off and the stage runs", async () => {
		const outcome = await runSecurityStages({
			run: () => ({ exitCode: 127, stdout: "", stderr: "boom" }),
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: {
				HOME: "/nonexistent-security-home",
				MUSE_SECURITY_SCA: "off",
				MUSE_SECURITY_OPENGREP: "off",
				MUSE_SECURITY_AI: "off",
			},
			stages: { sca: true },
			diff: {
				base: "main",
				diff: DIFF,
				changedFiles: ["src/a.ts"],
				addedLines: new Map(),
			},
		});
		expect(outcome.stageRuns[0]).toMatchObject({ stage: "sca", status: "ran" });
	});
	test("malformed env fails closed and computes no diff", async () => {
		const outcome = await runSecurityStages({
			run: () => {
				throw new Error("run must not be called");
			},
			cwd: "/tmp",
			repo: "owner/repo",
			prNumber: 1,
			headSha: "abc",
			timeoutMs: 1000,
			env: { MUSE_SECURITY_SCA: "banana", MUSE_SECURITY_OPENGREP: "off", MUSE_SECURITY_AI: "off" },
		});
		expect(outcome.stageRuns).toEqual([
			{
				stage: "sca",
				status: "failed",
				detail:
					'malformed value "banana" for MUSE_SECURITY_SCA (expected on/off, 1/0, true/false, yes/no)',
			},
			{ stage: "opengrep", status: "skipped", detail: "disabled by MUSE_SECURITY_OPENGREP" },
			{ stage: "ai-security", status: "skipped", detail: "disabled by MUSE_SECURITY_AI" },
		]);
	});
});
