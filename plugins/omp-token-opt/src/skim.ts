import { normalizeOutput } from "./shape.ts";

const SOURCE_EXT = /\.(ts|tsx|js|jsx|py|go|rs)$/;
const SKIM_LINE =
	/^(export\s+|function\s+|class\s+|def\s+|type\s+|interface\s+|async\s+function\s+)/;
const SKIM_MIN_CHARS = 12_000;
const SKIM_MAX_LINES = 80;
const SKIM_ARCHIVE_CAP = 8;
/** Total entries across all owners; discarded instances never clear their own, so this bounds the module-global map. */
const SKIM_ARCHIVE_GLOBAL_CAP = 64;
/** Cap applied via the end bound for in-contract spans; the fallback preserves slice semantics. */
const SPAN_MAX_LINES = 200;

/** Recovery keys are emitted in visible results, so possession alone must not stay valid forever. */
const SKIM_ARCHIVE_TTL_MS = 15 * 60 * 1000;

interface ArchiveEntry {
	body: string;
	/** Archive path (the recovery key for core-minted entries). */
	path: string;
	/** Owning instance+session token. Entries are only served to the same owner. */
	owner: string;
	/** Entries past this timestamp are dropped on sight, never served. */
	expiresAt: number;
}

function pruneExpired(now: number): void {
	for (const [key, entry] of skimArchive) {
		if (entry.expiresAt <= now) skimArchive.delete(key);
	}
}

const skimArchive = new Map<string, ArchiveEntry>();

function archiveKey(owner: string, path: string): string {
	return `${owner}\0${path}`;
}

/**
 * Drop in-memory skim bodies. With an `owner`, only that owner's entries are
 * dropped; without one, the whole archive is dropped (tests/bench teardown).
 */
export function clearSkimArchive(owner?: string): void {
	if (owner === undefined) {
		skimArchive.clear();
		return;
	}
	for (const [key, entry] of skimArchive) {
		if (entry.owner === owner) skimArchive.delete(key);
	}
}

export function skimArchiveSize(): number {
	return skimArchive.size;
}

/** Drop one owner's entry for `path` (one-shot recovery: serving consumes it). */
export function dropSkimEntry(path: string, owner?: string): void {
	if (typeof owner !== "string" || owner.length === 0) return;
	skimArchive.delete(archiveKey(owner, path));
}

/**
 * Keep the original body for a path that was actually shortened. Entries are
 * keyed by owner+path, so one session/instance remembering the same path
 * never overwrites another owner's entry, and the 8-entry cap applies per
 * owner: one owner cannot evict another owner's entries. An entry without
 * an owner is never stored (fail closed), and `readSkimSpan` without the
 * matching owner misses, so an entry is only ever served to its owning
 * instance+session.
 */
export function rememberSkim(path: string, original: string, owner?: string): void {
	if (typeof path !== "string" || path.length === 0 || typeof original !== "string") return;
	if (typeof owner !== "string" || owner.length === 0) return;
	const now = Date.now();
	pruneExpired(now);
	const key = archiveKey(owner, path);
	if (skimArchive.has(key)) skimArchive.delete(key);
	// Archive always normalized, regardless of caller or flags: recovery must
	// never return raw terminal/APC/OSC payloads (F-14).
	skimArchive.set(key, {
		body: normalizeOutput(original),
		path,
		owner,
		expiresAt: now + SKIM_ARCHIVE_TTL_MS,
	});
	let owned = 0;
	for (const entry of skimArchive.values()) if (entry.owner === owner) owned += 1;
	// Every eviction pass must make progress: if only the new entry can be
	// evicted, evict it rather than rescanning forever.
	while (owned > SKIM_ARCHIVE_CAP) {
		let evicted = false;
		for (const [candidate, entry] of skimArchive) {
			if (entry.owner !== owner || candidate === key) continue;
			skimArchive.delete(candidate);
			owned -= 1;
			evicted = true;
			break;
		}
		if (!evicted) {
			skimArchive.delete(key);
			owned -= 1;
			break;
		}
	}
	// Global bound: evict oldest entries (insertion order) across owners.
	while (skimArchive.size > SKIM_ARCHIVE_GLOBAL_CAP) {
		let evicted = false;
		for (const candidate of skimArchive.keys()) {
			if (candidate === key) continue;
			skimArchive.delete(candidate);
			evicted = true;
			break;
		}
		if (!evicted) {
			skimArchive.delete(key);
			break;
		}
	}
}

