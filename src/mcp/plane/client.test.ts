// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	PlaneClient,
	PlaneError,
	PlanePaymentRequiredError,
	resolvePlaneClient,
	resolvePlaneKey,
} from "./client.ts";
import { FakePlane, fakeClient } from "./test-fake.ts";

const KEY = "plane-api-key-SECRET";

function fixture(name: string): unknown {
	return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8")) as unknown;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

/** A fetch stub answering from a queue of responses (or factories), recording every call. */
function queuedFetch(queue: Array<Response | (() => Response)>) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fetchStub = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		calls.push({ url: String(input), ...(init ? { init } : {}) });
		const next = queue.shift();
		if (!next) throw new Error("queuedFetch: no response left");
		return typeof next === "function" ? next() : next;
	};
	return { fetchStub: fetchStub as typeof fetch, calls };
}

function clientWith(
	fetchStub: typeof fetch,
	extra: { requestsPerMinute?: number } = {},
): PlaneClient {
	return new PlaneClient(
		{ baseUrl: "https://api.plane.so", workspaceSlug: "acme", apiKey: KEY },
		{ fetch: fetchStub, requestsPerMinute: 100_000, ...extra },
	);
}

describe("resolvePlaneKey", () => {
	test("the stored key wins over the env fallback", () => {
		const dir = mkdtempSync(join(tmpdir(), "plane-store-"));
		const storePath = join(dir, "store.json");
		writeFileSync(
			storePath,
			JSON.stringify({
				version: 1,
				providers: { plane: { kind: "api_key", apiKey: "stored-key", updatedAt: 1 } },
			}),
		);
		expect(resolvePlaneKey(storePath, { PLANE_API_KEY: "env-key" })).toEqual({
			key: "stored-key",
			source: "store",
		});
	});

	test("the env fallback applies when the store has no plane key", () => {
		const dir = mkdtempSync(join(tmpdir(), "plane-store-"));
		const storePath = join(dir, "missing.json");
		expect(resolvePlaneKey(storePath, { PLANE_API_KEY: "env-key" })).toEqual({
			key: "env-key",
			source: "env",
		});
		expect(resolvePlaneKey(storePath, {})).toBeUndefined();
	});
});

describe("resolvePlaneClient", () => {
	test("an unconfigured Plane resolves to a named reason, never a client", () => {
		expect(resolvePlaneClient({ env: {} })).toEqual({
			ok: false,
			reason: "plane: workspace slug not configured",
		});
		const slugOnly = resolvePlaneClient({ env: { PLANE_WORKSPACE_SLUG: "acme" } });
		expect(slugOnly.ok).toBe(false);
		if (!slugOnly.ok) expect(slugOnly.reason).toContain("auth set-key plane");
	});
});

