// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createCountingProvider,
	loadGsdContext,
	runCascade,
	toHitlClarifications,
	type DeterministicResults,
} from "./cascade.ts";
import {
	CASCADE_POLICY_VERSION,
	createProviderRegistry,
	type DiffSummary,
	type ReviewProvider,
} from "./policy.ts";

const PASS: DeterministicResults = {
	check: "pass",
	lint: "pass",
	deadcode: "pass",
	coverage: "pass",
};

const emberFive: ReviewProvider = {
	name: "ember",
	review: async () => ({ score: 5 }),
};

function largeDiff(): DiffSummary {
	return {
		lines: 800,
		files: [
			{ path: "src/feature.ts", added: 500, deleted: 300 },
			{ path: "src/other.ts", added: 100, deleted: 100 },
		],
	};
}

describe("deterministic supremacy", () => {
	test("check/lint/deadcode/coverage fail + Ember 5 => fail", async () => {
		for (const gate of ["check", "lint", "deadcode", "coverage"] as const) {
			const deterministic: DeterministicResults = { ...PASS, [gate]: "fail" as const };
			const counted = createCountingProvider(emberFive);
			const result = await runCascade({
				diff: largeDiff(),
				deterministic,
				provider: counted.provider,
			});
			expect(result.verdict).toBe("fail");
			expect(result.llmScore).toBe(5);
			expect(result.reason).toContain(gate);
			expect(counted.calls()).toBe(result.llmCalls);
		}
	});
});

describe("skip economics", () => {
	test("test-only diff with passing gates => 0 LLM calls, pass", async () => {
		const counted = createCountingProvider(emberFive);
		const diff: DiffSummary = {
			lines: 12,
			files: [{ path: "src/feature.test.ts", added: 10, deleted: 2 }],
		};
		const result = await runCascade({ diff, deterministic: PASS, provider: counted.provider });
		expect(result.skippedLlm).toBe(true);
		expect(result.llmCalls).toBe(0);
		expect(counted.calls()).toBe(0);
		expect(result.verdict).toBe("pass");
	});

	test("very small diff with passing gates => 0 LLM calls", async () => {
		const counted = createCountingProvider(emberFive);
		const diff: DiffSummary = {
			lines: 8,
			files: [{ path: "src/feature.ts", added: 6, deleted: 2 }],
		};
		const result = await runCascade({ diff, deterministic: PASS, provider: counted.provider });
		expect(result.skippedLlm).toBe(true);
		expect(result.llmCalls).toBe(0);
		expect(result.verdict).toBe("pass");
	});

	test("large diff escalates to the LLM", async () => {
		const counted = createCountingProvider(emberFive);
		const result = await runCascade({
			diff: largeDiff(),
			deterministic: PASS,
			provider: counted.provider,
		});
		expect(result.skippedLlm).toBe(false);
		expect(result.llmCalls).toBe(1);
		expect(result.verdict).toBe("pass");
		expect(result.escalationReasons.join(" ")).toContain("not very small");
	});

	test("risky-path hit escalates even when small", async () => {
		const counted = createCountingProvider(emberFive);
		const diff: DiffSummary = {
			lines: 5,
			files: [{ path: "src/auth/login.ts", added: 4, deleted: 1 }],
		};
		const result = await runCascade({ diff, deterministic: PASS, provider: counted.provider });
		expect(result.llmCalls).toBe(1);
		expect(result.escalationReasons.join(" ")).toContain("risky path");
	});

	test("deadcode anomaly and coverage anomaly escalate", async () => {
		const counted = createCountingProvider(emberFive);
		const small: DiffSummary = {
			lines: 5,
			files: [{ path: "src/feature.ts", added: 4, deleted: 1 }],
		};
		const deadcode = await runCascade({
			diff: small,
			deterministic: { ...PASS, deadcodeAnomaly: true },
			provider: counted.provider,
		});
		expect(deadcode.llmCalls).toBe(1);
		expect(deadcode.escalationReasons.join(" ")).toContain("deadcode anomaly");
		const coverage = await runCascade({
			diff: small,
			deterministic: { ...PASS, coverageDeltaPoints: -9 },
			provider: counted.provider,
		});
		expect(coverage.llmCalls).toBe(1);
		expect(coverage.escalationReasons.join(" ")).toContain("coverage anomaly");
	});
});

