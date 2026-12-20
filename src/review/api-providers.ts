// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Claude (Anthropic API) and DeepSeek (DeepSeek API) review completers: the
 * hierarchy legs that replace Muse when it is unavailable. Each leg sends the
 * fenced diff as text (never as an image) and returns the model's reply; the
 * hierarchy caller parses and scores it exactly as the CLI legs. DeepSeek is
 * treated as a text provider: no image or multimodal payload is built.
 *
 * Model ids are configurable (`ULTRATHINK_CLAUDE_REVIEW_MODEL`,
 * `ULTRATHINK_DEEPSEEK_REVIEW_MODEL`) with documented defaults; an invalid
 * value fails closed naming the variable and never substitutes another model.
 * Credentials come only from the env (`ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`)
 * and are redacted from every error this module throws.
 */
import type { DecisionsFetch } from "../decisions/client.ts";
import type { MuseCompleter } from "../muse/complete.ts";
import { redactSecrets } from "../redact.ts";
import { lastScoredJsonObject } from "./json-object.ts";

/** Anthropic Messages API endpoint for the Claude review leg. */
export const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
/** DeepSeek chat-completions endpoint (OpenAI-compatible) for the DeepSeek review leg. */
export const DEEPSEEK_API_URL = "https://api.deepseek.com/chat/completions";
/** Anthropic API version header value sent on every Claude review call. */
export const ANTHROPIC_VERSION = "2023-06-01";
/** Output token cap for one API review call. */
export const API_REVIEW_MAX_TOKENS = 4096;
/**
 * Ceiling for the DeepSeek leg's single budget-escalation retry: a reply
 * that spent the whole first cap in `reasoning_content` (see
 * `inspectOpenAiReply`) is retried once at four times the configured cap,
 * never above this ceiling.
 *
 * Cost tradeoff (deliberate): the retry re-sends the full request (same
 * prompt and diff) and may spend up to four times the first call's output
 * budget, so a reasoning-exhausted leg costs roughly 5x the output tokens
 * and two round trips of latency. It is accepted because the alternative is
 * a scoreless leg; it is bounded to exactly one retry and only fires on the
 * reasoning-budget signature.
 */
const DEEPSEEK_REVIEW_RETRY_MAX_TOKENS = 16384;
/** Default Claude review model (owner-selected: Claude Haiku 5.5). */
export const CLAUDE_REVIEW_API_DEFAULT_MODEL = "claude-haiku-5-5";
/** Default DeepSeek review model (owner-selected: DeepSeek V4 Flash Vision Exp). */
export const DEEPSEEK_REVIEW_API_DEFAULT_MODEL = "deepseek-v4-flash-vision-exp";
/** Env override for the Claude review model id. */
export const CLAUDE_REVIEW_API_MODEL_ENV = "ULTRATHINK_CLAUDE_REVIEW_MODEL";
/** Env override for the DeepSeek review model id. */
export const DEEPSEEK_REVIEW_API_MODEL_ENV = "ULTRATHINK_DEEPSEEK_REVIEW_MODEL";
/** Env credential for the Claude review leg. */
export const CLAUDE_API_KEY_ENV = "ANTHROPIC_API_KEY";
/** Env credential for the DeepSeek review leg. */
export const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";

type EnvMap = Record<string, string | undefined>;

const MODEL_ID = /^[A-Za-z0-9._:-]+$/;

