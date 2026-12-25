// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Local knowledge-base lifecycle: sync generated wiki docs from a locally running kb
 * (OpenDeepWiki) into the local KB dir (default `<cwd>/.ultrathink/kb`), and report the
 * dir's state. The dir mirrors kb doc paths as markdown files, with an `index.md` at the
 * root and a `kb-state.json` describing the sync that produced it.
 *
 * kb API (no auth attributes on WikiService; a bearer token is sent only when
 * `ULTRATHINK_KB_TOKEN` is set):
 *   GET {base}/api/v1/wiki/{org}/{repo}/catalog        -> WikiCatalogResponse
 *   GET {base}/api/v1/wiki/{org}/{repo}/doc/{*path}    -> WikiDocResponse
 * JSON is camelCase (ASP.NET web defaults); PascalCase keys are accepted too.
 *
 * A sync is last-known-good and incremental: the fetch phase completes before ANY write
 * (a fetch failure leaves the existing KB dir byte-untouched), then only changed/new docs
 * are staged to a temp file in the same dir and renamed over their target, removed docs
 * are deleted, and `index.md`/`kb-state.json` are rewritten last. A `<dir>.lock` file (O_EXCL) serializes syncs.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { userConfigPath } from "../config.ts";
import type { Run } from "../ship/types.ts";

/** One repo entry of the multi-repo registry `kb-state.json` written by `syncAllKb`. */
export interface KbRepoState {
	repo: string;
	branch: string;
	/** Git HEAD of that repo at sync time, or "" when git was unavailable. */
	headSha: string;
	docCount: number;
}

/** The multi-repo registry shape at the KB root: total + per-repo entries, no top-level repo. */
export interface KbRegistryState {
	docCount: number;
	repos: KbRepoState[];
	/** Repos the last `syncAllKb` run could not sync; absent when all succeeded. */
	failed?: string[];
}

/** `kb-state.json` at the KB dir root: the sync that produced the dir. */
export interface KbState {
	repo: string;
	branch: string;
	/** Git HEAD at sync time, or "" when git was unavailable (never invented). */
	headSha: string;
	builtAt: string;
	/** Base URL the docs were fetched from. */
	source: string;
	docCount: number;
	/**
	 * Unified index build SHA (git HEAD at index-build time, or ""). Backfilled
	 * from `headSha` when reading pre-index state files; never invented.
	 */
	buildSha?: string;
	/** Embedding model id the unified index was built with, or "" when unknown/lexical-only. */
	embedModel?: string;
	/** Unified index chunk count; defaults to `docCount` when unknown. */
	chunkCount?: number;
	/**
	 * sha256 hex of each doc's content, keyed by localPath, written on sync so a later
	 * sync whose catalog carries matching per-doc hashes can skip content fetches for
	 * unchanged docs. Absent in state files written before incremental sync.
	 */
	docHashes?: { [key: string]: string };
	/**
	 * Per-repo entries when the state file is the `syncAllKb` multi-repo registry
	 * (top-level repo fields are then "" - never invented). Absent for single-repo syncs.
	 */
	repos?: KbRepoState[];
	/** Registry only: repos the last multi-repo sync could not sync. */
	failed?: string[];
}

/** Dir states: missing (no state file), empty (state but no docs), stale (HEAD moved), fresh. */
export type KbStatus = "fresh" | "stale" | "missing" | "empty";

export interface GitInfo {
	branch: string;
	headSha: string;
}

/** Minimal fetch seam: the subset of the fetch Response syncKb consumes. */
export type KbFetch = (
	url: string,
	init?: { headers?: Record<string, string> },
) => Promise<{ status: number; text: () => Promise<string> }>;

/** A catalog, doc, or JSON failure against the kb service. Never carries the token. */
export class KbFetchError extends Error {
	readonly status: number;
	readonly url: string;
	constructor(status: number, url: string, detail: string) {
		super(`kb fetch failed (HTTP ${status}) for ${url}: ${detail}`);
		this.name = "KbFetchError";
		this.status = status;
		this.url = url;
	}
}

/** Another sync holds `<dir>.lock`; the message names the holder recorded in the lock file. */
export class KbLockError extends Error {
	readonly lockPath: string;
	readonly holder: string;
	constructor(lockPath: string, holder: string) {
		super(
			`kb sync lock held by ${holder || "unknown holder"} (lock at ${lockPath}); ` +
				`if no sync is running, delete the lock file and retry`,
		);
		this.name = "KbLockError";
		this.lockPath = lockPath;
		this.holder = holder;
	}
}

/** A catalog doc path that cannot be mirrored safely (absolute, traversal, collision). */
export class KbPathError extends Error {
	constructor(path: string, reason: string) {
		super(`unsafe kb doc path ${JSON.stringify(path)}: ${reason}`);
		this.name = "KbPathError";
	}
}

const KB_STATE_FILE = "kb-state.json";
const KB_INDEX_FILE = "index.md";
export const DEFAULT_KB_BASE_URL = "http://localhost:5265";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_DOC_FETCH_CONCURRENCY = 4;

/** Shared multi-repo KB dir beside the user config: `join(dirname(userConfigPath(env)), "kb")`. */
function sharedKbDir(env: { [key: string]: string | undefined } = process.env): string {
	return join(dirname(userConfigPath(env)), "kb");
}

/**
 * The local KB dir: `--dir` flag > `ULTRATHINK_KB_DIR` > `knowledgeDir` (the merged
 * config's `hitl.knowledgeDir`, passed in by the caller) > an existing
 * per-repo `.ultrathink/kb` dir under cwd > the shared KB dir when it exists >
 * the per-repo default. Empty/whitespace explicit values fall through to the
 * next tier; relative values resolve against `cwd`.
 */
