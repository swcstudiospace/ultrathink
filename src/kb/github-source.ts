// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Fetch-only GitHub source for the unified index (ADR-0026, v1.38 phase 187).
 *
 * One more chunk source for `buildUnifiedIndex` (`./code-index.ts`): given an
 * allowlisted `owner/repo`, it lists the tree through the GitHub REST API
 * (recursive tree, pinned `x-github-api-version`, `redirect: "error"`) and
 * returns normalized `{ path, bytes, text }` docs the code-index chunker
 * consumes directly. It never touches the working tree and never writes.
 *
 * Trust discipline (mirrors the TokenBroker in
 * `services/review-app/app-auth.ts:1-60`, consumed as a type-only seam):
 * the fetcher holds no App private key and implements no JWT of its own.
 * Private repos are fetched only with a short-lived installation token minted
 * by the caller's broker (`contents:read` only, `reviewWorker` precedent:
 * deliberately no `checks` at any level); the token lives in a local const
 * for the duration of the call (memory only, never persisted) and is never
 * logged or interpolated into an error string. Unauthenticated fetch is
 * allowed only for `visibility: "public"` repos and only when the config
 * explicitly opts in (`allowUnauthenticatedPublic`); anything else without a
 * broker is refused before any network call.
 */
import type { TokenBroker } from "../../services/review-app/app-auth.ts";

/** Pinned GitHub REST API version (repo convention: services/review-app/github-client.ts). */
const GITHUB_API_VERSION = "2022-11-28";

/** Default per-file byte cap (mirrors the code-index builder budget). */
const DEFAULT_MAX_FILE_BYTES = 1_000_000;

/** Directory names never fetched at any depth. Mirrors `EXCLUDED_DIRS`. */
const EXCLUDED_DIRS: Record<string, true> = { node_modules: true, ".git": true };

/** Lockfile names never fetched. Mirrors `LOCKFILES`. */
const LOCKFILES: Record<string, true> = {
	"package-lock.json": true,
	"bun.lock": true,
	"bun.lockb": true,
	"yarn.lock": true,
	"pnpm-lock.yaml": true,
	"Cargo.lock": true,
	"Gemfile.lock": true,
	"composer.lock": true,
	"poetry.lock": true,
	"Pipfile.lock": true,
};

/**
 * Binary extensions never fetched (lowercased, with leading dot).
 * Mirrors `BINARY_EXTS`.
 */
const BINARY_EXTS: Record<string, true> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".gif": true,
	".ico": true,
	".bmp": true,
	".pdf": true,
	".zip": true,
	".tar": true,
	".gz": true,
	".bz2": true,
	".xz": true,
	".7z": true,
	".exe": true,
	".dll": true,
	".so": true,
	".dylib": true,
	".node": true,
	".wasm": true,
	".woff": true,
	".woff2": true,
	".ttf": true,
	".otf": true,
	".eot": true,
	".mp4": true,
	".mov": true,
	".avi": true,
	".mkv": true,
	".mp3": true,
	".ogg": true,
	".flac": true,
	".sqlite": true,
	".db": true,
	".pyc": true,
	".pyo": true,
	".o": true,
	".a": true,
	".class": true,
};
/** Per-repo allowlist plus fetch policy. */
export interface GitHubSourceConfig {
	/** Explicit per-repo allowlist as `owner/repo` entries (case-insensitive). */
	allowlist: string[];
	/**
	 * When true, `visibility: "public"` repos may be fetched without a broker
	 * (no `Authorization` header is sent). Private repos, or repos of unknown
	 * visibility, always require a broker. Defaults to false (fail closed).
	 */
	allowUnauthenticatedPublic?: boolean;
	/** Per-file byte cap override; defaults to `DEFAULT_MAX_FILE_BYTES`. */
	maxFileBytes?: number;
	/** GitHub API base URL override (tests plant a stub host). */
	apiBaseUrl?: string;
}

/** One repo to fetch. */
export interface GitHubRepoRef {
	owner: string;
	repo: string;
	/** Branch, tag, or SHA. Resolved to the repo default branch when omitted. */
	ref?: string;
	/** Installation id passed through to the broker mint (per-repo downscope). */
	installationId?: number;
	/** Repository id passed through to the broker mint (per-repo downscope). */
	repositoryId?: number;
	/**
	 * Visibility gate for unauthenticated fetch. Anything other than
	 * `"public"` requires a broker; unknown visibility fails closed.
	 */
	visibility?: "public" | "private";
}

/** One normalized doc, consumable by the code-index chunker. */
export interface GitHubDoc {
	/** Repo-relative posix path. */
	path: string;
	/** Decoded byte length (used for budget accounting). */
	bytes: number;
	/** Decoded UTF-8 text. */
	text: string;
}

/** Minimal fetch seam: the subset of the fetch Response this source consumes. */
export type GitHubFetch = (
	url: string,
	init?: { headers?: Record<string, string> },
) => Promise<{ status: number; text: () => Promise<string> }>;

