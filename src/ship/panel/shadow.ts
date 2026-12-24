// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm panel shadow runs (Greptile-Parity Phase 5, SPE-46302).
 *
 * Runs the panel and the incumbent side by side on one head, diffs their
 * findings, and scores per-lens precision and recall against the
 * incumbent. Spend is recorded through the token ledger's reserve/settle
 * contract: the pre-flight estimate is reserved before any lens executes
 * (a binding ceiling fails the shadow instead of burning past it) and
 * settled when the run completes. Settled actuals are estimates until
 * provider metering lands; the record says so explicitly.
 */
import {
	computeDriverScore,
	createLedger,
	findingMatchKey,
	reconcileRound,
	type DriverScore,
	type RawFinding,
	type StageRun,
} from "../findings.ts";
import type { EnforcementDecision } from "../enforcement.ts";
import type { createLedger as createCostLedger } from "../../../services/ultrathink/cost/ledger.ts";
import type { PanelBrief } from "./brief.ts";
import { synthesizePanel, type PanelVerdict, type SynthesizeOptions } from "./synthesis.ts";
import { runPanel, type LensAdapter } from "./waves.ts";
import type { ShipStageToggles } from "../types.ts";

/** The incumbent single-reviewer run the panel shadows. Injected: the muse-ci reconcile path in production, a stub in tests. */
export interface ShadowIncumbent {
	stageRuns: StageRun[];
	raws: RawFinding[];
}

export type IncumbentRunner = (input: {
	brief: PanelBrief;
	diff: string;
	changedFiles: readonly string[];
	cwd: string;
	timeoutMs: number;
	env?: Record<string, string | undefined>;
}) => Promise<ShadowIncumbent>;

export type CostLedger = ReturnType<typeof createCostLedger>;

export interface ShadowSpend {
	runId: string;
	phase: string;
	estimatedTokens: number;
	/** Metered provider tokens when metering exists; undefined while estimates stand in. */
	meteredTokens?: number;
	reservationId?: number;
}

/** Set agreement between two finding sets, keyed by finding identity. */
export interface FindingsDiff {
	agreed: string[];
	panelOnly: string[];
	incumbentOnly: string[];
}

/** Per-lens precision and recall against the incumbent set. */
export interface LensPrecision {
	lens: string;
	raised: number;
	matched: number;
	precision: number;
	recall: number;
}

export interface ShadowReport {
	briefHash: string;
	verdict: PanelVerdict;
	panelScore: DriverScore;
	incumbentScore: DriverScore;
	incumbentStageRuns: StageRun[];
	diff: FindingsDiff;
	perLens: LensPrecision[];
	spend: ShadowSpend;
}

export interface ShadowOptions {
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string | undefined>;
	stages?: ShipStageToggles;
	secret: string;
	round?: number;
	now?: number | (() => number);
	/** Per-stage enforcement decision passed to synthesis; omitted keeps the historical gate rule. */
	enforcement?: EnforcementDecision;
	cost?: { ledger: CostLedger; runId: string; phase?: string };
	deletedContentsOmitted?: boolean;
}

const SHADOW_PHASE = "panel-shadow";

function keyOf(raw: RawFinding): string {
	return findingMatchKey(raw);
}

/** Diff two finding sets by identity; keys are match keys, order stable. */
export function diffFindings(
	panel: readonly RawFinding[],
	incumbent: readonly RawFinding[],
): FindingsDiff {
	const panelKeys = new Set(panel.map(keyOf));
	const incumbentKeys = new Set(incumbent.map(keyOf));
	return {
		agreed: [...panelKeys].filter((key) => incumbentKeys.has(key)).sort(),
		panelOnly: [...panelKeys].filter((key) => !incumbentKeys.has(key)).sort(),
		incumbentOnly: [...incumbentKeys].filter((key) => !panelKeys.has(key)).sort(),
	};
}

