// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Claude API review transport (P-SPE-21): the metered backup leg of the
 * Muse Code Review hierarchy. Where the Muse leg spends the Max
 * subscription, this leg spends the Anthropic API directly (pay-per-token,
 * `ANTHROPIC_API_KEY`) running the pinned Haiku model, and it engages only
 * when the Max leg is exhausted (see `reviewWithHierarchy`).
 *
 * Failure taxonomy is keyed ONLY on structured signals (HTTP status and
 * the API error type) - never on free-text matching, the E2BIG-era
 * misclassification class:
 *   - 429 / rate_limit_error and 402 / billing_error: leg-exhausted.
 *   - 401 / 403 / authentication_error / permission_error: auth failure -
 *     leg-exhausted for chain purposes, but named loudly: a dead key must
 *     be discovered in peacetime, not during the outage it backs up.
 *   - 5xx / api_error / overloaded_error / network / timeout: transient -
 *     bounded retries with backoff, then leg-exhausted.
 *   - any other 4xx, and a 200 with no usable text: leg failure - never a
 *     verdict, never a retry loop.
 *
 * The key is resolved per call from the env (a rotated secret takes effect
 * without a restart), sent only as the `x-api-key` header, and redacted
 * from every error this module throws. Token usage is accumulated across
 * every billed attempt (retries included) and returned with the reply, so
 * the caller can hold the leg to its per-run budget exactly.
 */
import { createHash } from "node:crypto";
import type { DecisionsFetch } from "../decisions/client.ts";
import { redactSecrets } from "../redact.ts";

/** Actions secret the leg authenticates with; referenced by name only, never logged. */
export const ANTHROPIC_API_KEY_ENV = "ANTHROPIC_API_KEY";

/** Anthropic Messages endpoint the leg posts to (overridable for tests/proofs via ANTHROPIC_BASE_URL). */
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/** Anthropic API version header the leg pins. */
export const ANTHROPIC_VERSION = "2023-06-01";

/** The model the leg reviews with: Claude Haiku 5.5, per the owner ruling (P-SPE-21). */
export const CLAUDE_API_REVIEW_MODEL = "claude-haiku-5.5";

/** Output cap per review call: the verdict JSON for a capped diff fits comfortably; the diff itself is already byte-capped upstream. */
export const CLAUDE_API_MAX_TOKENS = 16384;

/** Bounded retries for transient failures only (429/auth/billing never retry: they cannot heal inside one run). */
export const CLAUDE_API_MAX_RETRIES = 2;

/** Token usage of one or more billed API attempts. */
export interface AnthropicUsage {
	inputTokens: number;
	outputTokens: number;
}

/** How a failed API attempt classifies for the hierarchy chain; see the module doc. */
export type AnthropicFailureClass = "exhausted" | "auth" | "transient" | "failure";

/**
 * A classified Claude API failure. Carries the structured signals the
 * classification keyed on and the usage billed before the failure, so the
 * caller can record both and still charge the attempts to the budget.
 */
export class AnthropicApiError extends Error {
	readonly classification: AnthropicFailureClass;
	readonly status?: number;
	readonly errorType?: string;
	readonly usage?: AnthropicUsage;

	constructor(
		message: string,
		opts: {
			classification: AnthropicFailureClass;
			status?: number;
			errorType?: string;
			usage?: AnthropicUsage;
		},
	) {
		super(message);
		this.name = "AnthropicApiError";
		this.classification = opts.classification;
		if (opts.status !== undefined) this.status = opts.status;
		if (opts.errorType !== undefined) this.errorType = opts.errorType;
		if (opts.usage !== undefined) this.usage = opts.usage;
	}
}

/**
 * Classifies one failed attempt from structured signals only. Unknown
 * shapes default to "failure" (advance the chain, record the raw code) -
 * never to success and never to an unbounded retry.
 */
export function classifyAnthropicFailure(
	status: number | undefined,
	errorType: string | undefined,
): AnthropicFailureClass {
	if (status === 429 || errorType === "rate_limit_error") return "exhausted";
	if (status === 402 || errorType === "billing_error") return "exhausted";
	if (
		status === 401 ||
		status === 403 ||
		errorType === "authentication_error" ||
		errorType === "permission_error"
	) {
		return "auth";
	}
	if (
		status === undefined ||
		status >= 500 ||
		errorType === "api_error" ||
		errorType === "overloaded_error"
	) {
		return "transient";
	}
	return "failure";
}

/** The API key from an explicit env mapping, or undefined when missing/blank. No ambient fallback beyond the given env. */
export function resolveAnthropicApiKey(
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const raw = env[ANTHROPIC_API_KEY_ENV];
	if (typeof raw !== "string") return undefined;
	const key = raw.trim();
	return key ? key : undefined;
}

/** One completed Claude API review call: the reply text plus the total usage billed across its attempts. */
export interface AnthropicCompletion {
	text: string;
	usage?: AnthropicUsage;
}

/** The completer the hierarchy's Claude API leg runs; a test seam replaces it wholesale. */
export type AnthropicCompleter = (
	system: string,
	user: string,
	signal?: AbortSignal,
) => Promise<AnthropicCompletion>;

