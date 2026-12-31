// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import type { GroundOutcome, RagflowConfig } from "../ragflow/types.ts";
import { DEFAULT_RAGFLOW_CONFIG } from "../ragflow/types.ts";
import type { UpliftResult } from "../types.ts";
import { type GroundingDeps, groundQuery, groundingMarker } from "./grounding.ts";
import { runThink } from "./pipeline.ts";
import {
	GRAPH_SYSTEM_PROMPT,
	TOT_BRANCH_SYSTEM_PROMPT,
	TOT_SELECTOR_SYSTEM_PROMPT,
} from "./prompts.ts";

const config: RagflowConfig = { ...DEFAULT_RAGFLOW_CONFIG, enabled: true, ground: true };

function used(docName: string, content: string): GroundOutcome {
	return {
		status: "used",
		chunks: [{ id: "c1", content, documentName: docName, similarity: 0.9 }],
		chars: content.length,
		ms: 1,
		datasets: 1,
	};
}

function fakeDeps(lookup: GroundingDeps["lookup"]): GroundingDeps & { queries: string[] } {
	const queries: string[] = [];
	return {
		config,
		env: {},
		queries,
		lookup: async (query, signal) => {
			queries.push(query);
			return lookup!(query, signal);
		},
	};
}

const uplift: UpliftResult = {
	xml: "<BUILD_PROMPT><ORIGINAL>add list</ORIGINAL><SCOPE>ui</SCOPE></BUILD_PROMPT>",
	original: "add list",
	root: "BUILD_PROMPT",
	source: "llm",
};

function graphJson(): string {
	return JSON.stringify({
		goal: "Ship the list page",
		nodes: [
			{ id: "n1", title: "T1", kind: "understand", question: "Q1", depends_on: [] },
			{ id: "n2", title: "T2", kind: "synthesize", question: "Q2", depends_on: ["n1"] },
		],
	});
}

function fillXml(conclusion: string): string {
	return `<node><rationale>1. read\n2. plan\n3. build\n4. test\n5. ship</rationale><conclusion>${conclusion}</conclusion></node>`;
}

function fakeComplete(capture: { graph: string[]; branch: string[] }) {
	return async (system: string, user: string): Promise<string> => {
		if (system === GRAPH_SYSTEM_PROMPT) {
			capture.graph.push(user);
			return graphJson();
		}
		if (system === TOT_BRANCH_SYSTEM_PROMPT) {
			capture.branch.push(user);
			return fillXml("branch conclusion");
		}
		if (system === TOT_SELECTOR_SYSTEM_PROMPT)
			return "<selection><selected>1</selected><reason>direct wins</reason></selection>";
		return fillXml("node conclusion");
	};
}

describe("groundingMarker", () => {
	test("used → ok with deduplicated source names; error → degraded; none/off → absent", () => {
		const multi: GroundOutcome = {
			status: "used",
			chunks: [
				{ id: "a", content: "x", documentName: "spec.md" },
				{ id: "b", content: "y", documentName: "spec.md" },
				{ id: "c", content: "z", documentName: "guide.md" },
			],
			chars: 3,
			ms: 1,
			datasets: 1,
		};
		expect(groundingMarker(multi)).toEqual({ status: "ok", sources: ["spec.md", "guide.md"] });
		expect(groundingMarker({ status: "error", chunks: [], chars: 0, ms: 1, datasets: 0 })).toEqual({
			status: "degraded",
			sources: [],
		});
		expect(
			groundingMarker({ status: "none", chunks: [], chars: 0, ms: 1, datasets: 1 }).status,
		).toBe("absent");
		expect(
			groundingMarker({ status: "off", chunks: [], chars: 0, ms: 0, datasets: 0 }).status,
		).toBe("absent");
	});

	test("caller cancellation propagates instead of reading as degraded (F-1)", async () => {
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		await expect(
			groundQuery(
				{ config, env: {}, signal: controller.signal, lookup: async () => used("d.md", "x") },
				"q",
			),
		).rejects.toThrow("cancelled");
	});

	test("absent and degraded hits never alias a shared marker (F-2)", async () => {
		const none: GroundOutcome = { status: "none", chunks: [], chars: 0, ms: 1, datasets: 1 };
		const a = await groundQuery({ config, env: {}, lookup: async () => none }, "q");
		const b = await groundQuery({ config, env: {}, lookup: async () => none }, "q");
		expect(a.marker).toEqual(b.marker);
		expect(a.marker).not.toBe(b.marker);
		expect(a.marker.sources).not.toBe(b.marker.sources);
	});

	test("a throwing lookup is a degraded hit, never a throw", async () => {
		const hit = await groundQuery(
			{
				config,
				env: {},
				lookup: async () => {
					throw new Error("down");
				},
			},
			"anything",
		);
		expect(hit).toEqual({ marker: { status: "degraded", sources: [] }, section: "" });
	});
});

