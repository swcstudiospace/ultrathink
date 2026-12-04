// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { diffGraphs, type DiffGraph, type DiffNode } from "./reuplift-diff.ts";

function node(id: string, dependsOn: string[], question = `q ${id}`): DiffNode {
	return { id, title: `T ${id}`, kind: "generate", question, dependsOn };
}

function graph(nodes: DiffNode[]): DiffGraph {
	return { goal: "g", nodes };
}

describe("diffGraphs", () => {
	test("reports added and removed nodes", () => {
		const out = diffGraphs(
			graph([node("a", []), node("b", ["a"]), node("gone", [])]),
			graph([node("a", []), node("b", ["a"]), node("fresh", [])]),
		);
		expect(out.addedNodes).toEqual(["fresh"]);
		expect(out.removedNodes).toEqual(["gone"]);
		expect(out.changedEdges).toEqual([]);
		expect(out.unchangedSubgraphs).toEqual(["a", "b"]);
	});

	test("reports changed edges on surviving nodes", () => {
		const out = diffGraphs(
			graph([node("a", []), node("b", ["a"])]),
			graph([node("a", []), node("b", []), node("c", ["a"])]),
		);
		expect(out.addedNodes).toEqual(["c"]);
		expect(out.changedEdges).toEqual([{ nodeId: "b", added: [], removed: ["a"] }]);
		expect(out.unchangedSubgraphs).toEqual(["a"]);
	});

	test("an unchanged subtree is reported untouched, a changed dependency taints its dependents", () => {
		// "kept" subtree identical; "touch" changes its question so it and its
		// dependent "top" drop out of unchangedSubgraphs.
		const out = diffGraphs(
			graph([node("kept", []), node("touch", []), node("top", ["touch", "kept"])]),
			graph([
				node("kept", []),
				node("touch", [], "q touch edited"),
				node("top", ["touch", "kept"]),
			]),
		);
		expect(out.unchangedSubgraphs).toEqual(["kept"]);
	});

	test("identical graphs report everything unchanged and nothing changed", () => {
		const g = graph([node("a", []), node("b", ["a"])]);
		const out = diffGraphs(g, graph([node("a", []), node("b", ["a"])]));
		expect(out).toEqual({
			addedNodes: [],
			removedNodes: [],
			changedEdges: [],
			unchangedSubgraphs: ["a", "b"],
		});
	});

	test("does not mutate either graph", () => {
		const before = graph([node("a", []), node("b", ["a"])]);
		const after = graph([node("a", []), node("b", [])]);
		const beforeBefore = JSON.stringify(before);
		const afterBefore = JSON.stringify(after);
		diffGraphs(before, after);
		expect(JSON.stringify(before)).toBe(beforeBefore);
		expect(JSON.stringify(after)).toBe(afterBefore);
	});
});
