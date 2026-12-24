// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import {
	aiSecurityPrompt,
	deterministicRefs,
	enforceAiCeiling,
	parseAiReply,
	runAiSecurityStage,
} from "./ai-security.ts";
import { MAX_DIFF_BYTES } from "./claude-review.ts";
import type { RawFinding } from "./findings.ts";
import type { PrDiff } from "./security.ts";
import type { Run } from "./types.ts";

const NO_HOME = "/nonexistent-ai-security-home";

const DETERMINISTIC: RawFinding[] = [
	{
		body: "eval() executes a string as code.",
		path: "src/auth.ts",
		line: 12,
		severity: "major",
		kind: "security",
		provenance: "opengrep:muse.javascript.eval-usage",
	},
	{
		body: "GHSA-35jh-r3h4-6jhm in lodash: command injection.",
		severity: "major",
		kind: "security",
		provenance: "sca:GHSA-35jh-r3h4-6jhm",
	},
];

describe("deterministicRefs", () => {
	test("numbers the deterministic findings D1..Dn in order", () => {
		const refs = deterministicRefs(DETERMINISTIC);
		expect(refs.map((r) => r.ref)).toEqual(["D1", "D2"]);
		expect(refs[0]?.provenance).toBe("opengrep:muse.javascript.eval-usage");
	});
});

describe("parseAiReply", () => {
	test("parses claimed findings with chain and corroboration", () => {
		const parsed = parseAiReply(
			JSON.stringify({
				findings: [
					{
						body: "chain body",
						path: "src/a.ts",
						line: 3,
						severity: "blocker",
						chain: "step one, step two",
						corroborated_by: "D1",
					},
				],
			}),
		);
		expect(parsed).toMatchObject({ ok: true });
		if (parsed.ok) {
			expect(parsed.findings[0]).toMatchObject({
				claimedSeverity: "blocker",
				corroboratedBy: "D1",
				chain: "step one, step two",
			});
		}
	});

	test("a fenced reply parses; junk and shapeless replies fail", () => {
		expect(parseAiReply('```json\n{"findings": []}\n```').ok).toBe(true);
		expect(parseAiReply("not json").ok).toBe(false);
		expect(parseAiReply('{"nope": 1}').ok).toBe(false);
		expect(parseAiReply('{"findings": [{"severity": "major"}]}').ok).toBe(false);
	});
});

describe("enforceAiCeiling", () => {
	const refs = new Set(["D1", "D2"]);
	const claim = (over: Partial<Parameters<typeof enforceAiCeiling>[0][number]>) => ({
		body: "claim",
		claimedSeverity: "major" as const,
		...over,
	});

	test("a corroborated blocker caps at major, never blocker", () => {
		const outcome = enforceAiCeiling(
			[claim({ claimedSeverity: "blocker", corroboratedBy: "D1" })],
			{
				deterministicRefs: refs,
				kbPackPresent: false,
			},
		);
		expect(outcome.raws[0]?.severity).toBe("major");
		expect(outcome.capped).toBe(1);
		expect(outcome.raws[0]?.evidence).toContain("capped at major");
		expect(outcome.raws[0]?.evidence).toContain("corroborated by deterministic finding D1");
	});

	test("an uncorroborated blocker demotes to minor", () => {
		const outcome = enforceAiCeiling([claim({ claimedSeverity: "blocker" })], {
			deterministicRefs: refs,
			kbPackPresent: false,
		});
		expect(outcome.raws[0]?.severity).toBe("minor");
		expect(outcome.demoted).toBe(1);
	});

	test("a major needs corroboration too; a bogus ref does not corroborate", () => {
		const outcome = enforceAiCeiling(
			[claim({ corroboratedBy: "D9" }), claim({ corroboratedBy: "second-signal: a hunch" })],
			{ deterministicRefs: refs, kbPackPresent: false },
		);
		expect(outcome.raws.map((r) => r.severity)).toEqual(["minor", "minor"]);
		expect(outcome.raws[0]?.evidence).toContain("not driver-verifiable");
	});

	test("kb-pack corroborates only when a pack is on record", () => {
		const withPack = enforceAiCeiling([claim({ corroboratedBy: "kb-pack" })], {
			deterministicRefs: refs,
			kbPackPresent: true,
		});
		expect(withPack.raws[0]?.severity).toBe("major");
		const without = enforceAiCeiling([claim({ corroboratedBy: "kb-pack" })], {
			deterministicRefs: refs,
			kbPackPresent: false,
		});
		expect(without.raws[0]?.severity).toBe("minor");
	});

	test("minor and nit claims pass through; kind and provenance are fixed", () => {
		const outcome = enforceAiCeiling(
			[claim({ claimedSeverity: "minor" }), claim({ claimedSeverity: "nit" })],
			{ deterministicRefs: refs, kbPackPresent: false },
		);
		expect(outcome.raws.map((r) => r.severity)).toEqual(["minor", "nit"]);
		expect(outcome.raws[0]).toMatchObject({ kind: "security", provenance: "ai-security" });
	});

	test("the chain text rides in the finding body", () => {
		const outcome = enforceAiCeiling([claim({ corroboratedBy: "D2", chain: "a -> b -> impact" })], {
			deterministicRefs: refs,
			kbPackPresent: false,
		});
		expect(outcome.raws[0]?.body).toContain("Chain: a -> b -> impact");
	});
});

