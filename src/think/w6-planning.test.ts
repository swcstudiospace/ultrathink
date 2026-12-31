// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { groupCards, type HitlCard, rulingToPrecedent } from "../decisions/card-service.ts";
import { compilePlanToSwarm } from "../swarm/plan-compile.ts";
import { mergeBlackboards } from "./blackboard.ts";
import { sequencePreflight } from "./preflight-sequencing.ts";
import type { ThoughtGraph } from "./types.ts";
import { renderStream, streamGraph } from "./uplift-stream.ts";
import { emitWorkOrders } from "./work-orders.ts";

const GRAPH: ThoughtGraph = {
	goal: "ship the widget",
	nodes: [
		{
			id: "a",
			title: "understand",
			kind: "understand",
			question: "what exists?",
			dependsOn: [],
			conclusion: "the widget exists",
		},
		{
			id: "b",
			title: "build",
			kind: "generate",
			question: "build it?",
			dependsOn: ["a"],
			conclusion: "built",
		},
		{ id: "c", title: "judge", kind: "critique", question: "is it good?", dependsOn: ["b"] },
	],
};

describe("compilePlanToSwarm (feature 30)", () => {
	test("one task per node, proof requirements by kind, waves by depth", () => {
		const compiled = compilePlanToSwarm(GRAPH);
		expect(compiled.tasks).toHaveLength(3);
		expect(compiled.waves).toBe(3);
		expect(compiled.tasks[1]!.proofRequirements).toContain(
			"the artefact produced, at a named path or reference",
		);
		expect(compiled.tasks[2]!.wave).toBe(2);
	});
});

describe("emitWorkOrders (feature 31)", () => {
	test("per-wave orders with entry criteria and acceptance questions", () => {
		const orders = emitWorkOrders(GRAPH);
		expect(orders.map((o) => o.wave)).toEqual([1, 2, 3]);
		expect(orders[1]!.entryCriteria).toEqual(["a"]);
		expect(orders[0]!.acceptance).toEqual(["what exists?"]);
	});
});

describe("sequencePreflight (feature 32)", () => {
	test("a gate node lands ahead of the repo's first node, worded by binding state", () => {
		const planned = sequencePreflight(
			GRAPH,
			new Map([["b", "swc/widget"]]),
			new Map([["swc/widget", "fail"]]),
		);
		const gate = planned.nodes.find((n) => n.id === "preflight:swc/widget");
		expect(gate?.question).toContain("BLOCKED AT THE GATE");
		const build = planned.nodes.find((n) => n.id === "b");
		expect(build?.dependsOn).toContain("preflight:swc/widget");
		// The input graph is not mutated.
		expect(GRAPH.nodes.find((n) => n.id === "b")?.dependsOn).toEqual(["a"]);
	});
	test("EVERY repo entry node is gated, not just the first in graph order (F-2)", () => {
		const twoRoots: ThoughtGraph = {
			goal: "two roots",
			nodes: [
				{ id: "r1", title: "r1", kind: "generate", question: "?", dependsOn: [] },
				{ id: "r2", title: "r2", kind: "generate", question: "?", dependsOn: [] },
			],
		};
		const planned = sequencePreflight(
			twoRoots,
			new Map([
				["r1", "swc/x"],
				["r2", "swc/x"],
			]),
			new Map([["swc/x", "pass"]]),
		);
		expect(planned.nodes.find((n) => n.id === "r1")?.dependsOn).toContain("preflight:swc/x");
		expect(planned.nodes.find((n) => n.id === "r2")?.dependsOn).toContain("preflight:swc/x");
	});

	test("a cyclic plan throws a named cycle instead of fabricating waves (F-3)", () => {
		const cyclic: ThoughtGraph = {
			goal: "loop",
			nodes: [
				{ id: "x", title: "x", kind: "generate", question: "?", dependsOn: ["y"] },
				{ id: "y", title: "y", kind: "generate", question: "?", dependsOn: ["x"] },
			],
		};
		expect(() => compilePlanToSwarm(cyclic)).toThrow("dependency cycle");
		expect(() => emitWorkOrders(cyclic)).toThrow("dependency cycle");
	});

	test("no repo nodes: the plan is returned unchanged", () => {
		expect(sequencePreflight(GRAPH, new Map(), new Map())).toBe(GRAPH);
	});
});

