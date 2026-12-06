// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Fetch-only embedding client for the Mac Mini Substrate endpoint (ADR-0023).
 *
 * The endpoint is a network dependency, not a bundled capability: `ULTRATHINK_SUBSTRATE_EMBED_URL`
 * is required and fail-closed (unset, blank, or unparseable throws EmbedConfigError naming the
 * variable; there is no default URL and a silent no-op is never returned). Auth follows the Substrate
 * convention: the caller's bearer credential sent as `Authorization: Bearer <token>`, the same header
 * scheme as the desk gateway, and no new secret kind is introduced. Every failure is a typed error
 * (config/auth/network/timeout/shape) whose message runs through `redactSecrets` with the token as
 * an exact secret, so logging an error message never leaks credential bytes.
 *
 * Model id: `ULTRATHINK_SUBSTRATE_EMBED_MODEL` sets the request default. When it is unset the request
 * omits `model` and the server default applies (server-advertised fallback); the reply's `model`, when
 * a string, is returned so the caller can record it with the index state (ADR-0024) and invalidate
 * stale vectors on a model change instead of mixing vector spaces.
 *
 * Batching and retry live here: one POST per `embedBatch` call with a per-request timeout, and bounded
 * retries on transient failures only (transport errors, timeouts, HTTP 408/429/5xx). HTTP 401/403 is
 * EmbedAuthError, other 4xx is EmbedShapeError, and malformed payloads are EmbedShapeError; none of
 * those retry. `onInvocation` fires once per HTTP attempt for future budget accounting.
 */
import { redactSecrets } from "../redact.ts";
import { isRecord } from "../shared.ts";

/** Required endpoint env: unset or blank means embedding is unavailable, never defaulted. */
export const EMBED_URL_ENV = "ULTRATHINK_SUBSTRATE_EMBED_URL";
/** Optional model-id env: unset means the request omits `model` and the server default applies. */
export const EMBED_MODEL_ENV = "ULTRATHINK_SUBSTRATE_EMBED_MODEL";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_BATCH = 256;
/** Error-detail cap, matching the gateway's redacted-reason budget. */
const MAX_DETAIL = 200;
/** Statuses worth one more attempt: rate-limit, no-response/timeout, and server errors. */
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** The subset of a fetch Response the embedder consumes. */
interface EmbedResponse {
	status: number;
	text: () => Promise<string>;
}

/** The init subset a POST needs. */
interface EmbedRequestInit {
	headers?: Record<string, string>;
	method?: string;
	body?: string;
	signal?: AbortSignal;
}

/**
 * Minimal fetch seam: the subset of fetch the embedder consumes. Mirrors the KbFetch
 * seam in `./lifecycle.ts`, extended with the method/body/signal a POST needs.
 * Tests inject a fake; production wraps the global fetch.
 */
export type EmbedFetch = (url: string, init?: EmbedRequestInit) => Promise<EmbedResponse>;

/** `ULTRATHINK_SUBSTRATE_EMBED_URL` is missing, blank, or unparseable. Names the variable. */
export class EmbedConfigError extends Error {
	readonly variable: string;
	constructor(variable: string, reason: string) {
		super(`embed endpoint misconfigured: ${variable} ${reason}`);
		this.name = "EmbedConfigError";
		this.variable = variable;
	}
}

/** The endpoint rejected the credential (HTTP 401/403). Never carries the token. */
export class EmbedAuthError extends Error {
	readonly status: number;
	readonly url: string;
	constructor(status: number, url: string, detail: string) {
		super(`embed request unauthorized (HTTP ${status}) for ${url}: ${detail}`);
		this.name = "EmbedAuthError";
		this.status = status;
		this.url = url;
	}
}

/** The transport failed or the endpoint stayed 5xx/429 past the retry budget. Never carries the token. */
export class EmbedNetworkError extends Error {
	readonly url: string;
	constructor(url: string, detail: string) {
		super(`embed request failed for ${url}: ${detail}`);
		this.name = "EmbedNetworkError";
		this.url = url;
	}
}

/** One request exceeded its time budget on every attempt. Never carries the token. */
export class EmbedTimeoutError extends Error {
	readonly url: string;
	readonly timeoutMs: number;
	constructor(url: string, timeoutMs: number) {
		super(`embed request timed out after ${timeoutMs}ms for ${url}`);
		this.name = "EmbedTimeoutError";
		this.url = url;
		this.timeoutMs = timeoutMs;
	}
}

/** The batch or the server payload has the wrong shape. Never carries the token. */
export class EmbedShapeError extends Error {
	readonly url: string;
	constructor(url: string, detail: string) {
		super(`embed request/response shape invalid for ${url}: ${detail}`);
		this.name = "EmbedShapeError";
		this.url = url;
	}
}

/** A retryable failure inside one `embedBatch` call; converted to a typed error when retries run out. */
class TransientNetwork {
	readonly detail: string;
	constructor(detail: string) {
		this.detail = detail;
	}
}

