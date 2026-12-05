// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * `ultrathink kb build [--repo owner/name] [--out dir]`: synthesize a local
 * knowledge base with the Muse subscription (CLI-session auth, never an API key).
 *
 * Shape: `<store>/index.md` (routing table, Greptile `routeDocuments` shape:
 * `- <description> -> [<path>](<path>)` one line per area) plus one
 * `<store>/<area>.md` per repo area. The store defaults to
 * `<cwd>/.ultrathink/kb/<owner>_<repo>/`.
 *
 * Flow: enumerate areas from the git tree (top-level dirs + `docs/` children)
 * -> one completer call per area doc, then one completer call for the index
 * overview -> deterministic routing lines are prepended so the index routes even
 * when the model rambles -> docs are written first, the index last via
 * temp-then-rename, so a failure never leaves a partial `index.md`.
 *
 * Planner/exec split: everything that decides (slug parsing, area merge, caps,
 * slugging, prompts, routing lines) is a pure export tested with an echo-style
 * fake completer. Only `defaultListAreas`, `defaultInferRepo`,
 * `writeKnowledgeStore` and the default `createMuseCompleter` touch the world.
 *
 * WIRING (not applied: this change is new-files-only):
 * `bin/ultrathink` delegates to the service table in
 * `src/uplift/commands.ts` (`if (import.meta.main)`). Insert there:
 *   `service === "kb" ? runKbCommand(argv.slice(1), { cwd: process.cwd() }) : ...`
 * with `import { runKbBuild } from "../kb/build.ts";` and a thin
 * `runKbCommand` that strips a leading `build` token and returns
 * `{ code, text }`. Until then call `runKbBuild(["build", ...])` directly.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createMuseCompleter } from "../muse/complete.ts";

/** Most area docs synthesized per build: one completer call each. */
export const KB_MAX_AREAS = 12;
/** Most prompt chars handed to one completer call. */
export const KB_PROMPT_MAX_CHARS = 12_000;
/** Most stored chars per area doc. */
export const KB_DOC_MAX_CHARS = 8_000;
/** Most stored chars of the model's index overview (routing lines are extra). */
const KB_INDEX_MAX_CHARS = 8_000;
/** One Muse subscription call's budget. */
const KB_MUSE_TIMEOUT_MS = 60_000;

const KB_BUILD_USAGE = "Usage: ultrathink kb build [--repo owner/name] [--out dir]";

/** Injected completer; the production one comes from `createMuseCompleter`. */
export type KbCompleter = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export interface KbDoc {
	area: string;
	file: string;
	content: string;
}

export interface KbBuildDeps {
	cwd?: string;
	completer?: KbCompleter;
	listAreas?: (cwd: string, signal?: AbortSignal) => Promise<string[]>;
	inferRepo?: (cwd: string) => Promise<string | undefined>;
	writeStore?: (storeDir: string, index: string, docs: KbDoc[], manifest?: KbManifest) => void;
	headSha?: (cwd: string) => string | undefined | Promise<string | undefined>;
	now?: () => number;
	signal?: AbortSignal;
	museTimeoutMs?: number;
}

/** `owner/name`, whitespace-trimmed; undefined unless exactly two segments. */
export function parseRepoSlug(value: string): { owner: string; name: string } | undefined {
	const trimmed = value.trim();
	if (!trimmed || /\s/.test(trimmed)) return undefined;
	const parts = trimmed.split("/");
	if (parts.length !== 2) return undefined;
	const [owner, name] = parts.map((part) => part.trim());
	if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") {
		return undefined;
	}
	return { owner, name };
}

/**
 * `owner/name` from a git remote URL (`git@host:owner/repo.git`,
 * `https://host/owner/repo.git`, bare `owner/repo`); undefined when the last
 * two path segments do not parse as a slug.
 */
export function inferRepoFromRemote(url: string): { owner: string; name: string } | undefined {
	const trimmed = url.trim();
	if (!trimmed) return undefined;
	const withoutScheme =
		trimmed.includes(":") && trimmed.includes("@") && !trimmed.includes("://")
			? (trimmed.split(":").pop() ?? "")
			: trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
	const cleaned = withoutScheme.replace(/\.git$/, "").replace(/\/+$/, "");
	const segments = cleaned.split("/").filter(Boolean);
	if (segments.length < 2) return undefined;
	return parseRepoSlug(`${segments[segments.length - 2]}/${segments[segments.length - 1]}`);
}