export function resolveKbDir(
	opts: {
		dir?: string;
		knowledgeDir?: string;
		env?: Record<string, string | undefined>;
		cwd?: string;
	} = {},
): string {
	const cwd = opts.cwd ?? process.cwd();
	const env = opts.env ?? process.env;
	const explicit = opts.dir?.trim() || env.ULTRATHINK_KB_DIR?.trim() || opts.knowledgeDir?.trim();
	if (explicit) return resolve(cwd, explicit);
	const local = resolve(cwd, join(".ultrathink", "kb"));
	if (existsSync(local)) return local;
	const shared = resolve(cwd, sharedKbDir(env));
	if (existsSync(shared)) return shared;
	return local;
}

/** Single-segment subdir for `org/name` inside a multi-repo KB root: `org--name`. */
export function kbRepoSubdir(repo: string): string {
	if (!REPO_PATTERN.test(repo)) throw new Error(`--repo must be org/name, got ${repo}`);
	const [org, name] = repo.split("/") as [string, string];
	return `${org}--${name}`;
}

/** Valid per-repo entries of a registry `repos` array; malformed entries are dropped. Null when absent/not an array. */
function parseRepoEntries(value: unknown): KbRepoState[] | null {
	if (!Array.isArray(value)) return null;
	const repos: KbRepoState[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const entry = item as { [key: string]: unknown };
		if (
			typeof entry.repo !== "string" ||
			typeof entry.branch !== "string" ||
			typeof entry.headSha !== "string" ||
			typeof entry.docCount !== "number" ||
			!Number.isFinite(entry.docCount)
		)
			continue;
		repos.push({
			repo: entry.repo,
			branch: entry.branch,
			headSha: entry.headSha,
			docCount: entry.docCount,
		});
	}
	return repos;
}

/** The registry view of a parsed state file; null when it carries no `repos` array. */
function parseRegistry(parsed: { [key: string]: unknown }): KbRegistryState | null {
	const repos = parseRepoEntries(parsed.repos);
	if (repos === null) return null;
	const docCount =
		typeof parsed.docCount === "number" && Number.isFinite(parsed.docCount)
			? parsed.docCount
			: repos.reduce((total, entry) => total + entry.docCount, 0);
	const failed = Array.isArray(parsed.failed)
		? parsed.failed.filter((repo): repo is string => typeof repo === "string" && repo.trim() !== "")
		: [];
	return { docCount, repos, ...(failed.length > 0 ? { failed } : {}) };
}

/**
 * Parses the multi-repo registry `kb-state.json` (`syncAllKb` shape); null when
 * absent, unparsable, or not a registry file. Never throws.
 */
export function readRegistryState(dir: string): KbRegistryState | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dir, KB_STATE_FILE), "utf8")) as unknown;
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	return parseRegistry(parsed as { [key: string]: unknown });
}

/** Parses `kb-state.json` (single-repo or multi-repo registry); null when absent or unusable. */
export function readState(dir: string): KbState | null {
	let raw: string;
	try {
		raw = readFileSync(join(dir, KB_STATE_FILE), "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const repos = parseRepoEntries(parsed.repos);
		if (
			typeof parsed.repo !== "string" ||
			typeof parsed.branch !== "string" ||
			typeof parsed.headSha !== "string" ||
			typeof parsed.builtAt !== "string" ||
			typeof parsed.source !== "string" ||
			typeof parsed.docCount !== "number"
		) {
			// Multi-repo registry file: no top-level repo fields, only docCount + repos.
			// Adapt it (empty strings, never invented) so callers see a usable state.
			const registry = parseRegistry(parsed);
			if (registry === null) return null;
			return {
				repo: "",
				branch: "",
				headSha: "",
				builtAt: "",
				source: "",
				docCount: registry.docCount,
				buildSha: "",
				embedModel: "",
				chunkCount: registry.docCount,
				repos: registry.repos,
				...(registry.failed !== undefined ? { failed: registry.failed } : {}),
			};
		}
		// New provenance fields are optional: pre-index state files predate them.
		// `buildSha` backfills from `headSha` so disclosure keeps working; a wrong
		// type never fails the read, it falls back to the default.
		const buildSha = typeof parsed.buildSha === "string" ? parsed.buildSha : parsed.headSha;
		const embedModel = typeof parsed.embedModel === "string" ? parsed.embedModel : "";
		const chunkCount =
			typeof parsed.chunkCount === "number" && Number.isFinite(parsed.chunkCount)
				? parsed.chunkCount
				: parsed.docCount;
		const docHashes: { [key: string]: string } = {};
		const docHashesRecord = asRecord(parsed.docHashes);
		if (docHashesRecord !== null) {
			for (const [key, value] of Object.entries(docHashesRecord)) {
				if (typeof value === "string") docHashes[key] = value;
			}
		}
		return {
			repo: parsed.repo,
			branch: parsed.branch,
			headSha: parsed.headSha,
			builtAt: parsed.builtAt,
			source: parsed.source,
			docCount: parsed.docCount,
			buildSha,
			embedModel,
			chunkCount,
			...(Object.keys(docHashes).length > 0 ? { docHashes } : {}),
			...(repos !== null ? { repos } : {}),
		};
	} catch {
		return null;
	}
}

/** Relative markdown doc paths under `dir`, excluding the generated root index. Sorted. */
export function listLocalDocs(dir: string): string[] {
	const docs: string[] = [];
	const walk = (current: string, prefix: string): void => {
		try {
			for (const entry of readdirSync(current, { withFileTypes: true })) {
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isDirectory()) walk(join(current, entry.name), rel);
				else if (entry.isFile() && entry.name.endsWith(".md") && rel !== KB_INDEX_FILE)
					docs.push(rel);
			}
		} catch {
			return;
		}
	};
	walk(dir, "");
	return docs.sort();
}

/**
 * The dir's status against `git` (null when git is unavailable, in which case a
 * populated dir cannot be proven fresh and reports stale).
 */
