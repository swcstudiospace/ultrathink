// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { parsePanelBrief } from "./brief.ts";
import {
	adversaryAdapter,
	claudeAdapter,
	emberAdapter,
	kbAdapter,
	LENS_TOKEN_ESTIMATES,
	MAX_ADVERSARY_FINDINGS,
	securityAdapter,
} from "./adapters.ts";

const HEAD = "d".repeat(40);

function panelCtx() {
	const brief = parsePanelBrief({
		repo: "o/r",
		pr: 7,
		headSha: HEAD,
		base: "main",
		tier: "T2",
		lenses: ["kb-context", "ember", "claude", "security", "adversary"],
		perPrTokenCeiling: 1_000_000,
		runId: "run-1",
	});
	return {
		brief,
		diff: "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
		changedFiles: ["a.ts"],
		headSha: HEAD,
		cwd: "/tmp",
		timeoutMs: 1_000,
	};
}

describe("emberAdapter", () => {
	test("translates score comments to ember-provenance raws", async () => {
		const adapter = emberAdapter(async () =>
			JSON.stringify({
				score: 4,
				confidence: 0.7,
				comments: ["leak here"],
				model: "m",
				headSha: HEAD,
			}),
		);
		const out = await adapter.run(panelCtx(), []);
		expect(out.stageRuns).toEqual([
			{ stage: "ember", status: "ran", detail: "score 4 confidence 0.7" },
		]);
		expect(out.raws).toHaveLength(1);
	});
});

describe("claudeAdapter", () => {
	test("returns failed run when the CLI review fails", async () => {
		const adapter = claudeAdapter({
			run: () => ({ exitCode: 1, stdout: "", stderr: "nope" }),
		});
		const out = await adapter.run(panelCtx(), []);
		expect(out.stageRuns[0]?.status).toBe("failed");
		expect(out.raws).toHaveLength(0);
	});
});

describe("securityAdapter", () => {
	test("reports skipped stages when the trio is disabled", async () => {
		const adapter = securityAdapter({ env: {} });
		const out = await adapter.run(panelCtx(), []);
		expect(out.raws).toHaveLength(0);
		expect(out.stageRuns.length).toBeGreaterThan(0);
	});
});

describe("kbAdapter", () => {
	test("records part coverage and finds nothing itself", async () => {
		const adapter = kbAdapter();
		const out = await adapter.run(panelCtx(), []);
		expect(out.raws).toHaveLength(0);
		expect(out.stageRuns[0]?.status).toBe("ran");
	});
});

describe("adversaryAdapter", () => {
	test("marks refuted and survived claims with adversary provenance", async () => {
		const adapter = adversaryAdapter(async (_system, user) =>
			user.includes("shaky")
				? JSON.stringify({ verdict: "refuted", counterexample: "counter" })
				: JSON.stringify({ verdict: "survived", refutationLog: ["checked witness"] }),
		);
		const prior = [
			{ body: "shaky claim", severity: "major", kind: "correctness", provenance: "ember" },
			{ body: "solid claim", severity: "minor", kind: "correctness", provenance: "ember" },
		];
		const out = await adapter.run(panelCtx(), prior as never);
		expect(out.raws).toHaveLength(2);
		expect((out.raws[0] as { body: string }).body).toContain("refuted");
		expect((out.raws[1] as { body: string }).body).toContain("survived");
	});
});

describe("adversary cap", () => {
	test("refutes at most MAX_ADVERSARY_FINDINGS and reports the truncation", async () => {
		const adapter = adversaryAdapter(async () =>
			JSON.stringify({ verdict: "survived", refutationLog: ["checked witness"] }),
		);
		const prior = Array.from({ length: MAX_ADVERSARY_FINDINGS + 5 }, (_, index) => ({
			body: `claim ${index}`,
			severity: "minor",
			kind: "correctness",
			provenance: "ember",
		}));
		const out = await adapter.run(panelCtx(), prior as never);
		expect(out.raws).toHaveLength(MAX_ADVERSARY_FINDINGS);
		expect(out.stageRuns[0]?.detail).toContain("over cap skipped");
	});
});
describe("adversary estimate", () => {
	test("estimates the capped worst case, not one finding", () => {
		const adapter = adversaryAdapter(async () =>
			JSON.stringify({ verdict: "survived", refutationLog: ["x"] }),
		);
		expect(adapter.estimatedTokens).toBe(LENS_TOKEN_ESTIMATES.adversary * MAX_ADVERSARY_FINDINGS);
	});
});
describe("lens estimates", () => {
	test("every lens carries a positive default estimate", () => {
		for (const estimate of Object.values(LENS_TOKEN_ESTIMATES)) {
			expect(estimate).toBeGreaterThan(0);
		}
		expect(Object.keys(LENS_TOKEN_ESTIMATES)).toHaveLength(5);
	});
});
