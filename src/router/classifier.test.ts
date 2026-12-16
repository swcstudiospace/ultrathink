// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	ClassifierChain,
	createJevTierClassifier,
	type JevDecide,
	type TierClassifier,
} from "./classifier.ts";
import type { ClassifierOutcome, RouterClassifierConfig } from "./types.ts";
import type { JevDecideRequest, JevDecideResult } from "./classifier.ts";

const stub = (outcome: ClassifierOutcome | Error): TierClassifier => ({
	name: "stub",
	async classify() {
		if (outcome instanceof Error) throw outcome;
		return outcome;
	},
});

describe("classifier chain", () => {
	test("no providers → unavailable (heuristics are the live path)", async () => {
		const chain = new ClassifierChain([]);
		expect(await chain.classify({ prompt: "x" })).toEqual({ status: "unavailable" });
	});

	test("the first ok provider wins", async () => {
		const chain = new ClassifierChain([
			stub({ status: "failed" }),
			stub({ status: "ok", tier: "low", confidenceScore: 0.9 }),
			stub({ status: "ok", tier: "high", confidenceScore: 0.1 }),
		]);
		expect(await chain.classify({ prompt: "x" })).toEqual({
			status: "ok",
			tier: "low",
			confidenceScore: 0.9,
		});
	});

	test("throwing providers count as failed; all failed → failed", async () => {
		const chain = new ClassifierChain([stub(new Error("boom")), stub({ status: "failed" })]);
		expect(await chain.classify({ prompt: "x" })).toEqual({ status: "failed" });
	});
});

describe("jev adapter (behind config, on the Decisions path)", () => {
	test("disabled by configuration → no classifier is built", () => {
		const decide: JevDecide = async () => ({ answers: {} });
		const config: RouterClassifierConfig = { jevEnabled: false };
		expect(createJevTierClassifier({ enabled: config.jevEnabled, decide })).toBeUndefined();
	});

	test("enabled: tier choice and Default-completion probability become the outcome", async () => {
		const decide: JevDecide = async (request: JevDecideRequest): Promise<JevDecideResult> => {
			expect(request.questions.tier.type).toBe("choice");
			expect(request.questions.defaultCompletesWell.type).toBe("probability");
			return {
				answers: {
					tier: { choice: "high", confidence: 0.8 },
					defaultCompletesWell: { probability: 0.18 },
				},
			};
		};
		const classifier = createJevTierClassifier({ enabled: true, decide });
		expect(await classifier?.classify({ prompt: "hard problem" })).toEqual({
			status: "ok",
			tier: "high",
			confidenceScore: 0.18,
		});
	});

	test("a missing probability answer yields a null score (which can never escalate)", async () => {
		const decide: JevDecide = async () => ({ answers: { tier: { choice: "high" } } });
		const classifier = createJevTierClassifier({ enabled: true, decide });
		expect(await classifier?.classify({ prompt: "hard problem" })).toEqual({
			status: "ok",
			tier: "high",
			confidenceScore: null,
		});
	});

	test("transport failure and malformed answers are failed classifications, never guesses", async () => {
		const down: JevDecide = async () => {
			throw new Error("credits insufficient");
		};
		const events: string[] = [];
		const a = createJevTierClassifier({
			enabled: true,
			decide: down,
			onEvent: (e) => events.push(e.kind),
		});
		expect(await a?.classify({ prompt: "x" })).toEqual({ status: "failed" });
		expect(events).toEqual(["failed"]);

		const malformed: JevDecide = async () => ({ answers: { tier: { choice: "enormous" } } });
		const b = createJevTierClassifier({ enabled: true, decide: malformed });
		expect(await b?.classify({ prompt: "x" })).toEqual({ status: "failed" });
	});

	test("the prompt is truncated to the classifier context limit", async () => {
		let seen = 0;
		const decide: JevDecide = async (request) => {
			seen = request.state.prompt.length;
			return { answers: { tier: { choice: "low" } } };
		};
		const classifier = createJevTierClassifier({ enabled: true, decide });
		await classifier?.classify({ prompt: "x".repeat(20_000) });
		expect(seen).toBe(16_000);
	});
});