export function computeStatus(dir: string, git: GitInfo | null): KbStatus {
	const state = readState(dir);
	if (state === null) return "missing";
	if (listLocalDocs(dir).length === 0) return "empty";
	if (state.repos !== undefined) {
		// Multi-repo registry: stale while any repo failed to sync, else fresh
		// when HEAD matches any synced repo entry.
		if (state.failed !== undefined && state.failed.length > 0) return "stale";
		if (git === null || git.headSha === "") return "stale";
		if (state.headSha !== "" && state.headSha === git.headSha) return "fresh";
		return state.repos.some((entry) => entry.headSha !== "" && entry.headSha === git.headSha)
			? "fresh"
			: "stale";
	}
	if (git === null || git.headSha === "" || state.headSha === "") return "stale";
	return state.headSha === git.headSha ? "fresh" : "stale";
}

/** Current branch + HEAD sha via the injected runner; null when git cannot answer. Never throws. */
export function readGitInfo(run: Run, cwd?: string): GitInfo | null {
	try {
		const sha = run(["git", "rev-parse", "HEAD"], { cwd });
		if (sha.exitCode !== 0) return null;
		const headSha = sha.stdout.trim();
		if (headSha === "") return null;
		const branchRun = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd });
		const branch =
			branchRun.exitCode === 0 && branchRun.stdout.trim() !== ""
				? branchRun.stdout.trim()
				: "unknown";
		return { branch, headSha };
	} catch {
		return null;
	}
}

interface CatalogEntry {
	title: string;
	/** Catalog path as served by kb (used for the doc GET). */
	path: string;
	/** Safe relative markdown path inside the KB dir. */
	localPath: string;
	/** Optional per-doc content hash (sha256 hex) served by the catalog, when present. */
	hash?: string;
}

function field(obj: Record<string, unknown>, camel: string, pascal: string): unknown {
	return camel in obj ? obj[camel] : obj[pascal];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/**
 * Validates a catalog path and returns the local markdown path: relative, `/`-separated,
 * no empty/`.`/`..` segments, `.md` suffix enforced (appended when absent). Throws KbPathError.
 */
export function localDocPath(path: string): string {
	if (typeof path !== "string" || path.trim() === "")
		throw new KbPathError(String(path), "path is empty");
	const trimmed = path.trim();
	if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed))
		throw new KbPathError(path, "path must be relative");
	if (trimmed.includes("\\")) throw new KbPathError(path, "path must use '/' separators");
	if (/[\0-\x1f\x7f]/.test(trimmed))
		throw new KbPathError(path, "path contains control characters");
	const segments = trimmed.split("/");
	for (const segment of segments) {
		if (segment === "") throw new KbPathError(path, "path contains an empty segment");
		if (segment === ".") throw new KbPathError(path, "path contains a '.' segment");
		if (segment === "..") throw new KbPathError(path, "path contains a '..' segment");
	}
	const local = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
	if (local === KB_INDEX_FILE)
		throw new KbPathError(path, `path collides with the generated ${KB_INDEX_FILE}`);
	return local;
}

/** Flattens the catalog tree to its content leaves, validating every local path up front. */
function flattenCatalog(items: unknown, url: string, status: number): CatalogEntry[] {
	if (!Array.isArray(items)) throw new KbFetchError(status, url, "catalog items is not an array");
	const entries: CatalogEntry[] = [];
	const seen = new Set<string>();
	const visit = (nodes: unknown[]): void => {
		for (const node of nodes) {
			const record = asRecord(node);
			if (record === null) throw new KbFetchError(status, url, "catalog item is not an object");
			const childrenRaw = field(record, "children", "Children");
			const children = Array.isArray(childrenRaw) ? childrenRaw : [];
			const hasContent = field(record, "hasContent", "HasContent");
			const isContentLeaf = children.length === 0 && hasContent !== false;
			if (isContentLeaf) {
				const pathValue = field(record, "path", "Path");
				if (typeof pathValue !== "string")
					throw new KbFetchError(status, url, "catalog item path is not a string");
				const localPath = localDocPath(pathValue);
				if (seen.has(localPath))
					throw new KbPathError(pathValue, `duplicate local doc path ${localPath}`);
				seen.add(localPath);
				const titleValue = field(record, "title", "Title");
				const hashValue = field(record, "hash", "Hash");
				entries.push({
					title: typeof titleValue === "string" ? titleValue : pathValue,
					path: pathValue,
					localPath,
					...(typeof hashValue === "string" && hashValue !== "" ? { hash: hashValue } : {}),
				});
			}
			if (children.length > 0) visit(children);
		}
	};
	visit(items);
	return entries;
}

async function fetchJson(
	fetchFn: KbFetch,
	url: string,
	token: string | undefined,
): Promise<{ data: Record<string, unknown>; status: number }> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (token) headers.authorization = `Bearer ${token}`;
	let response: { status: number; text: () => Promise<string> };
	try {
		response = await fetchFn(url, { headers });
	} catch (error) {
		// Deliberately do not echo request headers; the URL never carries the token.
		let detail =
			error instanceof Error
				? (error.message.split("\n")[0]?.slice(0, 200) ?? "")
				: "request failed";
		if (token) detail = detail.split(token).join("***");
		throw new KbFetchError(0, url, detail);
	}
	let text: string;
	try {
		text = await response.text();
	} catch {
		throw new KbFetchError(response.status, url, "could not read response body");
	}
	if (response.status < 200 || response.status >= 300)
		throw new KbFetchError(response.status, url, "kb service returned a non-2xx status");
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new KbFetchError(response.status, url, "response is not valid JSON");
	}
	const record = asRecord(data);
	if (record === null)
		throw new KbFetchError(response.status, url, "response JSON is not an object");
	return { data: record, status: response.status };
}

function sha256Hex(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** True when the stored doc hashes exactly match the freshly computed ones. */
function hashesEqual(
	a: { [key: string]: string } | undefined,
	b: { [key: string]: string },
): boolean {
	if (a === undefined) return false;
	const aKeys = Object.keys(a);
	if (aKeys.length !== Object.keys(b).length) return false;
	return aKeys.every((key) => a[key] === b[key]);
}

async function mapBounded<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index] as T);
		}
	});
	await Promise.all(workers);
	return results;
}

