// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	aiSecurityPrompt,
	deterministicRefs,
	enforceAiCeiling,
	parseAiReply,
	runAiSecurityStage,
} from "./ai-security.ts";
import type { RawFinding } from "./findings.ts";
import type { PrDiff } from "./security.ts";
import type { Run } from "./types.ts";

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

	test("runs the child, enforces the ceiling, and reports the adjustments", () => {
		const fakeRun: Run = (argv, opts) => {
			expect(argv.slice(0, 2)).toEqual(["muse", "exec"]);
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
		const result = runAiSecurityStage({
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
		expect(result.raws.map((r) => r.severity)).toEqual(["major", "minor"]);
	});

	test("no resolvable token fails the stage with the reason, no child run", () => {
		let called = false;
		const result = runAiSecurityStage({
			run: () => {
				called = true;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			cwd: "/tmp",
			diff,
			deterministic: [],
			kbPackPresent: false,
			env: {},
			timeoutMs: 5000,
		});
		expect(result.run.status).toBe("failed");
		expect(result.run.detail).toContain("muse auth missing");
		expect(called).toBe(false);
	});
});
