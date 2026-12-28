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
	/** Data-driven scenario links (F-13): previous case to continue, or phase of a synthetic previous decision. */
	previousCaseId?: string;
	previousPhase?: "planning" | "implementation" | "lightweight";
}

const isTier = (v: unknown): v is RouterTier => v === "high" || v === "medium" || v === "low";

/** Report-interpolated strings must not forge table rows/lines via '|' or newlines. */
const hasReportBreakout = (v: string): boolean => /[|\r\n]/.test(v);

/** Escape a value for one markdown table cell: '|' cannot split the row, newlines cannot forge a new line. */
const mdCell = (v: unknown): string =>
	String(v ?? "")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\r\n|\r|\n/g, " ");

/** Runtime validation for corpus JSON (F-12): malformed cases fail loudly, never silently mis-route. */
export function validateCorpusCases(value: unknown): CorpusCase[] {
	if (!Array.isArray(value)) throw new TypeError("corpus cases must be an array");
	const seenIds = new Set<string>();
	for (let i = 0; i < value.length; i++) {
		const c = value[i] as Record<string, unknown>;
		const bad: (f: string) => never = (f) => {
			throw new TypeError(
				`corpus case[${i}] (${String(c?.id ?? "?").replace(/[\r\n]/g, " ")}): invalid ${f}`,
			);
		};
		if (!c || typeof c !== "object") bad("case");
		if (typeof c.id !== "string" || !c.id) bad("id");
		if (
			typeof c.kind !== "string" ||
			typeof c.prompt !== "string" ||
			typeof c.rationale !== "string"
		)
			bad("kind/prompt/rationale");
		if (!(c.classifierTier === null || c.classifierTier === "FAIL" || isTier(c.classifierTier)))
			bad("classifierTier");
		if (
			!(
				c.confidenceScore === null ||
				(typeof c.confidenceScore === "number" &&
					Number.isFinite(c.confidenceScore) &&
					c.confidenceScore >= 0 &&
					c.confidenceScore <= 1)
			)
		)
			bad("confidenceScore");
		if (typeof c.budgetExceeded !== "boolean" || typeof c.isContinuation !== "boolean")
			bad("budgetExceeded/isContinuation");
		if (!isTier(c.expectedTier)) bad("expectedTier");
		if (typeof c.expectedModel !== "string" || typeof c.expectedDecidingClassifier !== "string")
			bad("expectedModel/expectedDecidingClassifier");
		// Fields interpolated into the markdown report: '|' or a newline
		// would forge/corrupt rows, so reject them at validation too.
		if (hasReportBreakout(c.id)) bad("id");
		if (hasReportBreakout(c.kind)) bad("kind");
		if (hasReportBreakout(c.expectedModel)) bad("expectedModel");
		if (hasReportBreakout(c.expectedDecidingClassifier)) bad("expectedDecidingClassifier");
		if (c.previousCaseId !== undefined && typeof c.previousCaseId !== "string")
			bad("previousCaseId");
		if (typeof c.previousCaseId === "string" && hasReportBreakout(c.previousCaseId))
			bad("previousCaseId");
		if (
			c.previousPhase !== undefined &&
			!["planning", "implementation", "lightweight"].includes(c.previousPhase as string)
		)
			bad("previousPhase");
		// F-9: both links would let previousPhase silently overwrite the
		// previousCaseId seed in runCorpus; reject the combination.
		if (c.previousCaseId !== undefined && c.previousPhase !== undefined)
			bad("previousCaseId/previousPhase");
		// Duplicate ids would silently overwrite in runCorpus' Map, and a
		// previousCaseId must reference an earlier case (not self, forward,
		// or dangling) or the continuation silently loses its seed decision.
		if (seenIds.has(c.id)) bad("duplicate id");
		if (typeof c.previousCaseId === "string" && !seenIds.has(c.previousCaseId))
			bad("previousCaseId");
		seenIds.add(c.id);
	}
	return value as CorpusCase[];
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
	validateCorpusCases(cases);
	const decisions = new Map<string, RoutingDecision>();
	for (const c of cases) {
		let previousDecision: RoutingDecision | undefined;
		// F-13: scenario links are data (previousCaseId/previousPhase in
		// corpus-cases.json), never hardcoded case ids. The synthetic seed
		// is a plain object: no routeTurn call, so no issued-trace ledger
		// pollution across cases/tests.
		if (c.previousCaseId) previousDecision = decisions.get(c.previousCaseId);
		if (c.previousPhase) {
			const tier: RouterTier =
				c.previousPhase === "planning"
					? "high"
					: c.previousPhase === "implementation"
						? "medium"
						: "low";
			previousDecision = {
				id: `${c.id}-prev`,
				tier,
				phase: c.previousPhase,
				modelLabel: config.tiers[tier].label,
				model: config.tiers[tier].model,
				decidingClassifier: "heuristics",
				reasoning: "Synthetic corpus seed previous decision.",
				signals: {
					heuristicTier: null,
					heuristicRule: null,
					classifierTier: null,
					classifierStatus: "unavailable",
					confidenceScore: null,
				},
				stickinessOverride: false,
				timestamp: 1,
			};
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
		"# Router corpus run - actual vs expected (pre-recorded 2026-12-15)",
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
			`| ${mdCell(c.id)} | ${mdCell(c.kind)} | ${mdCell(c.expectedTier)} / ${mdCell(c.expectedModel)} | ${mdCell(d.tier)} / ${mdCell(d.modelLabel)} | ${mdCell(c.expectedDecidingClassifier)} | ${mdCell(d.decidingClassifier)} | ${match ? "yes" : "NO"} |`,
		);
	}
	lines.push(
		"",
		`Matched ${matches} of ${cases.length} cases on tier, model and deciding classifier.`,
		"",
	);
	// The caller renders guardrailMarkdown from its own accounting over these
	// same decisions (scripts/router-corpus.ts); no dead accounting here.
	lines.push(guardrailMarkdown);
	return lines.join("\n");
}
