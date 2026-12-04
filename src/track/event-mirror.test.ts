// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { combinedDriftReport } from "./combined.ts";
import {
	DriftEventLog,
	driftEventsFromReport,
	mirrorCloseoutDrift,
	parseDriftMirror,
	publishDriftEvents,
	readMirrorForReconciler,
	renderDriftMirror,
	stormRule,
	verifyDriftMirror,
} from "./event-mirror.ts";

const DRIFTED = combinedDriftReport(
	{
		entries: [
			{
				detail: "Linear issue n1 has no Notion card",
				drift: "issue-without-card",
				graphId: "ut-147-storm",
			},
			{
				detail: "Graph ut-147-storm has tracking records but no Substrate registration",
				drift: "substrate-missing",
				graphId: "ut-147-storm",
			},
		],
	},
	[],
);

const SINGLE = combinedDriftReport(
	{
		entries: [
			{
				detail: "Linear issue n1 has no Notion card",
				drift: "issue-without-card",
				graphId: "ut-147-single",
			},
		],
	},
	[],
);

const CLEAN = combinedDriftReport({ entries: [] }, []);

describe("publishDriftEvents", () => {
	test("appends one event per drift entry, seq in stream order", () => {
		const sink = new DriftEventLog();
		const events = publishDriftEvents(sink, DRIFTED);
		expect(events).toEqual(driftEventsFromReport(DRIFTED));
		expect(events.map((e) => [e.graphId, e.class, e.seq])).toEqual([
			["ut-147-storm", "issue-without-card", 1],
			["ut-147-storm", "substrate-missing", 2],
		]);
		expect(sink.events).toEqual(events);
	});

	test("seq continues across closeouts; a clean closeout appends nothing", () => {
		const sink = new DriftEventLog();
		publishDriftEvents(sink, DRIFTED);
		expect(publishDriftEvents(sink, CLEAN)).toEqual([]);
		const appended = publishDriftEvents(sink, SINGLE);
		expect(appended.map((e) => e.seq)).toEqual([3]);
		expect(sink.events).toHaveLength(3);
	});
});

describe("stormRule", () => {
	test("two drift events for one graph raise an HTIL item", () => {
		const sink = new DriftEventLog();
		publishDriftEvents(sink, DRIFTED);
		const items = stormRule(new Map([["ut-147-storm", sink.events]]));
		expect(items).toHaveLength(1);
		expect(items[0]?.graphId).toBe("ut-147-storm");
		expect(items[0]?.count).toBe(2);
		expect(items[0]?.entries.map((e) => e.class)).toEqual([
			"issue-without-card",
			"substrate-missing",
		]);
	});

	test("one drift event for one graph raises no item", () => {
		const sink = new DriftEventLog();
		publishDriftEvents(sink, SINGLE);
		expect(stormRule(new Map([["ut-147-single", sink.events]]))).toEqual([]);
	});
});

describe("generated mirror round-trip", () => {
	test("mirror content equals the report's entries", () => {
		const text = renderDriftMirror(driftEventsFromReport(DRIFTED));
		expect(text).toContain("never hand-edit");
		expect(verifyDriftMirror(DRIFTED, text)).toBe(true);
		expect(parseDriftMirror(text)?.map((e) => e.detail)).toEqual(
			DRIFTED.tracking.entries.map((e) => e.detail),
		);
	});

	test("a tampered line fails the check", () => {
		const text = renderDriftMirror(driftEventsFromReport(DRIFTED));
		const tampered = text.replace("has no Notion card", "has no Notion card!!");
		expect(parseDriftMirror(tampered)).toBeUndefined();
		expect(verifyDriftMirror(DRIFTED, tampered)).toBe(false);
		expect(verifyDriftMirror(SINGLE, text)).toBe(false);
	});
});

describe("clean closeout", () => {
	test("empty stream, no events published, stamp-only mirror", () => {
		const sink = new DriftEventLog();
		expect(publishDriftEvents(sink, CLEAN)).toEqual([]);
		expect(sink.events).toEqual([]);
		const text = renderDriftMirror(sink.events);
		expect(parseDriftMirror(text)).toEqual([]);
		expect(verifyDriftMirror(CLEAN, text)).toBe(true);
	});
});

describe("closeout and reconciler seams", () => {
	test("closeout publishes the mirror then re-checks storms; repeat across closeouts storms", () => {
		const sink = new DriftEventLog();
		expect(mirrorCloseoutDrift(sink, SINGLE)).toEqual([]);
		const storms = mirrorCloseoutDrift(sink, SINGLE);
		expect(storms).toHaveLength(1);
		expect(storms[0]).toMatchObject({ graphId: "ut-147-single", count: 2 });
	});

	test("reconciler reads the mirror back read-only", () => {
		const sink = new DriftEventLog();
		publishDriftEvents(sink, DRIFTED);
		const readBack = readMirrorForReconciler(sink);
		expect(readBack).toEqual(sink.events);
		expect(readBack).not.toBe(sink.events);
		expect(readBack).toHaveLength(2);
	});
});
