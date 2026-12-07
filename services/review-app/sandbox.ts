// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Bubblewrap sandbox executor for prover witnesses (Phase 170). PR code runs with no network, a
 * read-only checkout bind at `/work`, a tmpfs `/tmp` and HOME, a cleared environment (no token can
 * ride in - the runner contract carries no env at all), and only `/usr` plus the Bun install bound
 * in from the host. A witness that tries to read credentials, write outside its tmpfs, or reach the
 * loopback services fails inside the sandbox and reads as unproven upstream, never as clean.
 *
 * The runner satisfies the prover's `ProverRunner` seam, so `runGauntlet` needs no changes: the
 * pinned command (`bun test <file>` / `bunx tsc`) is wrapped, never edited.
 */
import { spawn } from "node:child_process";
import type { ProverOutcome, ProverRunner } from "../../src/review/prover.ts";

const OUTPUT_CAP_BYTES = 64 * 1024;
const DEFAULT_BUN_DIR = "/opt/ultrathink/bin";

export interface SandboxOptions {
	/** Bubblewrap binary; overridable for tests and nonstandard installs. */
	bwrapPath?: string;
	/** Host directory holding the Bun binaries, bound read-only into the sandbox. */
	bunDir?: string;
	/** Bind the checkout writable instead of read-only (fix-loop test runs on a patched copy only). */
	writableWork?: boolean;
}

/**
 * The exact bwrap argv for one command in a read-only checkout. Exported so tests (and the Phase 175
 * drill) can assert the containment shape without spawning anything.
 */
export function buildSandboxArgs(
	command: readonly string[],
	opts: SandboxOptions & { cwd: string },
): string[] {
	const bunDir = opts.bunDir ?? DEFAULT_BUN_DIR;
	// The bound bunDir leads PATH so the pinned bare `bun` witness command
	// resolves wherever the host keeps Bun, not only at the App-lane default.
	const sandboxPath = `${bunDir}:/usr/bin:/bin`;
	return [
		"--die-with-parent",
		"--unshare-net",
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		"--unshare-user-try",
		"--disable-userns",
		"--hostname",
		"ultrathink-sandbox",
		"--clearenv",
		"--setenv",
		"HOME",
		"/tmp/home",
		"--setenv",
		"PATH",
		sandboxPath,
		"--setenv",
		"CI",
		"1",
		"--setenv",
		"LANG",
		"C.UTF-8",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--tmpfs",
		"/tmp",
		"--dir",
		"/tmp/home",
		"--ro-bind",
		"/usr",
		"/usr",
		"--symlink",
		"usr/bin",
		"/bin",
		"--symlink",
		"usr/lib",
		"/lib",
		"--symlink",
		"usr/lib64",
		"/lib64",
		"--ro-bind-try",
		bunDir,
		bunDir,
		opts.writableWork ? "--bind" : "--ro-bind",
		opts.cwd,
		"/work",
		"--chdir",
		"/work",
		"--",
		...command,
	];
}

/**
 * A `ProverRunner` that executes the pinned command inside bubblewrap with the same outcome shape
 * as the prover's direct runner: capped output, hard timeout via SIGKILL, abort-aware. A spawn
 * failure resolves as an un-runnable outcome (exitCode null), which the prover labels unproven.
 */
export function createSandboxRunner(opts: SandboxOptions = {}): ProverRunner {
	const bwrapPath = opts.bwrapPath ?? "bwrap";
	return (command, runOpts) => {
		const { promise, resolve } = Promise.withResolvers<ProverOutcome>();
		const startedAt = Date.now();
		const child = spawn(bwrapPath, buildSandboxArgs(command, { ...opts, cwd: runOpts.cwd }), {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let capped = false;
		const append = (current: string, chunk: Buffer): string => {
			if (capped) return current;
			const next = current + chunk.toString("utf8");
			if (Buffer.byteLength(next) > OUTPUT_CAP_BYTES) {
				capped = true;
				return next.slice(0, OUTPUT_CAP_BYTES);
			}
			return next;
		};
		const timer = setTimeout(() => child.kill("SIGKILL"), runOpts.timeoutMs);
		const onAbort = (): void => {
			child.kill("SIGKILL");
		};
		runOpts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			stdout = append(stdout, chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = append(stderr, chunk);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			runOpts.signal?.removeEventListener("abort", onAbort);
			resolve({
				exitCode: null,
				stdout,
				stderr: `${stderr}${error.message}`.trim(),
				timedOut: false,
			});
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			runOpts.signal?.removeEventListener("abort", onAbort);
			resolve({
				exitCode: code,
				stdout,
				stderr,
				timedOut: Date.now() - startedAt >= runOpts.timeoutMs && code !== 0,
			});
		});
		return promise;
	};
}
