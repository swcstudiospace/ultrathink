// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { assessReplay, type ReplayProbe } from "./replay.ts";
import type { ThoughtGraph } from "./types.ts";

const GRAPH: ThoughtGraph = {
	goal: "historical plan",
	nodes: [
		{ id: "a", title: "a", kind: "understand", question: "?", dependsOn: [] },
		{ id: "b", title: "b", kind: "generate", question: "?", dependsOn: ["a"] },
		{ id: "c", title: "c", kind: "synthesize", question: "?", dependsOn: ["b"] },
		{ id: "d", title: "d", kind: "critique", question: "?", dependsOn: [] },
	],
};

describe("assessReplay (feature 35)", () => {
	test("a missing node taints its transitive dependents — the blast radius", () => {
		const probe: ReplayProbe = new Map([
			["a", "missing"],
			["b", "present"],
			["c", "present"],
			["d", "present"],
		]);
		const replay = assessReplay(GRAPH, probe);
		expect(replay.missing).toBe(1);
		expect(replay.blastRadius).toEqual(["b", "c"]);
		expect(replay.replayableAsDrawn).toBe(false);
		expect(replay.summary).toContain("does NOT replay");
	});

	test("an intact plan replays as drawn", () => {
		const probe: ReplayProbe = new Map([
			["a", "present"],
			["b", "changed"],
			["c", "present"],
			["d", "present"],
		]);
		const replay = assessReplay(GRAPH, probe);
		expect(replay.replayableAsDrawn).toBe(true);
		expect(replay.changed).toBe(1);
	});

	test("unprobed nodes are counted, never assumed present", () => {
		const replay = assessReplay(GRAPH, new Map([["a", "present"]]));
		expect(replay.unprobed).toBe(3);
	});

	test("an unprobed plan is UNVERIFIED, never 'replays as drawn' (F-1)", () => {
		const replay = assessReplay(GRAPH, new Map());
		expect(replay.replayableAsDrawn).toBe(false);
		expect(replay.summary).toContain("UNVERIFIED");
	});

	test("a fresh graph rides along as a structural diff", () => {
		const fresh: ThoughtGraph = {
			goal: "historical plan",
			nodes: GRAPH.nodes.filter((n) => n.id !== "d"),
		};
		const replay = assessReplay(GRAPH, new Map(), fresh);
		expect(replay.graphDiff?.removedNodes).toEqual(["d"]);
	});
});
