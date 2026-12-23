// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { FakePlane, fakeClient } from "../mcp/plane/test-fake.ts";
import type { TrackPlan } from "./types.ts";
import {
	deriveProjectIdentifier,
	ensureProject,
	graphCardExternalId,
	labelExternalId,
	mapPlaneStateName,
	materialiseMilestone,
	materialiseTrackPlan,
	nodeExternalId,
	phaseExternalId,
	projectExternalId,
	reconcilePlane,
	stateExternalId,
	stepExternalId,
} from "./plane.ts";

function graphPlan(overrides: Partial<TrackPlan> = {}): TrackPlan {
	return {
		graphId: "g-abc",
		task: {
			graphId: "g-abc",
			item: "Register: graph g-abc",
			description: "The graph's tracking card.",
			upliftedPrompt: "do the thing",
			agent: "muse",
			status: "",
			linearState: "",
		},
		issues: [],
		subIssues: [],
		linearIssues: [
			{ nodeId: "n1", title: "Node one", description: "first" },
			{ nodeId: "n2", title: "Node two", description: "second" },
		],
		linearSubIssues: [{ nodeId: "n1", step: 1, title: "Step one", description: "because" }],
		dependencies: { n2: ["n1"] },
		hitl: { blocking: [], nonBlocking: [] },
		...overrides,
	};
}

describe("content-addressed external ids (§3.6)", () => {
	test("the golden derivations", () => {
		expect(projectExternalId("claude-ultrathink", "v1.42")).toBe("ut:ms:claude-ultrathink:v1.42");
		expect(graphCardExternalId("g-abc")).toBe("ut:graph:g-abc");
		expect(nodeExternalId("g-abc", "n1")).toBe("ut:graph:g-abc:node:n1");
		expect(stepExternalId("g-abc", "n1", 2)).toBe("ut:graph:g-abc:node:n1:step:2");
		expect(phaseExternalId("claude-ultrathink", "v1.42", "188")).toBe(
			"ut:ms:claude-ultrathink:v1.42:phase:188",
		);
		expect(stateExternalId("unstarted", "Todo")).toBe("ut:state:unstarted:todo");
		expect(labelExternalId("graph:g-abc")).toBe("ut:label:graph-g-abc");
	});

	test("project identifiers derive codebase initials plus milestone digits, capped at 10", () => {
		expect(deriveProjectIdentifier("claude-ultrathink", "v1.42")).toBe("UL142");
		expect(deriveProjectIdentifier("claude-ultrathink", "v1.15")).toBe("UL115");
		expect(deriveProjectIdentifier("claude-ultrathink", "v1.30")).toBe("UL130");
		expect(deriveProjectIdentifier("claude-ultrathink", "v1.42").length).toBeLessThanOrEqual(10);
	});
});

describe("the §3.4 state table", () => {
	test("source spellings map, Held included, and unknown statuses never default", () => {
		expect(mapPlaneStateName("In Progress")).toBe("In Progress");
		expect(mapPlaneStateName("in-progress")).toBe("In Progress");
		expect(mapPlaneStateName("IN_REVIEW")).toBe("In Progress");
		expect(mapPlaneStateName("Blocked")).toBe("Held");
		expect(mapPlaneStateName("held")).toBe("Held");
		expect(mapPlaneStateName("Done")).toBe("Done");
		expect(mapPlaneStateName("cancelled")).toBe("Cancelled");
		expect(mapPlaneStateName("frobnicate")).toBeUndefined();
		expect(mapPlaneStateName("")).toBeUndefined();
	});
});

describe("ensureProject (§3.3)", () => {
	test("creates through bulk-create and verifies by read-back", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const outcome = await ensureProject(client, {
			externalId: "ut:ms:claude-ultrathink:v1.42",
			name: "claude-ultrathink v1.42",
			identifier: "UT142",
		});
		expect(outcome.created).toBe(true);
		expect(outcome.ref?.identifier).toBe("UT142");
		expect(fake.postCalls("/projects/bulk/").length).toBe(1);
		const again = await ensureProject(client, {
			externalId: "ut:ms:claude-ultrathink:v1.42",
			name: "claude-ultrathink v1.42",
			identifier: "UT142",
		});
		expect(again.reused).toBe(true);
		expect(fake.postCalls("/projects/bulk/").length).toBe(1);
	});

	test("a foreign holder of the identifier earns a numeric suffix, not a collision", async () => {
		const fake = new FakePlane();
		fake.seedProject({ name: "Someone else's project", identifier: "UT142" });
		const { client } = fakeClient(fake);
		const outcome = await ensureProject(client, {
			externalId: "ut:ms:claude-ultrathink:v1.42",
			name: "claude-ultrathink v1.42",
			identifier: "UT142",
		});
		expect(outcome.created).toBe(true);
		expect(outcome.ref?.identifier).toBe("UT1421");
	});
});

