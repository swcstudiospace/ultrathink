// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The classifier chain (SPE-48895): local heuristics are the live path; the
 * Jev adapter sits behind config on Ultrathink's existing Decisions path
 * (src/decisions) and joins the chain only when enabled by configuration -
 * the settled posture while OpenRouter credits are insufficient (expected
 * since 2026-10-30, not a fault). When credits return, flipping
 * `classifier.jevEnabled` turns Jev on with no code change, and the adapter
 * reports its first success / failures through `onEvent`.
 *
 * Chain semantics: the first provider that answers wins. A provider that
 * throws or answers malformed counts as failed. No providers configured →
 * "unavailable" (heuristics decide). Providers configured but every one
 * failed → "failed" (the router degrades the turn to Default; a classifier
 * failure never fails the turn and never escalates it).
 */
import type { ClassifierOutcome, RouterPhase, RouterTier } from "./types.ts";

export interface ClassifierInput {
	prompt: string;
	recentConversation?: string;
	currentPhase?: RouterPhase;
}

/** One classifier provider in the chain. Implementations must not throw; the chain also guards against those that do. */
export interface TierClassifier {
	readonly name: string;
	classify(input: ClassifierInput): Promise<ClassifierOutcome>;
}

export class ClassifierChain {
	readonly #providers: readonly TierClassifier[];

	constructor(providers: readonly TierClassifier[]) {
		this.#providers = providers;
	}

	get size(): number {
		return this.#providers.length;
	}

	async classify(input: ClassifierInput): Promise<ClassifierOutcome> {
		if (this.#providers.length === 0) return { status: "unavailable" };
		for (const provider of this.#providers) {
			try {
				const outcome = await provider.classify(input);
				if (outcome.status === "ok") return outcome;
			} catch {
				// A throwing provider is a failed provider; the chain continues.
			}
		}
		return { status: "failed" };
	}
}

/**
 * The narrow Decisions-path surface the Jev adapter needs: one `decide` call
 * shaped like src/decisions' client (state + questions in, answers out). The
 * host wires the real Decisions client; tests inject a double. Kept narrow so
 * the adapter never reaches for the network itself.
 */
export interface JevDecideRequest {
	state: { prompt: string; recentConversation?: string; currentPhase?: string };
	questions: {
		tier: { type: "choice"; instructions: string; criteria: Record<RouterTier, string> };
		defaultCompletesWell: { type: "probability"; instructions: string };
	};
	model?: string;
}

export interface JevDecideResult {
	answers: {
		tier?: { choice?: string; confidence?: number };
		defaultCompletesWell?: { probability?: number };
	};
}

export type JevDecide = (request: JevDecideRequest) => Promise<JevDecideResult>;

export type JevAdapterEvent =
	| { kind: "classified"; tier: RouterTier; confidenceScore: number | null }
	| { kind: "failed"; error: string };

const TIER_CRITERIA: Record<RouterTier, string> = {
	high: "Architecture, design, planning, tradeoff analysis, broad debugging, large refactors, or codebase research",
	medium:
		"Implementation of a known plan, multi-file edits, normal coding work, focused debugging, or tests/fixes",
	low: "Summaries, changelogs, formatting, quick explanations, small bounded transforms, or simple read-only lookups",
};

const isRouterTier = (value: unknown): value is RouterTier =>
	value === "high" || value === "medium" || value === "low";

const isScore = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * Builds the Jev tier classifier, or returns undefined when Jev is not
 * enabled by configuration - the chain then has no providers and reports
 * "unavailable", leaving heuristics as the live path.
 *
 * The adapter asks Jev two questions per turn: the tier choice, and the
 * probability that Default (Ember) completes the turn well - the confidence
 * signal the two-signal Wonder gate consumes. A malformed or failed answer
 * is a failed classification, never a guessed tier.
 */
export function createJevTierClassifier(options: {
	enabled: boolean;
	decide: JevDecide;
	model?: string;
	onEvent?: (event: JevAdapterEvent) => void;
}): TierClassifier | undefined {
	if (!options.enabled) return undefined;
	const { decide, model, onEvent } = options;
	return {
		name: "jev",
		async classify(input: ClassifierInput): Promise<ClassifierOutcome> {
			try {
				const result = await decide({
					state: {
						prompt: input.prompt.slice(0, 16_000),
						recentConversation: input.recentConversation?.slice(0, 8_000),
						currentPhase: input.currentPhase,
					},
					questions: {
						tier: {
							type: "choice",
							instructions:
								"Choose the smallest tier that serves this turn well. Escalate to high only for genuinely hard, open-ended work.",
							criteria: TIER_CRITERIA,
						},
						defaultCompletesWell: {
							type: "probability",
							instructions:
								"Probability that the Default model (Muse Ember 1.1) completes this turn well without escalation.",
						},
					},
					model,
				});
				const tier = result.answers.tier?.choice;
				if (!isRouterTier(tier)) {
					onEvent?.({ kind: "failed", error: "jev answer carried no usable tier choice" });
					return { status: "failed" };
				}
				const rawScore = result.answers.defaultCompletesWell?.probability;
				const confidenceScore = isScore(rawScore) ? rawScore : null;
				onEvent?.({ kind: "classified", tier, confidenceScore });
				return { status: "ok", tier, confidenceScore };
			} catch (error) {
				onEvent?.({
					kind: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
				return { status: "failed" };
			}
		},
	};
}
