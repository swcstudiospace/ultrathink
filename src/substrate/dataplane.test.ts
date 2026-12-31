// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createDataplane, factDigest, splitDigest } from "./dataplane.ts";
import { DATAPLANE_ENV, fakeSubstrate } from "./dataplane.test-support.ts";

describe("data plane client", () => {
	test("is off without the flag, without a URL and under SUBSTRATE_DISABLED", () => {
		expect(
			createDataplane({ env: { ...DATAPLANE_ENV, ULTRATHINK_DATAPLANE: "0" } }),
		).toBeUndefined();
		expect(
			createDataplane({ env: { ULTRATHINK_DATAPLANE: "1", SUBSTRATE_TOKEN: "t" } }),
		).toBeUndefined();
		expect(createDataplane({ env: { ...DATAPLANE_ENV, SUBSTRATE_DISABLED: "1" } })).toBeUndefined();
	});

	test("a fact carries its action, plan, node and repository to /events; commit lines are a commit event", async () => {
		const server = fakeSubstrate();
		const dataplane = createDataplane({ env: DATAPLANE_ENV, fetch: server.fetch, host: "omp" });
		await dataplane?.report({
			action: "ultrathink.commit.lines",
			graphId: "g1",
			repo: "o/r",
			payload: { commit: "abc1234", path: "a/b.ts", startLine: 2, endLine: 3 },
		});
		expect(server.events[0]).toMatchObject({
			kind: "commit",
			surface: "omp",
			graph_id: "g1",
			repo: "o/r",
			payload: { action: "ultrathink.commit.lines", path: "a/b.ts", startLine: 2, endLine: 3 },
		});
	});

	test("an unreachable or refusing server is reported, never thrown", async () => {
		const down = createDataplane({
			env: DATAPLANE_ENV,
			fetch: fakeSubstrate({ "CF-ULTRATHINK-12 fence": null }).fetch,
		});
		expect(await down?.fence("g1", "h", 0)).toEqual({ ok: false, reason: "unreachable" });
		const refusing = createDataplane({
			env: DATAPLANE_ENV,
			fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
		});
		expect(
			await refusing?.report({
				action: "ultrathink.node.report",
				graphId: "g1",
				nodeId: "n1",
				payload: {},
			}),
		).toBe(false);
	});

	test("one unanswered call does not silence the client", async () => {
		const server = fakeSubstrate({ "CF-ULTRATHINK-12 fence": null });
		const dataplane = createDataplane({ env: DATAPLANE_ENV, fetch: server.fetch });
		await dataplane?.fence("g1", "h", 0);
		expect((await dataplane?.dispatch("g1", "n1"))?.ok).toBe(true);
	});

	test("digests match the server's: JSON of the value, and path owners in path order", () => {
		expect(factDigest("a")).toBe(new Bun.CryptoHasher("sha256").update('"a"').digest("hex"));
		expect(splitDigest({ b: "g2", a: "g1" })).toBe(
			factDigest([
				["a", "g1"],
				["b", "g2"],
			]).slice(0, 32),
		);
	});
});