describe("mergeBlackboards (feature 33)", () => {
	test("agreement merges; disagreement is a named conflict with both entries kept", () => {
		const merged = mergeBlackboards(
			{
				programme: "p",
				entries: [
					{ nodeId: "a", agent: "one", conclusion: "yes", at: "t1" },
					{ nodeId: "b", agent: "one", conclusion: "x", at: "t1" },
				],
			},
			{
				programme: "p",
				entries: [
					{ nodeId: "a", agent: "two", conclusion: "yes", at: "t2" },
					{ nodeId: "b", agent: "two", conclusion: "y", at: "t2" },
				],
			},
		);
		expect(merged.entries.map((e) => e.nodeId)).toEqual(["a"]);
		expect(merged.conflicts).toHaveLength(1);
		expect(merged.conflicts[0]!.entries).toHaveLength(2);
		expect(merged.clean).toBe(false);
	});
});

describe("card service (feature 34)", () => {
	const CARD: HitlCard = {
		id: "c1",
		source: "realm-gate",
		question: "Deploy the rivet engine?",
		defaultAnswer: "Hold.",
		scope: "cosmo-host",
		raisedAt: "2026-12-31",
	};
	test("a ruling writes back as a precedent in feature 10's shape", () => {
		const ruling = rulingToPrecedent(CARD, {
			cardId: "c1",
			ruling: "Deploy it.",
			ruledBy: "owner",
			ruledAt: "2026-12-31",
		});
		expect(ruling.questionKey.startsWith("card:realm-gate:")).toBe(true);
		expect(ruling.questionKey).toHaveLength("card:realm-gate:".length + 12);
		expect(ruling.scope).toBe("cosmo-host");
		expect(ruling.ruling).toBe("Deploy it.");
	});
	test("blackboards from different programmes refuse to merge (F-4)", () => {
		expect(() =>
			mergeBlackboards({ programme: "a", entries: [] }, { programme: "b", entries: [] }),
		).toThrow("programme mismatch");
	});

	test("the queue groups by source for the one rendering surface", () => {
		const { groups, rejected } = groupCards([CARD, { ...CARD, id: "c2", source: "core-block" }]);
		expect(groups["realm-gate"]).toHaveLength(1);
		expect(groups["core-block"]).toHaveLength(1);
		expect(rejected).toEqual([]);
	});

	test("an unfamiliar card is REJECTED in the open, never silently dropped (F-13)", () => {
		const alien = { ...CARD, id: "c9", source: "carrier-pigeon" } as unknown as HitlCard;
		const { rejected } = groupCards([alien]);
		expect(rejected).toEqual([alien]);
	});

	test("a cyclic graph makes the STREAM throw too (F-9)", () => {
		const cyclic: ThoughtGraph = {
			goal: "loop",
			nodes: [
				{ id: "x", title: "x", kind: "generate", question: "?", dependsOn: ["y"] },
				{ id: "y", title: "y", kind: "generate", question: "?", dependsOn: ["x"] },
			],
		};
		expect(() => streamGraph(cyclic)).toThrow("dependency cycle");
	});

	test("a gate id that collides with a plan node is suffixed unique (F-12)", () => {
		const hostile: ThoughtGraph = {
			goal: "hostile",
			nodes: [
				{ id: "preflight:swc/x", title: "planted", kind: "generate", question: "?", dependsOn: [] },
				{ id: "real", title: "real", kind: "generate", question: "?", dependsOn: [] },
			],
		};
		const planned = sequencePreflight(
			hostile,
			new Map([["real", "swc/x"]]),
			new Map([["swc/x", "pass"]]),
		);
		const gate = planned.nodes.find((n) => n.title.startsWith("Realm binding gate"));
		expect(gate?.id).toBe("preflight:swc/x#2");
	});
});

describe("streamGraph (feature 37)", () => {
	test("events arrive in dependency order and render as a watchable transcript", () => {
		const events = streamGraph(GRAPH);
		const proposed = events.filter((e) => e.type === "node-proposed").map((e) => e.nodeId);
		expect(proposed).toEqual(["a", "b", "c"]);
		expect(events[events.length - 1]!.type).toBe("graph-complete");
		const lines = renderStream(events);
		expect(lines[0]).toContain("proposed");
	});

	test("an unfilled node streams as unfilled, and a dangling dependency cannot crash the stream (F-5/F-6)", () => {
		const gappy: ThoughtGraph = {
			goal: "gaps",
			nodes: [
				{ id: "a", title: "a", kind: "generate", question: "?", dependsOn: ["ghost"] },
				{ id: "b", title: "b", kind: "critique", question: "?", dependsOn: ["a"] },
			],
		};
		const events = streamGraph(gappy);
		expect(events.some((e) => e.type === "node-unfilled" && e.nodeId === "b")).toBe(true);
		expect(events[events.length - 1]?.detail).toContain("unfilled");
	});
});
