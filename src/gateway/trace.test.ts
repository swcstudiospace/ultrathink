// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	driftClarification,
	fetchNodeTrace,
	formatTraceReconciliationLine,
	gatewayNodeTrace,
	raiseDriftOnBus,
	reconcileByTrace,
	type NodeTraceView,
	type TraceDrift,
	type TraceEntryView,
	type TraceLayerStatus,
	type TraceVerdict,
} from "./trace.ts";
import type { ResolvedGateway } from "./settings.ts";

const GATEWAY: ResolvedGateway = {
	url: "https://gateway.example/desk",
	seat: "lead",
	token: "gw-token",
	tokenSource: "DESK_GATEWAY_TOKEN",
	timeoutMs: 8_000,
};
const GRAPH = "ut-mv10s1se-50878383";
const NODE = "node-1";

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

function textReply(text: string): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text }], isError: false },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function clock(start: number, readings: number[]): () => number {
	let index = 0;
	return () => readings[Math.min(index++, readings.length - 1)] ?? start;
}

/** One SB-5-shaped envelope entry for the node's loop, as the wire answer carries it. */
function envelopeEntry(seq: number, from: string, to: string, ledgerPos: number) {
	return {
		layer: "ultrathink",
		ledger_pos: ledgerPos,
		event_id: `evt-${seq}`,
		node_id: NODE,
		seq,
		seq_space: "envelope",
		phase: "execute",
		table: null,
		from_state: from,
		to_state: to,
		actor: "fsm:loop",
		wall_ts: "2026-12-07T00:00:00.000Z",
		inferred: false,
	};
}

/** An SB-5-shaped graph_node_trace answer whose loop ends at the given seq/state. */
function traceAnswer(latestSeq: number, latestState: string) {
	const entries = [
		envelopeEntry(latestSeq - 1, "planning", "executing", 0),
		envelopeEntry(latestSeq, "executing", latestState, 1),
	];
	return {
		graph_id: GRAPH,
		node_id: NODE,
		entries,
		layers: [
			{ layer: "ultrathink", presence: "present", entries: 2, markers: 0, reason: null },
			{ layer: "swarm", presence: "absent", entries: 0, markers: 0, reason: "none" },
			{ layer: "workbook", presence: "absent", entries: 0, markers: 0, reason: "none" },
			{ layer: "realm", presence: "absent", entries: 0, markers: 0, reason: "none" },
			{ layer: "pstack", presence: "absent", entries: 0, markers: 0, reason: "none" },
		],
		unclassified: [],
		refused_transitions: 0,
		rows: { returned: 2, cap: 500, cap_reached: false },
		drift: { stale: false, projectedThroughSeq: latestSeq, fsmSeq: latestSeq, lagMs: 0 },
		latency: { assembly_ms: 3, budget_ms: 5000, within_budget: true },
	};
}

