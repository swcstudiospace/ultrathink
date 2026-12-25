// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryDeduper, handlePlaneWebhook, planeSignatureValid } from "./webhook.ts";

const SECRET = "whsec_test_secret";

function fixture(name: string): string {
	return readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
}

function sign(body: string, secret = SECRET): string {
	return createHmac("sha256", secret).update(body).digest("hex");
}

describe("planeSignatureValid (§6.1)", () => {
	test("accepts the correct HMAC and rejects a one-byte tamper and a wrong secret", () => {
		const body = fixture("webhook-workitem-updated.json");
		expect(planeSignatureValid(body, sign(body), SECRET)).toBe(true);
		expect(planeSignatureValid(`${body} `, sign(body), SECRET)).toBe(false);
		expect(planeSignatureValid(body, sign(body, "another-secret"), SECRET)).toBe(false);
		expect(planeSignatureValid(body, undefined, SECRET)).toBe(false);
		expect(planeSignatureValid(body, sign(body), "")).toBe(false);
	});
});

describe("handlePlaneWebhook (§6.2)", () => {
	test("a valid delivery mirrors with the external id and state group from data", () => {
		const body = fixture("webhook-workitem-updated.json");
		const outcome = handlePlaneWebhook({
			rawBody: body,
			signature: sign(body),
			secret: SECRET,
			deduper: createMemoryDeduper(),
			now: () => 123,
		});
		expect(outcome.status).toBe(200);
		expect(outcome.entry?.eventId).toBe("evt-0001");
		expect(outcome.entry?.entityExternalId).toBe("ut:graph:g-abc");
		expect(outcome.entry?.planeStateGroup).toBe("started");
		expect(outcome.entry?.echo).toBe(false);
		expect(outcome.entry?.receivedAt).toBe(123);
	});

	test("a bad signature is a 401 with no entry — the body is never parsed into the mirror", () => {
		const body = fixture("webhook-workitem-updated.json");
		const outcome = handlePlaneWebhook({
			rawBody: body,
			signature: "deadbeef",
			secret: SECRET,
			deduper: createMemoryDeduper(),
		});
		expect(outcome.status).toBe(401);
		expect(outcome.entry).toBeUndefined();
	});

	test("a replayed event_id is deduped: 200, duplicate, no second entry", () => {
		const body = fixture("webhook-workitem-updated.json");
		const deduper = createMemoryDeduper();
		const first = handlePlaneWebhook({
			rawBody: body,
			signature: sign(body),
			secret: SECRET,
			deduper,
		});
		const second = handlePlaneWebhook({
			rawBody: body,
			signature: sign(body),
			secret: SECRET,
			deduper,
		});
		expect(first.entry).toBeDefined();
		expect(second.status).toBe(200);
		expect(second.duplicate).toBe(true);
		expect(second.entry).toBeUndefined();
	});

	test("a delete arrives with empty data: the external id comes from previous_attributes", () => {
		const body = fixture("webhook-workitem-deleted.json");
		const outcome = handlePlaneWebhook({
			rawBody: body,
			signature: sign(body),
			secret: SECRET,
			deduper: createMemoryDeduper(),
		});
		expect(outcome.status).toBe(200);
		expect(outcome.entry?.event).toBe("workitem.deleted");
		expect(outcome.entry?.entityExternalId).toBe("ut:graph:g-abc");
	});

	test("a non-v2 payload is a 400, and an unmirrored event is acknowledged and ignored", () => {
		const v1 = JSON.stringify({
			version: "v1",
			event_id: "evt-x",
			event: "workitem.updated",
			entity_id: "item-1",
			data: {},
		});
		expect(
			handlePlaneWebhook({
				rawBody: v1,
				signature: sign(v1),
				secret: SECRET,
				deduper: createMemoryDeduper(),
			}).status,
		).toBe(400);
		const other = JSON.stringify({
			version: "v2",
			event_id: "evt-y",
			event: "comment.created",
			entity_type: "comment",
			entity_id: "c-1",
			data: {},
		});
		const outcome = handlePlaneWebhook({
			rawBody: other,
			signature: sign(other),
			secret: SECRET,
			deduper: createMemoryDeduper(),
		});
		expect(outcome.status).toBe(200);
		expect(outcome.ignored).toBe(true);
		expect(outcome.entry).toBeUndefined();
	});
});
