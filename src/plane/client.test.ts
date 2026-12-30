// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PlaneApiError, createPlaneClient } from "./client.ts";
import { createRateLimiter, rateWindowFile } from "./limiter.ts";
import { type PlaneBench, TEST_KEY, VirtualClock, planeBench } from "./test.helpers.ts";

let bench: PlaneBench;
beforeEach(() => {
	bench = planeBench();
});
afterEach(() => bench.close());

const failure = (work: Promise<unknown>): Promise<PlaneApiError> =>
	work.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: PlaneApiError) => error,
	);

describe("plane client", () => {
	test("reads every page of a list, in order, at 100 rows a page", async () => {
		const { plane, client } = bench;
		const project = plane.addProject({ name: "core", identifier: "CORE" });
		for (let n = 1; n <= 230; n++) await client.createWorkItem(project.id, { name: `row ${n}` });
		plane.requests.length = 0;
		const rows = await client.listWorkItems(project.id);
		expect(rows.map((row) => row.sequenceId)).toEqual(
			Array.from({ length: 230 }, (_, index) => 230 - index),
		);
		expect(plane.requests.map((r) => [r.query.per_page, r.query.cursor])).toEqual([
			["100", undefined],
			["100", "100:1:0"],
			["100", "100:2:0"],
		]);
	});

	test("fails a list whose cursor never moves instead of looping", async () => {
		const { plane, client } = bench;
		plane.fault = () =>
			Response.json({ results: [], next_page_results: true, next_cursor: "100:1:0" });
		expect((await failure(client.listProjects())).message).toContain("page cursor");
		expect(plane.requests).toHaveLength(2);
	});

	test("retries a server error with backoff, then succeeds", async () => {
		const { plane, client, clock } = bench;
		plane.addProject({ name: "core", identifier: "CORE" });
		plane.fault = (_request, count) =>
			count <= 2 ? new Response("upstream down", { status: 503 }) : undefined;
		expect(await client.listProjects()).toHaveLength(1);
		expect(plane.requests).toHaveLength(3);
		expect(clock.slept).toBeGreaterThan(0);
	});

	test("does not ask again for an answer it cannot read", async () => {
		const { plane, client } = bench;
		plane.fault = () => new Response("<html>sign in</html>", { status: 200 });
		const error = await failure(client.listProjects());
		expect(error.message).toContain("response is not JSON");
		expect(plane.requests).toHaveLength(1);
	});

	test("does not retry a refusal and reports its field errors", async () => {
		const { plane, client } = bench;
		const project = plane.addProject({ name: "core", identifier: "CORE" });
		const error = await failure(client.createWorkItem(project.id, { name: "x".repeat(300) }));
		expect(error.status).toBe(400);
		expect(error.message).toContain("name: Ensure this field has no more than 255 characters");
		expect(plane.requests).toHaveLength(1);
	});

	test("waits out a 429 by its Retry-After, for every client that shares the window", async () => {
		const { plane, client, clock } = bench;
		plane.fault = (_request, count) =>
			count === 1
				? Response.json({ detail: "throttled" }, { status: 429, headers: { "Retry-After": "7" } })
				: undefined;
		const other = bench.another().client;
		await client.listProjects();
		expect(clock.slept).toBeGreaterThanOrEqual(7_000);
		clock.slept = 0;
		plane.fault = (_request, count) =>
			count === 3
				? Response.json({ detail: "throttled" }, { status: 429, headers: { "Retry-After": "9" } })
				: undefined;
		const first = client.listProjects();
		await first;
		await other.listProjects();
		expect(clock.slept).toBeGreaterThanOrEqual(9_000);
	});

	test("the key never reaches an error, even when the server echoes it", async () => {
		const { plane, client } = bench;
		plane.fault = () => Response.json({ error: `bad token ${TEST_KEY} supplied` }, { status: 401 });
		const error = await failure(client.listProjects());
		expect(error.status).toBe(401);
		expect(error.message).toContain("bad token");
		expect(JSON.stringify(error) + error.message + error.stack).not.toContain(TEST_KEY);
	});

	test("refuses a redirect, so the key is not sent to another host", async () => {
		let leaked = false;
		const thief = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => {
				leaked ||= request.headers.has("x-api-key");
				return Response.json([]);
			},
		});
		try {
			bench.plane.fault = () => Response.redirect(`http://127.0.0.1:${thief.port}/`, 302);
			await failure(bench.client.listProjects());
			expect(leaked).toBe(false);
		} finally {
			thief.stop(true);
		}
	});

	test("times out a request that never answers, and an abort is not retried", async () => {
		const hang = ((_url: unknown, init: RequestInit) =>
			new Promise((_resolve, reject) => {
				if (init.signal?.aborted) reject(new Error("aborted"));
				init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			})) as unknown as typeof fetch;
		const { clock, limiter } = bench;
		const client = createPlaneClient({
			baseUrl: "http://127.0.0.1:1",
			workspace: "acme",
			apiKey: TEST_KEY,
			timeoutMs: 10,
			limiter,
			fetch: hang,
			now: clock.now,
			sleep: clock.sleep,
		});
		expect((await failure(client.listProjects())).message).toContain("timed out after 10 ms");
		const stop = new AbortController();
		const aborted = failure(client.listProjects(stop.signal));
		stop.abort();
		expect((await aborted).name).toBe("AbortError");
	});

	test("puts only UUIDs in a path", async () => {
		const error = await failure(bench.client.listStates("../../users/me"));
		expect(error.message).toContain("expected a UUID");
		expect(bench.plane.requests).toHaveLength(0);
	});

	test("a work item a server lists under another external id is not taken for the wanted one", async () => {
		const { plane, client } = bench;
		const project = plane.addProject({ name: "core", identifier: "CORE" });
		await client.createWorkItem(project.id, {
			name: "a",
			external_id: "k1",
			external_source: "ultrathink",
		});
		expect((await client.findWorkItem(project.id, "ultrathink", "k1"))?.name).toBe("a");
		expect(await client.findWorkItem(project.id, "ultrathink", "k2")).toBeUndefined();
		// A server that ignores the filter returns the whole list.
		plane.fault = () => Response.json({ results: plane.items, next_page_results: false });
		expect(await client.findWorkItem(project.id, "ultrathink", "k2")).toBeUndefined();
	});
});

