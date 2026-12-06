// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import {
	HTIL_ANSWER_ACTION,
	answerOnBus,
	askOnBus,
	busShapeFingerprint,
	fetchBusQueue,
	gatewayBusAnswer,
	gatewayBusAsk,
	gatewayBusInheritanceProposal,
	gatewayBusQueue,
	normaliseBusShapeText,
	orderBusQueue,
	proposeBusInheritance,
	type BusExpiredItem,
	type BusQueue,
	type BusQueueItem,
} from "./bus.ts";
import { resolveInheritance } from "./shape.ts";
import type { Clarification } from "./types.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";

const GATEWAY: ResolvedGateway = {
	url: "https://gateway.example/desk",
	seat: "lead",
	token: "gw-token",
	tokenSource: "DESK_GATEWAY_TOKEN",
	timeoutMs: 8_000,
};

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

function clarification(overrides: Partial<Clarification> = {}): Clarification {
	return {
		id: "q-1",
		header: "Scope",
		question: "Ship the migration first?",
		why: "The rollout order changes the risk.",
		options: [{ label: "Yes" }, { label: "No" }],
		blocking: true,
		...overrides,
	};
}

describe("bus shape fingerprint", () => {
	// Vectors computed independently from SB-4's published algorithm
	// (normalise, sorted labels, canonical JSON, SHA-256) - the client must
	// reproduce them byte for byte or cross-project dedup never collides.
	test("matches the pinned SB-4 vectors", () => {
		expect(
			busShapeFingerprint({
				header: "Scope",
				question: "Ship the migration first?",
				options: [{ label: "Yes" }, { label: "No" }],
			}),
		).toBe("4574e9560056bbfc7fdcedaed5cf00f4d3b8917af0b04f117cc5e0e6f8891a0a");
		expect(busShapeFingerprint({ header: "Data", question: "Delete the legacy table?" })).toBe(
			"3c568047154fe4c80c11f131a6f42616223a5047b63b72d25da3c2359b04cba9",
		);
		expect(
			busShapeFingerprint({
				header: "Budget",
				question: "Extend the budget by 20 percent!",
				options: [{ label: "Extend" }, { label: "Cut scope" }, { label: "Stop" }],
			}),
		).toBe("93532d575d8fb3594c13b42e4ebacdc21c8ed270c24cbedb976100e8d5b9aaa7");
	});

	test("collapses case, whitespace, trailing punctuation and option order", () => {
		const variant = busShapeFingerprint({
			header: "  SCOPE ",
			question: "  Ship   the migration first",
			options: [{ label: "No" }, { label: "yes" }],
		});
		expect(variant).toBe("4574e9560056bbfc7fdcedaed5cf00f4d3b8917af0b04f117cc5e0e6f8891a0a");
	});

	test("the header is part of the shape; why-text and default are not", () => {
		const base = clarification();
		const otherHeader = busShapeFingerprint({ ...base, header: "Timing" });
		expect(otherHeader).not.toBe(busShapeFingerprint(base));
		// busShapeFingerprint reads only header/question/options, so two
		// Clarifications differing in why/default share a bus shape.
		const a = busShapeFingerprint(clarification({ why: "one reason", default: "Yes" }));
		const b = busShapeFingerprint(clarification({ why: "another", default: "No" }));
		expect(a).toBe(b);
	});

	test("normaliseBusShapeText mirrors SB-4", () => {
		expect(normaliseBusShapeText("  Ship   It NOW?! ")).toBe("ship it now");
		expect(normaliseBusShapeText("Wait...")).toBe("wait");
	});
});

