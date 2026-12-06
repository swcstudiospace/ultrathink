// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Graph history for compilation (UT-2): the corpus-shaped record the compiler learns from, the seam it is
 * consumed through, structural template extraction, and loop-clock duration distributions. Pure: no I/O, no
 * store access, no clock. Consumption is interface-only (SPE-45162): a caller hands records in through a
 * `HistorySource`; the local source below serves records a caller already holds. Substrate's cross-project
 * corpus (SB-7) is the production source when it lands and maps onto this same record shape; until then the
 * structure-less loop-recall priors are never padded into fake structure: they carry no waves, kinds or
 * durations, so they cannot teach templates, and this module does not pretend otherwise.
 */
import type { NodeKind } from "./types.ts";

/**
 * One prior graph as the corpus records it: its wave structure, its nodes' kinds, and how long its nodes
 * actually took (the loop clock). `outcome` is the recorded outcome word (`shipped`, `failed`, ...).
 */
export interface GraphHistoryRecord {
	graphId: string;
	repo: string;
	/** The project the graph belonged to, when the corpus names one (cross-project history). */
	project?: string;
	outcome: string;
	/** Node ids per wave, in wave order: the graph's compiled structure. */
	waves: readonly (readonly string[])[];
	/** Node kind per node id. */
	nodeKinds: Readonly<Record<string, NodeKind>>;
	/** Observed hours per node id. */
	durationsHours: Readonly<Record<string, number>>;
}

/** The seam history is consumed through. Implementations serve records; the compiler never sees a store. */
export interface HistorySource {
	records(): readonly GraphHistoryRecord[];
}

/** A history source over records the caller already holds (the local-history implementation of the seam). */
export function localHistorySource(records: readonly GraphHistoryRecord[]): HistorySource {
	const held = [...records];
	return { records: () => [...held] };
}

/** The wave-width signature of a wave structure: its widths in order, comma-joined (`"1,3,2"`). */
export function waveSignature(waves: readonly (readonly string[])[]): string {
	return waves.map((wave) => wave.length).join(",");
}

/** A structural template: the shipped graphs that share one wave signature. */
export interface GraphTemplate {
	signature: string;
	/** Wave widths in order. */
	widths: number[];
	/** Ids of the shipped graphs with this structure, sorted. */
	graphIds: string[];
	/** How many shipped graphs carry this structure (the same as `graphIds.length`, kept for the record). */
	uses: number;
}

/**
 * Extract the templates history teaches: shipped graphs only (a failed graph's structure is evidence about
 * failure, not a shape to learn), grouped by wave signature, ordered by uses then signature so the result
 * is deterministic for a given corpus.
 */
export function extractTemplates(records: readonly GraphHistoryRecord[]): GraphTemplate[] {
	const bySignature = new Map<string, { widths: number[]; graphIds: string[] }>();
	for (const record of records) {
		if (record.outcome.trim().toLowerCase() !== "shipped") continue;
		const signature = waveSignature(record.waves);
		const entry = bySignature.get(signature) ?? {
			widths: record.waves.map((wave) => wave.length),
			graphIds: [],
		};
		entry.graphIds.push(record.graphId);
		bySignature.set(signature, entry);
	}
	return [...bySignature.entries()]
		.map(([signature, entry]) => ({
			signature,
			widths: entry.widths,
			graphIds: [...entry.graphIds].sort(),
			uses: entry.graphIds.length,
		}))
		.sort((a, b) => b.uses - a.uses || a.signature.localeCompare(b.signature));
}

/** A matched template: the template, and how far the compiled structure sits from it (0 is an exact match). */
export interface TemplateMatch {
	template: GraphTemplate;
	distance: number;
}

/** The largest width distance a near match may sit at and still be cited. */
const MAX_TEMPLATE_DISTANCE = 2;

/**
 * Match a compiled wave structure against the templates. An exact signature match wins (distance 0). A
 * near match must have the same wave count and a width distance (the per-wave absolute width differences,
 * summed) of at most {@link MAX_TEMPLATE_DISTANCE}: a different wave count is a different structure, not a
 * near one. Ties break by the template's first graph id, so the match is deterministic. Undefined when
 * nothing is close: no citation is better than a forced one.
 */
export function matchTemplate(
	waves: readonly (readonly string[])[],
	templates: readonly GraphTemplate[],
): TemplateMatch | undefined {
	const widths = waves.map((wave) => wave.length);
	const signature = widths.join(",");
	let best: TemplateMatch | undefined;
	for (const template of templates) {
		if (template.widths.length !== widths.length) continue;
		const distance =
			template.signature === signature
				? 0
				: template.widths.reduce((sum, width, i) => sum + Math.abs(width - widths[i]!), 0);
		if (distance > MAX_TEMPLATE_DISTANCE) continue;
		if (
			best === undefined ||
			distance < best.distance ||
			(distance === best.distance && template.graphIds[0]! < best.template.graphIds[0]!)
		) {
			best = { template, distance };
		}
	}
	return best;
}

/** Below this many observed durations, history has no estimate for a kind (the caller's fallback stands). */
export const MIN_DISTRIBUTION_SAMPLES = 3;

/** One kind's observed duration distribution: how many samples stand behind its quantiles. */
export interface DurationDistribution {
	samples: number;
	p50: number;
	p90: number;
}

/** Nearest-rank percentile of an ascending-sorted sample list; `q` in (0, 1]. */
function nearestRank(sorted: readonly number[], q: number): number {
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	return sorted[index]!;
}

/**
 * The duration distribution of one node kind across the corpus: every observed duration of a node of that
 * kind, in any shipped graph, any project (the same teaching set as the templates: a failed graph's nodes
 * may have run long precisely because the graph was failing, so its durations are not samples of the work).
 * Node ids differ per graph; kinds are the correspondence key. Undefined when the corpus holds no
 * observation of the kind. Non-finite or negative observations are not durations and are skipped.
 */
export function durationDistribution(
	records: readonly GraphHistoryRecord[],
	kind: NodeKind,
): DurationDistribution | undefined {
	const samples: number[] = [];
	for (const record of records) {
		if (record.outcome.trim().toLowerCase() !== "shipped") continue;
		for (const [nodeId, nodeKind] of Object.entries(record.nodeKinds)) {
			if (nodeKind !== kind) continue;
			const hours = record.durationsHours[nodeId];
			if (typeof hours === "number" && Number.isFinite(hours) && hours >= 0) samples.push(hours);
		}
	}
	if (samples.length === 0) return undefined;
	samples.sort((a, b) => a - b);
	return {
		samples: samples.length,
		p50: nearestRank(samples, 0.5),
		p90: nearestRank(samples, 0.9),
	};
}
