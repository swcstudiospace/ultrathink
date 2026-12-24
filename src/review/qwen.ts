// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Qwen review transport: the hierarchy reviewer's second bot (Muse > Qwen >
 * OpenRouter, replacing on any failure). One headless `qwen` call per
 * completion, behind the shared {@link MuseCompleter} seam so the review
 * cores cannot tell it apart from the Muse/OpenRouter transports.
 *
 * The qwen CLI has no reasoning-effort argv flag: the tier lives in
 * `model.reasoningEffort` in its settings file. Each call therefore writes a
 * scratch settings dir (mode 0700, file 0600, removed after the call) holding
 * only `{ model: { name, reasoningEffort } }` and points the child at it via
 * `QWEN_CONFIG_DIR`. That scratch dir replaces the user's `~/.qwen` for
 * settings, but subscription auth lives in `~/.qwen/subscription_credentials.json`
 * (the CI qwen-auth step materializes it there), so when the caller did not
 * pin their own `QWEN_CONFIG_DIR` the credentials file is copied into the
 * scratch dir (best-effort, mode 0600); env auth (`QWEN_*` / `OPENAI_*` /
 * `OPENROUTER_API_KEY`) passes through either way. Note the copied refresh
 * token can race the host's own rotation; on failure the call throws and the
 * hierarchy replaces this bot. Every failure is a throw with secrets
 * redacted, which the hierarchy treats as "replace this bot".
 *
 * Payload delivery (E2BIG fix, 2026-12-11): the prompt is delivered on the
 * child's STDIN, never in argv. The qwen CLI reads stdin as its input and
 * `-p` is documented as "Appended to input on stdin (if any)", so argv
 * carries only a short static instruction. The previous shape passed the
 * whole prompt (system + fenced diff, up to MAX_DIFF_BYTES) as ONE
 * positional argv element; any prompt over MAX_ARG_STRLEN (131,072 bytes)
 * died at spawn with E2BIG before qwen ever ran (Katalyst PR #22,
 * 216,257-byte diff). There is deliberately no argv fallback: if stdin
 * delivery fails, the call throws and the hierarchy replaces this bot.
 */
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { abortError } from "../claude/complete.ts";
import { buildMuseChildEnv, buildMusePrompt, type MuseCompleter } from "../muse/complete.ts";
import { redactSecrets } from "../redact.ts";
import { defaultRun } from "../ship/run.ts";
import type { Run, RunResult } from "../ship/types.ts";

/** Pinned Qwen review model (the hierarchy's second bot). */
export const QWEN_REVIEW_MODEL = "qwen4-max";

/** Pinned reasoning tier for Qwen review calls (`model.reasoningEffort`). */
export const QWEN_REVIEW_EFFORT = "max";

/** Variable (CI) or env var that overrides the Qwen review model, e.g. `qwen3.8-flash` on a Qwen Chat plan. */
export const QWEN_REVIEW_MODEL_ENV = "ULTRATHINK_QWEN_REVIEW_MODEL";

const MODEL_ID = /^[A-Za-z0-9._:-]+$/;

/** Resolve the Qwen review model: explicit argument, env override, else the pinned default. A malformed id throws naming the variable. */
export function resolveQwenReviewModel(
	env: Record<string, string | undefined> = {},
	configured?: string,
): string {
	const raw = configured?.trim() || env[QWEN_REVIEW_MODEL_ENV]?.trim();
	if (!raw) return QWEN_REVIEW_MODEL;
	if (!MODEL_ID.test(raw)) {
		throw new Error(
			`qwen review: invalid model id ${JSON.stringify(raw)} (${QWEN_REVIEW_MODEL_ENV}); expected letters, digits, ".", "_", ":" or "-"`,
		);
	}
	return raw;
}

