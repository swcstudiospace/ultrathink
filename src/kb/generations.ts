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
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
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
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	buildUnifiedIndex,
	contentHashOf,
	DEFAULT_MAX_FILE_BYTES,
	deleteIndexedFile,
	indexOneFile,
	insertIndexedFile,
	hasUnrecordedSymlinkAncestor,
	isContainedPath,
	isWalkIndexablePath,
	KB_BUILDER_VERSION,
	normalizeLineEndings,
	openIndexDb,
	OverBudgetError,
	readContainedRepoFile,
	repoRealpathSync,
	stampKbProvenance,
	statContainedRepoFileSize,
	upsertKbFile,
	walkRepoSource,
	type IndexedFile,
} from "./code-index.ts";
import type { EmbedClient } from "./embed.ts";

/** One HEAD-tree entry from `git ls-tree -r`. */
interface HeadTreeEntry {
	mode: string;
	oid: string;
}

/** HEAD pin for a generation build/apply: tracked paths + blob text by path. */
interface HeadPin {
	paths: ReadonlySet<string>;
	/** Recorded gitlink paths: no blob text and legitimately un-walked. */
	gitlinks: ReadonlySet<string>;
	/** Recorded symlink (mode 120000) paths, submodule-prefixed where applicable. */
	symlinks: ReadonlySet<string>;
	text: (relPath: string) => string | null;
}

/**
 * OS-resolves an un-normalized absolute symlink target path (which may contain
 * `..` after a symlinked component) like walkRepoSource/readContainedRepoFile:
 * realpath the longest existing prefix (the OS traverses symlinks before
 * `..`), then fold the nonexistent remainder onto that canonical prefix.
 * A `..` in that remainder follows a component whose realpath failed
 * (nonexistent or not a directory), so the OS path is dangling and fails
 * closed (null) instead of being folded lexically onto the prefix.
 * Returns the in-tree posix rel path, null when definitively out-of-tree (or
 * the root itself), or undefined when the root cannot be resolved (caller
 * falls back to lexical resolution).
 */
const caseInsensitiveRootCache = new Map<string, boolean>();
/** True iff a case-flipped spelling of some root segment resolves to the same inode (case-insensitive FS); cached per root. */
function isCaseInsensitiveRoot(rootReal: string): boolean {
	const hit = caseInsensitiveRootCache.get(rootReal);
	if (hit !== undefined) return hit;
	let result = false;
	const segs = rootReal.split(sep).filter((s) => s !== "");
	outer: for (let i = 0; i < segs.length; i += 1) {
		const seg = segs[i] as string;
		if (!/[A-Za-z]/.test(seg)) continue;
		const flipped = seg.replace(/[A-Za-z]/g, (c) =>
			c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
		);
		const origPrefix = `${sep}${segs.slice(0, i + 1).join(sep)}`;
		const flipPrefix = `${sep}${[...segs.slice(0, i), flipped].join(sep)}`;
		try {
			const a = statSync(origPrefix);
			const b = statSync(flipPrefix);
			if (a.dev === b.dev && a.ino === b.ino && a.ino !== 0) {
				result = true;
				break outer;
			}
		} catch {
			// Flipped spelling absent/different: case-sensitive here.
		}
	}
	caseInsensitiveRootCache.set(rootReal, result);
	return result;
}

