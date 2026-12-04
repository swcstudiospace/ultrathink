// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Combined state + tracking drift report (U8, phase 144).
 *
 * One drift report per closeout covering both sides: the tracking
 * drift from U5's reconciler (`DriftReport`, src/track/reconciler.ts)
 * and the STATE-vs-records drift derived from the generated
 * `.planning/STATE.md` (scripts/generate-state.ts + check-state.ts).
 * Pure and read-only: plain data in, one report out; nothing is
 * written to any tracker or file here.
 */

import type { DriftReport } from "./reconciler.ts";

/** The classes of STATE-side drift, one finding per instance. */
type StateDriftKind = "state-stale" | "state-missing" | "state-unknown-phase";

/** One attributed STATE-side drift finding. */
export interface StateDriftEntry {
	kind: StateDriftKind;
	detail: string;
}

/** The one combined drift report for a closeout: tracking + STATE. */
export interface CombinedDriftReport {
	tracking: DriftReport;
	state: StateDriftEntry[];
	totalFindings: number;
	clean: boolean;
}

/**
 * Derives STATE-side drift from a committed-vs-regenerated STATE.md
 * comparison and the recorded phase states. A missing committed file,
 * a byte mismatch (stale), and every phase whose recorded state is
 * `unknown` (present on disk without an FSM record entry , the
 * generator renders `unknown`, never an invented state) are findings.
 */
export function stateDriftFromComparison(args: {
	committedState: string | null;
	generatedState: string;
	phaseStates: ReadonlyArray<{ phase: string; state: string }>;
}): StateDriftEntry[] {
	const entries: StateDriftEntry[] = [];
	if (args.committedState === null) {
		entries.push({
			detail:
				".planning/STATE.md is missing; regeneration from FSM records + git truth is required",
			kind: "state-missing",
		});
	} else if (args.committedState !== args.generatedState) {
		entries.push({
			detail:
				".planning/STATE.md differs from the regeneration from FSM records + git truth (stale or hand-edited)",
			kind: "state-stale",
		});
	}
	for (const entry of args.phaseStates) {
		if (entry.state === "unknown") {
			entries.push({
				detail: `phase ${entry.phase} has SUMMARYs but no FSM record entry; state is unknown, not invented`,
				kind: "state-unknown-phase",
			});
		}
	}
	entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail));
	return entries;
}

/**
 * Combines a tracking `DriftReport` and STATE-side drift into the one
 * closeout report. STATE entries are sorted for determinism; the
 * tracking report is carried through unchanged.
 */
export function combinedDriftReport(
	tracking: DriftReport,
	state: StateDriftEntry[],
): CombinedDriftReport {
	const sortedState = [...state].sort(
		(a, b) => a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail),
	);
	const totalFindings = tracking.entries.length + sortedState.length;
	return {
		clean: totalFindings === 0,
		state: sortedState,
		totalFindings,
		tracking,
	};
}
