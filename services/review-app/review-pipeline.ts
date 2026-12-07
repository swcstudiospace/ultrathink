// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The canonical review pipeline (Phase 170): Ember v2 -> checkout grounding -> adversary/prover
 * gauntlet -> `confidence_score.v1` -> artifact. This is the one composition the App gate judges;
 * the modules it wires (cards, gauntlet, shame scorer) existed unconnected before Program VII.
 *
 * Failure contract: transport failures, malformed model output, fabricated snippets, and oversize
 * diffs return a typed failure with no score at all. A score exists only when every stage ran.
 */
import {
	diffHashFor,
	promptHashFor,
	type ReviewArtifact,
} from "../../src/review/artifact-store.ts";
import type { CalibrationRecord } from "../../src/review/calibration.ts";
import {
	computeConfidenceScore,
	adversaryTierForCard,
	CONFIDENCE_SCORE_VERSION,
	type ConfidenceScoreResult,
} from "../../src/review/confidence-score.ts";
import { groundFindingCards, stableFindingKey } from "../../src/review/finding-card.ts";
import {
	buildEmberSystemPromptV2,
	buildEmberUserPrompt,
	emberReviewNonce,
	runEmberReviewV2,
	MAX_EMBER_DIFF_BYTES,
	type EmberReviewOutputV2,
} from "../../src/review/muse-ember.ts";
import { routeDiff } from "../../src/review/routing.ts";
import {
	runGauntlet,
	type GauntletFinding,
	type GauntletResult,
	type ProverRunner,
} from "../../src/review/prover.ts";
import type { AdversaryCompleter } from "../../src/review/adversary.ts";
import type { MuseCompleter } from "../../src/muse/complete.ts";
import { redactSecrets } from "../../src/redact.ts";

type ReviewFailureClass =
	| "transport_error"
	| "model_output_invalid"
	| "degraded_coverage"
	| "empty_diff";

export interface ReviewPipelineInput {
	diff: string;
	headSha: string;
	baseSha: string;
	repo?: string;
	base?: string;
	/** Changed file paths in the diff, in diff order. */
	files: readonly string[];
	/** Checked-out file text at `headSha`, keyed by path. Grounding fails closed without a file. */
	fileTexts: Readonly<Record<string, string>>;
	/** Directory of the read-only checkout the prover executes witnesses in. */
	checkoutDir: string;
	deterministicGates: readonly { name: string; ran: boolean; passed: boolean }[];
	ledger?: readonly CalibrationRecord[];
	ledgerWarning?: string;
}

export interface ReviewPipelineDeps {
	/** Ember review transport (Muse subscription completer in production). */
	completer: MuseCompleter;
	/** Adversary transport: a separate completer so the reviewer never grades its own homework. */
	adversaryCompleter: AdversaryCompleter;
	/** Fallback Ember transport, used only after the primary completer's transport retries end. */
	fallbackCompleter?: MuseCompleter;
	/** Witness runner; the sandbox runner in production. Absent means the prover's pinned runner. */
	runner?: ProverRunner;
	model?: string;
	/** Model id recorded for a fallback-produced review; paired with `fallbackCompleter`. */
	fallbackModel?: string;
	now?: () => number;
}

export type ReviewPipelineOutcome =
	| {
			status: "scored";
			result: ConfidenceScoreResult;
			artifact: ReviewArtifact;
			tier: string;
			gauntlet: {
				coverage: GauntletResult["coverage"];
				degraded: boolean;
				findings: { id: string; stableKey: string; status: string; reason?: string }[];
			};
	  }
	| { status: "failed"; failureClass: ReviewFailureClass; error: string };

