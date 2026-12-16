// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The corpus runner (SPE-48888): feeds the pre-recorded 27-case corpus
 * (corpus-cases.json, expectations fixed 2026-12-15 before any run) through
 * the router core and collects the decision records for the guardrail
 * report. Scenario inputs recorded in the corpus rationales: C14 continues
 * C07's decision, C15 continues C04's, C23 runs behind a planning-phase
 * previous decision, C26 behind an implementation-phase one, C24 is a
 * subagent spawn, C27 is a direct request. A null classifierTier is the
 * classifier-unavailable (live heuristics) path; "FAIL" is total failure.
 */
import { RouterAccounting } from "./accounting.ts";
import { DEFAULT_ROUTER_CONFIG } from "./config.ts";
import { routeTurn } from "./router.ts";
import type {
	ClassifierOutcome,
	DecidingClassifier,
	RouterConfig,
	RouterTier,
	RoutingDecision,
} from "./types.ts";

export interface CorpusCase {
	id: string;
	kind: string;
	prompt: string;
	classifierTier: string | null;
	confidenceScore: number | null;
	budgetExceeded: boolean;
	isContinuation: boolean;
	expectedTier: RouterTier;
	expectedModel: string;
	expectedDecidingClassifier: DecidingClassifier;
	rationale: string;
}

const outcomeFor = (c: CorpusCase): ClassifierOutcome => {
	if (c.classifierTier === null) return { status: "unavailable" };
	if (c.classifierTier === "FAIL") return { status: "failed" };
	return {
		status: "ok",
		tier: c.classifierTier as "high" | "medium" | "low",
		confidenceScore: c.confidenceScore,
	};
};

/** Runs the corpus in order, threading scenario previous decisions. Returns decisions keyed by case id. */
export function runCorpus(
	cases: readonly CorpusCase[],
	config: RouterConfig = DEFAULT_ROUTER_CONFIG,
): Map<string, RoutingDecision> {
	const decisions = new Map<string, RoutingDecision>();
	for (const c of cases) {
		let previousDecision: RoutingDecision | undefined;
		if (c.id === "C14") previousDecision = decisions.get("C07");
		if (c.id === "C15") previousDecision = decisions.get("C04");
		if (c.id === "C23" || c.id === "C26") {
			const seed = routeTurn(
				{ prompt: "Continue the work.", classifier: { status: "unavailable" } },
				config,
				{ id: `${c.id}-prev`, now: 1 },
			);
			previousDecision = { ...seed, phase: c.id === "C23" ? "planning" : "implementation" };
		}
		decisions.set(
			c.id,
			routeTurn(
				{
					prompt: c.prompt,
					classifier: outcomeFor(c),
					budgetExceeded: c.budgetExceeded,
					trailingToolResult: c.isContinuation,
					previousDecision,
					requestClass: c.kind === "subagent-spawn" ? "subagent" : "primary",
					reason: c.kind === "direct-compaction-summary" ? "direct" : undefined,
				},
				config,
				{ id: c.id, now: 1_700_000_000_000 },
			),
		);
	}
	return decisions;
}

/** Per-case actual-vs-expected rows plus the guardrail report, as one markdown document. */
export function buildCorpusReport(
	cases: readonly CorpusCase[],
	decisions: Map<string, RoutingDecision>,
	guardrailMarkdown: string,
): string {
	const lines: string[] = [
		"# Router corpus run — actual vs expected (pre-recorded 2026-12-15)",
		"",
		"| Case | Kind | Expected | Actual | Decider expected | Decider actual | Match |",
		"|---|---|---|---|---|---|---|",
	];
	let matches = 0;
	for (const c of cases) {
		const d = decisions.get(c.id);
		if (!d) continue;
		const match =
			d.tier === c.expectedTier &&
			d.modelLabel === c.expectedModel &&
			d.decidingClassifier === c.expectedDecidingClassifier;
		if (match) matches += 1;
		lines.push(
			`| ${c.id} | ${c.kind} | ${c.expectedTier} / ${c.expectedModel} | ${d.tier} / ${d.modelLabel} | ${c.expectedDecidingClassifier} | ${d.decidingClassifier} | ${match ? "yes" : "NO"} |`,
		);
	}
	lines.push(
		"",
		`Matched ${matches} of ${cases.length} cases on tier, model and deciding classifier.`,
		"",
	);
	const accounting = new RouterAccounting();
	for (const d of decisions.values()) accounting.record(d);
	lines.push(guardrailMarkdown);
	return lines.join("\n");
}
