// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Jev adapter's classify function and the only record of which functions are genuine ones.
 *
 * The delegation check in provenance.ts refuses every function that returns what another function
 * answered, and Jev's classify does ask `decide`, so it needs an exemption. The record behind that
 * exemption stays private to this module: a function enters it only by being built here, with this
 * body, which reads a tier out of the answer and never a confidence. Other code can ask whether a
 * function is genuine but has no way to say so.
 */
import type { ClassifierInput } from "./classifier.ts";
import { withTimeout } from "./deadline.ts";
import { type ClassifierOutcome, isRouterTier, type RouterTier } from "./types.ts";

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
	};
	model?: string;
}

export interface JevDecideResult {
	answers: {
		tier?: { choice?: string; confidence?: number };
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

const safeEmit = (
	onEvent: ((event: JevAdapterEvent) => void) | undefined,
	event: JevAdapterEvent,
): void => {
	try {
		onEvent?.(event);
	} catch {
		// An event sink must never fail the classification.
	}
};

const genuineJevClassify = new WeakSet<object>();

/** Whether `fn` was built by {@link buildJevClassify}. */
export const isGenuineJevClassify = (fn: object): boolean => genuineJevClassify.has(fn);

/** Builds one genuine Jev classify function around the host's `decide`. */
export function buildJevClassify(options: {
	decide: JevDecide;
	model?: string;
	onEvent?: (event: JevAdapterEvent) => void;
	canSendToJev?: (input: ClassifierInput) => boolean;
	redact: (text: string) => string;
	timeoutMs: number;
}): (input: ClassifierInput) => Promise<ClassifierOutcome> {
	const { decide, model, onEvent, canSendToJev, redact, timeoutMs } = options;
	const classify = async (input: ClassifierInput): Promise<ClassifierOutcome> => {
		try {
			if (!canSendToJev?.(input)) {
				safeEmit(onEvent, { kind: "failed", error: "jev egress not consented for this turn" });
				return { status: "failed" };
			}
			// F-3/F-5: slice before redacting; timers cannot bound
			// synchronous redaction, so compute it first and fail
			// closed without egress if it overran the deadline.
			const redactStart = Date.now();
			const redactWithDeadline = redact as (t: string, d?: number) => string;
			const redactedPrompt = redactWithDeadline(
				input.prompt.slice(0, 16_000),
				redactStart + timeoutMs,
			);
			const redactedRecent = input.recentConversation
				? redactWithDeadline(input.recentConversation.slice(0, 8_000), redactStart + timeoutMs)
				: undefined;
			if (Date.now() - redactStart > timeoutMs) {
				safeEmit(onEvent, { kind: "failed", error: "jev redaction timed out" });
				return { status: "failed" };
			}
			const result = await withTimeout(
				Promise.resolve().then(() =>
					decide({
						state: {
							prompt: redactedPrompt,
							recentConversation: redactedRecent,
							currentPhase: input.currentPhase,
						},
						questions: {
							tier: {
								type: "choice",
								instructions:
									"Choose the smallest tier that serves this turn well. Escalate to high only for genuinely hard, open-ended work.",
								criteria: TIER_CRITERIA,
							},
						},
						model,
					}),
				),
				timeoutMs,
			);
			const tier = result.answers.tier?.choice;
			if (!isRouterTier(tier)) {
				safeEmit(onEvent, { kind: "failed", error: "jev answer carried no usable tier choice" });
				return { status: "failed" };
			}
			// F-3: Jev supplies ONLY the tier signal. The confidence signal
			// must come from an independent provider (chain merge) - a
			// single Jev response can never satisfy both Wonder signals.
			const confidenceScore = null;
			safeEmit(onEvent, { kind: "classified", tier, confidenceScore });
			return { status: "ok", tier, confidenceScore };
		} catch (error) {
			safeEmit(onEvent, {
				kind: "failed",
				error: error instanceof Error ? error.message : String(error),
			});
			return { status: "failed" };
		}
	};
	genuineJevClassify.add(classify);
	return classify;
}
