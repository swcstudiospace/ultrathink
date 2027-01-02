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
 *   adapter which runs in the caller's directory as-is. A dirty source
 *   checkout is accepted: its tracked leaves are pinned (digest/mode/
 *   link, or absence) at this host's first acquire from that source,
 *   and later changes to them fail closed instead of re-baselining.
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
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fchmodSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { escapeRegExp, fillExportStars, fillPathStar } from "../../pattern-text.ts";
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
	type SuiteRewriteRecord,
} from "./host.ts";

/** The child-process seam: defaults to the `src/resilience/child.ts` runner. */
type RunnerSpawn = (options: {
	cmd: string[];
	cwd?: string;
	env?: Record<string, string | undefined>;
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
	/**
	 * Trusted expected HEAD SHA for every acquire from this host. When
	 * set, an acquire whose source HEAD resolves elsewhere is refused
	 * (busy or idle), so a HEAD moved in the shared common dir between
	 * handles cannot be silently re-baselined as pristine. A caller
	 * whose HEAD legitimately advanced re-baselines explicitly by
	 * creating a host with the new expected SHA. When unset, the
	 * first-acquire pin for a source persists for the host's lifetime.
	 */
	expectedHeadSha?: string;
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
	/** Value-sensitive combined dangerous-config fingerprint pinned at acquire (F-2/F-3). */
	configFingerprint: string;
	/** Base64 info/attributes content at acquire (null = absent); restored on removal. */
	infoAttrsBaseline: string | null;
	/** Per-acquisition random parent directory of `workdir` (mkdtemp, 0700). */
	workdirParent: string;
	/** Ancestor plant paths present before this acquire; cleanup never deletes these (F-4). */
	plantsAtAcquire: Set<string>;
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
	/**
	 * Gate 3 (owner ruling, 2027-01-01): set only on run()'s normal
	 * return path, once a run on this handle has passed the post-run
	 * tamper judgement. A judged handle's tree may legitimately
	 * carry untracked plan-step effects (node_modules/, build
	 * output), so its later run-entry gates verify tracked content
	 * only; acquire and the first run's entry gate stay strict.
	 */
	completedJudgedRun: boolean;
	/**
	 * Suite-rewrite ruling (owner ruling, 2027-01-02): expected
	 * workdir state for tracked paths this handle's judged runs
	 * have had attributed to the plan's own suite - path ->
	 * content digest (regular files, in hashFile terms) or link
	 * target (symlinks) the suite left behind. verifyPristine's
	 * tracked-content mode judges those paths against these
	 * values instead of the pinned blob; strict mode never
	 * consults the map and acquire starts it empty, so the
	 * fresh-materialisation guarantee is unchanged.
	 */
	suiteRewrites: Map<string, string>;
}

/** The four variables that pin git to one worktree of the source repository. */
type PinnedGitEnv = Record<
	"GIT_DIR" | "GIT_WORK_TREE" | "GIT_COMMON_DIR" | "GIT_INDEX_FILE",
	string
>;

/**
 * Creates a {@link SandboxHost} over plain child processes on the
 * current (runner) host. Slot, lease, and no-preemption semantics
 * mirror the Realm adapter in `realm-host.ts`; only `run` and the
 * worktree materialisation/removal touch the outside world, so
 * `heartbeat` stays synchronous and deterministic.
 */
// F-1: first-use pins are process-global, not per-host-closure, so a
// detached survivor tampering between host closures in this process
// cannot have the tampered HEAD/leaves/command adopted as a fresh
// host's pristine baseline. Anchored mode (expectedHeadSha) remains
// the stronger external anchor and overrides these pins.
const sharedPinnedHeads = new Map<string, string>();
const sharedPinnedSourceLeaves = new Map<string, Map<string, string>>();
const sharedCommandPins = new Map<string, string>();
const sharedBrickedSources = new Set<string>();
const sharedPinnedCommonInputs = new Map<string, string>();
const INFO_ATTRS_UNBASELINABLE = "\0unbaselinable";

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
	const expectedHeadSha = options.expectedHeadSha;
	// F-1: when a caller supplies expectedHeadSha it is the external trust
	// anchor and anchored mode (below) refuses self-pinning: source leaves
	// must match the anchored tree and external command files must not be
	// same-uid writable. Without it the host keeps the legacy first-acquire
	// pinning for legitimate dirty checkouts/local use.
	if (
		expectedHeadSha !== undefined &&
		(typeof expectedHeadSha !== "string" || !/^[0-9a-f]{40,64}$/.test(expectedHeadSha))
	) {
		throw new SandboxError("bad-limits", "expected a commit SHA as expectedHeadSha");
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
	// Private empty HOME for trusted spawns (F3): pinned code runs with
	// this HOME, never the driver HOME, so a planted ~/.gitconfig or
	// ~/.bunfig.toml cannot govern or execute inside the verdict process.
	const tempRootExisted = existsSync(tempRoot);
	mkdirSync(tempRoot, { recursive: true, ...(tempRootExisted ? {} : { mode: 0o700 }) });
	if (!tempRootExisted) {
		try {
			chmodSync(tempRoot, 0o700);
		} catch {
			/* newly created dir keeps mkdir mode; never chmod a pre-existing/shared root */
		}
	}
	// F1: trusted homes are per-run (see makeTrustedHome/trustedRunEnv
	// below): a fresh empty home per verdict spawn, wiped when the run
	// settles, so a payload plant ($HOME/.bunfig.toml, ~/.gitconfig)
	// cannot persist into the next trusted spawn on this host. This
	// set tracks the live ones so plantedAncestor can check them too.
	const liveTrustedHomes = new Set<string>();
	/** Above-boundary plants seen during a handle: refused thereafter, never deleted (F-3). */
	const deniedPlants = new Set<string>();
	// F-6: first-use stamp pins for the resolved executable and any
	// caller-supplied script file outside the fingerprinted roots.
	const commandPins = sharedCommandPins;
	// F-32: the anchored pin clear (F-2) used to run here, before the
	// interpreter validation below that can fail — a failed anchored
	// creation therefore stripped git/external-driver pins process-wide
	// with no rollback. The clear now runs after that validation (see
	// the anchored block before `resolveTrustedGit(true)` below).
	const tempRootReal = (() => {
		try {
			return realpathSync(tempRoot);
		} catch {
			return tempRoot;
		}
	})();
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
	 * sanitised helper before any payload runs. Later acquires from
	 * the same source must resolve to this SHA (busy or idle) and
	 * removal re-verifies it: payload code that reaches the shared
	 * common dir can otherwise rewrite HEAD/a loose ref - including
	 * after a handle's removal has completed cleanly - and have the
	 * next acquire faithfully materialise an attacker commit present
	 * in the shared object store as a "pristine" handle. The pin is
	 * therefore never silently re-baselined: the only trusted
	 * re-baseline is a caller-supplied `expectedHeadSha` matching the
	 * resolved HEAD (see {@link RunnerHostOptions.expectedHeadSha}).
	 */
	const pinnedHeads = sharedPinnedHeads;
	/**
	 * First-acquire source-leaf descriptors per source checkout (F-2):
	 * a legitimate dirty checkout is pinned as-is at first acquire and
	 * never re-baselined, so uncommitted edits do not brick acquire/run
	 * while a post-acquire overwrite of a tracked source file still
	 * fails pristine on the same host.
	 */
	const pinnedSourceLeaves = sharedPinnedSourceLeaves;
	/**
	 * The empty tree: always present in every object store. Used as the
	 * attribute source for host git so no `.gitattributes` from HEAD, the
	 * index, or the worktree can name a filter/textconv driver for a
	 * host-side checkout.
	 */
	// Empty-tree OIDs are format-specific (F-4): derive each from its
	// hash algorithm (`<type> <size>\0` of an empty tree) instead of
	// hardcoding the SHA-1 tree for SHA-256 repositories.
	const emptyTreeSha1 = createHash("sha1").update("tree 0\0").digest("hex");
	const emptyTreeSha256 = createHash("sha256").update("tree 0\0").digest("hex");
	const emptyTreeForOid = (oid: string): string =>
		oid.length === 64 ? emptyTreeSha256 : emptyTreeSha1;
	/** Empty tree for `cwd`'s object format, from its recorded repo config (pure fs). */
	function emptyTreeForCwd(cwd: string): string {
		// F-5: bounded read — a planted oversized common config must fail
		// closed with a transport error, never be buffered whole on every
		// sanitisedEnv/hostGit path (cf. collectConfigIncludes 1MiB/file).
		const common = commonDirFor(cwd);
		if (common === null) return emptyTreeSha1;
		const cfgPath = join(common, "config");
		try {
			const fd = openSync(cfgPath, "r");
			try {
				const size = fstatSync(fd).size;
				if (size > 1024 * 1024)
					throw new SandboxError(
						"transport",
						"runner git configuration is too large; refusing to read it",
					);
				const buf = Buffer.alloc(size);
				let off = 0;
				while (off < size) {
					const n = readSync(fd, buf, off, size - off, off);
					if (n <= 0) break;
					off += n;
				}
				if (/objectformat\s*=\s*sha256/i.test(buf.toString("utf8"))) return emptyTreeSha256;
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			if (error instanceof SandboxError) throw error;
			if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return emptyTreeSha1;
			/* other unreadable config: fall through to the SHA-1 tree */
		}
		return emptyTreeSha1;
	}
	/** Bound on every synchronous host git call; see `hostGit`. */
	const hostGitTimeoutMs = 30_000;
	// F-3: never resolve git/bun through a verbatim inherited PATH (the
	// driver env may already be poisoned by earlier payload steps).
	// Pin to the trusted interpreter's own directory plus system dirs.
	const trustedGitDirs = [
		"/usr/local/sbin",
		"/usr/local/bin",
		"/usr/sbin",
		"/usr/bin",
		"/sbin",
		"/bin",
	];
	const interpreterDir = dirname(process.execPath);
	// F-5: writable by same-uid payload code via owner, group
	// (primary or supplementary), or world write bits — a root-owned
	// 0775/0777 dir is therefore not trusted. Over-approximates by
	// class (no POSIX owner-precedence exclusion): excluding a
	// marginally usable dir fails closed, never open.
	const sameUidWritableDir = (dir: string): boolean => {
		try {
			const s = lstatSync(dir);
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
			let groups: number[] = [];
			try {
				groups = typeof process.getgroups === "function" ? process.getgroups() : [];
			} catch {
				groups = [];
			}
			if (gid !== undefined && !groups.includes(gid)) groups.push(gid);
			return (
				(uid !== undefined && s.uid === uid && (s.mode & 0o200) !== 0) ||
				(groups.includes(s.gid) && (s.mode & 0o020) !== 0) ||
				(s.mode & 0o002) !== 0
			);
		} catch {
			return false;
		}
	};
	// F-2/F-3: file analogue (owner/group/world write bits, target
	// followed) and a non-owner variant for caller-supplied external
	// files: a normal 0644 same-uid-owned script must not fail
	// first-use trust on the owner bit alone (its owner is the
	// trusted caller); group/world writability still refuses, and
	// the first-use pin protects every later run.
	const writableByNonOwner = (p: string): boolean => {
		try {
			const s = statSync(p);
			const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
			let groups: number[] = [];
			try {
				groups = typeof process.getgroups === "function" ? process.getgroups() : [];
			} catch {
				groups = [];
			}
			if (gid !== undefined && !groups.includes(gid)) groups.push(gid);
			return (groups.includes(s.gid) && (s.mode & 0o020) !== 0) || (s.mode & 0o002) !== 0;
		} catch {
			return true;
		}
	};
	const nonOwnerWritableDir = (dir: string): boolean => {
		try {
			const s = lstatSync(dir);
			const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
			let groups: number[] = [];
			try {
				groups = typeof process.getgroups === "function" ? process.getgroups() : [];
			} catch {
				groups = [];
			}
			if (gid !== undefined && !groups.includes(gid)) groups.push(gid);
			return (groups.includes(s.gid) && (s.mode & 0o020) !== 0) || (s.mode & 0o002) !== 0;
		} catch {
			return true;
		}
	};
	const sameUidWritableFile = (p: string): boolean => {
		try {
			const s = statSync(p);
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (uid === undefined) return true;
			return (s.uid === uid && (s.mode & 0o200) !== 0) || writableByNonOwner(p);
		} catch {
			return true;
		}
	};
	// F-69: ownership anchor for first-use trust. Mode bits alone are a
	// point-in-time test a same-uid survivor defeats by pre-positioning
	// forged bytes chmodded read-only in a read-only directory; a file or
	// directory OWNED by the process uid could have been created by that
	// survivor, so first-pins (anchored external files, the git oracle in
	// both modes) additionally require a different owner uid.
	const ownerIsSameUid = (p: string, follow = true): boolean => {
		try {
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (uid === undefined) return false;
			const s = follow ? statSync(p) : lstatSync(p);
			return s.uid === uid;
		} catch {
			return true;
		}
	};
	// F-3/R2: revalidate on every use — a dir writable-safe at creation
	// may later become same-uid writable, after which payload code could
	// plant a git shim there. Never freeze PATH/git at creation.
	const currentTrustedPath = (): string => {
		// F-4: never prepend a same-uid-writable dir ahead of system
		// git (e.g. a planted bare `git` shim in /usr/local/bin would
		// shadow /usr/bin/git for pinned-code spawns resolving via
		// PATH). Mirror resolveTrustedGit's writable-dir skip.
		const dirs = trustedGitDirs.filter((dir) => !sameUidWritableDir(dir));
		if (
			interpreterDir.length > 0 &&
			!trustedGitDirs.includes(interpreterDir) &&
			!sameUidWritableDir(interpreterDir)
		)
			dirs.push(interpreterDir);
		return dirs.join(":");
	};
	// F-5/R2: resolve host git per spawn from system dirs only, only
	// while the containing dir is still not same-uid writable; null
	// (fail closed) when no candidate passes at spawn time.
	const resolveTrustedGit = (allowFirstPin = expectedHeadSha === undefined): string | null => {
		for (const dir of trustedGitDirs) {
			// F-45: a trusted dir that is only owner-(same-uid)-writable no
			// longer bricks resolution; group/world writability still skips.
			if (nonOwnerWritableDir(dir)) continue;
			const cand = join(dir, "git");
			try {
				const s = lstatSync(cand);
				const real = s.isSymbolicLink() ? realpathSync(cand) : cand;
				const ts = s.isSymbolicLink() ? lstatSync(real) : s;
				if (!ts.isFile() || (ts.mode & 0o111) === 0) continue;
				// A symlink in a trusted dir must not launder trust into a
				// same-uid-writable target (or its directory): a survivor
				// could otherwise replace the real host git binary that
				// hostGit() spawns through the leaf.
				if (writableByNonOwner(real) || nonOwnerWritableDir(dirname(real))) continue;
				// F-51: a symlinked git must never be first-pinned through a
				// same-uid-writable (owner bit included) target or target
				// dir: point-in-time non-owner checks would adopt a forged
				// git momentarily chmodded read-only as the process-global
				// oracle for config/driver enumeration and hostGit.
				if (s.isSymbolicLink() && (sameUidWritableFile(real) || sameUidWritableDir(dirname(real))))
					continue;
				// F-45: same-uid-owned git (user-local or version-manager
				// installs in a trusted dir) is eligible via the
				// fingerprint pin below instead of an owner-identity brick:
				// it must not be group/world writable, its stamp is pinned
				// on first use (at creation in anchored mode), and any later
				// replacement mismatching that stamp fail-closes.
				// F-34: a symlinked git target must live in a system
				// trusted dir — never the interpreter directory, whose
				// leaf trust does not extend to a git oracle reached
				// through a trusted-dir symlink.
				if (
					s.isSymbolicLink() &&
					!trustedGitDirs.some((d) => {
						try {
							return realpathSync(d) === realpathSync(dirname(real));
						} catch {
							return resolve(d) === resolve(dirname(real));
						}
					})
				)
					continue;
				// Pin leaf+target stamps on first use; a later replacement
				// of either fails closed instead of being spawned.
				const stamps = fingerprintPaths([...new Set([resolve(cand), resolve(real)])]);
				if (stamps === null) continue;
				let pinnedOk = true;
				for (const fp of stamps) {
					const prior = commandPins.get(resolve(fp.path));
					if (prior !== undefined && prior !== fp.stamp) {
						pinnedOk = false;
						break;
					}
					// F-24: anchored resolutions never first-pin (only the
					// creation-time call above may); an unpinned candidate
					// fails closed instead of being adopted as trusted.
					if (prior === undefined && !allowFirstPin) {
						pinnedOk = false;
						break;
					}
					// F-57: a first-pin of the git oracle additionally
					// requires same-uid (owner-inclusive) non-writability
					// of target and containing dirs in BOTH modes: the
					// non-owner checks above would adopt a same-uid
					// forged git (owner-writable dir/file) as the
					// process-global oracle. System git (non-same-uid
					// owner) still first-pins; already-pinned candidates
					// are governed by stamp equality above.
					// F-69: mode bits alone are point-in-time — a same-uid survivor's forged git chmodded 0444 in a 0555 dir passes them. First-pin additionally requires a different owner uid for target and containing dirs (system git is root-owned; a same-uid-owned candidate is never adopted as the process-global oracle).
					if (
						prior === undefined &&
						(sameUidWritableFile(real) ||
							sameUidWritableDir(dirname(real)) ||
							sameUidWritableDir(dir) ||
							ownerIsSameUid(real) ||
							ownerIsSameUid(dirname(real), false) ||
							ownerIsSameUid(dir, false))
					) {
						pinnedOk = false;
						break;
					}
				}
				if (!pinnedOk) continue;
				for (const fp of stamps) commandPins.set(resolve(fp.path), fp.stamp);
				return cand;
			} catch {
				continue;
			}
		}
		return null;
	};
	// F-2: pin the host interpreter (leaf and realpath) at host
	// creation, before any payload runs on this host, so a same-uid
	// replacement of a writable interpreter made before its first
	// run cannot be first-pinned as trusted. `execRealPath` is the
	// canonical interpreter identity for later first-use decisions.
	const execRealPath = realpathOrResolve(process.execPath);
	// F-1/F-2: writability is checked BEFORE pinning, never on fingerprint
	// success alone. Anchored mode refuses a same-uid-writable interpreter
	// (file or containing dir, owner bit included) outright — a forged
	// user-local binary renamed in and chmodded read-only is indistinguishable
	// from a legit one by stamp alone. Unanchored mode refuses group/world
	// writability (a normal user-installed interpreter is owner-only writable
	// and is the running process's own binary, pinned as-is at creation).
	// F-1: owner-bit writability counts in BOTH modes. A same-uid
	// pre-replacement renamed into an owner-writable dir and chmodded
	// read-only must never be first-pinned as trusted on fingerprint
	// success alone, anchored or not.
	const interpreterWritable =
		sameUidWritableFile(execRealPath) || sameUidWritableDir(dirname(execRealPath));
	// Owner-inclusive (same-uid) writability governs every pin/first-use decision in both modes: a same-uid survivor can replace an owner-writable file, so non-owner-only checks would adopt forged bytes as the trusted pin.
	const anchoredWritableFile = (p: string): boolean => sameUidWritableFile(p);
	const anchoredWritableDir = (p: string): boolean => sameUidWritableDir(p);
	if (interpreterWritable)
		throw new SandboxError(
			"transport",
			"host interpreter is writable by an untrusted principal; refusing to create host",
		);
	// F-2: a prior-pin mismatch must refuse creation (never be swallowed by
	// our own catch), stamps written by this attempt must be rolled back,
	// and an unfingerprintable interpreter fails closed instead of falling
	// back to first-use pinning when it happens not to be writable.
	{
		const execStamps = fingerprintPaths([...new Set([resolve(process.execPath), execRealPath])]);
		if (execStamps === null)
			throw new SandboxError(
				"transport",
				"host interpreter cannot be pinned as trusted at creation; refusing to create host",
			);
		const written: string[] = [];
		try {
			for (const fp of execStamps) {
				const key = resolve(fp.path);
				const prior = commandPins.get(key);
				if (prior !== undefined && prior !== fp.stamp)
					throw new SandboxError(
						"transport",
						"host interpreter changed since it was first pinned; refusing to create host",
					);
				if (prior === undefined) {
					commandPins.set(key, fp.stamp);
					written.push(key);
				}
			}
		} catch (error) {
			for (const key of written) commandPins.delete(key);
			throw error;
		}
	}
	// F-2/F-32/F-34: anchored creation must not inherit external-driver
	// pins first-pinned by an earlier unanchored host — but this clear
	// now runs only AFTER every creation validation above (interpreter
	// writability + pinning) has passed, so a failed creation leaves
	// shared pins untouched. The interpreter and git pins are preserved:
	// discarding the prior git pin would let this creation first-pin
	// whatever candidate passes point-in-time checks at this instant.
	// F-49: anchored creation must NOT delete shared external-driver
	// pins. Deleting them forced a later unanchored host to first-trust
	// external files on point-in-time writability alone, so a survivor
	// who chmodded forged bytes read-only could get them committed as
	// the process-global trusted pin. Preserving every pin means a
	// forged replacement mismatches its stamp and fails closed in
	// either mode; anchored pin-present revalidation (below) still
	// applies the same-uid writability check on every run.
	// F-24: anchored mode pins trusted git once at creation (under the
	// owner-identity guard in resolveTrustedGit); every later anchored
	// resolution requires that pin and never first-pins a candidate.
	if (expectedHeadSha !== undefined) resolveTrustedGit(true);
	/** Typed filter-refusal marker (F-11): callers must not regex-match messages. */
	class FilterAttrError extends Error {
		readonly code = "filter-driver";
	}

	/**
	 * Sanitised environment for every host git process: no inherited
	 * GIT_* location/config, system and global config pinned to the
	 * empty file (/dev/null) instead of merely suppressing the system
	 * file, and attributes sourced from the empty tree. Pinning global
	 * config matters because payload code can write ~/.gitconfig; with
	 * GIT_CONFIG_GLOBAL pinned, that file is never read by host git.
	 */
	function sanitisedEnv(attrSource?: string): Record<string, string> {
		// R2 F-2: allowlist only (as trustedRunEnv) — never copy-all-but-
		// denylist: NODE_OPTIONS/BUN_OPTIONS/LD_*/DYLD_*/PYTHON*/PERL*,
		// *_TOKEN/*_KEY secrets etc. must not execute in or leak to host git.
		const gitEnv: Record<string, string> = {};
		for (const key of [
			"LANG",
			"LC_ALL",
			"LC_CTYPE",
			"LC_MESSAGES",
			"TERM",
			"TZ",
			"USER",
			"LOGNAME",
			"SystemRoot",
			"SYSTEMROOT",
		]) {
			const value = process.env[key];
			if (value !== undefined) gitEnv[key] = value;
		}
		gitEnv.HOME = tempRoot;
		gitEnv.XDG_CONFIG_HOME = join(tempRoot, ".config");
		gitEnv.TMPDIR = tempRoot;
		gitEnv.GIT_CONFIG_NOSYSTEM = "1";
		gitEnv.GIT_CONFIG_SYSTEM = devNull;
		gitEnv.GIT_CONFIG_GLOBAL = devNull;
		if (attrSource !== undefined) gitEnv.GIT_ATTR_SOURCE = attrSource;
		gitEnv.GIT_NO_REPLACE_OBJECTS = "1";
		gitEnv.GIT_TERMINAL_PROMPT = "0";
		gitEnv.PATH = currentTrustedPath();
		return gitEnv;
	}
	/**
	 * Fresh empty trusted HOME for one verdict spawn (F1): mkdtemp
	 * (0700 by construction) under tempRoot plus an empty `.config`.
	 * Never reused across runs; {@link disposeTrustedHome} wipes it
	 * when the run settles, so plants cannot carry over.
	 */
	function trustedTempDir(home: string): string {
		return join(home, "tmp");
	}
	function makeTrustedHome(): string {
		const home = mkdtempSync(join(tempRoot, ".trex-home-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, ".config"), { recursive: true, mode: 0o700 });
		// Temporary files get a folder of their own. The home is watched for
		// planted configuration, and every temporary file would read as one.
		mkdirSync(trustedTempDir(home), { mode: 0o700 });
		chmodSync(home, 0o700);
		chmodSync(join(home, ".config"), 0o700);
		liveTrustedHomes.add(home);
		return home;
	}
	function disposeTrustedHome(home: string): void {
		liveTrustedHomes.delete(home);
		rmSync(home, { recursive: true, force: true });
	}
	/**
	 * Environment for trusted (pinned-code) spawns (F3): the child must
	 * not inherit the driver environment. Every inherited `GIT_*`
	 * variable is dropped, HOME/XDG point at the per-run private empty
	 * home, and git config is pinned to /dev/null exactly as for host
	 * git, so HOME gitconfig and inherited GIT_CONFIG_* cannot plant
	 * fsmonitor/hooks/filter execution inside the verdict process.
	 */
	/**
	 * F-6: command-scope config pairs neutralising every executing key
	 * host git pins via `-c`, plus the enumerated filter/diff/merge
	 * drivers from `driverOverrides`. Delivered to pinned-code git as
	 * GIT_CONFIG_COUNT/KEY_n/VALUE_n (command scope beats local and
	 * included config), so a source common-dir plant such as
	 * core.fsmonitor cannot execute inside the verdict spawn merely
	 * because verifyPristine fingerprint-pins rather than refuses it.
	 */
	/**
	 * F-6: returns null (fail closed) instead of truncating a pair at
	 * the first `=`: a driver name containing `=` would otherwise
	 * produce a wrong override key (value like `b.clean=cat`, not in
	 * the generated cat/false/true set) and leave the real driver armed.
	 */
	function trustedConfigPairs(overrides: string[]): [string, string][] | null {
		const pairs: [string, string][] = [
			["core.hooksPath", devNull],
			["core.fsmonitor", "false"],
			["core.pager", "cat"],
			["core.attributesFile", devNull],
			["core.excludesFile", devNull],
			["core.sshCommand", "false"],
			["core.askPass", "false"],
			["core.editor", "false"],
			["credential.helper", ""],
			["diff.external", "false"],
			["extensions.worktreeConfig", "false"],
			["core.alternateObjectDirectories", devNull],
			["gpg.program", "false"],
			["gpg.openpgp.program", "false"],
			["gpg.ssh.program", "false"],
			["log.showSignature", "false"],
			["uploadpack.packObjectsHook", "false"],
		];
		const driverValues = new Set(["cat", "false", "true"]);
		for (let i = 0; i < overrides.length; i += 2) {
			if (overrides[i] !== "-c" || i + 1 >= overrides.length) return null;
			const pair = overrides[i + 1] as string;
			const eq = pair.indexOf("=");
			if (eq <= 0) return null;
			const key = pair.slice(0, eq);
			const value = pair.slice(eq + 1);
			if (
				key.includes("=") ||
				!/^(filter|diff|merge)\..+\.(clean|smudge|process|required|textconv|command|binary|driver)$/i.test(
					key,
				) ||
				!driverValues.has(value)
			)
				return null;
			pairs.push([key, value]);
		}
		return pairs;
	}
	/**
	 * F-1: git location pinned to the host-created admin dir verified
	 * by verifyPristine. GIT_DIR/GIT_COMMON_DIR/GIT_INDEX_FILE in the
	 * spawn env make a workdir/.git or commondir swapped in after the
	 * final check irrelevant to pinned-code git; the layout is
	 * revalidated here (pure fs) so a swap before this point fails.
	 */
	function readBoundedBuffer(p: string, maxBytes: number): Buffer | null {
		let fd: number;
		try {
			fd = openSync(p, "r");
		} catch {
			return null;
		}
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile() || fst.size > maxBytes) return null;
			const buf = Buffer.alloc(fst.size);
			let off = 0;
			while (off < fst.size) {
				const n = readSync(fd, buf, off, fst.size - off, off);
				if (n <= 0) return null;
				off += n;
			}
			return off === fst.size ? buf : null;
		} catch {
			return null;
		} finally {
			closeSync(fd);
		}
	}
	function readBoundedText(p: string, maxBytes = 1024 * 1024): string {
		const fd = openSync(p, "r");
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile() || fst.size > maxBytes) throw new Error(`bounded read refused for ${p}`);
			const buf = Buffer.alloc(fst.size);
			let off = 0;
			while (off < fst.size) {
				const n = readSync(fd, buf, off, fst.size - off, off);
				if (n <= 0) break;
				off += n;
			}
			if (off !== fst.size) throw new Error(`bounded read refused for ${p}`);
			return buf.toString("utf8");
		} finally {
			closeSync(fd);
		}
	}
	function pinnedGitEnv(dir: string, sourceRoot: string): PinnedGitEnv | null {
		try {
			const canon = (p: string): string => {
				try {
					return realpathSync(p);
				} catch {
					return resolve(p);
				}
			};
			const expectedCommon = commonDirFor(sourceRoot);
			if (expectedCommon === null) return null;
			const dotPath = join(dir, ".git");
			const dotStat = lstatSync(dotPath);
			if (!dotStat.isFile() || dotStat.isSymbolicLink()) return null;
			const dotText = readBoundedText(dotPath).trim();
			if (dotText.includes("\n")) return null;
			const dotMatch = /^gitdir:\s*(.+)$/.exec(dotText);
			if (dotMatch === null) return null;
			const gitdir = resolve((dotMatch[1] as string).trim());
			if (canon(dirname(gitdir)) !== canon(join(expectedCommon, "worktrees"))) return null;
			if (canon(resolve(gitdir, readBoundedText(join(gitdir, "gitdir")).trim())) !== canon(dotPath))
				return null;
			if (
				canon(resolve(gitdir, readBoundedText(join(gitdir, "commondir")).trim())) !==
				canon(expectedCommon)
			)
				return null;
			return {
				GIT_DIR: gitdir,
				GIT_WORK_TREE: resolve(dir),
				GIT_COMMON_DIR: resolve(expectedCommon),
				GIT_INDEX_FILE: join(gitdir, "index"),
			};
		} catch {
			return null;
		}
	}
	/**
	 * F-4: derived index digest over entries only (mode/oid/stage/
	 * extended flags/path), ignoring stat-cache fields and extensions
	 * so a legitimate `git status` refresh that rewrites the index
	 * passes, while forged entries — or any structural/trailer
	 * corruption such as an appended byte — change the digest.
	 * Enforced at capture and at the pre-spawn gate; since the
	 * index ruling (owner ruling, 2027-01-02) the during-run
	 * poll and the post-run judgement no longer re-check it -
	 * index staging by the plan's own workload is excluded
	 * from the judgement (see fpExclude in run()).
	 */
	function indexDigest(indexPath: string, oidHexLen: number): string {
		let buf: Buffer;
		try {
			const bb = readBoundedBuffer(indexPath, 256 * 1024 * 1024);
			if (bb === null) return "absent";
			buf = bb;
		} catch {
			return "absent";
		}
		const hashLen = oidHexLen === 64 ? 32 : 20;
		const algo = oidHexLen === 64 ? "sha256" : "sha1";
		const bad = (): string => `bad:${createHash("sha256").update(buf).digest("hex")}`;
		try {
			if (buf.length < 12 + hashLen || buf.toString("ascii", 0, 4) !== "DIRC") return bad();
			const version = buf.readUInt32BE(4);
			const count = buf.readUInt32BE(8);
			if (version < 2 || version > 4) return bad();
			let pos = 12;
			const parts: string[] = [];
			let prevName: Buffer = Buffer.alloc(0);
			for (let i = 0; i < count; i += 1) {
				if (pos + 40 + hashLen + 2 > buf.length) return bad();
				const mode = buf.readUInt32BE(pos + 24);
				const oid = buf.subarray(pos + 40, pos + 40 + hashLen).toString("hex");
				const flags = buf.readUInt16BE(pos + 40 + hashLen);
				const stage = (flags >> 12) & 3;
				let p = pos + 40 + hashLen + 2;
				let ext = "";
				if (version === 3 && (flags & 0x4000) !== 0) {
					if (p + 2 > buf.length) return bad();
					ext = `:${buf.readUInt16BE(p)}`;
					p += 2;
				}
				let nameBuf: Buffer;
				if (version === 4) {
					if (p >= buf.length) return bad();
					// F-2: git decode_varint (varint.c, used by read-cache.c
					// for v4): val=c&127; while(c&128){val+=1;c=next;val=(val<<7)+(c&127)}
					let strip = (buf[p] as number) & 0x7f;
					let b = buf[p] as number;
					while ((b & 0x80) !== 0) {
						p += 1;
						if (p >= buf.length) return bad();
						b = buf[p] as number;
						strip = ((strip + 1) << 7) + (b & 0x7f);
					}
					p += 1;
					const nul = buf.indexOf(0, p);
					if (nul < 0) return bad();
					// F-2: strip is a BYTE count into the previous name
					// (bytes, not JS UTF-16 units — multi-byte names were
					// mis-sliced and could collide). Over-strip (incl. any
					// strip on the first entry, prevName empty) is forged.
					if (strip > prevName.length) return bad();
					nameBuf = Buffer.concat([
						prevName.subarray(0, prevName.length - strip),
						buf.subarray(p, nul),
					]);
					p = nul + 1;
				} else {
					let actual = flags & 0x0fff;
					if (actual === 0x0fff) {
						const nul = buf.indexOf(0, p);
						if (nul < 0) return bad();
						actual = nul - p;
					}
					if (p + actual > buf.length) return bad();
					nameBuf = Buffer.from(buf.subarray(p, p + actual));
					p = pos + ((p - pos + actual + 8) & ~7);
					if (p > buf.length) return bad();
				}
				parts.push(`${mode.toString(8)}:${oid}:${stage}${ext}:${nameBuf.toString("hex")}`);
				prevName = nameBuf;
				pos = p;
			}
			const end = buf.length - hashLen;
			if (pos > end) return bad();
			// F-4: extensions are digest-bound (signature+data), so a
			// re-encode via an ignored extension changes the digest.
			const extParts: string[] = [];
			let epos = pos;
			while (epos < end) {
				if (epos + 8 > end) return bad();
				const extLen = buf.readUInt32BE(epos + 4);
				if (epos + 8 + extLen > end) return bad();
				extParts.push(
					`${buf.toString("ascii", epos, epos + 4)}:${buf.subarray(epos + 8, epos + 8 + extLen).toString("hex")}`,
				);
				epos += 8 + extLen;
			}
			if (
				createHash(algo).update(buf.subarray(0, end)).digest("hex") !==
				buf.subarray(end).toString("hex")
			)
				return bad();
			return createHash("sha256")
				.update(`${version}\0${parts.join("\0")}\0${extParts.join("\0")}`)
				.digest("hex");
		} catch {
			return bad();
		}
	}
	/**
	 * F-3: inode/mode/size/mtime/ctime fingerprint of files a trusted
	 * spawn may consume. Captured before spawn and re-checked during
	 * and after it: an in-place swap-and-restore changes ctime (not
	 * resettable by same-uid writes), and the during-run poll catches
	 * a rename swap even if end-state bytes are restored. The index
	 * is excluded (a legitimate `git status` refresh rewrites its
	 * stat cache); its entries are re-derived by verifyPristine.
	 */
	interface FileFingerprint {
		path: string;
		stamp: string;
	}
	// F-3: paths in `absentOk` may legitimately not exist at capture
	// (e.g. no $GIT_DIR/info/attributes yet); they are stamped
	// "absent" so a survivor creating one during the spawn — or
	// creating then deleting it, caught via its parent dir — fails
	// the unchanged check instead of being silently untracked.
	function fingerprintStampOf(path: string): string {
		const s = lstatSync(path, { bigint: true });
		let stamp = `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
		if (s.isSymbolicLink()) {
			stamp += `:link:${readlinkSync(path)}`;
			try {
				const ts = statSync(path, { bigint: true });
				stamp += `:target:${ts.dev}:${ts.ino}:${ts.mode}:${ts.size}:${ts.mtimeNs}:${ts.ctimeNs}`;
				if (ts.isFile() && ts.size <= 2n * 1024n * 1024n) {
					const bounded = readBoundedBuffer(path, 2 * 1024 * 1024);
					if (bounded === null) throw new Error("bounded read refused");
					stamp += `:${createHash("sha256").update(bounded).digest("hex")}`;
				}
			} catch {
				stamp += ":target-absent";
			}
		}
		return stamp;
	}
	function stampOrAbsent(path: string): string {
		try {
			return fingerprintStampOf(path);
		} catch {
			return "absent";
		}
	}
	function fingerprintPaths(
		paths: string[],
		absentOk?: ReadonlySet<string>,
	): FileFingerprint[] | null {
		try {
			return paths.map((path) => {
				let s: string;
				try {
					s = fingerprintStampOf(path);
				} catch (error) {
					// F-6: only ENOENT may stamp "absent" for an absentOk
					// path; EACCES/ENOTDIR/etc. fail closed (null) instead
					// of being silently treated as absent.
					if (
						absentOk?.has(path) &&
						["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "")
					)
						return { path, stamp: "absent" };
					throw new Error(`missing fingerprint path ${path}`);
				}
				return { path, stamp: s };
			});
		} catch {
			return null;
		}
	}
	// F-6: resolve cmd[0] (via the trusted PATH the spawn env carries,
	// or against the workdir when it contains `/`) plus script-file
	// arguments that resolve to existing regular files. Returns null
	// when the executable cannot be resolved (fail closed).
	function resolveCommandFiles(cmd: readonly string[], cwd: string): string[] | null {
		// F-1/F-7: follow symlinks (stat, not lstat) so a symlinked
		// interpreter leaf or script leaf resolves, and fingerprint
		// BOTH the leaf and its real target so repointing the link
		// or rewriting the target between runs is detected.
		const files = new Set<string>();
		let overflow = false;
		const scriptQueue: string[] = [];
		const queuedScripts = new Set<string>();
		const queueScript = (p: string): void => {
			const r = resolve(p);
			if (!queuedScripts.has(r)) {
				queuedScripts.add(r);
				scriptQueue.push(r);
			}
		};
		const isScriptLike = (p: string): boolean => /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i.test(p);
		// Extensionless files Bun loads as JS must also be import-scanned;
		// the resolved executable itself is exempt (binary, not a script).
		const exeHolder: { exe: string | null } = { exe: null };
		// F-3: only the real host interpreter is exempt from import
		// scanning. An extensionless (or any non-interpreter) resolved
		// executable script must be scanned so its relative
		// imports/helpers are fingerprinted and pinned. Directory-walk
		// files are queued unless they carry a known non-script
		// extension (covers dot-bearing extensionless names).
		const queueable = (p: string): boolean => {
			let canon = resolve(p);
			try {
				canon = realpathSync(p);
			} catch {
				/* keep leaf */
			}
			if (canon === execRealPath || canon === realpathOrResolve(process.execPath)) return false;
			// F-3: canonical exe comparison (leaf vs realpath spellings agree);
			// a non-interpreter exe script is always scanned, even via a
			// directory entry or a deny-listed extension.
			if (
				exeHolder.exe !== null &&
				canon === realpathOrResolve(exeHolder.exe) &&
				canon !== execRealPath
			)
				return true;
			return !/\.(json|toml|yaml|yml|md|markdown|txt|lock|png|jpe?g|gif|ico|pdf|zip|gz|wasm|so|dylib|dll|bin)$/i.test(
				p,
			);
		};
		const addFile = (p: string): void => {
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(p);
			} catch {
				return;
			}
			if (st.isDirectory()) {
				// F-3: a directory argument (`bun /ext/dir`) executes code
				// from inside it — fingerprint the dir and its contents
				// (bounded) so replacements between runs are detected.
				files.add(resolve(p));
				const stack: [string, number][] = [[resolve(p), 0]];
				let count = 0;
				while (stack.length > 0 && !overflow) {
					const [d, depth] = stack.pop() as [string, number];
					if (depth > 8) {
						overflow = true;
						break;
					}
					let names: string[];
					try {
						names = readdirSync(d);
					} catch {
						continue;
					}
					for (const n of names) {
						const full = join(d, n);
						count += 1;
						if (count > 512) {
							overflow = true;
							break;
						}
						files.add(full);
						try {
							if (statSync(full).isFile() && queueable(full)) queueScript(realpathOrResolve(full));
						} catch {
							/* non-regular entry: never queued for reading */
						}
						try {
							if (statSync(full).isDirectory()) stack.push([full, depth + 1]);
						} catch {
							/* raced */
						}
					}
				}
				return;
			}
			if (!st.isFile()) return;
			files.add(resolve(p));
			// Queue the real target: Bun/Node realpath the importer, so
			// relative imports resolve from the real target's directory,
			// and helpers beside the real target must be fingerprinted.
			let real: string | null = null;
			try {
				real = realpathSync(p);
			} catch {
				/* keep the leaf */
			}
			if (real !== null && real !== resolve(p)) files.add(real);
			if (queueable(p)) queueScript(real ?? resolve(p));
		};
		// F-5: inline-code candidates get the same extension/index
		// expansion as script imports, so a concatenated fragment
		// ('/ext/hel' + 'per.js') fingerprints /ext/helper.js.
		const addFileExpanded = (p: string): void => {
			try {
				if (statSync(p).isDirectory()) {
					addFile(p);
					return;
				}
			} catch {
				/* try expansions */
			}
			const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".node"];
			for (const cand of [p, ...exts.map((e) => p + e), ...exts.map((e) => join(p, `index${e}`))]) {
				try {
					if (statSync(cand).isFile()) addFile(cand);
				} catch {
					/* next */
				}
			}
		};
		const decodeLitBody = (body: string): string =>
			body.replace(/\\(.)/gs, (_m: string, c: string) =>
				c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c,
			);
		const joinLiteralExpr = (expr0: string): string | null => {
			let expr = expr0.trim();
			while (expr.startsWith("(") && expr.endsWith(")")) expr = expr.slice(1, -1).trim();
			const singleLit = (s: string): string | null => {
				const t = s.trim();
				const sm = /^'((?:\\.|[^'\\])*)'$/.exec(t) ?? /^"((?:\\.|[^"\\])*)"$/.exec(t);
				if (sm) return decodeLitBody(sm[1] as string);
				if (t.startsWith("`") && t.endsWith("`") && t.length >= 2) {
					const rest = t.slice(1, -1);
					let out = "";
					let idx = 0;
					while (idx < rest.length) {
						const d = rest.indexOf("${", idx);
						if (d < 0) {
							out += decodeLitBody(rest.slice(idx));
							break;
						}
						out += decodeLitBody(rest.slice(idx, d));
						let depth = 1;
						let j = d + 2;
						while (j < rest.length && depth > 0) {
							if (rest[j] === "{") depth += 1;
							else if (rest[j] === "}") depth -= 1;
							j += 1;
						}
						if (depth !== 0) return null;
						const inner = joinLiteralExpr(rest.slice(d + 2, j - 1));
						if (inner === null) return null;
						out += inner;
						idx = j;
					}
					return out;
				}
				return null;
			};
			const direct = singleLit(expr);
			if (direct !== null) return direct;
			const callm = /^(?:[A-Za-z_$][\w$]*\.)?(?:join|resolve)\s*\(([\s\S]*)$/.exec(expr);
			if (callm) {
				const argstr = (callm[1] as string).replace(/\)\s*$/, "");
				const parts: string[] = [];
				let cur = "";
				let qq = "";
				let esc = false;
				for (let i = 0; i < argstr.length; i += 1) {
					const ch = argstr[i] as string;
					if (esc) {
						cur += ch;
						esc = false;
						continue;
					}
					if (ch === "\\" && qq) {
						cur += ch;
						esc = true;
						continue;
					}
					if (qq) {
						cur += ch;
						if (ch === qq) qq = "";
						continue;
					}
					if (ch === "'" || ch === '"' || ch === "`") {
						qq = ch;
						cur += ch;
						continue;
					}
					if (ch === ",") {
						parts.push(cur);
						cur = "";
						continue;
					}
					cur += ch;
				}
				if (qq) return null;
				parts.push(cur);
				const vals: string[] = [];
				for (const part of parts) {
					const v = joinLiteralExpr(part);
					if (v === null) return null;
					vals.push(v);
				}
				return vals.join("/");
			}
			const parts2: string[] = [];
			let cur2 = "";
			let qq2 = "";
			let esc2 = false;
			for (let i = 0; i < expr.length; i += 1) {
				const ch = expr[i] as string;
				if (esc2) {
					cur2 += ch;
					esc2 = false;
					continue;
				}
				if (ch === "\\" && qq2) {
					cur2 += ch;
					esc2 = true;
					continue;
				}
				if (qq2) {
					cur2 += ch;
					if (ch === qq2) qq2 = "";
					continue;
				}
				if (ch === "'" || ch === '"' || ch === "`") {
					qq2 = ch;
					cur2 += ch;
					continue;
				}
				if (ch === "+") {
					parts2.push(cur2);
					cur2 = "";
					continue;
				}
				cur2 += ch;
			}
			if (qq2) return null;
			parts2.push(cur2);
			if (parts2.length < 2) return null;
			const vals2: string[] = [];
			for (const part of parts2) {
				const v = joinLiteralExpr(part);
				if (v === null) return null;
				vals2.push(v);
			}
			return vals2.join("");
		};
		// F-33: non-literal dynamic loads fail closed — renamed/destructured
		// loaders (createRequire aliases, alias require calls) and
		// readFileSync+eval/Function/vm loads execute bytes no literal
		// fingerprint scan can pin. Applied to queued script text AND to
		// -e/--eval argv code (previously never scanned as a script).
		// F-38/F-41: blank comments and string/template bodies (template ${} code kept) before scanning, so mere mentions in comments/strings and benign member calls like obj.require(...) do not overflow; only actual call forms below do.
		const stripCodeForScan = (src: string): string => {
			let out = "";
			let mode = "code";
			const tmplBraces: number[] = [];
			for (let i = 0; i < src.length; i += 1) {
				const ch = src[i] as string;
				const nx = src[i + 1] ?? "";
				if (mode === "code") {
					if (ch === "/" && nx === "/") {
						mode = "line";
						out += "  ";
						i += 1;
						continue;
					}
					if (ch === "/" && nx === "*") {
						mode = "block";
						out += "  ";
						i += 1;
						continue;
					}
					if (ch === "'") {
						mode = "sq";
						out += " ";
						continue;
					}
					if (ch === '"') {
						mode = "dq";
						out += " ";
						continue;
					}
					if (ch === "`") {
						mode = "tpl";
						out += " ";
						continue;
					}
					if (ch === "{" && tmplBraces.length > 0)
						tmplBraces[tmplBraces.length - 1] = (tmplBraces[tmplBraces.length - 1] as number) + 1;
					if (ch === "}" && tmplBraces.length > 0) {
						const top = tmplBraces[tmplBraces.length - 1] as number;
						if (top === 0) {
							tmplBraces.pop();
							mode = "tpl";
							out += " ";
							continue;
						}
						tmplBraces[tmplBraces.length - 1] = top - 1;
					}
					out += ch;
					continue;
				}
				if (mode === "line") {
					out += ch === "\n" ? "\n" : " ";
					if (ch === "\n") mode = "code";
					continue;
				}
				if (mode === "block") {
					if (ch === "*" && nx === "/") {
						out += "  ";
						i += 1;
						mode = "code";
					} else out += ch === "\n" ? "\n" : " ";
					continue;
				}
				if (ch === "\\") {
					out += " ";
					if (i + 1 < src.length) {
						out += src[i + 1] === "\n" ? "\n" : " ";
						i += 1;
					}
					continue;
				}
				if (mode === "sq" && ch === "'") {
					mode = "code";
					out += " ";
					continue;
				}
				if (mode === "dq" && ch === '"') {
					mode = "code";
					out += " ";
					continue;
				}
				if (mode === "tpl") {
					if (ch === "$" && nx === "{") {
						tmplBraces.push(0);
						mode = "code";
						out += "  ";
						i += 1;
						continue;
					}
					if (ch === "`") {
						mode = "code";
						out += " ";
						continue;
					}
				}
				out += ch === "\n" ? "\n" : " ";
			}
			return out;
		};
		/** Splits the argument list that starts at `from` on its top-level commas, or null when it never closes. */
		const callArguments = (text: string, from: number): string[] | null => {
			const args: string[] = [];
			let depth = 0;
			let quote = "";
			let start = from;
			for (let i = from; i < text.length; i += 1) {
				const ch = text[i] as string;
				if (quote !== "") {
					if (ch === "\\") i += 1;
					else if (ch === quote) quote = "";
					continue;
				}
				if (ch === "'" || ch === '"' || ch === "`") quote = ch;
				else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
				else if (depth > 0 && (ch === ")" || ch === "]" || ch === "}")) depth -= 1;
				else if (depth === 0 && (ch === "," || ch === ")" || ch === "]")) {
					args.push(text.slice(start, i).trim());
					if (ch !== ",") return args.filter((arg) => arg.length > 0);
					start = i + 1;
				}
			}
			return null;
		};
		/**
		 * The part of `text` that runs, at its original offsets. Without a parser a
		 * quote or comment mark inside a regular expression, JSX or a script header
		 * can pass for a delimiter and hide the code after it, so a text where one
		 * might is returned whole: quoted code then counts as code.
		 */
		const executablePart = (text: string): string => {
			if (/<\/|\/>|<>|<!--|--!?>/.test(text) || /^#!.*(?:['"`]|\/\*)/.test(text)) return text;
			const code = stripCodeForScan(text);
			const delimiter = text.includes("${") ? /['"`{}]|\/[/*]/ : /['"`]|\/[/*]/;
			// A slash left in the code divides or opens a regular expression, which ends on its own line.
			const expression = /(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/[\\\n])+(?=\/)/y;
			for (let at = code.indexOf("/"); at >= 0; at = code.indexOf("/", at + 1)) {
				expression.lastIndex = at + 1;
				const body = expression.exec(text);
				if (body && delimiter.test(body[0])) return text;
			}
			return code;
		};
		/**
		 * Module loads in `text` whose target must be pinned: each literal target,
		 * or null for one that no literal names. Calls are located in the code
		 * alone, so a load quoted in a string or a comment is not one.
		 */
		const loadTargets = (text: string): (string | null)[] => {
			const targets: (string | null)[] = [];
			for (const call of executablePart(text).matchAll(/(?:require|import)\s*\(/g)) {
				const args = callArguments(text, call.index + call[0].length);
				if (args !== null && args.length === 0) continue;
				targets.push(args === null ? null : joinLiteralExpr(args[0] as string));
			}
			return targets;
		};
		/**
		 * Programs `text` hands to a child interpreter as `[..., "-e", code]`. A
		 * program that is not a literal comes back as null.
		 */
		const childPrograms = (text: string): (string | null)[] => {
			const programs: (string | null)[] = [];
			const channel =
				/\b(?:execFileSync|execFile|spawnSync|spawn)\s*\(\s*[\w$]+\s*\??\.\s*execPath\s*,\s*\[/g;
			for (const call of executablePart(text).matchAll(channel)) {
				const argv = callArguments(text, call.index + call[0].length);
				if (argv === null) {
					programs.push(null);
					continue;
				}
				argv.forEach((arg, i) => {
					if (i > 0 && /^(['"`])(?:-e|--eval|-p|--print)\1$/.test(argv[i - 1] as string))
						programs.push(joinLiteralExpr(arg));
				});
			}
			return programs;
		};
		/**
		 * True when a brace list gives one of `names` another name or value, as
		 * `const { fork: f } = cp` and `{ fork: cp.fork }` do. A method written in
		 * place, such as `{ fork: () => 1 }`, only shares the name.
		 */
		const renamesProperty = (text: string, names: string): boolean => {
			const inPlace = "(?:async\\s+)?(?:function\\b|\\([^()]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)";
			return new RegExp(`\\{[^}]*\\b${names}\\s*:\\s*(?!${inPlace}|\\s)`).test(text);
		};
		const hasUnpinnedDynamicLoad = (text0: string): boolean => {
			const text = stripCodeForScan(text0);
			if (
				/\bcreateRequire\s*\(/.test(text) ||
				/\bcreateRequire\s+as\s+[A-Za-z_$][\w$]*/.test(text) ||
				/\bcreateRequire\s*:/.test(text)
			)
				return true;
			if (
				/\beval\s*\(/.test(text) ||
				/\bFunction\s*\(/.test(text) ||
				/\bglobalThis\s*\.\s*(?:eval|Function)\s*\(/.test(text)
			)
				return true;
			if (
				/\brunIn(?:This|New)?Context\s*\(/.test(text) ||
				/\bcompileFunction\s*\(/.test(text) ||
				/\bSourceTextModule\s*\(/.test(text) ||
				/\bdlopen\s*\(/.test(text)
			)
				return true;
			if (
				/\b(?:readFileSync|readFile)\b/.test(text) &&
				/\b(?:eval|Function|runIn|compileFunction)\b/.test(text)
			)
				return true;
			// F-58: loader aliases through member assignments and
			// Module._load / mainModule destructuring execute helpers
			// no literal scan records; computed-name read+eval loads
			// (importScripts) likewise. Benign obj.require() calls are
			// not assignments and stay allowed (F-38).
			if (/\bmodule\s*\.\s*require\b/.test(text) || /\bModule\s*\.\s*_load\b/.test(text))
				return true;
			if (
				/=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+\s*(?:[.\n]|$)/.test(text) &&
				/=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\.\s*(?:require|_load)\b/.test(text)
			)
				return true;
			if (
				/\{\s*[^}]*\}\s*=\s*[^;\n]*\bmainModule\b/.test(text) ||
				/\{\s*[^}]*\b_load\b[^}]*\}\s*=/.test(text)
			)
				return true;
			if (/\bimportScripts\s*\(/.test(text)) return true;
			if (/\b(?:readFileSync|readFile)\b/.test(text) && /\bSourceTextModule\b/.test(text))
				return true;
			if (
				/\{\s*[^}]*\b(?:createRequire|runInThisContext|runInNewContext|runInContext|compileFunction)\b[^}]*\}\s*=/.test(
					text,
				)
			)
				return true;
			for (const am of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:require|import)\b/g)) {
				if (new RegExp(`\\b${escapeRegExp(am[1] as string)}\\s*\\(`).test(text)) return true;
			}
			if (/\b([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\bcreateRequire\b/.test(text)) return true;
			// F-50: process-spawning channels (Worker/fork/execFile/spawn/...)
			// reached via member, bracket (string blanked to `[ ]`), or
			// renamed destructured aliases delegate to unfingerprinted
			// helpers; overflow-refuse them. Plain imported original-name
			// calls with a literal (blanked) or process.execPath first
			// argument are allowed and their literal specs are recorded
			// as fingerprints in processScripts/scanInlineCode below.
			const execNames = "(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)";
			if (renamesProperty(text, execNames)) return true;
			// F-67/F-72: member/bracket exec calls refuse only for KNOWN
			// child_process/worker_threads receivers (require/import
			// alias or require(...) chain in original text); custom
			// obj.fork() and handlers['onData']() stay allowed (the old
			// blanket .fork( and [ ]() checks are gone). Member-assigned
			// exec aliases (const W = wt.Worker; new W(...), const f =
			// cp.fork; f(...), const e = globalThis.eval; e(...)) refuse
			// when the alias is invoked.
			{
				const knownVars = new Set<string>();
				for (const km of text0.matchAll(
					/\b([A-Za-z_$][\w$]*)\s*=\s*(?:require|import)\s*\(\s*['"](?:node:)?(?:child_process|worker_threads)['"]\s*\)/g,
				))
					knownVars.add(km[1] as string);
				for (const km of text0.matchAll(
					/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"](?:node:)?(?:child_process|worker_threads)['"]/g,
				))
					knownVars.add(km[1] as string);
				for (const v of knownVars) {
					if (
						new RegExp(
							"\\b" +
								escapeRegExp(v) +
								"\\s*\\.\\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\\s*\\(",
						).test(text)
					)
						return true;
					if (
						new RegExp(
							"\\b" +
								escapeRegExp(v) +
								"\\s*\\[\\s*['\"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['\"]\\s*\\]\\s*\\(",
						).test(text0)
					)
						return true;
				}
				if (
					/(?:require|import)\s*\(\s*['"](?:node:)?(?:child_process|worker_threads)['"]\s*\)\s*(?:\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(|\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['"]\s*\]\s*\()/.test(
						text0,
					)
				)
					return true;
				const aliasInvoked = (alias: string): boolean =>
					new RegExp("\\b" + escapeRegExp(alias) + "\\s*\\(").test(text) ||
					new RegExp("\\bnew\\s+" + escapeRegExp(alias) + "\\b").test(text);
				for (const am of text.matchAll(
					/\b([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec|eval|Function)\b/g,
				))
					if (aliasInvoked(am[1] as string)) return true;
				for (const am of text0.matchAll(
					/\b([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec|eval|Function)['"]\s*\]/g,
				))
					if (aliasInvoked(am[1] as string)) return true;
				for (const dm of text.matchAll(
					/\{[^}]*\b(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\b[^}]*\}\s*=\s*([A-Za-z_$][\w$]*)/g,
				))
					if (knownVars.has(dm[1] as string)) return true;
			}
			if (/\beval\s*\)\s*\(/.test(text)) return true;
			if (renamesProperty(text, "(?:require|import)")) return true;
			for (const m of text.matchAll(new RegExp(`\\b(${execNames})\\s*\\(\\s*([^,\\s)]*)`, "g"))) {
				if (m.index > 0 && text[m.index - 1] === ".") continue;
				const name = m[1] as string;
				const arg = m[2] ?? "";
				const imported =
					new RegExp(`\\{[^}]*\\b${name}\\b[^}]*\\}`).test(text) ||
					new RegExp(`\\bconst\\s+${name}\\b`).test(text);
				if (!imported) return true;
				if (arg.length > 0 && arg !== "process.execPath" && arg !== "process") return true;
			}
			return false;
		};
		const raw = cmd[0] as string;
		let exe: string | null = null;
		if (raw.includes("/")) exe = resolve(cwd, raw);
		else {
			for (const dir of currentTrustedPath().split(":")) {
				if (dir.length === 0) continue;
				const cand = join(dir, raw);
				try {
					if (statSync(cand).isFile()) {
						exe = cand;
						break;
					}
				} catch {
					/* keep searching */
				}
			}
		}
		if (exe === null) return null;
		try {
			if (!statSync(exe).isFile()) return null;
		} catch {
			return null;
		}
		exeHolder.exe = exe;
		addFile(exe);
		const isInterpreterExe =
			realpathOrResolve(exe) === execRealPath ||
			realpathOrResolve(exe) === realpathOrResolve(process.execPath);
		let entrySeen = false;
		let prevWasFileFlag = false;
		let codeNext = false;
		const fileFlagNames = new Set([
			"-r",
			"--require",
			"--import",
			"--preload",
			"--loader",
			"--config",
			"--tsconfig",
		]);
		const scanInlineCode = (code: string): void => {
			if (hasUnpinnedDynamicLoad(code)) overflow = true;
			// F-66: a non-literal require/import (joinLiteralExpr null) is an unfingerprinted dynamic load — overflow-refuse instead of silently skipping it.
			for (const target of loadTargets(code)) {
				if (target !== null) addFileExpanded(resolve(cwd, target));
				else overflow = true;
			}
			for (const program of childPrograms(code)) {
				if (program !== null) scanInlineCode(program);
				else overflow = true;
			}
			// F-50: fingerprint literal execution-channel targets in -e code.
			for (const em of code.matchAll(
				/\b(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(['"`])([^'"`]+)\1/g,
			))
				addFileExpanded(resolve(cwd, em[2] as string));
			for (const em of code.matchAll(
				/[\w$\])]\s*(?:\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)|\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['"]\s*\])\s*\(\s*(['"`])([^'"`]+)\1/g,
			))
				addFileExpanded(resolve(cwd, em[2] as string));
			// F-67: execFileSync(process.execPath, ['/ext/helper.js']) — the helper is the args-array element, not the first argument.
			for (const em of code.matchAll(
				/\b(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(?:process\.execPath|[\w$]+\s*\??\.\s*execPath)\s*,\s*\[([^\]]*)\]/g,
			))
				for (const q of (em[1] as string).matchAll(/['"`]([^'"`]+)['"`]/g))
					addFileExpanded(resolve(cwd, q[1] as string));
			for (const em of code.matchAll(
				/[\w$\])]\s*(?:\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)|\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['"]\s*\])\s*\(\s*(?:process\.execPath|[\w$]+\s*\??\.\s*execPath)\s*,\s*\[([^\]]*)\]/g,
			))
				for (const q of (em[1] as string).matchAll(/['"`]([^'"`]+)['"`]/g))
					addFileExpanded(resolve(cwd, q[1] as string));
		};
		for (const arg of cmd.slice(1)) {
			// F-41: dynamic-load scan applies only to -e/--eval/-p code, never to data/flag/exe argv.
			if (codeNext) {
				codeNext = false;
				entrySeen = true;
				prevWasFileFlag = false;
				scanInlineCode(arg);
				continue;
			}
			if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
				codeNext = true;
				prevWasFileFlag = false;
				continue;
			}
			if (arg.startsWith("-e") && arg.length > 2 && !arg.startsWith("--")) {
				entrySeen = true;
				prevWasFileFlag = false;
				scanInlineCode(arg.slice(2));
				continue;
			}
			const eqPos = arg.indexOf("=");
			const isFileFlagArg =
				arg.startsWith("-") &&
				eqPos > 0 &&
				(fileFlagNames.has(arg.slice(0, eqPos)) ||
					/preload|require|import|config|script|entry|input|file/i.test(arg.slice(0, eqPos)) ||
					isScriptLike(arg.slice(eqPos + 1)));
			let entryExists = false;
			if (!arg.startsWith("-") && !entrySeen && isInterpreterExe) {
				const base0 = resolve(cwd, arg);
				try {
					entryExists = statSync(base0).isFile() || statSync(base0).isDirectory();
				} catch {
					try {
						entryExists = statSync(`${base0}.ts`).isFile();
					} catch {
						entryExists = false;
					}
				}
			}
			const isEntryArg = entryExists && !prevWasFileFlag;
			const driverPosition = prevWasFileFlag || isFileFlagArg || isEntryArg;
			if (isEntryArg) entrySeen = true;
			prevWasFileFlag = fileFlagNames.has(arg);
			// F-39: only driver-position argv (entry script, file-flag values) is treated as command files; ordinary data arguments are never fingerprinted/walked.
			if (!driverPosition) continue;
			// F-1/F-3: dash-prefixed arguments are scanned too: the value
			// after the first `=` (`--flag=/path/to/script`, `--preload=…`)
			// and flag values in the following argv slot resolve as
			// candidate script files. Embedded loads in inline code
			// (`-e "require('/abs/external.ts')"`) are extracted from
			// quoted substrings, path-shaped substrings, and separator
			// tokens; script paths containing spaces resolve as whole
			// arguments/quoted substrings (no whitespace skip). Inline
			// code that names no existing file simply never resolves.
			// F-39: in driver position only the whole argument (or its --flag= value) is a candidate file; quoted/path/token fragments are not.
			const candidates = new Set<string>([arg]);
			if (arg.includes("=")) candidates.add(arg.slice(arg.indexOf("=") + 1));
			for (const hm of arg.matchAll(/(?:require|import)\s*\(\s*([^)\n;]{1,240})/g)) {
				const hexpr = ((hm[1] ?? "") as string).trim();
				if (hexpr.length === 0) continue;
				if (/^(['"])[^'"]*\1$/.test(hexpr) || /^`[^`$]*`$/.test(hexpr)) continue;
				const hj = joinLiteralExpr(hexpr);
				// F-66: unresolvable non-literal load — overflow-refuse.
				if (hj !== null) addFileExpanded(resolve(cwd, hj));
				else overflow = true;
			}
			for (const cand of candidates) {
				if (cand.length === 0) continue;
				// Bare separators from inline code (`-e` path.join(…,'..','/')) name no file; walking cwd ancestors/root false-refuses legitimate runs.
				const bare = cand.replace(/\/+$/, "");
				if (bare === "" || bare === "." || bare === "..") continue;
				addFileExpanded(resolve(cwd, cand));
			}
		}
		// F-2: transitive imports/requires of external scripts, plus
		// helpers beside each script (package.json/bunfig.toml/tsconfig
		// and node_modules). Directory walks above fail closed (null)
		// on overflow instead of silently truncating.
		// F-7: package.json main/exports, tsconfig paths, bunfig preloads.
		const stripJsonComments = (t: string): string => {
			let out = "";
			let inStr = false;
			for (let i = 0; i < t.length; i += 1) {
				const ch = t[i] as string;
				if (inStr) {
					out += ch;
					if (ch === "\\") out += t[++i] ?? "";
					else if (ch === '"') inStr = false;
					continue;
				}
				if (ch === '"') {
					inStr = true;
					out += ch;
					continue;
				}
				if (ch === "/" && t[i + 1] === "/") {
					while (i < t.length && t[i] !== "\n") i += 1;
					out += "\n";
					continue;
				}
				if (ch === "/" && t[i + 1] === "*") {
					i += 2;
					while (i + 1 < t.length && !(t[i] === "*" && t[i + 1] === "/")) i += 1;
					i += 1;
					continue;
				}
				out += ch;
			}
			return out.replace(/,(\s*[}\]])/g, "$1");
		};
		const readJsonLoose = (p: string): unknown => {
			// F-61: fd-bounded read (size from fstat on the open fd), never
			// stat-then-readFileSync — a same-uid survivor growing the
			// file between check and read cannot OOM the host.
			try {
				const b = readBoundedBuffer(p, 10 * 1024 * 1024);
				if (b === null) return null;
				return JSON.parse(stripJsonComments(b.toString("utf8")));
			} catch {
				return null;
			}
		};
		const collectStrings = (v: unknown, acc: string[]): void => {
			// F-4: collect every string target, not only dot-prefixed
			// ones — a non-dot `main`/`exports` target is still loaded.
			if (typeof v === "string") {
				acc.push(v);
				return;
			}
			if (Array.isArray(v)) {
				for (const x of v) collectStrings(x, acc);
				return;
			}
			if (v !== null && typeof v === "object")
				for (const x of Object.values(v)) collectStrings(x, acc);
		};
		// F-4: for a bare subpath specifier the package root is
		// node_modules/<pkg> (scoped or unscoped), NOT
		// node_modules/<pkg>/<subpath> — read package.json there.
		const pkgTargetStrings = (base: string, spec?: string): string[] => {
			let pkgRoot = base;
			if (spec !== undefined && !spec.startsWith(".") && !spec.startsWith("/")) {
				const parts = spec.split("/");
				const pkgName = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
				if (pkgName.length > 0 && base.endsWith(pkgName)) pkgRoot = base;
				else if (base.includes("node_modules"))
					pkgRoot = join(
						base.slice(0, base.lastIndexOf("node_modules") + "node_modules".length),
						pkgName,
					);
			}
			const pkg = readJsonLoose(join(pkgRoot, "package.json")) as Record<string, unknown> | null;
			if (pkg === null || typeof pkg !== "object") return [];
			const acc: string[] = [];
			for (const k of ["main", "module", "exports"]) if (k in pkg) collectStrings(pkg[k], acc);
			// F-4: resolve targets against the package root.
			const out = acc.map((t) => (t.startsWith("/") ? t : resolve(pkgRoot, t)));
			// Carry the pkg root with absolute targets so callers do
			// not re-resolve against a subpath base.
			return [...new Set(out)];
		};
		const tsconfigPathsFor = (
			startDir: string,
		): { dirs: string[]; paths: [string, string[]][] } => {
			const dirs: string[] = [];
			for (let d = startDir, n = 0; n < 32; n += 1) {
				const tc = join(d, "tsconfig.json");
				try {
					if (statSync(tc).isFile()) {
						dirs.push(d);
						break;
					}
				} catch {
					/* up */
				}
				const parent = dirname(d);
				if (parent === d) break;
				d = parent;
			}
			const load = (dir: string, depth: number): [string, string[]][] => {
				const cfg = readJsonLoose(join(dir, "tsconfig.json")) as Record<string, unknown> | null;
				if (cfg === null || depth > 8) return [];
				let out: [string, string[]][] = [];
				const ext = cfg["extends"];
				if (typeof ext === "string" && (ext.startsWith(".") || ext.startsWith("/"))) {
					let extPath = resolve(dir, ext);
					if (!extPath.endsWith(".json")) extPath += ".json";
					out = load(dirname(extPath), depth + 1).map(([k, v]) => [k, v.map((t) => t)]);
					// rebased relative targets are approximated against the extending dir below via baseDir handling in caller for own paths; extended paths keep their own dir by storing absolute targets:
					out = out.map(([k, v]) => [
						k,
						v.map((t) => (t.startsWith("/") ? t : resolve(dirname(extPath), t))),
					]);
				}
				const co = cfg["compilerOptions"] as Record<string, unknown> | undefined;
				const rawPaths = co?.["paths"] as Record<string, string[]> | undefined;
				if (rawPaths && typeof rawPaths === "object") {
					const baseUrl = typeof co?.["baseUrl"] === "string" ? String(co["baseUrl"]) : ".";
					const baseDir = resolve(dir, baseUrl);
					for (const [k, v] of Object.entries(rawPaths))
						if (Array.isArray(v)) out.push([k, v.map((t) => resolve(baseDir, String(t)))]);
				}
				return out;
			};
			const paths: [string, string[]][] = [];
			for (const d of dirs) paths.push(...load(d, 0));
			return { dirs, paths };
		};
		const bunfigSeen = new Set<string>();
		const addBunfigPreloads = (startDir: string): void => {
			for (let d = startDir, n = 0; n < 32; n += 1) {
				if (!bunfigSeen.has(d)) {
					bunfigSeen.add(d);
					for (const name of ["bunfig.toml", ".bunfig.toml"]) {
						const p = join(d, name);
						try {
							// F-61: fd-bounded read, no stat-then-read race.
							const bb = readBoundedBuffer(p, 10 * 1024 * 1024);
							if (bb === null) continue;
							addFile(p);
							const txt = bb.toString("utf8");
							for (const m of txt.matchAll(/preload\s*=\s*\[([^\]]*)\]/gs))
								for (const q of (m[1] as string).matchAll(/['"]([^'"]+)['"]/g))
									addFile(resolve(d, q[1] as string));
						} catch {
							/* absent */
						}
					}
				}
				const parent = dirname(d);
				if (parent === d) break;
				d = parent;
			}
		};
		const tryExpand = (base: string): boolean => {
			// F-5: fingerprint EVERY existing candidate, never stop at the
			// first hit (a .d.ts listed before the runtime target must not
			// mask the JS Bun actually loads under conditional exports).
			const cands = [
				base,
				...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".node"].map(
					(e) => base + e,
				),
				...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".node"].map(
					(e) => join(base, `index${e}`),
				),
			];
			let any = false;
			for (const cand of cands) {
				try {
					if (statSync(cand).isFile()) {
						addFile(cand);
						any = true;
					}
				} catch {
					/* next */
				}
			}
			return any;
		};
		const processScripts = (): void => {
			while (scriptQueue.length > 0 && !overflow) {
				const script = scriptQueue.pop() as string;
				// Resolve from the real importer directory (symlink leafs
				// resolve relative imports beside the real target).
				let scriptReal = script;
				try {
					scriptReal = realpathSync(script);
				} catch {
					/* keep leaf spelling */
				}
				let text: string;
				try {
					// F-5: ANY queued oversized file fails closed —
					// Bun/Node can load oversized JSON/helpers, so an
					// unscanned >10MiB file must never be skipped.
					if (!statSync(scriptReal).isFile()) continue;
					// F-40: oversized queued files are already fingerprinted via `files`; skip scanning instead of refusing.
					// F-61: fd-bounded read — no stat-then-readFileSync race.
					// F-68: oversized/unreadable queued file — never skip scanning silently; its imports/helpers would escape pinning. Overflow-refuse.
					const sb = readBoundedBuffer(scriptReal, 10 * 1024 * 1024);
					if (sb === null) {
						overflow = true;
						break;
					}
					text = sb.toString("utf8");
				} catch {
					continue;
				}
				// Binary payloads (non-interpreter executables queued
				// for scanning) are not scripts: never scan them.
				if (text.includes("\0")) continue;
				const specs = new Set<string>();
				// F-50: record literal first-argument specs of execution
				// channels (plain and member/bracket forms) so delegated
				// helpers are fingerprinted like import/require targets.
				for (const m of text.matchAll(
					/(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"`]([^'"`]+)['"`]|require\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|import\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\b(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*['"`]([^'"`]+)['"`]|[\w$\])]\s*(?:\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)|\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['"]\s*\])\s*\(\s*['"`]([^'"`]+)['"`]/g,
				))
					specs.add((m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "") as string);
				// F-67: execFileSync(process.execPath, ['/ext/helper.js']) — record args-array literals as specs.
				for (const m of text.matchAll(
					/\b(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(?:process\.execPath|[\w$]+\s*\??\.\s*execPath)\s*,\s*\[([^\]]*)\]/g,
				))
					for (const q of (m[1] as string).matchAll(/['"`]([^'"`]+)['"`]/g))
						specs.add(q[1] as string);
				for (const m of text.matchAll(
					/[\w$\])]\s*(?:\.\s*(?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)|\[\s*['"](?:Worker|fork|execFileSync|execFile|spawnSync|spawn|execSync|exec)['"]\s*\])\s*\(\s*(?:process\.execPath|[\w$]+\s*\??\.\s*execPath)\s*,\s*\[([^\]]*)\]/g,
				))
					for (const q of (m[1] as string).matchAll(/['"`]([^'"`]+)['"`]/g))
						specs.add(q[1] as string);
				// F-7: non-literal require/import — fingerprint every resolvable
				// literal fragment/prefix, and fail closed (overflow -> null ->
				// run refused) on the unpinnable dynamic remainder.
				// F-25: ANY createRequire reference overflows — direct calls, renamed import/destructured aliases (`createRequire as cr`, `{createRequire: cr}`), and member access all produce a loader whose later loads (`r('./helper.js')`) the literal-spec scan never records; fail closed instead of spawning unfingerprinted code.
				if (hasUnpinnedDynamicLoad(text)) overflow = true;
				// F-66: resolvable non-literal loads are fingerprinted via joinLiteralExpr; unresolvable variable/environment loads overflow-refuse (a same-uid survivor could swap that unfingerprinted helper between runs).
				for (const target of loadTargets(text)) {
					if (target !== null) addFileExpanded(resolve(dirname(scriptReal), target));
					else overflow = true;
				}
				for (const program of childPrograms(text)) {
					if (program !== null) scanInlineCode(program);
					else overflow = true;
				}
				for (const spec of specs) {
					if (spec.length === 0) continue;
					// Bare specifiers walk every ancestor's node_modules
					// (Node/Bun resolution), closest first, plus cwd's.
					const bareBases: string[] = [];
					if (!spec.startsWith("/") && !spec.startsWith(".")) {
						for (let d = dirname(scriptReal); ; ) {
							bareBases.push(resolve(d, "node_modules", spec));
							const parent = dirname(d);
							if (parent === d) break;
							d = parent;
						}
						bareBases.push(resolve(cwd, "node_modules", spec));
					}
					const bases = spec.startsWith("/")
						? [spec]
						: spec.startsWith(".")
							? [resolve(dirname(scriptReal), spec)]
							: bareBases;
					// F-7: bunfig preloads from the script's dir and every ancestor, plus tsconfig path aliases.
					addBunfigPreloads(dirname(scriptReal));
					if (!spec.startsWith(".") && !spec.startsWith("/")) {
						const { paths } = tsconfigPathsFor(dirname(scriptReal));
						let best: [string, string[]] | null = null;
						for (const entry of paths) {
							const pat = entry[0];
							const star = pat.indexOf("*");
							const ok =
								star < 0
									? pat === spec
									: spec.startsWith(pat.slice(0, star)) && spec.endsWith(pat.slice(star + 1));
							if (
								ok &&
								(best === null ||
									pat.slice(0, star < 0 ? pat.length : star).length >
										best[0].slice(
											0,
											best[0].indexOf("*") < 0 ? best[0].length : best[0].indexOf("*"),
										).length)
							)
								best = entry;
						}
						if (best !== null) {
							const star = best[0].indexOf("*");
							const mid =
								star < 0 ? "" : spec.slice(star, spec.length - (best[0].length - star - 1));
							for (const t of best[1]) tryExpand(fillPathStar(t, mid));
						}
					}
					for (const base of bases) {
						const cands = [
							base,
							...[
								".ts",
								".tsx",
								".js",
								".jsx",
								".mjs",
								".cjs",
								".mts",
								".cts",
								".json",
								".node",
							].map((e) => base + e),
							...[
								".ts",
								".tsx",
								".js",
								".jsx",
								".mjs",
								".cjs",
								".mts",
								".cts",
								".json",
								".node",
							].map((e) => join(base, `index${e}`)),
						];
						let found = false;
						for (const cand of cands) {
							try {
								if (statSync(cand).isFile()) {
									addFile(cand);
									found = true;
								}
							} catch {
								/* try next */
							}
						}
						// F-7/F-4: package.json main/module/exports targets
						// (incl. conditional leaves) when literal candidates
						// miss. Try EVERY target (never stop at a types
						// leaf); wildcard substitution uses the exports
						// pattern capture: the specifier remainder after
						// the package name.
						// F-5: always fingerprint every conditional target, even
						// when a literal candidate already hit.
						{
							const specParts = spec.split("/");
							const pkgSegs = spec.startsWith("@") ? 2 : 1;
							const capture = specParts.slice(pkgSegs).join("/");
							for (const t of pkgTargetStrings(base, spec)) {
								const candidates = t.includes("*")
									? [capture, specParts[specParts.length - 1] ?? "", spec]
											.filter((c) => c.length > 0)
											.map((c) =>
												resolve(
													dirname(t.slice(0, t.indexOf("*"))),
													join(t.slice(t.indexOf("*") + 1).replace(/^\//, ""), ""),
													c,
													t.slice(t.indexOf("*") + 1).replace(/^\//, ""),
												),
											)
									: [t];
								// Simpler exact capture substitution:
								if (t.includes("*") && capture.length > 0)
									candidates.push(fillExportStars(t, capture));
								for (const cand of candidates) if (tryExpand(cand)) found = true;
							}
						}
						if (found) break;
						if (spec.startsWith(".") || spec.startsWith("/")) break;
					}
					// F-40: an unfound specifier (optional/peer deps, exports conditions not enumerated) no longer refuses; resolvable targets above are fingerprinted.
					if (overflow) break;
				}
				if (files.size > 65536) overflow = true;
			}
		};
		addBunfigPreloads(cwd);
		processScripts();
		for (const f of [...files]) {
			const d = dirname(f);
			// F-4: never walk node_modules beside a script (overflow on any
			// real install); resolved packages were already queued by
			// processScripts via bare-specifier/package-target resolution.
			for (const name of ["package.json", "bunfig.toml", ".bunfig.toml", "tsconfig.json"])
				addFile(join(d, name));
			if (overflow) break;
		}
		processScripts();
		if (overflow) return null;
		return [...files];
	}
	/** One fingerprint's unchanged check; delegates to the set form so the absent-path tolerance is identical. */
	function fingerprintUnchangedOne(fp: FileFingerprint): boolean {
		return fingerprintsUnchanged([fp]);
	}
	function fingerprintsUnchanged(fingerprints: FileFingerprint[]): boolean {
		for (const fp of fingerprints) {
			let stamp: string;
			try {
				stamp = fingerprintStampOf(fp.path);
			} catch (error) {
				// F-6: only ENOENT is "absent"; any other lstat failure
				// (EACCES, ENOTDIR from a swapped parent, ELOOP) is a
				// change, never a pass.
				if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
				stamp = "absent";
			}
			if (fp.stamp !== stamp) return false;
		}
		return true;
	}
	// F-6: parent directories of fingerprinted files. Creating then
	// deleting a plant file inside a tracked directory changes that
	// directory's ctime even though no fingerprinted file's own stamp
	// moves, so every ancestor dir down to `root` (inclusive) is
	// fingerprinted alongside the files.
	function parentDirsDownTo(filePath: string, root: string): string[] {
		const dirs: string[] = [];
		let cur = dirname(resolve(filePath));
		const rootResolved = resolve(root);
		for (;;) {
			dirs.push(cur);
			if (cur === rootResolved) break;
			const parent = dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
		return dirs;
	}
	function trustedRunEnv(
		home: string,
		configPairs: [string, string][],
		pinnedGit: Record<string, string>,
		attrSource: string,
	): Record<string, string> {
		const runEnv: Record<string, string> = {};
		// F-1: allowlist only. Driver secrets (*_TOKEN/*_KEY/...) and
		// loader controls (NODE_OPTIONS, LD_*/DYLD_*, BUN_OPTIONS, ...)
		// must never reach caller payload code running in the worktree.
		const allowedRunEnv = new Set([
			"PATH",
			"LANG",
			"LC_ALL",
			"LC_CTYPE",
			"LC_MESSAGES",
			"TERM",
			"USER",
			"LOGNAME",
			"SHELL",
			"TMPDIR",
			"TEMP",
			"TMP",
			"TZ",
			"SystemRoot",
			"SYSTEMROOT",
		]);
		for (const key of allowedRunEnv) {
			const value = env[key];
			if (value !== undefined) runEnv[key] = value;
		}
		// F-3: PATH/SHELL/TMPDIR must not be driver-controlled verbatim.
		runEnv.PATH = currentTrustedPath();
		runEnv.SHELL = "/bin/sh";
		runEnv.HOME = home;
		runEnv.TMPDIR = trustedTempDir(home);
		runEnv.TMP = runEnv.TMPDIR;
		runEnv.TEMP = runEnv.TMPDIR;
		runEnv.XDG_CONFIG_HOME = join(home, ".config");
		// Bun opens its install cache to resolve any package it cannot find.
		runEnv.BUN_INSTALL_CACHE_DIR = join(runEnv.TMPDIR, "bun-install");
		runEnv.GIT_CONFIG_NOSYSTEM = "1";
		runEnv.GIT_CONFIG_SYSTEM = devNull;
		runEnv.GIT_CONFIG_GLOBAL = devNull;
		// F-1: pin attributes to the empty tree for pinned-code git too.
		// NOTE: GIT_ATTR_SOURCE does NOT suppress $GIT_DIR/info/attributes
		// (git's highest-precedence attribute source); the barriers there
		// are driverOverrides neutralisation plus fingerprinting of
		// info/attributes and included configs (F-3).
		runEnv.GIT_ATTR_SOURCE = attrSource;
		runEnv.GIT_NO_REPLACE_OBJECTS = "1";
		runEnv.GIT_TERMINAL_PROMPT = "0";
		// `git status` would rewrite the watched index just to cache file times.
		runEnv.GIT_OPTIONAL_LOCKS = "0";
		Object.assign(runEnv, pinnedGit);
		runEnv.GIT_CONFIG_COUNT = String(configPairs.length);
		configPairs.forEach(([key, value], i) => {
			runEnv[`GIT_CONFIG_KEY_${i}`] = key;
			runEnv[`GIT_CONFIG_VALUE_${i}`] = value;
		});
		return runEnv;
	}
	/**
	 * True when the effective git config for `cwd` (shared common-dir
	 * config plus includes, listed under the sanitised env) carries a
	 * key that would execute a planted command for pinned code running
	 * git in the worktree (F3). Listing executes nothing.
	 */
	/**
	 * Streams git config names to a private scratch file (F2/F3):
	 * stdout is a file fd, never a buffered pipe, so neither a large
	 * legitimate listing nor a planted oversized config dies with
	 * ENOBUFS. Returns null on spawn failure or listing >10MiB
	 * (callers quarantine+retry or fail closed). An empty listing
	 * (status 0, or 1 with no output e.g. after quarantine removed
	 * the only config) is a successful empty list, not a failure.
	 * The scratch file is read back through the same still-open fd.
	 */
	function streamConfigNames(cwd: string, withValues = false): string[] | null {
		try {
			// Capture via a pipe (spawnSync buffer), never a scratch
			// file fd: a same-uid survivor enumerating
			// /proc/<pid>/fd can pwrite forged records over a file
			// inode before any post-git stamp is taken, making two
			// listings agree on a forged set. A pipe read-end cannot
			// be opened/pwritten that way; the 10MiB cap below bounds
			// the buffer and overflow (ENOBUFS) fails closed.
			const gitPath = resolveTrustedGit();
			if (gitPath === null) return null;
			const res = spawnSync(
				gitPath,
				withValues
					? ["-C", cwd, "config", "-z", "--list"]
					: ["-C", cwd, "config", "-z", "--list", "--name-only"],
				{
					env: sanitisedEnv(emptyTreeForCwd(cwd)),
					timeout: hostGitTimeoutMs,
					// No encoding: stdout arrives as a Buffer from the pipe.
					maxBuffer: 10 * 1024 * 1024 + 1,
				},
			);
			const stdoutBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0);
			const size = stdoutBuf.length;
			if (size > 10 * 1024 * 1024) return null;
			if (res.error || (res.status !== 0 && !(res.status === 1 && size === 0))) return null;
			const names: string[] = [];
			const dec = new TextDecoder("utf-8", { fatal: true });
			const buf = Buffer.alloc(65536);
			let pending = "";
			let n = 0;
			let offset = 0;
			while (offset < stdoutBuf.length) {
				n = Math.min(buf.length, stdoutBuf.length - offset);
				buf.set(stdoutBuf.subarray(offset, offset + n));
				offset += n;
				pending += dec.decode(buf.subarray(0, n), { stream: true });
				let idx = pending.indexOf("\0");
				while (idx >= 0) {
					const rec = pending.slice(0, idx);
					pending = pending.slice(idx + 1);
					if (rec.length > 0) names.push(rec);
					idx = pending.indexOf("\0");
				}
			}
			pending += dec.decode();
			if (pending.length > 0) names.push(pending);
			return names;
		} catch {
			return null;
		}
	}
	function isDangerousConfigKey(key: string): boolean {
		return (
			key === "core.fsmonitor" ||
			key === "core.hookspath" ||
			key === "core.sshcommand" ||
			key === "core.askpass" ||
			key === "core.pager" ||
			key === "core.attributesfile" ||
			key === "core.editor" ||
			key === "credential.helper" ||
			key === "diff.external" ||
			key === "include.path" ||
			key.endsWith(".path") ||
			key.startsWith("extensions.") ||
			key === "core.alternateobjectdirectories" ||
			key === "log.showsignature" ||
			key.startsWith("gpg.") ||
			key.startsWith("uploadpack.") ||
			key === "merge.tool" ||
			key === "diff.tool" ||
			key === "core.fsmonitorhookversion" ||
			key.startsWith("protocol.") ||
			key === "transfer.fsckobjects" ||
			key === "fetch.fsckobjects" ||
			key === "receive.fsckobjects" ||
			key.startsWith("pager.") ||
			/^http\..+\.(sslkey|sslcert|proxy|extraheader)$/.test(key) ||
			/^includeif\..+\.path$/.test(key) ||
			/^credential\..+\.helper$/.test(key) ||
			/^(mergetool|difftool)\..+\.cmd$/.test(key) ||
			/^filter\..+\.(clean|smudge|process)$/.test(key) ||
			/^diff\..+\.(textconv|command)$/.test(key) ||
			/^merge\..+\.driver$/.test(key)
		);
	}
	/**
	 * Fingerprint of the dangerous config keys visible for `cwd`, or
	 * null when the listing fails (fail closed; the caller's source config is never mutated).
	 * Safe-named keys (parseable, neutralisable via hostGit `-c`
	 * overrides) are NOT refused outright: legitimate repos carry
	 * them and materialise/hostGit already neutralise them, so
	 * failing pristine on their mere presence would brick every
	 * acquire. verifyPristine instead pins this fingerprint at
	 * entry and requires it unchanged at every later pass, so a
	 * plant landing mid-verification still fails pristine.
	 */
	function dangerousConfigSnapshot(cwd: string): string | null {
		// F-2: fingerprint keys AND values (`key\nvalue` records), so a
		// value-only rewrite of an already-baselined dangerous key changes
		// the fingerprint instead of passing on an unchanged name set.
		const names = streamConfigNames(cwd, true);
		if (names === null) return null;
		// F-4: `-z` records are `key\nvalue\0`; value is the full remainder
		// after the FIRST newline (multi-line values stay intact in the
		// JSON fingerprint). A key bearing controls/`=`/quotes/backslash
		// or brackets cannot be parsed unambiguously — fail closed.
		for (const entry of names) {
			const nl0 = entry.indexOf("\n");
			const k0 = nl0 < 0 ? entry : entry.slice(0, nl0);
			if (k0.length === 0 || /[\x00-\x1f\x7f="\\\uFFFD[\]]/.test(k0)) return null;
		}
		const dangerous = names
			.map((entry) => {
				const nl = entry.indexOf("\n");
				const key = (nl < 0 ? entry : entry.slice(0, nl)).trim().toLowerCase();
				const value = nl < 0 ? "" : entry.slice(nl + 1);
				return [key, value] as [string, string];
			})
			.filter(([key]) => key.length > 0 && isDangerousConfigKey(key))
			.sort((a, b) =>
				a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
			);
		return JSON.stringify(dangerous);
	}
	/**
	 * F-3: combined fingerprint over BOTH the source root and the linked
	 * worktree `dir`, whose per-worktree `config.worktree` (honoured when
	 * extensions.worktreeConfig=true) `streamConfigNames(sourceRoot)`
	 * never lists. Either listing failing fails closed (null).
	 */
	function configSnapshot(dir: string, sourceRoot: string): string | null {
		const fromSource = dangerousConfigSnapshot(sourceRoot);
		if (fromSource === null) return null;
		const fromDir = dangerousConfigSnapshot(dir);
		if (fromDir === null) return null;
		return JSON.stringify([fromSource, fromDir]);
	}
	/** Content fingerprint of common-dir git inputs outside config: shallow/alternates presence refuses (null); info/exclude, commit-graph, info/attributes content-hashed. Oversized/non-file fails closed. */
	function commonInputsSnapshot(cwd: string): string | null {
		const common = commonDirFor(cwd);
		if (common === null) return null;
		for (const rel of ["shallow", join("objects", "info", "alternates")]) {
			try {
				lstatSync(join(common, rel));
				return null;
			} catch {
				/* absent */
			}
		}
		const parts: string[] = [];
		for (const rel of [
			join("info", "exclude"),
			join("objects", "info", "commit-graph"),
			join("info", "attributes"),
		]) {
			const p = join(common, rel);
			try {
				const st = statSync(p);
				if (!st.isFile() || st.size > 10 * 1024 * 1024) return null;
				const bounded = readBoundedBuffer(p, 10 * 1024 * 1024);
				if (bounded === null) return null;
				parts.push(`${rel}:${createHash("sha256").update(bounded).digest("hex")}`);
			} catch (e) {
				const code = (e as NodeJS.ErrnoException | undefined)?.code;
				if (code === "ENOENT" || code === "ENOTDIR") parts.push(`${rel}:absent`);
				else return null;
			}
		}
		return parts.join("\n");
	}

	/** F-4 anchored mode: common inputs are inert only when no commit-graph exists and info/exclude is absent or comment-only (a forged pattern file present before first verify must never be adopted as the baseline). */
	function anchoredCommonInputsInert(cwd: string): boolean {
		try {
			const common = commonDirFor(cwd);
			if (common === null) return false;
			try {
				lstatSync(join(common, "objects", "info", "commit-graph"));
				return false;
			} catch (e) {
				const c = (e as NodeJS.ErrnoException | undefined)?.code;
				if (c !== "ENOENT" && c !== "ENOTDIR") return false;
			}
			try {
				const p = join(common, "info", "exclude");
				const st = statSync(p);
				if (!st.isFile() || st.size > 10 * 1024 * 1024) return false;
				const boundedEx = readBoundedBuffer(p, 10 * 1024 * 1024);
				if (boundedEx === null) return false;
				for (const line of boundedEx.toString("utf8").split("\n")) {
					const t = line.trim();
					if (t.length > 0 && !t.startsWith("#")) return false;
				}
			} catch (e) {
				const c = (e as NodeJS.ErrnoException | undefined)?.code;
				if (c !== "ENOENT" && c !== "ENOTDIR") return false;
			}
			if (infoAttrDriverBindingPresent(cwd)) return false;
			return true;
		} catch {
			return false;
		}
	}
	/**
	 * Driver names defined in any config host git would read for `cwd`
	 * (local repo config in the shared common dir, plus anything it
	 * includes): filter drivers (`filter.<name>.*`), diff drivers
	 * (`diff.<name>.textconv|command|binary` - textconv commands run on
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
	/**
	 * Resolves the shared common dir for `cwd` by walking up to its
	 * `.git` entry (directory, or `gitdir:` file + `commondir`), pure
	 * filesystem reads with no git execution.
	 */
	function commonDirFor(cwd: string): string | null {
		let cur = resolve(cwd);
		for (;;) {
			const dot = join(cur, ".git");
			try {
				const stat = lstatSync(dot);
				if (stat.isDirectory()) return dot;
				if (stat.isFile()) {
					const match = /^gitdir:\s*(.+)$/m.exec(readBoundedText(dot));
					if (match) {
						const gitdir = resolve(cur, (match[1] as string).trim());
						try {
							const common = readBoundedText(join(gitdir, "commondir")).trim();
							if (common.length > 0) return resolve(gitdir, common);
						} catch {
							// No commondir file: the gitdir is the common dir.
						}
						return gitdir;
					}
				}
			} catch {
				// No .git here; keep walking up.
			}
			const parent = dirname(cur);
			if (parent === cur) return null;
			cur = parent;
		}
	}
	function listDriverNames(cwd: string): DriverNames | null {
		return listDriverNamesAttempt(cwd);
	}
	function listDriverNamesAttempt(cwd: string): DriverNames | null {
		// F-3: streamed listing (no buffered-pipe ENOBUFS); any failure
		// fails closed. The caller's source config is never mutated
		// (no quarantine rename), so there is no retry-after-repair path.
		const names = streamConfigNames(cwd);
		if (names === null) return null;
		const filters = new Set<string>();
		const diffs = new Set<string>();
		const merges = new Set<string>();
		for (const entry of names) {
			if (entry.length === 0) continue;
			// With `-z` each name is NUL-terminated and contains no
			// newline; a newline (or any control character / `=`)
			// means the driver name itself carries one. Such names
			// cannot be neutralised safely via `-c name=value`
			// strings (git splits at the first `=`, so `filter.a=b`
			// would set `filter.a`), so refuse the whole listing
			// (fail closed) instead of truncating or mis-overriding.
			if (/[\x00-\x1f\x7f="\\\uFFFD:[\]]/.test(entry)) return null;
			const key = entry.trim();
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
		// JSON encoding is unambiguous: a comma-bearing subsection
		// name (`a,b`) must never collide with two names (`a`, `b`).
		return JSON.stringify([names.filters, names.diffs, names.merges]);
	}
	/** One-shot driver snapshot for `cwd`, or null when listing fails. */
	function driverSnapshot(cwd: string): string | null {
		const names = listDriverNames(cwd);
		if (names === null) return null;
		// F-4: snapshot dangerous driver VALUES, not names only — a
		// value-only rewrite of an already-baselined driver between
		// enumeration and exec must change the guard snapshot.
		const entries = streamConfigNames(cwd, true);
		if (entries === null) return null;
		const values: [string, string][] = [];
		for (const entry of entries) {
			const nl = entry.indexOf("\n");
			const key = (nl < 0 ? entry : entry.slice(0, nl)).trim().toLowerCase();
			if (key.length === 0 || /[\x00-\x1f\x7f="\\\uFFFD[\]]/.test(key)) return null;
			if (
				/^(filter\..+\.(clean|smudge|process|required)|diff\..+\.(textconv|command|binary)|merge\..+\.driver)$/.test(
					key,
				)
			)
				values.push([key, nl < 0 ? "" : entry.slice(nl + 1)]);
		}
		values.sort((a, b) =>
			a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
		);
		return JSON.stringify([driverSnapshotOf(names), values]);
	}
	/**
	 * `-c` overrides neutralising every enumerated driver. Enumerating
	 * the defined names is the only way to override them without
	 * knowing them in advance: config has no wildcard override. Filter
	 * drivers are pointed at `cat` (identity) with `required=false`,
	 * diff textconv at `cat` and any custom diff command at `false`,
	 * merge drivers at `true`, so even an attribute reaching
	 * `$GIT_DIR/info/attributes` - which the empty-tree attribute
	 * source does not suppress - cannot execute a planted command
	 * during a host operation.
	 *
	 * Enumeration is inherently racy against a same-user survivor
	 * planting a driver after the listing: the listing is therefore
	 * taken twice and must agree (bounded retries), and null -
	 * "configuration unstable or unreadable" - makes `hostGit` refuse
	 * the operation rather than run it with a possibly incomplete
	 * override set. The residual window is only the gap between the
	 * agreeing second listing and the git exec that follows it;
	 * `acquire` also re-snapshots around `worktree add` and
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
			// F-6: an `=`/control-bearing driver name cannot be
			// neutralised via `-c name=value`; fail closed here too.
			const badName = (name: string): boolean => /[=\x00-\x1f\x7f"\\\uFFFD:[\]]/.test(name);
			if (second.filters.some(badName) || second.diffs.some(badName) || second.merges.some(badName))
				return null;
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

	// F-6: stamp guard over the config files host git reads for `cwd`
	// (common config, info/attributes, per-worktree config, includes).
	function configGuardStamp(cwd: string): string | null {
		try {
			const common = commonDirFor(cwd);
			if (common === null) return "no-common-dir";
			const files = [join(common, "config"), join(common, "info", "attributes")];
			let cur = resolve(cwd);
			for (;;) {
				const dot = join(cur, ".git");
				try {
					const st = lstatSync(dot);
					if (st.isFile()) {
						const m = /^gitdir:\s*(.+)$/m.exec(readBoundedText(dot));
						if (m) files.push(join(resolve(cur, (m[1] as string).trim()), "config.worktree"));
						break;
					}
					break;
				} catch {
					const p = dirname(cur);
					if (p === cur) break;
					cur = p;
				}
			}
			// F-44: strict (non-tolerant) so an oversized/unreadable included
			// config fails the stamp closed instead of being silently skipped.
			const inc = collectConfigIncludes([join(common, "config")], undefined, false);
			if (inc === null) return null;
			files.push(...inc);
			return files
				.map((f) => {
					try {
						const s = lstatSync(f, { bigint: true });
						return `${f}:${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
					} catch (e) {
						return `${f}:${(e as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "absent" : "err"}`;
					}
				})
				.join("\n");
		} catch {
			return null;
		}
	}
	/**
	 * Host-side git only: sanitised env (no inherited GIT_* location or
	 * config; system/global config pinned to /dev/null; attributes from
	 * the empty tree) and `-c` overrides that beat any config/hook the
	 * PR-controlled worktree planted in the shared common dir.
	 *
	 * Hooks are pointed at /dev/null - a path that exists and is not a
	 * directory, so git finds no hook file under it. Unlike the previous
	 * random never-created path passed in argv (readable by any
	 * same-user survivor via /proc/<pid>/cmdline, which then creates
	 * that directory and plants a hook), /dev/null needs no secrecy:
	 * same-user payload cannot replace it with a directory.
	 */
	// F-3: pure-fs check for a driver binding in info/attributes
	// (which GIT_ATTR_SOURCE does not suppress). Checked as the last
	// step before exec: a binding present then refuses the operation
	// outright instead of executing host git with a possibly
	// incomplete override set. Oversized/unreadable fails closed.
	function infoAttrDriverBindingPresent(cwd: string): boolean {
		try {
			const common = commonDirFor(cwd);
			if (common === null) return true;
			let text: string;
			try {
				const attrPath = join(common, "info", "attributes");
				const st = statSync(attrPath);
				if (!st.isFile()) return true;
				if (st.size > 10 * 1024 * 1024) return true;
				const fd = openSync(attrPath, "r");
				try {
					const lim = Math.min(st.size, 10 * 1024 * 1024);
					const buf = Buffer.alloc(lim);
					let off = 0;
					while (off < lim) {
						const n = readSync(fd, buf, off, lim - off, off);
						if (n <= 0) break;
						off += n;
					}
					text = buf.subarray(0, off).toString("utf8");
				} finally {
					closeSync(fd);
				}
			} catch (attrErr) {
				if (
					["ENOENT", "ENOTDIR"].includes((attrErr as NodeJS.ErrnoException | undefined)?.code ?? "")
				)
					return false;
				return true;
			}
			try {
				for (const n of readdirSync(join(common, "info"))) {
					if (!n.startsWith(".trex-hidden-")) continue;
					try {
						const qp = join(common, "info", n);
						const qst = statSync(qp);
						if (!qst.isFile()) continue;
						const fd2 = openSync(qp, "r");
						try {
							const lim2 = Math.min(qst.size, 10 * 1024 * 1024);
							const b2 = Buffer.alloc(lim2);
							let o2 = 0;
							while (o2 < lim2) {
								const nn = readSync(fd2, b2, o2, lim2 - o2, o2);
								if (nn <= 0) break;
								o2 += nn;
							}
							if (
								b2
									.subarray(0, o2)
									.toString("utf8")
									.split("\n")
									.some((l) => {
										const t = l.trim();
										return (
											t.length > 0 &&
											!t.startsWith("#") &&
											t
												.split(/\s+/)
												.slice(1)
												.some((tok) => /^-?(filter|textconv|merge|diff)(=|$)/.test(tok))
										);
									})
							)
								return true;
						} finally {
							closeSync(fd2);
						}
					} catch {
						/* keep scanning */
					}
				}
			} catch {
				/* no info dir */
			}
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
				const tokens = trimmed.split(/\s+/).slice(1);
				if (tokens.some((t) => /^-?(filter|textconv|merge|diff)(=|$)/.test(t))) return true;
			}
			return false;
		} catch {
			return true;
		}
	}
	function hostGit(
		args: string[],
		cwd: string,
		hostOptions: {
			input?: string | Buffer;
			attrSource?: string;
			/** Stream stdout to this file instead of buffering it (large listings). */
			outputFile?: string;
			/** Stream stdin from this file instead of an in-memory input. */
			inputFile?: string;
			/** Stream stdout to this caller-owned fd (fd-pinned read-back, F-5). */
			outputFd?: number;
			/** Pipe stdout buffer cap (pipe capture avoids /proc/<pid>/fd scratch forgery). */
			maxBufferBytes?: number;
			/** Return stdout as a raw Buffer (no utf8 lossy decode). */
			rawStdout?: boolean;
		} = {},
	): SpawnSyncReturns<string> {
		const refused = (message: string): SpawnSyncReturns<string> => ({
			pid: 0,
			output: [null, null, null],
			stdout: "",
			stderr: "",
			status: null,
			signal: null,
			error: new Error(message),
		});
		// F-3: snapshot BEFORE enumeration; a null snapshot fails closed
		// (never treated as pass). A driver planted between enumeration
		// and these snapshots is then caught by the post-enumeration
		// recheck below instead of passing both snapshots.
		const guardDriversBefore = driverSnapshot(cwd);
		let guardStampsBefore = configGuardStamp(cwd);
		if (guardDriversBefore === null || guardStampsBefore === null)
			return refused("git driver/configuration unreadable before host git operation; refusing");
		const overrides = driverOverrides(cwd);
		if (overrides === null) {
			return refused(
				"git driver configuration changed while enumerating drivers; refusing host git operation",
			);
		}
		const guardUnchanged = (): boolean =>
			driverSnapshot(cwd) === guardDriversBefore && configGuardStamp(cwd) === guardStampsBefore;
		if (!guardUnchanged())
			return refused(
				"git driver/configuration changed during host git enumeration; refusing host git operation",
			);
		// Post-exec guard — a driver/config planted in the gap after
		// enumeration changes the snapshot/stamp, so result is discarded.
		const guardResult = <T extends { error?: unknown }>(res: T): T => {
			if (res.error) return res;
			const stampsOk = guardStampsBefore !== null && configGuardStamp(cwd) === guardStampsBefore;
			const driversOk = guardDriversBefore !== null && driverSnapshot(cwd) === guardDriversBefore;
			if (stampsOk && driversOk) return res;
			return {
				...res,
				status: null,
				error: new Error(
					"git driver/configuration changed during host git operation; refusing result",
				),
			} as T;
		};
		// F-1/F-5: hide $GIT_DIR/info/attributes AND the common config
		// (sha1 only — a hidden config defaults git to sha1, breaking
		// sha256 repos whose objectformat lives only there; sha256
		// keeps the enumerated-override barrier) immediately before
		// exec, replacing each with an empty read-only sentinel, and
		// restore after. A driver+binding planted in the check-to-exec
		// gap (after guardUnchanged) is then not read by this child at
		// all — unlike guardResult, which only discards the result
		// after a planted driver may already have executed during the
		// operation (e.g. update-index --refresh) leaving persistent
		// side effects. A file recreated over a sentinel in the gap is
		// moved aside on restore, never restored over the original.
		// Restamp after restore (rename moves ctime).
		let hiddenInputs:
			| { path: string; quarantine: string | null; sentinelIno: number; content: string }[]
			| null = null;
		// F-2: a legitimate quarantine/restore rename moves only the
		// restored file's ctime. Adopt the post-restore stamp as the new
		// baseline ONLY when every other line is identical and hidden
		// lines differ at most in ctime; any other difference (incl. a
		// transient include/config change made and restored during the
		// exec) leaves the pre-exec stamp in place so guardResult fails.
		const stampDiffOnlyCtimeOnHidden = (
			before: string,
			after: string,
			hidden: ReadonlySet<string>,
		): boolean => {
			const parse = (s: string): Map<string, string> => {
				const m = new Map<string, string>();
				for (const line of s.split("\n")) {
					if (line.length === 0) continue;
					// F-1: key by the file path (first field), not by the
					// stamp prefix minus ctime: a tampered ino/mode/size/
					// mtime changes the prefix and would miss the lookup,
					// masking the change as "only ctime" on hidden files.
					const ci = line.indexOf(":");
					m.set(ci < 0 ? line : line.slice(0, ci), line);
				}
				return m;
			};
			const a = parse(before);
			const b = parse(after);
			if (a.size !== b.size) return false;
			for (const [path, line] of a) {
				const other = b.get(path);
				if (other === undefined) return false;
				if (other === line) continue;
				if (!hidden.has(resolve(path))) return false;
				const stripCtime = (l: string): string => l.slice(0, l.lastIndexOf(":"));
				if (stripCtime(line) !== stripCtime(other)) return false;
			}
			return true;
		};
		const restoreHostGitInputs = (): void => {
			if (hiddenInputs) {
				// F-4: a sentinel swapped during the spawn (incl. the
				// update-index --refresh window) must never persist at its
				// canonical path — later hosts would first-pin it — and must
				// never be re-stamped as "only ctime changed" so the result
				// passes. Delete the planted replacement outright and keep
				// the pre-exec stamp so guardResult refuses the result.
				let sentinelSwapped = false;
				const deletePlanted = (p: string): void => {
					try {
						rmSync(p, { recursive: true, force: true });
					} catch {
						/* guard fails on stamp */
					}
					try {
						lstatSync(p);
						sentinelSwapped = true;
					} catch {
						/* gone */
					}
				};
				for (const e of [...hiddenInputs]) {
					try {
						const st = lstatSync(e.path);
						if (st.ino === e.sentinelIno) {
							// In-place edit of the sentinel (same inode) also
							// counts as a swap: verify contents before removal.
							let intact = true;
							try {
								intact = readFileSync(e.path, "utf8") === e.content;
							} catch {
								intact = false;
							}
							if (!intact) sentinelSwapped = true;
							rmSync(e.path, { force: true });
						} else {
							sentinelSwapped = true;
							deletePlanted(e.path);
						}
					} catch {
						/* absent sentinel */
					}
					// F-10: if the destination still exists (survivor
					// recreation, or the sentinel removal above failed),
					// delete it and retry so the quarantined original
					// is never orphaned behind a sentinel/absent path.
					if (e.quarantine) {
						try {
							renameSync(e.quarantine, e.path);
						} catch {
							try {
								deletePlanted(e.path);
								renameSync(e.quarantine, e.path);
							} catch {
								/* post-exec guard fails closed on stamp mismatch */
							}
						}
					}
				}
				if (!sentinelSwapped) {
					const restamped = configGuardStamp(cwd);
					if (
						restamped !== null &&
						guardStampsBefore !== null &&
						stampDiffOnlyCtimeOnHidden(
							guardStampsBefore,
							restamped,
							new Set(hiddenInputs.map((e) => resolve(e.path))),
						)
					)
						guardStampsBefore = restamped;
				}
			}
			hiddenInputs = null;
		};
		const hideHostGitInputs = (): boolean => {
			try {
				const common = commonDirFor(cwd);
				if (common === null) {
					hiddenInputs = [];
					return true;
				}
				// F-5: hide the config for sha256 too, replacing it with
				// a sentinel carrying only the object-format lines git
				// needs to open the repo — no drivers/includes survive.
				const isSha256 = emptyTreeForCwd(cwd) === emptyTreeSha256;
				// F-7: hide EVERY config git reads — common config,
				// per-worktree config.worktree files, and every
				// include.path/includeIf target (recursively) — behind
				// sentinels, so a driver planted in an included file
				// after enumeration cannot execute during host git.
				const wtConfigs: string[] = [];
				try {
					for (const wt of readdirSync(join(common, "worktrees"))) {
						const cw = join(common, "worktrees", wt, "config.worktree");
						try {
							lstatSync(cw);
							wtConfigs.push(cw);
						} catch {
							/* absent */
						}
					}
				} catch {
					/* no worktrees dir */
				}
				const seeds = [join(common, "config"), join(common, "config.worktree"), ...wtConfigs];
				// F-44: strict (non-tolerant) so an oversized/unreadable included
				// config refuses the hide instead of leaving it readable by git.
				const included = collectConfigIncludes(seeds, undefined, false);
				if (included === null) return false;
				const seenTargets = new Set<string>();
				const targets: { path: string; content: string }[] = [];
				for (const p of [join(common, "info", "attributes"), ...seeds, ...included]) {
					const canonHide = (hp: string): string => {
						try {
							return realpathSync(hp);
						} catch {
							return join(realpathOrResolve(dirname(hp)), basename(hp));
						}
					};
					// F-26: dedup by lexical path, not realpath — hiding only
					// the first (possibly symlinked) path would leave the
					// real target readable via a later path git also reads.
					const key = resolve(p);
					if (seenTargets.has(key)) continue;
					seenTargets.add(key);
					targets.push({
						path: p,
						content:
							canonHide(p) === canonHide(join(common, "config")) && isSha256
								? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n"
								: "",
					});
				}
				hiddenInputs = [];
				for (const { path, content } of targets) {
					let quarantine: string | null = null;
					let existed = false;
					try {
						lstatSync(path);
						existed = true;
					} catch {
						/* absent: sentinel creates a fresh file */
					}
					if (existed) {
						// F-10: a failed quarantine rename aborts the hide
						// (outer catch restores already-pushed entries)
						// WITHOUT truncating the original in place.
						quarantine = join(dirname(path), `.trex-hidden-${randomUUID()}`);
						renameSync(path, quarantine);
					}
					// F-10: record the entry BEFORE writing the sentinel,
					// so any later failure (or a survivor unlinking the
					// sentinel) still restores the quarantined original.
					const entry = { path, quarantine, sentinelIno: -1, content };
					hiddenInputs.push(entry);
					try {
						mkdirSync(dirname(path), { recursive: true });
					} catch {
						/* sentinel create below fails closed */
					}
					const fd = openSync(
						path,
						fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
						0o444,
					);
					try {
						if (content.length > 0) writeSync(fd, content);
					} finally {
						closeSync(fd);
					}
					entry.sentinelIno = lstatSync(path).ino;
				}
				return true;
			} catch {
				restoreHostGitInputs();
				return false;
			}
		};
		// F-5: revalidate every sentinel immediately before exec — a
		// survivor unlink/recreate in the hide-to-spawn gap refuses
		// instead of letting the child read the recreated file.
		const hiddenIntact = (): boolean =>
			hiddenInputs !== null &&
			// F-4: inode alone misses an in-place edit of the sentinel —
			// contents must still equal the sentinel bytes at exec time.
			hiddenInputs.every((e) => {
				try {
					const s = lstatSync(e.path);
					return (
						s.isFile() &&
						!s.isSymbolicLink() &&
						s.ino === e.sentinelIno &&
						readFileSync(e.path, "utf8") === e.content
					);
				} catch {
					return false;
				}
			});
		const resolvedGit = resolveTrustedGit();
		if (resolvedGit === null) {
			return {
				pid: 0,
				output: [null, null, null],
				stdout: "",
				stderr: "",
				status: null,
				signal: null,
				error: new Error("no trusted git executable available; refusing host git operation"),
			};
		}
		const gitArgs = [
			resolvedGit,
			[
				"--no-replace-objects",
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
				// Checkout-affecting config planted in the shared
				// common dir (directly or via include.path/per-worktree
				// config) must not govern host-side materialisation or
				// verification: pin symlink handling, line-ending
				// conversion, file modes, and untracked-file reporting
				// to host-chosen values that beat any planted config.
				"-c",
				"core.symlinks=true",
				"-c",
				"core.autocrlf=false",
				"-c",
				"core.eol=lf",
				"-c",
				"core.fileMode=true",
				"-c",
				"core.ignorecase=false",
				"-c",
				"core.protectHFS=true",
				"-c",
				"core.protectNTFS=true",
				"-c",
				"status.showUntrackedFiles=all",
				"-c",
				"credential.helper=",
				"-c",
				"diff.external=false",
				"-c",
				"extensions.worktreeConfig=false",
				"-c",
				"gpg.program=false",
				"-c",
				"gpg.openpgp.program=false",
				"-c",
				"gpg.ssh.program=false",
				"-c",
				"log.showSignature=false",
				"-c",
				"uploadpack.packObjectsHook=false",
				...overrides,
				"-C",
				cwd,
				...args,
			],
		];
		// A hanging host git must not stall the driver: timeout kills
		// the child and reports ETIMEDOUT via `error` (surfaced by
		// callers). Hooks point at /dev/null, attributes come from
		// the empty tree, every filter driver is overridden.
		const streamed =
			hostOptions.outputFile !== undefined ||
			hostOptions.inputFile !== undefined ||
			hostOptions.outputFd !== undefined;
		if (!streamed) {
			// F-1: hide first (plumbing never reads the hidden inputs),
			// then recheck; a pre-existing info/attributes binding is
			// hidden by the sentinel, not a blanket pre-exec refusal.
			const preEnv = sanitisedEnv(hostOptions.attrSource ?? emptyTreeForCwd(cwd));
			if (!guardUnchanged())
				return refused("git driver/configuration changed before host git operation; refusing");
			if (!hideHostGitInputs() || !hiddenIntact()) {
				restoreHostGitInputs();
				return refused("git driver/configuration unreadable before host git operation; refusing");
			}
			const spawned = hostOptions.rawStdout
				? (spawnSync(gitArgs[0] as string, gitArgs[1] as string[], {
						env: preEnv,
						timeout: hostGitTimeoutMs,
						maxBuffer: hostOptions.maxBufferBytes ?? 10 * 1024 * 1024,
						...(hostOptions.input !== undefined ? { input: hostOptions.input } : {}),
					}) as unknown as SpawnSyncReturns<string>)
				: spawnSync(gitArgs[0] as string, gitArgs[1] as string[], {
						encoding: "utf8",
						env: preEnv,
						timeout: hostGitTimeoutMs,
						maxBuffer: hostOptions.maxBufferBytes ?? 10 * 1024 * 1024,
						...(hostOptions.input !== undefined ? { input: hostOptions.input } : {}),
					});
			restoreHostGitInputs();
			return guardResult(spawned);
		}
		let outFd: number | undefined;
		let ownedOutFd = false;
		let inFd: number | undefined;
		try {
			// O_EXCL: a same-uid survivor replacing the scratch output
			// with a symlink between mkdtemp and this open must fail
			// closed instead of git writing through the link.
			if (hostOptions.outputFd !== undefined) {
				outFd = hostOptions.outputFd;
			} else if (hostOptions.outputFile !== undefined) {
				outFd = openSync(
					hostOptions.outputFile,
					fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
					0o600,
				);
				ownedOutFd = true;
			}
			inFd = hostOptions.inputFile !== undefined ? openSync(hostOptions.inputFile, "r") : undefined;
			// F-7: whichever side is not streamed goes to /dev/null,
			// never a buffered pipe, so the unused side cannot hit
			// ENOBUFS at the 10MiB pipe cap.
			const devNullInFd = inFd === undefined ? openSync(devNull, "r") : undefined;
			const devNullOutFd = outFd === undefined ? openSync(devNull, "w") : undefined;
			let result: SpawnSyncReturns<Buffer>;
			try {
				// F-3: last-moment recheck immediately before exec, plus
				// the pure-fs info/attributes binding check (see above).
				const preEnv = sanitisedEnv(hostOptions.attrSource ?? emptyTreeForCwd(cwd));
				if (!guardUnchanged())
					return refused("git driver/configuration changed before host git operation; refusing");
				if (!hideHostGitInputs() || !hiddenIntact()) {
					restoreHostGitInputs();
					return refused("git driver/configuration unreadable before host git operation; refusing");
				}
				result = spawnSync(gitArgs[0] as string, gitArgs[1] as string[], {
					env: preEnv,
					timeout: hostGitTimeoutMs,
					maxBuffer: 10 * 1024 * 1024,
					stdio: [inFd ?? devNullInFd, outFd ?? devNullOutFd, "pipe"],
				});
				restoreHostGitInputs();
			} finally {
				if (devNullInFd !== undefined) closeSync(devNullInFd);
				if (devNullOutFd !== undefined) closeSync(devNullOutFd);
			}
			return guardResult({
				...result,
				stdout: "",
				stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : "",
				output: [result.pid ?? null, null, Buffer.isBuffer(result.stderr) ? result.stderr : null],
			} as SpawnSyncReturns<string>);
		} finally {
			if (ownedOutFd && outFd !== undefined) closeSync(outFd);
			if (inFd !== undefined) closeSync(inFd);
		}
	}
	// F-5: index stamp guard. Records are read back after hostGit
	// returns, so a swap-and-restore of the index during that spawn
	// (restored bytes pass end-state checks) must fail closed: any
	// in-place rewrite or rename swap changes inode/mtime/ctime.
	function indexStampFor(cwd: string): string | null {
		try {
			const dot = join(cwd, ".git");
			const st = lstatSync(dot);
			let gitDir: string;
			if (st.isDirectory() && !st.isSymbolicLink()) {
				gitDir = dot;
			} else {
				const match = /^gitdir:\s*(.+)$/m.exec(readBoundedText(dot));
				if (match === null) return null;
				gitDir = resolve(cwd, (match[1] as string).trim());
			}
			const s = lstatSync(join(gitDir, "index"), { bigint: true });
			return `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
		} catch {
			return null;
		}
	}
	/** Streams a host-git NUL-delimited listing to a temp file; records or null. */
	function hostGitRecords(cwd: string, args: string[]): string[] | null {
		const indexBefore = indexStampFor(cwd);
		try {
			// Pipe capture, never a scratch file fd: a same-uid
			// survivor enumerating /proc/<pid>/fd could pwrite forged
			// ls-files records over the inode before any post-git
			// stamp, hiding forged index entries from verifyPristine.
			// Records are already held whole in memory below, so the
			// pipe buffer adds no asymptotic cost; overflow fails closed.
			const res = hostGit(args, cwd, { maxBufferBytes: 256 * 1024 * 1024, rawStdout: true });
			if (res.error || res.status !== 0) return null;
			// F-8: a missing/unreadable before-stamp fails closed —
			// never skip the guard (swap-and-restore would pass).
			if (indexBefore === null || indexBefore !== indexStampFor(cwd)) return null;
			const records: string[] = [];
			const stdoutBuf = Buffer.isBuffer(res.stdout)
				? res.stdout
				: Buffer.from(typeof res.stdout === "string" ? res.stdout : "", "utf8");
			{
				const dec = new TextDecoder("utf-8", { fatal: true });
				const buf = Buffer.alloc(65536);
				let pending = "";
				let n = 0;
				let offset = 0;
				while (offset < stdoutBuf.length) {
					n = Math.min(buf.length, stdoutBuf.length - offset);
					buf.set(stdoutBuf.subarray(offset, offset + n));
					offset += n;
					pending += dec.decode(buf.subarray(0, n), { stream: true });
					let idx = pending.indexOf("\0");
					while (idx >= 0) {
						const rec = pending.slice(0, idx);
						pending = pending.slice(idx + 1);
						if (rec.length > 0) records.push(rec);
						idx = pending.indexOf("\0");
					}
				}
				pending += dec.decode();
				if (pending.length > 0) records.push(pending);
			}
			return records;
		} catch {
			// Fatal UTF-8 decode failure (invalid bytes in records): fail closed.
			return null;
		} finally {
			/* pipe capture: no scratch fd/dir to clean up */
		}
	}

	/**
	 * Materialisation and pristine verification are plumbing-only:
	 * the pinned tree is listed (`ls-tree`), blobs are read
	 * (`cat-file --batch`), `.gitattributes` are parsed from the
	 * pinned tree's own blobs, files are written by this process,
	 * and the index is built (`update-index --index-info`) from the
	 * tree listing. No `worktree add` checkout ever reads the shared
	 * common-dir config or `info/attributes`, so planted
	 * `core.symlinks`/`core.eol`/`core.autocrlf`, planted filter/
	 * textconv drivers, and enumerate-then-exec races against a
	 * survivor replacing the shared config cannot govern or execute
	 * during materialisation. Trees that require a filter/textconv
	 * driver (including LFS) or a working-tree encoding are refused
	 * loudly instead of silently materialising wrong bytes.
	 */
	interface TreeEntry {
		mode: string;
		type: string;
		oid: string;
		path: string;
	}
	/**
	 * Leaf entries derived from the pinned commit/tree objects
	 * themselves, each rehashed against its OID before its contents
	 * are trusted (F1). `ls-tree`/rev-parse parse the shared object
	 * store without rehashing: a same-uid survivor can shadow a loose
	 * commit/tree at the pinned OID path (loose lookup precedes packs)
	 * pointing at attacker trees/blobs whose blobs then rehash
	 * correctly, and listings compared against that same poisoned
	 * listing would all agree. Here the commit object fetched for
	 * `sha` must hash to `sha`, its named tree must hash to that tree
	 * OID, and every subtree likewise; the returned leaves come only
	 * from those authenticated objects, so a poisoned listing can
	 * never be materialised or verified as pristine.
	 */
	function listTree(cwd: string, sha: string): TreeEntry[] | null {
		if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
		// Bounds against a crafted pinned tree: a huge/deep subtree must
		// fail closed instead of allocating unbounded entries/stack or
		// loading whole tree objects into memory.
		const MAX_TREE_ENTRIES = 1_000_000;
		const MAX_TREE_DEPTH = 1024;
		const MAX_TREE_BYTES = 256 * 1024 * 1024;
		const scratch = mkdtempSync(join(tempRoot, "trex-tree-"));
		try {
			chmodSync(scratch, 0o700);
		} catch {
			/* mkdtemp is 0700 on POSIX */
		}
		try {
			const commitObj = fetchObjectToFile(cwd, "commit", sha, scratch);
			if (commitObj === null) return null;
			let treeOid: string | null = null;
			try {
				// F-5: extract ONLY the first-line (`tree <oid>`) bytes.
				// Author/message bytes (non-UTF-8, or a message over any
				// text limit) are never decoded or read: a legitimate
				// commit whose every tree path is ASCII must not fail
				// listing because its header/message is not text.
				const lineBuf: number[] = [];
				const one = Buffer.alloc(1);
				let sawLf = false;
				while (lineBuf.length <= 128) {
					const n = readSync(commitObj.fd, one, 0, 1, lineBuf.length);
					if (n <= 0) break;
					if (one[0] === 0x0a) {
						sawLf = true;
						break;
					}
					lineBuf.push(one[0] as number);
				}
				const firstLine = Buffer.from(lineBuf).toString("ascii");
				const m = sawLf ? /^tree ([0-9a-f]{40,64})$/.exec(firstLine) : null;
				treeOid = m ? (m[1] as string) : null;
			} finally {
				closeSync(commitObj.fd);
			}
			if (treeOid === null) return null;
			const treeMatch = [null, treeOid];
			if (treeMatch === null) return null;
			const oidBytes = sha.length === 64 ? 32 : 20;
			const entries: TreeEntry[] = [];
			const seenPaths = new Set<string>();
			// F1: cycle detection is per-ancestor (a valid tree may
			// repeat the same subtree OID under sibling directories);
			// the entry/depth/expansion caps bound repeated expansion.
			let expansions = 0;
			let parsedEntries = 0;
			// Aggregate bound across every expanded tree object in this
			// listing, not only per-object: many 256MiB siblings must not
			// sum to an unbounded verification.
			let totalTreeBytes = 0;
			const stack: { oid: string; prefix: string; ancestors: string[]; depth: number }[] = [
				{ oid: treeMatch[1] as string, prefix: "", ancestors: [], depth: 0 },
			];
			while (stack.length > 0) {
				const {
					oid: treeOid,
					prefix,
					ancestors,
					depth,
				} = stack.pop() as {
					oid: string;
					prefix: string;
					ancestors: string[];
					depth: number;
				};
				if (ancestors.includes(treeOid)) return null;
				expansions += 1;
				if (expansions > MAX_TREE_ENTRIES) return null;
				const treeObj = fetchObjectToFile(cwd, "tree", treeOid, scratch);
				if (treeObj === null) return null;
				totalTreeBytes += treeObj.size;
				if (treeObj.size > MAX_TREE_BYTES || totalTreeBytes > MAX_TREE_BYTES) {
					closeSync(treeObj.fd);
					return null;
				}
				const fd = treeObj.fd;
				try {
					// F-7: collect chunks and concat once (linear), then
					// parse with a cursor; per-chunk concat was O(n^2).
					const chunks: Buffer[] = [];
					const chunk = Buffer.alloc(65536);
					let offset = 0;
					let n = 0;
					while ((n = readSync(fd, chunk, 0, chunk.length, offset)) > 0) {
						offset += n;
						if (offset > MAX_TREE_BYTES) return null;
						chunks.push(Buffer.from(chunk.subarray(0, n)));
					}
					const data = Buffer.concat(chunks, offset);
					let cursor = 0;
					while (cursor < data.length) {
						const sp = data.indexOf(0x20, cursor);
						if (sp < 0) return null;
						const nul = data.indexOf(0, sp + 1);
						if (nul < 0 || nul + 1 + oidBytes > data.length) return null;
						if (nul - (sp + 1) > 4096) return null;
						parsedEntries += 1;
						if (parsedEntries > MAX_TREE_ENTRIES) return null;
						const modeRaw = data.subarray(cursor, sp).toString("ascii");
						const nameBytes = data.subarray(sp + 1, nul);
						const name = nameBytes.toString("utf8");
						// F-2: refuse names that are not valid UTF-8 instead of materialising them under replacement characters; the string-path pipeline cannot represent arbitrary filename bytes byte-exactly.
						if (!Buffer.from(name, "utf8").equals(nameBytes)) return null;
						const oid = data.subarray(nul + 1, nul + 1 + oidBytes).toString("hex");
						cursor = nul + 1 + oidBytes;
						if (name.length === 0 || name.includes("/") || name === "." || name === "..")
							return null;
						const full = prefix === "" ? name : `${prefix}/${name}`;
						if (depth + 1 > MAX_TREE_DEPTH) return null;
						if (modeRaw === "40000" || modeRaw === "040000") {
							// F-2: bound depth at push time (carried, O(1)),
							// not only after popping a queued subtree.
							if (depth + 1 > MAX_TREE_DEPTH) return null;
							if (stack.length >= MAX_TREE_ENTRIES) return null;
							stack.push({
								oid,
								prefix: full,
								ancestors: [...ancestors, treeOid],
								depth: depth + 1,
							});
						} else {
							if (seenPaths.has(full)) return null;
							seenPaths.add(full);
							// F-8: bound before push so length never exceeds the cap.
							if (entries.length >= MAX_TREE_ENTRIES) return null;
							entries.push({
								// F-5: normalise legacy 100664 like verifyPristine
								// normalises ls-files, or such trees never match.
								mode: modeRaw.padStart(6, "0") === "100664" ? "100644" : modeRaw.padStart(6, "0"),
								type: modeRaw === "160000" ? "commit" : "blob",
								oid,
								path: full,
							});
							if (entries.length > MAX_TREE_ENTRIES) return null;
						}
					}
					if (cursor !== data.length) return null;
				} finally {
					closeSync(fd);
				}
			}
			return entries;
		} catch {
			return null;
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
	/**
	 * Reads blobs via a single `cat-file --batch` over the sanitised
	 * environment. `cat-file` never runs hooks, filters, or textconv
	 * drivers, so it needs no driver enumeration; the shared config
	 * cannot make it execute anything.
	 */
	/** A fetched object pinned by its open fd: rename-over of its scratch path cannot change the bytes read through `fd`. Caller closes. */
	interface VerifiedObject {
		fd: number;
		size: number;
	}
	/** Rehashes an open object fd against its pinned oid `<type> <size>\0…` (streaming, positional reads). */
	function verifyObjectFd(fd: number, type: string, oid: string, size: number): boolean {
		try {
			const hash = createHash(oid.length === 64 ? "sha256" : "sha1");
			hash.update(`${type} ${size}\0`);
			const buf = Buffer.alloc(65536);
			let offset = 0;
			let n = 0;
			while ((n = readSync(fd, buf, 0, buf.length, offset)) > 0) {
				hash.update(buf.subarray(0, n));
				offset += n;
			}
			return offset === size && hash.digest("hex") === oid;
		} catch {
			return false;
		}
	}
	function readLimitedTextFd(obj: VerifiedObject, maxBytes = 4096): string | null {
		try {
			if (obj.size > maxBytes) return null;
			const buf = Buffer.alloc(obj.size);
			let offset = 0;
			while (offset < obj.size) {
				const n = readSync(obj.fd, buf, offset, obj.size - offset, offset);
				if (n <= 0) return null;
				offset += n;
			}
			// F-2: strict UTF-8 (fatal) so a symlink target (or attrs) with non-UTF-8 bytes fails closed instead of being materialised/compared under replacement characters.
			try {
				return new TextDecoder("utf-8", { fatal: true }).decode(buf);
			} catch {
				return null;
			}
		} catch {
			return null;
		}
	}
	/**
	 * Streams one object to a uniquely-named scratch file (`wx`, so a
	 * same-uid survivor cannot pre-plant a symlink at a predictable
	 * fixed name for the trusted `open` to follow) and rehashes the
	 * bytes against the pinned oid, so a poisoned loose object in the
	 * shared store never verifies as pristine. Used for blobs,
	 * commits, and trees alike (F1), so no object type is trusted
	 * merely because git parsed it.
	 */
	function fetchObjectToFile(
		cwd: string,
		type: string,
		oid: string,
		scratchDir: string,
		maxBytes = 256 * 1024 * 1024,
	): VerifiedObject | null {
		// F-6: bound-before-stream. `cat-file --batch-check` reports the
		// declared size before any content is copied to scratch, so a
		// multi-GB blob/tree is refused without streaming it to disk.
		const gitPath = resolveTrustedGit();
		if (gitPath === null) return null;
		try {
			const check = spawnSync(
				gitPath,
				[
					"--no-replace-objects",
					"-C",
					cwd,
					"cat-file",
					"--batch-check=%(objectname) %(objecttype) %(objectsize)",
				],
				{
					env: sanitisedEnv(emptyTreeForCwd(cwd)),
					timeout: hostGitTimeoutMs,
					input: `${oid}\n`,
					encoding: "utf8",
					maxBuffer: 1024 * 1024,
				},
			);
			if (check.error || check.status !== 0) return null;
			const fields = String(check.stdout ?? "")
				.trim()
				.split(/\s+/);
			const declared = Number(fields[2]);
			if (
				fields[0] !== oid ||
				fields[1] !== type ||
				!Number.isInteger(declared) ||
				declared < 0 ||
				declared > maxBytes
			)
				return null;
		} catch {
			return null;
		}
		const dest = join(scratchDir, `obj-${randomUUID()}`);
		const raw = join(scratchDir, `raw-${randomUUID()}`);
		// F6: ONE still-open fd end to end. rawFd stays open across
		// cat-file, header parse, and the raw->dest copy (positional
		// reads, no reopen by path), and dest is opened O_RDWR|EXCL so
		// it is verified through that same fd and returned pinned —
		// no close/reopen window where a same-uid survivor's
		// rename-over could substitute bytes before hashing.
		const rawFd = openSync(
			raw,
			fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL,
			0o600,
		);
		// F-3: unlink immediately — cat-file and all later reads use
		// the open fd, so no raw-* copy accumulates in the shared
		// scratch dir until scratch removal.
		try {
			rmSync(raw, { force: true });
		} catch {
			/* unlink unavailable: fd reads still correct */
		}
		let outFd: number | undefined;
		try {
			// --batch emits raw contents (pretty-printing via
			// `cat-file <type>` would reformat trees/commits so their
			// bytes could not be rehashed against the OID at all).
			const res = spawnSync(gitPath, ["--no-replace-objects", "-C", cwd, "cat-file", "--batch"], {
				env: sanitisedEnv(emptyTreeForCwd(cwd)),
				timeout: hostGitTimeoutMs,
				input: `${oid}\n`,
				stdio: ["pipe", rawFd, "pipe"],
			});
			if (res.error || res.status !== 0) return null;
			// Batch framing: "<oid> <type> <size>\n<content>\n".
			const head = Buffer.alloc(512);
			const headLen = readSync(rawFd, head, 0, head.length, 0);
			const nl = head.subarray(0, headLen).indexOf(0x0a);
			if (nl < 0) return null;
			const fields = head.subarray(0, nl).toString("utf8").split(" ");
			if (fields.length !== 3 || fields[0] !== oid || fields[1] !== type) return null;
			const size = Number(fields[2]);
			if (
				!Number.isInteger(size) ||
				size < 0 ||
				size > maxBytes ||
				fstatSync(rawFd).size < nl + 1 + size ||
				fstatSync(rawFd).size > nl + 1 + size + 1
			)
				return null;
			outFd = openSync(dest, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
			// F-3: unlink immediately — verification and every caller
			// read through the returned fd, so no obj-* copy accumulates
			// in the shared scratch dir; closing the fd frees the bytes.
			try {
				rmSync(dest, { force: true });
			} catch {
				/* unlink unavailable: fd reads still correct */
			}
			const buf = Buffer.alloc(65536);
			let remaining = size;
			let offset = nl + 1;
			while (remaining > 0) {
				const n = readSync(rawFd, buf, 0, Math.min(buf.length, remaining), offset);
				if (n <= 0) return null;
				writeSync(outFd, buf.subarray(0, n));
				offset += n;
				remaining -= n;
			}
			if (!verifyObjectFd(outFd, type, oid, size)) return null;
			const fd = outFd;
			outFd = undefined;
			return { fd, size };
		} catch {
			return null;
		} finally {
			closeSync(rawFd);
			if (outFd !== undefined) closeSync(outFd);
		}
	}
	function fetchBlobToFile(cwd: string, oid: string, scratchDir: string): VerifiedObject | null {
		return fetchObjectToFile(cwd, "blob", oid, scratchDir);
	}
	/**
	 * True when a pinned symlink at `relPath` with `target` resolves
	 * lexically inside the workdir (F2). Absolute targets and
	 * relative targets that climb above the workdir root are refused:
	 * the link string alone proves nothing about the external bytes a
	 * survivor can swap under an escaping target at any time.
	 */
	function symlinkTargetContained(relPath: string, target: string): boolean {
		if (
			target.length === 0 ||
			target.includes("\0") ||
			target.startsWith("/") ||
			target.startsWith("\\") ||
			/^[A-Za-z]:/.test(target)
		)
			return false;
		const stack = relPath.split("/").slice(0, -1);
		for (const seg of target.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") {
				if (stack.length === 0) return false;
				stack.pop();
			} else stack.push(seg);
		}
		return true;
	}
	/**
	 * Stronger containment: lexically contained AND, following any
	 * intermediate symlinks that exist on disk under `dir`, still
	 * resolves inside `dir`. A lexically-contained target such as
	 * `a/b/../../x` escapes when `a/b -> ..` (real resolution climbs
	 * from the root), so lexical checks alone are insufficient.
	 * Dangling/not-yet-materialised components fall back to the
	 * lexical stack (bounded expansion, loops fail closed).
	 */
	function symlinkTargetResolvesContained(dir: string, relPath: string, target: string): boolean {
		if (!symlinkTargetContained(relPath, target)) return false;
		const current = relPath.split("/").slice(0, -1);
		const queue = target.split("/");
		let hops = 0;
		while (queue.length > 0) {
			const seg = queue.shift() as string;
			if (seg === "" || seg === ".") continue;
			if (seg === "..") {
				if (current.length === 0) return false;
				current.pop();
				continue;
			}
			current.push(seg);
			try {
				const st = lstatSync(join(dir, ...current));
				if (st.isSymbolicLink()) {
					hops += 1;
					if (hops > 40) return false;
					const linkTarget = readlinkSync(join(dir, ...current));
					if (
						linkTarget.startsWith("/") ||
						linkTarget.startsWith("\\") ||
						/^[A-Za-z]:/.test(linkTarget)
					)
						return false;
					current.pop();
					queue.unshift(...linkTarget.split("/"));
				}
			} catch {
				// Component absent (dangling or not yet materialised).
			}
		}
		return true;
	}
	/**
	 * Ancestor plants Node/Bun resolution consults when walking up
	 * from a workdir: `node_modules`, `bunfig.toml`, PLUS
	 * `package.json` (nearest package scope / workspaces / type) and
	 * `tsconfig.json` (path aliases). Checked for every ancestor up
	 * to the filesystem root, not only up to tempRoot: resolution
	 * does not stop at tempRoot either. A handle only exists after
	 * pristine passes, so any plant found at removal was planted
	 * during that handle and is cleaned by removeWorktree.
	 */
	const ANCESTOR_PLANTS = [
		"node_modules",
		"bunfig.toml",
		".bunfig.toml",
		"package.json",
		"tsconfig.json",
	];
	function realpathOrResolve(p: string): string {
		try {
			return realpathSync(p);
		} catch {
			return resolve(p);
		}
	}
	/**
	 * F-1: detection walks every ancestor to the filesystem root,
	 * exactly as Node/Bun resolution from a worktree under tempRoot
	 * climbs past tempRoot (`dirname(tempRoot)`, `/tmp`, `/`, ...).
	 * A plant at any of those levels is therefore refused by
	 * verifyPristine instead of being consulted by the next trusted
	 * spawn. Pre-existing plants found here are recorded per handle
	 * (`plantsAtAcquire`) and are never deleted by cleanup; only
	 * plants that appeared during a handle are removed (see
	 * `cleanPlantedAncestors`).
	 */
	// F-3: canonical plant identity (realpath of the plant itself when
	// present, else realpath of its parent + name), so snapshot/exclude
	// comparisons never break on symlink-vs-realpath spelling.
	function canonPlantPath(p: string): string {
		// Preserve the final component (the plant name) while resolving
		// the parent: a symlinked `node_modules` keeps its identity as
		// that plant, and plantStamp follows the link to hash its
		// target contents instead of resolving the name away (F-1).
		return join(realpathOrResolve(dirname(p)), basename(p));
	}
	function listPlantedAncestorPaths(startDir: string): string[] {
		const found: string[] = [];
		let anc = realpathOrResolve(startDir);
		for (;;) {
			for (const name of ANCESTOR_PLANTS) {
				try {
					lstatSync(join(anc, name));
					found.push(canonPlantPath(join(anc, name)));
				} catch {
					/* absent */
				}
			}
			const parent = dirname(anc);
			if (parent === anc) break;
			anc = parent;
		}
		for (const home of liveTrustedHomes) {
			const homeReal = realpathOrResolve(home);
			for (const base of [homeReal, join(homeReal, ".config")]) {
				for (const name of ANCESTOR_PLANTS) {
					try {
						lstatSync(join(base, name));
						found.push(canonPlantPath(join(base, name)));
					} catch {
						/* absent */
					}
				}
			}
		}
		return found;
	}
	// F-3/F-2: a file plant above the host-owned tempRoot (or above the
	// source root) is exempt only when it is tracked-and-intact content
	// of the git repo rooted at its own directory (e.g. the repo's own
	// package.json when tempRoot is nested under it). Untracked plants
	// are never tolerated, pre-existing or not. node_modules is never
	// exempt above the bound. Cached by lstat stamp.
	const trackedExemptCache = new Map<string, { stamp: string; exempt: boolean }>();
	function isTrackedAncestorPlant(plantPath: string): boolean {
		const canon = canonPlantPath(plantPath);
		if (basename(canon) === "node_modules") return false;
		let stamp: string;
		try {
			const s = lstatSync(canon, { bigint: true });
			stamp = `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
		} catch {
			return false;
		}
		const cached = trackedExemptCache.get(canon);
		if (cached && cached.stamp === stamp) return cached.exempt;
		let exempt = false;
		try {
			let root: string | null = dirname(canon);
			let rootSteps = 0;
			for (;;) {
				if (++rootSteps > 64) {
					root = null;
					break;
				}
				try {
					lstatSync(join(root as string, ".git"));
					break;
				} catch {
					const parent = dirname(root as string);
					if (parent === root) {
						root = null;
						break;
					}
					root = parent;
				}
			}
			if (root !== null) {
				const rel = relative(root, canon).split("\\").join("/");
				const shaHost = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], root);
				const sha = typeof shaHost.stdout === "string" ? shaHost.stdout.trim() : "";
				// F-8: only the pinned source repo itself exempts a plant;
				// a planter git-init+commit rooted at the plant dir never does.
				const knownRoots = new Set([...pinnedHeads.keys()].map((p) => realpathOrResolve(p)));
				const shaPinned =
					expectedHeadSha !== undefined
						? sha === expectedHeadSha
						: [...pinnedHeads.values()].includes(sha);
				if (
					!shaHost.error &&
					shaHost.status === 0 &&
					/^[0-9a-f]{40,64}$/.test(sha) &&
					knownRoots.has(realpathOrResolve(root)) &&
					shaPinned
				) {
					const staged = listTree(root, sha);
					const entry = staged?.find((e) => e.path === rel);
					if (staged !== null && entry && entry.mode !== "160000") {
						if (entry.mode === "120000") {
							const scratch = mkdtempSync(join(tempRoot, "trex-exempt-"));
							try {
								const blob = fetchBlobToFile(root, entry.oid, scratch);
								if (blob !== null) {
									try {
										const target = readLimitedTextFd(blob);
										// F-7: readlink through the parent-resolved
										// path preserves the final symlink itself
										// (realpath(canon) would resolve it away).
										const linkPath = join(dirname(canon), basename(canon));
										exempt =
											target !== null &&
											lstatSync(linkPath).isSymbolicLink() &&
											readlinkSync(linkPath) === target;
									} finally {
										closeSync(blob.fd);
									}
								}
							} finally {
								rmSync(scratch, { recursive: true, force: true });
							}
						} else {
							// F-8/F-9: CRLF/LF-normalised digest equality is
							// checked FIRST and directly — convertedDigest
							// identical to the blob OID made
							// sourceLeafIntact a raw-digest-only gate whose
							// exec-category/containment requirements could
							// refuse legitimate converted files. Content
							// equal modulo line endings to the pinned blob
							// is tracked-and-intact regardless.
							try {
								const raw = readBoundedBuffer(canon, 10 * 1024 * 1024);
								if (raw !== null) {
									const txt = raw.toString("utf8");
									const lf = txt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
									const crlf = lf.replace(/\n/g, "\r\n");
									exempt = [raw, Buffer.from(lf), Buffer.from(crlf)].some(
										(bytes) => gitBlobId(bytes, entry.oid) === entry.oid,
									);
								}
							} catch {
								/* stays false */
							}
							if (!exempt) exempt = sourceLeafIntact(root, entry, entry.oid);
						}
					}
				}
			}
		} catch {
			exempt = false;
		}
		// F-3: re-stamp after the host-git/listTree verification; a
		// swap during it changes ctime, so never cache (or trust) an
		// exemption computed against different bytes than stamped.
		try {
			const s2 = lstatSync(canon, { bigint: true });
			if (`${s2.dev}:${s2.ino}:${s2.mode}:${s2.size}:${s2.mtimeNs}:${s2.ctimeNs}` !== stamp)
				return false;
		} catch {
			return false;
		}
		trackedExemptCache.set(canon, { stamp, exempt });
		return exempt;
	}
	// F-2: untracked plants at the source root (where the trusted
	// driver is launched from) or at its ancestors are violations even
	// though tracked source files are intact. Tracked-and-intact
	// plants (sourceLeafIntact-verified elsewhere) and tracked
	// ancestor-repo plants are exempt.
	function sourcePlantsViolated(sourceRoot: string, trackedPaths: ReadonlySet<string>): boolean {
		const rootReal = realpathOrResolve(sourceRoot);
		for (const name of ANCESTOR_PLANTS) {
			const p = join(rootReal, name);
			try {
				lstatSync(p);
			} catch {
				continue;
			}
			if (trackedPaths.has(name)) continue;
			if (name === "node_modules") {
				const under = [...trackedPaths].filter((t) => t.startsWith("node_modules/"));
				if (under.length === 0) return true;
				const found: string[] = [];
				const walkNm = (abs: string, relBase: string): boolean => {
					let names: string[];
					try {
						names = readdirSync(abs);
					} catch {
						return false;
					}
					for (const n of names) {
						if (found.length > under.length + 64) return false;
						const rel2 = relBase === "" ? n : `${relBase}/${n}`;
						const full = join(abs, n);
						let st: ReturnType<typeof lstatSync>;
						try {
							st = lstatSync(full);
						} catch {
							return false;
						}
						if (st.isDirectory() && !st.isSymbolicLink()) {
							if (!walkNm(full, rel2)) return false;
						} else if (st.isFile() || st.isSymbolicLink()) found.push(rel2);
						// F-6: sockets/FIFOs/devices under a tracked
						// node_modules are never tracked leaves.
						else return false;
					}
					return true;
				};
				if (!walkNm(p, "") || [...found].sort().join("\0") !== [...under].sort().join("\0"))
					return true;
				continue;
			}
			return true;
		}
		let anc = dirname(rootReal);
		for (;;) {
			for (const name of ANCESTOR_PLANTS) {
				const p = join(anc, name);
				try {
					lstatSync(p);
				} catch {
					// at the root keep checking the remaining plant names
					continue;
				}
				if (name !== "node_modules" && isTrackedInPinnedSource(canonPlantPath(p))) continue;
				if (name !== "node_modules" && isTrackedAncestorPlant(p)) continue;
				return true;
			}
			const parent = dirname(anc);
			if (parent === anc) break;
			anc = parent;
		}
		return false;
	}
	// F-1: recursive include.path/includeIf collection. Parses git
	// config syntax faithfully enough for fingerprinting (comments
	// outside quotes, quoted values with escapes, ~/ expansion, and
	// relative paths resolved against the including file's directory,
	// per git-config semantics), following nested includes from any
	// included file. includeIf conditions are over-approximated (all
	// collected). Returns null when depth/count bounds are exceeded.
	function collectConfigIncludes(
		seeds: string[],
		homeOverride?: string,
		tolerant = false,
	): string[] | null {
		// F-5: bounded reads — a planted oversized included config must
		// fail closed, never OOM/hang the host fingerprinting it.
		const MAX_INCLUDE_FILE_BYTES = 1024 * 1024;
		const MAX_INCLUDE_TOTAL_BYTES = 10 * 1024 * 1024;
		let includeTotalBytes = 0;
		const found: string[] = [];
		const seen = new Set<string>();
		const queue: string[] = [...seeds];
		let depthGuard = 0;
		while (queue.length > 0) {
			if (found.length > 128 || depthGuard > 256) {
				if (!tolerant) return null;
				break;
			}
			depthGuard += 1;
			const file = queue.shift() as string;
			const key = resolve(file);
			if (seen.has(key)) continue;
			seen.add(key);
			let text: string;
			try {
				if (!statSync(file).isFile()) {
					if (!tolerant) return null;
					continue;
				}
				const fd = openSync(file, "r");
				try {
					const sz = fstatSync(fd).size;
					includeTotalBytes += sz;
					if (sz > MAX_INCLUDE_FILE_BYTES || includeTotalBytes > MAX_INCLUDE_TOTAL_BYTES) {
						if (!tolerant) return null;
						continue;
					}
					const buf = Buffer.alloc(sz);
					let off = 0;
					while (off < sz) {
						const n = readSync(fd, buf, off, sz - off, off);
						if (n <= 0) break;
						off += n;
					}
					if (off !== sz) {
						if (!tolerant) return null;
						continue;
					}
					text = buf.toString("utf8");
				} finally {
					closeSync(fd);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
				if (tolerant) continue;
				return null;
			}
			let inInclude = false;
			const logicalLines: string[] = [];
			{
				let cur = "";
				let continuing = false;
				for (const rawPart of text.split("\n")) {
					cur = continuing ? cur + rawPart : rawPart;
					const noTrail = cur.replace(/[ \t\r]+$/, "");
					let trailingBs = 0;
					while (trailingBs < noTrail.length && noTrail[noTrail.length - 1 - trailingBs] === "\\")
						trailingBs += 1;
					if (trailingBs % 2 === 1) {
						cur = noTrail.slice(0, -1);
						continuing = true;
						continue;
					}
					logicalLines.push(cur);
					cur = "";
					continuing = false;
				}
				if (continuing) logicalLines.push(cur);
			}
			for (const rawLine of logicalLines) {
				let stripped = "";
				let inQuotes = false;
				for (let i = 0; i < rawLine.length; i += 1) {
					const ch = rawLine[i] as string;
					if (ch === "\\" && inQuotes && i + 1 < rawLine.length) {
						stripped += ch + rawLine[++i];
						continue;
					}
					if (ch === '"') inQuotes = !inQuotes;
					else if (!inQuotes && (ch === ";" || ch === "#")) break;
					stripped += ch;
				}
				const section = /^\s*\[\s*([^\]\s"]+)/.exec(stripped);
				if (section) {
					const name = (section[1] as string).toLowerCase();
					inInclude = name === "include" || name === "includeif";
					continue;
				}
				if (!inInclude) continue;
				const kv = /^\s*([A-Za-z0-9.-]+)\s*=\s*(.*)$/.exec(stripped);
				if (!kv || (kv[1] as string).toLowerCase() !== "path") continue;
				let value = "";
				let q = false;
				const rawVal = kv[2] as string;
				for (let i = 0; i < rawVal.length; i += 1) {
					const ch = rawVal[i] as string;
					if (ch === "\\" && q && i + 1 < rawVal.length) {
						const nxt = rawVal[++i] as string;
						value += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt === "b" ? "\b" : nxt;
						continue;
					}
					if (ch === '"') {
						q = !q;
						continue;
					}
					value += ch;
				}
				value = q ? value : value.trim();
				if (value.length === 0) continue;
				let target: string;
				// F-1: expand ~ against the HOME git itself uses for host
				// git (options env, else process.env), not homedir() or a
				// per-run trusted HOME git never reads for this listing.
				// ~user targets cannot be resolved portably here; fail
				// closed (null) instead of silently skipping a file git
				// would read and a survivor could transiently edit.
				// F-5: expand ~ against the HOME git actually uses (host
				// git: tempRoot; pinned spawn: per-run trusted home via
				// homeOverride), never env.HOME/process.env.HOME/homedir().
				const gitHome = homeOverride ?? tempRoot;
				if (value === "~") target = gitHome || resolve(file, "..");
				else if (value.startsWith("~/"))
					target = join(gitHome || resolve(file, ".."), value.slice(2));
				else if (/^~[^/]/.test(value)) {
					if (!tolerant) return null;
					const user = value.slice(1).split("/")[0] as string;
					const rest = value.slice(1 + user.length);
					let home = "";
					// F-61: fd-bounded read, never unbounded readFileSync.
					try {
						for (const ln of (
							readBoundedBuffer("/etc/passwd", 1024 * 1024)?.toString("utf8") ?? ""
						).split("\n")) {
							const f = ln.split(":");
							if (f[0] === user) {
								home = f[5] ?? "";
								break;
							}
						}
					} catch {
						/* unresolved */
					}
					if (home.length === 0) continue;
					target = rest.startsWith("/") ? join(home, rest.slice(1)) : home;
				} else target = resolve(dirname(key), value);
				found.push(target);
				queue.push(target);
			}
		}
		return found;
	}
	// F-1: content pins for plants present at acquire, keyed by canon path.
	const plantPins = new Map<string, string>();
	// F-1/F-6: full stamp follows symlinks (contents behind a symlinked
	// node_modules are stamped, cycle-guarded) and walks directory
	// entries by lstat metadata only — ctime/mtime/size/ino catch
	// in-place and swap-and-restore edits without reading/hashing
	// every file. Top-level file plants keep a content hash. The fast
	// stamp (poll loop only) covers the plant root and its immediate
	// entries only, so a large pre-existing tree cannot block the
	// event loop each poll; the post-run full check still catches
	// nested edits the fast poll missed.
	function plantStamp(p: string): string {
		return plantStampInner(p, false, new Set<string>(), 0);
	}
	function plantStampFast(p: string): string {
		return plantStampInner(p, true, new Set<string>(), 0);
	}
	function plantStampInner(
		p: string,
		fast: boolean,
		stack: ReadonlySet<string>,
		depth: number,
	): string {
		try {
			const st = lstatSync(p, { bigint: true });
			const base = `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
			if (st.isSymbolicLink()) {
				const target = readlinkSync(p);
				let real: string;
				try {
					real = realpathSync(p);
				} catch {
					return `${base}:${target}:err`;
				}
				if (stack.has(real) || depth > 8) return `${base}:${target}:cycle`;
				return `${base}:${target}:${plantStampInner(real, fast, stack, depth + 1)}`;
			}
			if (st.isFile()) {
				if (fast || st.size > 10n * 1024n * 1024n) return base;
				const pb = readBoundedBuffer(p, 10 * 1024 * 1024);
				return pb === null
					? `${base}:err`
					: `${base}:${createHash("sha256").update(pb).digest("hex")}`;
			}
			if (st.isDirectory()) {
				let real = p;
				try {
					real = realpathSync(p);
				} catch {
					/* keep p */
				}
				if (depth > 0 && stack.has(real)) return `${base}:cycle`;
				const next = new Set<string>([...stack, real]);
				if (fast) {
					// F-6: fast stamp = root + immediate entries only (incl. subdir stamps, so create+delete inside a subdir moves it); full walk is post-run only
					try {
						const parts = readdirSync(p)
							.sort()
							.map((n) => {
								try {
									const s2 = lstatSync(join(p, n), { bigint: true });
									return `${n}:${s2.dev}:${s2.ino}:${s2.mode}:${s2.size}:${s2.mtimeNs}:${s2.ctimeNs}${s2.isSymbolicLink() ? `:${readlinkSync(join(p, n))}` : ""}`;
								} catch {
									return `${n}:err`;
								}
							});
						return `${base}:${parts.join("\0")}`;
					} catch {
						return `${base}:err`;
					}
				}
				const parts: string[] = [];
				const walkP = (abs: string, rel: string, d: number): void => {
					if (d > 64) {
						parts.push(`${rel}:trunc`);
						return;
					}
					let names: string[];
					try {
						names = readdirSync(abs).sort();
					} catch {
						parts.push(`${rel}:err`);
						return;
					}
					for (const n of names) {
						const full = join(abs, n);
						const r = rel === "" ? n : `${rel}/${n}`;
						try {
							const s2 = lstatSync(full);
							if (s2.isDirectory() && !s2.isSymbolicLink()) {
								const b = lstatSync(full, { bigint: true });
								parts.push(`${r}/:${b.dev}:${b.ino}:${b.mode}:${b.size}:${b.mtimeNs}:${b.ctimeNs}`);
								walkP(full, r, d + 1);
							} else if (s2.isFile()) {
								const b = lstatSync(full, { bigint: true });
								if (parts.length <= 100000)
									parts.push(
										`${r}:${b.dev}:${b.ino}:${b.mode}:${b.size}:${b.mtimeNs}:${b.ctimeNs}`,
									);
							} else parts.push(`${r}:${plantStampInner(full, fast, next, d + 1)}`);
						} catch {
							parts.push(`${r}:err`);
						}
					}
				};
				walkP(p, "", depth);
				return `${base}:${parts.join("\0")}`;
			}
			return base;
		} catch {
			return "absent";
		}
	}
	const plantFastPins = new Map<string, string>();
	// F-2: baseline plants are those present at this host's FIRST
	// acquire (before any payload ran). Only baseline plants may be
	// pinned/tolerated above tempRoot; a plant a survivor recreates
	// between handles is never pinned as trusted.
	// F-6: baseline is pinned at host CREATION (before any payload/acquire
	// on this host), not at first acquire — a survivor plant created above
	// tempRoot during an earlier handle on a previous host and git-init+
	// committed is therefore never baseline/pinned trusted on this host.
	// F-10: NO creation-time baseline snapshot. A survivor plant created
	// before this host existed (and git-init+committed) must not be
	// laundered into trusted baseline by being present at creation.
	// Only tracked-and-intact plants in a pinned repo may be pinned
	// (see pinPlantPaths); everything else refuses.
	let baselinePlants: Set<string> | null = new Set<string>();
	// Listing a tree writes scratch files under tempRoot, whose stamps the run
	// watches, and this check runs while one is watched. A commit id fixes its
	// tree, so one listing answers for the host's lifetime.
	const pinnedTrees = new Map<string, Map<string, TreeEntry>>();
	function pinnedTreeEntry(source: string, sha: string, path: string): TreeEntry | undefined {
		let tree = pinnedTrees.get(sha);
		if (tree === undefined) {
			const entries = listTree(source, sha);
			if (entries === null) return undefined;
			tree = new Map(entries.map((entry) => [entry.path, entry]));
			pinnedTrees.set(sha, tree);
		}
		return tree.get(path);
	}
	function isTrackedInPinnedSource(canon: string): boolean {
		for (const [src, sha] of pinnedHeads.entries()) {
			const rootReal = realpathOrResolve(src);
			if (!canon.startsWith(`${rootReal}/`)) continue;
			const rel = relative(rootReal, canon).split("\\").join("/");
			try {
				const entry = pinnedTreeEntry(src, sha, rel);
				if (entry === undefined || entry.mode === "160000") continue;
				try {
					if (sourceLeafIntact(src, entry, entry.oid)) return true;
				} catch {
					/* digest fallback below */
				}
				try {
					const raw = readBoundedBuffer(canon, 10 * 1024 * 1024);
					if (raw !== null) {
						const txt = raw.toString("utf8");
						const lf = txt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
						const crlf = lf.replace(/\n/g, "\r\n");
						if (
							[raw, Buffer.from(lf), Buffer.from(crlf)].some(
								(b) => gitBlobId(b, entry.oid) === entry.oid,
							)
						)
							return true;
					}
				} catch {
					/* not intact */
				}
			} catch {
				continue;
			}
		}
		return false;
	}
	function pinPlantPaths(paths: Iterable<string>): void {
		// F-1: pin once, never re-pin — overwriting at a later acquire
		// would trust whatever a detached survivor recreated there
		// between handles. The first pin stands for the host lifetime.
		for (const p of paths) {
			const c = canonPlantPath(p);
			// F-1/F-10: only baseline plants may be pinned — and a plant
			// is only baseline-trusted when tracked-and-intact in a
			// pinned repo. Creation-time presence alone never pins.
			if (!isTrackedInPinnedSource(c)) continue;
			if (!plantPins.has(c)) plantPins.set(c, plantStamp(c));
			if (!plantFastPins.has(c)) plantFastPins.set(c, plantStampFast(c));
		}
	}
	// F-2: a plant at/inside host-chosen tempRoot always refuses; a plant
	// ABOVE tempRoot that already existed at acquire (e.g. the repo's own
	// package.json when tempRoot is nested under it) is tolerated, while
	// one appearing during the handle still refuses.
	function plantedAncestor(
		startDir: string,
		knownPlants?: ReadonlySet<string>,
		fast = false,
	): boolean {
		// F-3: prune denied entries whose plant is gone (no forever-brick).
		for (const c of [...deniedPlants]) {
			try {
				lstatSync(c);
			} catch {
				deniedPlants.delete(c);
			}
		}
		const known =
			knownPlants === undefined
				? undefined
				: new Set([...knownPlants].map((p) => canonPlantPath(p)));
		return listPlantedAncestorPaths(startDir).some((path) => {
			const canon = canonPlantPath(path);
			if (deniedPlants.has(canon)) return true;
			const dirOf = dirname(path);
			if (dirOf === tempRootReal || dirOf.startsWith(`${tempRootReal}/`)) return true;
			// Existed-at-acquire above tempRoot is tolerated; a plant appearing
			// during the handle refuses regardless of tracked status (a planter
			// can init+commit a repo to self-satisfy isTrackedAncestorPlant).
			// F-6: no tracked exemption above tempRoot — git-init+commit
			// self-satisfies it; like sourcePlantsViolated above the
			// source root, any such plant refuses. node_modules dirs
			// must match their pinned content stamp.
			if (known !== undefined && known.has(canon)) {
				// F-2: a plant above tempRoot that existed at acquire is
				// tolerated iff its baseline pin is unchanged and it is
				// tracked-and-intact repo content (e.g. the repo's own
				// package.json when tempRoot is nested under it); such
				// baseline plants are never deleted by cleanup. Only
				// baseline plants (pinned at first acquire, before any
				// payload ran) can reach this pass — pinPlantPaths
				// never pins non-baseline plants, so a missing pin, a
				// changed pin, or an untracked plant (node_modules
				// included) still refuses.
				const pin = fast ? plantFastPins.get(canon) : plantPins.get(canon);
				if (pin === undefined) return true;
				if (pin !== (fast ? plantStampFast(path) : plantStamp(path))) return true;
				// F-4: a pin alone never trusts an above-tempRoot plant:
				// an untracked (or node_modules) plant pins just as
				// readily at a later host's first acquire, yet Bun/Node
				// resolution would still consult it. Only tracked-and-
				// intact repo content (e.g. the repo's own package.json
				// when tempRoot is nested under it) is tolerated.
				// F-3: tolerate only pin-unchanged AND tracked-and-intact
				// content (e.g. the repo's own package.json when tempRoot is
				// nested under it). A survivor git-init+committing a new
				// plant has no baseline pin; tampering changes the pin.
				return !isTrackedInPinnedSource(canon);
			}
			if (known !== undefined) return true;
			// F-4: no tracked exemption without an acquire baseline.
			// A same-uid planter can git-init an ancestor and commit
			// the plant to self-satisfy isTrackedAncestorPlant, so the
			// exemption is removed; only plants known at acquire pass.
			return true;
		});
	}
	/**
	 * F4: cleanup mirrors plantedAncestor's full walk — every
	 * ancestor to the filesystem root, plus HOME and any live
	 * per-run trusted homes. A plant above tempRoot or in HOME
	 * therefore cannot permanently fail pristine for later handles.
	 * Safe because a handle only existed after pristine passed with
	 * no plant present, so any plant found now was made during it.
	 * `stopDir` is retained for call-site compatibility and ignored.
	 */
	function cleanPlantedAncestors(
		startDir: string,
		stopDir?: string,
		exclude?: ReadonlySet<string>,
	): void {
		// F-4: plants present before the acquire are never deleted;
		// only plants that appeared during the handle are removed.
		// F-6: only baseline plants are excluded from cleanup. A
		// non-baseline plant pinned into plantsAtAcquire by a later
		// acquire is not excluded forever: it is denied below (or
		// deleted inside host-owned dirs) and recoverable once gone,
		// since plantedAncestor prunes denied entries for absent plants.
		// F-2: exclude is plantsAtAcquire — every plant present before
		// THIS handle is never deleted, baseline or not. Filtering to
		// baselinePlants only deleted a plant created between handles
		// by an unrelated process (pre-dating this handle) on removal.
		const skip = new Set<string>([...(exclude ?? new Set<string>())].map((p) => canonPlantPath(p)));
		// F-1: deletion mirrors detection's full walk to the
		// filesystem root, so a plant at `dirname(tempRoot)` (or
		// higher) made during this handle is deleted on removal and
		// cannot govern the next trusted spawn. The `exclude` set
		// (plants present at acquire) is the only thing never
		// deleted: those pre-date the handle and may belong to
		// unrelated processes. `stopDir` is retained for call-site
		// compatibility and ignored.
		void stopDir;
		// F-2: deletion mirrors detection to the filesystem root with
		// no tempRoot gate: a plant not in the at-acquire baseline
		// exclude set appeared during this handle and is deleted
		// wherever found (at/above tempRoot included), so a survivor
		// recreating it cannot brick later acquires. Only a failed
		// deletion is recorded denied (fail closed until it is gone).
		let anc = realpathOrResolve(startDir);
		// F-2: walk continues past tempRoot to the filesystem root.
		for (;;) {
			/* walk to filesystem root: delete non-excluded plants wherever found */
			for (const name of ANCESTOR_PLANTS) {
				const candidate = join(anc, name);
				const candCanon = canonPlantPath(candidate);
				// F-2: delete non-baseline plants wherever found (no
				// tempRoot gate), root-wide as documented above.
				if (!skip.has(candCanon)) {
					try {
						lstatSync(candidate);
						// R2 F-5: a plant not in the at-acquire exclude set
						// appeared during this handle — delete it wherever
						// found (incl. at/above tempRoot) so a survivor
						// recreating it cannot brick later acquires forever.
						// Only a failed deletion is recorded denied.
						const hostOwned = anc === tempRootReal || anc.startsWith(`${tempRootReal}/`);
						if (!hostOwned) {
							// F-3: above tempRoot the plant is never deleted;
							// deny it (and keep it denied) so later pristine
							// checks refuse until it is gone.
							deniedPlants.add(candCanon);
						} else {
							rmSync(candidate, { recursive: true, force: true });
							if (existsSync(candidate)) deniedPlants.add(candCanon);
							else deniedPlants.delete(candCanon);
						}
					} catch {
						try {
							lstatSync(candidate);
							deniedPlants.add(canonPlantPath(candidate));
						} catch {
							/* absent */
						}
					}
				}
			}
			// R2 F-5: walk past tempRoot to the filesystem root, mirroring
			// detection, so during-handle plants above tempRoot are cleaned.
			const parent = dirname(anc);
			if (parent === anc) break;
			anc = parent;
		}
		// Live trusted homes are mkdtemp dirs under tempRoot owned by
		// this host; clean them under the same exclude rule (F-4:
		// compare canonical spellings so a symlinked home spelling
		// cannot escape the plantsAtAcquire exclusion).
		for (const home of liveTrustedHomes) {
			const homeReal = realpathOrResolve(home);
			for (const base of [homeReal, join(homeReal, ".config")])
				for (const name of ANCESTOR_PLANTS)
					if (!skip.has(canonPlantPath(join(base, name))))
						rmSync(join(base, name), { recursive: true, force: true });
		}
	}
	/**
	 * Streams a blob file through the ident/eol conversions for its
	 * attributes to `sink`, chunk by chunk (F5): neither the whole
	 * blob nor a latin1 string copy of it is ever held in memory, so
	 * a single huge tracked blob cannot OOM the driver. A trailing
	 * `\r` and an unterminated `$Id…` span are held back across chunk
	 * boundaries so conversions cannot split a CRLF or an ident.
	 */
	function streamConvertedBlob(
		blobObj: VerifiedObject,
		entry: TreeEntry,
		record: AttrMap,
		sink: (chunk: Buffer) => void,
	): void {
		const fd = blobObj.fd;
		try {
			const head = Buffer.alloc(8000);
			const headLen = readSync(fd, head, 0, head.length, 0);
			const isBinary = head.subarray(0, headLen).includes(0);
			const target = conversionTarget(record, isBinary);
			const applyIdent = identApplies(record, isBinary);
			const buf = Buffer.alloc(65536);
			if (target === null && !applyIdent) {
				let offset = 0;
				let n = 0;
				while ((n = readSync(fd, buf, 0, buf.length, offset)) > 0) {
					sink(buf.subarray(0, n));
					offset += n;
				}
				return;
			}
			const transform = (text: string): string => {
				let out = text;
				if (applyIdent) out = out.replace(/\$Id(?::[^$\n]*?)?\$/g, () => `$Id: ${entry.oid} $`);
				if (target === "crlf") out = out.replace(/\r\n/g, "\n").replace(/(?<!\r)\n/g, "\r\n");
				else if (target === "lf") out = out.replace(/\r\n/g, "\n");
				return out;
			};
			let pending = "";
			let offset = 0;
			let n = 0;
			while ((n = readSync(fd, buf, 0, buf.length, offset)) > 0) {
				offset += n;
				pending += buf.subarray(0, n).toString("latin1");
				let safe = pending.length;
				if (pending.endsWith("\r")) safe -= 1;
				if (applyIdent) {
					// F-6: hold back only from a potential unterminated
					// "$Id" on the last line (or a trailing "$"/"$I"
					// split), capped — a lone early '$' on a long line
					// must not retain/re-slice the whole blob.
					const lineStart = pending.lastIndexOf("\n") + 1;
					let holdFrom = -1;
					const idIdx = pending.lastIndexOf("$Id");
					if (idIdx >= lineStart && !pending.slice(idIdx + 3).includes("$")) holdFrom = idIdx;
					if (holdFrom < 0 && pending.endsWith("$") && pending.length - 1 >= lineStart)
						holdFrom = pending.length - 1;
					if (holdFrom < 0 && pending.endsWith("$I") && pending.length - 2 >= lineStart)
						holdFrom = pending.length - 2;
					if (holdFrom >= lineStart)
						safe = Math.min(safe, Math.max(holdFrom, pending.length - 65536));
				}
				// Never emit a non-final prefix ending in CR: the
				// following LF (next chunk, or after an ident cut)
				// would be transformed separately and double the CR.
				// The held CR is flushed whole with the remainder at
				// EOF, preserving a lone trailing CR exactly as
				// git's own checkout does.
				while (safe > 0 && pending[safe - 1] === "\r") safe -= 1;
				if (safe > 0) {
					sink(Buffer.from(transform(pending.slice(0, safe)), "latin1"));
					pending = pending.slice(safe);
				}
			}
			if (pending.length > 0) sink(Buffer.from(transform(pending), "latin1"));
		} finally {
			// Caller owns blobObj.fd (pinned verified object).
		}
	}
	/**
	 * Hex SHA-1/SHA-256 of a worktree file, streamed; algorithm
	 * follows the pinned oid length. Contained open: parents are
	 * re-lstat'd non-symlink directories immediately before, the
	 * leaf is opened O_NOFOLLOW (a swapped-in symlink leaf fails),
	 * and the opened path's realpath must stay under the worktree
	 * realpath (a parent swapped for an outbound symlink between
	 * walk and open fails closed instead of hashing external bytes).
	 */
	/** The id git gives a blob with these bytes; `oid` only picks the object format. */
	function gitBlobId(bytes: Uint8Array, oid: string): string {
		return createHash(oid.length === 64 ? "sha256" : "sha1")
			.update(`blob ${bytes.byteLength}\0`)
			.update(bytes)
			.digest("hex");
	}
	/** Digest of a contained regular file: of its bytes alone, or as the blob id git would give them. */
	function hashFile(
		dir: string,
		relPath: string,
		oid: string,
		as: "content" | "blob" = "content",
	): string | null {
		try {
			assertSafeParents(dir, relPath);
			const full = join(dir, relPath);
			const st = lstatSync(full);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			// F-1: pre-read stamp captured in bigint form before open;
			// the post-read check compares against this, never a fresh
			// re-lstat taken after a possible swap.
			const preBig = lstatSync(full, { bigint: true });
			const preStamp = `${preBig.dev}:${preBig.ino}:${preBig.mode}:${preBig.size}:${preBig.mtimeNs}:${preBig.ctimeNs}`;
			const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
			const fd = openSync(full, flags);
			try {
				const fst = fstatSync(fd, { bigint: true });
				if (!fst.isFile()) return null;
				if (
					`${fst.dev}:${fst.ino}` !== `${st.dev}:${st.ino}` &&
					`${fst.dev}:${fst.ino}` !== `${BigInt(st.dev)}:${BigInt(st.ino)}`
				)
					return null;
				const rootReal = realpathSync(dir);
				const fileReal = realpathSync(full);
				if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}/`)) return null;
				const hash = createHash(oid.length === 64 ? "sha256" : "sha1");
				if (as === "blob") hash.update(`blob ${fst.size}\0`);
				const buf = Buffer.alloc(65536);
				let n = 0;
				while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
				// F-2: stable-stamp recheck — a parent/leaf swap during the
				// read changes the path stamp (or breaks containment) and
				// must fail closed, not hash whatever the fd resolved to.
				assertSafeParents(dir, relPath);
				const post = lstatSync(full, { bigint: true });
				const postStamp = `${post.dev}:${post.ino}:${post.mode}:${post.size}:${post.mtimeNs}:${post.ctimeNs}`;
				if (preStamp !== postStamp) return null;
				const fileReal2 = realpathSync(full);
				if (fileReal2 !== rootReal && !fileReal2.startsWith(`${rootReal}/`)) return null;
				return hash.digest("hex");
			} finally {
				closeSync(fd);
			}
		} catch {
			return null;
		}
	}
	type AttrMap = Record<string, string>;
	function escapeRegExpLiteral(char: string): string {
		return ".+()|^${}*?[]".includes(char) ? `\\${char}` : char;
	}
	/** Translates one gitattributes glob to a RegExp; null when unsupported. */
	function globToRegExp(pattern: string): RegExp | null {
		let out = "^";
		let i = 0;
		while (i < pattern.length) {
			const char = pattern[i] as string;
			if (char === "*") {
				const double = pattern[i + 1] === "*";
				const prevOk = i === 0 || pattern[i - 1] === "/";
				const after = pattern[i + 2];
				const nextOk = double && (after === undefined || after === "/");
				if (double && prevOk && nextOk) {
					if (after === "/") {
						out += "(?:.*/)?";
						i += 3;
					} else {
						out += ".*";
						i += 2;
					}
				} else if (double) {
					out += "[^/]*";
					i += 2;
				} else {
					out += "[^/]*";
					i += 1;
				}
			} else if (char === "?") {
				out += "[^/]";
				i += 1;
			} else if (char === "[") {
				let j = i + 1;
				let negate = false;
				if (pattern[j] === "!" || pattern[j] === "^") {
					negate = true;
					j += 1;
				}
				let cls = "";
				if (pattern[j] === "]") {
					cls += "\\]";
					j += 1;
				}
				let closed = false;
				while (j < pattern.length) {
					const inner = pattern[j] as string;
					if (inner === "]") {
						closed = true;
						break;
					}
					if (inner === "\\") {
						if (j + 1 >= pattern.length) return null;
						cls += escapeRegExpLiteral(pattern[j + 1] as string);
						j += 2;
					} else {
						cls += inner === "[" ? "\\[" : inner;
						j += 1;
					}
				}
				if (!closed) return null;
				// Validate the class body inside the guard: '(' etc. are
				// literals inside [...] but unbalanced outside it, so a
				// bare-body RegExp would throw instead of failing closed.
				try {
					new RegExp(`[${cls}]`);
				} catch {
					return null;
				}
				if (cls.includes("-") && /(^|[^\\])\]-/.test(cls)) return null;
				// Reject reversed ranges like z-a (compile would fail); detect char '-' between chars where start>end
				{
					const unesc = cls.replace(/\\(.)/g, "$1");
					for (let k = 1; k < unesc.length - 1; k++)
						if (unesc[k] === "-" && unesc.charCodeAt(k - 1) > unesc.charCodeAt(k + 1)) return null;
				}
				let safeCls = cls.replace(/(^|[^\\])\//g, "$1");
				if (!negate && safeCls.replace(/\\(.)/g, "$1").includes("/"))
					safeCls = safeCls.split("/").join("");
				// '[]]' (cls === "\\]") is a literal-']' class: emit
				// [\\]] so it matches ']'. Only a class stripped to
				// empty (e.g. [/]) is a never-match, since glob
				// classes never match '/'.
				out += negate ? `[^/${cls}]` : safeCls.length === 0 ? `[^\\s\\S]` : `[${safeCls}]`;
				i = j + 1;
			} else if (char === "\\") {
				if (i + 1 >= pattern.length) return null;
				out += escapeRegExpLiteral(pattern[i + 1] as string);
				i += 2;
			} else {
				out += escapeRegExpLiteral(char);
				i += 1;
			}
		}
		try {
			return new RegExp(`${out}$`);
		} catch {
			return null;
		}
	}
	function parseAttrTokens(
		tokens: string[],
		macros: Map<string, [string, string][]>,
	): [string, string][] | null {
		const assignments: [string, string][] = [];
		for (const token of tokens) {
			if (token.startsWith("-")) {
				const name = token.slice(1);
				if (name.length === 0 || name.includes("=")) return null;
				const macro = macros.get(name);
				if (macro) {
					for (const [macroName] of macro) assignments.push([macroName, "unset"]);
				} else assignments.push([name, "unset"]);
			} else if (token.includes("=")) {
				const eq = token.indexOf("=");
				const name = token.slice(0, eq);
				const value = token.slice(eq + 1);
				if (name.length === 0) return null;
				assignments.push([name, value.length === 0 ? "unspecified" : value]);
			} else {
				const macro = macros.get(token);
				if (macro) assignments.push(...macro);
				else assignments.push([token, "set"]);
			}
		}
		return assignments;
	}
	interface AttrRule {
		dir: string;
		regex: RegExp;
		anchored: boolean;
		dirOnly: boolean;
		assignments: [string, string][];
	}
	/**
	 * Attributes for every tree path, derived solely from the pinned
	 * tree's own `.gitattributes` blobs. `$GIT_DIR/info/attributes`
	 * and `core.attributesFile` are never consulted, so a plant there
	 * cannot bind a driver, an eol rule, or a working-tree encoding
	 * onto host materialisation. Returns null on unsupported syntax.
	 */
	function treeAttrs(cwd: string, entries: TreeEntry[]): Map<string, AttrMap> | null {
		const attrFiles = entries.filter(
			(entry) =>
				entry.type === "blob" &&
				(entry.path === ".gitattributes" || entry.path.endsWith("/.gitattributes")),
		);
		const result = new Map<string, AttrMap>();
		for (const entry of entries) result.set(entry.path, {});
		if (attrFiles.length === 0) return result;
		const files: { dir: string; lines: string[] }[] = [];
		const attrScratch = mkdtempSync(join(tempRoot, "trex-attrs-"));
		try {
			for (const entry of attrFiles) {
				const blobObj = fetchBlobToFile(cwd, entry.oid, attrScratch);
				if (blobObj === null) return null;
				let text: string | null;
				try {
					text = readLimitedTextFd(blobObj, 10 * 1024 * 1024);
				} finally {
					closeSync(blobObj.fd);
				}
				if (text === null) return null;
				const slash = entry.path.lastIndexOf("/");
				files.push({
					dir: slash < 0 ? "" : entry.path.slice(0, slash),
					lines: text.split("\n"),
				});
			}
		} finally {
			rmSync(attrScratch, { recursive: true, force: true });
		}
		const macros = new Map<string, [string, string][]>([
			[
				"binary",
				[
					["text", "unset"],
					["diff", "unset"],
					["merge", "unset"],
				],
			],
		]);
		const readTokens = (line: string): string[] =>
			line
				.trim()
				.replace(/\r$/, "")
				.split(/\s+/)
				.filter((token) => token.length > 0);
		const ordered = [...files].sort((a, b) => {
			const depth = (d: string) => (d === "" ? 0 : d.split("/").length);
			return depth(a.dir) - depth(b.dir) || a.dir.localeCompare(b.dir);
		});
		const rules: AttrRule[] = [];
		for (const file of ordered) {
			for (const rawLine of file.lines) {
				const line = rawLine.trim().replace(/\r$/, "");
				if (line.length === 0 || line.startsWith("#")) continue;
				if (line.startsWith("[attr]")) {
					const tokens = readTokens(line.slice("[attr]".length));
					if (tokens.length === 0) return null;
					const assignments = parseAttrTokens(tokens.slice(1), macros);
					if (assignments === null) return null;
					macros.set(tokens[0] as string, assignments);
					continue;
				}
				if (line.includes("\\ ")) return null;
				const tokens = readTokens(line);
				if (tokens.length === 0) return null;
				const assignments = parseAttrTokens(tokens.slice(1), macros);
				if (assignments === null) return null;
				let pattern = tokens[0] as string;
				const dirOnly = pattern.endsWith("/");
				if (dirOnly) pattern = pattern.slice(0, -1);
				const anchored = pattern.includes("/");
				if (pattern.startsWith("/")) pattern = pattern.slice(1);
				if (pattern.length === 0) return null;
				const regex = globToRegExp(pattern);
				if (regex === null) return null;
				rules.push({ dir: file.dir, regex, anchored, dirOnly, assignments });
			}
		}
		for (const entry of entries) {
			const record = result.get(entry.path) as AttrMap;
			const isDir = entry.type === "commit";
			for (const rule of rules) {
				let rel: string;
				if (rule.dir === "") rel = entry.path;
				else if (entry.path.startsWith(`${rule.dir}/`)) rel = entry.path.slice(rule.dir.length + 1);
				else continue;
				if (rule.dirOnly && !isDir) {
					// F6: ls-tree -r lists no tree entries, so a dir-only
					// rule (e.g. `sub/ filter=evil`) can only bind a leaf
					// through an ancestor directory; without this it was
					// skipped for every blob and the loud refusal missed.
					// Ancestor candidates are re-anchored to rule.dir via
					// `rel` (anchored: full rel prefix; unanchored: its
					// basename), so a subdir rule never binds leaves
					// outside its subtree. Propagate only refusal-relevant
					// assignments: conversion attrs (text/eol/ident) on a
					// directory do not inherit to descendant files in git,
					// so binding them would convert wrong leaves' bytes.
					const parts = rel.split("/");
					const hit = parts.slice(0, -1).some((_, i) => {
						const anc = parts.slice(0, i + 1).join("/");
						return rule.regex.test(rule.anchored ? anc : anc.slice(anc.lastIndexOf("/") + 1));
					});
					if (!hit) continue;
					for (const [name, state] of rule.assignments) {
						if (name === "filter" || name === "working-tree-encoding") record[name] = state;
					}
					continue;
				}
				const candidate = rule.anchored ? rel : rel.slice(rel.lastIndexOf("/") + 1);
				if (rule.regex.test(candidate)) {
					for (const [name, state] of rule.assignments) record[name] = state;
				}
			}
		}
		return result;
	}
	/**
	 * Loud-refusal reason when pinned-tree attributes require driver
	 * or encoding machinery the host deliberately does not run, or
	 * null when the tree can be materialised faithfully from blobs.
	 */
	function unsupportedAttrReason(record: AttrMap): string | null {
		const state = (name: string) => record[name] ?? "unspecified";
		const filter = state("filter");
		if (filter !== "unspecified" && filter !== "unset") return "filter-driver";
		// A custom `diff` attribute never executes here (plumbing only,
		// no diff/textconv operation) and checkout bytes do not depend
		// on the diff driver, so it is not a refusal reason.
		const text = state("text");
		if (text !== "unspecified" && text !== "unset" && text !== "set" && text !== "auto") {
			return "text";
		}
		const encoding = state("working-tree-encoding");
		if (encoding !== "unspecified" && encoding !== "unset" && encoding !== "set") {
			return "working-tree-encoding";
		}
		const eol = state("eol");
		if (
			eol !== "unspecified" &&
			eol !== "unset" &&
			eol !== "set" &&
			eol !== "lf" &&
			eol !== "crlf" &&
			eol !== "native"
		) {
			return "eol";
		}
		return null;
	}
	/** EOL target under host-pinned core.eol=lf, consulting text/eol attrs. */
	function conversionTarget(record: AttrMap, isBinary: boolean): "lf" | "crlf" | null {
		const text = record.text ?? "unspecified";
		const eol = record.eol ?? "unspecified";
		// text=unset disables conversion regardless of eol. Bare eol
		// (`eol=set`) enables LF conversion like text=set (pinned F3
		// test), respecting the text=auto binary detector.
		if (text === "unset") return null;
		if (eol === "crlf") return text === "auto" && isBinary ? null : "crlf";
		if (eol === "lf" || eol === "native" || eol === "set")
			return text === "auto" && isBinary ? null : "lf";
		if (text === "set") return "lf";
		if (text === "auto") return isBinary ? null : "lf";
		return null;
	}
	function identApplies(record: AttrMap, isBinary: boolean): boolean {
		const ident = record.ident ?? "unspecified";
		if (ident === "unspecified" || ident === "unset") return false;
		const eol = record.eol ?? "unspecified";
		return !(
			isBinary &&
			record.text !== "set" &&
			eol !== "lf" &&
			eol !== "crlf" &&
			eol !== "native" &&
			eol !== "set"
		);
	}
	function isSafeTreePath(path: string): boolean {
		if (
			path.length === 0 ||
			path.includes("\0") ||
			path.startsWith("/") ||
			path.endsWith("/") ||
			/^[A-Za-z]:/.test(path) ||
			path.includes("\\")
		)
			return false;
		for (const segment of path.split("/")) {
			if (segment.length === 0 || segment === "." || segment === "..") return false;
			if (/^\.git($|~|\.)/i.test(segment)) return false;
		}
		return true;
	}
	function assertSafeParents(workdir: string, relPath: string): void {
		const parts = relPath.split("/").slice(0, -1);
		let current = workdir;
		for (const part of parts) {
			current = join(current, part);
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(current);
			} catch {
				throw new Error(`missing parent directory for ${relPath}`);
			}
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				throw new Error(`unsafe parent directory for ${relPath}`);
			}
		}
	}
	/**
	 * Writes a fresh linked-worktree registration for `dir` in the
	 * source common dir and materialises the pinned tree into it:
	 * regular files with ident/eol conversions from the pinned
	 * tree's attributes, symlinks as symlinks, gitlinks as empty
	 * directories. Throws on any driver/encoding requirement,
	 * unsafe path, or plumbing failure (caller discards).
	 */
	function materialiseWorktree(sourceRoot: string, sha: string, dir: string, token: string): void {
		const commonHost = hostGit(
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			sourceRoot,
		);
		// F-7: canonicalise (realpath) so commondir/gitdir writes and
		// later canon checks agree even when the rev-parse path is
		// symlinked. Admin HEAD below is the raw SHA — git's detached
		// HEAD form — which rev-parse/worktree-remove accept.
		const commonDirRaw = typeof commonHost.stdout === "string" ? commonHost.stdout.trim() : "";
		let commonDir = commonDirRaw;
		try {
			if (commonDirRaw.length > 0) commonDir = realpathSync(commonDirRaw);
		} catch {
			/* keep raw; checks fail closed */
		}
		if (commonHost.error || commonHost.status !== 0 || commonDir.length === 0) {
			throw new Error(
				commonHost.error?.message ??
					String(commonHost.stderr ?? "").trim() ??
					"cannot resolve source common dir",
			);
		}
		const entries = listTree(sourceRoot, sha);
		if (entries === null) throw new Error(`failed to list pinned tree ${sha}`);
		const attrs = treeAttrs(sourceRoot, entries);
		if (attrs === null) {
			throw new Error("pinned tree has unsupported .gitattributes syntax; refusing to materialise");
		}
		const leafPaths = new Set<string>();
		for (const e of entries) {
			if (leafPaths.has(e.path)) throw new Error(`duplicate path in pinned tree: ${e.path}`);
			leafPaths.add(e.path);
		}
		for (const entry of entries) {
			// F8: no ancestor-collision pre-check. Leaf entries are
			// derived from rehash-verified tree objects (listTree), so
			// a leaf cannot also be an ancestor of another leaf in a
			// valid tree, and gitlinks are leaves with no children;
			// the write loop's assertSafeParents catches any collision
			// in a crafted listing instead.
			if (!isSafeTreePath(entry.path)) throw new Error(`unsafe path in pinned tree: ${entry.path}`);
			const reason = unsupportedAttrReason(attrs.get(entry.path) as AttrMap);
			if (reason !== null) {
				// F-4: only filter drivers map to FilterAttrError/filter;
				// text/eol/working-tree-encoding refusals stay transport.
				if (reason === "filter-driver")
					throw new FilterAttrError(
						`pinned tree requires ${reason} attribute handling for ${entry.path}; refusing to materialise wrong bytes`,
					);
				throw new Error(
					`pinned tree requires ${reason} attribute handling for ${entry.path}; refusing to materialise wrong bytes`,
				);
			}
		}
		const scratchDir = mkdtempSync(join(tempRoot, "trex-blobs-"));
		const adminDir = join(commonDir, "worktrees", token);
		const worktreesParent = join(commonDir, "worktrees");
		// F-5: verify the commonDir->worktrees->adminDir chain is
		// symlink-free and canonical before/after creation and before
		// every admin write, so a pre-planted or raced symlink swap
		// of `worktrees/` cannot redirect writes outside the admin dir.
		const assertCommonChain = (): void => {
			for (const p of [commonDir, worktreesParent]) {
				const st = lstatSync(p);
				if (!st.isDirectory() || st.isSymbolicLink())
					throw new Error(`unsafe worktree admin path component: ${p}`);
			}
			if (realpathSync(worktreesParent) !== join(realpathSync(commonDir), "worktrees"))
				throw new Error(`unsafe worktree admin path component: ${worktreesParent}`);
		};
		const assertAdminChain = (): void => {
			assertCommonChain();
			const st = lstatSync(adminDir);
			if (!st.isDirectory() || st.isSymbolicLink())
				throw new Error(`unsafe worktree admin path component: ${adminDir}`);
			if (realpathSync(adminDir) !== join(realpathSync(commonDir), "worktrees", token))
				throw new Error(`unsafe worktree admin path component: ${adminDir}`);
		};
		// F-6: create admin leaf non-recursively (EEXIST if pre-planted)
		// and write admin/.git files O_EXCL|O_NOFOLLOW below.
		const writeNewFile = (path: string, content: string): void => {
			if (path.startsWith(`${adminDir}/`)) assertAdminChain();
			else {
				// F-8: workdir `.git` — parent (fresh mkdtemp) must be a real dir.
				const pst = lstatSync(dirname(path));
				if (!pst.isDirectory() || pst.isSymbolicLink())
					throw new Error(`unsafe parent directory for ${path}`);
			}
			const fd = openSync(
				path,
				fsConstants.O_WRONLY |
					fsConstants.O_CREAT |
					fsConstants.O_EXCL |
					(fsConstants.O_NOFOLLOW ?? 0),
				0o600,
			);
			try {
				writeSync(fd, content);
				fchmodSync(fd, 0o644);
			} finally {
				closeSync(fd);
			}
		};
		// F-4: everything from admin creation to the writes below is
		// cleaned up on throw (scratch dir + partial admin registration).
		let adminCreated = false;
		try {
			try {
				mkdirSync(worktreesParent, { mode: 0o755 });
			} catch (e) {
				const st = lstatSync(worktreesParent);
				if (st.isSymbolicLink() || !st.isDirectory()) throw e;
			}
			mkdirSync(adminDir, { mode: 0o755 });
			adminCreated = true;
			const adminStat = lstatSync(adminDir);
			if (adminStat.isSymbolicLink() || !adminStat.isDirectory())
				throw new Error(`unsafe worktree admin dir for ${token}`);
			chmodSync(adminDir, 0o755);
			assertAdminChain();
			// F-5: recursive mkdir may have created the worktrees parent with
			// a umask-masked mode; pin it explicitly so pristine's mode check
			// never refuses our own materialised layout under umask 002.
			try {
				chmodSync(dirname(adminDir), 0o755);
			} catch {
				// parent pre-existed outside our control; adminDir itself is pinned
			}
			try {
				writeNewFile(join(adminDir, "commondir"), `${commonDir}\n`);
				writeNewFile(join(adminDir, "gitdir"), `${join(resolve(dir), ".git")}\n`);
				writeNewFile(join(adminDir, "HEAD"), `${sha}\n`);
				mkdirSync(dir, { mode: 0o755 });
				chmodSync(dir, 0o755);
				chmodSync(dirname(dir), 0o700);
				writeNewFile(join(dir, ".git"), `gitdir: ${adminDir}\n`);
				for (const entry of entries) {
					const full = join(dir, entry.path);
					if (entry.path.includes("/")) {
						let cur = dir;
						for (const seg of entry.path.split("/").slice(0, -1)) {
							cur = join(cur, seg);
							try {
								const st = lstatSync(cur);
								if (!st.isDirectory() || st.isSymbolicLink())
									throw new Error(`unsafe parent directory for ${entry.path}`);
								// F-5: pin every parent (incl. gitlink parents) to 0755
								// regardless of umask, so pristine cannot refuse our
								// own materialised tree under umask 002.
								chmodSync(cur, 0o755);
							} catch (e) {
								if (e instanceof Error && e.message.startsWith("unsafe")) throw e;
								mkdirSync(cur, { mode: 0o755 });
								chmodSync(cur, 0o755);
							}
						}
					}
					assertSafeParents(dir, entry.path);
					if (entry.mode === "160000") {
						mkdirSync(full, { recursive: true, mode: 0o755 });
						// F-5: recursive creation may have made intermediates with
						// a umask-masked mode; pin the leaf and re-pin parents.
						chmodSync(full, 0o755);
						if (entry.path.includes("/")) {
							let cur = dir;
							for (const seg of entry.path.split("/").slice(0, -1)) {
								cur = join(cur, seg);
								chmodSync(cur, 0o755);
							}
						}
						continue;
					}
					const blobObj = fetchBlobToFile(sourceRoot, entry.oid, scratchDir);
					if (blobObj === null) throw new Error(`missing blob ${entry.oid} for ${entry.path}`);
					try {
						// F3: re-assert parents AFTER the fetch window and verify
						// parent realpath containment immediately before writing.
						assertSafeParents(dir, entry.path);
						const rootReal = realpathSync(dir);
						const parentReal = realpathSync(dirname(full));
						if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}/`))
							throw new Error(`unsafe parent directory for ${entry.path}`);
						if (entry.mode === "120000") {
							const target = readLimitedTextFd(blobObj);
							if (target === null || !symlinkTargetResolvesContained(dir, entry.path, target))
								throw new Error(`unsafe symlink target in pinned tree: ${entry.path}`);
							symlinkSync(target, full);
						} else {
							const outFd = openSync(
								full,
								fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
								0o600,
							);
							try {
								if (!fstatSync(outFd).isFile()) throw new Error(`unsafe leaf for ${entry.path}`);
								const fileReal = realpathSync(full);
								if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}/`))
									throw new Error(`unsafe parent directory for ${entry.path}`);
								streamConvertedBlob(blobObj, entry, attrs.get(entry.path) as AttrMap, (chunk) =>
									writeSync(outFd, chunk),
								);
								// F-8/F-2: re-assert containment after the stream,
								// still at 0600, before widening the mode.
								assertSafeParents(dir, entry.path);
								const fileReal2 = realpathSync(full);
								if (fileReal2 !== rootReal && !fileReal2.startsWith(`${rootReal}/`))
									throw new Error(`unsafe parent directory for ${entry.path}`);
								fchmodSync(outFd, entry.mode === "100755" ? 0o755 : 0o644);
							} finally {
								closeSync(outFd);
							}
						}
					} finally {
						closeSync(blobObj.fd);
					}
				}
				const indexPath = join(scratchDir, `index-info-${randomUUID()}`);
				const ifd = openSync(indexPath, "wx", 0o600);
				try {
					for (const entry of entries)
						writeSync(ifd, `${entry.mode} ${entry.oid}\t${entry.path}\0`);
				} finally {
					closeSync(ifd);
				}
				const indexed = hostGit(["update-index", "-z", "--index-info"], dir, {
					inputFile: indexPath,
				});
				if (indexed.error || indexed.status !== 0) {
					throw new Error(
						indexed.error?.message ??
							String(indexed.stderr ?? "").trim() ??
							"failed to build worktree index",
					);
				}
			} catch (err) {
				rmSync(adminDir, { recursive: true, force: true });
				throw err;
			} finally {
				rmSync(scratchDir, { recursive: true, force: true });
			}
		} catch (err) {
			// F-4: admin creation/assertion throws land here.
			if (adminCreated) rmSync(adminDir, { recursive: true, force: true });
			rmSync(scratchDir, { recursive: true, force: true });
			throw err;
		}
	}
	// F-2: exact permission bits (including no setuid/setgid/sticky)
	// plus driver ownership. Materialisation pins dirs to 0755, files
	// to 0644/0755 by entry mode, and symlinks to 0777, all as the
	// driver user; any deviation — group/world-writable, owner-only
	// tightening, an exec flip preserving any-execute (0755->0744), or
	// a foreign (e.g. root) owner — is tampering, not a passing mode.
	function hasExpectedOwnership(stat: { uid: number }): boolean {
		return typeof process.getuid !== "function" || stat.uid === process.getuid();
	}
	function exactMode(stat: { mode: number; uid: number }, expected: number): boolean {
		return (stat.mode & 0o7777) === expected && hasExpectedOwnership(stat);
	}
	function expectedLeafMode(entry: TreeEntry): number {
		return entry.mode === "100755" ? 0o755 : 0o644;
	}
	/**
	 * F-3: source-checkout integrity for one regular tracked file.
	 * The trusted driver is launched from the source working tree, so
	 * a detached survivor overwriting a pinned driver file there must
	 * fail the next acquire/run even though HEAD and the object store
	 * (the only things pinned/object-verified) are unmoved. Source
	 * bytes legitimately equal either the raw blob (`entry.oid`, e.g.
	 * a CRLF working tree committed before `text=auto`) or the
	 * converted form materialisation uses; anything else, a missing
	 * file, a type change, or an exec-category flip fails closed.
	 */
	function sourceLeafIntact(
		sourceRoot: string,
		entry: TreeEntry,
		convertedDigest: string,
	): boolean {
		try {
			const full = join(sourceRoot, entry.path);
			const st = lstatSync(full);
			if (st.isSymbolicLink() || !st.isFile()) return false;
			if (((st.mode & 0o111) !== 0) !== (entry.mode === "100755")) return false;
			return (
				hashFile(sourceRoot, entry.path, entry.oid, "blob") === entry.oid ||
				hashFile(sourceRoot, entry.path, entry.oid) === convertedDigest
			);
		} catch {
			return false;
		}
	}
	function sourceLinkIntact(sourceRoot: string, entry: TreeEntry, target: string): boolean {
		try {
			const full = join(sourceRoot, entry.path);
			return lstatSync(full).isSymbolicLink() && readlinkSync(full) === target;
		} catch {
			return false;
		}
	}
	/** Current source-leaf descriptor (F-2): file digest+exec category, link target, absence, or other type. */
	function sourceLeafDescriptor(sourceRoot: string, entry: TreeEntry): string {
		try {
			const full = join(sourceRoot, entry.path);
			const st = lstatSync(full);
			if (st.isSymbolicLink()) return `link:${readlinkSync(full)}`;
			if (st.isFile())
				return `file:${(st.mode & 0o111) !== 0 ? 1 : 0}:${hashFile(sourceRoot, entry.path, entry.oid, "blob") ?? "null"}`;
			return `other:${st.mode & 0o7777}`;
		} catch (error) {
			return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "absent" : "error";
		}
	}
	function pinnedSourceFor(sourceRoot: string): Map<string, string> | undefined {
		return pinnedSourceLeaves.get(realpathOrResolve(sourceRoot));
	}
	function sourceFileIntact(
		sourceRoot: string,
		entry: TreeEntry,
		convertedDigest: string,
	): boolean {
		// F-2: never pin on first use inside verifyPristine — that
		// self-baselines tampering landing before the leaf is first
		// checked. Pins are established once, at acquire (see acquire);
		// an unpinned leaf must match the strict blob/converted form.
		// Anchored mode: the anchored blob is the anchor, never a shared
		// pin an earlier unanchored host may have recorded for this leaf.
		if (expectedHeadSha !== undefined) return sourceLeafIntact(sourceRoot, entry, convertedDigest);
		const pinned = pinnedSourceFor(sourceRoot);
		if (pinned !== undefined)
			return pinned.get(entry.path) === sourceLeafDescriptor(sourceRoot, entry);
		return sourceLeafIntact(sourceRoot, entry, convertedDigest);
	}
	function sourceLinkMatchesPin(sourceRoot: string, entry: TreeEntry, target: string): boolean {
		if (expectedHeadSha !== undefined) return sourceLinkIntact(sourceRoot, entry, target);
		const pinned = pinnedSourceFor(sourceRoot);
		if (pinned !== undefined)
			return pinned.get(entry.path) === sourceLeafDescriptor(sourceRoot, entry);
		return sourceLinkIntact(sourceRoot, entry, target);
	}
	/**
	 * Pristine check for a fresh (or about-to-first-run) worktree,
	 * independent of planted config: HEAD equals `sha`; index
	 * entries/flags (`ls-files --stage`, `ls-files -v` - every entry
	 * must be plain cached `H`, never skip-worktree/assume-unchanged)
	 * match the pinned tree exactly; and every worktree path -
	 * tracked, untracked, and ignored alike (found by walking the
	 * directory, not `status`, whose reporting planted config can
	 * suppress) - matches the expected bytes/mode/link target for
	 * the pinned tree. No command here runs a clean/smudge filter
	 * or a hook, so planted drivers cannot execute or hide bytes.
	 *
	 * Tracked-content mode (`trackedOnly`, TREX gate 3, owner
	 * ruling 2027-01-01) relaxes exactly one clause: the walk
	 * tolerates untracked additions - it neither records nor
	 * descends into them - because a repro plan's own steps are
	 * expected to create filesystem state (an install creates
	 * node_modules/). Everything tracked is still verified
	 * exactly as above: per-entry blob/mode/symlink checks,
	 * .git/HEAD/config/common-inputs validation, and gitlink
	 * emptiness.
	 *
	 * Index ruling (owner ruling, 2027-01-02): tracked-content
	 * mode also does not judge the worktree index's staged
	 * state. Pilot run 6 isolated the last refusing surface to
	 * an index entry staged by the plan's own test step; the
	 * stage records and `ls-files -v` flags are still read in
	 * this mode (an unreadable or corrupt index fails closed,
	 * here as in strict mode), but their equality against the
	 * pinned tree is not enforced - index staging produced by
	 * the plan's own workload is not tampering. Strict mode is
	 * unchanged, and run() re-baselines the index against the
	 * pinned tree before EVERY spawn - refresh plus stage/flag
	 * equality in run()'s own pre-spawn capture, executed on
	 * every run, not only at acquire - so a staged index left
	 * behind by a judged run refuses the NEXT run unspawned
	 * rather than passing silently.
	 *
	 * Object-store ruling (owner ruling, 2027-01-02):
	 * tracked-content mode also does not judge the worktree
	 * admin HEAD's pointer value. Pilot run 7 isolated the
	 * remaining refusal to the shared object store's stamps
	 * (see run()) and to this function's HEAD equality: the
	 * plan's own workload left the runner worktree's HEAD at
	 * a commit whose tree is the pinned tree (the
	 * instrumented repro's VPFAIL #8) while every tracked
	 * file stayed byte-identical to the pin. HEAD is a
	 * pointer, not content: the pinned tree is enumerated
	 * by SHA and every workdir file is blob-hashed against
	 * it below, so the pointer's value adds no content
	 * verification in this mode. The HEAD file must still
	 * be readable and rev-parse must still resolve it - a
	 * broken or unreadable admin state fails closed in
	 * both modes - and strict mode keeps the equality, so
	 * acquire and a first run's entry gate are unchanged.
	 * Used
	 * only for the post-run tamper
	 * judgement and for the run-entry gate of a handle that has
	 * already completed a judged run; acquire and a first run's
	 * entry gate stay strict, so the fresh-materialisation
	 * guarantee is unchanged.
	 *
	 * Suite-rewrite ruling (owner ruling, 2027-01-02): in
	 * tracked-content mode the caller may pass content
	 * overrides - the expected workdir digest (regular files)
	 * or link target (symlinks) for paths a judged run has
	 * already attributed to the plan's own suite. Those paths
	 * are judged against the override instead of the pinned
	 * blob; every other clause of this check is unchanged, and
	 * strict mode ignores overrides entirely. An override is
	 * only ever minted by run()'s attribution (plan declaration
	 * plus confirmation re-execution), never supplied by a
	 * caller of this function directly.
	 */
	function verifyPristine(
		dir: string,
		sha: string,
		sourceRoot: string,
		knownPlants?: ReadonlySet<string>,
		trackedOnly = false,
		contentOverrides?: ReadonlyMap<string, string>,
	): boolean {
		let verifyScratch = "";
		// Suite-rewrite ruling (owner ruling, 2027-01-02): an
		// override is the expected state for one tracked path,
		// consulted in tracked-content mode only.
		const overrideFor = (path: string): string | undefined =>
			trackedOnly ? contentOverrides?.get(path) : undefined;
		try {
			// F3: never trust the worktree `.git` file or resolve
			// objects through it. Validate it points at the
			// host-created admin dir under the trusted source's
			// common dir (back-pointer, commondir, and HEAD all
			// agree), and fetch/list objects from `sourceRoot`.
			const canon = (p: string): string => {
				try {
					return realpathSync(p);
				} catch {
					return resolve(p);
				}
			};
			const sameMultiset = (a: string[], b: string[]): boolean =>
				a.length === b.length && [...a].sort().join("\0") === [...b].sort().join("\0");
			const expectedCommon = commonDirFor(sourceRoot);
			if (expectedCommon === null) return false;
			const dotPath = join(dir, ".git");
			const dotStat = lstatSync(dotPath);
			if (!dotStat.isFile() || dotStat.isSymbolicLink()) return false;
			const dotText = readBoundedText(dotPath).trim();
			if (dotText.includes("\n")) return false;
			const dotMatch = /^gitdir:\s*(.+)$/.exec(dotText);
			if (dotMatch === null) return false;
			const gitdir = resolve((dotMatch[1] as string).trim());
			if (canon(dirname(gitdir)) !== canon(join(expectedCommon, "worktrees"))) return false;
			if (canon(resolve(gitdir, readBoundedText(join(gitdir, "gitdir")).trim())) !== canon(dotPath))
				return false;
			if (
				canon(resolve(gitdir, readBoundedText(join(gitdir, "commondir")).trim())) !==
				canon(expectedCommon)
			)
				return false;
			// Object-store ruling (owner ruling, 2027-01-02):
			// tracked-content mode does not judge the HEAD
			// pointer's value (see the header comment) - the
			// read still fails closed on an unreadable HEAD,
			// and rev-parse must still resolve it.
			const headText = readBoundedText(join(gitdir, "HEAD")).trim();
			if (!trackedOnly && headText !== sha) return false;
			const headHost = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], dir);
			const headSha = typeof headHost.stdout === "string" ? headHost.stdout.trim() : "";
			if (headHost.error || headHost.status !== 0 || (!trackedOnly && headSha !== sha))
				return false;
			// F-1: safe-named dangerous config is neutralised by
			// hostGit/materialise, not refused (legitimate repos
			// carry it and tests plant it expecting success). Pin
			// its fingerprint here; later passes require it
			// unchanged, so a mid-verification plant still fails.
			const configBaseline = configSnapshot(dir, sourceRoot);
			if (configBaseline === null) return false;
			let commonInputsBaseline = "";
			{
				const ciSnap = commonInputsSnapshot(sourceRoot);
				if (ciSnap === null) return false;
				// F-4: anchored mode never self-pins on first sight — a
				// forged info/exclude/commit-graph present before the
				// first verify would otherwise become the baseline.
				if (expectedHeadSha !== undefined) {
					if (!anchoredCommonInputsInert(sourceRoot)) return false;
					const ciKeyA = resolve(sourceRoot);
					const ciPriorA = sharedPinnedCommonInputs.get(ciKeyA);
					if (ciPriorA === undefined) sharedPinnedCommonInputs.set(ciKeyA, ciSnap);
					else if (ciPriorA !== ciSnap) return false;
				} else {
					const ciKey = resolve(sourceRoot);
					const ciPrior = sharedPinnedCommonInputs.get(ciKey);
					if (ciPrior === undefined) sharedPinnedCommonInputs.set(ciKey, ciSnap);
					else if (ciPrior !== ciSnap) return false;
				}
				commonInputsBaseline = ciSnap;
			}
			// F-3: later passes must recheck binding presence and
			// common-inputs equality, not only at entry.
			const commonInputsIntact = (): boolean =>
				commonInputsSnapshot(sourceRoot) === commonInputsBaseline;
			// Ancestor check: Node/Bun resolution from cwd climbs
			// past tempRoot to the filesystem root and consults
			// node_modules/bunfig.toml/package.json/tsconfig.json
			// in every ancestor, so the check must too (a plant in
			// workdirParent or above tempRoot fails pristine).
			if (plantedAncestor(dirname(resolve(dir)), knownPlants)) return false;
			const entries = listTree(sourceRoot, sha);
			if (entries === null) return false;
			const attrs = treeAttrs(sourceRoot, entries);
			if (attrs === null) return false;
			for (const entry of entries) {
				if (!isSafeTreePath(entry.path)) return false;
				if (unsupportedAttrReason(attrs.get(entry.path) as AttrMap) !== null) return false;
				// F-3: a gitlink present in the source must be a real
				// directory there; absent (not checked out) is tolerated.
				if (entry.mode === "160000") {
					try {
						const gs = lstatSync(join(sourceRoot, entry.path));
						if (gs.isSymbolicLink() || !gs.isDirectory()) return false;
					} catch {
						/* absent gitlink dir */
					}
				}
			}
			const stageRecords = hostGitRecords(dir, ["ls-files", "--stage", "-z"]);
			if (stageRecords === null) return false;
			// Index ruling (owner ruling, 2027-01-02): in
			// tracked-content mode the index's staged state is
			// not judged - the listings here must merely be
			// readable (a corrupt index fails closed in both
			// modes). The stage-record and flag equality
			// derivations in this function run in strict mode
			// only; tracked content itself is verified by the
			// per-entry blob checks and the walk, which never
			// consult the index.
			if (!trackedOnly) {
				const index = new Map<string, { mode: string; oid: string }>();
				for (const raw of stageRecords) {
					if (raw.length === 0) continue;
					const tab = raw.indexOf("\t");
					if (tab < 0) return false;
					const parts = raw.slice(0, tab).split(" ");
					if (parts.length !== 3 || parts[2] !== "0") return false;
					const mode = parts[0] === "100664" ? "100644" : (parts[0] as string);
					index.set(raw.slice(tab + 1), { mode, oid: parts[1] as string });
				}
				if (index.size !== entries.length) return false;
				for (const entry of entries) {
					const indexed = index.get(entry.path);
					if (!indexed || indexed.mode !== entry.mode || indexed.oid !== entry.oid) return false;
				}
			}
			const flagRecords = hostGitRecords(dir, ["ls-files", "-v", "-z"]);
			if (flagRecords === null) return false;
			const flagPaths: string[] = [];
			if (!trackedOnly) {
				for (const raw of flagRecords) {
					if (raw.length === 0) continue;
					if (raw[0] !== "H" || (raw[1] !== " " && raw[1] !== "\t")) return false;
					flagPaths.push(raw.slice(2));
				}
			}
			// F-1: expected stage records re-derived from `entries`
			// at every later pass, never vs the initial capture.
			const expectedStageRecords = entries.map(stageRecord);
			const normaliseStageRecords = (records: string[]): string[] =>
				records
					.filter((r) => r.length > 0)
					.map((r) => (r.startsWith("100664 ") ? `100644 ${r.slice(7)}` : r));
			const entryPaths = new Set(entries.map((entry) => entry.path));
			if (!trackedOnly && !sameMultiset(flagPaths, [...entryPaths])) return false;
			// Every directory the pinned tree implies: each entry's
			// ancestors, plus each gitlink path itself. Computed
			// before the walk because tracked-content mode decides
			// per path whether the walk records/descends into it.
			const expectedDirs = new Set<string>();
			for (const entry of entries) {
				const parts = entry.path.split("/");
				for (let i = 1; i < parts.length; i += 1) expectedDirs.add(parts.slice(0, i).join("/"));
				if (entry.mode === "160000") expectedDirs.add(entry.path);
			}
			verifyScratch = mkdtempSync(join(tempRoot, "trex-verify-"));
			const gitlinks = new Set(
				entries.filter((entry) => entry.mode === "160000").map((entry) => entry.path),
			);
			const leaves = new Map<string, { symlink: boolean; mode: number; uid: number }>();
			const dirs = new Set<string>();
			const dirModes = new Map<string, number>();
			const maxDepth = entries.reduce((m, e) => Math.max(m, e.path.split("/").length), 0);
			// F7: the walk visits every leaf plus every ancestor
			// directory (plus the root .git), so the cap must count
			// total path segments, not just entries - a single deep
			// chain otherwise exceeds entries*2+64 and falsely fails.
			const maxVisited =
				entries.length + entries.reduce((sum, e) => sum + e.path.split("/").length, 0) + 64;
			let visited = 0;
			const walk = (abs: string, base: string): boolean => {
				let names: string[];
				try {
					names = readdirSync(abs);
				} catch {
					return false;
				}
				for (const name of names) {
					if (base === "" && name === ".git") continue;
					const rel = base === "" ? name : `${base}/${name}`;
					// Tracked-content mode: an untracked path (neither a
					// pinned entry nor a directory the pinned tree
					// implies) is an expected step effect - skip it
					// without counting, recording, or descending into
					// it, so its size can never fail the tracked
					// verification either.
					if (trackedOnly && !entryPaths.has(rel) && !expectedDirs.has(rel)) continue;
					visited += 1;
					if (visited > maxVisited) return false;
					if (base !== "" && base.split("/").length > maxDepth) return false;
					const full = join(abs, name);
					let stat: ReturnType<typeof lstatSync>;
					try {
						stat = lstatSync(full);
					} catch {
						return false;
					}
					if (stat.isSymbolicLink()) {
						if (!exactMode(stat, 0o777)) return false;
						leaves.set(rel, { symlink: true, mode: stat.mode, uid: stat.uid });
					} else if (stat.isDirectory()) {
						if (!exactMode(stat, 0o755)) return false;
						dirs.add(rel);
						dirModes.set(rel, stat.mode);
						if (gitlinks.has(rel)) {
							if (readdirSync(full).length !== 0) return false;
						} else if (!walk(full, rel)) return false;
					} else if (stat.isFile()) {
						// F-2: per-entry exact mode is enforced in the
						// passes below; here reject special bits,
						// foreign owners, and any mode materialisation
						// never produces (0644/0755 only).
						if ((stat.mode & 0o7000) !== 0 || !hasExpectedOwnership(stat)) return false;
						if ((stat.mode & 0o777) !== 0o644 && (stat.mode & 0o777) !== 0o755) return false;
						leaves.set(rel, { symlink: false, mode: stat.mode, uid: stat.uid });
					} else return false;
				}
				return true;
			};
			const rootStat = lstatSync(dir);
			if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
			if (!exactMode(rootStat, 0o755)) return false;
			if (!walk(dir, "")) return false;
			const expectedLeaves = entries.filter((entry) => entry.mode !== "160000");
			if (leaves.size !== expectedLeaves.length) return false;
			if (dirs.size !== expectedDirs.size || [...dirs].some((d) => !expectedDirs.has(d))) {
				return false;
			}
			// F-4: dirModes must actually gate later passes, not only
			// record: a chmod to writable landing during pass 2 then
			// restoring counts is still caught by walk's writable-bit
			// rejection, and a chmod to any other mode between passes
			// is caught by this snapshot comparison.
			const dirModesPass1 = new Map(dirModes);
			const dirModesUnchanged = (): boolean =>
				dirModes.size === dirModesPass1.size &&
				[...dirModesPass1].every(([d, m]) => dirModes.get(d) === m);
			const verified = new Map<string, string>();
			const verifiedLinks = new Map<string, string>();
			for (const entry of expectedLeaves) {
				const actual = leaves.get(entry.path);
				if (!actual) return false;
				const blobObj = fetchBlobToFile(sourceRoot, entry.oid, verifyScratch);
				if (blobObj === null) return false;
				try {
					if (entry.mode === "120000") {
						if (!actual.symlink) return false;
						const target = readLimitedTextFd(blobObj);
						if (target === null) return false;
						const expectedTarget = overrideFor(entry.path) ?? target;
						if (!symlinkTargetResolvesContained(dir, entry.path, expectedTarget)) return false;
						if (readlinkSync(join(dir, entry.path)) !== expectedTarget) return false;
						if (!sourceLinkMatchesPin(sourceRoot, entry, target)) return false;
						verifiedLinks.set(entry.path, target);
					} else {
						if (actual.symlink) return false;
						if (!exactMode(actual, expectedLeafMode(entry))) return false;
						const expectedHash = createHash(entry.oid.length === 64 ? "sha256" : "sha1");
						streamConvertedBlob(blobObj, entry, attrs.get(entry.path) as AttrMap, (chunk) =>
							expectedHash.update(chunk),
						);
						const digest = hashFile(dir, entry.path, entry.oid);
						const expected1 = expectedHash.digest("hex");
						if (digest === null || digest !== (overrideFor(entry.path) ?? expected1)) return false;
						if (!sourceFileIntact(sourceRoot, entry, expected1)) return false;
						verified.set(entry.path, digest);
					}
				} finally {
					closeSync(blobObj.fd);
				}
			}
			// Second pass (F2): after the long fetch loop, recheck admin/
			// HEAD/index/config/ancestors, re-walk the whole worktree
			// (catches untracked/gitlink/mode plants inside dir itself,
			// which plantedAncestor(dirname) cannot see), and re-derive
			// every expected hash/target from a fresh pinned blob fetch
			// (never the digest recorded from the worktree in pass 1).
			if (plantedAncestor(dirname(resolve(dir)), knownPlants)) return false;
			if (configSnapshot(dir, sourceRoot) !== configBaseline) return false;
			if (!commonInputsIntact()) return false;
			// Re-read the whole .git layout, not only HEAD/back-pointer:
			// a swapped workdir/.git or commondir must fail here too.
			const dotText2 = readBoundedText(dotPath).trim();
			const dotMatch2 = /^gitdir:\s*(.+)$/.exec(dotText2);
			if (dotMatch2 === null || dotText2.includes("\n")) return false;
			if (resolve((dotMatch2[1] as string).trim()) !== gitdir) return false;
			if (
				canon(resolve(gitdir, readBoundedText(join(gitdir, "commondir")).trim())) !==
				canon(expectedCommon)
			)
				return false;
			const headText2 = readBoundedText(join(gitdir, "HEAD")).trim();
			if (!trackedOnly && headText2 !== sha) return false;
			if (canon(resolve(gitdir, readBoundedText(join(gitdir, "gitdir")).trim())) !== canon(dotPath))
				return false;
			const headHost2 = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], dir);
			const headSha2 = typeof headHost2.stdout === "string" ? headHost2.stdout.trim() : "";
			if (headHost2.error || headHost2.status !== 0 || (!trackedOnly && headSha2 !== sha))
				return false;
			// Full index revalidation (mode/OID/stage), not only the
			// record count, streamed via hostGitRecords (no ENOBUFS).
			const stage2 = hostGitRecords(dir, ["ls-files", "--stage", "-z"]);
			if (stage2 === null) return false;
			const flags2 = hostGitRecords(dir, ["ls-files", "-v", "-z"]);
			if (flags2 === null) return false;
			// Index ruling (2027-01-02): tracked-content mode
			// skips the equality judgement (readability only).
			if (!trackedOnly) {
				if (stage2.length !== entries.length) return false;
				if (!sameMultiset(normaliseStageRecords(stage2), expectedStageRecords)) return false;
				const flagPaths2: string[] = [];
				for (const raw of flags2) {
					if (raw.length === 0) continue;
					if (raw[0] !== "H" || (raw[1] !== " " && raw[1] !== "\t")) return false;
					flagPaths2.push(raw.slice(2));
				}
				if (!sameMultiset(flagPaths2, [...entryPaths])) return false;
			}
			leaves.clear();
			dirs.clear();
			dirModes.clear();
			visited = 0;
			if (!walk(dir, "")) return false;
			if (leaves.size !== expectedLeaves.length) return false;
			if (dirs.size !== expectedDirs.size || [...dirs].some((d) => !expectedDirs.has(d)))
				return false;
			if (!dirModesUnchanged()) return false;
			for (const entry of expectedLeaves) {
				const actual2 = leaves.get(entry.path);
				if (!actual2) return false;
				const blob2 = fetchBlobToFile(sourceRoot, entry.oid, verifyScratch);
				if (blob2 === null) return false;
				try {
					if (entry.mode === "120000") {
						if (!actual2.symlink) return false;
						const target2 = readLimitedTextFd(blob2);
						if (
							target2 === null ||
							readlinkSync(join(dir, entry.path)) !== (overrideFor(entry.path) ?? target2)
						)
							return false;
						if (!sourceLinkMatchesPin(sourceRoot, entry, target2)) return false;
					} else {
						if (actual2.symlink) return false;
						if (!exactMode(actual2, expectedLeafMode(entry))) return false;
						const expected2 = createHash(entry.oid.length === 64 ? "sha256" : "sha1");
						streamConvertedBlob(blob2, entry, attrs.get(entry.path) as AttrMap, (chunk) =>
							expected2.update(chunk),
						);
						const expected2Digest = expected2.digest("hex");
						if (
							hashFile(dir, entry.path, entry.oid) !== (overrideFor(entry.path) ?? expected2Digest)
						)
							return false;
						if (!sourceFileIntact(sourceRoot, entry, expected2Digest)) return false;
					}
				} finally {
					closeSync(blob2.fd);
				}
			}
			// F-5 final local recheck (F-2 ls-files above already stream
			// via hostGitRecords to a file fd, never a buffered pipe, so
			// a near-1M-entry tree cannot ENOBUFS): no git spawn or blob
			// fetch after the long pass-2 loop — purely local re-walk,
			// parent re-assertion via hashFile, and link-target compare
			// against pass-1 verified values, so a parent swap or plant
			// made during pass 2 is caught before pristine is reported.
			leaves.clear();
			dirs.clear();
			dirModes.clear();
			visited = 0;
			if (!walk(dir, "")) return false;
			if (leaves.size !== expectedLeaves.length) return false;
			if (dirs.size !== expectedDirs.size || [...dirs].some((d) => !expectedDirs.has(d)))
				return false;
			if (!dirModesUnchanged()) return false;
			const finalLeafStamps = new Map<string, string>();
			for (const entry of expectedLeaves) {
				const actual3 = leaves.get(entry.path);
				if (!actual3) return false;
				if (entry.mode === "120000") {
					if (!actual3.symlink) return false;
					const want = verifiedLinks.get(entry.path);
					if (want === undefined) return false;
					const expectedTargetF = overrideFor(entry.path) ?? want;
					if (readlinkSync(join(dir, entry.path)) !== expectedTargetF) return false;
					if (!sourceLinkMatchesPin(sourceRoot, entry, want)) return false;
					if (!symlinkTargetResolvesContained(dir, entry.path, expectedTargetF)) return false;
				} else {
					if (actual3.symlink) return false;
					if (!exactMode(actual3, expectedLeafMode(entry))) return false;
					// F-2: final pass re-fetches the blob and re-derives the
					// expected digest (never trusts pass-1 alone), and
					// cross-checks it against the pass-1 verified digest.
					const blob3 = fetchBlobToFile(sourceRoot, entry.oid, verifyScratch);
					if (blob3 === null) return false;
					let wantHash = "";
					try {
						const h3 = createHash(entry.oid.length === 64 ? "sha256" : "sha1");
						streamConvertedBlob(blob3, entry, attrs.get(entry.path) as AttrMap, (c) =>
							h3.update(c),
						);
						wantHash = h3.digest("hex");
					} finally {
						closeSync(blob3.fd);
					}
					const expectedFinal = overrideFor(entry.path) ?? wantHash;
					if (
						verified.get(entry.path) !== expectedFinal ||
						hashFile(dir, entry.path, entry.oid) !== expectedFinal
					)
						return false;
					// R2 F-1: stamp-pin this leaf at hash time; rechecked
					// after all final git/index/ancestor rechecks below.
					{
						const ls = lstatSync(join(dir, entry.path), { bigint: true });
						finalLeafStamps.set(
							entry.path,
							`${ls.dev}:${ls.ino}:${ls.mode}:${ls.size}:${ls.mtimeNs}:${ls.ctimeNs}`,
						);
					}
					if (!sourceFileIntact(sourceRoot, entry, wantHash)) return false;
				}
			}
			// F-2 final recheck: after the long pass-2 loop, re-read
			// workdir/.git, commondir, HEAD, dangerous-config
			// fingerprint, and full index mode/OID/stage/-v flags
			// (streamed, never buffered), so a swap/plant landing
			// during the loop cannot pass into run().
			const dotTextF = readBoundedText(dotPath).trim();
			const dotMatchF = /^gitdir:\s*(.+)$/.exec(dotTextF);
			if (dotMatchF === null || dotTextF.includes("\n")) return false;
			if (resolve((dotMatchF[1] as string).trim()) !== gitdir) return false;
			if (
				canon(resolve(gitdir, readBoundedText(join(gitdir, "commondir")).trim())) !==
				canon(expectedCommon)
			)
				return false;
			if (canon(resolve(gitdir, readBoundedText(join(gitdir, "gitdir")).trim())) !== canon(dotPath))
				return false;
			const headTextF = readBoundedText(join(gitdir, "HEAD")).trim();
			if (!trackedOnly && headTextF !== sha) return false;
			if (configSnapshot(dir, sourceRoot) !== configBaseline) return false;
			if (!commonInputsIntact()) return false;
			const stageF = hostGitRecords(dir, ["ls-files", "--stage", "-z"]);
			if (stageF === null) return false;
			const flagsF = hostGitRecords(dir, ["ls-files", "-v", "-z"]);
			if (flagsF === null) return false;
			// Index ruling (2027-01-02): tracked-content mode
			// skips the equality judgement (readability only).
			if (!trackedOnly) {
				if (stageF.length !== entries.length) return false;
				if (!sameMultiset(normaliseStageRecords(stageF), expectedStageRecords)) return false;
				const flagPathsF: string[] = [];
				for (const raw of flagsF) {
					if (raw.length === 0) continue;
					if (raw[0] !== "H" || (raw[1] !== " " && raw[1] !== "\t")) return false;
					flagPathsF.push(raw.slice(2));
				}
				if (!sameMultiset(flagPathsF, [...entryPaths])) return false;
			}
			if (plantedAncestor(dirname(resolve(dir)), knownPlants)) return false;
			// R2 F-1: last step — every leaf hashed in the final pass must
			// still carry its hash-time stamp (rename-swap or in-place
			// write-and-restore moves inode/ctime), and links their
			// verified target. A swap landing after an earlier leaf's
			// hash (incl. the last leaf, before spawn) fails here.
			for (const entry of expectedLeaves) {
				if (entry.mode === "120000") {
					if (
						readlinkSync(join(dir, entry.path)) !==
						(overrideFor(entry.path) ?? verifiedLinks.get(entry.path))
					)
						return false;
					continue;
				}
				const wantStamp = finalLeafStamps.get(entry.path);
				if (wantStamp === undefined) return false;
				const ls2 = lstatSync(join(dir, entry.path), { bigint: true });
				if (
					wantStamp !==
					`${ls2.dev}:${ls2.ino}:${ls2.mode}:${ls2.size}:${ls2.mtimeNs}:${ls2.ctimeNs}`
				)
					return false;
			}
			if (!commonInputsIntact()) return false;
			return true;
		} catch {
			return false;
		} finally {
			if (verifyScratch.length > 0) rmSync(verifyScratch, { recursive: true, force: true });
		}
	}

	/**
	 * Suite-rewrite ruling (owner ruling, 2027-01-02): the
	 * tracked-content differences between the workdir and the
	 * expected state (the pinned tree, with any previously
	 * attributed suite rewrites applied as `expected`) - path ->
	 * the pinned entry and the digest/target the workdir
	 * currently carries. Only regular-file content and symlink
	 * targets are ever reported: a missing leaf or an unreadable
	 * file is a structural failure, not a content difference, so
	 * it never appears here and can never be attributed - it
	 * refuses through verifyPristine itself. Returns null when
	 * the differences cannot be computed (fail closed: no
	 * attribution is possible).
	 */
	function workdirContentDiffs(
		dir: string,
		sha: string,
		sourceRoot: string,
		expected: ReadonlyMap<string, string> | undefined,
	): Map<string, { entry: TreeEntry; current: string }> | null {
		let scratch = "";
		try {
			const entries = listTree(sourceRoot, sha);
			if (entries === null) return null;
			const attrs = treeAttrs(sourceRoot, entries);
			if (attrs === null) return null;
			scratch = mkdtempSync(join(tempRoot, "trex-diffs-"));
			const diffs = new Map<string, { entry: TreeEntry; current: string }>();
			for (const entry of entries) {
				if (entry.mode === "160000") continue;
				const blobObj = fetchBlobToFile(sourceRoot, entry.oid, scratch);
				if (blobObj === null) return null;
				try {
					if (entry.mode === "120000") {
						const target = readLimitedTextFd(blobObj);
						if (target === null) return null;
						let current: string;
						try {
							current = readlinkSync(join(dir, entry.path));
						} catch {
							continue;
						}
						if (current !== (expected?.get(entry.path) ?? target))
							diffs.set(entry.path, { entry, current });
					} else {
						const expectedHash = createHash(entry.oid.length === 64 ? "sha256" : "sha1");
						streamConvertedBlob(blobObj, entry, attrs.get(entry.path) as AttrMap, (chunk) =>
							expectedHash.update(chunk),
						);
						const pinnedDigest = expectedHash.digest("hex");
						const digest = hashFile(dir, entry.path, entry.oid);
						if (digest === null) continue;
						if (digest !== (expected?.get(entry.path) ?? pinnedDigest))
							diffs.set(entry.path, { entry, current: digest });
					}
				} finally {
					closeSync(blobObj.fd);
				}
			}
			return diffs;
		} catch {
			return null;
		} finally {
			if (scratch.length > 0) rmSync(scratch, { recursive: true, force: true });
		}
	}

	/**
	 * F-3: strip dangerous common-config entries planted during a
	 * handle (current dangerous snapshot minus the acquire baseline).
	 * Without this, a planted include.path/driver key persists in the
	 * shared config after the tampered handle is burned and every
	 * later run on this host keeps refusing (cleanPlantedAncestors
	 * only removes plant file names). Baseline entries — legitimate
	 * repo config present at acquire — are never touched. Per-worktree
	 * config needs no stripping: it dies with the admin dir removal.
	 */
	function cleanPlantedConfig(record: LiveHandle): void {
		const parseSnap = (s: string | null | undefined): [string, string][] => {
			if (typeof s !== "string") return [];
			try {
				const v = JSON.parse(s);
				return Array.isArray(v)
					? (v.filter((e) => Array.isArray(e) && typeof e[0] === "string") as [string, string][])
					: [];
			} catch {
				return [];
			}
		};
		// F-8: excess is a multiset of (key,value) pairs, not key names:
		// a second line for, or a rewritten value of, an already-
		// baselined key must strip only the excess line(s), never the
		// legitimate baseline line(s) sharing that key.
		const excessOf = (cur: [string, string][], base: [string, string][]): Map<string, number> => {
			const counts = new Map<string, number>();
			for (const [k, v] of base) {
				const id = `${k}\0${v}`;
				counts.set(id, (counts.get(id) ?? 0) + 1);
			}
			const excess = new Map<string, number>();
			for (const [k, v] of cur) {
				const id = `${k}\0${v}`;
				const c = counts.get(id) ?? 0;
				if (c > 0) counts.set(id, c - 1);
				else excess.set(id, (excess.get(id) ?? 0) + 1);
			}
			return excess;
		};
		const parseConfigValue = (line: string): string => {
			const eq = line.indexOf("=");
			if (eq < 0) return "";
			let value = "";
			let inQuotes = false;
			const raw = line.slice(eq + 1);
			for (let i = 0; i < raw.length; i += 1) {
				const ch = raw[i] as string;
				if (ch === "\\" && inQuotes && i + 1 < raw.length) {
					const nxt = raw[++i] as string;
					value += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt === "b" ? "\b" : nxt;
					continue;
				}
				if (ch === '"') {
					inQuotes = !inQuotes;
					continue;
				}
				if (!inQuotes && (ch === ";" || ch === "#")) break;
				value += ch;
			}
			return inQuotes ? value : value.trim();
		};
		let baseline: unknown[] = [];
		try {
			const outer = JSON.parse(record.configFingerprint);
			if (Array.isArray(outer)) baseline = outer;
		} catch {
			/* no baseline: strip nothing */
		}
		const curSnap = dangerousConfigSnapshot(record.source);
		const snapWasNull = curSnap === null;
		let excess = snapWasNull
			? new Map<string, number>()
			: excessOf(parseSnap(curSnap), parseSnap(baseline[0] as string | undefined));
		const common = commonDirFor(record.source);
		if (common === null)
			throw new SandboxError(
				"transport",
				"runner config cleanup failed: common dir unresolvable; refusing incomplete cleanup",
			);
		// F-2: dangerousConfigSnapshot follows include.path chains, so
		// excess entries may live in included files (or config.worktree),
		// not only in the common config. Strip from every file git reads
		// for this source, consuming the shared excess multiset, so no
		// cleanup-proof planted entry survives to be re-baselined.
		// F-4: seed from config.worktree too (common + per-worktree admin
		// dirs), not only the common config, so entries in files included
		// via a config.worktree include.path are enumerated and stripped.
		const worktreeConfigs: string[] = [];
		try {
			for (const wt of readdirSync(join(common, "worktrees"))) {
				const cw = join(common, "worktrees", wt, "config.worktree");
				try {
					lstatSync(cw);
					worktreeConfigs.push(cw);
				} catch {
					/* absent */
				}
			}
		} catch {
			/* no worktrees dir */
		}
		// F-6: tolerant-collect first and strip seed files before included
		// ones, so a planted include.path to an oversized file is removed
		// from the small common config without reading that file. The
		// post-strip strict re-collect below still fails closed when an
		// oversized/unreadable file remains included.
		const seedFiles = [join(common, "config"), join(common, "config.worktree"), ...worktreeConfigs];
		const includedRaw = collectConfigIncludes(seedFiles, undefined, true);
		const included = includedRaw ?? [];
		const stripFiles = [...seedFiles, ...included];
		if (snapWasNull) {
			const parsedCur: [string, string][] = [];
			for (const file of [...new Set(stripFiles.map((f) => resolve(f)))]) {
				let ftext: string;
				try {
					const fb = readBoundedBuffer(file, 64 * 1024 * 1024);
					if (fb === null) continue;
					ftext = fb.toString("utf8");
				} catch {
					continue;
				}
				let fsection = "";
				let fcont = "";
				for (const raw0 of ftext.split("\n")) {
					const joined0 = fcont + raw0;
					const noTrail0 = joined0.replace(/[ \t]+$/, "");
					let tbs = 0;
					while (tbs < noTrail0.length && noTrail0[noTrail0.length - 1 - tbs] === "\\") tbs += 1;
					if (tbs % 2 === 1) {
						fcont = noTrail0.slice(0, -1);
						continue;
					}
					fcont = "";
					const hdr0 = /^\s*\[\s*([^\]\s"]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\]/.exec(joined0);
					if (hdr0) {
						let sec0 = (hdr0[1] as string).toLowerCase();
						let sub0 = hdr0[2] !== undefined ? (hdr0[2] as string).replace(/\\(.)/g, "$1") : "";
						if (hdr0[2] === undefined && sec0.includes(".")) {
							const ix0 = sec0.indexOf(".");
							sub0 = sec0.slice(ix0 + 1);
							sec0 = sec0.slice(0, ix0);
						}
						fsection = sub0 ? `${sec0}.${sub0.toLowerCase()}` : sec0;
						continue;
					}
					const kv0 = /^\s*([A-Za-z0-9-]+)\s*(=|$|;|#)/.exec(joined0);
					if (kv0) {
						const k0 = `${fsection}.${(kv0[1] as string).toLowerCase()}`;
						if (isDangerousConfigKey(k0)) parsedCur.push([k0, parseConfigValue(joined0)]);
					}
				}
			}
			excess = excessOf(parsedCur, parseSnap(baseline[0] as string | undefined));
		}
		const unscanned: string[] = [];
		const symlinkUnscanned: string[] = [];
		for (const file of [...new Set(stripFiles.map((f) => resolve(f)))]) {
			// F-7: scan every enumerated file even after excess is consumed
			// (or was zero) so oversized/broken-symlink unscanned files brick.
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(file);
			} catch {
				continue;
			}
			// F-5: never abort cleanup before checking whether this file
			// even holds excess entries. Symlinks are stripped through
			// their real target; oversized files are read (bounded)
			// instead of throwing. Only a file that still holds excess
			// after this pass fails closed at the end check below.
			const stripTarget = file;
			const wasSymlink = st.isSymbolicLink();
			// F-6: a file that cannot be stripped (broken symlink,
			// oversized, non-file) is recorded unscanned and fails the
			// end check below — never silently skipped/miscounted.
			if (st.isSymbolicLink()) {
				// F-71: a symlinked config with no excess entries is
				// legitimate caller state — fall through to the normal
				// scan (reads through the link; writes only when excess
				// lines are actually stripped) instead of failing
				// cleanup unconditionally. A broken link is unscanned.
				try {
					statSync(file);
				} catch {
					unscanned.push(file);
					continue;
				}
			} else if (!st.isFile() || st.size > 64 * 1024 * 1024) {
				unscanned.push(file);
				continue;
			}
			let text: string;
			try {
				const tb = readBoundedBuffer(stripTarget, 64 * 1024 * 1024);
				if (tb === null) {
					unscanned.push(file);
					continue;
				}
				text = tb.toString("utf8");
			} catch (readErr) {
				if ((readErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
				unscanned.push(file);
				continue;
			}
			let section = "";
			let changed = false;
			const out: string[] = [];
			// F-43: group backslash-continued physical lines into logical lines first, so a planted entry split across a continuation matches the excess multiset (computed on joined lines) and is stripped whole.
			const groups43: string[][] = [];
			{
				let cur43: string[] = [];
				for (const pl of text.split("\n")) {
					cur43.push(pl);
					const nt43 = pl.replace(/[ \t\r]+$/, "");
					let tb43 = 0;
					while (tb43 < nt43.length && nt43[nt43.length - 1 - tb43] === "\\") tb43 += 1;
					if (tb43 % 2 === 1) continue;
					groups43.push(cur43);
					cur43 = [];
				}
				if (cur43.length > 0) groups43.push(cur43);
			}
			for (const grp of groups43) {
				let line = "";
				grp.forEach((pl, idx) => {
					line += idx < grp.length - 1 ? pl.replace(/[ \t\r]+$/, "").replace(/\\$/, "") : pl;
				});
				const hdr = /^\s*\[\s*([^\]\s"]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\]/.exec(line);
				if (hdr) {
					let sec = (hdr[1] as string).toLowerCase();
					let sub = hdr[2] !== undefined ? (hdr[2] as string).replace(/\\(.)/g, "$1") : "";
					if (hdr[2] === undefined && sec.includes(".")) {
						const i = sec.indexOf(".");
						sub = sec.slice(i + 1);
						sec = sec.slice(0, i);
					}
					section = sub ? `${sec}.${sub.toLowerCase()}` : sec;
					out.push(...grp);
					continue;
				}
				const kv = /^\s*([A-Za-z0-9-]+)\s*(=|$|;|#)/.exec(line);
				const excessId = kv
					? `${section}.${(kv[1] as string).toLowerCase()}\0${parseConfigValue(line)}`
					: "";
				if (kv && (excess.get(excessId) ?? 0) > 0) {
					excess.set(excessId, (excess.get(excessId) as number) - 1);
					changed = true;
					continue;
				}
				out.push(...grp);
			}
			if (!changed) continue;
			// F-53: excess stripped through a symlinked include's real
			// target must fail closed below, never count as cleaned.
			if (wasSymlink) symlinkUnscanned.push(file);
			const tmp = join(dirname(stripTarget), `.trex-config-${randomUUID()}`);
			try {
				writeFileSync(tmp, out.join("\n"), { mode: 0o600, flag: "wx" });
				// F-27: stat (not lstat) the strip target — a symlink's lstat mode 0o120777 would leave the stripped config world-writable.
				try {
					chmodSync(tmp, statSync(stripTarget).mode & 0o7777);
				} catch {
					/* keep 0600 */
				}
				renameSync(tmp, stripTarget);
			} catch (writeErr) {
				try {
					rmSync(tmp, { force: true });
				} catch {
					/* best effort */
				}
				if ((writeErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
					unscanned.push(file);
			}
		}
		try {
			const attrPath = join(common, "info", "attributes");
			const attrBase = record.infoAttrsBaseline ?? null;
			let attrCur: string | null = null;
			try {
				const ab = readBoundedBuffer(attrPath, 10 * 1024 * 1024);
				if (ab !== null) attrCur = ab.toString("base64");
			} catch {
				attrCur = null;
			}
			if (attrBase === INFO_ATTRS_UNBASELINABLE) {
				try {
					lstatSync(attrPath);
					unscanned.push(attrPath);
				} catch {
					/* absent: nothing to clean, nothing deleted */
				}
			} else if (attrBase === null) {
				try {
					const lst0 = lstatSync(attrPath);
					if (lst0.isDirectory()) unscanned.push(attrPath);
					else rmSync(attrPath, { recursive: false, force: true });
				} catch {
					/* absent */
				}
			} else if (attrCur !== attrBase) {
				mkdirSync(dirname(attrPath), { recursive: true });
				const atmp = join(dirname(attrPath), `.trex-attrs-${randomUUID()}`);
				writeFileSync(atmp, Buffer.from(attrBase, "base64"), { mode: 0o644, flag: "wx" });
				renameSync(atmp, attrPath);
			}
		} catch {
			unscanned.push(join(common, "info", "attributes"));
		}
		if (symlinkUnscanned.length > 0)
			throw new SandboxError(
				"transport",
				"runner config cleanup failed: planted config entries sat behind a symlinked include; refusing to count them as cleaned",
			);
		// F-4/F-6: any excess not stripped from an enumerated file, or
		// any file that had to be skipped unscanned, fails closed
		// instead of persisting to be re-baselined next host.
		if (snapWasNull || [...excess.values()].some((n) => n > 0) || unscanned.length > 0) {
			// F-6: pass only when stripping the seeds removed the planted
			// include — a strict re-collect now succeeds and no excess
			// dangerous entries remain visible to git.
			const reSnap = dangerousConfigSnapshot(record.source);
			const reExcess =
				reSnap === null
					? null
					: excessOf(parseSnap(reSnap), parseSnap(baseline[0] as string | undefined));
			const stillUncollectable = collectConfigIncludes(seedFiles, undefined, false) === null;
			if (reExcess === null || [...reExcess.values()].some((n) => n > 0) || stillUncollectable)
				throw new SandboxError(
					"transport",
					"runner config cleanup failed: planted config entries remain in included files; refusing incomplete cleanup",
				);
		}
	}

	/** Removes one handle's worktree; the source checkout is never touched. */
	function removeWorktree(record: LiveHandle): void {
		const dir = record.workdir;
		// No liveness check: the only barrier against a stale cleanup
		// deleting a re-acquired dir is that every acquisition's dir
		// embeds a random UUID, so paths never collide. Repeat
		// scheduling is separately made a no-op by `removalScheduled`.
		const failures: string[] = [];
		// F-3: strip dangerous config keys planted during this handle
		// from the shared common config, or they brick every later run,
		// starting with the host git that removes the worktree below.
		try {
			cleanPlantedConfig(record);
			sharedBrickedSources.delete(realpathOrResolve(record.source));
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
		}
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
		// Clean planted ancestors (node_modules/bunfig.toml/
		// package.json/tsconfig.json) at every level resolution
		// climbs to, including above tempRoot: this handle only
		// existed after pristine passed with none present, so any
		// found now was planted during it. The per-acquisition
		// parent itself was removed above; this covers tempRoot
		// and its ancestors up to the filesystem root.
		cleanPlantedAncestors(dirname(resolve(record.workdirParent)), tempRoot, record.plantsAtAcquire);
		// Re-verify the source HEAD still resolves to the SHA pinned at
		// first acquire: payload code reaching the shared common dir may
		// have rewritten HEAD/a loose ref during this handle. Removal
		// never silently restores another checkout's HEAD and never
		// re-baselines the pin to a moved HEAD - reporting via whenIdle
		// alone would let the next sequential acquire materialise the
		// moved commit as pristine. The pin stays armed; only a
		// caller-supplied expectedHeadSha can re-baseline it.
		const headNow = hostGit(["rev-parse", "--verify", "HEAD^{commit}"], record.source);
		const shaNow = typeof headNow.stdout === "string" ? headNow.stdout.trim() : "";
		if (headNow.error || headNow.status !== 0 || shaNow !== record.pinnedSha) {
			failures.push(
				headNow.error?.message ??
					(shaNow.length > 0
						? `source HEAD moved from pinned ${record.pinnedSha} to ${shaNow} during handle`
						: "source HEAD no longer resolves to the pinned commit"),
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
			const rawSourceRoot = typeof top.stdout === "string" ? top.stdout.trim() : "";
			let sourceRoot = rawSourceRoot;
			try {
				sourceRoot = realpathSync(rawSourceRoot);
			} catch {
				sourceRoot = resolve(rawSourceRoot);
			}
			if (top.error || top.status !== 0 || sourceRoot.length === 0) {
				const detail =
					top.error?.message ?? (String(top.stderr ?? "").trim() || "not a git worktree");
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			if (sharedBrickedSources.has(sourceRoot)) {
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: source config cleanup previously failed; refusing to re-baseline a bricked source",
				);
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
			// The pin binds busy and idle sources alike: a HEAD moved
			// while no handle was live (e.g. by a detached survivor
			// after clean removal) must not become the new pristine
			// baseline. Only a caller-supplied expectedHeadSha - the
			// trusted re-baseline signal - or the first-acquire pin
			// itself may authorize this SHA.
			if (expectedHeadSha !== undefined) {
				if (resolvedSha !== expectedHeadSha) {
					throw new SandboxError(
						"transport",
						`runner worktree materialisation failed: source HEAD ${resolvedSha} does not match expected ${expectedHeadSha}; refusing to materialise`,
					);
				}
				// Anchored mode overrides process-global shared pins: the
				// externally supplied expectedHeadSha is the trust anchor,
				// so a legitimately advanced HEAD re-baselines the shared
				// pin instead of being refused against a prior host's pin.
				pinnedHeads.set(sourceRoot, resolvedSha);
			} else {
				const knownPin = pinnedHeads.get(sourceRoot);
				if (knownPin !== undefined && knownPin !== resolvedSha) {
					throw new SandboxError(
						"transport",
						`runner worktree materialisation failed: source HEAD moved from pinned ${knownPin} to ${resolvedSha}; refusing to materialise a moved HEAD`,
					);
				}
				if (knownPin === undefined) pinnedHeads.set(sourceRoot, resolvedSha);
			}
			// F-2: pin dirty-source leaves at first acquire from this source.
			// Anchored mode always re-validates and overwrites the shared
			// pin below, so a leaf pinned by an earlier unanchored host in
			// this process cannot be trusted instead of the anchored blob.
			if (expectedHeadSha !== undefined || !pinnedSourceLeaves.has(sourceRoot)) {
				const pinEntries = listTree(sourceRoot, resolvedSha);
				// F-2: fail closed if leaves cannot be pinned at
				// acquire; never defer pinning into verifyPristine.
				if (pinEntries === null) {
					throw new SandboxError(
						"transport",
						"runner worktree materialisation failed: cannot pin source leaves at acquire",
					);
				}
				if (pinEntries !== null) {
					const leaves = new Map(
						pinEntries
							.filter((e) => e.mode !== "160000")
							.map((e) => [e.path, sourceLeafDescriptor(sourceRoot, e)] as [string, string]),
					);
					// F-1 anchored mode: the expectedHeadSha tree is the external
					// anchor — a leaf tampered before this host was created must
					// not be adopted as pristine, so every tracked leaf must
					// already match its anchored blob. Unanchored legacy mode
					// keeps accepting a legitimate dirty checkout as-is.
					if (expectedHeadSha !== undefined) {
						for (const e of pinEntries.filter((x) => x.mode !== "160000")) {
							const desc = leaves.get(e.path) ?? "";
							if (e.mode === "120000") {
								const blob = hostGit(["cat-file", "blob", e.oid], sourceRoot);
								const txt = typeof blob.stdout === "string" ? blob.stdout : "";
								if (blob.error || blob.status !== 0 || desc !== `link:${txt}`)
									throw new SandboxError(
										"transport",
										"runner worktree materialisation failed: source link does not match the anchored tree; refusing to pin it",
									);
							} else if (!desc.startsWith("file:") || !desc.endsWith(`:${e.oid}`)) {
								throw new SandboxError(
									"transport",
									"runner worktree materialisation failed: source leaf does not match the anchored tree; refusing to pin it",
								);
							}
						}
					}
					pinnedSourceLeaves.set(sourceRoot, leaves);
				}
			}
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
			// F-4: snapshot pre-acquire plants; cleanup never deletes them.
			const plantsAtAcquireStart = new Set(listPlantedAncestorPaths(dirname(resolve(dir))));
			if (baselinePlants === null)
				baselinePlants = new Set([...plantsAtAcquireStart].map((p) => canonPlantPath(p)));
			pinPlantPaths(plantsAtAcquireStart);
			// A null (unreadable/oversized) driver listing is a refused
			// acquisition, never a skipped comparison: proceeding
			// would leave planted drivers unaccounted for.
			const driversBefore = driverSnapshot(sourceRoot);
			if (driversBefore === null) {
				rmSync(parent, { recursive: true, force: true });
				cleanPlantedAncestors(dirname(resolve(parent)), tempRoot, plantsAtAcquireStart);
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: git driver configuration is unreadable; refusing acquisition",
				);
			}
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
				// F-2: no handle exists on this path, so removeWorktree
				// will never clean a plant that made verifyPristine fail
				// here; clean it now or every later acquire bricks.
				cleanPlantedAncestors(dirname(resolve(parent)), tempRoot, plantsAtAcquireStart);
				if (!removed) hostGit(["worktree", "prune", "--expire", "now"], sourceRoot);
			};
			// Plumbing-only materialisation (see materialiseWorktree):
			// no checkout process reads the shared config, so a driver
			// planted during the window cannot execute here. The
			// before/after snapshots still detect such a plant for the
			// remaining host git operations, and a null after-snapshot
			// fails closed instead of skipping the verdict.
			try {
				materialiseWorktree(sourceRoot, resolvedSha, dir, token);
			} catch (error) {
				discardPartial();
				const detail = error instanceof Error ? error.message : "materialisation failed";
				if (error instanceof FilterAttrError)
					throw new SandboxError(
						"filter",
						`runner worktree materialisation failed: ${detail}`,
						undefined,
						error.code,
					);
				throw new SandboxError("transport", `runner worktree materialisation failed: ${detail}`);
			}
			const driversAfter = driverSnapshot(sourceRoot);
			if (driversAfter === null || driversAfter !== driversBefore) {
				discardPartial();
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: git driver configuration changed during worktree add",
				);
			}
			// Pristine verification before yield (see verifyPristine).
			// `run` re-verifies immediately before the first spawn to
			// narrow the remaining same-user TOCTOU window.
			if (!verifyPristine(dir, resolvedSha, sourceRoot, plantsAtAcquireStart)) {
				discardPartial();
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: fresh worktree is not pristine at the pinned commit",
				);
			}
			const configFingerprint = configSnapshot(dir, sourceRoot);
			if (configFingerprint === null) {
				discardPartial();
				throw new SandboxError(
					"transport",
					"runner worktree materialisation failed: git configuration is unreadable; refusing acquisition",
				);
			}
			// F-70: distinguish absent (ENOENT -> null baseline) from oversized/non-file/unreadable pre-existing attributes (UNBASELINABLE, never deleted and never conflated with absent).
			const infoAttrsBaseline: string | null = (() => {
				try {
					const c0 = commonDirFor(sourceRoot);
					if (c0 === null) return INFO_ATTRS_UNBASELINABLE;
					const p0 = join(c0, "info", "attributes");
					let st0: ReturnType<typeof statSync>;
					try {
						st0 = statSync(p0);
					} catch (e0) {
						const cde0 = (e0 as NodeJS.ErrnoException | undefined)?.code;
						return cde0 === "ENOENT" || cde0 === "ENOTDIR" ? null : INFO_ATTRS_UNBASELINABLE;
					}
					if (!st0.isFile() || st0.size > 10 * 1024 * 1024) return INFO_ATTRS_UNBASELINABLE;
					const b0 = readBoundedBuffer(p0, 10 * 1024 * 1024);
					return b0 === null ? INFO_ATTRS_UNBASELINABLE : b0.toString("base64");
				} catch {
					return INFO_ATTRS_UNBASELINABLE;
				}
			})();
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
				configFingerprint,
				infoAttrsBaseline,
				workdirParent: parent,
				plantsAtAcquire: plantsAtAcquireStart,
				inFlight: new Set(),
				pendingRuns: new Set(),
				removalScheduled: false,
				expiryRearm: new Set(),
				completedJudgedRun: false,
				suiteRewrites: new Map(),
			};
			live.set(free, handle);
			const {
				killed: _killed,
				leaseMs: _leaseMs,
				source: _source,
				pinnedSha: _pinnedSha,
				configFingerprint: _configFingerprint,
				infoAttrsBaseline: _infoAttrsBaseline,
				workdirParent: _workdirParent,
				plantsAtAcquire: _plantsAtAcquire,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				removalScheduled: _removalScheduled,
				expiryRearm: _expiryRearm,
				completedJudgedRun: _completedJudgedRun,
				suiteRewrites: _suiteRewrites,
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
				configFingerprint: _configFingerprint,
				infoAttrsBaseline: _infoAttrsBaseline,
				workdirParent: _workdirParent,
				plantsAtAcquire: _plantsAtAcquire,
				inFlight: _inFlight,
				pendingRuns: _pendingRuns,
				removalScheduled: _removalScheduled,
				expiryRearm: _expiryRearm,
				completedJudgedRun: _completedJudgedRun,
				suiteRewrites: _suiteRewrites,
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
			// F-6: capture command files, fingerprints and pins BEFORE
			// any hostGit in this run (verifyPristine's ls-files,
			// update-index --refresh below) — a replacement made by a
			// filter driver executing during that refresh, or in the
			// verify-to-capture window, must not be fingerprinted as
			// the baseline or first-pinned as trusted. The pre-spawn
			// gate below revalidates these stamps after that window.
			let commandFingerprints: FileFingerprint[] | null = [];
			// New pins stay pending until the pre-spawn tamper gate passes;
			// a refused run must never baseline its captures as trusted.
			const pendingCommandPins = new Map<string, string>();
			// F-10: a custom spawn seam must never silently disable pinning:
			// resolve/fingerprint/pin command files on every run regardless.
			{
				const cmdFiles = resolveCommandFiles(cmd, record.workdir);
				commandFingerprints = cmdFiles === null ? null : fingerprintPaths([...new Set(cmdFiles)]);
				if (commandFingerprints !== null) {
					// F-11: directory arguments pinned on an earlier run —
					// a NEW file appearing inside a pinned directory must
					// never be first-use trusted on a later run.
					const pinnedDirs = new Set<string>();
					// F-2: only directories pinned by an EARLIER run count;
					// dirs in this run's fingerprints are not yet pinned,
					// so the first directory run can pin its contents.
					for (const pinKey of commandPins.keys()) {
						try {
							if (statSync(pinKey).isDirectory()) {
								pinnedDirs.add(resolve(pinKey));
								pinnedDirs.add(realpathOrResolve(pinKey));
							}
						} catch {
							/* pinned dir since removed */
						}
					}
					for (const fp of commandFingerprints) {
						const leafKey = resolve(fp.path);
						const realKey = realpathOrResolve(fp.path);
						// F-57: a pin recorded under either leaf or realpath
						// spelling governs both — an alias spelling must
						// never re-enter as unpinned first-use.
						// Each spelling is held to its own stamp: a symlink never
						// has the stamp of the file it names.
						const realStamp = realKey === leafKey ? fp.stamp : stampOrAbsent(realKey);
						const leafPin = commandPins.get(leafKey);
						const realPin = commandPins.get(realKey);
						if (
							(leafPin !== undefined && leafPin !== fp.stamp) ||
							(realPin !== undefined && realPin !== realStamp)
						) {
							commandFingerprints = null;
							break;
						}
						const pin = leafPin ?? realPin;
						// F-1: writability recheck on every run for the interpreter,
						// even when pinned at creation: a now group/world-writable
						// interpreter (or its directory) is refused, not trusted
						// on the creation-time pin alone.
						// F-1/F-3: pin-present revalidation. Interpreter: same-uid
						// writability in anchored mode (owner bit included), else
						// non-owner. F-3: in anchored mode EVERY pin inherited from
						// an earlier unanchored host must pass the anchored
						// same-uid-writability check (file + containing dir), never
						// be adopted on stamp match alone.
						// F-1: interpreter pin-present recheck uses the
						// owner-inclusive writability test in both modes.
						// F-2: anchored external pins inherited from an
						// unanchored host get the same-uid recheck —
						// EXCEPT in-workdir files, whose pristine/tamper
						// fingerprints govern them (a 0644 tracked script
						// must not brick its own second run).
						const wdReal = realpathOrResolve(record.workdir);
						const pinInWorkdir =
							realKey.startsWith(`${wdReal}/`) ||
							leafKey.startsWith(`${wdReal}/`) ||
							realKey.startsWith(`${resolve(record.workdir)}/`) ||
							leafKey.startsWith(`${resolve(record.workdir)}/`);
						if (
							pin !== undefined &&
							realKey === execRealPath &&
							(anchoredWritableFile(execRealPath) || anchoredWritableDir(dirname(execRealPath)))
						) {
							commandFingerprints = null;
							break;
						}
						// F-42: pin-present recheck for external files uses the mode's writability test — same-uid (owner-inclusive) only in anchored mode; unanchored, a normal 0644 owner-writable script pinned on run 1 must pass run 2 (stamp governs, group/world writability still refuses).
						// F-60: pin-present recheck is stamp-governed in BOTH
						// modes (group/world writability still refuses): the
						// former anchored owner-inclusive recheck bricked a
						// legitimately pinned 0644 driver that anchored
						// first-use had accepted read-only, while adding no
						// protection beyond the stamp equality above.
						if (
							pin !== undefined &&
							realKey !== execRealPath &&
							!pinInWorkdir &&
							(writableByNonOwner(fp.path) || nonOwnerWritableDir(dirname(realKey)))
						) {
							commandFingerprints = null;
							break;
						}
						if (pin === undefined) {
							// F-2/F-3: the interpreter is pinned at host
							// creation (no first-use self-baselining of
							// execPath); other caller-supplied external
							// files trust on first use only when file and
							// containing dir are not writable by non-owners
							// (a normal 0644 owner-written script passes,
							// then the pin protects later runs).
							const inWorkdir =
								realKey.startsWith(`${resolve(record.workdir)}/`) ||
								leafKey.startsWith(`${resolve(record.workdir)}/`);
							// F-11: a first-seen file inside an already-pinned
							// directory argument is an addition, not a new
							// trusted script — refuse it.
							{
								// F-57: walk ancestors of BOTH leaf and realpath
								// spellings — a symlink alias inside a pinned
								// dir must not bypass the pinned-dir check.
								let insidePinnedDir = false;
								for (const startKey of [leafKey, realKey]) {
									let anc = dirname(startKey);
									for (;;) {
										if (pinnedDirs.has(anc)) {
											insidePinnedDir = true;
											break;
										}
										const par = dirname(anc);
										if (par === anc) break;
										anc = par;
									}
								}
								if (insidePinnedDir && !pinnedDirs.has(leafKey) && !pinnedDirs.has(realKey)) {
									commandFingerprints = null;
									break;
								}
							}
							const trusted =
								inWorkdir ||
								(realKey === execRealPath
									? !anchoredWritableFile(execRealPath) &&
										!anchoredWritableDir(dirname(execRealPath))
									: // F-52: anchored first-use is allowed for a same-uid
										// non-writable (file + dir) external driver, instead of
										// being transport-refused solely for being anchored.
										// F-69: first-use trust is not a point-in-time mode test alone. Both modes require owner-inclusive non-writability (unanchored previously ignored the owner bit, so a 0644 same-uid file first-pinned); anchored mode also requires a different owner uid for file and dir, so forged bytes chmodded 0444/0555 by a same-uid survivor are never adopted as the trusted baseline.
										expectedHeadSha !== undefined
										? !anchoredWritableFile(fp.path) &&
											!anchoredWritableDir(dirname(realKey)) &&
											!ownerIsSameUid(fp.path) &&
											!ownerIsSameUid(dirname(realKey), false)
										: !anchoredWritableFile(fp.path) && !anchoredWritableDir(dirname(realKey)));
							if (!trusted) {
								commandFingerprints = null;
								break;
							}
							pendingCommandPins.set(leafKey, fp.stamp);
							if (realKey !== leafKey) pendingCommandPins.set(realKey, realStamp);
						}
					}
				}
			}
			// F3 gate: re-verify pristine state immediately before the
			// first spawn in this handle. The acquire-time check cannot
			// close the same-user survivor window between yield and
			// first run; this narrows it to the check-to-spawn gap
			// (residual same-user TOCTOU remains, as documented).
			// F-3: create the trusted HOME before verification so
			// plantedAncestor (which now checks live trusted homes)
			// covers the exact HOME trustedRunEnv will use, and
			// re-check it immediately before spawn below.
			// F-2/F-3: compare against the acquire-pinned fingerprint, so a
			// value-only rewrite or a per-worktree config.worktree plant
			// landing between acquire and run fails here (verifyPristine's
			// own baseline would otherwise re-baseline it).
			{
				const gateCommon = commonDirFor(record.source);
				if (
					gateCommon === null ||
					collectConfigIncludes(
						[join(gateCommon, "config"), join(gateCommon, "config.worktree")],
						undefined,
						false,
					) === null
				) {
					live.delete(record.slot);
					releaseRecord(record, true);
					throw new SandboxError(
						"transport",
						"runner worktree git configuration is unreadable or oversized; refusing to run in a tampered checkout",
					);
				}
			}
			if (configSnapshot(record.workdir, record.source) !== record.configFingerprint) {
				live.delete(record.slot);
				releaseRecord(record, true);
				throw new SandboxError(
					"transport",
					"runner worktree git configuration changed since acquire; refusing to run in a tampered checkout",
				);
			}
			// Gate 3: once this handle has completed a judged run, its
			// tree may carry that run's untracked step effects, so the
			// entry gate verifies tracked content only. The first
			// run's gate (completedJudgedRun still false) stays
			// strict, exactly like acquire.
			if (
				!verifyPristine(
					record.workdir,
					record.pinnedSha,
					record.source,
					record.plantsAtAcquire,
					record.completedJudgedRun,
					record.suiteRewrites,
				)
			) {
				live.delete(record.slot);
				releaseRecord(record, true);
				throw new SandboxError(
					"transport",
					"runner worktree is no longer pristine at the pinned commit; refusing to run in a tampered checkout",
				);
			}
			// F-6/F-1: build the neutralised pinned-git env BEFORE the
			// trusted HOME exists; a null driver listing or a .git layout
			// that no longer validates refuses the run unspawned.
			const overrides = driverOverrides(record.workdir);
			let pinnedGit = overrides === null ? null : pinnedGitEnv(record.workdir, record.source);
			// F-6: a null pair list (truncated/unsafe driver pair) refuses.
			const configPairs = overrides === null ? null : trustedConfigPairs(overrides);
			if (overrides === null || pinnedGit === null || configPairs === null) {
				live.delete(record.slot);
				releaseRecord(record, true);
				throw new SandboxError(
					"transport",
					"runner worktree git configuration is unsafe for a trusted spawn; refusing to run",
				);
			}
			const controller = new AbortController();
			record.inFlight.add(controller);
			// Proactively expire a run still in flight at lease end (no
			// sweep may happen meanwhile): re-arms if heartbeat extended.
			// F4: only durations cross between clocks. The timer delay
			// is the virtual remaining lease; on firing, checkNow comes
			// from ONE clock - the caller's function clock re-read, or
			// (numeric/static now) baseNow + wall elapsed since arming.
			// Virtual and wall epochs are never max()-mixed.
			let expiryTimer: ReturnType<typeof setTimeout> | undefined;
			// F-7: generation guard — every arm clears the previous
			// timer and bumps the generation; a stale callback (or one
			// racing a post-spawn clear) no-ops instead of deleting a
			// live record or leaking the overwritten timer.
			let expiryGeneration = 0;
			const clearExpiry = (): void => {
				expiryGeneration += 1;
				if (expiryTimer !== undefined) {
					clearTimeout(expiryTimer);
					expiryTimer = undefined;
				}
			};
			const armExpiry = (expiresAt: number, baseNow: number): void => {
				if (expiryTimer !== undefined) clearTimeout(expiryTimer);
				const generation = ++expiryGeneration;
				const remaining = expiresAt - baseNow;
				const armedAtWall = Date.now();
				const clockIsFunction = typeof runOptions.now === "function";
				expiryTimer = setTimeout(
					() => {
						if (generation !== expiryGeneration) return;
						expiryTimer = undefined;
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
						// F-13: a frozen function clock (checkNow === baseNow on
						// fire) must expire, not re-arm forever.
						if (
							live.get(record.slot) === record &&
							!record.killed &&
							checkNow < record.expiresAt &&
							checkNow !== baseNow
						) {
							armExpiry(record.expiresAt, checkNow);
							return;
						}
						clearExpiry();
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
				clearExpiry();
				armExpiry(expiresAt, baseNow);
			};
			record.expiryRearm.add(rearmExpiry);
			armExpiry(record.expiresAt, startNow);
			// F-1/F-3 final sync recheck with no await between it, the
			// trusted-HOME creation, and the spawn call below (the IIFE
			// runs synchronously to spawn()): ancestors and .git layout
			// are revalidated, then the per-run HOME is created fresh
			// and handed straight to spawn, so no verify-time window
			// exists for a survivor to plant into it or swap .git.
			const pinnedGitFinal = pinnedGitEnv(record.workdir, record.source);
			// F-2: create the trusted HOME BEFORE tamper fingerprints
			// are captured below. mkdtemp under tempRoot changes
			// tempRoot's mtime/ctime, so capturing first made every
			// successful run fail fingerprintsUnchanged; capturing
			// after also lets the fingerprints cover the HOME and its
			// .config (including transient create+delete plants).
			let trustedHome = "";
			try {
				trustedHome = makeTrustedHome();
			} catch (error) {
				record.expiryRearm.delete(rearmExpiry);
				clearExpiry();
				record.inFlight.delete(controller);
				throw new SandboxError(
					"transport",
					`runner trusted home creation failed: ${error instanceof Error ? error.message : "unknown error"}`,
				);
			}
			// F-3: fingerprint every file the spawn may consume,
			// before spawn; checked during and after the run.
			let tamperEntries: TreeEntry[] | null = null;
			try {
				tamperEntries = listTree(record.source, record.pinnedSha);
			} catch {
				tamperEntries = null;
			}
			const trackedPaths = new Set((tamperEntries ?? []).map((e) => e.path));
			let tamperFingerprints: FileFingerprint[] | null = null;
			// Suite-rewrite ruling (owner ruling, 2027-01-02): the
			// capture's path list and absent-ok set are retained so
			// a confirmation re-execution can be fingerprinted on
			// exactly the same surface as the run it attributes.
			let tamperRequiredPaths: string[] | null = null;
			let tamperAbsentOk: ReadonlySet<string> | null = null;
			let indexDigestAtSpawn: string | null = null;
			let indexStampAtSpawn: string | null = null;
			if (pinnedGitFinal !== null && tamperEntries !== null) {
				// F-1/F-6: recursively collect included configs, and
				// fingerprint parent dirs of every tracked file so a
				// create+delete plant in a tracked directory (whose
				// ctime moves even when file stamps restore) is caught.
				// Gate 3 rider: the in-workdir members of that parent
				// set are removed again before capture (see the gate-3
				// block at `required` below) - the create+delete plant
				// they caught is indistinguishable from an install
				// step's own effects, and the owner ruling accepts
				// that trade for in-workdir directories only.
				const commonDir = pinnedGitFinal.GIT_COMMON_DIR;
				const gitDir = pinnedGitFinal.GIT_DIR;
				const included = collectConfigIncludes(
					[join(commonDir, "config"), join(gitDir, "config.worktree")],
					trustedHome,
					false,
				);
				if (included !== null) {
					const optional = [
						join(commonDir, "config"),
						join(commonDir, "info", "attributes"),
						join(commonDir, "info", "exclude"),
						join(commonDir, "objects", "info", "commit-graph"),
						join(gitDir, "config.worktree"),
						...included,
						...included.map((p) => realpathOrResolve(p)),
					];
					const optSet = new Set(optional);
					for (const p of included) {
						optSet.add(dirname(p));
						const rp = realpathOrResolve(p);
						optSet.add(rp);
						optSet.add(dirname(rp));
					}
					optSet.add(join(commonDir, "info"));
					const workdirFiles = tamperEntries
						.filter((entry) => entry.mode !== "160000")
						.map((entry) => join(record.workdir, entry.path));
					const gitlinkDirs = tamperEntries
						.filter((entry) => entry.mode === "160000")
						.map((entry) => join(record.workdir, entry.path));
					const sourceFiles = tamperEntries
						.filter((entry) => entry.mode !== "160000")
						.map((entry) => join(record.source, entry.path));
					// F-4: fingerprint gitlink directory CONTENTS (workdir
					// and source) recursively, not only the gitlink dir
					// itself: a transient file created inside a gitlink
					// during the run and removed before post-run checks
					// (which only recheck emptiness) must still move a
					// stamp, since pinned git could read submodule
					// content in that window.
					const sourceGitlinkDirs = tamperEntries
						.filter((entry) => entry.mode === "160000")
						.map((entry) => join(record.source, entry.path));
					const gitlinkContents: string[] = [];
					for (const root0 of [...gitlinkDirs, ...sourceGitlinkDirs]) {
						const stack0: [string, number][] = [[root0, 0]];
						while (stack0.length > 0) {
							const [d0, dep0] = stack0.pop() as [string, number];
							if (dep0 > 64) continue;
							let names0: string[];
							try {
								names0 = readdirSync(d0);
							} catch {
								continue;
							}
							for (const n0 of names0) {
								const full0 = join(d0, n0);
								gitlinkContents.push(full0);
								try {
									const s0 = lstatSync(full0);
									if (s0.isDirectory() && !s0.isSymbolicLink()) stack0.push([full0, dep0 + 1]);
								} catch {
									/* raced: parent stamps catch */
								}
							}
						}
					}
					for (const p of [...sourceGitlinkDirs, ...gitlinkContents]) optSet.add(p);
					for (const p of sourceFiles) optSet.add(p);
					// F-1: absentOk must cover pinned source leaves' parent
					// dirs too — a deleted tracked file in a deleted subdir
					// stamps both absent instead of failing capture (null).
					for (const p of sourceFiles)
						for (const d of parentDirsDownTo(p, record.source)) optSet.add(d);
					const parents = new Set<string>([
						...workdirFiles.flatMap((p) => parentDirsDownTo(p, record.workdir)),
						...sourceFiles.flatMap((p) => parentDirsDownTo(p, record.source)),
						...parentDirsDownTo(join(commonDir, "info", "attributes"), commonDir),
						...parentDirsDownTo(join(gitDir, "config.worktree"), gitDir),
						gitDir,
						commonDir,
						join(commonDir, "worktrees"),
						...gitlinkDirs,
					]);
					// F-4/F-5: fingerprinted ancestors cover workdir, tempRoot AND the
					// source root (upward resolution climbs all three), so a
					// transient plant create+delete moves a dir ctime and is
					// caught post-run even if it evades the poll interval.
					for (const startAnc of [
						dirname(resolve(record.workdir)),
						tempRootReal,
						resolve(record.source),
					]) {
						let a = startAnc;
						for (;;) {
							if (a !== dirname(resolve(record.workdir))) parents.add(a);
							for (const n of ANCESTOR_PLANTS) optSet.add(join(a, n));
							const p = dirname(a);
							if (p === a) break;
							a = p;
						}
					}
					// F-4: fingerprint subdirectories of ancestor plant
					// dirs too, so creating+deleting a file deep inside a
					// plant moves a tracked subdir ctime at poll/post-run.
					for (const plantPath of [...optSet]) {
						if (!ANCESTOR_PLANTS.includes(basename(plantPath))) continue;
						let pst: ReturnType<typeof lstatSync>;
						try {
							pst = lstatSync(plantPath);
						} catch {
							continue;
						}
						if (!pst.isDirectory() && !pst.isSymbolicLink()) continue;
						if (pst.isSymbolicLink()) {
							try {
								if (!statSync(plantPath).isDirectory()) continue;
							} catch {
								continue;
							}
						}
						parents.add(plantPath);
						const stackDirs = [plantPath];
						while (stackDirs.length > 0) {
							// every subdir of a tolerated plant is fingerprinted, no arbitrary cap
							const d0 = stackDirs.pop() as string;
							let names0: string[];
							try {
								names0 = readdirSync(d0);
							} catch {
								continue;
							}
							for (const n0 of names0) {
								const sub = join(d0, n0);
								try {
									const ss = lstatSync(sub);
									if (ss.isDirectory() && !ss.isSymbolicLink()) {
										parents.add(sub);
										optSet.add(sub);
										stackDirs.push(sub);
									}
								} catch {
									/* raced: parent stamps catch */
								}
							}
						}
					}
					for (const dir of currentTrustedPath().split(":")) {
						if (dir.length === 0) continue;
						parents.add(dir);
						optSet.add(dir);
						optSet.add(join(dir, "git"));
					}
					// F-1: the index and its containing gitDir are NOT
					// raw-fingerprinted: a legitimate pinned-code
					// `git status`/`update-index --refresh` creates
					// index.lock and rename-replaces the index, moving
					// gitDir/index inode/mtime/ctime. Index integrity is
					// enforced by indexDigest over entries (stat-cache
					// ignored) at capture and at the pre-spawn gate;
					// since the index ruling (2027-01-02) the poll and
					// the post-run judgement no longer re-check it, and
					// the index file is not in the fingerprint set
					// either (see fpExclude and `required` below).
					const gitMeta: string[] = [
						join(commonDir, "refs"),
						join(commonDir, "objects"),
						join(commonDir, "packed-refs"),
						join(commonDir, "refs", "heads"),
						join(commonDir, "refs", "tags"),
					];
					try {
						for (const sub of readdirSync(join(commonDir, "objects")))
							gitMeta.push(join(commonDir, "objects", sub));
					} catch {
						/* absent objects dir is absentOk below */
					}
					for (const p of gitMeta) {
						optSet.add(p);
						optSet.add(dirname(p));
						for (const d of parentDirsDownTo(p, commonDir)) {
							optSet.add(d);
							parents.add(d);
						}
					}
					// F-2: fingerprint the trusted HOME, its .config, and
					// every plant name under them (absentOk unless present),
					// so a transient plant created+deleted in HOME during
					// the spawn moves a parent-dir ctime and is caught.
					const homePlants = [
						trustedHome,
						join(trustedHome, ".config"),
						...ANCESTOR_PLANTS.map((name) => join(trustedHome, name)),
						...ANCESTOR_PLANTS.map((name) => join(trustedHome, ".config", name)),
					];
					for (const p of homePlants) {
						optSet.add(p);
						parents.add(p);
					}
					// F-5: fingerprint loose-object files for the pinned
					// commit and every pinned blob/tree leaf OID (absentOk
					// when packed) plus their fanout dirs, so a loose
					// object shadowing a pinned OID during the spawn —
					// even restored before the post-run check — changes a
					// stamp (file ctime/presence or fanout-dir ctime).
					// The index is already in gitMeta above and likewise
					// fingerprinted (never excluded here).
					// F-5: fingerprint EVERY loose object file, pack
					// file, and loose ref file present at capture —
					// not only pinned OIDs — so rewriting a non-pinned
					// (subtree/pack/ref-reachable) object in place, or
					// creating+restoring one in a fanout dir (parent
					// dir stamps are also fingerprinted), fails.
					// Object-store ruling (2027-01-02): the objects/
					// and refs/ portions of this enumeration leave
					// the fingerprint set at the scoping below
					// (onStoreSurface).
					const looseObjects = [record.pinnedSha, ...tamperEntries.map((entry) => entry.oid)].map(
						(oid) => join(commonDir, "objects", oid.slice(0, 2), oid.slice(2)),
					);
					const enumFiles = (root0: string, depth: number): void => {
						if (depth > 8) return;
						let names: string[];
						try {
							names = readdirSync(root0);
						} catch {
							return;
						}
						for (const n of names) {
							const full = join(root0, n);
							try {
								const s3 = lstatSync(full);
								if (s3.isDirectory() && !s3.isSymbolicLink()) enumFiles(full, depth + 1);
								else if (s3.isFile()) looseObjects.push(full);
							} catch {
								/* raced removal: parent stamp catches */
							}
						}
					};
					enumFiles(join(commonDir, "objects"), 0);
					enumFiles(join(commonDir, "refs"), 0);
					for (const p of looseObjects) {
						optSet.add(p);
						optSet.add(dirname(p));
						parents.add(dirname(p));
					}
					// F-1: gitDir dir stamp and raw index stamp are
					// deliberately excluded (see parents note above);
					// a transient index.lock rename must not abort a
					// legitimate refresh. Forged entries change
					// indexDigest and are caught at poll/post-run.
					// F-4: check refresh result, then revalidate ls-files
					// stage/-v against the pinned tree before baselining
					// the digest — a forged index at capture fails here.
					const refreshRes = hostGit(["update-index", "--refresh"], record.workdir);
					let indexBaselineOk = !refreshRes.error && refreshRes.status === 0;
					if (!indexBaselineOk && !refreshRes.error && record.suiteRewrites.size > 0) {
						// Suite-rewrite ruling (owner ruling, 2027-01-02):
						// refresh exits non-zero ("needs update") for every
						// tracked file whose content differs from its index
						// entry - which is precisely the attributed state
						// of a suite-rewritten file, on every later run.
						// Accept the non-zero refresh only when every
						// reported path is an attributed rewrite on this
						// handle; the ls-files stage/flags validation
						// below still pins every index entry, attributed
						// or not, to the pinned tree, so a forged index
						// still fails here.
						const reported = String(refreshRes.stdout ?? "")
							.split("\n")
							.filter((l) => l.length > 0);
						indexBaselineOk =
							reported.length > 0 &&
							reported.every((l) => {
								const m = /^(.*): needs update$/.exec(l);
								return m !== null && record.suiteRewrites.has(m[1] as string);
							});
					}
					if (indexBaselineOk) {
						const stageNow = hostGitRecords(record.workdir, ["ls-files", "--stage", "-z"]);
						const flagsNow = hostGitRecords(record.workdir, ["ls-files", "-v", "-z"]);
						const normStage = (rs: string[] | null): string[] | null =>
							rs === null
								? null
								: rs
										.filter((r) => r.length > 0)
										.map((r) => (r.startsWith("100664 ") ? `100644 ${r.slice(7)}` : r));
						const sNow = normStage(stageNow);
						const fNow = flagsNow?.filter((r) => r.length > 0) ?? null;
						const expectedStage = tamperEntries.map(stageRecord);
						indexBaselineOk =
							sNow !== null &&
							fNow !== null &&
							[...sNow].sort().join("\0") === [...expectedStage].sort().join("\0") &&
							fNow.every((r) => r[0] === "H" && (r[1] === " " || r[1] === "\t")) &&
							[...fNow.map((r) => r.slice(2))].sort().join("\0") ===
								[...tamperEntries.map((e) => e.path)].sort().join("\0");
					}
					indexStampAtSpawn = indexBaselineOk ? indexStampFor(record.workdir) : null;
					if (indexBaselineOk && indexStampAtSpawn === null) indexBaselineOk = false;
					indexDigestAtSpawn = indexBaselineOk
						? indexDigest(join(gitDir, "index"), record.pinnedSha.length)
						: null;

					// Gate 3 (owner ruling, 2027-01-01): ancestor
					// directories INSIDE the workdir - the workdir root
					// included - leave the fingerprint set. Creating
					// node_modules/ or build output inside a tracked
					// directory moves those directories' stamps even
					// though no tracked file changed, which tripped
					// during/tamperFp for every install/build step.
					// Tracked files keep their own fingerprints
					// (workdirFiles above), so a mid-run write, delete,
					// or swap-and-restore of a tracked file still moves
					// its stamp or makes it absent and still trips the
					// judgement; git metadata, source-side, ancestor,
					// config, and index checks are untouched. Gitlink
					// dirs and everything under them stay fingerprinted:
					// pinned git can read submodule content mid-run.
					{
						const wdRoot = resolve(record.workdir);
						const gitlinkRoots = gitlinkDirs.map((p) => resolve(p));
						for (const p of [...parents]) {
							const rp = resolve(p);
							if (rp !== wdRoot && !rp.startsWith(`${wdRoot}/`)) continue;
							if (gitlinkRoots.some((g) => rp === g || rp.startsWith(`${g}/`))) continue;
							parents.delete(p);
						}
					}
					// Gate 3 extension (owner ruling, 2027-01-01 15:28):
					// the tracked-content scope applies to the whole
					// ctime fingerprint judgement, not only to the
					// in-workdir directories above. Pilot run 4 proved
					// the remaining during/tamperFp refusal came from
					// paths outside tracked working-tree content alone:
					// the host's own trusted-HOME directory, the
					// source's git admin files the host itself maintains
					// (.git/config, .git/info/attributes, .git/info,
					// config.worktree), and absent-path plant probes in
					// ancestor directories. Those leave the fingerprint
					// set here:
					// - The trusted-HOME directories themselves: the
					//   spawn's own caches and temp files live there by
					//   design (makeTrustedHome gives temp files a
					//   folder of their own inside it), so their stamps
					//   move on every real run. The plant probes under
					//   HOME/.config stay fingerprinted, and a plant
					//   that REMAINS in HOME at post-run still refuses
					//   via plantedAncestor, which lists live trusted
					//   homes - only the directory stamps leave.
					// - The git admin files below: their CONTENT stays
					//   verified by content checks that are not ctime
					//   fingerprints - configSnapshot pins the dangerous
					//   config keys/values visible from both config
					//   files (and any included config) and the post-run
					//   judgement re-checks it, and commonInputsSnapshot
					//   content-hashes info/exclude, info/attributes and
					//   the commit-graph inside verifyPristine. Only
					//   their stamps stop being fingerprinted, because
					//   the host's own git maintenance moves them.
					// - Ancestor directories and their plant probes:
					//   transient create+delete activity in an ancestor
					//   (the host's own temp scratch beside the workdir,
					//   the caller's RUNNER_TEMP files) moves those
					//   stamps without touching tracked content. A plant
					//   that REMAINS in an ancestor at post-run still
					//   refuses via plantedAncestor, a presence check,
					//   not a fingerprint.
					// Tracked content keeps full fingerprinting:
					// workdir files, source files, gitlink contents,
					// the index/HEAD/gitdir files, loose objects and
					// refs are all untouched below, and a mid-run write,
					// delete, or swap-and-restore of a tracked file
					// still trips the judgement.
					// Gate 3 directories (owner ruling, 2027-01-01
					// 18:12): the git admin DIRECTORIES themselves -
					// the source's commonDir and the worktree's gitDir,
					// as directory stamps - join the exclusion their
					// files already have. Pilot run 5 isolated the
					// last refusing path to the source .git directory's
					// own stamp: device, inode, mode and size identical,
					// only the time fields moved, under the host's own
					// git activity in the source (the judgement's own
					// verifyPristine spawns git there, and index-lock
					// create/delete inside either admin directory moves
					// its stamp). Only the two directory stamps leave:
					// everything INSIDE them stays exactly as verified
					// today - the index, HEAD, refs, objects and loose
					// files keep their fingerprints, and the area's
					// content/presence checks (commonInputsSnapshot,
					// configSnapshot, plantedAncestor, pinnedGitEnv)
					// are unchanged and still enforced at poll and
					// post-run.
					// Worktrees stamp ruling (owner ruling,
					// 2027-01-02 22:42, Decision card
					// widget-7e38f1d4974e): the common dir's
					// worktrees/ subdirectory stamp - the worktree
					// registry directory itself - joins this
					// exclusion family, as its parent directories
					// did under the gate 3 directories ruling
					// above. Pilot run 9's instrumented isolation
					// named this stamp the run's only mover:
					// substrate's host-smoke rehearsal executes a
					// real `git worktree add`, and under the
					// pinned GIT_DIR / GIT_COMMON_DIR step env the
					// registration lands in the shared common dir
					// mid-step, moving the registry directory's
					// stamp (the drill file the suite-rewrite
					// ruling scoped out was exonerated by the same
					// isolation - its movement was recorded as a
					// declared rewrite, and the poll's abort on
					// this stamp fired before attribution could
					// run). Only the registry directory's own
					// stamp leaves: the runner's own admin dir
					// (gitDir above) and its interior keep exactly
					// the verification they have today, and no
					// content check covered the registry before
					// this ruling either. The owner was offered
					// registry content verification instead and
					// chose the stamp exclusion.
					// Index ruling (owner ruling, 2027-01-02): the
					// worktree index file joins the exclusion. Pilot
					// run 6 cleared every other surface and isolated
					// the refusal to the index alone: an index ENTRY
					// changed during the plan's own test step
					// (indexDigest is an entry-set digest; the host's
					// own workdir git calls are read-only, so the
					// staging was the workload's), and the index
					// file's fingerprint, the indexStamp/indexDigest
					// rechecks, and verifyPristine's stage-record
					// equality all fired on it. The judgement now
					// excludes index staging by the plan's own
					// workload: the index file leaves `required`
					// below, and the poll and post-run indexStamp /
					// indexDigest rechecks are removed. What still
					// guards the index: the capture baseline in this
					// function (refresh + stage/flag equality against
					// the pinned tree, re-checked at the pre-spawn
					// gate below) runs before any workload, so a
					// forged or staged index refuses the run
					// unspawned; an unreadable index fails
					// verifyPristine closed in both modes, and an
					// index left structurally corrupt refuses at the
					// post-run judgement (the derived digest must
					// still parse - corruption is not staging); and
					// tracked content is verified by
					// direct blob hashing, never via the index. The
					// known trade, accepted by the ruling: a forged
					// index swapped in and restored inside one run is
					// no longer caught by the index file's own ctime
					// (the F-2 catch) - the same shape of trade the
					// gate-3 rulings accepted for directory stamps.
					// Membership in this set is exact-path only:
					// fingerprintPaths stamps a flat list of paths, and
					// removing a directory's own entry here never
					// touches the separate entries for its interior -
					// join(gitDir, "index") and the other interior
					// files keep their own entries in `required` below.
					// The objects/ and refs/ interiors are the exception
					// carved out by the object-store ruling immediately
					// below: their entries are filtered out of every
					// fingerprint set.
					// Object-store ruling (owner ruling, 2027-01-02):
					// the judgement
					// keys on the pinned tree's REACHABLE CONTENT, not
					// the object store's file stamps. Pilot run 7 cleared
					// every other surface and isolated the test step's
					// refusal to the source's shared object store - the
					// objects directory and fanout stamps, every loose
					// object and pack file, refs/remotes/origin - plus
					// the runner worktree's admin HEAD: the plan's own
					// test suite runs real git maintenance against the
					// repo under test (fetch --prune, gc), which rewrites
					// the store's layout without changing a byte of the
					// pinned commit's reachable content. That surface
					// leaves the fingerprint set here (onStoreSurface
					// below): every path under objects/, every path
					// under refs/ - heads, tags and remotes alike - and
					// packed-refs, the packed form of the same ref
					// bookkeeping (gc's pack-refs housekeeping moves
					// the refs/heads directory stamp the same way); no
					// ref value is ever resolved by the judgement,
					// which addresses
					// content by the pinned SHA alone. The worktree
					// admin HEAD stamp leaves `required` below, and
					// verifyPristine's tracked-content mode no longer
					// judges the HEAD pointer's value (see its header
					// comment). What still guards the store: every
					// tracked file is verified by direct blob hashing
					// against the pinned tree (listTree by SHA, per-entry
					// blob fetch), so changed blob, tree or commit
					// content at the pin still refuses; a structurally
					// corrupt store fails closed because its content no
					// longer reads; the config and common-inputs CONTENT
					// checks (configSnapshot, commonInputsSnapshot -
					// including the commit-graph hash) are unchanged;
					// and the pre-spawn capture baseline still runs
					// before any workload. The known trade, accepted by
					// the ruling: the F-5 stamp catches for the store
					// interior (a loose object shadowing a pinned OID,
					// created and restored inside one run) are no longer
					// caught by stamps - the gate-3 trade shape, one
					// level deeper.
					const fpExclude = new Set<string>([
						trustedHome,
						join(trustedHome, ".config"),
						join(commonDir, "config"),
						join(commonDir, "info", "attributes"),
						join(commonDir, "info", "exclude"),
						join(commonDir, "objects", "info", "commit-graph"),
						join(gitDir, "config.worktree"),
						join(commonDir, "info"),
						commonDir,
						realpathOrResolve(commonDir),
						gitDir,
						realpathOrResolve(gitDir),
						join(commonDir, "worktrees"),
						realpathOrResolve(join(commonDir, "worktrees")),
						join(gitDir, "index"),
						realpathOrResolve(join(gitDir, "index")),
						...included,
						...included.map((p) => realpathOrResolve(p)),
					]);
					const objectsRoot = join(commonDir, "objects");
					const objectsRootReal = realpathOrResolve(objectsRoot);
					const refsRoot = join(commonDir, "refs");
					const refsRootReal = realpathOrResolve(refsRoot);
					const packedRefsPath = join(commonDir, "packed-refs");
					const packedRefsReal = realpathOrResolve(packedRefsPath);
					const gitDirRealPrefix = `${realpathOrResolve(gitDir)}/`;
					const commonRealPrefix = `${realpathOrResolve(commonDir)}/`;
					const underStoreRoot = (p: string, raw: string, real: string): boolean => {
						if (p === raw || p.startsWith(`${raw}/`)) return true;
						const rp = realpathOrResolve(p);
						return rp === real || rp.startsWith(`${real}/`);
					};
					const onStoreSurface = (p: string): boolean => {
						if (p === packedRefsPath) return true;
						// PR #763 review F-4: the realpath-bearing checks
						// below run only for paths lexically under the git
						// dir at all. Store entries are enumerated from the
						// gitdir, so they always carry that prefix; the
						// workdir / temp entries that dominate the
						// fingerprint set never pay the syscall.
						if (
							!p.startsWith(`${gitDir}/`) &&
							!p.startsWith(gitDirRealPrefix) &&
							!p.startsWith(`${commonDir}/`) &&
							!p.startsWith(commonRealPrefix)
						)
							return false;
						return (
							realpathOrResolve(p) === packedRefsReal ||
							underStoreRoot(p, objectsRoot, objectsRootReal) ||
							underStoreRoot(p, refsRoot, refsRootReal)
						);
					};
					const optionalScoped = optional.filter((p) => !fpExclude.has(p) && !onStoreSurface(p));
					const homePlantsScoped = homePlants.filter((p) => !fpExclude.has(p));
					for (const p of fpExclude) {
						optSet.delete(p);
						parents.delete(p);
					}
					for (const p of [...optSet]) if (onStoreSurface(p)) optSet.delete(p);
					for (const p of [...parents]) if (onStoreSurface(p)) parents.delete(p);
					const gitMetaScoped = gitMeta.filter((p) => !onStoreSurface(p));
					const looseObjectsScoped = looseObjects.filter((p) => !onStoreSurface(p));
					{
						const srcRoot = realpathOrResolve(record.source);
						const commonRoot = realpathOrResolve(commonDir);
						const gitRoot = realpathOrResolve(gitDir);
						const insideKept = (rp: string): boolean =>
							rp === srcRoot ||
							rp.startsWith(`${srcRoot}/`) ||
							rp === commonRoot ||
							rp.startsWith(`${commonRoot}/`) ||
							rp === gitRoot ||
							rp.startsWith(`${gitRoot}/`);
						const ancestorDirs = new Set<string>();
						for (const startAnc of [
							dirname(realpathOrResolve(record.workdir)),
							tempRootReal,
							srcRoot,
						]) {
							let a = startAnc;
							for (;;) {
								ancestorDirs.add(a);
								const p = dirname(a);
								if (p === a) break;
								a = p;
							}
						}
						const plantProbes: string[] = [];
						for (const a of ancestorDirs)
							for (const n of ANCESTOR_PLANTS) plantProbes.push(join(a, n));
						const isPlantProbe = (rp: string): boolean =>
							plantProbes.some((pp) => rp === pp || rp.startsWith(`${pp}/`));
						for (const p of [...parents]) {
							const rp = realpathOrResolve(p);
							if (rp === srcRoot || insideKept(rp)) continue;
							if (ancestorDirs.has(rp) || isPlantProbe(rp)) parents.delete(p);
						}
						for (const p of [...optSet]) {
							const rp = realpathOrResolve(p);
							if (insideKept(rp)) continue;
							if (isPlantProbe(rp)) optSet.delete(p);
						}
					}
					// Index ruling (2027-01-02): the raw index no
					// longer stays fingerprinted - it leaves
					// `required` here, superseding the F-2 posture
					// this comment replaces (a swapped-in forged
					// index restored within one poll slice was caught
					// by the index file's own ctime, and the digest
					// and indexStamp were rechecked at poll and
					// post-run). Index staging by the plan's own
					// workload is excluded from the judgement; see
					// fpExclude above for what still guards the
					// index. The gitDir directory stamp itself
					// leaves the set under the gate-3 directories
					// ruling (see fpExclude above).
					const required = [
						join(record.workdir, ".git"),
						// Object-store ruling (2027-01-02): the worktree
						// admin HEAD stamp leaves the set (see fpExclude
						// above); its pointer value is not judged in
						// tracked-content mode (verifyPristine).
						join(gitDir, "commondir"),
						join(gitDir, "gitdir"),
						...optionalScoped,
						...[...optSet].filter((p) => !optional.includes(p)),
						...workdirFiles,
						...gitlinkDirs,
						...sourceGitlinkDirs,
						...gitlinkContents,
						...sourceFiles,
						...gitMetaScoped,
						...homePlantsScoped,
						...looseObjectsScoped,
						...parents,
					];
					// Parents of absent-optional included files may not
					// exist yet; they are absentOk like their files.
					for (const p of parents) {
						if (!existsSync(p)) optSet.add(p);
					}
					// F-1: plant/source check BEFORE capture, so a plant
					// landing before fingerprinting fails instead of
					// being baselined as clean; after capture only pure-fs
					// rechecks run before the synchronous spawn call.
					tamperFingerprints =
						!indexBaselineOk ||
						plantedAncestor(dirname(resolve(record.workdir)), record.plantsAtAcquire) ||
						sourcePlantsViolated(record.source, trackedPaths)
							? null
							: fingerprintPaths([...new Set(required)], optSet);
					tamperRequiredPaths = [...new Set(required)];
					tamperAbsentOk = optSet;
				}
			}
			// Suite-rewrite ruling (owner ruling, 2027-01-02):
			// this run's declared suite outputs, intersected with
			// the pinned tree's tracked non-gitlink entries. A
			// declaration naming anything else (untracked path,
			// gitlink, unsafe path) is inert: untracked step
			// effects are already tolerated in tracked-content
			// mode, and gitlink content stays fully judged.
			const declaredRewrites = new Set<string>();
			if (runOptions.suiteRewrites !== undefined && tamperEntries !== null) {
				const trackedNonGitlink = new Set(
					tamperEntries.filter((e) => e.mode !== "160000").map((e) => e.path),
				);
				for (const rewritePath of runOptions.suiteRewrites) {
					if (
						typeof rewritePath === "string" &&
						isSafeTreePath(rewritePath) &&
						trackedNonGitlink.has(rewritePath)
					)
						declaredRewrites.add(rewritePath);
				}
			}
			const declaredAbsPaths = new Set([...declaredRewrites].map((p) => join(record.workdir, p)));
			const declaredRelByAbs = new Map(
				[...declaredRewrites].map((p) => [join(record.workdir, p), p] as const),
			);
			// F-6: command fingerprints/pins were captured before any
			// hostGit in this run (above, right after liveValid); the
			// gate below revalidates them after update-index --refresh
			// and tamper capture, so a replacement in that window fails
			// instead of being baselined.
			if (
				commandFingerprints === null ||
				pinnedGitFinal === null ||
				tamperFingerprints === null ||
				JSON.stringify(pinnedGitEnv(record.workdir, record.source)) !==
					JSON.stringify(pinnedGitFinal) ||
				(indexDigestAtSpawn !== null &&
					pinnedGitFinal !== null &&
					indexDigest(join(pinnedGitFinal.GIT_DIR, "index"), record.pinnedSha.length) !==
						indexDigestAtSpawn) ||
				// Suite-rewrite ruling (owner ruling, 2027-01-02): the
				// previous run's fingerprint set is re-checked with the
				// handle's attributed suite rewrites partitioned out -
				// their stamps legitimately moved when the suite rewrote
				// them. Their CONTENT is still pinned, by the
				// verifyPristine gate immediately below, against the
				// attributed digests: an attributed path altered between
				// runs refuses there, and every other path refuses here.
				!tamperFingerprints.every((fp) => {
					const rel = relative(record.workdir, fp.path);
					return (
						(!rel.startsWith("..") && record.suiteRewrites.has(rel)) || fingerprintUnchangedOne(fp)
					);
				}) ||
				(commandFingerprints.length > 0 && !fingerprintsUnchanged(commandFingerprints)) ||
				plantedAncestor(dirname(resolve(record.workdir)), record.plantsAtAcquire) ||
				sourcePlantsViolated(record.source, trackedPaths) ||
				configSnapshot(record.workdir, record.source) !== record.configFingerprint
			) {
				disposeTrustedHome(trustedHome);
				record.expiryRearm.delete(rearmExpiry);
				clearExpiry();
				live.delete(record.slot);
				releaseRecord(record, true);
				throw new SandboxError(
					"transport",
					"runner worktree is no longer pristine at the pinned commit; refusing to run in a tampered checkout",
				);
			}
			// Tamper gate passed: commit this run's new command pins.
			for (const [k, v] of pendingCommandPins) commandPins.set(k, v);
			pinnedGit = pinnedGitFinal;
			const runPromise = (async (): Promise<ChildResult> => {
				try {
					return await spawn({
						cmd: [...cmd],
						cwd: record.workdir,
						env: trustedRunEnv(
							trustedHome,
							configPairs,
							pinnedGit,
							emptyTreeForOid(record.pinnedSha),
						),
						timeoutMs: runOptions.timeoutMs,
						signal: controller.signal,
						// F-1: child.ts CappedBuffer enforces these caps streaming
						// (never buffers past them); pass always so no path relies
						// on the child's internal defaults alone.
						maxStdoutBytes: maxBytes ?? 8 * 1024 * 1024,
						maxStderrBytes: maxBytes ?? 256 * 1024,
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
			// A kill, an expiry or a yield schedules the worktree's removal, which
			// waits for pending runs. The run stays pending until its verdict is
			// in: removing the tree under the checks below reads as tampering.
			const verdict = Promise.withResolvers<void>();
			record.pendingRuns.add(verdict.promise);
			try {
				let result!: ChildResult;
				let spawnError: unknown = null;
				// F-3: poll fingerprints while the spawn runs so a
				// transient swap-and-restore is caught (and aborted),
				// not only by end-state bytes after settle.
				// Suite-rewrite ruling (owner ruling, 2027-01-02): the
				// poll is parameterised over the fingerprint set and
				// the run's declared suite-output paths. A stamp
				// movement on a DECLARED path is recorded, not aborted
				// on: whether the suite itself produced it is decided
				// at the post-run judgement, by confirmation
				// re-execution. Every other stamp movement aborts
				// exactly as before, and the same poll serves the
				// confirmation re-execution itself.
				const pollSpawn = async (
					promise: Promise<ChildResult>,
					pollController: AbortController,
					fingerprints: FileFingerprint[],
					declaredAbs: ReadonlySet<string>,
				): Promise<{ hardTampered: boolean; movedDeclared: Set<string> }> => {
					let settled = false;
					void promise.then(
						() => {
							settled = true;
						},
						() => {
							settled = true;
						},
					);
					const movedDeclared = new Set<string>();
					let hardTampered = false;
					// F-12: scale the poll interval with fingerprint count so a
					// near-1M-entry tree is not re-lstat'd every 25ms (sync CPU
					// starving abort delivery); detection lag stays bounded by pollMs.
					// F-9: scale the FULL poll (all tamper fingerprints +
					// configSnapshot git spawns) with tree size up to 1s, so a
					// near-1M-entry tree cannot starve abort/timeout delivery
					// with synchronous work every 100ms. Cheap per-slice index
					// checks still run every <=25ms.
					const pollMs = Math.min(1000, Math.max(25, Math.ceil(fingerprints.length / 200)));
					// Index ruling (2027-01-02): the poll no longer checks
					// the index stamp or digest on any slice - a step's own
					// staging must not abort its run mid-flight.
					const pollSliceMs = Math.min(pollMs, 25);
					const fullEvery = Math.max(Math.ceil(pollMs / pollSliceMs), Math.ceil(250 / pollSliceMs));
					let pollSlice = 0;
					let tamperPollOffset = 0;
					let cmdPollOffset = 0;
					while (!settled) {
						await Promise.race([
							promise.then(
								() => undefined,
								() => undefined,
							),
							new Promise((resolveDelay) => setTimeout(resolveDelay, pollSliceMs)),
						]);
						if (!settled) {
							pollSlice += 1;
							const doFullPoll = pollSlice % fullEvery === 0;
							let pollTampered = false;
							try {
								// F-6: cheap checks every slice; the expensive full checks
								// (all tamper fingerprints, two git-config spawns in
								// configSnapshot, ancestor walks) only on doFullPoll, so
								// pollMs scaling actually bounds sync work per slice.
								if (!pollTampered) {
									const tEnd = Math.min(tamperPollOffset + 256, fingerprints.length);
									for (let i = tamperPollOffset; i < tEnd && !pollTampered; i += 1) {
										const fp = fingerprints[i] as FileFingerprint;
										if (!fingerprintUnchangedOne(fp)) {
											if (declaredAbs.has(fp.path)) movedDeclared.add(fp.path);
											else pollTampered = true;
										}
									}
									const tamperSweepDone = !pollTampered && tEnd >= fingerprints.length;
									tamperPollOffset = tamperSweepDone ? 0 : tEnd;
									if (
										!pollTampered &&
										commandFingerprints !== null &&
										commandFingerprints.length > 0
									) {
										const cEnd = Math.min(cmdPollOffset + 256, commandFingerprints.length);
										for (let i = cmdPollOffset; i < cEnd && !pollTampered; i += 1)
											if (!fingerprintUnchangedOne(commandFingerprints[i] as FileFingerprint))
												pollTampered = true;
										cmdPollOffset = cEnd >= commandFingerprints.length ? 0 : cEnd;
									}
									if (!pollTampered && tamperSweepDone)
										pollTampered = sourcePlantsViolated(record.source, trackedPaths);
								}
								if (!pollTampered && doFullPoll) {
									const ciSnapPoll = commonInputsSnapshot(record.source);
									const ciPinPoll = sharedPinnedCommonInputs.get(resolve(record.source));
									pollTampered =
										configSnapshot(record.workdir, record.source) !== record.configFingerprint ||
										plantedAncestor(dirname(resolve(record.workdir)), record.plantsAtAcquire) ||
										ciSnapPoll === null ||
										(ciPinPoll !== undefined && ciSnapPoll !== ciPinPoll) ||
										(expectedHeadSha !== undefined && !anchoredCommonInputsInert(record.source));
								}
							} catch {
								pollTampered = true; // a throwing check must never bypass the tamper judgement below
							}
							if (pollTampered) {
								hardTampered = true;
								pollController.abort();
							}
						}
					}
					return { hardTampered, movedDeclared };
				};
				const mainPoll = await pollSpawn(
					runPromise,
					controller,
					tamperFingerprints,
					declaredAbsPaths,
				);
				const tamperDuringRun = mainPoll.hardTampered;
				const pollMovedDeclared = mainPoll.movedDeclared;
				try {
					result = await runPromise;
				} catch (error) {
					spawnError = error;
				}
				record.expiryRearm.delete(rearmExpiry);
				clearExpiry();
				// F-5: recheck BEFORE disposing the trusted HOME, exactly
				// once; verifyPristine/plantedAncestor must see the HOME
				// actually used during the spawn, not an already-wiped dir.
				// F-2: tamper evidence is judged even when the run was
				// aborted (kill/expiry/timer race): a tampered+restored
				// file changes ctime fingerprints regardless of who
				// aborted, and must throw instead of returning a
				// null-exit result a caller could read as a verdict.
				// An untouched killed run still passes every check here
				// and returns exitCode null below.
				// F-4: judge tamper evidence even on timedOut runs; a
				// spawn that tampers then times out must throw, not
				// return a verdict-shaped result from forged state.
				// Suite-rewrite confirmation (owner ruling,
				// 2027-01-02): re-execute the identical command in
				// the same worktree under the same poll discipline
				// and report the declared paths whose stamps the
				// re-execution demonstrably moved. A declared
				// change the suite does not reproduce was not
				// produced by the suite - an outside writer inside
				// the first window does not repeat here - so it
				// stays tampering. Any hard tamper term during the
				// confirmation, a spawn failure or timeout, or an
				// unfingerprintable tree fails the confirmation
				// closed (null). The confirmation's exit code and
				// output are discarded: the verdict is the first
				// run's; this pass only attributes. It runs at
				// most once per run, and only when the post-run
				// judgement has already confined the failure to
				// declared content that moved during the run.
				const confirmSuiteRewrites = async (): Promise<Set<string> | null> => {
					if (tamperRequiredPaths === null || tamperAbsentOk === null) return null;
					const confirmFingerprints = fingerprintPaths(tamperRequiredPaths, tamperAbsentOk);
					if (confirmFingerprints === null) return null;
					const confirmController = new AbortController();
					record.inFlight.add(confirmController);
					let confirmHome = "";
					try {
						confirmHome = makeTrustedHome();
						const confirmPromise = (async (): Promise<ChildResult> => {
							try {
								return await spawn({
									cmd: [...cmd],
									cwd: record.workdir,
									env: trustedRunEnv(
										confirmHome,
										configPairs,
										pinnedGit,
										emptyTreeForOid(record.pinnedSha),
									),
									timeoutMs: runOptions.timeoutMs,
									signal: confirmController.signal,
									maxStdoutBytes: maxBytes ?? 8 * 1024 * 1024,
									maxStderrBytes: maxBytes ?? 256 * 1024,
								});
							} catch (error) {
								throw new SandboxError(
									"transport",
									`runner confirmation spawn failed: ${error instanceof Error ? error.message : "unknown error"}`,
								);
							}
						})();
						const confirmPoll = await pollSpawn(
							confirmPromise,
							confirmController,
							confirmFingerprints,
							declaredAbsPaths,
						);
						let confirmResult: ChildResult | null = null;
						try {
							confirmResult = await confirmPromise;
						} catch {
							return null;
						}
						if (confirmResult.timedOut || confirmPoll.hardTampered) return null;
						const moved = new Set<string>();
						for (const abs of confirmPoll.movedDeclared) {
							const rel = declaredRelByAbs.get(abs);
							if (rel !== undefined) moved.add(rel);
						}
						// End-state sweep: a declared write the poll
						// slices could not observe (written and rewritten
						// inside one slice) still moves the path's end
						// stamp against the confirmation capture.
						for (const fp of confirmFingerprints) {
							if (!declaredAbsPaths.has(fp.path)) continue;
							if (!fingerprintUnchangedOne(fp)) {
								const rel = declaredRelByAbs.get(fp.path);
								if (rel !== undefined) moved.add(rel);
							}
						}
						return moved;
					} catch {
						return null;
					} finally {
						record.inFlight.delete(confirmController);
						if (confirmHome.length > 0) disposeTrustedHome(confirmHome);
					}
				};
				let tampered = false;
				// Suite-rewrite ruling (owner ruling, 2027-01-02):
				// rewrites this run is attributed with, disclosed on
				// the result; stays empty unless attribution completes.
				let attributedRewrites: SuiteRewriteRecord[] = [];
				try {
					// Every judgement term EXCEPT the two a declared
					// suite rewrite can move: declared paths' tamper
					// fingerprints (partitioned out here) and
					// verifyPristine's per-entry content check for
					// those paths (re-run with candidate overrides
					// below). A failure anywhere else is hard
					// tampering and no attribution is attempted - the
					// confirmation must never launder a hard term.
					const hardTampered =
						tamperDuringRun ||
						(commandFingerprints !== null &&
							commandFingerprints.length > 0 &&
							!fingerprintsUnchanged(commandFingerprints)) ||
						tamperFingerprints.some(
							(fp) => !declaredAbsPaths.has(fp.path) && !fingerprintUnchangedOne(fp),
						) ||
						configSnapshot(record.workdir, record.source) !== record.configFingerprint ||
						plantedAncestor(dirname(resolve(record.workdir)), record.plantsAtAcquire) ||
						sourcePlantsViolated(record.source, trackedPaths) ||
						pinnedGitEnv(record.workdir, record.source) === null ||
						// Index ruling carve-out: the digest's VALUE is
						// no longer judged (staging changes it), but an
						// index left structurally corrupt - the derived
						// digest no longer parses - still refuses.
						// Corruption is not staging (F-5).
						(indexDigestAtSpawn !== null &&
							pinnedGitFinal !== null &&
							indexDigest(
								join(pinnedGitFinal.GIT_DIR, "index"),
								record.pinnedSha.length,
							).startsWith("bad:"));
					// Declared paths whose stamp moved during this
					// run (poll-observed, or end-state against the
					// capture): the only paths attribution may excuse.
					const movedRel = new Set<string>();
					for (const abs of pollMovedDeclared) {
						const rel = declaredRelByAbs.get(abs);
						if (rel !== undefined) movedRel.add(rel);
					}
					for (const fp of tamperFingerprints) {
						if (!declaredAbsPaths.has(fp.path)) continue;
						if (!fingerprintUnchangedOne(fp)) {
							const rel = declaredRelByAbs.get(fp.path);
							if (rel !== undefined) movedRel.add(rel);
						}
					}
					// Gate 3: the post-run judgement always verifies
					// tracked content only - the run's own untracked
					// step effects are not tampering.
					// Index ruling (2027-01-02): the judgement also
					// no longer re-checks the index stamp/digest
					// here - index staging by the plan's own workload
					// (pilot run 6's last refusing surface) is
					// excluded. The index was baselined against the
					// pinned tree at capture and re-checked at the
					// pre-spawn gate, before any workload ran.
					// Suite-rewrite ruling (2027-01-02): rewrites
					// attributed on earlier runs of this handle are
					// the expected state here, via the overrides.
					let pristine = verifyPristine(
						record.workdir,
						record.pinnedSha,
						record.source,
						record.plantsAtAcquire,
						true,
						record.suiteRewrites,
					);
					if (
						!hardTampered &&
						declaredRewrites.size > 0 &&
						spawnError === null &&
						!result.timedOut &&
						!controller.signal.aborted &&
						(!pristine || movedRel.size > 0)
					) {
						// The pristine failure (or a declared stamp
						// movement with pristine content) may be
						// nothing but this step's declared suite
						// outputs. Attribution is possible only when
						// every content difference is a declared path
						// that moved during this run, and
						// verifyPristine passes with those contents as
						// the expectation - which also proves no
						// undeclared path differs.
						const diffs = pristine
							? new Map<string, { entry: TreeEntry; current: string }>()
							: workdirContentDiffs(
									record.workdir,
									record.pinnedSha,
									record.source,
									record.suiteRewrites,
								);
						let confined =
							diffs !== null &&
							[...diffs.keys()].every((p) => declaredRewrites.has(p) && movedRel.has(p));
						const candidateOverrides = new Map(record.suiteRewrites);
						if (confined && !pristine && diffs !== null) {
							for (const [p, d] of diffs) candidateOverrides.set(p, d.current);
							confined = verifyPristine(
								record.workdir,
								record.pinnedSha,
								record.source,
								record.plantsAtAcquire,
								true,
								candidateOverrides,
							);
						}
						if (confined) {
							const confirmed = await confirmSuiteRewrites();
							if (confirmed !== null && [...movedRel].every((p) => confirmed.has(p))) {
								if (!pristine && diffs !== null) {
									attributedRewrites = [...diffs.entries()].map(([p, d]) => ({
										path: p,
										pinnedOid: d.entry.oid,
										finalDigest: d.current,
									}));
									// The confirmation re-executed the
									// suite in this same worktree, so
									// the expected state later runs
									// judge against is what it left
									// behind: re-derive the attributed
									// paths' current state (a path the
									// confirmation restored to the
									// pinned bytes drops its override).
									record.suiteRewrites = candidateOverrides;
									const settled = workdirContentDiffs(
										record.workdir,
										record.pinnedSha,
										record.source,
										undefined,
									);
									if (settled !== null) {
										for (const p of diffs.keys()) {
											const now = settled.get(p);
											if (now !== undefined) record.suiteRewrites.set(p, now.current);
											else record.suiteRewrites.delete(p);
										}
										// The disclosure names the settled state too:
										// what the worktree actually carries once the
										// run (confirmation included) is done.
										for (const rec of attributedRewrites) {
											const settledDigest = record.suiteRewrites.get(rec.path);
											if (settledDigest !== undefined) rec.finalDigest = settledDigest;
										}
									}
								}
								pristine = true;
							}
						}
					}
					tampered = hardTampered || !pristine;
				} catch {
					tampered = true; // fail closed: a throwing check burns the handle, never recaptures on retry
				}
				try {
					disposeTrustedHome(trustedHome);
				} catch {
					/* judgement already made; disposal must not bypass the burn below */
				}
				// Burned on every rejection path: tampered, or spawn rejected after poll set tamperDuringRun.
				if (tampered || (spawnError !== null && tamperDuringRun)) {
					live.delete(record.slot);
					releaseRecord(record, true);
					throw new SandboxError(
						"transport",
						"runner worktree was tampered with during the run; refusing to return its result as the verdict",
					);
				}
				if (spawnError !== null) throw spawnError;
				// Gate 3: the judgement passed and this run returns
				// normally, so the handle is now a judged handle -
				// later entry gates verify tracked content only.
				record.completedJudgedRun = true;
				return {
					// A run ended by kill has no exit code of its own, whatever
					// the shell of the child reported while being terminated.
					exitCode: controller.signal.aborted ? null : result.code,
					stdout: maxBytes === undefined ? result.stdout : truncateByBytes(result.stdout, maxBytes),
					stderr: maxBytes === undefined ? result.stderr : truncateByBytes(result.stderr, maxBytes),
					timedOut: result.timedOut,
					// Suite-rewrite ruling (owner ruling, 2027-01-02): attributed
					// suite rewrites are disclosed, never silent; the field is
					// absent when nothing was attributed, keeping the result
					// shape of clean runs exactly as before.
					...(attributedRewrites.length > 0 ? { suiteRewrites: attributedRewrites } : {}),
				};
			} finally {
				record.pendingRuns.delete(verdict.promise);
				verdict.resolve();
			}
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
/**
 * The merged-index line `git ls-files --stage` prints for a pinned entry. The
 * stage field is part of it, so an unmerged entry (stage 1-3) never matches.
 */
function stageRecord(entry: { mode: string; oid: string; path: string }): string {
	return `${entry.mode} ${entry.oid} 0\t${entry.path}`;
}