describe("bus ask / answer", () => {
	test("ask publishes the Clarification unchanged in shape, with the envelope", async () => {
		const { fetchImpl, sent } = scripted(() =>
			toolReply({
				question_id: "q-1",
				deduped: true,
				status: "open",
				severity: "normal",
				due_at: "2026-12-10T00:00:00.000Z",
				fingerprint: busShapeFingerprint(clarification()),
				askers: 2,
			}),
		);
		const outcome = await gatewayBusAsk(
			GATEWAY,
			clarification(),
			{ project: "claude-ultrathink", graphId: "ut-aaaaaaaa-12345678", nodeId: "n-3" },
			fetchImpl,
		);
		expect(sent[0]?.body.params?.name).toBe("htil_ask");
		expect(sent[0]?.body.params?.arguments).toEqual({
			project: "claude-ultrathink",
			graph_id: "ut-aaaaaaaa-12345678",
			question_id: "q-1",
			header: "Scope",
			question: "Ship the migration first?",
			blocking: true,
			node_id: "n-3",
			why: "The rollout order changes the risk.",
			options: [{ label: "Yes" }, { label: "No" }],
		});
		expect(outcome).toEqual({
			ok: true,
			questionId: "q-1",
			deduped: true,
			fingerprint: busShapeFingerprint(clarification()),
			status: "open",
			dueAt: "2026-12-10T00:00:00.000Z",
		});
	});

	test("ask fails open on a transport failure", async () => {
		const { fetchImpl } = scripted(() => new Response("down", { status: 503 }));
		const outcome = await gatewayBusAsk(
			GATEWAY,
			clarification(),
			{ project: "p", graphId: "g" },
			fetchImpl,
		);
		expect(outcome).toEqual({ ok: false });
	});

	test("answer posts to htil_answer", async () => {
		const { fetchImpl, sent } = scripted(() =>
			toolReply({
				question_id: "q-1",
				status: "answered",
				answered_at: "2026-12-07T00:00:00.000Z",
			}),
		);
		const outcome = await gatewayBusAnswer(
			GATEWAY,
			{ questionId: "q-1", answer: "Yes", answeredBy: "operator" },
			fetchImpl,
		);
		expect(sent[0]?.body.params?.name).toBe("htil_answer");
		expect(sent[0]?.body.params?.arguments).toEqual({
			question_id: "q-1",
			answer: "Yes",
			answered_by: "operator",
		});
		expect(outcome).toEqual({ ok: true });
	});

	test("binding-level calls are absent without a gateway binding", async () => {
		expect(await askOnBus(clarification(), { project: "p", graphId: "g" }, {}, undefined)).toEqual({
			ok: false,
		});
		expect(await fetchBusQueue({}, {}, undefined)).toEqual({ ok: false });
		expect(await answerOnBus({ questionId: "q-1", answer: "Yes" }, {}, undefined)).toEqual({
			ok: false,
		});
		expect(await proposeBusInheritance(clarification(), {}, undefined)).toEqual({
			inherit: false,
		});
	});
});

