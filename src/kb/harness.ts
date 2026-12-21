// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB generation equivalence harness (KB incremental-upgrade programme, Phase D).
 *
 * Compares two index DBs of the SAME repo head - an incremental generation
 * bundle and an independent full build - across four layers:
 *
 *  1. structural: tables present, `user_version`, `meta` provenance keys sane;
 *  2. accounting: `kb_files` row count == distinct paths in `chunks`,
 *     sum(kb_files.chunk_count) == chunk rows, lexical rows == chunk rows;
 *  3. semantic probes: the versioned probe set (`probe-set.json`) run against
 *     both DBs through the consumer's own ranking code path
 *     (`queryUnifiedIndex`, the function `buildKbPack` searches with) and the
 *     same injected embed client - top-k overlap is reported per probe and is
 *     the only toleranced layer (embedding float noise lives here);
 *  4. exact: per-file record sets (path → sorted `chunk_id|sha256(text)`
 *     records) must be EXACTLY equal; any difference is itemised per file and
 *     per chunk. Zero tolerance.
 *
 * Builder versions are read from each DB's `meta` (`kb.builder_version`): a
 * mismatch is reported as a VERSION_CHANGE verdict, never as drift - the two
 * sides were built by different builders, so record differences say nothing
 * about the incremental updater. Canonicalised dumps (per-file records,
 * sorted, builder-version stamped) are hashed so reports can be filed and
 * compared across runs.
 *
 * No model calls exist here beyond the injected `EmbedClient` (the existing
 * local TEI embeddings client); nothing in this module calls a chat LLM.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EmbedClient } from "./embed.ts";
import {
	assertSafeSqliteDbFile,
	generationBundlePath,
	isLiveGenerationEntry,
	isSafeRegularFile,
	sha256SafeRegularFile,
	type GenerationManifest,
	type GenerationPointer,
	readGenerationManifest,
	readGenerationPointer,
	removeSafeSnapshot,
	snapshotSafeRegularFile,
} from "./generations.ts";
import { queryUnifiedIndex } from "./local-knowledge.ts";

/** One semantic probe: a consumer-shaped query plus the files it came from. */
export interface KbProbe {
	id: string;
	filePaths: string[];
	queryText: string;
	topK: number;
}

/** The versioned probe set file (`probe-set.json` beside this module). */
export interface KbProbeSet {
	version: number;
	probes: KbProbe[];
}