describe("PlaneClient wire discipline", () => {
	test("getWorkspace sends X-Api-Key to the v2 workspace URL", async () => {
		const { fetchStub, calls } = queuedFetch([
			jsonResponse({ id: "ws-1", name: "Acme", slug: "acme" }),
		]);
		const workspace = await clientWith(fetchStub).getWorkspace();
		expect(workspace.slug).toBe("acme");
		expect(calls[0]?.url).toBe("https://api.plane.so/api/v2/workspaces/acme/");
		const headers = calls[0]?.init?.headers as Record<string, string>;
		expect(headers["X-Api-Key"]).toBe(KEY);
	});

	test("upsert reports created from the X-Plane-Upsert header", async () => {
		const { fetchStub } = queuedFetch([
			jsonResponse(fixture("work-item-upsert-created.json"), 201, {
				"X-Plane-Upsert": "created",
			}),
		]);
		const candidate = await clientWith(fetchStub).upsertWorkItem("proj-1", {
			name: "Register: graph g-abc",
			external_id: "ut:graph:g-abc",
			external_source: "ultrathink",
		});
		expect(candidate.created).toBe(true);
		expect(candidate.identifier).toBe("UTGRAPH-1");
	});

	test("problem+json errors decode title, detail and code", async () => {
		const { fetchStub } = queuedFetch([
			new Response(JSON.stringify(fixture("problem-json-error.json")), {
				status: 400,
				headers: { "Content-Type": "application/problem+json" },
			}),
		]);
		const error = await clientWith(fetchStub)
			.getWorkspace()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PlaneError);
		const planeError = error as PlaneError;
		expect(planeError.status).toBe(400);
		expect(planeError.code).toBe("identifier_taken");
		expect(planeError.message).toContain("identifier is already in use in this workspace");
	});

	test("the API key never appears in an error message, even when Plane echoes it", async () => {
		const { fetchStub } = queuedFetch([
			jsonResponse(
				{ title: "Bad key", detail: `the key ${KEY} was rejected`, code: "bad_key" },
				400,
			),
		]);
		const error = await clientWith(fetchStub)
			.getWorkspace()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PlaneError);
		expect((error as PlaneError).message).not.toContain(KEY);
	});

	test("402 stops immediately: PlanePaymentRequiredError after exactly one call", async () => {
		const { fetchStub, calls } = queuedFetch([
			jsonResponse({ title: "Payment required", detail: "plan limit", code: "plan_limit" }, 402),
			jsonResponse({ id: "ws-1", name: "Acme", slug: "acme" }),
		]);
		const error = await clientWith(fetchStub)
			.getWorkspace()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PlanePaymentRequiredError);
		expect(calls.length).toBe(1);
	});

	test("429 honours Retry-After exactly, then succeeds", async () => {
		const sleeps: number[] = [];
		const { fetchStub, calls } = queuedFetch([
			new Response("{}", { status: 429, headers: { "Retry-After": "2" } }),
			jsonResponse({ id: "ws-1", name: "Acme", slug: "acme" }),
		]);
		const client = new PlaneClient(
			{ baseUrl: "https://api.plane.so", workspaceSlug: "acme", apiKey: KEY },
			{
				fetch: fetchStub,
				requestsPerMinute: 100_000,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			},
		);
		const workspace = await client.getWorkspace();
		expect(workspace.slug).toBe("acme");
		expect(calls.length).toBe(2);
		expect(sleeps).toEqual([2000]);
	});

	test("the 50/min bucket makes the call past the budget wait for the next window", async () => {
		let now = 1_000_000;
		const sleeps: number[] = [];
		const fake = new FakePlane();
		const client = new PlaneClient(
			{ baseUrl: "https://api.plane.so", workspaceSlug: "acme", apiKey: KEY },
			{
				fetch: fake.fetch as typeof fetch,
				requestsPerMinute: 2,
				now: () => now,
				sleep: async (ms) => {
					sleeps.push(ms);
					now += ms;
				},
			},
		);
		await client.getWorkspace();
		await client.getWorkspace();
		await client.getWorkspace();
		expect(sleeps).toEqual([60_000]);
	});

	test("concurrent writes never overlap: the serial queue holds the second POST", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const slowFetch = async (): Promise<Response> => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight -= 1;
			return jsonResponse({ id: "item-1", name: "x" });
		};
		const client = clientWith(slowFetch as unknown as typeof fetch);
		await Promise.all([
			client.upsertWorkItem("proj-1", {
				name: "a",
				external_id: "ut:a",
				external_source: "ultrathink",
			}),
			client.upsertWorkItem("proj-1", {
				name: "b",
				external_id: "ut:b",
				external_source: "ultrathink",
			}),
		]);
		expect(maxInFlight).toBe(1);
	});

	test("listDependencies normalises the six-key map from the contract fixture", async () => {
		const fake = new FakePlane();
		fake.seedProject({ id: "proj-1", name: "P", identifier: "UT1" });
		const { client } = fakeClient(fake);
		await client.upsertWorkItem("proj-1", {
			name: "blocker",
			external_id: "ut:graph:g:node:a",
			external_source: "ultrathink",
		});
		const created = await client.upsertWorkItem("proj-1", {
			name: "blocked",
			external_id: "ut:graph:g:node:b",
			external_source: "ultrathink",
		});
		const blocker = await client.listWorkItems("proj-1", {
			externalId: "ut:graph:g:node:a",
		});
		await client.addDependency("proj-1", created.id, (blocker[0] as { id: string }).id);
		const map = await client.listDependencies("proj-1", created.id);
		expect(Object.keys(map).sort()).toEqual(
			[
				"blocked_by",
				"blocking",
				"finish_after",
				"finish_before",
				"start_after",
				"start_before",
			].sort(),
		);
		expect(map.blocked_by).toEqual([(blocker[0] as { id: string }).id]);
		const fixtureMap = fixture("dependencies-map.json") as Record<string, string[]>;
		expect(fixtureMap.blocked_by?.length).toBe(1);
	});

	test("addDependency posts the v2 contract body (relation_type + work_item_ids)", async () => {
		const { fetchStub, calls } = queuedFetch([jsonResponse({}, 201)]);
		await clientWith(fetchStub).addDependency("proj-1", "item-1", "blocker-1");
		expect(calls[0]?.url).toBe(
			"https://api.plane.so/api/v2/workspaces/acme/projects/proj-1/work-items/item-1/dependencies/",
		);
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
			relation_type: "blocked_by",
			work_item_ids: ["blocker-1"],
		});
	});

	test("createWebhook returns only the id — the one-time secret is never surfaced", async () => {
		const fake = new FakePlane();
		const { client } = fakeClient(fake);
		const created = await client.createWebhook({
			url: "https://example.invalid/hook",
			scopes: ["workitem.updated"],
		});
		expect(Object.keys(created)).toEqual(["id"]);
		expect(JSON.stringify(created)).not.toContain("whsec");
	});

	test("the work-item fixture parses through getWorkItem", async () => {
		const { fetchStub } = queuedFetch([jsonResponse(fixture("work-item.json"))]);
		const item = await clientWith(fetchStub).getWorkItem("proj-1", "item-1");
		expect(item.external_id).toBe("ut:graph:g-abc");
		expect(item.identifier).toBe("UTGRAPH-1");
	});
});

