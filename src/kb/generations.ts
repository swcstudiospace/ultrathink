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
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** One HEAD-tree entry from `git ls-tree -r`. */
interface HeadTreeEntry {
	mode: string;
	oid: string;
}

/** HEAD pin for a generation build/apply: tracked paths + blob text by path. */
interface HeadPin {
	paths: ReadonlySet<string>;
	text: (relPath: string) => string | null;
}

/**
 * Builds the HEAD pin for `headSha`: every blob path in the HEAD tree
 * (recursing into initialized submodules at their recorded commits) plus
 * blob text per path, following HEAD symlinks to their target blob.
 * Uninitialized submodules contribute no paths (their files are absent,
 * as `assertSubmodulesAtHead` already allows).
 */
function makeHeadPin(root: string, headSha: string): HeadPin {
	const rootAbs = resolve(root);
	const cache = new Map<string, Map<string, HeadTreeEntry>>();
	const treeOf = (repoRoot: string, commit: string): Map<string, HeadTreeEntry> => {
		const key = `${repoRoot}\0${commit}`;
		const hit = cache.get(key);
		if (hit !== undefined) return hit;
		let raw: string;
		try {
			raw = gitOut(repoRoot, ["ls-tree", "-r", "-z", commit]);
		} catch {
			throw new GenerationError(
				`cannot list tree at ${commit} in ${repoRoot}; cannot pin indexed content to HEAD`,
			);
		}
		const map = new Map<string, HeadTreeEntry>();
		for (const record of raw.split("\0")) {
			if (record === "") continue;
			const tab = record.indexOf("\t");
			if (tab < 0) continue;
			const meta = record.slice(0, tab).split(" ");
			if (meta[0] === undefined || meta[2] === undefined) continue;
			map.set(record.slice(tab + 1), { mode: meta[0], oid: meta[2] });
		}
		cache.set(key, map);
		return map;
	};
	const blobText = (repoRoot: string, oid: string): string => {
		try {
			return gitOut(repoRoot, ["cat-file", "blob", oid]);
		} catch {
			throw new GenerationError(
				`cannot read HEAD blob ${oid} in ${repoRoot}; cannot pin indexed content to HEAD`,
			);
		}
	};
	// Pin against the raw blob, never `cat-file --filters`: smudge
	// conversion would execute filter.<driver>.smudge commands from the
	// (untrusted) repo-local config, assignments to which come from the
	// checkout's own .gitattributes. Callers compare with line endings
	// normalised, so EOL-converted worktree bytes still match the raw
	// blob; genuinely smudge-filtered bytes fail closed as a mismatch
	// (as sanitized status already refuses them) instead of running a
	// checkout-supplied driver.
	const symlinkTargetRel = (repoRoot: string, linkRel: string, target: string): string | null => {
		if (target === "") return null;
		if (isAbsolute(target)) {
			const rel = relative(resolve(repoRoot), resolve(target)).split(sep).join("/");
			if (rel !== "" && rel !== ".." && !rel.startsWith("../")) return rel;
			try {
				const realRel = relative(
					realpathSync(resolve(repoRoot)),
					realpathSync(resolve(repoRoot, target)),
				)
					.split(sep)
					.join("/");
				if (realRel !== "" && realRel !== ".." && !realRel.startsWith("../")) return realRel;
			} catch {
				// Fall through to null below.
			}
			return null;
		}
		const segs = linkRel.includes("/") ? linkRel.slice(0, linkRel.lastIndexOf("/")).split("/") : [];
		for (const seg of target.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") {
				if (segs.length === 0) return null;
				segs.pop();
			} else segs.push(seg);
		}
		return segs.length > 0 ? segs.join("/") : null;
	};
	const resolveInTree = (
		repoRoot: string,
		commit: string,
		relPath: string,
		seen: ReadonlySet<string>,
	): string | null => {
		const tree = treeOf(repoRoot, commit);
		const entry = tree.get(relPath);
		if (entry !== undefined) {
			if (entry.mode === "160000") return null;
			if (entry.mode === "120000") {
				const key = `${repoRoot}\0${commit}\0${relPath}`;
				if (seen.has(key)) return null;
				const targetRel = symlinkTargetRel(repoRoot, relPath, blobText(repoRoot, entry.oid));
				if (targetRel === null) return null;
				return resolveInTree(repoRoot, commit, targetRel, new Set([...seen, key]));
			}
			return blobText(repoRoot, entry.oid);
		}
		// Intermediate symlink component: thread the remainder through the
		// link target (e.g. `linkdir/file` where `linkdir` is a symlink).
		let linkPath = "";
		let linkEntry: HeadTreeEntry | undefined;
		for (const [p, e] of tree) {
			if (e.mode === "120000" && relPath.startsWith(`${p}/`) && p.length > linkPath.length) {
				linkPath = p;
				linkEntry = e;
			}
		}
		if (linkEntry !== undefined) {
			const key = `${repoRoot}\0${commit}\0${linkPath}`;
			if (seen.has(key)) return null;
			const targetRel = symlinkTargetRel(repoRoot, linkPath, blobText(repoRoot, linkEntry.oid));
			if (targetRel === null) return null;
			const rest = relPath.slice(linkPath.length + 1);
			return resolveInTree(
				repoRoot,
				commit,
				rest === "" ? targetRel : `${targetRel}/${rest}`,
				new Set([...seen, key]),
			);
		}
		let bestPath = "";
		let best: HeadTreeEntry | undefined;
		for (const [p, e] of tree) {
			if (e.mode === "160000" && relPath.startsWith(`${p}/`) && p.length > bestPath.length) {
				bestPath = p;
				best = e;
			}
		}
		if (best === undefined) return null;
		const subRoot = join(repoRoot, ...bestPath.split("/"));
		if (!existsSync(join(subRoot, ".git"))) return null;
		return resolveInTree(subRoot, best.oid, relPath.slice(bestPath.length + 1), seen);
	};
	const paths = new Set<string>();
	const collect = (repoRoot: string, commit: string, prefix: string): void => {
		const tree = treeOf(repoRoot, commit);
		for (const [p, entry] of tree) {
			const full = prefix === "" ? p : `${prefix}/${p}`;
			if (entry.mode === "160000") {
				const subRoot = join(repoRoot, ...p.split("/"));
				if (existsSync(join(subRoot, ".git"))) collect(subRoot, entry.oid, full);
			} else paths.add(full);
		}
		// Expand symlinks to in-tree directories: files under the link
		// prefix pin to the same blobs as under the canonical target, so a
		// walked alias path is not dropped by the pinned-path filter.
		for (const [p, entry] of tree) {
			if (entry.mode !== "120000") continue;
			const full = prefix === "" ? p : `${prefix}/${p}`;
			const targetRel = symlinkTargetRel(repoRoot, p, blobText(repoRoot, entry.oid));
			if (targetRel === null) continue;
			for (const q of tree.keys()) {
				if (q.startsWith(`${targetRel}/`)) paths.add(`${full}/${q.slice(targetRel.length + 1)}`);
			}
		}
	};
	collect(rootAbs, headSha, "");
	return { paths, text: (relPath) => resolveInTree(rootAbs, headSha, relPath, new Set()) };
}
import {
	buildUnifiedIndex,
	contentHashOf,
	DEFAULT_MAX_FILE_BYTES,
	deleteIndexedFile,
	indexOneFile,
	insertIndexedFile,
	KB_BUILDER_VERSION,
	migrateIndexDb,
	normalizeLineEndings,
	openIndexDb,
	OverBudgetError,
	readContainedRepoFile,
	stampKbProvenance,
	statContainedRepoFileSize,
	upsertKbFile,
	walkRepoSource,
	type IndexedFile,
} from "./code-index.ts";
import type { EmbedClient } from "./embed.ts";

/** Default oversize threshold: a changed set over this fraction of indexed files escalates. */
const DEFAULT_OVERSIZE_FRACTION = 0.35;
/** Bundles retained: the current generation plus this many predecessors. */
const RETAINED_GENERATIONS = 5;
/** Age after which a pid-less (crashed mid-acquire) lock dir is reclaimable. */
const EMPTY_LOCK_STALE_MS = 10_000;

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
export interface GenerationPointerEntry {
	generation: number;
	headSha: string;
	bundleFile: string;
	sha256: string;
	manifestFile: string;
	pruned?: boolean;
	/** Additive (Phase D): set to "quarantined" by drift.ts quarantine; absent means live. */
	status?: string;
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

/**
 * Resolves a pointer-supplied bundle/manifest filename inside the generations
 * dir, or null when it is not exactly the canonical name for its generation.
 * A crafted `generations.json` must never point reads/writes outside the
 * generations dir or at another generation's file.
 */
export function generationBundlePath(dir: string, entry: GenerationPointerEntry): string | null {
	return safeGenerationFilePath(dir, entry.generation, entry.bundleFile, "bundle");
}

function generationManifestPath(dir: string, entry: GenerationPointerEntry): string | null {
	return safeGenerationFilePath(dir, entry.generation, entry.manifestFile, "manifest");
}

function safeGenerationFilePath(
	dir: string,
	generation: number,
	file: string,
	kind: "bundle" | "manifest",
): string | null {
	if (typeof file !== "string" || generation < 0) return null;
	const expected = kind === "bundle" ? bundleFileName(generation) : manifestFileName(generation);
	if (file !== expected || basename(file) !== file) return null;
	const base = resolve(generationsDir(dir));
	const candidate = resolve(join(base, file));
	return dirname(candidate) === base ? candidate : null;
}

/** A pruned or quarantined entry is history, never a live bundle source. */
export function isLiveGenerationEntry(entry: GenerationPointerEntry): boolean {
	return entry.pruned !== true && entry.status !== "quarantined";
}

/** Size ceilings for planted-file defence: bundles and generation JSON state. */
const MAX_GENERATION_BUNDLE_BYTES = 512 * 1024 * 1024;
const MAX_GENERATION_JSON_BYTES = 8 * 1024 * 1024;

/**
 * Opens `path` only when it is a plain regular file (never a symlink, FIFO,
 * or device) within `maxBytes`, anchored via O_NOFOLLOW + an fstat identity
 * check so a swap after lstat cannot redirect the read. Throws (ENOENT from
 * lstat/open preserved) for callers to treat as unreadable.
 */
function openSafeRegularFile(path: string, maxBytes: number): number {
	const lst = lstatSync(path);
	if (lst.isSymbolicLink() || !lst.isFile())
		throw new GenerationError(`refusing to read non-regular file ${path}`);
	if (lst.size > maxBytes)
		throw new GenerationError(
			`refusing to read oversize file ${path} (${lst.size} bytes > ${maxBytes})`,
		);
	const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes || st.dev !== lst.dev || st.ino !== lst.ino) {
			closeSync(fd);
			throw new GenerationError(`refusing to read non-regular or changed file ${path}`);
		}
		return fd;
	} catch (error) {
		try {
			closeSync(fd);
		} catch {
			// Already closed above on the identity-failure path.
		}
		throw error;
	}
}

/** True when `path` is a plain regular file within `maxBytes` (safe to hand to SQLite by path). */
export function isSafeRegularFile(
	path: string,
	maxBytes: number = MAX_GENERATION_BUNDLE_BYTES,
): boolean {
	try {
		const st = lstatSync(path);
		return !st.isSymbolicLink() && st.isFile() && st.size <= maxBytes;
	} catch {
		return false;
	}
}

/**
 * SQLite sidecar gate (F-95/F-97): a readonly open auto-opens `<db>-wal`/
 * `-shm`/`-journal`, so a symlinked/FIFO/device sidecar can hang the process
 * and a non-empty `-wal`/`-journal` can carry rows absent from the hashed
 * main file. Lstat-based (never stat/existsSync): dangling symlinks and
 * FIFOs are caught. Returns a problem description, or null when clean.
 */
export function sqliteSidecarProblem(dbPath: string): string | null {
	const check = (suffix: string, nonemptyIsProblem: boolean): string | null => {
		const path = `${dbPath}${suffix}`;
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(path);
		} catch (error) {
			return error instanceof Error && "code" in error && error.code === "ENOENT"
				? null
				: `unsafe SQLite sidecar ${path}: unreadable (${error instanceof Error ? error.message : String(error)})`;
		}
		if (st.isSymbolicLink() || !st.isFile())
			return `unsafe SQLite sidecar ${path}: not a regular file (symlink/FIFO/device refused)`;
		if (st.size > MAX_GENERATION_BUNDLE_BYTES)
			return `unsafe SQLite sidecar ${path}: oversize (${st.size} bytes)`;
		if (nonemptyIsProblem && st.size > 0)
			return `non-empty SQLite sidecar ${path}: post-publication writes are not covered by the recorded sha256`;
		return null;
	};
	return check("-wal", true) ?? check("-journal", true) ?? check("-shm", false);
}

/** True when the main DB file and all its sidecars are safe for a readonly SQLite open. */
export function isSafeSqliteDbFile(
	dbPath: string,
	maxBytes: number = MAX_GENERATION_BUNDLE_BYTES,
): boolean {
	return isSafeRegularFile(dbPath, maxBytes) && sqliteSidecarProblem(dbPath) === null;
}

