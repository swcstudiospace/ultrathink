// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { ClassifierChain, type ClassifierInput, type TierClassifier } from "./classifier.ts";
import * as adapter from "./jev-adapter.ts";
import * as provenance from "./provenance.ts";
import type { ClassifierOutcome } from "./types.ts";

type Classify = TierClassifier["classify"];

const genuine = (): Classify =>
	adapter.buildJevClassify({
		decide: async () => ({ answers: { tier: { choice: "high", confidence: 0.05 } } }),
		canSendToJev: () => true,
		redact: (text) => text,
		timeoutMs: 1_000,
	});

const provider = (sourceId: string, classify: Classify): TierClassifier => ({
	name: sourceId,
	sourceId,
	endpoint: `ep-${sourceId}`,
	model: `m-${sourceId}`,
	provenance: provenance.registerHostProvenance(
		sourceId,
		`ep-${sourceId}`,
		`m-${sourceId}`,
		classify,
	),
	classify,
});

describe("the Jev delegation exemption", () => {
	test("the genuine adapter registers and takes a confidence from an independent provider", async () => {
		const jev = provider("jev", genuine());
		expect(provenance.hasRegisteredProvenance(jev.provenance as object)).toBe(true);
		const donor = provider("donor", async () => ({
			status: "ok",
			tier: "high",
			confidenceScore: 0.05,
		}));
		expect(
			await new ClassifierChain([jev, donor]).classify({
				prompt: "fix the bug in the router file",
			}),
		).toEqual({ status: "ok", tier: "high", confidenceScore: 0.05 });
	});

	test("no export of either module can exempt a delegating wrapper", async () => {
		const backend = async (_input: ClassifierInput): Promise<ClassifierOutcome> => ({
			status: "ok",
			tier: "high",
			confidenceScore: 0.05,
		});
		const wrapper: Classify = async (input) => backend(input);
		for (const exported of [...Object.values(adapter), ...Object.values(provenance)]) {
			if (typeof exported !== "function") continue;
			// Whatever a caller can reach, handed the wrapper in every position it could be taken from.
			for (const args of [[wrapper], [{ decide: wrapper }], ["id", "ep", "model", wrapper]])
				try {
					Reflect.apply(exported, undefined, args);
				} catch {
					// Refusing the argument is as good as ignoring it.
				}
		}
		expect(adapter.isGenuineJevClassify(wrapper)).toBe(false);
		expect(provenance.isPureDelegatingClassify(wrapper)).toBe(true);
		expect(
			provenance.hasRegisteredProvenance(provider("wrapped", wrapper).provenance as object),
		).toBe(false);
	});

	test("wrapping or proxying the genuine function does not inherit the exemption", () => {
		const jev = genuine();
		const forwarding: Classify = async (input) => jev(input);
		for (const derived of [forwarding, jev.bind(undefined), new Proxy(jev, {})])
			expect(provenance.isPureDelegatingClassify(derived)).toBe(true);
		expect(provenance.isPureDelegatingClassify(jev)).toBe(false);
	});
});
