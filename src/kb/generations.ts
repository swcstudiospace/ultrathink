// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Incremental KB generations (KB incremental-upgrade programme, Phase B).
 *
 * A *generation* is one immutable index DB bundle plus a JSON manifest; a
 * pointer file (`generations.json` in the KB generations dir) names the
 * current generation and retains the history. `bootstrap` runs the existing
 * full builder (`buildUnifiedIndex`) once to create generation 0. `apply`
 * chains one commit range onto the current generation: it derives the changed
 * set from `git diff --name-status -M base..head` (or takes an explicit set),
 * then - on a scratch copy of the current bundle, with every write inside ONE
 * transaction - deletes each changed file's rows by path and re-indexes it
 * through the SAME per-file indexer the full builder uses (`indexOneFile` in
 * `./code-index.ts`). Unchanged files keep their rows and their embeddings:
 * no TEI call is made for them. Any failure rolls the transaction back and
 * discards the scratch; the current generation is never mutated in place.
 *
 * Base chaining is enforced: apply refuses unless the current generation's
 * head_sha equals the caller's baseSha (`WrongBaseError`, no writes). When the
 * changed set is large relative to the corpus (over `oversizeFraction` of all
 * indexed files, default 0.35) apply escalates to a full build and records
 * that in the manifest instead of pretending an incremental happened.
 *
 * Locking: the updater takes its own lock file beside the pointer. A lock
 * whose PID is dead is reclaimed and the reclaim is recorded as a lockEvent in
 * the manifest - the designed answer to a wedged builder lock. A lock held by
 * a live PID refuses (`GenerationLockError`).
 *
 * No model calls exist here beyond the injected `EmbedClient` (the existing
 * local TEI embeddings client); nothing in this module calls a chat LLM.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	buildUnifiedIndex,
	containedRepoPath,
	contentHashOf,
	deleteIndexedFile,
	indexOneFile,
	insertIndexedFile,
	KB_BUILDER_VERSION,
	migrateIndexDb,
	openIndexDb,
	stampKbProvenance,
	upsertKbFile,
	walkRepoSource,
	type IndexedFile,
} from "./code-index.ts";
import type { EmbedClient } from "./embed.ts";

/** Default oversize threshold: a changed set over this fraction of indexed files escalates. */
const DEFAULT_OVERSIZE_FRACTION = 0.35;
/** Bundles retained: the current generation plus this many predecessors. */
const RETAINED_GENERATIONS = 5;

/** One changed file in a generation's changed set. `R` carries `oldPath`. */
export interface ChangedFile {
	path: string;
	status: "A" | "M" | "D" | "R" | "T";
	oldPath?: string;
}

/** A lock-file event recorded into the manifest that observed it. */
interface LockEvent {
	type: string;
	pid?: number;
	at: string;
}

/** The fixed manifest contract; other programme units build against this shape. */
export interface GenerationManifest {
	repo: string;
	generation: number;
	parentGeneration: number;
	baseSha: string;
	headSha: string;
	builderVersion: string;
	createdAt: string;
	changedSet: ChangedFile[];
	counts: {
		filesBefore: number;
		filesAfter: number;
		chunksBefore: number;
		chunksAfter: number;
	};
	dbSha256: string;
	embeddingsPending: 0;
	escalatedToFullBuild: boolean;
	escalationReason: string | null;
	lockEvents: LockEvent[];
}

/** One generation's entry in the pointer history. */
interface GenerationPointerEntry {
	generation: number;
	headSha: string;
	bundleFile: string;
	sha256: string;
	manifestFile: string;
	pruned?: boolean;
}

/** The fixed pointer contract: names the current generation and retains history. */
export interface GenerationPointer {
	repo: string;
	currentGeneration: number;
	headSha: string;
	updatedAt: string;
	generations: GenerationPointerEntry[];
}

/** Injected dependencies for bootstrap/apply (embed client is the only model seam). */
export interface GenerationDeps {
	embed: EmbedClient;
	now?: () => Date;
	pid?: number;
	/** `org/name` recorded in manifests/pointer; derived from the git remote when omitted. */
	repo?: string;
	builderVersion?: string;
	batchSize?: number;
}

