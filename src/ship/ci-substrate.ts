// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * CI session registration against Agent Substrate (`substrate-mcp`).
 *
 * The real route is `POST <SUBSTRATE_URL>/events` (server.ts in
 * agent-substrate `packages/mcp-server`): it appends one ledger event and
 * answers 202 when stored, 503 when the ledger refused the row. Registration
 * is the `session.start` event kind and expiry is `session.end`, both from
 * Substrate's closed `EVENT_KINDS` vocabulary (`types.ts`), keyed on
 * `session_id: "ci:<runId>"` so close addresses the same session register
 * opened — no session id is returned, held, or needed back.
 *
 * Fail-open by contract: every failure (no URL, bad URL, HTTP error, timeout,
 * network throw, token-shaped error text) resolves to
 * `{ registered: false, reason }` with a typed reason. This module never
 * throws and never blocks or fails a CI review/fix run. The optional
 * `SUBSTRATE_TOKEN` bearer is sent only as the `Authorization` header and is
 * redacted from every reason string.
 */
import { redactSecrets } from "../redact.ts";

/** Env var naming the Substrate base URL (`POST <url>/events`). Absent means: never contacted. */
export const SUBSTRATE_URL_ENV = "SUBSTRATE_URL";

/** Env var naming the optional Substrate bearer token. Sent only as a header; redacted from errors. */
export const SUBSTRATE_TOKEN_ENV = "SUBSTRATE_TOKEN";

/** Per-request budget for a registration/expiry post. */
export const CI_SUBSTRATE_TIMEOUT_MS = 5_000;

/** The minimal fetch response shape this module reads: status plus an optional cancellable body. */
export interface CiSubstrateFetchResponse {
	ok: boolean;
	status: number;
	body?: { cancel(): Promise<unknown> } | null;
}

export interface CiSubstrateFetchInit {
	method: string;
	headers: Record<string, string>;
	body: string;
	signal: AbortSignal;
	redirect?: string;
}

/** Injected fetch seam; the global `fetch` by default. */
export type CiSubstrateFetchFn = (
	url: string,
	init: CiSubstrateFetchInit,
) => Promise<CiSubstrateFetchResponse>;

export interface RegisterCiSessionInput {
	/** Substrate base URL. Falls back to `env[SUBSTRATE_URL]` (`process.env` by default). */
	url?: string;
	/** Env read for `SUBSTRATE_URL` / `SUBSTRATE_TOKEN`; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	repo: string;
	prNumber: number;
	headSha: string;
	runId: string;
	fetchFn?: CiSubstrateFetchFn;
	/** Clock for the event payload timestamp; defaults to `new Date()`. */
	now?: Date | number;
	/** Per-request timeout; defaults to {@link CI_SUBSTRATE_TIMEOUT_MS}. */
	timeoutMs?: number;
}

export interface CiSessionResult {
	registered: boolean;
	reason?: string;
}

export interface CloseCiSessionResult {
	closed: boolean;
	reason?: string;
}

/** The deterministic substrate `session_id` for one CI run: `ci:<runId>`. */
export function ciSessionId(runId: string): string {
	return `ci:${runId}`;
}

/** Register (start) the short-lived CI session on Substrate. Fail-open; see the module header. */
export async function registerCiSession(input: RegisterCiSessionInput): Promise<CiSessionResult> {
	const result = await postSessionEvent(input, "session.start", "started");
	return result.ok ? { registered: true } : { registered: false, reason: result.reason };
}

/** Best-effort expiry of the CI session register opened. Fail-open; see the module header. */
export async function closeCiSession(input: RegisterCiSessionInput): Promise<CloseCiSessionResult> {
	const result = await postSessionEvent(input, "session.end", "ended");
	return result.ok ? { closed: true } : { closed: false, reason: result.reason };
}

type PostOutcome = { ok: true } | { ok: false; reason: string };

async function postSessionEvent(
	input: RegisterCiSessionInput,
	kind: "session.start" | "session.end",
	verb: "started" | "ended",
): Promise<PostOutcome> {
	const env = input.env ?? process.env;
	// Resolved before any try so the redaction below can name it.
	const token = env[SUBSTRATE_TOKEN_ENV]?.trim() || undefined;
	try {
		const rawBase = (input.url ?? env[SUBSTRATE_URL_ENV])?.trim() ?? "";
		if (rawBase === "") return { ok: false, reason: "no-substrate-url" };
		const base = normaliseBase(rawBase);
		if (base === null) return { ok: false, reason: "invalid-substrate-url" };
		const now = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (token) headers.authorization = `Bearer ${token}`;
		const body = {
			kind,
			summary:
				kind === "session.start"
					? `ultrathink CI session for ${input.repo}#${input.prNumber} @ ${input.headSha.slice(0, 12)} (run ${input.runId})`
					: `ultrathink CI session for ${input.repo}#${input.prNumber} @ ${input.headSha.slice(0, 12)} (run ${input.runId}) ${verb}`,
			// No `surface`: the /events route attributes it (token surface, else
			// its default) — see src/substrate/surface.ts (D-06). The caller
			// identity rides in the payload instead, like the prime-agent host.
			session_id: ciSessionId(input.runId),
			repo: input.repo,
			payload: {
				ultrathink_ci: true,
				host: "ultrathink-ci",
				pr_number: input.prNumber,
				head_sha: input.headSha,
				run_id: input.runId,
				...(kind === "session.start"
					? { registered_at: now.toISOString() }
					: { ended_at: now.toISOString() }),
			},
		};
		const doFetch = input.fetchFn ?? (fetch as unknown as CiSubstrateFetchFn);
		const response = await doFetch(`${base}/events`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(input.timeoutMs ?? CI_SUBSTRATE_TIMEOUT_MS),
			redirect: "error",
		});
		// The reply body is never read: cancelling it releases the connection (same posture as emitEvent).
		await response.body?.cancel?.().catch(() => undefined);
		return response.ok ? { ok: true } : { ok: false, reason: `substrate-http-${response.status}` };
	} catch (cause) {
		if (isTimeout(cause)) return { ok: false, reason: "substrate-timeout" };
		const message = cause instanceof Error ? cause.message : String(cause);
		return {
			ok: false,
			reason: `substrate-request-failed: ${redactSecrets(message, ...(token ? [token] : [])).slice(0, 200)}`,
		};
	}
}

/**
 * Normalise a substrate base URL: trim trailing slashes, require http(s),
 * and refuse credentials in the URL (a bearer must never ride to a URL that
 * already names a password). Returns null when unusable.
 */
function normaliseBase(raw: string): string | null {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username !== "" || parsed.password !== "") return null;
		return raw.replace(/\/+$/, "");
	} catch {
		return null;
	}
}

function isTimeout(cause: unknown): boolean {
	if (!(cause instanceof Error)) return false;
	return cause.name === "TimeoutError" || cause.name === "AbortError";
}
