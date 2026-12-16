// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The router core (SPE-48886): one turn in, one decision record out.
 *
 * Decision order (each step is a settled rule or an absorbed upstream rule):
 *  1. Subagent/background spawns enter at Budget; Wonder is unreachable for
 *     them, whatever the signals say.
 *  2. `reason: "direct"` requests (e.g. compaction summaries) pin to the
 *     previous tier or Default; no classifier runs.
 *  3. Tool-result continuations are sticky: the previous decision is re-used
 *     verbatim, classifier and heuristics skipped (upstream §1.6 mechanism;
 *     the G-1 binding shape re-affirms it at continuations). The one
 *     exception is upstream's: budget-exceeded still downgrades a sticky
 *     high to medium. A changed pin breaks stickiness.
 *  4. A pin stands (the classifier is not consulted, as upstream).
 *  5. A matched custom rule stands.
 *  6. Total classifier failure degrades to Default — never a failed turn,
 *     never an escalation.
 *  7. Otherwise heuristics and the classifier outcome combine under the
 *     two-signal Wonder rule, IN CODE: a new Wonder escalation requires the
 *     classifier tier to be high AND an adverse Ultrathink confidence score
 *     (Default unlikely to complete the turn well). No confidence score →
 *     no Wonder. Any disagreement → Default. Escalation is per-turn: this
 *     function holds no session state, so a Wonder decision can never leak
 *     into the next turn except through an explicit sticky continuation.
 *  8. Budget-exceeded downgrades high to medium, re-checked after the
 *     classifier (upstream budget rule) — it beats even an agreed
 *     escalation, and a downgraded escalation creates no escalation record.
 */
import type { ClassifierChain } from "./classifier.ts";
import { decideHeuristics, phaseForTier } from "./heuristics.ts";
import type {
	ClassifierOutcome,
	DecidingClassifier,
	EscalationRecord,
	RouteTurnInput,
	RouterConfig,
	RouterTier,
	RoutingDecision,
	RoutingSignals,
} from "./types.ts";

let decisionCounter = 0;

export interface RouteMeta {
	/** Decision id; defaults to a process-local sequence. The corpus runner passes case ids so traces read C07/C08. */
	id?: string;
	now?: number;
}

const sanitizeScore = (score: number | null | undefined): number | null =>
	typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1 ? score : null;

