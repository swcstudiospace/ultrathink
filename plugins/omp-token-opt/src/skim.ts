import { statSync } from "node:fs";
import { resolve } from "node:path";

const SOURCE_EXT = /\.(ts|tsx|js|jsx|py|go|rs)$/;
const SKIM_LINE =
	/^(export\s+|function\s+|class\s+|def\s+|type\s+|interface\s+|async\s+function\s+)/;
const SKIM_MIN_CHARS = 12_000;
const SKIM_MAX_LINES = 80;
const SKIM_ARCHIVE_CAP = 8;
/** Cap applied via the end bound for in-contract spans; the fallback preserves slice semantics. */
const SPAN_MAX_LINES = 200;
/** Bounded skim scan / archive retention (F-1): multi-megabyte bodies are scanned and kept only up to this cap-independent prefix, independent of the caller's tier cap so declarations after a collapsed cap prefix are still seen (F-4). Raised past the old 256K prefix (F-7) so files just over it are still skimmed/archived whole-prefix; still a constant bound. */
export const SKIM_SCAN_MAX = 1_048_576;
const SKIM_ARCHIVE_MAX_BODY = 1_048_576;
interface SkimEntry {
	body: string;
	/** Hash of the full original body at archive time (F-2): a span may only be served for that exact version. */
	hash: string;
	/** On-disk stat at archive time when the path resolves to a real file (F-2): an external edit changes mtime/size and stales the entry. Null for virtual/unresolvable paths, which stat cannot judge. */
	stat: { mtimeMs: number; size: number } | null;
}
const skimArchive = new Map<string, SkimEntry>();
/** Last skim result per path keyed by body hash (F-5): a re-read of the same oversize body reuses it after one hash pass instead of repaying the line scan. */
const skimMemo = new Map<string, { hash: string; result: string }>();

function skimHash(body: string): string {
	let h = 5381;
	for (let i = 0; i < body.length; i += 1) h = ((h * 33) ^ body.charCodeAt(i)) >>> 0;
	return `${body.length}:${h.toString(16)}`;
}

function skimStat(path: string): { mtimeMs: number; size: number } | null {
	try {
		const st = statSync(resolve(path));
		return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
	} catch {
		return null;
	}
}

/** Hash stored for an archived path, or null when unarchived (F-2): callers pass it back as `expectedHash` to pin a span to that exact version. */
export function skimHashOf(path: string): string | null {
	return skimArchive.get(path)?.hash ?? null;
}

/** Drop in-memory skim bodies. Does not touch the ledger or disk. */
export function clearSkimArchive(): void {
	skimArchive.clear();
	skimMemo.clear();
}

export function skimArchiveSize(): number {
	return skimArchive.size;
}

/** Keep the original body for a path that was actually shortened. Oldest path drops at 8. */
export function rememberSkim(
	path: string,
	original: string,
	maxBody: number = SKIM_ARCHIVE_MAX_BODY,
	precomputedHash?: string,
): void {
	if (typeof path !== "string" || path.length === 0 || typeof original !== "string") return;
	// Retention collapses with the caller's cap-scaled bound (F-7), never above SKIM_ARCHIVE_MAX_BODY.
	const bound =
		Number.isSafeInteger(maxBody) && maxBody > 0
			? Math.min(maxBody, SKIM_ARCHIVE_MAX_BODY)
			: SKIM_ARCHIVE_MAX_BODY;
	const body = original.length > bound ? original.slice(0, bound) : original;
	if (skimArchive.has(path)) skimArchive.delete(path);
	// Reuse the caller's already-computed skim hash (F-5) instead of re-hashing the same subject.
	const hash =
		typeof precomputedHash === "string" && precomputedHash.length > 0
			? precomputedHash
			: skimHash(original);
	skimArchive.set(path, { body, hash, stat: skimStat(path) });
	while (skimArchive.size > SKIM_ARCHIVE_CAP) {
		const oldest = skimArchive.keys().next().value;
		if (oldest === undefined) break;
		skimArchive.delete(oldest);
	}
}

/** Evict one archived path (F-2): a later non-skimmed read or a mutating tool superseded it. */
export function forgetSkim(path: string): void {
	skimArchive.delete(path);
}

