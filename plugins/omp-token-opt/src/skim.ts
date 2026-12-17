import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { escapeSequenceEndAt } from "./normalize.ts";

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
	/** Full length of the original body at archive time (F-7). */
	fullLength: number;
	/** True when `body` is a truncated prefix of the original (F-7). */
	truncated: boolean;
	/** Hash of the full original body at archive time (F-2): a span may only be served for that exact version. */
	hash: string;
	/** Hash of the retained body (full body when not truncated): content pin for truncated entries, whose `hash` may declare the full length. */
	prefixHash: string;
	/** Content hash of the retained body (F-4): the on-disk pin, decoupled from the caller-supplied `hash` pin published in the skim marker. */
	contentHash: string;
	/** Hash of the whole original body when it was fully known at archive time (F-2): truncated stat-pinned spans revalidate the whole on-disk file against it, so a same-size/mtime-restored rewrite anywhere in the file stales the entry. Undefined when the archived subject was itself a truncated prefix of the true file. */
	fullHash?: string;
	/** On-disk stat at archive time when the path resolves to a real file (F-2): an external edit changes mtime/size and stales the entry. Null for virtual/unresolvable paths, which stat cannot judge. */
	stat: { mtimeMs: number; size: number; dev?: number; ino?: number; ctimeMs?: number } | null;
	/** Available retained line count, computed once at archive time (F-3): span requests must not repay a full-body newline scan per call. */
	availLines: number;
	/** True when archived stat-less while a ran script's detached child may still mutate it (F-4): pinned spans must not serve it. */
	scriptTainted?: boolean;
}
const skimArchive = new Map<string, SkimEntry>();
/** Validated on-disk pin cache (F-7): fingerprint includes ctimeMs, which a same-size/mtime-restored edit cannot restore, so a hit safely skips the repeated full read/hash. */
const skimPinCache = new Map<string, { fp: string; pin: string }>();
/** Latched when a readable script's post-run eviction fires (F-4): a detached child may outlive that eviction and mutate a later-archived stat-less victim, which has no on-disk pin to revalidate, so such entries are stamped at archive time and refused at span time. Reset with the archive (session start clears both). */
let skimStatLessTainted = false;
export function noteSkimScriptRan(): void { skimStatLessTainted = true; }
/** Single archive lookup shared by skimEntryIsStatLess/readSkimSpan (F-4): canonical key first, then the bounded-token-cache key, so the handler's stat-less check and the span read can never diverge on a spelling whose cached and fresh canonical keys differ. */
function skimLookup(path: string, baseDir?: string): { key: string; entry: SkimEntry | undefined } {
	const key = canonicalSkimPath(path, baseDir);
	const entry = skimArchive.get(key);
	if (entry !== undefined) return { key, entry };
	const cached = cachedCanonicalSkimPath(path, baseDir);
	return cached !== key ? { key: cached, entry: skimArchive.get(cached) } : { key, entry };
}
/** True when the archived entry for `path` carries no on-disk stat pin (F-4); a missing entry is not stat-less (undefined !== null). */
export function skimEntryIsStatLess(path: string, baseDir?: string): boolean {
	return skimLookup(path, baseDir).entry?.stat === null;
}
/** Last skim selection per path keyed by body hash (F-5): a re-read of the same oversize body reuses the kept lines after one hash pass instead of repaying the line scan. The random marker pin is built per call (F-3 review), never memoized, so a memo hit cannot return a stale first pin that diverges from the archive entry. */
const skimMemo = new Map<string, { hash: string; selected: string }>();
/** Token -> canonical path cache for mention scans (F-3), bounded by evicting the oldest entry when full (never a clear-all that re-pays realpath for every token). */
const skimTokenCanonCache = new Map<string, string>();
/** Cross-call script-inspection cache (F-3/F-4): canonical script path -> stat fingerprint + inspected text. Lives here so clearSkimArchive/forgetSkim can invalidate it with the archive it serves; a stale entry must never re-apply old mention sets to a newly archived body. */
export const scriptTextCache = new Map<string, { fp: string; text: string; canonical: Set<string>; basenames: Set<string>; overflow: boolean }>();