/**
 * The routing table the local-knowledge reader parses: one
 * `- <description> -> [\`<path>\`](<path>)` line per doc, in catalog order, where the
 * path is the exact relative file written. A blank title derives its description from
 * the path (basename without `.md`, `-`/`_` as spaces) so no line routes on nothing.
 */
function renderIndex(repo: string, entries: CatalogEntry[]): string {
	const lines = [`# Knowledge Base - ${repo}`, ""];
	for (const entry of entries) {
		const derived =
			entry.localPath.split("/").pop()?.replace(/\.md$/, "").replace(/[-_]+/g, " ").trim() ?? "";
		const description =
			entry.title.replace(/\s+/g, " ").replace(/->/g, " ").trim() || derived || entry.localPath;
		lines.push(`- ${description} -> [\`${entry.localPath}\`](${entry.localPath})`);
	}
	return `${lines.join("\n")}\n`;
}
export interface SyncKbDeps {
	fetch: KbFetch;
	/** Injected git runner (ship-style, never throws); used unless `git` is given. */
	run?: Run;
	/** Pre-read git info; when set (even null via `gitProvided` callers pass undefined to defer to `run`). */
	git?: GitInfo | null;
	dir: string;
	baseUrl: string;
	/** `org/name`. */
	repo: string;
	/** Branch recorded in state; defaults to the current git branch or "unknown". kb serves its default branch. */
	branch?: string;
	/**
	 * Unified index provenance to record in `kb-state.json` alongside the docs
	 * sync (phase 184): the index builder's build SHA, embedding model id and
	 * chunk count. Defaults track the docs sync itself (`buildSha` = `headSha`,
	 * `chunkCount` = fetched entry count, `embedModel` = ""). The fast path
	 * compares these too, so a provenance change rewrites state.
	 */
	index?: { buildSha?: string; embedModel?: string; chunkCount?: number };
	cwd?: string;
	env?: Record<string, string | undefined>;
	now?: () => Date;
	pid?: number;
}

export interface SyncKbResult {
	dir: string;
	state: KbState;
	docCount: number;
	/** Local markdown paths written (or already present, when alreadyCurrent). */
	docs: string[];
	/** True when the existing dir already matched HEAD + fetched doc hashes; nothing was rewritten. */
	alreadyCurrent: boolean;
	/** Local paths actually written this sync (changed or new); empty when alreadyCurrent. */
	changedDocs: string[];
	/** Local paths deleted this sync: written by an earlier sync, no longer in the catalog. */
	removedDocs: string[];
}

/** Held around every write of a multi-repo registry, so a clear cannot overwrite a newer one. */
const REGISTRY_LOCK_FILE = ".registry.lock";

/** The holder only reads and writes one small file, so a lock this old was left by a dead process. */
const REGISTRY_LOCK_STALE_MS = 30_000;

/** Takes the registry lock and returns its release; null while another process holds it. */
function acquireRegistryLock(baseDir: string): (() => void) | null {
	const lockPath = join(baseDir, REGISTRY_LOCK_FILE);
	try {
		closeSync(openSync(lockPath, "wx"));
	} catch {
		try {
			// Cleared for the next attempt.
			if (Date.now() - statSync(lockPath).mtimeMs > REGISTRY_LOCK_STALE_MS)
				rmSync(lockPath, { force: true });
		} catch {
			// Released between the two calls.
		}
		return null;
	}
	return () => rmSync(lockPath, { force: true });
}

/**
 * Clear `repo` from the parent multi-repo registry's `failed` after a
 * successful single-repo sync. Only mutates the parent when `dir` is the
 * registry's expected subdir for `repo` (`<parent>/org--name`) AND the
 * parent's `failed` list names `repo` (basename equality alone does not
 * prove ownership - an unrelated registry may share the leaf name).
 * Missing/corrupt/non-registry parents are a no-op. Membership
 * uses the same trimmed-string rule as `parseRegistry` (which drives
 * `computeStatus` staleness) and does not require a parseable `repos`
 * array, so a shape-different registry cannot leave `failed` stale forever.
 * Best-effort: a held lock or a write failure never fails an already-completed
 * sync (its own state is already written); the next successful sync retries.
 */
function clearParentRegistryFailed(dir: string, repo: string): void {
	let expected: string;
	try {
		expected = kbRepoSubdir(repo);
	} catch {
		return;
	}
	// Case-insensitive file systems keep whichever spelling the dir was made with.
	if (basename(dir).toLowerCase() !== expected.toLowerCase()) return;
	const registryPath = join(dirname(dir), KB_STATE_FILE);
	if (!existsSync(registryPath)) return;
	const release = acquireRegistryLock(dirname(dir));
	if (release === null) return;
	try {
		removeRegistryFailure(registryPath, repo);
	} finally {
		release();
	}
}

/** The read-modify-write of `clearParentRegistryFailed`; the caller holds the registry lock. */
function removeRegistryFailure(registryPath: string, repo: string): void {
	let parsed: Record<string, unknown> | null;
	try {
		parsed = asRecord(JSON.parse(readFileSync(registryPath, "utf8")) as unknown);
	} catch {
		return;
	}
	if (parsed === null || !Array.isArray(parsed.failed)) return;
	// Same entry rule as `parseRegistry`, so junk entries are dropped too.
	const failed = parsed.failed.filter(
		(entry): entry is string => typeof entry === "string" && entry.trim() !== "",
	);
	const remaining = failed.filter((entry) => entry.trim() !== repo);
	if (remaining.length === failed.length) return;
	if (remaining.length === 0) delete parsed.failed;
	else parsed.failed = remaining;
	try {
		writeFileAtomically(registryPath, `${JSON.stringify(parsed, null, "\t")}\n`);
	} catch {
		// Best-effort clear (see header): never fail a completed sync for it.
	}
}

