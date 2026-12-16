const SOURCE_EXT = /\.(ts|tsx|js|jsx|py|go|rs)$/;
const SKIM_LINE =
	/^(export\s+|function\s+|class\s+|def\s+|type\s+|interface\s+|async\s+function\s+)/;
const SKIM_MIN_CHARS = 12_000;
const SKIM_MAX_LINES = 80;
const SKIM_ARCHIVE_CAP = 8;
/** Cap applied via the end bound for in-contract spans; the fallback preserves slice semantics. */
const SPAN_MAX_LINES = 200;

interface ArchiveEntry {
	body: string;
	/** Owning instance+session token. Entries are only served to the same owner. */
	owner?: string;
}

const skimArchive = new Map<string, ArchiveEntry>();

/** Drop in-memory skim bodies. Does not touch the ledger or disk. */
export function clearSkimArchive(): void {
	skimArchive.clear();
}

export function skimArchiveSize(): number {
	return skimArchive.size;
}

/**
 * Keep the original body for a path that was actually shortened. Oldest path drops at 8.
 * `owner` scopes the entry: `readSkimSpan` with a different owner misses, so one
 * session/instance cannot recover another's archived bodies through the shared map.
 */
export function rememberSkim(path: string, original: string, owner?: string): void {
	if (typeof path !== "string" || path.length === 0 || typeof original !== "string") return;
	if (skimArchive.has(path)) skimArchive.delete(path);
	skimArchive.set(path, { body: original, owner });
	while (skimArchive.size > SKIM_ARCHIVE_CAP) {
		const oldest = skimArchive.keys().next().value;
		if (oldest === undefined) break;
		skimArchive.delete(oldest);
	}
}

/** Inclusive 1-based lines from the archive, or null if this session never skimmed the path. */
export function readSkimSpan(
	path: string,
	start: number,
	end: number,
	owner?: string,
): string | null {
	const entry = skimArchive.get(path);
	if (entry === undefined) return null;
	if (owner !== undefined && entry.owner !== owner) return null;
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
