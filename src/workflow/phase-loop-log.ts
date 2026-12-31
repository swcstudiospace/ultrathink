// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * What the append-only log of a phase loop means. The log is the truth and has no cap. The record file beside it is
 * the state it folds to, kept so readers need no fold and so releases without a log can still read it.
 *
 * An entry is a step (the moves the chart took and what they changed in the record) or an adoption (a whole record
 * that did not come from a step: a loop from before the log, or a record another writer put in place). Entries name
 * the record file by its digest, which tells a reader whether the file is the log's own, one entry behind it, or
 * something the log has never seen.
 */
import { isDeepStrictEqual } from "node:util";
import {
	createPhaseLoopChart,
	type PhaseLoopMove,
} from "../continuum/kernel/phase-loop.machine.ts";
import { type LogEntry, RunLogError } from "../continuum/run-log.ts";
import type { PhaseLifecycle } from "./phase-loop.ts";
import type { PhaseLoopRecord } from "./phase-loop-store.ts";

/** What one committed change of a loop was, as its caller names it. */
export interface PhaseLoopStep {
	/** The event as the transition history names it, for example `attempt(Plan)` or `checkpoint`. */
	event: string;
	/** What the chart took. Empty for a refused attempt and for ledger writes that move no lifecycle. */
	moves: readonly PhaseLoopMove[];
	from: PhaseLifecycle;
	to: PhaseLifecycle;
	accepted: boolean;
}

type ArrayChange = { drop: number; add: unknown[] };

/** How a record changed, by top-level field. */
interface RecordChange {
	set?: Record<string, unknown>;
	/** Arrays that only grew at the end, after losing their oldest `drop` items. */
	grow?: Record<string, ArrayChange>;
	unset?: string[];
}

export type PhaseLoopLogEvent =
	| { kind: "adopt"; record: PhaseLoopRecord; digest: string }
	| ({
			kind: "step";
			change: RecordChange;
			/** Digest of the record file the step replaced, or null when there was none. */
			before: string | null;
			/** Digest of the record file the step leads to. */
			digest: string;
	  } & PhaseLoopStep);

export type PhaseLoopLogEntry = LogEntry<PhaseLoopLogEvent>;

type Fields = Record<string, unknown>;

/** The transition history is a ring that drops one item for each new one; every other array only grows. */
const MAX_DROP = 1;

function arrayChange(
	before: readonly unknown[],
	after: readonly unknown[],
): ArrayChange | undefined {
	for (let drop = 0; drop <= MAX_DROP; drop++) {
		const kept = before.slice(drop);
		if (kept.length > 0 && isDeepStrictEqual(kept, after.slice(0, kept.length))) {
			return { drop, add: after.slice(kept.length) };
		}
	}
	return undefined;
}

/** The change from one record to the next. Both hold JSON values only. */
export function recordChange(from: PhaseLoopRecord | undefined, to: PhaseLoopRecord): RecordChange {
	const before: Fields = { ...from };
	const after: Fields = { ...to };
	const set: Fields = {};
	const grow: Record<string, ArrayChange> = {};
	for (const [key, value] of Object.entries(after)) {
		const old = before[key];
		if (isDeepStrictEqual(old, value)) continue;
		const grown = Array.isArray(old) && Array.isArray(value) ? arrayChange(old, value) : undefined;
		if (grown) grow[key] = grown;
		else set[key] = value;
	}
	const unset = Object.keys(before).filter((key) => !(key in after));
	return {
		...(Object.keys(set).length > 0 ? { set } : {}),
		...(Object.keys(grow).length > 0 ? { grow } : {}),
		...(unset.length > 0 ? { unset } : {}),
	};
}

function applyChange(
	record: PhaseLoopRecord | undefined,
	{ set, grow = {}, unset = [] }: RecordChange,
): PhaseLoopRecord {
	const next: Fields = { ...record, ...set };
	for (const [key, { drop, add }] of Object.entries(grow)) {
		next[key] = [...((next[key] as unknown[] | undefined) ?? []).slice(drop), ...add];
	}
	for (const key of unset) delete next[key];
	return next as unknown as PhaseLoopRecord;
}

/**
 * The record the log leads to, or undefined for an empty log. Every step goes through the chart again: a move it
 * refuses, or a record whose facts give another lifecycle than the chart reached, throws and names the entry.
 */
export function foldPhaseLoopLog(
	runtimeId: string,
	entries: readonly PhaseLoopLogEntry[],
): PhaseLoopRecord | undefined {
	let record: PhaseLoopRecord | undefined;
	let chart = createPhaseLoopChart();
	for (const { seq, event } of entries) {
		const fault = (why: string): RunLogError =>
			new RunLogError(runtimeId, `phase entry ${seq} does not fold: ${why}`);
		if (event.kind === "adopt") {
			record = event.record;
			chart = createPhaseLoopChart(record, record.checkpoint !== undefined);
			continue;
		}
		for (const move of event.moves) {
			if (!chart.send(move))
				throw fault(`the loop is ${chart.lifecycle()} and refuses ${move.type}`);
		}
		record = applyChange(record, event.change);
		const recorded = createPhaseLoopChart(record, record.checkpoint !== undefined).lifecycle();
		if (chart.lifecycle() !== event.to || recorded !== event.to) {
			throw fault(
				`${event.event} leads to ${event.to}, the chart to ${chart.lifecycle()} and the record to ${recorded}`,
			);
		}
	}
	return record;
}

/**
 * How the record file with this digest stands to the log: `current` is the log's own state, `behind` means the log
 * holds more (a commit was cut off after its entry was durable, or the file is gone), and `foreign` means another
 * writer put it there, so it is adopted by the next commit.
 */
export function recordStanding(
	entries: readonly PhaseLoopLogEntry[],
	digest: string | undefined,
): "unlogged" | "current" | "behind" | "foreign" {
	const last = entries.at(-1)?.event;
	if (last === undefined) return "unlogged";
	if (last.digest === digest) return "current";
	if (digest === undefined || (last.kind === "step" && last.before === digest)) return "behind";
	return "foreign";
}
