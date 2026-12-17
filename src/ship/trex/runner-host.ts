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
 *   (SIGTERM, then SIGKILL after a grace), so no same-group grandchild
 *   survives a timed-out step. A descendant that detaches into its own
 *   session/process group (`detached: true`/`setsid`) is a known,
 *   accepted containment hole, not a mitigated one: it escapes the
 *   process-group kill, is absent from `pendingRuns`/`pendingRemovals`,
 *   and `yield`/`kill`/`killAll`/`whenIdle` can all settle while it
 *   lives. It keeps running as the driver user until the job ends, so
 *   within the job it can write to the source checkout and the job
 *   workspace (via absolute paths or the shared git common dir, not
 *   only its old cwd) and exhaust CPU, memory, or disk. The only bound
 *   is external: the single-use-job VM is destroyed at job end. The
 *   unique per-acquisition workdir path stops a survivor writing to a
 *   released handle's old path contaminating the *next* handle's
 *   checkout; it confines the survivor in no other way. Output capture is bounded at the caller's
 *   `maxBytes` (UTF-8 bytes), exactly as `runRepro` expects; a non-zero
 *   exit is a result, not a throw (contract parity with the Realm
 *   adapter).
 * - `heartbeat` extends only the local lease (there is no daemon lease
 *   to extend). `yield`/`kill` release the handle; `kill` also aborts
 *   any in-flight run for the handle, terminating its process group.
 *   Releasing removes the worktree (`git worktree remove --force`,
 *   falling back to a directory removal plus
 *   `git worktree prune --expire now` when the directory is already
 *   gone, so its registration is still cleared) and leaves the source
 *   checkout untouched. Every host-side git command runs through a
 *   sanitised helper (hooks pointed at a never-created random path the
 *   same-user payload cannot guess or plant into, fsmonitor/pager/
 *   ssh/credential helpers neutralised, `GIT_*` location/config
 *   variables stripped, and a bounded `spawnSync` timeout so a hanging
 *   host git cannot stall the driver), so code run in a handle cannot
 *   make the next host-side git operation execute hooks or config it
 *   planted in the shared common dir.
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
	 * removal failure. Recorded failures are reported once and then
	 * cleared, so a later `whenIdle` can succeed again instead of
	 * re-throwing the same failure forever.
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