describe("bus queue", () => {
	test("queue parses items, expired findings and counts", async () => {
		const { fetchImpl, sent } = scripted(() =>
			toolReply({
				counts: { open: 2, answered: 5, expired: 1 },
				items: [
					{
						question_id: "q-9",
						header: "Data",
						question: "Delete the legacy table?",
						project: "agent-realm",
						graph_id: "ut-bbbbbbbb-12345678",
						node_id: null,
						severity: "high",
						burn: "breached",
						wait_ms: 90_000_000,
						due_at: "2026-12-06T00:00:00.000Z",
						expiry: "overdue",
						askers: 3,
					},
					{ note: "no question id (dropped)" },
				],
				expired: [
					{
						question_id: "q-2",
						header: "Scope",
						project: "agent-swarm",
						graph_id: "ut-cccccccc-12345678",
						due_at: "2026-12-05T00:00:00.000Z",
						expired_at: "2026-12-06T00:00:00.000Z",
						expired_age_ms: 86_400_000,
					},
				],
			}),
		);
		const outcome = await gatewayBusQueue(GATEWAY, { project: "agent-realm" }, fetchImpl);
		expect(sent[0]?.body.params?.name).toBe("htil_queue");
		expect(sent[0]?.body.params?.arguments).toEqual({ project: "agent-realm" });
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const queue: BusQueue = outcome.queue;
		expect(queue.counts).toEqual({ open: 2, answered: 5, expired: 1 });
		expect(outcome.queue.items).toHaveLength(1);
		expect(outcome.queue.items[0]).toEqual({
			questionId: "q-9",
			header: "Data",
			question: "Delete the legacy table?",
			project: "agent-realm",
			graphId: "ut-bbbbbbbb-12345678",
			nodeId: undefined,
			severity: "high",
			burn: "breached",
			waitMs: 90_000_000,
			dueAt: "2026-12-06T00:00:00.000Z",
			expiry: "overdue",
			askers: 3,
		});
		const expired: BusExpiredItem[] = queue.expired;
		expect(expired[0]?.expiredAgeMs).toBe(86_400_000);
	});

	test("orderBusQueue: breached first, longest wait inside a status, input unmutated", () => {
		const item = (burn: string, waitMs?: number): BusQueueItem => ({
			questionId: `${burn}-${waitMs ?? "x"}`,
			header: "H",
			question: "Q?",
			project: "p",
			graphId: "g",
			severity: "normal",
			burn,
			waitMs,
			dueAt: "2026-12-10T00:00:00.000Z",
			askers: 1,
		});
		const input = [
			item("healthy", 100),
			item("breached", 50),
			item("not-due", 999),
			item("breached", 200),
			item("approaching", 10),
			item("unknown"),
		];
		const ordered = orderBusQueue(input);
		expect(ordered.map((entry) => entry.questionId)).toEqual([
			"breached-200",
			"breached-50",
			"approaching-10",
			"unknown-x",
			"healthy-100",
			"not-due-999",
		]);
		expect(input[0]?.questionId).toBe("healthy-100");
	});
});

describe("cross-project inherited answers", () => {
	test("an answer event from another project proposes its answer for the same shape", async () => {
		const fingerprint = busShapeFingerprint(clarification());
		const { fetchImpl, sent } = scripted(() =>
			toolReply({
				count: 2,
				events: [
					{
						kind: "note",
						payload: {
							action: HTIL_ANSWER_ACTION,
							question_id: "q-77",
							fingerprint,
							project: "agent-realm",
							graph_id: "ut-bbbbbbbb-12345678",
							answer: "Yes",
							answered_by: "operator",
						},
					},
					{
						kind: "note",
						payload: { action: "loop.htil.ask", fingerprint, project: "agent-realm" },
					},
				],
			}),
		);
		const proposal = await gatewayBusInheritanceProposal(GATEWAY, clarification(), fetchImpl);
		expect(sent[0]?.body.params?.name).toBe("events_query");
		expect(proposal).toEqual({
			inherit: true,
			priorAnswer: "Yes",
			sourceProject: "agent-realm",
			questionId: "q-77",
			shapeFingerprint: fingerprint,
		});
		// The proposal is confirm-or-override through the pipeline's own
		// discipline, never applied silently.
		if (!proposal.inherit) return;
		expect(resolveInheritance({ inherit: true, priorAnswer: proposal.priorAnswer }, true)).toEqual({
			inherited: true,
			answer: "Yes",
		});
		expect(
			resolveInheritance({ inherit: true, priorAnswer: proposal.priorAnswer }, false, "No"),
		).toEqual({ inherited: false, answer: "No" });
	});

	test("no matching answer event, no proposal", async () => {
		const { fetchImpl } = scripted(() =>
			toolReply({
				count: 1,
				events: [
					{
						kind: "note",
						payload: {
							action: HTIL_ANSWER_ACTION,
							fingerprint: "0".repeat(64),
							project: "agent-realm",
							answer: "Yes",
						},
					},
				],
			}),
		);
		expect(await gatewayBusInheritanceProposal(GATEWAY, clarification(), fetchImpl)).toEqual({
			inherit: false,
		});
	});

	test("high-impact classes never even look up an inheritance", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ count: 0, events: [] }));
		const proposal = await gatewayBusInheritanceProposal(
			GATEWAY,
			clarification({ impactClass: "ship" }),
			fetchImpl,
		);
		expect(proposal).toEqual({ inherit: false });
		expect(sent).toHaveLength(0);
	});
});
