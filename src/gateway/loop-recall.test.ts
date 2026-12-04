// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	fetchGraphHealth,
	fetchLoopRecall,
	gatewayGraphHealth,
	gatewayLoopRecall,
} from "./loop-recall.ts";
import type { ResolvedGateway } from "./settings.ts";

const GATEWAY: ResolvedGateway = {
	url: "https://gateway.example/desk",
	seat: "lead",
	token: "seat-token-value",
	tokenSource: "DESK_GATEWAY_TOKEN",
	timeoutMs: 8_000,
};
const GRAPH = "ut-mv10s1se-50878383";

interface Sent {
	body: { params?: { name?: string; arguments?: Record<string, unknown> } };
}

function scripted(handler: (sent: Sent) => Response): { fetchImpl: typeof fetch; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Sent["body"];
		sent.push({ body });
		return handler({ body });
	}) as typeof fetch;
	return { fetchImpl, sent };
}

function toolReply(payload: unknown): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function clock(start: number, readings: number[]): () => number {
	let index = 0;
	return () => readings[Math.min(index++, readings.length - 1)] ?? start;
}

describe("loop recall", () => {
	test("parses prior graphs from the desk_loop_recall reply", async () => {
		const { fetchImpl, sent } = scripted(() =>
			toolReply({
				priors: [
					{
						graph_id: GRAPH,
						repo: "acme/api",
						outcome: "failed",
						loop_backs: 3,
						htil_count: 1,
						verdict: "failed",
					},
					{
						graph_id: "ut-aaaaaaaa-12345678",
						repo: "acme/api",
						outcome: "shipped",
						loopBacks: 0,
						htil: 0,
						verdict: "shipped",
					},
					{ note: "no graph id — dropped" },
				],
			}),
		);
		const outcome = await gatewayLoopRecall(GATEWAY, { repo: "acme/api" }, fetchImpl);
		expect(sent[0]?.body.params?.name).toBe("desk_loop_recall");
		expect(sent[0]?.body.params?.arguments).toEqual({ repo: "acme/api" });
		expect(outcome.kind).toBe("priors");
		if (outcome.kind !== "priors") return;
		expect(outcome.priors).toHaveLength(2);
		expect(outcome.priors[0]).toEqual({
			graphId: GRAPH,
			repo: "acme/api",
			outcome: "failed",
			loopBacks: 3,
			htilCount: 1,
			verdict: "failed",
		});
		expect(outcome.priors[1]?.loopBacks).toBe(0);
	});

	test("fail-open: a transport failure is the typed absent outcome, never a throw", async () => {
		const { fetchImpl } = scripted(() => new Response("no", { status: 503 }));
		expect((await gatewayLoopRecall(GATEWAY, { repo: "acme/api" }, fetchImpl)).kind).toBe("absent");
		expect((await gatewayGraphHealth(GATEWAY, { graphId: GRAPH }, fetchImpl)).kind).toBe("absent");
	});

	test("an aborted signal sends nothing and reads absent", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ priors: [] }));
		const controller = new AbortController();
		controller.abort();
		const outcome = await gatewayLoopRecall(
			GATEWAY,
			{ repo: "acme/api", signal: controller.signal },
			fetchImpl,
		);
		expect(outcome.kind).toBe("absent");
		expect(sent).toHaveLength(0);
	});

	test("a fetch over the startup budget is typed deferred, never silent", async () => {
		const { fetchImpl } = scripted(() => toolReply({ priors: [] }));
		const outcome = await gatewayLoopRecall(
			GATEWAY,
			{ repo: "acme/api", budgetMs: 5_000, now: clock(0, [0, 6_000]) },
			fetchImpl,
		);
		expect(outcome).toEqual({ kind: "deferred", ms: 6_000, budgetMs: 5_000 });
	});

	test("binding helpers stay absent when the backend is direct", async () => {
		const outcome = await fetchLoopRecall(
			{ repo: "acme/api" },
			{},
			{ backend: "direct", gateway: GATEWAY },
		);
		expect(outcome.kind).toBe("absent");
	});
});

describe("graph health", () => {
	test("parses seq and drift from the desk_graph_health reply", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ seq: 5, drift: true }));
		const outcome = await gatewayGraphHealth(GATEWAY, { graphId: GRAPH }, fetchImpl);
		expect(sent[0]?.body.params?.name).toBe("desk_graph_health");
		expect(sent[0]?.body.params?.arguments).toEqual({ graph_id: GRAPH });
		expect(outcome).toMatchObject({ kind: "health", health: { seq: 5, drift: true } });
	});

	test("a malformed graph id never reaches the transport", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ seq: 1 }));
		const outcome = await gatewayGraphHealth(GATEWAY, { graphId: "bogus" }, fetchImpl);
		expect(outcome.kind).toBe("absent");
		expect(sent).toHaveLength(0);
	});

	test("binding helper reads absent without a gateway binding", async () => {
		const outcome = await fetchGraphHealth({ graphId: GRAPH }, {}, undefined);
		expect(outcome.kind).toBe("absent");
	});
});