export interface AnthropicCompleterOptions {
	/** Anthropic model id; defaults to CLAUDE_API_REVIEW_MODEL (the leg pins it). */
	model?: string;
	/** Env the key (and optional ANTHROPIC_BASE_URL) resolves from; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Fetch implementation; defaults to the global `fetch` at call time. */
	fetchFn?: DecisionsFetch;
	/** Hard per-attempt timeout; a hung call classifies transient instead of eating the workflow budget. */
	timeoutMs?: number;
	/** Extra attempts for transient failures; defaults to CLAUDE_API_MAX_RETRIES. */
	maxRetries?: number;
	/** Backoff sleep seam for tests; defaults to a real timer. */
	sleepMs?: (ms: number) => Promise<void>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function addUsage(into: AnthropicUsage | undefined, add: AnthropicUsage): AnthropicUsage {
	return {
		inputTokens: (into?.inputTokens ?? 0) + add.inputTokens,
		outputTokens: (into?.outputTokens ?? 0) + add.outputTokens,
	};
}

/** Usage counters from a Messages response body, or undefined when it carries none. */
function bodyUsage(body: unknown): AnthropicUsage | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const usage = (body as { usage?: unknown }).usage;
	if (usage === null || typeof usage !== "object") return undefined;
	const input = (usage as { input_tokens?: unknown }).input_tokens;
	const output = (usage as { output_tokens?: unknown }).output_tokens;
	if (typeof input !== "number" || typeof output !== "number") return undefined;
	return { inputTokens: input, outputTokens: output };
}

/** The API error type (`error.type`) from a response body, or undefined. */
function bodyErrorType(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const error = (body as { error?: unknown }).error;
	if (error === null || typeof error !== "object") return undefined;
	const type = (error as { type?: unknown }).type;
	return typeof type === "string" ? type : undefined;
}

/** Assistant text from a Messages reply: text blocks joined in order; undefined when there are none. */
function completionText(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const content = (body as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (block !== null && typeof block === "object") {
			const b = block as { type?: unknown; text?: unknown };
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.length > 0 ? parts.join("") : undefined;
}

/**
 * Builds a completer that runs one review completion on the Anthropic
 * API. Transient failures retry with bounded backoff inside the call;
 * every other failure throws an AnthropicApiError with its classification
 * and the usage billed so far attached.
 */
export function createAnthropicApiCompleter(
	opts: AnthropicCompleterOptions = {},
): AnthropicCompleter {
	const model = opts.model?.trim() || CLAUDE_API_REVIEW_MODEL;
	const maxRetries =
		typeof opts.maxRetries === "number" && opts.maxRetries >= 0
			? Math.floor(opts.maxRetries)
			: CLAUDE_API_MAX_RETRIES;
	const sleep =
		opts.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	return async (system, user, signal) => {
		const env = opts.env ?? process.env;
		const key = resolveAnthropicApiKey(env);
		if (key === undefined) {
			throw new AnthropicApiError(
				`claude-api review: no key (${ANTHROPIC_API_KEY_ENV} is unset); the leg is unavailable`,
				{ classification: "auth" },
			);
		}
		const fetchFn = opts.fetchFn ?? globalThis.fetch;
		const base = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "");
		const url = base ? `${base}/v1/messages` : ANTHROPIC_MESSAGES_URL;
		let usage: AnthropicUsage | undefined;
		for (let attempt = 0; ; attempt++) {
			let response: Response;
			try {
				response = await fetchFn(url, {
					method: "POST",
					headers: {
						"x-api-key": key,
						"anthropic-version": ANTHROPIC_VERSION,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						model,
						max_tokens: CLAUDE_API_MAX_TOKENS,
						system,
						messages: [{ role: "user", content: user }],
					}),
					signal:
						signal ??
						(opts.timeoutMs && opts.timeoutMs > 0
							? AbortSignal.timeout(opts.timeoutMs)
							: undefined),
				});
			} catch (error) {
				if (attempt < maxRetries) {
					await sleep(250 * 2 ** attempt);
					continue;
				}
				throw new AnthropicApiError(
					redactSecrets(`claude-api review request failed: ${errorText(error)}`, key),
					{ classification: "transient", ...(usage ? { usage } : {}) },
				);
			}
			const raw = await response.text();
			let body: unknown;
			try {
				body = JSON.parse(raw);
			} catch {
				body = undefined;
			}
			const attemptUsage = bodyUsage(body);
			if (attemptUsage) usage = addUsage(usage, attemptUsage);
			if (!response.ok) {
				const errorType = bodyErrorType(body);
				const classification = classifyAnthropicFailure(response.status, errorType);
				if (classification === "transient" && attempt < maxRetries) {
					await sleep(250 * 2 ** attempt);
					continue;
				}
				throw new AnthropicApiError(
					redactSecrets(
						`claude-api review failed: HTTP ${response.status}${errorType ? ` ${errorType}` : ""} ${raw.slice(0, 300)}`,
						key,
					),
					{
						classification,
						status: response.status,
						...(errorType ? { errorType } : {}),
						...(usage ? { usage } : {}),
					},
				);
			}
			const text = completionText(body);
			if (text === undefined || text === "") {
				const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
				throw new AnthropicApiError(
					redactSecrets(
						`claude-api review returned no completion text (response sha256 ${hash}): ${raw.slice(0, 300)}`,
						key,
					),
					{ classification: "failure", ...(usage ? { usage } : {}) },
				);
			}
			return { text, ...(usage ? { usage } : {}) };
		}
	};
}
