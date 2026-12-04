// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { evidenceStatus } from "./evidence.ts";
import type { ResolvedGateway } from "./settings.ts";
import {
	ciReceipts,
	evidenceBlocksShip,
	evidenceSection,
	withEvidence,
	type CiPrState,
} from "../completion-report.ts";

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

interface Sent {
	body: { params?: { name?: string; arguments?: Record<string, unknown> } };
}

function scripted(handler: (sent: Sent) => Response): { fetchImpl: typeof fetch; sent: Sent[] } {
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

function anchoredPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		events: 42,
		hourly_root: ROOT,
		anchor_state: "anchored",
		verdict: { ok: true, at: NOW_ISO },
		...overrides,
	};
}

describe("gateway evidenceStatus", () => {
	test("parses the anchored fixture: root, state and verdict carried through", async () => {
		const { fetchImpl, sent } = scripted(() => toolReply(anchoredPayload()));
		const status = await evidenceStatus(GATEWAY, { graphId: GRAPH, now: fixedNow }, fetchImpl);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body.params?.name).toBe("desk_evidence_status");
		expect(sent[0]?.body.params?.arguments).toEqual({ graph_id: GRAPH });
		expect(status).toEqual({
			events: 42,
			hourlyRoot: ROOT,
			anchorState: "anchored",
			verdict: { ok: true, at: NOW_ISO },
			readAt: NOW_ISO,
		});
	});

	test("reports pending and not-yet as themselves, without inventing an anchored state", async () => {
		const pending = scripted(() =>
			toolReply({ events: 42, hourly_root: ROOT, anchor_state: "pending" }),
		);
		const pendingStatus = await evidenceStatus(
			GATEWAY,
			{ graphId: GRAPH, now: fixedNow },
			pending.fetchImpl,
		);
		expect(pendingStatus.verdict).toBeUndefined();
		expect(pendingStatus.anchorState).toBe("pending");
		expect(pendingStatus.hourlyRoot).toBe(ROOT);
		expect(pendingStatus.events).toBe(42);

		const notYet = scripted(() => toolReply({ events: 5, anchor_state: "not-yet" }));
		const notYetStatus = await evidenceStatus(
			GATEWAY,
			{ graphId: GRAPH, now: fixedNow },
			notYet.fetchImpl,
		);
		expect(notYetStatus.anchorState).toBe("not-yet");
		expect(notYetStatus.hourlyRoot).toBeUndefined();
		expect(notYetStatus.verdict).toBeUndefined();
	});

	test("carries a FAILED verification through so the caller can block on it", async () => {
		const { fetchImpl } = scripted(() =>
			toolReply(anchoredPayload({ verdict: { ok: false, at: NOW_ISO } })),
		);
		const status = await evidenceStatus(GATEWAY, { graphId: GRAPH, now: fixedNow }, fetchImpl);
		expect(status.verdict).toEqual({ ok: false, at: NOW_ISO });
	});

	test("fail-open: a gateway failure reads as unreachable, never as a thrown call or a fabricated position", async () => {
		const { fetchImpl } = scripted(() => new Response("no", { status: 503 }));
		const status = await evidenceStatus(GATEWAY, { graphId: GRAPH, now: fixedNow }, fetchImpl);
		expect(status).toEqual({ events: 0, anchorState: "unreachable", readAt: NOW_ISO });
	});

	test("fail-open without fetching: an aborted signal or an invalid graph id reads as unreachable", async () => {
		let calls = 0;
		const counting = (async () => {
			calls++;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof fetch;
		const aborted = await evidenceStatus(
			GATEWAY,
			{ graphId: GRAPH, signal: AbortSignal.abort(), now: fixedNow },
			counting,
		);
		expect(aborted.anchorState).toBe("unreachable");
		const invalid = await evidenceStatus(
			GATEWAY,
			{ graphId: "not-a-graph", now: fixedNow },
			counting,
		);
		expect(invalid.anchorState).toBe("unreachable");
		expect(calls).toBe(0);
	});
});

describe("evidenceSection", () => {
	test("anchored fixture: the report cites the root + the verdict, fresh and unblocked", async () => {
		const { fetchImpl } = scripted(() => toolReply(anchoredPayload()));
		const status = await evidenceStatus(GATEWAY, { graphId: GRAPH, now: fixedNow }, fetchImpl);
		const report = evidenceSection(status, { now: NOW });
		expect(report.anchorState).toBe("anchored");
		expect(report.hourlyRoot).toBe(ROOT);
		expect(report.verdict).toEqual({ ok: true, at: NOW_ISO });
		expect(report.eventsCount).toBe(42);
		expect(report.fetchFresh).toEqual({ readAt: NOW_ISO, ageMs: 0 });
		expect(report.blocked).toBe(false);
		expect(evidenceBlocksShip(report)).toBe(false);
	});

	test("pending fixture: reported as pending and ships on it", () => {
		const report = evidenceSection(
			{ events: 7, hourlyRoot: ROOT, anchorState: "pending", readAt: NOW_ISO },
			{ now: NOW },
		);
		expect(report.anchorState).toBe("pending");
		expect(report.blocked).toBe(false);
		expect(evidenceBlocksShip(report)).toBe(false);
	});

	test("not-yet fixture: reported honestly without a root, and ships", () => {
		const report = evidenceSection(
			{ events: 3, anchorState: "not-yet", readAt: NOW_ISO },
			{ now: NOW },
		);
		expect(report.anchorState).toBe("not-yet");
		expect(report.hourlyRoot).toBeUndefined();
		expect(report.blocked).toBe(false);
	});

	test("failed-verification fixture: blocks; the HTIL override path records its reason", () => {
		const failed = evidenceSection(
			{
				events: 42,
				hourlyRoot: ROOT,
				anchorState: "anchored",
				verdict: { ok: false, at: NOW_ISO },
				readAt: NOW_ISO,
			},
			{ now: NOW },
		);
		expect(failed.blocked).toBe(true);
		expect(evidenceBlocksShip(failed)).toBe(true);

		const overridden = evidenceSection(
			{
				events: 42,
				hourlyRoot: ROOT,
				anchorState: "anchored",
				verdict: { ok: false, at: NOW_ISO },
				readAt: NOW_ISO,
			},
			{
				now: NOW,
				htilOverride: {
					reason: "anchor devnet unreachable; ledger diff reviewed by hand",
					at: NOW_ISO,
				},
			},
		);
		expect(overridden.blocked).toBe(false);
		expect(evidenceBlocksShip(overridden)).toBe(false);
		expect(overridden.htilOverride).toEqual({
			reason: "anchor devnet unreachable; ledger diff reviewed by hand",
			at: NOW_ISO,
		});
	});

	test("an override with no reason is not recorded and does not unblock", () => {
		const report = evidenceSection(
			{
				events: 42,
				hourlyRoot: ROOT,
				anchorState: "anchored",
				verdict: { ok: false, at: NOW_ISO },
				readAt: NOW_ISO,
			},
			{ now: NOW, htilOverride: { reason: "   ", at: NOW_ISO } },
		);
		expect(report.blocked).toBe(true);
		expect(report.htilOverride).toBeUndefined();
	});

	test("unreachable fixture: honest about the fabric, no verdict, ships", () => {
		const report = evidenceSection(
			{ events: 0, anchorState: "unreachable", readAt: NOW_ISO },
			{ now: NOW },
		);
		expect(report.anchorState).toBe("unreachable");
		expect(report.verdict).toBeUndefined();
		expect(report.blocked).toBe(false);
		expect(report.eventsCount).toBe(0);
	});

	test("fetchFresh measures staleness against the injected clock", () => {
		const report = evidenceSection(
			{ events: 1, anchorState: "pending", readAt: new Date(NOW - 5_000).toISOString() },
			{ now: NOW },
		);
		expect(report.fetchFresh).toEqual({
			readAt: new Date(NOW - 5_000).toISOString(),
			ageMs: 5_000,
		});
	});
});

describe("ciReceipts", () => {
	test("reads each PR's CI state at report time through the injected reader", () => {
		const states = new Map<number, CiPrState>([
			[
				101,
				{
					checks: "passing",
					state: "OPEN",
					headSha: "abc123",
					url: "https://github.com/o/r/pull/101",
				},
			],
			[
				102,
				{
					checks: "failing",
					state: "OPEN",
					headSha: "def456",
					url: "https://github.com/o/r/pull/102",
				},
			],
			[
				103,
				{
					checks: "pending",
					state: "OPEN",
					headSha: "789000",
					url: "https://github.com/o/r/pull/103",
				},
			],
		]);
		const read: number[] = [];
		const receipts = ciReceipts(
			[101, 102, 103],
			(number) => {
				read.push(number);
				return states.get(number);
			},
			{ now: NOW },
		);
		expect(read).toEqual([101, 102, 103]);
		expect(receipts).toEqual([
			{
				number: 101,
				state: "OPEN",
				headSha: "abc123",
				url: "https://github.com/o/r/pull/101",
				checks: "passing",
				readAt: NOW_ISO,
			},
			{
				number: 102,
				state: "OPEN",
				headSha: "def456",
				url: "https://github.com/o/r/pull/102",
				checks: "failing",
				readAt: NOW_ISO,
			},
			{
				number: 103,
				state: "OPEN",
				headSha: "789000",
				url: "https://github.com/o/r/pull/103",
				checks: "pending",
				readAt: NOW_ISO,
			},
		]);
	});

	test("an unreadable or failed read is a checks:none receipt, never a fabricated passing state", () => {
		const receipts = ciReceipts(
			[404, 500],
			(number) => {
				if (number === 500) throw new Error("gh blew up");
				return undefined;
			},
			{ now: NOW },
		);
		expect(receipts).toEqual([
			{ number: 404, checks: "none", readAt: NOW_ISO },
			{ number: 500, checks: "none", readAt: NOW_ISO },
		]);
	});

	test("invalid PR numbers are not read", () => {
		const read: number[] = [];
		const receipts = ciReceipts([0, -1, 1.5], (number) => {
			read.push(number);
			return { checks: "passing" };
		});
		expect(read).toEqual([]);
		expect(receipts).toEqual([]);
	});
});

describe("withEvidence", () => {
	test("wires the evidence section into a completion report additively", () => {
		const evidence = evidenceSection(
			{
				events: 42,
				hourlyRoot: ROOT,
				anchorState: "anchored",
				verdict: { ok: true, at: NOW_ISO },
				readAt: NOW_ISO,
			},
			{ now: NOW },
		);
		const plain = { attempts: 2, httpStatus: 429 };
		const wired = withEvidence(plain, evidence, [
			{ number: 101, checks: "passing", readAt: NOW_ISO },
		]);
		expect(plain).not.toHaveProperty("evidence");
		expect(wired).toMatchObject({
			attempts: 2,
			httpStatus: 429,
			evidence: { hourlyRoot: ROOT, anchorState: "anchored" },
		});
		expect(wired.ciReceipts).toEqual([{ number: 101, checks: "passing", readAt: NOW_ISO }]);
	});
});
