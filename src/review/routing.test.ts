// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_ROUTING_POLICY } from "./policy.ts";
import {
	budgetExhausted,
	buildRepoIndex,
	computeMetrics,
	degradeLanes,
	extractClaims,
	fileRisk,
	formatMetrics,
	parseMetricSamples,
	routeDiff,
	routeWithBudget,
	runMetricsCommand,
	tierForPaths,
	verifyDocsTruth,
	weeklyMetrics,
} from "./routing.ts";

function tmpRoot(): string {
	return mkdtempSync(join(tmpdir(), "routing-"));
}

function put(root: string, rel: string, content: string): void {
	const full = join(root, rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
}

describe("risk tiers", () => {
	test("auth fixture routes T3 even in a 1-line diff", () => {
		const decision = routeDiff([{ path: "src/auth/login.ts", added: 1, deleted: 0 }]);
		expect(decision.tier).toBe("T3");
		expect(decision.adversary).toBe(true);
		expect(decision.lanes).toContain("blocker-adversary");
		expect(decision.budget).toEqual(DEFAULT_ROUTING_POLICY.budgets.T3);
	});

	test("secrets and CI paths are always T3", () => {
		expect(fileRisk("config/secrets.yaml")).toBe("T3");
		expect(fileRisk(".github/workflows/ci.yml")).toBe("T3");
		expect(fileRisk("src/session/token.ts")).toBe("T3");
	});

	test("tier is the max over changed files", () => {
		expect(tierForPaths(["docs/guide.md", "src/auth/login.ts", "src/a.ts"])).toBe("T3");
		expect(tierForPaths(["docs/guide.md", "src/util.ts"])).toBe("T2");
		expect(tierForPaths(["docs/guide.md", "a.test.ts"])).toBe("T1");
		expect(tierForPaths(["docs/guide.md"])).toBe("T0");
		expect(tierForPaths([])).toBe("T0");
	});
});

describe("docs-truth deterministic check", () => {
	test("extracts commands, flags, env vars, and paths claims", () => {
		const claims = extractClaims(
			"Run `bun run test` with `--real-flag`, set `REAL_KEY`, see `src/real.ts`.",
			"docs/guide.md",
		);
		const kinds = claims.map((c) => `${c.kind}:${c.value}`);
		expect(kinds).toContain("command:bun run test");
		expect(kinds).toContain("flag:--real-flag");
		expect(kinds).toContain("env:REAL_KEY");
		expect(kinds).toContain("path:src/real.ts");
	});

	test("docs-only wrong-claim fixture produces a major with both-side citations", () => {
		const root = tmpRoot();
		try {
			put(root, "src/real.ts", "export const x = 1;\n");
			put(root, ".env.example", "REAL_KEY=1\n");
			put(root, "package.json", JSON.stringify({ scripts: { test: "bun test" } }));
			put(root, "src/cli.ts", "const flag = process.argv.includes('--real-flag');\n");
			const docs = [
				{
					path: "docs/guide.md",
					content:
						"Run `bun run doesnotexist` with `--fake-flag`, set `FAKE_KEY`, see `src/fake.ts`.\n",
				},
			];
			const findings = verifyDocsTruth(docs, root, buildRepoIndex(root));
			expect(findings.length).toBe(4);
			for (const finding of findings) {
				expect(finding.severity).toBe("major");
				expect(finding.docCitation).toMatch(/^docs\/guide\.md:\d+$/);
				expect(finding.repoCitation).toContain("repo:");
				expect(finding.message).toContain(finding.claim);
				expect(finding.message).toContain(finding.docCitation);
			}
			const claims = findings.map((f) => f.claim).sort();
			expect(claims).toEqual(["--fake-flag", "FAKE_KEY", "bun run doesnotexist", "src/fake.ts"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("correct claims verify clean against the repo", () => {
		const root = tmpRoot();
		try {
			put(root, "src/real.ts", "export const x = 1;\n");
			put(root, ".env.example", "REAL_KEY=1\n");
			put(root, "package.json", JSON.stringify({ scripts: { test: "bun test" } }));
			put(root, "src/cli.ts", "const flag = process.argv.includes('--real-flag');\n");
			const docs = [
				{
					path: "docs/guide.md",
					content: "Run `bun run test` with `--real-flag`, set `REAL_KEY`, see `src/real.ts`.\n",
				},
			];
			expect(verifyDocsTruth(docs, root)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("degradation ladder", () => {
	test("budget fixture degrades visibly and never drops the blocker adversary", () => {
		const decision = routeWithBudget(["src/auth/login.ts", "src/util.ts"], {
			tokens: 999_999,
			llmCalls: 99,
			timeMs: 999_999,
		});
		expect(decision.tier).toBe("T3");
		expect(decision.coverage).toBe("degraded");
		expect(decision.dropped).toEqual(["speculative", "advisory", "minor-prover"]);
		expect(decision.active).toEqual(["blocker-adversary"]);
		expect(decision.reason).toContain("coverage: degraded");
	});

	test("within budget keeps every lane at full coverage", () => {
		const budget = DEFAULT_ROUTING_POLICY.budgets.T2;
		const degraded = degradeLanes(
			["blocker-adversary", "minor-prover", "advisory", "speculative"],
			{ tokens: 1, llmCalls: 0, timeMs: 1 },
			budget,
		);
		expect(degraded.coverage).toBe("full");
		expect(degraded.dropped).toEqual([]);
		expect(budgetExhausted({ tokens: 1 }, budget)).toBe(false);
		expect(budgetExhausted({ tokens: budget.tokens }, budget)).toBe(true);
	});
});

describe("metrics CLI", () => {
	const SAMPLES = [
		{
			headSha: "a".repeat(40),
			at: "2026-12-01T10:00:00.000Z",
			category: "auth",
			outcome: "accepted" as const,
			shame: 80,
			costUsd: 0.1,
			latencyMs: 1000,
			escaped: false,
			majors: 2,
			majorOverrides: 1,
		},
		{
			headSha: "b".repeat(40),
			at: "2026-12-02T10:00:00.000Z",
			category: "auth",
			outcome: "rejected" as const,
			shame: 60,
			costUsd: 0.2,
			latencyMs: 2000,
			escaped: true,
			majors: 1,
			majorOverrides: 0,
		},
		{
			headSha: "c".repeat(40),
			at: "2026-12-03T10:00:00.000Z",
			category: "ci",
			outcome: "patched" as const,
			shame: 40,
			costUsd: 0.3,
			latencyMs: 3000,
			escaped: false,
			majors: 0,
			majorOverrides: 0,
		},
	];

	test("computeMetrics returns shame trend, survival, cost, p95, escape, override", () => {
		const metrics = computeMetrics(SAMPLES);
		expect(metrics.shameTrend.count).toBe(3);
		expect(metrics.shameTrend.meanOlder).toBe(80);
		expect(metrics.shameTrend.meanRecent).toBe(50);
		expect(metrics.shameTrend.delta).toBe(-30);
		const auth = metrics.blockerByCategory.find((r) => r.category === "auth")!;
		expect(auth.survivalRate).toBe(0.5);
		expect(auth.refutationRate).toBe(0.5);
		expect(metrics.costPerPrUsd).toBeCloseTo(0.2);
		expect(metrics.p95LatencyMs).toBeCloseTo(2900);
		expect(metrics.escapeRate).toBeCloseTo(1 / 3);
		expect(metrics.majorOverrideRate).toBeCloseTo(1 / 3);
		const text = formatMetrics(metrics);
		for (const label of [
			"shame trend",
			"blocker survival/refutation by category",
			"cost per PR",
			"p95 latency",
			"escape rate",
			"human override rate on majors",
		]) {
			expect(text).toContain(label);
		}
		expect(text).toContain("REFUSED");
		expect(text).toContain("REJECTED");
	});

	test("weeklyMetrics keeps only the trailing 7-day window", () => {
		const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
		const weekly = weeklyMetrics(
			[
				...SAMPLES,
				{ headSha: "d".repeat(40), at: "2026-11-20T10:00:00.000Z", shame: 10 },
				{ headSha: "e".repeat(40), at: "2026-12-09T10:00:00.000Z", shame: 10 },
				{ headSha: "f".repeat(40), at: "not-a-date", shame: 10 },
			],
			nowMs,
		);
		expect(weekly.sampleCount).toBe(3);
		expect(parseMetricSamples("\n")).toEqual([]);
		expect(() => parseMetricSamples("{not json}\n")).toThrow(/line 1/);
	});

	test("metrics CLI prints all five real metrics from the ledger file", async () => {
		const root = tmpRoot();
		try {
			const ledger = join(root, "review-metrics.jsonl");
			writeFileSync(ledger, `${SAMPLES.map((s) => JSON.stringify(s)).join("\n")}\n`);
			const { code, text } = await runMetricsCommand([], { cwd: root, metricsFile: ledger });
			expect(code).toBe(0);
			for (const label of [
				"shame trend",
				"blocker survival/refutation by category",
				"cost per PR",
				"p95 latency",
				"escape rate",
				"human override rate on majors",
			]) {
				expect(text).toContain(label);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("metrics CLI explicitly refuses per-author rankings", async () => {
		for (const args of [["--by-author"], ["--author", "someone"], ["leaderboard"]]) {
			const { code, text } = await runMetricsCommand(args, { cwd: tmpRoot() });
			expect(code).toBe(2);
			expect(text).toMatch(/refused/i);
			expect(text).toMatch(/per-author/i);
		}
	});
});
