// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Canonical confidence score (`confidence_score.v1`, Program VII Phase 167): the one contract that
 * turns Ember v2 finding cards into a published 0..5 score. The model's claimed score is a claim that
 * can only veto a 5/5, never create one: the published number is `shame_index.v1` arithmetic over
 * adapted cards, and 5/5 is a predicate whose every clause is recorded in the result.
 *
 * Pure and deterministic: no git, network, model, or store access. Callers ground the cards against
 * the checkout, run the gauntlet, read CI state, and pass those facts in; this module adapts, dedupes,
 * scores, and renders. Transport and model-output failures happen before this module runs and never
 * reach it, so no score is invented for them here.
 */
import type { FindingTier } from "./adversary.ts";
import {
	CALIBRATION_FLOORS,
	calibrationReport,
	evaluateAutoDemotion,
	evaluateConfidenceGate,
	type CalibrationRecord,
	type DemotionState,
	type GateDecision,
	type HeadScoreLabel,
} from "./calibration.ts";
import { stableFindingKey, type FindingCard } from "./finding-card.ts";
import { MAX_EMBER_DIFF_BYTES } from "./muse-ember.ts";
import {
	ledgerCalibrationFactor,
	renderShameBreakdown,
	scoreShame,
	SHAME_INDEX_VERSION,
	type CalibrationFactor,
	type ShameFindingInput,
	type ShameScoreResult,
} from "./shame-score.ts";

/** Version of the canonical wrapper contract; echoed on every result and artifact. */
export const CONFIDENCE_SCORE_VERSION = "confidence_score.v1" as const;

/** The one check-run name the GitHub App publishes and the ruleset later requires. */
export const ULTRATHINK_CHECK_NAME = "Ultrathink / Confidence Score";

/** Severity on the shame scale (the scorer's vocabulary). */
export type ShameSeverity = ShameFindingInput["severity"];

/** Proof status on the shame scale (the scorer's vocabulary). */
export type ProofStatus = ShameFindingInput["proof"];

/** Gauntlet outcome for one card, before adaptation to the shame proof scale. */
export type GauntletStatus = "proven" | "refuted" | "unproven" | "degraded";

/** Card severity (`low|medium|high|critical`) on the shame scale. Exact and total. */
export function shameSeverityForCard(card: Pick<FindingCard, "severity">): ShameSeverity {
	switch (card.severity) {
		case "critical":
			return "blocker";
		case "high":
			return "major";
		case "medium":
			return "minor";
		case "low":
			return "advisory";
	}
}

/**
 * Proof after the gauntlet. Model-asserted evidence is never trusted: with no gauntlet outcome a
 * card enters `unproven`. A degraded gauntlet outcome stays `unproven` and marks coverage degraded
 * at the caller. Speculative cards stay display-only whatever the gauntlet said.
 */
export function proofStatusForCard(
	card: Pick<FindingCard, "speculative">,
	gauntletStatus?: GauntletStatus,
): ProofStatus {
	if (card.speculative) return "speculative";
	switch (gauntletStatus) {
		case "proven":
			return "supported";
		case "refuted":
			return "refuted";
		case "unproven":
		case "degraded":
		case undefined:
			return "unproven";
	}
}

/** Adversary tier for one card, from its mapped severity and speculative flag. */
export function adversaryTierForCard(
	card: Pick<FindingCard, "severity" | "speculative">,
): FindingTier {
	if (card.speculative) return "speculative";
	switch (shameSeverityForCard(card)) {
		case "blocker":
			return "blocker";
		case "major":
		case "minor":
			return "minor";
		case "advisory":
			return "advisory";
	}
}

/** One card entering canonical scoring, with its gauntlet outcome when the gauntlet ran. */
export interface ConfidenceFindingInput {
	card: FindingCard;
	gauntletStatus?: GauntletStatus;
}

/** The identity a score is bound to; `currentHeadSha` and `computedDiffHash` are re-read at publish time. */
interface ConfidenceIdentity {
	headSha: string;
	baseSha: string;
	diffHash: string;
	currentHeadSha: string;
	computedDiffHash: string;
}

