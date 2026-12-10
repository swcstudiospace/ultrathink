// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { briefHash, parsePanelBrief, type PanelBrief } from "./brief.ts";
import {
	canonicalJson,
	PANEL_REPLACED_STAGE,
	synthesizePanel,
	VERDICT_REQUIRED_STAGES,
	verifyVerdict,
	VerdictError,
} from "./synthesis.ts";
import type { EnforcementDecision } from "../enforcement.ts";
import type { PanelRun } from "./waves.ts";

const HEAD = "e".repeat(40);
const SECRET = "synthesis-test-secret-minimum";

function brief(lenses = ["ember", "adversary"]) {
	return parsePanelBrief({
		repo: "o/r",
		pr: 9,
		headSha: HEAD,
		base: "main",
		tier: "T2",
		lenses,
		perPrTokenCeiling: 1_000_000,
		runId: "run-9",
	});
}

function runWith(
	b: PanelBrief,
	raws: { body: string; provenance: string; severity?: "major" | "minor"; evidence?: string }[],
): PanelRun {
	return {
		briefHash: briefHash(b),
		results: [],
		stageRuns: b.lenses.map((lens) => ({ stage: lens, status: "ran" as const })),
		raws: raws.map((raw) => ({
			severity: "major" as const,
			kind: "correctness" as const,
			...raw,
		})),
		estimatedTokens: 100,
		droppedInvalid: 0,
	};
}

function gateReadyRun(b: PanelBrief): PanelRun {
	return {
		...runWith(b, []),
		stageRuns: [
			{ stage: "ember", status: "ran" as const },
			{ stage: "security", status: "ran" as const },
			{ stage: "sca", status: "ran" as const },
			{ stage: "opengrep", status: "ran" as const },
			{ stage: "ai-security", status: "ran" as const },
		],
	};
}

function panelDecision(mode: string): EnforcementDecision {
	return {
		stages: [
			{
				stage: "panel",
				mode: mode as EnforcementDecision["stages"][number]["mode"],
				reasons: [{ code: "all-gates-satisfied", detail: "seam test" }],
			},
		],
	};
}

describe("synthesizePanel", () => {
	test("scores a clean run 5 with no missing rubric illusions", () => {
		const b = brief(["ember"]);
		const run = runWith(b, []);
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		expect(verdict.briefHash).toBe(run.briefHash);
		expect(verdict.panelComplete).toBe(true);
	});

	test("zeroes refuted findings only with a counterexample on record", () => {
		const b = brief();
		const shaky = {
			body: "shaky claim\nsecond line",
			provenance: "ember",
			severity: "major" as const,
		};
		const run = runWith(b, [
			shaky,
			{ body: "adversary refuted: shaky claim", provenance: "adversary", evidence: "counter" },
			{ body: "adversary refuted: solid claim", provenance: "adversary" },
			{ body: "solid claim", provenance: "ember", severity: "minor" as const },
		]);
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		const byTitle = new Map(
			verdict.findings.map((finding) => [finding.title, finding.disposition.status]),
		);
		expect(byTitle.get("shaky claim")).toBe("false-positive");
		expect(byTitle.get("solid claim")).toBe("open");
		expect(verdict.score.openMajors).toBe(0);
		expect(verdict.score.openMinors).toBe(1);
	});

	test("marks panelComplete false when a lens failed", () => {
		const b = brief(["ember", "claude"]);
		const run = {
			...runWith(b, [{ body: "x", provenance: "ember" }]),
			stageRuns: [
				{ stage: "ember", status: "ran" as const },
				{ stage: "claude", status: "failed" as const, detail: "boom" },
			],
		};
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		expect(verdict.panelComplete).toBe(false);
		expect(verdict.gateEligible).toBe(false);
	});

	test("gateEligible tolerates only the replaced incumbent stage", () => {
		const b = brief(["ember", "security"]);
		const base = runWith(b, []);
		const run = {
			...base,
			stageRuns: [
				{ stage: "ember", status: "ran" as const },
				{ stage: "security", status: "ran" as const },
				{ stage: "sca", status: "ran" as const },
				{ stage: "opengrep", status: "ran" as const },
				{ stage: "ai-security", status: "ran" as const },
			],
		};
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		expect(verdict.score.missingStages).toEqual([PANEL_REPLACED_STAGE]);
		expect(VERDICT_REQUIRED_STAGES).toContain("incumbent");
		expect(verdict.panelComplete).toBe(true);
		expect(verdict.gateEligible).toBe(true);
	});

	test("without an enforcement decision the historical gate rule applies", () => {
		const b = brief(["ember", "security"]);
		const verdict = synthesizePanel(b, gateReadyRun(b), { secret: SECRET, now: 100 });
		expect(verdict.enforcement).toBeNull();
		expect(verdict.gateEligible).toBe(true);
		expect(verifyVerdict(verdict, b, { secret: SECRET })).toBe(true);
	});

	test("an enforcing panel decision keeps gateEligible and is signed into the verdict", () => {
		const b = brief(["ember", "security"]);
		const decision = panelDecision("enforcing");
		const verdict = synthesizePanel(b, gateReadyRun(b), {
			secret: SECRET,
			now: 100,
			enforcement: decision,
		});
		expect(verdict.gateEligible).toBe(true);
		expect(verdict.enforcement).toEqual(decision);
		expect(verifyVerdict(verdict, b, { secret: SECRET })).toBe(true);
	});

	test("an advisory panel decision demotes gateEligible fail-closed", () => {
		const b = brief(["ember", "security"]);
		const verdict = synthesizePanel(b, gateReadyRun(b), {
			secret: SECRET,
			now: 100,
			enforcement: panelDecision("advisory"),
		});
		expect(verdict.panelComplete).toBe(true);
		expect(verdict.gateEligible).toBe(false);
		expect(verifyVerdict(verdict, b, { secret: SECRET })).toBe(true);
	});

	test("a decision without a panel entry demotes gateEligible fail-closed", () => {
		const b = brief(["ember", "security"]);
		const verdict = synthesizePanel(b, gateReadyRun(b), {
			secret: SECRET,
			now: 100,
			enforcement: { stages: [] },
		});
		expect(verdict.gateEligible).toBe(false);
	});
});

