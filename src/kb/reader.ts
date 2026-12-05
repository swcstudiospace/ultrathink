// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Local-first knowledge reader over `<cwd>/.ultrathink/kb/<owner>_<repo>/`.
 *
 * Implements the existing `KnowledgeReader` interface (`src/greptile/knowledge.ts`) against the on-disk store the kb
 * build unit writes: `index.md` holds the routing table, the other `*.md` files hold the documents, and
 * `manifest.json` binds them to the build inputs (fingerprint over repo, areas and HEAD SHA) and outputs (sha256 per
 * file). Topic routing (`routeDocuments`) and the clarifier digest (`buildDigest`) are imported from the Greptile
 * module, so matching and digest budgets behave exactly as the Greptile path; only the fetch layer differs (disk
 * instead of MCP).
 *
 * The hook tries this reader before Greptile (`deps.knowledge ?? createLocalKnowledge(...) ??
 * createGreptileKnowledge(...)`); Greptile stays as the runtime secondary fallback and keeps its own
 * `hitl.knowledgeBase` gate (q2). Local hits serve locally; every local miss - present root with no store for the
 * repository, stale HEAD, empty store, routing misses - falls through so the seam constructs the Greptile reader:
 * branch on `shouldConsultGreptile(lookup)` (true for every non-`used` outcome except caller `aborted`, and true
 * when there is no local reader at all). Corrupt/checksum failures are `error` lookups that likewise fall through
 * rather than shadowing Greptile.
 * Fail-open like the Greptile reader: `start()` never throws, `read()` never rejects, and anything unusable locally
 * is a `none`/`error` lookup, never a partial digest. A store whose manifest is stale (HEAD drift), corrupt, or whose
 * files fail their checksums is reported with the existing `none`/`error` vocabulary instead of being read.
 * Execution mechanism (settled): CLI session auth on both sides - this reader runs inside the CLI session (disk
 * reads plus `git rev-parse HEAD` for the staleness check) and the Greptile fallback runs through the CLI-session
 * MCP caller (`createMcpClientIfCredentialed`); neither path takes a separate credential.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { UltrathinkConfig } from "../config.ts";
import {
	buildDigest,
	routeDocuments,
	type KnowledgeLookup,
	type KnowledgeReader,
	type KnowledgeResult,
} from "../greptile/knowledge.ts";
import type {
	KnowledgeOutcome,
	KnowledgeReason,
	KnowledgeStage,
	KnowledgeStageName,
} from "../greptile/knowledge-probe.ts";
import { redactSecrets } from "../redact.ts";
import { collapseWhitespace } from "../shared.ts";

/** Most routed documents read per lookup (index.md not counted). Same budget as the Greptile reader. */
const LOCAL_KNOWLEDGE_MAX_DOCS = 3;
/** Most digest characters handed to the clarifier. Same budget as the Greptile reader. */
const LOCAL_KNOWLEDGE_MAX_CHARS = 24_000;
/** Longest routing query the lookup record keeps. Same budget as the Greptile reader. */
const LOCAL_KNOWLEDGE_QUERY_CHARS = 400;
/** Longest reason line the lookup record keeps. Same budget as the Greptile reader. */
const LOCAL_KNOWLEDGE_REASON_CHARS = 200;

const INDEX = "index.md";
/** Listed store paths accepted for reading, citing and printing: same rule as the Greptile listing. */
const DOC_PATH = /^[\w./-]+\.md$/;
const MAX_PATH = 200;
/** Most store files walked per lookup; the walk stops early past this. */
const MAX_STORE_FILES = 1000;
/** Deepest store subdirectory walked; dot entries and symlinks are never followed. */
const MAX_STORE_DEPTH = 8;