/** Coverage facts the caller measured; the 5/5 predicate refuses partial coverage. */
interface ConfidenceCoverage {
	filesInDiff: number;
	filesReviewed: number;
	diffBytes: number;
	llmSkipped: boolean;
	gauntletDegraded: boolean;
	degradedReason?: string;
	/** Non-speculative findings dropped before scoring (deduped duplicates do not belong here). */
	droppedFindingIds?: readonly string[];
}

/** One deterministic gate (check/lint/deadcode/coverage/CI) as observed for the reviewed head. */
interface DeterministicGate {
	name: string;
	ran: boolean;
	passed: boolean;
}

/** Everything `computeConfidenceScore` judges. All facts are caller-measured; nothing is fetched. */
export interface ConfidenceScoreInput {
	identity: ConfidenceIdentity;
	claimedScore: number;
	modelConfidence: number;
	model: string;
	findings: readonly ConfidenceFindingInput[];
	coverage: ConfidenceCoverage;
	deterministicGates: readonly DeterministicGate[];
	blockingQuestions?: readonly string[];
	ledger?: readonly CalibrationRecord[];
	/** Set when the ledger could not be read; calibration then stays advisory at factor 1.0. */
	ledgerWarning?: string;
	/** Score labels attached to reviewed heads; the result echoes the ones for this head. */
	headScoreLabels?: readonly HeadScoreLabel[];
	/** Injected calibration predicate (tests); defaults to the ledger-derived factor. */
	calibrationFactor?: CalibrationFactor;
}

/** The seven 5/5 predicate clauses, in evaluation order. */
export type ConfidenceClauseId =
	| "identity"
	| "coverage"
	| "zero_deducting_cards"
	| "model_agreement"
	| "deterministic_ci"
	| "blocking_questions"
	| "calibration";

/** One predicate clause with the detail that decided it; persisted so a 5/5 is auditable. */
interface ConfidenceClause {
	id: ConfidenceClauseId;
	passed: boolean;
	detail: string;
}

/** One card that deducts from the score, with the arithmetic that makes it deduct. */
interface DeductingFinding {
	id: string;
	stableKey: string;
	file: string;
	lines: [number, number];
	severity: ShameSeverity;
	proof: ProofStatus;
	deduction: number;
	claim: string;
}

/** The canonical result: derived score, 5/5 predicate, and every input needed to audit both. */
export interface ConfidenceScoreResult {
	version: typeof CONFIDENCE_SCORE_VERSION;
	shameVersion: typeof SHAME_INDEX_VERSION;
	score: number;
	isFive: boolean;
	failureClass: "model_inconsistent" | "degraded_coverage" | null;
	claimedScore: number;
	modelConfidence: number;
	model: string;
	headSha: string;
	baseSha: string;
	diffHash: string;
	shame: ShameScoreResult;
	clauses: ConfidenceClause[];
	coverage: {
		filesInDiff: number;
		filesReviewed: number;
		diffBytes: number;
		llmSkipped: boolean;
		gauntletDegraded: boolean;
		degradedReason?: string;
		droppedFindingIds: string[];
	};
	deterministicGates: DeterministicGate[];
	blockingQuestions: string[];
	deducting: DeductingFinding[];
	disclosures: { advisory: number; speculative: number; refuted: number };
	duplicatesDropped: { id: string; stableKey: string; keptId: string }[];
	calibration: GateDecision & {
		labelledSamples: number;
		precisionAtThreshold: number;
		ece: number;
		demotion: DemotionState;
		warning?: string;
	};
	/** Score labels attached to this reviewed head, in insertion order. */
	headLabels: HeadScoreLabel[];
	whyNotFive: string[];
}

interface AdaptedFinding {
	card: FindingCard;
	stableKey: string;
	severity: ShameSeverity;
	proof: ProofStatus;
}

const SEVERITY_RANK: Readonly<Record<ShameSeverity, number>> = {
	blocker: 3,
	major: 2,
	minor: 1,
	advisory: 0,
};

const PROOF_RANK: Readonly<Record<ProofStatus, number>> = {
	supported: 3,
	unproven: 2,
	refuted: 1,
	speculative: 0,
};

function adaptFinding(input: ConfidenceFindingInput): AdaptedFinding {
	return {
		card: input.card,
		stableKey: stableFindingKey(input.card),
		severity: shameSeverityForCard(input.card),
		proof: proofStatusForCard(input.card, input.gauntletStatus),
	};
}