/** Truncates to at most `maxBytes` UTF-8 bytes, never splitting a character. */
function truncateByBytes(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
	return buf.subarray(0, end).toString("utf8");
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
	/** Set once removal has been scheduled; repeat scheduling is a no-op. */
	removalScheduled: boolean;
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
	const pendingRemovals = new Map<Promise<void>, LiveHandle>();
	/** Slots whose deferred removal has not fully settled; never reusable. */
	const pendingSlots = new Set<number>();
	const removalFailures: unknown[] = [];
	/**
	 * Hooks path host git is pointed at. It is never created and its
	 * name carries a random UUID, so the same-user payload (whose cwd
	 * is a sibling under `tempRoot`) can neither guess it nor plant an
	 * executable hook into it; git finds no hook file there.
	 */
	const hooksPath = join(tempRoot, `trex-${runId}-hooks-${randomUUID()}`);
	/** Bound on every synchronous host git call; see `hostGit`. */
	const hostGitTimeoutMs = 30_000;

	/**
	 * Host-side git only: sanitised env (no inherited GIT_* location or
	 * config) and `-c` overrides that beat any config/hook the
	 * PR-controlled worktree planted in the shared common dir.
	 */
	function hostGit(args: string[], cwd: string) {
		const gitEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value === undefined) continue;
			if (
				key === "GIT_DIR" ||
				key === "GIT_WORK_TREE" ||
				key === "GIT_COMMON_DIR" ||
				key === "GIT_INDEX_FILE" ||
				key === "GIT_OBJECT_DIRECTORY" ||
				key === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ||
				key === "GIT_CONFIG" ||
				key === "GIT_CONFIG_PARAMETERS" ||
				key === "GIT_CONFIG_COUNT" ||
				key.startsWith("GIT_CONFIG_KEY_") ||
				key.startsWith("GIT_CONFIG_VALUE_") ||
				key === "GIT_SSH" ||
				key === "GIT_SSH_COMMAND" ||
				key === "GIT_ASKPASS" ||
				key === "GIT_PAGER"
			) {
				continue;
			}
			gitEnv[key] = value;
		}
		gitEnv.GIT_CONFIG_NOSYSTEM = "1";
		gitEnv.GIT_TERMINAL_PROMPT = "0";
		return spawnSync(
			"git",
			[
				"-c",
				`core.hooksPath=${hooksPath}`,
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.pager=cat",
				// Command-line config is applied last, so these beat a
				// hooksPath/sshCommand/helper planted directly in the
				// repo config or pulled in via `include.path`. An empty
				// `credential.helper=` resets any helper list.
				"-c",
				"core.sshCommand=false",
				"-c",
				"credential.helper=",
				"-C",
				cwd,
				...args,
			],
			// A hanging host git (locked index, planted helper, ...)
			// must not stall the driver's event loop forever: on
			// timeout `spawnSync` kills the child and reports ETIMEDOUT
			// via `error`, which every caller already surfaces.
			{ encoding: "utf8", env: gitEnv, timeout: hostGitTimeoutMs, maxBuffer: 10 * 1024 * 1024 },
		);
	}

	/** Removes one handle's worktree; the source checkout is never touched. */
	function removeWorktree(record: LiveHandle): void {
		const dir = record.workdir;
		// No liveness check: the only barrier against a stale cleanup
		// deleting a re-acquired dir is that every acquisition's dir
		// embeds a random UUID, so paths never collide. Repeat
		// scheduling is separately made a no-op by `removalScheduled`.
		const failures: string[] = [];
		// Prune is needed when the dir is already gone (a payload may
		// delete its own worktree, leaving a stale registration in the
		// source common dir) or when the rmSync fallback below removes
		// it. A successful `worktree remove` needs no prune, and
		// skipping it avoids pruning unrelated missing worktrees.
		let needsPrune = !existsSync(dir);
		if (!needsPrune) {
			const removed = hostGit(["worktree", "remove", "--force", dir], record.source);
			if (removed.error) {
				failures.push(removed.error.message);
			} else if (removed.status !== 0) {
				failures.push(
					String(removed.stderr ?? "").trim() ||
						`git worktree remove exited with status ${removed.status}`,
				);
			}
		}
		if (existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
			needsPrune = true;
		}
		if (needsPrune) {
			const prune = hostGit(["worktree", "prune", "--expire", "now"], record.source);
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
	 * for `whenIdle`. The slot stays in `pendingSlots` until the
	 * tracked removal (including failure recording) settles, each
	 * acquisition uses a unique random workdir path (the actual barrier
	 * against a stale cleanup hitting a re-acquired checkout), and
	 * `removalScheduled` makes scheduling the same record twice a
	 * no-op. Failures are recorded in
	 * `removalFailures` (reported once by `whenIdle`, then cleared)
	 * instead of being thrown from a sync release path.
	 */
	function scheduleRemoval(record: LiveHandle): void {
		if (record.removalScheduled) return;
		record.removalScheduled = true;
		if (record.inFlight.size === 0) {
			try {
				removeWorktree(record);
			} catch (error) {
				removalFailures.push(error);
			}
			return;
		}
		pendingSlots.add(record.slot);
		const pending: Promise<void> = (async () => {
			await Promise.allSettled([...record.pendingRuns]);
			removeWorktree(record);
		})();
		// The tracked promise includes failure recording and slot
		// release, so `whenIdle` awaiting it cannot miss a failure or
		// free the slot before removal fully completes.
		const holder: { tracked?: Promise<void> } = {};
		const settle = (): void => {
			if (holder.tracked) pendingRemovals.delete(holder.tracked);
			pendingSlots.delete(record.slot);
		};
		const tracked: Promise<void> = pending.then(
			() => settle(),
			(error: unknown) => {
				removalFailures.push(error);
				settle();
			},
		);
		holder.tracked = tracked;
		pendingRemovals.set(tracked, record);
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
			// its cleanup owns the slot until removal fully settles.
			const free = Array.from({ length: limits.slots }, (_, slot) => slot).find(
				(slot) => !live.has(slot) && !pendingSlots.has(slot),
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
			const topHost = hostGit(["rev-parse", "--show-toplevel"], workdir);
			const top = topHost;
			const sourceRoot = typeof top.stdout === "string" ? top.stdout.trim() : "";
			if (top.error || top.status !== 0 || sourceRoot.length === 0) {
				const detail =
					top.error?.message ?? (String(top.stderr ?? "").trim() || "not a git worktree");
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			// Cryptographically random token, and a unique per-acquisition
			// dir: stale cleanup or a detached survivor writing to an old
			// path can never hit this handle's checkout.
			const token = `runner-${randomUUID()}`;
			const dir = join(tempRoot, `trex-${runId}`, `${free}-${token}`);
			rmSync(dir, { recursive: true, force: true });
			// No `worktree prune` here: stale registrations are cleared
			// by the owning handle's `removeWorktree`, and pruning on
			// acquire would delete registrations of unrelated missing
			// worktrees of a shared source checkout as a side effect.
			const added = hostGit(["worktree", "add", "--detach", dir, "HEAD"], sourceRoot);
			if (added.error || added.status !== 0 || !existsSync(dir)) {
				rmSync(dir, { recursive: true, force: true });
				const detail = added.error?.message ?? (added.stderr || "git worktree add failed").trim();
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			const handle: LiveHandle = {
				slot: free,
				token,
				workdir: dir,
				issuedAt: now,
				expiresAt: now + leaseMs,
				killed: false,
				leaseMs,
				source: sourceRoot,
				inFlight: new Set(),
				pendingRuns: new Set(),
				removalScheduled: false,
			};
			live.set(free, handle);
			const {
				killed: _killed,
				leaseMs: _leaseMs,
				source: _source,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				removalScheduled: _removalScheduled,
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
				removalScheduled: _removalScheduled,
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
							checkNow = Math.max(checkNow, resolveCheckedNow(runOptions.now, "run"));
						} catch {
							checkNow = Number.POSITIVE_INFINITY;
						}
						if (live.get(record.slot) === record && !record.killed && checkNow < record.expiresAt) {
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
				stdout: maxBytes === undefined ? result.stdout : truncateByBytes(result.stdout, maxBytes),
				stderr: maxBytes === undefined ? result.stderr : truncateByBytes(result.stderr, maxBytes),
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
				// Tracked promises include failure recording + slot release.
				await Promise.allSettled([...pendingRemovals.keys()]);
			}
			if (removalFailures.length > 0) {
				const failures = removalFailures.splice(0, removalFailures.length);
				const detail = failures
					.map((error) => (error instanceof Error ? error.message : "unknown error"))
					.join("; ");
				throw new SandboxError("transport", `runner worktree removal failed: ${detail}`);
			}
		},
	};
}