/** Loads the shipped versioned probe set. Throws on a malformed file: a broken probe set must never silently pass. */
export function loadProbeSet(): KbProbeSet {
	const raw = readFileSync(join(import.meta.dir, "probe-set.json"), "utf8");
	const parsed = JSON.parse(raw) as KbProbeSet;
	if (
		typeof parsed.version !== "number" ||
		!Array.isArray(parsed.probes) ||
		parsed.probes.length === 0
	)
		throw new Error("kb probe set is malformed: expected {version, probes[]}");
	const ids = new Set<string>();
	for (const probe of parsed.probes) {
		if (typeof probe.id !== "string" || probe.id === "" || ids.has(probe.id))
			throw new Error(`kb probe set has a missing or duplicate probe id: ${String(probe.id)}`);
		ids.add(probe.id);
		if (!Array.isArray(probe.filePaths) || typeof probe.queryText !== "string" || !(probe.topK > 0))
			throw new Error(
				`kb probe ${probe.id} is malformed: expected filePaths[], queryText, topK > 0`,
			);
	}
	return parsed;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Opens a DB readonly via an fd-snapshotted copy (F-105): the safety check
 * and the SQLite open are not raced by a swap of the original path (or its
 * sidecars) to a symlink/FIFO/device, because SQLite opens our private
 * snapshot copy, never the caller-supplied path. The snapshot is removed
 * when `fn` returns (after the DB is closed).
 */
function withReadonlyDb<T>(dbPath: string, fn: (db: Database) => T, alreadySnapshot = false): T {
	if (alreadySnapshot) {
		// F-130: caller holds the one snapshot for this verify run; open it
		// directly instead of copying it again per layer.
		const db = new Database(dbPath, { readonly: true });
		try {
			return fn(db);
		} finally {
			db.close();
		}
	}
	// F-69/F-95: never hand a symlink/FIFO/oversize path - or a DB with an
	// unsafe/non-empty SQLite sidecar (readonly opens auto-open -wal/-shm) -
	// to SQLite in-process.
	if (!isSafeRegularFile(dbPath))
		throw new Error(
			`refusing to open non-regular or oversize index DB ${dbPath} (only verify regular files from a trusted source)`,
		);
	assertSafeSqliteDbFile(dbPath);
	const snapshot = snapshotSafeRegularFile(dbPath);
	try {
		const db = new Database(snapshot, { readonly: true });
		try {
			return fn(db);
		} finally {
			db.close();
		}
	} finally {
		removeSafeSnapshot(snapshot);
	}
}

function readMeta(db: Database): Map<string, string> {
	const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM meta").all();
	return new Map(rows.map((row) => [row.key, row.value]));
}

/** Layer 1 result for one DB. */
export interface StructuralReport {
	ok: boolean;
	tables: string[];
	userVersion: number;
	builderVersion: string | null;
	model: string | null;
	headSha: string | null;
	/** kb.generation stamp ("0" for a genuine full build), null when absent. */
	generation: string | null;
	/** kb.base_sha stamp (equals headSha for a full build), null when absent. */
	baseSha: string | null;
	problems: string[];
}

const REQUIRED_TABLES = ["chunks", "lexical", "meta", "kb_files"];
const REQUIRED_META_KEYS = [
	"model",
	"builtAt",
	"chunkCount",
	"docCount",
	"kb.generation",
	"kb.base_sha",
	"kb.head_sha",
	"kb.builder_version",
	"kb.generated_at",
];

/** Layer 1: schema shape and provenance sanity for one index DB. */
export function inspectStructure(dbPath: string, alreadySnapshot = false): StructuralReport {
	return withReadonlyDb(
		dbPath,
		(db) => {
			const problems: string[] = [];
			const tables = db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
				)
				.all()
				.map((row) => row.name);
			for (const table of REQUIRED_TABLES)
				if (!tables.includes(table)) problems.push(`missing table ${table}`);
			const versionRow = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
			const userVersion = versionRow?.user_version ?? -1;
			if (userVersion < 1) problems.push(`user_version is ${userVersion}, expected >= 1`);
			const meta = tables.includes("meta") ? readMeta(db) : new Map<string, string>();
			// kb.* provenance is always required: a legacy DB missing it must not
			// pass structural checks or certify equivalence.
			const requiredKeys = REQUIRED_META_KEYS;
			for (const key of requiredKeys) {
				const value = meta.get(key);
				// kb.base_sha may legitimately be empty (generation 0 of a non-git tree).
				if (value === undefined || (value === "" && key !== "kb.base_sha"))
					problems.push(`meta key ${key} missing or empty`);
			}
			const builderVersion = meta.get("kb.builder_version") ?? null;
			const headSha = meta.get("kb.head_sha") ?? null;
			if (headSha !== null && headSha !== "" && !/^[0-9a-f]{40}$/.test(headSha))
				problems.push(`meta kb.head_sha is not a commit sha: ${headSha}`);
			return {
				ok: problems.length === 0,
				tables,
				userVersion,
				builderVersion,
				model: meta.get("model") ?? null,
				headSha,
				generation: meta.get("kb.generation") ?? null,
				baseSha: meta.get("kb.base_sha") ?? null,
				problems,
			};
		},
		alreadySnapshot,
	);
}

/** Layer 2 result for one DB. */
export interface AccountingReport {
	ok: boolean;
	files: number;
	distinctChunkPaths: number;
	chunks: number;
	sumChunkCount: number;
	lexicalRows: number;
	problems: string[];
}

/** Layer 2: the per-file inventory must reconcile with the chunk rows it indexes. */
export function inspectAccounting(dbPath: string, alreadySnapshot = false): AccountingReport {
	return withReadonlyDb(
		dbPath,
		(db) => {
			const problems: string[] = [];
			const one = (sql: string): number => db.query<{ n: number }, []>(sql).get()?.n ?? -1;
			const files = one("SELECT COUNT(*) AS n FROM kb_files");
			const distinctChunkPaths = one("SELECT COUNT(DISTINCT path) AS n FROM chunks");
			const chunks = one("SELECT COUNT(*) AS n FROM chunks");
			const sumChunkCount = one("SELECT COALESCE(SUM(chunk_count), 0) AS n FROM kb_files");
			const lexicalRows = one("SELECT COUNT(*) AS n FROM lexical");
			const zeroChunkFiles = one(
				"SELECT COUNT(*) AS n FROM kb_files WHERE COALESCE(chunk_count, 0) = 0",
			);
			if (files !== distinctChunkPaths + zeroChunkFiles)
				problems.push(
					`kb_files rows ${files} != distinct chunk paths ${distinctChunkPaths} + zero-chunk kb_files rows ${zeroChunkFiles}`,
				);
			if (sumChunkCount !== chunks)
				problems.push(`sum(kb_files.chunk_count) ${sumChunkCount} != chunk rows ${chunks}`);
			if (lexicalRows !== chunks)
				problems.push(`lexical rows ${lexicalRows} != chunk rows ${chunks}`);
			const orphan = one(
				"SELECT COUNT(*) AS n FROM chunks c LEFT JOIN kb_files f ON f.path = c.path WHERE f.path IS NULL",
			);
			if (orphan !== 0) problems.push(`${orphan} chunk rows have no kb_files row`);
			return {
				ok: problems.length === 0,
				files,
				distinctChunkPaths,
				chunks,
				sumChunkCount,
				lexicalRows,
				problems,
			};
		},
		alreadySnapshot,
	);
}

