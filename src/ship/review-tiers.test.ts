// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ULTRATHINK-54: the ruled escalation ladder (OD-1 Option A) and its
 * trigger (UPLIFT Q3: N=2 unresolved rounds, or a repeated identical
 * finding; ladder exhausted -> hold for the last-resort work order).
 */
import { describe, expect, test } from "bun:test";
import {
	ESCALATION_UNRESOLVED_ROUNDS,
	evaluateEscalation,
	resolveReviewTiers,
	TIER1_CLAUDE_MODEL_ENV,
	TIER1_DEFAULT_MODEL,
	TIER2_DEFAULT_MODEL,
	TIER2_OPENROUTER_MODEL_ENV,
} from "./review-tiers.ts";

describe("resolveReviewTiers (OD-1 Option A)", () => {
	test("the ladder is muse -> claude Sonnet-class -> openrouter stronger :free", () => {
		const tiers = resolveReviewTiers({});
		expect(tiers.map((t) => t.leg)).toEqual(["muse", "claude", "openrouter"]);
		expect(tiers[0]?.modelEnv).toEqual({});
		expect(tiers[1]?.modelEnv).toEqual({ [TIER1_CLAUDE_MODEL_ENV]: TIER1_DEFAULT_MODEL });
		expect(TIER1_DEFAULT_MODEL).toContain("sonnet");
		expect(tiers[2]?.modelEnv).toEqual({ [TIER2_OPENROUTER_MODEL_ENV]: TIER2_DEFAULT_MODEL });
		// The OpenRouter rung is a :free model, per the owner's standing ruling.
		expect(TIER2_DEFAULT_MODEL.endsWith(":free")).toBe(true);
		expect(TIER2_DEFAULT_MODEL).not.toBe("meta/muse-ember-1.1:free");
	});

	test("rung models are configuration: env overrides re-pin without code", () => {
		const tiers = resolveReviewTiers({
			ULTRATHINK_REVIEW_TIER1_CLAUDE_MODEL: "claude-opus-9-9",
			ULTRATHINK_REVIEW_TIER2_OPENROUTER_MODEL: "other/model:free",
		});
		expect(tiers[1]?.modelEnv[TIER1_CLAUDE_MODEL_ENV]).toBe("claude-opus-9-9");
		expect(tiers[2]?.modelEnv[TIER2_OPENROUTER_MODEL_ENV]).toBe("other/model:free");
	});

	test("tier 2's pin names the variable the live review consumes (F-1)", () => {
		expect(TIER2_OPENROUTER_MODEL_ENV).toBe("ULTRATHINK_OPENROUTER_MODEL");
	});

	test("a set-but-empty override falls back to the ruled default (F-2)", () => {
		const tiers = resolveReviewTiers({
			ULTRATHINK_REVIEW_TIER1_CLAUDE_MODEL: "",
			ULTRATHINK_REVIEW_TIER2_OPENROUTER_MODEL: "   ",
		});
		expect(tiers[1]?.modelEnv[TIER1_CLAUDE_MODEL_ENV]).toBe(TIER1_DEFAULT_MODEL);
		expect(tiers[2]?.modelEnv[TIER2_OPENROUTER_MODEL_ENV]).toBe(TIER2_DEFAULT_MODEL);
	});
});

describe("evaluateEscalation (UPLIFT Q3)", () => {
	const base = { currentTier: 0, tierCount: 3 };

	test("below the trigger nothing happens", () => {
		expect(evaluateEscalation({ ...base, unresolvedRounds: 0 }).action).toBe("none");
		expect(
			evaluateEscalation({ ...base, unresolvedRounds: ESCALATION_UNRESOLVED_ROUNDS - 1 }).action,
		).toBe("none");
	});

	test("N=2 unresolved rounds escalates one rung", () => {
		const d = evaluateEscalation({ ...base, unresolvedRounds: 2 });
		expect(d).toMatchObject({ action: "escalate", toTier: 1 });
	});

	test("a repeated identical finding escalates even on round one", () => {
		const d = evaluateEscalation({
			...base,
			unresolvedRounds: 1,
			repeatedFindingKey: "src/a.ts|correctness|abc",
		});
		expect(d).toMatchObject({ action: "escalate", toTier: 1 });
		if (d.action === "escalate") expect(d.reason).toContain("repeated identical finding");
	});

	test("the top rung holds instead of escalating past the ladder", () => {
		const d = evaluateEscalation({ unresolvedRounds: 5, currentTier: 2, tierCount: 3 });
		expect(d.action).toBe("hold");
		if (d.action === "hold") expect(d.reason).toContain("ladder exhausted");
	});

	test("an empty repeated-finding key is no detection (F-3)", () => {
		expect(
			evaluateEscalation({ ...base, unresolvedRounds: 1, repeatedFindingKey: "" }).action,
		).toBe("none");
		expect(
			evaluateEscalation({ ...base, unresolvedRounds: 1, repeatedFindingKey: "   " }).action,
		).toBe("none");
	});

	test("tier 1 escalates to tier 2", () => {
		const d = evaluateEscalation({ unresolvedRounds: 3, currentTier: 1, tierCount: 3 });
		expect(d).toMatchObject({ action: "escalate", toTier: 2 });
	});
});