/** Within one round, cards sharing a stable key keep the highest (severity, proof) instance. */
function dedupeFindings(inputs: readonly ConfidenceFindingInput[]): {
	kept: AdaptedFinding[];
	duplicatesDropped: { id: string; stableKey: string; keptId: string }[];
} {
	const byKey = new Map<string, AdaptedFinding>();
	const duplicatesDropped: { id: string; stableKey: string; keptId: string }[] = [];
	for (const input of inputs) {
		const adapted = adaptFinding(input);
		const existing = byKey.get(adapted.stableKey);
		if (!existing) {
			byKey.set(adapted.stableKey, adapted);
			continue;
		}
		const challengerWins =
			SEVERITY_RANK[adapted.severity] > SEVERITY_RANK[existing.severity] ||
			(SEVERITY_RANK[adapted.severity] === SEVERITY_RANK[existing.severity] &&
				PROOF_RANK[adapted.proof] > PROOF_RANK[existing.proof]);
		if (challengerWins) {
			duplicatesDropped.push({
				id: existing.card.id,
				stableKey: adapted.stableKey,
				keptId: adapted.card.id,
			});
			byKey.set(adapted.stableKey, adapted);
		} else {
			duplicatesDropped.push({
				id: adapted.card.id,
				stableKey: adapted.stableKey,
				keptId: existing.card.id,
			});
		}
	}
	return { kept: [...byKey.values()], duplicatesDropped };
}

function clause(
	id: ConfidenceClauseId,
	failures: readonly string[],
	passDetail: string,
): ConfidenceClause {
	return failures.length === 0
		? { id, passed: true, detail: passDetail }
		: { id, passed: false, detail: failures.join("; ") };
}

/**
 * Compute the canonical score. `score` is always the derived shame score; `isFive` is the predicate
 * (identity, coverage, zero deducting cards, model agreement, deterministic CI, no blocking
 * questions, calibration gate). A calibration factor can change the arithmetic but can never make a
 * deducting card disappear from the predicate.
 */
