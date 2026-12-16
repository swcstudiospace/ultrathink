// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Absorbed routing heuristics (pi-model-router Branch B, SPE-48893).
 *
 * Attribution: the decision logic in this module is adapted from
 * @yeliu84/pi-model-router v0.5.12, `extensions/routing.ts`, pinned upstream
 * commit a15df6ed5330521eeb478ad8e829040f919c21d6, MIT License
 * (Copyright (c) pi-model-router contributors; full MIT text ships with the
 * upstream package). The upstream code is host-coupled (pi `Context` /
 * message shapes); this absorption keeps its decision order, keyword sets,
 * phase thresholds and budget rule, re-bound to plain inputs.
 *
 * Two deliberate deviations from upstream, both forced by the pre-recorded
 * verification corpus (programmes/pi-model-router/CORPUS.md), which is the
 * arbiter for this build:
 *  - Keyword matching is word-boundary aware for single words (upstream used
 *    raw substring includes, which fires "write" inside "writes" and makes
 *    corpus case C25 - recorded as "no rule fires cleanly" - unexplainable).
 *  - The AU spelling "summarise" joins the summary keywords (corpus C03).
 *  - The bare keywords "plan" / "planning" are NOT planning keywords here.
 *    Corpus C06 records a plan-execution prompt ("Following the plan: step
 *    3, wire the decision-record writer…") as medium via the `plan:` context
 *    rule; while bare "plan" is a planning keyword that rule is unreachable
 *    for exactly the prompts it names, since every plan-execution prompt
 *    mentions the plan. Genuine planning prompts still fire via design /
 *    migration / strategy / architecture / the word-count thresholds.
 */
import type { RouterPhase, RouterTier, RoutingRule } from "./types.ts";

export const phaseForTier = (tier: RouterTier): RouterPhase => {
	if (tier === "high") return "planning";
	if (tier === "medium") return "implementation";
	return "lightweight";
};

export const tierForPhase = (phase: RouterPhase): RouterTier => {
	if (phase === "planning") return "high";
	if (phase === "implementation") return "medium";
	return "low";
};

/** Upstream tier resolution: a missing tier resolves up first (low→medium→high), then down. */
export const resolveAvailableTier = (
	configured: Readonly<Partial<Record<RouterTier, unknown>>>,
	preferred: RouterTier,
): RouterTier => {
	if (configured[preferred]) return preferred;
	const up: Record<RouterTier, readonly RouterTier[]> = {
		low: ["medium", "high"],
		medium: ["high"],
		high: [],
	};
	const down: Record<RouterTier, readonly RouterTier[]> = {
		low: [],
		medium: ["low"],
		high: ["medium", "low"],
	};
	for (const tier of up[preferred]) if (configured[tier]) return tier;
	for (const tier of down[preferred]) if (configured[tier]) return tier;
	return preferred;
};

export const countWords = (text: string): number => text.split(/\s+/).filter(Boolean).length;

const hasMinLines = (text: string, minLines: number): boolean => {
	if (text.length === 0) return false;
	let newlines = 0;
	let pos = 0;
	while ((pos = text.indexOf("\n", pos)) !== -1) {
		newlines += 1;
		pos += 1;
	}
	// A trailing newline terminates the last line; it does not add one.
	const lines = newlines + (text.endsWith("\n") ? 0 : 1);
	return lines >= minLines;
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether `text` (already lowercased) contains `keyword`. Multi-word or
 * punctuated keywords match as substrings; single words must appear as whole
 * words, so "writes" does not fire the "write" implementation keyword.
 */
const keywordPatternCache = new Map<string, RegExp>();

export const containsKeyword = (text: string, keyword: string): boolean => {
	if (/^[a-z0-9]+$/.test(keyword)) {
		let pattern = keywordPatternCache.get(keyword);
		if (!pattern) {
			pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(keyword)}(?:[^a-z0-9]|$)`);
			if (keywordPatternCache.size >= 512) keywordPatternCache.clear();
			keywordPatternCache.set(keyword, pattern);
		}
		return pattern.test(text);
	}
	return text.includes(keyword);
};

export const containsAny = (text: string, keywords: readonly string[]): boolean =>
	keywords.some((keyword) => containsKeyword(text, keyword));

const TIER_RANK: Readonly<Record<RouterTier, number>> = { low: 1, medium: 2, high: 3 };

const EXPLICIT_HIGH_HINTS = [
	"best",
	"deep",
	"deeply",
	"carefully",
	"thoroughly",
	"robust",
	"comprehensive",
	"step by step",
	"think hard",
	"highest quality",
	"ultrathink",
] as const;

const EXPLICIT_LOW_HINTS = [
	"fast",
	"cheap",
	"quick",
	"quickly",
	"brief",
	"briefly",
	"one sentence",
	"one line",
	"tiny",
	"small",
] as const;

const PLANNING_KEYWORDS = [
	"architecture",
	"architect",
	"design",
	"tradeoff",
	"trade-off",
	"research",
	"investigate",
	"root cause",
	"analyze",
	"analysis",
	"migration",
	"strategy",
	"compare",
	"options",
	"approach",
] as const;

const SUMMARY_KEYWORDS = [
	"summarize",
	"summarise",
	"summary",
	"changelog",
	"rewrite",
	"reformat",
	"format",
	"rename",
	"explain briefly",
	"recap",
	"tl;dr",
] as const;

const IMPLEMENTATION_KEYWORDS = [
	"implement",
	"code",
	"fix",
	"update",
	"edit",
	"write",
	"refactor",
	"add tests",
	"patch",
	"change",
	"apply",
	"continue",
	"resume",
	"make the changes",
	"go ahead",
] as const;

const LOOKUP_KEYWORDS = [
	"where is",
	"which file",
	"show me",
	"list",
	"what files",
	"find",
	"grep",
] as const;

export interface HeuristicInput {
	prompt: string;
	/** Recent conversation text for the `plan:` check; defaults to the prompt. */
	recentText?: string;
	hasToolResults?: boolean;
	previousPhase?: RouterPhase;
	pinnedTier?: RouterTier;
	rules?: readonly RoutingRule[];
	phaseBias?: number;
	budgetExceeded?: boolean;
}

export interface HeuristicResult {
	tier: RouterTier;
	phase: RouterPhase;
	/** The rule that fired: pin / rule / explicit-high / explicit-low / summary / planning / implementation / lookup / sticky-phase / plan-context / short-request / default. */
	rule: string;
	reasoning: string;
	isRuleMatched: boolean;
	isBudgetForced: boolean;
}

/**
 * The absorbed heuristic decision (upstream `decideRouting`): pin → custom
 * rules → explicit high hints → explicit low hints → summary keywords →
 * planning keywords / `why ` prefix / word-count and line thresholds →
 * implementation keywords → short lookups → sticky planning phase →
 * tool-result / plan-context implementation → short-request low → default
 * medium. Budget-exceeded downgrades high to medium at the end.
 */
export function decideHeuristics(input: HeuristicInput): HeuristicResult {
	const phaseBias = input.phaseBias ?? 0.5;
	let phase: RouterPhase = input.previousPhase ?? "implementation";
	let tier: RouterTier = "medium";
	let rule = "default";
	let reasoning = "Defaulted to medium tier for general coding work.";
	let isRuleMatched = false;

	if (input.pinnedTier) {
		phase = phaseForTier(input.pinnedTier);
		tier = input.pinnedTier;
		rule = "pin";
		reasoning = `Pinned to ${input.pinnedTier} tier.`;
	} else {
		const prompt = input.prompt.toLowerCase();

		if (input.rules) {
			let highestTier: RouterTier | undefined;
			let winningRule: RoutingRule | undefined;
			for (const candidate of input.rules) {
				const matches = Array.isArray(candidate.matches) ? candidate.matches : [candidate.matches];
				if (
					containsAny(
						prompt,
						matches.map((m) => m.toLowerCase()),
					)
				) {
					if (!highestTier || TIER_RANK[candidate.tier] > TIER_RANK[highestTier]) {
						highestTier = candidate.tier;
						winningRule = candidate;
					}
				}
			}
			if (winningRule && highestTier) {
				tier = highestTier;
				phase = phaseForTier(tier);
				rule = "rule";
				const matches = Array.isArray(winningRule.matches)
					? winningRule.matches
					: [winningRule.matches];
				reasoning = winningRule.reason ?? `Matched custom routing rule for: ${matches.join(", ")}`;
				isRuleMatched = true;
			}
		}

		if (!isRuleMatched) {
			const wordCount = countWords(prompt);
			const multiLinePrompt = hasMinLines(prompt, 4);
			const hasTools = input.hasToolResults ?? false;

			const highThreshold = Math.max(
				40,
				120 - (input.previousPhase === "planning" ? phaseBias * 80 : 0),
			);
			const lowThreshold = Math.max(
				4,
				12 -
					(input.previousPhase === "implementation" || input.previousPhase === "planning"
						? phaseBias * 8
						: 0),
			);

			if (containsAny(prompt, EXPLICIT_HIGH_HINTS)) {
				phase = "planning";
				tier = "high";
				rule = "explicit-high";
				reasoning = "Detected an explicit request for deeper or higher-quality reasoning.";
			} else if (containsAny(prompt, EXPLICIT_LOW_HINTS)) {
				phase = "lightweight";
				tier = "low";
				rule = "explicit-low";
				reasoning = "Detected an explicit request for a faster or lighter response.";
			} else if (containsAny(prompt, SUMMARY_KEYWORDS)) {
				phase = "lightweight";
				tier = "low";
				rule = "summary";
				reasoning = "Detected summary or lightweight transformation keywords.";
			} else if (
				containsAny(prompt, PLANNING_KEYWORDS) ||
				prompt.startsWith("why ") ||
				wordCount >= highThreshold ||
				multiLinePrompt
			) {
				phase = "planning";
				tier = "high";
				rule = "planning";
				reasoning =
					input.previousPhase === "planning"
						? "Continued planning phase based on complexity or keywords."
						: "Detected planning, broad analysis, or a high-complexity request.";
			} else if (containsAny(prompt, IMPLEMENTATION_KEYWORDS)) {
				phase = "implementation";
				tier = "medium";
				rule = "implementation";
				reasoning = "Detected implementation-oriented work with bounded execution scope.";
			} else if (containsAny(prompt, LOOKUP_KEYWORDS) && wordCount <= 24 && !hasTools) {
				phase = "lightweight";
				tier = "low";
				rule = "lookup";
				reasoning = "Detected a short read-only lookup request.";
			} else if (input.previousPhase === "planning" && !hasTools && wordCount > lowThreshold) {
				phase = "planning";
				tier = "high";
				rule = "sticky-phase";
				reasoning =
					"Kept the planning-phase bias because the conversation still looks exploratory.";
			} else if (
				hasTools ||
				input.previousPhase === "implementation" ||
				(input.recentText ?? prompt).toLowerCase().includes("plan:")
			) {
				phase = "implementation";
				tier = "medium";
				rule = "plan-context";
				reasoning =
					"Detected active implementation work from prior tools or recent plan execution context.";
			} else if (wordCount <= lowThreshold) {
				phase = "lightweight";
				tier = "low";
				rule = "short-request";
				reasoning = "Detected a short bounded request.";
			}
		}
	}

	let isBudgetForced = false;
	if (input.budgetExceeded && tier === "high") {
		tier = "medium";
		phase = "implementation";
		reasoning = `Budget exceeded. Downgraded from high to medium tier. (Original: ${reasoning})`;
		isBudgetForced = true;
	}

	return { tier, phase, rule, reasoning, isRuleMatched, isBudgetForced };
}
