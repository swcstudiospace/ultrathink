// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	anchorCitation,
	anchorShard,
	BIG_SHARD_BYTES,
	buildRecallShard,
	deferredDecisionsShard,
	goldenRunShard,
	isBigShard,
	LEDGER_NETWORK,
	policyBumpShard,
} from "./ledger-anchor.ts";
import { policyVersionOf } from "./ledger-adapters.ts";
import { evaluateGolden } from "./golden.ts";
import { defaultRecallPolicy } from "./policy.ts";
import { buildProvenance } from "./provenance.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";

const GATEWAY: ResolvedGateway = {
	url: "https://gateway.example/desk",
	seat: "lead",
	token: "seat-token-value",
	tokenSource: "DESK_GATEWAY_TOKEN",
	timeoutMs: 8_000,
};
const GRAPH = "ut-mv10s1se-50878383";
const ROOT = "9f4c2a1b0e5d6f7a8b9c0d1e2f30415263748596a7b8c9d0e1f2a3b4c5d6e010";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const fixedNow = () => NOW;
const provenance = buildProvenance([{ source: "knowledge", state: "ok", items: 3 }]);
const policy = defaultRecallPolicy();

interface Sent {
	body: { params?: { name?: string; arguments?: Record<string, unknown> } };
}

function scripted(handler: (sent: Sent) => Response): {
	fetchImpl: typeof fetch;
	sent: Sent[];
} {
	const sent: Sent[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Sent["body"];
		sent.push({ body });
		return handler({ body });
	}) as unknown as typeof fetch;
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

function shard() {
	return buildRecallShard({ graphId: GRAPH, policy, kind: "golden-run", provenance, nowMs: NOW });
}

describe("recall shards", () => {
	test("a shard carries its devnet memo root, graph id, policy version and provenance", () => {
		const built = shard();
		expect(built.shardId).toBe(`shard-${built.root.slice(0, 16)}`);
		expect(built.root).toHaveLength(64);
		expect(built.graphId).toBe(GRAPH);
		expect(built.policyVersion).toBe(policyVersionOf(policy));
		expect(built.kind).toBe("golden-run");
		expect(built.provenance).toEqual(provenance);
		expect(built.anchoredAt).toBe(NOW_ISO);
		expect(built.byteSize).toBeGreaterThan(0);
	});

	test("golden-run, policy-bump and deferred-decision shards cite their run, bump and count", () => {
		const report = evaluateGolden(policy);
		const golden = goldenRunShard(GRAPH, policy, report, provenance, NOW);
		expect(golden.kind).toBe("golden-run");
		expect(golden.metrics).toEqual({
			recallAtK: report.recallAtK,
			mrr: report.mrr,
			p50: report.p50,
			p95: report.p95,
		});

		const bump = policyBumpShard(
			GRAPH,
			policy,
			{ ...policy, totalBudget: { maxItems: 6, maxLatencyMs: 3000 } },
			provenance,
			NOW,
		);
		expect(bump.kind).toBe("policy-bump");
		expect(bump.policyVersion).toBe(policyVersionOf(policy));
		expect(bump.detail).toContain("previous");

		const deferred = deferredDecisionsShard(GRAPH, policy, provenance, 2, NOW);
		expect(deferred.kind).toBe("deferred-decisions");
		expect(deferred.detail).toBe("deferred 2");
	});

	test("isBigShard is honest about size", () => {
		const small = shard();
		expect(isBigShard(small)).toBe(small.byteSize >= BIG_SHARD_BYTES);
		const big = buildRecallShard({
			graphId: GRAPH,
			policy,
			kind: "recall-shard",
			provenance,
			detail: "x".repeat(BIG_SHARD_BYTES),
			nowMs: NOW,
		});
		expect(isBigShard(big)).toBe(true);
		expect(isBigShard(big, big.byteSize + 1)).toBe(false);
	});
});