describe("PlaneClient list envelopes (v1 results / v2 data)", () => {
	const project = {
		id: "bdb9b241-a6e5-4a84-aa4b-13a262907a24",
		name: "claude-ultrathink v1.30",
		identifier: "UL130",
		external_id: "ut:ms:claude-ultrathink:v1.30",
		external_source: "ultrathink",
	};

	test("a v2 data-envelope list returns its items", async () => {
		const { fetchStub } = queuedFetch([jsonResponse({ data: [project] })]);
		const projects = await clientWith(fetchStub).listProjects();
		expect(projects).toEqual([project]);
	});

	test("a v1 results-envelope list is unchanged", async () => {
		const { fetchStub } = queuedFetch([jsonResponse({ results: [project], next: null })]);
		const projects = await clientWith(fetchStub).listProjects();
		expect(projects).toEqual([project]);
	});

	test("listProjects by externalId finds the existing project in a v2 envelope (adoption)", async () => {
		const { fetchStub, calls } = queuedFetch([jsonResponse({ data: [project] })]);
		const found = await clientWith(fetchStub).listProjects({
			externalId: "ut:ms:claude-ultrathink:v1.30",
		});
		expect(found).toEqual([project]);
		expect(calls[0]?.url).toContain("external_id=ut%3Ams%3Aclaude-ultrathink%3Av1.30");
	});

	test("a v2 data-envelope work-item list returns its items", async () => {
		const item = fixture("work-item.json") as { id: string };
		const { fetchStub } = queuedFetch([jsonResponse({ data: [item] })]);
		const items = await clientWith(fetchStub).listWorkItems("proj-1");
		expect(items.map((entry) => entry.id)).toEqual([item.id]);
	});
});
