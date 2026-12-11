// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop sandbox hardening (Wave 3 W3a, SPE-47756).
 *
 * The runtime check executes PR code. In-process enforcement, all of it
 * applied before any child exists:
 *  - ENV SCRUB: the child receives ONLY the allowlisted variable names
 *    from the parent environment (config `sandbox.envAllowlist`).
 *    Provider credentials (MUSE_*, QWEN_*, OPENROUTER_*, GH_TOKEN, …)
 *    are never on the shipped allowlist, so they cannot leak in; any
 *    secret-named variable outside the allowlist is stripped by
 *    construction. The canary test in sandbox.test.ts plants such a
 *    variable and proves the sandboxed command cannot read it.
 *  - COMMAND ALLOWLIST: argv[0]'s basename must be on config
 *    `sandbox.commandAllowlist`; anything else is refused before spawn.
 *  - NO SUBSTRATE / CORE ACCESS: there is no network client in this
 *    module and no Substrate/Core endpoint or credential is ever placed
 *    in the child's env (scrub above). Full egress control is the Realm
 *    host's job in production; what is enforceable in-process - env,
 *    command, budgets - is enforced here, and the artefact records it.
 *  - BUDGETS: wall-clock timeout (config `sandbox.timeoutMs`, enforced
 *    by kill), captured-output cap (`sandbox.maxOutputBytes`, enforced
 *    by truncation + kill), and a memory budget (`sandbox.maxMemoryMb`)
 *    enforced by RSS polling on Linux (/proc/<pid>/status) and recorded
 *    in the result either way (`memoryEnforced` says which).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { TrexSandboxConfig } from "./config.ts";

export interface SandboxedRunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** True when the memory budget killed the child. */
	memoryExceeded: boolean;
	/** True when RSS polling was available (Linux /proc) for this run. */
	memoryEnforced: boolean;
	/** Environment variable names actually handed to the child (names only, never values). */
	envNames: readonly string[];
	/** How many parent-env names the scrub stripped. */
	envStripped: number;
	durationMs: number;
}

export class SandboxRefusal extends Error {
	constructor(detail: string) {
		super(`trex sandbox refusal: ${detail}`);
		this.name = "SandboxRefusal";
	}
}

/** Builds the child's environment: allowlisted names only, copied from `source`. Pure. */
export function buildSandboxEnv(
	source: NodeJS.ProcessEnv,
	allowlist: readonly string[],
): { env: Record<string, string>; stripped: number } {
	const env: Record<string, string> = {};
	let stripped = 0;
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined) continue;
		if (allowlist.includes(name)) env[name] = value;
		else stripped += 1;
	}
	return { env, stripped };
}

/** The injectable command-runner seam the loop consumes; the default is `runSandboxed`. */
export type TrexCommandRunner = (
	command: readonly string[],
	options: { cwd: string },
) => Promise<SandboxedRunResult>;

function readRssKb(pid: number): number | undefined {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
		return match ? Number(match[1]) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Runs one command under the sandbox policy. Refuses (throws
 * SandboxRefusal) before spawn when the executable is not allowlisted.
 * Spawn failure (e.g. ENOENT for an allowlisted-but-absent binary) is
 * reported as exitCode null with the OS error on stderr - the loop
 * classifies that as an environment gap, never as a pass.
 */
export function createSandboxRunner(
	config: TrexSandboxConfig,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): TrexCommandRunner {
	return async (command, options) => {
		const started = Date.now();
		const binary = (command[0] ?? "").split("/").pop() ?? "";
		if (command.length === 0 || !config.commandAllowlist.includes(binary)) {
			throw new SandboxRefusal(
				`executable "${binary || "(empty)"}" is not on the sandbox command allowlist`,
			);
		}
		const { env, stripped } = buildSandboxEnv(sourceEnv, config.envAllowlist);
		return await new Promise<SandboxedRunResult>((resolve) => {
			const child = spawn(command[0] as string, command.slice(1), {
				cwd: options.cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let memoryExceeded = false;
			let memoryEnforced = false;
			let settled = false;
			const finish = (exitCode: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearInterval(poll);
				resolve({
					exitCode,
					stdout: stdout.slice(0, config.maxOutputBytes),
					stderr: stderr.slice(0, config.maxOutputBytes),
					timedOut,
					memoryExceeded,
					memoryEnforced,
					envNames: Object.keys(env).sort(),
					envStripped: stripped,
					durationMs: Date.now() - started,
				});
			};
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, config.timeoutMs);
			const poll = setInterval(() => {
				if (child.pid === undefined) return;
				const rssKb = readRssKb(child.pid);
				if (rssKb === undefined) return;
				memoryEnforced = true;
				if (rssKb / 1024 > config.maxMemoryMb) {
					memoryExceeded = true;
					child.kill("SIGKILL");
				}
			}, 25);
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
				if (stdout.length + stderr.length > config.maxOutputBytes * 2) child.kill("SIGKILL");
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
				if (stdout.length + stderr.length > config.maxOutputBytes * 2) child.kill("SIGKILL");
			});
			child.on("error", (error) => {
				stderr += `${error.name}: ${error.message}`;
				finish(null);
			});
			child.on("close", (code) => finish(code));
		});
	};
}