describe("anchorShard through the U6 evidence substrate", () => {
	test("anchored: the citation cites the hourly root and the shard root", async () => {
		const built = shard();
		const handler = (sent: Sent): Response => {
			if (sent.body.params?.name === "desk_event_emit") return toolReply({ ok: true });
			return toolReply({ events: 7, hourly_root: ROOT, anchor_state: "anchored" });
		};
		const { fetchImpl, sent } = scripted(handler);
		const result = await anchorShard({ shard: built, gateway: GATEWAY, fetchImpl, now: fixedNow });
		expect(result.anchorState).toBe("anchored");
		expect(result.hourlyRoot).toBe(ROOT);
		expect(result.root).toBe(built.root);
		expect(result.emitted).toBe(true);
		expect(result.blocks).toBe(false);
		expect(result.readAt).toBe(NOW_ISO);
		expect(anchorCitation(result)).toBe(`anchored root ${ROOT} (shard ${built.root})`);
		expect(sent.map((entry) => entry.body.params?.name)).toEqual([
			"desk_event_emit",
			"desk_evidence_status",
		]);
		const emitArgs = sent[0]?.body.params?.arguments ?? {};
		expect(emitArgs.kind).toBe("recall.ledger.anchor");
		expect(emitArgs.graph_id).toBe(GRAPH);
		const payload = emitArgs.payload as Record<string, unknown>;
		expect(payload.root).toBe(built.root);
		expect(payload.policy_version).toBe(policyVersionOf(policy));
		expect(payload.provenance).toEqual(provenance);
	});

	test("pending and not-yet are reported honestly, never as anchored", async () => {
		const built = shard();
		const pendingFetch = scripted((sent) =>
			sent.body.params?.name === "desk_event_emit"
				? toolReply({ ok: true })
				: toolReply({ events: 7, hourly_root: ROOT, anchor_state: "pending" }),
		);
		const pending = await anchorShard({
			shard: built,
			gateway: GATEWAY,
			fetchImpl: pendingFetch.fetchImpl,
			now: fixedNow,
		});
		expect(pending.anchorState).toBe("pending");
		expect(anchorCitation(pending)).toBe(
			`anchor pending for shard ${built.shardId} root ${built.root}`,
		);

		const notYetFetch = scripted((sent) =>
			sent.body.params?.name === "desk_event_emit"
				? toolReply({ ok: true })
				: toolReply({ events: 7, anchor_state: "not-yet" }),
		);
		const notYet = await anchorShard({
			shard: built,
			gateway: GATEWAY,
			fetchImpl: notYetFetch.fetchImpl,
			now: fixedNow,
		});
		expect(notYet.anchorState).toBe("not-yet");
		expect(notYet.hourlyRoot).toBeUndefined();
		expect(anchorCitation(notYet)).toBe(
			`anchor not-yet for shard ${built.shardId} root ${built.root}`,
		);
	});

	test("without a gateway the shard is not-yet, and no fetch is made", async () => {
		let calls = 0;
		const counting = (async () => {
			calls++;
			return toolReply({ ok: true });
		}) as unknown as typeof fetch;
		const result = await anchorShard({ shard: shard(), fetchImpl: counting, now: fixedNow });
		expect(result).toMatchObject({ anchorState: "not-yet", emitted: false, blocks: false });
		expect(calls).toBe(0);
	});

	test("unreachable is honest and never blocks", async () => {
		const { fetchImpl } = scripted(() => new Response("no", { status: 503 }));
		const result = await anchorShard({
			shard: shard(),
			gateway: GATEWAY,
			fetchImpl,
			now: fixedNow,
		});
		expect(result.anchorState).toBe("unreachable");
		expect(result.blocks).toBe(false);
		expect(result.emitted).toBe(false);
		expect(anchorCitation(result)).toContain("unreachable");
	});

	test("anchorState never blocks, whatever the fabric says", async () => {
		const built = shard();
		for (const state of ["anchored", "pending", "not-yet", "unreachable"] as const) {
			const { fetchImpl } = scripted((sent) =>
				sent.body.params?.name === "desk_event_emit"
					? toolReply({ ok: true })
					: state === "unreachable"
						? new Response("no", { status: 503 })
						: toolReply({ events: 1, hourly_root: ROOT, anchor_state: state }),
			);
			const result = await anchorShard({
				shard: built,
				gateway: GATEWAY,
				fetchImpl,
				now: fixedNow,
			});
			expect(result.anchorState).toBe(state);
			expect(result.blocks).toBe(false);
		}
	});
});

describe("devnet only", () => {
	test("the only ledger network is devnet", () => {
		expect(LEDGER_NETWORK).toBe("devnet");
	});

	test("no path to the other network exists anywhere in the anchor module", () => {
		const source = readFileSync(new URL("./ledger-anchor.ts", import.meta.url), "utf8");
		const forbidden = ["main" + "net", "solana-" + "mainnet", "api." + "mainnet"];
		for (const needle of forbidden) {
			expect(source.toLowerCase()).not.toContain(needle);
		}
		expect(source).toContain("devnet");
		const adapters = readFileSync(new URL("./ledger-adapters.ts", import.meta.url), "utf8");
		for (const needle of forbidden) {
			expect(adapters.toLowerCase()).not.toContain(needle);
		}
	});
});
