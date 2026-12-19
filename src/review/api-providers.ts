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

/** Anthropic Messages API endpoint for the Claude review leg. */
export const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
/** DeepSeek chat-completions endpoint (OpenAI-compatible) for the DeepSeek review leg. */
export const DEEPSEEK_API_URL = "https://api.deepseek.com/chat/completions";
/** Anthropic API version header value sent on every Claude review call. */
export const ANTHROPIC_VERSION = "2023-06-01";
/** Output token cap for one API review call. */
export const API_REVIEW_MAX_TOKENS = 4096;
/**
 * Output token cap for the DeepSeek review call. DeepSeek models think by
 * default and the reasoning tokens (`reasoning_content`) share the output
 * cap with the answer, so the 4096 default can be spent on reasoning alone
 * and leave `content` empty.
 */
export const DEEPSEEK_REVIEW_MAX_TOKENS = 16384;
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
	/** Output token cap; defaults to {@link API_REVIEW_MAX_TOKENS} (Claude) or {@link DEEPSEEK_REVIEW_MAX_TOKENS} (DeepSeek). */
	maxTokens?: number;
}

/** True when the provider stopped at the output token cap (`max_tokens` / `length`). */
function hitOutputCap(body: unknown): boolean {
	if (body === null || typeof body !== "object") return false;
	const record = body as { stop_reason?: unknown; choices?: unknown };
	if (record.stop_reason === "max_tokens") return true;
	const first = Array.isArray(record.choices)
		? (record.choices[0] as { finish_reason?: unknown } | undefined)
		: undefined;
	return first?.finish_reason === "length";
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
	apiKey: string;
	keyEnv: string;
	modelEnv: string;
	model: string;
	fetchFn: DecisionsFetch;
	parse: (body: unknown) => string | undefined;
	signal?: AbortSignal;
}): Promise<string> {
	let response: Response;
	try {
		response = await opts.fetchFn(opts.url, {
			method: "POST",
			headers: opts.headers,
			body: JSON.stringify(opts.body),
			signal: opts.signal,
		});
	} catch (error) {
		throw new Error(
			redactSecrets(`${opts.label} request failed: ${errorText(error)}`, opts.apiKey),
		);
	}
	const raw = await response.text();
	if (!response.ok) {
		throw new Error(
			redactSecrets(
				failureMessage(opts.label, response.status, raw, opts.model, opts.keyEnv, opts.modelEnv),
				opts.apiKey,
			),
		);
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		body = undefined;
	}
	const text = opts.parse(body);
	if (text === undefined || text === "") {
		const hint = hitOutputCap(body)
			? " (output token cap reached before any answer text; reasoning tokens share the cap)"
			: "";
		throw new Error(
			redactSecrets(`${opts.label} returned no completion text${hint}: ${raw.slice(0, 300)}`, opts.apiKey),
		);
	}
	return text;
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
		const maxTokens = opts.maxTokens ?? DEEPSEEK_REVIEW_MAX_TOKENS;
		return postReviewCall({
			label: "deepseek review",
			url: DEEPSEEK_API_URL,
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${apiKey}`,
			},
			body: {
				model,
				max_tokens: maxTokens,
				stream: false,
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: user },
				],
			},
			apiKey,
			keyEnv: DEEPSEEK_API_KEY_ENV,
			modelEnv: DEEPSEEK_REVIEW_API_MODEL_ENV,
			model,
			fetchFn: opts.fetchFn ?? globalThis.fetch,
			parse: openAiReplyText,
			signal,
		});
	};
}