/** A timeout inside one `embedBatch` call; converted to EmbedTimeoutError when retries run out. */
class TransientTimeout {}

/** Redacts exact-token bytes plus secret shapes, then caps the length for error detail. */
function clean(text: string, token?: string): string {
	return redactSecrets(text, ...(token ? [token] : [])).slice(0, MAX_DETAIL);
}

export interface EmbedConfig {
	/** The embeddings endpoint, POSTed directly. Required; never defaulted. */
	url: string;
	/**
	 * The model id from `ULTRATHINK_SUBSTRATE_EMBED_MODEL`. Undefined means the request
	 * omits `model` and the server default applies (server-advertised fallback).
	 */
	model?: string;
}

/**
 * Reads `ULTRATHINK_SUBSTRATE_EMBED_URL` (required) and `ULTRATHINK_SUBSTRATE_EMBED_MODEL`
 * (optional) from `env`. Throws EmbedConfigError naming the variable when the endpoint
 * is absent, blank, or not an http(s) URL. Never returns a default URL or a silent no-op.
 */
export function resolveEmbedConfig(
	env: Record<string, string | undefined> = process.env,
): EmbedConfig {
	const raw = env[EMBED_URL_ENV]?.trim();
	if (!raw)
		throw new EmbedConfigError(
			EMBED_URL_ENV,
			"is unset or blank (set it to the Mac Mini embedding endpoint; there is no default URL)",
		);
	let protocol: string;
	try {
		protocol = new URL(raw).protocol;
	} catch {
		throw new EmbedConfigError(EMBED_URL_ENV, `is not a parseable URL (${clean(raw)})`);
	}
	if (protocol !== "http:" && protocol !== "https:")
		throw new EmbedConfigError(EMBED_URL_ENV, "must be an http(s) URL");
	const model = env[EMBED_MODEL_ENV]?.trim();
	return model ? { url: raw, model } : { url: raw };
}

interface EmbedClientOptions {
	/** Injected seam; defaults to a thin wrapper around the global fetch. */
	fetch?: EmbedFetch;
	/**
	 * Substrate bearer credential, resolved by the caller from the existing Substrate
	 * credential source. Sent as `Authorization: Bearer <token>`; omitted when absent.
	 */
	token?: string;
	/** Default per-request time budget in ms. */
	timeoutMs?: number;
	/** Retries after the first attempt, transient failures only. */
	maxRetries?: number;
	/** Largest accepted batch; larger batches are EmbedShapeError before any request. */
	maxBatch?: number;
	/** Receives redacted retry lines; nothing secret ever reaches it. */
	log?: (line: string) => void;
	/** Fires once per HTTP attempt (first try plus retries) for future budget accounting. */
	onInvocation?: () => void;
}

interface EmbedBatchOptions {
	/** Overrides the configured model for this batch; blank falls back to the config. */
	model?: string;
	/** Overrides the per-request time budget in ms for this batch. */
	timeoutMs?: number;
	/** Caller abort: propagated as-is, never converted to a typed error. */
	signal?: AbortSignal;
}

interface EmbedResult {
	/** One vector per input text, in input order. */
	vectors: number[][];
	/** The server-advertised model when the reply names one, else the requested model. */
	model?: string;
	/** HTTP attempts spent, including retries. */
	attempts: number;
}

export interface EmbedClient {
	readonly config: EmbedConfig;
	embedBatch(texts: string[], opts?: EmbedBatchOptions): Promise<EmbedResult>;
}

/** Production seam: global fetch with redirects refused so the bearer never hops origins. */
function defaultFetch(url: string, init?: EmbedRequestInit): Promise<EmbedResponse> {
	return (async () => {
		const response = await fetch(url, {
			method: init?.method ?? "GET",
			headers: init?.headers,
			body: init?.body,
			signal: init?.signal,
			redirect: "error",
		});
		const body = await response.text();
		return { status: response.status, text: async () => body };
	})();
}