describe("rate limiter", () => {
	test("two processes together stay under the limit in every minute", async () => {
		const { plane, clock } = bench;
		plane.limit = 10;
		const [a, b] = [bench.another({ perMinute: 10 }), bench.another({ perMinute: 10 })];
		for (let n = 0; n < 15; n++) {
			await a.client.listProjects();
			await b.client.listProjects();
		}
		expect(plane.requests).toHaveLength(30);
		expect(plane.throttled).toBe(0);
		expect(clock.slept).toBeGreaterThanOrEqual(120_000);
	});

	test("the window file is named by a digest and holds neither the key nor a readable name", async () => {
		const file = rateWindowFile(bench.dir, "https://api.plane.so");
		expect(file).not.toContain(TEST_KEY);
		await createRateLimiter({ path: file, perMinute: 5 }).acquire();
		expect(existsSync(file)).toBe(true);
		for (const name of readdirSync(bench.dir))
			if (name.endsWith(".json"))
				expect(readFileSync(join(bench.dir, name), "utf8")).not.toContain(TEST_KEY);
	});

	test("keeps limiting in memory when the file is unusable or damaged", async () => {
		const clock = new VirtualClock();
		const damaged = join(bench.dir, "damaged.json");
		writeFileSync(damaged, "{not json");
		for (const path of ["/proc/none/rate.json", damaged]) {
			const limiter = createRateLimiter({ path, perMinute: 2, now: clock.now, sleep: clock.sleep });
			clock.slept = 0;
			for (let n = 0; n < 3; n++) await limiter.acquire();
			expect(clock.slept).toBeGreaterThanOrEqual(60_000);
		}
	});

	test("an abort ends the wait", async () => {
		const limiter = createRateLimiter({ perMinute: 1 });
		await limiter.acquire();
		const stop = new AbortController();
		const waiting = failure(limiter.acquire(stop.signal));
		stop.abort();
		expect((await waiting).name).toBe("AbortError");
	});
});