/** Caps an already collapsed line at `max` chars: reasons and header fields are single lines of untrusted text. */
function capLine(line: string, max: number): string {
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The routing query for the record: one line, secrets masked, capped. `chars` is the raw length. */
function queryRecord(topic: string): NonNullable<KnowledgeLookup["query"]> {
	const line = collapseWhitespace(redactSecrets(topic));
	return {
		text: capLine(line, LOCAL_KNOWLEDGE_QUERY_CHARS),
		chars: topic.length,
		truncated: line.length > LOCAL_KNOWLEDGE_QUERY_CHARS,
	};
}

/**
 * The store directory slug for `owner/repo`: `acme/widgets` becomes `acme_widgets`, lowercased. The kb build unit
 * writes the same slug, so the reader and the builder resolve the same directory.
 */
function localKnowledgeSlug(repo: string): string {
	return repo
		.trim()
		.toLowerCase()
		.replace(/\//g, "_")
		.replace(/[^a-z0-9._-]/g, "_");
}

/** Absolute paths of the kb root and one repository's store directory. */
function storeDirs(cwd: string, repo: string): { root: string; dir: string } {
	const root = join(cwd, ".ultrathink", "kb");
	return { root, dir: join(root, localKnowledgeSlug(repo)) };
}

function readStoreFile(dir: string, relPath: string): string | undefined {
	if (relPath.includes("..")) return undefined;
	try {
		return readFileSync(join(dir, ...relPath.split("/")), "utf8");
	} catch {
		return undefined;
	}
}

/** Accepted `*.md` store paths, depth-capped and sorted; undefined when the store directory cannot be listed. */
function listStorePaths(dir: string): { paths: string[]; listed: number } | undefined {
	let top: Dirent[];
	try {
		top = readdirSync(dir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const paths: string[] = [];
	let listed = 0;
	const walk = (abs: string, rel: string, depth: number): void => {
		if (depth > MAX_STORE_DEPTH || listed >= MAX_STORE_FILES) return;
		let entries: Dirent[];
		try {
			entries = abs === dir ? top : readdirSync(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || listed >= MAX_STORE_FILES) continue;
			if (entry.isFile()) {
				listed++;
				const relPath = rel ? `${rel}/${entry.name}` : entry.name;
				if (
					DOC_PATH.test(relPath) &&
					!relPath.includes("..") &&
					relPath.length <= MAX_PATH &&
					!paths.includes(relPath)
				) {
					paths.push(relPath);
				}
			} else if (entry.isDirectory()) {
				walk(join(abs, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
			}
		}
	};
	walk(dir, "", 0);
	paths.sort();
	return { paths, listed };
}

const MANIFEST = "manifest.json";

/**
 * Store integrity against its manifest, as distinct typed outcomes reusing
 * the existing `none`/`used` vocabulary (plus `error` for unreadable
 * stores, as the reader already uses elsewhere):
 * - `missing`: no store was ever built (`none`/`namespace_not_found`).
 * - `legacy`: a store from before manifests; readable, staleness unknown.
 * - `stale`: the manifest HEAD differs from the checkout HEAD
 *   (`none`/`shape_mismatch`, so the planner falls through to Greptile).
 * - `corrupt`: the manifest is not valid JSON or fails its shape check
 *   (`error`/`shape_mismatch`).
 * - `checksum-mismatch`: a listed file is missing or fails its checksum
 *   (`error`/`document_read_failed`).
 * Only manifest-listed files within the same path and count budgets as the
 * store walk are verified; the manifest itself is untrusted text, so every
 * reason derived from it is collapsed and capped by the caller.
 */
export type LocalStoreIntegrity =
	| { status: "ok" }
	| { status: "legacy" }
	| { status: "missing"; outcome: "none"; reasonCode: "namespace_not_found"; reason: string }
	| { status: "stale"; outcome: "none"; reasonCode: "shape_mismatch"; reason: string }
	| { status: "corrupt"; outcome: "error"; reasonCode: "shape_mismatch"; reason: string }
	| {
			status: "checksum-mismatch";
			outcome: "error";
			reasonCode: "document_read_failed";
			reason: string;
			file: string;
	  };

function isManifestShape(value: unknown): value is {
	fingerprint: string;
	head: string;
	files: Record<string, string>;
} {
	if (typeof value !== "object" || value === null) return false;
	const manifest = value as Record<string, unknown>;
	if (typeof manifest.fingerprint !== "string" || manifest.fingerprint.length === 0) return false;
	if (typeof manifest.head !== "string") return false;
	if (
		typeof manifest.files !== "object" ||
		manifest.files === null ||
		Array.isArray(manifest.files)
	) {
		return false;
	}
	const entries = Object.entries(manifest.files as Record<string, unknown>);
	if (entries.length === 0 || entries.length > MAX_STORE_FILES) return false;
	return entries.every(
		([file, sum]) =>
			typeof file === "string" &&
			file.length > 0 &&
			file.length <= MAX_PATH &&
			DOC_PATH.test(file) &&
			!file.includes("..") &&
			typeof sum === "string" &&
			/^[0-9a-f]{64}$/.test(sum),
	);
}

/**
 * Verifies the store directory against its manifest. `head` is the live
 * checkout HEAD (`""`/undefined skips the staleness check). Never throws:
 * unreadable files surface as `corrupt` or `checksum-mismatch`.
 */
export function verifyLocalStore(dir: string, opts?: { head?: string }): LocalStoreIntegrity {
	let raw: string;
	try {
		raw = readFileSync(join(dir, MANIFEST), "utf8");
	} catch {
		try {
			if (!statSync(dir).isDirectory()) {
				return {
					status: "missing",
					outcome: "none",
					reasonCode: "namespace_not_found",
					reason: "no local knowledge base for this repository",
				};
			}
		} catch {
			return {
				status: "missing",
				outcome: "none",
				reasonCode: "namespace_not_found",
				reason: "no local knowledge base for this repository",
			};
		}
		return { status: "legacy" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return {
			status: "corrupt",
			outcome: "error",
			reasonCode: "shape_mismatch",
			reason: capLine(
				collapseWhitespace(
					`manifest.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
				),
				LOCAL_KNOWLEDGE_REASON_CHARS,
			),
		};
	}
	if (!isManifestShape(parsed)) {
		return {
			status: "corrupt",
			outcome: "error",
			reasonCode: "shape_mismatch",
			reason: "manifest.json has an unknown shape",
		};
	}
	for (const [file, sum] of Object.entries(parsed.files)) {
		let content: string;
		try {
			content = readFileSync(join(dir, ...file.split("/")), "utf8");
		} catch {
			return {
				status: "checksum-mismatch",
				outcome: "error",
				reasonCode: "document_read_failed",
				reason: `${file}: no document content`,
				file,
			};
		}
		if (createHash("sha256").update(content, "utf8").digest("hex") !== sum) {
			return {
				status: "checksum-mismatch",
				outcome: "error",
				reasonCode: "document_read_failed",
				reason: `${file}: does not match its manifest checksum`,
				file,
			};
		}
	}
	const liveHead = opts?.head ?? "";
	if (liveHead !== "" && parsed.head !== "" && parsed.head !== liveHead) {
		return {
			status: "stale",
			outcome: "none",
			reasonCode: "shape_mismatch",
			reason: capLine(
				collapseWhitespace(
					`local knowledge base is stale (built for HEAD ${parsed.head}, checkout is ${liveHead})`,
				),
				LOCAL_KNOWLEDGE_REASON_CHARS,
			),
		};
	}
	return { status: "ok" };
}

/**
 * Live HEAD SHA of the checkout; undefined when unresolvable. Never throws:
 * an unknown HEAD just skips the reader's staleness check.
 */
function defaultLocalHeadSha(cwd: string): string | undefined {
	try {
		const result = spawnSync("git", ["rev-parse", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 15_000,
		});
		if (result.error || result.status !== 0) return undefined;
		const headSha = String(result.stdout ?? "").trim();
		return /^[0-9a-f]{40}$/i.test(headSha) ? headSha : undefined;
	} catch {
		return undefined;
	}
}

type LocalPrefetch =
	| {
			found: false;
			outcome: Exclude<KnowledgeOutcome, "used">;
			reasonCode: KnowledgeReason;
			reason: string;
	  }
	| { found: true; dir: string; paths: string[]; listed: number; index?: string };

/**
 * The planner's local reader: undefined unless `hitl.knowledgeBase` is on and the kb root exists, so an empty
 * machine falls through to `createGreptileKnowledge` exactly as today. A present root with nothing stored for the
 * repository still yields a reader whose lookup is `none`: the seam must then fall through to Greptile - branch on
 * `shouldConsultGreptile(lookup)` (equivalently `shouldConsultGreptile(undefined)` when this returns undefined).
 * Execution is CLI session auth on both sides (see the module header); no credential handling lives here.
 */
export function createLocalKnowledge(
	config: UltrathinkConfig,
	deps: {
		cwd?: string;
		maxDocs?: number;
		maxChars?: number;
		now?: () => number;
		headSha?: (cwd: string) => string | undefined;
	} = {},
): KnowledgeReader | undefined {
	if (!config.hitl.knowledgeBase) return undefined;
	const cwd = deps.cwd ?? process.cwd();
	const maxDocs = deps.maxDocs ?? LOCAL_KNOWLEDGE_MAX_DOCS;
	const maxChars = deps.maxChars ?? LOCAL_KNOWLEDGE_MAX_CHARS;
	const now = deps.now ?? Date.now;
	const resolveHead = deps.headSha ?? defaultLocalHeadSha;
	try {
		if (!statSync(join(cwd, ".ultrathink", "kb")).isDirectory()) return undefined;
	} catch {
		return undefined;
	}

	return {
		start(input) {
			const startedAt = now();
			const repo = input.repo?.trim() || undefined;
			const signal = input.signal;
			const stages: KnowledgeStage[] = [];
			let last = startedAt;
			const add = (
				name: KnowledgeStageName,
				inCount: number,
				outCount: number,
				errorClass: KnowledgeReason | null = null,
				scores?: number[],
			): void => {
				const at = now();
				stages.push({
					name,
					inCount,
					outCount,
					durationMs: Math.max(0, at - last),
					errorClass,
					...(scores !== undefined ? { scores } : {}),
				});
				last = at;
			};
			add("gate", 1, 1);

			let pre: LocalPrefetch;
			try {
				pre = prefetch(repo, add);
			} catch (error) {
				pre = {
					found: false,
					outcome: "error",
					reasonCode: "transport_error",
					reason: capLine(
						collapseWhitespace(error instanceof Error ? error.message : String(error)),
						LOCAL_KNOWLEDGE_REASON_CHARS,
					),
				};
			}

			function prefetch(cleanRepo: string | undefined, log: typeof add): LocalPrefetch {
				const none = (reasonCode: KnowledgeReason, reason: string): LocalPrefetch => ({
					found: false,
					outcome: "none",
					reasonCode,
					reason,
				});
				if (!cleanRepo) {
					log("repo", 0, 0, "repo_unresolved");
					return none("repo_unresolved", "no git remote to look up");
				}
				log("repo", 1, 1);
				const { dir } = storeDirs(cwd, cleanRepo);
				const listed = listStorePaths(dir);
				if (!listed) {
					log("document_list", 0, 0, "namespace_not_found");
					return none("namespace_not_found", `no local knowledge base for ${cleanRepo}`);
				}
				log(
					"document_list",
					listed.listed,
					listed.paths.length,
					listed.paths.length === 0 ? "no_documents" : null,
				);
				if (listed.paths.length === 0)
					return none("no_documents", "local knowledge base has no documents");
				// Manifest gate: a stale, corrupt or tampered store is reported
				// with the existing vocabulary instead of being read. Legacy
				// stores without a manifest flow through as before.
				let liveHead = "";
				try {
					liveHead = resolveHead(cwd) ?? "";
				} catch {
					liveHead = "";
				}
				const integrity = verifyLocalStore(dir, { head: liveHead });
				if (integrity.status === "stale") {
					log("index_read", 1, 0, integrity.reasonCode);
					return none(integrity.reasonCode, integrity.reason);
				}
				if (integrity.status === "corrupt" || integrity.status === "checksum-mismatch") {
					log("index_read", 1, 0, integrity.reasonCode);
					return {
						found: false,
						outcome: integrity.outcome,
						reasonCode: integrity.reasonCode,
						reason: integrity.reason,
					};
				}
				if (!listed.paths.includes(INDEX)) {
					log("index_read", 0, 0);
					return { found: true, dir, paths: listed.paths, listed: listed.listed };
				}
				const index = readStoreFile(dir, INDEX);
				if (index === undefined) {
					log("index_read", 1, 0, "shape_mismatch");
					return {
						found: false,
						outcome: "error",
						reasonCode: "shape_mismatch",
						reason: `${INDEX}: no document content`,
					};
				}
				log("index_read", 1, 1);
				return { found: true, dir, paths: listed.paths, listed: listed.listed, index };
			}

			let reading: Promise<KnowledgeResult> | undefined;
			return {
				read(topic) {
					reading ??= readTopic(topic);
					return reading;
				},
				close() {
					// reason: disk reads hold no client or handle; the seam stays for interface symmetry
				},
			};

			async function readTopic(topic: string): Promise<KnowledgeResult> {
				const finish = (
					lookup: Omit<KnowledgeLookup, "ms" | "repo" | "stages" | "query" | "filters">,
					digest = "",
				): KnowledgeResult => ({
					lookup: {
						...(repo ? { repo } : {}),
						...lookup,
						query: queryRecord(topic),
						filters: { organization: false, maxDocs },
						stages: [...stages],
						ms: Math.max(0, now() - startedAt),
					},
					digest,
				});
				try {
					if (!pre.found) {
						const { outcome, reasonCode, reason } = pre;
						return finish({ outcome, reasonCode, reason, docs: [], chars: 0 });
					}
					const routing = routeDocuments({ index: pre.index, paths: pre.paths, topic, maxDocs });
					add(
						"routing_entries_parsed",
						routing.arrows,
						routing.entries,
						routing.entries === 0 ? "routing_table_missing" : null,
					);
					if (routing.entries === 0) {
						return finish({
							outcome: "none",
							reasonCode: "routing_table_missing",
							reason:
								pre.index === undefined
									? "index.md is not published"
									: "index.md has no routing entries",
							docs: [],
							chars: 0,
						});
					}
					add(
						"lexical_match",
						routing.entries,
						routing.overlap,
						routing.overlap === 0 ? "no_route_match" : null,
						routing.scores,
					);
					if (routing.selected.length === 0) {
						return finish({
							outcome: "none",
							reasonCode: "no_route_match",
							reason: `no routing entry overlaps the request (${routing.entries} entries, ${routing.overlap} overlap)`,
							docs: [],
							chars: 0,
						});
					}
					type Failed = { error: KnowledgeReason; reason: string };
					type ReadDoc = { path: string; content: string };
					// Every selected document is read or the lookup is an error: a partial digest would let the
					// clarifier settle questions from an incomplete picture, as with the Greptile reader.
					const fetched = routing.selected.map((path): ReadDoc | Failed => {
						const content = readStoreFile(pre.dir, path);
						return content === undefined
							? { error: "document_read_failed", reason: `${path}: no document content` }
							: { path, content };
					});
					if (signal?.aborted)
						return finish({
							outcome: "error",
							docs: [],
							chars: 0,
							reasonCode: "aborted",
							reason: "aborted",
						});
					const failure = fetched.find((doc): doc is Failed => "error" in doc);
					const reads = fetched.filter((doc): doc is ReadDoc => !("error" in doc));
					add("document_reads", routing.selected.length, reads.length, failure?.error ?? null);
					if (failure)
						return finish({
							outcome: "error",
							docs: [],
							chars: 0,
							reasonCode: failure.error,
							reason: failure.reason,
						});
					const docs = [
						...(pre.index !== undefined ? [{ path: INDEX, content: pre.index }] : []),
						...reads,
					];
					const digest = buildDigest({
						repoName: repo ?? "",
						version: undefined,
						docs,
						maxChars,
					});
					add("digest", docs.length, digest.length);
					return finish(
						{ outcome: "used", docs: docs.map((doc) => doc.path), chars: digest.length },
						digest,
					);
				} catch (error) {
					return finish({
						outcome: "error",
						docs: [],
						chars: 0,
						reasonCode: signal?.aborted ? "aborted" : "transport_error",
						reason: capLine(
							collapseWhitespace(error instanceof Error ? error.message : String(error)),
							LOCAL_KNOWLEDGE_REASON_CHARS,
						),
					});
				}
			}
		},
	};
}

/**
 * Tri-state store verdict for the hook seam (`defaultRecallKnowledge` in `src/claude/hook.ts`, next wave): a
 * `used` lookup is a local hit and serves locally; a `none` lookup (present root with no store for the
 * repository, stale HEAD, empty store, routing misses) and an `error` lookup (corrupt manifest, checksum mismatch,
 * transport) are local misses that fall through so the seam constructs the Greptile reader. `undefined` - this
 * factory returned no reader because the kb root is absent or the gate is off - likewise falls through (the seam's
 * existing `?? createGreptileKnowledge(...)` already does that). The only lookups that must not consult Greptile
 * are `used` and caller-`aborted` (the caller is gone; a Greptile call would abort too). Pure: safe to call from
 * the seam's lookup branch without touching the reader.
 */
export function shouldConsultGreptile(lookup: KnowledgeLookup | undefined): boolean {
	if (!lookup) return true;
	if (lookup.outcome === "used") return false;
	if (lookup.outcome === "error" && lookup.reasonCode === "aborted") return false;
	return true;
}
