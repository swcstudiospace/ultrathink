// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX loop sandbox hardening (Wave 3 W3a, SPE-47756).
 *
 * The runtime check executes PR code. In-process enforcement, all of it
 * applied before any child exists:
 *  - ENV SCRUB: the child receives ONLY the allowlisted variable names
 *    from the parent environment (config `sandbox.envAllowlist`).
 *  - COMMAND ALLOWLIST: argv[0]'s basename must be on config
 *    `sandbox.commandAllowlist`, and inline-code interpreter flags
 *    (`bun -e`, `python3 -c`, …) are refused. NOTE: an allowlist is NOT
 *    a sandbox boundary by itself - an allowlisted test runner still
 *    executes PR test code; full isolation is the Realm host's job.
 *    What is enforced here is env scrub, command choice, and budgets.
 *  - NO SUBSTRATE / CORE ACCESS: no network client in this module and
 *    no credential in the child's env (scrub above).
 *  - BUDGETS: wall-clock timeout, memory budget (RSS polling), and a
 *    captured-output cap enforced INCREMENTALLY: chunks beyond the
 *    per-stream cap are discarded (never accumulated), byte accounting
 *    sets `outputExceeded`, and the child's whole process group is
 *    killed (detached spawn) on timeout/memory/output breach so
 *    grandchildren do not survive the runner.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dangerousInterpreterFlag, type TrexSandboxConfig } from "./config.ts";

export interface SandboxedRunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** True when the memory budget killed the child. */
	memoryExceeded: boolean;
	/** True when output exceeded the per-stream cap (excess discarded, run killed). */
	outputExceeded?: boolean;
	/** True when spawn itself failed (e.g. ENOENT); an environment gap. */
	spawnFailed?: boolean;
	/** True when RSS polling was available (Linux /proc) for this run. */
	memoryEnforced: boolean;
	envNames: readonly string[];
	envStripped: number;
	durationMs: number;
}

export class SandboxRefusal extends Error {
	constructor(detail: string) {
		super(`trex sandbox refusal: ${detail}`);
		this.name = "SandboxRefusal";
	}
}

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

export function createSandboxRunner(
	config: TrexSandboxConfig,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): TrexCommandRunner {
	return async (command, options) => {
		const started = Date.now();
		const rawBinary = command[0] ?? "";
		if (rawBinary.includes("/") || rawBinary.includes("\\")) {
			throw new SandboxRefusal(
				`executable "${rawBinary}" must be a bare allowlisted name, not a path (fail-closed)`,
			);
		}
		const binary = rawBinary;
		if (command.length === 0 || !config.commandAllowlist.includes(binary)) {
			throw new SandboxRefusal(
				`executable "${binary || "(empty)"}" is not on the sandbox command allowlist`,
			);
		}
		const dangerous = dangerousInterpreterFlag(binary, command.slice(1));
		if (dangerous) {
			throw new SandboxRefusal(
				`inline-code interpreter flag "${dangerous}" for "${binary}" is refused; the command allowlist is not a sandbox boundary`,
			);
		}
		const { env, stripped } = buildSandboxEnv(sourceEnv, config.envAllowlist);
		// Never expose the host home to PR code; pin HOME inside the run cwd.
		if (env.HOME !== undefined) env.HOME = options.cwd;
		const cap = config.maxOutputBytes;
		return await new Promise<SandboxedRunResult>((resolve) => {
			const child = spawn(command[0] as string, command.slice(1), {
				cwd: options.cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
			let stdout = "";
			let stderr = "";
			let bytesSeen = 0;
			let timedOut = false;
			let memoryExceeded = false;
			let outputExceeded = false;
			let spawnFailed = false;
			let memoryEnforced = false;
			let settled = false;
			let killSent = false;
			let grace: ReturnType<typeof setTimeout> | undefined;
			const killGroup = (): void => {
				if (killSent) return;
				killSent = true;
				// Kill every known descendant (incl. detached grandchildren
				// in their own process group) by pid, best-effort via /proc.
				if (child.pid !== undefined) {
					const byParent = new Map<number, number[]>();
					try {
						for (const name of readdirSync("/proc")) {
							const m = /^(\d+)$/.exec(name);
							if (!m) continue;
							const stat = readFileSync(`/proc/${m[1]}/stat`, "utf8");
							const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
							byParent.set(ppid, [...(byParent.get(ppid) ?? []), Number(m[1])]);
						}
					} catch { /* /proc unavailable */ }
					const queue = [child.pid];
					while (queue.length) {
						const pid = queue.shift() as number;
						for (const c of byParent.get(pid) ?? []) { queue.push(c); try { process.kill(c, "SIGKILL"); } catch {} }
					}
					try { process.kill(-child.pid, "SIGKILL"); } catch {}
				}
				try { child.kill("SIGKILL"); } catch {}
				child.stdout?.destroy();
				child.stderr?.destroy();
				// Hard bound: settle even if a pipe-holding grandchild
				// prevents the child `close` event from ever firing.
				grace = setTimeout(() => finish(null), 250);
			};
			const finish = (exitCode: number | null) => {
				if (settled) return;
				settled = true;
				if (grace !== undefined) clearTimeout(grace);
				clearTimeout(timer);
				clearInterval(poll);
				resolve({
					exitCode,
					stdout,
					stderr,
					timedOut,
					memoryExceeded,
					outputExceeded,
					spawnFailed,
					memoryEnforced,
					envNames: Object.keys(env).sort(),
					envStripped: stripped,
					durationMs: Date.now() - started,
				});
			};
			const timer = setTimeout(() => {
				timedOut = true;
				killGroup();
			}, config.timeoutMs);
			const poll = setInterval(() => {
				if (child.pid === undefined) return;
				const rssKb = readRssKb(child.pid);
				if (rssKb === undefined) return;
				memoryEnforced = true;
				if (rssKb / 1024 > config.maxMemoryMb) {
					memoryExceeded = true;
					killGroup();
				}
			}, 25);
			const onData = (isStdout: boolean, chunk: Buffer): void => {
				bytesSeen += chunk.length;
				const current = isStdout ? stdout : stderr;
				if (current.length < cap) {
					const kept = current + chunk.toString("utf8").slice(0, cap - current.length);
					if (isStdout) stdout = kept;
					else stderr = kept;
				}
				// Excess is discarded, never accumulated; breach kills the group.
				if (bytesSeen > cap * 2 || (isStdout ? stdout.length : stderr.length) >= cap) {
					outputExceeded = true;
					killGroup();
				}
			};
			child.stdout?.on("data", (chunk: Buffer) => onData(true, chunk));
			child.stderr?.on("data", (chunk: Buffer) => onData(false, chunk));
			child.on("error", (error) => {
				spawnFailed = true;
				if (stderr.length < cap)
					stderr = (stderr + `${error.name}: ${error.message}`).slice(0, cap);
				finish(null);
			});
			child.on("close", (code) => finish(code));
		});
	};
}