/**
 * Fetches the catalog + docs for `repo` from kb at `baseUrl` and mirrors them into `dir`.
 * See the module header for the atomic/last-known-good guarantees.
 */
export async function syncKb(deps: SyncKbDeps): Promise<SyncKbResult> {
	if (!REPO_PATTERN.test(deps.repo)) throw new Error(`--repo must be org/name, got ${deps.repo}`);
	const dir = resolve(deps.dir);
	const baseUrl = deps.baseUrl.replace(/\/+$/, "");
	const env = deps.env ?? process.env;
	const token = env.ULTRATHINK_KB_TOKEN || undefined;
	const now = deps.now ?? (() => new Date());
	const pid = deps.pid ?? process.pid;
	const [org, name] = deps.repo.split("/") as [string, string];

	const dirPreexisted = existsSync(dir);
	mkdirSync(dir, { recursive: true });
	const lockPath = join(dir, ".sync.lock");
	let lockFd: number;
	try {
		lockFd = openSync(lockPath, "wx");
	} catch (error) {
		const errnoCode = error instanceof Error && "code" in error ? error.code : undefined;
		if (errnoCode === "EEXIST") {
			let holder = "";
			try {
				holder = readFileSync(lockPath, "utf8").trim().replace(/\s+/g, " ");
			} catch {
				holder = "";
			}
			throw new KbLockError(lockPath, holder.slice(0, 200));
		}
		throw error;
	}
	try {
		writeSync(lockFd, `pid=${pid} startedAt=${now().toISOString()}\n`);
	} catch {
		// Lock is held regardless; holder info is best-effort.
	}

	try {
		const git =
			deps.git !== undefined ? deps.git : deps.run ? readGitInfo(deps.run, deps.cwd) : null;
		const headSha = git?.headSha ?? "";
		const branch = deps.branch ?? git?.branch ?? "unknown";

		const catalogUrl = `${baseUrl}/api/v1/wiki/${encodeURIComponent(org)}/${encodeURIComponent(name)}/catalog`;
		const catalog = await fetchJson(deps.fetch, catalogUrl, token);
		const entries = flattenCatalog(
			field(catalog.data, "items", "Items"),
			catalogUrl,
			catalog.status,
		);
		if (entries.length === 0)
			throw new KbFetchError(catalog.status, catalogUrl, "catalog contains no documents");

		const existingState = readState(dir);
		const contents = await mapBounded(entries, MAX_DOC_FETCH_CONCURRENCY, async (entry) => {
			// Catalog-hash skip: the stored doc hash and the local file bytes both match
			// the catalog hash, so the doc content is already on disk (null marker) and
			// no content GET is issued for this entry.
			if (entry.hash !== undefined && existingState?.docHashes?.[entry.localPath] === entry.hash) {
				try {
					const onDisk = readFileSync(join(dir, ...entry.localPath.split("/")), "utf8");
					if (sha256Hex(onDisk) === entry.hash) return null;
				} catch {
					// Unreadable local copy: fall through and fetch.
				}
			}
			const docUrl =
				`${baseUrl}/api/v1/wiki/${encodeURIComponent(org)}/${encodeURIComponent(name)}` +
				`/doc/${entry.path
					.replace(/^\/+|\/+$/g, "")
					.split("/")
					.map(encodeURIComponent)
					.join("/")}`;
			const doc = await fetchJson(deps.fetch, docUrl, token);
			const content = field(doc.data, "content", "Content");
			if (typeof content !== "string")
				throw new KbFetchError(doc.status, docUrl, "doc content is not a string");
			return content;
		});

		// Incremental write phase: the fetch phase above completed before ANY write, so a
		// fetch failure wrote nothing. A doc is changed when fetched content differs from
		// the bytes on disk (hash-skipped docs carry a null marker and are never rewritten);
		// local docs the catalog no longer lists are removed. index.md and kb-state.json are
		// rewritten only when something changed or was removed, the state identity moved,
		// the stored doc hashes differ, or index.md itself differs (format self-heal).
		const indexContent = renderIndex(deps.repo, entries);
		const wantBuildSha = deps.index?.buildSha ?? headSha;
		const wantEmbedModel = deps.index?.embedModel ?? "";
		const wantChunkCount = deps.index?.chunkCount ?? entries.length;
		const newDocHashes: { [key: string]: string } = {};
		entries.forEach((entry, i) => {
			const content = contents[i] as string | null;
			newDocHashes[entry.localPath] =
				content !== null ? sha256Hex(content) : (entry.hash as string);
		});
		const identityMatches =
			existingState !== null &&
			existingState.repo === deps.repo &&
			existingState.branch === branch &&
			existingState.headSha === headSha &&
			existingState.source === baseUrl &&
			existingState.docCount === entries.length &&
			(existingState.buildSha ?? existingState.headSha) === wantBuildSha &&
			(existingState.embedModel ?? "") === wantEmbedModel &&
			(existingState.chunkCount ?? existingState.docCount) === wantChunkCount;
		const changed: { entry: CatalogEntry; content: string }[] = [];
		entries.forEach((entry, i) => {
			const content = contents[i] as string | null;
			if (content === null) return;
			let onDisk: string | null = null;
			try {
				onDisk = readFileSync(join(dir, ...entry.localPath.split("/")), "utf8");
			} catch {
				onDisk = null;
			}
			if (onDisk !== content) changed.push({ entry, content });
		});
		const newLocalPaths = new Set(entries.map((entry) => entry.localPath));
		let previousIndex: string | null = null;
		try {
			previousIndex = readFileSync(join(dir, KB_INDEX_FILE), "utf8");
		} catch {
			previousIndex = null;
		}
		const indexDiffers = previousIndex !== indexContent;
		// Only docs a previous sync wrote are ours to delete (hand-written markdown in a
		// shared dir must survive). A single-repo state from before `docHashes` recorded
		// them only as the links `renderIndex` wrote to index.md.
		const owned = new Set<string>();
		if (existingState !== null && existingState.repos === undefined) {
			if (existingState.docHashes !== undefined) {
				for (const rel of Object.keys(existingState.docHashes)) owned.add(rel);
			} else {
				// Trusted only while every line is still as `renderIndex` wrote it for this repo.
				const [header, ...lines] = (previousIndex ?? "").split("\n");
				const links = lines
					.filter((line) => line !== "")
					.map((line) => /^- .* -> \[`([^`]+)`\]\(\1\)$/.exec(line)?.[1]);
				if (
					header === `# Knowledge Base - ${existingState.repo}` &&
					links.every((link) => link !== undefined)
				)
					for (const link of links) owned.add(link);
			}
		}
		const removedDocs = listLocalDocs(dir).filter(
			(rel) => !newLocalPaths.has(rel) && owned.has(rel),
		);
		if (
			identityMatches &&
			existingState !== null &&
			hashesEqual(existingState.docHashes, newDocHashes) &&
			changed.length === 0 &&
			removedDocs.length === 0 &&
			!indexDiffers
		) {
			clearParentRegistryFailed(dir, deps.repo);
			return {
				dir,
				state: existingState,
				docCount: entries.length,
				docs: entries.map((entry) => entry.localPath),
				alreadyCurrent: true,
				changedDocs: [],
				removedDocs: [],
			};
		}

		for (const changedDoc of changed) {
			writeFileAtomically(join(dir, ...changedDoc.entry.localPath.split("/")), changedDoc.content);
		}
		for (const rel of removedDocs) {
			rmSync(join(dir, ...rel.split("/")), { force: true });
			const parentParts = rel.split("/").slice(0, -1);
			while (parentParts.length > 0) {
				try {
					rmdirSync(join(dir, ...parentParts));
				} catch {
					break;
				}
				parentParts.pop();
			}
		}
		const state: KbState = {
			repo: deps.repo,
			branch,
			headSha,
			builtAt: now().toISOString(),
			source: baseUrl,
			docCount: entries.length,
			buildSha: wantBuildSha,
			embedModel: wantEmbedModel,
			chunkCount: wantChunkCount,
			docHashes: newDocHashes,
		};
		writeFileAtomically(join(dir, KB_INDEX_FILE), indexContent);
		writeFileAtomically(join(dir, KB_STATE_FILE), `${JSON.stringify(state, null, "\t")}\n`);
		// A successful single-repo sync clears this repo from a parent multi-repo
		// registry's `failed` list, so computeStatus does not stay stale forever.
		clearParentRegistryFailed(dir, deps.repo);
		return {
			dir,
			state,
			docCount: entries.length,
			docs: entries.map((entry) => entry.localPath),
			alreadyCurrent: false,
			changedDocs: changed.map((changedDoc) => changedDoc.entry.localPath),
			removedDocs,
		};
	} catch (error) {
		// A failed sync must write nothing new: remove the dir we created up front.
		if (!dirPreexisted) rmSync(dir, { recursive: true, force: true });
		throw error;
	} finally {
		try {
			closeSync(lockFd);
		} catch {
			// Already closed; still try to unlink below.
		}
		rmSync(lockPath, { force: true });
	}
}