describe("trace consumer", () => {
	test("fetches graph_node_trace and parses the SB-5 answer", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply(traceAnswer(4, "executing")));
		const outcome = await gatewayNodeTrace(GATEWAY, { graphId: GRAPH, nodeId: NODE }, fetchImpl);
		expect(sent[0]?.body.params?.name).toBe("graph_node_trace");
		expect(sent[0]?.body.params?.arguments).toEqual({ graph_id: GRAPH, node_id: NODE });
		expect(outcome.kind).toBe("trace");
		if (outcome.kind !== "trace") return;
		expect(outcome.trace.entries).toHaveLength(2);
		expect(outcome.trace.entries[1]).toMatchObject({
			layer: "ultrathink",
			seq: 4,
			seqSpace: "envelope",
			toState: "executing",
			inferred: false,
		});
		expect(outcome.trace.drift).toEqual({
			stale: false,
			projectedThroughSeq: 4,
			fsmSeq: 4,
			lagMs: 0,
		});
	});

	test("malformed entries are dropped, never reconciled", async () => {
		const answer = traceAnswer(4, "executing");
		(answer.entries as unknown[]).push(
			{ layer: "nope", seq: 99, seq_space: "envelope", to_state: "shipped" },
			"junk",
			null,
		);
		const { fetchImpl } = scripted(() => toolReply(answer));
		const outcome = await gatewayNodeTrace(GATEWAY, { graphId: GRAPH, nodeId: NODE }, fetchImpl);
		expect(outcome.kind).toBe("trace");
		if (outcome.kind !== "trace") return;
		expect(outcome.trace.entries).toHaveLength(2);
	});

	test("a malformed graph id and an aborted signal never reach the transport", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply(traceAnswer(1, "executing")));
		expect(
			(await gatewayNodeTrace(GATEWAY, { graphId: "bogus", nodeId: NODE }, fetchImpl)).kind,
		).toBe("absent");
		const controller = new AbortController();
		controller.abort();
		expect(
			(
				await gatewayNodeTrace(
					GATEWAY,
					{ graphId: GRAPH, nodeId: NODE, signal: controller.signal },
					fetchImpl,
				)
			).kind,
		).toBe("absent");
		expect(sent).toHaveLength(0);
	});

	test("a fetch over the startup budget is typed deferred, never silent", async () => {
		const { fetchImpl } = scripted(() => toolReply(traceAnswer(1, "executing")));
		const outcome = await gatewayNodeTrace(
			GATEWAY,
			{ graphId: GRAPH, nodeId: NODE, budgetMs: 5_000, now: clock(0, [0, 6_000]) },
			fetchImpl,
		);
		expect(outcome).toEqual({ kind: "deferred", ms: 6_000, budgetMs: 5_000 });
	});

	test("binding helper reads absent without a gateway binding", async () => {
		expect((await fetchNodeTrace({ graphId: GRAPH, nodeId: NODE }, {}, undefined)).kind).toBe(
			"absent",
		);
	});
});