describe("GSD context", () => {
	test("prompt contains the phase goal from .planning/phases/<n>-*/**-PLAN.md", async () => {
		const root = mkdtempSync(join(tmpdir(), "cascade-gsd-"));
		try {
			const phaseDir = join(root, ".planning", "phases", "161-quality-cascade");
			mkdirSync(phaseDir, { recursive: true });
			writeFileSync(
				join(phaseDir, "161-PLAN.md"),
				"# Phase 161 — Quality cascade\n\n## Goal\nThe cascade the Arena converged on: deterministic gates always win.\n\n## Acceptance\nDeterministic-fail + Ember-5 fixture implies verdict fail.\n",
			);
			const context = loadGsdContext(root);
			expect(context.present).toBe(true);
			expect(context.goal).toContain("deterministic gates always win");
			expect(context.phase).toContain("161");

			const counted = createCountingProvider(emberFive);
			const result = await runCascade({
				diff: largeDiff(),
				deterministic: PASS,
				provider: counted.provider,
				rootDir: root,
			});
			expect(result.gsd.present).toBe(true);
			expect(result.prompt).toContain("deterministic gates always win");
			expect(result.prompt).toContain("Phase goal");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("absence is labeled, never invented", () => {
		const root = mkdtempSync(join(tmpdir(), "cascade-absent-"));
		try {
			const context = loadGsdContext(root);
			expect(context.present).toBe(false);
			expect(context.label).toContain("absent");
			expect(context.goal).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("HITL surfacing", () => {
	test("a review asking questions never silently passes; blockingQuestions route to the HITL desk shape", async () => {
		const asking: ReviewProvider = {
			name: "ember",
			review: async () => ({
				score: 5,
				blockingQuestions: ["Does the acceptance allow a score-4 pass?"],
			}),
		};
		const result = await runCascade({ diff: largeDiff(), deterministic: PASS, provider: asking });
		expect(result.verdict).toBe("needs-hitl");
		expect(result.verdict).not.toBe("pass");
		expect(result.blockingQuestions).toHaveLength(1);
		expect(result.hitlQuestions).toEqual(result.blockingQuestions);
		const clarifications = toHitlClarifications(result.blockingQuestions);
		expect(clarifications).toHaveLength(1);
		expect(clarifications[0]?.blocking).toBe(true);
		expect(clarifications[0]?.question).toContain("acceptance");
		expect(clarifications[0]?.header.length).toBeLessThanOrEqual(12);
	});
});

describe("policy as versioned code + provider replaceability", () => {
	test("result echoes the policy version", async () => {
		const result = await runCascade({
			diff: largeDiff(),
			deterministic: PASS,
			provider: emberFive,
		});
		expect(result.policyVersion).toBe(CASCADE_POLICY_VERSION);
	});

	test("a different provider/transport registers without touching the cascade consumer", async () => {
		// The alternate provider below is written here, in the test, after the
		// cascade was built: registration alone makes it usable.
		const alternate: ReviewProvider = {
			name: "alternate-transport",
			review: async ({ prompt }) => {
				expect(prompt).toContain("Diff");
				return { score: 5 };
			},
		};
		const registry = createProviderRegistry([emberFive]);
		registry.register(alternate);
		expect(registry.names()).toContain("alternate-transport");
		const provider = registry.resolve("alternate-transport");
		expect(provider?.name).toBe("alternate-transport");
		const result = await runCascade({ diff: largeDiff(), deterministic: PASS, provider });
		expect(result.providerName).toBe("alternate-transport");
		expect(result.verdict).toBe("pass");
		expect(result.llmScore).toBe(5);
	});
});
