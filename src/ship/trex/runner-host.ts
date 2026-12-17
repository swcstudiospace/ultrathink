// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Runner sandbox adapter for the TREX host contract (SPE-51264, TREX
 * offload design §C-1).
 *
 * The GitHub-hosted runner is itself the sandbox for TREX in CI: a
 * single-use VM, created for the job and destroyed at its end, already
 * trusted to check out the PR and run the driver over it. This adapter
 * implements the host-agnostic {@link SandboxHost} contract over plain
 * child processes in the job workspace, so `ladder.ts` and
 * `reproduce.ts` need no changes when host resolution (SPE-51265)
 * selects it.
 *
 * Bookkeeping mirrors `realm-host.ts` exactly (lease map, sweep-on-read,
 * token-checked operations, fail-closed clocks) so the two adapters are
 * interchangeable at the contract. The differences are the transport:
 *
 * - `acquire` materialises the PR-head checkout the caller passes in as
 *   a **git worktree** under the job temp area
 *   (`<tempRoot>/trex-<runId>/<slot>`), cheaper than a copy because the
 *   driver already holds a full checkout. The handle's `workdir` is the
 *   worktree, never the source checkout.
 * - `run` spawns the argv directly (no shell) in the handle workdir
 *   through the `src/resilience/child.ts` runner: the child leads its
 *   own process group, and the timeout race terminates the whole group
 *   (SIGTERM, then SIGKILL after a grace), so no grandchild survives a
 *   timed-out step. Output capture is bounded at the caller's
 *   `maxBytes`, exactly as `runRepro` expects; a non-zero exit is a
 *   result, not a throw (contract parity with the Realm adapter).
 * - `heartbeat` extends only the local lease (there is no daemon lease
 *   to extend). `yield`/`kill` release the handle; `kill` also aborts
 *   any in-flight run for the handle, terminating its process group.
 *   Releasing removes the worktree (`git worktree remove --force`,
 *   falling back to a directory removal plus `git worktree prune`) and
 *   leaves the source checkout untouched.
 * - Slots default to **1 per job**: parallelism across PRs is provided
 *   by Actions itself; the ladder's concurrency caps keep their meaning
 *   within the job.
 *
 * Because the contract's release methods are synchronous, worktree
 * removal is synchronous when no run is in flight for the handle; when
 * one is, removal is deferred until the run settles and tracked — call
 * {@link RunnerSandboxHost.whenIdle} to await outstanding removals (a
 * failed removal rejects `whenIdle`, it is never swallowed silently).
 * TREX stays advisory: this adapter changes where TREX executes, never
 * what its verdict does.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChildResult, runChild } from "../../resilience/child.ts";
import {
	SandboxError,
	type AcquireOptions,
	type RunOptions,
	type SandboxClock,
	type SandboxHandle,
	type SandboxHost,
	type SandboxLimits,
	type SandboxRunResult,
} from "./host.ts";

/** The child-process seam: defaults to the `src/resilience/child.ts` runner. */
export type RunnerSpawn = (options: {
	cmd: string[];
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	maxStdoutBytes?: number;
	maxStderrBytes?: number;
}) => Promise<ChildResult>;

export interface RunnerHostOptions {
	limits?: Partial<SandboxLimits>;
	/**
	 * Root for handle worktrees. Defaults to `env.RUNNER_TEMP` (set by
	 * the GitHub Actions runner), falling back to `os.tmpdir()`.
	 */
	tempRoot?: string;
	/**
	 * Run identifier used in the handle directory name. Defaults to
	 * `env.GITHUB_RUN_ID`/`GITHUB_RUN_ATTEMPT` when present, else a
	 * local random suffix.
	 */
	runId?: string;
	/** Environment consulted for the defaults above. Defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Spawn seam for tests; defaults to the child.ts `runChild` runner. */
	spawn?: RunnerSpawn;
}

/** A {@link SandboxHost} plus a drain for tracked asynchronous cleanup. */
export interface RunnerSandboxHost extends SandboxHost {
	/**
	 * Resolves once every tracked worktree removal has settled. Rejects
	 * with a `transport` {@link SandboxError} when a removal failed.
	 */
	whenIdle(): Promise<void>;
}

function resolveNow(now: number | SandboxClock | undefined): number {
	if (typeof now === "function") return now();
	return now ?? Date.now();
}

function resolveCheckedNow(now: number | SandboxClock | undefined, where: string): number {
	const resolved = resolveNow(now);
	if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
		throw new SandboxError("bad-clock", `expected a finite clock at ${where}`);
	}
	return resolved;
}

function checkedLease(leaseMs: number | undefined, fallback: number): number {
	const resolved = leaseMs ?? fallback;
	if (!Number.isFinite(resolved) || resolved <= 0) {
		throw new SandboxError("bad-limits", "expected a finite leaseMs > 0");
	}
	return resolved;
}

/** Keeps a run id safe as a single directory name segment. */
function sanitiseRunId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
	return cleaned.length > 0 ? cleaned : "local";
}