/** Host workspace root relative skim paths resolve against (F-2); unset means the plugin process cwd, which is only correct when the host shares it. */
let skimBaseDir: string | undefined;
export function skimWorkspaceRoot(): string {
	return skimBaseDir ?? process.cwd();
}
/** Set the host workspace root (F-2): the archive key, stat pin, content pin and script-token eviction must resolve relative paths against the directory the host read/mutated in, never a coincidental decoy at the plugin cwd. Changing it clears the token cache so stale cwd-relative resolutions cannot survive. */
export function setSkimWorkspaceRoot(root: string | undefined): void {
	// F-5: an explicit undefined/non-string root resets to the process-cwd fallback (a later session omitting cwd must not inherit the previous workspace); invalid strings below still no-op.
	if (root === undefined || typeof root !== "string") {
		if (skimBaseDir === undefined) return;
		const sameAsFallback = skimBaseDir === resolve(process.cwd());
		skimBaseDir = undefined;
		if (sameAsFallback) { skimTokenCanonCache.clear(); return; }
		skimArchive.clear(); skimMemo.clear(); scriptTextCache.clear(); skimTokenCanonCache.clear();
		return;
	}
	if (root.length === 0 || !isAbsolute(root)) return;
	let r: string;
	try { if (!statSync(root).isDirectory()) return; r = realpathSync(root); } catch { return; }
	if (r === skimBaseDir) return;
	// F-4/F-10: a model-supplied cwd must not re-point the root while entries archived under the old root stay keyed there: a decoy cwd with an identical relative path could archive a PASS body that later serves under the decoy key after the real file mutates, and entries archived stat-less under the process-cwd fallback become unreachable/misattributed under a new root. Root change therefore fails closed: drop the archive, memo, script cache and token cache (no migration, which would have to guess which root a key belongs to). The one exception is naming the fallback itself explicitly (r === process.cwd() while skimBaseDir is unset): keys were already resolved against that same directory, so they stay valid.
	const sameAsFallback = skimBaseDir === undefined && r === resolve(process.cwd());
	skimBaseDir = r;
	if (sameAsFallback) {
		skimTokenCanonCache.clear();
		return;
	}
	skimArchive.clear();
	skimMemo.clear();
	scriptTextCache.clear();
	skimTokenCanonCache.clear();
}
function skimResolveBase(baseDir?: string): string {
	return typeof baseDir === "string" && baseDir.length > 0 ? resolve(baseDir) : skimWorkspaceRoot();
}
export function cachedCanonicalSkimPath(token: string, baseDir?: string): string {
	const base = skimResolveBase(baseDir);
	const resolved = resolve(base, token);
	const cacheKey = `${base}\0${token}`;
	const hit = skimTokenCanonCache.get(cacheKey);
	// F-7: a cached canonical path is stale after an external symlink retarget, so re-resolve whenever the token currently exists on disk. For a token that does not resolve, the cache is only valid when it is the plain resolved spelling: a cached realpath target from when the token existed must not survive deletion + parent-symlink retarget, or lookups canonicalize to the old target instead of the fresh canonicalSkimPath result.
	if (hit !== undefined && !existsSync(resolved) && hit === resolved) return hit;
	const c = canonicalSkimPath(token, base);
	if (skimTokenCanonCache.size >= 1024 && !skimTokenCanonCache.has(cacheKey)) skimTokenCanonCache.delete(skimTokenCanonCache.keys().next().value as string);
	skimTokenCanonCache.set(cacheKey, c);
	return c;
}

function invalidateCanonTokensFor(keys: ReadonlySet<string>): void {
	for (const [tok, canon] of [...skimTokenCanonCache]) if (keys.has(canon)) skimTokenCanonCache.delete(tok);
}

function skimHash(body: string): string {
	// SHA-256 over the full body (F-8): a 32-bit prefix hash is collidable and must not pin a version.
	return `${body.length}:${createHash("sha256").update(body).digest("hex")}`;
}

/** Canonical archive key (F-7): realpath when the path resolves (symlinks collapsed), else the resolved absolute path, so `./src/x.ts`, `src/x.ts` and absolute spellings share one entry. */
export function canonicalSkimPath(path: string, baseDir?: string): string {
	const resolved = resolve(skimResolveBase(baseDir), path);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function skimStat(path: string, baseDir?: string): { mtimeMs: number; size: number; dev: number; ino: number; ctimeMs: number } | null {
	try {
		// F-3/F-8: a relative path with no threaded host root must not pin to a same-named
		// decoy at the plugin process cwd; stay stat-less so that decoy can never
		// validate the archived body at span time. An explicit per-call baseDir is threaded provenance.
		if (!isAbsolute(path) && skimBaseDir === undefined && !(typeof baseDir === "string" && baseDir.length > 0)) return null;
		const st = statSync(canonicalSkimPath(path, baseDir));
		return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size, dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs } : null;
	} catch {
		return null;
	}
}

/** Hash stored for an archived path, or null when unarchived (F-2): callers pass it back as `expectedHash` to pin a span to that exact version. */
export function skimHashOf(path: string, baseDir?: string): string | null {
	const e = skimArchive.get(canonicalSkimPath(path, baseDir));
	return e !== undefined ? e.hash : null;
}

/** Evict stat-less entries (F-4): they carry no on-disk pin, so a script that ran (even one constructing the target path dynamically, evading mention scans) may have superseded them; stat-pinned entries re-validate at span time and survive. */
export function forgetStatLessSkim(): void {
	const removed = new Set<string>();
	for (const p of [...skimArchive.keys()]) {
		if (skimArchive.get(p)?.stat === null) {
			skimArchive.delete(p);
			skimMemo.delete(p);
			removed.add(p);
		}
	}
	invalidateCanonTokensFor(removed);
}

/** Drop in-memory skim bodies. Does not touch the ledger or disk. */
export function clearSkimArchive(): void {
	skimBaseDir = undefined;
	skimStatLessTainted = false;
	skimArchive.clear();
	skimMemo.clear();
	scriptTextCache.clear();
	skimTokenCanonCache.clear();
}

/** Deterministic retained-body hash for an archived path (F-8), or null when unarchived: stable across re-archives of the same body, unlike the random skim hash pin. */
export function skimContentHashOf(path: string, baseDir?: string): string | null {
	const e = skimArchive.get(canonicalSkimPath(path, baseDir));
	return e !== undefined ? e.contentHash : null;
}

export function skimArchiveSize(): number {
	return skimArchive.size;
}