describe("runThink with the grounding layer", () => {
	test("uplift hits fold into the graph payload; node hits fold into branch payloads; citations recorded", async () => {
		const deps = fakeDeps(async (query) =>
			query === "Q2"
				? used("node-two.md", "node two evidence")
				: used("request.md", "request evidence"),
		);
		const capture = { graph: [] as string[], branch: [] as string[] };
		const result = await runThink({
			uplift,
			complete: fakeComplete(capture),
			grounding: deps,
			minNodes: 2,
			maxNodes: 4,
			sleep: async () => undefined,
			random: () => 0.5,
		});
		// Uplift grounding: the graph payload carries the rendered, framed docs section.
		expect(capture.graph[0]).toContain("## Documents (RAGFlow)");
		expect(capture.graph[0]).toContain("request.md");
		expect(capture.graph[0]).toContain("request evidence");
		expect(result.grounding).toEqual({ status: "ok", sources: ["request.md"] });
		// Node grounding: one lookup for the request plus one per node, in order.
		expect(deps.queries).toEqual(["add list", "Q1", "Q2"]);
		const n1Payloads = capture.branch.filter((p) => p.includes('id="n1"'));
		const n2Payloads = capture.branch.filter((p) => p.includes('id="n2"'));
		expect(n1Payloads.length).toBeGreaterThan(0);
		expect(n1Payloads[0]).toContain("request.md");
		expect(n2Payloads.length).toBeGreaterThan(0);
		expect(n2Payloads[0]).toContain("node-two.md");
		expect(n2Payloads[0]).toContain("node two evidence");
		// Citations on the node records.
		expect(result.graph.nodes.find((n) => n.id === "n1")?.grounding).toEqual({
			status: "ok",
			sources: ["request.md"],
		});
		expect(result.graph.nodes.find((n) => n.id === "n2")?.grounding).toEqual({
			status: "ok",
			sources: ["node-two.md"],
		});
	});

	test("a node whose lookup returns nothing gets no injection and an absent marker", async () => {
		const deps = fakeDeps(async (query) =>
			query === "Q1"
				? { status: "none", chunks: [], chars: 0, ms: 1, datasets: 1 }
				: used("doc.md", "some evidence"),
		);
		const capture = { graph: [] as string[], branch: [] as string[] };
		const result = await runThink({
			uplift,
			complete: fakeComplete(capture),
			grounding: deps,
			minNodes: 2,
			maxNodes: 4,
			sleep: async () => undefined,
			random: () => 0.5,
		});
		const n1Payloads = capture.branch.filter((p) => p.includes('id="n1"'));
		expect(n1Payloads.length).toBeGreaterThan(0);
		expect(n1Payloads[0]).not.toContain("## Documents (RAGFlow)");
		expect(result.graph.nodes.find((n) => n.id === "n1")?.grounding).toEqual({
			status: "absent",
			sources: [],
		});
		expect(result.graph.nodes.find((n) => n.id === "n2")?.grounding?.status).toBe("ok");
	});

	test("degraded grounding injects nothing, records degraded slots, and the plan still completes", async () => {
		const deps = fakeDeps(async () => ({
			status: "error",
			chunks: [],
			chars: 0,
			ms: 1,
			datasets: 0,
			reason: "ragflow down",
		}));
		const capture = { graph: [] as string[], branch: [] as string[] };
		const result = await runThink({
			uplift,
			complete: fakeComplete(capture),
			grounding: deps,
			minNodes: 2,
			maxNodes: 4,
			sleep: async () => undefined,
			random: () => 0.5,
		});
		expect(result.graph.nodes.length).toBe(2);
		expect(result.grounding).toEqual({ status: "degraded", sources: [] });
		expect(capture.graph[0]).not.toContain("## Documents (RAGFlow)");
		for (const payload of capture.branch) expect(payload).not.toContain("## Documents (RAGFlow)");
		for (const node of result.graph.nodes)
			expect(node.grounding).toEqual({ status: "degraded", sources: [] });
		// Conclusions are produced exactly as without grounding.
		for (const node of result.graph.nodes) expect(node.conclusion).toBeTruthy();
	});

	test("absent grounding (off) injects nothing and records an absent slot", async () => {
		const deps = fakeDeps(async () => ({
			status: "off",
			chunks: [],
			chars: 0,
			ms: 0,
			datasets: 0,
			reason: "grounding is off (set ragflow.ground)",
		}));
		const capture = { graph: [] as string[], branch: [] as string[] };
		const result = await runThink({
			uplift,
			complete: fakeComplete(capture),
			grounding: deps,
			minNodes: 2,
			maxNodes: 4,
			sleep: async () => undefined,
			random: () => 0.5,
		});
		expect(result.grounding).toEqual({ status: "absent", sources: [] });
		expect(capture.graph[0]).not.toContain("## Documents (RAGFlow)");
		for (const node of result.graph.nodes)
			expect(node.grounding).toEqual({ status: "absent", sources: [] });
	});

	test("no grounding deps: no slot, no node markers, conclusions unaffected", async () => {
		const capture = { graph: [] as string[], branch: [] as string[] };
		const result = await runThink({
			uplift,
			complete: fakeComplete(capture),
			minNodes: 2,
			maxNodes: 4,
			sleep: async () => undefined,
			random: () => 0.5,
		});
		expect(result.grounding).toBeUndefined();
		for (const node of result.graph.nodes) {
			expect(node.grounding).toBeUndefined();
			expect(node.conclusion).toBeTruthy();
		}
		expect(capture.graph[0]).not.toContain("## Documents (RAGFlow)");
	});
});