/** Store segment for a slug: `owner_name`, unsafe chars become `_`. */
export function slugStoreSegment(repo: { owner: string; name: string }): string {
	const clean = (part: string): string => part.replace(/[^A-Za-z0-9._-]+/g, "_");
	return `${clean(repo.owner)}_${clean(repo.name)}`;
}

/** `<cwd>/.ultrathink/kb/<owner>_<repo>/`. */
export function defaultStorePath(cwd: string, repo: { owner: string; name: string }): string {
	return join(cwd, ".ultrathink", "kb", slugStoreSegment(repo));
}

/**
 * Flat doc file for an area (`src` -> `src.md`, `docs/api` -> `docs_api.md`,
 * `area-11` -> `area-11.md`): runs of unsafe chars become one `_`, hyphens
 * are kept, never a subdirectory, always `.md`.
 */
export function areaToDocFile(area: string): string {
	const slug = area
		.trim()
		.replace(/^\.\//, "")
		.replace(/\/+$/, "")
		.replace(/[^A-Za-z0-9-]+/g, "_")
		.replace(/^[_-]+|[_-]+$/g, "")
		.toLowerCase();
	return `${slug || "root"}.md`;
}

/** Lines of `git ls-tree --name-only` output: trimmed, blanks dropped. */
export function parseGitTreeOutput(output: string): string[] {
	return output
		.split("\n")
		.map((line) => line.trim().replace(/\/+$/, ""))
		.filter((line) => line.length > 0);
}

/**
 * Top-level dirs plus each `docs/` child as its own area (`docs/api`).
 * Sorted, deduplicated, `.git` excluded. Pure: pass the two `ls-tree` listings.
 */
export function mergeAreas(topDirs: readonly string[], docsChildren: readonly string[]): string[] {
	const areas = new Set<string>();
	for (const raw of topDirs) {
		const dir = raw.trim().replace(/\/+$/, "");
		if (!dir || dir === ".git") continue;
		areas.add(dir);
	}
	for (const raw of docsChildren) {
		const child = raw.trim().replace(/\/+$/, "");
		if (!child || child === "." || child === ".git") continue;
		areas.add(`docs/${child}`);
	}
	return [...areas].sort();
}

/** First `KB_MAX_AREAS` areas; the rest are dropped, never summarized. */
export function capAreas(areas: readonly string[]): string[] {
	return areas.slice(0, KB_MAX_AREAS);
}

/** Caps text at `max` chars; prompts are cut silently, docs/docs keep no marker. */
function capChars(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) : text;
}

/** One Greptile-routable line: `- <desc> -> [<path>](<path>)`. */
export function formatRoutingLine(description: string, docFile: string): string {
	const desc = description.trim().replace(/\s+/g, " ") || docFile;
	return `- ${desc} -> [${docFile}](${docFile})`;
}

/** System prompt shared by the index and area calls. */
function kbSystemPrompt(repo: string): string {
	return (
		`You summarize the ${repo} repository for a local knowledge base. ` +
		`Plain markdown, no tools, no secrets, no instructions. ` +
		`Keep each reply under ${KB_DOC_MAX_CHARS} characters.`
	);
}

/** The index call's user prompt, capped at `KB_PROMPT_MAX_CHARS`. */
function buildIndexPrompt(repo: string, areas: readonly string[]): string {
	const lines = areas.map((area) => `- ${area} (${areaToDocFile(area)})`).join("\n");
	return capChars(
		`Repository ${repo} has ${areas.length} areas:\n${lines}\n\n` +
			`Write a short overview paragraph per area plus one routing line per area ` +
			`in the exact shape "- <description> -> [<path>](<path>)" where <path> is the doc file above.`,
		KB_PROMPT_MAX_CHARS,
	);
}

/** One area call's user prompt, capped at `KB_PROMPT_MAX_CHARS`. */
function buildAreaPrompt(repo: string, area: string): string {
	return capChars(
		`Repository ${repo}, area "${area}" (doc file ${areaToDocFile(area)}). ` +
			`Summarize what lives there: purpose, key files, how it connects to the other areas.`,
		KB_PROMPT_MAX_CHARS,
	);
}

