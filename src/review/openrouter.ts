// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * OpenRouter review transport (Phase 168): the explicit OpenRouter option
 * for Muse code review, used while the Muse subscription has no usage.
 * Selection is opt-in only (`ULTRATHINK_REVIEW_MODEL=openrouter:<id>` or a
 * bare `<vendor>/<model>` id — see `resolveReviewModels` in
 * `src/muse/types.ts`); there is no OpenRouter default.
 *
 * The credential comes from the one existing resolver,
 * `resolveOpenRouterKey` (stored OpenRouter key wins, else
 * `ULTRATHINK_OPENROUTER_KEY`) — no new variable, no prompt. A missing key
 * throws before any request is made; callers turn that transport failure
 * into their existing neutral-skip/fallback handling. The key is redacted
 * from every error this module throws.
 */
import type { DecisionsFetch } from "../decisions/client.ts";
import { resolveOpenRouterKey } from "../decisions/gate.ts";
import { storePath as defaultStorePath } from "../mcp/store.ts";
import {
	createMuseCompleter,
	type MuseCompleter,
	type MuseCompleteOptions,
} from "../muse/complete.ts";
import type { ReviewProvider } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";

/** Chat-completions endpoint every OpenRouter review call posts to. */
export const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";

export interface OpenRouterCompleterOptions {
	/** OpenRouter model id (e.g. `meta/muse-ember-1.1:free`). */
	model: string;
	/** Env the key resolves from; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Credential store path; defaults to `storePath(env)`. */
	storePath?: string;
	/** Fetch implementation; defaults to the global `fetch` at call time. Only the call signature is needed (DecisionsFetch), so a test double needs no `preconnect` member. */
	fetchFn?: DecisionsFetch;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Extracts assistant text from a chat-completion reply: string content, or text parts joined in order. */
function completionText(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const choices = (body as { choices?: unknown }).choices;
	if (!Array.isArray(choices) || choices.length === 0) return undefined;
	const message = (choices[0] as { message?: unknown } | undefined)?.message;
	if (message === null || typeof message !== "object") return undefined;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const part of content) {
			if (part !== null && typeof part === "object") {
				const text = (part as { text?: unknown }).text;
				if (typeof text === "string") parts.push(text);
			}
		}
		return parts.join("");
	}
	return undefined;
}

/**
 * Builds a completer that runs one chat completion on OpenRouter. The key
 * is resolved per call (a rotated stored key takes effect without a
 * restart) and never reaches argv, logs, or thrown errors.
 */
export function createOpenRouterCompleter(opts: OpenRouterCompleterOptions): MuseCompleter {
	return async (system, user, signal) => {
		const env = opts.env ?? process.env;
		const resolved = resolveOpenRouterKey(opts.storePath ?? defaultStorePath(env), env);
		if (resolved === undefined) {
			throw new Error(
				"openrouter review: no key (stored openrouter key or ULTRATHINK_OPENROUTER_KEY); unset the openrouter review model to run on the Muse session",
			);
		}
		const fetchFn = opts.fetchFn ?? globalThis.fetch;
		let response: Response;
		try {
			response = await fetchFn(OPENROUTER_CHAT_COMPLETIONS_URL, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${resolved.key}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: opts.model,
					messages: [
						{ role: "system", content: system },
						{ role: "user", content: user },
					],
				}),
				signal,
			});
		} catch (error) {
			throw new Error(
				redactSecrets(`openrouter review request failed: ${errorText(error)}`, resolved.key),
			);
		}
		const raw = await response.text();
		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			body = undefined;
		}
		if (!response.ok) {
			throw new Error(
				redactSecrets(
					`openrouter review failed: HTTP ${response.status} ${raw.slice(0, 300)}`,
					resolved.key,
				),
			);
		}
		const text = completionText(body);
		if (text === undefined || text === "") {
			throw new Error(
				redactSecrets(
					`openrouter review returned no completion text: ${raw.slice(0, 300)}`,
					resolved.key,
				),
			);
		}
		return text;
	};
}

/**
 * The completer for one resolved review selection: OpenRouter selections
 * run on OpenRouter (an OpenRouter id is never pinned onto the muse CLI),
 * Muse selections run through the Muse completer — with no `--model` pin
 * when the selection model is the `""` session sentinel, so the CLI
 * session answers.
 */
export function completerForReviewSelection(
	selection: { provider: ReviewProvider; model: string },
	museOpts: Omit<MuseCompleteOptions, "signal" | "model">,
): MuseCompleter {
	if (selection.provider === "openrouter") {
		if (selection.model === "") {
			throw new Error("openrouter review: selection carries no model id");
		}
		return createOpenRouterCompleter({ model: selection.model, env: museOpts.env });
	}
	return createMuseCompleter({
		...museOpts,
		model: selection.model === "" ? undefined : selection.model,
	});
}