/** One file whose chunk record set differs between the two DBs, itemised per chunk record. */
interface FileDelta {
	path: string;
	onlyInA: string[];
	onlyInB: string[];
}

/** Layer 4 result: exact per-file record-set equality (zero tolerance). */
export interface ExactReport {
	ok: boolean;
	filesCompared: number;
	filesOnlyInA: string[];
	filesOnlyInB: string[];
	differingFiles: FileDelta[];
	dumpHashA: string;
	dumpHashB: string;
}

function sha256Bytes(bytes: Uint8Array | string | null): string {
	if (bytes === null) return "";
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * path → sorted records hashing every consumer-visible chunk field: id, span,
 * kind, tokens, model, text, embedding blob, and lexical terms/content.
 * Hashing only text would certify corrupted embeddings/lexical rows.
 */
/** readMeta that tolerates a missing meta table (structural layer reports it; never throw here). */
function readMetaSafe(db: Database): Map<string, string> {
	try {
		return readMeta(db);
	} catch {
		return new Map<string, string>();
	}
}

function perFileRecords(db: Database): { byPath: Map<string, string[]>; hadError: boolean } {
	let hadError = false;
	type ChunkRow = {
		chunk_id: string;
		path: string;
		span: string;
		kind: string;
		text: string;
		tokens: number;
		embedding: Uint8Array | null;
		model: string | null;
	};
	let rows: ChunkRow[] = [];
	try {
		rows = db
			.query<ChunkRow, []>(
				"SELECT chunk_id, path, span, kind, text, tokens, embedding, model FROM chunks ORDER BY path, chunk_id",
			)
			.all();
	} catch {
		// Missing chunks table is a structural failure elsewhere; empty records
		// (never an exception escaping verifyEquivalence) - F-119.
		hadError = true;
		rows = [];
	}
	const lexical = new Map<string, string>();
	try {
		for (const row of db
			.query<{ chunk_id: string; terms: string; content: string }, []>(
				"SELECT chunk_id, terms, content FROM lexical",
			)
			.all())
			lexical.set(row.chunk_id, sha256Hex(JSON.stringify([row.terms, row.content])));
	} catch {
		hadError = true;
		// Missing lexical table is a structural failure elsewhere; records then
		// hash the absent lexical row as empty instead of throwing here.
	}
	const byPath = new Map<string, string[]>();
	for (const row of rows) {
		const record = `${row.chunk_id}|${JSON.stringify([row.span, row.kind, row.tokens, row.model ?? "", sha256Hex(row.text), sha256Bytes(row.embedding), lexical.get(row.chunk_id) ?? ""])}`;
		const list = byPath.get(row.path);
		if (list === undefined) byPath.set(row.path, [record]);
		else list.push(record);
	}
	for (const list of byPath.values()) list.sort();
	try {
		for (const row of db.query<{ path: string }, []>("SELECT path FROM kb_files").all())
			if (!byPath.has(row.path)) byPath.set(row.path, []);
	} catch {
		hadError = true;
		// Missing kb_files is a structural failure elsewhere.
	}
	return { byPath, hadError };
}

function dumpFromRecords(
	meta: Map<string, string>,
	byPath: Map<string, string[]>,
): { dump: string; hash: string } {
	const entries = [...byPath.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([path, records]) => [path, records]);
	const dump = `${JSON.stringify({ builderVersion: meta.get("kb.builder_version") ?? "", headSha: meta.get("kb.head_sha") ?? "", model: meta.get("model") ?? "", entries })}\n`;
	return { dump, hash: sha256Hex(dump) };
}

/** Canonicalised dump: sorted per-file records stamped with the builder version; hashed for filing. */
export function canonicalDump(dbPath: string): { dump: string; hash: string } {
	return withReadonlyDb(dbPath, (db) =>
		dumpFromRecords(readMetaSafe(db), perFileRecords(db).byPath),
	);
}

/** Layer 4: exact per-file record-set comparison between two DBs of the same head. */
export function compareExact(
	dbPathA: string,
	dbPathB: string,
	alreadySnapshot = false,
): ExactReport {
	return withReadonlyDb(
		dbPathA,
		(dbA) =>
			withReadonlyDb(
				dbPathB,
				(dbB) => {
					const aRec = perFileRecords(dbA);
					const bRec = perFileRecords(dbB);
					const a = aRec.byPath;
					const b = bRec.byPath;
					const dumpHashA = dumpFromRecords(readMetaSafe(dbA), a).hash;
					const dumpHashB = dumpFromRecords(readMetaSafe(dbB), b).hash;
					const filesOnlyInA = [...a.keys()].filter((path) => !b.has(path)).sort();
					const filesOnlyInB = [...b.keys()].filter((path) => !a.has(path)).sort();
					const differingFiles: FileDelta[] = [];
					for (const [path, recordsA] of a) {
						const recordsB = b.get(path);
						if (recordsB === undefined) continue;
						// Multiset diff: surplus duplicates are differences too (Set
						// semantics would mask a record present with wrong multiplicity).
						const surplus = (source: string[], other: string[]): string[] => {
							const counts = new Map<string, number>();
							for (const record of other) counts.set(record, (counts.get(record) ?? 0) + 1);
							const extra: string[] = [];
							for (const record of source) {
								const available = counts.get(record) ?? 0;
								if (available > 0) counts.set(record, available - 1);
								else extra.push(record);
							}
							return extra;
						};
						const onlyInA = surplus(recordsA, recordsB);
						const onlyInB = surplus(recordsB, recordsA);
						if (onlyInA.length > 0 || onlyInB.length > 0)
							differingFiles.push({ path, onlyInA, onlyInB });
					}
					differingFiles.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
					return {
						// F-123: a side that read zero rows due to a caught error never certifies ok.
						ok:
							!aRec.hadError &&
							!bRec.hadError &&
							filesOnlyInA.length === 0 &&
							filesOnlyInB.length === 0 &&
							differingFiles.length === 0,
						filesCompared: new Set([...a.keys(), ...b.keys()]).size,
						filesOnlyInA,
						filesOnlyInB,
						differingFiles,
						dumpHashA,
						dumpHashB,
					};
				},
				alreadySnapshot,
			),
		alreadySnapshot,
	);
}

/** Layer 3 result for one probe: ranked paths from both DBs and their top-k overlap. */
interface ProbeComparison {
	id: string;
	topK: number;
	rankedA: string[];
	rankedB: string[];
	overlap: number;
	top1A: string | null;
	top1B: string | null;
	top1Equal: boolean;
}

/**
 * Layer 3: runs each probe against both DBs through the consumer's ranking
 * code path (`queryUnifiedIndex`) with one shared embedded query vector per
 * probe, so the only difference between the two rankings is the DB content.
 */
async function runProbes(
	dbPathA: string,
	dbPathB: string,
	embed: Pick<EmbedClient, "embedBatch">,
	probes: KbProbe[],
): Promise<ProbeComparison[]> {
	if (probes.length === 0)
		throw new Error("probe set is empty: refusing to certify equivalence with no semantic layer");
	const out: ProbeComparison[] = [];
	// Snapshot via O_NOFOLLOW fds so a swap after assertSafeSqliteDbFile
	// cannot redirect queryUnifiedIndex's path-based SQLite opens (F-108).
	// F-124 assumption: this by-path protection depends entirely on
	// snapshotSafeRegularFile's mkdtemp dir being private (0700, created by
	// mkdtempSync) and the snapshot file being O_EXCL-created inside it; a
	// same-uid attacker in that dir is outside the threat model, and the
	// per-probe re-assert below races the same swap it guards (snapshots
	// are never re-snapshotted).
	// F-130: callers pass the once-made snapshots; do not re-snapshot here.
	const snapA = dbPathA;
	const snapB = dbPathB;
	try {
		for (const probe of probes) {
			const embedded = await embed.embedBatch([probe.queryText]);
			const vector = embedded.vectors[0];
			if (vector === undefined) throw new Error(`probe ${probe.id}: embedder returned no vector`);
			// F-103: re-gate at probe time; a DB swapped after the structural
			// check (TOCTOU) must not be opened by queryUnifiedIndex unchecked.
			assertSafeSqliteDbFile(snapA);
			assertSafeSqliteDbFile(snapB);
			const rankedA = queryUnifiedIndex(snapA, vector, probe.topK).paths.map((hit) => hit.path);
			const rankedB = queryUnifiedIndex(snapB, vector, probe.topK).paths.map((hit) => hit.path);
			const setB = new Set(rankedB);
			const shared = rankedA.filter((path) => setB.has(path)).length;
			const denom = Math.max(rankedA.length, rankedB.length);
			out.push({
				id: probe.id,
				topK: probe.topK,
				rankedA,
				rankedB,
				overlap: denom === 0 ? 1 : shared / denom,
				top1A: rankedA[0] ?? null,
				top1B: rankedB[0] ?? null,
				top1Equal: (rankedA[0] ?? null) === (rankedB[0] ?? null),
			});
		}
		return out;
	} finally {
		// Caller owns snapA/snapB (F-130) and removes them.
	}
}

/** Pointer-chain linkage result (manifests vs pointer, base/head chaining). */
export interface ChainReport {
	ok: boolean;
	problems: string[];
}

/** Verifies the pointer/manifest chain in a generations dir: linkage, hashes of record, head continuity. */
export function checkPointerChain(dir: string): ChainReport {
	const problems: string[] = [];
	let pointer: GenerationPointer | null;
	try {
		pointer = readGenerationPointer(dir);
	} catch (error) {
		// Corrupt pointer is a chain problem (ok:false), never a throw (F-104).
		return {
			ok: false,
			problems: [
				`corrupt generations pointer in ${dir}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}
	if (pointer === null) return { ok: false, problems: [`no generations pointer in ${dir}`] };
	// Pointer shape: strictly ascending, contiguous from the first entry,
	// no duplicates, and the current generation must have an entry.
	{
		const seen = new Set<number>();
		let prev = -Infinity;
		for (const entry of pointer.generations) {
			if (seen.has(entry.generation))
				problems.push(`gen ${entry.generation}: duplicate pointer entry`);
			seen.add(entry.generation);
			if (entry.generation <= prev)
				problems.push(`gen ${entry.generation}: pointer generations not strictly ascending`);
			if (prev !== -Infinity && entry.generation !== prev + 1)
				problems.push(
					`gen ${entry.generation}: pointer generations not contiguous (after ${prev})`,
				);
			prev = entry.generation;
		}
		if (!seen.has(pointer.currentGeneration))
			problems.push(`pointer currentGeneration ${pointer.currentGeneration} has no entry`);
		// Anchor at generation 0 (bootstrap): a truncated pointer starting
		// above 0 is not a valid chain even if the remainder is contiguous.
		if (pointer.generations.length === 0)
			problems.push("pointer has no generations (expected chain anchored at generation 0)");
		else if (pointer.generations[0]?.generation !== 0)
			problems.push(
				`pointer chain not anchored at generation 0 (first entry is gen ${pointer.generations[0]?.generation})`,
			);
	}
	const manifests = new Map<number, GenerationManifest>();
	for (const entry of pointer.generations) {
		if (manifests.has(entry.generation)) continue;
		// Bundle file itself (not just pointer/manifest records) for live
		// entries: existence, sha256, and meta provenance cross-checked.
		if (isLiveGenerationEntry(entry)) {
			const bundlePath = generationBundlePath(dir, entry);
			if (bundlePath === null) {
				problems.push(`gen ${entry.generation}: unsafe bundleFile ${entry.bundleFile}`);
			} else if (!isSafeRegularFile(bundlePath)) {
				let missing = false;
				try {
					lstatSync(bundlePath);
				} catch {
					missing = true;
				}
				problems.push(
					`gen ${entry.generation}: bundle ${entry.bundleFile} is ${missing ? "missing" : "unreadable (non-regular or oversize)"}`,
				);
			} else {
				// F-116: hash and provenance read ONE snapshot, bound together.
				let chainSnap: string | undefined;
				try {
					chainSnap = snapshotSafeRegularFile(bundlePath);
				} catch {
					problems.push(`gen ${entry.generation}: bundle ${entry.bundleFile} is unreadable`);
				}
				let actual: string | null = null;
				if (chainSnap !== undefined) {
					try {
						actual = sha256SafeRegularFile(chainSnap);
					} catch {
						actual = null;
					}
				}
				if (actual !== null && actual !== entry.sha256)
					problems.push(`gen ${entry.generation}: bundle sha256 != pointer sha256`);
				try {
					if (chainSnap === undefined) throw new Error("no bundle snapshot");
					const st = inspectStructure(chainSnap, true);
					if (
						!st.builderVersion ||
						!st.headSha ||
						st.headSha !== entry.headSha ||
						st.problems.some((p) => p.startsWith("meta key kb."))
					)
						problems.push(
							`gen ${entry.generation}: bundle kb.head_sha ${st.headSha ?? "<missing>"} != pointer headSha ${entry.headSha} (kb provenance missing/incomplete)`,
						);
				} catch {
					problems.push(`gen ${entry.generation}: bundle provenance unreadable`);
				} finally {
					if (chainSnap !== undefined) removeSafeSnapshot(chainSnap);
				}
			}
		}
		const live = isLiveGenerationEntry(entry);
		let manifest: GenerationManifest | null;
		try {
			manifest = readGenerationManifest(dir, entry.generation);
		} catch {
			manifest = null;
		}
		if (manifest === null) {
			if (live) problems.push(`gen ${entry.generation}: manifest ${entry.manifestFile} unreadable`);
			continue;
		}
		manifests.set(entry.generation, manifest);
		// F-104: validate every readable manifest against its pointer entry,
		// live or not - a quarantined/pruned parent manifest must not be able
		// to satisfy linkage below while silently disagreeing with the pointer.
		if (manifest.headSha !== entry.headSha)
			problems.push(
				`gen ${entry.generation}: manifest headSha ${manifest.headSha} != pointer headSha ${entry.headSha}`,
			);
		if (manifest.dbSha256 !== entry.sha256)
			problems.push(`gen ${entry.generation}: manifest dbSha256 != pointer bundle sha256`);
		if (manifest.generation !== entry.generation)
			problems.push(`gen ${entry.generation}: manifest generation is ${manifest.generation}`);
	}
	// Link live generations only: a quarantined/pruned generation between
	// two live ones is skipped, but a live gen whose parent is that skipped
	// gen chains through it (baseSha must match the parent manifest).
	const liveGens = new Set(
		pointer.generations.filter((e) => isLiveGenerationEntry(e)).map((e) => e.generation),
	);
	const sorted = [...manifests.values()]
		.filter((m) => liveGens.has(m.generation))
		.sort((a, b) => a.generation - b.generation);
	for (let i = 1; i < sorted.length; i++) {
		const prev = sorted[i - 1] as GenerationManifest;
		const cur = sorted[i] as GenerationManifest;
		const parent = manifests.get(cur.parentGeneration);
		const parentOk =
			parent !== undefined &&
			pointer.generations.some((e) => e.generation === cur.parentGeneration) &&
			(cur.parentGeneration === prev.generation ||
				(cur.parentGeneration > prev.generation && cur.parentGeneration < cur.generation));
		if (!parentOk)
			problems.push(
				`gen ${cur.generation}: parentGeneration ${cur.parentGeneration} != previous live generation ${prev.generation}`,
			);
		const parentEntry = pointer.generations.find((e) => e.generation === cur.parentGeneration);
		if (
			parent !== undefined &&
			(parentEntry === undefined ||
				parent.headSha !== parentEntry.headSha ||
				parent.dbSha256 !== parentEntry.sha256 ||
				parent.generation !== parentEntry.generation)
		)
			problems.push(
				`gen ${cur.generation}: parent gen ${cur.parentGeneration} manifest does not match its pointer entry`,
			);
		if (parent !== undefined && cur.baseSha !== parent.headSha)
			problems.push(
				`gen ${cur.generation}: baseSha ${cur.baseSha} != gen ${parent.generation} headSha ${parent.headSha}`,
			);
	}
	const current = manifests.get(pointer.currentGeneration);
	if (current !== undefined && current.headSha !== pointer.headSha)
		problems.push(`pointer headSha ${pointer.headSha} != current gen headSha ${current.headSha}`);
	return { ok: problems.length === 0, problems };
}

/** The four-layer verdict. `VERSION_CHANGE` only when every other layer passes; any hard failure is `MISMATCH` even under version skew (F-102). */
type EquivalenceVerdict = "EQUIVALENT" | "MISMATCH" | "VERSION_CHANGE";

/** Full harness report over one pair of DBs. */
export interface HarnessReport {
	verdict: EquivalenceVerdict;
	structural: { a: StructuralReport; b: StructuralReport; ok: boolean };
	accounting: { a: AccountingReport; b: AccountingReport; ok: boolean };
	exact: ExactReport;
	probes: ProbeComparison[];
	meanProbeOverlap: number;
	minProbeOverlap: number;
	chain: ChainReport | null;
}

export interface VerifyEquivalenceOptions {
	/** The incremental generation DB. */
	dbA: string;
	/** The independent full-build DB of the same head. */
	dbB: string;
	embed: Pick<EmbedClient, "embedBatch">;
	/** Probe set override; defaults to the shipped versioned set. */
	probes?: KbProbe[];
	/** When given, the generations dir whose pointer chain is also checked. */
	chainDir?: string;
}

/**
 * Runs all four layers and folds them into one verdict.
 * Trust boundary: both DB paths are opened in-process by the native SQLite
 * engine (read-only). Only verify DBs from a trusted source - a crafted
 * SQLite file from an untrusted party is code-path exposure, not mere data.
 */
export async function verifyEquivalence(opts: VerifyEquivalenceOptions): Promise<HarnessReport> {
	// F-103: dbA/dbB must be distinct files (lexical, dev/ino hardlink, and
	// realpath-through-symlinked-parent all count as the same file).
	{
		let sameFile = resolve(opts.dbA) === resolve(opts.dbB);
		try {
			const a = lstatSync(opts.dbA);
			const b = lstatSync(opts.dbB);
			sameFile = sameFile || (a.dev === b.dev && a.ino === b.ino);
		} catch {
			// Missing/unreadable DBs surface via the structural layer below.
		}
		if (!sameFile) {
			try {
				sameFile = realpathSync(opts.dbA) === realpathSync(opts.dbB);
			} catch {
				// Fall through with lexical/dev-ino result.
			}
		}
		if (sameFile)
			throw new Error("dbA and dbB must be different files (independent full-build DB required)");
	}
	// F-113: a byte copy at a distinct path is not an independent full
	// build however distinct its dev/ino. Identical bytes can never
	// certify equivalence against itself.
	let shaA: string | null = null;
	let shaB: string | null = null;
	try {
		shaA = sha256SafeRegularFile(opts.dbA);
	} catch {
		// Surfaces via the structural layer below.
	}
	try {
		shaB = sha256SafeRegularFile(opts.dbB);
	} catch {
		// Surfaces via the structural layer below.
	}
	// F-122: bound into hardOk below as well as throwing here, so relaxing
	// the throw later cannot certify a byte copy as an independent build.
	const byteIdentical = shaA !== null && shaA === shaB;
	if (byteIdentical)
		throw new Error(
			"dbA and dbB are byte-identical (independent full-build DB required; a copy of the bundle is not a full build)",
		);
	// Refuse unsafe/non-empty SQLite sidecars on the originals before
	// snapshotting only the main DB files: opening the original path would
	// see WAL-carried rows a main-file snapshot silently ignores.
	assertSafeSqliteDbFile(opts.dbA);
	assertSafeSqliteDbFile(opts.dbB);
	// F-130: snapshot each DB once for the whole verify run and reuse it
	// across structural/accounting/exact/probe layers.
	const snapA = snapshotSafeRegularFile(opts.dbA);
	let snapB: string;
	try {
		snapB = snapshotSafeRegularFile(opts.dbB);
	} catch (error) {
		removeSafeSnapshot(snapA);
		throw error;
	}
	try {
		// F-119: unsafe-file refusals still throw.
		const isUnsafeOpenError = (error: unknown): boolean =>
			error instanceof Error && /refusing to open|sidecar|non-regular/i.test(error.message);
		// A regular file that is not a SQLite database (or a malformed/
		// truncated DB) must yield a MISMATCH structural report, not throw
		// from the sqlite_master query past the --json report.
		const safeStructural = (path: string): StructuralReport => {
			try {
				return inspectStructure(path, true);
			} catch (error) {
				if (isUnsafeOpenError(error)) throw error;
				return {
					ok: false,
					tables: [],
					userVersion: -1,
					builderVersion: null,
					model: null,
					headSha: null,
					generation: null,
					baseSha: null,
					problems: [
						`unreadable database: ${error instanceof Error ? error.message : String(error)}`,
					],
				};
			}
		};
		const structuralA = safeStructural(snapA);
		const structuralB = safeStructural(snapB);
		// F-119: a regular SQLite DB missing chunks/kb_files/lexical/meta tables
		// must yield a MISMATCH report, not an escaped exception from the
		// accounting/exact/probe layers. Unsafe-file refusals still throw.
		const failedAccounting = (structural: StructuralReport, error?: unknown): AccountingReport => ({
			ok: false,
			files: 0,
			distinctChunkPaths: 0,
			chunks: 0,
			sumChunkCount: 0,
			lexicalRows: 0,
			problems: [
				...structural.problems,
				...(error !== undefined
					? [`accounting unreadable: ${error instanceof Error ? error.message : String(error)}`]
					: []),
			],
		});
		const safeAccounting = (path: string, structural: StructuralReport): AccountingReport => {
			if (REQUIRED_TABLES.some((t) => !structural.tables.includes(t)))
				return failedAccounting(structural);
			try {
				return inspectAccounting(path, true);
			} catch (error) {
				if (isUnsafeOpenError(error)) throw error;
				return failedAccounting(structural, error);
			}
		};
		const accountingA = safeAccounting(snapA, structuralA);
		const accountingB = safeAccounting(snapB, structuralB);
		const missingCore =
			REQUIRED_TABLES.some((t) => !structuralA.tables.includes(t)) ||
			REQUIRED_TABLES.some((t) => !structuralB.tables.includes(t));
		// F-121: an explicit empty probe array certifies nothing.
		let probesFailed = missingCore || (opts.probes !== undefined && opts.probes.length === 0);
		const failedExact = (): ExactReport => ({
			ok: false,
			filesCompared: 0,
			filesOnlyInA: [],
			filesOnlyInB: [],
			differingFiles: [],
			dumpHashA: "",
			dumpHashB: "",
		});
		let exact: ExactReport;
		if (missingCore) {
			exact = failedExact();
		} else {
			try {
				exact = compareExact(snapA, snapB, true);
			} catch (error) {
				if (isUnsafeOpenError(error)) throw error;
				probesFailed = true;
				exact = failedExact();
			}
		}
		let probes: ProbeComparison[] = [];
		if (!missingCore) {
			try {
				probes = await runProbes(snapA, snapB, opts.embed, opts.probes ?? loadProbeSet().probes);
			} catch (error) {
				if (isUnsafeOpenError(error)) throw error;
				probesFailed = true;
				probes = [];
			}
		}
		const chain = opts.chainDir !== undefined ? checkPointerChain(opts.chainDir) : null;
		// F-70: with a chainDir, dbA must be the current pointer entry's bundle
		// (canonical path, recorded sha256, pointer headSha) - not any pair of
		// DBs that happen to agree with each other.
		let chainBindingOk = true;
		if (opts.chainDir !== undefined) {
			let pointer: GenerationPointer | null;
			try {
				pointer = readGenerationPointer(opts.chainDir);
			} catch {
				pointer = null;
			}
			const entry = pointer?.generations.find((e) => e.generation === pointer.currentGeneration);
			const expected =
				pointer !== null && entry !== undefined ? generationBundlePath(opts.chainDir, entry) : null;
			let shaOk = false;
			if (entry !== undefined) {
				try {
					shaOk = sha256SafeRegularFile(opts.dbA) === entry.sha256;
				} catch {
					shaOk = false;
				}
			}
			chainBindingOk =
				pointer !== null &&
				entry !== undefined &&
				isLiveGenerationEntry(entry) &&
				expected !== null &&
				resolve(opts.dbA) === resolve(expected) &&
				structuralA.headSha === pointer.headSha &&
				structuralA.generation === String(entry.generation) &&
				// F-113: --against must not be any recorded generation bundle
				// (a copy/path reuse of a chain bundle is not a full build).
				(shaB === null || !pointer.generations.some((e) => e.sha256 === shaB)) &&
				shaOk;
		}
		const versionChange = structuralA.builderVersion !== structuralB.builderVersion;
		// F-119: no probes ran (missing core tables / failed probe run) is
		// 0 overlap, never a false claim of perfect overlap.
		const meanProbeOverlap =
			probes.length === 0
				? 0
				: probes.reduce((sum, probe) => sum + probe.overlap, 0) / probes.length;
		const minProbeOverlap =
			probes.length === 0 ? 0 : Math.min(...probes.map((probe) => probe.overlap));
		// F-113: dbB must carry genuine full-build provenance (generation 0,
		// base == head as stamped by buildUnifiedIndex), not an incremental
		// bundle stamped with its generation/base.
		const fullBuildB =
			structuralB.generation === "0" &&
			structuralB.baseSha !== null &&
			structuralB.baseSha === structuralB.headSha;
		const hardOk =
			!byteIdentical &&
			!probesFailed &&
			fullBuildB &&
			structuralA.ok &&
			structuralB.ok &&
			structuralA.model === structuralB.model &&
			accountingA.ok &&
			accountingB.ok &&
			exact.ok &&
			// Provenance is part of equivalence: identical records stamped with
			// different headSha/builder provenance (dump hashes differ) must not
			// certify EQUIVALENT.
			exact.dumpHashA === exact.dumpHashB &&
			structuralA.headSha === structuralB.headSha &&
			// Probes share one embedded vector per probe, so identical DBs must
			// rank identically; a degraded overlap must never certify EQUIVALENT.
			probes.every((probe) => probe.overlap === 1 && probe.top1Equal) &&
			(chain === null || chain.ok) &&
			chainBindingOk;
		// F-102: hardOk includes dump-hash equality (builder-version stamped), so
		// it is false whenever versions differ. VERSION_CHANGE is only honest
		// when every non-version hard layer passes; otherwise MISMATCH.
		const hardCoreOk =
			!byteIdentical &&
			!probesFailed &&
			fullBuildB &&
			structuralA.ok &&
			structuralB.ok &&
			structuralA.model === structuralB.model &&
			accountingA.ok &&
			accountingB.ok &&
			exact.ok &&
			structuralA.headSha === structuralB.headSha &&
			probes.every((probe) => probe.overlap === 1 && probe.top1Equal) &&
			(chain === null || chain.ok) &&
			chainBindingOk;
		return {
			verdict: hardOk ? "EQUIVALENT" : versionChange && hardCoreOk ? "VERSION_CHANGE" : "MISMATCH",
			structural: { a: structuralA, b: structuralB, ok: structuralA.ok && structuralB.ok },
			accounting: { a: accountingA, b: accountingB, ok: accountingA.ok && accountingB.ok },
			exact,
			probes,
			meanProbeOverlap,
			minProbeOverlap,
			chain,
		};
	} finally {
		removeSafeSnapshot(snapA);
		removeSafeSnapshot(snapB);
	}
}
