// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	type PolicyDocument,
	resolvePolicy,
	stableBucket,
	validatePolicy,
} from "./control-plane.ts";

const DOC: PolicyDocument = {
	version: 1,
	base: {
		tiers: {
			high: { label: "Muse Wonder", model: "muse/wonder" },
			medium: { label: "Muse Ember", model: "muse/ember" },
			low: { label: "Muse Spark", model: "muse/spark" },
		},
		phaseBias: 0.5,
		adverseConfidenceAt: 0.4,
		favourableConfidenceAbove: 0.7,
	},
	bounds: {
		phaseBias: { min: 0, max: 1 },
		adverseConfidenceAt: { min: 0.1, max: 0.6 },
		favourableConfidenceAbove: { min: 0.5, max: 0.9 },
	},
	repos: {
		"swc/ultrathink": { adverseConfidenceAt: 0.3 },
	},
	canary: {
		percent: 50,
		patch: { adverseConfidenceAt: 0.5 },
	},
};

describe("validatePolicy (feature 13)", () => {
	test("a well-formed document inside its bounds validates clean", () => {
		expect(validatePolicy(DOC)).toEqual([]);
	});

	test("a threshold outside the owner-set bounds is invalid on its face", () => {
		const bad: PolicyDocument = {
			...DOC,
			base: { ...DOC.base, adverseConfidenceAt: 0.9 },
		};
		expect(validatePolicy(bad).join(" ")).toContain("outside the owner-set bounds");
	});

	test("a null label in the DATA is a validation error, not a crash (F-1)", () => {
		const bad = {
			...DOC,
			base: { ...DOC.base, tiers: { ...DOC.base.tiers, low: { label: null, model: "m" } } },
		} as unknown as PolicyDocument;
		expect(validatePolicy(bad).join(" ")).toContain('tier "low"');
	});

	test("NaN defeats no check: it is rejected explicitly (F-2)", () => {
		const bad: PolicyDocument = { ...DOC, base: { ...DOC.base, phaseBias: Number.NaN } };
		expect(validatePolicy(bad).join(" ")).toContain("finite number");
		const badCanary: PolicyDocument = { ...DOC, canary: { percent: Number.NaN, patch: {} } };
		expect(validatePolicy(badCanary).join(" ")).toContain("percent");
	});

	test("the override+canary COMBINATION is validated, not just the parts (F-3)", () => {
		// Override alone: favourable 0.56 vs base adverse 0.4 — fine.
		// Canary alone: adverse 0.58 vs base favourable 0.7 — fine.
		// Composed: adverse 0.58 vs favourable 0.56 — inverted, invalid.
		const breaching: PolicyDocument = {
			...DOC,
			repos: { "swc/ultrathink": { favourableConfidenceAbove: 0.56 } },
			canary: { percent: 50, patch: { adverseConfidenceAt: 0.58 }, repos: ["swc/ultrathink"] },
		};
		expect(validatePolicy(breaching).join(" ")).toContain("repos.swc/ultrathink+canary");
	});

	test("a document with missing structure earns defects, never a crash (F-6)", () => {
		const noBounds = { ...DOC, bounds: undefined } as unknown as PolicyDocument;
		expect(validatePolicy(noBounds).length).toBeGreaterThan(0);
		const noBase = { ...DOC, base: null } as unknown as PolicyDocument;
		expect(validatePolicy(noBase).join(" ")).toContain("base");
		expect(validatePolicy(null as unknown as PolicyDocument)[0]).toContain("missing");
	});

	test("a missing tier model is a defect", () => {
		const bad: PolicyDocument = {
			...DOC,
			base: { ...DOC.base, tiers: { ...DOC.base.tiers, low: { label: "", model: "" } } },
		};
		expect(validatePolicy(bad).join(" ")).toContain('tier "low"');
	});
});

describe("resolvePolicy", () => {
	test("base for an unlisted repo, override for a listed one", () => {
		expect(resolvePolicy(DOC, "swc/other", "subject-a").policy.adverseConfidenceAt).toBe(0.4);
		const overridden = resolvePolicy({ ...DOC, canary: undefined }, "swc/ultrathink", "subject-a");
		expect(overridden.policy.adverseConfidenceAt).toBe(0.3);
		expect(overridden.source).toBe("repo-override");
	});

	test("canary bucketing is stable: the same subject always lands the same way", () => {
		expect(stableBucket("subject-a")).toBe(stableBucket("subject-a"));
		const first = resolvePolicy(DOC, "swc/other", "subject-a");
		const second = resolvePolicy(DOC, "swc/other", "subject-a");
		expect(first.canaryApplied).toBe(second.canaryApplied);
		if (first.canaryApplied) expect(first.policy.adverseConfidenceAt).toBe(0.5);
	});

	test("a 0% canary applies to nobody; 100% to everybody in scope", () => {
		const none: PolicyDocument = {
			...DOC,
			canary: { percent: 0, patch: { adverseConfidenceAt: 0.5 } },
		};
		expect(resolvePolicy(none, "swc/other", "subject-a").canaryApplied).toBe(false);
		const all: PolicyDocument = {
			...DOC,
			canary: { percent: 100, patch: { adverseConfidenceAt: 0.5 } },
		};
		expect(resolvePolicy(all, "swc/other", "subject-a").canaryApplied).toBe(true);
	});
});