/** Throws unless the DB file and its sidecars are safe for a readonly SQLite open. */
export function assertSafeSqliteDbFile(dbPath: string): void {
	const problem = sqliteSidecarProblem(dbPath);
	if (problem !== null) throw new GenerationError(problem);
	if (!isSafeRegularFile(dbPath))
		throw new GenerationError(`refusing to open non-regular or oversize DB file ${dbPath}`);
}

/**
 * Parent-dir gate for atomic JSON writes (F-106): the destination's immediate
 * parent must be a real directory, never a symlink swapped in to redirect the
 * rename. Ancestors above the parent may be symlinks (e.g. /tmp -> private/tmp,
 * a symlinked ~/.ultrathink): the anchored walk and the parent dev/ino
 * re-check in the writers protect the rename target from there. Returns the
 * parent identity so callers can re-check it after the temp write,
 * immediately before renaming.
 */
export function assertSafeWriteParentDir(path: string): { dev: number; ino: number } {
	const checkDir = (dirPath: string): Exclude<ReturnType<typeof lstatSync>, undefined> => {
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(dirPath);
		} catch {
			throw new GenerationError(
				`refusing to write ${path}: parent directory ${dirPath} is missing`,
			);
		}
		if (st === undefined)
			throw new GenerationError(
				`refusing to write ${path}: parent directory ${dirPath} is missing`,
			);
		if (st.isSymbolicLink() || !st.isDirectory())
			throw new GenerationError(
				`refusing to write ${path}: parent directory ${dirPath} is a symlink or non-directory`,
			);
		return st;
	};
	const parent = dirname(path);
	const st = checkDir(parent);
	return { dev: Number(st.dev), ino: Number(st.ino) };
}