/** Per-lens precision/recall of the panel's bound raws against the incumbent set. */
export function perLensPrecision(
	lensRaws: ReadonlyMap<string, readonly RawFinding[]>,
	incumbent: readonly RawFinding[],
): LensPrecision[] {
	const incumbentKeys = new Set(incumbent.map(keyOf));
	const denominator = Math.max(incumbentKeys.size, 1);
	return [...lensRaws.entries()].map(([lens, raws]) => {
		const lensKeys = new Set(raws.map(keyOf));
		const matched = [...lensKeys].filter((key) => incumbentKeys.has(key)).length;
		const raised = lensKeys.size;
		return {
			lens,
			raised,
			matched,
			precision: raised === 0 ? 1 : matched / raised,
			recall: matched / denominator,
		};
	});
}

function scoreIncumbent(
	brief: PanelBrief,
	raws: readonly RawFinding[],
	stageRuns: readonly StageRun[],
): DriverScore {
	const ledger = createLedger(brief.repo, brief.pr);
	const bound = raws.map((raw) => ({ ...raw, provenance: `panel:${raw.provenance}` }));
	reconcileRound(ledger, bound, { round: 1, headSha: brief.headSha });
	return computeDriverScore(ledger.findings, stageRuns);
}

/**
 * Runs the panel and the incumbent on one head and reports the
 * comparison. A binding cost ceiling fails the shadow before any lens
 * runs; an incumbent transport failure degrades the comparison to
 * panel-only (incumbent empty, diff all panel-only) rather than failing
 * the panel's own verdict.
 */
export async function runShadow(
	brief: PanelBrief,
	adapters: readonly LensAdapter[],
	incumbent: IncumbentRunner,
	diff: string,
	changedFiles: readonly string[],
	options: ShadowOptions,
): Promise<ShadowReport> {
	const cwd = options.cwd ?? process.cwd();
	const timeoutMs = options.timeoutMs ?? 600_000;
	const estimate = adapters.reduce((sum, adapter) => sum + adapter.estimatedTokens, 0);
	let reservationId: number | undefined;
	if (options.cost) {
		reservationId = options.cost.ledger.reserve({
			runId: options.cost.runId,
			phase: options.cost.phase ?? SHADOW_PHASE,
			attempt: 1,
			estimatedTokens: Math.max(estimate, 1),
		}).reservationId;
	}
	const settle = (id: number | undefined) => {
		if (id !== undefined && options.cost) options.cost.ledger.settle(id, Math.max(estimate, 1));
	};
	try {
		const panel = await runPanel(brief, adapters, diff, changedFiles, {
			cwd,
			timeoutMs,
			env: options.env,
			stages: options.stages,
			deletedContentsOmitted: options.deletedContentsOmitted,
		});
		let incumbentRun: ShadowIncumbent;
		try {
			incumbentRun = await incumbent({
				brief,
				diff,
				changedFiles,
				cwd,
				timeoutMs,
				env: options.env,
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			incumbentRun = {
				stageRuns: [{ stage: "incumbent", status: "failed", detail }],
				raws: [],
			};
		}
		const synthesizeOptions: SynthesizeOptions = {
			secret: options.secret,
			round: options.round ?? 1,
		};
		if (options.now !== undefined) synthesizeOptions.now = options.now;
		if (options.enforcement !== undefined) synthesizeOptions.enforcement = options.enforcement;
		const verdict = synthesizePanel(brief, panel, synthesizeOptions);
		const byLens = new Map<string, RawFinding[]>();
		for (const result of panel.results) byLens.set(result.lens, [...result.raws]);
		const report: ShadowReport = {
			briefHash: panel.briefHash,
			verdict,
			panelScore: verdict.score,
			incumbentScore: scoreIncumbent(brief, incumbentRun.raws, incumbentRun.stageRuns),
			incumbentStageRuns: incumbentRun.stageRuns,
			diff: diffFindings(panel.raws, incumbentRun.raws),
			perLens: perLensPrecision(byLens, incumbentRun.raws),
			spend: {
				runId: options.cost?.runId ?? brief.runId,
				phase: options.cost?.phase ?? SHADOW_PHASE,
				estimatedTokens: estimate,
				reservationId,
			},
		};
		settle(reservationId);
		return report;
	} catch (error) {
		if (reservationId !== undefined && options.cost) {
			try {
				options.cost.ledger.abandon(reservationId);
			} catch {
				// The original failure already explains the run; a ledger fault must not mask it.
			}
		}
		throw error;
	}
}