/** Apply refused: the current generation's head_sha is not the caller's baseSha. No writes happened. */
export class WrongBaseError extends Error {
	readonly expectedBase: string;
	readonly actualHead: string;
	constructor(expectedBase: string, actualHead: string) {
		super(
			`kb generation apply refused (wrong base): current generation head is ${actualHead || "<none>"}, ` +
				`but base ${expectedBase} was given; chain the apply onto the current head or re-bootstrap`,
		);
		this.name = "WrongBaseError";
		this.expectedBase = expectedBase;
		this.actualHead = actualHead;
	}
}

/** A live process holds the generations lock. */
export class GenerationLockError extends Error {
	readonly lockPath: string;
	readonly holderPid: number | null;
	constructor(lockPath: string, holderPid: number | null) {
		super(
			`kb generations update already in progress (lock ${lockPath} held by pid ${holderPid ?? "unknown"})`,
		);
		this.name = "GenerationLockError";
		this.lockPath = lockPath;
		this.holderPid = holderPid;
	}
}

/** Generic generations failure (missing pointer, unreadable bundle, integrity mismatch). */
export class GenerationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GenerationError";
	}
}

function generationsDir(dir: string): string {
	return join(resolve(dir), "generations");
}

function pointerPath(dir: string): string {
	return join(resolve(dir), "generations.json");
}

function bundleFileName(generation: number): string {
	return `gen-${generation}.db`;
}

function manifestFileName(generation: number): string {
	return `gen-${generation}.manifest.json`;
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeJsonAtomic(path: string, value: unknown): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(tmp, path);
}

const HEX40 = /^[0-9a-fA-F]{40}$/;

/**
 * Reads the pointer file, or null when no generations exist in `dir` yet - or
 * when the pointer is corrupt: every entry must carry a 40-hex headSha and
 * canonical bundle/manifest names, generations must be unique and strictly
 * increasing, the current generation entry must exist, and its headSha must
 * match the pointer headSha (all SHAs normalised to lowercase on return).
 */
export function readGenerationPointer(dir: string): GenerationPointer | null {
	try {
		const parsed = JSON.parse(readFileSync(pointerPath(dir), "utf8")) as GenerationPointer;
		if (
			typeof parsed.repo !== "string" ||
			typeof parsed.currentGeneration !== "number" ||
			!Number.isInteger(parsed.currentGeneration) ||
			parsed.currentGeneration < 0 ||
			typeof parsed.headSha !== "string" ||
			!HEX40.test(parsed.headSha) ||
			!Array.isArray(parsed.generations) ||
			parsed.generations.length === 0
		) {
			return null;
		}
		let previous = -1;
		for (const entry of parsed.generations) {
			if (
				typeof entry !== "object" ||
				entry === null ||
				typeof entry.generation !== "number" ||
				!Number.isInteger(entry.generation) ||
				entry.generation < 0 ||
				entry.generation <= previous ||
				typeof entry.headSha !== "string" ||
				!HEX40.test(entry.headSha) ||
				typeof entry.sha256 !== "string" ||
				entry.bundleFile !== bundleFileName(entry.generation) ||
				entry.manifestFile !== manifestFileName(entry.generation)
			) {
				return null;
			}
			previous = entry.generation;
			entry.headSha = entry.headSha.toLowerCase();
		}
		parsed.headSha = parsed.headSha.toLowerCase();
		const current = parsed.generations.find(
			(e) => e.generation === parsed.currentGeneration,
		);
		if (current === undefined || current.headSha !== parsed.headSha) return null;
		return parsed;
	} catch {
		return null;
	}
}

function gitOut(repoRoot: string, args: string[]): string {
	// Hardened against an untrusted extracted checkout: repo config must not
	// be able to run code (fsmonitor/pager/hooks/includes) with our rights.
	return execFileSync(
		"git",
		[
			"--no-pager",
			"-c", "core.fsmonitor=",
			"-c", "core.pager=cat",
			"-c", "core.hooksPath=/dev/null",
			"-c", "protocol.allow=never",
			"-c", `safe.directory=${resolve(repoRoot)}`,
			"-C", repoRoot,
			...args,
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_SYSTEM: "/dev/null",
				GIT_CONFIG_COUNT: "0",
				GIT_CONFIG_PARAMETERS: "",
				GIT_TERMINAL_PROMPT: "0",
			},
		},
	);
}