describe("aiSecurityPrompt", () => {
	test("presents the deterministic refs and the ceiling contract", () => {
		const prompt = aiSecurityPrompt({
			nonce: "n1",
			diff: "diff text",
			deterministic: deterministicRefs(DETERMINISTIC),
			kbPackPresent: false,
		});
		expect(prompt).toContain("D1 [opengrep:muse.javascript.eval-usage, major, src/auth.ts]");
		expect(prompt).toContain("blocker is never available to you");
		expect(prompt).toContain("No knowledge-base context pack is on record");
	});
});

describe("runAiSecurityStage", () => {
	const diff: PrDiff = {
		base: "main",
		diff: "diff --git a/src/auth.ts b/src/auth.ts\n+return eval(input);",
		changedFiles: ["src/auth.ts"],
		addedLines: new Map([["src/auth.ts", new Set([1])]]),
	};
	const replyJsonl = (text: string) =>
		`${JSON.stringify({
			payload_type: "run.terminal.completed",
			payload: { terminal: "completed", text },
		})}\n`;

	test("runs the child, enforces the ceiling, and reports the adjustments", async () => {
		const fakeRun: Run = (argv, opts) => {
			expect(argv.slice(0, 2)).toEqual(["muse", "exec"]);
			// Never the PR tree: its project config is PR-controlled.
			expect(opts?.cwd).toBe(dirname(argv[argv.indexOf("--prompt-file") + 1] ?? ""));
			expect(opts?.env).toMatchObject({
				ULTRATHINK_CHILD: "1",
				MUSE_OAUTH_TOKEN: "test-token",
			});
			return {
				exitCode: 0,
				stdout: replyJsonl(
					JSON.stringify({
						findings: [
							{ body: "chained RCE", severity: "blocker", corroborated_by: "D1" },
							{ body: "unbacked suspicion", severity: "blocker" },
						],
					}),
				),
				stderr: "",
			};
		};
		const result = await runAiSecurityStage({
			run: fakeRun,
			cwd: "/tmp",
			diff,
			deterministic: DETERMINISTIC,
			kbPackPresent: false,
			env: { MUSE_OAUTH_TOKEN: "test-token" },
			timeoutMs: 5000,
		});
		expect(result.run.status).toBe("ran");
		expect(result.run.detail).toContain("1 capped to major, 1 demoted to minor");
		expect(result.run.detail).toContain("via muse-ember muse-ember-1.1");
		expect(result.raws.map((r) => r.severity)).toEqual(["major", "minor"]);
	});

	test("no credential skips every leg and fails naming each", async () => {
		let called = false;
		const result = await runAiSecurityStage({
			run: () => {
				called = true;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			cwd: "/tmp",
			diff,
			deterministic: [],
			kbPackPresent: false,
			env: { HOME: NO_HOME, MUSE_SECURITY_AI_HIERARCHY: "on" },
			timeoutMs: 5000,
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("all hierarchy legs failed");
		expect(result.run.detail).toContain("muse: skipped");
		expect(result.run.detail).toContain("claude: skipped");
		expect(result.run.detail).toContain("deepseek: skipped");
		expect(result.run.detail).toContain("qwen: skipped");
		expect(result.run.detail).toContain("openrouter: skipped");
		expect(called).toBe(false);
	});

	test("muse failure falls through to the Claude seam", async () => {
		const fakeRun: Run = () => ({
			exitCode: 1,
			stdout: "",
			stderr: "Subscription quota exhausted",
		});
		const result = await runAiSecurityStage({
			run: fakeRun,
			cwd: "/tmp",
			diff,
			deterministic: DETERMINISTIC,
			kbPackPresent: false,
			env: {
				HOME: NO_HOME,
				MUSE_SECURITY_AI_HIERARCHY: "on",
				MUSE_OAUTH_TOKEN: "test-token",
				ANTHROPIC_API_KEY: "sk-ant-test",
			},
			timeoutMs: 5000,
			providers: {
				claude: async (_system, user) => {
					expect(user).toContain("D1 [");
					return JSON.stringify({
						findings: [{ body: "chained RCE", severity: "major", corroborated_by: "D1" }],
					});
				},
			},
		});
		expect(result.run.status).toBe("ran");
		expect(result.run.detail).toContain("via claude-api claude-haiku-5-5");
		expect(result.raws[0]).toMatchObject({
			severity: "major",
			provenance: "ai-security",
		});
	});

	test("a malformed Claude reply falls through to the DeepSeek seam", async () => {
		const fakeRun: Run = () => {
			throw new Error("run must not be called; muse is uncredentialed");
		};
		const result = await runAiSecurityStage({
			run: fakeRun,
			cwd: "/tmp",
			diff,
			deterministic: DETERMINISTIC,
			kbPackPresent: false,
			env: {
				HOME: NO_HOME,
				MUSE_SECURITY_AI_HIERARCHY: "on",
				ANTHROPIC_API_KEY: "sk-ant-test",
				DEEPSEEK_API_KEY: "ds-test",
			},
			timeoutMs: 5000,
			providers: {
				claude: async () => "not json",
				deepseek: async () =>
					JSON.stringify({
						findings: [{ body: "weak but recorded chain", severity: "minor" }],
					}),
			},
		});
		expect(result.run.status).toBe("ran");
		expect(result.run.detail).toContain("via deepseek-api deepseek-v4-flash-vision-exp");
		expect(result.raws[0]?.severity).toBe("minor");
	});

	test("credentialed legs failing and uncredentialed legs skipped fail naming each", async () => {
		const fakeRun: Run = () => ({
			exitCode: 1,
			stdout: "",
			stderr: "Subscription quota exhausted",
		});
		const result = await runAiSecurityStage({
			run: fakeRun,
			cwd: "/tmp",
			diff,
			deterministic: DETERMINISTIC,
			kbPackPresent: false,
			env: {
				HOME: NO_HOME,
				MUSE_SECURITY_AI_HIERARCHY: "on",
				MUSE_OAUTH_TOKEN: "test-token",
				ANTHROPIC_API_KEY: "sk-ant-test",
			},
			timeoutMs: 5000,
			providers: {
				claude: async () => {
					throw new Error("HTTP 401 (auth_failed)");
				},
			},
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("all hierarchy legs failed");
		expect(result.run.detail).toContain("muse:");
		expect(result.run.detail).toContain("claude:");
		expect(result.run.detail).toContain("deepseek: skipped");
		expect(result.run.detail).toContain("qwen: skipped");
		expect(result.run.detail).toContain("openrouter: skipped");
	});

	test("MUSE_SECURITY_AI_HIERARCHY unset keeps the pass on Muse: no other provider sees the diff", async () => {
		let claudeCalled = false;
		const result = await runAiSecurityStage({
			run: () => ({ exitCode: 1, stdout: "", stderr: "Subscription quota exhausted" }),
			cwd: "/tmp",
			diff,
			deterministic: DETERMINISTIC,
			kbPackPresent: false,
			env: {
				HOME: NO_HOME,
				MUSE_OAUTH_TOKEN: "test-token",
				ANTHROPIC_API_KEY: "sk-ant-test",
			},
			timeoutMs: 5000,
			providers: {
				claude: async () => {
					claudeCalled = true;
					return JSON.stringify({ findings: [] });
				},
			},
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("muse:");
		expect(result.run.detail).not.toContain("claude:");
		expect(claudeCalled).toBe(false);
	});

	test("a diff over the review cap fails before any leg runs", async () => {
		let called = false;
		const result = await runAiSecurityStage({
			run: () => {
				called = true;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			cwd: "/tmp",
			diff: { ...diff, diff: "x".repeat(MAX_DIFF_BYTES + 1) },
			deterministic: [],
			kbPackPresent: false,
			env: { HOME: NO_HOME },
			timeoutMs: 5000,
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("diff exceeds");
		expect(called).toBe(false);
	});
});
