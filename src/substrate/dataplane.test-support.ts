// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** A fake Substrate for the data plane tests: records `/events` bodies and answers `dataplane_query` calls. */
import { isRecord } from "../shared.ts";

export const DATAPLANE_ENV = {
	ULTRATHINK_DATAPLANE: "1",
	SUBSTRATE_URL: "https://substrate.example",
	SUBSTRATE_TOKEN: "test-token",
};

export interface FakeSubstrate {
	fetch: typeof fetch;
	/** `/events` bodies, in order. */
	events: Record<string, unknown>[];
	/** `"<feature> <query>"` of every query, in order. */
	queries: string[];
	/** The arguments of every `dataplane_act` call. */
	acts: Record<string, unknown>[];
	/** The reported events of one action. */
	reported(action: string): Record<string, unknown>[];
}

const CLEAR: Record<string, unknown> = {
	"CF-ULTRATHINK-06 for-plan": { overlaps: [], detectionMisses: 0 },
	"CF-ULTRATHINK-02 dispatch": { allowed: true, wave: 1, basis: "gate" },
	"CF-ULTRATHINK-10 node": { blocked: false, status: "checked" },
	"CF-ULTRATHINK-12 fence": { allowed: true, fence: 0 },
	"CF-ULTRATHINK-14 closure": { closable: true, open: [], recallFailures: 0 },
	"CF-ULTRATHINK-15 closure": { closable: true, open: [] },
};

/**
 * `answers` overrides a query's result or an action's record (`"<feature> <action>"`); `null` makes the server
 * unreachable for it and `false` refuses an action.
 */
export function fakeSubstrate(answers: Record<string, unknown> = {}): FakeSubstrate {
	const events: Record<string, unknown>[] = [];
	const queries: string[] = [];
	const acts: Record<string, unknown>[] = [];
	const respond = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (String(url).endsWith("/events")) {
			events.push(body);
			return new Response("{}", { status: 202 });
		}
		const params = body.params as {
			name: string;
			arguments: { feature: string; query?: string; action?: string; key?: string };
		};
		const respondWith = (outcome: unknown): Response => {
			const reply = {
				jsonrpc: "2.0",
				id: 1,
				result: { content: [{ type: "text", text: JSON.stringify(outcome) }] },
			};
			return new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		};
		if (params.name === "graph_register") return respondWith({});
		const { feature, query, action, key } = params.arguments;
		if (params.name === "dataplane_act") {
			acts.push(params.arguments);
			const name = `${feature} ${action}`;
			const record =
				name in answers
					? answers[name]
					: {
							key: key ?? `${feature}|${acts.length}`,
							state: feature === "CF-ULTRATHINK-09" ? "intended" : "moved",
						};
			if (record === null) throw new Error("unreachable");
			return respondWith(
				record === false ? { ok: false, code: "dataplane.forbidden" } : { ok: true, record },
			);
		}
		const name = `${feature} ${query}`;
		queries.push(name);
		const result = name in answers ? answers[name] : CLEAR[name];
		if (result === null) throw new Error("unreachable");
		return respondWith({ ok: true, result });
	};
	return {
		fetch: respond as typeof fetch,
		events,
		queries,
		acts,
		reported: (action) =>
			events.filter((event) => isRecord(event.payload) && event.payload.action === action),
	};
}
