// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Swarm panel wave runner (Greptile-Parity Phase 5, SPE-46300).
 *
 * Executes a validated PanelBrief's lenses in fixed scheduler waves and
 * returns schema-bound findings. Wave A runs the evidence lenses (kb,
 * ember, claude, security) in brief order; wave B runs the adversary over
 * wave A's findings. Every lens failure is isolated to a failed StageRun.
 * Spend is estimated before any lens runs: over-ceiling estimates degrade
 * to the ember lens only with a recorded degradation.
 */
import { normaliseKind, normaliseSeverity, type RawFinding, type StageRun } from "../findings.ts";
import type { PanelBrief, PanelLens } from "./brief.ts";
import { briefHash } from "./brief.ts";
import { resolveStageToggle, stageRunForResolution } from "../stage-toggles.ts";
import type { ShipStageToggles } from "../types.ts";

/** Fixed execution order; the adversary always runs last over prior findings. */
export const WAVE_A: readonly PanelLens[] = ["kb-context", "ember", "claude", "security"];
export const WAVE_B: readonly PanelLens[] = ["adversary"];

/** Shared inputs every lens adapter receives. */
export interface LensContext {
	brief: PanelBrief;
	diff: string;
	/** True when deleted-file contents were left out of `diff` to fit the review cap. */
	deletedContentsOmitted?: boolean;
	changedFiles: readonly string[];
	headSha: string;
	cwd: string;
	timeoutMs: number;
	env?: Record<string, string | undefined>;
}

/** One lens adapter: pure interface, injected seams, no ambient subprocess. */
export interface LensAdapter {
	lens: PanelLens;
	/** Pre-run token estimate, used by the budget pre-flight. */
	estimatedTokens: number;
	run(ctx: LensContext, priorRaws: readonly RawFinding[]): Promise<LensRun>;
}

/** What one lens produced, before schema binding. */
export interface LensRun {
	stageRuns: StageRun[];
	raws: readonly unknown[];
}

/** One lens's bound contribution to the panel run. */
export interface LensResult {
	lens: PanelLens;
	stageRuns: StageRun[];
	raws: RawFinding[];
	/** Malformed returns dropped by schema binding. */
	droppedInvalid: number;
}

type PanelRunErrorKind = "lens-not-on-brief" | "missing-lens" | "no-lenses";

export class PanelRunError extends Error {
	constructor(
		readonly kind: PanelRunErrorKind,
		detail: string,
	) {
		super(`panel run ${kind}: ${detail}`);
	}
}

/** Recorded when the budget pre-flight forces driver-only mode. */
interface PanelDegradation {
	readonly mode: "degraded-driver-only";
	readonly reason: string;
	readonly ceiling: number;
	readonly estimate: number;
}

/** The complete bound outcome of one panel execution. */
export interface PanelRun {
	briefHash: string;
	results: LensResult[];
	stageRuns: StageRun[];
	raws: RawFinding[];
	estimatedTokens: number;
	droppedInvalid: number;
	degraded?: PanelDegradation;
}

/** One field read off an unvalidated lens return: narrowed, never cast. */
function rawField(raw: unknown, field: string): unknown {
	if (typeof raw === "object" && raw !== null && field in raw) {
		return (raw as Record<string, unknown>)[field];
	}
	return undefined;
}

function rawString(raw: unknown, field: string): string | undefined {
	const value = rawField(raw, field);
	return typeof value === "string" ? value : undefined;
}

/**
 * Binds unknown lens returns to {@link RawFinding}: empty or non-string
 * bodies are dropped and counted; severity and kind fall back through the
 * driver's normalisers; provenance is always the producing lens.
 */
export function bindRaws(
	lens: PanelLens,
	raws: readonly unknown[],
): { bound: RawFinding[]; dropped: number } {
	const bound: RawFinding[] = [];
	let dropped = 0;
	for (const raw of raws) {
		const body = typeof raw === "string" ? raw : rawString(raw, "body");
		if (typeof body !== "string" || body.trim().length === 0) {
			dropped += 1;
			continue;
		}
		const line = rawField(raw, "line");
		bound.push({
			body,
			path: rawString(raw, "path"),
			line: typeof line === "number" && Number.isInteger(line) ? line : undefined,
			severity: normaliseSeverity(rawField(raw, "severity")),
			kind: normaliseKind(rawField(raw, "kind")),
			provenance: lens,
			evidence: rawString(raw, "evidence"),
		});
	}
	return { bound, dropped };
}

