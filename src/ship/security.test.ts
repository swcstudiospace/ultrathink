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
		"@@ -0,0 +1 @@",
		...body,
	];

	test("reads paths with spaces and quoted paths, and treats `++ ` in a hunk as content", () => {
		const diff = [
			...file("a/my pkg/package.json b/my pkg/package.json", "b/my pkg/package.json\t", "+{}"),
			...file('"a/caf\\303\\251.js" "b/caf\\303\\251.js"', '"b/caf\\303\\251.js"', "+x"),
			...file("a/app.js b/app.js", "b/app.js", "+// one", "+++ b/elsewhere", "+eval(x)"),
		].join("\n");
		expect(parseDiffChangedFiles(diff)).toEqual(["my pkg/package.json", "café.js", "app.js"]);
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