/** True when `path` canonicalizes (via the bounded token cache, no fresh realpath per call) to an archived key (F-10). */
export function isSkimArchived(path: string, baseDir?: string): boolean {
	return skimArchive.has(cachedCanonicalSkimPath(path, baseDir));
}

/** Keep the original body for a path that was actually shortened. Oldest path drops at 8. */
export function rememberSkim(
	path: string,
	original: string,
	maxBody: number = SKIM_ARCHIVE_MAX_BODY,
	precomputedHash?: string,
	fullLength?: number,
	baseDir?: string,
): void {
	if (typeof path !== "string" || path.length === 0 || typeof original !== "string") return;
	// Retention collapses with the caller's cap-scaled bound (F-7), never above SKIM_ARCHIVE_MAX_BODY.
	const bound =
		Number.isSafeInteger(maxBody) && maxBody > 0
			? Math.min(maxBody, SKIM_ARCHIVE_MAX_BODY)
			: SKIM_ARCHIVE_MAX_BODY;
	let body = original.length > bound ? original.slice(0, bound) : original;
	// F-5: a code-unit slice can split a surrogate pair; the dangling high surrogate can never match the on-disk decoded prefix (byte-length pin), so drop the incomplete code point.
	let droppedHighSurrogate = false;
	if (original.length >= bound && body.length > 0) {
		const lastUnit = body.charCodeAt(body.length - 1);
		if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) { body = body.slice(0, -1); droppedHighSurrogate = true; }
	}
	// F-1: a path that does not stat to a real file from this process (relative host-workspace path, virtual path) is archived stat-less under its canonical resolved key, so the same spelling in readSkimSpan hits the same entry; readSkimSpan serves such entries only while still unresolved (a supplied expectedHash pin is enforced, an omitted pin falls back to the current entry).
	const stat = skimStat(path, baseDir);
	const key = canonicalSkimPath(path, baseDir);
	skimPinCache.delete(key);
	if (skimArchive.has(key)) skimArchive.delete(key);
	// Reuse the caller's already-computed skim hash (F-5) instead of re-hashing the same subject.
	let hash =
		typeof precomputedHash === "string" && precomputedHash.length > 0
			? precomputedHash
			: skimHash(original);
	// A precomputed marker hash may declare the FULL length of a subject that was
	// truncated before archiving (F-1): the retained body is then a truncated
	// prefix of that full length even when it fits `bound` exactly, so spans past
	// the retained prefix fail closed instead of returning empty success.
	const declared = /^(\d+):/.exec(hash)?.[1];
	const declaredLen =
		declared !== undefined && Number.isSafeInteger(Number(declared)) ? Number(declared) : 0;
	const explicitFull =
		Number.isSafeInteger(fullLength) && (fullLength as number) >= 0 ? (fullLength as number) : 0;
	const trueFullLength = Math.max(original.length, explicitFull || declaredLen);
	const truncated = original.length > bound || trueFullLength > body.length;
	// F-5: a truncated subject must never be archived under a full-length hash (a
	// real-file content pin over the whole on-disk body could never match the
	// prefix hash, and vice versa). When the true length is known explicitly,
	// store the hash of the retained body; a precomputed hash already over the
	// retained body (declared length === retained length) is reused as-is.
	// F-3: a dropped lone high surrogate at the bound makes the retained body one unit shorter than the published marker hash declares; keep that precomputed pin or a marker-pinned span can never match entry.hash.
	if (explicitFull > 0 && truncated && declaredLen !== body.length && !(droppedHighSurrogate && declaredLen === body.length + 1)) hash = skimHash(body);
	// F-3: a real skimHash (64-hex digest) declaring a length other than the retained
	// body must not pin a non-truncated entry (it could never match the on-disk pin).
	if (!truncated && declaredLen !== body.length && /^[0-9a-f]{64}$/.test(hash.slice(hash.indexOf(":") + 1))) hash = skimHash(body);
	const prefixHash = truncated ? skimHash(body) : hash;
	// F-2: preserve a genuine full-body skimHash declaring trueFullLength as fullHash; without it truncated spans fail closed forever (subjects capped at SKIM_SCAN_MAX / declared-full-length hashes).
	// F-6: a truncated subject (fullLength past the retained prefix, random 32-hex marker pin) has no genuine full hash in the pin, but a stat-pinned file fitting the bound can be hashed whole from disk at archive time, so truncated spans revalidate the whole file and a mutation past the retained prefix stales the entry.
	let diskFullHash: string | undefined;
	if (truncated && stat !== null && stat.size <= SKIM_ARCHIVE_MAX_BODY) {
		try { const disk = readFileSync(key, "utf8"); if (disk.length === trueFullLength) diskFullHash = skimHash(disk); } catch { diskFullHash = undefined; }
	}
	const declaredFullHash = diskFullHash ?? (trueFullLength === original.length ? skimHash(original) : declaredLen === trueFullLength && /^[0-9a-f]{64}$/.test(hash.slice(hash.indexOf(":") + 1)) ? hash : undefined);
	// F-3: count retained lines once at archive time; span requests reuse this instead of rescanning the full body per call.
	let availLines = 0;
	if (body.length > 0) {
		let nlCount = 0;
		for (let i = 0; i < body.length; i += 1) if (body.charCodeAt(i) === 10) nlCount += 1;
		availLines = nlCount + (body.endsWith("\n") ? 0 : 1);
	}
	skimTokenCanonCache.delete(path);
	invalidateCanonTokensFor(new Set([key]));
	skimArchive.set(key, {
		body,
		fullLength: trueFullLength,
		truncated,
		hash,
		prefixHash,
		contentHash: skimHash(body),
		fullHash: declaredFullHash,
		stat,
		availLines,
		scriptTainted: stat === null && skimStatLessTainted,
	});
	while (skimArchive.size > SKIM_ARCHIVE_CAP) {
		const oldest = skimArchive.keys().next().value;
		if (oldest === undefined) break;
		skimArchive.delete(oldest);
	}
}

