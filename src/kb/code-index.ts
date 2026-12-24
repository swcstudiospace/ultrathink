// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Unified code+docs+ADR index builder (ADR-0024, v1.37 phase 183).
 *
 * Walks repo source (plus docs/ADRs plus an existing `.ultrathink/kb` markdown
 * tree as a chunk source), chunks it, embeds the chunks through the phase-182
 * client (`./embed.ts`, consumed read-only), and stores everything in one
 * sqlite DB (`bun:sqlite` WAL, `quick_check`-before-migration discipline
 * mirrored from `services/review-app/store.ts`).
 *
 * Atomicity mirrors `syncKb` in `./lifecycle.ts`: the build assembles a
 * sibling temp DB and swaps it into place; any failure deletes the temp DB
 * and leaves the existing index byte-untouched (last-known-good). A
 * `<dbPath>.lock` file (O_EXCL) serializes builders. Embed failures propagate
 * as the client's typed errors, never converted or swallowed.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	lstatSync,
	readFileSync,
	readSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	type Stats,
	writeFileSync,
	writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EmbedClient } from "./embed.ts";

/** Chunk source kind: repo source, markdown docs, or an ADR. */
type ChunkKind = "code" | "docs" | "adr";

/** One indexed unit: stable id, source path, line span, kind, text, token estimate. */
export interface CodeChunk {
	/** Stable id `${path}#${index}` (index is the chunk ordinal within its file). */
	id: string;
	/** Repo-relative posix path of the source file. */
	path: string;
	/** 1-based `start-end` line span covered by the chunk. */
	span: string;
	kind: ChunkKind;
	text: string;
	/** Estimated tokens: `ceil(chars / 4)`. */
	tokens: number;
}

/** Extended build state stored in the DB `meta` table and returned to callers. */
export interface BuildState {
	/** Git HEAD of the repo root at build time, or "" when git was unavailable. */
	buildSha: string;
	/** ISO time the build finished. */
	builtAt: string;
	/** Embedding model id (server-advertised, else requested, else ""). */
	model: string;
	chunkCount: number;
	docCount: number;
	/** The repo root the index was built from. */
	source: string;
	/** Chunks whose stored embedding was reused from the previous index (same text hash + model). */
	reusedChunks: number;
	/** Chunks embedded fresh by this build. `reusedChunks + embeddedChunks === chunkCount`. */
	embeddedChunks: number;
}

/** Named budget refusal reasons. */
export type BudgetReason =
	| "too-many-files"
	| "too-many-bytes"
	| "too-many-chunks"
	| "file-too-large";

/** Budgets: exceeded limits refuse with a typed error naming the reason. */
interface BuildBudgets {
	/** Max source files accepted into one build. */
	maxFiles: number;
	/** Max total source bytes accepted into one build. */
	maxBytes: number;
	/** Max chunks accepted into one build. */
	maxChunks: number;
	/** Max bytes of a single source file; larger files refuse the build. */
	maxFileBytes: number;
}

/** Sensible defaults; callers pin their own budgets per repo scale. */
const DEFAULT_BUDGETS: BuildBudgets = {
	maxFiles: 20_000,
	maxBytes: 200_000_000,
	maxChunks: 100_000,
	maxFileBytes: 1_000_000,
};

/** Default per-file byte cap, shared with the incremental generation updater so both paths refuse the same oversize files. */
export const DEFAULT_MAX_FILE_BYTES = DEFAULT_BUDGETS.maxFileBytes;

/**
 * Lexical walk-exclusion test for a repo-relative posix path, mirroring
 * `walkRepoSource`/`readContainedRepoFile`: excluded directory segments
 * (all but the file name), the root-level `kb/` tree, lockfiles, and binary
 * extensions are not indexable; everything else is.
 */
export function isWalkIndexablePath(relPath: string): boolean {
	// F-32: C0 controls (incl. LF/CR; TAB stays allowed, mirroring
	// validateChangedSet) make path-bearing chunk ids/rows unsafe for
	// line-oriented consumers, so the full builder must not index them.
	if (/[\x00-\x08\x0a-\x1f\x7f]/.test(relPath)) return false;
	const segs = relPath.split("/");
	// F-18: "."/".." segments are traversal escapes, not indexable paths.
	if (segs.length === 0 || segs.some((s) => s === "" || s === "." || s === "..")) return false;
	if (segs.slice(0, -1).some((s) => EXCLUDED_DIRS.has(s))) return false;
	if (segs[0] === "kb" && segs.length > 1) return false;
	const base = segs[segs.length - 1] as string;
	if (LOCKFILES.has(base)) return false;
	const dot = base.lastIndexOf(".");
	return !(dot >= 0 && BINARY_EXTS.has(base.slice(dot).toLowerCase()));
}

/** CRLF/CR -> LF: worktree bytes (eol=crlf/autocrlf checkout) vs raw blob text differ only by line endings on a clean tree. */
export function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** A budget was exceeded: `reason` names which one, `detail` names the file/count. */
export class OverBudgetError extends Error {
	readonly reason: BudgetReason;
	constructor(reason: BudgetReason, detail: string) {
		super(`code index over budget (${reason}): ${detail}`);
		this.name = "OverBudgetError";
		this.reason = reason;
	}
}

/** Another builder holds `<dbPath>.lock`; `holder` is its best-effort content. */
class CodeIndexLockError extends Error {
	readonly lockPath: string;
	readonly holder: string;
	constructor(lockPath: string, holder: string) {
		super(
			holder
				? `code index build already in progress (lock ${lockPath} held by ${holder})`
				: `code index build already in progress (lock ${lockPath} exists)`,
		);
		this.name = "CodeIndexLockError";
		this.lockPath = lockPath;
		this.holder = holder;
	}
}

/** Thrown when sqlite `quick_check` reports problems; the DB is left untouched. */
class CodeIndexCorruptError extends Error {
	constructor(dbPath: string, detail: string) {
		super(`code index sqlite quick_check failed for ${dbPath}: ${detail}`);
		this.name = "CodeIndexCorruptError";
	}
}

/** Directory names never descended into at any depth. */
const EXCLUDED_DIRS = new Set(["node_modules", ".git"]);
/** Lockfile names never indexed. */
const LOCKFILES = new Set([
	"package-lock.json",
	"bun.lock",
	"bun.lockb",
	"yarn.lock",
	"pnpm-lock.yaml",
	"Cargo.lock",
	"Gemfile.lock",
	"composer.lock",
	"poetry.lock",
	"Pipfile.lock",
]);
/** Binary extensions never indexed (lowercased, with leading dot). */
const BINARY_EXTS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".ico",
	".bmp",
	".pdf",
	".zip",
	".tar",
	".gz",
	".bz2",
	".xz",
	".7z",
	".exe",
	".dll",
	".so",
	".dylib",
	".node",
	".wasm",
	".woff",
	".woff2",
	".ttf",
	".otf",
	".eot",
	".mp4",
	".mov",
	".avi",
	".mkv",
	".mp3",
	".ogg",
	".flac",
	".sqlite",
	".db",
	".pyc",
	".pyo",
	".o",
	".a",
	".class",
]);

const MAX_CHUNK_CHARS = 4000;
const CHUNK_OVERLAP_CHARS = 200;
/** A cheap symbol-boundary hint: prefer breaking before these lines. */
const SYMBOL_BOUNDARY =
	/^(export\s+(default\s+)?(function|class|const|interface|type|enum|async\s+function)|function\s|class\s|(#\s|##\s)|@|\s*(def\s|fn\s|func\s|pub\s|impl\s|struct\s|trait\s))/;

/** Estimate tokens as `ceil(chars / 4)`. */
function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

function kindOf(rel: string): ChunkKind {
	const lower = rel.toLowerCase();
	if (lower === "adr" || lower.startsWith("adr/") || lower.includes("/adr/")) return "adr";
	if (lower.endsWith(".md")) return "docs";
	return "code";
}

/** Fixed-size overlapping windows over `lines` (fallback when no boundary applies). */
function fixedWindows(
	lines: string[],
	startLine: number,
	maxChars: number,
	overlap: number,
): { text: string; span: string }[] {
	const out: { text: string; span: string }[] = [];
	const clamped = Math.min(overlap, Math.floor(maxChars / 2));
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] as string;
		if (line.length + 1 > maxChars) {
			// A single overlong line cannot split on lines: split by characters.
			const step = Math.max(1, maxChars - clamped);
			for (let c = 0; c < line.length; c += step) {
				out.push({ text: line.slice(c, c + maxChars), span: `${startLine + i}-${startLine + i}` });
				if (c + maxChars >= line.length) break;
			}
			i += 1;
			continue;
		}
		let size = 0;
		let j = i;
		while (j < lines.length && size + (lines[j] as string).length + 1 <= maxChars) {
			size += (lines[j] as string).length + 1;
			j += 1;
		}
		const text = lines.slice(i, j).join("\n");
		// The embed client rejects empty texts, so blank-only windows are dropped.
		if (text !== "") {
			out.push({ text, span: `${startLine + i}-${startLine + j - 1}` });
		}
		if (j >= lines.length) break;
		const step = Math.max(1, j - i - Math.ceil(clamped / 80));
		i += step;
	}
	return out;
}

/**
 * Splits code into chunks: greedily accumulates lines up to `maxChars`,
 * preferring breaks at symbol boundaries or blank lines; a single oversized
 * block falls back to fixed-size overlapping windows.
 */
export function chunkCodeFile(
	relPath: string,
	text: string,
	maxChars = MAX_CHUNK_CHARS,
): CodeChunk[] {
	// F-17: a wholly-whitespace file yields zero chunks regardless of size;
	// checking only at a single whole-file flush let size-triggered early
	// flushes emit whitespace chunks for large whitespace-only files.
	if (text.trim() === "") return [];
	const lines = text.split("\n");
	const kind = kindOf(relPath);
	const chunks: CodeChunk[] = [];
	let index = 0;
	let start = 0;
	let size = 0;
	const flush = (end: number): void => {
		if (end <= start) return;
		const body = lines.slice(start, end).join("\n");
		// Only a wholly-whitespace file yields no chunk (zero-chunk kb_files
		// row). Whitespace-only ranges elsewhere stay part of the chunk
		// stream as before, so blank separators do not shift chunk ids,
		// spans, or text hashes for unchanged files.
		if (body.trim() === "" && start === 0 && end === lines.length) {
			start = end;
			size = 0;
			return;
		}
		if (body.length > maxChars) {
			for (const window of fixedWindows(
				lines.slice(start, end),
				start + 1,
				maxChars,
				CHUNK_OVERLAP_CHARS,
			)) {
				chunks.push({
					id: `${relPath}#${index++}`,
					path: relPath,
					span: window.span,
					kind,
					text: window.text,
					tokens: estimateTokens(window.text),
				});
			}
		} else {
			chunks.push({
				id: `${relPath}#${index++}`,
				path: relPath,
				span: `${start + 1}-${end}`,
				kind,
				text: body,
				tokens: estimateTokens(body),
			});
		}
		start = end;
		size = 0;
	};
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] as string;
		if (size + line.length + 1 > maxChars && i > start) {
			let cut = -1;
			for (let k = i; k > start; k -= 1) {
				const candidate = lines[k] as string;
				if (candidate.trim() === "" || SYMBOL_BOUNDARY.test(candidate)) {
					cut = /^\s*$/.test(candidate) ? k + 1 : k;
					break;
				}
			}
			flush(cut > start ? cut : i);
		}
		size += line.length + 1;
	}
	flush(lines.length);
	return chunks;
}

