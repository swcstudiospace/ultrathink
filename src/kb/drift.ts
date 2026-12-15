// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * KB generation drift detection, reconciliation cadence, and quarantine
 * (KB incremental-upgrade programme, Phase D).
 *
 * Drift signals are computed per upgrade from the manifest + pointer history
 * of a generations dir, against the live bundle:
 *
 *  (a) counts coherence - the manifest's recorded counts vs the bundle's own
 *      accounting layer (harness layer 2);
 *  (b) hash coherence - the bundle file's recomputed sha256 vs the pointer
 *      entry and the manifest's `dbSha256` (this is also the consumer-side
 *      check: `verifyBundle` must pass before a bundle is used);
 *  (c) probe spot-check - a subset of the versioned probe set re-run against
 *      the current bundle and compared with the previous generation's filed
 *      results; a probe whose top-1 changed while none of its files were in
 *      the generation's changed set is a signal.
 *
 * Reconciliation cadence (`reconciliationDue`): due when a drift signal
 * breaches, OR merges since the last reconciliation >= 50, OR days since >=
 * 30, OR the builder version changed since the last reconciliation (defaults
 * 50 / 30, the kb.json conventions). Reconciliation execution is a full build
 * published as a new generation THROUGH the same integrity path as every
 * other generation (`applyGeneration`'s escalation path), with the manifest
 * recording `escalatedToFullBuild: true` and
 * `escalationReason: "reconciliation:<trigger>"`.
 *
 * Quarantine: a generation entry is marked `status: "quarantined"` in the
 * pointer, the pointer's current generation reverts to the prior
 * non-quarantined generation, and a quarantine record JSON is written beside
 * the pointer. The bundle itself is never deleted by quarantine.
 *
 * No model calls exist here beyond the injected `EmbedClient` (the existing
 * local TEI embeddings client); nothing in this module calls a chat LLM.
 */
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { EmbedClient } from "./embed.ts";
import {
	acquireLock,
	applyGeneration,
	assertSafeSqliteDbFile,
	assertSafeWriteParentDir,
	generationBundlePath,
	GenerationError,
	isLiveGenerationEntry,
	isSafeRegularFile,
	readSafeRegularFileText,
	sha256SafeRegularFile,
	sqliteSidecarProblem,
	type GenerationDeps,
	type GenerationManifest,
	type GenerationPointer,
	readGenerationManifest,
	readGenerationPointer,
	removeSafeSnapshot,
	snapshotSafeRegularFile,
} from "./generations.ts";
import {
	checkPointerChain,
	inspectAccounting,
	inspectStructure,
	type KbProbe,
	loadProbeSet,
} from "./harness.ts";
import { queryUnifiedIndex } from "./local-knowledge.ts";

function generationsDir(dir: string): string {
	return join(resolve(dir), "generations");
}

function pointerPath(dir: string): string {
	return join(resolve(dir), "generations.json");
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
	// walk from "/" via /proc/self/fd), identity re-verified on the fd, so
	// a swapped symlinked parent cannot redirect pointer/quarantine writes.
	let parentFd: number | undefined;
	// F-124: `walked` is tracked outside the try so a failed component open
	// (or fstat) closes the in-progress walk fd instead of leaking it.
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
	// F-124: fd starts at -1 inside the try so an openSync(tmp) throw still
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
	if (parentFd !== undefined) closeSync(parentFd);
}

function readJsonFile<T>(path: string): T | null {
	try {
		return JSON.parse(readSafeRegularFileText(path)) as T;
	} catch {
		return null;
	}
}

/** Consumer-side bundle integrity: the bundle on disk must hash to the pointer's record before use. */
export interface BundleVerification {
	ok: boolean;
	generation: number;
	bundleFile: string;
	expectedSha256: string;
	actualSha256: string | null;
	detail: string;
	/** Every failure found, e.g. "manifest" alone vs "manifest"+"meta"; absent on legacy literals. */
	failures?: string[];
}

/**
 * Recomputes the sha256 of a generation's bundle file and compares it with
 * the pointer entry. A mismatch (or a missing bundle) means the bundle must
 * NOT be used; the pointer is left untouched either way.
 */
export function verifyBundle(dir: string, generation?: number): BundleVerification {
	// Never-throw contract: a corrupt pointer (crafted generations.json) is a
	// verification failure (ok:false), not a GenerationError for callers.
	let pointer: GenerationPointer | null;
	try {
		pointer = readGenerationPointer(dir);
	} catch (error) {
		return {
			ok: false,
			generation: generation ?? -1,
			bundleFile: "",
			expectedSha256: "",
			actualSha256: null,
			detail: `corrupt generations pointer in ${resolve(dir)}: ${error instanceof Error ? error.message : String(error)}`,
			failures: ["corrupt-pointer"],
		};
	}
	if (pointer === null)
		return {
			ok: false,
			generation: generation ?? -1,
			bundleFile: "",
			expectedSha256: "",
			actualSha256: null,
			detail: `no generations pointer in ${resolve(dir)}`,
			failures: ["missing-pointer"],
		};
	const target = generation ?? pointer.currentGeneration;
	const entry = pointer.generations.find((e) => e.generation === target);
	if (entry === undefined)
		return {
			ok: false,
			generation: target,
			bundleFile: "",
			expectedSha256: "",
			actualSha256: null,
			detail: `generation ${target} is not in the pointer`,
		};
	const bundlePath = generationBundlePath(dir, entry);
	if (bundlePath === null)
		return {
			ok: false,
			generation: target,
			bundleFile: entry.bundleFile,
			expectedSha256: entry.sha256,
			actualSha256: null,
			detail: `generation ${target} has an unsafe bundleFile in the pointer`,
		};
	if (entry.pruned === true || entry.status === "quarantined")
		return {
			ok: false,
			generation: target,
			bundleFile: entry.bundleFile,
			expectedSha256: entry.sha256,
			actualSha256: null,
			detail: `generation ${target} is ${entry.pruned === true ? "pruned" : "quarantined"} and must not be treated as live`,
		};
	if (!existsSync(bundlePath))
		return {
			ok: false,
			generation: target,
			bundleFile: entry.bundleFile,
			expectedSha256: entry.sha256,
			actualSha256: null,
			detail: `bundle ${entry.bundleFile} is missing`,
		};
	// Hash first: a missing manifest must still surface the bundle's actual
	// sha so drift detection can report hash-mismatch, not missing-bundle.
	// A directory/FIFO/unreadable bundle (or one racing to deletion) is a
	// verification failure (ok:false), never a throw for callers.
	let actual: string;
	try {
		actual = sha256File(bundlePath);
	} catch (error) {
		return {
			ok: false,
			generation: target,
			bundleFile: entry.bundleFile,
			expectedSha256: entry.sha256,
			actualSha256: null,
			detail: `bundle ${entry.bundleFile} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	// Enforce ALL internal records, not just the pointer: the manifest must
	// exist and agree on generation/headSha/dbSha256, and the pointer must be
	// anchored at generation 0. Callers must gate consumption on this result.
	let manifest: GenerationManifest | null;
	try {
		manifest = readGenerationManifest(dir, target);
	} catch {
		manifest = null;
	}
	const manifestOk =
		manifest !== null &&
		manifest.generation === target &&
		manifest.headSha === entry.headSha &&
		manifest.dbSha256 === entry.sha256;
	const anchored = pointer.generations[0]?.generation === 0;
	// A published bundle is immutable and sidecar-free (assertBundleFolded
	// deletes -wal/-shm/-journal at publish). A non-empty -wal sidecar means
	// a post-publish write landed outside the hashed main file -- readers
	// would see it, the sha would not. Count it as a hash mismatch.
	// F-97: lstat-based gate (sqliteSidecarProblem) - a FIFO/device/dangling
	// symlink -wal reports size 0 / exists=false under stat and must not pass.
	const sidecarProblem = sqliteSidecarProblem(bundlePath);
	const walNonEmpty = sidecarProblem !== null;
	const failures: string[] = [];
	const details: string[] = [];
	if (actual !== entry.sha256) {
		failures.push("hash");
		details.push(`bundle sha256 ${actual} != pointer record ${entry.sha256}`);
	}
	if (walNonEmpty) {
		failures.push("sidecar");
		details.push(
			`bundle ${entry.bundleFile} has an unsafe SQLite sidecar after publication: ${sidecarProblem} (post-publish writes are not covered by the recorded sha256)`,
		);
	}
	if (!manifestOk) {
		failures.push("manifest");
		details.push(
			`manifest for generation ${target} missing or dbSha256/headSha disagrees with pointer`,
		);
	}
	if (!anchored) {
		failures.push("anchor");
		details.push("pointer chain not anchored at generation 0");
	}
	// Internal-consistency only: this binds the bundle file to the pointer/
	// manifest records in the same dir (and, via meta, to its headSha). It is
	// NOT a provenance signature - an attacker with write access to the whole
	// generations dir can recompute all records consistently; an external
	// trust anchor would be needed to close that, which does not exist here.
	// Checked even when manifest/anchor already failed (hash matching), so a
	// missing manifest never hides provenance incoherence (F-107).
	let metaOk = false;
	let metaDetail = "bundle kb provenance missing, empty, or unreadable";
	if (actual === entry.sha256 && isSafeRegularFile(bundlePath)) {
		let metaSnap: string | undefined;
		try {
			// F-116: inspect only a snapshot whose hash is bound to the
			// recorded sha256, never re-snapshot the path unbound.
			metaSnap = snapshotSafeRegularFile(bundlePath);
			if (sha256SafeRegularFile(metaSnap) !== entry.sha256)
				throw new Error("bundle changed during verification");
			const st = inspectStructure(metaSnap, true);
			const kbIncomplete = st.problems.some((p) => p.startsWith("meta key kb."));
			metaOk =
				!kbIncomplete &&
				st.builderVersion !== null &&
				st.builderVersion !== "" &&
				st.headSha !== null &&
				st.headSha !== "" &&
				st.headSha === entry.headSha;
			if (!metaOk)
				metaDetail = `bundle kb.head_sha ${st.headSha ?? "<missing>"} / builder ${st.builderVersion ?? "<missing>"} does not match pointer headSha ${entry.headSha}`;
		} catch {
			metaOk = false;
			metaDetail = "bundle kb provenance unreadable";
		} finally {
			if (metaSnap !== undefined) removeSafeSnapshot(metaSnap);
		}
	}
	if (actual === entry.sha256 && !metaOk) {
		failures.push("meta");
		details.push(metaDetail);
	}
	return {
		ok: failures.length === 0,
		generation: target,
		bundleFile: entry.bundleFile,
		expectedSha256: entry.sha256,
		actualSha256: actual,
		detail: failures.length === 0 ? "bundle sha256 matches the pointer" : details.join("; "),
		failures,
	};
}

/** One drift signal: a named incoherence between manifest, pointer, and the live bundle. */
export interface DriftSignal {
	kind:
		| "counts-mismatch"
		| "hash-mismatch"
		| "probe-top1-changed"
		| "missing-bundle"
		| "missing-manifest"
		| "not-live";
	generation: number;
	detail: string;
}

/** Filed probe results: generation → probe id → ranked paths, beside the pointer. */
type FiledProbeResults = Record<string, Record<string, { top1: string | null; ranked: string[] }>>;

function probeResultsPath(dir: string): string {
	return join(generationsDir(dir), "probe-results.json");
}

/** Reads the filed probe results, or an empty record when none were filed yet. */
function readFiledProbeResults(dir: string): FiledProbeResults {
	const parsed: unknown = readJsonFile(probeResultsPath(dir));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
	const out: FiledProbeResults = {};
	for (const [gen, probes] of Object.entries(parsed)) {
		if (typeof probes !== "object" || probes === null || Array.isArray(probes)) continue;
		const cleanProbes: Record<string, { top1: string | null; ranked: string[] }> = {};
		for (const [id, rec] of Object.entries(probes)) {
			if (typeof rec !== "object" || rec === null) continue;
			const r = rec as Record<string, unknown>;
			if (
				(r.top1 === null || typeof r.top1 === "string") &&
				Array.isArray(r.ranked) &&
				r.ranked.every((p) => typeof p === "string")
			)
				cleanProbes[id] = { top1: r.top1 as string | null, ranked: r.ranked as string[] };
		}
		// F-117: a generation with no surviving valid probes is not filed.
		if (Object.keys(cleanProbes).length === 0) continue;
		out[gen] = cleanProbes;
	}
	return out;
}

/** Files one generation's probe results for later generations' spot-checks. */
export function fileProbeResults(
	dir: string,
	generation: number,
	results: { id: string; top1: string | null; ranked: string[] }[],
): void {
	const filed = readFiledProbeResults(dir);
	// F-115: never overwrite an already-seeded baseline (mirrors the
	// never-overwrite rule in checkGenerationDrift).
	if (filed[String(generation)] !== undefined || results.length === 0) return;
	filed[String(generation)] = Object.fromEntries(
		results.map((result) => [result.id, { top1: result.top1, ranked: result.ranked }]),
	);
	writeJsonAtomic(probeResultsPath(dir), filed);
}

/** The last drift check's outcome, filed beside the pointer for the status view. */
export interface DriftState {
	at: string;
	generation: number;
	ok: boolean;
	signals: DriftSignal[];
}

function driftStatePath(dir: string): string {
	return join(generationsDir(dir), "drift-state.json");
}

/** Reads the last filed drift state, or null when absent or malformed. */
export function readDriftState(dir: string): DriftState | null {
	const parsed: unknown = readJsonFile(driftStatePath(dir));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const s = parsed as Record<string, unknown>;
	if (
		typeof s.at !== "string" ||
		!Number.isInteger(s.generation) ||
		typeof s.ok !== "boolean" ||
		!Array.isArray(s.signals) ||
		!s.signals.every(
			(sig) =>
				typeof sig === "object" &&
				sig !== null &&
				typeof (sig as Record<string, unknown>).kind === "string" &&
				typeof (sig as Record<string, unknown>).generation === "number" &&
				typeof (sig as Record<string, unknown>).detail === "string",
		)
	)
		return null;
	return parsed as DriftState;
}

export interface DriftCheckOptions {
	embed?: Pick<EmbedClient, "embedBatch">;
	/** Probe set override; defaults to the shipped versioned set. Probes run only when `embed` is given. */
	probes?: KbProbe[];
	now?: () => Date;
}

/** Drift outcome for the current generation of a generations dir. */
export interface DriftReport {
	generation: number;
	ok: boolean;
	signals: DriftSignal[];
	bundle: BundleVerification;
}

/**
 * Computes the drift signals for the current generation: counts coherence,
 * hash coherence, and (when an embed client is supplied) the probe
 * spot-check against the previous generation's filed results. Files this
 * generation's probe results and the drift state as a side effect.
 */
export async function checkGenerationDrift(
	dir: string,
	opts: DriftCheckOptions = {},
): Promise<DriftReport> {
	const now = opts.now ?? (() => new Date());
	let pointer: GenerationPointer | null;
	try {
		pointer = readGenerationPointer(dir);
	} catch (error) {
		// Corrupt pointer: report drift (ok:false) instead of throwing (F-104).
		const bundle = verifyBundle(dir);
		return {
			generation: bundle.generation,
			ok: false,
			signals: [
				{
					kind: "hash-mismatch",
					generation: bundle.generation,
					detail: `corrupt generations pointer: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
			bundle,
		};
	}
	if (pointer === null)
		throw new GenerationError(`no generations in ${resolve(dir)}; run bootstrap first`);
	const generation = pointer.currentGeneration;
	const entry = pointer.generations.find((e) => e.generation === generation);
	let manifest: GenerationManifest | null;
	try {
		manifest = readGenerationManifest(dir, generation);
	} catch {
		manifest = null;
	}
	const signals: DriftSignal[] = [];
	// One bundle verification for the whole check (never a second read on an
	// early-return path): a missing manifest must still surface hash and
	// accounting signals for a tampered-but-readable bundle.
	const bundle = verifyBundle(dir, generation);
	if (entry === undefined || manifest === null) {
		signals.push({
			kind: "missing-manifest",
			generation,
			detail: `generation ${generation} has no readable manifest`,
		});
	}
	// A pruned/quarantined current entry is not live (F-78: signal it as
	// not-live, not the misleading missing-bundle its null sha suggests).
	const live = entry !== undefined && isLiveGenerationEntry(entry);
	// A hash-matching bundle whose ONLY failure is a missing manifest is
	// already signalled as missing-manifest above, not hash-mismatch. Any
	// other failure alongside it (meta/anchor/sidecar/hash, F-107) must still
	// surface its bundle signal.
	// F-117: verifyBundle always sets failures; no hash-equality legacy branch.
	const onlyMissingManifest =
		bundle.failures !== undefined &&
		bundle.failures.length === 1 &&
		bundle.failures[0] === "manifest";
	if (!bundle.ok && !onlyMissingManifest)
		signals.push({
			kind: !live ? "not-live" : bundle.actualSha256 === null ? "missing-bundle" : "hash-mismatch",
			generation,
			detail: bundle.detail,
		});
	if (live && manifest !== null && manifest.dbSha256 !== entry.sha256)
		signals.push({
			kind: "hash-mismatch",
			generation,
			detail: `manifest dbSha256 ${manifest.dbSha256} != pointer sha256 ${entry.sha256}`,
		});

	const bundlePath = entry === undefined ? null : generationBundlePath(dir, entry);
	// Accounting runs whenever the bundle file exists and opens, even when its
	// hash already mismatched: a tampered-but-valid DB must surface its counts
	// incoherence too, not just the hash signal.
	if (live && bundlePath !== null && isSafeRegularFile(bundlePath)) {
		try {
			// F-116: accounting reads one snapshot bound to the sha256
			// verifyBundle hashed, never a fresh unbound snapshot.
			const accountingSnap = snapshotSafeRegularFile(bundlePath);
			try {
				if (
					bundle.actualSha256 !== null &&
					sha256SafeRegularFile(accountingSnap) !== bundle.actualSha256
				)
					throw new GenerationError(
						"bundle changed during drift check (accounting snapshot sha256 mismatch)",
					);
				const accounting = inspectAccounting(accountingSnap, true);
				if (!accounting.ok)
					signals.push({
						kind: "counts-mismatch",
						generation,
						detail: `bundle accounting incoherent: ${accounting.problems.join("; ")}`,
					});
				if (
					manifest !== null &&
					(accounting.files !== manifest.counts.filesAfter ||
						accounting.chunks !== manifest.counts.chunksAfter)
				)
					signals.push({
						kind: "counts-mismatch",
						generation,
						detail:
							`manifest counts ${manifest.counts.filesAfter} files / ${manifest.counts.chunksAfter} chunks ` +
							`!= bundle accounting ${accounting.files} files / ${accounting.chunks} chunks`,
					});
			} finally {
				removeSafeSnapshot(accountingSnap);
			}
		} catch {
			signals.push({
				kind: "counts-mismatch",
				generation,
				detail: "bundle accounting could not be read (DB unreadable)",
			});
		}
	}

	if (opts.embed !== undefined && bundle.ok && manifest !== null && bundlePath !== null) {
		const probes = opts.probes ?? loadProbeSet().probes;
		// Two independent rankings: each run embeds afresh, so embedder
		// nondeterminism surfaces as a top-1 disagreement instead of being
		// masked by comparing a bundle against itself.
		// Snapshot via an O_NOFOLLOW fd so a swap after the safety check
		// cannot redirect the SQLite opens in queryUnifiedIndex (F-108).
		assertSafeSqliteDbFile(bundlePath);
		const snapshotPath = snapshotSafeRegularFile(bundlePath);
		try {
			const rankOnce = async (probe: KbProbe): Promise<string[]> => {
				const embedded = await opts.embed!.embedBatch([probe.queryText]);
				const vector = embedded.vectors[0];
				if (vector === undefined) throw new Error(`probe ${probe.id}: embedder returned no vector`);
				assertSafeSqliteDbFile(snapshotPath);
				return queryUnifiedIndex(snapshotPath, vector, probe.topK).paths.map((hit) => hit.path);
			};
			const comparisons: { id: string; top1: string | null; ranked: string[] }[] = [];
			for (const probe of probes) {
				const rankedA = await rankOnce(probe);
				const rankedB = await rankOnce(probe);
				comparisons.push({ id: probe.id, top1: rankedA[0] ?? null, ranked: rankedA });
				if ((rankedA[0] ?? null) !== (rankedB[0] ?? null))
					signals.push({
						kind: "probe-top1-changed",
						generation,
						detail:
							`probe ${probe.id}: top-1 is nondeterministic across two independent rankings ` +
							`(${rankedA[0] ?? "<none>"} vs ${rankedB[0] ?? "<none>"})`,
					});
			}
			const filed = readFiledProbeResults(dir);
			// F-116: when no filed parent baseline exists (normal bootstrap->
			// apply flow), freshly re-rank the verified parent bundle now and
			// compare against that, instead of the spot-check being dead.
			let freshParent: Record<string, { top1: string | null; ranked: string[] }> | undefined;
			if (
				filed[String(manifest.parentGeneration)] === undefined &&
				manifest.parentGeneration >= 0
			) {
				try {
					const parentEntry = pointer.generations.find(
						(e) => e.generation === manifest.parentGeneration,
					);
					const parentPath =
						parentEntry !== undefined ? generationBundlePath(dir, parentEntry) : null;
					if (
						parentPath !== null &&
						parentEntry !== undefined &&
						isLiveGenerationEntry(parentEntry) &&
						verifyBundle(dir, manifest.parentGeneration).ok
					) {
						assertSafeSqliteDbFile(parentPath);
						const parentSnap = snapshotSafeRegularFile(parentPath);
						try {
							freshParent = {};
							for (const probe of probes) {
								const embedded = await opts.embed!.embedBatch([probe.queryText]);
								const vector = embedded.vectors[0];
								if (vector === undefined) throw new Error(`probe ${probe.id}: no vector`);
								assertSafeSqliteDbFile(parentSnap);
								const ranked = queryUnifiedIndex(parentSnap, vector, probe.topK).paths.map(
									(hit) => hit.path,
								);
								freshParent[probe.id] = { top1: ranked[0] ?? null, ranked };
							}
						} finally {
							removeSafeSnapshot(parentSnap);
						}
					}
				} catch {
					freshParent = undefined;
				}
			}
			const previous = filed[String(manifest.parentGeneration)] ?? freshParent;
			if (previous !== undefined) {
				const changedPaths = new Set(
					manifest.changedSet.flatMap((change) =>
						change.oldPath !== undefined ? [change.path, change.oldPath] : [change.path],
					),
				);
				for (const comparison of comparisons) {
					const probe = probes.find((p) => p.id === comparison.id);
					const before = previous[comparison.id];
					if (probe === undefined || before === undefined) continue;
					if (probe.filePaths.some((path) => changedPaths.has(path))) continue;
					if (before.top1 !== comparison.top1)
						signals.push({
							kind: "probe-top1-changed",
							generation,
							detail:
								`probe ${comparison.id}: top-1 changed ${before.top1 ?? "<none>"} -> ` +
								`${comparison.top1 ?? "<none>"} although none of its files changed in generation ${generation}`,
						});
				}
			}
			// First filing for a generation is its baseline: never overwrite it on
			// a re-run, or tampered results would become the new baseline. Only a
			// bundle whose pointer, manifest dbSha256/headSha, and hash/accounting
			// signals all agree may become that baseline.
			// F-100/F-101/F-125: filing is the trusted-baseline act. Every
			// signal must be absent and the chain valid, AND the parent
			// generation must already have filed results: a drift check must
			// never mint the FIRST baseline from internal-consistency records
			// alone, because a writer to the whole generations dir can
			// recompute pointer/manifest/meta/counts consistently for a
			// tampered bundle (see verifyBundle). The first baseline is
			// seeded only by an explicit fileProbeResults() call from a
			// caller that independently verified the bundle (e.g. an
			// EQUIVALENT verifyEquivalence report); later generations chain
			// onto that filed baseline.
			const canFile =
				bundle.ok &&
				entry !== undefined &&
				manifest.dbSha256 === entry.sha256 &&
				manifest.headSha === entry.headSha &&
				signals.length === 0 &&
				// F-116: gen 0 (parent -1) may seed the baseline; gen 1+ chain
				// onto a filed parent (fresh-parent re-rank is a follow-up).
				(manifest.parentGeneration === -1 ||
					filed[String(manifest.parentGeneration)] !== undefined ||
					freshParent !== undefined) &&
				checkPointerChain(dir).ok;
			if (canFile && filed[String(generation)] === undefined)
				fileProbeResults(dir, generation, comparisons);
		} finally {
			removeSafeSnapshot(snapshotPath);
		}
	}

	const state: DriftState = {
		at: now().toISOString(),
		generation,
		ok: signals.length === 0,
		signals,
	};
	writeJsonAtomic(driftStatePath(dir), state);
	return { generation, ok: signals.length === 0, signals, bundle };
}

/** Reconciliation cadence configuration; defaults are the kb.json conventions (50 merges / 30 days). */
export interface ReconciliationConfig {
	maxMergesSince: number;
	maxDaysSince: number;
}

const DEFAULT_RECONCILIATION_CONFIG: ReconciliationConfig = {
	maxMergesSince: 50,
	maxDaysSince: 30,
};

/** Cadence verdict: whether a reconciliation is due, and every trigger that fired. */
export interface ReconciliationDue {
	due: boolean;
	triggers: string[];
	lastReconciliationGeneration: number;
	mergesSince: number;
	daysSince: number | null;
}

function isReconciliation(manifest: GenerationManifest): boolean {
	return (
		manifest.escalatedToFullBuild &&
		typeof manifest.escalationReason === "string" &&
		manifest.escalationReason.startsWith("reconciliation:")
	);
}

/** The latest reconciliation manifest in the history, or the bootstrap manifest as the baseline. */
export function lastReconciliationManifest(
	manifests: GenerationManifest[],
): GenerationManifest | null {
	const sorted = [...manifests].sort((a, b) => a.generation - b.generation);
	for (let i = sorted.length - 1; i >= 0; i--) {
		const manifest = sorted[i] as GenerationManifest;
		if (isReconciliation(manifest)) return manifest;
	}
	// No reconciliation: generation 0 (bootstrap) is the baseline. A sparse
	// history whose lowest manifest is above 0 has no usable baseline -
	// returning it would silently shift merges/version cadence.
	const first = sorted[0];
	return first !== undefined && first.generation === 0 ? first : null;
}

/**
 * The cadence policy engine. Due when: any drift signal breaches, OR merges
 * since the last reconciliation >= config.maxMergesSince, OR days since >=
 * config.maxDaysSince, OR the builder version changed since the last
 * reconciliation. Each fired trigger is named in the result.
 */
export function reconciliationDue(
	pointer: GenerationPointer,
	manifests: GenerationManifest[],
	now: Date,
	config: ReconciliationConfig = DEFAULT_RECONCILIATION_CONFIG,
	driftSignals: DriftSignal[] = [],
): ReconciliationDue {
	const triggers: string[] = [];
	for (const signal of driftSignals)
		triggers.push(`drift:${signal.kind} (gen ${signal.generation})`);
	const baseline = lastReconciliationManifest(manifests);
	if (baseline === null) {
		if (manifests.length > 0 || pointer.currentGeneration > 0)
			triggers.push(
				"missing-baseline: no reconciliation and generation 0 manifest absent; cadence baseline unknown",
			);
		return {
			due: triggers.length > 0,
			triggers,
			lastReconciliationGeneration: -1,
			mergesSince: 0,
			daysSince: null,
		};
	}
	// Count actual apply generations after the baseline (deduped manifests),
	// not the generation-number span: pointer numbering alone inflates/deflates
	// the merge count when generations come from bootstraps/reconciliations or
	// manifests are pruned/sparse. Reconciliation generations are not merges.
	const deduped = new Map(manifests.map((m) => [m.generation, m]));
	const mergesSince = [...deduped.values()].filter(
		(m) => m.generation > baseline.generation && !isReconciliation(m),
	).length;
	if (mergesSince >= config.maxMergesSince)
		triggers.push(`merges-since-reconciliation: ${mergesSince} >= ${config.maxMergesSince}`);
	// Days are measured only from an actual reconciliation; a bootstrap
	// baseline (no reconciliation yet) does not default daysSince.
	const daysSince = isReconciliation(baseline)
		? (now.getTime() - new Date(baseline.createdAt).getTime()) / 86_400_000
		: null;
	if (daysSince !== null && daysSince >= config.maxDaysSince)
		triggers.push(`days-since-reconciliation: ${Math.floor(daysSince)} >= ${config.maxDaysSince}`);
	// F-76: seed with baseline so an empty manifests list can never throw.
	const latest =
		manifests.find((m) => m.generation === pointer.currentGeneration) ??
		manifests.reduce((a, b) => (a.generation >= b.generation ? a : b), baseline);
	if (latest.builderVersion !== baseline.builderVersion)
		triggers.push(
			`version-change: builder ${baseline.builderVersion} -> ${latest.builderVersion} since last reconciliation`,
		);
	return {
		due: triggers.length > 0,
		triggers,
		lastReconciliationGeneration: baseline.generation,
		mergesSince,
		daysSince,
	};
}

/**
 * Executes a reconciliation: a full build at the current head, published as
 * the next generation through `applyGeneration`'s escalation path (same
 * locking, chaining, and integrity discipline as any generation). The
 * manifest records the trigger as `reconciliation:<trigger>`.
 */
export async function runReconciliation(
	dir: string,
	repoRoot: string,
	trigger: string,
	deps: GenerationDeps,
): Promise<GenerationManifest> {
	const pointer = readGenerationPointer(dir);
	if (pointer === null)
		throw new GenerationError(`no generations in ${resolve(dir)}; run bootstrap first`);
	return applyGeneration(
		dir,
		{
			repoRoot,
			baseSha: pointer.headSha,
			headSha: pointer.headSha,
			changedSet: [],
			forceFullBuild: true,
			escalationReason: `reconciliation:${trigger}`,
		},
		deps,
	);
}

/** The quarantine record written beside the pointer. */
export interface QuarantineRecord {
	repo: string;
	generation: number;
	reason: string;
	at: string;
	previousCurrentGeneration: number;
	revertedToGeneration: number;
}

/**
 * Quarantines one generation: marks its pointer entry
 * `status: "quarantined"`, reverts the pointer's current generation to the
 * prior non-quarantined, non-pruned generation when the quarantined one was
 * current, and writes the quarantine record JSON beside the pointer. The
 * bundle file is left on disk untouched.
 */
export function quarantineGeneration(
	dir: string,
	generation: number,
	reason: string,
	now: Date = new Date(),
): QuarantineRecord {
	const lock = acquireLock(dir, process.pid, () => now);
	try {
		return quarantineGenerationLocked(dir, generation, reason, now);
	} finally {
		lock.release();
	}
}

function quarantineGenerationLocked(
	dir: string,
	generation: number,
	reason: string,
	now: Date,
): QuarantineRecord {
	const pointer = readGenerationPointer(dir);
	if (pointer === null)
		throw new GenerationError(`no generations in ${resolve(dir)}; nothing to quarantine`);
	const entry = pointer.generations.find((e) => e.generation === generation);
	if (entry === undefined)
		throw new GenerationError(`generation ${generation} is not in the pointer`);
	if (entry.status === "quarantined")
		throw new GenerationError(`generation ${generation} is already quarantined`);
	// Compute the revert target from the unmutated pointer first; only a
	// detached clone is mutated, so a failure leaves no partial state behind.
	const previousCurrentGeneration = pointer.currentGeneration;
	let revertedTo = pointer.currentGeneration;
	let revertHeadSha = pointer.headSha;
	if (pointer.currentGeneration === generation) {
		const prior = pointer.generations
			.filter((e) => e.generation < generation && e.pruned !== true && e.status !== "quarantined")
			.sort((a, b) => b.generation - a.generation)
			.find((e) => verifyBundle(dir, e.generation).ok);
		if (prior === undefined)
			throw new GenerationError(
				`generation ${generation} is current and no prior verified non-quarantined generation exists to revert to`,
			);
		revertedTo = prior.generation;
		revertHeadSha = prior.headSha;
	}
	const nextPointer = JSON.parse(JSON.stringify(pointer)) as GenerationPointer;
	const nextEntry = nextPointer.generations.find((e) => e.generation === generation);
	if (nextEntry === undefined)
		throw new GenerationError(`generation ${generation} is not in the pointer`);
	nextEntry.status = "quarantined";
	if (pointer.currentGeneration === generation) {
		nextPointer.currentGeneration = revertedTo;
		nextPointer.headSha = revertHeadSha;
	}
	nextPointer.updatedAt = now.toISOString();
	const record: QuarantineRecord = {
		repo: pointer.repo,
		generation,
		reason,
		at: now.toISOString(),
		previousCurrentGeneration,
		revertedToGeneration: revertedTo,
	};
	// Record first, pointer second: if the record write fails the pointer is
	// untouched; if the pointer write fails the orphan record is removed.
	const recordPath = join(generationsDir(dir), `quarantine-gen-${generation}.json`);
	writeJsonAtomic(recordPath, record);
	try {
		writeJsonAtomic(pointerPath(dir), nextPointer);
	} catch (error) {
		rmSync(recordPath, { force: true });
		throw error;
	}
	return record;
}

/** Reads every quarantine record filed in a generations dir. */
export function readQuarantineRecords(dir: string): QuarantineRecord[] {
	const pointer = readGenerationPointer(dir);
	if (pointer === null) return [];
	const records: QuarantineRecord[] = [];
	for (const entry of pointer.generations) {
		// Only pointer-marked quarantined entries count: an orphan record
		// left by a crash between record and pointer writes is ignored.
		if (entry.status !== "quarantined") continue;
		const record = readJsonFile<QuarantineRecord>(
			join(generationsDir(dir), `quarantine-gen-${entry.generation}.json`),
		);
		if (
			record !== null &&
			typeof record === "object" &&
			record.generation === entry.generation &&
			typeof record.repo === "string" &&
			typeof record.reason === "string" &&
			typeof record.at === "string" &&
			typeof record.previousCurrentGeneration === "number" &&
			typeof record.revertedToGeneration === "number"
		)
			records.push(record);
	}
	return records;
}