interface LiveHandle extends SandboxHandle {
	killed: boolean;
	/** Source checkout the handle's worktree was materialised from. */
	source: string;
	/** Abort controllers of runs currently in flight for this handle. */
	inFlight: Set<AbortController>;
	/** One settling promise per run started, for deferred removal. */
	pendingRuns: Set<Promise<void>>;
}

/**
 * Creates a {@link SandboxHost} over plain child processes on the
 * current (runner) host. Slot, lease, and no-preemption semantics
 * mirror the Realm adapter in `realm-host.ts`; only `run` and the
 * worktree materialisation/removal touch the outside world, so
 * `heartbeat` stays synchronous and deterministic.
 */
export function createRunnerSandboxHost(options: RunnerHostOptions = {}): RunnerSandboxHost {
	const env = options.env ?? process.env;
	const limits: SandboxLimits = {
		slots: options.limits?.slots ?? 1,
		leaseMs: options.limits?.leaseMs ?? 60_000,
	};
	if (!Number.isInteger(limits.slots) || limits.slots <= 0) {
		throw new SandboxError("bad-limits", "expected a positive integer slot count");
	}
	checkedLease(limits.leaseMs, 1);
	const spawn: RunnerSpawn = options.spawn ?? ((spawnOptions) => runChild(spawnOptions));
	if (typeof spawn !== "function") {
		throw new SandboxError("bad-limits", "expected a spawn function when one is supplied");
	}
	const tempRoot = options.tempRoot ?? env.RUNNER_TEMP ?? tmpdir();
	if (typeof tempRoot !== "string" || tempRoot.length === 0) {
		throw new SandboxError("bad-limits", "expected a non-empty tempRoot");
	}
	const runId = sanitiseRunId(
		options.runId ??
			(env.GITHUB_RUN_ID
				? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`
				: `local-${randomUUID()}`),
	);
	const live = new Map<number, LiveHandle>();
	let tokenCounter = 0;
	const removalsInFlight = new Set<Promise<void>>();
	const removalFailures: unknown[] = [];

	function handleDir(slot: number): string {
		return join(tempRoot, `trex-${runId}`, String(slot));
	}

	/** Removes one handle's worktree; the source checkout is never touched. */
	function removeWorktree(record: LiveHandle): void {
		const dir = record.workdir;
		if (existsSync(dir)) {
			const removed = spawnSync(
				"git",
				["-C", record.source, "worktree", "remove", "--force", dir],
				{
					encoding: "utf8",
				},
			);
			if (existsSync(dir)) {
				rmSync(dir, { recursive: true, force: true });
				spawnSync("git", ["-C", record.source, "worktree", "prune"], { encoding: "utf8" });
			}
			if (removed.error) throw removed.error;
		}
		if (existsSync(dir)) {
			throw new Error(`worktree removal left ${dir} behind`);
		}
	}

	/**
	 * Removes the handle's worktree now when nothing is running in it,
	 * else defers removal until the in-flight runs settle and tracks it
	 * for `whenIdle`. Removal is keyed to this exact record, so a slot
	 * re-acquired in the meantime is never removed by a stale cleanup.
	 */
	function scheduleRemoval(record: LiveHandle): void {
		if (record.inFlight.size === 0) {
			try {
				removeWorktree(record);
			} catch (error) {
				removalFailures.push(error);
			}
			return;
		}
		const pending: Promise<void> = (async () => {
			await Promise.allSettled([...record.pendingRuns]);
			removeWorktree(record);
		})();
		removalsInFlight.add(pending);
		const settle = (): void => {
			removalsInFlight.delete(pending);
		};
		pending.then(settle, (error: unknown) => {
			removalFailures.push(error);
			settle();
		});
	}

	function releaseRecord(record: LiveHandle, abortRuns: boolean): void {
		if (abortRuns) {
			for (const controller of record.inFlight) controller.abort();
		}
		scheduleRemoval(record);
	}

	function release(handle: SandboxHandle, abortRuns: boolean): boolean {
		const record = live.get(handle.slot);
		if (!record || record.token !== handle.token) return false;
		live.delete(handle.slot);
		releaseRecord(record, abortRuns);
		return true;
	}

	function liveValid(handle: SandboxHandle, now: number): LiveHandle {
		const record = live.get(handle.slot);
		if (!record || record.token !== handle.token || record.killed) {
			throw new SandboxError("unknown-handle", "no live handle for this slot and token");
		}
		if (now >= record.expiresAt) {
			live.delete(handle.slot);
			releaseRecord(record, true);
			throw new SandboxError("expired", "handle lease has expired");
		}
		return record;
	}

	function sweep(now: number): void {
		for (const [slot, record] of live) {
			if (now >= record.expiresAt) {
				live.delete(slot);
				releaseRecord(record, true);
			}
		}
	}

	return {
		limits,
		acquire(workdir: string, acquireOptions: AcquireOptions = {}): SandboxHandle {
			if (typeof workdir !== "string" || workdir.length === 0) {
				throw new SandboxError("bad-limits", "expected a non-empty workdir");
			}
			const now = resolveCheckedNow(acquireOptions.now, "acquire");
			sweep(now);
			const free = Array.from({ length: limits.slots }, (_, slot) => slot).find(
				(slot) => !live.has(slot),
			);
			if (free === undefined) {
				const earliest = Math.min(...[...live.values()].map((record) => record.expiresAt));
				throw new SandboxError(
					"no-slots",
					"all sandbox slots are held",
					Math.max(earliest - now, 0),
				);
			}
			const leaseMs = checkedLease(acquireOptions.leaseMs, limits.leaseMs);
			const dir = handleDir(free);
			// A previous crashed host may have left this slot's dir behind;
			// it is this host's own temp area, so clearing it is safe.
			rmSync(dir, { recursive: true, force: true });
			spawnSync("git", ["-C", workdir, "worktree", "prune"], { encoding: "utf8" });
			const added = spawnSync("git", ["-C", workdir, "worktree", "add", "--detach", dir, "HEAD"], {
				encoding: "utf8",
			});
			if (added.error || added.status !== 0 || !existsSync(dir)) {
				rmSync(dir, { recursive: true, force: true });
				const detail = added.error?.message ?? (added.stderr || "git worktree add failed").trim();
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			tokenCounter += 1;
			const handle: LiveHandle = {
				slot: free,
				token: `runner-${tokenCounter}`,
				workdir: dir,
				issuedAt: now,
				expiresAt: now + leaseMs,
				killed: false,
				source: workdir,
				inFlight: new Set(),
				pendingRuns: new Set(),
			};
			live.set(free, handle);
			const {
				killed: _killed,
				source: _source,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				...publicHandle
			} = handle;
			return publicHandle;
		},
		heartbeat(handle: SandboxHandle, heartbeatOptions = {}): SandboxHandle {
			const now = resolveCheckedNow(heartbeatOptions.now, "heartbeat");
			const record = liveValid(handle, now);
			const leaseMs = checkedLease(heartbeatOptions.leaseMs, record.expiresAt - record.issuedAt);
			record.expiresAt = now + leaseMs;
			record.issuedAt = now;
			const {
				killed: _killed,
				source: _source,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				...publicHandle
			} = { ...record };
			return publicHandle;
		},
		yield(handle: SandboxHandle): void {
			release(handle, false);
		},
		async run(
			handle: SandboxHandle,
			cmd: readonly string[],
			runOptions: RunOptions,
		): Promise<SandboxRunResult> {
			if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== "string")) {
				throw new SandboxError("bad-command", "expected a non-empty string command");
			}
			if (!Number.isFinite(runOptions.timeoutMs) || runOptions.timeoutMs <= 0) {
				throw new SandboxError("bad-command", "expected a finite timeoutMs > 0");
			}
			const maxBytes = runOptions.maxBytes;
			if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
				throw new SandboxError("bad-command", "expected a finite maxBytes > 0");
			}
			// The stored record's workdir wins over the caller-presented
			// handle, so a forged handle cannot steer execution elsewhere.
			const record = liveValid(handle, resolveCheckedNow(runOptions.now, "run"));
			const controller = new AbortController();
			record.inFlight.add(controller);
			const runPromise = (async (): Promise<ChildResult> => {
				try {
					return await spawn({
						cmd: [...cmd],
						cwd: record.workdir,
						timeoutMs: runOptions.timeoutMs,
						signal: controller.signal,
						...(maxBytes === undefined
							? {}
							: { maxStdoutBytes: maxBytes, maxStderrBytes: maxBytes }),
					});
				} catch (error) {
					throw new SandboxError(
						"transport",
						`runner spawn failed: ${error instanceof Error ? error.message : "unknown error"}`,
					);
				} finally {
					record.inFlight.delete(controller);
				}
			})();
			const settled: Promise<void> = runPromise.then(
				() => undefined,
				() => undefined,
			);
			record.pendingRuns.add(settled);
			settled.then(() => record.pendingRuns.delete(settled));
			const result = await runPromise;
			return {
				// A run ended by kill has no exit code of its own, whatever
				// the shell of the child reported while being terminated.
				exitCode: controller.signal.aborted ? null : result.code,
				stdout: maxBytes === undefined ? result.stdout : result.stdout.slice(0, maxBytes),
				stderr: maxBytes === undefined ? result.stderr : result.stderr.slice(0, maxBytes),
				timedOut: result.timedOut,
			};
		},
		kill(handle: SandboxHandle): void {
			const record = live.get(handle.slot);
			if (!record || record.token !== handle.token) return;
			record.killed = true;
			release(handle, true);
		},
		killAll(): number {
			const records = [...live.values()];
			live.clear();
			for (const record of records) {
				record.killed = true;
				releaseRecord(record, true);
			}
			return records.length;
		},
		liveHandles(now?: number | SandboxClock): number {
			sweep(resolveCheckedNow(now, "liveHandles"));
			return live.size;
		},
		async whenIdle(): Promise<void> {
			const pending = [...removalsInFlight];
			if (pending.length > 0) {
				await Promise.allSettled(pending);
			}
			if (removalFailures.length > 0) {
				const [first] = removalFailures.splice(0, removalFailures.length);
				throw new SandboxError(
					"transport",
					`runner worktree removal failed: ${first instanceof Error ? first.message : "unknown error"}`,
				);
			}
		},
	};
}