describe("materialiseTrackPlan (Flow A)", () => {
	test("the happy path: card, nodes, steps, one dependency — in that write order", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const outcome = await materialiseTrackPlan(client, graphPlan(), { kind: "register" });
		expect(outcome.status).toBe("complete");
		expect(outcome.plane.errors).toEqual([]);
		expect(outcome.plane.task?.identifier).toBe("UTGRAPH-1");
		expect(Object.keys(outcome.plane.nodes).sort()).toEqual(["n1", "n2"]);
		expect(outcome.plane.steps["n1.1"]).toBeDefined();
		expect(outcome.plane.pendingLinks).toEqual([]);
		const upserts = fake.postCalls("/work-items/upsert/");
		expect(upserts.length).toBe(4);
		const cardIndex = fake.calls.findIndex(
			(call) => call.method === "POST" && call.url.includes("/projects/bulk/"),
		);
		const firstUpsert = fake.calls.findIndex(
			(call) => call.method === "POST" && call.url.includes("/work-items/upsert/"),
		);
		expect(cardIndex).toBeGreaterThanOrEqual(0);
		expect(firstUpsert).toBeGreaterThan(cardIndex);
		const dependencyPosts = fake.postCalls("/dependencies/");
		expect(dependencyPosts.length).toBe(1);
		const n1Ref = outcome.plane.nodes.n1;
		if (!n1Ref) throw new Error("expected a verified ref for node n1");
		expect((dependencyPosts[0]?.body as { blocked_by_id: string }).blocked_by_id).toBe(n1Ref.id);
	});

	test("a dependency on a node with no issue defers with zero dependency POSTs for it", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const outcome = await materialiseTrackPlan(
			client,
			graphPlan({ dependencies: { n2: ["ghost"] } }),
			{ kind: "register" },
		);
		expect(outcome.plane.pendingLinks?.length).toBe(1);
		expect(outcome.plane.pendingLinks?.[0]?.dependsOnNodeId).toBe("ghost");
		expect(fake.postCalls("/dependencies/").length).toBe(0);
	});

	test("honest refs: an upsert whose read-back misses records no ref and a partial status", async () => {
		const fake = new FakePlane();
		fake.hideItemsFromReads = true;
		const { client } = fakeClient(fake);
		const outcome = await materialiseTrackPlan(client, graphPlan(), { kind: "register" });
		expect(outcome.plane.task).toBeUndefined();
		expect(Object.keys(outcome.plane.nodes)).toEqual([]);
		expect(outcome.status).toBe("failed");
		expect(outcome.plane.errors.join(" ")).toContain("did not read back");
	});

	test("a step whose parent node failed verification is skipped, never POSTed", async () => {
		const fake = new FakePlane();
		fake.hideItemsFromReads = true;
		const { client } = fakeClient(fake);
		await materialiseTrackPlan(client, graphPlan(), { kind: "register" });
		const stepPosts = fake
			.postCalls("/work-items/upsert/")
			.filter((call) => JSON.stringify(call.body).includes("ut:graph:g-abc:node:n1:step:1"));
		expect(stepPosts.length).toBe(0);
	});
});

describe("materialiseMilestone (Flow B)", () => {
	test("a HITL-waiting blocked phase lands Held with held+hitl labels; an unmapped status errors", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const outcome = await materialiseMilestone(client, {
			codebase: "claude-ultrathink",
			id: "v1.42",
			phases: [
				{
					id: "188",
					name: "Phase 188",
					status: "Blocked",
					hitlWaiting: true,
					tasks: [{ id: "t1", title: "Task one" }],
				},
				{ id: "189", name: "Phase 189", status: "frobnicate", tasks: [] },
			],
		});
		expect(outcome.plane.nodes["188"]).toBeDefined();
		expect(outcome.plane.steps["188.t1"]).toBeDefined();
		expect(outcome.plane.errors.join(" ")).toContain("unmapped status");
		const project = fake.projects[0];
		const phase = fake.items.find(
			(item) => item.external_id === "ut:ms:claude-ultrathink:v1.42:phase:188",
		);
		const states = fake.states.get(project?.id ?? "") ?? [];
		const phaseState = states.find((state) => state.id === phase?.state_id);
		expect(phaseState?.name).toBe("Held");
		expect(phaseState?.group).toBe("started");
		const labelNames = (phase?.label_ids ?? []).map(
			(id) => (fake.labels.get(project?.id ?? "") ?? []).find((label) => label.id === id)?.name,
		);
		expect(labelNames).toContain("held");
		expect(labelNames).toContain("hitl");
	});
});

describe("reconcilePlane (§3.7)", () => {
	test("missing and orphan rows surface as drift with unapproved proposed repairs", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		await materialiseTrackPlan(client, graphPlan(), { kind: "register" });
		const project = fake.projects[0] as { id: string };
		await client.upsertWorkItem(project.id, {
			name: "Orphan",
			external_id: "ut:graph:ghost",
			external_source: "ultrathink",
		});
		const outcome = await reconcilePlane(client, project.id, [
			{ externalId: "ut:graph:g-abc", kind: "card" },
			{ externalId: "ut:graph:g-abc:node:n1", kind: "issue" },
			{ externalId: "ut:graph:g-abc:node:missing", kind: "issue" },
		]);
		const classes = outcome.drift.map((entry) => entry.class);
		expect(classes).toContain("plane-orphan");
		expect(classes).toContain("plane-missing");
		expect(outcome.proposedRepairs.every((repair) => repair.approved === false)).toBe(true);
		const writesBefore = fake.calls.filter((call) => call.method !== "GET").length;
		await reconcilePlane(client, project.id, []);
		const writesAfter = fake.calls.filter((call) => call.method !== "GET").length;
		expect(writesAfter).toBe(writesBefore);
	});
});
