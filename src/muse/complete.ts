// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * LLM completion for the Muse host path.
 *
 * Calls headless `muse exec` so the plugin reuses whatever login the user already
 * has. Tools are neutered (`--disable-shell --disable-write --disable-web-tools`
 * `--max-model-steps 1`) so the child is a plain completion, and ULTRATHINK_CHILD
 * marks it so hooks do not recurse into themselves. `muse exec` has no
 * `--system-prompt` flag, so the system rides above the user payload in the
 * prompt file. `--provider echo` is the free local test path (it rejects
 * `--model`/`--reasoning-effort`, so the completer omits both there).
 *
 * Auth is the subscription OAuth token in `MUSE_OAUTH_TOKEN`: it is read from the
 * caller env (explicit `opts.env` first, then `process.env`), passed through to
 * the child env only (never argv, never logs), and omitted when absent so the
 * child falls back to the CLI-stored subscription login (planning/KB paths).
 * Only the CI review gate fails closed without it. Error text runs through
 * `redactSecrets` with the live token as an exact secret, so the token never
 * surfaces in errors or reports.
 *
 * The model honors `muse.model` (`DEFAULT_MUSE_CONFIG.model`, empty by
 * default since Phase 168): any non-empty string is passed through as
 * `--model` (Ember-ready, no allowlist); empty/whitespace omits the flag so
 * the CLI session default answers.
 *
 * The child env is an allowlist (Phase 170): only the variables the Muse login
 * and locale need survive, so a parent `GH_TOKEN`, `META_API_KEY`, or any other
 * credential can never ride into a model child by inheritance. `META_API_KEY`
 * matters most - the Muse takes it over the account login, so leaking it
 * would silently leave the subscription lane this transport exists to use.
 */
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	abortError,
	CHILD_ENV,
	CHILD_OUTPUT_CAP_BYTES,
	truncatedReplyError,
	withCompletionReport,
} from "../claude/complete.ts";
import { redactSecrets } from "../redact.ts";
import { type ChildResult, runChild, withTempDir } from "../resilience/child.ts";
import type { RetrySeams } from "../resilience/retry.ts";
import { dropJevKeys } from "../route-defaults.ts";
import { CHILD_PROMPT_SENTINEL } from "../uplift/skill.ts";
import { DEFAULT_MUSE_CONFIG, type MuseEffort } from "./types.ts";

type MuseProvider = "meta" | "echo";
/** Subscription OAuth-token variable headless `muse exec` authenticates with; CI sets it from Actions secrets. */
export const MUSE_OAUTH_TOKEN_ENV = "MUSE_OAUTH_TOKEN";

/** API-key variable headless `muse exec` authenticates with when no subscription OAuth token is present. */
export const MUSE_API_KEY_ENV = "META_API_KEY";

/**
 * The live subscription OAuth token, or undefined when missing/empty (fail closed).
 * Trims surrounding whitespace; a blank token counts as absent. Reads only the
 * given env mapping so callers can pass an explicit `opts.env` in tests.
 */
function museOAuthToken(env: Record<string, string | undefined> = process.env): string | undefined {
	const raw = env[MUSE_OAUTH_TOKEN_ENV];
	if (typeof raw !== "string") return undefined;
	const token = raw.trim();
	return token ? token : undefined;
}

/** Resolves the token for one completion: explicit `opts.env` first, then `process.env`. */
export function resolveMuseOAuthToken(
	optsEnv?: Record<string, string | undefined>,
): string | undefined {
	return museOAuthToken(optsEnv ?? process.env) ?? (optsEnv ? museOAuthToken() : undefined);
}

/**
 * The API key from an explicit env mapping, or undefined when missing/empty.
 * Unlike the OAuth token there is deliberately no process.env fallback: an
 * ambient META_API_KEY must never silently reach a Muse child or override
 * the CLI-stored subscription login; the lane is materialized only by
 * callers that pass the key through `opts.env` on purpose (the Actions BYO
 * channel). Trims whitespace; a blank key counts as absent.
 */
function resolveMuseApiKey(optsEnv?: Record<string, string | undefined>): string | undefined {
	if (!optsEnv) return undefined;
	const raw = optsEnv[MUSE_API_KEY_ENV];
	if (typeof raw !== "string") return undefined;
	const key = raw.trim();
	return key ? key : undefined;
}

/** The only parent variables a Muse child may inherit. Everything else is dropped, credentials first. */
const MUSE_CHILD_ENV_ALLOWLIST: Record<string, true> = {
	HOME: true,
	XDG_CONFIG_HOME: true,
	XDG_CACHE_HOME: true,
	XDG_DATA_HOME: true,
	PATH: true,
	TMPDIR: true,
	LANG: true,
	LC_ALL: true,
	TZ: true,
};