function failureDetail(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

function toGauntletFinding(card: EmberReviewOutputV2["findings"][number]): GauntletFinding {
	return {
		id: card.id,
		claim: card.claim,
		tier: adversaryTierForCard(card),
		// The gauntlet's legacy 0..100 score only orders its own min-score line; canonical math never
		// reads it. Per-finding confidence is the closest honest input, defaulting to neutral.
		score: Math.round((card.confidence ?? 0.5) * 100),
		path: card.file,
		line: card.lines[0],
		...(card.witness ? { witness: card.witness } : {}),
	};
}

export async function runReviewPipeline(
	input: ReviewPipelineInput,
	deps: ReviewPipelineDeps,
): Promise<ReviewPipelineOutcome> {
	if (!input.diff.trim()) {
		return input.files.length === 0
			? { status: "failed", failureClass: "empty_diff", error: "diff is empty" }
			: {
					status: "failed",
					failureClass: "degraded_coverage",
					error: "diff is empty but the PR lists changed files",
				};
	}
	if (Buffer.byteLength(input.diff) > MAX_EMBER_DIFF_BYTES) {
		return {
			status: "failed",
			failureClass: "degraded_coverage",
			error: `diff is ${Buffer.byteLength(input.diff)} bytes, over ${MAX_EMBER_DIFF_BYTES}`,
		};
	}

	const nonce = emberReviewNonce();
	let output: EmberReviewOutputV2;
	try {
		output = await runEmberReviewV2({
			diff: input.diff,
			headSha: input.headSha,
			...(input.repo ? { repo: input.repo } : {}),
			...(input.base ? { base: input.base } : {}),
			completer: deps.completer,
			...(deps.model ? { model: deps.model } : {}),
			...(deps.fallbackCompleter ? { fallbackCompleter: deps.fallbackCompleter } : {}),
			...(deps.fallbackModel ? { fallbackModel: deps.fallbackModel } : {}),
			nonce,
		});
	} catch (error) {
		const detail = failureDetail(error);
		return {
			status: "failed",
			failureClass: detail.includes("transport failed")
				? "transport_error"
				: "model_output_invalid",
			error: detail,
		};
	}

	const grounded = groundFindingCards([...output.findings, ...output.speculative], input.fileTexts);
	if (!grounded.ok) {
		return { status: "failed", failureClass: "model_output_invalid", error: grounded.error };
	}

	const routing = routeDiff(input.files);
	const gauntletInputs = [...output.findings, ...output.speculative];
	const gauntlet = await runGauntlet(gauntletInputs.map(toGauntletFinding), {
		completer: deps.adversaryCompleter,
		cwd: input.checkoutDir,
		...(deps.runner ? { runner: deps.runner } : {}),
		budget: {
			maxAdversaryCalls: Math.max(routing.budget.llmCalls, gauntletInputs.length),
			maxWallTimeMs: 600_000,
			maxDiffSliceBytes: MAX_EMBER_DIFF_BYTES,
		},
	});
	const gauntletById = new Map(gauntlet.findings.map((finding) => [finding.id, finding]));

	const result = computeConfidenceScore({
		identity: {
			headSha: input.headSha,
			baseSha: input.baseSha,
			diffHash: diffHashFor(input.diff),
			currentHeadSha: input.headSha,
			computedDiffHash: diffHashFor(input.diff),
		},
		claimedScore: output.claimedScore,
		modelConfidence: output.confidence,
		model: output.model,
		findings: gauntletInputs.map((card) => ({
			card,
			gauntletStatus: gauntletById.get(card.id)?.status ?? "unproven",
		})),
		coverage: {
			filesInDiff: input.files.length,
			filesReviewed: input.files.length,
			diffBytes: Buffer.byteLength(input.diff),
			llmSkipped: false,
			gauntletDegraded: gauntlet.degraded,
			...(gauntlet.coverage.degradedReason
				? { degradedReason: gauntlet.coverage.degradedReason }
				: {}),
		},
		deterministicGates: input.deterministicGates,
		blockingQuestions: output.blockingQuestions,
		ledger: input.ledger ?? [],
		...(input.ledgerWarning ? { ledgerWarning: input.ledgerWarning } : {}),
	});

	const prompt = [
		buildEmberSystemPromptV2(),
		buildEmberUserPrompt(
			{
				diff: input.diff,
				headSha: input.headSha,
				...(input.repo ? { repo: input.repo } : {}),
				...(input.base ? { base: input.base } : {}),
			},
			nonce,
		),
	].join("\n\n");
	const artifact: ReviewArtifact = {
		headSha: input.headSha,
		baseSha: input.baseSha,
		diffHash: result.diffHash,
		score: result.score,
		confidence: result.modelConfidence,
		model: result.model,
		policyVersion: CONFIDENCE_SCORE_VERSION,
		promptHash: promptHashFor(prompt),
		findings: result.deducting.map((finding) => ({
			message: finding.claim,
			path: finding.file,
			line: finding.lines[0],
			severity: finding.severity === "blocker" || finding.severity === "major" ? "error" : "warn",
		})),
		hitlQuestions: [...result.blockingQuestions],
		verdict: result.isFive ? "pass" : result.blockingQuestions.length > 0 ? "needs-human" : "fail",
		at: new Date((deps.now ?? Date.now)()).toISOString(),
		shame: result.shame,
		confidenceScore: result,
	};

	return {
		status: "scored",
		result,
		artifact,
		tier: routing.tier,
		gauntlet: {
			coverage: gauntlet.coverage,
			degraded: gauntlet.degraded,
			findings: gauntlet.findings.map((finding, index) => ({
				id: finding.id,
				stableKey: stableFindingKey(gauntletInputs[index] as (typeof gauntletInputs)[number]),
				status: finding.status,
				...(finding.reason ? { reason: finding.reason } : {}),
			})),
		},
	};
}
