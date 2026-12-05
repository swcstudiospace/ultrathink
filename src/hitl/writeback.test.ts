// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { orderByBurn } from "./burn.ts";
import { proposeInheritance, resolveInheritance, shapeFingerprint } from "./shape.ts";
import { recordAnswerWriteBack, WRITEBACK_KIND } from "./writeback.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { policyVersionOf } from "../recall/ledger-adapters.ts";
import { defaultRecallPolicy } from "../recall/policy.ts";
import { buildProvenance } from "../recall/provenance.ts";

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

function scripted(handler: (sent: Sent) => Response): {
	fetchImpl: typeof fetch;
	sent: Sent[];
} {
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

describe("recordAnswerWriteBack", () => {
	test("emits the loop-writeback call shape through desk_event_emit", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ ok: true }));
		const outcome = await recordAnswerWriteBack(
			GATEWAY,
			{
				graphId: GRAPH,
				nodeId: "node-7",
				question: "Which database?",
				answer: "Postgres",
				provenance: "jev",
			},
			fetchImpl,
		);
		expect(outcome).toEqual({ kind: "written" });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body.params?.name).toBe("desk_event_emit");
		const args = sent[0]?.body.params?.arguments ?? {};
		expect(args.kind).toBe(WRITEBACK_KIND);
		expect(args.graph_id).toBe(GRAPH);
		const payload = args.payload as Record<string, unknown>;
		expect(payload.node_id).toBe("node-7");
		expect(payload.question).toBe("Which database?");
		expect(payload.answer).toBe("Postgres");
		expect(payload.provenance).toBe("jev");
		expect(payload.shape_fingerprint).toBe(shapeFingerprint({ question: "Which database?" }));
	});

	test("a write-back carries the U1 recall provenance and the policy version into the fabric payload", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply({ ok: true }));
		const provenance = buildProvenance([
			{ source: "knowledge", state: "ok", items: 3 },
			{ source: "hindsight", state: "timeout", items: 0 },
		]);
		const outcome = await recordAnswerWriteBack(
			GATEWAY,
			{
				graphId: GRAPH,
				nodeId: "node-7",
				question: "Which database?",
				answer: "Postgres",
				provenance: "jev",
				recallProvenance: provenance,
				policyVersion: policyVersionOf(defaultRecallPolicy()),
			},
			fetchImpl,
		);
		expect(outcome).toEqual({ kind: "written" });
		expect(sent).toHaveLength(1);
		const args = sent[0]?.body.params?.arguments ?? {};
		const payload = args.payload as Record<string, unknown>;
		expect(payload.provenance).toBe("jev");
		expect(payload.recall_provenance).toEqual(provenance);
		expect(payload.policy_version).toBe(policyVersionOf(defaultRecallPolicy()));
	});

	test("failing open: no gateway, rejected emit, and non-participating provenance are typed absent", async () => {
		expect(
			await recordAnswerWriteBack(undefined, {
				graphId: GRAPH,
				nodeId: "n",
				question: "Q?",
				answer: "A",
			}),
		).toEqual({ kind: "absent" });

		const failed = scripted(() => toolReply({ ok: false }));
		expect(
			await recordAnswerWriteBack(
				GATEWAY,
				{ graphId: GRAPH, nodeId: "n", question: "Q?", answer: "A" },
				failed.fetchImpl,
			),
		).toEqual({ kind: "absent" });

		const throwing = scripted(() => {
			throw new Error("down");
		});
		expect(
			await recordAnswerWriteBack(
				GATEWAY,
				{ graphId: GRAPH, nodeId: "n", question: "Q?", answer: "A" },
				throwing.fetchImpl,
			),
		).toEqual({ kind: "absent" });
		expect(throwing.sent).toHaveLength(1);

		const { fetchImpl, sent } = scripted(() => toolReply({ ok: true }));
		expect(
			await recordAnswerWriteBack(
				GATEWAY,
				{ graphId: GRAPH, nodeId: "n", question: "Q?", answer: "A", provenance: "human" },
				fetchImpl,
			),
		).toEqual({ kind: "absent" });
		expect(sent).toHaveLength(0);
	});

	test("acceptance blueprint: a multi-node fixture shows confirmed inheritance, burn-cited ordering and write-back", async () => {
		const shape = {
			question: "Which database should we use?",
			options: [{ label: "Postgres" }, { label: "SQLite" }],
			impactClass: "plan",
			blocking: true,
		};
		const proposal = proposeInheritance(shape, [
			{
				nodeId: "node-1",
				answer: "Postgres",
				question: shape.question,
				options: shape.options,
				impactClass: "plan",
				blocking: true,
				provenance: "default",
			},
		]);
		const resolution = resolveInheritance(proposal, true);
		expect(resolution).toEqual({ inherited: true, answer: "Postgres" });

		const queue = orderByBurn(
			[
				{ id: "node-2", burn: 1.25, createdAt: 200 },
				{ id: "node-3", burn: 3.5, createdAt: 300 },
			],
			(item) => item.burn,
		);
		expect(queue.map((item) => item.id)).toEqual(["node-3", "node-2"]);

		const { fetchImpl } = scripted(() => toolReply({ ok: true }));
		const outcome = await recordAnswerWriteBack(
			GATEWAY,
			{
				graphId: GRAPH,
				nodeId: "node-2",
				question: shape.question,
				answer: resolution.answer ?? "",
				provenance: "jev",
				shapeFingerprint: shapeFingerprint(shape),
			},
			fetchImpl,
		);
		expect(outcome).toEqual({ kind: "written" });
	});
});
