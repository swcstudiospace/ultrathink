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
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
	// FLOOR DEFENSIVELY: a fractional limit must never index buf at a
	// non-integer offset (which yields undefined and skips the backward
	// walk to a character boundary). Callers validate integrality; this
	// keeps the seam contract true even on a direct call.
	const limit = Math.max(0, Math.floor(maxBytes));
	if (buf.length <= limit) return text;
	let end = limit;
	while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return buf.subarray(0, end).toString("utf8");
}

interface LiveHandle extends SandboxHandle {
	killed: boolean;
	/** Lease duration last chosen for this handle; heartbeat's default. */
	leaseMs: number;
	/** Source checkout the handle's worktree was materialised from. */
	source: string;
	/** Commit SHA pinned at first acquire from `source`; never re-resolved per checkout. */
	pinnedSha: string;
	/** Per-acquisition random parent directory of `workdir` (mkdtemp, 0700). */
	workdirParent: string;
	/** False until the first `run` re-verifies pristine state (see F3 gate there). */
	hasRun: boolean;
	/** Abort controllers of runs currently in flight for this handle. */
	inFlight: Set<AbortController>;
	/** One settling promise per run started, for deferred removal. */
	pendingRuns: Set<Promise<void>>;
	/** Set once removal has been scheduled; repeat scheduling is a no-op. */
	removalScheduled: boolean;
	/**
	 * Re-arm callbacks of in-flight runs, notified by `heartbeat` so a
	 * shortened lease is enforced promptly instead of only when the
	 * originally armed timer happens to fire.
	 */
	expiryRearm: Set<(expiresAt: number, baseNow: number) => void>;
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
	const rawTempRoot = options.tempRoot ?? env.RUNNER_TEMP ?? tmpdir();
	if (typeof rawTempRoot !== "string" || rawTempRoot.length === 0) {
		throw new SandboxError("bad-limits", "expected a non-empty tempRoot");
	}
	// Resolve to an absolute path ONCE, at creation: a relative tempRoot
	// would otherwise be resolved by `git worktree add` (via `-C`) against
	// the source directory while existsSync/cwd resolve it against this
	// process's cwd, materialising a different directory than the handle
	// names. After resolve() every consumer sees the same absolute path.
	const tempRoot = resolve(rawTempRoot);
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
	 * First-acquire HEAD SHA per source checkout, pinned through the
	 * sanitised helper before any payload runs. While any handle (or
	 * pending removal) for the source is live, later acquires from the
	 * same source must resolve to this SHA (and removal re-verifies
	 * it): payload code that reaches the shared common dir can
	 * otherwise rewrite HEAD/the loose ref and have the next acquire
	 * faithfully check out an attacker commit as a "pristine" handle.
	 * The pin is enforced only while the source is busy: once the last
	 * handle for a source has been removed — with any moved HEAD
	 * already reported loudly via `whenIdle` — the pin is re-baselined
	 * to the then-current HEAD (in `removeWorktree`, and defensively
	 * in `acquire` when no handle for the source is live). HEAD only
	 * legitimately advances between ladder steps (e.g. the driver
	 * commits in the source checkout), and a pin that is never
	 * re-baselined would refuse every future acquire from that source
	 * until process restart: a payload rewriting HEAD would DoS the
	 * trusted source permanently instead of failing only its own
	 * handle's removal. Tampering is still reported, never silent.
	 */
	const pinnedHeads = new Map<string, string>();
	/** True while another handle (live or being removed) owns `source`. */
	function sourceBusy(source: string, except?: LiveHandle): boolean {
		for (const record of live.values()) {
			if (record !== except && record.source === source) return true;
		}
		for (const record of pendingRemovals.values()) {
			if (record !== except && record.source === source) return true;
		}
		return false;
	}
	/**
	 * The empty tree: always present in every object store. Used as the
	 * attribute source for host git so no `.gitattributes` from HEAD, the
	 * index, or the worktree can name a filter/textconv driver for a
	 * host-side checkout.
	 */
	const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
	/** Bound on every synchronous host git call; see `hostGit`. */
	const hostGitTimeoutMs = 30_000;

