// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * OpenRouter review transport via the omp CLI: the hierarchy reviewer's fifth
 * bot (Muse > Claude > Qwen > DeepSeek > OpenRouter, replacing on any failure). One headless
 * `omp -p --mode json` call per completion, behind the shared
 * {@link MuseCompleter} seam.
 *
 * The OpenRouter key is required before any spawn: `OPENROUTER_API_KEY` in the
 * call env wins, else `ULTRATHINK_OPENROUTER_KEY` (the same fallback variable
 * the HTTP transport resolves). The resolved key reaches the child only through
 * its env, never argv, and is redacted from every thrown error. A missing key
 * or an invalid model id fails closed pre-spawn; the hierarchy caller turns
 * that throw into its next-bot replacement.
 *
 * Payload delivery (E2BIG fix, 2026-12-11): the prompt is written to a
 * scratch file (dir 0700, file 0600, removed after the call) and delivered
 * as an omp `@file` message reference: omp's documented message surface
 * ("Messages to send (prefix files with @)"). Argv carries only a short
 * static instruction and the file path. The previous shape passed the
 * whole prompt (system + fenced diff, up to MAX_DIFF_BYTES) as ONE argv
 * element after `-p`; any prompt over MAX_ARG_STRLEN (131,072 bytes) died
 * at spawn with E2BIG before omp ever ran (Katalyst PR #22, 216,257-byte
 * diff). This mirrors the Muse leg's `--prompt-file` channel. There is
 * deliberately no argv fallback: if the file cannot be written, the call
 * throws and the hierarchy replaces this bot.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abortError } from "../claude/complete.ts";
import { buildMuseChildEnv, buildMusePrompt, type MuseCompleter } from "../muse/complete.ts";
import { OPENROUTER_REVIEW_MODEL, isOpenRouterModelId } from "../muse/types.ts";
import { redactSecrets } from "../redact.ts";
import { defaultRun } from "../ship/run.ts";
import type { Run, RunResult } from "../ship/types.ts";

/** Default OpenRouter model for the omp bot (the hierarchy's fifth bot). */
export const OMP_OPENROUTER_DEFAULT_MODEL = OPENROUTER_REVIEW_MODEL;

export interface OmpOpenRouterCompleterOptions {
	/** omp binary; defaults to `"omp"`. */
	bin?: string;
	/** OpenRouter model id (`<vendor/model>[:variant]`); an `openrouter/` prefix is stripped. */
	model: string;
	/** omp thinking level (`--thinking`); defaults to `"max"`. */
	thinking?: string;
	/** Env the key and child env resolve from; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Working directory for the child; default: the call's scratch directory. */
	cwd?: string;
	/** Kill deadline for one call; defaults to 300s. */
	timeoutMs?: number;
	/** Process seam; defaults to {@link defaultRun}. Tests inject a fake. */
	run?: Run;
}

/**
 * The only prompt text argv ever carries besides the payload file path:
 * a short static instruction. The real prompt is the `@file` message.
 */
export const OMP_FILE_INSTRUCTION =
	"The full instructions and content to review are in the attached file. Follow them exactly and reply as instructed there.";

