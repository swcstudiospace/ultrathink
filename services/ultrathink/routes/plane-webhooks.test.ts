// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Store, openStore } from "../store/store.ts";
import { createPlaneWebhookHandler } from "./plane-webhooks.ts";
import { PEER, closeHarnesses, harness } from "./test-harness.ts";

const SECRET = "whsec_route_test_secret";
const URL = "https://ultrathink.test/plane/webhooks";

function fixture(name: string): string {
	return readFileSync(join(import.meta.dir, "../../../src/mcp/plane/fixtures", name), "utf8");
}

function sign(body: string, secret = SECRET): string {
	return createHmac("sha256", secret).update(body).digest("hex");
}

function delivery(body: string, signature?: string): Request {
	return new Request(URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(signature === undefined ? {} : { "x-plane-signature": signature }),
		},
		body,
	});
}

function configured() {
	return harness({ config: { planeWebhookSecret: SECRET } });
}

afterAll(() => {
	closeHarnesses();
});

describe("POST /plane/webhooks (§6)", () => {
	test("a valid delivery is mirrored into the store and answered 200", async () => {
		const h = configured();
		const body = fixture("webhook-workitem-updated.json");
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(200);
		const mirror = h.store.listPlaneMirror(10);
		expect(mirror).toHaveLength(1);
		expect(mirror[0]?.entityExternalId).toBe("ut:graph:g-abc");
		expect(mirror[0]?.planeStateGroup).toBe("started");
		expect(mirror[0]?.echo).toBe(false);
		expect(h.store.seenPlaneEvent("evt-0001")).toBe(true);
	});

	test("a replayed delivery is a duplicate: 200, no second mirror entry", async () => {
		const h = configured();
		const body = fixture("webhook-workitem-updated.json");
		await h.app.handle(delivery(body, sign(body)), PEER);
		const replay = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(replay.status).toBe(200);
		expect(await replay.json()).toEqual({ ok: true, duplicate: true });
		expect(h.store.listPlaneMirror(10)).toHaveLength(1);
	});

	test("a bad signature is refused 401 and records nothing; the same event_id still processes when it arrives signed", async () => {
		const h = configured();
		const body = fixture("webhook-workitem-updated.json");
		const refused = await h.app.handle(delivery(body, "deadbeef"), PEER);
		expect(refused.status).toBe(401);
		expect(h.store.listPlaneMirror(10)).toHaveLength(0);
		expect(h.store.seenPlaneEvent("evt-0001")).toBe(false);
		const accepted = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(accepted.status).toBe(200);
		expect(h.store.listPlaneMirror(10)).toHaveLength(1);
	});

	test("a bad signature on an unparseable body is still a 401, never a 400: verification precedes parsing", async () => {
		const h = configured();
		const res = await h.app.handle(delivery("{not json", "deadbeef"), PEER);
		expect(res.status).toBe(401);
	});

	test("a signed non-v2 payload is a 400 and records nothing", async () => {
		const h = configured();
		const body = JSON.stringify({
			version: "v1",
			event_id: "evt-x",
			event: "workitem.updated",
			entity_id: "e1",
		});
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(400);
		expect(h.store.seenPlaneEvent("evt-x")).toBe(false);
	});

	test("an unmirrored event is acknowledged and ignored, but its event_id is deduped", async () => {
		const h = configured();
		const body = JSON.stringify({
			version: "v2",
			delivery_id: "d-1",
			event_id: "evt-comment",
			entity_id: "c1",
			entity_type: "workitem_comment",
			event: "workitem.comment.created",
			webhook_id: "w1",
			workspace_id: "ws1",
			data: {},
			previous_attributes: {},
		});
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, ignored: true });
		expect(h.store.listPlaneMirror(10)).toHaveLength(0);
		const replay = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(await replay.json()).toEqual({ ok: true, duplicate: true });
	});

	test("a delete takes its external id from previous_attributes", async () => {
		const h = configured();
		const body = fixture("webhook-workitem-deleted.json");
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(200);
		const mirror = h.store.listPlaneMirror(10);
		expect(mirror).toHaveLength(1);
		expect(mirror[0]?.event).toBe("workitem.deleted");
		expect(mirror[0]?.entityExternalId).toBe("ut:graph:g-abc");
	});

	test("an event matching our last outbound write is marked as an echo; a different group is not", async () => {
		const h = configured();
		h.store.recordPlaneOutboundWrite({
			externalId: "ut:graph:g-abc",
			stateGroup: "started",
			at: 1,
		});
		const body = fixture("webhook-workitem-updated.json");
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(200);
		expect(h.store.listPlaneMirror(10)[0]?.echo).toBe(true);
	});

	test("an event whose group differs from our last write is drift, not an echo", async () => {
		const h = configured();
		h.store.recordPlaneOutboundWrite({
			externalId: "ut:graph:g-abc",
			stateGroup: "completed",
			at: 1,
		});
		const body = fixture("webhook-workitem-updated.json");
		await h.app.handle(delivery(body, sign(body)), PEER);
		expect(h.store.listPlaneMirror(10)[0]?.echo).toBe(false);
	});

	test("without a configured secret the route answers 503 and records nothing", async () => {
		const h = harness();
		const body = fixture("webhook-workitem-updated.json");
		const res = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(res.status).toBe(503);
		expect(h.store.listPlaneMirror(10)).toHaveLength(0);
	});

	test("the route is POST-only", async () => {
		const h = configured();
		const res = await h.app.handle(new Request(URL), PEER);
		expect(res.status).toBe(405);
	});

	test("the dedupe record survives a store reopen: the store is persistent (§6.2)", async () => {
		const h = configured();
		const body = fixture("webhook-workitem-updated.json");
		await h.app.handle(delivery(body, sign(body)), PEER);
		const reopened = openStore(h.config.dbPath);
		try {
			expect(reopened.seenPlaneEvent("evt-0001")).toBe(true);
			expect(reopened.listPlaneMirror(10)).toHaveLength(1);
		} finally {
			reopened.close();
		}
	});

	test("a storage failure answers 500 and records nothing, so the retry is processed fresh", async () => {
		const h = configured();
		const failing: Store = {
			...h.store,
			recordPlaneDelivery: () => {
				throw new Error("disk gone");
			},
		};
		const handler = createPlaneWebhookHandler({
			secret: SECRET,
			store: failing,
			maxBodyBytes: 65536,
		});
		const body = fixture("webhook-workitem-updated.json");
		const res = await handler(delivery(body, sign(body)));
		expect(res.status).toBe(500);
		expect(h.store.seenPlaneEvent("evt-0001")).toBe(false);
		const retry = await h.app.handle(delivery(body, sign(body)), PEER);
		expect(retry.status).toBe(200);
		expect(h.store.listPlaneMirror(10)).toHaveLength(1);
	});
});