function osResolvedSymlinkTarget(root: string, rawAbsPath: string): string | null | undefined {
	let rootReal: string;
	try {
		rootReal = repoRealpathSync(resolve(root));
	} catch {
		return undefined;
	}
	const segs = rawAbsPath.replace(/\//g, sep).split(sep);
	let canonical: string | undefined;
	let remainder: string[] = [];
	for (let n = segs.length; n >= 0; n -= 1) {
		try {
			canonical = repoRealpathSync(segs.slice(0, n).join(sep) || sep);
			remainder = segs.slice(n);
			break;
		} catch {
			// Prefix does not resolve yet; try a shorter one.
		}
	}
	if (canonical === undefined) return undefined;
	const candSegs = canonical.split(sep).filter((s) => s !== "");
	for (const seg of remainder) {
		if (seg === "" || seg === ".") continue;
		// F-28: `..` here follows a component whose realpath failed
		// (nonexistent/not a directory): the OS resolution is dangling,
		// so fail closed as out-of-tree (null) like the walk does,
		// instead of lexically popping the canonical prefix (e.g.
		// `missing/../real.ts` must not resolve to `real.ts`).
		if (seg === "..") return null;
		candSegs.push(seg);
	}
	const rootSegs = rootReal.split(sep).filter((s) => s !== "");
	// F-18/F-30: fold case only on a filesystem that is actually
	// case-insensitive (probed per root, below); on a case-sensitive FS
	// a sibling differing only by case from the root is out-of-tree.
	const foldCase = isCaseInsensitiveRoot(rootReal);
	const inside =
		candSegs.length > rootSegs.length &&
		rootSegs.every((s, i) =>
			foldCase ? candSegs[i]?.toLowerCase() === s.toLowerCase() : candSegs[i] === s,
		);
	return inside ? candSegs.slice(rootSegs.length).join("/") : null;
}

/** Raw (un-normalized) joined absolute path for `root` + posix segments, preserving `..`. */
function rawJoinAbs(rootAbs: string, segs: string[]): string {
	return segs.length > 0 ? `${rootAbs}${sep}${segs.join(sep)}` : rootAbs;
}

/**
 * Fetches many blobs in ONE `git cat-file --batch` subprocess (F-16):
 * per-oid `cat-file blob` launches O(files) git processes on large repos.
 * Returns oid -> text (utf8, as `gitOut` decoded), null for missing/unreadable.
 */
function gitCatFileBatch(repoRoot: string, oids: string[]): Map<string, string | null> {
	const out = new Map<string, string | null>();
	const distinct = [...new Set(oids)];
	if (distinct.length === 0) return out;
	// F-17: fetch in small chunks, and isolate a failed chunk per-oid. One
	// oversize/unreadable blob (or a chunk aggregate over GIT_MAX_BUFFER)
	// must null only its own oid, never every oid in the batch.
	const CHUNK = 32;
	const fetchChunk = (chunk: string[]): boolean => {
		let buf: Buffer;
		try {
			buf = execFileSync(
				"git",
				[
					...HARDENED_GIT_ARGS,
					"-c",
					`safe.directory=${resolve(repoRoot)}`,
					"-C",
					repoRoot,
					"cat-file",
					"--batch",
				],
				{
					input: `${chunk.join("\n")}\n`,
					env: hardenedGitEnv({}, repoRoot),
					maxBuffer: GIT_MAX_BUFFER,
				},
			) as Buffer;
		} catch {
			return false;
		}
		let off = 0;
		for (const oid of chunk) {
			const nl = buf.indexOf(0x0a, off);
			if (nl < 0) break;
			const header = buf.subarray(off, nl).toString("utf8").split(" ");
			off = nl + 1;
			// Desync guard: a mismatched oid means the batch stream is
			// misaligned; fail the chunk so callers retry per-oid.
			if (header[0] !== oid) return false;
			if (header[1] === "missing") {
				out.set(oid, null);
				continue;
			}
			const size = Number.parseInt(header[2] ?? "", 10);
			if (!Number.isFinite(size) || size < 0 || off + size > buf.length) {
				// F-22: an unparsable/overrunning size cannot be consumed
				// reliably, so continuing would desync the batch stream for
				// every remaining oid. Fail the chunk instead; callers
				// retry per-oid (single-oid failure then nulls only itself).
				return false;
			}
			if (header[1] !== "blob") {
				// Consume the non-blob payload to stay aligned, never decode it as text.
				out.set(oid, null);
				off += size + 1;
				continue;
			}
			if (size > DEFAULT_MAX_FILE_BYTES) {
				// Only <=maxFileBytes text is ever indexed: never decode or
				// retain an oversize/binary payload (prefetch batches include
				// such blobs); consume it to stay aligned and null only itself.
				out.set(oid, null);
				off += size + 1;
				continue;
			}
			out.set(oid, buf.subarray(off, off + size).toString("utf8"));
			off += size + 1; // content plus its trailing newline
		}
		return true;
	};
	for (let i = 0; i < distinct.length; i += CHUNK) {
		const chunk = distinct.slice(i, i + CHUNK);
		if (fetchChunk(chunk)) continue;
		if (chunk.length === 1) {
			out.set(chunk[0] as string, null);
			continue;
		}
		// F-22: discard partial entries from the desynced chunk before the
		// per-oid retry overwrites them.
		for (const oid of chunk) out.delete(oid);
		for (const oid of chunk) if (!fetchChunk([oid])) out.set(oid, null);
	}
	for (const oid of distinct) if (!out.has(oid)) out.set(oid, null);
	return out;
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
		// F-18: a failed ls-tree must refuse, never cache an empty tree:
		// an empty map is indistinguishable from a legitimately empty
		// HEAD tree, so bootstrap/escalated builds would filter the walk
		// to nothing and stamp an empty generation-0 inventory under the
		// valid 40-hex buildSha. Uninitialized submodules never reach
		// here (callers gate on `.git` existence), so propagating the
		// gitOut failure is the fail-closed behaviour.
		const raw = gitOut(repoRoot, ["ls-tree", "-r", "-z", commit]);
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
	// F-2: memoise blob text by (repo, oid): pin verification resolves the
	// same blob repeatedly (symlink chains in collect, aliased paths in
	// resolveInTree), so without a cache that is one git subprocess per
	// resolution, not per distinct blob.
	// F-18: bounded LRU: the pin is held across the whole apply (incl. the
	// escalated full build's embed phase), so retaining every prefetched
	// blob would hold the entire HEAD tree in memory. Evict oldest entries
	// past entry/char caps; evicted blobs are simply re-fetched on demand.
	const BLOB_CACHE_MAX_ENTRIES = 64;
	const BLOB_CACHE_MAX_CHARS = 16_000_000;
	const blobCache = new Map<string, string | null>();
	let blobCacheChars = 0;
	const blobCacheSet = (key: string, text: string | null): void => {
		const prev = blobCache.get(key);
		if (prev !== undefined && prev !== null) blobCacheChars -= prev.length;
		blobCache.delete(key);
		blobCache.set(key, text);
		if (text !== null) blobCacheChars += text.length;
		while (blobCache.size > BLOB_CACHE_MAX_ENTRIES || blobCacheChars > BLOB_CACHE_MAX_CHARS) {
			if (blobCache.size === 0) break;
			const oldest = blobCache.keys().next().value as string;
			// F-22: never evict the just-inserted entry itself.
			if (oldest === key) break;
			const evicted = blobCache.get(oldest);
			blobCache.delete(oldest);
			if (evicted !== null && evicted !== undefined) blobCacheChars -= evicted.length;
		}
	};
	const blobText = (repoRoot: string, oid: string): string | null => {
		const key = `${repoRoot}\0${oid}`;
		if (blobCache.has(key)) {
			const hit = blobCache.get(key) ?? null;
			blobCache.delete(key);
			blobCache.set(key, hit);
			return hit;
		}
		// F-18: batch-prefetch up to 31 following uncached blob oids from
		// the already-listed trees in the same cat-file invocation, so the
		// pin loop costs ~O(files/32) subprocesses, not one per blob. The
		// requested oid is always first; a failed blob nulls only itself.
		const batch: string[] = [oid];
		const inBatch = new Set(batch);
		for (const [treeKey, tree] of cache) {
			if (batch.length >= 32) break;
			if (!treeKey.startsWith(`${repoRoot}\0`)) continue;
			for (const entry of tree.values()) {
				if (blobCache.has(`${repoRoot}\0${entry.oid}`) || inBatch.has(entry.oid)) continue;
				batch.push(entry.oid);
				inBatch.add(entry.oid);
				if (batch.length >= 32) break;
			}
		}
		const fetched = gitCatFileBatch(repoRoot, batch);
		// F-17: insert the prefetched neighbours first and the requested oid
		// last (most-recently-used), and return the fetched text directly:
		// reading it back from the cache after the batch could find it
		// evicted by its own batch mates past the entry/char caps.
		for (const [wantOid, text] of fetched) {
			if (wantOid !== oid) blobCacheSet(`${repoRoot}\0${wantOid}`, text);
		}
		const requested = fetched.get(oid) ?? null;
		blobCacheSet(key, requested);
		return requested;
	};
	// Pin against the raw blob, never `cat-file --filters`: smudge
	// conversion would execute filter.<driver>.smudge commands from the
	// (untrusted) repo-local config, assignments to which come from the
	// checkout's own .gitattributes. Callers compare with line endings
	// normalised, so EOL-converted worktree bytes still match the raw
	// blob; genuinely smudge-filtered bytes fail closed as a mismatch
	// (as sanitized status already refuses them) instead of running a
	// checkout-supplied driver.
	// F-18: judge symlink targets against the MAIN root (rootAbs), not the
	// submodule root the link sits in: a submodule link escaping to a
	// parent-level target (link.ts -> ../real.ts) is in-tree for the walk,
	// which resolves against the main root. Returns a main-root-relative
	// path (or null when out-of-tree); callers convert via toRepoRel.
	const symlinkTargetRel = (
		_repoRoot: string,
		linkRel: string,
		target: string,
		mainPrefix = "",
	): string | null => {
		if (target === "") return null;
		const prefixSegs = mainPrefix === "" ? [] : mainPrefix.split("/");
		// OS resolution first: `..` after a symlinked component (e.g.
		// aliasdir/../real.ts) resolves through the symlink, not lexically.
		if (!isAbsolute(target)) {
			const dirSegs = linkRel.includes("/")
				? linkRel.slice(0, linkRel.lastIndexOf("/")).split("/")
				: [];
			const osRel = osResolvedSymlinkTarget(
				rootAbs,
				rawJoinAbs(rootAbs, [...prefixSegs, ...dirSegs, ...target.split("/")]),
			);
			// F-19: no lexical fallback when OS resolution is undefined
			// (unresolvable root): fail closed (null) instead of mapping
			// through a lexical segment stack that can differ from the
			// walk's realpath resolution after a symlinked `..`.
			return osRel ?? null;
		} else {
			// F-19: OS resolution is authoritative for absolute targets
			// too (null = definitively out-of-tree, undefined = fail
			// closed); no lexical/suffix fallback below is reached.
			const osAbs = osResolvedSymlinkTarget(rootAbs, target);
			return osAbs ?? null;
		}
	};
	// Mainrel -> repo-of-`prefix` rel: "" when mainRel is the prefix root
	// itself, null when it escapes that repo into the main tree.
	const toRepoRel = (mainRel: string, prefix: string): string | null => {
		if (prefix === "") return mainRel;
		if (mainRel === prefix) return "";
		return mainRel.startsWith(`${prefix}/`) ? mainRel.slice(prefix.length + 1) : null;
	};
	const resolveInTree = (
		repoRoot: string,
		commit: string,
		relPath: string,
		seen: ReadonlySet<string>,
		prefix = "",
	): string | null => {
		const tree = treeOf(repoRoot, commit);
		const entry = tree.get(relPath);
		if (entry !== undefined) {
			if (entry.mode === "160000") return null;
			if (entry.mode === "120000") {
				const key = `${repoRoot}\0${commit}\0${relPath}`;
				if (seen.has(key)) return null;
				const linkText = blobText(repoRoot, entry.oid);
				if (linkText === null) return null;
				const targetMainRel = symlinkTargetRel(repoRoot, relPath, linkText, prefix);
				if (targetMainRel === null) return null;
				const nextSeen = new Set([...seen, key]);
				const repoRel = toRepoRel(targetMainRel, prefix);
				// F-18: target escaping this submodule resolves in the main tree.
				if (repoRel === null) return resolveInTree(rootAbs, headSha, targetMainRel, nextSeen, "");
				if (repoRel === "") return null;
				return resolveInTree(repoRoot, commit, repoRel, nextSeen, prefix);
			}
			return blobText(repoRoot, entry.oid);
		}
		// Intermediate symlink component: thread the remainder through the
		// link target (e.g. `linkdir/file` where `linkdir` is a symlink).
		// F-18: longest ancestor prefix via segment map lookups, not an
		// O(tree) scan per resolved path.
		let linkPath = "";
		let linkEntry: HeadTreeEntry | undefined;
		{
			const segs = relPath.split("/");
			for (let i = 1; i < segs.length; i += 1) {
				const p = segs.slice(0, i).join("/");
				const e = tree.get(p);
				if (e?.mode === "120000") {
					linkPath = p;
					linkEntry = e;
				}
			}
		}
		if (linkEntry !== undefined) {
			const key = `${repoRoot}\0${commit}\0${linkPath}`;
			if (seen.has(key)) return null;
			const linkText = blobText(repoRoot, linkEntry.oid);
			if (linkText === null) return null;
			const targetMainRel = symlinkTargetRel(repoRoot, linkPath, linkText, prefix);
			if (targetMainRel === null) return null;
			const rest = relPath.slice(linkPath.length + 1);
			const combined = rest === "" ? targetMainRel : `${targetMainRel}/${rest}`;
			const nextSeen = new Set([...seen, key]);
			const repoRel = toRepoRel(combined, prefix);
			if (repoRel === null) return resolveInTree(rootAbs, headSha, combined, nextSeen, "");
			if (repoRel === "") return null;
			return resolveInTree(repoRoot, commit, repoRel, nextSeen, prefix);
		}
		let bestPath = "";
		let best: HeadTreeEntry | undefined;
		{
			const segs = relPath.split("/");
			for (let i = 1; i < segs.length; i += 1) {
				const p = segs.slice(0, i).join("/");
				const e = tree.get(p);
				if (e?.mode === "160000") {
					bestPath = p;
					best = e;
				}
			}
		}
		if (best === undefined) return null;
		const subRoot = join(repoRoot, ...bestPath.split("/"));
		if (!existsSync(join(subRoot, ".git"))) return null;
		return resolveInTree(
			subRoot,
			best.oid,
			relPath.slice(bestPath.length + 1),
			seen,
			prefix === "" ? bestPath : `${prefix}/${bestPath}`,
		);
	};
	// F-19: sorted-key prefix index per tree, built once (WeakMap keyed by
	// the cached tree map): keys under a prefix are a binary-search range,
	// so per-symlink expansion is O(log n + emitted keys), not O(tree).
	const sortedKeysCache = new WeakMap<Map<string, HeadTreeEntry>, string[]>();
	const keysUnder = (tree: Map<string, HeadTreeEntry>, prefix: string): string[] => {
		let keys = sortedKeysCache.get(tree);
		if (keys === undefined) {
			keys = [...tree.keys()].sort();
			sortedKeysCache.set(tree, keys);
		}
		let lo = 0;
		let hi = keys.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((keys[mid] as string) < prefix) lo = mid + 1;
			else hi = mid;
		}
		const out: string[] = [];
		for (let i = lo; i < keys.length; i += 1) {
			const k = keys[i] as string;
			if (!k.startsWith(prefix)) break;
			out.push(k);
		}
		return out;
	};
	// Longest proper-ancestor entry of `relPath` (segment map lookups).
	const longestAncestor = (
		tree: Map<string, HeadTreeEntry>,
		relPath: string,
		mode: string,
	): { path: string; entry: HeadTreeEntry } | null => {
		const segs = relPath.split("/");
		let best: { path: string; entry: HeadTreeEntry } | null = null;
		for (let i = 1; i < segs.length; i += 1) {
			const p = segs.slice(0, i).join("/");
			const e = tree.get(p);
			if (e?.mode === mode) best = { path: p, entry: e };
		}
		return best;
	};
	const paths = new Set<string>();
	const gitlinks = new Set<string>();
	const symlinks = new Set<string>();
	// F-16: ancestor guard like walkRepoSource: a symlink expansion that
	// re-enters this same (physical repo root, commit) under a longer alias
	// prefix (e.g. a submodule-internal `loop -> ../` containing the gitlink
	// again) is a cycle and must be suppressed, not recursed unboundedly.
	// Sibling aliases to the same tree are unaffected: the stack holds only
	// the current recursion chain. Keyed by dev:ino (case-fold safe).
	const collectStack: string[] = [];
	const collectKeyOf = (repoRoot: string, commit: string): string => {
		let canon = resolve(repoRoot);
		try {
			canon = repoRealpathSync(canon);
		} catch {
			// Fall back to the resolved path string.
		}
		try {
			const st = statSync(canon);
			return `${st.dev}:${st.ino}\0${commit}`;
		} catch {
			return `${canon}\0${commit}`;
		}
	};
	const collect = (repoRoot: string, commit: string, prefix: string): void => {
		const collectKey = collectKeyOf(repoRoot, commit);
		if (collectStack.includes(collectKey)) return;
		collectStack.push(collectKey);
		const tree = treeOf(repoRoot, commit);
		for (const [p, entry] of tree)
			if (entry.mode === "120000") symlinks.add(prefix === "" ? p : `${prefix}/${p}`);
		for (const [p, entry] of tree) {
			const full = prefix === "" ? p : `${prefix}/${p}`;
			if (entry.mode === "160000") {
				// Record the gitlink path itself (F-18): a remote doc colliding
				// with it has no HEAD blob text and must fail closed at pin time.
				paths.add(full);
				gitlinks.add(full);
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
			// F-24: follow symlink chains to the ultimate target, and expand
			// submodule targets (bare gitlink or under a gitlink prefix) by
			// recursing into the submodule tree under the alias prefix.
			const linkBlob = blobText(repoRoot, entry.oid);
			let targetMainRel =
				linkBlob === null ? null : symlinkTargetRel(repoRoot, p, linkBlob, prefix);
			const seenLinks = new Set<string>([prefix === "" ? p : `${prefix}/${p}`]);
			while (targetMainRel !== null && !seenLinks.has(targetMainRel)) {
				seenLinks.add(targetMainRel);
				const chainRepoRel = toRepoRel(targetMainRel, prefix);
				const inRepo = chainRepoRel !== null && chainRepoRel !== "";
				const chainTree = inRepo ? tree : treeOf(rootAbs, headSha);
				const chainRel = inRepo ? (chainRepoRel as string) : targetMainRel;
				const chainEntry = chainTree.get(chainRel);
				if (chainEntry?.mode !== "120000") break;
				const nextBlob = blobText(inRepo ? repoRoot : rootAbs, chainEntry.oid);
				targetMainRel =
					nextBlob === null
						? null
						: symlinkTargetRel(
								inRepo ? repoRoot : rootAbs,
								chainRel,
								nextBlob,
								inRepo ? prefix : "",
							);
			}
			if (targetMainRel === null) continue;
			// F-18: target escaping this submodule into the main tree:
			// expand main-tree keys under the alias prefix.
			const escapedRepoRel = toRepoRel(targetMainRel, prefix);
			if (escapedRepoRel === null || escapedRepoRel === "") {
				const mainTree = treeOf(rootAbs, headSha);
				const tEntry = mainTree.get(targetMainRel);
				if (tEntry?.mode === "160000") {
					paths.add(full);
					const sr = join(rootAbs, ...targetMainRel.split("/"));
					if (existsSync(join(sr, ".git"))) collect(sr, tEntry.oid, full);
					continue;
				}
				for (const q of keysUnder(mainTree, `${targetMainRel}/`)) {
					let skip = false;
					const qSegs = q.split("/");
					for (let i = 1; i <= qSegs.length; i += 1) {
						const gp = qSegs.slice(0, i).join("/");
						if (
							mainTree.get(gp)?.mode === "160000" &&
							!existsSync(join(join(rootAbs, ...gp.split("/")), ".git"))
						) {
							skip = true;
							break;
						}
					}
					if (skip) continue;
					paths.add(`${full}/${q.slice(targetMainRel.length + 1)}`);
					const qe = mainTree.get(q) as HeadTreeEntry;
					if (qe.mode === "120000") symlinks.add(`${full}/${q.slice(targetMainRel.length + 1)}`);
					if (qe.mode === "160000") gitlinks.add(`${full}/${q.slice(targetMainRel.length + 1)}`);
					if (qe.mode === "160000") {
						const nestedFull = `${full}/${q.slice(targetMainRel.length + 1)}`;
						const nestedRoot = join(rootAbs, ...q.split("/"));
						if (existsSync(join(nestedRoot, ".git"))) collect(nestedRoot, qe.oid, nestedFull);
					}
				}
				continue;
			}
			const targetRel = escapedRepoRel;
			const targetEntry = tree.get(targetRel);
			if (targetEntry?.mode === "160000") {
				paths.add(full);
				const subRoot = join(repoRoot, ...targetRel.split("/"));
				if (existsSync(join(subRoot, ".git"))) collect(subRoot, targetEntry.oid, full);
				continue;
			}
			// Target under a gitlink: map submodule tree keys under the suffix.
			// F-19: longest gitlink ancestor via segment lookups, not a tree scan.
			const bestGitlinkHit = longestAncestor(tree, targetRel, "160000");
			const bestGitlink = bestGitlinkHit?.path ?? "";
			const bestGitlinkEntry = bestGitlinkHit?.entry;
			if (bestGitlinkEntry !== undefined) {
				const subRoot = join(repoRoot, ...bestGitlink.split("/"));
				if (existsSync(join(subRoot, ".git"))) {
					const suffix = targetRel.slice(bestGitlink.length + 1);
					if (suffix === "") {
						// Alias points at the gitlink itself: record the link
						// path and expand the whole submodule under it.
						paths.add(full);
						collect(subRoot, bestGitlinkEntry.oid, full);
					}
					// F-19: prefix-range keys only (exact suffix + keys under it).
					const subTree = treeOf(subRoot, bestGitlinkEntry.oid);
					const suffixEntry = subTree.get(suffix);
					if (suffixEntry !== undefined) {
						paths.add(full);
						if (suffixEntry.mode === "160000") {
							const nestedRoot = join(subRoot, ...suffix.split("/"));
							if (existsSync(join(nestedRoot, ".git"))) collect(nestedRoot, suffixEntry.oid, full);
						}
					}
					for (const q of keysUnder(subTree, `${suffix}/`)) {
						paths.add(`${full}/${q.slice(suffix.length + 1)}`);
						const qe = subTree.get(q) as HeadTreeEntry;
						if (qe.mode === "120000") symlinks.add(`${full}/${q.slice(suffix.length + 1)}`);
						if (qe.mode === "160000") gitlinks.add(`${full}/${q.slice(suffix.length + 1)}`);
						if (qe.mode === "160000") {
							const nestedFull = `${full}/${q.slice(suffix.length + 1)}`;
							const nestedRoot = join(subRoot, ...q.split("/"));
							if (existsSync(join(nestedRoot, ".git"))) collect(nestedRoot, qe.oid, nestedFull);
						}
					}
				}
				continue;
			}
			// F-19: prefix-range keys only; skip keys under an uninitialized
			// gitlink via ancestor lookups (init status memoised), and
			// recurse into initialized gitlinks under the target.
			const gitlinkInit = new Map<string, boolean>();
			const isInit = (gp: string): boolean => {
				let hit = gitlinkInit.get(gp);
				if (hit === undefined) {
					hit = existsSync(join(join(repoRoot, ...gp.split("/")), ".git"));
					gitlinkInit.set(gp, hit);
				}
				return hit;
			};
			for (const q of keysUnder(tree, `${targetRel}/`)) {
				const segs = q.split("/");
				let skip = false;
				for (let i = 1; i <= segs.length; i += 1) {
					const p = segs.slice(0, i).join("/");
					if (tree.get(p)?.mode === "160000" && !isInit(p)) {
						skip = true;
						break;
					}
				}
				if (skip) continue;
				paths.add(`${full}/${q.slice(targetRel.length + 1)}`);
				const qe = tree.get(q) as HeadTreeEntry;
				if (qe.mode === "120000") symlinks.add(`${full}/${q.slice(targetRel.length + 1)}`);
				if (qe.mode === "160000") gitlinks.add(`${full}/${q.slice(targetRel.length + 1)}`);
				if (qe.mode === "160000" && isInit(q)) {
					const nestedFull = `${full}/${q.slice(targetRel.length + 1)}`;
					collect(join(repoRoot, ...q.split("/")), qe.oid, nestedFull);
				}
			}
		}
		collectStack.pop();
	};
	collect(rootAbs, headSha, "");
	return {
		paths,
		gitlinks,
		symlinks,
		text: (relPath) => resolveInTree(rootAbs, headSha, relPath, new Set()),
	};
}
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

/** Apply refused: the caller's repo does not match the KB dir's single generation chain. No writes happened. */
export class WrongRepoError extends Error {
	readonly expectedRepo: string;
	readonly actualRepo: string;
	constructor(expectedRepo: string, actualRepo: string) {
		super(
			`kb generation apply refused (wrong repo): this KB dir's generation chain belongs to ${actualRepo}, ` +
				`but repo ${expectedRepo} was given`,
		);
		this.name = "WrongRepoError";
		this.expectedRepo = expectedRepo;
		this.actualRepo = actualRepo;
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
	const hash = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(64 * 1024);
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hash.update(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

function writeJsonAtomic(path: string, value: unknown): void {
	// F-24: unique tmp name (no stale same-pid reuse), fsync the tmp file
	// before rename and the directory after, so a crash/power loss cannot
	// leave a zero-length manifest/pointer behind the rename.
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`);
	let fd = openSync(tmp, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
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
}

/** F-23: sha256-object-format repos carry 64-hex SHAs; pointer/head validation must accept both lengths. */
const HEX_LOWER = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_ANY = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Reads the pointer file: null only when no pointer exists in `dir` yet. An
 * existing but corrupt/invalid pointer (bad JSON, unreadable, duplicate or
 * non-monotonic generations, mismatched current headSha, malformed entries)
 * throws `GenerationError` instead of masquerading as "no generations" - so
 * bootstrap/status refuse rather than overwriting generation history. Every
 * entry (including pruned ones) must carry a lowercase hex headSha of the
 * same length as the pointer headSha (40 or 64: a repo has one object
 * format, and every write derives its SHAs from that repo via
 * `gitHeadSha`/`normalizeShaArg`, so a mixed-length pointer is corrupt), a
 * 64-hex sha256, and canonical bundle/manifest names, generations must be
 * unique and strictly increasing, the current generation must be the newest
 * entry that is not quarantined or pruned, and its headSha must match the pointer headSha (all SHAs
 * must already be lowercase).
 */
export function readGenerationPointer(dir: string): GenerationPointer | null {
	const corrupt = (detail: string): GenerationError =>
		new GenerationError(
			`corrupt generations pointer in ${resolve(dir)}: ${detail}; refusing to treat it as "no generations" (repair or remove generations.json manually)`,
		);
	let raw: string;
	try {
		raw = readFileSync(pointerPath(dir), "utf8");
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
		typeof parsed.updatedAt !== "string" ||
		typeof parsed.currentGeneration !== "number" ||
		!Number.isInteger(parsed.currentGeneration) ||
		parsed.currentGeneration < 0 ||
		typeof parsed.headSha !== "string" ||
		!HEX_LOWER.test(parsed.headSha) ||
		!Array.isArray(parsed.generations) ||
		parsed.generations.length === 0
	) {
		throw corrupt("generations pointer has missing or malformed top-level fields");
	}
	// F-17: fixed pointer contract: no unknown top-level/entry fields, and
	// `pruned` (when present) must be a boolean.
	const TOP_LEVEL_FIELDS = new Set([
		"repo",
		"currentGeneration",
		"headSha",
		"updatedAt",
		"generations",
	]);
	const ENTRY_FIELDS = new Set([
		"generation",
		"headSha",
		"bundleFile",
		"sha256",
		"manifestFile",
		"pruned",
		"status",
	]);
	if (Object.keys(parsed).some((k) => !TOP_LEVEL_FIELDS.has(k)))
		throw corrupt("generations pointer has unknown top-level fields");
	for (const entry of parsed.generations) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			Object.keys(entry).some((k) => !ENTRY_FIELDS.has(k)) ||
			(entry.pruned !== undefined && typeof entry.pruned !== "boolean") ||
			(entry.status !== undefined && typeof entry.status !== "string")
		)
			throw corrupt("generations pointer has unknown entry fields or non-boolean pruned");
	}
	// F-16: every headSha (top-level and each entry, pruned or not) must
	// share one length: HEX_LOWER alone would accept a pointer mixing a
	// 40-hex sha1 history with a 64-hex sha256 head, which no write path
	// (single-repo `gitHeadSha`/`normalizeShaArg` output) can produce.
	const headShaLength = parsed.headSha.length;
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
			!HEX_LOWER.test(entry.headSha) ||
			entry.headSha.length !== headShaLength ||
			typeof entry.sha256 !== "string" ||
			!SHA256_HEX.test(entry.sha256) ||
			entry.bundleFile !== bundleFileName(entry.generation) ||
			entry.manifestFile !== manifestFileName(entry.generation)
		) {
			throw corrupt("generations pointer has a duplicate, non-monotonic, or malformed entry");
		}
		previous = entry.generation;
	}
	const current = parsed.generations.find((e) => e.generation === parsed.currentGeneration);
	// Quarantine reverts currentGeneration to an earlier live entry, so the
	// current generation is the newest one that is still live: anything after
	// it must be quarantined or pruned history.
	if (
		current === undefined ||
		parsed.generations.some(
			(e) => e.generation > parsed.currentGeneration && isLiveGenerationEntry(e),
		) ||
		current.headSha !== parsed.headSha
	) {
		throw corrupt("current generation is not the newest live entry or its headSha mismatches");
	}
	// F-17: return a normalized copy with only the fixed-contract fields, so
	// callers (e.g. `gen status --json`) never echo unvalidated extras.
	return {
		repo: parsed.repo,
		currentGeneration: parsed.currentGeneration,
		headSha: parsed.headSha,
		updatedAt: parsed.updatedAt,
		generations: parsed.generations.map((e) => ({
			generation: e.generation,
			headSha: e.headSha,
			bundleFile: e.bundleFile,
			sha256: e.sha256,
			manifestFile: e.manifestFile,
			...(e.pruned !== undefined ? { pruned: e.pruned } : {}),
			...(e.status !== undefined ? { status: e.status } : {}),
		})),
	};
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
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85f3b93b5b303e1b817b6eae4b1aa35c1e5d3";
const emptyTreeCache = new Map<string, string>();
/** Empty-tree oid for `repoRoot`'s object format (the sha1 oid is not a valid tree in a sha256 repo). */
function emptyTreeShaForRepo(repoRoot: string): string {
	const key = resolve(repoRoot);
	const hit = emptyTreeCache.get(key);
	if (hit !== undefined) return hit;
	let tree = EMPTY_TREE_SHA;
	const env: Record<string, string | undefined> = { ...process.env };
	for (const k of Object.keys(env)) {
		if (
			(AMBIENT_GIT_ENV_KEYS as readonly string[]).includes(k) ||
			/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(k)
		)
			delete env[k];
	}
	delete env.GIT_ATTR_SOURCE;
	const run = (args: string[]): string =>
		execFileSync("git", [...HARDENED_GIT_ARGS, "-c", `safe.directory=${key}`, "-C", key, ...args], {
			encoding: "utf8",
			env: {
				...env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_SYSTEM: "/dev/null",
				GIT_CONFIG_COUNT: "0",
				GIT_CONFIG_PARAMETERS: "",
				GIT_TERMINAL_PROMPT: "0",
			} as Record<string, string>,
		}).trim();
	try {
		if (run(["rev-parse", "--show-object-format"]).toLowerCase() === "sha256")
			tree = EMPTY_TREE_SHA256;
	} catch {
		try {
			if (run(["rev-parse", "HEAD"]).length === 64) tree = EMPTY_TREE_SHA256;
		} catch {
			// Unknown format: keep the sha1 default.
		}
	}
	emptyTreeCache.set(key, tree);
	return tree;
}
function hardenedGitEnv(
	extra: Record<string, string | undefined> = {},
	repoRoot?: string,
): Record<string, string> {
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
		GIT_ATTR_SOURCE: repoRoot !== undefined ? emptyTreeShaForRepo(repoRoot) : EMPTY_TREE_SHA,
	};
	// An explicit undefined extra removes a hardened default (status unsets
	// GIT_ATTR_SOURCE so worktree .gitattributes eol/text apply).
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete out[key];
		else out[key] = value;
	}
	return out as Record<string, string>;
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
			env: hardenedGitEnv({}, repoRoot),
			maxBuffer: GIT_MAX_BUFFER,
		},
	);
}
/**
 * F-17: fd-bound regular-file read for untrusted-checkout git metadata
 * (HEAD/index/sharedindex.<pid>, info/exclude, config): O_NONBLOCK so a crafted
 * FIFO fails fstat fast instead of blocking readFileSync indefinitely,
 * then read exactly the fstat size from the opened fd.
 */
const READ_REGULAR_FILE_MAX_BYTES = 256 * 1024 * 1024;
function readRegularFileBytes(path: string): Buffer {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`not a regular file: ${path}`);
		// F-29: refuse oversize (incl. crafted sparse multi-GB) files before
		// allocating, and copy in bounded chunks instead of one st.size alloc.
		if (st.size > READ_REGULAR_FILE_MAX_BYTES)
			throw new Error(`file too large: ${path} (${st.size} bytes)`);
		const chunks: Buffer[] = [];
		const scratch = Buffer.alloc(1024 * 1024);
		let total = 0;
		while (total < st.size) {
			const n = readSync(fd, scratch, 0, Math.min(scratch.length, st.size - total), null);
			if (n <= 0) break;
			chunks.push(Buffer.from(scratch.subarray(0, n)));
			total += n;
			if (total > READ_REGULAR_FILE_MAX_BYTES)
				throw new Error(`file too large: ${path} (${total} bytes)`);
		}
		return Buffer.concat(chunks, total);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed.
			}
		}
	}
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
	// F-17: a clean CRLF checkout may come from system/global autocrlf/eol
	// (null'd in the hardened status env), not repo config alone. Copy
	// validated enums from those scopes first; repo values below win.
	try {
		const cfgEnv: Record<string, string | undefined> = { ...process.env };
		for (const k of Object.keys(cfgEnv)) {
			if (
				(AMBIENT_GIT_ENV_KEYS as readonly string[]).includes(k) ||
				/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(k) ||
				k === "GIT_CONFIG_COUNT" ||
				k === "GIT_CONFIG_PARAMETERS" ||
				k === "GIT_ATTR_SOURCE"
			)
				delete cfgEnv[k];
		}
		cfgEnv.GIT_TERMINAL_PROMPT = "0";
		for (const scope of ["--system", "--global"] as const) {
			for (const [key, rx] of [
				["autocrlf", /^(true|false|input)$/i],
				["eol", /^(lf|crlf|native)$/i],
			] as const) {
				try {
					const raw = execFileSync("git", ["config", scope, "--get", `core.${key}`], {
						encoding: "utf8",
						env: cfgEnv as Record<string, string>,
						maxBuffer: GIT_MAX_BUFFER,
					})
						.trim()
						.toLowerCase();
					if (rx.test(raw)) kept.core?.push(`\t${key} = ${raw}`);
				} catch {
					// Unset in this scope: keep earlier/default value.
				}
			}
		}
	} catch {
		// Best-effort: defaults below apply.
	}
	try {
		let section = "";
		for (const line of readRegularFileBytes(join(commonDir, "config"))
			.toString("utf8")
			.split("\n")) {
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
			// F-18: allowlisted scalars are copied only as validated enums /
			// booleans / numbers (a trailing comment is stripped first), never
			// verbatim from untrusted config; invalid values are dropped so
			// the pinned defaults below apply.
			const scalar = value.split(/[;#]/)[0]?.trim() ?? "";
			const boolVal = /^(true|false|on|off|yes|no|1|0)$/i.test(scalar)
				? scalar.toLowerCase()
				: null;
			if (section === "core" && coreAllowed.has(key)) {
				if (key === "repositoryformatversion") {
					if (/^\d+$/.test(scalar)) kept.core?.push(`\t${key} = ${scalar}`);
				} else if (key === "checkstat") {
					if (/^(minimal|default)$/i.test(scalar))
						kept.core?.push(`\t${key} = ${scalar.toLowerCase()}`);
				} else if (boolVal !== null) kept.core?.push(`\t${key} = ${boolVal}`);
			}
			// F-26: copy repo core.autocrlf/core.eol only as validated enums
			// so a CRLF worktree clean under the repo's own EOL settings is
			// not falsely reported modified by the LF-pinned sanitized
			// status; enum scalars cannot execute driver commands.
			else if (
				section === "core" &&
				((key === "autocrlf" && /^(true|false|input)$/i.test(scalar)) ||
					(key === "eol" && /^(lf|crlf|native)$/i.test(scalar)))
			)
				kept.core?.push(`\t${key} = ${scalar.toLowerCase()}`);
			else if (
				section === "extensions" &&
				((key === "objectformat" && /^(sha1|sha256)$/i.test(scalar)) ||
					(key === "refstorage" && /^(files|reftable)$/i.test(scalar)))
			)
				kept.extensions?.push(`\t${key} = ${scalar.toLowerCase()}`);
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
			for (const line of readRegularFileBytes(path).toString("utf8").split("\n")) {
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
		// F-26: copy info/refs (dumb-HTTP ref advertisement file) when present so the fake git dir mirrors the real ref state.
		try {
			const infoRefsSrc = join(commonDir, "info", "refs");
			if (existsSync(infoRefsSrc)) {
				mkdirSync(join(fakeCommon, "info"), { recursive: true });
				writeFileSync(join(fakeCommon, "info", "refs"), readRegularFileBytes(infoRefsSrc));
			}
		} catch {
			// Unreadable info/refs: packed-refs/loose refs above still describe HEAD.
		}
		writeFileSync(join(statusGitDir, "HEAD"), readRegularFileBytes(join(gitDir, "HEAD")));
		if (existsSync(join(gitDir, "index"))) {
			writeFileSync(join(statusGitDir, "index"), readRegularFileBytes(join(gitDir, "index")));
			// F-25: age the copied index to the epoch so every entry is
			// racily clean (entry mtime >= index timestamp): git must
			// re-hash worktree content instead of trusting a crafted
			// index's stat cache to report a modified file clean.
			try {
				utimesSync(join(statusGitDir, "index"), 0, 0);
				// F-27: verify ageing took effect; if clamped/no-op the
				// crafted stat cache would still be trusted, so fail closed.
				if (statSync(join(statusGitDir, "index")).mtimeMs > 1000)
					throw new GenerationError(
						"cannot age copied git index to epoch to force re-hash; refusing sanitized status that would trust its stat cache",
					);
			} catch (error) {
				if (error instanceof GenerationError) throw error;
				throw new GenerationError(
					`cannot age copied git index to epoch to force re-hash (${error instanceof Error ? error.message : String(error)}); refusing sanitized status that would trust its stat cache`,
				);
			}
		}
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
						writeFileSync(dest, readRegularFileBytes(join(srcDir, name)));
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
				writeFileSync(join(fakeCommon, "info", "exclude"), readRegularFileBytes(excludeSrc));
			}
		} catch {
			// Unreadable exclude file: status falls back to tracked-files-only view.
		}
		// F-19/F-17: do NOT copy info/attributes into the fake git dir, and
		// status below does not pin GIT_ATTR_SOURCE: worktree
		// .gitattributes text/eol assignments must apply or a clean CRLF
		// checkout (`* text=auto`, `eol=crlf`) reports dirty. Filter/textconv
		// drivers cannot run: the sanitized config defines none and the
		// hardened env nulls system/global config.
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
						writeFileSync(dest, readRegularFileBytes(src));
						copied = true;
					}
				} catch {
					// Missing/unreadable: empty copy below.
				}
				if (!copied) writeFileSync(dest, "");
				const cfgPath = join(fakeCommon, "config");
				// F-31: quote/escape as a git config string: a TMPDIR with
				// whitespace, '#', ';' or newline would otherwise truncate or
				// inject directives into the sanitized config.
				const quotedDest = `"${dest
					.replace(/\\/g, "\\\\")
					.replace(/"/g, '\\"')
					.replace(/\n/g, "\\n")
					.replace(/\r/g, "\\r")
					.replace(/\t/g, "\\t")
					.replace(/\x08/g, "\\b")}"`;
				writeFileSync(
					cfgPath,
					`${readFileSync(cfgPath, "utf8").trimEnd()}\n[core]\n\texcludesfile = ${quotedDest}\n`,
				);
			}
		} catch {
			// Unresolvable excludesFile: status proceeds without it.
		}
		if (linked) writeFileSync(join(statusGitDir, "commondir"), `${fakeCommon}\n`);
		const statusEnv = hardenedGitEnv(
			linked
				? {
						GIT_DIR: statusGitDir,
						GIT_COMMON_DIR: fakeCommon,
						GIT_WORK_TREE: root,
						GIT_INDEX_FILE: join(statusGitDir, "index"),
						// F-17: unpin attributes for status so worktree
						// .gitattributes text/eol apply (see above).
						GIT_ATTR_SOURCE: undefined,
					}
				: {
						GIT_DIR: tmp,
						GIT_WORK_TREE: root,
						GIT_INDEX_FILE: join(tmp, "index"),
						GIT_ATTR_SOURCE: undefined,
					},
			root,
		);
		// F-25 follow-up (F-16 flake): ageing the copied index to the epoch
		// does NOT force a re-hash. Git's racy-clean rule only re-verifies
		// entries whose cached mtime equals the index timestamp; an entry
		// whose cached stat still matches the file's current stat (same
		// second rewrite of a path whose staged blob came from a different
		// source than the worktree bytes, e.g. filter-cleaned) is trusted
		// outright, so a crafted/identical-second worktree could read clean
		// while its bytes differ from HEAD under sanitized attributes.
		// Null the stat cache of every normal cached entry (flag H only:
		// skip-worktree 'S' and assume-unchanged 'V' entries keep their
		// flags, which the cacheinfo rewrite would otherwise drop) so git
		// must hash every tracked worktree file against its index blob.
		// The index lives in our private tmp dir, so the write is safe.
		if (existsSync(join(statusGitDir, "index"))) {
			try {
				const flagsRaw = execFileSync("git", ["--git-dir", statusGitDir, "ls-files", "-v", "-z"], {
					encoding: "utf8",
					env: statusEnv,
					maxBuffer: GIT_MAX_BUFFER,
				});
				const keep = new Set<string>();
				// F-20 r2: keep every normally-cached entry, not only 'H':
				// 'S' skip-worktree and 'V' assume-unchanged (incl. lowercase
				// assume-unchanged variants of H/S) must also be re-hashed;
				// excluding them left their stale stat cache trusted. Flags
				// are re-applied after the rewrite below. Unmerged/other
				// states (M/R/C/K/?) are not cacheinfo-rewritable, excluded.
				const skipWorktree = new Set<string>();
				const assumeUnchanged = new Set<string>();
				for (const rec of flagsRaw.split("\0")) {
					if (rec === "") continue;
					const sp = rec.indexOf(" ");
					if (sp <= 0) continue;
					const flag = rec.slice(0, sp);
					const state = flag.toUpperCase();
					const path = rec.slice(sp + 1);
					if (state !== "H" && state !== "S" && state !== "V") continue;
					keep.add(path);
					if (state === "S") skipWorktree.add(path);
					// F-32: lowercase tag (incl. 'h') denotes the assume-unchanged bit on
					// git versions where ls-files -v lowercases cached entries for it;
					// 'V' is the explicit assume-unchanged tag. Re-apply for all of them.
					if (state === "V" || flag === flag.toLowerCase()) assumeUnchanged.add(path);
				}
				if (keep.size > 0) {
					const staged = execFileSync("git", ["--git-dir", statusGitDir, "ls-files", "-s", "-z"], {
						encoding: "utf8",
						env: statusEnv,
						maxBuffer: GIT_MAX_BUFFER,
					});
					const records = staged.split("\0").filter((l) => {
						const t = l.indexOf("\t");
						return t >= 0 && keep.has(l.slice(t + 1));
					});
					if (records.length > 0)
						// F-26: pass a Buffer so NUL-terminated -z records are
						// never truncated by a string-encoding boundary.
						execFileSync("git", ["--git-dir", statusGitDir, "update-index", "-z", "--index-info"], {
							env: statusEnv,
							input: Buffer.from(`${records.join("\0")}\0`, "utf8"),
							maxBuffer: GIT_MAX_BUFFER,
						});
					// F-20 r2: the cacheinfo rewrite drops skip-worktree /
					// assume-unchanged bits; re-apply them (chunked argv)
					// so S/V entries keep their flags AND the nulled stat
					// cache from the rewrite above.
					for (const [paths, flag] of [
						[skipWorktree, "--skip-worktree"],
						[assumeUnchanged, "--assume-unchanged"],
					] as Array<[Set<string>, string]>) {
						const list = [...paths];
						for (let i = 0; i < list.length; i += 200)
							execFileSync(
								"git",
								[
									"--git-dir",
									statusGitDir,
									"--literal-pathspecs",
									"update-index",
									flag,
									"--",
									...list.slice(i, i + 200),
								],
								{ env: statusEnv, maxBuffer: GIT_MAX_BUFFER },
							);
					}
				}
			} catch (error) {
				throw new GenerationError(
					`cannot null the sanitized index stat cache to force re-hash (${error instanceof Error ? error.message : String(error)}); refusing sanitized status that would trust its stat cache`,
				);
			}
		}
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
				env: statusEnv,
			},
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

function gitHeadSha(repoRoot: string): string {
	try {
		const sha = gitOut(repoRoot, ["rev-parse", "HEAD"]).trim();
		return HEX_ANY.test(sha) ? sha.toLowerCase() : "";
	} catch {
		return "";
	}
}

/** Normalises a caller SHA (any case, full or short git-abbreviated) to full lowercase; "" when unresolvable. */
function normalizeShaArg(repoRoot: string, sha: string): string {
	// F-20: verify commit-ness even for full-length SHAs: a 40-hex tree/blob/tag
	// would otherwise pass as head/base and fail later as a checkout mismatch.
	if (HEX_ANY.test(sha)) {
		try {
			const full = gitOut(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`]).trim();
			return HEX_ANY.test(full) ? full.toLowerCase() : "";
		} catch {
			return "";
		}
	}
	// Abbreviated SHAs (any case) resolve through git to the full commit;
	// an ambiguous or unknown abbreviation fails rev-parse and returns "".
	// (The CLI validates full SHAs separately; this API contract accepts
	// short forms and records the resolved full head.)
	if (/^[0-9a-fA-F]{4,64}$/.test(sha)) {
		try {
			const full = gitOut(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`]).trim();
			return HEX_ANY.test(full) ? full.toLowerCase() : "";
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
			const topReal = repoRealpathSync(top);
			const subReal = repoRealpathSync(subAbs);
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
		if (actual === "" || !HEX_ANY.test(actual))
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
		// F-21: recurse against the commit recorded at headSha in the parent
		// tree (expected === actual here), not the checked-out HEAD, so nested
		// gitlinks are taken from the expected parent tree.
		assertSubmodulesAtHead(subAbs, expected);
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
		topReal = repoRealpathSync(top);
		rootReal = repoRealpathSync(resolve(repoRoot));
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
	if (existsSync(walPath) && statSync(walPath).size > 0)
		throw new GenerationError(
			`WAL sidecar ${walPath} is non-empty after checkpoint and close; refusing to hash or record a partial bundle`,
		);
	for (const suffix of ["-wal", "-shm", "-journal"])
		rmSync(`${bundlePath}${suffix}`, { force: true });
}

/** Best-effort `org/name` from the repo's origin remote; "" when unavailable. */
function deriveRepoSlug(repoRoot: string): string {
	const fallback = basename(resolve(repoRoot));
	try {
		const url = gitOut(repoRoot, ["remote", "get-url", "origin"]).trim();
		let pathPart: string | null = null;
		const scpLike = /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:(.+)$/.exec(url);
		if (scpLike) {
			pathPart = scpLike[1] as string;
		} else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
			// URL parsing drops scheme, userinfo (credentials) and port, so a
			// credentialed authority can never leak into the recorded slug.
			pathPart = new URL(url).pathname;
		} else if (url !== "" && !url.includes("@")) {
			pathPart = url; // plain local path remote
		}
		if (pathPart !== null) {
			const segments = pathPart
				.replace(/\/+$/, "")
				.replace(/\.git$/, "")
				.split("/")
				.filter((s) => s !== "" && s !== "." && s !== "..");
			if (segments.length >= 2) {
				const slug = `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
				// Validate before recording: anything credential/host-shaped
				// (e.g. containing @ or :) falls back to the directory name.
				if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return slug;
			}
		}
	} catch {
		// No usable remote: fall through to the directory name.
	}
	return fallback;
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
	// F-20: validate SHAs before interpolating the range: a value starting
	// with `-` (e.g. --output=<path>) would be parsed by git as an option.
	const resolvedBase = normalizeShaArg(repoRoot, baseSha);
	const resolvedHead = normalizeShaArg(repoRoot, headSha);
	for (const [label, sha, resolved] of [
		["baseSha", baseSha, resolvedBase],
		["headSha", headSha, resolvedHead],
	] as const) {
		if (resolved === "")
			throw new GenerationError(
				`deriveChangedSet requires a resolvable hex commit sha for ${label}, got ${JSON.stringify(sha)}`,
			);
	}
	// Pin rename detection: repo config (diff.renames) must not change the
	// derived changed set between invocations for the same range.
	const raw = gitOut(repoRoot, [
		"-c",
		"diff.renames=true",
		"diff",
		"--name-status",
		"-z",
		"-M",
		`${resolvedBase}..${resolvedHead}`,
		"--",
	]);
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
			// Repo-local diff.renames=copies can emit C despite -M only.
			// The dest is factually an add, but the copy source may also
			// have been modified in the range (git need not emit a separate
			// M for it), so re-index the source too instead of trusting
			// that it is unchanged; dedupe below collapses a duplicate M.
			out.push({ path: paths[1] as string, status: "A" });
			out.push({ path: paths[0] as string, status: "M" });
		}
	}
	const deduped = [...new Map(out.map((e) => [e.path, e] as const)).values()];
	deduped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return deduped;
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
	// F-29: index entries under main-root-relative paths, recursing into
	// initialized submodules (like makeHeadPin), so a final-component
	// symlink inside a submodule (vendor/sub/link.ts) is enumerated and
	// resolved against the main root (its target may escape the submodule
	// into the main tree, or vice versa).
	type SymEntry = HeadTreeEntry & { repoRoot: string };
	const tree = new Map<string, SymEntry>();
	const collectStack = new Set<string>();
	const collect = (repoRoot: string, commit: string, prefix: string): void => {
		let key = `${resolve(repoRoot)}\0${commit}`;
		try {
			const st = statSync(repoRoot);
			key = `${st.dev}:${st.ino}\0${commit}`;
		} catch {
			// Fall back to the resolved path string.
		}
		if (collectStack.has(key)) return;
		collectStack.add(key);
		try {
			let raw: string;
			try {
				raw = gitOut(repoRoot, ["ls-tree", "-r", "-z", commit]);
			} catch {
				throw new GenerationError(
					`cannot list tree at ${commit} in ${repoRoot}; cannot identify symlink targets`,
				);
			}
			const parsed: [string, HeadTreeEntry][] = [];
			for (const record of raw.split("\0")) {
				if (record === "") continue;
				const tab = record.indexOf("\t");
				if (tab < 0) continue;
				const meta = record.slice(0, tab).split(" ");
				if (meta[0] === undefined || meta[2] === undefined) continue;
				parsed.push([record.slice(tab + 1), { mode: meta[0], oid: meta[2] }]);
			}
			for (const [p, entry] of parsed) {
				const full = prefix === "" ? p : `${prefix}/${p}`;
				tree.set(full, { ...entry, repoRoot });
				if (entry.mode === "160000") {
					const subRoot = join(repoRoot, ...p.split("/"));
					if (existsSync(join(subRoot, ".git"))) collect(subRoot, entry.oid, full);
				}
			}
		} finally {
			collectStack.delete(key);
		}
	};
	collect(root, sha, "");
	// F-16/F-29: one `cat-file --batch` per owning repo for every symlink blob.
	const blobTexts = new Map<string, string | null>();
	{
		const byRepo = new Map<string, Set<string>>();
		for (const e of tree.values()) {
			if (e.mode !== "120000") continue;
			let set = byRepo.get(e.repoRoot);
			if (set === undefined) byRepo.set(e.repoRoot, (set = new Set()));
			set.add(e.oid);
		}
		for (const [repoRoot, oids] of byRepo)
			for (const [oid, text] of gitCatFileBatch(repoRoot, [...oids]))
				blobTexts.set(`${repoRoot}\0${oid}`, text);
	}
	const blobText = (e: SymEntry): string | null => blobTexts.get(`${e.repoRoot}\0${e.oid}`) ?? null;
	const lexicalTarget = (linkRel: string, target: string): string | null => {
		if (target === "") return null;
		// OS resolution first: `..` after a symlinked component (e.g.
		// aliasdir/../real.ts) resolves through the symlink, not lexically,
		// matching walkRepoSource/readContainedRepoFile.
		if (!isAbsolute(target)) {
			const dirSegs = linkRel.includes("/")
				? linkRel.slice(0, linkRel.lastIndexOf("/")).split("/")
				: [];
			const osRel = osResolvedSymlinkTarget(
				root,
				rawJoinAbs(resolve(root), [...dirSegs, ...target.split("/")]),
			);
			// F-19: fail closed (null) when OS resolution is undefined;
			// never fall back to the lexical segment stack below.
			return osRel ?? null;
		} else {
			// F-19: OS resolution is authoritative for absolute targets;
			// no suffix-match or lexical fallback below is reached.
			const osAbs = osResolvedSymlinkTarget(root, target);
			return osAbs ?? null;
		}
	};
	const resolveCanonical = (
		rel: string,
		seen: ReadonlySet<string>,
		firstTarget?: string,
	): { path: string; cyclic: boolean; firstTarget?: string } => {
		const entry = tree.get(rel);
		if (entry !== undefined) {
			if (entry.mode !== "120000" || seen.has(rel))
				return { path: rel, cyclic: entry.mode === "120000" && seen.has(rel), firstTarget };
			const text = blobText(entry);
			const targetRel = text === null ? null : lexicalTarget(rel, text);
			if (targetRel === null) return { path: rel, cyclic: false, firstTarget };
			return resolveCanonical(targetRel, new Set([...seen, rel]), firstTarget ?? targetRel);
		}
		// F-19: longest symlink ancestor via segment lookups against the
		// tree map (the precomputed index), not a whole-tree scan.
		let bestPath = "";
		{
			const segs = rel.split("/");
			for (let i = 1; i < segs.length; i += 1) {
				const p = segs.slice(0, i).join("/");
				if (tree.get(p)?.mode === "120000" && !seen.has(p)) bestPath = p;
			}
		}
		if (bestPath === "") return { path: rel, cyclic: false, firstTarget };
		const bestEntry = tree.get(bestPath) as SymEntry;
		const text = blobText(bestEntry);
		const targetRel = text === null ? null : lexicalTarget(bestPath, text);
		if (targetRel === null) return { path: rel, cyclic: false, firstTarget };
		const resolvedDir = resolveCanonical(
			targetRel,
			new Set([...seen, bestPath]),
			firstTarget ?? targetRel,
		);
		return {
			path: `${resolvedDir.path}/${rel.slice(bestPath.length + 1)}`,
			cyclic: resolvedDir.cyclic,
			firstTarget: resolvedDir.firstTarget,
		};
	};
	const out = new Map<string, string>();
	for (const [p, entry] of tree) {
		if (entry.mode !== "120000") continue;
		const info = resolveCanonical(p, new Set());
		// F-28: a link in a resolution cycle (a->b->a) resolves back to
		// itself, so it was excluded from the map and a retarget creating
		// the cycle found no dependents for its fellow cycle members (or
		// links into them, e.g. c->a), leaving their stale rows stamped
		// with the new headSha while a full build walks none of them.
		// Map each cycle member to its immediate target instead, which
		// connects the whole cycle (and inbound links) in dependents.
		const resolved = info.cyclic && info.path === p ? (info.firstTarget ?? p) : info.path;
		// Keep dangling resolutions too: if the target was deleted/renamed
		// away in this range, the link blob is unchanged (absent from the
		// changed set) yet now dangling at HEAD. Callers expand a changed
		// target to a D entry for the link, matching a full build (which
		// never walks a dangling link), instead of carrying stale rows.
		if (info.cyclic || resolved !== p) out.set(p, resolved);
	}
	return out;
}

/**
 * Links that must be re-indexed for `targets`, closing over transitive
 * symlink chains: a changed intermediate link (file chain `mid`, or a
 * directory link on the target path) expands to its HEAD-resolved target,
 * which may itself be a changed intermediate for further links. Matching
 * is symmetric prefix/equality so a changed/renamed ancestor of a resolved
 * target (oldPath of a renamed intermediate) also counts.
 */
function symlinkDependents(
	symlinkMap: ReadonlyMap<string, string>,
	targets: Iterable<string>,
): Set<string> {
	const expanded = new Set<string>();
	// Ancestors of every expanded path, indexed once as paths are added, so
	// overlap checks are O(path depth) instead of scanning every expanded
	// target for every symlink on every pass.
	const expandedAncestors = new Set<string>();
	const addExpanded = (p: string): boolean => {
		if (expanded.has(p)) return false;
		expanded.add(p);
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i++) expandedAncestors.add(parts.slice(0, i).join("/"));
		return true;
	};
	for (const t of targets) addExpanded(t);
	const overlapsExpanded = (path: string): boolean => {
		if (expanded.has(path) || expandedAncestors.has(path)) return true;
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++)
			if (expanded.has(parts.slice(0, i).join("/"))) return true;
		return false;
	};
	const dependents = new Set<string>();
	let progressed = true;
	while (progressed) {
		progressed = false;
		for (const [link, resolved] of symlinkMap) {
			if (!overlapsExpanded(link) && !overlapsExpanded(resolved)) continue;
			if (!dependents.has(link)) {
				dependents.add(link);
				progressed = true;
			}
			for (const p of [link, resolved]) if (addExpanded(p)) progressed = true;
		}
	}
	return dependents;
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
		// F-18/F-30r: reject drive-letter paths on every platform, not
		// only when sep is "\\": on POSIX `C:/evil.ts`/`C:evil.ts` must
		// fail closed instead of passing as relative entries.
		!/^[A-Za-z]:/.test(path) &&
		// F-18/F-19: backslash and LF/CR are rejected on every platform:
		// changed-set paths are portable repo-relative paths, and a
		// Windows-separator traversal (`src\evil.ts`) or an LF/CR-named
		// file (F-20/F-19/F-22 contract) must fail closed here (TAB
		// stays allowed, F-17) rather than be treated as not-walked
		// while a generation is recorded.
		// LF (0x0a) and CR (0x0d) are rejected on every platform too: the
		// range below spans 0x0a-0x1f (TAB 0x09 stays allowed, F-17), and a
		// backslash is rejected unconditionally, not only where sep is "\\".
		!/[\x00-\x08\x0a-\x1f\x7f]/.test(path) &&
		!path.includes("\\") &&
		path.split("/").every(
			(seg) =>
				seg !== "" &&
				seg !== "." &&
				seg !== ".." &&
				// F-26: trailing '.'/' ' segments ("file.", "dir /x", "...")
				// are legitimate POSIX names the full builder indexes; do
				// not reject them here or incremental/full builds diverge.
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
 * Lock paths held by this process, keyed by lockPath -> holder token: a
 * same-pid lock in this map is a live concurrent call, never stale-reclaimable
 * (F-25). Token-keyed (F-18) so a predecessor's release cannot delete a
 * successor's marker after this holder's lock was stolen and re-acquired.
 */
const generationLocksHeldHere = new Map<string, string>();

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
	// Canonicalise through realpath so symlinked/relative spellings of the
	// same KB dir share one lockPath (and one generationLocksHeldHere key);
	// resolve() alone lets same-process re-entry slip the held-set check.
	let dirCanon = resolve(dir);
	try {
		dirCanon = repoRealpathSync(dirCanon);
	} catch {
		// Fall back to the resolved path: mkdir above already succeeded.
	}
	const lockPath = join(dirCanon, "generations.lock");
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
		// F-25: sweep in the canonical dir (same root as lockPath), not a
		// symlinked spelling, or orphans under the canonical name leak.
		for (const name of readdirSync(dirCanon)) {
			const orphan = /^generations\.lock\.(?:reclaim|release)-(\d+)-/.exec(name);
			if (orphan === null) continue;
			const owner = Number(orphan[1]);
			if (isAlive(owner) && owner !== pid) continue;
			// F-25: same-pid orphans from a crashed sibling async call must
			// not accumulate forever, but a concurrent same-process call may
			// own an in-flight claim (shared pid): sweep same-pid orphans
			// only past the empty-lock stale age, never fresh ones.
			// F-29: never sweep same-pid orphans: the owner is this live
			// process and a concurrent same-process call may hold the
			// claim across a long (minutes) embed; age-based expiry would
			// delete its in-flight claim. A future process (dead pid)
			// sweeps it via the isAlive check above.
			// F-23: never sweep same-pid orphans at any age: this live
			// process may hold an in-flight `.reclaim-` claim across a
			// minutes-long embed in a concurrent same-process call, and
			// deleting it breaks that call's atomic claim. A future
			// process (dead pid) sweeps it via the isAlive check above.
			if (owner === pid) continue;
			rmSync(join(dirCanon, name), { recursive: true, force: true });
		}
		// F-30: sweep generation scratch bundles orphaned by a killed
		// holder (SIGINT/SIGKILL/power loss during the embed phase leaves
		// a full copy no catch/finally can remove). Only a provably dead
		// non-self pid is swept, like the lock orphans above; a live (or
		// same-pid concurrent) owner's in-flight scratch is untouched.
		try {
			const genDir = join(dirCanon, "generations");
			for (const name of readdirSync(genDir)) {
				const scratch = /^gen-\d+\.(?:scratch|escalated-scratch)-(\d+)-/.exec(name);
				if (scratch === null) continue;
				const owner = Number(scratch[1]);
				if (owner === pid || isAlive(owner)) continue;
				const base = name.replace(
					/(\.db)(?:-wal|-shm|-journal|-wal\.old|-shm\.old|-journal\.old|\.old|\.state\.json|\.lock)$/,
					"$1",
				);
				for (const suffix of [
					"",
					"-wal",
					"-shm",
					"-journal",
					".old",
					"-wal.old",
					"-shm.old",
					"-journal.old",
					".state.json",
					".lock",
				])
					rmSync(join(genDir, `${base}${suffix}`), { force: true });
			}
		} catch {
			// No generations dir yet / unreadable: nothing to sweep.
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
			// F-23: a stale lock carrying our own (reused) pid from a crashed
			// predecessor falls through to the atomic reclaim below; only a
			// fresh same-pid lock (concurrent same-process holder) refuses.
			let samePidFresh = false;
			if (holderPid === pid) {
				try {
					let latest = statSync(lockPath).mtimeMs;
					try {
						latest = Math.max(latest, statSync(join(lockPath, "pid")).mtimeMs);
					} catch {
						// No pid file: dir mtime alone decides.
					}
					samePidFresh = Date.now() - latest <= EMPTY_LOCK_STALE_MS;
				} catch {
					samePidFresh = true;
				}
			}
			if (
				(holderPid === pid && (samePidFresh || generationLocksHeldHere.has(lockPath))) ||
				(holderPid !== null && holderPid !== pid && isAlive(holderPid))
			)
				throw new GenerationLockError(lockPath, holderPid);
			if (holderPid === null) {
				// Pid-less lock: a holder still between mkdir and pid-write is
				// fresh and refuses; an old one crashed mid-acquire and is
				// reclaimable via the atomic rename claim below (rechecked
				// after the rename, so a late pid write restores it).
				let stale = false;
				try {
					// F-17: staleness is the newest of the dir mtime and the
					// pid file's mtime when present (empty/unreadable pid):
					// filesystems that do not refresh a directory's mtime on
					// entry creation must not make a just-written pid file
					// look older than EMPTY_LOCK_STALE_MS.
					let latest = statSync(lockPath).mtimeMs;
					try {
						latest = Math.max(latest, statSync(join(lockPath, "pid")).mtimeMs);
					} catch {
						// No pid file: dir mtime alone decides.
					}
					stale = Date.now() - latest > EMPTY_LOCK_STALE_MS;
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
	// F-20: require the full UUID shape plus a terminator, so a torn/
	// truncated pid write (e.g. `token=abc` prefix of ours) never validates.
	const tokenOf = (raw: string): string | undefined =>
		/token=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![0-9a-fA-F-])/.exec(
			raw,
		)?.[1];
	// Revalidate immediately before the wx pid write, not only after it:
	// if our pid-less dir was reclaimed and lockPath recreated by a
	// successor while we were suspended past the stale threshold, the wx
	// write below would otherwise land in the successor's fresh lock dir.
	if (!sameLockDir()) throw new GenerationLockError(lockPath, holderPidOf());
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
	generationLocksHeldHere.set(lockPath, token);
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
			// F-17 r2: do NOT delete our held-marker before verifying
			// filesystem ownership below; only the verified-ours branch
			// deletes it (token-checked), so an early return on a
			// stolen/successor lock leaves the successor's marker intact.
			// Claim the dir by atomic rename first, so only a dir verified
			// (inode + token) as ours is ever deleted, never a successor's.
			// F-18: verify inode + token at lockPath BEFORE moving anything;
			// a stolen/reclaimed lock (successor's dir) must never be renamed.
			if (!sameLockDir()) return;
			{
				let verified = false;
				try {
					const raw = readFileSync(join(lockPath, "pid"), "utf8");
					const heldPid = /pid=(\d+)/.exec(raw);
					verified =
						tokenOf(raw) === token ||
						(tokenOf(raw) === undefined && heldPid !== null && Number(heldPid[1]) === pid);
				} catch {
					verified = sameLockDir() && holderPidOf() === null;
				}
				if (!verified) return;
			}
			const releasePath = `${lockPath}.release-${pid}-${randomUUID()}`;
			try {
				renameSync(lockPath, releasePath);
			} catch {
				// F-17 r2: never rmSync(lockPath) here: a pid-less successor
				// recreated between the inode check and the rm would be
				// deleted, freeing its live lock. Leave it; age reclaim covers.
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
				// F-17 r2: delete held-marker only now, token-checked, after
				// inode+token/pid ownership of the renamed dir is verified.
				if (generationLocksHeldHere.get(lockPath) === token)
					generationLocksHeldHere.delete(lockPath);
				rmSync(releasePath, { recursive: true, force: true });
				return;
			}
			// F-18: restore only into an absent lockPath; never delete the
			// renamed dir when a successor's lock now occupies lockPath.
			if (existsSync(lockPath)) return;
			try {
				renameSync(releasePath, lockPath);
			} catch {
				// Leave releasePath in place rather than deleting a dir that
				// may be a successor's lock; age-based reclaim handles it.
				return;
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
		if (entry.generation < keepFrom) entry.pruned = true;
	}
}

/** Deletes bundle files for entries already marked pruned in the committed pointer. */
function pruneFiles(pointer: GenerationPointer, dir: string): void {
	for (const entry of pointer.generations) {
		if (entry.pruned === true) {
			// F-30: per-entry best-effort so one undeletable bundle does
			// not abort pruning of the remaining entries.
			try {
				rmSync(join(generationsDir(dir), entry.bundleFile), { force: true });
			} catch {
				/* deferred to next record */
			}
			try {
				rmSync(join(generationsDir(dir), entry.manifestFile), { force: true });
			} catch {
				/* deferred to next record */
			}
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
	// Cleanup must never delete a bundle/manifest a successor that stole
	// the lock has already committed under the same generation-N path:
	// skip deletion when the on-disk pointer references the file, and
	// otherwise delete only the inode this attempt held at entry.
	const bundleIdentityAtEntry = ((): { dev: bigint; ino: bigint } | null => {
		try {
			const stats = statSync(bundlePath, { bigint: true });
			return { dev: stats.dev, ino: stats.ino };
		} catch {
			return null;
		}
	})();
	const pointerReferences = (absPath: string, kind: "bundle" | "manifest"): boolean => {
		try {
			const onDiskPointer = readGenerationPointer(dir);
			if (onDiskPointer === null) return false;
			return onDiskPointer.generations.some(
				(e) =>
					e.generation === manifest.generation &&
					resolve(join(generationsDir(dir), kind === "bundle" ? e.bundleFile : e.manifestFile)) ===
						resolve(absPath),
			);
		} catch {
			// Corrupt/unreadable pointer: it may already reference this
			// file, so fail closed and do not delete.
			return true;
		}
	};
	const removeOwnBundle = (): void => {
		if (pointerReferences(bundlePath, "bundle")) return;
		if (bundleIdentityAtEntry === null) return;
		try {
			const current = statSync(bundlePath, { bigint: true });
			if (current.dev !== bundleIdentityAtEntry.dev || current.ino !== bundleIdentityAtEntry.ino)
				return;
		} catch {
			return;
		}
		for (const suffix of ["", "-wal", "-shm", "-journal"])
			rmSync(`${bundlePath}${suffix}`, { force: true });
	};
	// F-19: a stolen lock here must still remove the renamed bundle (+sidecars)
	// so generation N stays retryable, exactly like failures inside the try below.
	try {
		assertHeld?.();
	} catch (error) {
		removeOwnBundle();
		throw error;
	}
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
		// Copy entries: markPruned below must not mutate the caller's pointer.
		generations: [...(pointer?.generations ?? []).map((e) => ({ ...e })), entry].sort(
			(a, b) => a.generation - b.generation,
		),
	};
	manifest.dbSha256 = entry.sha256;
	// F-20: mark/prune bookkeeping is in-memory until the pointer lands.
	// Assert the lock BEFORE writing the manifest (not between manifest and
	// pointer), so a lost lock cannot replace a pre-existing orphan
	// gen-N.manifest.json and then fail with the pointer uncommitted.
	markPruned(next);
	const manifestPath = join(generationsDir(dir), entry.manifestFile);
	let manifestWritten = false;
	// F-28: inode of the manifest this attempt wrote, so cleanup cannot
	// delete a successor's manifest at the same path after a lost lock.
	let manifestIdentity: { dev: bigint; ino: bigint } | null = null;
	try {
		assertHeld?.();
		writeJsonAtomic(manifestPath, manifest);
		manifestWritten = true;
		try {
			const st = statSync(manifestPath, { bigint: true });
			manifestIdentity = { dev: st.dev, ino: st.ino };
		} catch {
			manifestIdentity = null;
		}
		// F-30: the pointer write is the recording act; re-assert the
		// lock immediately before it so a steal after the manifest
		// write cannot commit a generation under a lost lock.
		assertHeld?.();
		writeJsonAtomic(pointerPath(dir), next);
	} catch (error) {
		// No pointer entry was committed: remove the renamed bundle WITH
		// its sidecars (callers rename scratch into place before this call,
		// so -wal/-shm/-journal orphans would otherwise remain) and this
		// attempt's manifest/tmp files, so generation N is retryable. A
		// pre-existing orphan manifest is preserved when this attempt
		// never wrote one.
		removeOwnBundle();
		const identity = manifestIdentity as { dev: bigint; ino: bigint } | null;
		if (manifestWritten && identity !== null && !pointerReferences(manifestPath, "manifest")) {
			try {
				const current = statSync(manifestPath, { bigint: true });
				if (current.dev === identity.dev && current.ino === identity.ino)
					rmSync(manifestPath, { force: true });
			} catch {
				// Manifest already gone, or successor replaced it: leave it.
			}
		}
		for (const [tmpDir, prefix] of [
			[generationsDir(dir), `${entry.manifestFile}.tmp-`],
			[resolve(dir), "generations.json.tmp-"],
		] as const) {
			try {
				// Only this process's tmps: writeJsonAtomic names them
				// `<path>.tmp-<pid>-<uuid>`; sweeping all pids could
				// delete a concurrent writer's in-flight tmp.
				for (const name of readdirSync(tmpDir))
					if (name.startsWith(prefix) && name.includes(`.tmp-${process.pid}-`))
						rmSync(join(tmpDir, name), { force: true });
			} catch {
				// Best-effort tmp cleanup only.
			}
		}
		throw error;
	}
	// F-24: the generation is already committed (manifest + pointer landed
	// above); a prune failure (e.g. permission) must not surface as a failed
	// apply for a recorded generation. Deferred: pruned entries stay marked
	// in the committed pointer and pruneFiles retries on the next record.
	try {
		pruneFiles(next, dir);
	} catch {
		// Deferred prune; see above.
	}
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
		// F-21: drop any orphan gen-0 bundle left by a crashed bootstrap
		// (written before recordGeneration) so the retry builds fresh.
		lock.assertHeld();
		if (readGenerationPointer(dir) !== null)
			throw new GenerationError(
				`generations already exist in ${resolve(dir)}; refusing to re-bootstrap over them`,
			);
		for (const suffix of ["", "-wal", "-shm", "-journal", ".state.json"])
			rmSync(`${bundlePath}${suffix}`, { force: true });
		if (readGenerationPointer(dir) !== null)
			throw new GenerationError(
				`generations already exist in ${resolve(dir)}; refusing to re-bootstrap over them`,
			);
		// F-19: build into a scratch path and rename under assertHeld (as the
		// apply/escalated paths do), never directly into bundlePath: if the
		// lock is stolen mid-bootstrap a successor can commit gen-0, and a
		// direct-overwrite by this builder would corrupt its committed bundle.
		const scratchPath = join(generationsDir(dir), `gen-0.scratch-${pid}-${randomUUID()}.db`);
		const cleanScratch = (): void => {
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
				rmSync(`${scratchPath}${suffix}`, { force: true });
			rmSync(`${scratchPath}.state.json`, { force: true });
			rmSync(`${scratchPath}.lock`, { force: true });
		};
		cleanScratch();
		const bootstrapPin = makeHeadPin(root, bootstrapHead);
		let result: Awaited<ReturnType<typeof buildUnifiedIndex>>;
		try {
			result = await buildUnifiedIndex({
				repoRoot: root,
				dbPath: scratchPath,
				embed: deps.embed,
				batchSize: deps.batchSize,
				pinnedHeadPaths: bootstrapPin.paths,
				pinnedHeadText: bootstrapPin.text,
				pinnedGitlinkPaths: bootstrapPin.gitlinks,
				pinnedHeadSymlinkPaths: bootstrapPin.symlinks,
				now,
				pid,
			});
		} catch (error) {
			cleanScratch();
			throw error;
		}
		rmSync(`${scratchPath}.state.json`, { force: true });
		const buildSha = result.state.buildSha.toLowerCase();
		try {
			assertCheckoutAtHead(root, bootstrapHead);
			if (buildSha !== bootstrapHead)
				throw new GenerationError(
					`checkout moved during bootstrap: expected head ${bootstrapHead}, bundle buildSha ${result.state.buildSha || "<none>"}; refusing to record it`,
				);
		} catch (error) {
			cleanScratch();
			throw error;
		}
		// buildUnifiedIndex stamps kb.builder_version with KB_BUILDER_VERSION;
		// restamp with the effective builderVersion (as the incremental and
		// escalated apply paths do) so bundle provenance matches the manifest.
		let bootstrappedFiles = result.docCount;
		try {
			const stampDb = openIndexDb(scratchPath);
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
			assertBundleFolded(scratchPath);
		} catch (error) {
			cleanScratch();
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
		// F-19: rename the scratch bundle into place only under assertHeld,
		// dropping stale target sidecars first (mirrors apply/escalated).
		try {
			lock.assertHeld();
			for (const suffix of ["-wal", "-shm", "-journal"])
				rmSync(`${bundlePath}${suffix}`, { force: true });
			lock.assertHeld();
			renameSync(scratchPath, bundlePath);
		} catch (error) {
			cleanScratch();
			throw error;
		}
		recordGeneration(dir, null, manifest, bundlePath, () => lock.assertHeld());
		return manifest;
	} finally {
		lock.release();
	}
}

export interface ApplyGenerationOptions {
	/** `org/name` the caller is chaining for; when given it must match the pointer's repo (WrongRepoError). */
	repo?: string;
	repoRoot: string;
	baseSha: string;
	headSha: string;
	/** Force the full-build escalation path regardless of changed-set size (Phase D reconciliation). */
	forceFullBuild?: boolean;
	/** Escalation reason recorded in the manifest when `forceFullBuild` triggers the escalation. */
	escalationReason?: string;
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

/** Everything a full build needs from the apply that escalated to it. */
interface FullBuildPlan {
	dir: string;
	root: string;
	pointer: GenerationPointer;
	generation: number;
	baseSha: string;
	headSha: string;
	changedSet: ChangedFile[];
	filesBefore: number;
	chunksBefore: number;
	reason: string;
	headPin: HeadPin;
	lock: ReturnType<typeof acquireLock>;
	now: () => Date;
	pid: number;
	repo: string;
	builderVersion: string;
}

/**
 * Builds `generation` from the pinned head commit alone and records it. The
 * current bundle is never read here, which is what lets a reconciliation
 * recover from one that is corrupt.
 */
async function publishFullBuild(
	plan: FullBuildPlan,
	deps: GenerationDeps,
): Promise<GenerationManifest> {
	const {
		dir,
		root,
		pointer,
		generation,
		baseSha,
		headSha,
		changedSet,
		filesBefore,
		chunksBefore,
		reason,
		headPin,
		lock,
		now,
		pid,
		repo,
		builderVersion,
	} = plan;
	const bundlePath = join(generationsDir(dir), bundleFileName(generation));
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
		fullResult = await buildUnifiedIndex({
			repoRoot: root,
			dbPath: escalatedScratchPath,
			embed: deps.embed,
			batchSize: deps.batchSize,
			gitHead: headSha,
			pinnedHeadPaths: headPin.paths,
			pinnedHeadText: headPin.text,
			pinnedGitlinkPaths: headPin.gitlinks,
			pinnedHeadSymlinkPaths: headPin.symlinks,
			now,
			pid,
		});
	} catch (error) {
		cleanEscalated();
		throw error;
	}
	rmSync(`${escalatedScratchPath}.state.json`, { force: true });
	try {
		assertCheckoutAtHead(root, headSha);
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
			baseSha,
			headSha,
			builderVersion,
			generatedAt: now().toISOString(),
		});
		stampDb.query("UPDATE kb_files SET head_sha = ? WHERE head_sha != ?").run(headSha, headSha);
		setMeta(stampDb, "buildSha", headSha);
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
		baseSha,
		headSha,
		builderVersion,
		createdAt: now().toISOString(),
		// F-32: escape C0/LF/CR in recorded paths (TAB preserved) so line-oriented manifest consumers cannot misread a path as multiple records; indexing above used the exact paths.
		changedSet: changedSet.map((e) => ({
			...e,
			path: e.path.replace(
				/[\x00-\x08\x0a-\x1f\x7f]/g,
				(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
			),
			...(e.oldPath !== undefined
				? {
						oldPath: e.oldPath.replace(
							/[\x00-\x08\x0a-\x1f\x7f]/g,
							(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
						),
					}
				: {}),
		})),
		counts: {
			filesBefore,
			filesAfter: escalatedFiles,
			chunksBefore,
			chunksAfter: fullResult.chunkCount,
		},
		dbSha256: "",
		embeddingsPending: 0,
		escalatedToFullBuild: true,
		escalationReason: reason,
		lockEvents: lock.events,
	};
	recordGeneration(dir, pointer, manifest, bundlePath, () => lock.assertHeld());
	return manifest;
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
	if (normalizedHead === "") {
		throw new GenerationError(
			`kb generation apply needs resolvable base/head commit shas, got base ${opts.baseSha} head ${opts.headSha}`,
		);
	}
	// F-16/F-18: an unresolvable base must not fail here with the generic
	// error: a well-formed hex base that differs from the current head is a
	// WrongBaseError. Defer that classification to the in-lock check below
	// (F-27: no pre-lock pointer read, which would race a concurrent
	// bootstrap/apply); keep the raw lowercased value for comparison.
	const baseForComparison = normalizedBase !== "" ? normalizedBase : opts.baseSha.toLowerCase();
	opts = {
		...opts,
		baseSha: normalizedBase !== "" ? normalizedBase : opts.baseSha,
		headSha: normalizedHead,
	};
	const oversizeFraction = opts.oversizeFraction ?? DEFAULT_OVERSIZE_FRACTION;
	// F-32: NaN/negative/>1 fractions would make the scaled comparison below
	// always false, silently disabling full-build escalation.
	if (!Number.isFinite(oversizeFraction) || oversizeFraction < 0 || oversizeFraction > 1)
		throw new GenerationError(
			`kb generation apply oversizeFraction must be a finite number in [0, 1], got ${oversizeFraction}`,
		);
	const lock = acquireLock(dir, pid, now);
	try {
		const pointer = readGenerationPointer(dir);
		if (pointer === null)
			throw new GenerationError(`no generations in ${resolve(dir)}; run bootstrap first`);
		// One pointer per KB dir: a caller chaining for a different repo must
		// refuse here, never chain its SHA onto this repo's generation chain.
		const expectedRepo = opts.repo ?? deps.repo;
		// GitHub names ignore case, and clone URLs often end in `.git`.
		if (
			expectedRepo !== undefined &&
			expectedRepo.toLowerCase().replace(/\.git$/, "") !==
				pointer.repo.toLowerCase().replace(/\.git$/, "")
		)
			throw new WrongRepoError(expectedRepo, pointer.repo);
		const current = pointer.generations.find((e) => e.generation === pointer.currentGeneration);
		if (current === undefined || !isLiveGenerationEntry(current))
			throw new GenerationError(
				`current generation ${pointer.currentGeneration} bundle is missing, pruned, or quarantined`,
			);
		if (current.headSha !== baseForComparison && !current.headSha.startsWith(baseForComparison)) {
			// F-16: a well-formed hex base that normalizeShaArg could not
			// resolve (well-formed but nonexistent) is still a wrong base
			// when it differs from the current head, not the generic error.
			// A malformed (non-hex) base keeps the generic error below.
			if (normalizedBase !== "" || /^[0-9a-fA-F]{4,64}$/.test(opts.baseSha))
				throw new WrongBaseError(baseForComparison, current.headSha);
		}
		if (normalizedBase === "")
			throw new GenerationError(
				`kb generation apply needs resolvable base/head commit shas, got base ${opts.baseSha} head ${opts.headSha}`,
			);
		assertCheckoutAtHead(root, opts.headSha);

		const derivedChangedSet = opts.changedSet === undefined;
		const changedSet = opts.changedSet ?? deriveChangedSet(root, opts.baseSha, opts.headSha);
		// A derived set can legitimately carry POSIX paths the incremental
		// validator rejects (a tracked file literally named `src\evil.ts` or
		// with LF/CR): the full builder walks those fine, so refusing here
		// would permanently wedge incremental apply for a valid repo.
		// Escalate a derived-but-incrementally-invalid set to a full build
		// instead; an explicitly supplied set stays strictly validated.
		let derivedEscalation: string | null = null;
		try {
			validateChangedSet(changedSet);
		} catch (error) {
			if (!derivedChangedSet) throw error;
			derivedEscalation = `derived changed set is not incrementally applicable (${error instanceof Error ? error.message : String(error)}); full rebuild`;
		}
		// A quarantined generation can sit above the current one; its number
		// and bundle stay reserved as history.
		const generation = Math.max(0, ...pointer.generations.map((e) => e.generation)) + 1;
		const bundlePath = join(generationsDir(dir), bundleFileName(generation));
		const repo = deps.repo ?? pointer.repo;
		const currentBundlePath = join(generationsDir(dir), current.bundleFile);
		// Only an explicit full build (Phase D reconciliation) may start from a
		// bundle that fails verification: it re-indexes the head commit and
		// reads nothing from that bundle. Every other apply refuses to chain.
		const forced = opts.forceFullBuild === true;
		let integrityProblem: string | null = null;
		try {
			const actualSha = sha256File(currentBundlePath);
			if (actualSha !== current.sha256)
				integrityProblem = `integrity mismatch: current bundle ${currentBundlePath} sha256 ${actualSha} does not match pointer sha256 ${current.sha256}`;
		} catch (error) {
			integrityProblem = `cannot read current bundle ${currentBundlePath} to verify its sha256: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (integrityProblem !== null && !forced)
			throw new GenerationError(`${integrityProblem}; refusing to chain from it`);

		const fullBuildPlan = {
			dir,
			root,
			pointer,
			generation,
			baseSha: opts.baseSha,
			headSha: opts.headSha,
			changedSet,
			lock,
			now,
			pid,
			repo,
			builderVersion,
		};
		if (forced) {
			const reason = opts.escalationReason ?? "forced full build";
			const before = readGenerationManifest(dir, pointer.currentGeneration)?.counts;
			return await publishFullBuild(
				{
					...fullBuildPlan,
					filesBefore: before?.filesAfter ?? 0,
					chunksBefore: before?.chunksAfter ?? 0,
					reason:
						integrityProblem === null
							? reason
							: `${reason}; the current bundle failed its integrity check and was not read`,
					headPin: makeHeadPin(root, opts.headSha),
				},
				deps,
			);
		}

		// Work on a scratch copy of the current bundle from here on: the live
		// bundle is never opened read-write, and a legacy (pre-migration) bundle
		// is migrated on the copy, never destructively on the original.
		const scratchPath = join(
			generationsDir(dir),
			`gen-${generation}.scratch-${pid}-${randomUUID()}.db`,
		);
		// F-16/F-5: reject NUL/control in the caller-supplied dir prefix
		// before the path reaches any fs call or SQL literal quoting.
		if (/[\0-\x1f\x7f]/.test(scratchPath))
			throw new GenerationError(
				"scratch bundle path contains a NUL/control character; refusing to snapshot",
			);
		for (const suffix of ["", "-wal", "-shm", "-journal"])
			rmSync(`${scratchPath}${suffix}`, { force: true });
		// Consistent snapshot via sqlite itself: VACUUM INTO reads a coherent
		// view (WAL included) instead of a torn copy of main file + sidecars.
		// Only the resulting main file is ever renamed into place (see below).
		try {
			const srcDb = new Database(currentBundlePath, { readonly: true });
			try {
				// VACUUM INTO cannot take a bound parameter; quote() renders
				// the path as a correctly escaped SQLite string literal, so a
				// caller-controlled dir (quotes/newlines included) cannot
				// break out of the literal.
				let quoted: string | undefined;
				try {
					quoted = srcDb.query<{ q: string }, [string]>("SELECT quote(?) AS q").get(scratchPath)?.q;
				} catch (quoteError) {
					throw new GenerationError(
						`cannot quote scratch bundle path for VACUUM INTO: ${quoteError instanceof Error ? quoteError.message : String(quoteError)}`,
					);
				}
				// F-20: VACUUM INTO takes no bound parameter, so assert the
				// interpolated literal cannot break out: control chars were
				// rejected above, and quote()'s output must exactly equal
				// the single-quote-doubled literal we construct here.
				const literal = `'${scratchPath.replaceAll("'", "''")}'`;
				if (quoted === undefined || quoted !== literal || /[\0-\x1f\x7f]/.test(literal))
					throw new GenerationError("cannot quote scratch bundle path for VACUUM INTO");
				// F-20: VACUUM INTO accepts no bound parameter in bun:sqlite,
				// so the statement is built by concatenation (never template
				// interpolation) from the literal validated immediately
				// above: control chars rejected, and quote() output must
				// exactly equal this single-quote-doubled literal. Dropping
				// that `quoted !== literal` check would reopen injection
				// via a crafted --dir path, so it must stay adjacent.
				srcDb.exec(`VACUUM INTO ${literal}`);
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
		let db: Database | undefined;
		let filesBefore = 0;
		let chunksBefore = 0;
		// F-20: stored embed model / builder version of the current bundle,
		// checked before any unchanged embedding is reused.
		let storedModel = "";
		let storedBuilder = "";
		let legacyEmptyHash = false;
		let inventoryMismatch = false;
		try {
			// openIndexDb migrates; a truncated kb_files on the scratch copy
			// is backfilled before counts/oversize gate use it.
			db = openIndexDb(scratchPath);
			// F-28: legacy backfilled rows (content_hash='') dead-ended apply
			// ("re-bootstrap") while bootstrap refused over an existing
			// pointer. Detect them here and escalate to a full rebuild below,
			// which restamps real hashes under the new head.
			try {
				legacyEmptyHash =
					db
						.query<{ path: string }, []>(
							"SELECT path FROM kb_files WHERE content_hash = '' LIMIT 1",
						)
						.get() != null;
			} catch {
				legacyEmptyHash = false;
			}
			// F-17: a bundle whose kb_files totals do not reconcile with
			// chunks (e.g. pinned build with remote-only chunks) would fail
			// every incremental in-transaction integrity check; escalate to
			// a full rebuild instead of wedging chaining.
			try {
				const kbSum =
					db
						.query<{ total: number }, []>(
							"SELECT COALESCE(SUM(chunk_count), 0) AS total FROM kb_files",
						)
						.get()?.total ?? -1;
				inventoryMismatch =
					kbSum !== countRows(db, "chunks") ||
					db
						.query<Record<string, never>, []>(
							`SELECT 1 FROM (SELECT path, COUNT(*) AS n FROM chunks GROUP BY path) c LEFT JOIN kb_files k ON k.path = c.path WHERE k.path IS NULL OR k.chunk_count != c.n UNION ALL SELECT 1 FROM kb_files k WHERE k.chunk_count > 0 AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.path = k.path) LIMIT 1`,
						)
						.get() != null;
			} catch {
				inventoryMismatch = false;
			}
			filesBefore = countChunkFiles(db);
			chunksBefore = countRows(db, "chunks");
			try {
				storedModel =
					db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'model'").get()
						?.value ?? "";
				if (storedModel === "")
					storedModel =
						db
							.query<{ model: string }, []>("SELECT model FROM chunks WHERE model != '' LIMIT 1")
							.get()?.model ?? "";
				storedBuilder =
					db
						.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'kb.builder_version'")
						.get()?.value ?? "";
			} catch {
				// Missing meta tables: stored values stay "" and no
				// consistency escalation triggers on absent provenance.
			}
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

		// Effective size expands gitlink entries to indexed files under
		// their prefix, so a submodule bump cannot bypass the threshold.
		// F-17: this expansion (and the escalated/incremental closes below)
		// must clean up scratch on any throw, not only leak via outer finally.
		let escalate: string | null = null;
		// F-19: build the HEAD pin, walk and symlink map ONCE here and reuse
		// them in the oversize gate, the escalated branch and the
		// incremental branch below (previously each re-ran ls-tree +
		// cat-file --batch + a filesystem walk, doubling/tripling work).
		let sharedHeadPin: HeadPin | null = null;
		let sharedWalkedFiles: ReturnType<typeof walkRepoSource> | null = null;
		let sharedSymlinkMap: Map<string, string> | null = null;
		try {
			const pinOnce = makeHeadPin(root, opts.headSha);
			sharedHeadPin = pinOnce;
			sharedWalkedFiles = walkRepoSource(root, Number.POSITIVE_INFINITY).filter((f) =>
				pinOnce.paths.has(f.path),
			);
			sharedSymlinkMap = symlinkTargetMap(root, opts.headSha);
			const indexedEarly = db
				.query<{ path: string }, []>("SELECT path FROM kb_files")
				.all()
				.map((row) => row.path);
			// F-31: Set for membership tests in the gitlink reconciliation
			// filters below (avoids quadratic includes scans on large corpora).
			const indexedEarlySet = new Set(indexedEarly);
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
					// F-23: fail closed here exactly as makeHeadPin and the
					// incremental derivation below do, instead of silently
					// undercounting the oversize gate on a failed ls-tree.
					throw new GenerationError(
						`cannot list tree at ${sha} in ${root}; cannot identify submodule prefixes`,
					);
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
			const earlyWalked = (sharedWalkedFiles as NonNullable<typeof sharedWalkedFiles>).map(
				(f) => f.path,
			);
			const earlyWalkedSet = new Set(earlyWalked);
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
					(p) => p.startsWith(`${gp}/`) && !indexedEarlySet.has(p),
				))
					effectiveEarlyPaths.add(w);
				for (const p of indexedEarly.filter(
					(x) => x.startsWith(`${gp}/`) && !earlyWalkedSet.has(x),
				))
					effectiveEarlyPaths.add(p);
			}
			// F-25: include bare changed gitlink paths in earlyTargets so a
			// symlink resolving to the gitlink dir (filtered out of
			// effectiveEarlyPaths as a non-file) still counts its dependents.
			const earlyTargets = new Set<string>([
				...effectiveEarlyPaths,
				...changedSet.map((e) => e.path),
			]);
			for (const e of changedSet) if (e.oldPath !== undefined) earlyTargets.add(e.oldPath);
			for (const link of symlinkDependents(
				sharedSymlinkMap as NonNullable<typeof sharedSymlinkMap>,
				earlyTargets,
			))
				effectiveEarlyPaths.add(link);
			const effectiveChangedCount = effectiveEarlyPaths.size;
			escalate =
				filesBefore === 0
					? changedSet.length === 0
						? null
						: "current generation has no indexed files"
					: // F-28: integer cross-multiplication (fraction scaled by 1e6) avoids float rounding flipping exactly-at-threshold cases.
						effectiveChangedCount * 1_000_000 >
							Math.round(oversizeFraction * 1_000_000) * filesBefore
						? `changed set of ${effectiveChangedCount} files exceeds ${oversizeFraction} of ${filesBefore} indexed files`
						: null;
			// F-20: never mix vector spaces / builder versions in one
			// generation: a model or builder change escalates to a full
			// rebuild (which re-embeds mismatched chunks) instead of
			// silently reusing unchanged files' old-model embeddings.
			if (escalate === null) {
				const cfgModel = deps.embed.config?.model?.trim();
				if (legacyEmptyHash)
					escalate = "current generation has legacy empty content_hash rows; full rebuild";
				else if (inventoryMismatch)
					escalate =
						"current generation kb_files chunk total does not equal chunks count; full rebuild";
				else if (storedBuilder !== "" && storedBuilder !== builderVersion)
					escalate = `builder version changed (${storedBuilder} -> ${builderVersion}); re-embedding all chunks`;
				else if (cfgModel && storedModel !== "" && cfgModel !== storedModel)
					escalate = `embed model changed (${storedModel} -> ${cfgModel}); re-embedding all chunks`;
			}
			if (escalate === null && derivedEscalation !== null) escalate = derivedEscalation;
		} catch (error) {
			try {
				db.close();
			} catch {
				// Discarded below either way.
			}
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			throw error;
		}

		if (escalate !== null) {
			db.close();
			for (const suffix of ["", "-wal", "-shm", "-journal"])
				rmSync(`${scratchPath}${suffix}`, { force: true });
			return await publishFullBuild(
				{
					...fullBuildPlan,
					filesBefore,
					chunksBefore,
					reason: escalate,
					headPin: sharedHeadPin as HeadPin,
				},
				deps,
			);
		}

		let filesAfter = 0;
		let chunksAfter = 0;
		try {
			// Indexability at head is whatever the full builder's walk accepts -
			// the same exclusion set decides, so a changed binary/lockfile/oversize
			// file is treated exactly as a full build treats it (not indexed).
			const headPin = sharedHeadPin as NonNullable<typeof sharedHeadPin>;
			const walkedFiles = sharedWalkedFiles as NonNullable<typeof sharedWalkedFiles>;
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
			// F-31: Set for membership tests below (was includes inside filter).
			const indexedPathsSet = new Set(indexedPaths);
			// Only a gitlink (mode 160000) in the base/head tree expands to
			// its prefix; an ordinary tracked directory named in an explicit
			// changed set must not synthesize M/D entries under it.
			const gitlinkPaths = new Set<string>();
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
					if (record.slice(0, tab).split(" ")[0] === "160000")
						gitlinkPaths.add(record.slice(tab + 1));
				}
			}
			const isPrefixPath = (p: string): boolean => gitlinkPaths.has(p);
			const effectiveByPath = new Map<string, ChangedFile>();
			const addEffective = (e: ChangedFile): void => {
				const prev = effectiveByPath.get(e.path);
				if (prev === undefined) {
					effectiveByPath.set(e.path, e);
					return;
				}
				// Order-independent intent: a walked/non-D entry (e.g. a file
				// re-added at a renamed gitlink's old prefix) wins over a
				// stale D regardless of iteration order; D never overrides it.
				if (prev.status === "D" && e.status !== "D" && walkedPaths.has(e.path))
					effectiveByPath.set(e.path, e);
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
				for (const w of walkedList.filter((x) => x.startsWith(`${gp}/`) && !indexedPathsSet.has(x)))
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
			// F-16: close over intermediate links too - a retargeted
			// mid-chain or directory link is in the changed set while the
			// ultimate target (and links through it) are not.
			for (const link of symlinkDependents(
				sharedSymlinkMap as NonNullable<typeof sharedSymlinkMap>,
				changedTargets,
			)) {
				if (effectiveByPath.has(link)) continue;
				addEffective({ path: link, status: walkedPaths.has(link) ? "M" : "D" });
			}
			const effectiveChangedSet = [...effectiveByPath.values()];

			// Embeddings are computed BEFORE the transaction opens (they are async
			// network calls); every DB write then happens inside the one transaction.
			const prepared: PreparedFile[] = [];
			for (const entry of effectiveChangedSet) {
				if (entry.status === "D" || !walkedPaths.has(entry.path)) {
					prepared.push({ entry, indexed: null, contentHash: "", wasRead: false });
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
				// F-16: allow the contained-realpath fallback where
				// O_NOFOLLOW is unavailable (e.g. Windows); the HEAD-blob
				// pin check below fails closed on swapped content.
				const text = readContainedRepoFile(root, entry.path, DEFAULT_MAX_FILE_BYTES, {
					allowNoFollowFallback: true,
				});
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
				const readHash = contentHashOf(normalizeLineEndings(text));
				// F-16: refuse non-HEAD bytes before they reach the embed
				// endpoint; the post-prepare pin check below is kept as a
				// second line of defence.
				const preHeadText = headPin.text(entry.path);
				if (preHeadText === null || readHash !== contentHashOf(normalizeLineEndings(preHeadText)))
					throw new GenerationError(
						`file ${entry.path} changed during apply (content read for indexing no longer matches the worktree); refusing to stamp it under headSha ${opts.headSha}`,
					);
				const indexed = await indexOneFile(deps.embed, entry.path, text, deps.batchSize);
				// F-18: no stored pinnedHash (it fell back to readHash when
				// the HEAD text was null at set time, weakening the pin);
				// the check below compares readHash directly to a hash
				// recomputed from the HEAD blob.
				prepared.push({ entry, indexed, contentHash: readHash, wasRead: true });
			}

			// Pin the bytes actually indexed against the HEAD blob itself: a
			// mere re-read cannot catch a file modified before its first
			// read, left modified through that re-read, and restored before
			// the clean-tree assert below.
			for (const item of prepared) {
				if (!item.wasRead) continue;
				const headText = headPin.text(item.entry.path);
				if (headText === null || item.contentHash !== contentHashOf(normalizeLineEndings(headText)))
					throw new GenerationError(
						`file ${item.entry.path} changed during apply (content read for indexing no longer matches the worktree); refusing to stamp it under headSha ${opts.headSha}`,
					);
			}

			// The worktree was walked and read across awaited embed calls
			// since the opening assert: re-verify HEAD and cleanliness now,
			// before anything is written under opts.headSha.
			assertCheckoutAtHead(root, opts.headSha);

			// F-17: coverage against the HEAD pin after the final assert.
			// A changed/expanded path that is indexable and present in the
			// HEAD pin but was never walked/read (wasRead === false) must
			// fail closed, not be treated as deleted: it may have been
			// deleted after the opening assert but before/during the shared
			// walk and restored before this assert. Legitimately un-walked
			// entries stay exempt: paths deleted in the range or under a
			// deinitialized submodule are absent from the pin, walk-excluded
			// paths are not indexable, and gitlink paths / dangling symlinks
			// have no HEAD blob text.
			for (const item of prepared) {
				if (item.wasRead || !headPin.paths.has(item.entry.path)) continue;
				if (!isWalkIndexablePath(item.entry.path)) continue;
				// Mirror the full build's canonicalCovered exemption: a link
				// whose resolved target is walk-excluded (or was walked) is
				// legitimately never walked/read under its own name, so it
				// is treated as not indexed (its rows are deleted) rather
				// than refused.
				let canonicalCovered = false;
				try {
					const rootReal = repoRealpathSync(resolve(root));
					const targetReal = repoRealpathSync(join(rootReal, ...item.entry.path.split("/")));
					const canonicalRel = relative(rootReal, targetReal).split(sep).join("/");
					// An out-of-tree canonical path (../...) is not walk-excluded
					// in-tree: only a contained target may exempt, else a pinned
					// file swapped to an out-of-tree symlink is treated as
					// legitimately unindexed and its rows deleted.
					// F-29: an on-disk final-component symlink only exempts when HEAD
					// recorded that path as a symlink; a regular final component
					// under recorded ancestor symlinks stays exempt.
					const finalSt = lstatSync(join(rootReal, ...item.entry.path.split("/")));
					const finalSymlinkOk = !finalSt.isSymbolicLink() || headPin.symlinks.has(item.entry.path);
					canonicalCovered =
						finalSymlinkOk &&
						!hasUnrecordedSymlinkAncestor(rootReal, item.entry.path, headPin.symlinks) &&
						isContainedPath(rootReal, targetReal) &&
						(walkedPaths.has(canonicalRel) || !isWalkIndexablePath(canonicalRel));
				} catch {
					// Missing/dangling at coverage time: not covered.
				}
				if (canonicalCovered) continue;
				if (headPin.text(item.entry.path) !== null)
					throw new GenerationError(
						`file ${item.entry.path} is in the HEAD pin at ${opts.headSha} but was not walked/read during apply; refusing to treat it as deleted`,
					);
				// F-16: oversize HEAD blobs also read as null text (like
				// gitlinks/dangling symlinks), so probe the on-disk entry
				// like the full builder (code-index F-17/F-21): an oversize
				// regular file (or contained oversize symlink target)
				// refuses as OverBudget, a missing entry fails closed, and
				// only a dangling symlink/gitlink stays exempt.
				// F-28: a HEAD gitlink legitimately has no blob text and its
				// placeholder dir may be absent (deinitialized submodule);
				// exempt before the lstat probe below, mirroring the full
				// builder's pinnedGitlinkPaths exemption.
				if (headPin.gitlinks.has(item.entry.path)) continue;
				const refused = `file ${item.entry.path} is in the HEAD pin at ${opts.headSha} but was not walked/read during apply; refusing to treat it as deleted`;
				// F-19: probe under the canonical root and require the
				// resolved target to stay contained before trusting
				// isFile()/isDirectory(): an intermediate symlink to an
				// out-of-tree directory must fail closed, not be exempted
				// by the !isFile continue below (a final-component symlink
				// keeps its dangling/out-of-tree exemption via statContained).
				let probeRootReal: string;
				try {
					probeRootReal = repoRealpathSync(resolve(root));
				} catch {
					throw new GenerationError(refused);
				}
				let probe: ReturnType<typeof lstatSync>;
				try {
					probe = lstatSync(join(probeRootReal, ...item.entry.path.split("/")));
				} catch {
					throw new GenerationError(refused);
				}
				if (!probe.isSymbolicLink()) {
					let canonical: string;
					try {
						canonical = repoRealpathSync(join(probeRootReal, ...item.entry.path.split("/")));
					} catch {
						throw new GenerationError(refused);
					}
					if (!isContainedPath(probeRootReal, canonical)) throw new GenerationError(refused);
				}
				if (probe.isSymbolicLink()) {
					const targetSize = statContainedRepoFileSize(root, item.entry.path);
					if (targetSize !== null && targetSize > DEFAULT_MAX_FILE_BYTES)
						throw new OverBudgetError(
							"file-too-large",
							`${item.entry.path} is ${targetSize} bytes (maxFileBytes=${DEFAULT_MAX_FILE_BYTES})`,
						);
					if (targetSize !== null) throw new GenerationError(refused);
					// F-30: statContainedRepoFileSize is also null for a
					// directory (or FIFO/device) target. A recorded symlink
					// retargeted to a non-regular target after the walk must
					// fail closed like a regular file swapped to a directory,
					// not exempt as legitimately unindexed. Only a genuinely
					// dangling link (stat throws) stays exempt below.
					// F-28: a directory target is the legitimate shape of a
					// HEAD-recorded directory symlink (its canonical files are
					// walked under their real names, as in a full build), so
					// it falls through to the recorded-symlink exemption
					// below instead of refusing as a non-regular target.
					try {
						const followed = statSync(join(probeRootReal, ...item.entry.path.split("/")));
						if (!followed.isFile() && !followed.isDirectory()) throw new GenerationError(refused);
					} catch (followError) {
						if (followError instanceof GenerationError) throw followError;
						// Dangling/looping target: fall through to the recorded-symlink exemption.
					}
					// F-29: only a HEAD-recorded final symlink stays exempt.
					if (!headPin.symlinks.has(item.entry.path)) throw new GenerationError(refused);
					continue;
				}
				// F-16: only a gitlink directory stays exempt; FIFOs/devices/socket,
				// a plain directory swapped in at a pinned regular-file path, and
				// every other non-regular entry fail closed like the full builder.
				if (!probe.isFile()) {
					if (probe.isDirectory() && gitlinkPaths.has(item.entry.path)) continue;
					throw new GenerationError(refused);
				}
				if (probe.size > DEFAULT_MAX_FILE_BYTES)
					throw new OverBudgetError(
						"file-too-large",
						`${item.entry.path} is ${probe.size} bytes (maxFileBytes=${DEFAULT_MAX_FILE_BYTES})`,
					);
				throw new GenerationError(refused);
			}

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
				// F-19: unchanged files keep their rows/content, but their
				// head_sha must advance to the new head like every other
				// row, or the inventory stays mixed-stale after chaining.
				db.query("UPDATE kb_files SET head_sha = ? WHERE head_sha != ?").run(
					opts.headSha,
					opts.headSha,
				);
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
				// F-31: docCount = kb_files inventory count (incl. zero-chunk
				// files), matching the full builder and manifest filesAfter.
				setMeta(db, "docCount", String(countChunkFiles(db)));
				// F-19: track the server-returned embed model in meta so a later
				// apply's storedModel check compares config against the model
				// actually used for changed rows (not a stale parent value that
				// would let vector spaces mix without model-change escalation).
				{
					let effectiveModel = "";
					for (const item of prepared) if (item.indexed?.model) effectiveModel = item.indexed.model;
					if (effectiveModel) setMeta(db, "model", effectiveModel);
				}
				// Integrity, inside the transaction: totals must reconcile with the
				// per-file inventory, and every changed file must be in its
				// expected state. Any mismatch throws and rolls everything back.
				const sumRow = db
					.query<{ total: number }, []>(
						"SELECT COALESCE(SUM(chunk_count), 0) AS total FROM kb_files",
					)
					.get();
				if (
					(sumRow?.total ?? -1) !== countRows(db, "chunks") ||
					db
						.query<Record<string, never>, []>(
							`SELECT 1 FROM (SELECT path, COUNT(*) AS n FROM chunks GROUP BY path) c LEFT JOIN kb_files k ON k.path = c.path WHERE k.path IS NULL OR k.chunk_count != c.n UNION ALL SELECT 1 FROM kb_files k WHERE k.chunk_count > 0 AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.path = k.path) LIMIT 1`,
						)
						.get() != null
				)
					throw new GenerationError(
						"integrity check failed: chunk total does not equal sum of kb_files.chunk_count",
					);
				// F-20: unchanged backfilled rows carry content_hash="" and
				// would masquerade as a valid inventory forever; refuse to
				// chain a generation that would retain any empty hash.
				const emptyHashRow = db
					.query<{ path: string }, []>("SELECT path FROM kb_files WHERE content_hash = '' LIMIT 1")
					.get();
				if (emptyHashRow !== null && emptyHashRow !== undefined)
					throw new GenerationError(
						`integrity check failed: kb_files row ${emptyHashRow.path} has an empty content_hash (legacy backfill); re-bootstrap before chaining generations`,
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

// --- Helpers shared with the KB drift / equivalence harness modules (Phase D) ---

const HEX40 = /^[0-9a-fA-F]{40}$/;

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
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
		const outFd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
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