/** Headless omp argv: print mode, the file-delivered payload, JSON output, no session/tools, pinned model + thinking. */
function buildOmpArgs(payloadFile: string, model: string, thinking: string): string[] {
	return [
		"-p",
		OMP_FILE_INSTRUCTION,
		`@${payloadFile}`,
		"--mode",
		"json",
		"--no-session",
		"--no-tools",
		"--model",
		`openrouter/${model}`,
		"--thinking",
		thinking,
		"--approval-mode",
		"yolo",
	];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Joins the `type:"text"` parts of a content array/string, in order; other part types (e.g. thinking) never contribute. */
function textFromContent(content: unknown): string | undefined {
	if (typeof content === "string") return content.trim() ? content : undefined;
	if (!Array.isArray(content)) return undefined;
	let joined = "";
	for (const part of content) {
		if (part === null || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") joined += record.text;
	}
	return joined.trim() ? joined : undefined;
}

/** Text of one message-shaped value: a string, a content-parts array, or an object carrying `content`. User echoes are never a reply. */
function messageText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() ? value : undefined;
	if (Array.isArray(value)) return textFromContent(value);
	if (value === null || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.role === "user") return undefined;
	return "content" in record ? textFromContent(record.content) : undefined;
}

/** The text of one parsed JSON value: a string, the `text`/`result`/`message`/`content` field, or the last reply in a `messages` array (`agent_end`). */
function replyText(parsed: unknown): string | undefined {
	if (typeof parsed === "string") return parsed;
	if (Array.isArray(parsed)) return textFromContent(parsed);
	if (parsed === null || typeof parsed !== "object") return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.role === "user") return undefined;
	if (record.type === "thinking") return undefined;
	for (const field of ["text", "result", "message", "content"] as const) {
		if (!(field in record)) continue;
		const candidate = messageText(record[field]);
		if (candidate !== undefined) return candidate;
	}
	if (Array.isArray(record.messages)) {
		for (let i = record.messages.length - 1; i >= 0; i--) {
			const candidate = messageText(record.messages[i]);
			if (candidate !== undefined) return candidate;
		}
	}
	return undefined;
}

/** The JSON values of `omp --mode json` stdout: the whole value, or one per JSONL line (non-JSON lines carry nothing). */
function ompValues(text: string): unknown[] {
	try {
		return [JSON.parse(text)];
	} catch {
		// Not one JSON value: read it as JSONL.
	}
	const values: unknown[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			values.push(JSON.parse(trimmed));
		} catch {
			// A non-JSON line carries no event.
		}
	}
	return values;
}

/**
 * Why an omp stream ended without a reply: the last assistant message's
 * `errorMessage` (led by its `stopReason`), else a fallback event's `reason`,
 * else the event types seen. Never the head of the stream, which is the
 * prompt echo and says nothing about the failure.
 */
function describeOmpFailure(text: string): string {
	let failure: string | undefined;
	const types: string[] = [];
	for (const value of ompValues(text)) {
		if (value === null || typeof value !== "object") continue;
		const record = value as Record<string, unknown>;
		if (typeof record.type === "string" && !types.includes(record.type)) types.push(record.type);
		const messages = Array.isArray(record.messages) ? record.messages : [];
		for (const candidate of [record, record.message, ...messages]) {
			if (candidate === null || typeof candidate !== "object") continue;
			const message = candidate as Record<string, unknown>;
			if (message.role !== "assistant") continue;
			if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
				const stop = typeof message.stopReason === "string" ? message.stopReason : "error";
				failure = `${stop}: ${message.errorMessage.trim()}`;
			}
		}
		if (record.type === "retry_fallback_applied" && typeof record.reason === "string") {
			failure = failure ?? `fallback: ${record.reason}`;
		}
	}
	if (failure !== undefined) return failure.slice(0, 300);
	return `no assistant reply in the event stream (events: ${types.slice(0, 8).join(", ") || "none"})`;
}

/**
 * Extracts the reply from `omp --mode json` stdout: one JSON value carrying
 * `text`/`result`/`message`, or a JSONL stream whose last such value wins.
 * Anything else (including empty output) fails closed.
 */
function parseOmpReply(stdout: string, ...exactSecrets: string[]): string {
	const text = stdout.trim();
	if (!text) {
		throw new Error("omp openrouter review returned no completion text: empty reply");
	}
	try {
		const whole = replyText(JSON.parse(text));
		if (whole !== undefined) return whole;
	} catch {
		// Not one JSON value: fall through to the JSONL scan.
	}
	let last: string | undefined;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const candidate = replyText(JSON.parse(trimmed));
			if (candidate !== undefined) last = candidate;
		} catch {
			// Non-JSON lines carry no reply text; the scan keeps looking.
		}
	}
	if (last !== undefined) return last;
	throw new Error(
		redactSecrets(
			`omp openrouter review returned no completion text: ${describeOmpFailure(text)}`,
			...exactSecrets,
		),
	);
}