/** Env prefixes whose values a Qwen child may inherit as its credentials. */
const QWEN_AUTH_ENV_PREFIXES = ["QWEN_", "OPENAI_"] as const;
/** Additional single auth variable a Qwen child may inherit (OpenAI-compatible route). */
const QWEN_AUTH_ENV_NAMES = ["OPENROUTER_API_KEY"] as const;

/** The variables of `source` a Qwen child may use as its credentials. */
export function qwenAuthEnv(source: Record<string, string | undefined>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined) continue;
		const auth =
			QWEN_AUTH_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
			(QWEN_AUTH_ENV_NAMES as readonly string[]).includes(name);
		if (auth) env[name] = value;
	}
	return env;
}

export interface QwenCompleterOptions {
	/** qwen binary; defaults to `"qwen"`. */
	bin?: string;
	/** Model id sent as `-m`; defaults to {@link QWEN_REVIEW_MODEL}. */
	model?: string;
	/** Reasoning tier written to the scratch settings; defaults to {@link QWEN_REVIEW_EFFORT}. */
	reasoningEffort?: string;
	/** Env the child env is built from; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Working directory for the child. */
	cwd?: string;
	/** Kill deadline for one call; defaults to 300s. */
	timeoutMs?: number;
	/** Process seam; defaults to {@link defaultRun}. Tests inject a fake. */
	run?: Run;
}

/** The scratch `settings.json` body: the only place the qwen CLI reads a reasoning tier. */
function buildQwenSettings(model: string, reasoningEffort: string): string {
	return JSON.stringify({ model: { name: model, reasoningEffort } });
}

/**
 * The only prompt text argv ever carries: a short static instruction.
 * The real prompt travels on stdin (the CLI appends `-p` to stdin input).
 */
export const QWEN_STDIN_INSTRUCTION =
	"The full instructions and content to review are provided on stdin. Follow them exactly and reply as instructed there.";

