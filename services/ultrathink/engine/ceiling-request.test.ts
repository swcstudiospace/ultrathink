// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { DATAPLANE_ENV, fakeSubstrate } from "../../../src/substrate/dataplane.test-support.ts";
import { requestCeiling } from "./ceiling-request.ts";

function input(server: ReturnType<typeof fakeSubstrate>) {
	const grants: [string, string, number][] = [];
	return {
		grants,
		env: DATAPLANE_ENV,
		ledger: {
			spentForDay: () => 400,
			spentForRun: () => 300,
			extend: (runId: string, key: string, tokens: number) =>
				void grants.push([runId, key, tokens]),
		},
		dailyTokenCeiling: 1000,
		runId: "r1",
		sessionId: "s1",
		host: "grok-bot",
		epoch: 0,
		tokens: 500,
		deadlineSeconds: 60,
		signal: new AbortController().signal,
		now: () => Date.parse("2026-01-02T03:00:00Z"),
		sleep: async () => undefined,
		fetch: server.fetch,
	};
}

describe("ceiling extension request", () => {
	test("a granted request raises the run's ceiling once", async () => {
		const server = fakeSubstrate({
			"CF-ULTRATHINK-05 create": { key: "s1|plan|0", state: "requested" },
			"CF-ULTRATHINK-05 grant": { state: "granted", tokens: 500 },
		});
		const request = input(server);
		expect((await requestCeiling(request))?.key).toBe("s1|plan|0");
		expect(request.grants).toEqual([["r1", "s1|plan|0", 500]]);
		expect(server.reported("ultrathink.budget.daily")[0]).toMatchObject({
			graph_id: "s1",
			payload: { remaining: 600 },
		});
		expect(server.acts[0]).toMatchObject({
			input: { planSessionId: "s1", spentTokens: 300, requestedTokens: 500 },
		});
	});

	test("one unanswered decision poll does not abandon the request, and a grant is capped at a day's budget", async () => {
		const server = fakeSubstrate({
			"CF-ULTRATHINK-05 grant": { state: "granted", tokens: 10_000 },
		});
		let dropped = false;
		const request = input(server);
		request.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
			if (!dropped && String(init?.body).includes('"query":"grant"')) {
				dropped = true;
				throw new Error("timeout");
			}
			return server.fetch(url, init);
		}) as typeof fetch;
		expect(await requestCeiling(request)).toBeDefined();
		expect(request.grants).toEqual([["r1", expect.any(String), 1000]]);
	});

	test("a denied request leaves the ceiling", async () => {
		const request = input(
			fakeSubstrate({ "CF-ULTRATHINK-05 grant": { state: "denied", tokens: 0 } }),
		);
		expect(await requestCeiling(request)).toBeUndefined();
		expect(request.grants).toEqual([]);
	});
});
