// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { planPreflight } from "./planner.ts";

describe("preflight dry-run planner", () => {
	test("all fabrics in sandbox: admissible, every step planned, version 1", () => {
		const plan = planPreflight({ fabrics: "all", env: {} });
		expect(plan.admissible).toBe(true);
		expect(plan.fabrics.map((f) => f.fabric)).toEqual([
			"claude-code",
			"grok-build",
			"hermes",
			"muse",
			"omp",
			"prime-agent",
		]);
		for (const f of plan.fabrics) {
			expect(f.version).toBe(1);
			expect(f.live).toBe(false);
			expect(f.steps.every((s) => s.status === "planned")).toBe(true);
			expect(f.admissible).toBe(true);
		}
	});

	test("deterministic: identical request, identical hash; reordered input, identical hash", () => {
		const a = planPreflight({ fabrics: ["omp", "hermes"], env: {} });
		const b = planPreflight({ fabrics: ["hermes", "omp", "omp"], env: {} });
		expect(a.planHash).toBe(b.planHash);
		expect(a.planHash).toMatch(/^[0-9a-f]{64}$/);
		expect(planPreflight({ fabrics: ["omp"], mode: "live", env: {} }).planHash).not.toBe(
			a.planHash,
		);
	});

	test("live without gates blocks the mode-gate step and everything after it", () => {
		const plan = planPreflight({ fabrics: ["omp"], mode: "live", env: {} });
		const fabric = plan.fabrics[0];
		expect(plan.admissible).toBe(false);
		expect(fabric?.admissible).toBe(false);
		expect(fabric?.steps.find((s) => s.step === "mode-gate")).toEqual({
			step: "mode-gate",
			status: "blocked",
			reason: "live_gate_closed:env",
		});
		expect(fabric?.steps.find((s) => s.step === "conform")?.status).toBe("blocked");
		expect(fabric?.live).toBe(false);
	});

	test("live with both gates is planned and marked live", () => {
		const plan = planPreflight({
			fabrics: ["omp"],
			mode: "live",
			allowlist: ["omp"],
			env: { ULTRATHINK_PREFLIGHT_LIVE: "1" },
		});
		expect(plan.admissible).toBe(true);
		expect(plan.fabrics[0]?.live).toBe(true);
	});

	test("unknown fabric and disjoint versions block at their step", () => {
		const unknown = planPreflight({ fabrics: ["nope"], env: {} });
		expect(unknown.fabrics[0]?.steps[0]).toEqual({
			step: "manifest",
			status: "blocked",
			reason: "unknown_fabric",
		});
		expect(unknown.admissible).toBe(false);

		const disjoint = planPreflight({ fabrics: ["omp"], offeredVersions: [9], env: {} });
		expect(disjoint.fabrics[0]?.steps.find((s) => s.step === "negotiate")).toEqual({
			step: "negotiate",
			status: "blocked",
			reason: "no_common_version",
		});
	});

	test("null mode plans manifest and gates but blocks conformance as no_adapter", () => {
		const plan = planPreflight({ fabrics: ["omp"], mode: "null", env: {} });
		const fabric = plan.fabrics[0];
		expect(fabric?.steps.find((s) => s.step === "mode-gate")?.status).toBe("planned");
		expect(fabric?.steps.find((s) => s.step === "conform")).toEqual({
			step: "conform",
			status: "blocked",
			reason: "no_adapter",
		});
		expect(fabric?.admissible).toBe(false);
	});

	test("empty fabric list is inadmissible, never vacuously admissible", () => {
		expect(planPreflight({ fabrics: [], env: {} }).admissible).toBe(false);
	});
});