describe("fixture resumes (SPE-45191)", () => {
	test("agree: the trace ends where the local record stands", async () => {
		const { fetchImpl } = scripted(() => toolReply(traceAnswer(4, "executing")));
		const outcome = await gatewayNodeTrace(GATEWAY, { graphId: GRAPH, nodeId: NODE }, fetchImpl);
		if (outcome.kind !== "trace") throw new Error("expected a trace");
		const result = reconcileByTrace(
			{ seq: 4, lifecycle: "executing", nodeId: NODE },
			outcome.trace,
		);
		expect(result.verdict).toBe("agree");
		expect(result.teeEvent).toBe(false);
		expect(result.htilRepeat).toBe(false);
		expect(formatTraceReconciliationLine(result, GRAPH)).toBe(
			`Resume trace reconciliation for graph ${GRAPH}: agree (local seq 4 = trace seq 4, state executing).`,
		);
	});

	test("drift: both seqs and both states on the line, local governs, watermark appended", async () => {
		const answer = traceAnswer(4, "executing");
		const driftSection: TraceDrift = {
			stale: true,
			projectedThroughSeq: 3,
			fsmSeq: 4,
			lagMs: 1200,
		};
		answer.drift = driftSection;
		const { fetchImpl } = scripted(() => toolReply(answer));
		const outcome = await gatewayNodeTrace(GATEWAY, { graphId: GRAPH, nodeId: NODE }, fetchImpl);
		if (outcome.kind !== "trace") throw new Error("expected a trace");
		const result = reconcileByTrace(
			{ seq: 5, lifecycle: "verifying", nodeId: NODE },
			outcome.trace,
		);
		expect(result.verdict).toBe("drift");
		expect(result).toMatchObject({
			localSeq: 5,
			fabricSeq: 4,
			fabricState: "executing",
			teeEvent: true,
			driftCount: 1,
		});
		expect(formatTraceReconciliationLine(result, GRAPH)).toBe(
			`Resume trace reconciliation for graph ${GRAPH}: drift (local seq 5, state verifying; trace seq 4, state executing; local record governs). Fabric projection through seq 3 of FSM seq 4.`,
		);
	});

	test("a state-only disagreement is drift even at the same seq", () => {
		const entry: TraceEntryView = {
			layer: "ultrathink",
			ledgerPos: 0,
			seq: 4,
			seqSpace: "envelope",
			fromState: "planning",
			toState: "executing",
			inferred: false,
		};
		const layers: TraceLayerStatus[] = [
			{ layer: "ultrathink", presence: "present", entries: 1, markers: 0 },
		];
		const trace: NodeTraceView = { graphId: GRAPH, nodeId: NODE, entries: [entry], layers };
		const result = reconcileByTrace({ seq: 4, lifecycle: "verifying", nodeId: NODE }, trace);
		const verdict: TraceVerdict = result.verdict;
		expect(verdict).toBe("drift");
	});

	test("only envelope seq-space entries reconcile: F1 and other layers never merge in", () => {
		const trace: NodeTraceView = {
			graphId: GRAPH,
			nodeId: NODE,
			entries: [
				{
					layer: "ultrathink",
					ledgerPos: 0,
					seq: 4,
					seqSpace: "envelope",
					fromState: "planning",
					toState: "executing",
					inferred: false,
				},
				{
					layer: "swarm",
					ledgerPos: 1,
					seq: 99,
					seqSpace: "f1:swarm.task",
					fromState: "a",
					toState: "b",
					inferred: null,
				},
				{
					layer: "workbook",
					ledgerPos: 2,
					seq: 7,
					seqSpace: "f1:swarm.workbook",
					fromState: "a",
					toState: "complete",
					inferred: null,
				},
			],
			layers: [],
		};
		const result = reconcileByTrace({ seq: 4, lifecycle: "executing", nodeId: NODE }, trace);
		expect(result.verdict).toBe("agree");
		expect(result.fabricSeq).toBe(4);
	});

	test("an inferred latest entry is named on drift", () => {
		const trace: NodeTraceView = {
			graphId: GRAPH,
			nodeId: NODE,
			entries: [
				{
					layer: "ultrathink",
					ledgerPos: 0,
					seq: 2,
					seqSpace: "envelope",
					fromState: "planning",
					toState: "executing",
					inferred: true,
				},
			],
			layers: [],
		};
		const result = reconcileByTrace({ seq: 3, lifecycle: "executing", nodeId: NODE }, trace);
		expect(result.verdict).toBe("drift");
		expect(result.inferred).toBe(true);
		expect(formatTraceReconciliationLine(result, GRAPH)).toContain("inferred projection");
	});

	test("fabric-absent: gateway down, unknown node, and a trace with no ultrathink layer", async () => {
		const local = { seq: 5, lifecycle: "verifying", nodeId: NODE };
		const down = scripted(() => new Response("nope", { status: 503 }));
		const downOutcome = await gatewayNodeTrace(
			GATEWAY,
			{ graphId: GRAPH, nodeId: NODE },
			down.fetchImpl,
		);
		expect(downOutcome.kind).toBe("absent");
		expect(reconcileByTrace(local, "absent").verdict).toBe("fabric-absent");

		const unknown = scripted(() => textReply(`No node ${NODE} in graph ${GRAPH}.`));
		const unknownOutcome = await gatewayNodeTrace(
			GATEWAY,
			{ graphId: GRAPH, nodeId: NODE },
			unknown.fetchImpl,
		);
		expect(unknownOutcome.kind).toBe("absent");

		const empty = traceAnswer(0, "executing");
		empty.entries = [];
		empty.layers[0] = {
			layer: "ultrathink",
			presence: "absent",
			entries: 0,
			markers: 0,
			reason: "no envelope transitions",
		};
		const emptyFetch = scripted(() => toolReply(empty));
		const emptyOutcome = await gatewayNodeTrace(
			GATEWAY,
			{ graphId: GRAPH, nodeId: NODE },
			emptyFetch.fetchImpl,
		);
		if (emptyOutcome.kind !== "trace") throw new Error("expected a trace");
		const result = reconcileByTrace(local, emptyOutcome.trace);
		expect(result.verdict).toBe("fabric-absent");
		expect(formatTraceReconciliationLine(result, GRAPH)).toBe(
			`Resume trace reconciliation for graph ${GRAPH}: fabric-absent (no fabric trace of this loop; local record governs, local seq 5, state verifying).`,
		);
	});
});