export function computeConfidenceScore(input: ConfidenceScoreInput): ConfidenceScoreResult {
	const ledger = input.ledger ?? [];
	const calibrationFactor = input.calibrationFactor ?? ledgerCalibrationFactor(ledger);
	const { kept, duplicatesDropped } = dedupeFindings(input.findings);
	const shame = scoreShame(
		kept.map(
			(adapted): ShameFindingInput => ({
				id: adapted.stableKey,
				severity: adapted.severity,
				proof: adapted.proof,
				category: adapted.card.category,
				message: adapted.card.claim,
			}),
		),
		{ calibrationFactor },
	);
	const lineByKey = new Map(shame.lines.map((line) => [line.id, line]));
	const deducting: DeductingFinding[] = kept.flatMap((adapted) => {
		const line = lineByKey.get(adapted.stableKey);
		if (!line || line.weight <= 0 || line.excluded || line.proof === "refuted") return [];
		return [
			{
				id: adapted.card.id,
				stableKey: adapted.stableKey,
				file: adapted.card.file,
				lines: adapted.card.lines,
				severity: adapted.severity,
				proof: adapted.proof,
				deduction: line.deduction,
				claim: adapted.card.claim,
			},
		];
	});
	const disclosures = {
		advisory: shame.lines.filter((line) => !line.excluded && line.weight === 0).length,
		speculative: shame.lines.filter((line) => line.excluded).length,
		refuted: shame.lines.filter((line) => line.proof === "refuted").length,
	};
	const gateDecision = evaluateConfidenceGate(ledger, input.modelConfidence);
	const report = calibrationReport(ledger);
	const calibration = {
		...gateDecision,
		labelledSamples: report.labelledSamples,
		precisionAtThreshold: report.precisionAtThreshold,
		ece: report.ece,
		demotion: evaluateAutoDemotion(ledger),
		...(input.ledgerWarning ? { warning: input.ledgerWarning } : {}),
	};
	const blockingQuestions = (input.blockingQuestions ?? [])
		.map((q) => q.trim())
		.filter((q) => q.length > 0);
	const droppedFindingIds = [...(input.coverage.droppedFindingIds ?? [])];
	const gauntletDegraded =
		input.coverage.gauntletDegraded ||
		input.findings.some((finding) => finding.gauntletStatus === "degraded");

	const identityFailures: string[] = [];
	if (!input.identity.headSha) identityFailures.push("head SHA missing");
	if (!input.identity.baseSha) identityFailures.push("base SHA missing");
	if (input.identity.currentHeadSha !== input.identity.headSha) {
		identityFailures.push(
			`artifact head ${input.identity.headSha} is not current head ${input.identity.currentHeadSha}`,
		);
	}
	if (input.identity.computedDiffHash !== input.identity.diffHash) {
		identityFailures.push("diff hash does not match the recomputed diff");
	}

	const coverageFailures: string[] = [];
	if (input.coverage.filesReviewed !== input.coverage.filesInDiff) {
		coverageFailures.push(
			`files reviewed ${input.coverage.filesReviewed}/${input.coverage.filesInDiff}`,
		);
	}
	if (input.coverage.diffBytes > MAX_EMBER_DIFF_BYTES) {
		coverageFailures.push(
			`diff is ${input.coverage.diffBytes} bytes, over ${MAX_EMBER_DIFF_BYTES}`,
		);
	}
	if (input.coverage.llmSkipped) coverageFailures.push("LLM review was skipped");
	if (gauntletDegraded) {
		coverageFailures.push(
			`gauntlet degraded${input.coverage.degradedReason ? `: ${input.coverage.degradedReason}` : ""}`,
		);
	}
	if (droppedFindingIds.length > 0) {
		coverageFailures.push(`findings dropped before scoring: ${droppedFindingIds.join(", ")}`);
	}

	const modelFailures: string[] = [];
	if (input.claimedScore !== 5)
		modelFailures.push(`model claimed ${input.claimedScore}/5, not 5/5`);
	if (shame.score !== 5)
		modelFailures.push(`derived score is ${shame.score.toFixed(2)}/5, not 5/5`);
	if (shame.sycophancyCapped)
		modelFailures.push(`sycophancy guard capped the score: ${shame.guardReason}`);

	const deterministicFailures: string[] = [];
	if (input.deterministicGates.length === 0)
		deterministicFailures.push("no deterministic gate results");
	for (const gate of input.deterministicGates) {
		if (!gate.ran) deterministicFailures.push(`${gate.name} did not run`);
		else if (!gate.passed) deterministicFailures.push(`${gate.name} failed`);
	}

	const clauses: ConfidenceClause[] = [
		clause(
			"identity",
			identityFailures,
			`head ${input.identity.headSha} at base ${input.identity.baseSha}, diff ${input.identity.diffHash}`,
		),
		clause(
			"coverage",
			coverageFailures,
			`files reviewed ${input.coverage.filesReviewed}/${input.coverage.filesInDiff}, diff ${input.coverage.diffBytes} bytes, gauntlet complete`,
		),
		clause(
			"zero_deducting_cards",
			deducting.map(
				(d) =>
					`${d.stableKey.slice(0, 8)} ${d.file}:${d.lines[0]}-${d.lines[1]} ${d.severity}/${d.proof}`,
			),
			"no deducting cards",
		),
		clause("model_agreement", modelFailures, "model claimed 5/5 and the derived score is 5/5"),
		clause(
			"deterministic_ci",
			deterministicFailures,
			`deterministic gates green: ${input.deterministicGates.map((g) => g.name).join(", ")}`,
		),
		clause(
			"blocking_questions",
			blockingQuestions.map((q) => `unanswered: ${q}`),
			"no blocking questions",
		),
		clause(
			"calibration",
			gateDecision.blocks ? [gateDecision.advisory] : [],
			`${gateDecision.advisory}${input.ledgerWarning ? ` (ledger warning: ${input.ledgerWarning})` : ""}`,
		),
	];

	const isFive = clauses.every((c) => c.passed) && shame.score === 5;
	const failed = new Set(clauses.filter((c) => !c.passed).map((c) => c.id));
	const failureClass: ConfidenceScoreResult["failureClass"] = isFive
		? null
		: failed.has("model_agreement")
			? "model_inconsistent"
			: failed.has("coverage") || failed.has("deterministic_ci")
				? "degraded_coverage"
				: null;
	const whyNotFive = isFive
		? []
		: [
				...deducting.map(
					(d) =>
						`Fix ${d.file}:${d.lines[0]}-${d.lines[1]} - ${d.claim} (${d.severity}/${d.proof}, -${d.deduction.toFixed(2)})`,
				),
				...clauses.filter((c) => !c.passed).map((c) => `${c.id}: ${c.detail}`),
			];

	return {
		version: CONFIDENCE_SCORE_VERSION,
		shameVersion: SHAME_INDEX_VERSION,
		score: shame.score,
		isFive,
		failureClass,
		claimedScore: input.claimedScore,
		modelConfidence: input.modelConfidence,
		model: input.model,
		headSha: input.identity.headSha,
		baseSha: input.identity.baseSha,
		diffHash: input.identity.diffHash,
		shame,
		clauses,
		coverage: {
			filesInDiff: input.coverage.filesInDiff,
			filesReviewed: input.coverage.filesReviewed,
			diffBytes: input.coverage.diffBytes,
			llmSkipped: input.coverage.llmSkipped,
			gauntletDegraded,
			...(input.coverage.degradedReason ? { degradedReason: input.coverage.degradedReason } : {}),
			droppedFindingIds,
		},
		deterministicGates: input.deterministicGates.map((gate) => ({ ...gate })),
		blockingQuestions,
		deducting,
		disclosures,
		duplicatesDropped,
		calibration,
		headLabels: (input.headScoreLabels ?? [])
			.filter((label) => label.headSha === input.identity.headSha)
			.map((label) => ({ ...label })),
		whyNotFive,
	};
}

