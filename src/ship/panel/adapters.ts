// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm panel lens adapters (Greptile-Parity Phase 5, SPE-46300).
 *
 * One thin translator per panel lens over the stage functions the
 * repository already runs. Every adapter honours the {@link LensAdapter}
 * interface: injected seams only (completer, run, diff), no ambient
 * subprocess, no network, no fabricated evidence. A lens that cannot run
 * returns a failed {@link StageRun} instead of throwing past the runner's
 * isolation - except transport misuse, which the runner also isolates.
 */
import type { MuseCompleter } from "../../muse/complete.ts";
import { runEmberReview } from "../../review/muse-ember.ts";
import { runAdversary, type AdversaryCompleter, type FindingTier } from "../../review/adversary.ts";
import { reviewWithClaude } from "../claude-review.ts";
import { deriveKbParts } from "../kb-context.ts";
import { parseDiffAddedLines, runSecurityStages } from "../security.ts";
import type { StageToggleEnv } from "../stage-toggles.ts";
import type { Run, ShipStageToggles } from "../types.ts";
import type { FindingSeverity, RawFinding } from "../findings.ts";
import type { LensAdapter, LensContext, LensRun } from "./waves.ts";

/** Default pre-run token estimates per lens (budgets, not measurements). */
export const LENS_TOKEN_ESTIMATES = {
	"kb-context": 500,
	ember: 8_000,
	claude: 12_000,
	security: 20_000,
	adversary: 4_000,
} as const;

/** Findings the adversary refutes per run at most; the cap binds burn. */
export const MAX_ADVERSARY_FINDINGS = 25;

function severityTier(severity: FindingSeverity): FindingTier {
	if (severity === "blocker") return "blocker";
	if (severity === "major") return "minor";
	if (severity === "minor") return "advisory";
	return "speculative";
}

function okRun(stage: string, detail: string, raws: readonly unknown[]): LensRun {
	return { stageRuns: [{ stage, status: "ran", detail }], raws };
}

function failedRun(stage: string, detail: string): LensRun {
	return { stageRuns: [{ stage, status: "failed", detail }], raws: [] };
}

/** Ember lens: the driver score + comments over the PR diff. */
export function emberAdapter(
	completer: MuseCompleter,
	estimatedTokens = LENS_TOKEN_ESTIMATES.ember,
): LensAdapter {
	return {
		lens: "ember",
		estimatedTokens,
		async run(ctx: LensContext): Promise<LensRun> {
			const output = await runEmberReview({
				diff: ctx.diff,
				deletedContentsOmitted: ctx.deletedContentsOmitted,
				headSha: ctx.headSha,
				repo: ctx.brief.repo,
				base: ctx.brief.base,
				completer,
			});
			return okRun(
				"ember",
				`score ${output.score} confidence ${output.confidence}`,
				output.comments,
			);
		},
	};
}

/** Claude lens: corroborating review through the claude CLI seam. */
export function claudeAdapter(
	seams: { run?: Run } = {},
	estimatedTokens = LENS_TOKEN_ESTIMATES.claude,
): LensAdapter {
	return {
		lens: "claude",
		estimatedTokens,
		async run(ctx: LensContext): Promise<LensRun> {
			const result = await reviewWithClaude({
				run: seams.run,
				cwd: ctx.cwd,
				repo: ctx.brief.repo,
				prNumber: ctx.brief.pr,
				headSha: ctx.headSha,
				timeoutMs: ctx.timeoutMs,
			});
			if (result.status !== "completed" || result.score === null) {
				return failedRun("claude", result.error ?? `status ${result.status}`);
			}
			return okRun("claude", `score ${result.score}`, result.comments);
		},
	};
}

/** Security lens: the composed SCA + Opengrep + AI chained-exploit stages. */
export function securityAdapter(
	seams: { run?: Run; env?: StageToggleEnv; stages?: ShipStageToggles } = {},
	estimatedTokens = LENS_TOKEN_ESTIMATES.security,
): LensAdapter {
	return {
		lens: "security",
		estimatedTokens,
		async run(ctx: LensContext): Promise<LensRun> {
			const outcome = runSecurityStages({
				run: seams.run,
				cwd: ctx.cwd,
				repo: ctx.brief.repo,
				prNumber: ctx.brief.pr,
				headSha: ctx.headSha,
				timeoutMs: ctx.timeoutMs,
				env: seams.env ?? ctx.env,
				stages: seams.stages,
				diff: {
					base: ctx.brief.base,
					diff: ctx.diff,
					deletedContentsOmitted: ctx.deletedContentsOmitted,
					changedFiles: [...ctx.changedFiles],
					addedLines: parseDiffAddedLines(ctx.diff),
				},
			});
			const failed = outcome.stageRuns.some((stage) => stage.status === "failed");
			const lensRun = {
				stage: "security",
				status: failed ? ("failed" as const) : ("ran" as const),
				detail: `${outcome.raws.length} trio findings`,
			};
			return { stageRuns: [lensRun, ...outcome.stageRuns], raws: outcome.raws };
		},
	};
}

/** KB-context lens: derives the pack parts for the changed files. It finds nothing itself; it records what the pack covers so downstream lenses (and the audit trail) can cite it. */
export function kbAdapter(estimatedTokens = LENS_TOKEN_ESTIMATES["kb-context"]): LensAdapter {
	return {
		lens: "kb-context",
		estimatedTokens,
		async run(ctx: LensContext): Promise<LensRun> {
			const parts = deriveKbParts([...ctx.changedFiles]);
			const files = new Set(parts.flatMap((part) => part.files)).size;
			return okRun("kb-context", `${parts.length} parts across ${files} files`, []);
		},
	};
}

/** Adversary lens: refutes every wave-A finding it is given (up to the cap). Survivors and refutations both return as findings with adversary provenance; synthesis (SPE-46301) zeroes the refuted ones. */
export function adversaryAdapter(
	completer: AdversaryCompleter,
	perFindingTokens = LENS_TOKEN_ESTIMATES.adversary,
	maxFindings = MAX_ADVERSARY_FINDINGS,
): LensAdapter {
	return {
		lens: "adversary",
		estimatedTokens: perFindingTokens * maxFindings,
		async run(_ctx: LensContext, priorRaws: readonly RawFinding[]): Promise<LensRun> {
			const targets = priorRaws.slice(0, maxFindings);
			const raws: RawFinding[] = [];
			for (const [index, target] of targets.entries()) {
				const result = await runAdversary({
					id: `panel-${index}`,
					claim: target.body,
					tier: severityTier(target.severity),
					path: target.path,
					line: target.line,
					completer,
				});
				const verdict = result.verdict.verdict;
				raws.push({
					body: `adversary ${verdict}: ${target.body.split("\n")[0]}`,
					path: target.path,
					line: target.line,
					severity: target.severity,
					kind: target.kind,
					provenance: "adversary",
					evidence:
						verdict === "refuted" && result.verdict.verdict === "refuted"
							? result.verdict.counterexample
							: undefined,
				});
			}
			const truncated = priorRaws.length - targets.length;
			return okRun(
				"adversary",
				`${raws.length} refutation runs${truncated > 0 ? `, ${truncated} over cap skipped` : ""}`,
				raws,
			);
		},
	};
}