/** Evict one archived path (F-2/F-7): a later non-skimmed read or a mutating tool superseded it. Lookup is by canonical path, so alias spellings evict the one shared entry. */
export function forgetSkim(path: string, baseDir?: string): void {
	const key = cachedCanonicalSkimPath(path, baseDir); // F-8: per-call baseDir threads the archiving cwd; omitted keeps the session-root fallback
	skimArchive.delete(key);
	skimMemo.delete(key);
	scriptTextCache.delete(key);
	skimTokenCanonCache.delete(path);
	invalidateCanonTokensFor(new Set([key]));
}

/** Evict only the archived body, keeping the skim memo (F-9): a non-shortening re-read supersedes the archive entry but must not force a memo re-scan. */
export function forgetSkimArchiveEntry(path: string, baseDir?: string): void {
	const key = canonicalSkimPath(path, baseDir);
	skimPinCache.delete(key);
	skimArchive.delete(key);
	skimTokenCanonCache.delete(path);
	invalidateCanonTokensFor(new Set([key]));
}

/** Mention tokens with backslash-escaped spaces kept whole (F-3): `my\ file.ts` is one shell token, so sentinel-protect `\`+space before the whitespace split and restore it after, instead of yielding `my\` and `file.ts`. */
function splitMentionTokens(scanText: string): string[] {
	const ESCAPED_SPACE = "\u0000";
	return scanText
		.replace(/\\ /g, ESCAPED_SPACE)
		.split(/[\s"'`;<>()[\]{}|&]+/)
		.map((t) => t.split(ESCAPED_SPACE).join(" "));
}

/** Evict archived paths mentioned in `text` (F-2/F-7, e.g. a bash command that may have rewritten them): matches the canonical key as a substring and any whitespace/quote-delimited token that canonicalizes to it, so `./src/x.ts`, absolute and symlink spellings all hit. */
export function forgetSkimMentioned(text: string, baseDir?: string): void {
	if (typeof text !== "string" || skimArchive.size === 0) return;
	// F-6: bound the scan and canonicalize each plausible path token at most
	// once (a set lookup per archive key), instead of a resolve+realpath per
	// token per key over an unbounded attacker-controlled command.
	// Full-text substring check for canonical keys first (F-4): a mention past the
	// bounded token scan still evicts. The token scan below handles relative spellings.
	const scanText = text.slice(0, 262_144);
	// F-6: any scan bound exceeded fails closed for stat-less entries (below) - a mention past the bound/token cap cannot be ruled out.
	let scanOverflow = text.length > 262_144;
	const seenTokens = new Set<string>();
	const canonical = new Set<string>();
	const tokenBasenames = new Set<string>();
	// F-3: quoted spans are single tokens even with spaces (echo x > "my file.ts"), so capture them whole before the whitespace split below mangles them.
	for (const qm of scanText.matchAll(/"([^"\n]{1,1024})"|'([^'\n]{1,1024})'/g)) {
		const t = qm[1] ?? qm[2] ?? "";
		if (t.length === 0 || seenTokens.has(t)) continue;
		// F-4: cap distinct quoted-span canonicalizations at the same 256 bound as the split-token loop below; past it, stop paying filesystem resolution per span and fail closed via scanOverflow.
		if (seenTokens.size >= 256) { scanOverflow = true; break; }
		seenTokens.add(t);
		canonical.add(cachedCanonicalSkimPath(t, baseDir));
		tokenBasenames.add(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1));
	}
	// F-3: a lone path passed as the whole text (e.g. a redirection target core already unquoted/unescaped, `my file.ts`) is one candidate token even though it contains a space; the whitespace split below would mangle it into fragments that neither canonicalize to the archive key nor basename-match it.
	const wholeText = text.trim();
	if (wholeText.length > 0 && wholeText.length <= 1024 && !/[\n;|&<>]/.test(wholeText) && !seenTokens.has(wholeText) && seenTokens.size < 256) { // F-4: the whole-text candidate pays the same 256-distinct canonicalization bound as the quoted/split loops
		seenTokens.add(wholeText);
		canonical.add(cachedCanonicalSkimPath(wholeText, baseDir));
		tokenBasenames.add(wholeText.slice(Math.max(wholeText.lastIndexOf("/"), wholeText.lastIndexOf("\\")) + 1));
	}
	// F-3: cap distinct canonicalizations per scan well below the old 1024; overflow fails closed below instead of paying a realpath per attacker token.
	for (const t of splitMentionTokens(scanText)) {
		if (t.length > 1024) scanOverflow = true;
		if (t.length === 0 || t.length > 1024 || seenTokens.size >= 256) { if (seenTokens.size >= 256) scanOverflow = true; continue; }
		if (!t.includes("/") && !t.includes("\\") && !t.includes(".")) continue;
		if (seenTokens.has(t)) continue;
		seenTokens.add(t);
		canonical.add(cachedCanonicalSkimPath(t, baseDir));
		tokenBasenames.add(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1));
	}
	const removed = new Set<string>();
	for (const p of [...skimArchive.keys()]) {
		// F-8: basename eviction matches a delimited token's basename (set lookup), never a bare substring over the scan text, so mentioning a basename inside an unrelated word cannot cheaply force a re-archive/re-hash cycle.
		const base = p.slice(p.lastIndexOf("/") + 1);
		// F-2: substring checks run only over the bounded scanText, never the unbounded caller text (joined bash input); overflow past the bound fails closed for stat-less entries below.
		if (
			scanText.includes(p) ||
			canonical.has(p) ||
			(base.length > 0 && tokenBasenames.has(base))
		) {
			skimArchive.delete(p);
			skimMemo.delete(p);
			removed.add(p);
		}
	}
	for (const p of [...skimMemo.keys()]) {
		if (scanText.includes(p) || canonical.has(p)) { skimMemo.delete(p); removed.add(p); }
	}
	// Invalidate cached canonical tokens and script-inspection entries for evicted paths (as forgetSkim does), or a stale token mapping / script mention set is re-applied to a newly archived entry.
	for (const p of removed) scriptTextCache.delete(p);
	invalidateCanonTokensFor(removed);
	// F-4: scan overflow fails closed for stat-less entries: a mention past the bound cannot be ruled out, and stat-less entries remain serveable under their expectedHash pin while unresolved, so evict them (stat-pinned entries revalidate at span time and survive).
	if (scanOverflow) forgetStatLessSkim();
}