/** The human-facing summary: score first, then the arithmetic and the exact path back to 5/5. */
export function renderConfidenceSummary(result: ConfidenceScoreResult): string {
	const lines = [
		`Confidence Score: ${result.score.toFixed(2)}/5 - ${result.version} (${result.shameVersion})`,
		result.isFive
			? "5/5 predicate: pass"
			: `5/5 predicate: fail${result.failureClass ? ` (${result.failureClass})` : ""}`,
		"",
		renderShameBreakdown(result.shame),
		"",
		`Coverage: files reviewed ${result.coverage.filesReviewed}/${result.coverage.filesInDiff}; diff ${result.coverage.diffBytes} bytes; llmSkipped=${result.coverage.llmSkipped}; gauntletDegraded=${result.coverage.gauntletDegraded}`,
		`Deterministic gates: ${
			result.deterministicGates.length > 0
				? result.deterministicGates
						.map((g) => `${g.name}=${!g.ran ? "not-run" : g.passed ? "pass" : "fail"}`)
						.join(", ")
				: "none reported"
		}`,
		`Model: ${result.model}; claimed ${result.claimedScore}/5; confidence ${result.modelConfidence.toFixed(2)}; calibration ${result.calibration.mode} (${result.calibration.labelledSamples} labelled samples): ${result.calibration.advisory}${result.calibration.warning ? `; ledger warning: ${result.calibration.warning}` : ""}`,
		`Calibration: precision@${CALIBRATION_FLOORS.threshold.toFixed(2)} ${result.calibration.precisionAtThreshold.toFixed(2)} (floor ${CALIBRATION_FLOORS.minPrecision.toFixed(2)}); ECE ${result.calibration.ece.toFixed(3)} (ceiling ${CALIBRATION_FLOORS.maxEce.toFixed(2)})`,
		`Identity: head ${result.headSha}; base ${result.baseSha}; diff ${result.diffHash}`,
		`Head labels: ${result.headLabels.length > 0 ? result.headLabels.map((label) => `${label.headSha.slice(0, 7)} score ${label.score}/5`).join(", ") : "none attached"}`,
		`Disclosures: advisory ${result.disclosures.advisory}; speculative ${result.disclosures.speculative}; refuted ${result.disclosures.refuted}; duplicates dropped ${result.duplicatesDropped.length}`,
	];
	if (result.blockingQuestions.length > 0) {
		lines.push("", "Blocking questions:", ...result.blockingQuestions.map((q) => `- ${q}`));
	}
	if (result.whyNotFive.length > 0) {
		lines.push("", "To reach 5/5:", ...result.whyNotFive.map((item) => `- [ ] ${item}`));
	}
	return lines.join("\n");
}
