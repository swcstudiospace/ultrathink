// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Versioned Swarm wire contract — the shapes this repo's pool/adapter expect
 * on the dispatch relationship, pinned at a wire version. Required fields are
 * drawn from agent-swarm's real schema files (`swarm/schemas/*.v1.json`,
 * vendored as conformance fixtures under `src/swarm/fixtures/` with a
 * source+date manifest, refreshed by `scripts/refresh-swarm-fixtures.ts`,
 * never hand-edited). A peer offering an unknown major version refuses typed
 * at session start — never shape-guessing mid-run.
 */
import { createHash } from "node:crypto";

/** Wire shapes on the dispatch relationship. */
export type WireShapeKey = "dispatch" | "ingest" | "gate" | "handover";

/** One shape of the wire: its required fields and where they came from. */
interface WireShapeSpec {
	key: WireShapeKey;
	/** Source file in the wire's home repo (agent-swarm), relative to its root. */
	source: string;
	requiredFields: readonly string[];
}

/** The pinned contract: wire version plus the four shapes. */
export interface WireContract {
	version: string;
	shapes: Readonly<Record<WireShapeKey, WireShapeSpec>>;
}

/**
 * Pinned wire contract at version 1.0. Shapes map onto agent-swarm's schemas:
 * dispatch = `swarm.event.v1` (a task-carrying event), ingest =
 * `swarm.live.v1` (a live snapshot), gate = `swarm.tool.v1` (the tool gate
 * contract), handover = `swarm.handover.v1` (agent-to-agent handover).
 */
export const WIRE_CONTRACT: WireContract = {
	version: "1.0",
	shapes: {
		dispatch: {
			key: "dispatch",
			source: "swarm/schemas/swarm.event.v1.json",
			requiredFields: ["ts", "type", "source", "correlation_id", "task_id", "payload", "msg_id"],
		},
		ingest: {
			key: "ingest",
			source: "swarm/schemas/swarm.live.v1.json",
			requiredFields: ["schema", "correlation_id", "seq", "updated_wall", "swarm", "runs"],
		},
		gate: {
			key: "gate",
			source: "swarm/schemas/tool.contract.v1.json",
			requiredFields: [
				"name",
				"owner",
				"purpose",
				"input_schema",
				"output_schema",
				"errors",
				"timeout_s",
				"idempotency",
				"permitted_callers",
				"entrypoint",
				"handler",
				"examples",
			],
		},
		handover: {
			key: "handover",
			source: "swarm/schemas/handover.v1.json",
			requiredFields: [
				"schema_version",
				"handover_id",
				"correlation_id",
				"task_id",
				"from_agent",
				"to_agent",
				"created_wall",
				"goal",
				"completed",
				"remaining",
				"decisions",
				"artifacts",
				"open_questions",
				"blockers",
				"constraints",
				"verification",
				"summarized",
				"bytes",
			],
		},
	},
};

/** Wire versions this build speaks; peers on another major refuse at start. */
export const SUPPORTED_WIRE_VERSIONS: readonly string[] = ["1.0"];
/** The negotiated default when a peer names no wire version. */
export const CURRENT_WIRE_VERSION = WIRE_CONTRACT.version;

/** Typed refusal for a wire version this build cannot speak. */
interface WireVersionRefusal {
	code: "WIRE_VERSION_UNSUPPORTED";
	wireVersion: string;
	supported: readonly string[];
	reason: string;
}

/** Result of wire version negotiation. */
export type WireVersionCheck =
	| { ok: true; wireVersion: string }
	| { ok: false; refusal: WireVersionRefusal };

/** Typed error thrown when wire version negotiation refuses at session start. */
class WireVersionError extends Error {
	readonly refusal: WireVersionRefusal;
	constructor(refusal: WireVersionRefusal) {
		super(`wire version ${refusal.wireVersion} refused: ${refusal.reason}`);
		this.name = "WireVersionError";
		this.refusal = refusal;
	}
}

/**
 * Validate a peer-offered wire version against `supported`: the major must
 * match a supported major (minor differences within a major are compatible).
 * Malformed versions and unknown majors refuse typed — the caller refuses at
 * session start, never degrading into shape-guessing mid-run.
 */
export function validateWireVersion(
	wireVersion: string,
	supported: readonly string[] = SUPPORTED_WIRE_VERSIONS,
): WireVersionCheck {
	const refuse = (reason: string): WireVersionCheck => ({
		ok: false,
		refusal: { code: "WIRE_VERSION_UNSUPPORTED", wireVersion, supported, reason },
	});
	const match = /^(\d+)\.(\d+)$/.exec(wireVersion);
	if (!match) return refuse(`malformed wire version (expected "major.minor")`);
	const major = Number(match[1]);
	const offeredMinor = Number(match[2]);
	const sameMajor = supported.filter((v) => Number(v.split(".")[0]) === major);
	if (sameMajor.length === 0) {
		return refuse(
			`unknown major version ${major}; supported majors: ${[...new Set(supported.map((v) => v.split(".")[0]))].join(", ")}`,
		);
	}
	// Negotiate down to the highest supported minor within the major.
	const negotiatedMinor = Math.min(
		offeredMinor,
		Math.max(...sameMajor.map((v) => Number(v.split(".")[1]))),
	);
	return { ok: true, wireVersion: `${major}.${negotiatedMinor}` };
}

/**
 * Resolve the wire version at session start: an absent peer version means the
 * pinned contract version; a present one goes through
 * {@link validateWireVersion}. Throws {@link WireVersionError} on refusal —
 * callers invoke this at startup, once, before any shape traffic.
 */
function resolveStartupWireVersion(peerWireVersion?: string): string {
	if (peerWireVersion === undefined) return CURRENT_WIRE_VERSION;
	const check = validateWireVersion(peerWireVersion);
	if (!check.ok) throw new WireVersionError(check.refusal);
	return check.wireVersion;
}

/** One-line startup output naming the negotiated wire version. */
export function wireStartupLine(peerWireVersion?: string): string {
	return `swarm wire v${resolveStartupWireVersion(peerWireVersion)}`;
}

/**
 * Deterministic idempotency key for a unit id: the hex SHA-256 of the unit
 * id. The same unit always yields the same key, so an ambient graph commit
 * carrying it replays as a no-op with the same receipt.
 */
export function idempotencyKeyFor(unitId: string): string {
	if (!unitId) throw new Error("idempotencyKeyFor: unitId is required");
	return createHash("sha256").update(unitId).digest("hex");
}

/** Dispatch receipt: the proof a unit was committed on a wire version. */
export interface DispatchReceipt {
	wireVersion: string;
	idempotencyKey: string;
	unitId: string;
}

/**
 * Build the dispatch receipt for one committed unit. A version this build
 * cannot speak throws {@link WireVersionError} instead of stamping a receipt
 * for a wire it does not understand.
 */
export function newDispatchReceipt(
	unitId: string,
	wireVersion: string = CURRENT_WIRE_VERSION,
): DispatchReceipt {
	const check = validateWireVersion(wireVersion);
	if (!check.ok) throw new WireVersionError(check.refusal);
	return { wireVersion: check.wireVersion, idempotencyKey: idempotencyKeyFor(unitId), unitId };
}

/**
 * Required fields of `shape` missing from `value` (empty when conformant).
 * A non-record value misses every required field.
 */
export function validateShape(shape: WireShapeKey, value: unknown): readonly string[] {
	const required = WIRE_CONTRACT.shapes[shape].requiredFields;
	if (typeof value !== "object" || value === null) return required;
	const record = value as Record<string, unknown>;
	return required.filter((field) => !(field in record));
}
