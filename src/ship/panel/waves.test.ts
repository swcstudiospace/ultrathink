// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { parsePanelBrief } from "./brief.ts";
import {
	bindRaws,
	PanelRunError,
	runPanel,
	WAVE_A,
	WAVE_B,
	type LensAdapter,
	type LensResult,
} from "./waves.ts";

const HEAD = "c".repeat(40);

function brief(lenses: string[] = ["ember", "adversary"], ceiling = 1_000_000) {
	return parsePanelBrief({
		repo: "o/r",
		pr: 1,
		headSha: HEAD,
		base: "main",
		tier: "T2",
		lenses,
		perPrTokenCeiling: ceiling,
		runId: "run-1",
	});
}
describe("wave order", () => {
	test("kb runs first and the adversary runs last", () => {
		expect(WAVE_A[0]).toBe("kb-context");
		expect(WAVE_B).toEqual(["adversary"]);
		expect(new Set([...WAVE_A, ...WAVE_B]).size).toBe(5);
	});
});

function echo(
	lens: "ember" | "adversary" | "claude",
	raws: unknown[] = [],
	estimate = 100,
): LensAdapter {
	return {
		lens,
		estimatedTokens: estimate,
		run: async (_ctx, prior) => ({
			stageRuns: [{ stage: lens, status: "ran", detail: `saw ${prior.length} priors` }],
			raws,
		}),
	};
}

describe("bindRaws", () => {
	test("binds strings and records, drops empties", () => {
		const { bound, dropped } = bindRaws("ember", [
			"a finding",
			{ body: "  ", severity: "major" },
			{ body: "with path", path: "a.ts", line: 3, severity: "nope", kind: "nope" },
			null,
			42,
			{ noBody: true },
		]);
		expect(bound).toHaveLength(2);
		expect(dropped).toBe(4);
		expect(bound[0]).toMatchObject({
			body: "a finding",
			severity: "major",
			kind: "correctness",
			provenance: "ember",
		});
		expect(bound[1]).toMatchObject({ path: "a.ts", line: 3 });
	});
});

describe("runPanel", () => {
	test("runs waves in order and threads priors to the adversary", async () => {
		const seen: string[] = [];
		const adversary: LensAdapter = {
			lens: "adversary",
			estimatedTokens: 10,
			run: async (_ctx, prior) => {
				seen.push(`adversary saw ${prior.length}`);
				return { stageRuns: [{ stage: "adversary", status: "ran" }], raws: [] };
			},
		};
		const run = await runPanel(brief(), [echo("ember", ["e1"]), adversary], "diff", ["a.ts"]);
		const lenses = run.results.map((r: LensResult) => r.lens);
		expect(lenses).toEqual(["ember", "adversary"]);
		expect(run.raws).toHaveLength(1);
		expect(seen).toEqual(["adversary saw 1"]);
	});

	test("isolates a throwing lens and keeps the panel going", async () => {
		const bomb: LensAdapter = {
			lens: "claude",
			estimatedTokens: 10,
			run: async () => {
				throw new Error("boom");
			},
		};
		const run = await runPanel(
			brief(["ember", "claude"]),
			[echo("ember", ["ok"]), bomb],
			"diff",
			[],
		);
		expect(run.raws).toHaveLength(1);
		expect(run.stageRuns).toContainEqual({ stage: "claude", status: "failed", detail: "boom" });
	});

	test("rejects an adapter for an off-brief lens before running anything", async () => {
		let ran = false;
		const off: LensAdapter = {
			lens: "claude",
			estimatedTokens: 10,
			run: async () => {
				ran = true;
				return { stageRuns: [], raws: [] };
			},
		};
		let caught: unknown;
		try {
			await runPanel(brief(["ember"]), [off], "diff", []);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PanelRunError);
		expect((caught as PanelRunError).kind).toBe("lens-not-on-brief");
		expect(ran).toBe(false);
	});
	test("fails when a brief lens has no adapter, running nothing", async () => {
		let ran = false;
		const only: LensAdapter = {
			lens: "ember",
			estimatedTokens: 10,
			run: async () => {
				ran = true;
				return { stageRuns: [], raws: [] };
			},
		};
		let caught: unknown;
		try {
			await runPanel(brief(["ember", "claude"]), [only], "diff", []);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PanelRunError);
		expect((caught as PanelRunError).kind).toBe("missing-lens");
		expect(ran).toBe(false);
	});
	test("degrades to ember-only when the estimate exceeds the ceiling", async () => {
		const run = await runPanel(
			brief(["ember", "claude", "adversary"], 150),
			[echo("ember", ["driver"], 100), echo("claude", ["c"], 100), echo("adversary", ["a"], 100)],
			"diff",
			[],
		);
		expect(run.degraded?.mode).toBe("degraded-driver-only");
		expect(run.results.map((r) => r.lens)).toEqual(["ember"]);
		expect(run.raws).toHaveLength(1);
	});

	test("accounts estimates by executed lens, not adapter position", async () => {
		const run = await runPanel(
			brief(["claude", "ember"]),
			[echo("ember", [], 30), echo("claude", [], 70)],
			"diff",
			[],
		);
		expect(run.estimatedTokens).toBe(100);
		expect(run.results.map((r) => r.lens)).toEqual(["ember", "claude"]);
	});

	test("disabled panel records a skipped stage run and runs no lens", async () => {
		let ran = false;
		const adapter: LensAdapter = {
			lens: "ember",
			estimatedTokens: 10,
			run: async () => {
				ran = true;
				return { stageRuns: [{ stage: "ember", status: "ran" }], raws: [] };
			},
		};
		const run = await runPanel(brief(["ember"]), [adapter], "diff", [], {
			stages: { panel: false },
			env: {},
		});
		expect(ran).toBe(false);
		expect(run.results).toEqual([]);
		expect(run.stageRuns).toEqual([
			{ stage: "panel", status: "skipped", detail: "disabled by ship.stages.panel" },
		]);
	});
	test("malformed MUSE_PANEL fails closed without running a lens", async () => {
		const run = await runPanel(brief(["ember"]), [echo("ember")], "diff", [], {
			env: { MUSE_PANEL: "banana" },
		});
		expect(run.results).toEqual([]);
		expect(run.stageRuns[0]).toMatchObject({ stage: "panel", status: "failed" });
	});
});