function gitHeadSha(repoRoot: string): string {
	try {
		const sha = gitOut(repoRoot, ["rev-parse", "HEAD"]).trim();
		return HEX40.test(sha) ? sha.toLowerCase() : "";
	} catch {
		return "";
	}
}

/** Normalises a caller SHA (any case, full or short git-abbreviated) to full lowercase; "" when unresolvable. */
function normalizeShaArg(repoRoot: string, sha: string): string {
	if (HEX40.test(sha)) return sha.toLowerCase();
	if (/^[0-9a-fA-F]{4,39}$/.test(sha)) {
		try {
			const full = gitOut(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`]).trim();
			return HEX40.test(full) ? full.toLowerCase() : "";
		} catch {
			return "";
		}
	}
	return "";
}

/** Fails unless `repoRoot` is a clean git checkout exactly at `headSha`. */
function assertCheckoutAtHead(repoRoot: string, headSha: string): void {
	const treeHead = gitHeadSha(repoRoot);
	if (treeHead === "")
		throw new GenerationError(
			`repoRoot ${repoRoot} is not a git checkout (rev-parse HEAD failed); cannot verify it is at headSha ${headSha}`,
		);
	if (treeHead !== headSha)
		throw new GenerationError(
			`repoRoot ${repoRoot} is at ${treeHead}, not headSha ${headSha}; check out the head commit before applying`,
		);
	let status: string;
	try {
		status = gitOut(repoRoot, ["status", "--porcelain"]);
	} catch {
		throw new GenerationError(`repoRoot ${repoRoot} is not a clean git checkout; cannot verify working tree`);
	}
	if (status.trim() !== "")
		throw new GenerationError(
			`repoRoot ${repoRoot} has a dirty working tree; commit or stash changes before applying`,
		);
}

/** Checkpoints the WAL into the main DB file, failing when the checkpoint is busy. */
function walCheckpointTruncate(db: Database): void {
	const row = db
		.query<{ busy: number; log: number; checkpointed: number }, []>(
			"PRAGMA wal_checkpoint(TRUNCATE)",
		)
		.get();
	if (row !== null && row !== undefined && row.busy !== 0)
		throw new GenerationError("wal_checkpoint(TRUNCATE) was busy; refusing to copy a partial bundle");
}

/** Best-effort `org/name` from the repo's origin remote; "" when unavailable. */
function deriveRepoSlug(repoRoot: string): string {
	try {
		const url = gitOut(repoRoot, ["remote", "get-url", "origin"]).trim();
		const match = /([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(url);
		if (match) return `${match[1]}/${match[2]}`;
	} catch {
		// No remote: fall through to the directory name.
	}
	return basename(resolve(repoRoot));
}

/**
 * Derives the changed set for `baseSha..headSha` from
 * `git diff --name-status -M`. Renames surface as one `R` entry carrying
 * `oldPath`; copies (not requested) would surface as adds of the new path.
 * This is range-diff based, so merge, squash, and rebase histories all reduce
 * to the same tree difference.
 */
export function deriveChangedSet(
	repoRoot: string,
	baseSha: string,
	headSha: string,
): ChangedFile[] {
	const raw = gitOut(repoRoot, ["diff", "--name-status", "-z", "-M", `${baseSha}..${headSha}`]);
	const out: ChangedFile[] = [];
	// With -z the stream is NUL-separated fields: STATUS, PATH[, PATH] per
	// entry (renames/copies carry both paths). Parse that field stream
	// directly - a tab only appears inside a filename here, never as a
	// status/path separator - so paths containing tabs/spaces stay intact.
	const tokens = raw.split("\0");
	for (let i = 0; i < tokens.length; i += 1) {
		const statusToken = tokens[i] as string;
		if (statusToken === "") continue;
		const match = /^([AMDRCT])\d*(?:\t(.*))?$/.exec(statusToken);
		if (match === null) continue;
		const letter = match[1] as string;
		const paths: string[] = match[2] !== undefined ? [match[2]] : [];
		const needed = letter === "R" || letter === "C" ? 2 : 1;
		while (paths.length < needed && i + 1 < tokens.length) {
			i += 1;
			paths.push(tokens[i] as string);
		}
		if (paths.length < needed || paths.some((p) => p === "")) continue;
		if (letter === "R") {
			out.push({ path: paths[1] as string, status: "R", oldPath: paths[0] as string });
		} else if (letter === "A" || letter === "M" || letter === "D" || letter === "T") {
			out.push({ path: paths[0] as string, status: letter });
		} else if (letter === "C") {
			out.push({ path: paths[1] as string, status: "A" });
		}
	}
	out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return out;
}

interface HeldLock {
	events: LockEvent[];
	release: () => void;
}

/**
 * Takes the generations lock beside the pointer. A lock whose PID is dead (or
 * unreadable, or our own PID - a same-process leftover) is reclaimed and the
 * reclaim recorded; a lock held by a live foreign PID throws.
 */
function acquireLock(dir: string, pid: number, now: () => Date): HeldLock {
	mkdirSync(resolve(dir), { recursive: true });
	const lockPath = join(resolve(dir), "generations.lock");
	const events: LockEvent[] = [];
	const tryCreate = (): number | null => {
		try {
			return openSync(lockPath, "wx");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return null;
			throw error;
		}
	};
	let fd = tryCreate();
	if (fd === null) {
		let holderPid: number | null = null;
		try {
			const match = /pid=(\d+)/.exec(readFileSync(lockPath, "utf8"));
			holderPid = match ? Number(match[1]) : null;
		} catch {
			holderPid = null;
		}
		let alive = false;
		if (holderPid !== null && holderPid !== pid) {
			try {
				process.kill(holderPid, 0);
				alive = true;
			} catch {
				alive = false;
			}
		}
		if (alive) throw new GenerationLockError(lockPath, holderPid);
		rmSync(lockPath, { force: true });
		events.push({
			type: "stale-lock-reclaimed",
			...(holderPid !== null ? { pid: holderPid } : {}),
			at: now().toISOString(),
		});
		fd = tryCreate();
		if (fd === null) throw new GenerationLockError(lockPath, holderPid);
	}
	try {
		writeSync(fd, `pid=${pid} startedAt=${now().toISOString()}\n`);
	} catch {
		// Lock is held regardless; holder info is best-effort.
	}
	events.push({ type: "lock-acquired", pid, at: now().toISOString() });
	return {
		events,
		release: () => {
			try {
				closeSync(fd);
			} catch {
				// Already closed; still unlink below.
			}
			rmSync(lockPath, { force: true });
		},
	};
}

function countRows(db: Database, table: "chunks" | "kb_files"): number {
	const row = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
	return row?.n ?? 0;
}

function setMeta(db: Database, key: string, value: string): void {
	db.query(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(key, value);
}

/** Keeps the current bundle plus RETAINED_GENERATIONS predecessors; older bundles are pruned. */
function prunePointer(pointer: GenerationPointer, dir: string): void {
	const keepFrom = pointer.currentGeneration - RETAINED_GENERATIONS;
	for (const entry of pointer.generations) {
		if (entry.generation < keepFrom && entry.pruned !== true) {
			rmSync(join(generationsDir(dir), entry.bundleFile), { force: true });
			entry.pruned = true;
		}
	}
}

function recordGeneration(
	dir: string,
	pointer: GenerationPointer | null,
	manifest: GenerationManifest,
	bundlePath: string,
): GenerationPointer {
	const entry: GenerationPointerEntry = {
		generation: manifest.generation,
		headSha: manifest.headSha,
		bundleFile: bundleFileName(manifest.generation),
		sha256: sha256File(bundlePath),
		manifestFile: manifestFileName(manifest.generation),
	};
	const next: GenerationPointer = {
		repo: manifest.repo,
		currentGeneration: manifest.generation,
		headSha: manifest.headSha,
		updatedAt: manifest.createdAt,
		// Replace any pre-existing entry for this generation (never duplicate).
		generations: [...(pointer?.generations ?? []).filter((e) => e.generation !== entry.generation), entry].sort(
			(a, b) => a.generation - b.generation,
		),
	};
	manifest.dbSha256 = entry.sha256;
	writeJsonAtomic(join(generationsDir(dir), entry.manifestFile), manifest);
	prunePointer(next, dir);
	writeJsonAtomic(pointerPath(dir), next);
	return next;
}

/**
 * Generation 0: a full `buildUnifiedIndex` into a fresh bundle, plus manifest
 * and pointer. The full builder already stamps `kb_files` + provenance, so the
 * bundle is a valid chain head for later applies.
 */
export async function bootstrapGenerations(
	dir: string,
	repoRoot: string,
	deps: GenerationDeps,
): Promise<GenerationManifest> {
	const now = deps.now ?? (() => new Date());
	const pid = deps.pid ?? process.pid;
	const builderVersion = deps.builderVersion ?? KB_BUILDER_VERSION;
	const root = resolve(repoRoot);
	const lock = acquireLock(dir, pid, now);
	try {
		if (readGenerationPointer(dir) !== null)
			throw new GenerationError(
				`generations already exist in ${resolve(dir)}; refusing to re-bootstrap over them`,
			);
		mkdirSync(generationsDir(dir), { recursive: true });
		const bundlePath = join(generationsDir(dir), bundleFileName(0));
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath: bundlePath,
			embed: deps.embed,
			batchSize: deps.batchSize,
			now,
			pid,
		});
		rmSync(`${bundlePath}.state.json`, { force: true });
		const manifest: GenerationManifest = {
			repo: deps.repo ?? deriveRepoSlug(root),
			generation: 0,
			parentGeneration: -1,
			baseSha: result.state.buildSha,
			headSha: result.state.buildSha,
			builderVersion,
			createdAt: now().toISOString(),
			changedSet: [],
			counts: {
				filesBefore: 0,
				filesAfter: result.docCount,
				chunksBefore: 0,
				chunksAfter: result.chunkCount,
			},
			dbSha256: "",
			embeddingsPending: 0,
			escalatedToFullBuild: false,
			escalationReason: null,
			lockEvents: lock.events,
		};
		recordGeneration(dir, null, manifest, bundlePath);
		return manifest;
	} finally {
		lock.release();
	}
}

export interface ApplyGenerationOptions {
	repoRoot: string;
	baseSha: string;
	headSha: string;
	/** Explicit changed set; derived from the git range when omitted. */
	changedSet?: ChangedFile[];
	/** Changed-set fraction of indexed files above which apply escalates to a full build. */
	oversizeFraction?: number;
}

interface PreparedFile {
	entry: ChangedFile;
	/** Null when the file is not indexable at head (binary/lockfile/oversize) or deleted. */
	indexed: IndexedFile | null;
	contentHash: string;
	/** True when the file was walked and read at head (even if it yielded 0 chunks). */
	wasRead: boolean;
}

/**
 * Chains one commit range onto the current generation. See the module header
 * for the transaction, chaining, escalation, and locking discipline.
 */
export async function applyGeneration(
	dir: string,
	opts: ApplyGenerationOptions,
	deps: GenerationDeps,
): Promise<GenerationManifest> {
	const now = deps.now ?? (() => new Date());
	const pid = deps.pid ?? process.pid;
	const builderVersion = deps.builderVersion ?? KB_BUILDER_VERSION;
	const root = resolve(opts.repoRoot);
	const normalizedBase = normalizeShaArg(root, opts.baseSha);
	const normalizedHead = normalizeShaArg(root, opts.headSha);
	if (normalizedBase === "" || normalizedHead === "")
		throw new GenerationError(
			`kb generation apply needs resolvable base/head commit shas, got base ${opts.baseSha} head ${opts.headSha}`,
		);
	opts = { ...opts, baseSha: normalizedBase, headSha: normalizedHead };
	const oversizeFraction = opts.oversizeFraction ?? DEFAULT_OVERSIZE_FRACTION;
	const lock = acquireLock(dir, pid, now);
	try {
		const pointer = readGenerationPointer(dir);
		if (pointer === null)
			throw new GenerationError(`no generations in ${resolve(dir)}; run bootstrap first`);
		const current = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
		if (current === undefined || current.pruned === true)
			throw new GenerationError(
				`current generation ${pointer.currentGeneration} bundle is missing or pruned`,
			);
		if (current.headSha !== opts.baseSha)
			throw new WrongBaseError(opts.baseSha, current.headSha);
		assertCheckoutAtHead(root, opts.headSha);

		const changedSet = opts.changedSet ?? deriveChangedSet(root, opts.baseSha, opts.headSha);
		const generation = pointer.currentGeneration + 1;
		const bundlePath = join(generationsDir(dir), bundleFileName(generation));
		const repo = deps.repo ?? pointer.repo;
		const currentBundlePath = join(generationsDir(dir), current.bundleFile);

		// Work on a scratch copy of the current bundle from here on: the live
		// bundle is never opened read-write, and a legacy (pre-migration) bundle
		// is migrated on the copy, never destructively on the original.
		const scratchPath = join(generationsDir(dir), `gen-${generation}.scratch-${pid}.db`);
		for (const suffix of ["", "-wal", "-shm", "-journal"])
			rmSync(`${scratchPath}${suffix}`, { force: true });
		// Consistent snapshot via sqlite itself: VACUUM INTO reads a coherent
		// view (WAL included) instead of a torn copy of main file + sidecars.
		// Only the resulting main file is ever renamed into place (see below).
		try {
			const srcDb = new Database(currentBundlePath, { readonly: true });
			try {
				srcDb.exec(`VACUUM INTO '${scratchPath.replaceAll("'", "''")}'`);
			} finally {
				srcDb.close();
			}
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error instanceof Error
				? new GenerationError(
						`cannot snapshot current bundle ${currentBundlePath}: ${error.message}`,
					)
				: error;
		}
		const db = openIndexDb(scratchPath);
		migrateIndexDb(db);
		const filesBefore = countRows(db, "kb_files");
		const chunksBefore = countRows(db, "chunks");

		const escalate =
			filesBefore === 0
				? "current generation has no indexed files"
				: changedSet.length > oversizeFraction * filesBefore
					? `changed set of ${changedSet.length} files exceeds ${oversizeFraction} of ${filesBefore} indexed files`
					: null;

		if (escalate !== null) {
			db.close();
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			const fullResult = await buildUnifiedIndex({
				repoRoot: root,
				dbPath: bundlePath,
				embed: deps.embed,
				batchSize: deps.batchSize,
				gitHead: opts.headSha,
				now,
				pid,
			});
			rmSync(`${bundlePath}.state.json`, { force: true });
			// The checkout may have moved during the long full build: never
			// record head content under opts.headSha unless HEAD still is it.
			if (
				gitHeadSha(root) !== opts.headSha ||
				fullResult.state.buildSha.toLowerCase() !== opts.headSha
			) {
				for (const suffix of ["", "-wal", "-shm", "-journal"])
					rmSync(`${bundlePath}${suffix}`, { force: true });
				throw new GenerationError(
					`checkout moved during escalated full build: expected head ${opts.headSha}, bundle buildSha ${fullResult.state.buildSha || "<none>"}; refusing to record it`,
				);
			}
			// Re-stamp provenance for this generation (the full builder stamps gen 0).
			const stampDb = openIndexDb(bundlePath);
			try {
				stampKbProvenance(stampDb, {
					generation,
					baseSha: opts.baseSha,
					headSha: opts.headSha,
					builderVersion,
					generatedAt: now().toISOString(),
				});
				walCheckpointTruncate(stampDb);
			} catch (error) {
				for (const suffix of ["", "-wal", "-shm", "-journal"]) {
					rmSync(`${scratchPath}${suffix}`, { force: true });
					rmSync(`${bundlePath}${suffix}`, { force: true });
				}
				throw error;
			} finally {
				stampDb.close();
			}
			const manifest: GenerationManifest = {
				repo,
				generation,
				parentGeneration: pointer.currentGeneration,
				baseSha: opts.baseSha,
				headSha: opts.headSha,
				builderVersion,
				createdAt: now().toISOString(),
				changedSet,
				counts: {
					filesBefore,
					filesAfter: fullResult.docCount,
					chunksBefore,
					chunksAfter: fullResult.chunkCount,
				},
				dbSha256: "",
				embeddingsPending: 0,
				escalatedToFullBuild: true,
				escalationReason: escalate,
				lockEvents: lock.events,
			};
			recordGeneration(dir, pointer, manifest, bundlePath);
			return manifest;
		}

		let filesAfter = 0;
		let chunksAfter = 0;
		try {
			// Indexability at head is whatever the full builder's walk accepts -
			// the same exclusion set decides, so a changed binary/lockfile/oversize
			// file is treated exactly as a full build treats it (not indexed).
			const walkedPaths = new Set(walkRepoSource(root).map((file) => file.path));

			// Embeddings are computed BEFORE the transaction opens (they are async
			// network calls); every DB write then happens inside the one transaction.
			const prepared: PreparedFile[] = [];
			for (const entry of changedSet) {
				if (entry.status === "D" || !walkedPaths.has(entry.path)) {
					prepared.push({ entry, indexed: null, contentHash: "", wasRead: false });
					continue;
				}
				const contained = containedRepoPath(root, entry.path);
				if (contained === null) {
					prepared.push({ entry, indexed: null, contentHash: "", wasRead: false });
					continue;
				}
				const text = readFileSync(contained, "utf8");
				const indexed = await indexOneFile(deps.embed, entry.path, text, deps.batchSize);
				prepared.push({ entry, indexed, contentHash: contentHashOf(text), wasRead: true });
			}

			const applyTx = db.transaction(() => {
				for (const item of prepared) {
					if (item.entry.status === "R" && item.entry.oldPath !== undefined)
						deleteIndexedFile(db, item.entry.oldPath);
					if (item.entry.status !== "D") deleteIndexedFile(db, item.entry.path);
					if (item.indexed !== null) insertIndexedFile(db, item.indexed);
					// Mirror the full builder exactly: a walked+read file keeps a
					// kb_files row even when it yields 0 chunks (chunk_count 0),
					// so full and chained-incremental inventories reconcile.
					if (item.wasRead) {
						upsertKbFile(db, {
							path: item.entry.path,
							contentHash: item.contentHash,
							chunkCount: item.indexed?.chunkCount ?? 0,
							headSha: opts.headSha,
						});
					}
				}
				stampKbProvenance(db, {
					generation,
					baseSha: opts.baseSha,
					headSha: opts.headSha,
					builderVersion,
					generatedAt: now().toISOString(),
				});
				setMeta(db, "buildSha", opts.headSha);
				setMeta(db, "builtAt", now().toISOString());
				setMeta(db, "chunkCount", String(countRows(db, "chunks")));
				setMeta(db, "docCount", String(countRows(db, "kb_files")));
				// Integrity, inside the transaction: totals must reconcile with the
				// per-file inventory, and every changed file must be in its
				// expected state. Any mismatch throws and rolls everything back.
				const sumRow = db
					.query<{ total: number }, []>(
						"SELECT COALESCE(SUM(chunk_count), 0) AS total FROM kb_files",
					)
					.get();
				if ((sumRow?.total ?? -1) !== countRows(db, "chunks"))
					throw new GenerationError(
						"integrity check failed: chunk total does not equal sum of kb_files.chunk_count",
					);
				for (const item of prepared) {
					const rowsFor = (path: string): number =>
						db
							.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM chunks WHERE path = ?")
							.get(path)?.n ?? -1;
					if (
						item.entry.status === "R" &&
						item.entry.oldPath !== undefined &&
						rowsFor(item.entry.oldPath) !== 0
					)
						throw new GenerationError(
							`integrity check failed: renamed-away path ${item.entry.oldPath} still has rows`,
						);
					const expected = item.indexed?.chunkCount ?? 0;
					if (rowsFor(item.entry.path) !== expected)
						throw new GenerationError(
							`integrity check failed: ${item.entry.path} has ${rowsFor(item.entry.path)} rows, expected ${expected}`,
						);
				}
				filesAfter = countRows(db, "kb_files");
				chunksAfter = countRows(db, "chunks");
			});
			applyTx();
			walCheckpointTruncate(db);
		} catch (error) {
			try {
				db.close();
			} catch {
				// Already closed; the scratch is discarded below either way.
			}
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error;
		}
		db.close();
		// walCheckpointTruncate already folded the WAL into the main file:
		// rename only that file, dropping stale scratch/target sidecars so the
		// new bundle is never paired with mismatched -wal/-shm/-journal.
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			rmSync(`${scratchPath}${suffix}`, { force: true });
			rmSync(`${bundlePath}${suffix}`, { force: true });
		}
		renameSync(scratchPath, bundlePath);

		const manifest: GenerationManifest = {
			repo,
			generation,
			parentGeneration: pointer.currentGeneration,
			baseSha: opts.baseSha,
			headSha: opts.headSha,
			builderVersion,
			createdAt: now().toISOString(),
			changedSet,
			counts: { filesBefore, filesAfter, chunksBefore, chunksAfter },
			dbSha256: "",
			embeddingsPending: 0,
			escalatedToFullBuild: false,
			escalationReason: null,
			lockEvents: lock.events,
		};
		recordGeneration(dir, pointer, manifest, bundlePath);
		return manifest;
	} finally {
		lock.release();
	}
}