export function createEmbedClient(
	config: EmbedConfig,
	options: EmbedClientOptions = {},
): EmbedClient {
	const fetchImpl = options.fetch ?? defaultFetch;
	const token = options.token?.trim() || undefined;
	const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
	const maxBatch = Math.max(1, Math.floor(options.maxBatch ?? DEFAULT_MAX_BATCH));

	function validateBatch(texts: string[]): void {
		if (!Array.isArray(texts) || texts.length === 0)
			throw new EmbedShapeError(config.url, "batch is empty");
		if (texts.length > maxBatch)
			throw new EmbedShapeError(config.url, `batch has ${texts.length} texts (max ${maxBatch})`);
		for (let i = 0; i < texts.length; i += 1) {
			const text = texts[i];
			if (typeof text !== "string" || text.length === 0)
				throw new EmbedShapeError(config.url, `batch text ${i} must be a non-empty string`);
		}
	}

	function vectorsFrom(payload: unknown): { vectors: unknown; model: string | undefined } {
		if (!isRecord(payload)) return { vectors: undefined, model: undefined };
		const model =
			typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : undefined;
		if (Array.isArray(payload.embeddings)) return { vectors: payload.embeddings, model };
		if (Array.isArray(payload.data))
			return {
				vectors: payload.data.map((entry) => (isRecord(entry) ? entry.embedding : undefined)),
				model,
			};
		return { vectors: undefined, model };
	}

	async function postOnce(
		texts: string[],
		model: string | undefined,
		timeoutMs: number,
		batchSignal: AbortSignal | undefined,
	): Promise<{ vectors: number[][]; model: string | undefined }> {
		const headers: Record<string, string> = {
			Accept: "application/json",
			"Content-Type": "application/json",
		};
		if (token) headers.Authorization = `Bearer ${token}`;
		// OpenAI-compatible shape for the /v1/embeddings route (`input`, not the native `inputs`).
		const body = JSON.stringify(model ? { model, input: texts } : { input: texts });
		const controller = new AbortController();
		const signal = batchSignal
			? AbortSignal.any([batchSignal, controller.signal])
			: controller.signal;
		const timeoutMark = Symbol("embed-timeout");
		const { promise: timeoutPromise, reject: rejectOnTimeout } = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			controller.abort();
			rejectOnTimeout(timeoutMark);
		}, timeoutMs);
		let status: number;
		let raw: string;
		try {
			const response = await Promise.race([
				fetchImpl(config.url, { method: "POST", headers, body, signal }),
				timeoutPromise,
			]);
			status = response.status;
			try {
				raw = await response.text();
			} catch (error) {
				throw new TransientNetwork(
					clean(error instanceof Error ? error.message : String(error), token),
				);
			}
		} catch (error) {
			if (error === timeoutMark) throw new TransientTimeout();
			if (batchSignal?.aborted) throw error;
			if (error instanceof Error && error.name === "AbortError") throw new TransientTimeout();
			throw new TransientNetwork(
				clean(error instanceof Error ? error.message : String(error), token),
			);
		} finally {
			clearTimeout(timer);
		}
		const detail = clean(raw || "<empty response>", token);
		if (status === 401 || status === 403) throw new EmbedAuthError(status, config.url, detail);
		if (status < 200 || status >= 300) {
			const shaped = `unexpected HTTP ${status}: ${detail} (check the endpoint URL path and model id)`;
			if (TRANSIENT_STATUS.has(status)) throw new TransientNetwork(shaped);
			throw new EmbedShapeError(config.url, shaped);
		}
		let payload: unknown;
		try {
			payload = JSON.parse(raw);
		} catch {
			throw new EmbedShapeError(config.url, "response was not JSON");
		}
		const { vectors, model: serverModel } = vectorsFrom(payload);
		if (!Array.isArray(vectors))
			throw new EmbedShapeError(
				config.url,
				"response has no embeddings array (expected { embeddings: number[][] }" +
					" or OpenAI-style { data: [{ embedding }] })",
			);
		if (vectors.length !== texts.length)
			throw new EmbedShapeError(
				config.url,
				`response has ${vectors.length} embedding(s) for ${texts.length} input(s)`,
			);
		for (let i = 0; i < vectors.length; i += 1) {
			const vector = vectors[i] as unknown;
			if (
				!Array.isArray(vector) ||
				vector.length === 0 ||
				!vector.every((n) => typeof n === "number" && Number.isFinite(n))
			)
				throw new EmbedShapeError(
					config.url,
					`embedding ${i} is not a non-empty array of finite numbers`,
				);
		}
		return { vectors: vectors as number[][], model: serverModel ?? model };
	}

	async function embedBatch(texts: string[], opts: EmbedBatchOptions = {}): Promise<EmbedResult> {
		validateBatch(texts);
		const model = opts.model?.trim() ? opts.model.trim() : config.model;
		const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? defaultTimeoutMs));
		const maxAttempts = maxRetries + 1;
		for (let attempt = 1; ; attempt += 1) {
			options.onInvocation?.();
			try {
				const { vectors, model: resolved } = await postOnce(texts, model, timeoutMs, opts.signal);
				return { vectors, model: resolved, attempts: attempt };
			} catch (error) {
				const transient = error instanceof TransientTimeout || error instanceof TransientNetwork;
				if (!transient) throw error;
				if (attempt >= maxAttempts) {
					if (error instanceof TransientTimeout) throw new EmbedTimeoutError(config.url, timeoutMs);
					throw new EmbedNetworkError(config.url, error.detail);
				}
				options.log?.(
					`embed retry attempt ${attempt + 1}/${maxAttempts} for ${config.url}: ` +
						(error instanceof TransientTimeout ? `timed out after ${timeoutMs}ms` : error.detail),
				);
			}
		}
	}

	return { config, embedBatch };
}
