// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	applyApprovedRepairs,
	compareTrackingRecords,
	proposeRepairs,
	type TrackingRecord,
} from "./reconciler.ts";

const GRAPH = "ut-test-1";

function issue(nodeId: string, state = "In Progress"): TrackingRecord {
	return { graphId: GRAPH, kind: "issue", nodeId, state };
}

function card(nodeId: string, state = "In Progress"): TrackingRecord {
	return { graphId: GRAPH, kind: "card", nodeId, state };
}

function sub(nodeId: string, step: number, parentNodeId: string): TrackingRecord {
	return { graphId: GRAPH, kind: "sub-issue", nodeId, step, state: "In Progress", parentNodeId };
}

function substrate(): TrackingRecord {
	return { graphId: GRAPH, kind: "issue", nodeId: "n1", state: "In Progress" };
}

describe("compareTrackingRecords", () => {
	test("a planted-drift fixture reports every class exactly", () => {
		// issue-without-card: n1 has a Linear issue but no Notion card.
		// card-without-issue: n2 has a card but no Linear issue.
		// state-mismatch: n3 is Done in Linear but In Progress on its card.
		// orphan-sub-issue: n4.1's parent n4 has no Linear issue.
		// substrate-missing: graph "ut-test-2" has a Linear issue but no Substrate record.
		const linear: TrackingRecord[] = [
			issue("n1"),
			issue("n3", "Done"),
			sub("n4", 1, "n4"),
			{ graphId: "ut-test-2", kind: "issue", nodeId: "n1", state: "In Progress" },
		];
		const notion: TrackingRecord[] = [
			card("n2"),
			card("n3"),
			{ graphId: "ut-test-2", kind: "card", nodeId: "n1", state: "In Progress" },
		];
		const report = compareTrackingRecords(linear, notion, [substrate()]);
		expect(report.entries).toEqual([
			{
				graphId: GRAPH,
				drift: "card-without-issue",
				detail: "Notion card n2 has no Linear issue",
			},
			{
				graphId: GRAPH,
				drift: "issue-without-card",
				detail: "Linear issue n1 has no Notion card",
			},
			{
				graphId: GRAPH,
				drift: "orphan-sub-issue",
				detail: "Linear sub-issue n4.1 has no parent issue n4",
			},
			{
				graphId: GRAPH,
				drift: "state-mismatch",
				detail: 'Linear issue n3 is "Done" but its card is "In Progress"',
			},
			{
				graphId: "ut-test-2",
				drift: "substrate-missing",
				detail: "Graph ut-test-2 has tracking records but no Substrate registration",
			},
		]);
	});

	test("a clean fixture reports clean", () => {
		const report = compareTrackingRecords(
			[issue("n1", "Done"), sub("n1", 1, "n1")],
			[card("n1", "Done")],
			[substrate()],
		);
		expect(report).toEqual({ entries: [] });
	});
});

describe("proposeRepairs / applyApprovedRepairs", () => {
	test("repairs are proposed unapproved and only the approved subset applies", () => {
		const report = compareTrackingRecords([issue("n1")], [card("n2")], [substrate()]);
		const batch = proposeRepairs(report);
		expect(batch).toHaveLength(2);
		expect(batch.map((repair) => repair.type)).toEqual(["create-issue", "create-card"]);
		expect(batch.every((repair) => repair.approved === false)).toBe(true);
		expect(applyApprovedRepairs(batch)).toEqual([]);
		batch[1] = { ...batch[1]!, approved: true };
		expect(applyApprovedRepairs(batch)).toEqual([batch[1]]);
	});
});