/** Named refusal/failure reasons. The `repo` plus `reason` name the failure. */
export type GitHubSourceReason =
	| "not-allowlisted"
	| "unauthenticated-disabled"
	| "private-requires-token"
	| "missing-installation"
	| "unauthorized"
	| "forbidden"
	| "not-found"
	| "rate-limited"
	| "too-large"
	| "malformed"
	| "transport";

/**
 * A GitHub source failure. Names the repo and the reason; never carries the
 * token (the token is only ever placed in the request header, which is never
 * interpolated here).
 */
export class GitHubSourceError extends Error {
	readonly repo: string;
	readonly reason: GitHubSourceReason;
	readonly status: number;
	constructor(repo: string, reason: GitHubSourceReason, status: number, detail: string) {
		const verb = reason === "not-allowlisted" ? "refused" : "failed";
		super(`github source ${verb}(${repo}, ${reason}): ${detail}`);
		this.name = "GitHubSourceError";
		this.repo = repo;
		this.reason = reason;
		this.status = status;
	}
}

/** Deps: injectable fetch (redirect must be `"error"`) and broker. */
export interface FetchGitHubRepoSourceDeps {
	fetchImpl?: GitHubFetch;
	/** Caller-owned TokenBroker; the fetcher never stores what it mints. */
	broker?: TokenBroker;
}