/** Cached mention sets for a script at an exact stat fingerprint (F-6): a hit lets evictSkimForInput skip re-reading/re-scanning an unchanged script. */
export function cachedScriptMentions(canon: string, fp: string, text?: string): { canonical: Set<string>; basenames: Set<string>; overflow: boolean } | null {
	const e = scriptTextCache.get(canon);
	// Exact fingerprint AND text: a same-size edit with preserved mtime collides on fp (mtimeMs:size:dev:ino) and must not reuse stale mention sets.
	return e !== undefined && e.fp === fp && text !== undefined && e.text === text ? { canonical: e.canonical, basenames: e.basenames, overflow: e.overflow } : null;
}

/** Populate the script-inspection cache after a fresh scan (F-6), bounded like the per-call script cap. */
export function rememberScriptMentions(canon: string, fp: string, text: string, m: { canonical: Set<string>; basenames: Set<string>; overflow: boolean }): void {
	if (typeof canon !== "string" || canon.length === 0) return;
	// F-6: evicting a cached script scan by flooding ephemeral scripts must fail closed for stat-less entries, never let the eviction rehabilitate a self-rewriting script.
	if (scriptTextCache.size >= 8 && !scriptTextCache.has(canon)) { scriptTextCache.delete(scriptTextCache.keys().next().value as string); forgetStatLessSkim(); }
	scriptTextCache.set(canon, { fp, text, canonical: m.canonical, basenames: m.basenames, overflow: m.overflow });
}

/** Archive-independent mention sets (F-2): canonical path tokens + basenames of a text, computed once so a cached script scan can be re-applied to later archive entries by set lookup instead of rescanning the script text on every bash call. Bounds mirror forgetSkimMentioned. */
export function skimMentionSets(text: string, baseDir?: string): { canonical: Set<string>; basenames: Set<string>; overflow: boolean } {
	const canonical = new Set<string>();
	const basenames = new Set<string>();
	let overflow = false;
	if (typeof text !== "string") return { canonical, basenames, overflow: true };
	const scanText = text.slice(0, 262_144);
	if (text.length > 262_144) overflow = true;
	const seen = new Set<string>();
	// F-3: quoted spans with spaces are single path tokens, captured whole before splitting.
	for (const qm of scanText.matchAll(/"([^"\n]{1,1024})"|'([^'\n]{1,1024})'/g)) {
		const t = qm[1] ?? qm[2] ?? "";
		if (t.length === 0 || seen.has(t)) continue;
		// F-4: cap distinct quoted-span canonicalizations at the same 256 bound as the split-token loop below; past it, stop paying filesystem resolution per span and fail closed via overflow.
		if (seen.size >= 256) { overflow = true; break; }
		seen.add(t);
		const c = cachedCanonicalSkimPath(t, baseDir);
		canonical.add(c);
		basenames.add(c.slice(c.lastIndexOf("/") + 1));
		basenames.add(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1));
	}
	for (const t of splitMentionTokens(scanText)) {
		if (t.length > 1024) overflow = true;
		// F-3: 256 distinct canonicalizations per script scan (was 1024); overflow fails closed in forgetSkimByMentionSets.
		if (t.length === 0 || t.length > 1024 || seen.size >= 256) { if (seen.size >= 256) overflow = true; continue; }
		if (!t.includes("/") && !t.includes("\\") && !t.includes(".")) continue;
		if (seen.has(t)) continue;
		seen.add(t);
		const c = cachedCanonicalSkimPath(t, baseDir);
		canonical.add(c);
		basenames.add(c.slice(c.lastIndexOf("/") + 1));
		basenames.add(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1));
	}
	return { canonical, basenames, overflow };
}

