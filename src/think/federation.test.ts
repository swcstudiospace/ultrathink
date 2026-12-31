// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { federateGraphs, type RepoGraphPart } from "./federation.ts";
import type { ThoughtGraph } from "./types.ts";

function graph(nodes: ThoughtGraph["nodes"]): ThoughtGraph {
	return { goal: "part", nodes };
}

const PARTS: RepoGraphPart[] = [
	{
		repo: "api",
		graph: graph([
			{ id: "schema", title: "schema", kind: "decompose", question: "?", dependsOn: [] },
			{ id: "route", title: "route", kind: "generate", question: "?", dependsOn: ["schema"] },
		]),
	},
	{
		repo: "web",
		graph: graph([{ id: "page", title: "page", kind: "generate", question: "?", dependsOn: [] }]),
	},
];

describe("federateGraphs (feature 38)", () => {
	test("one graph, repo-attributed nodes, cross-repo edges first-class", () => {
		const fed = federateGraphs("ship the feature", PARTS, [{ from: "web:page", to: "api:route" }]);
		expect(fed.nodes.map((n) => n.ref)).toEqual(["api:schema", "api:route", "web:page"]);
		const cross = fed.edges.filter((e) => e.crossRepo);
		expect(cross).toEqual([{ from: "web:page", to: "api:route", crossRepo: true }]);
		expect(fed.unresolved).toEqual([]);
		expect(fed.cycles).toEqual([]);
	});

	test("a declared link inside one repo is an internal edge (F-4)", () => {
		const fed = federateGraphs("g", PARTS, [{ from: "api:route", to: "api:schema" }]);
		const link = fed.edges.find((e) => e.from === "api:route" && e.to === "api:schema");
		expect(link?.crossRepo).toBe(false);
	});

	test("unresolved links are named, never silently dropped", () => {
		const fed = federateGraphs("g", PARTS, [{ from: "web:page", to: "api:nope" }]);
		expect(fed.unresolved).toEqual([{ from: "web:page", to: "api:nope" }]);
	});

	test("a cycle that only exists ACROSS repos is caught", () => {
		const fed = federateGraphs("g", PARTS, [
			{ from: "web:page", to: "api:route" },
			{ from: "api:schema", to: "web:page" },
		]);
		expect(fed.cycles.length).toBe(1);
		expect(fed.cycles[0]).toContain("api:schema");
		expect(fed.cycles[0]).toContain("web:page");
	});
});