describe("verifyVerdict", () => {
	test("round-trips a verdict and rejects tampering", () => {
		const b = brief(["ember"]);
		const run = runWith(b, [{ body: "leak", provenance: "ember" }]);
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		expect(verifyVerdict(verdict, b, { secret: SECRET })).toBe(true);
		const tampered = { ...verdict, score: { ...verdict.score, score: 5 } };
		expect(() => verifyVerdict(tampered, b, { secret: SECRET })).toThrow("bad-signature");
		const wrongSecret = () => verifyVerdict(verdict, b, { secret: "wrong-secret-value-here" });
		expect(wrongSecret).toThrow("bad-signature");
	});

	test("rejects a verdict synthesized for another brief", () => {
		const b = brief(["ember"]);
		const other = brief(["ember", "claude"]);
		const run = runWith(b, [{ body: "leak", provenance: "ember" }]);
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		let caught: unknown;
		try {
			verifyVerdict(verdict, other, { secret: SECRET });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(VerdictError);
		expect((caught as VerdictError).kind).toBe("brief-mismatch");
		expect(() => synthesizePanel(other, run, { secret: SECRET, now: 100 })).toThrow(
			"brief-mismatch",
		);
	});

	test("rejects malformed verdicts and short secrets", () => {
		const b = brief(["ember"]);
		const run = runWith(b, []);
		const verdict = synthesizePanel(b, run, { secret: SECRET, now: 100 });
		expect(() => verifyVerdict(null as never, b, { secret: SECRET })).toThrow("bad-verdict");
		expect(() =>
			verifyVerdict({ ...verdict, score: null as never }, b, { secret: SECRET }),
		).toThrow("bad-verdict");
		expect(() =>
			verifyVerdict({ ...verdict, score: { score: Number.NaN } as never }, b, { secret: SECRET }),
		).toThrow("bad-verdict");
		expect(() => verifyVerdict(verdict, b, { secret: "short" })).toThrow("bad-secret");
		expect(() => synthesizePanel(b, run, { secret: "short", now: 100 })).toThrow("bad-secret");
		expect(verifyVerdict(verdict, b, { secret: SECRET })).toBe(true);
	});
});
describe("canonicalJson", () => {
	test("orders keys deterministically at every level", () => {
		expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":1}');
		expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
	});
});
