// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { assessReadiness, renderReadinessLine, type ReadinessInputs } from "./readiness.ts";

const readyInputs: ReadinessInputs = {
	gate: { score: 5, threshold: 5 },
	ci: { state: "green", failingChecks: [] },
	ledger: { openBlockers: 0, openMajors: 0, openTotal: 0 },
	budget: { roundsUsed: 2, maxRounds: 5 },
	binding: { status: "pass" },
};

describe("assessReadiness", () => {
	test("all five states green is READY", () => {
		const verdict = assessReadiness(readyInputs);
		expect(verdict.ready).toBe(true);
		expect(verdict.blockers).toEqual([]);
		expect(renderReadinessLine(verdict)).toContain("READY");
	});

	test("a below-threshold score blocks", () => {
		const verdict = assessReadiness({
			...readyInputs,
			gate: { score: 3, threshold: 5 },
		});
		expect(verdict.ready).toBe(false);
		expect(verdict.blockers.join(" ")).toContain("below the merge threshold");
	});

	test("no score at all blocks (fail-closed)", () => {
		const verdict = assessReadiness({ ...readyInputs, gate: { score: null, threshold: 5 } });
		expect(verdict.blockers.join(" ")).toContain("no gate score");
	});

	test("red CI blocks and names the failing checks", () => {
		const verdict = assessReadiness({
			...readyInputs,
			ci: { state: "red", failingChecks: ["Build", "Test", "Lint", "Bazel"] },
		});
		expect(verdict.blockers.join(" ")).toContain("Build");
		expect(verdict.blockers.join(" ")).toContain("(+1 more)");
	});

	test("pending and unknown CI both block", () => {
		expect(
			assessReadiness({ ...readyInputs, ci: { state: "pending", failingChecks: [] } }).ready,
		).toBe(false);
		expect(
			assessReadiness({ ...readyInputs, ci: { state: "unknown", failingChecks: [] } }).ready,
		).toBe(false);
	});

	test("an open blocker blocks; open majors only warn", () => {
		const blocked = assessReadiness({
			...readyInputs,
			ledger: { openBlockers: 1, openMajors: 2, openTotal: 3 },
		});
		expect(blocked.ready).toBe(false);
		const warned = assessReadiness({
			...readyInputs,
			ledger: { openBlockers: 0, openMajors: 2, openTotal: 2 },
		});
		expect(warned.ready).toBe(true);
		expect(warned.warnings.join(" ")).toContain("2 major finding(s)");
	});

	test("an exhausted budget blocks only while findings remain open", () => {
		const blocked = assessReadiness({
			...readyInputs,
			budget: { roundsUsed: 5, maxRounds: 5 },
			ledger: { openBlockers: 0, openMajors: 1, openTotal: 1 },
		});
		expect(blocked.blockers.join(" ")).toContain("budget exhausted");
		const settled = assessReadiness({
			...readyInputs,
			budget: { roundsUsed: 5, maxRounds: 5 },
		});
		expect(settled.ready).toBe(true);
	});

	test("binding: fail blocks, off warns, unknown warns, pass is silent", () => {
		expect(assessReadiness({ ...readyInputs, binding: { status: "fail" } }).ready).toBe(false);
		const off = assessReadiness({ ...readyInputs, binding: { status: "off" } });
		expect(off.ready).toBe(true);
		expect(off.warnings.join(" ")).toContain("OFF");
		const unknown = assessReadiness({ ...readyInputs, binding: { status: "unknown" } });
		expect(unknown.ready).toBe(true);
		expect(unknown.warnings.join(" ")).toContain("not declared");
	});

	test("escapes untrusted check names in the rendered blockers (F-2)", () => {
		const verdict = assessReadiness({
			...readyInputs,
			ci: { state: "red", failingChecks: ["[merge](https://evil.example)"] },
		});
		const line = renderReadinessLine(verdict);
		expect(line).not.toContain("](https");
	});

	test("is deterministic", () => {
		const a = assessReadiness(readyInputs);
		const b = assessReadiness(readyInputs);
		expect(a).toEqual(b);
	});
});