/** Streaming sha256 of a safe regular file; never slurps or follows a planted link/device. */
export function sha256SafeRegularFile(
	path: string,
	maxBytes: number = MAX_GENERATION_BUNDLE_BYTES,
): string {
	const hash = createHash("sha256");
	const fd = openSafeRegularFile(path, maxBytes);
	try {
		const buf = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			total += n;
			if (total > maxBytes) throw new GenerationError(`refusing to hash oversize file ${path}`);
			hash.update(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

/**
 * Copies a safe regular file to a fresh temp file via an O_NOFOLLOW,
 * identity-checked fd, so later opens by path (SQLite) cannot be redirected
 * by a swap after the safety check. Caller removes it via removeSafeSnapshot.
 */
export function snapshotSafeRegularFile(
	path: string,
	maxBytes: number = MAX_GENERATION_BUNDLE_BYTES,
): string {
	const fd = openSafeRegularFile(path, maxBytes);
	let dir: string;
	try {
		dir = mkdtempSync(join(tmpdir(), "kb-safe-snapshot-"));
	} catch (error) {
		// F-123: mkdtempSync throwing must not leak the source fd.
		closeSync(fd);
		throw error;
	}
	const out = join(dir, "snapshot.db");
	try {
		const outFd = openSync(
			out,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
			0o600,
		);
		try {
			const buf = Buffer.alloc(64 * 1024);
			let total = 0;
			for (;;) {
				const n = readSync(fd, buf, 0, buf.length, null);
				if (n <= 0) break;
				total += n;
				if (total > maxBytes)
					throw new GenerationError(`refusing to snapshot oversize file ${path}`);
				let off = 0;
				while (off < n) {
					const written = writeSync(outFd, buf, off, n - off);
					if (written <= 0) throw new GenerationError(`short write to ${out}`);
					off += written;
				}
			}
		} finally {
			closeSync(outFd);
		}
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	} finally {
		closeSync(fd);
	}
	return out;
}

/** Removes a snapshot temp dir created by snapshotSafeRegularFile. */
export function removeSafeSnapshot(snapshotPath: string): void {
	rmSync(dirname(snapshotPath), { recursive: true, force: true });
}

/** Bounded text read of a safe regular file (generation JSON state). */
export function readSafeRegularFileText(
	path: string,
	maxBytes: number = MAX_GENERATION_JSON_BYTES,
): string {
	const fd = openSafeRegularFile(path, maxBytes);
	try {
		const chunks: Buffer[] = [];
		const buf = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			total += n;
			if (total > maxBytes) throw new GenerationError(`refusing to read oversize file ${path}`);
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		return Buffer.concat(chunks).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function sha256File(path: string): string {
	return sha256SafeRegularFile(path);
}

function writeJsonAtomic(path: string, value: unknown): void {
	const parentIdentity = assertSafeWriteParentDir(path);
	const data = `${JSON.stringify(value, null, "\t")}\n`;
	const absPath = resolve(path);
	const tmpName = `${basename(absPath)}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
	// Anchor temp creation + rename to an opened parent-dir fd (component
	// walk from "/" via /proc/self/fd) so a parent swapped to a symlink
	// after the check cannot redirect the write; identity is re-verified
	// on the fd itself. Falls back to the checked plain path off Linux.
	let parentFd: number | undefined;
	// F-123: `walked` tracked outside try so failed component open/fstat closes it.
	let walked: number | undefined;
	try {
		const dirFlags =
			fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_DIRECTORY ?? 0);
		walked = openSync("/", dirFlags);
		if (!existsSync(`/proc/self/fd/${walked}`)) {
			closeSync(walked);
			walked = undefined;
		} else {
			for (const part of dirname(absPath)
				.split("/")
				.filter((p) => p !== "")) {
				const next = openSync(join(`/proc/self/fd/${walked}`, part), dirFlags);
				closeSync(walked);
				walked = next;
			}
			const pst = fstatSync(walked);
			if (!pst.isDirectory() || pst.dev !== parentIdentity.dev || pst.ino !== parentIdentity.ino) {
				closeSync(walked);
				walked = undefined;
				throw new GenerationError(
					`refusing to write ${path}: parent directory changed during write`,
				);
			}
			parentFd = walked;
			walked = undefined;
		}
	} catch (error) {
		if (walked !== undefined) {
			try {
				closeSync(walked);
			} catch {
				// Already closed.
			}
			walked = undefined;
		}
		if (parentFd !== undefined) {
			try {
				closeSync(parentFd);
			} catch {
				// Already closed in the walk.
			}
			parentFd = undefined;
		}
		if (error instanceof GenerationError) throw error;
	}
	const tmp =
		parentFd !== undefined
			? join(`/proc/self/fd/${parentFd}`, tmpName)
			: `${path}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
	const flags =
		fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
	// F-123: fd starts at -1 inside the try so an openSync(tmp) throw still
	// reaches the catch that closes parentFd.
	let fd = -1;
	try {
		fd = openSync(tmp, flags, 0o600);
		const buf = Buffer.from(data, "utf8");
		let offset = 0;
		while (offset < buf.length) {
			const written = writeSync(fd, buf, offset, buf.length - offset);
			if (written <= 0) throw new GenerationError(`short write to ${tmp}`);
			offset += written;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = -1;
	} catch (error) {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Still unlink below.
			}
		}
		rmSync(tmp, { force: true });
		if (parentFd !== undefined) {
			try {
				closeSync(parentFd);
			} catch {
				// Ignore: original error propagates.
			}
		}
		throw error;
	}
	try {
		if (parentFd !== undefined) {
			renameSync(tmp, join(`/proc/self/fd/${parentFd}`, basename(absPath)));
		} else {
			const nowSt = lstatSync(dirname(path));
			if (
				nowSt.isSymbolicLink() ||
				!nowSt.isDirectory() ||
				nowSt.dev !== parentIdentity.dev ||
				nowSt.ino !== parentIdentity.ino
			)
				throw new GenerationError(
					`refusing to rename ${path}: parent directory changed during write`,
				);
			renameSync(tmp, path);
		}
	} catch (error) {
		rmSync(tmp, { force: true });
		if (parentFd !== undefined) {
			try {
				closeSync(parentFd);
			} catch {
				// Ignore: original error propagates.
			}
		}
		throw error;
	}
	// F-24: fsync the directory after rename so a crash/power loss cannot
	// leave the rename itself unrecorded.
	try {
		fd = openSync(dirname(resolve(path)), "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync unsupported on this platform: file fsync above
		// still bounds the loss window; rename already landed.
	}
	if (parentFd !== undefined) closeSync(parentFd);
}

const HEX40 = /^[0-9a-fA-F]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Reads the pointer file: null only when no pointer exists in `dir` yet. An
 * existing but corrupt/invalid pointer (bad JSON, unreadable, duplicate or
 * non-monotonic generations, mismatched current headSha, malformed entries)
 * throws `GenerationError` instead of masquerading as "no generations" - so
 * bootstrap/status refuse rather than overwriting generation history. Every
 * entry must carry a 40-hex headSha, a 64-hex sha256, and canonical
 * bundle/manifest names, generations must be unique and strictly increasing,
 * the current generation must be the newest (last) entry, and its headSha
 * must match the pointer headSha (all SHAs normalised to lowercase).
 */
export function readGenerationPointer(dir: string): GenerationPointer | null {
	const corrupt = (detail: string): GenerationError =>
		new GenerationError(
			`corrupt generations pointer in ${resolve(dir)}: ${detail}; refusing to treat it as "no generations" (repair or remove generations.json manually)`,
		);
	let raw: string;
	try {
		raw = readSafeRegularFileText(pointerPath(dir));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw corrupt(
			`unreadable generations pointer: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let parsed: GenerationPointer;
	try {
		parsed = JSON.parse(raw) as GenerationPointer;
	} catch {
		throw corrupt("generations pointer is not valid JSON");
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		typeof parsed.repo !== "string" ||
		typeof parsed.currentGeneration !== "number" ||
		!Number.isInteger(parsed.currentGeneration) ||
		parsed.currentGeneration < 0 ||
		typeof parsed.headSha !== "string" ||
		!HEX40.test(parsed.headSha) ||
		!Array.isArray(parsed.generations) ||
		parsed.generations.length === 0
	) {
		throw corrupt("generations pointer has missing or malformed top-level fields");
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
			!SHA256_HEX.test(entry.sha256) ||
			typeof entry.bundleFile !== "string" ||
			typeof entry.manifestFile !== "string" ||
			// F-74: canonical names only at the structural check, so no
			// consumer (present or future) can join a crafted traversal name.
			entry.bundleFile !== bundleFileName(entry.generation as number) ||
			entry.manifestFile !== manifestFileName(entry.generation as number)
		) {
			throw corrupt("generations pointer has a duplicate, non-monotonic, or malformed entry");
		}
		previous = entry.generation;
		entry.headSha = entry.headSha.toLowerCase();
	}
	parsed.headSha = parsed.headSha.toLowerCase();
	const current = parsed.generations.find((e) => e.generation === parsed.currentGeneration);
	const newest = parsed.generations[parsed.generations.length - 1];
	// Quarantine may revert currentGeneration below the newest entry;
	// every entry after current must then be quarantined or pruned.
	const afterCurrent = current
		? parsed.generations.slice(parsed.generations.indexOf(current) + 1)
		: [];
	if (
		current === undefined ||
		newest === undefined ||
		newest.generation < parsed.currentGeneration ||
		afterCurrent.some((e) => e.status !== "quarantined" && e.pruned !== true) ||
		current.headSha !== parsed.headSha
	) {
		throw corrupt("current generation is not the newest entry or its headSha mismatches");
	}
	return parsed;
}

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const HARDENED_GIT_ARGS = [
	"--no-pager",
	"-c",
	"core.fsmonitor=",
	"-c",
	"core.pager=cat",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.attributesFile=/dev/null",
	"-c",
	"protocol.allow=never",
	"-c",
	"credential.helper=",
	"-c",
	"core.sshCommand=",
];

/** Explicit ceiling for git stdout: name-status diffs of large ranges exceed Node's 1 MiB default. */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
/** Ambient GIT_* location/config vars that must never redirect git away from `-C repoRoot`. */
const AMBIENT_GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
	"GIT_CEILING_DIRECTORIES",
	"GIT_DISCOVERY_ACROSS_FILESYSTEM",
	"GIT_QUARANTINE_PATH",
] as const;
function hardenedGitEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of Object.keys(env)) {
		if (
			(AMBIENT_GIT_ENV_KEYS as readonly string[]).includes(key) ||
			/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)
		)
			delete env[key];
	}
	const out: Record<string, string | undefined> = {
		...env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_COUNT: "0",
		GIT_CONFIG_PARAMETERS: "",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ATTR_SOURCE: EMPTY_TREE_SHA,
	};
	// An explicit undefined extra removes a hardened default (status unsets
	// GIT_ATTR_SOURCE so worktree .gitattributes eol/text apply).
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete out[key];
		else out[key] = value;
	}
	return out as Record<string, string>;
}

/** Full shape check: downstream code dereferences these fields unchecked, so a malformed manifest is unreadable. */
function isGenerationManifest(value: unknown): value is GenerationManifest {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const m = value as Record<string, unknown>;
	const counts = m.counts as Record<string, unknown> | null;
	const isNum = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;
	if (
		typeof m.repo !== "string" ||
		!Number.isInteger(m.generation) ||
		(m.generation as number) < 0 ||
		!Number.isInteger(m.parentGeneration) ||
		(m.parentGeneration as number) < -1 ||
		// F-120: trusted reader validates shapes here, not only equality later.
		// baseSha may be empty only for legacy empty-root manifests.
		!(typeof m.baseSha === "string" && (m.baseSha === "" || HEX40.test(m.baseSha))) ||
		!(typeof m.headSha === "string" && HEX40.test(m.headSha)) ||
		typeof m.builderVersion !== "string" ||
		!(typeof m.createdAt === "string" && !Number.isNaN(Date.parse(m.createdAt))) ||
		!(typeof m.dbSha256 === "string" && SHA256_HEX.test(m.dbSha256)) ||
		// F-71: legacy manifests may omit embeddingsPending (treated as 0);
		// a present non-zero value is still malformed for a published gen.
		(m.embeddingsPending !== undefined && m.embeddingsPending !== 0) ||
		typeof m.escalatedToFullBuild !== "boolean" ||
		!(typeof m.escalationReason === "string" || m.escalationReason === null) ||
		typeof counts !== "object" ||
		counts === null ||
		!isNum(counts.filesBefore) ||
		!isNum(counts.filesAfter) ||
		!isNum(counts.chunksBefore) ||
		!isNum(counts.chunksAfter) ||
		!Array.isArray(m.changedSet) ||
		!m.changedSet.every(
			(c) =>
				typeof c === "object" &&
				c !== null &&
				typeof (c as Record<string, unknown>).path === "string" &&
				["A", "M", "D", "R", "T"].includes((c as Record<string, unknown>).status as string),
		) ||
		!Array.isArray(m.lockEvents) ||
		!m.lockEvents.every(
			(e) =>
				typeof e === "object" &&
				e !== null &&
				typeof (e as Record<string, unknown>).type === "string",
		)
	)
		return false;
	return true;
}

/** Reads one generation's manifest via the pointer, or null when absent/unreadable. */
export function readGenerationManifest(dir: string, generation: number): GenerationManifest | null {
	const pointer = readGenerationPointer(dir);
	const entry = pointer?.generations.find((e) => e.generation === generation);
	if (pointer === null || entry === undefined) return null;
	const manifestPath = generationManifestPath(dir, entry);
	if (manifestPath === null) return null;
	try {
		const parsed: unknown = JSON.parse(readSafeRegularFileText(manifestPath));
		if (!isGenerationManifest(parsed)) return null;
		if (parsed.embeddingsPending === undefined) parsed.embeddingsPending = 0;
		return parsed;
	} catch {
		return null;
	}
}

function gitOut(repoRoot: string, args: string[]): string {
	// `status` is the one worktree-touching command: on an untrusted checkout
	// its index refresh would run repo-defined filter drivers, so it runs
	// against a sanitized copy of the git dir instead (see below).
	if (args[0] === "status") return gitStatusPorcelain(repoRoot);
	// Hardened against an untrusted extracted checkout: repo config must not
	// be able to run code (fsmonitor/pager/hooks/includes) with our rights.
	// Git config subsections match literally, so there is no wildcard key
	// that neutralises repo-defined filter/diff/merge drivers; safety here
	// rests on command choice instead - rev-parse, name-status diff (no
	// patch output, so no textconv), and remote get-url run no drivers -
	// plus GIT_ATTR_SOURCE pinning attributes, and `status` above runs
	// against the sanitized config copy where no driver command exists.
	return execFileSync(
		"git",
		[...HARDENED_GIT_ARGS, "-c", `safe.directory=${resolve(repoRoot)}`, "-C", repoRoot, ...args],
		{
			encoding: "utf8",
			// No caller may re-enable real config/worktree attributes here:
			// that would let repo-defined filter drivers run (see
			// makeHeadPin). Env always stays hardened.
			env: hardenedGitEnv(),
			maxBuffer: GIT_MAX_BUFFER,
		},
	);
}
/** Allowlisted scalar core/extensions keys copied into the sanitized config. */
function sanitizedGitConfig(commonDir: string): string {
	const coreAllowed = new Set([
		"repositoryformatversion",
		"filemode",
		"bare",
		"precomposeunicode",
		// F-19: autocrlf/eol/safecrlf are NOT copied from untrusted config;
		// sanitized config pins them explicitly below (false/lf) and EOL
		// equivalence is handled explicitly by normalizeLineEndings in
		// the HEAD-pin comparison (code-index/generations callers), so a
		// CRLF worktree still pins to the LF blob without letting
		// attacker eol/filter attributes smudge status.
		"ignorecase",
		"symlinks",
		"trustctime",
		"checkstat",
		"quotepath",
	]);
	const kept: Record<string, string[]> = { core: [], extensions: [] };
	try {
		let section = "";
		for (const line of readFileSync(join(commonDir, "config"), "utf8").split("\n")) {
			const header =
				/^\s*\[\s*([A-Za-z0-9_-]+)(?:\s+("[^"]*")|\s+[^\]]*)?\s*\]\s*(?:[#;].*)?$/.exec(line);
			if (header) {
				section = (header[1] as string).toLowerCase();
				continue;
			}
			const kv = /^\s*([A-Za-z0-9-]+)\s*(?:=\s*(.*?))?\s*$/.exec(line);
			if (!kv) continue;
			const key = (kv[1] as string).toLowerCase();
			const value = kv[2] ?? "true";
			if (section === "core" && coreAllowed.has(key)) kept.core?.push(`\t${key} = ${value}`);
			// F-26: copy repo core.autocrlf/core.eol only as validated enums
			// so a CRLF worktree clean under the repo's own EOL settings is
			// not falsely reported modified by the LF-pinned sanitized
			// status; enum scalars cannot execute driver commands.
			else if (
				section === "core" &&
				((key === "autocrlf" && /^(true|false|input)$/i.test(value)) ||
					(key === "eol" && /^(lf|crlf|native)$/i.test(value)))
			)
				kept.core?.push(`\t${key} = ${value.toLowerCase()}`);
			else if (section === "extensions" && (key === "objectformat" || key === "refstorage"))
				kept.extensions?.push(`\t${key} = ${value}`);
		}
	} catch {
		/* no readable config: defaults below */
	}
	const core = kept.core ?? [];
	if (!core.some((l) => l.startsWith("\trepositoryformatversion")))
		core.push("\trepositoryformatversion = 0");
	if (!core.some((l) => l.startsWith("\tbare"))) core.push("\tbare = false");
	// F-26: defaults only when the repo config did not supply a validated
	// autocrlf/eol above (kept copies win, matching real-git status).
	if (!core.some((l) => l.startsWith("\tautocrlf"))) core.push("\tautocrlf = false");
	if (!core.some((l) => l.startsWith("\teol"))) core.push("\teol = lf");
	const ext = kept.extensions ?? [];
	return `[core]\n${core.join("\n")}\n${ext.length ? `[extensions]\n${ext.join("\n")}\n` : ""}`;
}
/**
 * Effective `core.excludesFile` for `root`: queried with the real global/
 * system config (the hardened status env nulls both), falling back to a
 * manual parse of XDG global, `~/.gitconfig`, then repo config (last wins).
 * Null when no config sets it (git then uses its default ignore file).
 */
function configuredExcludesFile(root: string, commonDir: string): string | null {
	try {
		const env: Record<string, string | undefined> = { ...process.env };
		for (const key of Object.keys(env)) {
			if (
				(AMBIENT_GIT_ENV_KEYS as readonly string[]).includes(key) ||
				/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key) ||
				key === "GIT_CONFIG_COUNT" ||
				key === "GIT_CONFIG_PARAMETERS"
			)
				delete env[key];
		}
		env.GIT_TERMINAL_PROMPT = "0";
		const raw = execFileSync(
			"git",
			[
				...HARDENED_GIT_ARGS,
				"-c",
				`safe.directory=${resolve(root)}`,
				"-C",
				root,
				"config",
				"--get",
				"core.excludesfile",
			],
			{ encoding: "utf8", env: env as Record<string, string>, maxBuffer: GIT_MAX_BUFFER },
		).trim();
		if (raw !== "") return raw;
	} catch {
		/* no configured value (or unreadable): manual parse below */
	}
	const home = process.env.HOME || homedir();
	const xdg = process.env.XDG_CONFIG_HOME
		? join(process.env.XDG_CONFIG_HOME, "git", "config")
		: join(home, ".config", "git", "config");
	let found: string | null = null;
	for (const path of [xdg, join(home, ".gitconfig"), join(commonDir, "config")]) {
		try {
			let section = "";
			for (const line of readFileSync(path, "utf8").split("\n")) {
				const header =
					/^\s*\[\s*([A-Za-z0-9_-]+)(?:\s+("[^"]*")|\s+[^\]]*)?\s*\]\s*(?:[#;].*)?$/.exec(line);
				if (header) {
					section = (header[1] as string).toLowerCase();
					continue;
				}
				if (section !== "core") continue;
				const kv = /^\s*([A-Za-z0-9-]+)\s*(?:=\s*(.*?))?\s*$/.exec(line);
				if (kv && (kv[1] as string).toLowerCase() === "excludesfile")
					found = (kv[2] ?? "").trim().replace(/^"(.*)"$/, "$1");
			}
		} catch {
			/* missing file: keep any earlier value */
		}
	}
	return found !== null && found !== "" ? found : null;
}

/** Expands `~`/`~/` and resolves a relative excludesFile to an existing file when one is found. */
function expandExcludesPath(value: string, root: string, commonDir: string): string {
	const v = value.trim().replace(/^"(.*)"$/, "$1");
	const home = process.env.HOME || homedir();
	if (v === "~") return home;
	if (v.startsWith("~/")) return join(home, v.slice(2));
	if (isAbsolute(v)) return v;
	for (const candidate of [resolve(root, v), resolve(commonDir, v), resolve(home, v)]) {
		if (existsSync(candidate)) return candidate;
	}
	return resolve(root, v);
}

/**
 * `git status --porcelain` against a throwaway GIT_DIR holding only a
 * sanitized config (allowlisted scalars, no includes, no driver commands), a
 * copy of HEAD and the index, and symlinks to the real objects/refs. A
 * crafted checkout's filter.<name>.clean therefore has no command to run,
 * and the real index is never refreshed in place.
 */
function gitStatusPorcelain(repoRoot: string): string {
	const root = resolve(repoRoot);
	const gitDir = execFileSync(
		"git",
		[
			...HARDENED_GIT_ARGS,
			"-c",
			`safe.directory=${root}`,
			"-C",
			root,
			"rev-parse",
			"--absolute-git-dir",
		],
		{ encoding: "utf8", env: hardenedGitEnv() },
	).trim();
	const commonRaw = execFileSync(
		"git",
		[
			...HARDENED_GIT_ARGS,
			"-c",
			`safe.directory=${root}`,
			"-C",
			root,
			"rev-parse",
			"--git-common-dir",
		],
		{ encoding: "utf8", env: hardenedGitEnv() },
	).trim();
	const commonDir = isAbsolute(commonRaw) ? commonRaw : resolve(root, commonRaw);
	const tmp = mkdtempSync(join(tmpdir(), "kb-gen-status-"));
	try {
		// Linked worktrees split HEAD/index (per-worktree gitDir) from
		// objects/refs/config (common dir). A sanitized fake common dir -
		// symlinks to the real objects/refs, allowlisted config only, no
		// info/attributes or driver sections - plus a per-worktree GIT_DIR
		// pointing at it via commondir/GIT_COMMON_DIR keeps status off the
		// untrusted checkout config entirely; never fall back to running
		// status on the original repo, whose config could run filter
		// drivers during index refresh.
		const linked = resolve(gitDir) !== resolve(commonDir);
		const fakeCommon = linked ? join(tmp, "common") : tmp;
		const statusGitDir = linked ? join(tmp, "gitdir") : tmp;
		if (linked) {
			mkdirSync(fakeCommon, { recursive: true });
			mkdirSync(statusGitDir, { recursive: true });
		}
		if (existsSync(join(gitDir, "index.lock")))
			throw new GenerationError(
				`git index.lock present in ${gitDir}; refusing to copy a possibly torn index snapshot for status`,
			);
		if (existsSync(join(commonDir, "objects")))
			symlinkSync(join(commonDir, "objects"), join(fakeCommon, "objects"), "dir");
		if (existsSync(join(commonDir, "refs")))
			symlinkSync(join(commonDir, "refs"), join(fakeCommon, "refs"), "dir");
		if (existsSync(join(commonDir, "reftable")))
			symlinkSync(join(commonDir, "reftable"), join(fakeCommon, "reftable"), "dir");
		if (existsSync(join(commonDir, "packed-refs")))
			symlinkSync(join(commonDir, "packed-refs"), join(fakeCommon, "packed-refs"), "file");
		writeFileSync(join(statusGitDir, "HEAD"), readFileSync(join(gitDir, "HEAD"), "utf8"));
		if (existsSync(join(gitDir, "index")))
			writeFileSync(join(statusGitDir, "index"), readFileSync(join(gitDir, "index")));
		// Split-index: the copied index's link extension references
		// sharedindex.* files; copy them (content-addressed names) into
		// both fake dirs or sanitized status fails on a clean checkout.
		for (const srcDir of [gitDir, commonDir]) {
			let names: string[] = [];
			try {
				names = readdirSync(srcDir);
			} catch {
				continue;
			}
			for (const name of names) {
				if (!name.startsWith("sharedindex.")) continue;
				for (const destDir of [statusGitDir, fakeCommon]) {
					const dest = join(destDir, name);
					if (existsSync(dest)) continue;
					try {
						writeFileSync(dest, readFileSync(join(srcDir, name)));
					} catch {
						// Unreadable sharedindex: status fails closed below.
					}
				}
			}
		}
		writeFileSync(join(fakeCommon, "config"), sanitizedGitConfig(commonDir));
		// Honour .git/info/exclude: without it, files ignored only there look
		// untracked/dirty against the sanitized config and falsely refuse.
		try {
			const excludeSrc = join(commonDir, "info", "exclude");
			if (existsSync(excludeSrc)) {
				mkdirSync(join(fakeCommon, "info"), { recursive: true });
				writeFileSync(join(fakeCommon, "info", "exclude"), readFileSync(excludeSrc));
			}
		} catch {
			// Unreadable exclude file: status falls back to tracked-files-only view.
		}
		// F-19: do NOT copy info/attributes into the fake git dir.
		// Status below pins GIT_ATTR_SOURCE to the empty tree, so
		// worktree .gitattributes (filter/textconv/working-tree-encoding/
		// eol/text assignments) cannot affect status either.
		// Honour core.excludesFile (repo/global config): the hardened env
		// nulls global/system config and the sanitized config drops
		// excludesfile, so without copying it (regular files only) a file
		// ignored only there looks untracked/dirty and falsely refuses.
		// A missing/unreadable configured file gets an empty copy so the
		// default ignore file stays suppressed, matching real git.
		try {
			const configured = configuredExcludesFile(root, commonDir);
			if (configured !== null && configured.trim() !== "") {
				const dest = join(tmp, "excludesFile");
				let copied = false;
				try {
					const src = expandExcludesPath(configured, root, commonDir);
					const st = statSync(src);
					if (st.isFile() && st.size <= 10 * 1024 * 1024) {
						writeFileSync(dest, readFileSync(src));
						copied = true;
					}
				} catch {
					// Missing/unreadable: empty copy below.
				}
				if (!copied) writeFileSync(dest, "");
				const cfgPath = join(fakeCommon, "config");
				writeFileSync(
					cfgPath,
					`${readFileSync(cfgPath, "utf8").trimEnd()}\n[core]\n\texcludesfile = ${dest}\n`,
				);
			}
		} catch {
			// Unresolvable excludesFile: status proceeds without it.
		}
		if (linked) writeFileSync(join(statusGitDir, "commondir"), `${fakeCommon}\n`);
		return execFileSync(
			"git",
			[
				"--no-pager",
				"--no-optional-locks",
				...HARDENED_GIT_ARGS,
				"-c",
				`safe.directory=${root}`,
				"-c",
				`safe.directory=${tmp}`,
				"-c",
				`safe.directory=${statusGitDir}`,
				"-c",
				`safe.directory=${fakeCommon}`,
				"-C",
				root,
				"status",
				"--porcelain",
				"--ignore-submodules=all",
			],
			{
				encoding: "utf8",
				maxBuffer: GIT_MAX_BUFFER,
				env: hardenedGitEnv(
					linked
						? {
								GIT_DIR: statusGitDir,
								GIT_COMMON_DIR: fakeCommon,
								GIT_WORK_TREE: root,
								GIT_INDEX_FILE: join(statusGitDir, "index"),
								// F-19: pin attributes to empty tree for status too.
								GIT_ATTR_SOURCE: EMPTY_TREE_SHA,
							}
						: {
								GIT_DIR: tmp,
								GIT_WORK_TREE: root,
								GIT_INDEX_FILE: join(tmp, "index"),
								GIT_ATTR_SOURCE: EMPTY_TREE_SHA,
							},
				),
			},
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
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

/**
 * Fails unless every *initialized* gitlink (submodule) recorded at `headSha`
 * is checked out clean at that commit. Porcelain runs with
 * --ignore-submodules=all against the sanitized fake git dir, so this
 * explicit check is the gate for HEAD and cleanliness (recursing into
 * nested submodules). Uninitialized submodules (no `.git` marker of their
 * own, e.g. an empty placeholder dir) are skipped: their files are simply
 * absent from the walk, as before this check existed.
 */
function assertSubmodulesAtHead(repoRoot: string, headSha: string): void {
	let raw: string;
	try {
		raw = gitOut(repoRoot, ["ls-tree", "-r", "-z", headSha]);
	} catch {
		throw new GenerationError(
			`repoRoot ${repoRoot} cannot list tree at ${headSha}; cannot verify submodules`,
		);
	}
	for (const record of raw.split("\0")) {
		if (record === "") continue;
		const tab = record.indexOf("\t");
		const meta = tab >= 0 ? record.slice(0, tab).split(" ") : [];
		if (meta[0] !== "160000" || meta[2] === undefined) continue;
		const expected = (meta[2] as string).toLowerCase();
		const subPath = tab >= 0 ? record.slice(tab + 1) : "";
		// F-27: git reports POSIX paths on every platform; split on `/`
		// (and `\` only where that is the separator, i.e. Windows, where a
		// backslash can never be a filename character).
		const subAbs = join(resolve(repoRoot), ...subPath.split(sep === "\\" ? /[\\/]/ : "/"));
		if (!existsSync(join(subAbs, ".git"))) {
			// Uninitialized submodule: skip regardless of placeholder
			// contents (missing/empty dir, stale `.gitkeep`, leftovers).
			// Its paths contribute nothing to the HEAD pin, so a full
			// walk simply skips them instead of indexing unverified files.
			continue;
		}
		let actual = "";
		try {
			actual = execFileSync(
				"git",
				[
					...HARDENED_GIT_ARGS,
					"-c",
					`safe.directory=${subAbs}`,
					"-c",
					`safe.directory=${resolve(repoRoot)}`,
					"-C",
					subAbs,
					"rev-parse",
					"HEAD",
				],
				{ encoding: "utf8", env: hardenedGitEnv(), maxBuffer: GIT_MAX_BUFFER },
			)
				.trim()
				.toLowerCase();
		} catch {
			actual = "";
		}
		// A present `.git` marker must resolve to this submodule's own
		// toplevel: any failure/mismatch is a broken initialized submodule,
		// not an uninitialized placeholder (handled above), so fail closed.
		try {
			const top = execFileSync(
				"git",
				[
					...HARDENED_GIT_ARGS,
					"-c",
					`safe.directory=${subAbs}`,
					"-C",
					subAbs,
					"rev-parse",
					"--show-toplevel",
				],
				{ encoding: "utf8", env: hardenedGitEnv(), maxBuffer: GIT_MAX_BUFFER },
			).trim();
			const topReal = realpathSync(top);
			const subReal = realpathSync(subAbs);
			if (topReal !== subReal)
				throw new GenerationError(
					`submodule ${subPath} in ${repoRoot} resolves to ${topReal}, not its own worktree ${subReal}, so it cannot be verified at ${expected} recorded at headSha ${headSha}; initialise/update the submodule before applying`,
				);
		} catch (error) {
			if (error instanceof GenerationError) throw error;
			throw new GenerationError(
				`submodule ${subPath} in ${repoRoot} is present but cannot be verified (rev-parse --show-toplevel failed), not ${expected} recorded at headSha ${headSha}; initialise/update the submodule before applying`,
			);
		}
		if (actual === "" || !HEX40.test(actual))
			throw new GenerationError(
				`submodule ${subPath} in ${repoRoot} is present but its HEAD cannot be resolved, not ${expected} recorded at headSha ${headSha}; initialise/update the submodule before applying`,
			);
		if (actual !== expected)
			throw new GenerationError(
				`submodule ${subPath} in ${repoRoot} is at ${actual}, not ${expected} recorded at headSha ${headSha}; update the submodule before applying`,
			);
		let subStatus: string;
		try {
			subStatus = gitStatusPorcelain(subAbs);
		} catch {
			throw new GenerationError(
				`submodule ${subPath} in ${repoRoot} cannot be verified clean; refusing to index it at ${actual}`,
			);
		}
		if (subStatus.trim() !== "")
			throw new GenerationError(
				`submodule ${subPath} in ${repoRoot} has a dirty working tree at ${actual}; commit or stash submodule changes before applying`,
			);
		assertSubmodulesAtHead(subAbs, actual);
	}
}

/**
 * F-16: fails unless `repoRoot`'s realpath is the worktree toplevel. A
 * subdirectory root makes ls-tree/walk paths prefix-relative while diff
 * paths stay toplevel-relative, silently splitting one corpus across bases.
 */
function assertRepoRootIsTopLevel(repoRoot: string): void {
	let top: string;
	try {
		top = gitOut(repoRoot, ["rev-parse", "--show-toplevel"]).trim();
	} catch {
		throw new GenerationError(
			`repoRoot ${repoRoot} is not a git checkout (rev-parse --show-toplevel failed); cannot verify it is the worktree toplevel`,
		);
	}
	let topReal: string;
	let rootReal: string;
	try {
		topReal = realpathSync(top);
		rootReal = realpathSync(resolve(repoRoot));
	} catch {
		throw new GenerationError(
			`repoRoot ${repoRoot} cannot be resolved to verify it is the worktree toplevel ${top || "<unknown>"}`,
		);
	}
	if (topReal !== rootReal)
		throw new GenerationError(
			`repoRoot ${repoRoot} is not the worktree toplevel ${topReal}; pass --repo-root at the toplevel (or run from it) so indexed, pinned, and diff paths share one base`,
		);
}

/** Fails unless `repoRoot` is a clean git checkout exactly at `headSha`. */
function assertCheckoutAtHead(repoRoot: string, headSha: string): void {
	assertRepoRootIsTopLevel(repoRoot);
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
		throw new GenerationError(
			`repoRoot ${repoRoot} is not a clean git checkout; cannot verify working tree`,
		);
	}
	// F-27: report a dirty top-level tree before recursing into submodule
	// status checks (each spawns its own fake-git-dir status).
	if (status.trim() !== "")
		throw new GenerationError(
			`repoRoot ${repoRoot} has a dirty working tree; commit or stash changes before applying`,
		);
	assertSubmodulesAtHead(repoRoot, headSha);
}

/** Checkpoints the WAL into the main DB file, failing when the checkpoint is busy. */
function walCheckpointTruncate(db: Database): void {
	const row = db
		.query<{ busy: number; log: number; checkpointed: number }, []>(
			"PRAGMA wal_checkpoint(TRUNCATE)",
		)
		.get();
	if (row !== null && row !== undefined && row.busy !== 0)
		throw new GenerationError(
			"wal_checkpoint(TRUNCATE) was busy; refusing to copy a partial bundle",
		);
}

/**
 * After checkpoint + close, the main DB file must carry every write: a
 * non-empty `-wal` sidecar means stamped writes were never folded in, and
 * hashing/renaming only the main file would silently lose them (the
 * sidecars are discarded with the bundle). Fail closed, then drop sidecars.
 */
function assertBundleFolded(bundlePath: string): void {
	const walPath = `${bundlePath}-wal`;
	try {
		const walSt = lstatSync(walPath);
		if (walSt.isSymbolicLink() || !walSt.isFile() || walSt.size > 0)
			throw new GenerationError(
				`WAL sidecar ${walPath} is non-regular or non-empty after checkpoint and close; refusing to hash or record a partial bundle`,
			);
	} catch (error) {
		if (error instanceof GenerationError) throw error;
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	for (const suffix of ["-wal", "-shm", "-journal"])
		rmSync(`${bundlePath}${suffix}`, { force: true });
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
	assertRepoRootIsTopLevel(repoRoot);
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
		const match = /^([AMDRCTUX])\d*$/.exec(statusToken);
		if (match === null)
			throw new GenerationError(
				`malformed git diff --name-status -z stream: unexpected status token ${JSON.stringify(statusToken)}`,
			);
		const letter = match[1] as string;
		const paths: string[] = [];
		const needed = letter === "R" || letter === "C" ? 2 : 1;
		while (paths.length < needed && i + 1 < tokens.length) {
			i += 1;
			paths.push(tokens[i] as string);
		}
		if (paths.length < needed || paths.some((p) => p === ""))
			throw new GenerationError(
				`malformed git diff --name-status -z stream: truncated or empty path for status ${letter}`,
			);
		if (letter === "R") {
			out.push({ path: paths[1] as string, status: "R", oldPath: paths[0] as string });
		} else if (letter === "A" || letter === "M" || letter === "D" || letter === "T") {
			out.push({ path: paths[0] as string, status: letter });
		} else if (letter === "U" || letter === "X") {
			// F-21: unmerged/unknown statuses from conflict ranges are
			// handled explicitly as modifications (re-indexed at HEAD or
			// treated as not-indexed if absent from the walk), not a
			// malformed-stream throw on otherwise valid repos.
			out.push({ path: paths[0] as string, status: "M" });
		} else if (letter === "C") {
			out.push({ path: paths[1] as string, status: "A" });
		}
	}
	out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return out;
}

/**
 * Maps each final-component symlink in the tree at `sha` to the canonical
 * in-tree path it ultimately resolves to (following symlink chains and
 * intermediate directory symlinks; dangling targets map to their lexical
 * in-tree path). Full builds index such a link under its own path, so an
 * incremental apply must re-index every link whose resolved target is in
 * the changed set - otherwise the link keeps stale chunks stamped with
 * the new headSha.
 */
function symlinkTargetMap(root: string, sha: string): Map<string, string> {
	const tree = new Map<string, HeadTreeEntry>();
	try {
		for (const record of gitOut(root, ["ls-tree", "-r", "-z", sha]).split("\0")) {
			if (record === "") continue;
			const tab = record.indexOf("\t");
			if (tab < 0) continue;
			const meta = record.slice(0, tab).split(" ");
			if (meta[0] === undefined || meta[2] === undefined) continue;
			tree.set(record.slice(tab + 1), { mode: meta[0], oid: meta[2] });
		}
	} catch {
		throw new GenerationError(
			`cannot list tree at ${sha} in ${root}; cannot identify symlink targets`,
		);
	}
	const blobText = (oid: string): string | null => {
		try {
			return gitOut(root, ["cat-file", "blob", oid]);
		} catch {
			return null;
		}
	};
	const lexicalTarget = (linkRel: string, target: string): string | null => {
		if (target === "") return null;
		if (isAbsolute(target)) {
			const rel = relative(resolve(root), resolve(target)).split(sep).join("/");
			if (rel !== "" && rel !== ".." && !rel.startsWith("../")) return rel;
			try {
				const realRel = relative(realpathSync(resolve(root)), realpathSync(resolve(root, target)))
					.split(sep)
					.join("/");
				if (realRel !== "" && realRel !== ".." && !realRel.startsWith("../")) return realRel;
			} catch {
				// Fall through to null below.
			}
			return null;
		}
		const segs = linkRel.includes("/") ? linkRel.slice(0, linkRel.lastIndexOf("/")).split("/") : [];
		for (const seg of target.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") {
				if (segs.length === 0) return null;
				segs.pop();
			} else segs.push(seg);
		}
		return segs.length > 0 ? segs.join("/") : null;
	};
	const resolveCanonical = (rel: string, seen: ReadonlySet<string>): string => {
		const entry = tree.get(rel);
		if (entry !== undefined) {
			if (entry.mode !== "120000" || seen.has(rel)) return rel;
			const text = blobText(entry.oid);
			const targetRel = text === null ? null : lexicalTarget(rel, text);
			if (targetRel === null) return rel;
			return resolveCanonical(targetRel, new Set([...seen, rel]));
		}
		let bestPath = "";
		for (const [p, e] of tree) {
			if (
				e.mode === "120000" &&
				rel.startsWith(`${p}/`) &&
				p.length > bestPath.length &&
				!seen.has(p)
			)
				bestPath = p;
		}
		if (bestPath === "") return rel;
		const bestEntry = tree.get(bestPath) as HeadTreeEntry;
		const text = blobText(bestEntry.oid);
		const targetRel = text === null ? null : lexicalTarget(bestPath, text);
		if (targetRel === null) return rel;
		const resolvedDir = resolveCanonical(targetRel, new Set([...seen, bestPath]));
		return `${resolvedDir}/${rel.slice(bestPath.length + 1)}`;
	};
	const out = new Map<string, string>();
	for (const [p, entry] of tree) {
		if (entry.mode !== "120000") continue;
		const resolved = resolveCanonical(p, new Set());
		// Keep dangling resolutions too: if the target was deleted/renamed
		// away in this range, the link blob is unchanged (absent from the
		// changed set) yet now dangling at HEAD. Callers expand a changed
		// target to a D entry for the link, matching a full build (which
		// never walks a dangling link), instead of carrying stale rows.
		if (resolved !== p) out.set(p, resolved);
	}
	return out;
}

/**
 * Rejects an ambiguous changed set before any write: duplicate target paths
 * (including a `D` paired with a later add of the same path, where deleting
 * first and inserting last would silently let one entry clobber the other),
 * duplicate rename sources, a rename without `oldPath`, a self-rename, an
 * `oldPath` on a non-rename entry, and empty/absolute/`..` path segments.
 * A rename source that is another entry's target (chained rename A->B, B->C)
 * stays legal: targets remain unique and the delete-before-insert
 * transaction plus per-entry integrity check handle it.
 */
function validateChangedSet(changedSet: ChangedFile[]): void {
	const validPath = (path: unknown): path is string =>
		typeof path === "string" &&
		path !== "" &&
		!isAbsolute(path) &&
		!/^[A-Za-z]:/.test(path) &&
		// Allow tab: deriveChangedSet's -z parsing preserves it inside
		// filenames and SQLite/manifests/git -z all carry it intact. LF/CR
		// are rejected instead: several git/filesystem paths trim or
		// normalise them, so accepting them would mis-record the path
		// downstream rather than fail closed here.
		!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\\]/.test(path) &&
		!path.includes("\n") &&
		!path.includes("\r") &&
		path.split("/").every(
			(seg) =>
				seg !== "" &&
				seg !== "." &&
				seg !== ".." &&
				// F-21: segment ending in '.'/' ' (incl. "..." / "dir ") is
				// normalised away by Windows git/filesystems, so the same
				// logical path could be recorded under two spellings.
				!seg.endsWith(".") &&
				!seg.endsWith(" ") &&
				!/^[A-Za-z]:$/.test(seg),
		);
	const targets = new Set<string>();
	const sources = new Set<string>();
	for (const entry of changedSet) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			!validPath(entry.path) ||
			!(["A", "M", "D", "R", "T"] as const).includes(entry.status)
		)
			throw new GenerationError(
				`invalid changed-set entry ${JSON.stringify(entry)}: path must be a non-empty relative path and status one of A/M/D/R/T`,
			);
		if (targets.has(entry.path))
			throw new GenerationError(
				`invalid changed set: duplicate path ${entry.path}; each path may appear only once (a delete and a re-add of the same path cannot share one changed set)`,
			);
		targets.add(entry.path);
		if (entry.status === "R") {
			if (!validPath(entry.oldPath))
				throw new GenerationError(
					`invalid changed-set entry for ${entry.path}: rename requires a valid oldPath`,
				);
			if (entry.oldPath === entry.path)
				throw new GenerationError(
					`invalid changed-set entry for ${entry.path}: rename oldPath is the path itself`,
				);
			if (sources.has(entry.oldPath))
				throw new GenerationError(`invalid changed set: duplicate rename oldPath ${entry.oldPath}`);
			sources.add(entry.oldPath);
		} else if (entry.oldPath !== undefined) {
			throw new GenerationError(
				`invalid changed-set entry for ${entry.path}: oldPath is only valid on a rename entry`,
			);
		}
	}
}

export interface HeldLock {
	events: LockEvent[];
	/** Revalidates lock dir inode + pid-file token; throws GenerationLockError when stolen. */
	assertHeld: () => void;
	release: () => void;
}

/**
 * Takes the generations lock beside the pointer. The lock is a directory
 * created with one atomic mkdir and held for the whole critical section, so
 * there is no window where a contender can observe a half-created lock: a
 * holder that has not written its pid file yet is still a live holder. Only
 * a lock whose recorded PID is provably dead (and not our own PID, which
 * means a concurrent same-process call) is reclaimed, and the reclaim is
 * recorded; any live or unreadable holder refuses.
 */
export function acquireLock(dir: string, pid: number, now: () => Date): HeldLock {
	mkdirSync(resolve(dir), { recursive: true });
	const lockPath = join(resolve(dir), "generations.lock");
	const events: LockEvent[] = [];
	const holderPidOfAt = (path: string): number | null => {
		try {
			const raw =
				existsSync(path) && existsSync(join(path, "pid"))
					? readFileSync(join(path, "pid"), "utf8")
					: readFileSync(path, "utf8");
			const match = /pid=(\d+)/.exec(raw);
			return match ? Number(match[1]) : null;
		} catch {
			return null;
		}
	};
	const holderPidOf = (): number | null => holderPidOfAt(lockPath);
	const isAlive = (holder: number): boolean => {
		try {
			process.kill(holder, 0);
			return true;
		} catch (error) {
			return error instanceof Error && "code" in error && error.code === "EPERM";
		}
	};
	// Sweep reclaim/release orphans left by a crashed contender (its pid is
	// in the dir name); a live owner's in-flight claim/release is untouched.
	try {
		for (const name of readdirSync(resolve(dir))) {
			const orphan = /^generations\.lock\.(?:reclaim|release)-(\d+)-/.exec(name);
			if (orphan === null) continue;
			const owner = Number(orphan[1]);
			if (isAlive(owner) && owner !== pid) continue;
			// F-25: same-pid orphans from a crashed sibling async call must
			// not accumulate forever, but a concurrent same-process call may
			// own an in-flight claim (shared pid): sweep same-pid orphans
			// only past the empty-lock stale age, never fresh ones.
			if (owner === pid) {
				let age = 0;
				try {
					age = Date.now() - statSync(join(resolve(dir), name)).mtimeMs;
				} catch {
					continue;
				}
				if (age <= EMPTY_LOCK_STALE_MS) continue;
			}
			rmSync(join(resolve(dir), name), { recursive: true, force: true });
		}
	} catch {
		// Best-effort sweep; the reclaim path below still works without it.
	}
	for (;;) {
		try {
			mkdirSync(lockPath);
			break;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			const holderPid = holderPidOf();
			if (holderPid === pid || (holderPid !== null && isAlive(holderPid)))
				throw new GenerationLockError(lockPath, holderPid);
			if (holderPid === null) {
				// Pid-less lock: a holder still between mkdir and pid-write is
				// fresh and refuses; an old one crashed mid-acquire and is
				// reclaimable via the atomic rename claim below (rechecked
				// after the rename, so a late pid write restores it).
				let stale = false;
				try {
					stale = Date.now() - statSync(lockPath).mtimeMs > EMPTY_LOCK_STALE_MS;
				} catch {
					stale = false;
				}
				if (!stale) throw new GenerationLockError(lockPath, null);
			}
			if (holderPidOf() !== holderPid) continue;
			// Claim atomically by rename: only the dir we renamed away is
			// removed, so a fresh holder creating lockPath in the window
			// after the recheck can never have its lock deleted under it.
			const claimedPath = `${lockPath}.reclaim-${pid}-${randomUUID()}`;
			try {
				renameSync(lockPath, claimedPath);
			} catch {
				continue;
			}
			if (holderPidOfAt(claimedPath) !== holderPid) {
				try {
					renameSync(claimedPath, lockPath);
				} catch {
					// A newer lock now occupies lockPath, so the claimed
					// holder's lockPath inode/token revalidation
					// (assertHeld, checked before any generation is
					// recorded) fails closed for it regardless; deleting
					// our claimed copy cannot let it record, and leaving
					// it would orphan `.reclaim-*` dirs forever.
					rmSync(claimedPath, { recursive: true, force: true });
				}
				continue;
			}
			rmSync(claimedPath, { recursive: true, force: true });
			events.push({
				type: "stale-lock-reclaimed",
				...(holderPid !== null ? { pid: holderPid } : {}),
				at: now().toISOString(),
			});
		}
	}
	const token = randomUUID();
	// Bind this acquire to the exact directory mkdir created: if a stale-lock
	// reclaim renamed our (still pid-less) dir away and a successor recreated
	// lockPath while we were suspended before the pid write, the inode differs
	// and the wx pid write below cannot overwrite the successor's pid/token.
	const lockIdentity = ((): { dev: bigint; ino: bigint } | null => {
		// Identity comes from an fd opened on the dir we just created, not a
		// later path stat: a path stat taken after a >EMPTY_LOCK_STALE_MS
		// suspension could capture a successor's recreated dir and defeat
		// revalidation. The fd binds the inode that existed at open time.
		let dirFd: number | undefined;
		try {
			dirFd = openSync(lockPath, "r");
			const stats = fstatSync(dirFd, { bigint: true });
			return { dev: stats.dev, ino: stats.ino };
		} catch {
			try {
				const stats = statSync(lockPath, { bigint: true });
				return { dev: stats.dev, ino: stats.ino };
			} catch {
				return null;
			}
		} finally {
			if (dirFd !== undefined) {
				try {
					closeSync(dirFd);
				} catch {
					// Already closed.
				}
			}
		}
	})();
	const sameLockDir = (path: string = lockPath): boolean => {
		if (lockIdentity === null) return false;
		try {
			const stats = statSync(path, { bigint: true });
			return stats.dev === lockIdentity.dev && stats.ino === lockIdentity.ino;
		} catch {
			return false;
		}
	};
	const tokenOf = (raw: string): string | undefined => /token=([0-9a-fA-F-]+)/.exec(raw)?.[1];
	try {
		writeFileSync(
			join(lockPath, "pid"),
			`pid=${pid} token=${token} startedAt=${now().toISOString()}\n`,
			{
				flag: "wx",
			},
		);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST")
			throw new GenerationLockError(lockPath, holderPidOf());
		// Do not leave a pid-less lock behind a swallowed failure: remove
		// our (still pid-less) lock dir and fail the acquire.
		try {
			if (sameLockDir() && holderPidOf() === null)
				rmSync(lockPath, { recursive: true, force: true });
		} catch {
			// Age-based reclaim above covers a removal failure here.
		}
		throw error;
	}
	// Revalidate after the pid write: our dir may have been reclaimed and
	// replaced between mkdir and the write above. Only proceed while lockPath
	// is still the directory we created and its pid file still carries our
	// token; never delete a successor's lock on this failure path.
	if (!sameLockDir()) throw new GenerationLockError(lockPath, holderPidOf());
	try {
		const raw = readFileSync(join(lockPath, "pid"), "utf8");
		const heldPid = /pid=(\d+)/.exec(raw);
		if (tokenOf(raw) !== token || heldPid === null || Number(heldPid[1]) !== pid)
			throw new GenerationLockError(lockPath, holderPidOf());
	} catch (error) {
		if (error instanceof GenerationLockError) throw error;
		throw new GenerationLockError(lockPath, holderPidOf());
	}
	events.push({ type: "lock-acquired", pid, at: now().toISOString() });
	return {
		events,
		assertHeld: () => {
			if (!sameLockDir()) throw new GenerationLockError(lockPath, holderPidOf());
			let raw: string;
			try {
				raw = readFileSync(join(lockPath, "pid"), "utf8");
			} catch {
				throw new GenerationLockError(lockPath, holderPidOf());
			}
			const heldPid = /pid=(\d+)/.exec(raw);
			if (tokenOf(raw) !== token || heldPid === null || Number(heldPid[1]) !== pid)
				throw new GenerationLockError(lockPath, holderPidOf());
		},
		release: () => {
			// Claim the dir by atomic rename first, so only a dir verified
			// (inode + token) as ours is ever deleted, never a successor's.
			const releasePath = `${lockPath}.release-${pid}-${randomUUID()}`;
			try {
				renameSync(lockPath, releasePath);
			} catch {
				try {
					if (sameLockDir() && holderPidOf() === null)
						rmSync(lockPath, { recursive: true, force: true });
				} catch {
					// Best-effort; age-based reclaim covers a stuck lock.
				}
				return;
			}
			let ours = false;
			let pidLessOurs = false;
			try {
				const raw = readFileSync(join(releasePath, "pid"), "utf8");
				const heldToken = tokenOf(raw);
				const heldPid = /pid=(\d+)/.exec(raw);
				ours =
					sameLockDir(releasePath) &&
					(heldToken !== undefined
						? heldToken === token
						: heldPid !== null && Number(heldPid[1]) === pid);
			} catch {
				// Pid file unreadable/missing: still ours to remove only when
				// the renamed dir is our inode and it is pid-less.
				pidLessOurs = sameLockDir(releasePath) && holderPidOfAt(releasePath) === null;
			}
			if (ours || pidLessOurs) {
				rmSync(releasePath, { recursive: true, force: true });
				return;
			}
			try {
				renameSync(releasePath, lockPath);
			} catch {
				rmSync(releasePath, { recursive: true, force: true });
			}
		},
	};
}

function countRows(db: Database, table: "chunks" | "kb_files"): number {
	const row = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
	return row?.n ?? 0;
}

/** Manifest file count in every branch: all kb_files rows, incl. zero-chunk files (docCount counts chunk-bearing docs only). */
function countChunkFiles(db: Database): number {
	return countRows(db, "kb_files");
}

function setMeta(db: Database, key: string, value: string): void {
	db.query(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(key, value);
}

/** Marks bundles older than the retained window as pruned (no file deletion yet). */
function markPruned(pointer: GenerationPointer): void {
	const keepFrom = pointer.currentGeneration - RETAINED_GENERATIONS;
	for (const entry of pointer.generations) {
		if (entry.generation < keepFrom && entry.pruned !== true) entry.pruned = true;
	}
}

/** Deletes bundle files for entries already marked pruned in the committed pointer. */
function pruneFiles(pointer: GenerationPointer, dir: string): void {
	for (const entry of pointer.generations) {
		if (entry.pruned === true) {
			// F-74 audit: never delete via a raw pointer-supplied name.
			const bundlePath = generationBundlePath(dir, entry);
			if (bundlePath !== null) rmSync(bundlePath, { force: true });
			const manifestPath = generationManifestPath(dir, entry);
			if (manifestPath !== null) rmSync(manifestPath, { force: true });
		}
	}
}

function recordGeneration(
	dir: string,
	pointer: GenerationPointer | null,
	manifest: GenerationManifest,
	bundlePath: string,
	assertHeld?: () => void,
): GenerationPointer {
	assertHeld?.();
	// Re-read the on-disk pointer: a contender that lost its lock dir
	// mid-update must not record over a generation recorded meanwhile
	// (last-writer-wins), even from a stale in-memory pointer snapshot.
	const onDisk = readGenerationPointer(dir);
	if (pointer === null) {
		if (onDisk !== null)
			throw new GenerationError(
				`generations already exist in ${resolve(dir)}; refusing to record over them`,
			);
	} else if (
		onDisk === null ||
		onDisk.currentGeneration !== pointer.currentGeneration ||
		onDisk.headSha !== pointer.headSha ||
		onDisk.generations.length !== pointer.generations.length
	) {
		throw new GenerationError(
			"generations pointer changed during update; refusing to record a stale generation",
		);
	}
	if (pointer !== null && pointer.generations.some((e) => e.generation >= manifest.generation))
		throw new GenerationError(
			`refusing to record generation ${manifest.generation} over existing generations in ${resolve(dir)}; generations must increase monotonically`,
		);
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
		generations: [...(pointer?.generations ?? []), entry].sort(
			(a, b) => a.generation - b.generation,
		),
	};
	manifest.dbSha256 = entry.sha256;
	try {
		writeJsonAtomic(join(generationsDir(dir), entry.manifestFile), manifest);
		markPruned(next);
		assertHeld?.();
		writeJsonAtomic(pointerPath(dir), next);
	} catch (error) {
		// No pointer entry was committed: remove the orphaned bundle and
		// manifest so generation N is not left occupied by unrecorded files.
		rmSync(bundlePath, { force: true });
		rmSync(join(generationsDir(dir), entry.manifestFile), { force: true });
		throw error;
	}
	pruneFiles(next, dir);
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
		// Generation 0 must only ever record a resolvable HEAD on a clean
		// checkout, exactly as apply requires: never an empty buildSha a
		// non-git/unborn root would produce, and never dirty or untracked
		// working-tree content under the HEAD sha.
		const bootstrapHead = gitHeadSha(root);
		if (bootstrapHead === "")
			throw new GenerationError(
				`repoRoot ${root} is not a git checkout at a resolvable HEAD; cannot bootstrap generation 0`,
			);
		assertCheckoutAtHead(root, bootstrapHead);
		mkdirSync(generationsDir(dir), { recursive: true });
		const bundlePath = join(generationsDir(dir), bundleFileName(0));
		const bootstrapPin = makeHeadPin(root, bootstrapHead);
		const result = await buildUnifiedIndex({
			repoRoot: root,
			dbPath: bundlePath,
			embed: deps.embed,
			batchSize: deps.batchSize,
			pinnedHeadPaths: bootstrapPin.paths,
			pinnedHeadText: bootstrapPin.text,
			now,
			pid,
		});
		rmSync(`${bundlePath}.state.json`, { force: true });
		const buildSha = result.state.buildSha.toLowerCase();
		try {
			assertCheckoutAtHead(root, bootstrapHead);
			if (buildSha !== bootstrapHead)
				throw new GenerationError(
					`checkout moved during bootstrap: expected head ${bootstrapHead}, bundle buildSha ${result.state.buildSha || "<none>"}; refusing to record it`,
				);
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${bundlePath}${suffix}`, { force: true });
			throw error;
		}
		// buildUnifiedIndex stamps kb.builder_version with KB_BUILDER_VERSION;
		// restamp with the effective builderVersion (as the incremental and
		// escalated apply paths do) so bundle provenance matches the manifest.
		let bootstrappedFiles = result.docCount;
		try {
			const stampDb = openIndexDb(bundlePath);
			try {
				bootstrappedFiles = countChunkFiles(stampDb);
				stampKbProvenance(stampDb, {
					generation: 0,
					baseSha: buildSha,
					headSha: buildSha,
					builderVersion,
					generatedAt: result.state.builtAt,
				});
				walCheckpointTruncate(stampDb);
			} finally {
				stampDb.close();
			}
			assertBundleFolded(bundlePath);
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${bundlePath}${suffix}`, { force: true });
			throw error;
		}
		const manifest: GenerationManifest = {
			repo: deps.repo ?? deriveRepoSlug(root),
			generation: 0,
			parentGeneration: -1,
			baseSha: buildSha,
			headSha: buildSha,
			builderVersion,
			createdAt: now().toISOString(),
			changedSet: [],
			counts: {
				filesBefore: 0,
				filesAfter: bootstrappedFiles,
				chunksBefore: 0,
				chunksAfter: result.chunkCount,
			},
			dbSha256: "",
			embeddingsPending: 0,
			escalatedToFullBuild: false,
			escalationReason: null,
			lockEvents: lock.events,
		};
		recordGeneration(dir, null, manifest, bundlePath, () => lock.assertHeld());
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
	/** Force the full-build escalation path regardless of changed-set size (Phase D reconciliation). */
	forceFullBuild?: boolean;
	/** Escalation reason recorded in the manifest when `forceFullBuild` triggers the escalation. */
	escalationReason?: string;
}

interface PreparedFile {
	entry: ChangedFile;
	/** Null when the file is not indexable at head (binary/lockfile/oversize) or deleted. */
	indexed: IndexedFile | null;
	contentHash: string;
	/** True when the file was walked and read at head (even if it yielded 0 chunks). */
	wasRead: boolean;
	/** Hash of EOL-normalized worktree text, for HEAD-blob comparison. */
	pinnedHash: string;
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
		if (current === undefined || !isLiveGenerationEntry(current))
			throw new GenerationError(
				`current generation ${pointer.currentGeneration} bundle is missing, pruned, or quarantined`,
			);
		if (current.headSha !== opts.baseSha) throw new WrongBaseError(opts.baseSha, current.headSha);
		assertCheckoutAtHead(root, opts.headSha);

		const changedSet = opts.changedSet ?? deriveChangedSet(root, opts.baseSha, opts.headSha);
		validateChangedSet(changedSet);
		const generation =
			Math.max(pointer.currentGeneration, ...pointer.generations.map((e) => e.generation)) + 1;
		const bundlePath = join(generationsDir(dir), bundleFileName(generation));
		const repo = deps.repo ?? pointer.repo;
		const resolvedCurrentBundle = generationBundlePath(dir, current);
		if (resolvedCurrentBundle === null)
			throw new GenerationError(
				`current generation ${pointer.currentGeneration} has an unsafe bundleFile in the pointer`,
			);
		const currentBundlePath = resolvedCurrentBundle;
		// Verify the current bundle against pointer + manifest before it can be
		// laundered into a new generation: an incremental apply on a hash-
		// mismatched bundle is refused.
		const currentManifest = readGenerationManifest(dir, pointer.currentGeneration);
		let currentSha256 = "";
		try {
			currentSha256 = sha256File(currentBundlePath);
		} catch {
			currentSha256 = "";
		}
		// F-119 note: this meta snapshot and the VACUUM snapshot below are two
		// separate copies (up to 512MB each per apply), both bound to the
		// pointer sha256; the duplication is accepted for simplicity/safety.
		// F-96: main-file sha alone is not enough - a non-empty/unsafe WAL
		// sidecar or meta provenance mismatch must also fail the gate, or the
		// VACUUM INTO snapshot below launders WAL-carried rows into the next
		// generation while the recorded hash certifies only the main file.
		const currentSidecarProblem = sqliteSidecarProblem(currentBundlePath);
		let currentMetaOk = false;
		if (currentSidecarProblem === null && isSafeRegularFile(currentBundlePath)) {
			let metaDb: Database | undefined;
			let metaSnapshot: string | undefined;
			try {
				// F-120: open only an O_NOFOLLOW fd snapshot (hash-bound to the
				// recorded sha), never the caller path after lstat checks.
				metaSnapshot = snapshotSafeRegularFile(currentBundlePath);
				if (sha256SafeRegularFile(metaSnapshot) !== current.sha256)
					throw new GenerationError("current bundle snapshot sha256 mismatch");
				metaDb = new Database(metaSnapshot, { readonly: true });
				const metaRows = metaDb
					.query<{ key: string; value: string }, []>(
						"SELECT key, value FROM meta WHERE key IN ('kb.head_sha', 'kb.generation')",
					)
					.all();
				const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));
				currentMetaOk =
					metaMap.get("kb.head_sha") === current.headSha &&
					metaMap.get("kb.generation") === String(pointer.currentGeneration);
			} catch {
				currentMetaOk = false;
			} finally {
				metaDb?.close();
				if (metaSnapshot !== undefined) removeSafeSnapshot(metaSnapshot);
			}
		}
		const currentIntegrityOk =
			currentSha256 !== "" &&
			currentSha256 === current.sha256 &&
			currentSidecarProblem === null &&
			currentMetaOk &&
			currentManifest !== null &&
			currentManifest.generation === pointer.currentGeneration &&
			currentManifest.headSha === current.headSha &&
			currentManifest.dbSha256 === current.sha256;
		const currentIntegrityDetail = `current generation ${pointer.currentGeneration} bundle sha256 ${currentSha256 || "<unreadable>"} != pointer/manifest record (pointer ${current.sha256}, manifest ${currentManifest?.dbSha256 ?? "<missing>"}, sidecar ${currentSidecarProblem ?? "none"}, metaOk ${currentMetaOk})`;
		// No early throw: the escalated full-build path below may still
		// recover from a drifted bundle; the incremental path re-checks
		// currentIntegrityOk before publishing and refuses there.

		// Work on a scratch copy of the current bundle from here on: the live
		// bundle is never opened read-write, and a legacy (pre-migration) bundle
		// is migrated on the copy, never destructively on the original.
		const scratchPath = join(
			generationsDir(dir),
			`gen-${generation}.scratch-${pid}-${randomUUID()}.db`,
		);
		for (const suffix of ["", "-wal", "-shm", "-journal"])
			rmSync(`${scratchPath}${suffix}`, { force: true });
		// Consistent snapshot via sqlite itself: VACUUM INTO reads a coherent
		// view (WAL included) instead of a torn copy of main file + sidecars.
		// Only the resulting main file is ever renamed into place (see below).
		let scratchFailed = false;
		try {
			if (!isSafeRegularFile(currentBundlePath))
				throw new GenerationError(
					`refusing to open non-regular or oversize current bundle ${currentBundlePath}`,
				);
			assertSafeSqliteDbFile(currentBundlePath);
			// F-120: VACUUM INTO from an O_NOFOLLOW snapshot copy bound to the
			// recorded sha256, never by path on the original (swap-to-FIFO/DB
			// between check and open cannot hang or launder unchecked rows).
			const snapshotPath = snapshotSafeRegularFile(currentBundlePath);
			let srcDb: Database | undefined;
			try {
				if (sha256SafeRegularFile(snapshotPath) !== current.sha256)
					throw new GenerationError("current bundle snapshot sha256 mismatch");
				srcDb = new Database(snapshotPath, { readonly: true });
				if (/[\0-\x1f\x7f]/.test(scratchPath))
					throw new GenerationError(
						"scratch bundle path contains a NUL/control character; refusing to snapshot",
					);
				// VACUUM INTO cannot take a bound parameter; quote() renders
				// the path as a correctly escaped SQLite string literal, so a
				// caller-controlled dir (quotes/newlines included) cannot
				// break out of the literal.
				const quoted = srcDb
					.query<{ q: string }, [string]>("SELECT quote(?) AS q")
					.get(scratchPath)?.q;
				if (quoted === undefined)
					throw new GenerationError("cannot quote scratch bundle path for VACUUM INTO");
				srcDb.exec(`VACUUM INTO ${quoted}`);
			} finally {
				srcDb?.close();
				removeSafeSnapshot(snapshotPath);
			}
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			// F-72: a forced full build (reconciliation) recovers from an
			// unreadable current bundle without needing the scratch copy.
			if (opts.forceFullBuild === true) scratchFailed = true;
			else
				throw error instanceof Error
					? new GenerationError(
							`cannot snapshot current bundle ${currentBundlePath}: ${error.message}`,
						)
					: error;
		}
		let db: Database | undefined;
		let filesBefore = 0;
		let chunksBefore = 0;
		try {
			if (!scratchFailed) {
				db = openIndexDb(scratchPath);
				migrateIndexDb(db);
				filesBefore = countChunkFiles(db);
				chunksBefore = countRows(db, "chunks");
			}
		} catch (error) {
			try {
				db?.close();
			} catch {
				// Discarded below either way.
			}
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			// F-72: forced full build recovers; counts fall back to manifest.
			if (opts.forceFullBuild === true) {
				db = undefined;
				scratchFailed = true;
				filesBefore = currentManifest?.counts.filesAfter ?? 0;
				chunksBefore = currentManifest?.counts.chunksAfter ?? 0;
			} else throw error;
		}

		// Effective size expands gitlink entries to indexed files under
		// their prefix, so a submodule bump cannot bypass the threshold.
		// F-17: this expansion (and the escalated/incremental closes below)
		// must clean up scratch on any throw, not only leak via outer finally.
		let escalate: string | null = null;
		try {
			const indexedEarly =
				db === undefined
					? []
					: db
							.query<{ path: string }, []>("SELECT path FROM kb_files")
							.all()
							.map((row) => row.path);
			const gitlinkEarly = new Set<string>();
			for (const sha of [opts.headSha, opts.baseSha]) {
				try {
					for (const record of gitOut(root, ["ls-tree", "-r", "-z", sha]).split("\0")) {
						if (record === "") continue;
						const tab = record.indexOf("\t");
						if (tab >= 0 && record.slice(0, tab).split(" ")[0] === "160000")
							gitlinkEarly.add(record.slice(tab + 1));
					}
				} catch {
					// Incremental path re-derives gitlinks and fails closed there.
				}
			}
			// Count the fully expanded set (mirroring the incremental expansion
			// below): HEAD-walked files under a changed gitlink (new/bumped
			// submodule) and every symlink resolving to a changed target count,
			// not only previously-indexed paths under the prefix.
			const effectiveEarlyPaths = new Set<string>(
				changedSet.map((e) => e.path).filter((p) => !gitlinkEarly.has(p)),
			);
			// F-21/F-22: any failure expanding the early changed set (git
			// GenerationError or transient fs error) propagates instead of
			// degrading the oversize gate and undercounting symlink dependents.
			const earlyPin = makeHeadPin(root, opts.headSha);
			const earlyWalked = walkRepoSource(root, Number.POSITIVE_INFINITY)
				.filter((f) => earlyPin.paths.has(f.path))
				.map((f) => f.path);
			for (const entry of changedSet) {
				if (gitlinkEarly.has(entry.path)) {
					if (entry.status !== "D")
						for (const w of earlyWalked.filter((p) => p.startsWith(`${entry.path}/`)))
							effectiveEarlyPaths.add(w);
					for (const p of indexedEarly.filter((x) => x.startsWith(`${entry.path}/`)))
						effectiveEarlyPaths.add(p);
				}
				if (entry.status === "R" && entry.oldPath !== undefined && gitlinkEarly.has(entry.oldPath))
					for (const p of indexedEarly.filter((x) => x.startsWith(`${entry.oldPath as string}/`)))
						effectiveEarlyPaths.add(p);
			}
			// F-19: reconcile gitlink population vs inventory/walk even when the
			// gitlink itself is not in the changed set (init/deinit toggle at
			// the same recorded commit), so the oversize count sees it too.
			for (const gp of gitlinkEarly) {
				for (const w of earlyWalked.filter(
					(p) => p.startsWith(`${gp}/`) && !indexedEarly.includes(p),
				))
					effectiveEarlyPaths.add(w);
				for (const p of indexedEarly.filter(
					(x) => x.startsWith(`${gp}/`) && !earlyWalked.includes(x),
				))
					effectiveEarlyPaths.add(p);
			}
			const earlyTargets = new Set<string>(effectiveEarlyPaths);
			for (const e of changedSet) if (e.oldPath !== undefined) earlyTargets.add(e.oldPath);
			for (const [link, resolved] of symlinkTargetMap(root, opts.headSha))
				if ([...earlyTargets].some((t) => t === resolved || t.startsWith(`${resolved}/`)))
					effectiveEarlyPaths.add(link);
			const effectiveChangedCount = effectiveEarlyPaths.size;
			// Oversize is measured in touched *indexed* paths: binary/lockfile
			// changes the walker excludes touch none, and a rename touches both
			// its old and new indexed paths.
			// F-118: a corrupt-but-openable scratch is unreadable, but automatic
			// full-build recovery is gated on explicit forceFullBuild below.
			let scratchUnreadable = scratchFailed;
			const indexedPaths = new Set<string>();
			if (db !== undefined && !scratchFailed) {
				try {
					for (const row of db.query<{ path: string }, []>("SELECT path FROM kb_files").all())
						indexedPaths.add(row.path);
				} catch {
					scratchUnreadable = true;
					indexedPaths.clear();
				}
			}
			let walkedNow = new Set<string>();
			try {
				walkedNow = new Set(walkRepoSource(root).map((file) => file.path));
			} catch {
				// Fall back to the indexed set alone; the full build re-walks anyway.
			}
			const touchedIndexed = new Set<string>();
			for (const entry of changedSet) {
				for (const path of [entry.oldPath, entry.path]) {
					if (path === undefined) continue;
					if (indexedPaths.has(path) || (path === entry.path && walkedNow.has(path)))
						touchedIndexed.add(path);
				}
			}
			// F-118: scratchUnreadable alone never launders a corrupt parent into
			// a fresh generation; recovery requires explicit forceFullBuild.
			if (scratchUnreadable && opts.forceFullBuild !== true) {
				try {
					db?.close();
				} catch {
					// Scratch discarded below.
				}
				for (const suffix of ["", "-wal", "-shm", "-journal"])
					rmSync(`${scratchPath}${suffix}`, { force: true });
				throw new GenerationError(
					`kb generation apply refused (unreadable current bundle): ${currentIntegrityDetail}; re-bootstrap or reconcile with an explicit forced full build`,
				);
			}
			escalate =
				opts.forceFullBuild === true
					? (opts.escalationReason ?? "forced full build")
					: filesBefore === 0
						? changedSet.length === 0
							? null
							: "current generation has no indexed files"
						: effectiveChangedCount > oversizeFraction * filesBefore ||
								touchedIndexed.size > oversizeFraction * filesBefore
							? `changed set of ${effectiveChangedCount} files exceeds ${oversizeFraction} of ${filesBefore} indexed files`
							: null;
		} catch (error) {
			try {
				db?.close();
			} catch {
				// Discarded below either way.
			}
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error;
		}
		if (escalate !== null) {
			// F-105: escalation must not silently chain a new generation from a
			// tampered parent. Only a forced full build (reconciliation) or an
			// unreadable bundle may recover here, and the integrity failure is
			// recorded in the escalation reason instead of discarded.
			const integrityRecovery = opts.forceFullBuild === true;
			if (!currentIntegrityOk && !integrityRecovery) {
				db?.close();
				for (const suffix of ["", "-wal", "-shm", "-journal"])
					rmSync(`${scratchPath}${suffix}`, { force: true });
				throw new GenerationError(
					`kb generation apply refused (integrity): ${currentIntegrityDetail}; re-bootstrap or reconcile with a full build (reconciliation:/forceFullBuild)`,
				);
			}
			const recordedEscalationReason = !currentIntegrityOk
				? `${escalate}; current bundle integrity failed (${currentIntegrityDetail}); full-build recovery`
				: escalate;
			db?.close();
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			const escalatedScratchPath = join(
				generationsDir(dir),
				`gen-${generation}.escalated-scratch-${pid}-${randomUUID()}.db`,
			);
			const cleanEscalated = (): void => {
				for (const suffix of [
					"",
					"-wal",
					"-shm",
					"-journal",
					".old",
					"-wal.old",
					"-shm.old",
					"-journal.old",
				])
					rmSync(`${escalatedScratchPath}${suffix}`, { force: true });
				rmSync(`${escalatedScratchPath}.state.json`, { force: true });
				rmSync(`${escalatedScratchPath}.lock`, { force: true });
			};
			cleanEscalated();
			let fullResult: Awaited<ReturnType<typeof buildUnifiedIndex>>;
			try {
				const escalatedPin = makeHeadPin(root, opts.headSha);
				fullResult = await buildUnifiedIndex({
					repoRoot: root,
					dbPath: escalatedScratchPath,
					embed: deps.embed,
					batchSize: deps.batchSize,
					gitHead: opts.headSha,
					pinnedHeadPaths: escalatedPin.paths,
					pinnedHeadText: escalatedPin.text,
					now,
					pid,
				});
			} catch (error) {
				cleanEscalated();
				throw error;
			}
			rmSync(`${escalatedScratchPath}.state.json`, { force: true });
			try {
				assertCheckoutAtHead(root, opts.headSha);
			} catch (error) {
				cleanEscalated();
				throw error;
			}
			let stampDb: Database | undefined;
			let escalatedFiles = fullResult.docCount;
			try {
				stampDb = openIndexDb(escalatedScratchPath);
				escalatedFiles = countChunkFiles(stampDb);
				stampKbProvenance(stampDb, {
					generation,
					baseSha: opts.baseSha,
					headSha: opts.headSha,
					builderVersion,
					generatedAt: now().toISOString(),
				});
				stampDb
					.query("UPDATE kb_files SET head_sha = ? WHERE head_sha != ?")
					.run(opts.headSha, opts.headSha);
				setMeta(stampDb, "buildSha", opts.headSha);
				setMeta(stampDb, "builtAt", now().toISOString());
				setMeta(stampDb, "chunkCount", String(fullResult.chunkCount));
				setMeta(stampDb, "docCount", String(fullResult.docCount));
				walCheckpointTruncate(stampDb);
			} catch (error) {
				try {
					stampDb?.close();
				} catch {
					/* discarded below */
				}
				cleanEscalated();
				throw error;
			}
			stampDb?.close();
			try {
				assertBundleFolded(escalatedScratchPath);
			} catch (error) {
				cleanEscalated();
				throw error;
			}
			for (const suffix of ["-wal", "-shm", "-journal"])
				rmSync(`${bundlePath}${suffix}`, { force: true });
			try {
				lock.assertHeld();
				renameSync(escalatedScratchPath, bundlePath);
			} catch (error) {
				cleanEscalated();
				throw error;
			}
			rmSync(`${bundlePath}.state.json`, { force: true });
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
					filesAfter: escalatedFiles,
					chunksBefore,
					chunksAfter: fullResult.chunkCount,
				},
				dbSha256: "",
				embeddingsPending: 0,
				escalatedToFullBuild: true,
				escalationReason: recordedEscalationReason,
				lockEvents: lock.events,
			};
			recordGeneration(dir, pointer, manifest, bundlePath, () => lock.assertHeld());
			return manifest;
		}

		// Non-escalated path: the scratch snapshot opened successfully above.
		if (db === undefined)
			throw new GenerationError(
				"kb generation apply: scratch database unavailable without escalation",
			);

		if (!currentIntegrityOk) {
			try {
				db.close();
			} catch {
				// Scratch is discarded below either way.
			}
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw new GenerationError(
				`kb generation apply refused (integrity): ${currentIntegrityDetail}; re-bootstrap or reconcile with a full build`,
			);
		}

		let filesAfter = 0;
		let chunksAfter = 0;
		try {
			// Indexability at head is whatever the full builder's walk accepts -
			// the same exclusion set decides, so a changed binary/lockfile/oversize
			// file is treated exactly as a full build treats it (not indexed).
			const headPin = makeHeadPin(root, opts.headSha);
			const walkedFiles = walkRepoSource(root, Number.POSITIVE_INFINITY).filter((file) =>
				headPin.paths.has(file.path),
			);
			const walkedBytes = new Map(walkedFiles.map((f) => [f.path, f.bytes] as const));
			const walkedList = walkedFiles.map((file) => file.path);
			const walkedPaths = new Set(walkedList);
			// Expand gitlink (submodule) entries: the gitlink path itself is a
			// directory, never in walkedPaths, so index/prune every walked or
			// previously-indexed path under its prefix instead of the bare path.
			const indexedPaths = db
				.query<{ path: string }, []>("SELECT path FROM kb_files")
				.all()
				.map((row) => row.path);
			// Only a gitlink (mode 160000) in the base/head tree expands to
			// its prefix; an ordinary tracked directory named in an explicit
			// changed set must not synthesize M/D entries under it.
			const gitlinkPaths = new Set<string>();
			const symlinkPaths = new Set<string>();
			for (const sha of [opts.headSha, opts.baseSha]) {
				let raw: string;
				try {
					raw = gitOut(root, ["ls-tree", "-r", "-z", sha]);
				} catch {
					throw new GenerationError(
						`cannot list tree at ${sha} in ${root}; cannot identify submodule prefixes`,
					);
				}
				for (const record of raw.split("\0")) {
					if (record === "") continue;
					const tab = record.indexOf("\t");
					if (tab < 0) continue;
					const mode = record.slice(0, tab).split(" ")[0];
					if (mode === "160000") gitlinkPaths.add(record.slice(tab + 1));
					else if (mode === "120000") symlinkPaths.add(record.slice(tab + 1));
				}
			}
			// F-113: a symlink path also expands to its prefix (dir symlinks
			// index per-file rows under the link); otherwise symlinkPaths
			// was populated but never read.
			const isPrefixPath = (p: string): boolean => gitlinkPaths.has(p) || symlinkPaths.has(p);
			const effectiveByPath = new Map<string, ChangedFile>();
			const addEffective = (e: ChangedFile): void => {
				if (!effectiveByPath.has(e.path)) effectiveByPath.set(e.path, e);
			};
			for (const entry of changedSet) {
				addEffective(entry);
				if (
					!isPrefixPath(entry.path) &&
					!(entry.status === "R" && entry.oldPath !== undefined && isPrefixPath(entry.oldPath))
				)
					continue;
				if (entry.status !== "D")
					for (const w of walkedList.filter((x) => x.startsWith(`${entry.path}/`)))
						addEffective({ path: w, status: entry.status === "A" ? "A" : "M" });
				for (const p of indexedPaths.filter(
					(x) => x.startsWith(`${entry.path}/`) && !walkedPaths.has(x),
				))
					addEffective({ path: p, status: "D" });
				if (entry.status === "R" && entry.oldPath !== undefined)
					for (const p of indexedPaths.filter(
						(x) => x.startsWith(`${entry.oldPath as string}/`) && !walkedPaths.has(x),
					))
						addEffective({ path: p, status: "D" });
			}
			// F-19: reconcile every gitlink's population against the previous
			// inventory and HEAD walk, not only gitlinks in the changed set.
			// Toggling submodule init between generations at the same recorded
			// commit otherwise diverges from a full build: newly initialized
			// walked files stay unindexed, newly deinitialized indexed files
			// keep stale rows. A reused regular-file path is safe: its path
			// is walked, so it is never D-ed here.
			for (const gp of gitlinkPaths) {
				for (const w of walkedList.filter(
					(x) => x.startsWith(`${gp}/`) && !indexedPaths.includes(x),
				))
					addEffective({ path: w, status: "M" });
				for (const p of indexedPaths.filter((x) => x.startsWith(`${gp}/`) && !walkedPaths.has(x)))
					addEffective({ path: p, status: "D" });
			}
			// Expand final-component symlinks: walkRepoSource indexes a link
			// under its own path, so when only its target changed the link's
			// rows would otherwise be carried into the new generation stale
			// (old chunks/content_hash, new headSha). Re-index every HEAD
			// link resolving to a changed path (or a rename's oldPath);
			// a link no longer walked (target deleted) deletes its rows.
			const changedTargets = new Set<string>();
			for (const e of effectiveByPath.values()) {
				changedTargets.add(e.path);
				if (e.oldPath !== undefined) changedTargets.add(e.oldPath);
			}
			for (const [link, resolved] of symlinkTargetMap(root, opts.headSha)) {
				// F-20: directory symlink alias->realdir: a change under
				// realdir (realdir/file) is not bare `realdir`, so also
				// match when resolved is a prefix of a changed target.
				if (
					![...changedTargets].some((t) => t === resolved || t.startsWith(`${resolved}/`)) ||
					effectiveByPath.has(link)
				)
					continue;
				addEffective({ path: link, status: walkedPaths.has(link) ? "M" : "D" });
			}
			const effectiveChangedSet = [...effectiveByPath.values()];

			// Embeddings are computed BEFORE the transaction opens (they are async
			// network calls); every DB write then happens inside the one transaction.
			const prepared: PreparedFile[] = [];
			for (const entry of effectiveChangedSet) {
				if (entry.status === "D" || !walkedPaths.has(entry.path)) {
					prepared.push({ entry, indexed: null, contentHash: "", wasRead: false, pinnedHash: "" });
					continue;
				}
				// Same refusal as a full build: an oversize changed file must
				// never be silently unindexed under the new headSha.
				const walkedSize = walkedBytes.get(entry.path) ?? 0;
				if (walkedSize > DEFAULT_MAX_FILE_BYTES)
					throw new OverBudgetError(
						"file-too-large",
						`${entry.path} is ${walkedSize} bytes (maxFileBytes=${DEFAULT_MAX_FILE_BYTES})`,
					);
				const text = readContainedRepoFile(root, entry.path);
				if (text === null) {
					// Grew past the cap since the walk: same typed refusal as
					// the walked-size check above, not a generic unreadable.
					const rereadSize = statContainedRepoFileSize(root, entry.path);
					if (rereadSize !== null && rereadSize > DEFAULT_MAX_FILE_BYTES)
						throw new OverBudgetError(
							"file-too-large",
							`${entry.path} is ${rereadSize} bytes (maxFileBytes=${DEFAULT_MAX_FILE_BYTES})`,
						);
					throw new GenerationError(
						`file ${entry.path} was walked at HEAD ${opts.headSha} but could not be read; refusing to treat it as deleted`,
					);
				}
				const indexed = await indexOneFile(deps.embed, entry.path, text, deps.batchSize);
				prepared.push({
					entry,
					indexed,
					// EOL-normalized, matching the full builder and the
					// HEAD-blob-derived hash (see code-index.ts).
					contentHash: contentHashOf(normalizeLineEndings(text)),
					wasRead: true,
					pinnedHash: contentHashOf(normalizeLineEndings(text)),
				});
			}

			// Pin the bytes actually indexed against the HEAD blob itself: a
			// mere re-read cannot catch a file modified before its first
			// read, left modified through that re-read, and restored before
			// the clean-tree assert below.
			for (const item of prepared) {
				if (!item.wasRead) continue;
				const headText = headPin.text(item.entry.path);
				if (headText === null || contentHashOf(normalizeLineEndings(headText)) !== item.pinnedHash)
					throw new GenerationError(
						`file ${item.entry.path} changed during apply (content read for indexing no longer matches the worktree); refusing to stamp it under headSha ${opts.headSha}`,
					);
			}

			// The worktree was walked and read across awaited embed calls
			// since the opening assert: re-verify HEAD and cleanliness now,
			// before anything is written under opts.headSha.
			assertCheckoutAtHead(root, opts.headSha);

			const applyTx = db.transaction(() => {
				lock.assertHeld();
				// All deletions precede all inserts: in a chained rename
				// A->B plus B->C, deleting B after inserting A's rows at B
				// would erase the just-inserted B rows. Clearing every
				// oldPath and target path first makes order irrelevant.
				for (const item of prepared) {
					if (item.entry.status === "R" && item.entry.oldPath !== undefined)
						deleteIndexedFile(db, item.entry.oldPath);
					deleteIndexedFile(db, item.entry.path);
				}
				for (const item of prepared) {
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
				setMeta(
					db,
					"docCount",
					String(
						db.query<{ n: number }, []>("SELECT COUNT(DISTINCT path) AS n FROM chunks").get()?.n ??
							0,
					),
				);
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
				const targetPaths = new Set(prepared.map((item) => item.entry.path));
				for (const item of prepared) {
					const rowsFor = (path: string): number =>
						db
							.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM chunks WHERE path = ?")
							.get(path)?.n ?? -1;
					// An oldPath that is another entry's target (chained rename
					// A->B, B->C) legitimately holds that entry's rows; its own
					// expected-count check below validates it instead.
					if (
						item.entry.status === "R" &&
						item.entry.oldPath !== undefined &&
						!targetPaths.has(item.entry.oldPath) &&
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
				filesAfter = countChunkFiles(db);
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
		// walCheckpointTruncate already folded the WAL into the main file;
		// verify no non-empty WAL remains, then rename only the main file,
		// dropping stale target sidecars so the new bundle is never paired
		// with mismatched -wal/-shm/-journal.
		try {
			assertBundleFolded(scratchPath);
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error;
		}
		for (const suffix of ["-wal", "-shm", "-journal"])
			rmSync(`${bundlePath}${suffix}`, { force: true });
		try {
			lock.assertHeld();
			renameSync(scratchPath, bundlePath);
		} catch (error) {
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error;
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
			counts: { filesBefore, filesAfter, chunksBefore, chunksAfter },
			dbSha256: "",
			embeddingsPending: 0,
			escalatedToFullBuild: false,
			escalationReason: null,
			lockEvents: lock.events,
		};
		recordGeneration(dir, pointer, manifest, bundlePath, () => lock.assertHeld());
		return manifest;
	} finally {
		lock.release();
	}
}