describe("repeated drift raises an HTIL bus item (SPE-45190)", () => {
	const driftEntry: TraceEntryView = {
		layer: "ultrathink",
		ledgerPos: 0,
		seq: 4,
		seqSpace: "envelope",
		fromState: "planning",
		toState: "executing",
		inferred: false,
	};
	const driftTrace: NodeTraceView = {
		graphId: GRAPH,
		nodeId: NODE,
		entries: [driftEntry],
		layers: [],
	};
	const local = { seq: 5, lifecycle: "verifying", nodeId: NODE };

	test("the drift item itself: stable id, capped header, local-governs default, non-blocking", () => {
		const item = driftClarification(reconcileByTrace(local, driftTrace, 2), {
			graphId: GRAPH,
			nodeId: NODE,
		});
		expect(item.id).toBe(`resume-drift:${GRAPH}:${NODE}`);
		expect(item.header).toBe("Resume drift");
		expect(item.header.length).toBeLessThanOrEqual(12);
		expect(item.default).toBe("Proceed on local record");
		expect(item.blocking).toBe(false);
		expect(item.question).toContain("seq 5");
		expect(item.question).toContain("seq 4");
	});

	test("the third sighting of the same drift posts one htil_ask with both seqs", async () => {
		const { fetchImpl, sent } = scripted((sent) =>
			sent.body.params?.name === "htil_ask"
				? toolReply({ question_id: "q-drift", deduped: false, status: "open" })
				: toolReply({}),
		);
		// The binding-level path resolves the gateway from config + the
		// DESK_GATEWAY_TOKEN env (the credential store in production).
		const binding = {
			backend: "gateway" as const,
			gateway: { url: GATEWAY.url, seat: GATEWAY.seat, timeoutMs: GATEWAY.timeoutMs },
			fetch: fetchImpl,
		};
		const env = { DESK_GATEWAY_TOKEN: "gw-token" };
		const first = reconcileByTrace(local, driftTrace, 0);
		expect(first.htilRepeat).toBe(false);
		expect(
			await raiseDriftOnBus(
				first,
				{ project: "claude-ultrathink", graphId: GRAPH, nodeId: NODE },
				env,
				binding,
			),
		).toEqual({ ok: false });
		expect(sent).toHaveLength(0);

		const repeated = reconcileByTrace(local, driftTrace, 2);
		expect(repeated.htilRepeat).toBe(true);
		expect(repeated.driftCount).toBe(3);
		const outcome = await raiseDriftOnBus(
			repeated,
			{ project: "claude-ultrathink", graphId: GRAPH, nodeId: NODE },
			env,
			binding,
		);
		expect(outcome.ok).toBe(true);
		const asks = sent.filter((s) => s.body.params?.name === "htil_ask");
		expect(asks).toHaveLength(1);
		const args = asks[0]?.body.params?.arguments ?? {};
		expect(args.header).toBe("Resume drift");
		expect(String(args.question)).toContain("local record is at seq 5");
		expect(String(args.question)).toContain("fabric trace is at seq 4");
		expect(args.question_id).toBe(`resume-drift:${GRAPH}:${NODE}`);
		expect(args.blocking).toBe(false);
	});

	test("agree and fabric-absent never raise", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({}));
		const binding = {
			backend: "gateway" as const,
			gateway: { url: GATEWAY.url, seat: GATEWAY.seat, timeoutMs: GATEWAY.timeoutMs },
			fetch: fetchImpl,
		};
		const envelope = { project: "claude-ultrathink", graphId: GRAPH, nodeId: NODE };
		expect(
			await raiseDriftOnBus(
				reconcileByTrace(local, "absent", 9),
				envelope,
				{ DESK_GATEWAY_TOKEN: "gw-token" },
				binding,
			),
		).toEqual({ ok: false });
		expect(sent).toHaveLength(0);
	});
});
