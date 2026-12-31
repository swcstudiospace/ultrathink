// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Minimal client for the Anda Cognitive Nexus, speaking exactly the KIP 2.0 wire documented in the
 * agent-substrate repo's docs/anda-brain.md §3.5. Never rejects: every failure is a typed AndaResult.
 * Read-only callers and the shadow governance leg use this; nothing here provisions a Space, retries a
 * refusal, or treats a missing Space as anything but the typed `space-refused` outcome.
 */
import { checkServiceUrl } from "../net/safe-url.ts";
import {
	ANDA_API_KEY_ENV,
	ANDA_NEXUS_URL_ENV,
	type AndaResult,
	type KipExecuteRequest,
	type KipOperation,
	type KipOperationResult,
	type KipResponse,
} from "./types.ts";

export interface AndaClientOptions {
	url: string;
	apiKey?: string;
	timeoutMs?: number;
	fetch?: typeof fetch;
	/** Caller cancellation: combined with the per-call timeout, so a cancelled caller never waits on the Nexus. */
	signal?: AbortSignal;
}

export interface AndaClient {
	readonly url: string;
	/** Run one batch of operations in one envelope against `space`. Per-operation failures are the caller's to read. */
	execute(
		space: string,
		operations: KipOperation[],
		opts?: { idempotencyKey?: string; actor?: string },
	): Promise<AndaResult<KipOperationResult[]>>;
	/** META DESCRIBE PRIMER against `space`: the probe that discovers whether the Space is provisioned. */
	describePrimer(space: string): Promise<AndaResult<unknown>>;
}

const DEFAULT_TIMEOUT_MS = 5_000;