/** Atomic-ish root-file write for the merged index/state: tmp file + rename in the same dir. */
function writeFileAtomically(target: string, content: string): void {
	mkdirSync(dirname(target), { recursive: true });
	const tmpTarget = `${target}.tmp-${process.pid}`;
	try {
		writeFileSync(tmpTarget, content);
		renameSync(tmpTarget, target);
	} catch (error) {
		rmSync(tmpTarget, { force: true });
		throw error;
	}
}

/** Writes `content` to `target` only when it differs from what is already there. */
function writeFileIfChanged(target: string, content: string): void {
	try {
		if (readFileSync(target, "utf8") === content) return;
	} catch {
		// Missing or unreadable target: write it.
	}
	writeFileAtomically(target, content);
}

/** SyncKbDeps minus `repo`, plus the repo list (and a default branch). */
export interface SyncAllKbDeps {
	fetch: KbFetch;
	run?: Run;
	git?: GitInfo | null;
	dir: string;
	baseUrl: string;
	/** Default branch for repos that carry none; per-repo branch wins. */
	branch?: string;
	index?: { buildSha?: string; embedModel?: string; chunkCount?: number };
	cwd?: string;
	env?: { [key: string]: string | undefined };
	now?: () => Date;
	pid?: number;
	repos: { repo: string; branch?: string }[];
}

export interface SyncAllKbResult {
	dir: string;
	synced: {
		repo: string;
		dir: string;
		docCount: number;
		changedDocs: string[];
		removedDocs: string[];
		alreadyCurrent: boolean;
	}[];
	failed: { repo: string; error: string }[];
	docCount: number;
}

/**
 * Syncs every repo into its own subdir of the KB root, then writes the merged
 * root index.md (paths prefixed with the subdir) and a multi-repo root
 * kb-state.json (no top-level repo/headSha: the reader treats absence as
 * multi-repo). A failed repo is recorded and never aborts the rest.
 *
 * Last-known-good at the root too: a requested repo that fails keeps its
 * prior registry entry and merged-index section (its subdir docs stay on
 * disk), and when every repo fails the root files are left byte-untouched
 * rather than overwritten with an empty registry.
 */
