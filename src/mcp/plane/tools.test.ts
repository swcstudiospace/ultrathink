// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { FakePlane, fakeClient } from "./test-fake.ts";
import { createPlaneTools, type PlaneToolHandler } from "./tools.ts";
import { handlePlaneMcpMessage } from "./server.ts";

const ROSTER = [
	"plane_get_workspace",
	"plane_list_projects",
	"plane_ensure_project",
	"plane_ensure_states",
	"plane_ensure_label",
	"plane_upsert_work_item",
	"plane_get_work_item",
	"plane_list_work_items",
	"plane_set_work_item_state",
	"plane_add_dependency",
	"plane_list_dependencies",
	"plane_remove_dependency",
	"plane_reconcile",
	"plane_track_materialise",
	"plane_ensure_webhook",
];

function tools(fake: FakePlane): Map<string, PlaneToolHandler> {
	const { client } = fakeClient(fake);
	return createPlaneTools(client).handlers;
}

async function call(
	handlers: Map<string, PlaneToolHandler>,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const handler = handlers.get(name);
	if (!handler) throw new Error(`no handler for ${name}`);
	return (await handler(args)) as Record<string, unknown>;
}

async function seedProjectWithItem(fake: FakePlane): Promise<void> {
	const handlers = tools(fake);
	await call(handlers, "plane_ensure_project", {
		codebase: "claude-ultrathink",
		milestone: "v1.42",
		name: "claude-ultrathink v1.42",
		identifier: "UT142",
	});
	await call(handlers, "plane_upsert_work_item", {
		projectExternalId: "ut:ms:claude-ultrathink:v1.42",
		externalId: "ut:graph:g-abc:node:n1",
		name: "Node one",
	});
	await call(handlers, "plane_upsert_work_item", {
		projectExternalId: "ut:ms:claude-ultrathink:v1.42",
		externalId: "ut:graph:g-abc:node:n2",
		name: "Node two",
	});
}

describe("the §5.3 roster", () => {
	test("the tool names are exactly the roster, in order", () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const { defs } = createPlaneTools(client);
		expect(defs.map((def) => def.name)).toEqual(ROSTER);
	});
});

describe("plane_add_dependency deferral (§3.5)", () => {
	test("a missing endpoint returns pending and attempts no dependency POST", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await seedProjectWithItem(fake);
		const outcome = await call(handlers, "plane_add_dependency", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n2",
			blockedByExternalId: "ut:graph:g-abc:node:ghost",
		});
		expect(outcome.status).toBe("pending");
		expect(fake.postCalls("/dependencies/").length).toBe(0);
	});

	test("a real pair links once, then reports already-linked", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await seedProjectWithItem(fake);
		const first = await call(handlers, "plane_add_dependency", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n2",
			blockedByExternalId: "ut:graph:g-abc:node:n1",
		});
		expect(first.status).toBe("linked");
		const second = await call(handlers, "plane_add_dependency", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n2",
			blockedByExternalId: "ut:graph:g-abc:node:n1",
		});
		expect(second.status).toBe("already-linked");
		expect(fake.postCalls("/dependencies/").length).toBe(1);
		const listed = await call(handlers, "plane_list_dependencies", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n2",
		});
		expect(listed.blocked_by).toEqual(["ut:graph:g-abc:node:n1"]);
	});
});

describe("plane_upsert_work_item parent discipline", () => {
	test("a sub-issue naming a missing parent is refused before any upsert POST", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await call(handlers, "plane_ensure_project", {
			codebase: "claude-ultrathink",
			milestone: "v1.42",
			name: "claude-ultrathink v1.42",
			identifier: "UT142",
		});
		const outcome = await call(handlers, "plane_upsert_work_item", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n1:step:1",
			name: "Step one",
			parentExternalId: "ut:graph:g-abc:node:missing",
		});
		expect(outcome.verified).toBe(false);
		expect(String(outcome.error)).toContain("sub-issue not attempted");
		const stepPosts = fake
			.postCalls("/work-items/upsert/")
			.filter((entry) => JSON.stringify(entry.body).includes("step:1"));
		expect(stepPosts.length).toBe(0);
	});
});

describe("plane_set_work_item_state", () => {
	test("moving to Held verifies the started group and adds the held label", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await seedProjectWithItem(fake);
		const outcome = await call(handlers, "plane_set_work_item_state", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n1",
			stateName: "Held",
		});
		expect(outcome.verified).toBe(true);
		const read = await call(handlers, "plane_get_work_item", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n1",
		});
		const item = read.item as { stateGroup: string; labelNames: string[] };
		expect(item.stateGroup).toBe("started");
		expect(item.labelNames).toContain("held");
		const back = await call(handlers, "plane_set_work_item_state", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n1",
			stateName: "In Progress",
		});
		expect(back.verified).toBe(true);
		const reread = await call(handlers, "plane_get_work_item", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			externalId: "ut:graph:g-abc:node:n1",
		});
		expect((reread.item as { labelNames: string[] }).labelNames).not.toContain("held");
	});
});

