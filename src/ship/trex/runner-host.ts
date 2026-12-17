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
 *   worktree, never the source checkout. The worktree is added at the
 *   source repository's `HEAD` (resolved to its worktree root, so a
 *   subdirectory of the checkout is accepted): uncommitted or untracked
 *   files in the source are *not* materialised, unlike the Realm
 *   adapter which runs in the caller's directory as-is.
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
 * one is, removal is deferred until the run settles and tracked: call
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
	 * Resolves once every tracked worktree removal has settled,
	 * including removals scheduled while awaiting. Rejects with a
	 * `transport` {@link SandboxError} aggregating every recorded
	 * removal failure; failures are retained, so a later `whenIdle`
	 * re-reports them rather than losing them after the first throw.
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
	/** Lease duration last chosen for this handle; heartbeat's default. */
	leaseMs: number;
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
	const pendingRemovals = new Map<Promise<void>, LiveHandle>();
	const removalFailures: unknown[] = [];

	function handleDir(slot: number): string {
		return join(tempRoot, `trex-${runId}`, String(slot));
	}

	/** Removes one handle's worktree; the source checkout is never touched. */
	function removeWorktree(record: LiveHandle): void {
		const dir = record.workdir;
		// A stale cleanup must never delete a dir a newer handle owns.
		const current = live.get(record.slot);
		if (current && current !== record && current.workdir === dir) return;
		if (!existsSync(dir)) return;
		const failures: string[] = [];
		const removed = spawnSync("git", ["-C", record.source, "worktree", "remove", "--force", dir], {
			encoding: "utf8",
		});
		if (removed.error) {
			failures.push(removed.error.message);
		} else if (removed.status !== 0) {
			failures.push(
				String(removed.stderr ?? "").trim() ||
					`git worktree remove exited with status ${removed.status}`,
			);
		}
		if (existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
			const prune = spawnSync("git", ["-C", record.source, "worktree", "prune"], {
				encoding: "utf8",
			});
			if (prune.error) {
				failures.push(prune.error.message);
			} else if (prune.status !== 0) {
				failures.push(
					String(prune.stderr ?? "").trim() ||
						`git worktree prune exited with status ${prune.status}`,
				);
			}
		}
		if (existsSync(dir)) {
			throw new Error(
				`worktree removal left ${dir} behind${failures.length > 0 ? `: ${failures.join("; ")}` : ""}`,
			);
		}
		// Surface a failed git removal even when the fallback cleaned
		// the directory up, so the leak/registration loss is reported.
		if (failures.length > 0) throw new Error(failures.join("; "));
	}

	/**
	 * Removes the handle's worktree now when nothing is running in it,
	 * else defers removal until the in-flight runs settle and tracks it
	 * for `whenIdle`. The slot stays reserved while a deferred removal
	 * is pending (see `acquire`), and `removeWorktree` re-checks record
	 * identity, so a stale cleanup never deletes a re-acquired dir.
	 * Failures are recorded in `removalFailures` (retained, aggregated
	 * by `whenIdle`) instead of being thrown from a sync release path.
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
		pendingRemovals.set(pending, record);
		const settle = (): void => {
			pendingRemovals.delete(pending);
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
			// A slot with a deferred removal still pending is not free:
			// its cleanup owns the dir and must not race a new handle.
			const pendingDirs = new Set([...pendingRemovals.values()].map((record) => record.workdir));
			const free = Array.from({ length: limits.slots }, (_, slot) => slot).find(
				(slot) => !live.has(slot) && !pendingDirs.has(handleDir(slot)),
			);
			if (free === undefined) {
				const expiries = [...live.values()].map((record) => record.expiresAt);
				throw new SandboxError(
					"no-slots",
					"all sandbox slots are held",
					expiries.length > 0 ? Math.max(Math.min(...expiries) - now, 0) : 0,
				);
			}
			const leaseMs = checkedLease(acquireOptions.leaseMs, limits.leaseMs);
			// Resolve the worktree root first: rejects bare/non-repos and
			// makes a subdirectory argument mean the repo root at HEAD.
			const top = spawnSync("git", ["-C", workdir, "rev-parse", "--show-toplevel"], {
				encoding: "utf8",
			});
			const sourceRoot = typeof top.stdout === "string" ? top.stdout.trim() : "";
			if (top.error || top.status !== 0 || sourceRoot.length === 0) {
				const detail =
					top.error?.message ?? (String(top.stderr ?? "").trim() || "not a git worktree");
				throw new SandboxError(
					"transport",
					`runner worktree materialisation failed: ${detail}`,
				);
			}
			const dir = handleDir(free);
			// A previous crashed host may have left this slot's dir behind;
			// it is this host's own temp area, so clearing it is safe.
			rmSync(dir, { recursive: true, force: true });
			const pruned = spawnSync("git", ["-C", sourceRoot, "worktree", "prune"], { encoding: "utf8" });
			if (pruned.error || pruned.status !== 0) {
				const detail =
					pruned.error?.message ??
					(String(pruned.stderr ?? "").trim() || "git worktree prune failed");
				throw new SandboxError(
					"transport",
					`runner worktree materialisation failed: ${detail}`,
				);
			}
			const added = spawnSync(
				"git",
				["-C", sourceRoot, "worktree", "add", "--detach", dir, "HEAD"],
				{
					encoding: "utf8",
				},
			);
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
				leaseMs,
				source: sourceRoot,
				inFlight: new Set(),
				pendingRuns: new Set(),
			};
			live.set(free, handle);
			const {
				killed: _killed,
				leaseMs: _leaseMs,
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
			// Default is the handle's stored lease duration; issuedAt is
			// preserved so the window never silently shrinks/grows.
			const leaseMs = checkedLease(heartbeatOptions.leaseMs, record.leaseMs);
			if (heartbeatOptions.leaseMs !== undefined) record.leaseMs = leaseMs;
			record.expiresAt = now + leaseMs;
			const {
				killed: _killed,
				leaseMs: _leaseMs,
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
			if (
				!Array.isArray(cmd) ||
				cmd.length === 0 ||
				cmd.some((part) => typeof part !== "string" || part.length === 0)
			) {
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
			const startNow = resolveCheckedNow(runOptions.now, "run");
			const record = liveValid(handle, startNow);
			const controller = new AbortController();
			record.inFlight.add(controller);
			// Proactively expire a run still in flight at lease end (no
			// sweep may happen meanwhile): re-arms if heartbeat extended.
			let expiryTimer: ReturnType<typeof setTimeout> | undefined;
			const armExpiry = (baseNow: number): void => {
				const remaining = record.expiresAt - baseNow;
				const armedAt = Date.now();
				expiryTimer = setTimeout(
					() => {
						let checkNow = baseNow + (Date.now() - armedAt);
						try {
							checkNow = Math.max(
								checkNow,
								resolveCheckedNow(runOptions.now, "run"),
							);
						} catch {
							checkNow = Number.POSITIVE_INFINITY;
						}
						if (
							live.get(record.slot) === record &&
							!record.killed &&
							checkNow < record.expiresAt
						) {
							armExpiry(checkNow);
							return;
						}
						if (live.get(record.slot) === record) {
							live.delete(record.slot);
							releaseRecord(record, true);
						} else {
							controller.abort();
						}
					},
					Math.min(Math.max(remaining, 0), 2_147_483_647),
				);
			};
			armExpiry(startNow);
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
			let result: ChildResult;
			try {
				result = await runPromise;
			} finally {
				if (expiryTimer !== undefined) clearTimeout(expiryTimer);
			}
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
			// Loop: removals scheduled while awaiting must also drain.
			while (pendingRemovals.size > 0) {
				await Promise.allSettled([...pendingRemovals.keys()]);
			}
			if (removalFailures.length > 0) {
				const detail = removalFailures
					.map((error) => (error instanceof Error ? error.message : "unknown error"))
					.join("; ");
				throw new SandboxError("transport", `runner worktree removal failed: ${detail}`);
			}
		},
	};
}

REMOTE_EXIT 0
