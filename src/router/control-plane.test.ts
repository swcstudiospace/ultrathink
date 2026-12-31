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