export interface RunPanelOptions {
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string | undefined>;
	stages?: ShipStageToggles;
	deletedContentsOmitted?: boolean;
}

const DEFAULT_PANEL_TIMEOUT_MS = 600_000;

/**
 * Runs the panel for one brief. Adapters must cover exactly the brief's
 * lenses (order is the runner's); an adapter for an off-brief lens is a
 * programming error and fails the run before any lens executes.
 */
export async function runPanel(
	brief: PanelBrief,
	adapters: readonly LensAdapter[],
	diff: string,
	changedFiles: readonly string[],
	options: RunPanelOptions = {},
): Promise<PanelRun> {
	const panelResolution = resolveStageToggle("panel", {
		stages: options.stages,
		env: options.env ?? process.env,
	});
	if (!panelResolution.enabled) {
		const stageRun = stageRunForResolution(panelResolution);
		return {
			briefHash: briefHash(brief),
			results: [],
			stageRuns: stageRun ? [stageRun] : [],
			raws: [],
			estimatedTokens: 0,
			droppedInvalid: 0,
		};
	}
	if (brief.lenses.length === 0) throw new PanelRunError("no-lenses", "brief carries no lenses");
	for (const adapter of adapters) {
		if (!brief.lenses.includes(adapter.lens)) {
			throw new PanelRunError("lens-not-on-brief", `${adapter.lens} is not on this brief`);
		}
	}
	const byLens = new Map(adapters.map((adapter) => [adapter.lens, adapter]));
	const estimate = brief.lenses.reduce(
		(sum, lens) => sum + (byLens.get(lens)?.estimatedTokens ?? 0),
		0,
	);
	const hash = briefHash(brief);
	const ctx: LensContext = {
		brief,
		diff,
		deletedContentsOmitted: options.deletedContentsOmitted,
		changedFiles,
		headSha: brief.headSha,
		cwd: options.cwd ?? process.cwd(),
		timeoutMs: options.timeoutMs ?? DEFAULT_PANEL_TIMEOUT_MS,
		env: options.env,
	};
	if (estimate > brief.perPrTokenCeiling) {
		const driver = byLens.get("ember");
		const degraded: PanelDegradation = {
			mode: "degraded-driver-only",
			reason: `estimate ${estimate} exceeds ceiling ${brief.perPrTokenCeiling}; ember only`,
			ceiling: brief.perPrTokenCeiling,
			estimate,
		};
		if (!driver) {
			return {
				briefHash: hash,
				results: [],
				stageRuns: [],
				raws: [],
				estimatedTokens: 0,
				droppedInvalid: 0,
				degraded,
			};
		}
		const result = await runLens(driver, ctx, []);
		return {
			briefHash: hash,
			results: [result],
			stageRuns: result.stageRuns,
			raws: result.raws,
			estimatedTokens: driver.estimatedTokens,
			droppedInvalid: result.droppedInvalid,
			degraded,
		};
	}
	const ordered = [...WAVE_A, ...WAVE_B].filter((lens) => brief.lenses.includes(lens));
	const planned: LensAdapter[] = [];
	for (const lens of ordered) {
		const adapter = byLens.get(lens);
		if (!adapter) throw new PanelRunError("missing-lens", `no adapter for brief lens ${lens}`);
		planned.push(adapter);
	}
	const results: LensResult[] = [];
	let priorRaws: RawFinding[] = [];
	for (const adapter of planned) {
		const result = await runLens(adapter, ctx, priorRaws);
		results.push(result);
		priorRaws = [...priorRaws, ...result.raws];
	}
	return {
		briefHash: hash,
		results,
		stageRuns: results.flatMap((result) => result.stageRuns),
		raws: priorRaws,
		estimatedTokens: results.reduce(
			(sum, result) => sum + (byLens.get(result.lens)?.estimatedTokens ?? 0),
			0,
		),
		droppedInvalid: results.reduce((sum, result) => sum + result.droppedInvalid, 0),
	};
}

async function runLens(
	adapter: LensAdapter,
	ctx: LensContext,
	priorRaws: readonly RawFinding[],
): Promise<LensResult> {
	try {
		const run = await adapter.run(ctx, priorRaws);
		const { bound, dropped } = bindRaws(adapter.lens, run.raws);
		return { lens: adapter.lens, stageRuns: run.stageRuns, raws: bound, droppedInvalid: dropped };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			lens: adapter.lens,
			stageRuns: [{ stage: adapter.lens, status: "failed", detail }],
			raws: [],
			droppedInvalid: 0,
		};
	}
}
