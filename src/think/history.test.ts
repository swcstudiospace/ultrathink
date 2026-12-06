// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	durationDistribution,
	extractTemplates,
	type GraphHistoryRecord,
	localHistorySource,
	matchTemplate,
	waveSignature,
} from "./history.ts";

/**
 * A production-shaped corpus: two projects' shipped graphs sharing one wave signature, a shipped graph
 * with another, and a failed graph wearing the popular signature (it must not teach).
 */
export const CORPUS: GraphHistoryRecord[] = [
	{
		graphId: "g-alpha",
		repo: "swc/alpha",
		project: "alpha",
		outcome: "shipped",
		waves: [["u1"], ["g1", "g2"], ["s1"]],
		nodeKinds: { u1: "understand", g1: "generate", g2: "generate", s1: "synthesize" },
		durationsHours: { u1: 0.5, g1: 2, g2: 3, s1: 1 },
	},
	{
		graphId: "g-beta",
		repo: "swc/beta",
		project: "beta",
		outcome: "shipped",
		waves: [["u1"], ["g1", "g2"], ["s1"]],
		nodeKinds: { u1: "understand", g1: "generate", g2: "generate", s1: "synthesize" },
		durationsHours: { u1: 1.5, g1: 4, g2: 2, s1: 2 },
	},
	{
		graphId: "g-gamma",
		repo: "swc/alpha",
		project: "alpha",
		outcome: "shipped",
		waves: [["u1"], ["g1"], ["c1"], ["s1"]],
		nodeKinds: { u1: "understand", g1: "generate", c1: "critique", s1: "synthesize" },
		durationsHours: { u1: 1, g1: 2.5, c1: 1, s1: 1.5 },
	},
	{
		graphId: "g-delta",
		repo: "swc/beta",
		project: "beta",
		outcome: "failed",
		waves: [["u1"], ["g1", "g2"], ["s1"]],
		nodeKinds: { u1: "understand", g1: "generate", g2: "generate", s1: "synthesize" },
		durationsHours: { u1: 9, g1: 9, g2: 9, s1: 9 },
	},
];

describe("waveSignature", () => {
	test("widths in order, comma-joined", () => {
		expect(waveSignature([["a"], ["b", "c"], ["d"]])).toBe("1,2,1");
		expect(waveSignature([])).toBe("");
	});
});

describe("extractTemplates", () => {
	test("shipped graphs group by signature; the failed graph does not teach", () => {
		const templates = extractTemplates(CORPUS);
		expect(templates.map((t) => t.signature)).toEqual(["1,2,1", "1,1,1,1"]);
		expect(templates[0]).toEqual({
			signature: "1,2,1",
			widths: [1, 2, 1],
			graphIds: ["g-alpha", "g-beta"],
			uses: 2,
		});
	});

	test("an empty corpus teaches nothing", () => {
		expect(extractTemplates([])).toEqual([]);
	});
});

describe("matchTemplate", () => {
	const templates = extractTemplates(CORPUS);

	test("an exact signature match cites every shipped graph with that structure", () => {
		const match = matchTemplate([["u"], ["x", "y"], ["z"]], templates);
		expect(match?.distance).toBe(0);
		expect(match?.template.graphIds).toEqual(["g-alpha", "g-beta"]);
	});

	test("a near match within the distance bar cites, with its distance", () => {
		const match = matchTemplate([["u"], ["x", "y", "w"], ["z"]], templates);
		expect(match?.distance).toBe(1);
		expect(match?.template.signature).toBe("1,2,1");
	});

	test("a different wave count is a different structure, not a near one", () => {
		expect(matchTemplate([["u"], ["x"], ["y"], ["z"], ["w"]], templates)).toBeUndefined();
	});

	test("beyond the distance bar, nothing is cited rather than forcing a match", () => {
		expect(matchTemplate([["u"], ["a", "b", "c", "d", "e"], ["z"]], templates)).toBeUndefined();
	});
});

describe("durationDistribution", () => {
	test("collects one kind's observed durations across every shipped graph and project", () => {
		// generate: 2, 3 (alpha), 4, 2 (beta), 2.5 (gamma). The failed graph's 9s are not samples.
		// Sorted: 2, 2, 2.5, 3, 4.
		const dist = durationDistribution(CORPUS, "generate");
		expect(dist).toEqual({ samples: 5, p50: 2.5, p90: 4 });
	});

	test("nearest-rank quantiles on a small set", () => {
		// understand: 0.5, 1.5, 1. Sorted: 0.5, 1, 1.5.
		expect(durationDistribution(CORPUS, "understand")).toEqual({ samples: 3, p50: 1, p90: 1.5 });
	});

	test("a kind nobody observed has no distribution", () => {
		expect(durationDistribution(CORPUS, "decompose")).toBeUndefined();
	});

	test("non-durations are skipped, not averaged in", () => {
		const records: GraphHistoryRecord[] = [
			{
				graphId: "g-x",
				repo: "swc/x",
				outcome: "shipped",
				waves: [["a"]],
				nodeKinds: { a: "generate", b: "generate" },
				durationsHours: { a: Number.NaN, b: -2 },
			},
		];
		expect(durationDistribution(records, "generate")).toBeUndefined();
	});
});

describe("localHistorySource", () => {
	test("serves copies: mutating a served list does not touch the held records", () => {
		const source = localHistorySource(CORPUS);
		const served = source.records();
		expect(served).toEqual(CORPUS);
		(served as GraphHistoryRecord[]).pop();
		expect(source.records()).toHaveLength(CORPUS.length);
	});
});
