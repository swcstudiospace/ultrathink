// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Wire types for the Anda Cognitive Nexus (KIP 2.0 over HTTP), as documented in the agent-substrate repo's
 * docs/anda-brain.md §3.5 (the verified wire; the first assumed dialect was rejected by the real server).
 * Imports nothing, so every layer can depend on it.
 *
 * Wire facts: `POST {ANDA_NEXUS_URL}/kip` carries a JSON-RPC `execute_kip` whose `params` is the KIP 2.0
 * envelope itself — `kip: "2.0"`, the Space at envelope level (`space: {id: "sub-<surface>"}`), `execution`
 * (`mode: "independent"`; a write also carries `idempotency_key`), `operations[]` (each `{language, command}`
 * with the language declared: KQL reads, KML mutates, META introspects) and the actor as `context.client`
 * on a write. The response body is the bare KIP response `{kip, status, results[]}` on every HTTP status:
 * 200 succeeded, 207 partial, 400 failed execution, 404 a missing Space or element, 409 an epistemic
 * refusal. A committed write's result carries a `receipt` whose `tx_id` is `<space>#<seq>`. Spaces are
 * host-provisioned: a call against an unprovisioned Space is refused and reported as `space-refused`.
 */

export type KipLanguage = "KQL" | "KML" | "META";

export interface KipOperation {
	language: KipLanguage;
	command: string;
}

export interface KipRequestEnvelope {
	kip: "2.0";
	space?: { id: string };
	execution: { mode: "independent"; idempotency_key?: string };
	operations: KipOperation[];
	context?: { client: string };
	options?: { dry_run?: boolean };
}

export interface KipExecuteRequest {
	jsonrpc: "2.0";
	id: number;
	method: "execute_kip";
	params: KipRequestEnvelope;
}

export interface KipErrorObject {
	code: string;
	category?: string;
	message: string;
}

export interface KipOperationResult {
	status: string;
	result?: unknown;
	error?: KipErrorObject;
	receipt?: { tx_id?: string };
}

export interface KipResponse {
	kip: string;
	status: string;
	results: KipOperationResult[];
	error?: KipErrorObject;
}

/** Closed failure reasons for a Nexus call; `space-refused` is a legitimate typed outcome, never a crash. */
export type AndaReason = "space-refused" | "failed" | "timeout" | "network" | "bad-response";

export type AndaResult<T> =
	{ ok: true; value: T } | { ok: false; reason: AndaReason; detail?: string };

/** The ultrathink surface's Space, host-provisioned (or not — refusal is reported, never repaired here). */
export const ANDA_SPACE = "sub-ultrathink";
/** Base-URL env name; unset on the ultrathink side means the governance leg is absent, not failed. */
export const ANDA_NEXUS_URL_ENV = "ANDA_NEXUS_URL";
/** Optional credential env name; presented only as an Authorization bearer, never logged or returned. */
export const ANDA_API_KEY_ENV = "ANDA_API_KEY";