/** Evict archived paths mentioned in `text` (F-2, e.g. a bash command that may have rewritten them). */
export function forgetSkimMentioned(text: string): void {
	if (typeof text !== "string" || skimArchive.size === 0) return;
	for (const p of [...skimArchive.keys()]) if (text.includes(p)) skimArchive.delete(p);
}

/** Inclusive 1-based lines from the archive, or null if this session never skimmed the path (or the archived version no longer matches `expectedHash`). */
export function readSkimSpan(
	path: string,
	start: number,
	end: number,
	expectedHash?: string,
): string | null {
	const entry = skimArchive.get(path);
	if (entry === undefined) return null;
	if (expectedHash !== undefined && entry.hash !== expectedHash) return null;
	// External edits between archive and span (F-2): a real file whose stat moved (or vanished) stales the entry.
	if (entry.stat !== null) {
		const now = skimStat(path);
		if (now === null || now.mtimeMs !== entry.stat.mtimeMs || now.size !== entry.stat.size) {
			skimArchive.delete(path);
			return null;
		}
	} else if (skimStat(path) !== null) {
		// Stat-less at archive time (F-4): the path now resolves to a real file, so the archived
		// body can no longer be proven current (no stat, and the stored hash is unchecked unless
		// the caller pinned it). Stale the entry instead of serving it as current content.
		skimArchive.delete(path);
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

function skipBody(text: string): boolean {
	// Bounded prefix only (F-3): trimStart/includes over unbounded text are full passes.
	const bounded = text.slice(0, SKIM_SCAN_MAX);
	const start = bounded.trimStart();
	if (/^diff(?:\s|--git)/.test(start) || (start.startsWith("--- ") && bounded.includes("\n+++ ")))
		return true;
	if (start.startsWith("[") && /^\[[^\n]*#[^\n]*\]/.test(start)) return true;
	return false;
}

/** Return a declaration skim, or the original text. Never throws. */
export function skimSource(text: string, path: string, maxScan: number = SKIM_SCAN_MAX): string {
	try {
		const body = typeof text === "string" ? text : "";
		if (typeof path !== "string" || path.length === 0) return body;
		if (!SOURCE_EXT.test(path) || path.includes(":")) return body;
		const scanCap =
			Number.isSafeInteger(maxScan) && maxScan > 0 ? Math.min(maxScan, SKIM_SCAN_MAX) : SKIM_SCAN_MAX;
		if (body.length <= SKIM_MIN_CHARS || skipBody(body.slice(0, scanCap))) return body;
		// One hash pass serves the memo check and the marker (F-5); a re-read of the same body reuses the memoized skim instead of rescanning.
		const bodyHash = skimHash(body);
		const memoHit = skimMemo.get(path);
		if (memoHit && memoHit.hash === bodyHash) return memoHit.result;
		const kept: string[] = [];
		const scanLimit = Math.min(body.length, scanCap);
		for (let pos = 0; pos <= scanLimit && kept.length < SKIM_MAX_LINES; ) {
			const nl = body.indexOf("\n", pos);
			// Bound the slice to the scan prefix (F-3): a line running past scanLimit
			// must not copy/scan the remainder of an unbounded body.
			const lineEnd = nl === -1 || nl > scanLimit ? scanLimit : nl;
			const line = body.slice(pos, lineEnd);
			if (SKIM_LINE.test(line)) kept.push(line);
			if (nl === -1 || nl >= scanLimit) break;
			pos = nl + 1;
		}
		if (kept.length === 0) return body;
		const selected = kept.join("\n");
		const omitted = body.length - selected.length;
		if (!Number.isSafeInteger(omitted) || omitted < 0) return body;
		const skimmed = `${selected}\ntoken-opt: skimmed ${omitted} chars hash ${bodyHash}`;
		if (skimmed.length >= body.length) return body;
		if (skimMemo.has(path)) skimMemo.delete(path);
		skimMemo.set(path, { hash: bodyHash, result: skimmed });
		while (skimMemo.size > SKIM_ARCHIVE_CAP) {
			const oldest = skimMemo.keys().next().value;
			if (oldest === undefined) break;
			skimMemo.delete(oldest);
		}
		return skimmed;
	} catch {
		return typeof text === "string" ? text : "";
	}
}
