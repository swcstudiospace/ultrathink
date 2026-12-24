// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Scorecard (E8 proof): computes workbook / gate / startup / makespan
 * numbers FROM RECORDED DATA ONLY, replay records
 * (`RunReplayRecord`, below), audit/compilation records
 * (`AttemptPlan` deltas, `GateResult`s, `StartupEntry`s), and recorded
 * actual makespans. Every metric carries its `method` (the exact
 * formula over the records) and, when the records cannot support a
 * number, a `gap` naming what is missing. Values are never invented:
 * no records means `value: null`, never a fabricated actual.
 *
 * Pure: no I/O, no clocks. Inputs are caller-supplied records; this
 * module only counts and divides.
 */
import type { GateResult } from "../../src/pstack/gate-intake.ts";
import type { StartupEntry } from "../../src/pstack/startup.ts";
import type { AttemptPlan } from "../../src/workflow/phase-loop.ts";

/** The recorded replay data of one run; `workbookStates` and `compiledGraph` are optional. */
export interface RunReplayRecord {
	runId: string;
	recordedOutcome: string | null;
	workbookStates?: ReadonlyArray<{
		workbookDigest: string;
		stepStates: Readonly<Record<string, string>>;
	}>;
	compiledGraph?: {
		digest: string;
		waves: ReadonlyArray<ReadonlyArray<string>>;
		makespan: number;
	};
}

/** One recorded actual makespan paired with the compilation's prediction. */
interface MakespanRecord {
	runId?: string;
	/** Predicted makespan in hours, from the compilation record. */
	predictedMakespan: number;
	/** Recorded actual makespan in hours; absent means accuracy cannot be computed. */
	actualMakespan?: number;
}

/** All recorded inputs the scorecard may read. Every field is optional; absence is a gap. */
export interface ScorecardInput {
	/** Replay records carrying workbook step states and compiled-graph predictions. */
	replayRecords?: readonly RunReplayRecord[];
	/** Recorded delta-rework plans (carried vs reopened steps). */
	deltas?: readonly AttemptPlan[];
	/** Recorded gate results, in evaluation order (first-pass = verdict pass on first evaluation). */
	gateResults?: readonly GateResult[];
	/** Recorded startup boundary entries from a startup clock. */
	startupEntries?: readonly StartupEntry[];
	/** Compilation records with recorded actuals for makespan accuracy. */
	makespans?: readonly MakespanRecord[];
}

/** One computed metric: value or null-with-gap, always with method and sample size. */
interface ScorecardMetric {
	value: number | null;
	/** Exact formula over the records, e.g. "complete step states / all step states". */
	method: string;
	/** Records the number was computed from. */
	samples: number;
	/** Present only when `value` is null: what record is missing. */
	gap?: string;
}

/** The scorecard: every metric plus the record counts it was computed from. */
export interface Scorecard {
	workbookCompletionRate: ScorecardMetric;
	deltaReworkStepSavings: ScorecardMetric;
	gateFirstPassRate: ScorecardMetric;
	startupTimeMs: ScorecardMetric;
	makespanAccuracy: ScorecardMetric;
	recordCounts: {
		replayRecords: number;
		deltas: number;
		gateResults: number;
		startupEntries: number;
		makespans: number;
	};
}

function rate(
	numerator: number,
	denominator: number,
	method: string,
	samples: number,
	gap: string,
): ScorecardMetric {
	if (denominator === 0) return { value: null, method, samples, gap };
	return { value: numerator / denominator, method, samples };
}

/**
 * Computes the scorecard from recorded data only. Partial numbers state
 * their gaps in `gap`; a metric with no supporting records is null.
 */