export interface ApiReviewCompleterOptions {
	/** Model id; overrides the env variable and the documented default. */
	model?: string;
	/** Env the credential and model resolve from; defaults to `process.env`. */
	env?: EnvMap;
	/** Fetch implementation; defaults to the global `fetch` at call time. */
	fetchFn?: DecisionsFetch;
	/** Output token cap; defaults to {@link API_REVIEW_MAX_TOKENS}. */
	maxTokens?: number;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function resolveModel(
	label: string,
	env: EnvMap,
	configured: string | undefined,
	envName: string,
	defaultModel: string,
): string {
	const raw = configured?.trim() || env[envName]?.trim();
	if (!raw) return defaultModel;
	if (!MODEL_ID.test(raw)) {
		throw new Error(
			`${label}: invalid model id ${JSON.stringify(raw)} (${envName}); expected letters, digits, ".", "_", ":" or "-"`,
		);
	}
	return raw;
}

/** Resolve the Claude review model: explicit argument, env override, else the documented default. */
export function resolveClaudeReviewModel(env: EnvMap = {}, configured?: string): string {
	return resolveModel(
		"claude review",
		env,
		configured,
		CLAUDE_REVIEW_API_MODEL_ENV,
		CLAUDE_REVIEW_API_DEFAULT_MODEL,
	);
}

/** Resolve the DeepSeek review model: explicit argument, env override, else the documented default. */
export function resolveDeepseekReviewModel(env: EnvMap = {}, configured?: string): string {
	return resolveModel(
		"deepseek review",
		env,
		configured,
		DEEPSEEK_REVIEW_API_MODEL_ENV,
		DEEPSEEK_REVIEW_API_DEFAULT_MODEL,
	);
}

function classifyStatus(status: number): string {
	if (status === 401 || status === 403) return "auth_failed";
	if (status === 400 || status === 404) return "model_not_found";
	if (status === 429) return "rate_limited_or_quota_exhausted";
	if (status >= 500) return "transient";
	return "provider_error";
}

function failureMessage(
	label: string,
	status: number,
	raw: string,
	model: string,
	keyEnv: string,
	modelEnv: string,
): string {
	const classification = classifyStatus(status);
	const hint =
		classification === "auth_failed"
			? `; check ${keyEnv}`
			: classification === "model_not_found"
				? `; check ${modelEnv}=${model}`
				: "";
	return `${label} failed: HTTP ${status} (${classification}) for model ${model}${hint}: ${raw.slice(0, 300)}`;
}

/** Assistant text from an Anthropic Messages reply: `content[]` parts of type "text" joined in order. */
function claudeReplyText(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const content = (body as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (part === null || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("");
}

/** What an OpenAI-compatible reply carries besides its text: the finish reason and whether a reasoning channel was present. */
interface OpenAiReplyInspection {
	finishReason?: string;
	reasoningPresent: boolean;
}

/**
 * Inspects an OpenAI-compatible chat-completions reply's first choice. A
 * reasoning model (the DeepSeek leg's) spends its output budget in
 * `reasoning_content` first; when the budget runs out there, the reply
 * arrives with `content: ""`, `finish_reason: "length"` and a long
 * reasoning trace - the exact signature behind the scoreless Realm and
 * Substrate rounds of 2026-12-19 (substrate run 50485147626, realm run
 * 50486171790: `content:""`, `reasoning_content:"Let me analyze this
 * diff…"`). The hierarchy discarded those legs as generic no-text
 * failures because nothing surfaced this shape.
 */
function inspectOpenAiReply(body: unknown): OpenAiReplyInspection {
	if (body === null || typeof body !== "object") return { reasoningPresent: false };
	const choices = (body as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length === 0) return { reasoningPresent: false };
	const first = choices[0] as { message?: unknown; finish_reason?: unknown } | undefined;
	const message =
		first?.message !== null && typeof first?.message === "object"
			? (first.message as Record<string, unknown>)
			: undefined;
	const reasoning = message?.reasoning_content;
	return {
		...(typeof first?.finish_reason === "string" ? { finishReason: first.finish_reason } : {}),
		reasoningPresent: typeof reasoning === "string" && reasoning.length > 0,
	};
}

/** Assistant text from an OpenAI-compatible chat-completions reply: `choices[0].message.content`. */
function openAiReplyText(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const choices = (body as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length === 0) return undefined;
	const first = choices[0] as { message?: unknown } | undefined;
	const message = first?.message;
	if (message === null || typeof message !== "object") return undefined;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (part === null || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("");
}

async function postReviewCall(opts: {
	label: string;
	url: string;
	headers: Record<string, string>;
	body: unknown;
	/**
	 * One escalated retry when the output budget, not the model, was the
	 * problem. `maxTokens` gets the parsed reply and whether it carried
	 * completion text, and returns the output-token cap for ONE retry, or
	 * undefined to accept the reply as is (text) or fail the leg (empty).
	 * Only a reply whose shape proves the budget ran out may retry; anything
	 * else is judged on the first reply. `bodyFor` rebuilds the request body
	 * at that cap; the two travel together so neither can be set without
	 * the other.
	 */
	budgetRetry?: {
		maxTokens: (body: unknown, hasText: boolean) => number | undefined;
		bodyFor: (maxTokens: number) => unknown;
	};
	apiKey: string;
	keyEnv: string;
	modelEnv: string;
	model: string;
	fetchFn: DecisionsFetch;
	parse: (body: unknown) => string | undefined;
	/** One-line diagnosis of a no-text or cut-off reply (finish reason, whether a reasoning trace was present), embedded in the failure. */
	emptyDetail?: (body: unknown) => string;
	signal?: AbortSignal;
}): Promise<string> {
	let body = opts.body;
	// Set once the first reply was empty or cut off and an escalated retry is
	// sent: if the retry itself fails (network, HTTP, or another empty reply),
	// the error still carries the first reply's diagnosis.
	let firstEmpty: string | undefined;
	const withFirstEmpty = (failure: string): string =>
		firstEmpty ? `${firstEmpty}; the escalated retry failed: ${failure}` : failure;
	for (let attempt = 0; ; attempt++) {
		let response: Response;
		try {
			response = await opts.fetchFn(opts.url, {
				method: "POST",
				headers: opts.headers,
				body: JSON.stringify(body),
				signal: opts.signal,
			});
		} catch (error) {
			throw new Error(
				redactSecrets(
					withFirstEmpty(`${opts.label} request failed: ${errorText(error)}`),
					opts.apiKey,
				),
			);
		}
		const raw = await response.text();
		if (!response.ok) {
			const failure = failureMessage(
				opts.label,
				response.status,
				raw,
				opts.model,
				opts.keyEnv,
				opts.modelEnv,
			);
			throw new Error(redactSecrets(withFirstEmpty(failure), opts.apiKey));
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = undefined;
		}
		const text = opts.parse(parsed);
		const hasText = text !== undefined && text !== "";
		const detail = opts.emptyDetail?.(parsed);
		const retry = attempt === 0 ? opts.budgetRetry : undefined;
		const retryMax = retry?.maxTokens(parsed, hasText);
		if (retry && retryMax !== undefined) {
			// Neither reply is echoed: both are untrusted model output (a reasoning trace, a cut-off answer).
			firstEmpty = `${opts.label} ${hasText ? "reply was cut off at the output cap" : "returned no completion text"}${detail ? ` (${detail})` : ""}`;
			body = retry.bodyFor(retryMax);
			continue;
		}
		if (hasText) return text;
		const empty = `${opts.label} returned no completion text${detail ? ` (${detail})` : ""}: ${raw.slice(0, 300)}`;
		throw new Error(redactSecrets(withFirstEmpty(empty), opts.apiKey));
	}
}

/**
 * Builds the Claude API review completer (Anthropic Messages API). The key is
 * read from `ANTHROPIC_API_KEY` and never reaches argv, logs or thrown errors.
 */
export function createClaudeReviewCompleter(opts: ApiReviewCompleterOptions = {}): MuseCompleter {
	return async (system, user, signal) => {
		const env = opts.env ?? process.env;
		const apiKey = env[CLAUDE_API_KEY_ENV]?.trim();
		if (!apiKey) throw new Error(`claude review: ${CLAUDE_API_KEY_ENV} is not set`);
		const model = resolveClaudeReviewModel(env, opts.model);
		const maxTokens = opts.maxTokens ?? API_REVIEW_MAX_TOKENS;
		return postReviewCall({
			label: "claude review",
			url: CLAUDE_API_URL,
			headers: {
				"content-type": "application/json",
				"x-api-key": apiKey,
				"anthropic-version": ANTHROPIC_VERSION,
			},
			body: {
				model,
				max_tokens: maxTokens,
				system,
				messages: [{ role: "user", content: user }],
			},
			apiKey,
			keyEnv: CLAUDE_API_KEY_ENV,
			modelEnv: CLAUDE_REVIEW_API_MODEL_ENV,
			model,
			fetchFn: opts.fetchFn ?? globalThis.fetch,
			parse: claudeReplyText,
			signal,
		});
	};
}

/**
 * Builds the DeepSeek API review completer (OpenAI-compatible chat
 * completions). The diff travels as text only; the model name implies vision
 * capability but no image payload is built. The key is read from
 * `DEEPSEEK_API_KEY` and never reaches argv, logs or thrown errors.
 */
export function createDeepseekReviewCompleter(opts: ApiReviewCompleterOptions = {}): MuseCompleter {
	return async (system, user, signal) => {
		const env = opts.env ?? process.env;
		const apiKey = env[DEEPSEEK_API_KEY_ENV]?.trim();
		if (!apiKey) throw new Error(`deepseek review: ${DEEPSEEK_API_KEY_ENV} is not set`);
		const model = resolveDeepseekReviewModel(env, opts.model);
		const maxTokens = opts.maxTokens ?? API_REVIEW_MAX_TOKENS;
		const bodyFor = (cap: number) => ({
			model,
			max_tokens: cap,
			stream: false,
			messages: [
				{ role: "system", content: system },
				{ role: "user", content: user },
			],
		});
		return postReviewCall({
			label: "deepseek review",
			url: DEEPSEEK_API_URL,
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${apiKey}`,
			},
			body: bodyFor(maxTokens),
			// The budget-exhausted signatures only: the reply was explicitly
			// cut off (`finish_reason: "length"`) and either has no answer
			// text AND a reasoning trace (the model thought until the cap), or
			// has answer text that stopped mid-object. Any other empty reply
			// (no trace, or a trace that stopped normally) is a provider
			// failure, not a budget problem, and fails without a retry. The
			// retry is the costed 4x escalation described at
			// DEEPSEEK_REVIEW_RETRY_MAX_TOKENS.
			budgetRetry: {
				bodyFor,
				maxTokens: (reply, hasText) => {
					const inspection = inspectOpenAiReply(reply);
					if (inspection.finishReason !== "length") return undefined;
					if (!hasText && !inspection.reasoningPresent) return undefined;
					// A cut-off reply that already holds a complete scored answer (the model answered, then ran
					// on past the cap) is usable as it stands: the 4x escalation could only cost more or score worse.
					if (hasText && lastScoredJsonObject(openAiReplyText(reply) ?? "") !== undefined)
						return undefined;
					if (maxTokens >= DEEPSEEK_REVIEW_RETRY_MAX_TOKENS) return undefined;
					return Math.min(maxTokens * 4, DEEPSEEK_REVIEW_RETRY_MAX_TOKENS);
				},
			},
			apiKey,
			keyEnv: DEEPSEEK_API_KEY_ENV,
			modelEnv: DEEPSEEK_REVIEW_API_MODEL_ENV,
			model,
			fetchFn: opts.fetchFn ?? globalThis.fetch,
			parse: openAiReplyText,
			emptyDetail: (reply) => {
				const inspection = inspectOpenAiReply(reply);
				return [
					`finish_reason=${inspection.finishReason ?? "unknown"}`,
					`reasoning_content=${inspection.reasoningPresent ? "present" : "absent"}`,
				].join(", ");
			},
			signal,
		});
	};
}