/** Splits markdown by `##+`/ `#` sections; sections over the cap use overlapping windows. */
export function chunkDocsFile(
	relPath: string,
	text: string,
	maxChars = MAX_CHUNK_CHARS,
): CodeChunk[] {
	const kind = kindOf(relPath);
	const lines = text.split("\n");
	const sections: { start: number }[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		if (/^#{1,3}\s+\S/.test(lines[i] as string)) sections.push({ start: i });
	}
	const chunks: CodeChunk[] = [];
	let index = 0;
	const pushBody = (body: string, startLine: number, endLine: number): void => {
		if (body.trim() === "") return;
		if (body.length <= maxChars) {
			chunks.push({
				id: `${relPath}#${index++}`,
				path: relPath,
				span: `${startLine}-${endLine}`,
				kind,
				text: body,
				tokens: estimateTokens(body),
			});
			return;
		}
		for (const window of fixedWindows(body.split("\n"), startLine, maxChars, CHUNK_OVERLAP_CHARS)) {
			chunks.push({
				id: `${relPath}#${index++}`,
				path: relPath,
				span: window.span,
				kind,
				text: window.text,
				tokens: estimateTokens(window.text),
			});
		}
	};
	if (sections.length === 0) {
		pushBody(text, 1, lines.length);
		return chunks;
	}
	if (sections[0]!.start > 0)
		pushBody(lines.slice(0, sections[0]!.start).join("\n"), 1, sections[0]!.start);
	for (let s = 0; s < sections.length; s += 1) {
		const from = sections[s]!.start;
		const to = s + 1 < sections.length ? sections[s + 1]!.start : lines.length;
		pushBody(lines.slice(from, to).join("\n"), from + 1, to);
	}
	return chunks;
}

/** Dispatches to docs chunking for markdown, code chunking otherwise. */
function chunkFile(relPath: string, text: string): CodeChunk[] {
	return kindOf(relPath) === "code" ? chunkCodeFile(relPath, text) : chunkDocsFile(relPath, text);
}

export interface WalkedFile {
	/** Repo-relative posix path. */
	path: string;
	/** Raw bytes length (used for budget accounting). */
	bytes: number;
}

/**
 * Deterministically walks `root`, applying the exclusion set: `node_modules`,
 * `.git`, the root-level `kb/` vendored tree, lockfiles, binary extensions, and files
 * over `maxFileBytes`. Returns repo-relative posix paths in DFS order
 * (segment-wise sorted per directory, as the sorted-entries walk emits them)
 * with per-file byte sizes. Docs trees (including `.ultrathink/kb` markdown) are
 * descended into: they are chunk sources, not exclusions.
 */
/**
 * Resolves `relPath` under `root` and returns its real path only when every
 * symlink component (file or parent directory) stays inside `root`; otherwise
 * null. Callers must read through this instead of joining paths directly, so a
 * committed symlink cannot leak out-of-tree host file content into the index.
 */
/** True when `target` is `rootReal` itself or under it; `relative()` keeps root `/` contained (no `//` prefix trap) and both paths are realpaths, so case differences cannot smuggle an escape. */
export function isContainedPath(rootReal: string, target: string): boolean {
	const rel = relative(rootReal, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Single canonical segment split: POSIX `/` only (backslash is a filename char); Windows both separators. */
function repoRelSegs(relPath: string): string[] {
	return relPath.split(sep === "/" ? "/" : /[\\/]/);
}

/** Raw (un-normalized) join preserving `..` segments, so the OS resolves `..` through any preceding symlink (matching HEAD-pin resolution); `path.join` would collapse them lexically first. */
function rawRepoJoin(rootReal: string, segs: string[]): string {
	return segs.length > 0 ? `${rootReal}${sep}${segs.join(sep)}` : rootReal;
}

/**
 * realpathSync that tolerates POSIX filenames containing backslashes.
 * Bun's realpathSync misparses `\x`-style escape sequences inside path
 * components and spuriously throws ENOENT for files that exist (node's
 * does not), which would wedge containment resolution for legitimately
 * named repo files (F-19: a tracked `src/with\back.ts` must stay
 * walkable/readable by the full builder). It also collapses `..` lexically
 * before expanding symlinks, so `missing/../real.ts` resolves although the
 * kernel answers ENOENT, and `linkdir/../file` lands beside the link instead
 * of beside its target. On Windows (backslash is the separator) and for POSIX
 * paths with neither a backslash nor a `..` component this is exactly
 * realpathSync; otherwise it resolves component-by-component with
 * lstat/readlink under POSIX realpath semantics: symlinks expand in
 * place, `..` applies to the resolved physical prefix, and a cycle
 * fails closed with ELOOP after 40 expansions, like the kernel.
 */
export function repoRealpathSync(path: string): string {
	if (sep !== "/" || !(path.includes("\\") || path.split("/").includes("..")))
		return realpathSync(path);
	// F-28: never resolve() a relative path: it lexically collapses
	// `.`/`..` before symlink expansion, so `linkdir/../file` pops the
	// link name instead of the target's parent. Prefix cwd raw and let
	// the component loop below apply `..` to the physical prefix.
	const abs = path.startsWith("/") ? path : `${process.cwd()}${sep}${path}`;
	const stack = abs.split("/");
	const resolved: string[] = [];
	let expansions = 0;
	while (stack.length > 0) {
		const seg = stack.shift() as string;
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			const parent = `/${resolved.join("/")}`;
			if (!lstatSync(parent).isDirectory()) {
				const err = new Error(`ENOTDIR: not a directory, realpath '${path}'`);
				(err as Error & { code?: string }).code = "ENOTDIR";
				throw err;
			}
			resolved.pop();
			continue;
		}
		const cand = `/${[...resolved, seg].join("/")}`;
		if (!lstatSync(cand).isSymbolicLink()) {
			resolved.push(seg);
			continue;
		}
		expansions += 1;
		if (expansions > 40) {
			const err = new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`);
			(err as Error & { code?: string }).code = "ELOOP";
			throw err;
		}
		const link = readlinkSync(cand);
		if (link.startsWith("/")) {
			resolved.length = 0;
			stack.unshift(...link.split("/"));
		} else {
			// Relative targets resolve against the physical parent (`resolved`),
			// which stays in place: do not re-push/re-walk it, or every nested
			// expansion would recount prefix symlinks against the ELOOP cap.
			stack.unshift(...link.split("/"));
		}
	}
	return resolved.length > 0 ? `/${resolved.join("/")}` : "/";
}

function containedRepoPathFromReal(rootReal: string, relPath: string): string | null {
	// F-16: judge each `..` against the PHYSICAL prefix, not the lexical
	// depth: an in-tree symlink to a deep directory makes
	// `aliasdir/../../file` stay inside the root even though the lexical
	// depth underflows, and repoRealpathSync applies `..` to the physical
	// prefix. A `..` whose physical prefix is the root itself escapes
	// (or, at root `/`, would clamp back inside), so reject exactly then.
	const prefixSegs: string[] = [];
	for (const seg of repoRelSegs(relPath)) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			let prefixReal: string;
			try {
				prefixReal = repoRealpathSync(rawRepoJoin(rootReal, prefixSegs));
			} catch {
				return null;
			}
			if (prefixReal === rootReal || !isContainedPath(rootReal, prefixReal)) return null;
		}
		prefixSegs.push(seg);
	}
	try {
		const target = repoRealpathSync(rawRepoJoin(rootReal, repoRelSegs(relPath)));
		return isContainedPath(rootReal, target) ? target : null;
	} catch {
		return null;
	}
}

/** Whether the entry at `relPath` still exists by lstat (no following the final component); "missing" only when genuinely absent. F-18: a dangling or out-of-tree symlink swapped in after the walk lstats fine, so it is "present" (refuse) rather than "missing" (skip), even though realpath/containment yields no target for it. */
function containedEntryState(root: string, relPath: string): "missing" | "present" {
	let rootReal: string;
	try {
		rootReal = repoRealpathSync(resolve(root));
	} catch {
		return "missing";
	}
	try {
		// lstat does not follow the final component: a dangling/out-of-tree
		// symlink still counts as present here.
		lstatSync(rawRepoJoin(rootReal, repoRelSegs(relPath)));
		return "present";
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") return "present";
	}
	// ENOENT/ENOTDIR: genuinely deleted unless an ancestor component was
	// swapped for a dangling or out-of-tree symlink after the walk.
	let cur = rootReal;
	for (const seg of repoRelSegs(relPath)) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			// F-18: `..` applies to the PHYSICAL prefix (resolve symlinks in
			// `cur` first), matching repoRealpathSync/containedRepoPathFromReal;
			// join(cur, "..") would collapse lexically and lstat the wrong dir
			// when the preceding component is a symlink.
			let phys: string;
			try {
				phys = repoRealpathSync(cur);
			} catch {
				return "present";
			}
			cur = dirname(phys);
			if (!isContainedPath(rootReal, cur)) return "present";
			continue;
		}
		cur = join(cur, seg);
		let st: Stats;
		try {
			st = lstatSync(cur);
		} catch {
			return "missing";
		}
		if (st.isSymbolicLink()) {
			try {
				if (!isContainedPath(rootReal, repoRealpathSync(cur))) return "present";
			} catch {
				return "present";
			}
		}
	}
	return "missing";
}

/** Size of a contained regular file, or null when out-of-tree/unreadable/not a file. Never stats through an unchecked join. */
export function statContainedRepoFileSize(root: string, relPath: string): number | null {
	let fd: number | undefined;
	try {
		const rootReal = repoRealpathSync(resolve(root));
		const target = containedRepoPathFromReal(rootReal, relPath);
		if (target === null) return null;
		const validated = statSync(target);
		if (!validated.isFile()) return null;
		// F-21: bind the size to the opened fd, not a bare statSync(target):
		// a symlink component swapped after validation must not point the
		// stat out-of-tree. fstat the fd and re-bind it by dev/ino to the
		// re-resolved contained target (mirroring readContainedRepoFile).
		fd = openSync(
			target,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		const opened = fstatSync(fd);
		if (!opened.isFile()) return null;
		// F-16: do not reject solely because the inode changed between the
		// pre-open stat and open (a same-tree replacement in that window):
		// the post-open re-resolution below binds the fd to the currently
		// contained target by dev/ino, so a readable contained file is
		// sized from the opened fd instead of being silently skipped.
		const again = repoRealpathSync(target);
		if (!isContainedPath(rootReal, again)) return null;
		const reopened = statSync(again);
		if (reopened.dev !== opened.dev || reopened.ino !== opened.ino) return null;
		return opened.size;
	} catch {
		return null;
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

/**
 * Reads `relPath` under `root` without a check-then-read TOCTOU window: the
 * validated real target is opened with O_NOFOLLOW, the opened fd's dev/ino is
 * revalidated against the (re-resolved) contained target after open, and the
 * bytes are read from that fd. A symlink swapped in at any component between
 * validation and read either fails the open (final component) or fails the
 * post-open dev/ino/containment revalidation. Null when not contained/readable,
 * and null when O_NOFOLLOW is unavailable unless the caller explicitly opts
 * into `allowNoFollowFallback`: then the validated real target is opened
 * without O_NOFOLLOW and the fd is still bound to it by the pre-open validated
 * fstat compared against the opened fstat, the post-open realpath containment
 * re-check, the dev/ino re-stat of that re-resolved path, and the
 * /proc/self/fd binding where available. Strict callers (no fallback opt-in)
 * fail closed on O_NOFOLLOW-less platforms.
 */
export function readContainedRepoFile(
	root: string,
	relPath: string,
	maxBytes: number = DEFAULT_BUDGETS.maxFileBytes,
	opts?: { allowNoFollowFallback?: boolean },
): string | null {
	let fd: number | undefined;
	try {
		const nofollow = constants.O_NOFOLLOW;
		// F-16: fail closed when O_NOFOLLOW is unavailable unless the caller
		// explicitly opted into allowNoFollowFallback (pinned callers then
		// hash-pin the bytes against HEAD). In fallback mode the open below
		// uses (nofollow ?? 0) on the validated real target, and the
		// pre-open/post-open dev/ino + containment checks still bind the fd.
		if (nofollow === undefined && opts?.allowNoFollowFallback !== true) return null;
		const rootReal = repoRealpathSync(resolve(root));
		const target = containedRepoPathFromReal(rootReal, relPath);
		if (target === null) return null;
		// F-18: re-reject walk exclusions on both the requested path and the
		// canonical target, so direct/non-walked callers (e.g. generation
		// apply via indexOneFile) cannot index excluded files. Mirrors
		// walkRepoSource: excluded dir segments (all but the file name),
		// root kb/ tree (len > 1 only), lockfiles, binary extensions.
		const isExcludedPath = (segs: string[]): boolean => {
			// F-29: mirror isWalkIndexablePath's C0/LF/CR rejection (TAB allowed).
			if (segs.some((s) => /[\x00-\x08\x0a-\x1f\x7f]/.test(s))) return true;
			if (segs.length === 0 || segs.some((s) => s === "" || s === "." || s === "..")) return true;
			if (segs.slice(0, -1).some((s) => EXCLUDED_DIRS.has(s))) return true;
			if (segs[0] === "kb" && segs.length > 1) return true;
			const base = segs[segs.length - 1] as string;
			if (LOCKFILES.has(base)) return true;
			const dot = base.lastIndexOf(".");
			return dot >= 0 && BINARY_EXTS.has(base.slice(dot).toLowerCase());
		};
		const canonicalSegs = relative(rootReal, target)
			.split(sep)
			.filter((s) => s !== "");
		// Judge exclusions on BOTH paths: the requested path (as asked, so a
		// symlink named e.g. `src/package-lock.json`/`src/foo.png` or under
		// `kb/`/`node_modules/`/`.git/` pointing at an ordinary in-tree text
		// file is rejected by its link name) and the canonical target (so an
		// innocuous-looking alias into an excluded tree is also rejected).
		// `..` segments stay in the requested segs, so `src/../kb/...` has a
		// non-final `kb` segment and fails closed; underflow is already
		// rejected by containedRepoPathFromReal.
		// F-22: do not filter empty/dot segments: isWalkIndexablePath rejects them, so the contained reader must agree on canonicalisation.
		const requestedSegs = repoRelSegs(relPath);
		// F-28: '.'/'..' in the requested path are already judged physically by
		// containedRepoPathFromReal above (e.g. aliasdir/../../file staying
		// in-tree through a deep symlink target), so they must not reject here;
		// exclusion checks run on the remaining requested segments (empty
		// segments still reject) and on the canonical target.
		const requestedCheckSegs = requestedSegs.filter((s) => s !== "." && s !== "..");
		if (isExcludedPath(requestedCheckSegs) || isExcludedPath(canonicalSegs)) return null;
		// Capture the validated target's identity before open: an intermediate
		// component swapped between validation and open yields a different
		// inode, which the fstat comparison below rejects (both post-open
		// path checks alone would see the swapped file consistently).
		const validated = statSync(target);
		if (!validated.isFile()) return null;
		if (validated.size > maxBytes) return null;
		// F-16: in nofollow-fallback mode open the walked path, not the
		// validated real target, so the fd is bound to the walked path the
		// caller asked for; post-open dev/ino + containment re-checks below
		// (on both the target and the walked path) reject a component swapped
		// between validation and open. O_NOFOLLOW mode keeps opening the
		// resolved target, whose final component cannot be a symlink.
		const walkedPath = rawRepoJoin(rootReal, repoRelSegs(relPath));
		// F-20: always open the validated real target, never the lexical
		// walked path, so a swapped intermediate component cannot redirect
		// the open to a same-inode hardlink under another name.
		const openPath = target;
		// O_NONBLOCK: a FIFO/device swapped in after validation must fail the
		// fstat isFile check below instead of blocking the open indefinitely.
		fd = openSync(openPath, constants.O_RDONLY | (nofollow ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = fstatSync(fd);
		if (!opened.isFile()) return null;
		if (opened.size > maxBytes) return null;
		// F-16: a same-tree replacement between the pre-open stat and open
		// changes the inode; do not reject on that alone. The fd is bound
		// below by post-open containment + dev/ino against both the
		// re-resolved target and the walked path (and /proc where present),
		// and pinned callers hash-pin the bytes, so reading the opened fd
		// is safe where a bare stat-then-read would not be.
		const again = repoRealpathSync(target);
		if (!isContainedPath(rootReal, again)) return null;
		// F-18 r2: always resolve the walked path (not only in nofollow
		// fallback) so the walkedReal==again binding below guards every
		// platform, including /proc-less macOS/Windows where no fd-path
		// binding exists and case-fold equality was previously fallback-only.
		const walkedReal = repoRealpathSync(walkedPath);
		if (!isContainedPath(rootReal, walkedReal)) return null;
		{
			const walkedStat = statSync(walkedReal);
			if (walkedStat.dev !== opened.dev || walkedStat.ino !== opened.ino) return null;
		}
		// Re-bind the opened fd to the path resolved after open by dev/ino
		// alone: a strict string compare spuriously rejects case variants
		// on case-insensitive filesystems (macOS APFS, Windows) where the
		// same inode realpaths with different component casing.
		const reopenedPath = statSync(again);
		if (reopenedPath.dev !== opened.dev || reopenedPath.ino !== opened.ino) return null;
		// F-16: re-check exclusions on the post-open resolved paths, not only
		// pre-open canonical/requested segs: a mid-open swap of an intermediate
		// component to an excluded dir (kb/, node_modules, .git) or a walked
		// alias into one must fail closed even when the inode matches.
		for (const p of [again, ...(walkedReal !== undefined ? [walkedReal] : [])]) {
			const segs = relative(rootReal, p)
				.split(sep)
				.filter((s) => s !== "");
			if (isExcludedPath(segs)) return null;
		}
		// F-16: bind the opened fd itself (not only the path string) to the
		// contained tree where the platform exposes it (/proc/self/fd on
		// Linux): an intermediate component swapped between validation and
		// read so the path now resolves outside the root - even to a
		// hardlink sharing the validated inode - is rejected here, rather
		// than trusting dev/ino against the (possibly swapped) path alone.
		const procPresent = existsSync("/proc/self/fd");
		// F-16: without /proc fd-binding (Windows fallback mode), a swapped
		// intermediate component resolving to a hardlink under a different
		// in-root path shares the validated inode, so dev/ino alone would
		// accept it. Require the walked path's canonical resolution to be
		// the validated target (case-folded equality only, for
		// case-insensitive filesystems) before trusting the fd.
		// F-20: no string/case-fold equality between walked and target spellings (JS toLowerCase is not the FS fold for locale-sensitive names); dev/ino binding above/below is authoritative.
		// F-16: where /proc/self/fd is absent (e.g. Windows, which also
		// lacks O_NOFOLLOW) there is no fd-path binding to run; fall back to
		// the dev/ino + containment revalidation above so allowNoFollowFallback
		// builds can still read contained files there.
		if (procPresent)
			try {
				const fdPath = readlinkSync(`/proc/self/fd/${fd}`);
				const deletedSuffix = " (deleted)";
				// F-18: " (deleted)" is also a legitimate name ending, in the
				// basename or in any subdirectory component, so the suffix
				// alone proves neither unlinking nor the on-disk spelling.
				// Try every plausible spelling - the exact fd path, the path
				// with one trailing marker stripped (kernel deleted-file
				// marker), each single component stripped of a trailing
				// marker (kernel may mark a deleted component mid-path), and
				// all components stripped - and accept only a spelling that
				// is contained AND stats to the opened inode. Checking the
				// literal path as a candidate (instead of requiring the
				// stripped path to be contained first) keeps valid files
				// under/ending in a legitimate " (deleted)" component
				// readable, while a truly unlinked fd matches no spelling
				// and fails closed. Strip only one marker per component so
				// legitimate suffixes in other components are preserved.
				// F-16: the kernel may mark a deleted component mid-path
				// (e.g. `<root>/dir (deleted)/file`) as well as trailing the
				// whole path, so candidates include stripping the marker from
				// any subset of components (one marker per component), not
				// only the trailing-marker spelling. Every candidate below
				// must still stat to the opened inode, realpath-contained
				// and non-excluded, so a stripped spelling through a symlink
				// to the same inode outside the root cannot bind the fd.
				// F-18 r2: bind to BOTH the re-resolved target and the walked
				// path spellings, exactly (no case-fold matching below).
				const acceptable = new Set<string>([again, walkedReal]);
				// Exact spelling only: JS toLowerCase is not the filesystem
				// fold, and on case-sensitive filesystems a case-variant
				// sibling is a distinct path, so fold-matching here would
				// bind the fd to a swapped case-variant hardlink on dev/ino
				// alone, defeating the name-binding guard.
				const candidates = new Set<string>([fdPath]);
				{
					const fdSegs = fdPath.split(sep);
					const markedIdx: number[] = [];
					fdSegs.forEach((seg, i) => {
						if (seg.endsWith(deletedSuffix)) markedIdx.push(i);
					});
					const addStripped = (strip: ReadonlySet<number>): void => {
						candidates.add(
							fdSegs
								.map((seg, i) => (strip.has(i) ? seg.slice(0, -deletedSuffix.length) : seg))
								.join(sep),
						);
					};
					if (markedIdx.length > 0 && markedIdx.length <= 8) {
						for (let mask = 1; mask < 1 << markedIdx.length; mask += 1) {
							const strip = new Set<number>();
							markedIdx.forEach((idx, bit) => {
								if ((mask & (1 << bit)) !== 0) strip.add(idx);
							});
							addStripped(strip);
						}
					} else if (markedIdx.length > 8) {
						for (const idx of markedIdx) addStripped(new Set([idx]));
						addStripped(new Set(markedIdx));
					}
					// F-29: targeted binding for any marked count: an acceptable
					// spelling matches the fd path iff every segment is equal
					// or the fd segment adds one " (deleted)" marker. This
					// covers still-linked paths with >8 legitimate markers and
					// multi-component strips the subset enumeration above misses,
					// without enumerating 2^n subsets. The loop below still
					// requires containment, exclusion pass, and inode match.
					for (const acc of acceptable) {
						const accSegs = acc.split(sep);
						if (accSegs.length !== fdSegs.length) continue;
						if (accSegs.every((seg, i) => fdSegs[i] === seg || fdSegs[i] === seg + deletedSuffix))
							candidates.add(acc);
					}
				}
				let bound = false;
				for (const cand of candidates) {
					// F-17: bind only to the validated target (`again`) or the
					// walked path (`walkedReal`), or a stripped ' (deleted)'
					// variant of the fd spelling that lands exactly on one of
					// them (candidates above). Any other contained spelling
					// statting to the same inode (case/alias variant, or a
					// hard link under another name reached via a swapped
					// intermediate component) does NOT bind the fd: the
					// pre-open exclusion/canonical checks ran on the
					// validated/walked spellings only.
					if (cand === "" || !acceptable.has(cand)) {
						continue;
					}
					try {
						const linked = statSync(cand);
						if (linked.dev === opened.dev && linked.ino === opened.ino) {
							const candReal = repoRealpathSync(cand);
							if (!isContainedPath(rootReal, candReal) && !acceptable.has(candReal)) {
								continue;
							}
							const candSegs = relative(rootReal, candReal)
								.split(sep)
								.filter((s) => s !== "");
							if (isExcludedPath(candSegs)) {
								continue;
							}
							bound = true;
							break;
						}
					} catch {
						// Try the next spelling.
					}
				}
				// Where /proc/self/fd is present the fd MUST bind to a candidate
				// spelling: in fallback mode too, proceeding unbound would trust
				// dev/ino against the (possibly swapped) path alone, weakening
				// the fd-binding guarantee exactly for allowNoFollowFallback
				// callers. An unbindable spelling (readlink failure, a
				// " (deleted)" marker on a non-final component the candidate set
				// deliberately does not strip, ...) therefore fails closed.
				// F-18 r2: no dead rejected-flag; an unbound fd fails closed.
				if (!bound) return null;
			} catch {
				// /proc is present but the fd could not be bound to a contained
				// path (readlink/stat failure): fail closed in every mode. The
				// dev/ino checks above compare against the (possibly swapped)
				// path, so swallowing this error would accept a read whose fd
				// was never proven to belong to the contained tree.
				return null;
			}
		// F-18: exclusions were re-rejected above (requested + canonical
		// paths) before open, so no excluded/kb/lockfile/binary content
		// reaches here for any caller, walked or direct.
		const chunks: Buffer[] = [];
		const buf = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			let n: number;
			try {
				n = readSync(fd, buf, 0, buf.length, null);
			} catch (error) {
				const code = (error as { code?: string })?.code;
				if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
				throw error;
			}
			if (n < 0) return null;
			if (n === 0) break;
			total += n;
			if (total > maxBytes) return null;
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		// F-23: EOF after truncation (or extra bytes from growth) is not a
		// complete read: total must equal the opened fd's fstat size, else
		// callers would hash/index a torn prefix as the file's content.
		if (total !== opened.size) return null;
		// F-28: a same-size in-place rewrite during the read passes size/dev/ino. Re-read the fd at explicit offsets and require identical bytes, and require fd mtime/ctime unchanged, so a torn/swapped snapshot is rejected instead of trusted.
		{
			const firstHash = createHash("sha256");
			for (const c of chunks) firstHash.update(c);
			const verifyHash = createHash("sha256");
			let verified = 0;
			for (;;) {
				const vn = readSync(fd, buf, 0, buf.length, verified);
				if (vn < 0) return null;
				if (vn === 0) break;
				verified += vn;
				if (verified > maxBytes) return null;
				verifyHash.update(buf.subarray(0, vn));
			}
			if (verified !== total || verifyHash.digest("hex") !== firstHash.digest("hex")) return null;
			const afterRead = fstatSync(fd);
			if (
				afterRead.size !== opened.size ||
				afterRead.mtimeMs !== opened.mtimeMs ||
				afterRead.ctimeMs !== opened.ctimeMs
			)
				return null;
		}
		const text = Buffer.concat(chunks).toString("utf8");
		// F-18 r2: post-read revalidation (the /proc-less TOCTOU guard):
		// bytes came from the fd, but re-resolve target+walked paths now and
		// require containment, exact walked==target name binding, exclusion
		// pass, and dev/ino == opened fd; a component swapped during the
		// read (or to a same-inode hardlink under another name) fails closed
		// here instead of trusting pre-open checks alone.
		try {
			const finalAgain = repoRealpathSync(target);
			const finalWalked = repoRealpathSync(walkedPath);
			if (!isContainedPath(rootReal, finalAgain) || !isContainedPath(rootReal, finalWalked))
				return null;
			// F-16: name binding, not dev/ino alone: a same-inode hardlink
			// swapped in under finalWalked/finalAgain during the read passes
			// the dev/ino checks below, so also require the post-read names
			// to be the pre-read names. Exact spelling only: JS toLowerCase
			// is not the filesystem fold, and on case-sensitive filesystems
			// a case-variant sibling is a distinct path, so fold-equality
			// would let a case-variant hardlink swap pass on dev/ino alone.
			if (finalAgain !== again) return null;
			if (finalWalked !== walkedReal) return null;
			// F-20: dev/ino equality below binds finalWalked/finalAgain; no case-fold string equality (locale-sensitive folds differ).
			for (const p of [finalAgain, finalWalked]) {
				const st = statSync(p);
				if (st.dev !== opened.dev || st.ino !== opened.ino) return null;
				// F-23: a size change during/after the read (truncate/grow on
				// the same inode) means the bytes are not a stable snapshot.
				if (st.size !== total) return null;
				const segs = relative(rootReal, p)
					.split(sep)
					.filter((s) => s !== "");
				if (isExcludedPath(segs)) return null;
			}
		} catch {
			return null;
		}
		return text;
	} catch {
		return null;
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

export function walkRepoSource(
	root: string,
	maxFileBytes = DEFAULT_BUDGETS.maxFileBytes,
): WalkedFile[] {
	const abs = resolve(root);
	let rootReal = abs;
	try {
		rootReal = repoRealpathSync(abs);
	} catch {
		// Unreadable root: visit() below fails on readdir as before.
	}
	// Each distinct logical path is walked in its own right (canonical dir
	// and every symlink alias to it), so files are reported under every
	// per-link logical path; only an ancestor-cycle (same real dir already
	// on the current logical chain) is suppressed.
	const out: WalkedFile[] = [];
	const visitedDirs = new Set<string>();
	const visit = (
		dir: string,
		logicalRel: string[] = [],
		isRoot = false,
		ancestors: readonly string[] = [],
	): void => {
		let realDir = dir;
		let realpathFailed = false;
		try {
			realDir = repoRealpathSync(dir);
		} catch (error) {
			if (isRoot) throw error;
			// F-30: fall back to logical paths (as per-entry failures do) instead
			// of dropping the subtree: the canonical dir may be walkable directly.
			realpathFailed = true;
		}
		// F-19: never report canonical segments for a dir that resolved
		// outside the root (relative() would yield leading `..` segments).
		if (!realpathFailed && !isContainedPath(rootReal, realDir)) return;
		const realRelSegs = realpathFailed
			? [...logicalRel]
			: relative(rootReal, realDir)
					.split(sep)
					.filter((s) => s !== "");
		const isExactCanonical =
			isRoot ||
			(logicalRel.length === realRelSegs.length &&
				logicalRel.every((seg, i) => seg === realRelSegs[i]));
		void isExactCanonical;
		// Key by dev+ino, not realpath string: case-insensitive filesystems
		// (APFS) can realpath the same inode with different casing, missing
		// the map and double-walking/deduping by case-variant strings.
		// F-30: in fallback mode key by the logical dir only, so the canonical
		// visit (under its dev:ino key) is not suppressed by this alias walk.
		let dirKey = realpathFailed ? `fallback:${dir}` : realDir;
		if (!realpathFailed)
			try {
				const st = statSync(realDir);
				dirKey = st.ino !== 0 ? `${st.dev}:${st.ino}` : realDir;
			} catch {
				// Fall back to the path string.
			}
		// Suppress a cycle back to an ancestor real dir, and any re-walk of
		// a real dir already visited under another logical alias: entries
		// are reported under canonical paths, so re-walking only duplicates
		// work (nested aliases would multiply visits combinatorially).
		if (ancestors.includes(dirKey)) return;
		if (visitedDirs.has(dirKey)) return;
		// A root `kb` alias visit suppresses every file via the logical kb
		// guard below, so it must not mark the canonical target visited:
		// the later canonical visit is the only one that can report it.
		if (!(logicalRel[0] === "kb" && logicalRel.length > 0)) visitedDirs.add(dirKey);
		const childAncestors = [...ancestors, dirKey];
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if (realpathFailed) return;
			throw error;
		}
		entries = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			// F-32: mirror isWalkIndexablePath: C0/LF/CR-bearing names are not indexed by the full builder.
			if (/[\x00-\x08\x0a-\x1f\x7f]/.test(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				// In-tree symlinks keep their pre-existing behaviour (indexed
				// under the link path, read through the contained reader);
				// out-of-tree targets are skipped so no host content leaks.
				let targetReal: string;
				try {
					targetReal = repoRealpathSync(full);
				} catch {
					continue;
				}
				if (!isContainedPath(rootReal, targetReal)) continue;
				// F-17: also check the link's own canonical path (real parent
				// dir + link name), not only its destination: a symlink file
				// inside kb/ reached via a symlink to kb/ itself must be
				// excluded exactly as kb/ regular files are, even when its
				// destination is an ordinary in-tree file.
				const ownRel = [...realRelSegs, entry.name];
				if (ownRel[0] === "kb" && ownRel.length > 1) continue;
				const logicalOwnRel = [...logicalRel, entry.name];
				if (logicalOwnRel[0] === "kb" && logicalOwnRel.length > 1) continue;
				let st: Stats;
				try {
					st = statSync(full);
				} catch {
					continue;
				}
				// Exclusions follow the resolved target, not the link name: a
				// link to node_modules/.git or the root kb/ tree is excluded
				// exactly as walking that target directly would be.
				const targetRel = relative(rootReal, targetReal).split(sep);
				// F-3: a regular file whose own name equals an excluded dir
				// name (e.g. a file literally named `node_modules`) is not
				// excluded; only directory segments are.
				const targetExcluded = (st.isDirectory() ? targetRel : targetRel.slice(0, -1)).some(
					(segment) => EXCLUDED_DIRS.has(segment),
				);
				if (st.isDirectory()) {
					if (targetExcluded) continue;
					if (targetRel[0] === "kb" && targetRel.length > 1) continue;
					visit(full, [...logicalRel, entry.name], false, childAncestors);
				} else if (st.isFile()) {
					if (targetExcluded) continue;
					// F-17: mirror the regular-file guard - a symlink to the
					// regular file literally named `kb` is indexed exactly
					// as the direct file is; only the root kb/ tree (len > 1)
					// is excluded.
					if (targetRel[0] === "kb" && targetRel.length > 1) continue;
					const targetName = basename(targetReal);
					if (LOCKFILES.has(targetName)) continue;
					const dot = targetName.lastIndexOf(".");
					if (dot >= 0 && BINARY_EXTS.has(targetName.slice(dot).toLowerCase())) continue;
					// Exclusions follow the link name too: package-lock.json/
					// foo.png symlinks to a text file are never indexed.
					if (LOCKFILES.has(entry.name)) continue;
					const linkDot = entry.name.lastIndexOf(".");
					if (linkDot >= 0 && BINARY_EXTS.has(entry.name.slice(linkDot).toLowerCase())) continue;
					if (st.size > maxFileBytes) continue;
					// F-19: always report the canonical link path (real
					// parent dir segments + link name), never the logical
					// (possibly alias-prefixed, or case-fold-equal) path:
					// pinned HEAD-path filtering and dedup must see the
					// canonical git path regardless of visit order, so an
					// alias-first push and the canonical re-walk collapse
					// to one dedup key. `realRelSegs` comes from
					// relative(rootReal, realDir) for a contained dir, so
					// it cannot climb out of the tree here.
					// Report the canonical (real parent dir + link name) path,
					// exactly as regular files under the same directory: a
					// symlink reached via a dir alias must collapse to the
					// canonical path, not also appear under the alias.
					const linkRel = ownRel;
					out.push({ path: linkRel.join("/"), bytes: st.size });
				}
				continue;
			}
			// Per-entry target exclusions during recursion: when `dir` was
			// reached through an in-tree symlink, entry names alone do not
			// reveal an excluded segment in the resolved target path.
			let entryTargetRel: string[];
			try {
				const entryReal = repoRealpathSync(full);
				if (!isContainedPath(rootReal, entryReal)) continue;
				entryTargetRel = relative(rootReal, entryReal).split(sep);
				// F-3: only directory segments exclude; a regular file
				// named like an excluded dir is indexed.
				const excludedSegs = entry.isDirectory() ? entryTargetRel : entryTargetRel.slice(0, -1);
				if (excludedSegs.some((segment) => EXCLUDED_DIRS.has(segment))) continue;
				// F-18: only the root kb/ tree is excluded; a regular file
				// literally named kb (single segment) is indexed, as a
				// symlink file named kb already was.
				if (entryTargetRel[0] === "kb" && entryTargetRel.length > 1) continue;
			} catch {
				// Fail closed under an alias dir: without the canonical
				// target the exclusion checks cannot run there. Under the
				// canonical dir itself entry-name checks are exact, so a
				// transient realpath failure (e.g. deleted mid-walk) falls
				// back to the logical rel path instead of dropping files.
				// F-17: the parent dir's real segments are already known, so
				// a transient realpath failure under an alias dir falls back
				// to realRelSegs+name (exact for a non-symlink entry) instead
				// of silently dropping the entry.
				entryTargetRel = [...realRelSegs, entry.name];
				const fallbackExcludedSegs = entry.isDirectory()
					? entryTargetRel
					: entryTargetRel.slice(0, -1);
				if (fallbackExcludedSegs.some((segment) => EXCLUDED_DIRS.has(segment))) continue;
				if (entryTargetRel[0] === "kb" && entryTargetRel.length > 1) continue;
			}
			// F-18: exclude by walked logical path as well as resolved
			// target, mirroring the symlink-file ownRel guard: a regular
			// file under a kb/ alias whose real target is outside kb/ must
			// not leak in under its canonical outside path via the alias.
			const logicalOwn = [...logicalRel, entry.name];
			if (logicalOwn[0] === "kb" && logicalOwn.length > 1) continue;
			if (entry.isDirectory()) {
				if (EXCLUDED_DIRS.has(entry.name)) continue;
				// Root-only `kb/` vendored-tree exclusion: nested `kb` dirs (e.g.
				// `.ultrathink/kb`) hold wiki-mirror markdown the index consumes.
				if (entry.name === "kb" && dir === abs) continue;
				visit(full, [...logicalRel, entry.name], false, childAncestors);
			} else if (entry.isFile()) {
				if (LOCKFILES.has(entry.name)) continue;
				const dot = entry.name.lastIndexOf(".");
				if (dot >= 0 && BINARY_EXTS.has(entry.name.slice(dot).toLowerCase())) continue;
				// Report the canonical (realpath) path: a directory reached via
				// an in-tree symlink alias must index under the canonical git
				// path, not the alias, regardless of sort order / visited set.
				// F-17: under a canonical dir report real parent segments +
				// the on-disk entry name, not realpath's final-component
				// casing, so the path matches the git (pinned) spelling.
				const rel = [...realRelSegs, entry.name].join("/");
				let bytes: number;
				try {
					bytes = statSync(full).size;
				} catch {
					continue;
				}
				if (bytes > maxFileBytes) continue;
				out.push({ path: rel, bytes });
			}
		}
	};
	visit(abs, [], true);
	// F-18: explicit last-wins dedup (the canonical re-walk after an
	// alias-first visit pushes its entries last, so they win); when a
	// duplicate disagrees on bytes, refresh from a contained stat of the
	// canonical path instead of keeping potentially stale alias bytes.
	const byPath = new Map<string, WalkedFile>();
	for (const f of out) {
		const prev = byPath.get(f.path);
		if (prev !== undefined && prev.bytes !== f.bytes) {
			const fresh = statContainedRepoFileSize(rootReal, f.path);
			// Refresh from the canonical path when provable; on a transient
			// stat failure (or an oversize fresh size) keep the canonical
			// walk entry instead of dropping a legitimate file outright.
			if (fresh !== null && fresh <= maxFileBytes)
				byPath.set(f.path, { path: f.path, bytes: fresh });
			else byPath.set(f.path, f);
		} else byPath.set(f.path, f);
	}
	// F-29: a dir first reached via an alias is never re-walked canonically, so alias-time sizes can be stale. Refresh every deduped size from the canonical contained path (dropping files now oversize) before reporting.
	// F-30: a null contained stat (swapped to FIFO/device, unreadable, or replaced out-of-tree after the alias walk) must drop the entry instead of keeping its stale walked size.
	for (const p of [...byPath.keys()]) {
		const fresh = statContainedRepoFileSize(rootReal, p);
		if (fresh === null) {
			byPath.delete(p);
			continue;
		}
		if (fresh > maxFileBytes) byPath.delete(p);
		else byPath.set(p, { path: p, bytes: fresh });
	}
	const deduped = [...byPath.values()];
	// F-16: preserve the walk's DFS order (sorted entries per directory),
	// not a plain lexicographic sort of the full path: `a/b.ts` precedes
	// `a.ts` in DFS (entry `a` sorts before `a.ts` and is descended into
	// first), whereas lexicographic order puts `a.ts` first ('.' < '/').
	// Segment-wise comparison reproduces DFS order for canonical paths
	// regardless of alias-first visits.
	deduped.sort((a, b) => {
		const as = a.path.split("/");
		const bs = b.path.split("/");
		for (let i = 0; i < Math.min(as.length, bs.length); i += 1) {
			const x = as[i] as string;
			const y = bs[i] as string;
			if (x !== y) return x < y ? -1 : 1;
		}
		return as.length - bs.length;
	});
	return deduped;
}

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS chunks (
	chunk_id TEXT PRIMARY KEY,
	path TEXT NOT NULL,
	span TEXT NOT NULL,
	kind TEXT NOT NULL,
	text TEXT NOT NULL,
	tokens INTEGER NOT NULL,
	embedding BLOB,
	model TEXT
);
CREATE TABLE IF NOT EXISTS lexical (
	chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id),
	terms TEXT NOT NULL,
	content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

/** Inserts one kb_files row per chunk-bearing path (hash "" unknown), reconciling chunk_count. */
function backfillKbFiles(db: Database): void {
	let headSha = "";
	try {
		const metaRow = db
			.query<{ value: string }, []>(
				"SELECT value FROM meta WHERE key IN ('buildSha', 'kb.head_sha') ORDER BY key DESC LIMIT 1",
			)
			.get();
		headSha = metaRow?.value ?? "";
	} catch {
		headSha = "";
	}
	const chunksExisted =
		db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'chunks'",
			)
			.get()?.n ?? 0;
	if (chunksExisted === 0) return;
	const insert = db.query(
		`INSERT INTO kb_files (path, content_hash, chunk_count, head_sha) VALUES (?, ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET chunk_count = excluded.chunk_count`,
	);
	for (const chunkRow of db
		.query<{ path: string; n: number }, []>("SELECT path, COUNT(*) AS n FROM chunks GROUP BY path")
		.all()) {
		insert.run(chunkRow.path, "", chunkRow.n, headSha);
	}
	db.exec(
		"DELETE FROM kb_files WHERE chunk_count > 0 AND NOT EXISTS (SELECT 1 FROM chunks WHERE chunks.path = kb_files.path)",
	);
}

/** Lowercased unique whitespace/punctuation tokens for the degraded lexical path. */
function lexicalTerms(text: string): string {
	const terms = new Set(
		text
			.toLowerCase()
			.split(/[^a-z0-9_]+/)
			.filter((term) => term.length > 1),
	);
	return [...terms].sort().join(" ");
}

interface QuickCheckRow {
	quick_check: string;
}

function quickCheck(db: Database): { ok: true } | { ok: false; detail: string } {
	try {
		const rows = db.query<QuickCheckRow, []>("PRAGMA quick_check(10)").all();
		if (rows.length === 1 && rows[0]?.quick_check === "ok") return { ok: true };
		const detail =
			rows.length === 0
				? "quick_check returned no rows"
				: rows.map((row) => String(row.quick_check)).join("; ");
		return { ok: false, detail: detail.length > 512 ? `${detail.slice(0, 511)}…` : detail };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.name : "unknown error" };
	}
}

/** Provenance stamp identifying this builder in generation manifests and `meta`. */
export const KB_BUILDER_VERSION = "kb-builder/2";

/** Current KB schema version, stored in `PRAGMA user_version`. */
const KB_SCHEMA_VERSION = 1;

const KB_FILES_DDL = `
CREATE TABLE IF NOT EXISTS kb_files (
	path TEXT PRIMARY KEY,
	content_hash TEXT NOT NULL,
	chunk_count INTEGER NOT NULL,
	head_sha TEXT NOT NULL
);
`;

/**
 * Additive, idempotent schema migration: brings `user_version` up to
 * `KB_SCHEMA_VERSION`, adding the per-file `kb_files` table. Existing tables
 * and rows are never touched; safe to run on every open.
 */
/**
 * Write-probe for read-only connections (F-16): writing the current
 * `user_version` back inside a savepoint that is then rolled back succeeds
 * only on a writable connection. A read-only open must never be mutated by
 * migration/repair, and must not throw for attempting it.
 */
function isDbWritable(db: Database, version: number): boolean {
	const v = Number.isSafeInteger(version) && version >= 0 ? version : 0;
	// F-19 r2: stepwise execs so RELEASE is attempted (in its own try) even
	// when ROLLBACK TO or the PRAGMA fails mid-probe; a failed multi-statement
	// exec previously stopped before RELEASE and could leak the savepoint
	// into the caller's transaction. Callers now probe lazily, only when a
	// write is actually needed, so healthy/read-intended opens never probe.
	let savepoint = false;
	try {
		db.exec("SAVEPOINT kb_write_probe");
		savepoint = true;
		db.exec(`PRAGMA user_version = ${v}`);
		db.exec("ROLLBACK TO kb_write_probe");
		db.exec("RELEASE kb_write_probe");
		savepoint = false;
		return true;
	} catch {
		if (savepoint) {
			try {
				db.exec("ROLLBACK TO kb_write_probe");
			} catch {
				// Best effort; RELEASE attempted separately below.
			}
			try {
				db.exec("RELEASE kb_write_probe");
			} catch {
				// No savepoint remained (failure before SAVEPOINT took effect).
			}
		}
		return false;
	}
}

export function migrateIndexDb(db: Database): void {
	const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
	const version = row?.user_version ?? 0;
	// F-16/F-19 r2: a read-only connection is migration-inert: no DDL, no
	// backfill, no version bump, and no throw. The write-probe is lazy now:
	// it runs only at the sites below that actually need to write, so a
	// healthy version>=1 open (the common/read-intended case) performs no
	// SAVEPOINT/PRAGMA write and creates no WAL sidecars from a probe.
	const kbFilesExisted =
		db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'kb_files'",
			)
			.get()?.n ?? 0;
	const chunksExisted =
		db
			.query<{ n: number }, []>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'chunks'",
			)
			.get()?.n ?? 0;
	if (version >= KB_SCHEMA_VERSION) {
		// Version stamp alone must not skip DDL: a DB stamped 1 without
		// kb_files (partial/manual/external bump) would otherwise throw
		// "no such table" forever. Backfill it exactly like the legacy
		// migration below, or the inventory stays empty while chunks exist.
		// Also repair a stamped DB whose kb_files exists but is truncated
		// or empty while chunks remain: backfill inserts the missing paths.
		// The probes run on every version>=1 open so a truncated inventory
		// never survives (F-20); the LIMIT 1 short-circuits keep the common
		// healthy case O(1).
		let needsBackfill = kbFilesExisted === 0;
		// NOT EXISTS (not NOT IN) is NULL-safe: a chunks.path NULL row
		// makes NOT IN evaluate to NULL for all rows and skips backfill.
		if (!needsBackfill && chunksExisted > 0) {
			const kbFilesEmpty =
				db.query<Record<string, never>, []>("SELECT 1 FROM kb_files LIMIT 1").get() == null;
			if (kbFilesEmpty) {
				// F-16: an EMPTY kb_files on a version>=1 DB (stamped or not)
				// is never backfilled with fabricated content_hash='' rows.
				// Such rows make SUM(chunk_count) reconcile and masquerade as
				// a real inventory while hiding the truncation; leaving the
				// table empty lets readers/generations see the mismatch
				// (generations escalates on inventoryMismatch) and rebuild
				// with real hashes. Only a MISSING table (handled above via
				// needsBackfill) and partial truncation (below) are repaired.
				needsBackfill = false;
			}
			// F-20/F-18: a partially truncated kb_files (non-empty but missing
			// paths) is repaired on every open, but the healthy case must not
			// scan chunks: compare SUM(kb_files.chunk_count) (one row per
			// file) against the builder-stamped meta chunkCount, falling
			// back to COUNT(chunks) only when no stamp exists.
			else {
				const kbSum =
					db
						.query<{ total: number }, []>(
							"SELECT COALESCE(SUM(chunk_count), 0) AS total FROM kb_files",
						)
						.get()?.total ?? 0;
				let expectedChunks: number | null = null;
				try {
					const stamp = db
						.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'chunkCount'")
						.get()?.value;
					const parsed = stamp !== undefined ? Number(stamp) : Number.NaN;
					if (Number.isSafeInteger(parsed) && parsed >= 0) expectedChunks = parsed;
				} catch {
					expectedChunks = null;
				}
				expectedChunks ??=
					db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM chunks").get()?.n ?? 0;
				// F-30: no per-path GROUP BY probe on every open: grouping all
				// chunks cannot short-circuit, so it made every version>=1 open
				// O(chunks). SUM(kb_files) (O(files)) vs the stamped total
				// detects truncation/missing rows; permuted per-path counts
				// are caught by applyGeneration's inventoryMismatch check
				// (once per apply, not per open).
				needsBackfill = kbSum !== expectedChunks;
			}
		}
		if (needsBackfill) {
			if (!isDbWritable(db, version)) return;
			db.transaction(() => {
				db.exec(KB_FILES_DDL);
				backfillKbFiles(db);
			})();
		}
		return;
	}
	// Backfill kb_files only on the one-way migration from a legacy DB, never
	// on every open (the full chunks scan would grow with the corpus). The
	// exact file text - and thus its content_hash - cannot be reconstructed
	// from chunks, so migrated rows carry "" (unknown) instead of a fabricated
	// hash that would masquerade as contentHashOf(fileText); chunk_count still
	// reconciles, and the next full/incremental rebuild stamps the real hash.
	// Failures propagate: the transaction has rolled back (no partial
	// DDL/backfill, version not bumped), and callers (openIndexDb) must
	// surface the original error instead of proceeding without kb_files.
	// F-19 r2: legacy migration always writes, so probe here (lazily).
	if (!isDbWritable(db, version)) return;
	db.transaction(() => {
		db.exec(KB_FILES_DDL);
		backfillKbFiles(db);
	})();
	// PRAGMA cannot bind a parameter, so this is a literal on purpose (no
	// interpolation): keep it in step with KB_SCHEMA_VERSION above (= 1).
	db.exec("PRAGMA user_version = 1;");
}

type PreparedStatement<Row, Params extends SQLQueryBindings | SQLQueryBindings[]> = ReturnType<
	typeof Database.prototype.prepare<Row, Params>
>;
type Finalizable = Pick<Statement, "finalize">;

/**
 * A connection that is gone once `close()` returns.
 *
 * SQLite keeps a closed connection, with its file handle and its lock on the
 * inode, until the last statement prepared on it is finalized. Bun 1.2, which
 * `engines` allows, finalizes only the first 20 distinct `query()` texts on
 * close, not later ones and not the statements behind `transaction()`. A
 * published bundle then stayed open in this process: no later writer was the
 * last one out, so its writes stayed in a `-wal` sidecar.
 */
class IndexDatabase extends Database {
	readonly #byText = new Map<string, Finalizable>();
	readonly #prepared = new Set<Finalizable>();

	override query<Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(
		sql: string,
	): PreparedStatement<Row, Params> {
		// Cached without a limit: an index has a fixed set of query texts.
		const known = this.#byText.get(sql);
		if (known !== undefined) return known as PreparedStatement<Row, Params>;
		const statement = this.prepare<Row, Params>(sql);
		this.#byText.set(sql, statement);
		return statement;
	}

	override prepare<Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(
		sql: string,
		params?: Params,
	): PreparedStatement<Row, Params> {
		const statement = super.prepare<Row, Params>(sql, params);
		this.#prepared.add(statement);
		return statement;
	}

	override close(throwOnError?: boolean): void {
		for (const statement of this.#prepared) statement.finalize();
		this.#prepared.clear();
		this.#byText.clear();
		super.close(throwOnError);
	}
}

/**
 * Opens `dbPath` in WAL mode, failing fast on corruption before migrations run.
 * With `{ readonly: true }` (F-16) the DB is opened read-only instead: no
 * directory creation, no WAL/migration DDL, and no repair writes, so a
 * read-intended caller can never mutate the file through this helper.
 */
export function openIndexDb(dbPath: string, options?: { readonly?: boolean }): Database {
	if (options?.readonly) {
		const db = new IndexDatabase(dbPath, { readonly: true });
		try {
			const check = quickCheck(db);
			if (!check.ok) throw new CodeIndexCorruptError(dbPath, check.detail);
		} catch (error) {
			db.close();
			throw error;
		}
		return db;
	}
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new IndexDatabase(dbPath, { create: true });
	try {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA foreign_keys = ON;");
		const check = quickCheck(db);
		if (!check.ok) throw new CodeIndexCorruptError(dbPath, check.detail);
		db.exec(MIGRATIONS);
		migrateIndexDb(db);
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}

/** SHA-256 hex of a chunk's text: the reuse key matching stored rows by content. */
function chunkTextHash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** One reusable embedding loaded from the previous index. */
interface StoredEmbedding {
	embedding: Buffer;
	model: string;
}

/** Embeddings harvested from the existing index DB, keyed by chunk-text hash. */
interface ExistingEmbeddings {
	byHash: Map<string, StoredEmbedding>;
	/** The `model` meta value of the existing DB, or "" when unavailable. */
	metaModel: string;
}

/**
 * Best-effort load of reusable embeddings from the DB currently at `dbPath`
 * (only hashes in `wanted` are copied). ANY failure - missing file, corrupt
 * DB, unexpected schema - yields an empty map so the build falls back to a
 * full embed; reuse-loading never fails the build.
 */
function loadExistingEmbeddings(dbPath: string, wanted: ReadonlySet<string>): ExistingEmbeddings {
	const empty: ExistingEmbeddings = { byHash: new Map(), metaModel: "" };
	if (wanted.size === 0 || !existsSync(dbPath)) return empty;
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true });
		if (!quickCheck(db).ok) return empty;
		let metaModel = "";
		try {
			const row = db
				.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = 'model'")
				.get("model");
			if (row) metaModel = row.value;
		} catch {
			metaModel = "";
		}
		const rows = db
			.query<{ text: string; embedding: Uint8Array | null; model: string | null }, []>(
				"SELECT text, embedding, model FROM chunks ORDER BY chunk_id",
			)
			.all();
		const byHash = new Map<string, StoredEmbedding>();
		for (const row of rows) {
			if (row.embedding === null || row.embedding.length === 0) continue;
			if (byHash.size >= wanted.size) break;
			const hash = chunkTextHash(row.text);
			if (!wanted.has(hash) || byHash.has(hash)) continue;
			byHash.set(hash, { embedding: Buffer.from(row.embedding), model: row.model ?? "" });
		}
		return { byHash, metaModel };
	} catch {
		return empty;
	} finally {
		try {
			db?.close();
		} catch {
			// Already closed; reuse-loading is best-effort either way.
		}
	}
}

/** Removes a DB file plus its WAL sidecars. */
function rmDb(dbPath: string): void {
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		rmSync(`${dbPath}${suffix}`, { force: true });
	}
}

/**
 * Renames `tmpDb` into `dbPath`, restoring the previous DB if the second
 * rename fails. Mirrors `swapIntoPlace` in `./lifecycle.ts` for a single file.
 */
function swapDbIntoPlace(dbPath: string, tmpDb: string, oldDb: string): void {
	rmDb(oldDb);
	const hadExisting = existsSync(dbPath) || existsSync(`${dbPath}-wal`);
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		const live = `${dbPath}${suffix}`;
		if (existsSync(live)) renameSync(live, `${oldDb}${suffix}`);
	}
	try {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			const staged = `${tmpDb}${suffix}`;
			if (existsSync(staged)) renameSync(staged, `${dbPath}${suffix}`);
		}
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			const live = `${dbPath}${suffix}`;
			const backup = `${oldDb}${suffix}`;
			rmSync(live, { force: true });
			if (existsSync(backup)) renameSync(backup, live);
		}
		throw error;
	}
	if (hadExisting) rmDb(oldDb);
}

/** SHA-256 hex of a file's text content (UTF-8 bytes), as recorded in `kb_files`. */
export function contentHashOf(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** One chunk row ready to insert: the chunk, its embedding blob, model, and lexical terms. */
interface IndexedChunkRow {
	chunk: CodeChunk;
	embedding: Buffer;
	model: string;
	terms: string;
}

/** The indexed form of one file: its chunks/lexical rows, produced by `indexOneFile`. */
export interface IndexedFile {
	path: string;
	chunkCount: number;
	/** Last non-empty model advertised by the embed client for this file ("" if none). */
	model: string;
	rows: IndexedChunkRow[];
}

/**
 * The shared per-file indexer: chunks one file (or takes its pre-chunked
 * chunks), embeds its chunks through `embed` in batches, and produces the
 * file's `chunks`/`lexical` rows. Used by the incremental generation
 * updater (`./generations.ts`); the full builder's reuse-aware loop writes
 * identical rows through the same inserts. Embed failures propagate as
 * the client's typed errors.
 */
export async function indexOneFile(
	embed: EmbedClient,
	relPath: string,
	source: string | CodeChunk[],
	batchSize = 32,
): Promise<IndexedFile> {
	const chunks = typeof source === "string" ? chunkFile(relPath, source) : source;
	const size = Math.max(1, Math.floor(batchSize));
	const rows: IndexedChunkRow[] = [];
	let model = "";
	for (let i = 0; i < chunks.length; i += size) {
		const batch = chunks.slice(i, i + size);
		const result = await embed.embedBatch(batch.map((chunk) => chunk.text));
		if (!Array.isArray(result.vectors) || result.vectors.length < batch.length)
			throw new Error(
				`embed client returned ${Array.isArray(result.vectors) ? result.vectors.length : 0} vectors for ${batch.length} chunks of ${relPath}`,
			);
		if (result.model) model = result.model;
		const rowModel = result.model ?? "";
		for (let b = 0; b < batch.length; b += 1) {
			const chunk = batch[b] as CodeChunk;
			const vector = result.vectors[b] as number[] | undefined;
			if (vector === undefined || vector.length === 0)
				throw new Error(`embed client returned an empty vector for chunk ${chunk.id}`);
			rows.push({
				chunk,
				embedding: Buffer.from(new Float64Array(vector).buffer),
				model: rowModel,
				terms: lexicalTerms(chunk.text),
			});
		}
	}
	return { path: relPath, chunkCount: chunks.length, model, rows };
}

/** Inserts one indexed file's `chunks` + `lexical` rows into `db`. */
export function insertIndexedFile(db: Database, file: IndexedFile): void {
	const insertChunk = db.query(
		`INSERT INTO chunks (chunk_id, path, span, kind, text, tokens, embedding, model)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const insertLexical = db.query(`INSERT INTO lexical (chunk_id, terms, content) VALUES (?, ?, ?)`);
	for (const row of file.rows) {
		insertChunk.run(
			row.chunk.id,
			row.chunk.path,
			row.chunk.span,
			row.chunk.kind,
			row.chunk.text,
			row.chunk.tokens,
			row.embedding,
			row.model,
		);
		insertLexical.run(row.chunk.id, row.terms, row.chunk.text);
	}
}

/** Deletes every row belonging to `relPath` (`lexical`, `chunks`, `kb_files`). */
export function deleteIndexedFile(db: Database, relPath: string): void {
	db.query(
		"DELETE FROM lexical WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE path = ?)",
	).run(relPath);
	db.query("DELETE FROM chunks WHERE path = ?").run(relPath);
	db.query("DELETE FROM kb_files WHERE path = ?").run(relPath);
}

/** One `kb_files` bookkeeping row: what generation of the index believes a file is. */
export interface KbFileEntry {
	path: string;
	contentHash: string;
	chunkCount: number;
	headSha: string;
}

/** Inserts or replaces the `kb_files` row for one file. */
export function upsertKbFile(db: Database, entry: KbFileEntry): void {
	db.query(
		`INSERT INTO kb_files (path, content_hash, chunk_count, head_sha) VALUES (?, ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash,
		 chunk_count = excluded.chunk_count, head_sha = excluded.head_sha`,
	).run(entry.path, entry.contentHash, entry.chunkCount, entry.headSha);
}

/** Generation provenance stamped into `meta` by full builds and incremental applies. */
export interface KbProvenanceStamp {
	generation: number;
	baseSha: string;
	headSha: string;
	builderVersion: string;
	generatedAt: string;
}

/** Writes the `kb.*` generation provenance keys into `meta` (additive; legacy keys untouched). */
export function stampKbProvenance(db: Database, stamp: KbProvenanceStamp): void {
	const upsert = db.query(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	);
	for (const [key, value] of Object.entries({
		"kb.generation": String(stamp.generation),
		"kb.base_sha": stamp.baseSha,
		"kb.head_sha": stamp.headSha,
		"kb.builder_version": stamp.builderVersion,
		"kb.generated_at": stamp.generatedAt,
	})) {
		upsert.run(key, value);
	}
}

/** Ambient GIT_* vars that must never redirect git away from `repoRoot` (see generations.ts). */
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

function resolveBuildSha(repoRoot: string, override?: string): string {
	// No repoRoot lexical rejection: spaces (and other legal filename
	// characters) are handled safely by resolve()/execFileSync cwd, and
	// a NUL-bearing root simply fails there and is caught below as "".
	// Legacy contract: a planted override is stamped verbatim (daemon/local
	// callers and tests plant short SHAs like "abc123"); generation builds
	// pass a normalised 40-hex head, which is lowercased as before.
	// F-32: a planted override with control chars must never be
	// stamped verbatim into meta/digests (log injection); refuse it as "".
	// Space alone is not a control char and does not reject the override.
	if (override !== undefined) {
		if (/[\0-\x1f\x7f]/.test(override)) return "";
		return /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(override)
			? override.toLowerCase()
			: override;
	}
	try {
		// Hardened like generations.ts gitOut: never honour config from an
		// untrusted checkout (fsmonitor/pager/hooks/...) or ambient env config.
		const sha = execFileSync(
			"git",
			[
				"--no-pager",
				"-c",
				"core.fsmonitor=",
				"-c",
				"core.pager=cat",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"protocol.allow=never",
				"-c",
				`safe.directory=${resolve(repoRoot)}`,
				"rev-parse",
				"HEAD",
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				env: (() => {
					const env: Record<string, string | undefined> = { ...process.env };
					for (const key of Object.keys(env)) {
						if (
							(AMBIENT_GIT_ENV_KEYS as readonly string[]).includes(key) ||
							/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)
						)
							delete env[key];
					}
					return {
						...env,
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_CONFIG_SYSTEM: "/dev/null",
						GIT_CONFIG_COUNT: "0",
						GIT_CONFIG_PARAMETERS: "",
						GIT_TERMINAL_PROMPT: "0",
					} as Record<string, string>;
				})(),
			},
		).trim();
		return /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(sha) ? sha.toLowerCase() : "";
	} catch {
		return "";
	}
}

export interface BuildUnifiedIndexDeps {
	/** Repo root to walk. */
	repoRoot: string;
	/** Destination sqlite file; built via temp + atomic swap. */
	dbPath: string;
	/** Phase-182 embedding client (injected; failures propagate typed). */
	embed: EmbedClient;
	/** Budget limits; defaults to `DEFAULT_BUDGETS`. */
	budgets?: Partial<BuildBudgets>;
	/** Texts per `embedBatch` call. */
	batchSize?: number;
	/** Overrides git HEAD discovery (tests plant a fixed SHA). */
	gitHead?: string;
	/**
	 * Generation builds only: restrict local walked files to this HEAD-tree
	 * path set (so ignored/untracked worktree files the clean-tree assert
	 * cannot see are never stamped under the build head) and require every
	 * read local file to equal `pinnedHeadText(path)` at pin time; an
	 * unreadable pinned file refuses instead of being skipped. Absent for
	 * daemon/local builds, which keep their walk-and-skip behaviour.
	 */
	pinnedHeadPaths?: ReadonlySet<string>;
	pinnedHeadText?: (relPath: string) => string | null;
	/**
	 * Recorded gitlink paths in the pin. A gitlink path legitimately has no
	 * walked file or HEAD blob text (even when its uninitialized placeholder
	 * directory is absent), unlike an oversize blob whose text is also null:
	 * only gitlink directories/absences stay exempt from pinned coverage.
	 */
	pinnedGitlinkPaths?: ReadonlySet<string>;
	/**
	 * Recorded symlink (mode 120000) paths in the HEAD pin. Canonical-coverage
	 * exemption requires every on-disk symlinked ancestor of a pinned path to
	 * be recorded here; an unrecorded (swapped-in) symlinked ancestor fails
	 * closed instead of exempting the pinned path onto its walked target.
	 */
	pinnedHeadSymlinkPaths?: ReadonlySet<string>;
	/** Overrides the clock (tests plant a fixed time). */
	now?: () => Date;
	/**
	 * @deprecated Label for the temp DB name only (`<dbPath>.tmp-<pid>`),
	 * defaulting to `process.pid`. Lock identity is always the real
	 * `process.pid`: an injected pid must not impersonate another holder
	 * or disguise this process's own lock, so it never affects locking.
	 */
	pid?: number;
	/**
	 * Remote docs from the fetch-only GitHub source (`./github-source.ts`,
	 * ADR-0026): already allowlisted, filtered, and decoded. They join the
	 * same budgets and chunk path as walked files; when absent the build is
	 * byte-identical to a local-only build.
	 */
	remoteDocs?: { path: string; text: string; bytes: number }[];
}

export interface BuildUnifiedIndexResult {
	dbPath: string;
	state: BuildState;
	chunkCount: number;
	docCount: number;
	/** Chunks inserted with an embedding reused from the previous index. */
	reusedChunks: number;
	/** Chunks embedded fresh by this build. */
	embeddedChunks: number;
	/** Files skipped by the exclusion set (deterministic, sorted). */
	skipped: string[];
}

/** Lock files this process holds now: its own pid in one of these is a live concurrent build. */
const buildLocksHeldHere = new Set<string>();
/** Age past which a lock that records no pid belongs to a builder that died while taking it. */
const UNREADABLE_LOCK_STALE_MS = 60_000;
/** Slack on monotonic uptime/boot comparisons, so jitter near a boot boundary never ages out a just-taken lock. */
const BOOT_TIME_SLACK_MS = 60_000;
/** Bounded reclaim attempts in `takeBuildLock` before refusing a contended lock. */
const MAX_LOCK_RECLAIM_ATTEMPTS = 5;

/** Canonical key for `buildLocksHeldHere`, so symlinked/relative spellings of one lock compare equal. */
function canonicalBuildLockPath(path: string): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		try {
			return join(realpathSync(dirname(abs)), basename(abs));
		} catch {
			return abs;
		}
	}
}

/** Kernel boot id (changes per boot, immune to wall-clock jumps), or null where unreadable. */
function currentBootId(): string | null {
	try {
		const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		return id.length > 0 ? id : null;
	} catch {
		return null;
	}
}

/** Monotonic boot evidence recorded in every lock we take: boot id plus uptime ms at take time. */
function lockBootFields(): string {
	const bootId = currentBootId();
	return `${bootId !== null ? ` bootId=${bootId}` : ""} uptimeMs=${Math.round(uptime() * 1000)}`;
}

/** Bounded non-negative int from lock digits, or null when malformed/huge (never Infinity). */
function parseBoundedLockInt(digits: string | null | undefined): number | null {
	if (digits === undefined || digits === null || digits.length > 15) return null;
	const value = Number(digits);
	return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Removes `.reclaim-` orphans whose reclaimer pid is provably gone — never
 * by wall-clock age, so a forward clock step cannot delete a live
 * reclaimer's claim. A live/reused/unknown pid keeps the orphan (a stray
 * hardlink name beside the lock is harmless; the lock path itself stays).
 */
function sweepStaleReclaimOrphans(lockPath: string): void {
	const dir = dirname(resolve(lockPath));
	const prefix = `${basename(lockPath)}.reclaim-`;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		const pid = parseBoundedLockInt(/(?:^|-)(\d+)-/.exec(name.slice(prefix.length))?.[1]);
		if (pid === null || pid === process.pid) continue;
		try {
			process.kill(pid, 0);
		} catch (error) {
			const code = error instanceof Error && "code" in error ? String(error.code) : "";
			if (code === "ESRCH" || code === "EINVAL" || code === "ERR_OUT_OF_RANGE")
				try {
					rmSync(join(dir, name), { force: true });
				} catch {
					// Raced removal; nothing to sweep.
				}
		}
	}
}

/** What one look at a lock file saw; the inode tells a later claim it moved that same lock. */
interface BuildLockSnapshot {
	raw: string;
	ino: number;
	mtimeMs: number;
}

/** Null when the lock is gone or unreadable. */
function readBuildLock(path: string): BuildLockSnapshot | null {
	try {
		const { ino, mtimeMs } = statSync(path);
		return { raw: readFileSync(path, "utf8").trim().replace(/\s+/g, " "), ino, mtimeMs };
	} catch {
		return null;
	}
}

/**
 * True when the holder cannot still be building: the lock predates the last
 * boot (which covers a reused pid), its process is gone, it names this process
 * while this process holds no such lock, or it never recorded a pid and has
 * aged out. Anything else counts as a live holder.
 */
function isAbandonedBuildLock(path: string, lock: BuildLockSnapshot, ownPid: number): boolean {
	// Boot evidence is monotonic/kernel-stamped, never wall-clock derived: a
	// forward NTP step cannot make a live same-boot lock look pre-boot. A
	// differing boot id, or a recorded uptime ahead of this boot's uptime,
	// proves a previous boot (and any pid reuse in it). Legacy locks with no
	// boot evidence get no standalone boot rule: only a dead/absent holder frees them.
	const bootIdMatch = /(?:^| )bootId=([0-9A-Za-z-]{8,})(?: |$)/.exec(lock.raw);
	const uptimeMatch = /(?:^| )uptimeMs=(\d+)(?: |$)/.exec(lock.raw);
	// Bounded parse: a crafted 21-digit field is malformed evidence (null),
	// never Infinity, so it cannot by itself force reclaim of a live holder.
	const recordedUptimeMs = parseBoundedLockInt(uptimeMatch?.[1]);
	const hasBootEvidence = bootIdMatch !== null || recordedUptimeMs !== null;
	const currentUptimeMs = uptime() * 1000;
	const currentBootIdNow = currentBootId();
	if (bootIdMatch !== null && currentBootIdNow !== null) {
		if (bootIdMatch[1] !== currentBootIdNow) return true;
	} else if (
		recordedUptimeMs !== null &&
		recordedUptimeMs - currentUptimeMs > BOOT_TIME_SLACK_MS &&
		// Previous-boot uptime-ahead counts only with a pre-boot mtime: a
		// just-written live lock (fresh mtime, crafted huge uptime) refuses.
		lock.mtimeMs < Date.now() - currentUptimeMs - BOOT_TIME_SLACK_MS
	) {
		return true;
	}
	const match = /(?:^| )pid=(\d+)(?: |$)/.exec(lock.raw);
	const holderRaw = parseBoundedLockInt(match?.[1]);
	const holder =
		holderRaw !== null && holderRaw >= 1 && holderRaw <= 2_147_483_647 ? holderRaw : null;
	if (holder === null) {
		// pid=0 / oversized pid is provably no valid holder: age by mtime.
		if (match !== null) return Date.now() - lock.mtimeMs > UNREADABLE_LOCK_STALE_MS;
		// No pid but valid monotonic evidence: never age-reclaim on uptime
		// alone (a live writer that recorded no pid may build for minutes).
		// Only a legacy empty lock (no uptime field) ages out by mtime.
		return recordedUptimeMs === null
			? Date.now() - lock.mtimeMs > UNREADABLE_LOCK_STALE_MS
			: false;
	}
	if (holder === ownPid) return !buildLocksHeldHere.has(canonicalBuildLockPath(path));
	let alive = true;
	try {
		process.kill(holder, 0);
	} catch (error) {
		const code = error instanceof Error && "code" in error ? String(error.code) : "";
		// Only ESRCH proves gone; EINVAL/ERR_OUT_OF_RANGE pids cannot exist.
		// EPERM means the process exists under another user.
		if (code === "ESRCH" || code === "EINVAL" || code === "ERR_OUT_OF_RANGE") return true;
	}
	// Legacy fallback: a live-looking pid (e.g. recycled to pid 1) with no
	// boot evidence at all frees after mtime age. Locks carrying same-boot
	// evidence never take this path, so a clock step cannot free them.
	if (!hasBootEvidence && Date.now() - lock.mtimeMs > UNREADABLE_LOCK_STALE_MS) return true;
	return !alive ? true : false;
}

/**
 * Removes an abandoned lock. The rename claims it atomically, so of two
 * reclaimers only one moves a given file, and a lock that turns out to be a
 * newer one is linked back without overwriting anything.
 */
function reclaimBuildLock(path: string, seen: BuildLockSnapshot, ownPid: number): void {
	const claim = `${path}.reclaim-${ownPid}-${randomUUID()}`;
	// Link-first, never rename-first: `path` stays present while the claim
	// is verified, so no writer ever sees a lock-free gap in which a
	// competing lock can be created. Only after claim and path both still
	// name the seen inode is this one verified name unlinked.
	try {
		linkSync(path, claim);
	} catch {
		return;
	}
	try {
		const claimed = readBuildLock(claim);
		if (claimed === null || claimed.ino !== seen.ino || claimed.raw !== seen.raw) return;
		const current = readBuildLock(path);
		if (current === null || current.ino !== seen.ino || current.raw !== seen.raw) return;
		rmSync(path, { force: true });
		process.stderr.write(
			`ultrathink-kb: reclaimed abandoned index lock ${path} (${seen.raw.slice(0, 200) || "no holder recorded"})\n`,
		);
	} finally {
		rmSync(claim, { force: true });
	}
}

/** Unlinks `path` only while it still names `ino` — never a successor's lock. */
function unlinkBuildLockIfInode(path: string, ino: number): void {
	try {
		if (statSync(path).ino === ino) rmSync(path, { force: true });
	} catch {
		// Already gone; nothing to unlink.
	}
}

/**
 * Takes `<dbPath>.lock` with O_EXCL and returns its descriptor. Holder
 * content is written before the lock is registered as held here, so a failed
 * write removes the empty lock instead of registering it. A lock left behind
 * by a killed builder is reclaimed and re-evaluated (bounded attempts, so a
 * winner that crashes instantly does not strand this caller); a live holder
 * throws `CodeIndexLockError`.
 */
function takeBuildLock(lockPath: string, ownPid: number, content: string): number {
	sweepStaleReclaimOrphans(lockPath);
	let lastLock: BuildLockSnapshot | null = null;
	for (let attempt = 0; attempt < MAX_LOCK_RECLAIM_ATTEMPTS; attempt++) {
		try {
			const fd = openSync(lockPath, "wx");
			const fdIno = fstatSync(fd).ino;
			try {
				const bytes = Buffer.from(content);
				for (let written = 0; written < bytes.length; ) {
					const n = writeSync(fd, bytes, written, bytes.length - written);
					if (n <= 0) throw new Error("short write on index lock");
					written += n;
				}
			} catch (error) {
				try {
					closeSync(fd);
				} catch {
					// Still unlink below.
				}
				unlinkBuildLockIfInode(lockPath, fdIno);
				throw error;
			}
			// A reclaimer racing our creation may have unlinked this inode;
			// only the lock still named at `lockPath` is really ours.
			let stillOurs = false;
			try {
				stillOurs = statSync(lockPath).ino === fdIno;
			} catch {
				stillOurs = false;
			}
			if (!stillOurs) {
				try {
					closeSync(fd);
				} catch {
					// Retry below.
				}
				continue;
			}
			buildLocksHeldHere.add(canonicalBuildLockPath(lockPath));
			return fd;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
		lastLock = readBuildLock(lockPath);
		if (lastLock !== null && isAbandonedBuildLock(lockPath, lastLock, ownPid)) {
			reclaimBuildLock(lockPath, lastLock, ownPid);
			continue;
		}
		throw new CodeIndexLockError(lockPath, (lastLock?.raw ?? "").slice(0, 200));
	}
	throw new CodeIndexLockError(lockPath, (lastLock?.raw ?? "").slice(0, 200));
}

/**
 * Builds the unified index: walks, chunks, embeds via the 182 client, and
 * swaps one sqlite DB into place. Budget overruns throw `OverBudgetError`
 * naming the reason; embed failures propagate typed; either way the temp DB
 * is deleted and the previous index (when present) is left byte-identical.
 */
/**
 * True when any proper ancestor of `relPath` under `rootReal` is, on disk, a
 * symlink that HEAD did not record as a symlink (mode 120000). HEAD-pinned
 * coverage must not exempt a pinned path merely because a swapped-in parent
 * symlink resolves it onto a walked in-tree file: the on-disk ancestors must
 * match the HEAD tree modes. A missing/unreadable ancestor also returns true
 * (fail closed: not covered). `headSymlinks` undefined fails closed on any
 * symlinked ancestor.
 */
export function hasUnrecordedSymlinkAncestor(
	rootReal: string,
	relPath: string,
	headSymlinks: ReadonlySet<string> | undefined,
): boolean {
	const segs = repoRelSegs(relPath);
	for (let i = 1; i < segs.length; i += 1) {
		let st: Stats;
		try {
			st = lstatSync(rawRepoJoin(rootReal, segs.slice(0, i)));
		} catch {
			return true;
		}
		if (st.isSymbolicLink() && !(headSymlinks?.has(segs.slice(0, i).join("/")) ?? false))
			return true;
	}
	return false;
}

export async function buildUnifiedIndex(
	deps: BuildUnifiedIndexDeps,
): Promise<BuildUnifiedIndexResult> {
	// F-16: HEAD verification and kb_files/provenance stamping require both
	// pins; exactly one supplied would stamp unverified bytes under buildSha.
	if ((deps.pinnedHeadPaths === undefined) !== (deps.pinnedHeadText === undefined))
		throw new Error(
			"pinnedHeadPaths and pinnedHeadText must be supplied together for a HEAD-pinned build; refusing a partial pin",
		);
	const repoRoot = resolve(deps.repoRoot);
	const dbPath = resolve(deps.dbPath);
	const budgets: BuildBudgets = { ...DEFAULT_BUDGETS, ...deps.budgets };
	// TEI max_client_batch_size is 32 (measured substrate-prod-tei /info); larger batches 422.
	const batchSize = Math.max(1, Math.floor(deps.batchSize ?? 32));
	const now = deps.now ?? (() => new Date());
	// Lock identity is always this process: an injected pid would let a caller
	// impersonate another holder (or disguise its own lock as its holder's).
	// `deps.pid` keeps only its temp-DB naming effect (see the dep doc).
	const pid = process.pid;
	const tmpLabel = deps.pid ?? pid;

	mkdirSync(dirname(dbPath), { recursive: true });
	const lockPath = `${dbPath}.lock`;
	const lockFd = takeBuildLock(
		lockPath,
		pid,
		`pid=${pid} startedAt=${now().toISOString()}${lockBootFields()}\n`,
	);
	try {

		const tmpDb = `${dbPath}.tmp-${tmpLabel}`;
		const oldDb = `${dbPath}.old`;
		try {
			// Remote GitHub-source docs (ADR-0026): already allowlisted,
			// filtered, and decoded by `./github-source.ts`. Local paths win on
			// collision; an absent list is a local-only build.
			const allLocalWalked = walkRepoSource(repoRoot, Number.POSITIVE_INFINITY);
			const pinnedHeadPaths = deps.pinnedHeadPaths;
			const localWalked =
				pinnedHeadPaths !== undefined
					? allLocalWalked.filter((file) => pinnedHeadPaths.has(file.path))
					: allLocalWalked;
			const localPaths = new Set(localWalked.map((file) => file.path));
			// F-18: a HEAD-pinned build must fail closed when an indexable
			// pinned path was never walked/read (e.g. deleted after the
			// caller's clean-checkout assert and restored during embeds):
			// the read/pin loops below only see walked files, so a missing
			// path would otherwise be silently absent from chunks and the
			// kb_files inventory under a valid 40-hex buildSha. Exempt
			// paths the walk legitimately never reports: alias paths whose
			// canonical target was walked (or is itself walk-excluded,
			// e.g. a symlink to a binary), gitlink paths and dangling
			// symlinks (no HEAD blob text), and walk-excluded paths.
			if (pinnedHeadPaths !== undefined && deps.pinnedHeadText !== undefined) {
				let rootReal = repoRoot;
				try {
					rootReal = repoRealpathSync(repoRoot);
				} catch {
					// Unresolvable root: the canonical excuse below just misses.
				}
				for (const path of pinnedHeadPaths) {
					if (localPaths.has(path) || !isWalkIndexablePath(path)) continue;
					let canonicalCovered = false;
					try {
						const targetReal = repoRealpathSync(join(rootReal, ...path.split("/")));
						const canonicalRel = relative(rootReal, targetReal).split(sep).join("/");
						// F-25: lexical path must still exist; a parent swapped to a symlink to a walked in-tree dir must not exempt a genuinely deleted pinned file.
						const ancestorsOk = !hasUnrecordedSymlinkAncestor(
							rootReal,
							path,
							deps.pinnedHeadSymlinkPaths,
						);
						// An out-of-tree canonical path (../...) is not a walk-excluded
						// in-tree path: only a contained target may exempt via the
						// !isWalkIndexablePath branch, else a pinned path swapped to
						// an out-of-tree symlink silently escapes the HEAD-text check.
						// F-28: an on-disk final-component symlink only exempts when HEAD
						// recorded that path as a symlink (when the recorded set is
						// supplied); a swapped-in final symlink to a walked/excluded
						// target must fail the pin check below. A regular final
						// component under recorded ancestor symlinks stays exempt.
						let finalSymlinkOk = true;
						try {
							const finalSt = lstatSync(rawRepoJoin(rootReal, repoRelSegs(path)));
							if (
								finalSt.isSymbolicLink() &&
								deps.pinnedHeadSymlinkPaths !== undefined &&
								!deps.pinnedHeadSymlinkPaths.has(path)
							)
								finalSymlinkOk = false;
						} catch {
							finalSymlinkOk = false;
						}
						canonicalCovered =
							ancestorsOk &&
							finalSymlinkOk &&
							isContainedPath(rootReal, targetReal) &&
							(localPaths.has(canonicalRel) || !isWalkIndexablePath(canonicalRel));
					} catch {
						// Missing/dangling at coverage time: not covered.
					}
					if (canonicalCovered) continue;
					// F-21: an oversize pinned blob reads as null text (like a
					// missing/gitlink path), so it must not be exempted here
					// when the Infinity-cap walk did see it: refuse as
					// OverBudget instead of silently omitting it.
					const walkedAny = allLocalWalked.find((f) => f.path === path);
					if (walkedAny !== undefined && walkedAny.bytes > budgets.maxFileBytes)
						throw new OverBudgetError(
							"file-too-large",
							`${path} is ${walkedAny.bytes} bytes (maxFileBytes=${budgets.maxFileBytes})`,
						);
					// F-21: a pinned file walked at/under the cap that grew
					// oversize after the walk must refuse as OverBudget, not
					// fall through to the generic was-not-walked error below
					// merely because its HEAD text is non-null.
					const probeSizeNow = statContainedRepoFileSize(repoRoot, path);
					if (probeSizeNow !== null && probeSizeNow > budgets.maxFileBytes)
						throw new OverBudgetError(
							"file-too-large",
							`${path} is ${probeSizeNow} bytes (maxFileBytes=${budgets.maxFileBytes})`,
						);
					if (deps.pinnedHeadText(path) !== null)
						throw new Error(
							`file ${path} is in the HEAD pin but was not walked/read for indexing; refusing to silently omit it under the build head`,
						);
					// F-17: pinnedHeadText is also null for oversize blobs
					// (the pin caps at DEFAULT_MAX_FILE_BYTES), and a
					// not-walked oversize path has no walkedAny entry, so
					// the check above cannot see it. Probe the on-disk
					// entry: an oversize regular file refuses as
					// OverBudget; a dangling symlink/gitlink stays exempt;
					// a missing pinned file fails closed like the
					// text-non-null case instead of being silently omitted.
					// F-16/F-25: size only via the contained stat, never an unchecked
					// join lstat (that sized an out-of-tree target). Exempt a
					// gitlink directory and any symlink (dangling, directory-target,
					// or out-of-tree-file target: probeSize null here, and a
					// HEAD-text-bearing swapped file already threw above); every
					// other present-but-uncovered entry fails closed below.
					const probeSize = statContainedRepoFileSize(repoRoot, path);
					if (probeSize !== null && probeSize > budgets.maxFileBytes)
						throw new OverBudgetError(
							"file-too-large",
							`${path} is ${probeSize} bytes (maxFileBytes=${budgets.maxFileBytes})`,
						);
					if (probeSize === null) {
						const gitlinks = deps.pinnedGitlinkPaths;
						// Recorded gitlink: legitimately un-walked whether its
						// placeholder dir is present, empty, or absent entirely.
						if (gitlinks?.has(path)) continue;
						let exempt = false;
						let isDirectory = false;
						try {
							const rawPath = rawRepoJoin(rootReal, repoRelSegs(path));
							const st = lstatSync(rawPath);
							if (st.isDirectory()) {
								isDirectory = true;
								// Legacy pin (no gitlink set): only an initialized
								// submodule dir (its own .git) counts as a gitlink.
								exempt = gitlinks === undefined && existsSync(join(rawPath, ".git"));
							} else if (st.isSymbolicLink()) {
								// F-28: only a HEAD-recorded final symlink is legitimately
								// unindexed here when the recorded set is supplied; an
								// unrecorded swapped-in link must fail closed below.
								// F-25: any symlink is legitimately unindexed here.
								// Reaching this branch means probeSize is null: the
								// target is dangling/looping, resolves to a directory,
								// or resolves out-of-tree (a contained oversize regular
								// target already threw above; a contained regular
								// target at/under cap has a non-null probeSize and
								// never enters). walkRepoSource skips out-of-tree and
								// directory links, makeHeadPin resolves them (and
								// HEAD-text-bearing swapped regular files already threw
								// at the pinnedHeadText check above), and the
								// incremental generations coverage exempts the same
								// links, so a pinned symlink must not refuse the build.
								exempt =
									deps.pinnedHeadSymlinkPaths === undefined ||
									deps.pinnedHeadSymlinkPaths.has(path);
							}
						} catch {
							// Missing entry: a legacy pin (no gitlink set) treats a
							// null-text absence as an absent gitlink placeholder;
							// with a gitlink set, a missing non-gitlink fails closed.
							exempt = gitlinks === undefined;
						}
						if (exempt) continue;
						// Null text at a non-gitlink directory is an oversize HEAD
						// blob swapped to a directory: refuse as over-budget (as
						// generations.ts coverage does), never silently omit it.
						if (isDirectory)
							throw new OverBudgetError(
								"file-too-large",
								`${path} pinned HEAD blob exceeds maxFileBytes=${budgets.maxFileBytes} (path is now a directory)`,
							);
					}
					throw new Error(
						`file ${path} is in the HEAD pin but was not walked/read for indexing; refusing to silently omit it under the build head`,
					);
				}
			}
			const remoteByPath = new Map(
				(deps.remoteDocs ?? [])
					.filter((doc) => !localPaths.has(doc.path))
					.map((doc) => [doc.path, doc] as const),
			);
			const remoteWalked: WalkedFile[] = [...remoteByPath.values()]
				.map((doc) => ({ path: doc.path, bytes: doc.bytes }))
				.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
			const walked: WalkedFile[] = [...localWalked, ...remoteWalked];
			if (walked.length > budgets.maxFiles) {
				throw new OverBudgetError(
					"too-many-files",
					`${walked.length} files exceed maxFiles=${budgets.maxFiles}`,
				);
			}
			const totalBytes = walked.reduce((sum, file) => sum + file.bytes, 0);
			if (totalBytes > budgets.maxBytes) {
				throw new OverBudgetError(
					"too-many-bytes",
					`${totalBytes} bytes exceed maxBytes=${budgets.maxBytes}`,
				);
			}
			const oversized = walked.find((file) => file.bytes > budgets.maxFileBytes);
			if (oversized) {
				throw new OverBudgetError(
					"file-too-large",
					`${oversized.path} is ${oversized.bytes} bytes (maxFileBytes=${budgets.maxFileBytes})`,
				);
			}
			// F-16 (round-5): on an O_NOFOLLOW-less platform the strict reader
			// returns null for every file, so an unpinned build would skip
			// the whole corpus and silently stamp an empty index under the
			// build sha (the strict-only post-embed re-read/skipped reprobe
			// below would also pass vacuously). Pinned builds may use the
			// fallback under their HEAD-blob check; unpinned builds have no
			// such check, so refuse visibly instead of stamping nothing.
			// F-16: unpinned builds use the same contained-realpath fallback
			// below (dev/ino + containment revalidation in the reader), so
			// Windows/daemon builds keep working as before this change
			// instead of hard-failing on O_NOFOLLOW-less platforms.

			const chunks: CodeChunk[] = [];
			const skipped: string[] = [];
			// Hashes only, never full texts: retaining every file's text until
			// after embeds would hold the whole corpus in heap at once.
			const fileHashByPath = new Map<string, { contentHash: string }>();
			for (const file of walked) {
				let text: string;
				const remote = remoteByPath.get(file.path);
				if (remote !== undefined) {
					text = remote.text;
				} else {
					// F-17: every build (pinned and unpinned daemon/local) uses
					// the contained-realpath fallback when O_NOFOLLOW is
					// unavailable (e.g. Windows): the reader still binds the
					// fd to the contained target by dev/ino + containment,
					// Pinned builds also hash-check against HEAD.
					// Strict-only reads returned null for the whole corpus
					// there, silently stamping an empty index.
					const containedText = readContainedRepoFile(repoRoot, file.path, budgets.maxFileBytes, {
						allowNoFollowFallback: true,
					});
					if (containedText === null) {
						// Oversize at read time (grew since the walk) refuses like
						// the budget check, never a silent skip. Size only via
						// stat (walked size, refreshed) - never re-read an
						// unbounded file into memory to measure it.
						// Contained stat only: an unchecked join would follow a
						// swapped symlink out-of-tree and misclassify by its size.
						const probeSize = statContainedRepoFileSize(repoRoot, file.path);
						// F-16/F-18: no contained stat means the size cannot be proven
						// (swapped symlink/race also makes the read null): refuse for
						// HEAD-pinned builds instead of silently skipping under the
						// build head. Unpinned daemon/local builds restore the
						// pre-contained-reader skip-and-record behaviour for a file
						// deleted/swapped between walk and read (transient race),
						// instead of failing the whole build. A readable-but-oversize
						// file still stats fine above; O_NOFOLLOW-less platforms stat ok too.
						if (probeSize === null && deps.pinnedHeadText !== undefined)
							throw new Error(
								`file ${file.path} could not be read or sized for indexing; refusing to silently skip it (unprovable size vs maxFileBytes=${budgets.maxFileBytes})`,
							);
						if (probeSize === null) {
							// F-17: unpinned daemon/local builds degrade to a
							// partial index recording the file as skipped: a
							// present-but-unsizable entry (dangling symlink,
							// FIFO/device swapped in after the walk) has no
							// proven oversize, so it must not abort the build.
							// Pinned builds already refused above.
							skipped.push(file.path);
							continue;
						}
						const probeBytes = probeSize;
						if (probeBytes > budgets.maxFileBytes)
							throw new OverBudgetError(
								"file-too-large",
								`${file.path} is ${probeBytes} bytes (maxFileBytes=${budgets.maxFileBytes})`,
							);
						// F-16: fail closed only for HEAD-pinned (generation)
						// builds. Unpinned daemon/local builds restore the
						// pre-contained-reader skip-and-record behaviour:
						// platforms without O_NOFOLLOW (reader always null)
						// and transient ELOOP/race/permission errors must
						// not turn a previously tolerated build into a hard
						// failure for every such file.
						// F-17: unpinned builds restore skip-and-record for a
						// statable-but-unreadable file (permission-denied, or
						// swapped to a walk-excluded target after the walk):
						// one such file degrades to a partial index instead of
						// aborting every subsequent build. Pinned builds refuse.
						if (deps.pinnedHeadText !== undefined)
							throw new Error(
								`file ${file.path} was walked but could not be read; refusing to skip it under the build head`,
							);
						skipped.push(file.path);
						continue;
					}
					text = containedText;
				}
				{
					// contentHash is the EOL-normalized hash (documented
					// contract: equals contentHashOf(normalizeLineEndings(raw)),
					// not raw CRLF bytes). F-18: no pinnedHash is stored here;
					// the pin check below compares this read hash directly
					// against a hash recomputed from the HEAD blob text, so
					// a null HEAD text at set time cannot weaken the pin to
					// a read-vs-read comparison.
					const normalizedHash = contentHashOf(normalizeLineEndings(text));
					fileHashByPath.set(file.path, { contentHash: normalizedHash });
					// F-30: verify pinned hashes at read time, before any embed
					// call, so a file swapped after the clean-tree assert refuses
					// without sending mismatched content to the embed endpoint.
					// The post-embed loop below remains as a re-check.
					if (deps.pinnedHeadText !== undefined) {
						if (remote !== undefined) {
							const expectedRemote = deps.pinnedHeadText(file.path);
							const collidesHeadPath =
								deps.pinnedHeadPaths !== undefined
									? deps.pinnedHeadPaths.has(file.path)
									: allLocalWalked.some((f) => f.path === file.path);
							if (
								expectedRemote === null
									? collidesHeadPath
									: normalizedHash !== contentHashOf(normalizeLineEndings(expectedRemote))
							)
								throw new Error(
									`remote file ${file.path} content does not match its HEAD blob; refusing to stamp it under the build head`,
								);
						} else {
							const expected = deps.pinnedHeadText(file.path);
							if (
								expected === null ||
								normalizedHash !== contentHashOf(normalizeLineEndings(expected))
							)
								throw new Error(
									`file ${file.path} content read for indexing does not match its HEAD blob; refusing to stamp it under the build head`,
								);
						}
					}
				}
				for (const chunk of chunkFile(file.path, text)) chunks.push(chunk);
			}
			if (chunks.length > budgets.maxChunks) {
				throw new OverBudgetError(
					"too-many-chunks",
					`${chunks.length} chunks exceed maxChunks=${budgets.maxChunks}`,
				);
			}

			const textHashes = chunks.map((chunk) => chunkTextHash(chunk.text));
			const existing = loadExistingEmbeddings(dbPath, new Set(textHashes));

			rmDb(tmpDb);
			const db = openIndexDb(tmpDb);
			try {
				const insertChunk = db.query(
					`INSERT INTO chunks (chunk_id, path, span, kind, text, tokens, embedding, model)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				);
				const insertLexical = db.query(
					`INSERT INTO lexical (chunk_id, terms, content) VALUES (?, ?, ?)`,
				);
				const insertChunkRow = (chunk: CodeChunk, embedding: Buffer, rowModel: string): void => {
					insertChunk.run(
						chunk.id,
						chunk.path,
						chunk.span,
						chunk.kind,
						chunk.text,
						chunk.tokens,
						embedding,
						rowModel,
					);
					insertLexical.run(chunk.id, lexicalTerms(chunk.text), chunk.text);
				};
				let resolvedModel = "";
				let reusedChunks = 0;
				let embeddedChunks = 0;
				const embedIndices = async (indices: number[]): Promise<void> => {
					for (let i = 0; i < indices.length; i += batchSize) {
						const batchIndices = indices.slice(i, i + batchSize);
						// Typed client errors propagate as-is; the temp DB is discarded below.
						const result = await deps.embed.embedBatch(
							batchIndices.map((idx) => (chunks[idx] as CodeChunk).text),
						);
						if (!Array.isArray(result.vectors) || result.vectors.length < batchIndices.length)
							throw new Error(
								`embed client returned ${Array.isArray(result.vectors) ? result.vectors.length : 0} vectors for ${batchIndices.length} chunks`,
							);
						if (result.model) resolvedModel = result.model;
						const batchModel = result.model ?? "";
						for (let b = 0; b < batchIndices.length; b += 1) {
							const chunk = chunks[batchIndices[b] as number] as CodeChunk;
							const vector = result.vectors[b] as number[] | undefined;
							if (vector === undefined || vector.length === 0)
								throw new Error(`embed client returned an empty vector for chunk ${chunk.id}`);
							const blob = Buffer.from(new Float64Array(vector).buffer);
							insertChunkRow(chunk, blob, batchModel);
							embeddedChunks += 1;
						}
					}
				};
				const missIndices: number[] = [];
				const hitIndices: number[] = [];
				for (let i = 0; i < chunks.length; i += 1) {
					if (existing.byHash.has(textHashes[i] as string)) hitIndices.push(i);
					else missIndices.push(i);
				}
				// Embed misses first so a server-advertised model is learned before
				// deciding which hits may be reused (no mixed-model vector spaces).
				await embedIndices(missIndices);
				if (missIndices.length === 0 && hitIndices.length > 0) {
					const firstHit = existing.byHash.get(textHashes[hitIndices[0] as number] as string);
					resolvedModel = existing.metaModel || firstHit?.model || "";
				}
				const mismatchedIndices: number[] = [];
				for (const idx of hitIndices) {
					const hit = existing.byHash.get(textHashes[idx] as string) as StoredEmbedding;
					if (hit.model === resolvedModel) {
						insertChunkRow(chunks[idx] as CodeChunk, hit.embedding, hit.model);
						reusedChunks += 1;
					} else {
						mismatchedIndices.push(idx);
					}
				}
				// Per-file grouping for the generation-0 inventory recorded below.
				// The reuse-aware loop above writes chunk/lexical rows with the same
				// inserts `insertIndexedFile` performs for incremental applies, so a
				// full build and a chained incremental apply produce identical rows.
				const perFileChunks = new Map<string, CodeChunk[]>();
				for (const chunk of chunks) {
					const existingFile = perFileChunks.get(chunk.path);
					if (existingFile) existingFile.push(chunk);
					else perFileChunks.set(chunk.path, [chunk]);
				}
				await embedIndices(mismatchedIndices);
				// Pin the bytes actually indexed: HEAD-pinned builds compare
				// the prepared text itself against the HEAD blob (a mere
				// re-read cannot catch a file modified before its first read
				// and restored before a later clean-tree assert); other
				// builds re-read after the embeds as before.
				for (const [path, hashes] of fileHashByPath) {
					// F-17/F-28: a remote doc whose path also exists at HEAD
					// (remote wins on local collision) must be verified against
					// the HEAD blob, not skipped unverified; remote-only paths
					// (no HEAD blob) keep prior behaviour.
					if (remoteByPath.has(path)) {
						if (deps.pinnedHeadText !== undefined) {
							const expectedRemote = deps.pinnedHeadText(path);
							// F-18: a remote doc colliding with a local HEAD path
							// (incl. a submodule/gitlink path, which has no blob
							// text) must fail closed on a null HEAD text exactly
							// like the local branch, never pass unverified under
							// the 40-hex buildSha. Remote-only paths (absent from
							// the pinned HEAD path set) keep prior behaviour.
							// F-17: only the gitlink path itself collides; paths under
							// an uninitialized gitlink have no HEAD blob (resolveInTree
							// returns null) and are remote-only, while paths under an
							// initialized submodule with a blob are caught by the
							// expectedRemote !== null hash check below.
							const collidesHeadPath =
								deps.pinnedHeadPaths !== undefined
									? deps.pinnedHeadPaths.has(path)
									: allLocalWalked.some((f) => f.path === path);
							if (
								expectedRemote === null
									? collidesHeadPath
									: hashes.contentHash !== contentHashOf(normalizeLineEndings(expectedRemote))
							)
								throw new Error(
									`remote file ${path} content does not match its HEAD blob; refusing to stamp it under the build head`,
								);
						} else if (
							// F-20: compare against the snapshot hash taken at read
							// time (hashes.contentHash), never re-read mutated
							// doc.text after embeds as the reference.
							contentHashOf(normalizeLineEndings(remoteByPath.get(path)?.text ?? "")) !==
							hashes.contentHash
						) {
							// Unpinned: the in-memory remote doc is the only
							// source bytes; a mutation during embeds must not
							// leave stale chunks stamped as current.
							throw new Error(
								`remote file ${path} changed during build; refusing to stamp it under the build head`,
							);
						}
						continue;
					}
					if (deps.pinnedHeadText !== undefined) {
						const expected = deps.pinnedHeadText(path);
						if (
							expected === null ||
							hashes.contentHash !== contentHashOf(normalizeLineEndings(expected))
						)
							throw new Error(
								`file ${path} content read for indexing does not match its HEAD blob; refusing to stamp it under the build head`,
							);
						continue;
					}
					// F-17: same fallback policy as the first read, so the
					// same-bytes re-check also works on O_NOFOLLOW-less
					// platforms instead of failing every unpinned build.
					const reread = readContainedRepoFile(repoRoot, path, budgets.maxFileBytes, {
						allowNoFollowFallback: true,
					});
					// F-19: an unreadable re-read (transient lock/permission
					// error, common on Windows) degrades this file to the
					// skipped list like the first-read path, instead of
					// aborting a build whose first read succeeded. A
					// readable-but-different re-read is a genuine change
					// during the build and still refuses.
					if (reread === null) {
						// F-30: this file's chunks were already inserted by
						// embedIndices above; reporting it skipped while leaving
						// them published (and counted) contradicts the first-read
						// skip path, which creates no chunks. Delete its rows,
						// un-count them, and drop it from the inventory maps so
						// the published DB matches the skipped contract.
						for (const chunk of perFileChunks.get(path) ?? []) {
							const idx = chunks.indexOf(chunk);
							if (idx < 0) continue;
							if (hitIndices.includes(idx) && !mismatchedIndices.includes(idx)) reusedChunks -= 1;
							else embeddedChunks -= 1;
						}
						db.query(
							`DELETE FROM lexical WHERE chunk_id IN (SELECT chunk_id FROM chunks WHERE path = ?)`,
						).run(path);
						db.query(`DELETE FROM chunks WHERE path = ?`).run(path);
						perFileChunks.delete(path);
						fileHashByPath.delete(path);
						// Unpinned only (pinned returns/continues above): mirror
						// the first-read path, which degrades a transient
						// unreadable file (momentary lock/permission blip after
						// a successful read) to skip-and-record instead of
						// aborting the whole build. A readable-but-different
						// re-read below still refuses as a genuine change.
						skipped.push(path);
						continue;
					}
					if (contentHashOf(normalizeLineEndings(reread)) !== hashes.contentHash)
						throw new Error(
							`file ${path} changed during build (content read for indexing no longer matches the worktree); refusing to stamp it under the build head`,
						);
				}
				// F-16: files skipped at first read on unpinned builds are not
				// in fileHashByPath, so the pin loop above never re-checks them.
				// Re-probe after embeds: oversize now refuses, and a file that
				// has become readable changed during the build, so fail closed
				// instead of silently dropping it under the stamped buildSha.
				for (const path of skipped) {
					const probeSize = statContainedRepoFileSize(repoRoot, path);
					// F-17: still-present-but-unsizable at re-probe (grown/FIFO
					// swapped in) refuses as oversize instead of passing silently.
					if (
						probeSize === null &&
						deps.pinnedHeadText !== undefined &&
						containedEntryState(repoRoot, path) === "present"
					)
						throw new OverBudgetError(
							"file-too-large",
							`${path} could not be sized but is still present (unprovable size vs maxFileBytes=${budgets.maxFileBytes})`,
						);
					if (probeSize !== null && probeSize > budgets.maxFileBytes)
						throw new OverBudgetError(
							"file-too-large",
							`${path} is ${probeSize} bytes (maxFileBytes=${budgets.maxFileBytes})`,
						);
					// F-17: same fallback policy as the first read and re-read.
					const nowReadable = readContainedRepoFile(repoRoot, path, budgets.maxFileBytes, {
						allowNoFollowFallback: true,
					});
					if (nowReadable !== null && deps.pinnedHeadText !== undefined)
						throw new Error(
							`file ${path} changed during build (was unreadable at first read, readable after embeds); refusing to stamp it under the build head`,
						);
				}
				const model: string = resolvedModel;
				const state: BuildState = {
					buildSha: resolveBuildSha(repoRoot, deps.gitHead),
					builtAt: now().toISOString(),
					model,
					chunkCount:
						db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM chunks`).get()?.n ??
						chunks.length,
					// F-31/F-4: pinned builds stamp kb_files rows, so
					// docCount counts every inventoried file (incl.
					// zero-chunk). Unpinned builds stamp no kb_files rows,
					// so keep the legacy contract: distinct chunk-bearing
					// paths only, with no inventory rows implied.
					docCount: deps.pinnedHeadText !== undefined ? fileHashByPath.size : perFileChunks.size,
					source: repoRoot,
					reusedChunks,
					embeddedChunks,
				};
				// F-20: normalise before any stamping: a 40-hex buildSha is
				// lowercased here so the gate/stamps below (and generations'
				// lowercase headSha comparisons) never see an uppercase form,
				// whatever path produced state.buildSha.
				if (/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(state.buildSha))
					state.buildSha = state.buildSha.toLowerCase();
				const insertMeta = db.query(`INSERT INTO meta (key, value) VALUES (?, ?)`);
				for (const [key, value] of Object.entries({
					buildSha: state.buildSha,
					builtAt: state.builtAt,
					model: state.model,
					chunkCount: String(state.chunkCount),
					docCount: String(state.docCount),
					source: state.source,
					reusedChunks: String(state.reusedChunks),
					embeddedChunks: String(state.embeddedChunks),
				})) {
					insertMeta.run(key, value);
				}
				// A full build IS generation 0 of the generations chain: record the
				// per-file inventory + provenance so an incremental apply can chain
				// onto this DB. Additive only - the legacy meta keys above and the
				// chunks/lexical layout are unchanged for existing consumers.
				if (
					deps.pinnedHeadText !== undefined &&
					deps.pinnedHeadPaths !== undefined &&
					!/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(state.buildSha)
				)
					throw new Error(
						`refusing to stamp kb_files/provenance for a HEAD-pinned build with empty/invalid buildSha ${JSON.stringify(state.buildSha)}; generation builds require a resolvable 40- or 64-hex HEAD`,
					);
				// F-16: only HEAD-pinned (generation) builds may stamp
				// kb_files/provenance as a chain head. An unpinned daemon
				// build with a normal 40-hex HEAD keeps its legacy meta
				// stamp only: reused embeddings may come from a different
				// builder/model and file hashes were never re-embedded, so
				// chaining an incremental apply onto it would trust
				// unvalidated hashes. Pinned builds already refused a
				// non-40-hex buildSha above.
				if (deps.pinnedHeadText !== undefined && deps.pinnedHeadPaths !== undefined) {
					for (const [path, hashes] of fileHashByPath) {
						// F-17: remote-only paths are stamped too (hash of the
						// indexed remote text): excluding them while indexing
						// their chunks wedges SUM(chunk_count) != COUNT(chunks)
						// and every later incremental apply. Colliding remote
						// paths were already HEAD-verified above.
						upsertKbFile(db, {
							path,
							contentHash: hashes.contentHash,
							chunkCount: perFileChunks.get(path)?.length ?? 0,
							headSha: state.buildSha,
						});
					}
					stampKbProvenance(db, {
						generation: 0,
						baseSha: state.buildSha,
						headSha: state.buildSha,
						builderVersion: KB_BUILDER_VERSION,
						generatedAt: state.builtAt,
					});
				}
				db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
				db.close();

				swapDbIntoPlace(dbPath, tmpDb, oldDb);
				writeFileSync(
					`${dbPath}.state.json`,
					`${JSON.stringify({ ...state, skipped: skipped.slice().sort() }, null, "\t")}\n`,
				);
				return {
					dbPath,
					state,
					chunkCount: state.chunkCount,
					docCount: state.docCount,
					reusedChunks,
					embeddedChunks,
					skipped: skipped.slice().sort(),
				};
			} catch (error) {
				try {
					db.close();
				} catch {
					// Already closed; still clean the temp DB below.
				}
				throw error;
			}
		} catch (error) {
			rmDb(tmpDb);
			throw error;
		}
	} finally {
		let lockIno: number | null = null;
		try {
			lockIno = fstatSync(lockFd).ino;
		} catch {
			// Still close below; without an inode, never unlink blindly.
		}
		try {
			closeSync(lockFd);
		} catch {
			// Already closed; still try to unlink below.
		}
		if (lockIno !== null) unlinkBuildLockIfInode(lockPath, lockIno);
		buildLocksHeldHere.delete(canonicalBuildLockPath(lockPath));
	}
}

/** Reads the build state written beside the DB (`<dbPath>.state.json`). */
export function readBuildState(dbPath: string): (BuildState & { skipped: string[] }) | null {
	try {
		const raw = readFileSync(`${resolve(dbPath)}.state.json`, "utf8");
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (
			typeof parsed.buildSha !== "string" ||
			typeof parsed.builtAt !== "string" ||
			typeof parsed.model !== "string" ||
			typeof parsed.chunkCount !== "number" ||
			typeof parsed.docCount !== "number" ||
			typeof parsed.source !== "string"
		) {
			return null;
		}
		return {
			buildSha: parsed.buildSha,
			builtAt: parsed.builtAt,
			model: parsed.model,
			chunkCount: parsed.chunkCount,
			docCount: parsed.docCount,
			source: parsed.source,
			reusedChunks: typeof parsed.reusedChunks === "number" ? parsed.reusedChunks : 0,
			embeddedChunks:
				typeof parsed.embeddedChunks === "number" ? parsed.embeddedChunks : parsed.chunkCount,
			skipped: Array.isArray(parsed.skipped)
				? parsed.skipped.filter((entry): entry is string => typeof entry === "string")
				: [],
		};
	} catch {
		return null;
	}
}