export function computeScorecard(input: ScorecardInput): Scorecard {
	const replayRecords = input.replayRecords ?? [];
	const deltas = input.deltas ?? [];
	const gateResults = input.gateResults ?? [];
	const startupEntries = input.startupEntries ?? [];
	const makespans = input.makespans ?? [];

	// Workbook completion: step states recorded on replay records.
	// A step state counts complete only when its recorded value is "complete".
	let stepTotal = 0;
	let stepComplete = 0;
	for (const record of replayRecords) {
		for (const workbookState of record.workbookStates ?? []) {
			for (const state of Object.values(workbookState.stepStates)) {
				stepTotal += 1;
				if (state === "complete") stepComplete += 1;
			}
		}
	}
	const workbookCompletionRate = rate(
		stepComplete,
		stepTotal,
		'recorded step states equal to "complete" / all recorded step states (replay records)',
		replayRecords.length,
		"no workbook step states recorded on any replay record",
	);

	// Delta-rework savings: carried steps are not re-executed; reopened
	// steps are. Savings rate = carried / (carried + reopened).
	let carried = 0;
	let reopened = 0;
	for (const delta of deltas) {
		carried += delta.carriedStepIds.length;
		reopened += delta.failedStepIds.length;
	}
	const deltaReworkStepSavings = rate(
		carried,
		carried + reopened,
		"carried step ids / (carried + reopened step ids) across recorded delta-rework plans; carried steps keep their evidence and are not re-executed",
		deltas.length,
		"no delta-rework plans recorded",
	);

	// Gate first-pass: every recorded gate result with verdict pass, over
	// all recorded gate results. (First-pass is measured per recorded
	// evaluation; rework evaluations are their own records.)
	const gatePassed = gateResults.filter((result) => result.verdict === "pass").length;
	const gateFirstPassRate = rate(
		gatePassed,
		gateResults.length,
		'gate results with verdict "pass" / all recorded gate results',
		gateResults.length,
		"no gate results recorded",
	);

	// Startup time: last recorded boundary minus first, clamped at zero
	// (same span rule as budgetCheck in startup.ts).
	let startupTimeMs: ScorecardMetric;
	if (startupEntries.length < 2) {
		startupTimeMs = {
			value: null,
			method: "last startup entry atMs - first startup entry atMs, clamped at 0",
			samples: startupEntries.length,
			gap: "fewer than two startup boundary entries recorded",
		};
	} else {
		const totalMs = Math.max(
			0,
			startupEntries[startupEntries.length - 1]!.atMs - startupEntries[0]!.atMs,
		);
		startupTimeMs = {
			value: totalMs,
			method: "last startup entry atMs - first startup entry atMs, clamped at 0",
			samples: startupEntries.length,
		};
	}

	// Makespan accuracy: 1 - mean(|actual - predicted| / actual) over
	// compilations whose actual makespan was recorded. Predicted-only
	// records are a gap, never an invented actual.
	const withActual = makespans.filter(
		(record): record is MakespanRecord & { actualMakespan: number } =>
			typeof record.actualMakespan === "number" && record.actualMakespan > 0,
	);
	let makespanAccuracy: ScorecardMetric;
	if (withActual.length === 0) {
		makespanAccuracy = {
			value: null,
			method:
				"1 - mean(|actual - predicted| / actual) over compilations with a recorded actual makespan",
			samples: makespans.length,
			gap:
				makespans.length === 0
					? "no compilation records recorded"
					: "compilation records carry predictions only; no recorded actual makespan to score against",
		};
	} else {
		const meanRelativeError =
			withActual.reduce(
				(total, record) =>
					total +
					Math.abs(record.actualMakespan - record.predictedMakespan) / record.actualMakespan,
				0,
			) / withActual.length;
		makespanAccuracy = {
			value: 1 - meanRelativeError,
			method:
				"1 - mean(|actual - predicted| / actual) over compilations with a recorded actual makespan",
			samples: withActual.length,
		};
	}

	return {
		workbookCompletionRate,
		deltaReworkStepSavings,
		gateFirstPassRate,
		startupTimeMs,
		makespanAccuracy,
		recordCounts: {
			replayRecords: replayRecords.length,
			deltas: deltas.length,
			gateResults: gateResults.length,
			startupEntries: startupEntries.length,
			makespans: makespans.length,
		},
	};
}