describe("plane_ensure_webhook", () => {
	test("verifies by listing and never returns the secret", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		const outcome = await call(handlers, "plane_ensure_webhook", {
			url: "https://example.invalid/plane/webhooks",
			scopes: ["workitem.updated"],
		});
		expect(outcome.verified).toBe(true);
		expect(JSON.stringify(outcome)).not.toContain("whsec");
	});
});

describe("the stdio server (§5.1)", () => {
	test("initialize, tools/list and tools/call round-trip; notifications go unanswered", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const { defs, handlers } = createPlaneTools(client);
		const init = (await handlePlaneMcpMessage(
			{
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-03-26" },
			},
			handlers,
			defs,
		)) as { result: { serverInfo: { name: string }; protocolVersion: string } };
		expect(init.result.serverInfo.name).toBe("ultrathink-plane");
		expect(init.result.protocolVersion).toBe("2025-03-26");
		const list = (await handlePlaneMcpMessage(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			handlers,
			defs,
		)) as { result: { tools: { name: string }[] } };
		expect(list.result.tools.map((tool) => tool.name)).toEqual(ROSTER);
		const called = (await handlePlaneMcpMessage(
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "plane_get_workspace", arguments: {} },
			},
			handlers,
			defs,
		)) as { result: { structuredContent: { slug: string } } };
		expect(called.result.structuredContent.slug).toBe("acme");
		const notification = await handlePlaneMcpMessage(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			handlers,
			defs,
		);
		expect(notification).toBeUndefined();
		const unknown = (await handlePlaneMcpMessage(
			{ jsonrpc: "2.0", id: 4, method: "resources/list" },
			handlers,
			defs,
		)) as { error: { code: number } };
		expect(unknown.error.code).toBe(-32601);
	});
});

describe("plane_reconcile with a webhook mirror (§6.2)", () => {
	test("a mirrored delete surfaces as plane-missing drift the snapshot cannot see; repairs stay unapproved", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await seedProjectWithItem(fake);
		const outcome = await call(handlers, "plane_reconcile", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			expected: [
				{ kind: "issue", graphId: "g-abc", nodeId: "n1" },
				{ kind: "issue", graphId: "g-abc", nodeId: "n2" },
			],
			mirror: [
				{
					eventId: "evt-del",
					event: "workitem.deleted",
					entityType: "workitem",
					entityId: "item-n1",
					entityExternalId: "ut:graph:g-abc:node:n1",
					echo: false,
					receivedAt: 1,
				},
				{
					eventId: "evt-echo",
					event: "workitem.deleted",
					entityType: "workitem",
					entityId: "item-n2",
					entityExternalId: "ut:graph:g-abc:node:n2",
					echo: true,
					receivedAt: 2,
				},
				{ not: "a mirror entry" },
			],
		});
		const drift = outcome.drift as { class: string; externalId: string }[];
		// The item still exists live, so only the mirror can report it missing.
		expect(
			drift.some(
				(entry) => entry.class === "plane-missing" && entry.externalId === "ut:graph:g-abc:node:n1",
			),
		).toBe(true);
		// The echo entry for n2 contributes nothing.
		expect(drift.some((entry) => entry.externalId === "ut:graph:g-abc:node:n2")).toBe(false);
		const repairs = outcome.proposedRepairs as { approved: boolean }[];
		expect(repairs.length).toBe(drift.length);
		expect(repairs.every((repair) => repair.approved === false)).toBe(true);
	});

	test("without a mirror the tool answers from the snapshot alone", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		await seedProjectWithItem(fake);
		const outcome = await call(handlers, "plane_reconcile", {
			projectExternalId: "ut:ms:claude-ultrathink:v1.42",
			expected: [{ kind: "issue", graphId: "g-abc", nodeId: "n1" }],
		});
		const drift = outcome.drift as { class: string }[];
		expect(drift.some((entry) => entry.class === "plane-missing")).toBe(false);
	});
});

describe("plane_ensure_webhook registration shape (§5.3)", () => {
	test("the create call carries the url and the caller's scopes as events", async () => {
		const fake = new FakePlane();
		const handlers = tools(fake);
		const scopes = ["workitem.created", "workitem.updated", "workitem.deleted"];
		const outcome = await call(handlers, "plane_ensure_webhook", {
			url: "https://ultrathink.swcstudio.space/plane/webhooks",
			scopes,
		});
		expect(outcome.verified).toBe(true);
		const creates = fake.postCalls("/webhooks/");
		expect(creates).toHaveLength(1);
		const body = creates[0]?.body as { url: string; events: string[] };
		expect(body.url).toBe("https://ultrathink.swcstudio.space/plane/webhooks");
		expect(body.events).toEqual(scopes);
	});
});