/** Evict archive/memo entries named by a cached mention-set scan (F-2): set lookups only, no text rescan. Stat-less entries survive only when the scan did not overflow (callers that ran a script still evict them separately). */
export function forgetSkimByMentionSets(canonical: Set<string>, basenames: Set<string>, overflow: boolean): void {
	// F-4: an overflowed script scan fails closed for stat-less entries for the same reason as forgetSkimMentioned (a target past the bound cannot be ruled out); stat-pinned entries revalidate at span time.
	if (overflow) forgetStatLessSkim();
	const removed = new Set<string>();
	for (const p of [...skimArchive.keys()]) {
		const base = p.slice(p.lastIndexOf("/") + 1);
		if (canonical.has(p) || (base.length > 0 && basenames.has(base))) {
			skimArchive.delete(p);
			skimMemo.delete(p);
			removed.add(p);
		}
	}
	for (const p of [...skimMemo.keys()]) if (canonical.has(p)) { skimMemo.delete(p); removed.add(p); }
	// Invalidate cached canonical tokens and script-inspection entries for evicted paths (as forgetSkim does), or a stale token mapping / script mention set is re-applied to a newly archived entry.
	for (const p of removed) scriptTextCache.delete(p);
	invalidateCanonTokensFor(removed);
}

/** Inclusive 1-based lines from the archive, or null if this session never skimmed the path (or the archived version no longer matches `expectedHash`). */
export function readSkimSpan(
	path: string,
	start: number,
	end: number,
	expectedHash?: string,
	baseDir?: string,
): string | null {
	const { key, entry } = skimLookup(path, baseDir); // F-4: same lookup as skimEntryIsStatLess, so a stat-less entry found via the cached key is the one judged/served here; F-3/F-8: per-call baseDir keys relative paths to the caller's cwd, not only the session root
	if (entry === undefined) return null;
	if (expectedHash !== undefined && entry.hash !== expectedHash) return null;
	// Range/truncated-availability precheck (F-2): judged from the in-memory
	// archive alone, before any stat/open/read/hash pin work, so repeated
	// invalid or past-prefix spans never pay for the on-disk pin.
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
		return "";
	{
		// F-3: cached at archive time; no per-call full-body newline scan.
		const avail = entry.availLines;
		if (entry.truncated && end > avail) return null;
		if (!entry.truncated && (start > avail || (start === avail + 1 && entry.body.endsWith("\n")))) return "";
		if (!entry.truncated && start > avail + (entry.body.endsWith("\n") ? 1 : 0)) return "";
	}
	// Stat-less entries (virtual/resolver-blind paths that cannot be statted from
	// this cwd) serve from the archive while still unresolved below; the archived
	// body is the only copy of that version. They stale only if the path appears
	// on disk (see the stat-less branch below).
	// External edits between archive and span (F-2): a real file whose stat moved (or vanished) stales the entry.
	if (entry.stat !== null) {
		const now = skimStat(key);
		// Fail closed for this call only (F-5): never destroy the archive/memo on a
		// stat mismatch, pin failure, or out-of-range request - a later legitimate
		// span for the retained prefix must still be servable.
		if (now === null || now.mtimeMs !== entry.stat.mtimeMs || now.size !== entry.stat.size || (entry.stat.ctimeMs !== undefined && now.ctimeMs !== entry.stat.ctimeMs)) {
			return null;
		}
		// F-7: ctime-inclusive fingerprint cache — a same-size/mtime-restored edit changes ctime, so a hit proves the validated bytes are unchanged and repeated spans skip the full read/hash.
		const pinFp = `${now.mtimeMs}:${now.size}:${now.dev}:${now.ino}:${now.ctimeMs}`;
		const pinId = `${entry.contentHash}|${entry.fullHash ?? ""}|${entry.prefixHash}`;
		const pinHit = skimPinCache.get(key)?.fp === pinFp && skimPinCache.get(key)?.pin === pinId;
		// Content pin (F-8): stat alone is forgeable (same size, preserved mtime), so the
		// on-disk body must hash to the archived full-body hash before any span is served.
		// F-3/F-5: skip the pin when the file exceeds the archive bound (a full
		// read+hash to serve at most 200 retained lines is unbounded per-call
		// work) and for truncated entries, whose hash is over the retained
		// prefix, never the whole on-disk body; the stat check above applies.
		// F-1/F-7: open once by fd (no pathname re-resolution), fstat the fd, reject
		// non-regular/oversize, and read/hash from that fd. Truncated entries pin
		// their retained prefix (bounded read), non-truncated the whole body.
		// Without O_NONBLOCK a FIFO swapped in at the canonical path would block
		// openSync forever (F-3): fail closed instead of opening by pathname.
		{
			// F-2: no pin-cache hit — the stat fingerprint is forgeable (same-size edit + restored mtime on the same inode), so every span re-reads and re-hashes the on-disk body by fd below and only a contentHash match serves the archived body.
			if (pinHit) {}
			else if (constants.O_NONBLOCK === undefined) return null;
			else try {
				const fd = openSync(
					key,
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
				);
				try {
					const st = fstatSync(fd);
					const bodyBytes = Buffer.byteLength(entry.body);
					const bound = Math.max(SKIM_ARCHIVE_MAX_BODY, bodyBytes);
					if (!st.isFile() || st.mtimeMs !== entry.stat.mtimeMs || st.size !== entry.stat.size || (entry.stat.ino !== undefined && st.ino !== entry.stat.ino) || (entry.stat.dev !== undefined && st.dev !== entry.stat.dev)) {
						return null;
					}
					// F-5: a body decoded from invalid UTF-8 re-encodes longer (U+FFFD = 3 bytes) than its on-disk bytes, so a fixed byteLength(body) read overreads past the retained prefix and shifts the decode. For truncated entries decode incrementally until entry.body.length code units are available, then judge that prefix; non-truncated entries hash the whole-file decode.
					let ok = false;
					if (entry.truncated) {
						// F-3: bound revalidation by `bound` (SKIM_ARCHIVE_MAX_BODY / retained byte length). Whole-file hash only when fullHash known and file fits bound; otherwise bounded retained-prefix pin (span serves only retained body, so prefix mutation is caught by prefixHash).
						const wholeKnown = entry.fullHash !== undefined && st.size <= bound;
						const stopAt = wholeKnown ? st.size : Math.min(st.size, bound + 65536);
						const dec = new StringDecoder("utf8");
						const chunk = Buffer.alloc(65536);
						let content = "";
						let pos = 0;
						while (pos < stopAt && (wholeKnown || content.length < entry.body.length)) {
							const n = readSync(fd, chunk, 0, Math.min(chunk.length, stopAt - pos), pos);
							if (n <= 0) break;
							pos += n;
							content += dec.write(chunk.subarray(0, n));
						}
						if (wholeKnown) content += dec.end();
						ok = wholeKnown
							? pos >= st.size && skimHash(content) === entry.fullHash && content.slice(0, entry.body.length) === entry.body
							: content.length >= entry.body.length && content.slice(0, entry.body.length) === entry.body && skimHash(content.slice(0, entry.body.length)) === entry.prefixHash;
					} else if (st.size <= bound) {
						// F-3: never alloc/hash an unbounded file; stat-pinned size beyond bound fails closed without reading it.
						const buf = Buffer.alloc(st.size);
						let filled = 0;
						while (filled < st.size) {
							const n = readSync(fd, buf, filled, st.size - filled, null);
							if (n <= 0) break;
							filled += n;
						}
						const content = buf.subarray(0, filled).toString("utf8");
						ok = filled === st.size && skimHash(content) === entry.contentHash;
					}
					// F-2: deliberately not cached — a fingerprint-keyed success would serve a stale body after a same-size/mtime-restored edit.
					if (ok) { if (skimPinCache.size >= 8 && !skimPinCache.has(key)) skimPinCache.delete(skimPinCache.keys().next().value as string); skimPinCache.set(key, { fp: pinFp, pin: pinId }); }
					if (!ok) {
						// F-5: a pin failure means this entry can never validate (poisoned decode or a same-size/mtime-restored edit); evict it and its memo so a re-read re-archives fresh instead of re-serving the same poisoned body forever.
						skimPinCache.delete(key);
						skimArchive.delete(key);
						skimMemo.delete(key);
						return null;
					}
				} finally {
					closeSync(fd);
				}
			} catch {
				return null;
			}
		}
	} else {
		// F-2 (review): stat-less entries serve while the caller's spelling still does not stat. A supplied expectedHash is enforced above (hash mismatch returns null); an omitted pin is the legacy read_span contract (expectedHash is new/optional in the tool schema), so unpinned callers keep serving the current archived entry instead of losing previously served spans — guarded by the script-taint stamp and the appeared-on-disk check below, not by requiring the pin.
		// F-6: a relative path with no threaded host root cannot be statted via skimStat (always null, so a decoy at the plugin cwd cannot validate the body), but the canonical archive key itself can be probed: if a file now exists at that key the archived body may be pre-mutation, so fail closed. Absolute/host-root spellings use skimStat directly.
		if (!isAbsolute(path) && skimBaseDir === undefined && !(typeof baseDir === "string" && baseDir.length > 0)) {
			let appeared = false;
			try { appeared = statSync(key).isFile(); } catch { appeared = false; }
			if (appeared) return null;
		} else if (skimStat(path, baseDir) !== null) return null;
		// F-4: a stat-less entry archived after a script ran may have been mutated by that script's detached child with no on-disk revalidation possible, so neither a pin nor the legacy unpinned fallback may serve the pre-mutation body.
		if (entry.scriptTainted) return null;
	}
	const body = entry.body;
	// Truncated archive (F-7): spans reaching past the retained prefix fail closed
	// (null) instead of an empty success indistinguishable from empty lines.
	// F-3: range/truncated precheck above (cached availLines) already judged this; do not recount the full body here.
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
	let endPos = body.length;
	for (let taken = from; taken < to; taken += 1) {
		const nl = body.indexOf("\n", stop);
		if (nl === -1) { endPos = body.length; break; }
		if (taken === to - 1) { endPos = nl; break; }
		stop = nl + 1;
	}
	// F-6: a fragment cut (post-skim span) must be judged in full-body coordinates:
	// an escape whose introducer precedes the span may own the span head as payload,
	// and one crossing the span end must not ship its partial payload at the tail.
	{
		// F-3: LF aborts every sequence type, so no sequence starting at/before the last LF before pos can own pos; scan only from that line start instead of offset 0 on every call.
		let i = pos > 0 ? body.lastIndexOf("\n", pos - 1) + 1 : 0;
		while (i < endPos) {
			const c = body.charCodeAt(i);
			if (c === 0x1b || c === 0x9b || c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
				const seqEnd = Math.max(escapeSequenceEndAt(body, i), i + 1);
				if (i < pos && seqEnd > pos) pos = seqEnd;
				else if (i >= pos && seqEnd > endPos) endPos = i;
				i = Math.max(seqEnd, i + 1);
				continue;
			}
			i += 1;
		}
	}
	if (pos >= endPos) return "";
	return body.slice(pos, endPos);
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
export function skimSource(
	text: string,
	path: string,
	maxScan: number = SKIM_SCAN_MAX,
	fullLength?: number,
	baseDir?: string,
): string {
	try {
		const body = typeof text === "string" ? text : "";
		if (typeof path !== "string" || path.length === 0) return body;
		if (!SOURCE_EXT.test(path) || path.includes(":")) return body;
		const scanCap =
			Number.isSafeInteger(maxScan) && maxScan > 0 ? Math.min(maxScan, SKIM_SCAN_MAX) : SKIM_SCAN_MAX;
		if (body.length <= SKIM_MIN_CHARS || skipBody(body.slice(0, scanCap))) return body;
		// True total length (F-7): when the caller passed a truncated subject, the omitted
		// count is against the full joined length and such subjects are never memoized (F-8).
		// F-2/F-5: scan and hash only the bounded retained prefix. The hash is
		// always over that retained body (never a full length paired with a
		// truncated-body digest), and an oversize body is a truncated subject.
		const retained = body.length > scanCap ? body.slice(0, scanCap) : body;
		// F-3: without an explicit full length, count omission only against the
		// retained prefix the hash actually covers.
		const totalLength =
			Number.isSafeInteger(fullLength) && (fullLength as number) >= body.length
				? (fullLength as number)
				: retained.length;
		const subjectTruncated = totalLength > retained.length;
		// One hash pass serves the memo check and the marker (F-5); a re-read of the same body reuses the memoized skim instead of rescanning.
		const bodyHash = skimHash(retained);
		const memoKey = canonicalSkimPath(path, baseDir);
		// F-6: bail on the retained subject (what is actually skimmed) before any
		// memo reuse, in truncated and untruncated cases alike.
		if (/[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/.test(retained)) return body;
		const skimProven = isAbsolute(path) || (typeof baseDir === "string" && isAbsolute(baseDir)); // F-69: memo/archive-pin reuse requires proven resolution (absolute path or explicit absolute base); an omitted/relative/bogus per-call base (unique omitted-cwd sentinel, or the skimWorkspaceRoot() fallback) must never reuse another workspace's memo or archived pin for identical bytes
		const memoHit = subjectTruncated || !skimProven ? undefined : skimMemo.get(memoKey);
		if (memoHit && memoHit.hash === bodyHash) {
			// F-3 (review): never return the first call's random pin verbatim. Reuse the archive entry's hash when it pins this exact body (pin shown == entry.hash == skimHashOf), else mint a fresh pin for the caller to archive via rememberSkim.
			const archived = skimArchive.get(memoKey);
			const pin = archived !== undefined && archived.contentHash === bodyHash ? archived.hash : `${retained.length}:${randomBytes(16).toString("hex")}`;
			return `${memoHit.selected}\ntoken-opt: skimmed ${totalLength - memoHit.selected.length} chars hash ${pin}`;
		}
		// F-3: a kept declaration line cannot be trusted when any escape
		// introducer exists in the retained subject: an introducer on a dropped
		// line may own the printable payload suffix on a kept line, and a
		// fragment-local scan of the joined lines would ship it as plain text.
		// Bail to the full body so the caller's full-text normalize scan judges
		// every sequence in context.
		const kept: string[] = [];
		const scanLimit = retained.length;
		for (let pos = 0; pos <= scanLimit && kept.length < SKIM_MAX_LINES; ) {
			const nl = retained.indexOf("\n", pos);
			// Bound the slice to the scan prefix (F-3): a line running past scanLimit
			// must not copy/scan the remainder of an unbounded body.
			const lineEnd = nl === -1 || nl > scanLimit ? scanLimit : nl;
			const line = retained.slice(pos, lineEnd);
			if (SKIM_LINE.test(line)) kept.push(line);
			if (nl === -1 || nl >= scanLimit) break;
			pos = nl + 1;
		}
		if (kept.length === 0) return body;
		const selected = kept.join("\n");
		const omitted = totalLength - selected.length;
		if (!Number.isSafeInteger(omitted) || omitted < 0) return body;
		// F-4: publish a random per-skim pin, not the content sha256 (computable by anyone who planted known content).
		const skimmed = `${selected}\ntoken-opt: skimmed ${omitted} chars hash ${retained.length}:${randomBytes(16).toString("hex")}`;
		if (skimmed.length >= retained.length) return body;
		if (subjectTruncated || !skimProven) return skimmed; // F-69: never memoise under an unproven/fallback base
		if (skimMemo.has(memoKey)) skimMemo.delete(memoKey);
		skimMemo.set(memoKey, { hash: bodyHash, selected });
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