	/**
	 * Sanitised environment for every host git process: no inherited
	 * GIT_* location/config, system and global config pinned to the
	 * empty file (/dev/null) instead of merely suppressing the system
	 * file, and attributes sourced from the empty tree. Pinning global
	 * config matters because payload code can write ~/.gitconfig; with
	 * GIT_CONFIG_GLOBAL pinned, that file is never read by host git.
	 */
	function sanitisedEnv(): Record<string, string> {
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
				key === "GIT_CONFIG_GLOBAL" ||
				key === "GIT_CONFIG_SYSTEM" ||
				key === "GIT_CONFIG_PARAMETERS" ||
				key === "GIT_CONFIG_COUNT" ||
				key.startsWith("GIT_CONFIG_KEY_") ||
				key.startsWith("GIT_CONFIG_VALUE_") ||
				key === "GIT_ATTR_SOURCE" ||
				key === "GIT_SSH" ||
				key === "GIT_SSH_COMMAND" ||
				key === "GIT_ASKPASS" ||
				key === "GIT_PAGER" ||
				key === "GIT_EDITOR" ||
				key === "GIT_SEQUENCE_EDITOR" ||
				key === "GIT_EXTERNAL_DIFF"
			) {
				continue;
			}
			gitEnv[key] = value;
		}
		gitEnv.GIT_CONFIG_NOSYSTEM = "1";
		gitEnv.GIT_CONFIG_SYSTEM = devNull;
		gitEnv.GIT_CONFIG_GLOBAL = devNull;
		gitEnv.GIT_ATTR_SOURCE = emptyTree;
		gitEnv.GIT_TERMINAL_PROMPT = "0";
		return gitEnv;
	}

	/**
	 * Driver names defined in any config host git would read for `cwd`
	 * (local repo config in the shared common dir, plus anything it
	 * includes): filter drivers (`filter.<name>.*`), diff drivers
	 * (`diff.<name>.textconv|command|binary` — textconv commands run on
	 * host diff-like operations when an attribute names the driver, so
	 * they need neutralising exactly like smudge/clean), and merge
	 * drivers (`merge.<name>.driver`). Returns null when listing
	 * fails: proceeding without overrides would leave planted drivers
	 * armed, so callers fail closed instead. Listing config executes
	 * nothing and is itself timeout-bounded.
	 */
	interface DriverNames {
		filters: string[];
		diffs: string[];
		merges: string[];
	}
	function listDriverNames(cwd: string): DriverNames | null {
		const listed = spawnSync("git", ["-C", cwd, "config", "-z", "--list", "--name-only"], {
			encoding: "utf8",
			env: sanitisedEnv(),
			timeout: hostGitTimeoutMs,
			maxBuffer: 10 * 1024 * 1024,
		});
		if (listed.error || listed.status !== 0 || typeof listed.stdout !== "string") return null;
		const filters = new Set<string>();
		const diffs = new Set<string>();
		const merges = new Set<string>();
		for (const entry of listed.stdout.split("\0")) {
			const key = entry.split("\n")[0]?.trim() ?? "";
			const filter = /^filter\.(.+)\.(process|smudge|clean|required)$/i.exec(key);
			if (filter) filters.add(filter[1] as string);
			const diff = /^diff\.(.+)\.(textconv|command|binary)$/i.exec(key);
			if (diff) diffs.add(diff[1] as string);
			const merge = /^merge\.(.+)\.driver$/i.exec(key);
			if (merge) merges.add(merge[1] as string);
		}
		return {
			filters: [...filters].sort(),
			diffs: [...diffs].sort(),
			merges: [...merges].sort(),
		};
	}
	function driverSnapshotOf(names: DriverNames): string {
		return `f:${names.filters.join(",")}|d:${names.diffs.join(",")}|m:${names.merges.join(",")}`;
	}
	/** One-shot driver-name snapshot for `cwd`, or null when listing fails. */
	function driverSnapshot(cwd: string): string | null {
		const names = listDriverNames(cwd);
		return names === null ? null : driverSnapshotOf(names);
	}
	/**
	 * `-c` overrides neutralising every enumerated driver. Enumerating
	 * the defined names is the only way to override them without
	 * knowing them in advance: config has no wildcard override. Filter
	 * drivers are pointed at `cat` (identity) with `required=false`,
	 * diff textconv at `cat` and any custom diff command at `false`,
	 * merge drivers at `true`, so even an attribute reaching
	 * `$GIT_DIR/info/attributes` — which the empty-tree attribute
	 * source does not suppress — cannot execute a planted command
	 * during a host operation.
	 *
	 * Enumeration is inherently racy against a same-user survivor
	 * planting a driver after the listing: the listing is therefore
	 * taken twice and must agree (bounded retries), and null —
	 * "configuration unstable or unreadable" — makes `hostGit` refuse
	 * the operation rather than run it with a possibly incomplete
	 * override set. The residual window is only the gap between the
	 * agreeing second listing and the git exec that follows it;
	 * `acquire` additionally re-snapshots around `worktree add` and
	 * discards the acquisition if the driver set changed during the
	 * checkout itself.
	 */
	function driverOverrides(cwd: string): string[] | null {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const first = listDriverNames(cwd);
			if (first === null) return null;
			const second = listDriverNames(cwd);
			if (second === null) return null;
			if (driverSnapshotOf(first) !== driverSnapshotOf(second)) continue;
			const overrides: string[] = [];
			for (const name of second.filters) {
				overrides.push(
					"-c",
					`filter.${name}.clean=cat`,
					"-c",
					`filter.${name}.smudge=cat`,
					"-c",
					`filter.${name}.process=cat`,
					"-c",
					`filter.${name}.required=false`,
				);
			}
			for (const name of second.diffs) {
				overrides.push(
					"-c",
					`diff.${name}.textconv=cat`,
					"-c",
					`diff.${name}.command=false`,
					"-c",
					`diff.${name}.binary=false`,
				);
			}
			for (const name of second.merges) {
				overrides.push("-c", `merge.${name}.driver=true`);
			}
			return overrides;
		}
		return null;
	}

	/**
	 * Host-side git only: sanitised env (no inherited GIT_* location or
	 * config; system/global config pinned to /dev/null; attributes from
	 * the empty tree) and `-c` overrides that beat any config/hook the
	 * PR-controlled worktree planted in the shared common dir.
	 *
	 * Hooks are pointed at /dev/null — a path that exists and is not a
	 * directory, so git finds no hook file under it. Unlike the previous
	 * random never-created path passed in argv (readable by any
	 * same-user survivor via /proc/<pid>/cmdline, which then creates
	 * that directory and plants a hook), /dev/null needs no secrecy:
	 * same-user payload cannot replace it with a directory.
	 */
	function hostGit(args: string[], cwd: string): SpawnSyncReturns<string> {
		const overrides = driverOverrides(cwd);
		if (overrides === null) {
			// Driver configuration is unstable (changed between the two
			// listings) or unreadable: refuse the operation instead of
			// running it with a possibly incomplete override set, which
			// could leave a just-planted filter/textconv driver armed.
			return {
				pid: 0,
				output: [null, null, null],
				stdout: "",
				stderr: "",
				status: null,
				signal: null,
				error: new Error(
					"git driver configuration changed while enumerating drivers; refusing host git operation",
				),
			};
		}
		return spawnSync(
			"git",
			[
				"-c",
				`core.hooksPath=${devNull}`,
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.pager=cat",
				"-c",
				`core.attributesFile=${devNull}`,
				"-c",
				`core.excludesFile=${devNull}`,
				// Command-line config is applied last, so these beat a
				// hooksPath/sshCommand/helper planted directly in the
				// repo config or pulled in via `include.path`. An empty
				// `credential.helper=` resets any helper list.
				"-c",
				"core.sshCommand=false",
				"-c",
				"core.askPass=false",
				"-c",
				"core.editor=false",
				"-c",
				"credential.helper=",
				"-c",
				"diff.external=false",
				...overrides,
				"-C",
				cwd,
				...args,
			],
			// A hanging host git (locked index, planted helper, ...)
			// must not stall the driver's event loop forever: on
			// timeout `spawnSync` kills the child and reports ETIMEDOUT
			// via `error`, which every caller already surfaces. Filter
			// and hook grandchildren cannot start in the first place:
			// hooks point at /dev/null, attributes come from the empty
			// tree, and every configured filter driver is overridden.
			{
				encoding: "utf8",
				env: sanitisedEnv(),
				timeout: hostGitTimeoutMs,
				maxBuffer: 10 * 1024 * 1024,
			},
		);
	}

	/**
	 * Pristine check for a fresh (or about-to-first-run) worktree:
	 * HEAD is `sha` and the tree is clean. `update-index --refresh`
	 * runs first (its exit ignored) so a same-size/same-mtime rewrite
	 * cannot hide behind the stat cache. Same-user TOCTOU remains in
	 * principle — see the first-run re-verification in `run`.
	 */
	function verifyPristine(dir: string, sha: string): boolean {
		hostGit(["update-index", "-q", "--refresh"], dir);
		const headHost = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], dir);
		const headSha = typeof headHost.stdout === "string" ? headHost.stdout.trim() : "";
		const statusHost = hostGit(["status", "--porcelain"], dir);
		const statusText = typeof statusHost.stdout === "string" ? statusHost.stdout.trim() : "";
		return !(
			headHost.error ||
			headHost.status !== 0 ||
			headSha !== sha ||
			statusHost.error ||
			statusHost.status !== 0 ||
			statusText.length > 0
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
		// The per-acquisition parent held only this worktree.
		rmSync(record.workdirParent, { recursive: true, force: true });
		// Re-verify the source HEAD still resolves to the SHA pinned at
		// first acquire: payload code reaching the shared common dir may
		// have rewritten HEAD/a loose ref during this handle. Removal
		// never silently restores another checkout's HEAD — it fails
		// loud here (surfaced via whenIdle) and the next acquire refuses
		// a moved HEAD against the pin, so tampering cannot pass as
		// pristine materialisation.
		const headNow = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], record.source);
		const shaNow = typeof headNow.stdout === "string" ? headNow.stdout.trim() : "";
		if (headNow.error || headNow.status !== 0 || shaNow !== record.pinnedSha) {
			failures.push(
				headNow.error?.message ??
					(shaNow.length > 0
						? `source HEAD moved from pinned ${record.pinnedSha} to ${shaNow} during handle`
						: "source HEAD no longer resolves to the pinned commit"),
			);
			// The move is still reported above via whenIdle, but do not
			// leave the stale pin armed forever: once no other handle
			// for this source is live, re-baseline to the current HEAD
			// (or drop the pin if HEAD no longer resolves) so future
			// acquires are not permanently refused.
			if (!sourceBusy(record.source, record)) {
				if (/^[0-9a-f]{40,64}$/.test(shaNow)) pinnedHeads.set(record.source, shaNow);
				else pinnedHeads.delete(record.source);
			}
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
			// Pin the commit: resolve HEAD^{commit} once and check out
			// that SHA (never the moving name HEAD). The first acquire
			// from a source records the pin; later acquires that resolve
			// elsewhere fail closed instead of materialising whatever a
			// payload-managed common dir now points HEAD at.
			const shaHost = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], sourceRoot);
			const resolvedSha = typeof shaHost.stdout === "string" ? shaHost.stdout.trim() : "";
			if (shaHost.error || shaHost.status !== 0 || !/^[0-9a-f]{40,64}$/.test(resolvedSha)) {
				const detail =
					shaHost.error?.message ??
					(String(shaHost.stderr ?? "").trim() || "source HEAD does not resolve to a commit");
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			const knownPin = pinnedHeads.get(sourceRoot);
			if (knownPin !== undefined && knownPin !== resolvedSha && sourceBusy(sourceRoot)) {
				throw new SandboxError(
					"transport",
					`runner worktree materialisation failed: source HEAD moved from pinned ${knownPin} to ${resolvedSha}; refusing to materialise a moved HEAD`,
				);
			}
			// Idle source (no live/pending handle): re-baseline the pin
			// to the current HEAD instead of refusing every future
			// acquire until restart. Any move observed at removal was
			// already reported via whenIdle; HEAD legitimately advances
			// between ladder steps.
			pinnedHeads.set(sourceRoot, resolvedSha);
			pinnedHeads.set(sourceRoot, resolvedSha);
			// Cryptographically random token, and a per-acquisition
			// RANDOM parent (mkdtemp, 0700) instead of the predictable
			// <tempRoot>/trex-<runId>/ shared parent a detached survivor
			// could enumerate from its own cwd to find this directory
			// the moment git creates it. After the add, the checkout is
			// verified pristine (HEAD == pin, clean status) before the
			// handle is yielded, so pre-yield tampering fails the acquire.
			const token = `runner-${randomUUID()}`;
			let parent: string;
			try {
				mkdirSync(tempRoot, { recursive: true });
				parent = mkdtempSync(join(tempRoot, `trex-${runId}-`));
			} catch (error) {
				throw new SandboxError(
					"transport",
					`runner worktree materialisation failed: ${error instanceof Error ? error.message : "unknown error"}`,
				);
			}
			const dir = join(parent, `${free}-${token}`);
			// No `worktree prune` here: stale registrations are cleared
			// by the owning handle's `removeWorktree`, and pruning on
			// acquire would delete registrations of unrelated missing
			// worktrees of a shared source checkout as a side effect.
			const driversBefore = driverSnapshot(sourceRoot);
			const added = hostGit(["worktree", "add", "--detach", dir, resolvedSha], sourceRoot);
			const discardPartial = (): void => {
				// `worktree add` may have failed before registering (or
				// remove may fail): prune whenever removal did not
				// verifiably succeed, so no stale registration leaks.
				let removed = false;
				if (existsSync(dir)) {
					const attempt = hostGit(["worktree", "remove", "--force", dir], sourceRoot);
					removed = !attempt.error && attempt.status === 0;
				}
				if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
				rmSync(parent, { recursive: true, force: true });
				if (!removed) hostGit(["worktree", "prune", "--expire", "now"], sourceRoot);
			};
			if (added.error || added.status !== 0 || !existsSync(dir)) {
				discardPartial();
				const detail = added.error?.message ?? (added.stderr || "git worktree add failed").trim();
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			// A driver planted during the checkout (after the override
			// enumeration inside hostGit) invalidates this acquisition.
			const driversAfter = driverSnapshot(sourceRoot);
			if (driversBefore !== null && driversAfter !== null && driversAfter !== driversBefore) {
				discardPartial();
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: git driver configuration changed during worktree add",
				);
			}
			// Pristine verification before yield (see verifyPristine).
			// `run` re-verifies immediately before the first spawn to
			// narrow the remaining same-user TOCTOU window.
			if (!verifyPristine(dir, resolvedSha)) {
				discardPartial();
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: fresh worktree is not pristine at the pinned commit",
				);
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
				pinnedSha: resolvedSha,
				workdirParent: parent,
				hasRun: false,
				inFlight: new Set(),
				pendingRuns: new Set(),
				removalScheduled: false,
				expiryRearm: new Set(),
			};
			live.set(free, handle);
			const {
				killed: _killed,
				leaseMs: _leaseMs,
				source: _source,
				pinnedSha: _pinnedSha,
				workdirParent: _workdirParent,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				removalScheduled: _removalScheduled,
				expiryRearm: _expiryRearm,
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
			// Re-arm in-flight run expiry timers NOW: a shortened lease
			// must be enforced at the new expiry, not only when the
			// timer armed at run start (from the old, longer expiry)
			// eventually fires.
			for (const rearm of record.expiryRearm) rearm(record.expiresAt, now);
			const {
				killed: _killed,
				leaseMs: _leaseMs,
				source: _source,
				pinnedSha: _pinnedSha,
				workdirParent: _workdirParent,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				removalScheduled: _removalScheduled,
				expiryRearm: _expiryRearm,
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
			if (
				maxBytes !== undefined &&
				(!Number.isFinite(maxBytes) || !Number.isInteger(maxBytes) || maxBytes <= 0)
			) {
				throw new SandboxError("bad-command", "expected a positive integer maxBytes");
			}
			// The stored record's workdir wins over the caller-presented
			// handle, so a forged handle cannot steer execution elsewhere.
			const startNow = resolveCheckedNow(runOptions.now, "run");
			const record = liveValid(handle, startNow);
			// F3 gate: re-verify pristine state immediately before the
			// first spawn in this handle. The acquire-time check cannot
			// close the same-user survivor window between yield and
			// first run; this narrows it to the check-to-spawn gap
			// (residual same-user TOCTOU remains, as documented).
			if (!record.hasRun) {
				record.hasRun = true;
				if (!verifyPristine(record.workdir, record.pinnedSha)) {
					live.delete(record.slot);
					releaseRecord(record, true);
					throw new SandboxError(
						"transport",
						"runner worktree is no longer pristine at the pinned commit; refusing to run in a tampered checkout",
					);
				}
			}
			const controller = new AbortController();
			record.inFlight.add(controller);
			// Proactively expire a run still in flight at lease end (no
			// sweep may happen meanwhile): re-arms if heartbeat extended.
			// F4: only durations cross between clocks. The timer delay
			// is the virtual remaining lease; on firing, checkNow comes
			// from ONE clock — the caller's function clock re-read, or
			// (numeric/static now) baseNow + wall elapsed since arming.
			// Virtual and wall epochs are never max()-mixed.
			let expiryTimer: ReturnType<typeof setTimeout> | undefined;
			const armExpiry = (expiresAt: number, baseNow: number): void => {
				const remaining = expiresAt - baseNow;
				const armedAtWall = Date.now();
				const clockIsFunction = typeof runOptions.now === "function";
				expiryTimer = setTimeout(
					() => {
						let checkNow: number;
						if (clockIsFunction) {
							try {
								checkNow = resolveCheckedNow(runOptions.now, "run");
							} catch {
								checkNow = Number.POSITIVE_INFINITY;
							}
						} else {
							checkNow = baseNow + (Date.now() - armedAtWall);
						}
						if (live.get(record.slot) === record && !record.killed && checkNow < record.expiresAt) {
							armExpiry(record.expiresAt, checkNow);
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
			// heartbeat() invokes this to re-arm from the NEW expiry
			// immediately, so shortening the lease takes effect now
			// rather than at the originally armed timer.
			const rearmExpiry = (expiresAt: number, baseNow: number): void => {
				if (expiryTimer !== undefined) clearTimeout(expiryTimer);
				armExpiry(expiresAt, baseNow);
			};
			record.expiryRearm.add(rearmExpiry);
			armExpiry(record.expiresAt, startNow);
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
				record.expiryRearm.delete(rearmExpiry);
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
