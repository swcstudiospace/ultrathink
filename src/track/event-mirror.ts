// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Event-storm mirror of the U8 closeout drift report (phase 147).
 *
 * `combinedDriftReport` computes one drift report per closeout and the
 * report is otherwise discarded: GSD-Core's projections never see it, and
 * repeat drift on one graph (a storm) is only counted inside the resume
 * reconciler. This module mirrors each report into an append-only drift
 * event stream so the next closeout's reconciler can read the storm back.
 *
 * One event per drift entry (`graphId`, `class`, `detail`, `seq`); the
 * stream is GENERATED (never hand-edited), regenerated from the report
 * each closeout, and checksum-stamped so a tampered line fails the check.
 * Local FSM still governs: the mirror is read-only input, never feedback.
 *
 * The sink is a small local projection log, not the phase 146 snapshot
 * bus: the bus is snapshot-keyed (latest record per graph wins), while
 * the mirror is an append-only stream of every event. Publishing events
 * as snapshots would collapse a graph's storm into its latest entry.
 */

import { createHash } from "node:crypto";
import type { CombinedDriftReport } from "./combined.ts";

/** One drift entry mirrored as an event: which graph, which class, what was seen, where in the stream. */
export interface DriftEvent {
	readonly graphId: string;
	readonly class: string;
	readonly detail: string;
	readonly seq: number;
}

/**
 * The graph id STATE-side entries are attributed to. STATE drift carries
 * no graph id (see `StateDriftEntry`); attributing every STATE finding to
 * one graph keeps "one event per drift entry" total, so repeated STATE
 * findings still form a storm.
 */
const STATE_GRAPH_ID = "state";

/** A storm: one graph with repeat drift in the stream, raised as an HTIL item. Never a silent fourth proceed. */
export interface StormItem {
	readonly graphId: string;
	readonly count: number;
	readonly entries: readonly DriftEvent[];
}

/**
 * Derives the event stream a report mirrors to: tracking entries first (in
 * report order), then STATE entries, `seq` starting at `startSeq`. Pure:
 * the same report always derives the same events.
 */
export function driftEventsFromReport(report: CombinedDriftReport, startSeq = 1): DriftEvent[] {
	const events: DriftEvent[] = report.tracking.entries.map((entry, index) => ({
		graphId: entry.graphId,
		class: entry.drift,
		detail: entry.detail,
		seq: startSeq + index,
	}));
	const stateStart = startSeq + report.tracking.entries.length;
	report.state.forEach((entry, index) => {
		events.push({
			graphId: STATE_GRAPH_ID,
			class: entry.kind,
			detail: entry.detail,
			seq: stateStart + index,
		});
	});
	return events;
}

/** The appendable projection log: the mirror stream, in publication order. */
export class DriftEventLog {
	readonly #events: DriftEvent[] = [];

	/** Appends one event. Publication goes through `publishDriftEvents`; this is the sink it writes to. */
	append(event: DriftEvent): void {
		this.#events.push(event);
	}