/**
 * The env a Muse child runs with: allowlisted parent values plus the child marker. Jev keys are
 * dropped a second time so a future allowlist widening cannot reintroduce them by accident.
 */
export function buildMuseChildEnv(
	source: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const key of Object.keys(MUSE_CHILD_ENV_ALLOWLIST)) {
		if (source[key] !== undefined) env[key] = source[key];
	}
	env[CHILD_ENV] = "1";
	dropJevKeys(env);
	return env;
}

export interface MuseCompleteOptions {
	bin?: string;
	/**
	 * Model id sent as `--model`. Any non-empty string passes through (Ember-ready, no
	 * allowlist); empty/whitespace omits `--model` so the CLI session default answers.
	 * Callers apply `DEFAULT_MUSE_CONFIG.model` ("" — no pin, session default) by default.
	 */
	model?: string;
	reasoningEffort?: MuseEffort;
	/** Muse preset (e.g. "empty" skips muse-internal tools so one model step suffices). Empty/whitespace omits `--preset`. */
	preset?: string;
	/** Max model steps for one headless call. Default 1 (plain completion); reviews of large diffs need more. */
	maxModelSteps?: number;
	provider?: MuseProvider;
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/**
	 * Explicit env for the child; defaults to `process.env`. `MUSE_OAUTH_TOKEN` is read
	 * from here first (then `process.env`) and passed through to the child env only.
	 */
	env?: Record<string, string | undefined>;
	/** Test seams for the retry backoff (sleep, random); production uses the kernel defaults. */
	retrySeams?: RetrySeams;
}

export type MuseCompleter = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export function buildMuseArgs(
	promptFile: string,
	opts: Pick<
		MuseCompleteOptions,
		"model" | "reasoningEffort" | "provider" | "preset" | "maxModelSteps"
	> = {},
): string[] {
	const echo = opts.provider === "echo";
	const args = [
		"exec",
		"--json",
		"--disable-shell",
		"--disable-write",
		"--disable-web-tools",
		"--max-model-steps",
		String(opts.maxModelSteps && opts.maxModelSteps > 0 ? Math.floor(opts.maxModelSteps) : 1),
	];
	if (echo) {
		args.push("--provider", "echo");
	} else {
		if (opts.model?.trim()) args.push("--model", opts.model.trim());
		if (opts.preset?.trim()) args.push("--preset", opts.preset.trim());
		args.push("--reasoning-effort", opts.reasoningEffort ?? DEFAULT_MUSE_CONFIG.reasoningEffort);
	}
	args.push("--prompt-file", promptFile);
	return args;
}

export function buildMusePrompt(system: string, user: string): string {
	return `${CHILD_PROMPT_SENTINEL}\n<system>\n${system}\n</system>\n\n<user_request>\n${user}\n</user_request>`;
}

/**
 * Extracts the assistant text from `muse exec --json` JSONL: the last `run.terminal.completed` line's text.
 * `exactSecrets` (the live OAuth token) is masked first via `redactSecrets`, so child stderr that echoes the
 * token never surfaces in the thrown error.
 */
export function parseMuseJsonl(
	stdout: string,
	stderr: string,
	code: number,
	...exactSecrets: string[]
): string {
	let terminal: { terminal?: unknown; reason?: unknown; text?: unknown } | undefined;
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || !trimmed.startsWith("{")) continue;
		let event: unknown;
		try {
			event = JSON.parse(trimmed);
		} catch {
			// reason: a line that is not JSON is skipped; a missing terminal event is reported after the loop
			continue;
		}
		if (!event || typeof event !== "object") continue;
		const rec = event as { payload_type?: unknown; payload?: unknown };
		if (rec.payload_type !== "run.terminal.completed") continue;
		if (!rec.payload || typeof rec.payload !== "object") continue;
		terminal = rec.payload as { terminal?: unknown; reason?: unknown; text?: unknown };
	}
	if (terminal?.terminal === "truncated" || terminal?.reason === "max_tokens") {
		throw truncatedReplyError("muse reply was truncated");
	}
	if (!terminal || terminal.terminal !== "completed") {
		const reason =
			typeof terminal?.reason === "string" && terminal.reason ? `: ${terminal.reason}` : "";
		const detail = stderr.trim() || `muse exited ${code}`;
		throw new Error(
			redactSecrets(`muse completion failed${reason} (${detail.slice(0, 300)})`, ...exactSecrets),
		);
	}
	if (typeof terminal.text !== "string" || !terminal.text) {
		throw truncatedReplyError("muse returned no text");
	}
	return terminal.text;
}