/** Escape one interpolated value for a KIP string literal (backslash, quote, CR, LF), as the substrate plane does. */
export function escapeKipField(text: string): string {
	return text
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("\r", "\\r")
		.replaceAll("\n", "\\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A well-formed envelope error: an object with string code and message. Anything else is a bad response. */
function isKipErrorObject(value: unknown): boolean {
	return isRecord(value) && typeof value.code === "string" && typeof value.message === "string";
}

function isKipResponse(body: unknown): body is KipResponse {
	return (
		isRecord(body) &&
		typeof body.kip === "string" &&
		typeof body.status === "string" &&
		Array.isArray(body.results)
	);
}

/** A missing MemorySpace — named in the error message, per §3.5 — is the space being refused. */
export function isSpaceRefusal(error: { code?: string; message?: string } | undefined): boolean {
	return (
		error?.message !== undefined &&
		error.message.startsWith("MemorySpace") &&
		error.message.includes("does not exist")
	);
}

/** The typed failure of one operation result, or null when it settled (succeeded / no_effect). */
export function operationFailure(
	op: KipOperationResult,
): { reason: "space-refused" | "failed"; detail?: string } | null {
	if (op.status === "succeeded" || op.status === "no_effect") return null;
	if (isSpaceRefusal(op.error)) return { reason: "space-refused", detail: op.error?.message };
	return {
		reason: "failed",
		detail: op.error ? `${op.error.code}: ${op.error.message}` : `status ${op.status}`,
	};
}

export function createAndaClient(options: AndaClientOptions): AndaClient {
	const base = options.url.replace(/\/+$/, "");
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const doFetch = options.fetch ?? fetch;
	let nextId = 1;

	async function execute(
		space: string,
		operations: KipOperation[],
		opts: { idempotencyKey?: string; actor?: string } = {},
	): Promise<AndaResult<KipOperationResult[]>> {
		const envelope: KipExecuteRequest["params"] = {
			kip: "2.0",
			space: { id: space },
			execution: {
				mode: "independent",
				...(opts.idempotencyKey === undefined ? {} : { idempotency_key: opts.idempotencyKey }),
			},
			operations,
			...(opts.actor === undefined ? {} : { context: { client: opts.actor } }),
		};
		const request: KipExecuteRequest = {
			jsonrpc: "2.0",
			id: nextId,
			method: "execute_kip",
			params: envelope,
		};
		nextId += 1;
		const budget = AbortSignal.timeout(Math.max(1, timeoutMs));
		const signal = options.signal ? AbortSignal.any([options.signal, budget]) : budget;
		let response: Response;
		try {
			response = await doFetch(`${base}/kip`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
				},
				body: JSON.stringify(request),
				signal,
			});
		} catch (error) {
			const name = error instanceof Error ? error.name : "";
			return {
				ok: false,
				reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network",
			};
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			// A bare HTTP 404 (non-JSON or empty body) is still a missing Space, not a bad response.
			if (response.status === 404)
				return { ok: false, reason: "space-refused", detail: "HTTP 404" };
			return {
				ok: false,
				reason: "bad-response",
				detail: `HTTP ${response.status} with a non-JSON body`,
			};
		}
		if (!isKipResponse(body)) {
			// A missing Space can also arrive as a bare HTTP 404 without a KIP body.
			if (response.status === 404)
				return { ok: false, reason: "space-refused", detail: "HTTP 404" };
			return { ok: false, reason: "bad-response", detail: `HTTP ${response.status}` };
		}
		if (isSpaceRefusal(body.error))
			return { ok: false, reason: "space-refused", detail: body.error?.message };
		if (response.status === 404) {
			const first = body.results[0];
			if (first && isSpaceRefusal(first.error))
				return { ok: false, reason: "space-refused", detail: first.error?.message };
		}
		if (body.error !== undefined && !isKipErrorObject(body.error))
			return { ok: false, reason: "bad-response", detail: "malformed envelope error" };
		for (const op of body.results) {
			if (!isRecord(op) || typeof op.status !== "string")
				return { ok: false, reason: "bad-response", detail: "malformed operation result" };
			if (op.error !== undefined && !isKipErrorObject(op.error))
				return { ok: false, reason: "bad-response", detail: "malformed operation error" };
		}
		// An envelope-level failure (400 failed execution, 409 epistemic refusal, 401/403) is a typed
		// failure even when results ride along: never report a refused envelope as success.
		if (body.error)
			return { ok: false, reason: "failed", detail: `${body.error.code}: ${body.error.message}` };
		if (response.status >= 400 && body.status !== "partial") {
			const first = body.results[0];
			if (first && isSpaceRefusal(first.error))
				return { ok: false, reason: "space-refused", detail: first.error?.message };
			return {
				ok: false,
				reason: "failed",
				detail: first?.error
					? `${first.error.code}: ${first.error.message}`
					: `HTTP ${response.status}`,
			};
		}
		if (body.status === "failed") {
			const first = body.results[0];
			if (first && isSpaceRefusal(first.error))
				return { ok: false, reason: "space-refused", detail: first.error?.message };
			return {
				ok: false,
				reason: "failed",
				detail: first?.error
					? `${first.error.code}: ${first.error.message}`
					: `HTTP ${response.status}`,
			};
		}
		return { ok: true, value: body.results };
	}

	return {
		url: base,
		execute,
		async describePrimer(space: string): Promise<AndaResult<unknown>> {
			const sent = await execute(space, [{ language: "META", command: "DESCRIBE PRIMER" }]);
			if (!sent.ok) return sent;
			const op = sent.value[0];
			if (!op) return { ok: false, reason: "bad-response", detail: "empty results" };
			const failure = operationFailure(op);
			if (failure) return { ok: false, reason: failure.reason, detail: failure.detail };
			return { ok: true, value: op.result };
		},
	};
}

/**
 * Resolve the Nexus client from the environment: `ANDA_NEXUS_URL` unset or blank means absent (no client,
 * no probe). Never throws.
 */
export function resolveAnda(
	env: NodeJS.ProcessEnv,
	deps: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): { state: "absent" } | { state: "ready"; client: AndaClient } {
	const rawUrl = env[ANDA_NEXUS_URL_ENV]?.trim() ?? "";
	if (rawUrl === "") return { state: "absent" };
	// The URL policy every other service client obeys: the API key is only ever borne to a URL that
	// passes it (loopback / tailnet http, or https). A non-conforming URL resolves absent, never a client.
	const checked = checkServiceUrl(rawUrl);
	if (!checked.ok) return { state: "absent" };
	const apiKey = env[ANDA_API_KEY_ENV]?.trim() || undefined;
	return {
		state: "ready",
		client: createAndaClient({
			url: checked.url,
			...(apiKey ? { apiKey } : {}),
			fetch: deps.fetch,
			timeoutMs: deps.timeoutMs,
			signal: deps.signal,
		}),
	};
}