/** Strips an optional `openrouter/` provider prefix so the pinned `--model` never doubles it. */
function bareModelId(model: string): string {
	const trimmed = model.trim();
	return trimmed.startsWith("openrouter/") ? trimmed.slice("openrouter/".length) : trimmed;
}

/** The env an omp child runs with: the Muse allowlist plus the key and base URL of `source`. */
export function buildOmpChildEnv(
	source: Record<string, string | undefined>,
): Record<string, string> {
	const env = buildMuseChildEnv(source);
	const key = source.OPENROUTER_API_KEY?.trim() || source.ULTRATHINK_OPENROUTER_KEY?.trim();
	if (key) env.OPENROUTER_API_KEY = key;
	if (source.OPENROUTER_BASE_URL) env.OPENROUTER_BASE_URL = source.OPENROUTER_BASE_URL;
	return env;
}

/**
 * Builds a completer that runs one headless omp call per completion on an
 * OpenRouter model. Any transport failure (missing key, invalid model, spawn
 * failure, non-zero exit, empty reply) throws a redacted plain `Error`; the
 * hierarchy caller replaces this bot on any throw.
 */
export function createOmpOpenRouterCompleter(opts: OmpOpenRouterCompleterOptions): MuseCompleter {
	const bin = opts.bin?.trim() || "omp";
	const thinking = opts.thinking?.trim() || "max";
	const run = opts.run ?? defaultRun;
	const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 300_000;
	return async (system, user, signal) => {
		if (signal?.aborted) throw abortError();
		const model = bareModelId(opts.model ?? "");
		if (!isOpenRouterModelId(model)) {
			throw new Error(
				`omp openrouter review: invalid OpenRouter model id ${JSON.stringify(opts.model)} (expected <vendor/model>[:variant])`,
			);
		}
		const source = opts.env ?? process.env;
		const childEnv = buildOmpChildEnv(source);
		const key = childEnv.OPENROUTER_API_KEY;
		if (!key) {
			throw new Error(
				"omp openrouter review: OPENROUTER_API_KEY is not set (or ULTRATHINK_OPENROUTER_KEY); the OpenRouter bot cannot run",
			);
		}
		const scratchDir = mkdtempSync(join(tmpdir(), "ultrathink-omp-"));
		try {
			try {
				chmodSync(scratchDir, 0o700);
			} catch {
				// Best effort: mkdtemp already creates the dir owner-only on POSIX.
			}
			const payloadFile = join(scratchDir, "prompt.txt");
			try {
				writeFileSync(payloadFile, buildMusePrompt(system, user), {
					encoding: "utf8",
					mode: 0o600,
				});
			} catch (error) {
				throw new Error(
					redactSecrets(`omp openrouter review payload file failed: ${errorText(error)}`, key),
				);
			}
			let result: RunResult;
			try {
				result = await run([bin, ...buildOmpArgs(payloadFile, model, thinking)], {
					cwd: opts.cwd ?? scratchDir,
					timeoutMs,
					env: childEnv,
					exactEnv: true,
				});
			} catch (error) {
				throw new Error(
					redactSecrets(`omp openrouter review spawn failed: ${errorText(error)}`, key),
				);
			}
			if (signal?.aborted) throw abortError();
			if (result.exitCode !== 0) {
				const detail =
					result.stderr.trim().slice(0, 300) || describeOmpFailure(result.stdout.trim());
				throw new Error(
					redactSecrets(`omp openrouter review failed: exit ${result.exitCode} ${detail}`, key),
				);
			}
			return parseOmpReply(result.stdout, key);
		} finally {
			rmSync(scratchDir, { recursive: true, force: true });
		}
	};
}
