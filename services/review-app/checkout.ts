// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pinned checkout preparation for dispatch (Phase 171). The control plane keeps one bare mirror per
 * repository under the state dir and materializes a detached checkout at the exact reviewed head
 * for the worker's prover. The installation token travels only in the git child's environment
 * (`GIT_CONFIG_*` extraheader), never in argv, a remote URL, or a log line.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../../src/redact.ts";

/** Upper bound on one git command, and on all of a checkout's commands together. */
const GIT_TIMEOUT_MS = 10 * 60 * 1000;
/** Time git gets after SIGTERM to remove its lock files before it is killed. */
const GIT_KILL_GRACE_MS = 5000;

class CheckoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckoutError";
	}
}

interface GitRunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** Git child seam: production spawns git; tests record argv/env without a network. */
export type GitRunner = (
	argv: readonly string[],
	opts: { env: Record<string, string | undefined>; signal?: AbortSignal },
) => Promise<GitRunResult>;

/** Spawns git in its own process group so a timeout or abort also stops its transport helpers. */
export function createGitRunner(timeoutMs: number = GIT_TIMEOUT_MS): GitRunner {
	return (argv, opts) => {
		const { promise, resolve } = Promise.withResolvers<GitRunResult>();
		const child = spawn("git", [...argv], {
			env: opts.env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		let stdout = "";
		let stderr = "";
		let stopped: string | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const signalGroup = (signal: NodeJS.Signals): void => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				// reason: the group already exited.
			}
		};
		const terminate = (why: string): void => {
			if (stopped !== undefined) return;
			stopped = why;
			signalGroup("SIGTERM");
			killTimer = setTimeout(() => signalGroup("SIGKILL"), GIT_KILL_GRACE_MS);
		};
		const timer = setTimeout(() => terminate(`timed out after ${timeoutMs}ms`), timeoutMs);
		const abort = (): void => terminate("aborted");
		opts.signal?.addEventListener("abort", abort, { once: true });
		if (opts.signal?.aborted) abort();
		const settle = (result: GitRunResult): void => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			opts.signal?.removeEventListener("abort", abort);
			resolve(result);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) =>
			settle({ exitCode: null, stdout, stderr: `${stderr}${error.message}` }),
		);
		child.on("close", (code) => {
			// A group member that ignores SIGTERM and holds no pipe outlives git: kill it now,
			// before settle() drops the pending SIGKILL.
			if (stopped !== undefined) signalGroup("SIGKILL");
			settle(
				stopped !== undefined
					? { exitCode: null, stdout, stderr: `${stopped} ${stderr}` }
					: { exitCode: code, stdout, stderr },
			);
		});
		return promise;
	};
}

/** The auth env for one fetch: the token rides a git config env pair, never argv or the remote URL. */
export function gitAuthEnv(token: string): Record<string, string | undefined> {
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
	};
}

export interface PreparedCheckout {
	dir: string;
	cleanup(): void;
}

export interface CheckoutDeps {
	stateDir: string;
	runGit?: GitRunner;
	/** Stops the running git command and fails the checkout. */
	signal?: AbortSignal;
	/** Deadline for the whole checkout, so one slow repository cannot hold the queue for longer. */
	timeoutMs?: number;
}

/**
 * Mirrors (or refreshes) the repository and checks out `headSha` detached under a per-job dir.
 * Verifies the checkout HEAD is exactly the reviewed commit before returning it.
 */
export async function prepareCheckout(
	input: { repoId: number; repoFullName: string; headSha: string; jobId: string; token: string },
	deps: CheckoutDeps,
): Promise<PreparedCheckout> {
	const runGit = deps.runGit ?? createGitRunner();
	const deadline = AbortSignal.timeout(deps.timeoutMs ?? GIT_TIMEOUT_MS);
	const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
	const authEnv = gitAuthEnv(input.token);
	const plainEnv: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	const mirrorDir = join(deps.stateDir, "repos", `${input.repoId}.git`);
	const jobDir = join(deps.stateDir, "jobs", input.jobId);
	const checkoutDir = join(jobDir, "checkout");
	mkdirSync(join(deps.stateDir, "repos"), { recursive: true });
	mkdirSync(jobDir, { recursive: true });

	async function git(
		argv: readonly string[],
		env: Record<string, string | undefined>,
	): Promise<string> {
		const result = await runGit(argv, { env, signal });
		if (result.exitCode !== 0) {
			const detail = redactSecrets(result.stderr || result.stdout)
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 200);
			throw new CheckoutError(
				`git ${argv[0] ?? ""} failed (${result.exitCode ?? "no exit code"}): ${detail}`,
			);
		}
		return result.stdout;
	}

	try {
		if (existsSync(join(mirrorDir, "HEAD"))) {
			await git(["-C", mirrorDir, "fetch", "--prune", "origin"], authEnv);
		} else {
			try {
				await git(
					["clone", "--mirror", `https://github.com/${input.repoFullName}.git`, mirrorDir],
					authEnv,
				);
			} catch (error) {
				// A partial mirror would be mistaken for a usable one on the next attempt.
				rmSync(mirrorDir, { recursive: true, force: true });
				throw error;
			}
		}
		await git(["clone", "--shared", "--no-checkout", mirrorDir, checkoutDir], plainEnv);
		await git(["-C", checkoutDir, "checkout", "--detach", input.headSha], plainEnv);
		const head = (await git(["-C", checkoutDir, "rev-parse", "HEAD"], plainEnv)).trim();
		if (head !== input.headSha) {
			throw new CheckoutError(`checkout HEAD ${head} is not the reviewed head ${input.headSha}`);
		}
	} catch (error) {
		rmSync(jobDir, { recursive: true, force: true });
		throw error;
	}
	return {
		dir: checkoutDir,
		cleanup(): void {
			rmSync(jobDir, { recursive: true, force: true });
		},
	};
}
