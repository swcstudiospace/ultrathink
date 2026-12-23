// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plane webhook receiver core (design: wave2-design.md §6). This module is transport-free:
 * the hosted service mounts it at `POST /plane/webhooks` in W4. Everything security-shaped
 * lives here so the mount is a shell: raw-body HMAC-SHA256 verification with a constant-time
 * compare before any parsing, `event_id` idempotency, and mirroring as drift input for the
 * reconciler — Plane-side changes are never written back automatically (no loops).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** The event subset v1 mirrors (§6.2); anything else is acknowledged and ignored. */
export const MIRRORED_EVENTS: ReadonlySet<string> = new Set([
	"project.created",
	"project.updated",
	"project.archived",
	"project.deleted",
	"workitem.created",
	"workitem.updated",
	"workitem.archived",
	"workitem.deleted",
	"workitem.dependency.created",
	"workitem.dependency.deleted",
	"workitem.relation.created",
	"workitem.relation.deleted",
]);

/** One mirrored event: the DriftEventLog-shaped entry the reconciler consumes (§6.2). */
export interface PlaneMirrorEntry {
	eventId: string;
	deliveryId?: string;
	event: string;
	entityType: string;
	entityId: string;
	/** The entity's external id when it is one of ours; deletes carry it in previous_attributes. */
	entityExternalId?: string;
	planeStateGroup?: string;
	/** True when the change matches our own last outbound write: not drift (§6.2). */
	echo: boolean;
	receivedAt: number;
}

/** The dedupe store seam: `seen` + `record` over Plane `event_id`s (stable across retries). */
export interface PlaneEventDeduper {
	seen(eventId: string): boolean;
	record(eventId: string): void;
}

/** In-memory deduper for one receiver process; a persistent store implements the same seam. */
export function createMemoryDeduper(): PlaneEventDeduper {
	const ids = new Set<string>();
	return {
		seen: (eventId) => ids.has(eventId),
		record: (eventId) => {
			ids.add(eventId);
		},
	};
}

function toBytes(rawBody: string | Uint8Array): Uint8Array {
	return typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
}

/**
 * HMAC-SHA256 hex of the raw body bytes with the webhook secret, constant-time compared
 * against the `X-Plane-Signature` header. Any shape mismatch is simply invalid.
 */
export function planeSignatureValid(
	rawBody: string | Uint8Array,
	signature: string | undefined,
	secret: string,
): boolean {
	if (!signature || !secret) return false;
	const expected = createHmac("sha256", secret).update(toBytes(rawBody)).digest("hex");
	const given = signature.trim().toLowerCase();
	if (given.length !== expected.length) return false;
	return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

export interface PlaneWebhookInput {
	rawBody: string | Uint8Array;
	/** The `X-Plane-Signature` header value. */
	signature: string | undefined;
	secret: string;
	deduper: PlaneEventDeduper;
	/** Marks entries that echo our own outbound writes; default: nothing is an echo. */
	isEcho?: (entry: PlaneMirrorEntry) => boolean;
	now?: () => number;
}

export interface PlaneWebhookOutcome {
	/** The HTTP status the mount answers: 401 bad signature, 400 bad payload, 200 otherwise. */
	status: 200 | 400 | 401;
	/** The mirror entry, when the event was accepted and mirrored. */
	entry?: PlaneMirrorEntry;
	/** True when the delivery was a retry of an already-seen event_id: 200, no side effects. */
	duplicate?: boolean;
	/** True when the event is outside the mirrored subset: 200, acknowledged, ignored. */
	ignored?: boolean;
	reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, name: string): string | undefined {
	const value = record[name];
	return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Verifies, dedupes and mirrors one delivery (§6.2), in that order: a bad signature is
 * refused before the body is parsed or logged; a redelivery of a seen `event_id` is a
 * side-effect-free 200; deletes take their external id from `previous_attributes`.
 */
export function handlePlaneWebhook(input: PlaneWebhookInput): PlaneWebhookOutcome {
	if (!planeSignatureValid(input.rawBody, input.signature, input.secret)) {
		return { status: 401, reason: "invalid signature" };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(toBytes(input.rawBody))) as unknown;
	} catch {
		return { status: 400, reason: "unparseable body" };
	}
	if (!isRecord(payload)) return { status: 400, reason: "payload is not an object" };
	if (payload.version !== "v2") {
		return { status: 400, reason: "payload is not a v2 webhook delivery" };
	}
	const eventId = stringField(payload, "event_id");
	const event = stringField(payload, "event");
	const entityId = stringField(payload, "entity_id");
	if (!eventId || !event || !entityId) {
		return { status: 400, reason: "payload is missing event_id, event or entity_id" };
	}
	if (input.deduper.seen(eventId)) return { status: 200, duplicate: true };
	input.deduper.record(eventId);
	if (!MIRRORED_EVENTS.has(event)) return { status: 200, ignored: true };
	const data = isRecord(payload.data) ? payload.data : {};
	const previous = isRecord(payload.previous_attributes) ? payload.previous_attributes : {};
	const externalId = stringField(data, "external_id") ?? stringField(previous, "external_id");
	const stateGroup = stringField(data, "state_group");
	const entry: PlaneMirrorEntry = {
		eventId,
		...(stringField(payload, "delivery_id")
			? { deliveryId: stringField(payload, "delivery_id") }
			: {}),
		event,
		entityType: stringField(payload, "entity_type") ?? "",
		entityId,
		...(externalId ? { entityExternalId: externalId } : {}),
		...(stateGroup ? { planeStateGroup: stateGroup } : {}),
		echo: false,
		receivedAt: (input.now ?? Date.now)(),
	};
	entry.echo = input.isEcho?.(entry) ?? false;
	return { status: 200, entry };
}