	/** A read-only copy of the stream in publication order. */
	get events(): readonly DriftEvent[] {
		return [...this.#events];
	}
}

/**
 * Publishes a closeout report's mirror: appends ONE event per drift entry
 * to `sink`, `seq` continuing after the events already in the stream, and
 * returns the events this report appended. A clean report appends nothing.
 */
export function publishDriftEvents(sink: DriftEventLog, report: CombinedDriftReport): DriftEvent[] {
	const events = driftEventsFromReport(report, sink.events.length + 1);
	for (const event of events) sink.append(event);
	return events;
}

/**
 * The storm rule: a graph with >=2 drift events in the stream raises one
 * HTIL item (`graphId`, `count`, `entries`); a graph with one event raises
 * nothing. Items are sorted by graph id. Repeat is never silently
 * proceeded past, mirroring the resume reconciler's repeat rule.
 */
export function stormRule(
	driftEventsByGraph: ReadonlyMap<string, readonly DriftEvent[]>,
): StormItem[] {
	const items: StormItem[] = [];
	for (const graphId of [...driftEventsByGraph.keys()].sort()) {
		const entries = driftEventsByGraph.get(graphId) ?? [];
		if (entries.length >= 2) {
			items.push({ graphId, count: entries.length, entries: [...entries] });
		}
	}
	return items;
}

/** Groups a stream by graph id, preserving stream order within each graph. */
function eventsByGraph(events: readonly DriftEvent[]): Map<string, DriftEvent[]> {
	const byGraph = new Map<string, DriftEvent[]>();
	for (const event of events) {
		const entries = byGraph.get(event.graphId) ?? [];
		entries.push(event);
		byGraph.set(event.graphId, entries);
	}
	return byGraph;
}

/**
 * The closeout seam: publishes the mirror for `report`, then re-checks
 * storms over the whole stream (this closeout's events plus every earlier
 * closeout's, which is how a repeat across closeouts forms a storm).
 */
export function mirrorCloseoutDrift(sink: DriftEventLog, report: CombinedDriftReport): StormItem[] {
	publishDriftEvents(sink, report);
	return stormRule(eventsByGraph(sink.events));
}

/**
 * The reconciler seam: reads the mirror back for the next closeout. A
 * read-only copy of the stream; local FSM still governs.
 */
export function readMirrorForReconciler(sink: DriftEventLog): readonly DriftEvent[] {
	return sink.events;
}

const STAMP_PREFIX = "<!-- ultrathink-event-mirror generated; never hand-edit. checksum: ";
const STAMP_SUFFIX = " -->";

/** Renders the generated mirror text: a checksum stamp plus one JSON line per event. Deterministic. */
export function renderDriftMirror(events: readonly DriftEvent[]): string {
	const body = events
		.map((event) =>
			JSON.stringify({
				graphId: event.graphId,
				class: event.class,
				detail: event.detail,
				seq: event.seq,
			}),
		)
		.join("\n");
	const checksum = createHash("sha256").update(body, "utf8").digest("hex");
	const stamp = `${STAMP_PREFIX}${checksum}${STAMP_SUFFIX}\n`;
	return events.length === 0 ? stamp : `${stamp}${body}\n`;
}

/**
 * Parses a generated mirror back into events. Returns `undefined` when the
 * stamp is absent, the checksum does not match the body (a tampered line),
 * or any line is not a well-formed event: the mirror is generated, never
 * hand-edited, and a hand edit must fail the check.
 */
export function parseDriftMirror(text: string): DriftEvent[] | undefined {
	const newline = text.indexOf("\n");
	if (newline === -1) return undefined;
	const stamp = text.slice(0, newline);
	if (!stamp.startsWith(STAMP_PREFIX) || !stamp.endsWith(STAMP_SUFFIX)) return undefined;
	const checksum = stamp.slice(STAMP_PREFIX.length, stamp.length - STAMP_SUFFIX.length);
	const body = text.slice(newline + 1).replace(/\n$/, "");
	const expected = createHash("sha256").update(body, "utf8").digest("hex");
	if (checksum !== expected) return undefined;
	if (body === "") return [];
	const events: DriftEvent[] = [];
	for (const line of body.split("\n")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return undefined;
		}
		if (parsed === null || typeof parsed !== "object") return undefined;
		const { graphId, class: driftClass, detail, seq } = parsed as Record<string, unknown>;
		if (
			typeof graphId !== "string" ||
			typeof driftClass !== "string" ||
			typeof detail !== "string" ||
			typeof seq !== "number"
		) {
			return undefined;
		}
		events.push({ graphId, class: driftClass, detail, seq });
	}
	return events;
}

/**
 * Verifies a generated mirror against its report: the parsed stream must
 * equal the events the report derives, exactly, in order. A tampered line,
 * a missing entry, or a hand-edited event fails the check.
 */
export function verifyDriftMirror(report: CombinedDriftReport, mirrorText: string): boolean {
	const parsed = parseDriftMirror(mirrorText);
	if (parsed === undefined) return false;
	const expected = driftEventsFromReport(report);
	return (
		parsed.length === expected.length &&
		parsed.every(
			(event, index) =>
				event.graphId === expected[index]?.graphId &&
				event.class === expected[index]?.class &&
				event.detail === expected[index]?.detail &&
				event.seq === expected[index]?.seq,
		)
	);
}