/** Headless one-shot argv: flags plus the short stdin instruction, plan approval mode (read-only). The payload is NOT here; it goes on stdin. */
function buildQwenArgs(model: string): string[] {
	return ["-m", model, "-o", "json", "--approval-mode", "plan", "-p", QWEN_STDIN_INSTRUCTION];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Child env for one Qwen call: the Muse allowlist (HOME/XDG/PATH/…) plus the
 * child marker, the caller's `QWEN_*`/`OPENAI_*` auth variables when present,
 * and the scratch config dir last so nothing in the source env can redirect it.
 * Returns the env and the exact secret values it carries, for redaction.
 */
function buildQwenChildEnv(
	source: Record<string, string | undefined>,
	configDir: string,
): { env: Record<string, string>; secrets: string[] } {
	const auth = qwenAuthEnv(source);
	const env = { ...buildMuseChildEnv(source), ...auth, QWEN_CONFIG_DIR: configDir };
	return { env, secrets: Object.values(auth).filter((value) => value.trim()) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The message a failed `result` event carries (`error.message`, a string `error`, or `result`), for the failure's lead. */
function qwenEventError(event: Record<string, unknown>): string {
	const error = event.error;
	if (isRecord(error) && typeof error.message === "string" && error.message.trim())
		return error.message.trim();
	if (typeof error === "string" && error.trim()) return error.trim();
	if (typeof event.result === "string" && event.result.trim()) return event.result.trim();
	return `result event reported an error (${String(event.subtype ?? "no subtype")})`;
}

/**
 * Extracts the reply from `qwen -o json` stdout: the event array current CLIs print (the last
 * `type: "result"` event carries the answer, or the error - which leads the failure so a capped
 * log line keeps it), a `{result}` or `{response}` string, a bare JSON string, or plain text.
 * Anything empty fails closed.
 */
function parseQwenReply(stdout: string, ...exactSecrets: string[]): string {
	const text = stdout.trim();
	if (!text) {
		throw new Error("qwen review returned no completion text: empty reply");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	if (Array.isArray(parsed)) {
		const done = [...parsed].reverse().find((e) => isRecord(e) && e.type === "result");
		if (isRecord(done)) {
			if (done.is_error === true) {
				throw new Error(
					redactSecrets(`qwen review failed: ${qwenEventError(done)}`, ...exactSecrets).slice(
						0,
						300,
					),
				);
			}
			if (typeof done.result === "string" && done.result.trim()) return done.result;
		}
		throw new Error(
			`qwen review returned no completion text: no usable result event in ${parsed.length} event(s)`,
		);
	}
	if (typeof parsed === "string") {
		if (parsed.trim()) return parsed;
	} else if (parsed !== null && typeof parsed === "object") {
		const record = parsed as Record<string, unknown>;
		for (const field of ["result", "response"] as const) {
			if (!(field in record)) continue;
			const value: unknown = record[field];
			if (typeof value === "string" && value.trim()) return value;
		}
	}
	throw new Error(
		redactSecrets(
			`qwen review returned no completion text: ${text.slice(0, 300)}`,
			...exactSecrets,
		),
	);
}

/**
 * Builds a completer that runs one headless qwen call per completion. Any
 * transport failure (spawn, non-zero exit, empty/unparseable reply) throws a
 * redacted plain `Error`; the hierarchy caller replaces this bot on any throw.
 */
export function createQwenCompleter(opts: QwenCompleterOptions = {}): MuseCompleter {
	const bin = opts.bin?.trim() || "qwen";
	const model = opts.model?.trim() || QWEN_REVIEW_MODEL;
	const reasoningEffort = opts.reasoningEffort?.trim() || QWEN_REVIEW_EFFORT;
	const run = opts.run ?? defaultRun;
	const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 300_000;
	return async (system, user, signal) => {
		if (signal?.aborted) throw abortError();
		const source = opts.env ?? process.env;
		const configDir = mkdtempSync(join(tmpdir(), "ultrathink-qwen-"));
		try {
			try {
				chmodSync(configDir, 0o700);
			} catch {
				// Best effort: mkdtemp already creates the dir owner-only on POSIX.
			}
			try {
				writeFileSync(join(configDir, "settings.json"), buildQwenSettings(model, reasoningEffort), {
					encoding: "utf8",
					mode: 0o600,
				});
			} catch (error) {
				throw new Error(redactSecrets(`qwen review settings failed: ${errorText(error)}`));
			}
			// Subscription auth files live under the real ~/.qwen (CI materializes
			// them there); the scratch config dir would hide them, so copy the
			// credentials file in unless the caller pinned their own config dir.
			if (!source.QWEN_CONFIG_DIR?.trim()) {
				const home = source.HOME?.trim() || homedir();
				const credsSource = join(home, ".qwen", "subscription_credentials.json");
				if (existsSync(credsSource)) {
					try {
						copyFileSync(credsSource, join(configDir, "subscription_credentials.json"));
						chmodSync(join(configDir, "subscription_credentials.json"), 0o600);
					} catch {
						// Best effort only; env auth may still apply.
					}
				}
			}
			// An empty workspace, so no project settings, hooks or MCP servers load.
			const workDir = join(configDir, "workspace");
			mkdirSync(workDir, { mode: 0o700 });
			const { env, secrets } = buildQwenChildEnv(source, configDir);
			let result: RunResult;
			try {
				result = await run([bin, ...buildQwenArgs(model)], {
					cwd: opts.cwd ?? workDir,
					timeoutMs,
					env,
					exactEnv: true,
					stdin: buildMusePrompt(system, user),
				});
			} catch (error) {
				throw new Error(redactSecrets(`qwen review spawn failed: ${errorText(error)}`, ...secrets));
			}
			if (signal?.aborted) throw abortError();
			if (result.exitCode !== 0) {
				const detail = (result.stderr || result.stdout).trim().slice(0, 300);
				throw new Error(
					redactSecrets(`qwen review failed: exit ${result.exitCode} ${detail}`, ...secrets),
				);
			}
			return parseQwenReply(result.stdout, ...secrets);
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	};
}