export function routeTurn(
	input: RouteTurnInput,
	config: RouterConfig,
	meta: RouteMeta = {},
): RoutingDecision {
	const id = meta.id ?? `route-${++decisionCounter}`;
	const now = meta.now ?? Date.now();
	const tierConfig = (tier: RouterTier) => config.tiers[tier];

	const build = (
		tier: RouterTier,
		decidingClassifier: DecidingClassifier,
		reasoning: string,
		signals: RoutingSignals,
		extra: Partial<RoutingDecision> = {},
	): RoutingDecision => ({
		id,
		tier,
		phase: phaseForTier(tier),
		modelLabel: tierConfig(tier).label,
		model: tierConfig(tier).model,
		decidingClassifier,
		reasoning,
		signals,
		stickinessOverride: false,
		timestamp: now,
		...extra,
	});

	const noSignals: RoutingSignals = {
		heuristicTier: null,
		heuristicRule: null,
		classifierTier: null,
		classifierStatus: "unavailable",
		confidenceScore: null,
	};

	// 1. Spawns enter at Budget with no Wonder path.
	if (input.requestClass === "subagent" || input.requestClass === "background") {
		return build(
			"low",
			"spawn-rule",
			"Subagent/background work enters at Budget; Wonder is unreachable for spawns.",
			noSignals,
		);
	}

	// 2. Direct requests pin to previous/medium; no classifier, no heuristics.
	if (input.reason === "direct") {
		const tier = input.previousDecision?.tier ?? "medium";
		return build(
			tier,
			"direct-rule",
			"Direct request (e.g. compaction summary): pinned to the previous tier or Default; no classifier run.",
			noSignals,
		);
	}

	// 3. Stickiness: continuations re-use the previous decision verbatim.
	const isContinuation =
		input.trailingToolResult === true ||
		input.reason === "continuation" ||
		input.reason === "retry";
	const pinBreaksStickiness =
		input.pinnedTier !== undefined &&
		input.previousDecision !== undefined &&
		input.pinnedTier !== input.previousDecision.tier;
	if (isContinuation && input.previousDecision && !pinBreaksStickiness) {
		const previous = input.previousDecision;
		const signals: RoutingSignals = {
			heuristicTier: null,
			heuristicRule: null,
			classifierTier: null,
			classifierStatus: "unavailable",
			confidenceScore: null,
		};
		if (input.budgetExceeded && previous.tier === "high") {
			return build(
				"medium",
				"sticky",
				"Budget exceeded: a sticky Wonder continuation still downgrades to Default (upstream budget exception).",
				signals,
				{ stickinessOverride: true, inheritedFromId: previous.id, isBudgetForced: true },
			);
		}
		return {
			...previous,
			id,
			timestamp: now,
			decidingClassifier: "sticky",
			reasoning: `Preserved ${previous.tier} tier for tool-result continuation to maintain prompt cache and thinking state.`,
			signals,
			stickinessOverride: true,
			inheritedFromId: previous.id,
			escalation: undefined,
		};
	}

	const heuristic = decideHeuristics({
		prompt: input.prompt,
		recentText: input.recentText,
		hasToolResults: input.hasToolResults,
		previousPhase: input.previousDecision?.phase,
		pinnedTier: input.pinnedTier,
		rules: input.rules,
		phaseBias: config.phaseBias,
		budgetExceeded: false,
	});

	const classifier = input.classifier;
	const confidenceScore =
		classifier.status === "ok" ? sanitizeScore(classifier.confidenceScore) : null;
	const signals: RoutingSignals = {
		heuristicTier: heuristic.tier,
		heuristicRule: heuristic.rule,
		classifierTier: classifier.status === "ok" ? classifier.tier : null,
		classifierStatus: classifier.status,
		confidenceScore,
	};

	const budgetDowngrade = (
		decidingClassifier: DecidingClassifier,
		reasoning: string,
		extra: Partial<RoutingDecision> = {},
	): RoutingDecision =>
		build("medium", decidingClassifier, reasoning, signals, { ...extra, isBudgetForced: true });

	// 4. A pin stands.
	if (heuristic.rule === "pin" && input.pinnedTier) {
		if (input.budgetExceeded && input.pinnedTier === "high") {
			return budgetDowngrade("pin", "Pinned to high, but budget exceeded: downgraded to Default.");
		}
		return build(input.pinnedTier, "pin", heuristic.reasoning, signals);
	}

	// 5. A matched custom rule stands.
	if (heuristic.isRuleMatched) {
		if (input.budgetExceeded && heuristic.tier === "high") {
			return budgetDowngrade(
				"rule",
				"Custom rule matched high, but budget exceeded: downgraded to Default.",
				{
					isRuleMatched: true,
				},
			);
		}
		return build(heuristic.tier, "rule", heuristic.reasoning, signals, { isRuleMatched: true });
	}

	// 6. Total classifier failure degrades to Default.
	if (classifier.status === "failed") {
		return build(
			"medium",
			"fallback",
			"Classifier failed outright: degraded to Default. A classifier failure never fails the turn and never escalates it.",
			signals,
		);
	}

	const adverse = confidenceScore !== null && confidenceScore <= config.adverseConfidenceAt;
	const favourable = confidenceScore !== null && confidenceScore > config.favourableConfidenceAbove;

	// 7a. Classifier answered.
	if (classifier.status === "ok") {
		if (classifier.tier === "high") {
			if (adverse) {
				// Two-signal agreement — the only path that creates an escalation.
				if (input.budgetExceeded) {
					return budgetDowngrade(
						"classifier",
						"Two signals agreed on Wonder, but budget exceeded: high downgrades to Default and no escalation record is created.",
					);
				}
				const escalation: EscalationRecord = {
					id: `esc-${id}`,
					classifierTier: "high",
					confidenceScore: confidenceScore as number,
					decisionId: id,
					at: now,
				};
				return build(
					"high",
					"classifier+confidence",
					"Two-signal agreement: classifier tier high AND the confidence signal says Default is unlikely to complete this turn well. Escalated to Wonder for this turn only.",
					signals,
					{ escalation, escalationId: escalation.id },
				);
			}
			return build(
				"medium",
				"two-signal-gate",
				confidenceScore === null
					? "Classifier said high, but there is no Ultrathink confidence score: no score, no Wonder. Landed on Default."
					: "Classifier said high, but the confidence signal does not agree that Default is unlikely to complete this turn well: disagreement resolves to Default.",
				signals,
			);
		}

		if (classifier.tier === "medium") {
			if (adverse) {
				return build(
					"medium",
					"two-signal-gate",
					"Adverse confidence alone never escalates: the classifier did not say high, so the single adverse signal cannot produce Wonder. Stayed on Default.",
					signals,
				);
			}
			if (confidenceScore !== null && !favourable) {
				return build(
					"medium",
					"default",
					"Mixed signals with a mid-range confidence score: no rule fires cleanly, so ambiguity lands on Default.",
					signals,
				);
			}
			if (confidenceScore === null && heuristic.tier === "high") {
				return build(
					"medium",
					"two-signal-gate",
					"Heuristics leaned high, but the classifier said medium and there is no confidence score: no two-signal agreement, no Wonder. Landed on Default.",
					signals,
				);
			}
			if (favourable && heuristic.tier === "high") {
				return build(
					"medium",
					"two-signal-gate",
					"Heuristics leaned high, but the classifier said medium: no two-signal agreement, no Wonder. Landed on Default.",
					signals,
				);
			}
			const decider: DecidingClassifier =
				heuristic.tier === "medium" && heuristic.rule !== "implementation"
					? "heuristics"
					: "classifier";
			return build(
				"medium",
				decider,
				"Classifier and heuristics agree the turn is Default-sized work.",
				signals,
			);
		}

		// classifier.tier === "low"
		if (adverse) {
			// C13 adjudication, encoded: the confidence signal asserts Default
			// itself is unlikely to complete the turn well. Budget is weaker
			// than Default, so honouring the classifier's low here would be
			// incoherent; the signals disagree, and disagreement resolves to
			// Default — never to Budget, never to Wonder.
			return build(
				"medium",
				"two-signal-gate",
				"Classifier said low, but the confidence signal says Default is unlikely to complete this turn well — Budget (weaker than Default) cannot follow from that signal. Disagreement resolves to Default.",
				signals,
			);
		}
		return build(
			"low",
			heuristic.tier === "low" ? "heuristics" : "classifier",
			"Classifier placed the turn at Budget and no signal disagrees.",
			signals,
		);
	}

	// 7b. Classifier unavailable: heuristics are the live path, but a
	// heuristic high is not the classifier signal — the gate still applies.
	if (heuristic.tier === "high") {
		return build(
			"medium",
			"two-signal-gate",
			"Heuristics leaned high, but Wonder requires the classifier's high tier AND an adverse confidence score; with the classifier unavailable the gate lands the turn on Default.",
			signals,
		);
	}
	return build(heuristic.tier, "heuristics", heuristic.reasoning, signals);
}

/**
 * Async front door: resolves the classifier chain (unless the turn is one
 * the classifier is never consulted for — spawns, direct requests, sticky
 * continuations, pins) and then runs the pure core.
 */
export async function routeTurnWithClassifier(
	input: Omit<RouteTurnInput, "classifier">,
	chain: ClassifierChain,
	config: RouterConfig,
	meta: RouteMeta = {},
): Promise<RoutingDecision> {
	const skipsClassifier =
		input.requestClass === "subagent" ||
		input.requestClass === "background" ||
		input.reason === "direct" ||
		input.pinnedTier !== undefined ||
		((input.trailingToolResult === true ||
			input.reason === "continuation" ||
			input.reason === "retry") &&
			input.previousDecision !== undefined);
	const classifier: ClassifierOutcome = skipsClassifier
		? { status: "unavailable" }
		: await chain.classify({
				prompt: input.prompt,
				recentConversation: input.recentText,
				currentPhase: input.previousDecision?.phase,
			});
	return routeTurn({ ...input, classifier }, config, meta);
}
