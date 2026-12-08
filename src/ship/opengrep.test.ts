// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	normaliseRuleId,
	opengrepFindingsFromOutput,
	parseOpengrepOutput,
	runOpengrepStage,
	vendoredRuleIds,
} from "./opengrep.ts";
import type { PrDiff } from "./security.ts";
import type { Run } from "./types.ts";

/** Verbatim `opengrep scan --json` capture (pinned engine 2.1.0, vendored eval rule), trimmed to the two eval results. */
const CAPTURE = JSON.stringify({
	version: "2.1.0",
	results: [
		{
			check_id: "tmp.og-rules.muse.javascript.eval-usage",
			path: "src/bad.ts",
			start: { line: 2, col: 9, offset: 45 },
			end: { line: 2, col: 20, offset: 56 },
			extra: {
				message:
					"eval() executes a string as code. With any attacker-influenced input this is code injection; even with trusted input it defeats static analysis and content-security policy.",
				metadata: {
					category: "security",
					cwe: "CWE-95: Improper Neutralization of Directives in Dynamically Evaluated Code",
					muse_severity: "major",
					provenance: "Authored for Muse Review, Greptile-Parity Phase 4 (SPE-46294).",
				},
				severity: "ERROR",
				lines: "\treturn eval(input);",
			},
		},
		{
			check_id: "tmp.og-rules.muse.javascript.eval-usage",
			path: "src/existing.ts",
			start: { line: 3, col: 9, offset: 62 },
			end: { line: 3, col: 20, offset: 73 },
			extra: {
				message:
					"eval() executes a string as code. With any attacker-influenced input this is code injection; even with trusted input it defeats static analysis and content-security policy.",
				metadata: {
					category: "security",
					cwe: "CWE-95: Improper Neutralization of Directives in Dynamically Evaluated Code",
					muse_severity: "major",
					provenance: "Authored for Muse Review, Greptile-Parity Phase 4 (SPE-46294).",
				},
				severity: "ERROR",
				lines: "\treturn eval(input);",
			},
		},
	],
	errors: [],
});

describe("normaliseRuleId", () => {
	test("strips the config-path prefix down to the authored id", () => {
		expect(normaliseRuleId("tmp.og-rules.muse.javascript.eval-usage")).toBe(
			"muse.javascript.eval-usage",
		);
		expect(normaliseRuleId("muse.generic.aws-access-key-id")).toBe(
			"muse.generic.aws-access-key-id",
		);
		expect(normaliseRuleId("other.rules.something")).toBeUndefined();
	});
});

describe("vendoredRuleIds", () => {
	test("reads the seven authored ids from the vendored corpus", () => {
		const ids = vendoredRuleIds(join(import.meta.dir, "opengrep-rules"));
		expect(ids.size).toBe(7);
		expect(ids.has("muse.javascript.eval-usage")).toBe(true);
		expect(ids.has("muse.generic.private-key-block")).toBe(true);
	});
});

describe("parseOpengrepOutput", () => {
	test("parses matches with authored severity and location", () => {
		const matches = parseOpengrepOutput(CAPTURE);
		expect(matches).toHaveLength(2);
		expect(matches[0]).toMatchObject({
			ruleId: "muse.javascript.eval-usage",
			path: "src/bad.ts",
			line: 2,
			severity: "major",
		});
		expect(matches[0]?.cwe).toContain("CWE-95");
	});

	test("engine errors fail loudly, not as zero findings", () => {
		const withError = JSON.stringify({
			version: "2.1.0",
			results: [],
			errors: [{ code: 7, level: "error", type: "RuleParseError", message: "bad rule" }],
		});
		expect(() => parseOpengrepOutput(withError)).toThrow(/opengrep reported 1 error/);
		expect(() => parseOpengrepOutput("{}")).toThrow();
	});
});

describe("opengrepFindingsFromOutput", () => {
	test("keeps only matches on added lines, with rule provenance", () => {
		const added = new Map<string, Set<number>>([
			["src/bad.ts", new Set([1, 2, 3])],
			["src/existing.ts", new Set([2])],
		]);
		const { raws, matches, kept } = opengrepFindingsFromOutput(CAPTURE, added);
		expect(matches).toBe(2);
		expect(kept).toBe(1);
		expect(raws[0]).toMatchObject({
			path: "src/bad.ts",
			line: 2,
			severity: "major",
			kind: "security",
			provenance: "opengrep:muse.javascript.eval-usage",
		});
		expect(raws[0]?.body).toContain("return eval(input);");
	});

	test("a rule outside the vendored corpus is dropped when the corpus is known", () => {
		const { raws } = opengrepFindingsFromOutput(
			CAPTURE,
			new Map([["src/bad.ts", new Set([2])]]),
			new Set(["muse.javascript.other-rule"]),
		);
		expect(raws).toEqual([]);
	});
});

describe("runOpengrepStage", () => {
	const diff: PrDiff = {
		base: "main",
		diff: "",
		changedFiles: ["src/bad.ts"],
		addedLines: new Map([["src/bad.ts", new Set([1, 2, 3])]]),
	};
	const fakeRun: Run = (argv) => {
		const [cmd, ...rest] = argv as string[];
		if (cmd === "git" && rest[0] === "show")
			return {
				exitCode: 0,
				stdout: "export function run(input: string) {\n\treturn eval(input);\n}\n",
				stderr: "",
			};
		if ((cmd as string).endsWith("opengrep-fake"))
			return { exitCode: 0, stdout: CAPTURE, stderr: "" };
		return { exitCode: 127, stdout: "", stderr: `unexpected argv: ${argv.join(" ")}` };
	};

	test("materialises head files, scans, and raises the added-line finding", () => {
		const result = runOpengrepStage({
			run: fakeRun,
			cwd: "/tmp",
			headSha: "headsha123456",
			diff,
			timeoutMs: 5000,
			binary: { ok: true, path: "/fake/opengrep-fake", source: "env" },
		});
		expect(result.run.status).toBe("ran");
		expect(result.raws).toHaveLength(1);
		expect(result.raws[0]?.provenance).toBe("opengrep:muse.javascript.eval-usage");
	});

	test("an unresolvable binary is a failed stage with the reason", () => {
		const result = runOpengrepStage({
			run: fakeRun,
			cwd: "/tmp",
			headSha: "headsha123456",
			diff,
			timeoutMs: 5000,
			binary: { ok: false, error: "no pinned build for this platform" },
		});
		expect(result.run).toMatchObject({ stage: "opengrep", status: "failed" });
		expect(result.run.detail).toContain("no pinned build");
	});

	test("a diff with only unscannable files runs clean without a binary", () => {
		const result = runOpengrepStage({
			run: fakeRun,
			cwd: "/tmp",
			headSha: "headsha123456",
			diff: { ...diff, changedFiles: ["assets/logo.png", "dist/app.min.js"] },
			timeoutMs: 5000,
			binary: { ok: false, error: "must not be consulted" },
		});
		expect(result.run).toMatchObject({ status: "ran" });
		expect(result.raws).toEqual([]);
	});
});
