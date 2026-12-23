// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * The hosted Plane webhook receiver: `POST /plane/webhooks` (design: wave2-design.md §6).
 *
 * This module is the mount the W3 receiver core (`src/mcp/plane/webhook.ts`) was built for:
 * it reads the exact request bytes, hands them to the core — HMAC verification before any
 * parsing, `event_id` dedupe, drift-only mirroring — and persists what the core accepts.
 * The dedupe record and the mirror append commit in one store transaction, so a storage
 * failure leaves nothing recorded, answers 500, and Plane's retry is processed fresh.
 * Nothing here ever writes back to Plane: Plane-side changes surface as reconciler drift.
 */
import {
	type PlaneEventDeduper,
	type PlaneMirrorEntry,
	handlePlaneWebhook,
} from "../../../src/mcp/plane/webhook.ts";
import type { Store } from "../store/store.ts";

export interface PlaneWebhookRouteDeps {
	/** The webhook signing secret (PLANE_WEBHOOK_SECRET); never logged or echoed. */
	secret: string;
	store: Store;
	/** The service body cap; a delivery past it is refused before anything is read. */
	maxBodyBytes: number;
	now?: () => number;
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

type RawBodyRead = { ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413 };

/**
 * The exact request bytes, capped as the router's JSON reader caps its bodies: a declared
 * length over the cap is refused before anything is read, and the read stops at the cap.
 * The signature is computed over these bytes, so nothing is decoded or re-encoded here.
 */
async function readRawBody(req: Request, maxBytes: number): Promise<RawBodyRead> {
	const declared = req.headers.get("content-length");
	if (declared !== null && Number(declared) > maxBytes) return { ok: false, status: 413 };
	if (req.body === null) return { ok: true, bytes: new Uint8Array(0) };
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				return { ok: false, status: 413 };
			}
			chunks.push(value);
		}
	} catch {
		// reason: an aborted or broken stream yields no trustworthy bytes; the delivery is refused.
		return { ok: false, status: 400 };
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes };
}

/**
 * The echo test (§6.2): an incoming event echoes our own outbound write when the store holds
 * a write for the entity's external id and, for state-bearing events, the group the event
 * reports is the group we last wrote. Deletes are never echoes — the adapter never deletes —
 * and an entity we never wrote is never an echo. The reconciler's snapshot sweep stays
 * authoritative; an echo mark only keeps the mirror from drifting against ourselves.
 */
function isEcho(store: Store): (entry: PlaneMirrorEntry) => boolean {
	return (entry) => {
		if (entry.entityExternalId === undefined) return false;
		if (entry.event.endsWith(".deleted")) return false;
		const last = store.latestPlaneOutboundWrite(entry.entityExternalId);
		if (last === null) return false;
		if (entry.planeStateGroup !== undefined) return last.stateGroup === entry.planeStateGroup;
		return true;
	};
}

/**
 * Builds the route handler. The router mounts it only when a webhook secret is configured;
 * unconfigured, the path answers 503 from the router and nothing is recorded here.
 */
export function createPlaneWebhookHandler(
	deps: PlaneWebhookRouteDeps,
): (req: Request) => Promise<Response> {
	const now = deps.now ?? Date.now;
	return async (req) => {
		const read = await readRawBody(req, deps.maxBodyBytes);
		if (!read.ok) {
			return json(read.status, {
				error: read.status === 413 ? "body_too_large" : "invalid_body",
			});
		}
		// The core calls `record` only after the signature verifies and the payload parses.
		// The record is buffered here and committed together with the mirror append in one
		// store transaction, so the pair lands whole or not at all (§6.2).
		let pendingEventId: string | undefined;
		const deduper: PlaneEventDeduper = {
			seen: (eventId) => pendingEventId === eventId || deps.store.seenPlaneEvent(eventId),
			record: (eventId) => {
				pendingEventId = eventId;
			},
		};
		const outcome = handlePlaneWebhook({
			rawBody: read.bytes,
			signature: req.headers.get("x-plane-signature") ?? undefined,
			secret: deps.secret,
			deduper,
			isEcho: isEcho(deps.store),
			now,
		});
		if (outcome.status === 401) return json(401, { error: "invalid_signature" });
		if (outcome.status === 400) return json(400, { error: "invalid_payload" });
		if (pendingEventId !== undefined) {
			try {
				deps.store.recordPlaneDelivery({
					eventId: pendingEventId,
					receivedAt: outcome.entry?.receivedAt ?? now(),
					...(outcome.entry ? { entry: outcome.entry } : {}),
				});
			} catch {
				// reason: a transient local failure must be a retryable 500, never a 200 that
				// loses the event; nothing was recorded, so the retry is processed fresh.
				return json(500, { error: "persistence_unavailable" });
			}
		}
		return json(200, {
			ok: true,
			...(outcome.duplicate ? { duplicate: true } : {}),
			...(outcome.ignored ? { ignored: true } : {}),
		});
	};
}
