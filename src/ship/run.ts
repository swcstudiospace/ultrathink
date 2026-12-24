// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { CLAUDE_API_KEY_ENV, DEEPSEEK_API_KEY_ENV } from "../review/api-providers.ts";
import { dropJevKeys } from "../route-defaults.ts";
import { MUSE_BOT_SECRET_ENVS } from "./muse-bot.ts";
import type { Run } from "./types.ts";

/**
 * Review-leg API keys read in-process by the Claude and DeepSeek legs. With the
 * Jev keys `dropJevKeys` removes (the Qwen and omp legs pass theirs in the env
 * they build), no child inherits a leg key: a child sees one only when its
 * caller passes it in `opts.env`. Without this, each agentic reviewer of an
 * untrusted diff would hold the keys of all the legs.
 */
const REVIEW_LEG_SECRET_ENVS = [CLAUDE_API_KEY_ENV, DEEPSEEK_API_KEY_ENV] as const;

/** Exit code of a child killed at its deadline (the GNU `timeout` convention): a failure, never a clean exit 1. */
const TIMED_OUT_EXIT = 124;
/** Exit code of a child killed by a signal: the shell's 128 base, with the signal named in stderr. */
const KILLED_EXIT = 128;
/** Runs argv synchronously; never throws (spawn failure -> exitCode 127, deadline -> TIMED_OUT_EXIT with a reason). */
export const defaultRun: Run = (argv, opts = {}) => {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	try {
		const inherited: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) inherited[key] = value;
		}
		for (const key of MUSE_BOT_SECRET_ENVS) delete inherited[key];
		for (const key of REVIEW_LEG_SECRET_ENVS) delete inherited[key];
		dropJevKeys(inherited);
		const proc = Bun.spawnSync(argv, {
			cwd: opts.cwd,
			...(opts.env ? { env: { ...inherited, ...opts.env } } : { env: inherited }),
			timeout: timeoutMs,
			stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (proc.exitedDueToTimeout)
			return {
				exitCode: TIMED_OUT_EXIT,
				stdout: proc.stdout?.toString() ?? "",
				stderr: `timed out after ${timeoutMs} ms`,
			};
		if (proc.signalCode)
			return {
				exitCode: KILLED_EXIT,
				stdout: proc.stdout?.toString() ?? "",
				stderr: `killed by ${proc.signalCode}`,
			};
		return {
			exitCode: proc.exitCode ?? 1,
			stdout: proc.stdout?.toString() ?? "",
			stderr: proc.stderr?.toString() ?? "",
		};
	} catch (error) {
		return {
			exitCode: 127,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		};
	}
};