export async function syncAllKb(deps: SyncAllKbDeps) {
	const baseDir = resolve(deps.dir);
	const { repos: rawRepos, branch: defaultBranch, ...rest } = deps;
	const seenRepoNames = new Set<string>();
	const repos: SyncAllKbDeps["repos"] = [];
	for (const entry of rawRepos) {
		if (seenRepoNames.has(entry.repo)) continue;
		seenRepoNames.add(entry.repo);
		repos.push(entry);
	}
	const priorByRepo = new Map(
		(readRegistryState(baseDir)?.repos ?? []).map((entry) => [entry.repo, entry]),
	);
	const synced: SyncAllKbResult["synced"] = [];
	const failed: SyncAllKbResult["failed"] = [];
	const successes: {
		repo: string;
		subdir: string;
		branch: string;
		headSha: string;
		docCount: number;
	}[] = [];
	for (const entry of repos) {
		try {
			const subdir = kbRepoSubdir(entry.repo);
			const result = await syncKb({
				...rest,
				dir: join(baseDir, subdir),
				repo: entry.repo,
				branch: entry.branch ?? defaultBranch,
			});
			synced.push({
				repo: entry.repo,
				dir: result.dir,
				docCount: result.docCount,
				changedDocs: result.changedDocs,
				removedDocs: result.removedDocs,
				alreadyCurrent: result.alreadyCurrent,
			});
			successes.push({
				repo: entry.repo,
				subdir,
				branch: result.state.branch,
				headSha: result.state.headSha,
				docCount: result.docCount,
			});
		} catch (error) {
			failed.push({
				repo: entry.repo,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (successes.length === 0) {
		// Every repo failed (or none was requested): leave the last-known-good
		// root index and registry byte-untouched instead of writing an empty one.
		return { dir: baseDir, synced, failed, docCount: readRegistryState(baseDir)?.docCount ?? 0 };
	}
	// Retained entries, in manifest order: fresh successes, plus prior entries
	// for failed repos whose docs remain on disk in their subdirs.
	const successByRepo = new Map(successes.map((success) => [success.repo, success]));
	const retained: typeof successes = [];
	for (const entry of repos) {
		const success = successByRepo.get(entry.repo);
		if (success !== undefined) {
			retained.push(success);
			continue;
		}
		const priorEntry = priorByRepo.get(entry.repo);
		if (priorEntry === undefined) continue;
		let subdir: string;
		try {
			subdir = kbRepoSubdir(entry.repo);
		} catch {
			continue;
		}
		retained.push({
			repo: entry.repo,
			subdir,
			branch: priorEntry.branch,
			headSha: priorEntry.headSha,
			docCount: priorEntry.docCount,
		});
	}
	// Remove per-repo subdirs for repos removed from the manifest: knowledge
	// lookup scans all on-disk markdown, so an orphaned subdir would keep
	// influencing results after its repo leaves the manifest. Covers both
	// prior-registry entries and orphaned on-disk `org--name` subdirs not
	// retained (failed repos still in the manifest are retained above and kept).
	const retainedSubdirs = new Set(retained.map((success) => success.subdir));
	const requestedRepos = new Set(repos.map((entry) => entry.repo));
	const orphanSubdirs = new Set<string>();
	for (const repo of priorByRepo.keys()) {
		if (requestedRepos.has(repo)) continue;
		try {
			orphanSubdirs.add(kbRepoSubdir(repo));
		} catch {
			// Unmappable repo name: nothing to prune for it. The catch is
			// the loop body's last statement, so the continue is a provable
			// no-op - restored verbatim in landing 6 so the control flow
			// reads exactly as it executes (cycle findings F-3/F-15 claimed
			// the fall-through changed behaviour; it cannot, and the
			// explicit continue makes that visible at the site).
			// biome-ignore lint/complexity/noUselessContinue: deliberate - see above
			continue;
		}
	}
	try {
		for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (!/^[A-Za-z0-9_.-]+--[A-Za-z0-9_.-]+$/.test(entry.name)) continue;
			if (retainedSubdirs.has(entry.name)) continue;
			// Without a state file it is not a dir a sync created.
			if (!existsSync(join(baseDir, entry.name, KB_STATE_FILE))) continue;
			orphanSubdirs.add(entry.name);
		}
	} catch {
		// Unreadable root: prior-registry orphans above are still pruned.
	}
	for (const subdir of orphanSubdirs) {
		rmSync(join(baseDir, subdir), { recursive: true, force: true });
	}
	const indexLines = ["# Knowledge Base", ""];
	for (const success of retained) {
		indexLines.push(`## ${success.repo} (${success.docCount} docs)`, "");
		let subIndex = "";
		try {
			subIndex = readFileSync(join(baseDir, success.subdir, KB_INDEX_FILE), "utf8");
		} catch {
			// Retained subdir index unreadable: keep the section header alone.
		}
		for (const line of subIndex.split("\n")) {
			if (line.startsWith("# Knowledge Base -") || line.trim() === "") continue;
			const match = /^- (.*) -> \[`([^`]+)`]\(([^)]+)\)$/.exec(line.trim());
			if (match === null) {
				indexLines.push(line);
				continue;
			}
			const prefixed = `${success.subdir}/${match[2] as string}`;
			indexLines.push(`- ${match[1] as string} -> [\`${prefixed}\`](${prefixed})`);
		}
		indexLines.push("");
	}
	const docCount = retained.reduce((total, success) => total + success.docCount, 0);
	const mergedIndex = `${indexLines.join("\n").trimEnd()}\n`;
	const registryState = `${JSON.stringify(
		{
			docCount,
			repos: retained.map((success) => ({
				repo: success.repo,
				branch: success.branch,
				headSha: success.headSha,
				docCount: success.docCount,
			})),
			...(failed.length > 0 ? { failed: failed.map((entry) => entry.repo) } : {}),
		},
		null,
		"\t",
	)}\n`;
	writeFileIfChanged(join(baseDir, KB_INDEX_FILE), mergedIndex);
	// A clear holds the lock for one small read and write; wait it out.
	let release = acquireRegistryLock(baseDir);
	for (let attempt = 0; release === null && attempt < 50; attempt += 1) {
		await Bun.sleep(20);
		release = acquireRegistryLock(baseDir);
	}
	if (release === null) throw new KbLockError(join(baseDir, REGISTRY_LOCK_FILE), "");
	try {
		writeFileIfChanged(join(baseDir, KB_STATE_FILE), registryState);
	} finally {
		release();
	}
	return { dir: baseDir, synced, failed, docCount };
}

/**
 * Unified index dimension (phase 184, ADR-0024). The four `KbStatus` meanings
 * are byte-compatible and unchanged (`fresh`/`stale`/`missing`/`empty` still
 * describe the docs tree against git only); this dimension describes the
 * sqlite index artifact beside it. Best-effort staleness: surfaces disclose,
 * never gate.
 */

/** Unified index sqlite file inside the KB dir. */
const UNIFIED_INDEX_DB_FILE = "index.db";

/** Sidecar the phase-183 builder writes beside the DB (`<dbPath>.state.json`). */
const UNIFIED_INDEX_STATE_SUFFIX = ".state.json";

/** `builtAt` older than this makes a present index `stale` (time leg). */
export const INDEX_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Index artifact states: present (usable), missing (no state or DB), stale (SHA moved or too old). */
export type KbIndexStatus = "present" | "missing" | "stale";

/** Provenance the unified index builder records; `model` mirrors `BuildState.model`. */
export interface KbIndexProvenance {
	buildSha: string;
	builtAt: string;
	embedModel: string;
	chunkCount: number;
	docCount: number;
	source: string;
}

/** Absolute path of the unified index DB for a KB dir. */
export function indexDbPath(dir: string): string {
	return join(resolve(dir), UNIFIED_INDEX_DB_FILE);
}

/**
 * Reads the unified index provenance (`<dir>/index.db.state.json`, the shape
 * `readBuildState` in `./code-index.ts` validates). Null when absent or unusable.
 * Pure fs+JSON: no sqlite open, so status stays cheap and never corrupts the DB.
 */
export function readIndexState(dir: string): (KbIndexProvenance & { skipped: string[] }) | null {
	let raw: string;
	try {
		raw = readFileSync(`${indexDbPath(dir)}${UNIFIED_INDEX_STATE_SUFFIX}`, "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		// `model` is the builder's key; `embedModel` is accepted for forward compatibility.
		const model = typeof parsed.model === "string" ? parsed.model : parsed.embedModel;
		if (
			typeof parsed.buildSha !== "string" ||
			typeof parsed.builtAt !== "string" ||
			typeof model !== "string" ||
			typeof parsed.chunkCount !== "number" ||
			typeof parsed.docCount !== "number" ||
			typeof parsed.source !== "string"
		)
			return null;
		return {
			buildSha: parsed.buildSha,
			builtAt: parsed.builtAt,
			embedModel: model,
			chunkCount: parsed.chunkCount,
			docCount: parsed.docCount,
			source: parsed.source,
			skipped: Array.isArray(parsed.skipped)
				? parsed.skipped.filter((entry): entry is string => typeof entry === "string")
				: [],
		};
	} catch {
		return null;
	}
}

/**
 * The index dimension against `git` (null when git is unavailable) and `now`.
 * `missing` when the DB or its sidecar is absent/unusable; `stale` when the
 * serving build SHA differs from HEAD (both known) or `builtAt` is older than
 * `INDEX_STALE_AFTER_MS`; otherwise `present`. Never throws.
 */
export function computeIndexStatus(
	dir: string,
	git: GitInfo | null,
	now: () => Date = () => new Date(),
): KbIndexStatus {
	try {
		if (!existsSync(indexDbPath(dir))) return "missing";
		const state = readIndexState(dir);
		if (state === null) return "missing";
		if (
			git !== null &&
			git.headSha !== "" &&
			state.buildSha !== "" &&
			git.headSha !== state.buildSha
		)
			return "stale";
		const builtMs = Date.parse(state.builtAt);
		if (!Number.isNaN(builtMs) && now().getTime() - builtMs > INDEX_STALE_AFTER_MS) return "stale";
		return "present";
	} catch {
		return "missing";
	}
}

/**
 * One disclosure line naming the serving build: SHA + time + model.
 * Unknown parts render explicitly; never "" and never throws.
 */
export function formatProvenance(
	state:
		| Pick<KbState, "buildSha" | "builtAt" | "embedModel">
		| Pick<KbIndexProvenance, "buildSha" | "builtAt" | "embedModel">
		| null,
): string {
	const sha = state?.buildSha?.trim() ? state.buildSha : "unknown";
	const at = state?.builtAt?.trim() ? state.builtAt : "unknown time";
	const model = state?.embedModel?.trim() ? state.embedModel : "unknown model";
	return `index build ${sha} at ${at} (model ${model})`;
}

/**
 * Query-facing status disclosure: docs `status` plus the `index` dimension,
 * every line naming build SHA + time + model. For `ultrathink-kb status` and
 * the lookup record's provenance note; disclose-only, never a gate.
 */
export function describeKbStatus(
	dir: string,
	git: GitInfo | null,
	now: () => Date = () => new Date(),
): { status: KbStatus; index: KbIndexStatus; lines: string[]; repos?: KbRepoState[] } {
	const status = computeStatus(dir, git);
	const index = computeIndexStatus(dir, git, now);
	const state = readState(dir);
	const registry = readRegistryState(dir);
	const indexState = readIndexState(dir);
	const provenance = indexState ?? state;
	const lines = [
		`status: ${status}`,
		`index: ${index}`,
		`dir: ${resolve(dir)}`,
		`repo: ${state?.repo || "-"}`,
		`branch: ${state?.branch || "-"}`,
		`headSha: ${state?.headSha || "-"}`,
		`builtAt: ${state?.builtAt || "-"}`,
		`buildSha: ${provenance?.buildSha || "-"}`,
		`embedModel: ${provenance?.embedModel || "-"}`,
		`chunkCount: ${typeof provenance?.chunkCount === "number" ? provenance.chunkCount : "-"}`,
		`docCount: ${state?.docCount ?? registry?.docCount ?? "-"}`,
		`source: ${state?.source || "-"}`,
		formatProvenance(provenance),
	];
	if (registry !== null) lines.push(`repos: ${registry.repos.length}`);
	if (git !== null) lines.push(`gitHeadSha: ${git.headSha}`);
	return { status, index, lines, ...(registry !== null ? { repos: registry.repos } : {}) };
}