/** Inclusive 1-based lines from the archive, or null if this session never skimmed the path. */
export function readSkimSpan(
	path: string,
	start: number,
	end: number,
	owner?: string,
): string | null {
	if (typeof owner !== "string" || owner.length === 0) return null;
	const key = archiveKey(owner, path);
	const entry = skimArchive.get(key);
	if (entry === undefined || entry.owner !== owner) return null;
	if (entry.expiresAt <= Date.now()) {
		skimArchive.delete(key);
		return null;
	}
	const body = entry.body;
	const from = start - 1;
	const to = Math.min(end, start + SPAN_MAX_LINES - 1);
	// Only validated integer ranges are served. A negative, fractional or non-finite bound returns nothing,
	// so no argument can pull more than SPAN_MAX_LINES lines out of the archive.
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
		return "";
	let pos = 0;
	for (let skipped = 0; skipped < from; skipped += 1) {
		const nl = body.indexOf("\n", pos);
		if (nl === -1) return "";
		pos = nl + 1;
	}
	let stop = pos;
	for (let taken = from; taken < to; taken += 1) {
		const nl = body.indexOf("\n", stop);
		if (nl === -1) return body.slice(pos);
		if (taken === to - 1) return body.slice(pos, nl);
		stop = nl + 1;
	}
	return "";
}

/** Paths of this owner's unexpired entries; expiry/eviction drops are reflected here immediately. */
export function liveSkimKeys(owner: string): string[] {
	if (typeof owner !== "string" || owner.length === 0) return [];
	pruneExpired(Date.now());
	const keys: string[] = [];
	for (const entry of skimArchive.values()) if (entry.owner === owner) keys.push(entry.path);
	return keys;
}

/**
 * True when the span `readSkimSpan` would serve for these bounds reaches the
 * last line of the archived body. False for missing/expired entries and for
 * invalid or reversed bounds, so callers only consume an entry on a valid
 * span that actually reaches the end (pagination keeps earlier windows live).
 */
export function skimSpanReachesEnd(
	path: string,
	start: number,
	end: number,
	owner?: string,
): boolean {
	if (typeof owner !== "string" || owner.length === 0) return false;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
		return false;
	const key = archiveKey(owner, path);
	const entry = skimArchive.get(key);
	if (entry === undefined || entry.owner !== owner) return false;
	if (entry.expiresAt <= Date.now()) {
		skimArchive.delete(key);
		return false;
	}
	const lineCount = entry.body.split("\n").length;
	return Math.min(end, start + SPAN_MAX_LINES - 1) >= lineCount;
}

function skipBody(text: string): boolean {
	const start = text.trimStart();
	if (/^diff(?:\s|--git)/.test(start) || (start.startsWith("--- ") && text.includes("\n+++ ")))
		return true;
	if (start.startsWith("[") && /^\[[^\n]*#[^\n]*\]/.test(start)) return true;
	return false;
}

/** Return a declaration skim, or the original text. Never throws. */
export function skimSource(text: string, path: string): string {
	try {
		const body = typeof text === "string" ? text : "";
		if (typeof path !== "string" || path.length === 0) return body;
		if (!SOURCE_EXT.test(path) || path.includes(":")) return body;
		if (body.length <= SKIM_MIN_CHARS || skipBody(body)) return body;
		const kept: string[] = [];
		for (let pos = 0; pos <= body.length && kept.length < SKIM_MAX_LINES; ) {
			const nl = body.indexOf("\n", pos);
			const line = nl === -1 ? body.slice(pos) : body.slice(pos, nl);
			if (SKIM_LINE.test(line)) kept.push(line);
			if (nl === -1) break;
			pos = nl + 1;
		}
		if (kept.length === 0) return body;
		const selected = kept.join("\n");
		const omitted = body.length - selected.length;
		if (!Number.isSafeInteger(omitted) || omitted < 0) return body;
		const skimmed = `${selected}\ntoken-opt: skimmed ${omitted} chars`;
		if (skimmed.length >= body.length) return body;
		return skimmed;
	} catch {
		return typeof text === "string" ? text : "";
	}
}