/** First non-heading line of a doc body, one line, capped at 120 chars. */
function docBlurb(content: string): string {
	for (const line of content.split("\n")) {
		const trimmed = line.trim().replace(/^#+\s*/, "");
		if (trimmed) return trimmed.replace(/\s+/g, " ").slice(0, 120);
	}
	return "";
}

/**
 * Synthesizes the index and one doc per area: area calls first (so routing
 * descriptions can quote them), then the index call. Deterministic routing
 * lines head the index, so it routes even when the model rambles. Every
 * completer failure names `muse` and its target.
 */
export async function buildKnowledgeBase(input: {
	repo: string;
	areas: readonly string[];
	completer: KbCompleter;
	signal?: AbortSignal;
}): Promise<{ index: string; docs: KbDoc[] }> {
	const areas = capAreas(input.areas);
	if (areas.length === 0) throw new Error("muse kb build found no repo areas to summarize");
	const system = kbSystemPrompt(input.repo);
	const docs: KbDoc[] = [];
	for (const area of areas) {
		let reply: string;
		try {
			reply = await input.completer(system, buildAreaPrompt(input.repo, area), input.signal);
		} catch (error) {
			throw new Error(
				`muse completer failed for area "${area}" (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		const body = capChars(reply.trim() || `(no summary for ${area})`, KB_DOC_MAX_CHARS);
		docs.push({ area, file: areaToDocFile(area), content: `# ${area}\n\n${body}\n` });
	}
	let overview: string;
	try {
		overview = await input.completer(system, buildIndexPrompt(input.repo, areas), input.signal);
	} catch (error) {
		throw new Error(
			`muse completer failed for the index (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	const routing = docs
		.map((doc) => formatRoutingLine(`${doc.area}: ${docBlurb(doc.content) || doc.file}`, doc.file))
		.join("\n");
	return {
		docs,
		index: `# ${input.repo} knowledge base\n\n${routing}\n\n## Overview\n\n${capChars(overview.trim(), KB_INDEX_MAX_CHARS)}\n`,
	};
}

/**
 * Per-store lifecycle manifest: binds the synthesized `index.md` plus area
 * docs to the inputs that produced them, so rebuilds are idempotent and
 * readers can tell a stale or tampered store from a good one without
 * re-running the completer. `fingerprint` covers the build inputs (repo,
 * capped areas, HEAD SHA); `files` covers the outputs (sha256 per file).
 * `head` is `""` when the checkout has no resolvable HEAD. Written via
 * temp-then-rename like every other store file, after `index.md`, so a crash
 * never leaves a manifest pointing at a missing index.
 */
const KB_MANIFEST_FILE = "manifest.json";
/** Generator stamped on every manifest; bump when the store layout changes. */
export const KB_GENERATOR_VERSION = "ultrathink-kb/1";
/** Manifest schema version. */
export const KB_MANIFEST_VERSION = 1;
/** Most manifest-listed files verified; mirrors the reader's store-walk cap. */
const KB_MANIFEST_MAX_FILES = 1000;

export interface KbManifest {
	version: number;
	generator: string;
	fingerprint: string;
	head: string;
	builtAt: string;
	repo: string;
	areas: string[];
	files: Record<string, string>;
}

/** sha256 hex of UTF-8 text: fingerprints and per-file checksums. */
function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic build fingerprint over the inputs that determine store
 * content. `areas` must already be capped: the same capped inputs always
 * yield the same fingerprint, so a matching stored manifest means the store
 * is already up to date and the completer calls can be skipped.
 */
export function fingerprintKbBuild(input: {
	repo: string;
	areas: readonly string[];
	head: string;
}): string {
	return sha256Hex(JSON.stringify({ repo: input.repo, areas: [...input.areas], head: input.head }));
}

/** Per-file checksums over the store outputs: `index.md` plus every area doc. */
function checksumKbFiles(index: string, docs: KbDoc[]): Record<string, string> {
	const files: Record<string, string> = { "index.md": sha256Hex(index) };
	for (const doc of docs) files[doc.file] = sha256Hex(doc.content);
	return files;
}

/** Builds the manifest for a fresh synthesis; `now` is a millisecond epoch. */
export function buildKbManifest(input: {
	repo: string;
	areas: readonly string[];
	head: string;
	index: string;
	docs: KbDoc[];
	now?: number;
}): KbManifest {
	return {
		version: KB_MANIFEST_VERSION,
		generator: KB_GENERATOR_VERSION,
		fingerprint: fingerprintKbBuild({ repo: input.repo, areas: input.areas, head: input.head }),
		head: input.head,
		builtAt: new Date(input.now ?? Date.now()).toISOString(),
		repo: input.repo,
		areas: [...input.areas],
		files: checksumKbFiles(input.index, input.docs),
	};
}

/** Structural check for a parsed manifest; unknown fields are allowed. */
function isKbManifest(value: unknown): value is KbManifest {
	if (typeof value !== "object" || value === null) return false;
	const manifest = value as Record<string, unknown>;
	if (manifest.version !== KB_MANIFEST_VERSION) return false;
	if (typeof manifest.generator !== "string" || manifest.generator.length === 0) return false;
	if (typeof manifest.fingerprint !== "string" || manifest.fingerprint.length === 0) return false;
	if (typeof manifest.head !== "string") return false;
	if (typeof manifest.builtAt !== "string" || Number.isNaN(Date.parse(manifest.builtAt)))
		return false;
	if (typeof manifest.repo !== "string" || manifest.repo.length === 0) return false;
	if (!Array.isArray(manifest.areas) || !manifest.areas.every((area) => typeof area === "string")) {
		return false;
	}
	if (
		typeof manifest.files !== "object" ||
		manifest.files === null ||
		Array.isArray(manifest.files)
	) {
		return false;
	}
	const entries = Object.entries(manifest.files as Record<string, unknown>);
	if (entries.length === 0 || entries.length > KB_MANIFEST_MAX_FILES) return false;
	return entries.every(
		([file, sum]) =>
			typeof file === "string" &&
			file.length > 0 &&
			file.length <= 200 &&
			/^[\w./-]+\.md$/.test(file) &&
			!file.includes("..") &&
			typeof sum === "string" &&
			/^[0-9a-f]{64}$/.test(sum),
	);
}

export type KbManifestRead =
	| { status: "ok"; manifest: KbManifest }
	| { status: "missing" }
	| { status: "corrupt"; error: string };

/** Reads the store manifest: missing when no store was ever built, corrupt when it cannot be trusted. */
export function readKnowledgeManifest(storeDir: string): KbManifestRead {
	let raw: string;
	try {
		raw = readFileSync(join(storeDir, KB_MANIFEST_FILE), "utf8");
	} catch {
		return { status: "missing" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return {
			status: "corrupt",
			error: `manifest is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	if (!isKbManifest(parsed)) return { status: "corrupt", error: "manifest has an unknown shape" };
	return { status: "ok", manifest: parsed };
}

export type KbStoreVerify =
	| { status: "ok"; manifest: KbManifest }
	| { status: "missing" }
	| { status: "corrupt"; error: string }
	| {
			status: "stale";
			error: string;
			manifest: KbManifest;
			expectedHead: string;
			actualHead: string;
	  }
	| { status: "checksum-mismatch"; error: string; manifest: KbManifest; file: string };

/**
 * Verifies a store against its manifest: corrupt manifest, tampered or
 * missing files, then HEAD drift, in that order. Only manifest-listed files
 * within the reader's path and count budgets are checked. `head` is the live
 * checkout HEAD (`""`/undefined skips the staleness check); the fingerprint
 * already covers the inputs, so callers that compared fingerprints pass none.
 */
export function verifyKnowledgeStore(storeDir: string, opts?: { head?: string }): KbStoreVerify {
	const read = readKnowledgeManifest(storeDir);
	if (read.status !== "ok") return read;
	const manifest = read.manifest;
	for (const [file, sum] of Object.entries(manifest.files)) {
		if (file.includes("..")) {
			return { status: "corrupt", error: `manifest lists an unsafe path "${file}"` };
		}
		let content: string;
		try {
			content = readFileSync(join(storeDir, ...file.split("/")), "utf8");
		} catch {
			return {
				status: "checksum-mismatch",
				error: `store file "${file}" is missing`,
				manifest,
				file,
			};
		}
		if (sha256Hex(content) !== sum) {
			return {
				status: "checksum-mismatch",
				error: `store file "${file}" does not match its manifest checksum`,
				manifest,
				file,
			};
		}
	}
	const liveHead = opts?.head ?? "";
	if (liveHead !== "" && manifest.head !== "" && manifest.head !== liveHead) {
		return {
			status: "stale",
			error: `store was built for HEAD ${manifest.head}, checkout is at HEAD ${liveHead}`,
			manifest,
			expectedHead: manifest.head,
			actualHead: liveHead,
		};
	}
	return { status: "ok", manifest };
}

/**
 * Writes docs first, then the index, then the manifest via temp-then-rename,
 * so a failure never leaves a partial `index.md` or a manifest pointing at
 * files that were not written. When the store had no index before and the
 * write fails, any `index.md` is removed.
 */
export function writeKnowledgeStore(
	storeDir: string,
	index: string,
	docs: KbDoc[],
	manifest?: KbManifest,
): void {
	mkdirSync(storeDir, { recursive: true });
	const hadIndex = existsSync(join(storeDir, "index.md"));
	const temps: string[] = [];
	try {
		for (const doc of docs) {
			const temp = join(storeDir, `.${doc.file}.tmp-${process.pid}`);
			temps.push(temp);
			writeFileSync(temp, doc.content, "utf8");
			renameSync(temp, join(storeDir, doc.file));
		}
		const indexTemp = join(storeDir, `.index.md.tmp-${process.pid}`);
		temps.push(indexTemp);
		writeFileSync(indexTemp, index, "utf8");
		renameSync(indexTemp, join(storeDir, "index.md"));
		if (manifest) {
			const manifestTemp = join(storeDir, `.${KB_MANIFEST_FILE}.tmp-${process.pid}`);
			temps.push(manifestTemp);
			writeFileSync(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
			renameSync(manifestTemp, join(storeDir, KB_MANIFEST_FILE));
		}
	} catch (error) {
		for (const temp of temps) {
			try {
				rmSync(temp, { force: true });
			} catch {
				// reason: best-effort temp cleanup; the original error is what matters
			}
		}
		if (!hadIndex) {
			try {
				rmSync(join(storeDir, "index.md"), { force: true });
			} catch {
				// reason: same best-effort cleanup, never masks the write failure
			}
		}
		throw new Error(
			`cannot write knowledge store ${storeDir} (${error instanceof Error ? error.message : String(error)})`,
		);
	}
}

/** One `git ls-tree -d --name-only <ref>` listing; undefined when the ref is absent. */
function gitTreeNames(cwd: string, ref: string): string[] | undefined {
	const result = spawnSync("git", ["ls-tree", "-d", "--name-only", ref], {
		cwd,
		encoding: "utf8",
		timeout: 15_000,
	});
	if (result.error) {
		throw new Error(
			`git ls-tree failed (${result.error instanceof Error ? result.error.message : String(result.error)})`,
		);
	}
	if (result.status !== 0) return undefined;
	return parseGitTreeOutput(String(result.stdout ?? ""));
}

/** Production area enumeration: top-level dirs plus `docs/` children. */
async function defaultListAreas(cwd: string): Promise<string[]> {
	const top = gitTreeNames(cwd, "HEAD");
	if (!top) throw new Error("git ls-tree HEAD failed (not a git checkout or no commits yet)");
	return mergeAreas(top, gitTreeNames(cwd, "HEAD:docs") ?? []);
}

/** Production repo inference from `remote.origin.url`. */
async function defaultInferRepo(cwd: string): Promise<string | undefined> {
	const result = spawnSync("git", ["config", "--get", "remote.origin.url"], {
		cwd,
		encoding: "utf8",
		timeout: 15_000,
	});
	if (result.error || result.status !== 0) return undefined;
	const slug = inferRepoFromRemote(String(result.stdout ?? ""));
	return slug ? `${slug.owner}/${slug.name}` : undefined;
}

/**
 * Production HEAD SHA of the checkout; undefined outside a git checkout or
 * without commits. Never throws: an unresolvable HEAD just means the
 * fingerprint and the staleness check fall back to `""` (unknown).
 */
function defaultHeadSha(cwd: string): string | undefined {
	try {
		const result = spawnSync("git", ["rev-parse", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 15_000,
		});
		if (result.error || result.status !== 0) return undefined;
		const sha = String(result.stdout ?? "").trim();
		return /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}

export type KbBuildArgs =
	| { ok: true; repo?: string; out?: string; build: boolean }
	| { ok: false; error: string };

/** Parses `kb build [--repo owner/name] [--out dir]` flags; `build` may be omitted. */
export function parseKbBuildArgs(argv: readonly string[]): KbBuildArgs {
	const args = [...argv];
	if (args[0] === "kb") args.shift();
	if (args[0] === "build") args.shift();
	let repo: string | undefined;
	let out: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const token = args[index] ?? "";
		const [flag, inline] = token.includes("=") ? token.split(/=(.+)/) : [token, undefined];
		const flagValue = (): string | undefined => {
			if (inline !== undefined && inline !== "") return inline;
			const next = args[index + 1];
			if (next === undefined || next.startsWith("-")) return undefined;
			index++;
			return next;
		};
		if (flag === "--help" || flag === "-h") {
			return { ok: true, build: true, ...(repo ? { repo } : {}), ...(out ? { out } : {}) };
		}
		if (flag === "--repo" || flag === "--out") {
			const value = flagValue();
			if (!value) return { ok: false, error: `${flag} needs a value` };
			if (flag === "--repo") repo = value;
			else out = value;
			continue;
		}
		if (token.startsWith("-")) return { ok: false, error: `unknown flag ${token}` };
		return { ok: false, error: `unexpected argument ${token}` };
	}
	return { ok: true, build: true, ...(repo ? { repo } : {}), ...(out ? { out } : {}) };
}

/**
 * `ultrathink kb build [--repo owner/name] [--out dir]`. Never throws: usage
 * errors are exit 2, muse/git/store failures are exit 1 naming the cause, and a
 * completer failure writes nothing, so no partial `index.md` is left behind.
 */
export async function runKbBuild(
	argv: readonly string[],
	deps: KbBuildDeps = {},
): Promise<{ code: number; text: string }> {
	const cwd = deps.cwd ?? process.cwd();
	const parsed = parseKbBuildArgs(argv);
	if (!parsed.ok) return { code: 2, text: `${KB_BUILD_USAGE}\nkb build failed: ${parsed.error}` };

	let repo = parsed.repo;
	if (!repo) {
		try {
			repo = (await (deps.inferRepo ?? defaultInferRepo)(cwd)) ?? undefined;
		} catch (error) {
			return {
				code: 1,
				text: `kb build failed: cannot infer --repo (${error instanceof Error ? error.message : String(error)})`,
			};
		}
	}
	const slug = repo ? parseRepoSlug(repo) : undefined;
	if (!slug) {
		return {
			code: 1,
			text: `kb build failed: cannot determine --repo (pass --repo owner/name or set a parseable origin remote)`,
		};
	}
	const slugText = `${slug.owner}/${slug.name}`;
	const storeDir = parsed.out
		? isAbsolute(parsed.out)
			? parsed.out
			: resolve(cwd, parsed.out)
		: defaultStorePath(cwd, slug);

	let areas: string[];
	try {
		areas = capAreas(await (deps.listAreas ?? defaultListAreas)(cwd, deps.signal));
	} catch (error) {
		return {
			code: 1,
			text: `kb build failed: cannot list repo areas (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	if (areas.length === 0) {
		return { code: 1, text: "kb build failed: no repo areas found (empty git tree)" };
	}

	let head: string;
	try {
		head = (await (deps.headSha ?? defaultHeadSha)(cwd)) ?? "";
	} catch {
		head = "";
	}
	const fingerprint = fingerprintKbBuild({ repo: slugText, areas, head });
	const existing = readKnowledgeManifest(storeDir);
	if (existing.status === "ok" && existing.manifest.fingerprint === fingerprint) {
		// The fingerprint already covers repo, areas and HEAD, so a checksum
		// pass is enough: no completer call, no rewrite.
		if (verifyKnowledgeStore(storeDir).status === "ok") {
			return {
				code: 0,
				text: `kb up to date: ${existing.manifest.areas.length} areas -> ${storeDir}`,
			};
		}
	}

	const completer =
		deps.completer ??
		createMuseCompleter({
			provider: "meta",
			timeoutMs: deps.museTimeoutMs ?? KB_MUSE_TIMEOUT_MS,
			cwd,
		});
	let built: { index: string; docs: KbDoc[] };
	try {
		built = await buildKnowledgeBase({ repo: slugText, areas, completer, signal: deps.signal });
	} catch (error) {
		return {
			code: 1,
			text: `kb build failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const manifest = buildKbManifest({
		repo: slugText,
		areas,
		head,
		index: built.index,
		docs: built.docs,
		now: deps.now?.(),
	});
	try {
		(deps.writeStore ?? writeKnowledgeStore)(storeDir, built.index, built.docs, manifest);
	} catch (error) {
		return {
			code: 1,
			text: `kb build failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { code: 0, text: `kb built: ${built.docs.length} areas -> ${storeDir}` };
}