/** Normalizes an `owner/repo` pair for allowlist comparison. */
function slugOf(owner: string, repo: string): string {
	return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/** True when the repo is on the config allowlist (case-insensitive). */
export function isAllowlisted(
	config: Pick<GitHubSourceConfig, "allowlist">,
	owner: string,
	repo: string,
): boolean {
	const slug = slugOf(owner, repo);
	return config.allowlist.some((entry) => entry.toLowerCase() === slug);
}

/**
 * Mirrors the `walkRepoSource` exclusion set for one repo-relative posix path:
 * `node_modules`/`.git` at any depth, the root-level vendored `kb/` tree
 * (nested `kb` dirs such as `.ultrathink/kb` stay indexable), lockfiles,
 * binary extensions, absolute/traversal shapes the walker never emits, and
 * files over `maxFileBytes`.
 */
export function isGitHubSourcePathIndexable(
	relPath: string,
	bytes: number,
	maxFileBytes = DEFAULT_MAX_FILE_BYTES,
): boolean {
	if (!relPath || relPath.startsWith("/") || bytes > maxFileBytes) return false;
	const segments = relPath.split("/");
	if (segments.some((part) => part === "" || part === "." || part === "..")) return false;
	if (segments.some((part) => EXCLUDED_DIRS[part] === true)) return false;
	if (segments[0] === "kb") return false;
	const base = segments[segments.length - 1] as string;
	if (LOCKFILES[base] === true) return false;
	const dot = base.lastIndexOf(".");
	if (dot >= 0 && BINARY_EXTS[base.slice(dot).toLowerCase()] === true) return false;
	return true;
}

/** Default fetch: global fetch with `redirect: "error"`, adapted to the seam. */
const defaultFetch: GitHubFetch = (url, init) =>
	globalThis.fetch(url, { redirect: "error", headers: init?.headers }).then((response) => ({
		status: response.status,
		text: () => response.text(),
	}));

/**
 * Narrows `unknown` API payloads to a field bag, mirroring `asRecord` in
 * `./lifecycle.ts`. Fields stay `unknown`: every use site checks the fields
 * it reads with `typeof`/`Array.isArray` below.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Maps an HTTP status to its typed reason (token never appears in output). */
function reasonForStatus(status: number): GitHubSourceReason {
	if (status === 401) return "unauthorized";
	if (status === 403) return "forbidden";
	if (status === 404) return "not-found";
	if (status === 429) return "rate-limited";
	return "transport";
}

/**
 * Fetches one allowlisted repo to normalized docs in sorted path order.
 * Throws typed `GitHubSourceError`s; the token value never appears in any
 * thrown message or in returned state.
 */
export async function fetchGitHubRepoSource(
	ref: GitHubRepoRef,
	config: GitHubSourceConfig,
	deps: FetchGitHubRepoSourceDeps = {},
): Promise<GitHubDoc[]> {
	const displaySlug = `${ref.owner}/${ref.repo}`;
	if (!isAllowlisted(config, ref.owner, ref.repo)) {
		throw new GitHubSourceError(displaySlug, "not-allowlisted", 0, "repo is not on the allowlist");
	}
	const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const apiBaseUrl = (config.apiBaseUrl ?? "https://api.github.com").replace(/\/$/, "");
	const fetchImpl = deps.fetchImpl ?? defaultFetch;
	const broker = deps.broker;

	const needsToken = ref.visibility !== "public";
	if (needsToken && !broker) {
		throw new GitHubSourceError(
			displaySlug,
			"private-requires-token",
			0,
			"private repo requires a broker-minted installation token",
		);
	}
	if (!needsToken && !broker && config.allowUnauthenticatedPublic !== true) {
		throw new GitHubSourceError(
			displaySlug,
			"unauthenticated-disabled",
			0,
			"unauthenticated fetch is not enabled by config",
		);
	}

	// Mint after the allowlist gate (refusal happens before trust), hold the
	// token in a local const for the call only: memory-only, never stored.
	let authorization: string | undefined;
	if (broker) {
		if (ref.installationId === undefined) {
			throw new GitHubSourceError(
				displaySlug,
				"missing-installation",
				0,
				"broker mint requires an installation id",
			);
		}
		// `reviewWorker` precedent per ADR-0026: `contents:read` only,
		// deliberately no `checks` at any level.
		const minted = await broker.mint({
			installationId: ref.installationId,
			...(ref.repositoryId !== undefined ? { repositoryId: ref.repositoryId } : {}),
			role: "reviewWorker",
		});
		authorization = `Bearer ${minted.token}`;
	}
	const headers: Record<string, string> = {
		accept: "application/vnd.github+json",
		"x-github-api-version": GITHUB_API_VERSION,
		"user-agent": "ultrathink-kb-source",
		...(authorization !== undefined ? { authorization } : {}),
	};

	async function getJson(url: string, what: string): Promise<unknown> {
		let response: { status: number; text: () => Promise<string> };
		try {
			response = await fetchImpl(url, { headers });
		} catch {
			throw new GitHubSourceError(displaySlug, "transport", 0, `${what} transport failed`);
		}
		if (response.status === 401 || response.status === 403 || response.status === 404) {
			throw new GitHubSourceError(
				displaySlug,
				reasonForStatus(response.status),
				response.status,
				`${what} rejected (HTTP ${response.status})`,
			);
		}
		if (response.status === 429) {
			throw new GitHubSourceError(
				displaySlug,
				"rate-limited",
				response.status,
				`${what} rate limited (HTTP 429)`,
			);
		}
		if (response.status < 200 || response.status >= 300) {
			throw new GitHubSourceError(
				displaySlug,
				"transport",
				response.status,
				`${what} failed (HTTP ${response.status})`,
			);
		}
		const raw = await response.text();
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			throw new GitHubSourceError(
				displaySlug,
				"malformed",
				response.status,
				`${what} response is not JSON`,
			);
		}
	}

	let treeRef = ref.ref;
	if (treeRef === undefined) {
		const repoJson = await getJson(`${apiBaseUrl}/repos/${ref.owner}/${ref.repo}`, "repo");
		const repoRecord = asRecord(repoJson);
		const defaultBranch =
			repoRecord !== null && typeof repoRecord.default_branch === "string"
				? repoRecord.default_branch
				: undefined;
		if (!defaultBranch) {
			throw new GitHubSourceError(
				displaySlug,
				"malformed",
				0,
				"repo response has no default branch",
			);
		}
		treeRef = defaultBranch;
	}

	const treeJson = await getJson(
		`${apiBaseUrl}/repos/${ref.owner}/${ref.repo}/git/trees/${encodeURIComponent(treeRef)}?recursive=1`,
		"tree",
	);
	const treeRecord = asRecord(treeJson);
	if (treeRecord === null || !Array.isArray(treeRecord.tree)) {
		throw new GitHubSourceError(displaySlug, "malformed", 0, "tree response has no tree array");
	}
	if (treeRecord.truncated === true) {
		throw new GitHubSourceError(displaySlug, "too-large", 0, "tree response is truncated");
	}
	const wanted: { path: string; sha: string }[] = [];
	for (const raw of treeRecord.tree) {
		const entry = asRecord(raw);
		if (entry === null || entry.type !== "blob") continue;
		if (typeof entry.path !== "string" || typeof entry.sha !== "string") continue;
		const size = typeof entry.size === "number" ? entry.size : maxFileBytes;
		if (!isGitHubSourcePathIndexable(entry.path, size, maxFileBytes)) continue;
		wanted.push({ path: entry.path, sha: entry.sha });
	}
	wanted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	const docs: GitHubDoc[] = [];
	for (const item of wanted) {
		const blobJson = await getJson(
			`${apiBaseUrl}/repos/${ref.owner}/${ref.repo}/git/blobs/${item.sha}`,
			`blob ${item.path}`,
		);
		const blobRecord = asRecord(blobJson);
		if (
			blobRecord === null ||
			blobRecord.encoding !== "base64" ||
			typeof blobRecord.content !== "string"
		) {
			throw new GitHubSourceError(
				displaySlug,
				"malformed",
				0,
				`blob ${item.path} is not base64 JSON`,
			);
		}
		const bytes = Buffer.from(blobRecord.content, "base64");
		if (bytes.byteLength > maxFileBytes) continue;
		docs.push({ path: item.path, bytes: bytes.byteLength, text: bytes.toString("utf8") });
	}
	return docs;
}