/**
 * A hook started by a service inherits that service's PATH, which often omits the per-user install directory. A bare
 * binary name that PATH cannot resolve falls back to `~/.local/bin`, where the Muse installer puts it.
 */
export function resolveMuseBin(bin: string, env: Record<string, string | undefined>): string {
	// Only the default name falls back: a configured `muse.bin` means exactly what it says.
	if (bin !== DEFAULT_MUSE_CONFIG.bin || Bun.which(bin, { PATH: env.PATH ?? "" })) return bin;
	// `which` answers only for an executable file, so a stale or unreadable entry leaves the bare name to fail as before.
	return Bun.which(bin, { PATH: join(env.HOME || homedir(), ".local", "bin") }) ?? bin;
}

export async function museComplete(
	system: string,
	user: string,
	opts: MuseCompleteOptions = {},
): Promise<string> {
	if (opts.signal?.aborted) throw abortError();
	// Optional passthrough: present -> child env only; absent -> the child uses
	// the CLI-stored subscription login, no throw (planning/KB paths). The
	// explicit env wins so tests can inject it; otherwise the process env
	// (CI Actions secret) answers.
	const token = resolveMuseOAuthToken(opts.env);
	// The API key is the fallback credential only: wherever a subscription
	// OAuth token is configured it stays the child's sole credential, and it
	// is read solely from the explicit opts.env (no ambient inheritance).
	const apiKey = token ? undefined : resolveMuseApiKey(opts.env);
	const env = buildMuseChildEnv(opts.env ?? process.env);
	const bin = resolveMuseBin(opts.bin?.trim() || "muse", env);
	if (token) env[MUSE_OAUTH_TOKEN_ENV] = token;
	if (apiKey) env[MUSE_API_KEY_ENV] = apiKey;
	return withCompletionReport(
		() =>
			withTempDir("ultrathink-muse-", async (dir) => {
				const promptFile = join(dir, "prompt.txt");
				try {
					writeFileSync(promptFile, buildMusePrompt(system, user), {
						encoding: "utf8",
						mode: 0o600,
					});
				} catch (error) {
					throw new Error(
						`muse prompt file failed (${error instanceof Error ? error.message : String(error)})`,
					);
				}
				let result: ChildResult;
				try {
					result = await runChild({
						cmd: [bin, ...buildMuseArgs(promptFile, opts)],
						cwd: opts.cwd,
						env,
						...(opts.timeoutMs && opts.timeoutMs > 0 ? { timeoutMs: opts.timeoutMs } : {}),
						signal: opts.signal,
						maxStdoutBytes: CHILD_OUTPUT_CAP_BYTES,
						maxStderrBytes: CHILD_OUTPUT_CAP_BYTES,
					});
				} catch (error) {
					// reason: a spawn failure must never echo the child env (and its token)
					throw new Error(
						redactSecrets(
							`muse spawn failed (${error instanceof Error ? error.message : String(error)})`,
							...(token ? [token] : []),
							...(apiKey ? [apiKey] : []),
						),
					);
				}
				if (result.aborted || opts.signal?.aborted) throw abortError();
				if (result.timedOut) throw new Error(`muse timed out after ${opts.timeoutMs}ms`);
				return parseMuseJsonl(
					result.stdout,
					result.stderr,
					result.code ?? -1,
					...(token ? [token] : []),
					...(apiKey ? [apiKey] : []),
				);
			}),
		opts.signal,
		opts.retrySeams,
	);
}

export function createMuseCompleter(opts: Omit<MuseCompleteOptions, "signal">): MuseCompleter {
	return (system, user, signal) => museComplete(system, user, { ...opts, signal });
}

/**
 * Composite completer: calls `primary`, and on any throw calls `fallback` once with the same
 * arguments. With no fallback it returns `primary` unchanged. This is a transport rescue only:
 * it adds no retries of its own (callers and the review core own the retry budgets) and it
 * cannot attribute its output to a model, so any caller that records a model id for scored
 * output must keep its own attributed fallback instead of wrapping with this helper.
 */
export function createFallbackCompleter(
	primary: MuseCompleter,
	fallback?: MuseCompleter,
): MuseCompleter {
	if (fallback === undefined) return primary;
	return async (system, user, signal) => {
		try {
			return await primary(system, user, signal);
		} catch {
			return fallback(system, user, signal);
		}
	};
}
