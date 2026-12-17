import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { BoundedSet } from "./bounded-set.ts";
import { capFor, createSessionBudget, parseSessionBudget, type SessionBudget } from "./budget.ts";
import {
	balanceDirectionalIsolates,
	balanceInfo,
	copiedPrefixCoverage,
	DEFAULT_CAP,
	headTailWithin,
	shrinkToolText,
} from "./compress.ts";
import {
	countStrippedUnits,
	escapeSequenceEndAt,
	hasMixedStrongDirection,
	isEmojiCodePoint,
	isKeycapBase,
	normalizeCheckedOutput,
	trimUnterminatedEscape,
} from "./normalize.ts";
import { estimateTokens } from "./estimate.ts";
import { type Flags, readFlags } from "./flags.ts";
import {
	clearSkimArchive,
	forgetSkim,
	forgetSkimArchiveEntry,
	forgetSkimMentioned,
	forgetSkimByMentionSets,
	skimMentionSets,
	cachedScriptMentions,
	rememberScriptMentions,
	forgetStatLessSkim,
	noteSkimScriptRan,
	skimEntryIsStatLess,
	readSkimSpan,
	rememberSkim,
	SKIM_SCAN_MAX,
	skimArchiveSize,
	isSkimArchived,
	skimSource,
	canonicalSkimPath,
	cachedCanonicalSkimPath,
	setSkimWorkspaceRoot,
	skimContentHashOf,
	skimWorkspaceRoot,
} from "./skim.ts";
import { runGraphify } from "./graph.ts";
import type {
	Host,
	HostCommandContext,
	SessionStartEvent,
	ToolCall,
	ToolCallEvent,
	ToolOutput,
	UsageInfo,
} from "./host/types.ts";
import { GRAPH_POINTER, pointerFor } from "./pointer.ts";
import { createTrailingRefresh } from "./refresh.ts";
import { createRemoteSink, type RemoteSink } from "./remote-sink.ts";
import { createSharedCache, type SharedCache } from "./shared-cache.ts";
import {
	createLedger,
	defaultTokenOptDir,
	isValidSessionId,
	type Ledger,
	type LedgerDrop,
	type SavingsPoint,
	type TokenSavingsSnapshot,
} from "./ledger.ts";

const RTK_TIMEOUT_MS = 2_000;
const RTK_REFRESH_MIN_MS = 5_000;
const DEDUPE_MIN_CHARS = 200;
/** Hashing a multi-megabyte joined is unbounded work (F-1); oversize results skip raw-hash dedupe. */
const DEDUPE_HASH_MAX_CHARS = 65_536;
const MARK_CF_RE = (() => {
	try {
		return /\p{M}|\p{Cf}/u;
	} catch {
		return null;
	}
})();
const MARK_ONLY_RE = (() => {
	try {
		return /\p{M}/u;
	} catch {
		return null;
	}
})();
const LETTER_LIKE_RE = (() => {
	try {
		return /[\p{L}\p{M}]/u;
	} catch {
		return null;
	}
})();
const ESCAPE_INTRO_RE = /[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/g;
/** Payloads that must never ship raw even with normalizeOutput off (F-4): ESC, C1 controls, Unicode line separators, a bare CR (CRLF is benign line folding), and TAB (F-3: normalize expands TABs because they displace/hide following text, so TAB-bearing flag-off text must sanitize instead of shipping/archiving raw). */
const FLAG_OFF_CONTROL_RE =
	/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2\u180e\u200b\u200c\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{110bd}\u{110cd}\u{13430}-\u{13438}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0001}\u{e0020}-\u{e007f}]|\r(?!\n)/u;
const FLAG_OFF_CF_RE: RegExp | null = (() => {
	try {
		return /\p{Cf}/gu;
	} catch {
		return null;
	}
})();
/** Full flag-off gate (F-2/F-6): listed controls plus any other Cf format/bidi point normalize would strip, stray variation selectors, ZWJ not between emoji-capable points, and lines mixing strong LTR/RTL (which flag-on normalize isolate-wraps). */
function hasFlagOffControl(text: string): boolean {
	if (FLAG_OFF_CONTROL_RE.test(text)) return true;
	if (hasMixedStrongDirection(text)) return true;
	let prevCp = -1;
	let prev2Cp = -1;
	let prevSigCp = -1;
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i) ?? 0;
		const len = cp > 0xffff ? 2 : 1;
		const nextCp = i + len < text.length ? (text.codePointAt(i + len) ?? -1) : -1;
		if (cp >= 0xd800 && cp <= 0xdfff) return true;
		if (cp >= 0xe0100 && cp <= 0xe01ef) return true;
		// Interior grapheme spoofs normalize would drop or re-render (F-6): a stray
		// keycap mark, a skin-tone modifier not on an emoji base, an enclosing mark,
		// or a combining/spacing mark with no letter base before it. A mark directly
		// on a letter (decomposed accents, Indic/Khmer signs) is legitimate content.
		if (cp === 0x20e3) {
			const keycapOk =
				isKeycapBase(prevCp) || (prevCp === 0xfe0f && isKeycapBase(prev2Cp));
			if (!keycapOk) return true;
		} else if (cp >= 0x1f3fb && cp <= 0x1f3ff) {
			// Significant predecessor (F-4): skip an intervening emitted mark/selector/ZWJ (prevCp) to the emoji base (prevSigCp), matching normalizeCheckedOutput; prev2Cp only covers the FE0F case.
			const skinBase = prevSigCp;
			if (
				skinBase < 0 ||
				(skinBase >= 0x1f3fb && skinBase <= 0x1f3ff) ||
				!isEmojiCodePoint(skinBase)
			)
				return true;
		} else if (
			cp >= 0x20d0 &&
			cp <= 0x20ff &&
			// Enclosing marks visually alter the preceding glyph; only the keycap
			// mark above (handled by the first branch) is legitimate after a base.
			!(cp === 0x20e3)
		) {
			return true;
		} else if (MARK_ONLY_RE !== null && MARK_ONLY_RE.test(String.fromCodePoint(cp))) {
			const onLetter =
				prevCp >= 0 &&
				LETTER_LIKE_RE !== null &&
				(LETTER_LIKE_RE.test(String.fromCodePoint(prevCp)) ||
					isEmojiCodePoint(prevCp) ||
					isKeycapBase(prevCp) ||
					// F-6: a mark on an emoji+FE0F sequence has FE0F (not the base) as prevCp.
					(prevCp === 0xfe0f &&
						prev2Cp >= 0 &&
						(LETTER_LIKE_RE.test(String.fromCodePoint(prev2Cp)) ||
							isEmojiCodePoint(prev2Cp) ||
							isKeycapBase(prev2Cp))));
			const afterZwjLetter =
				prevCp === 0x200d &&
				prev2Cp >= 0 &&
				LETTER_LIKE_RE !== null &&
				LETTER_LIKE_RE.test(String.fromCodePoint(prev2Cp));
			if (!onLetter && !afterZwjLetter) return true;
		}
		if (cp >= 0xfe00 && cp <= 0xfe0f) {
			const preserved =
				cp === 0xfe0f &&
				(isEmojiCodePoint(prevCp) || (isKeycapBase(prevCp) && nextCp === 0x20e3));
			if (!preserved) return true;
		} else if (cp === 0x200d) {
			if (!(prevCp >= 0 && isEmojiCodePoint(prevCp) && nextCp >= 0 && isEmojiCodePoint(nextCp)))
				return true;
		} else if (FLAG_OFF_CF_RE !== null) {
			FLAG_OFF_CF_RE.lastIndex = 0;
			if (FLAG_OFF_CF_RE.test(String.fromCodePoint(cp))) return true;
		}
		prev2Cp = prevCp;
		prevCp = cp;
		if (
			!(
				cp === 0x200d ||
				(cp >= 0xfe00 && cp <= 0xfe0f) ||
				(cp >= 0xe0100 && cp <= 0xe01ef) ||
				(MARK_ONLY_RE !== null && MARK_ONLY_RE.test(String.fromCodePoint(cp)))
			)
		)
			prevSigCp = cp;
		i += len;
	}
	return false;
}

/** Advance `pos` in `text` past leading extend orphans, ZWJ-joined RIs, and a lone second RI of a split flag pair, loop-until-stable with a full RI-parity recount in original coordinates on every iteration (F-7). */
function advanceTailPastOrphans(text: string, pos: number): number {
	const isRIcp = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
	const decodePrevIn = (e: number): { cp: number; start: number } | null => {
		if (e <= 0) return null;
		const lastU = text.charCodeAt(e - 1);
		if (lastU >= 0xdc00 && lastU <= 0xdfff && e > 1) {
			const hi = text.charCodeAt(e - 2);
			if (hi >= 0xd800 && hi <= 0xdbff)
				return { cp: 0x10000 + ((hi - 0xd800) << 10) + (lastU - 0xdc00), start: e - 2 };
		}
		return { cp: lastU, start: e - 1 };
	};
	for (;;) {
		const before = pos;
		if (pos < text.length) {
			const u = text.charCodeAt(pos);
			if (u >= 0xdc00 && u <= 0xdfff) pos += 1;
		}
		while (pos < text.length) {
			const cp = text.codePointAt(pos) ?? 0;
			if (isRIcp(cp)) break;
			const extend =
				cp === 0x200d ||
				cp === 0x20e3 ||
				(cp >= 0xfe00 && cp <= 0xfe0f) ||
				(cp >= 0xe0100 && cp <= 0xe01ef) ||
				(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
				(MARK_CF_RE !== null && MARK_CF_RE.test(String.fromCodePoint(cp)));
			if (!extend) break;
			pos += cp > 0xffff ? 2 : 1;
		}
		if (pos < text.length && isRIcp(text.codePointAt(pos) ?? 0)) {
			if (decodePrevIn(pos)?.cp === 0x200d) {
				pos += 2;
			} else {
				let offset = 0;
				for (let e = pos; e > 0; ) {
					const d = decodePrevIn(e);
					if (!d || !isRIcp(d.cp)) break;
					if (decodePrevIn(d.start)?.cp === 0x200d) break;
					offset += 1;
					e = d.start;
				}
				if (offset % 2 === 1) pos += 2;
			}
		}
		if (pos === before) break;
	}
	return pos;
}

/** Splice out only the trailing lone RI of an odd leading RI run, keeping complete pairs (F-7). A ZWJ immediately after the spliced RI would leave a dangling joiner plus its ZWJ-joined RI at the junction (F-4), so that pair is spliced out too. */
function spliceLeadingOddRI(text: string): { text: string; spliced: number } {
	let lead = 0;
	while (lead * 2 < text.length) {
		const cp = text.codePointAt(lead * 2) ?? 0;
		if (cp < 0x1f1e6 || cp > 0x1f1ff) break;
		lead += 1;
	}
	if (lead % 2 === 0) return { text, spliced: 0 };
	let rest = lead * 2;
	if (text.codePointAt(rest) === 0x200d) {
		const joined = text.codePointAt(rest + 1) ?? 0;
		if (joined >= 0x1f1e6 && joined <= 0x1f1ff) rest += 3;
		else rest += 1;
	}
	return {
		text: text.slice(0, (lead - 1) * 2) + text.slice(rest),
		spliced: rest - (lead - 1) * 2,
	};
}
/** Decodes the last code point before `e` in `s` (lone surrogate decodes as itself). */
function decodeLastCpIn(s: string, e: number): { cp: number; start: number } | null {
	if (e <= 0) return null;
	const lastU = s.charCodeAt(e - 1);
	if (lastU >= 0xdc00 && lastU <= 0xdfff && e > 1) {
		const hi = s.charCodeAt(e - 2);
		if (hi >= 0xd800 && hi <= 0xdbff)
			return { cp: 0x10000 + ((hi - 0xd800) << 10) + (lastU - 0xdc00), start: e - 2 };
	}
	return { cp: lastU, start: e - 1 };
}
/** Drops a dangling ZWJ / lone trailing regional indicator from the end of `s` (F-2). */
function stripUnsafeTail(s: string): string {
	for (;;) {
		while (s.endsWith("\u200d")) s = s.slice(0, -1);
		let ri = 0;
		for (let e = s.length; e > 0; ) {
			const d = decodeLastCpIn(s, e);
			if (!d || d.cp < 0x1f1e6 || d.cp > 0x1f1ff) break;
			if (decodeLastCpIn(s, d.start)?.cp === 0x200d) break;
			ri += 1;
			e = d.start;
		}
		if (ri % 2 === 0) return s;
		const dl = decodeLastCpIn(s, s.length);
		if (!dl) return s;
		s = s.slice(0, dl.start);
		const ex = decodeLastCpIn(s, s.length);
		if (ex && ex.cp >= 0x1f1e6 && ex.cp <= 0x1f1ff && decodeLastCpIn(s, ex.start)?.cp === 0x200d)
			s = s.slice(0, ex.start);
	}
}
/** Drops leading extend/ZWJ/lone-surrogate orphans from the start of `s` (F-2). */
function stripUnsafeHead(s: string): string {
	while (s.length > 0) {
		const cp = s.codePointAt(0) ?? 0;
		const ext =
			cp === 0x200d ||
			cp === 0x20e3 ||
			(cp >= 0xfe00 && cp <= 0xfe0f) ||
			(cp >= 0xe0100 && cp <= 0xe01ef) ||
			(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
			(cp >= 0xdc00 && cp <= 0xdfff) ||
			// Synthetic balance re-openers (F-4) are generation-added, not grapheme orphans: never strip them.
			(cp >= 0x2066 && cp <= 0x2068 ? false : MARK_CF_RE !== null && MARK_CF_RE.test(String.fromCodePoint(cp)));
		if (!ext) break;
		s = s.slice(cp > 0xffff ? 2 : 1);
	}
	return s;
}
function hasLoneSurrogateIn(s: string): boolean {
	for (let i = 0; i < s.length; i += 1) {
		const c = s.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const n = s.charCodeAt(i + 1);
			if (n >= 0xdc00 && n <= 0xdfff) i += 1;
			else return true;
		} else if (c >= 0xdc00 && c <= 0xdfff) return true;
	}
	return false;
}
/** Index of the marker in `s` closest to the genuine 60/40 split, or -1 (F-2/F-3). */
function closestMarkerIndex(s: string): number {
	const re = /\n… omitted (\d+) chars …\n/g;
	let best = -1;
	let idx = -1;
	let bestDev = Infinity;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		idx += 1;
		const h = m.index;
		const t = s.length - m.index - m[0].length;
		const dev = Math.abs(h - (h + t) * 0.6) + Math.abs(t - (h + t) * 0.4);
		if (dev < bestDev) { bestDev = dev; best = idx; }
	}
	return best;
}
/** Copied-input coverage of one retained segment of shrink output (F-5): balanceInfo retainedInput accounting (stray-PDI coverage included, lone drops excluded) minus synthetic balance parts balance appended at generation — trailing PDIs for a head, leading re-openers plus trailing PDIs for a tail. */
function segmentCopiedRetained(seg: string, isTail: boolean): number {
	const info = balanceInfo(seg);
	// Mirror compress headTail: tail re-openers are synthetic (excluded from tailRetained), so subtract the leading opener run for a tail. Trailing PDIs are NOT subtracted: they may be real copied closers (syntheticTrailingBound wrongly treated up to openDepth of them as synthetic), and the retained range below bounds the synthetic case.
	let lead = 0;
	if (isTail) {
		while (lead < seg.length && (seg.charCodeAt(lead) === 0x2066 || seg.charCodeAt(lead) === 0x2067 || seg.charCodeAt(lead) === 0x2068)) lead += 1;
	}
	return Math.max(0, info.retainedInput - lead);
}
/** Retained copied chars of marked text `s` split at marker `idx`/`len`, and the omission that split implies against `originalLength` (F-5). */
function markedSplitOmitted(s: string, originalLength: number, idx: number, len: number): number {
	const retained = segmentCopiedRetained(s.slice(0, idx), false) + segmentCopiedRetained(s.slice(idx + len), true);
	return Math.max(0, originalLength - retained);
}
/** Retained-copied range for a generated segment (F-2): synthetic balance parts (tail re-openers, balance-appended PDIs) are indistinguishable from real trailing PDIs/leading openers in the segment alone, so retained lies between counting every trailing PDI/leading opener as synthetic (segmentCopiedRetained) and counting none. A generated marker's claim must lie in the implied omitted range. */
function segmentRetainedRange(seg: string, isTail: boolean): { min: number; max: number } {
	const info = balanceInfo(seg);
	let trailing = 0;
	while (trailing < info.retainedOut.length && info.retainedOut.charCodeAt(info.retainedOut.length - 1 - trailing) === 0x2069) trailing += 1;
	let lead = 0;
	if (isTail) {
		while (lead < seg.length && (seg.charCodeAt(lead) === 0x2066 || seg.charCodeAt(lead) === 0x2067 || seg.charCodeAt(lead) === 0x2068)) lead += 1;
	}
	// F-1/F-2: retained ranges from counting no trailing PDI/leading opener as synthetic (max) to counting every trailing PDI and leading opener as synthetic (min).
	const maxR = Math.max(0, info.retainedInput);
	// Min counts every leading re-opener and every trailing PDI as synthetic (full trailing run, not capped by open depth, which wrongly excluded real copied trailing PDIs from the ambiguity width).
	const min = Math.max(0, maxR - lead - trailing);
	return { min, max: maxR };
}
function markedSplitOmittedRange(s: string, originalLength: number, idx: number, len: number): { min: number; max: number } {
	const h = segmentRetainedRange(s.slice(0, idx), false);
	const t = segmentRetainedRange(s.slice(idx + len), true);
	// F-2: the omitted range is bounded at both ends by the segment retained ranges; a floor of 0 accepted any tuned claim below the true omission.
	return { min: Math.max(0, originalLength - (h.max + t.max)), max: Math.max(0, originalLength - (h.min + t.min)) };
}
function markedSplitRangeAccepts(s: string, originalLength: number, idx: number, len: number, claim: number): boolean {
	// F-1: a genuine omission claim is at least the marker itself; claim 0 (range min for complete plain-ASCII text) would trust a marker merely inserted into retained text.
	if (!Number.isSafeInteger(claim) || claim < len) return false;
	const r = markedSplitOmittedRange(s, originalLength, idx, len);
	return claim >= r.min && claim <= r.max;
}
/** F-3: for plain-ASCII segments the retained range in markedSplitRangeAccepts collapses to a single value at any split, so a forged marker in the retained head tuned to its split range-matches beside the genuine marker; only the genuine 60/40 head/tail generation split discriminates there. The split is judged in retained-copied coordinates for ALL text (never unconditionally plausible for escape/isolate/non-ASCII segments, where the wide range alone would admit a forged marker beside the genuine one): generation budgets count retained chars, so escapes/synthetic balance parts legitimately distort raw lengths but not retained ones; slack covers grapheme adjustments plus the segment retained-range ambiguity width. */
function markerSplitPlausible(s: string, idx: number, len: number): boolean {
	const head = s.slice(0, idx);
	const tail = s.slice(idx + len);
	if (head.length === 0 || tail.length === 0) return true;
	const hR = segmentRetainedRange(head, false);
	const tR = segmentRetainedRange(tail, true);
	const h = hR.max;
	const t = tR.max;
	const tot = h + t;
	if (tot === 0) return true;
	const slack = Math.max(64, tot * 0.12) + (hR.max - hR.min) + (tR.max - tR.min);
	return Math.abs(h - tot * 0.6) <= slack && Math.abs(t - tot * 0.4) <= slack;
}
/** Genuine split among range-matching markers (F-2): closest to the exact 60/40 generation split in retained-copied coordinates. Callers combine it with a length-derived omission, never an in-text claim, so a forged marker tuned beside the genuine one cannot discard provenance or launder its own claim. */
function selectGenuineSplitMarker(s: string, matching: RegExpExecArray[]): RegExpExecArray {
	const dev = (m: RegExpExecArray): number => {
		const h = segmentCopiedRetained(s.slice(0, m.index), false);
		const t = segmentCopiedRetained(s.slice(m.index + m[0].length), true);
		const tot = h + t;
		return Math.abs(h - tot * 0.6) + Math.abs(t - tot * 0.4);
	};
	return matching.reduce((best, cand) => (dev(cand) < dev(best) ? cand : best), matching[0] as RegExpExecArray);
}
/** True omission of a marker our own headTail/emission/sanitize just inserted, verified against the original length: the claim must exactly satisfy omitted = originalLength - retainedCopied (balanceInfo accounting, synthetic PDIs/re-openers excluded), however the marker split or any forged content marker looks, or -1. */
function markedOmittedFor(s: string, originalLength: number): number {
	if (!Number.isSafeInteger(originalLength) || originalLength < 0) return -1;
	s = neutralizeMixedDelimiterMarkers(s);
	// F-1: uniqueness, as in genuineMarkedOmittedFor - first-match over attacker text launders a forged claim.
	const matching = [...s.matchAll(/\n… omitted (\d+) chars …\n/g)].filter((m) => markerSplitPlausible(s, m.index, m[0].length) && markedSplitRangeAccepts(s, originalLength, m.index, m[0].length, Number(m[1])));
	if (matching.length === 1) return Number((matching[0] as RegExpExecArray)[1]);
	if (matching.length > 1) {
		const sel = selectGenuineSplitMarker(s, matching);
		return markedSplitOmitted(s, originalLength, sel.index, sel[0].length);
	}
	return -1;
}
/** Trusted omitted for caller-generated marked text of known original length (F-1/F-5), derived only from provenance lengths with balanceInfo retained accounting: never trust any in-text marker claim, so a forged marker cannot move the prior. Falls back to originalLength - retainedCopied (synthetic parts and the marker itself excluded) when no claim matches. */
function genuineMarkedOmittedFor(s: string, originalLength: number): number {
	if (typeof s !== "string" || !Number.isSafeInteger(originalLength) || originalLength < 0) return -1;
	s = neutralizeMixedDelimiterMarkers(s);
	const markers = [...s.matchAll(/\n… omitted (\d+) chars …\n/g)];
	// F-1: a forged marker retained in the head can be tuned to match exact/range recomputation; first-match would launder it and suppress the genuine marker. Trust a claim only when exactly one marker in s matches (exact or range); ambiguity fails closed to -1.
	// Range (not exact) acceptance: genuine claims differ from any single exact recomputation when the tail cut lands inside an isolate or a segment ends with a real PDI (synthetic vs copied trailing/leading balance parts are indistinguishable in the segment alone); the range bounds both. A forged marker tuned to the old exact accounting is then never the sole match beside the genuine marker (non-unique fails closed below).
	const matching = markers.filter((m) => markerSplitPlausible(s, m.index, m[0].length) && markedSplitRangeAccepts(s, originalLength, m.index, m[0].length, Number(m[1])));
	if (matching.length === 1) return Number((matching[0] as RegExpExecArray)[1]);
	// F-2: a forged marker tuned into the range beside the genuine marker must not discard provenance (returning -1 here made callers compose the prior without the shrink/recut claim and finalize neutralize the genuine marker, understating omission by that increment). Fall back to the length-derived omission at the generated 60/40 split among range-matching markers, never to either in-text claim: the value comes from originalLength minus retained-copied at that split, so a forged claim moves it by at most a marker length, not by the recut increment.
	if (matching.length > 1) {
		const sel = selectGenuineSplitMarker(s, matching);
		return markedSplitOmitted(s, originalLength, sel.index, sel[0].length);
	}
	// F-3: no closest/last-marker fallback: an unverified marker in (possibly raw attacker) text is forged content, never trusted provenance.
	if (markers.length > 0) return -1;
	return Math.max(0, originalLength - segmentCopiedRetained(s, false));
}
/** Char index of the marker in `s` whose claim exactly satisfies the retained derivation against `originalLength`, or -1 (F-3/F-5). */
function genuineMarkerIndexFor(s: string, originalLength: number): number {
	if (!Number.isSafeInteger(originalLength) || originalLength < 0) return -1;
	s = neutralizeMixedDelimiterMarkers(s);
	const ms = [...s.matchAll(/\n… omitted (\d+) chars …\n/g)];
	// F-1: same uniqueness rule as genuineMarkedOmittedFor, so claim and index can never resolve to different markers.
	const matching = ms.filter((m) => markerSplitPlausible(s, m.index, m[0].length) && markedSplitRangeAccepts(s, originalLength, m.index, m[0].length, Number(m[1])));
	if (matching.length === 1) return (matching[0] as RegExpExecArray).index;
	// F-2: on a second range-matching (forged) marker, resolve to the generated 60/40 split (same selection genuineMarkedOmittedFor derives its length-based omission from, so claim and index can never resolve to different markers) instead of -1, which neutralized the genuine marker and understated omission. The forged claim itself is never trusted here.
	if (matching.length > 1) return selectGenuineSplitMarker(s, matching).index;
	return -1;
}
/** Neutralizes marker shapes delimited by any line-break cluster other than a single LF (F-6): normalize folds CR/CRLF/U+2028/U+2029/NEL/VT/FF clusters to LF, so a mixed-delimiter forge (LF/CR, LF/U+2028, LF followed by CR) would otherwise fold into a well-formed LF marker invisible to LF-only searches. The whole cluster on each side must be exactly one LF for a shape to survive. */
function neutralizeMixedDelimiterMarkers(s: string): string {
	// F-5: also break marker shapes split by a stray PDI (U+2069) or lone surrogate, which balanceInfo drops (compress.ts) and normalize strips as Cf, recombining them into a well-formed LF marker. The pattern allows those droppables between marker tokens; a match containing one is broken same-length (first droppable becomes "x", which neither balance nor normalize strips), while a contiguous genuine marker (no droppable) is untouched.
// F-4 (ReDoS): deterministic scan instead of a D*-between-every-literal mega-regex. The old DA lookahead-capture/backreference construction is not atomic in V8 (a quantified capture inside a lookahead can be shrunk on backtrack when the following literal fails), so a failing marker-like text could explore exponentially many droppable partitions across ~20 DA groups. Here each droppable run is consumed exactly once (greedy, per code unit / whole ESC sequence) and each marker token is then checked once: linear, no partition search. Delimiters may be any break cluster (CR/CRLF/U+2028/U+2029/NEL/VT/FF, which normalize folds to LF) AND marker tokens may be split by any droppable cluster (Cf/PDI/lone surrogate/break/TAB/ESC, which normalize/balance strip); a shape survives untouched only as the contiguous genuine form.
	const ESC = "(?:(?:\x1b\\[|\u009b)(?:[0-?]*[ -/]*[@-~]|[0-?]*[ -/]+[\x20-\x7e]*(?=$|[\x00-\x1f\x7f-\u009f\x1b]))|(?:\x1b[\\]PX^_]|\u009d|\u0090|\u0098|\u009e|\u009f)[^\x00-\x1f\x7f-\u009f\x1b]*(?:\x07|\u009c|(?=$|[\x00-\x1f\x7f-\u009f\x1b]))|\x1b[ -/]*[0-~])";
	const escRe = new RegExp(ESC, "y");
	const isBr = (ch: string): boolean => ch === "\r" || ch === "\n" || ch === "\u2028" || ch === "\u2029" || ch === "\u0085" || ch === "\x0b" || ch === "\x0c";
	const isDropAscii = (code: number): boolean => code <= 0x08 || code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
	const consumeDroppable = (pos: number, track?: { firstBr: number }): number => {
		while (pos < s.length) {
			const ch = s[pos] as string; const code = s.charCodeAt(pos);
			if (ch === "\x1b" || code === 0x9b || code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
				escRe.lastIndex = pos; const m = escRe.exec(s);
				if (m !== null && m.index === pos && m[0].length > 0) { pos += m[0].length; continue; }
			}
			const cp = s.codePointAt(pos) ?? code; const len = cp > 0xffff ? 2 : 1; const chFull = s.slice(pos, pos + len); // F-2: droppable is only what normalize actually drops/transforms (oracle per code point), never every code unit above 0x7f - genuine non-ASCII tail content (CJK, emoji) must stop the run instead of being swallowed into mid
			if (isDropAscii(code) || cp === 0x0085 || cp === 0x2028 || cp === 0x2029) { if (track !== undefined && track.firstBr < 0 && isBr(chFull)) track.firstBr = pos; pos += 1; continue; // F-5 (review): first break after the closing token is the delimiter; later breaks in the run are neighboring content, not part of mid }
			if (code > 0x7f && cp !== 0x2026 && normalizeCheckedOutput(chFull).text !== chFull) { pos += len; continue; }
			break;
		}
		return pos;
	};
	const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";
	const TOKENS: Array<string | null> = ["…", " ", "o", "m", "i", "t", "t", "e", "d", " ", null, " ", "c", "h", "a", "r", "s", " ", "…"];
	// Droppable detection uses normalizeCheckedOutput as the oracle instead of a hand-listed class, so any point normalize drops unconditionally (including astral points absent from CF) breaks a split marker. The delimiter is the break char adjacent to the marker text (last of `pre`, first of `post`): extra break chars beyond it are neighboring content, so a genuine LF marker there survives; a trailing CRLF at the edge is a CRLF delimiter and breaks.
	let out = ""; let lastCopy = 0; let i = 0;
	while (i < s.length) {
		if (!isBr(s[i] as string)) { i += 1; continue; }
		const preStart = i; let preEnd = i; while (preEnd < s.length && isBr(s[preEnd] as string)) preEnd += 1;
		let pos = preEnd; let firstRunEnd = -1; let ok = true; let failIdx = -1;
		for (let ti = 0; ti < TOKENS.length; ti += 1) {
			pos = consumeDroppable(pos);
			if (ti === 0) firstRunEnd = pos;
			const tok = TOKENS[ti] as string | null;
			if (tok === null) {
				if (pos >= s.length || !isDigit(s[pos] as string)) { ok = false; failIdx = ti; break; }
				pos += 1;
				for (;;) { const after = consumeDroppable(pos); if (after < s.length && isDigit(s[after] as string)) { pos = after + 1; continue; } break; }
			} else if (pos >= s.length || s[pos] !== tok) { ok = false; failIdx = ti; break; } else pos += 1;
		}
		if (!ok) { i = failIdx === 0 && firstRunEnd > preStart ? firstRunEnd : preStart + 1; continue; }
		const track = { firstBr: -1 };
		consumeDroppable(pos, track);
		if (track.firstBr < 0) { i = preStart + 1; continue; }
		const postStart = track.firstBr; let postEnd = postStart; while (postEnd < s.length && isBr(s[postEnd] as string)) postEnd += 1;
		const pre = s.slice(preStart, preEnd); const mid = s.slice(preEnd, postStart); const post = s.slice(postStart, postEnd);
		const preOk = pre.endsWith("\n") && !(pre.length > 1 && pre.charCodeAt(pre.length - 2) === 0x0d);
		const postOk = post.startsWith("\n");
		out += s.slice(lastCopy, preStart);
		if (preOk && postOk && /^… omitted \d+ chars …$/.test(mid)) out += s.slice(preStart, postEnd);
		else {
			// Break same-length at the first internal droppable (x is neither stripped by balance nor normalize, so the folded shape can never recombine); a pure delimiter forge (contiguous text) gets the trailing-x break instead.
			let breakAt = -1; let breakLen = 1; for (let ci = 0; ci < mid.length; ) { const cp = mid.codePointAt(ci) ?? 0; const len = cp > 0xffff ? 2 : 1; const ch = mid.slice(ci, ci + len); ci += len; if (ch === "…" || ch === " " || /[0-9a-z]/.test(ch)) continue; if (normalizeCheckedOutput(ch).text !== ch) { breakAt = ci - len; breakLen = len; break; } }
			out += breakAt >= 0 ? `${pre}${mid.slice(0, breakAt)}x${" ".repeat(Math.max(0, breakLen - 1))}${mid.slice(breakAt + breakLen)}${post}` : `${pre}${mid}x${post}`;
		}
		lastCopy = postEnd; i = postEnd;
	}
	return lastCopy === 0 && out === "" ? s : out + s.slice(lastCopy);
}
/** Re-locates a genuine marker in `after` (post-normalize) by its claim from `before`, nearest the pre-normalize index (F-2): CRLF folding, TAB expansion and Cf stripping shift indices by more than the index/index+1 tolerance, so reusing the stale index misses the genuine marker. */
function remapMarkerIndexAfterNormalize(before: string, after: string, genuineMarkerIndex: number): number {
	if (genuineMarkerIndex < 0) return -1;
	const msB = [...before.matchAll(/\n… omitted (\d+) chars …\n/g)];
	// Verified only: no nearest-to-stale-index fallback in `before` or `after` — TAB/CRLF shifts move the genuine marker deterministically, so a forged same-claim marker nearer the stale index must never win. Require the exact provenance hit in `before` and a sole claim-matching marker in `after`.
	const atB = msB.find((m) => m.index === genuineMarkerIndex || m.index + 1 === genuineMarkerIndex);
	if (!atB) return -1;
	const msA = [...after.matchAll(/\n… omitted (\d+) chars …\n/g)].filter((m) => m[1] === atB[1]);
	if (msA.length !== 1) return -1;
	return (msA[0] as RegExpExecArray).index;
}
/** Adds a known prior omission to the genuine marker in already-generated text (F-3): provenance index when threaded, else the closest-to-60/40 marker; appends a marker-only disclosure when none exists so a fits-cap return never drops the prior. The prior is trusted caller-supplied provenance, never read from the in-text claim. */
function bumpMarkerByPrior(s: string, prior: number, genuineMarkerIndex = -1): string {
	if (!Number.isSafeInteger(prior) || prior <= 0) return s;
	const ms = [...s.matchAll(/\n… omitted (\d+) chars …\n/g)];
	// F-2: normalize shifts (CRLF folding, TAB expansion, Cf stripping) move the genuine marker by more than index/index+1; on amiss fall back to the marker nearest the stale provenance index instead of neutralizing the genuine marker and appending a prior-only claim that understates omission when the genuine claim exceeds the prior.
	let gm =
		genuineMarkerIndex >= 0
			? ms.find((m) => m.index === genuineMarkerIndex || m.index + 1 === genuineMarkerIndex)
			: undefined;
	// No nearest-to-stale-index fallback on a provenance miss: fall through to neutralize-all + sole prior disclosure below, never edit an unverified marker that merely sits nearer the stale index than the genuine one.
	const editTo = (target: RegExpExecArray, total: number): string =>
		s.slice(0, target.index) + `\n… omitted ${total} chars …\n` + s.slice(target.index + target[0].length);
	// One consistent rule (F-2): edit only a provenance hit, or — when threaded provenance
	// is stale (index shifted by normalize) — the sole marker, which must be the genuine
	// one the caller generated. Never edit any marker without provenance (a sole forged
	// marker must not be legitimized), never pick among several by closeness, and never
	// drop the prior: every other case appends the known-prior disclosure unless that
	// exact disclosure is already present (pre-bump then finalize must not duplicate it).
	if (gm) {
		const delta = Math.max(0, prior - Number(gm[1]));
		return delta === 0 ? s : editTo(gm, Number(gm[1]) + delta);
	}
	// Provenance missed (stale index after normalize shifts): never append a second well-formed marker beside existing ones, and never edit an unverified sole marker. Neutralize every existing marker-shaped line, keep only an exact-prior disclosure if present, else append the known-prior disclosure as the sole marker.
	const neutralizeExcept = (keep: RegExpExecArray | null): string => {
		let out = "";
		let prev = 0;
		for (const m of ms) {
			out += s.slice(prev, m.index);
			out += keep !== null && m.index === keep.index ? m[0] : `\n… omitted ${m[1]} chars … \n`;
			prev = m.index + m[0].length;
		}
		return out + s.slice(prev);
	};
	// F-2: no exact-claim keep on a provenance miss — a forged marker carrying the prior value is neutralized like every other unverified marker, and the known-prior disclosure below is appended as the sole marker.
	return `${neutralizeExcept(null)}\n… omitted ${prior} chars …\n`;
}
/** Repairs grapheme-split boundaries (F-2): unsafe head/tail ends at the last omitted marker and at the text end, adjusting the omitted count by dropped chars. Returns `text` unchanged when no boundary is unsafe. `drops[i]` is the chars dropped adjacent to marker i, so callers can advance a known prior by exactly the genuine marker's drop. */
function repairGraphemeBoundaries(text: string, genuineMarkerIndex = -1): { text: string; drops: number[]; markerIndex: number } {
	// F-6: neutralize mixed-delimiter marker shapes first; the LF-only search below would miss a forge that a later normalize folds into a well-formed marker.
	text = neutralizeMixedDelimiterMarkers(text);
	// Only a single marker is trusted (F-2): multiple marker-like lines mean
	// attacker content forged one, so no boundary is repaired from any of them.
	// Only the cut-adjacent ends are unsafe (F-4): the head end and tail start at
	// the marker. The text start and tail end were never cut, so a leading mark
	// or a trailing lone RI/ZWJ there is complete legitimate content.
	const re = /\n… omitted (\d+) chars …\n/g;
	const markers = [...text.matchAll(re)];
	if (markers.length === 0) return { text, drops: [], markerIndex: -1 };
	// F-8: only a provenance-verified marker is a genuine cut boundary. Without one, neutralize every marker-shaped line instead of stripping/incrementing claims at a forged boundary; with one, repair boundaries at all markers but increment/keep only the trusted marker and neutralize the rest (unsafe boundaries at genuine cuts are still repaired in the multi-marker case).
	const trustedIdx = genuineMarkerIndex >= 0 ? markers.findIndex((m) => m.index === genuineMarkerIndex || m.index + 1 === genuineMarkerIndex) : -1;
	if (trustedIdx < 0) return { text: text.replace(/\n… omitted (\d+) chars …\n/g, "\n… omitted $1 chars … \n"), drops: markers.map(() => 0), markerIndex: -1 };
	// A second marker-like line in retained content must not disable repair of
	// the genuine marker-adjacent boundary (F-2): repair the cut-adjacent ends
	// at every marker, adjusting each marker's count by its adjacent drops.
	const segs: string[] = [];
	let prevEnd = 0;
	for (let i = 0; i < markers.length; i += 1) {
		const mk = markers[i] as RegExpExecArray;
		segs.push(text.slice(prevEnd, mk.index));
		prevEnd = mk.index + mk[0].length;
	}
	segs.push(text.slice(prevEnd));
	const headDropped = segs.map(() => 0);
	const tailDropped = segs.map(() => 0);
	// F-4: strip only the ends cut-adjacent to the provenance-trusted marker; ends at untrusted marker-shaped lines are content and must not be dropped (or charged) as if a genuine cut were there.
	const newSegs = segs.map((s, i) => {
		let out = s;
		if (i === trustedIdx + 1) {
			out = stripUnsafeHead(out);
			headDropped[i] = s.length - out.length;
		}
		if (i === trustedIdx) {
			const before = out;
			out = stripUnsafeTail(out);
			tailDropped[i] = (before.length - out.length) as number;
		}
		return out;
	});
	const droppedTotal =
		headDropped.reduce((a, b) => a + b, 0) + tailDropped.reduce((a, b) => a + b, 0);
	if (droppedTotal === 0 && markers.length === 1) return { text, drops: markers.map(() => 0), markerIndex: (markers[trustedIdx] as RegExpExecArray).index };
	let rebuilt = newSegs[0] as string;
	for (let i = 0; i < markers.length; i += 1) {
		const mk = markers[i] as RegExpExecArray;
		// Each marker is charged only its cut-adjacent drops (F-5): the tail drop of the
		// preceding segment plus the head drop of the following segment. An interior
		// segment's two drops belong to two different markers, never both to each.
		const dropped = (tailDropped[i] as number) + (headDropped[i + 1] as number);
		rebuilt += i === trustedIdx ? `\n… omitted ${Number(mk[1]) + dropped} chars …\n${newSegs[i + 1] as string}` : `\n… omitted ${mk[1]} chars … \n${newSegs[i + 1] as string}`;
	}
	// F-4: drops before the genuine marker shift its index in `rebuilt`; report the trusted marker's rebuilt index (the sole well-formed LF marker left) so callers never reuse the pre-repair index.
	const rebuiltMarker = /\n… omitted \d+ chars …\n/.exec(rebuilt);
	return {
		text: rebuilt,
		// Aligned to rebuilt markers (only the trusted one survives), so callers' closest-marker lookup reads the trusted drop.
		drops: [(tailDropped[trustedIdx] as number) + (headDropped[trustedIdx + 1] as number)],
		markerIndex: rebuiltMarker !== null ? rebuiltMarker.index : -1,
	};
}
/** Evict skim entries for every string value nested anywhere in a mutating tool's input (F-4: alternate/nested path fields), plus mentioned paths, plus targets named inside a script a bash command runs. Fails closed: a mention or unreadable script evicts by basename/content mention. */
const preRunScriptDigests = new Map<string, string>();
/** Host-shell HOME/PATH assignments from standalone/export assignments in earlier bash calls (F-3): the host shell may persist them while the plugin process env never sees them, so expansions naming them are dynamic/unresolved here. Null = assigned but not resolvable from plugin-visible env. */
const shellEnvOverrides = new Map<string, string | null>();
const LOADER_ENV_RE = /^(?:LD_\w*|DYLD_\w*|CDPATH|PROMPT_COMMAND|PROMPT|RPROMPT|PS[0124]|HOME|XDG_CONFIG_HOME|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PYTHONBREAKPOINT|NODE_PATH|NODE_OPTIONS|RUBYLIB|RUBYOPT|PERL5LIB|PERLLIB|PERL5OPT|LUA_PATH|LUA_CPATH|LUA_INIT(?:_5_[0-9]+)?|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|ZDOTDIR|PHPRC|PHP_INI_SCAN_DIR)$/; // F-1: dash/sh interactive shells execute $ENV at startup like bash $BASH_ENV, so ENV is a loader/startup name for hadShellShadow and the persisted-loader scan // F-3: LD_/DYLD_ alternatives are prefixes (LD_PRELOAD, DYLD_INSERT_LIBRARIES, …), not literal names, so they must not carry the end anchor // F-4/F-5: HOME (interactive shells source $HOME/.bashrc) and PS0/PS1/PS2 (prompt expansion runs command substitution) are startup/loader names like BASH_ENV/ENV/ZDOTDIR/PROMPT_COMMAND, and XDG_CONFIG_HOME likewise for fish
function isLoaderEnvName(nm: string): boolean { return LOADER_ENV_RE.test(nm); }
// F-2/F-3: host-profile LD_/DYLD_ loader env and PROMPT_COMMAND/PS0/PS1/PS2 prompt hooks were never assigned via a bash call, so they never enter shellEnvOverrides; treat non-empty values visible in the process env as persisted loader/prompt state so the persisted-loader scan and beginSession hadShellShadow see them like a recorded override.
function unrecordedHostLoaderEnv(): boolean { return Object.entries(process.env).some(([nm, v]) => v !== undefined && v.length > 0 && (/^(?:LD_|DYLD_)\w*$/.test(nm) || nm === "PROMPT_COMMAND" || ((nm === "PROMPT" || nm === "RPROMPT") && /(?:\$\(|`)/.test(v)) || nm === "CDPATH" || /^PS[0124]$/.test(nm) || /^(?:PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PYTHONBREAKPOINT|NODE_PATH|RUBYLIB|PERL5LIB|PERLLIB|LUA_PATH|LUA_CPATH|LUA_INIT(?:_5_[0-9]+)?|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|ZDOTDIR|PHPRC|PHP_INI_SCAN_DIR)$/.test(nm) || (nm === "NODE_OPTIONS" ? /--(?:import|require|loader|experimental-loader)/.test(v) : nm === "RUBYOPT" ? /(?:^|\s)-[A-Za-z0-9]*[erS]|--require/.test(v) : nm === "PERL5OPT" ? /(?:^|\s)-[A-Za-z0-9]*[MmIeES]/.test(v) : false))); } // F-2 (review): unrecorded host-profile PYTHONPATH(sitecustomize)/NODE_OPTIONS --import/RUBYOPT -r/PERL5OPT -M/LUA_INIT and the other loader/startup names execute before a nonexistent interpreter main, so they count as persisted loader state like LD_/DYLD_/PROMPT_COMMAND/PS/CDPATH (mirrors loaderEnvHit minus always-set HOME/XDG_CONFIG_HOME)
// F-2: latched when a loader name had to be evicted as a last resort, so later entries stay fail-closed instead of being blinded forever.
let shellEnvLoaderEvicted = false;
// F-1: any eviction of a recorded env name from the bounded override map loses host-shell knowledge irrecoverably (the name can no longer be distinguished from never-assigned, so expandShellPath would fall back to plugin env); latch fail-closed instead of only evicting at eviction time, unlike the loader-only latch above.
// F-2: persistent shell state installed via eval, a sourced file, or opaque writers (declare/indirect assignment, printf -v, read, for) that the plugin cannot fully record latches untracked state: later tokens fail closed instead of trusting a PATH resolution the host shell may shadow.
let shellEnvEvicted = false;
let shellStateUntracked = false;
// F-2: cross-call persistent-shell cwd, like shellEnvOverrides/shellFunctions: a plain `cd sub` in an earlier bash call leaves the host shell in sub/, so a later call's relative script tokens must canonicalize there, not at that call's event cwd. Null = no cd recorded (seed from event cwd); shellCwdUnknown = a recorded cd target could not be resolved, so later relative scripts fail closed.
let shellCwd: string | null = null;
let shellCwdUnknown = false;
let startupCwdInventoryKey: string | null = null; // F-45: snapshot key of the last clean startup-rc cwd inventory (recorded overrides win over plugin env), cleared at session start
let startupCwdProvenanceUnknown = false; // F-56: true iff shellCwdUnknown was latched solely by inventory's unproven-roots branch, so a later inventory with proven roots may clear it
function inventoryStartupCwd(force = false): void { // F-45: a cd/pushd/popd in the persistent shell's rc/profile ran before any bash call, so with no inventory shellCwd stays null/unknown=false, seededShellCwd is the session root, and spanShellCwdMismatch cannot fire — latch cwd-unknown when the startup files move cwd (or cannot be inventoried: no HOME, oversize/unresolvable sourced rc)
	if (shellCwdUnknown && !startupCwdProvenanceUnknown) return; // F-56: a provenance-only latch re-derives per recorded-roots snapshot like hostProfileFunctionShadow instead of bricking relative spans/scripts for the whole session; a definitive latch (rc cd, oversize/unresolvable source, mid-call cd) stays latched
	const ovR = (k: string): string | undefined => { const r = shellEnvOverrides.get(k); return typeof r === "string" && r.length > 0 ? r : undefined; };
	const home = shellEnvOverrides.has("HOME") ? ovR("HOME") : undefined; // F-49: only a HOME/ZDOTDIR/XDG_CONFIG_HOME recorded from a bash call proves the persistent host shell's rc tree; plugin process.env (and HOME-derived defaults for unrecorded ZDOTDIR/XDG_CONFIG_HOME) may name a different tree than a profile-set host shell, so unproven provenance fails closed like hostProfileFunctionShadow instead of scanning the clean plugin tree and leaving shellCwdUnknown=false
	const zd = ovR("ZDOTDIR"); const xdg = ovR("XDG_CONFIG_HOME"); // F-49: unrecorded/recorded-null ZDOTDIR/XDG_CONFIG_HOME is unproven host provenance like HOME — fail closed identically rather than defaulting to process.env/HOME-derived paths
	const xdgData = shellEnvOverrides.has("XDG_DATA_HOME") ? ovR("XDG_DATA_HOME") : undefined; // F-58/F-59: fish vendor_conf.d roots at $XDG_DATA_HOME, so unrecorded XDG_DATA_HOME is unproven provenance like the other roots
	if (home === undefined || zd === undefined || xdg === undefined || xdgData === undefined) { if (shellCwd === null) startupCwdProvenanceUnknown = true; return; } // F-73: unrecorded roots are unproven provenance (never scan a fallback tree and leave cwd-unknown false): latch the provenance-only flag so relative read_span fails closed while shellCwd is unproven (cleared by a proven clean scan below or a tracked cd); F-62: do not latch definitive shellCwdUnknown/shellStateUntracked here, so bash script seeding/trusted-bin handling is unchanged until provenance is proven
	const startupEnvVals = ["BASH_ENV", "ENV"].map((k) => shellEnvOverrides.has(k) ? (shellEnvOverrides.get(k) ?? " null") : (process.env[k] ?? "")); // F-90: $BASH_ENV (non-interactive bash) / $ENV (interactive sh) name startup files sourced before any script, so a recorded override (null = unresolvable) or the pre-session plugin env value must be inventoried like an rc file instead of only the fixed rc/profile list below
	const expandStartupEnv = (raw: string): string | null => { let s = raw.replace(/\\([\s\S])/g, "$1").replace(/['"]/g, ""); if (s === "/dev/null") return ""; if (/^~[A-Za-z0-9_-]/.test(s)) return null; s = s.replace(/^\$\{HOME\}|^\$HOME/, home).replace(/^\$\{ZDOTDIR\}|^\$ZDOTDIR/, zd).replace(/^\$\{XDG_CONFIG_HOME\}|^\$XDG_CONFIG_HOME/, xdg).replace(/^\$\{XDG_DATA_HOME\}|^\$XDG_DATA_HOME/, xdgData).replace(/^~/, home); return /[$`*?[\]()]/ .test(s) ? null : s; };
	let startupEnvUnresolvable = false; const startupEnvFiles: string[] = []; for (const raw0 of startupEnvVals) { if (raw0 === "") continue; if (raw0 === " null") { startupEnvUnresolvable = true; continue; } const ex = expandStartupEnv(raw0); if (ex === null) { startupEnvUnresolvable = true; continue; } if (ex === "") continue; if (isAbsolute(ex)) startupEnvFiles.push(ex); else { const hit = [join(home, ex), ex].find((c) => { try { return statSync(c).isFile(); } catch { return false; } }); if (hit === undefined) startupEnvUnresolvable = true; else startupEnvFiles.push(hit); } } // F-90: absolute $BASH_ENV/$ENV values queue as-is (missing sources nothing), relative values queue only on an existing home/cwd hit and otherwise fail closed below, since the host startup cwd cannot prove a different resolution
	const key = JSON.stringify([home, zd, xdg, xdgData, startupEnvVals]); if (!startupCwdProvenanceUnknown && !force && startupCwdInventoryKey === key) return; // F-90: the $BASH_ENV/$ENV snapshot is part of the inventory key, so recording one after a clean scan re-derives instead of serving the cached fixed-list verdict
	const latch = (): void => { shellCwdUnknown = true; shellStateUntracked = true; startupCwdProvenanceUnknown = false; }; if (startupEnvUnresolvable) { latch(); return; } // F-90: an unresolvable $BASH_ENV/$ENV value (recorded-null or $-built) names a startup file that cannot be inventoried, so latch cwd-unknown definitively like an unresolvable source instead of clearing the provenance latch on a clean fixed-list scan // F-56: a proven-snapshot rc cd/oversize/unresolvable-source latch is definitive, not provenance-reversible
	const cdRe = /(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:(?:builtin|command)(?:\s+-[A-Za-z]+)*\s+)?(?:cd|pushd|popd)(?=\s|$)/;
	const aliasCdRe = /\balias\s+(?:-[A-Za-z]+\s+)*[A-Za-z_][A-Za-z0-9_-]*=\s*['"][^'"\n]*\b(?:cd|pushd|popd)(?=\s|$)/;
	const evalCdRe = /\beval\b[^\n]*\b(?:cd|pushd|popd)(?=\s|$)/;
	const queue = [join(home, ".bashrc"), join(home, ".bash_profile"), join(home, ".bash_login"), join(home, ".profile"), join(zd, ".zshrc"), join(zd, ".zshenv"), join(zd, ".zprofile"), join(zd, ".zlogin"), join(xdg, "fish", "config.fish"), "/etc/bash.bashrc", "/etc/profile", join(xdg, "fish", "functions", "fish_prompt.fish"), join(xdg, "fish", "functions", "fish_preexec.fish"), join(xdg, "fish", "functions", "fish_right_prompt.fish"), ...startupEnvFiles]; // F-90: the $BASH_ENV/$ENV-named startup file(s) (recorded or pre-session env) run before any script like the rc files above, so a cd there latches cwd-unknown instead of leaving shellCwd null/clean // F-59: system rc files and fish prompt autoloads run at startup like the user rc files, so a cd there must latch too; F-57: prompt functions are content-scanned here as in hostProfileFunctionShadow; F-70: zsh .zlogin runs for login shells at startup cwd and fish_right_prompt is autoloaded at prompt, so a cd there likewise ran before any bash call
	for (const confD of [join(xdg, "fish", "conf.d"), "/etc/fish/conf.d", join(xdgData, "fish", "vendor_conf.d"), join(home, ".local", "share", "fish", "vendor_conf.d"), "/usr/local/share/fish/vendor_conf.d", "/usr/share/fish/vendor_conf.d", "/etc/fish/vendor_conf.d"]) { try { for (const ef of readdirSync(confD).filter((ef) => ef.endsWith(".fish")).sort()) queue.push(join(confD, ef)); } catch { /* absent conf.d/vendor_conf.d is clean */ } } queue.push("/etc/fish/config.fish", "/usr/local/etc/fish/config.fish", "/usr/etc/fish/config.fish", "/etc/zshrc", "/etc/zprofile", "/etc/zlogin", "/etc/zshenv", "/etc/zsh/zshrc", "/etc/zsh/zprofile", "/etc/zsh/zlogin", "/etc/zsh/zshenv"); for (const vd of [join(xdgData, "fish", "vendor_functions"), join(xdg, "fish", "vendor_functions"), join(home, ".local", "share", "fish", "vendor_functions"), "/usr/share/fish/vendor_functions", "/usr/local/share/fish/vendor_functions", "/etc/fish/vendor_functions"]) for (const vf of ["fish_prompt.fish", "fish_preexec.fish", "fish_right_prompt.fish"]) queue.push(join(vd, vf)); // F-80/F-81: autoloaded vendor_functions prompt hooks and system fish/zsh startup files run at startup like user rc files, so a cd there must latch too // F-59: fish auto-sources conf.d and vendor_conf.d at startup (user, $XDG_DATA_HOME, and system), so a cd there ran before any bash call and must latch like an rc cd
	const expandTok = (t: string): string | null => { let s = t.replace(/^['"]|['"]$/g, ""); if (s === "/dev/null") return ""; s = s.replace(/^\$\{HOME\}|^\$HOME/, home).replace(/^\$\{ZDOTDIR\}|^\$ZDOTDIR/, zd).replace(/^\$\{XDG_CONFIG_HOME\}|^\$XDG_CONFIG_HOME/, xdg).replace(/^~/, home); return /[$`*?[\]()]/ .test(s) ? null : s; };
	const seen = new Set<string>();
	let scannedCwd = 0; for (let qi = 0; qi < queue.length; qi += 1) { const f = queue[qi] as string; if (seen.has(f)) continue; seen.add(f); let content: string; try { const st = statSync(f); if (st.size > 262144) { latch(); return; } if (!st.isFile()) continue; if (scannedCwd >= 16) { latch(); return; } scannedCwd += 1; content = readFileSync(f, "utf8"); } catch { continue; } // F-65: cap counts scanned (existing) files, not queue attempts — missing default rc/system files must not consume the allowance
		if (cdRe.test(content) || aliasCdRe.test(content) || evalCdRe.test(content)) { latch(); return; }
		const queueStartupEnvTok = (rawTok0: string): boolean => { const rawTok = rawTok0.replace(/\\([\s\S])/g, "$1").replace(/['"]/g, ""); if (/^~[A-Za-z0-9_-]/.test(rawTok)) return false; const ex = expandTok(rawTok); if (ex === null) return false; if (ex === "") return true; if (isAbsolute(ex)) { if (!seen.has(ex)) queue.push(ex); return true; } const hit = [join(dirname(f), ex), join(home, ex)].find((t) => { try { return statSync(t).isFile(); } catch { return false; } }); if (hit === undefined) return false; if (!seen.has(hit)) queue.push(hit); return true; }; // F-90: an rc-assigned $BASH_ENV/$ENV value queues its startup file for this same cd inventory (absolute as-is; relative only on an existing beside-rc/HOME hit, else unresolvable like a missing source above)
		for (const bm of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:export\s+|declare\s+(?:-[A-Za-z]+\s+)*|typeset\s+(?:-[A-Za-z]+\s+)*|local\s+|readonly\s+)?(BASH_ENV|ENV)\s*\+?=\s*("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g)) if (!queueStartupEnvTok(bm[2] as string)) { latch(); return; } // F-90: `export BASH_ENV=<file>` (or a bare assignment) in an otherwise clean scanned rc names a startup file sourced before any script, so its cd must latch instead of leaving shellCwdUnknown false
		for (const bm of content.matchAll(/\bset\s+(?:-[A-Za-z]+\s+)*(?:--export\s+)?(BASH_ENV|ENV)\b\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g)) if (!queueStartupEnvTok(bm[2] as string)) { latch(); return; } // F-90: fish `set -x BASH_ENV <file>` likewise names the startup file
		for (const m of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:(?:builtin|command)\s+)?(?:source|\.)\s+("[^"\n]+"|'[^'\n]+'|[^\s;"'\\]+)/g)) { const ex = expandTok(m[1] as string); if (ex === null) { latch(); return; } if (ex === "") continue; const targets = isAbsolute(ex) ? [ex] : [join(dirname(f), ex), join(home, ex)]; const hit = targets.find((t) => { try { return statSync(t).isFile(); } catch { return false; } }); if (hit === undefined) { latch(); return; } if (!seen.has(hit)) queue.push(hit); }
	}
	// F-65: no queue-length latch — only an existing file past the 16-scanned cap above latches; queued-but-missing files are clean skips
	if (startupCwdProvenanceUnknown) { shellCwdUnknown = false; startupCwdProvenanceUnknown = false; } // F-56: proven roots plus a clean startup-rc/vendor/system scan clears the provenance-only latch
	startupCwdInventoryKey = key;
}
// F-4: shell function definitions from earlier bash calls persist in the host shell and shadow PATH binaries; record affected names (bounded, overflow latches fail-closed).
const shellFunctions = new Set<string>();
let shellFunctionsOverflow = false;
/** F-7: HOME proven at session start from the plugin process env (same process/host env at session open); unrecorded HOME falls back only to this snapshot, never to a later env mutation. Null = unproven, fail closed. */
/* F-13: plugin-process HOME is not host provenance; no session-start fallback. */
function recordShellFunction(nm: string): void { if (!shellFunctions.has(nm) && shellFunctions.size >= 32) { shellFunctionsOverflow = true; forgetStatLessSkim(); return; } shellFunctions.add(nm); }
/** F-5 (review): a function/alias defined by the host shell's startup files (never by a bash call, so never in shellFunctions) shadows the PATH binary host-side; scan the bounded known rc files for a definition of this name (recorded HOME/ZDOTDIR/XDG_CONFIG_HOME overrides win over plugin env). */
const hostProfileScanCache = new Map<string, { names: Set<string>; hijack: boolean; failClosed: boolean; fish: Map<string, boolean>; customDirs: string[]; autoloadNames: Set<string> }>(); // F-86: custom fish_function_path/zsh fpath dirs and zsh autoload names from the scanned rc tree, statted for a bare-name shadow like the default autoload dirs // F-30: one whole-rc-tree scan per recorded HOME/ZDOTDIR/XDG_CONFIG_HOME snapshot (bounded, oldest evicted), reused by every later bare token instead of re-reading up to 16 rc files per token/name on cache miss or key change
let hostProfileFailClosedKey: string | null = null; // F-40: memoized fail-closed verdict for an exact HOME/ZDOTDIR/XDG snapshot (unrecorded/incomplete provenance or a failed scan), cleared at session start: repeated/toggled bare tokens on the hot path return true from memory instead of re-deriving (and, for failed scans, re-paying) the verdict per token; a different snapshot key re-derives once and re-latches
function hostProfileFunctionShadow(nm: string): boolean {
	const ov = (k: string): string | undefined => { const r = shellEnvOverrides.get(k); return typeof r === "string" && r.length > 0 ? r : undefined; }; // F-3 (review): only a HOME/ZDOTDIR/XDG_CONFIG_HOME recorded from a bash call is proven host-shell provenance; the plugin process env may name a different rc tree than the persistent host shell (set by its profile, never assigned via a bash call), so falling back to process.env scanned the wrong files and missed a host-rc shadow. Recorded-null/empty and simply-unrecorded names alike fail closed below, mirroring expandShellPath's $HOME/~ treatment.
	const home = shellEnvOverrides.has("HOME") ? ov("HOME") : undefined; // F-13: only a HOME recorded from a bash call proves the persistent host shell's HOME; plugin-process/session-start HOME need not equal a host HOME set by its profile/rc, so scanning it could miss an rc shadow — unrecorded HOME fails closed like recorded-null // F-7: unrecorded HOME uses only the session-start-proven HOME (recorded-null still fails closed via ov undefined), so a clean trusted-PATH command is not unconditionally shadowed // F-3: unproven HOME provenance is treated as a shadow (fnShadowed) so the trusted-system-bin skip cannot continue uninspected
	const zd = ov("ZDOTDIR"); const xdg = ov("XDG_CONFIG_HOME"); // F-21: unrecorded (or recorded-null/empty) ZDOTDIR/XDG_CONFIG_HOME is unproven host provenance like HOME — the host profile may have set them to an attacker directory before the session with no bash call recording them, so defaulting to HOME-derived rc paths would scan the clean tree and miss the shadow; fail closed identically
	const xdgData = ov("XDG_DATA_HOME"); // F-58: unrecorded/recorded-null XDG_DATA_HOME is unproven provenance like the other roots — fish auto-sources $XDG_DATA_HOME/fish/vendor_conf.d at startup, so falling back to the clean HOME vendor dir would miss a shadow in a profile-set attacker XDG_DATA_HOME; fail closed identically
	const startupEnvVals = ["BASH_ENV", "ENV"].map((k) => shellEnvOverrides.has(k) ? (shellEnvOverrides.get(k) ?? " null") : (process.env[k] ?? "")); // F-90: $BASH_ENV/$ENV name startup files sourced before any script (recorded override wins over pre-session plugin env; recorded-null = unresolvable), so their snapshot belongs in the scan key and their files in the queue below instead of only the fixed rc list
	const cacheKey = JSON.stringify([home ?? null, zd ?? null, xdg ?? null, xdgData ?? null, startupEnvVals]); // F-58: the XDG_DATA_HOME root is part of the snapshot key, so recording/changing it re-derives the verdict // F-90: $BASH_ENV/$ENV likewise, so recording one after a clean scan re-derives instead of serving the cached fixed-list verdict if (hostProfileFailClosedKey === cacheKey) return true; // F-40: memoize the fail-closed verdict per exact snapshot (and per session, cleared in beginSession) instead of only caching completed scans, so toggling any of HOME/ZDOTDIR/XDG_CONFIG_HOME among unproven/failed snapshots does not re-derive — let alone re-scan — on/for every bare token; only a changed snapshot key re-derives once below
	if (home === undefined || zd === undefined || xdg === undefined || xdgData === undefined) { hostProfileFailClosedKey = cacheKey; return true; } // F-40: latch the unproven-provenance verdict for this snapshot; F-58: XDG_DATA_HOME included
	const expandStartupEnv = (raw: string): string | null => { let s = raw.replace(/\\([\s\S])/g, "$1").replace(/['"]/g, ""); if (s === "/dev/null") return ""; if (/^~[A-Za-z0-9_-]/.test(s)) return null; s = s.replace(/^\$\{HOME\}|^\$HOME/, home).replace(/^\$\{ZDOTDIR\}|^\$ZDOTDIR/, zd).replace(/^\$\{XDG_CONFIG_HOME\}|^\$XDG_CONFIG_HOME/, xdg).replace(/^\$\{XDG_DATA_HOME\}|^\$XDG_DATA_HOME/, xdgData).replace(/^~/, home); return /[$`*?[\]()]/ .test(s) ? null : s; };
	let startupEnvUnresolvable = false; const startupEnvFiles: string[] = []; for (const raw0 of startupEnvVals) { if (raw0 === "") continue; if (raw0 === " null") { startupEnvUnresolvable = true; continue; } const ex = expandStartupEnv(raw0); if (ex === null) { startupEnvUnresolvable = true; continue; } if (ex === "") continue; if (isAbsolute(ex)) startupEnvFiles.push(ex); else { const hit = [join(home, ex), ex].find((c) => { try { return statSync(c).isFile(); } catch { return false; } }); if (hit === undefined) startupEnvUnresolvable = true; else startupEnvFiles.push(hit); } } // F-90: absolute $BASH_ENV/$ENV values queue as-is (missing sources nothing), relative values queue only on an existing home/cwd hit and otherwise fail closed, since the host startup cwd cannot prove a different resolution
	if (startupEnvUnresolvable) { hostProfileFailClosedKey = cacheKey; return true; } // F-90: an unresolvable $BASH_ENV/$ENV value names a startup file that cannot be scanned, so shadow fail-closed (memoized per snapshot) instead of returning false on a clean fixed-list scan
	const autoloadHit = (dirs: string[]): boolean => dirs.some((d) => [`${nm}.fish`, nm, `_${nm}`].some((f) => { try { return statSync(join(d, f)).isFile(); } catch { return false; } })); // F-86: a bare name autoloads from <nm>.fish (fish), <nm> or _<nm> (zsh fpath) in any fish_function_path/fpath dir
	const scan = hostProfileScanCache.get(cacheKey); if (scan !== undefined && (scan.failClosed || scan.hijack || scan.names.has(nm) || scan.autoloadNames.has(nm))) return true; // F-86: a zsh `autoload <nm>` in the scanned rc tree shadows the bare name though no file was statted for it // F-30: a completed scan for this snapshot answers later tokens from memory, no filesystem reads on the hot path
	const shadowNames = new Set<string>(); let scanHijack = false; let scanFailClosed = false; const customDirs: string[] = []; const autoloadNames = new Set<string>(); // F-86: custom autoload dirs/names collected from scanned rc lines below // F-30: collect every defined name in the one scan (below) instead of testing one name per filesystem rescan
	const collectShadowNames = (t: string): void => { for (const m of t.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)|(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)function\s+([A-Za-z_][A-Za-z0-9_-]*)(?![A-Za-z0-9_-])|(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)alias\s+(?:-[A-Za-z]+\s+)*([A-Za-z_][A-Za-z0-9_-]*)=/g)) { const dn = m[1] ?? m[2] ?? m[3]; if (dn !== undefined) shadowNames.add(dn); } for (const hm of t.matchAll(/(?:^|[;&|\n{}(]\s*|\b(?:then|do|else|!)\s+)(?:(?:builtin|command)(?:\s+-[A-Za-z]+)*\s+)?hash\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*p[A-Za-z]*(?![A-Za-z])\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g)) { const hn = (hm[2] as string).replace(/\\([\s\S])/g, "$1").replace(/['"]/g, "").replace(/[)\]}]+$/, ""); if (hm[0].includes("$") || hm[0].includes("`") || hn.length === 0) scanHijack = true; else shadowNames.add(hn); } }; // F-89: an rc `hash -p <path> <name>` persistently redirects name resolution host-side like a function definition (mirroring recordPersistentShellEnv's bash-call recording), so collect the redirected name (a dynamic $/` spelling hijacks fail-closed) instead of letting a bare <name> under a trusted PATH take the trustedSystemBin skip uninspected // F-44: then/do/else-wrapped definitions (`if true; then cat() { ...; }; fi`) anchor like bare ones, as recordPersistentShellEnv already handles for bash-call definitions
	if (scan !== undefined) { const fh = scan.fish.get(nm); if (fh !== undefined) return fh; const fv = autoloadHit([join(xdg, "fish", "functions"), join(xdg, "fish", "vendor_functions"), join(xdgData, "fish", "vendor_functions"), join(home, ".local", "share", "fish", "vendor_functions"), "/usr/share/fish/vendor_functions", "/usr/local/share/fish/vendor_functions", "/etc/fish/vendor_functions", ...(scan.customDirs ?? [])]); /* F-70: fish autoloads functions/<nm>.fish and vendor_functions/<nm>.fish alike, so a bare-name shadow in either must fail closed; F-86: custom fish_function_path dirs from the scan join the default dirs */ if (scan.fish.size >= 32) scan.fish.clear(); scan.fish.set(nm, fv); return fv; } // F-30: cached-scan tokens pay at most one memoized fish-functions stat, never an rc-tree rescan
	// F-4: follow source/. and eval indirections (bounded BFS); dynamic/unresolvable targets fail closed as shadows.
	const hijackRe = /(?:\b(?:LD_|DYLD_)[A-Za-z0-9_]*\s*\+?=|\bPROMPT_COMMAND\s*\+?=|\b(?:PS[0124]|PROMPT|RPROMPT)\s*\+?=[^\n]*(?:\$\(|`|\$\{|\$\[)|\bset\s+(?:-[A-Za-z]+\s+)*(?:LD_[A-Za-z0-9_]*|DYLD_[A-Za-z0-9_]*|PROMPT_COMMAND)\b\s+\S|\bset\s+(?:-[A-Za-z]+\s+)*--export\s+(?:LD_[A-Za-z0-9_]*|DYLD_[A-Za-z0-9_]*|PROMPT_COMMAND)\b|(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:builtin\s+|command\s+)?trap\b(?!\s+(?:-[A-Za-z]+\s+)*(?:-p|-l)\b)(?!\s+(?:''|"")(?:\s|$))[^\n]*\S)|\bfunction\s+(?:precmd|preexec|fish_prompt|fish_preexec|fish_right_prompt)\b|\bsetopt\s+(?:-[A-Za-z]+\s+)*prompt_?subst\b|\bTRAP[A-Z]+\s*\(|\bfunction\s+TRAP[A-Z]+\b|\b(?:precmd|preexec)\s*\(\s*\)|\b(?:precmd|preexec)_functions\s*\+?=|\badd-zsh-hook\s+(?:-[A-Za-z]+\s+)*["']?(?:precmd|preexec)\b/; // F-52: zsh preexec hooks (preexec() {...}, function preexec, preexec_functions=..., add-zsh-hook preexec) run around every bare command in the interactive host zsh like precmd, so they hijack instead of taking the trusted-system-binary skip; previously only the name 'preexec' was collected, which is never the bare command tested // F-37: a zsh precmd hook (or fish_prompt/fish_preexec) runs around every bare command host-side though it defines no shadow of that name, so it hijacks like the LD_/trap forms instead of taking the trusted-bin skip // F-22: fish exports without '=' (set -x LD_PRELOAD ./payload.so), so the fish set form must match the hijack regex like the '=' assignments // F-14: an rc-installed LD_/DYLD_ loader export, PROMPT_COMMAND hook, or DEBUG/EXIT trap hijacks every later bare command though it defines no function/alias of that name, so it shadows like a definition instead of taking the trusted-bin skip
	const expandTok = (t: string): string | null => { let s = t.replace(/^['"]|['"]$/g, ""); if (s === "/dev/null") return ""; s = s.replace(/^\$\{HOME\}|^\$HOME/, home).replace(/^\$\{ZDOTDIR\}|^\$ZDOTDIR/, zd).replace(/^\$\{XDG_CONFIG_HOME\}|^\$XDG_CONFIG_HOME/, xdg).replace(/^~/, home); return /[$`*?[\]()]/.test(s) ? null : s; };
	const seen = new Set<string>(); const queue = [join(home, ".bashrc"), join(home, ".bash_profile"), join(home, ".bash_login"), join(home, ".profile"), join(zd, ".zshrc"), join(zd, ".zshenv"), join(zd, ".zprofile"), join(zd, ".zlogin"), join(xdg, "fish", "config.fish"), "/etc/bash.bashrc", "/etc/profile", join(xdg, "fish", "functions", "fish_prompt.fish"), join(xdg, "fish", "functions", "fish_preexec.fish"), join(xdg, "fish", "functions", "fish_right_prompt.fish"), ...startupEnvFiles]; // F-90: the $BASH_ENV/$ENV-named startup file(s) (recorded or pre-session env) are content-scanned like rc files, so a cat()/hash -p there shadows instead of returning false // F-57: fish autoloads fish_prompt/fish_preexec from functions/ when drawing the prompt/running commands, so those prompt files must be queued/content-scanned like rc files (hijackRe flags their definitions) instead of only statting functions/<bare-command>.fish; F-70: zsh .zlogin and fish_right_prompt likewise run host-side around bare commands
	for (const confD of [join(xdg, "fish", "conf.d"), "/etc/fish/conf.d", join(xdgData, "fish", "vendor_conf.d") // F-58: proven recorded XDG_DATA_HOME (unrecorded fails closed above), never a HOME-derived fallback that could miss the true vendor root, join(home, ".local", "share", "fish", "vendor_conf.d"), "/usr/local/share/fish/vendor_conf.d", "/usr/share/fish/vendor_conf.d", "/etc/fish/vendor_conf.d"]) { try { for (const ef of readdirSync(confD).filter((ef) => ef.endsWith(".fish")).sort()) queue.push(join(confD, ef)); } catch { if (existsSync(confD)) scanFailClosed = true; } } queue.push("/etc/fish/config.fish", "/usr/local/etc/fish/config.fish", "/usr/etc/fish/config.fish", "/etc/zshrc", "/etc/zprofile", "/etc/zlogin", "/etc/zshenv", "/etc/zsh/zshrc", "/etc/zsh/zprofile", "/etc/zsh/zlogin", "/etc/zsh/zshenv"); for (const vd of [join(xdgData, "fish", "vendor_functions"), join(xdg, "fish", "vendor_functions"), join(home, ".local", "share", "fish", "vendor_functions"), "/usr/share/fish/vendor_functions", "/usr/local/share/fish/vendor_functions", "/etc/fish/vendor_functions"]) for (const vf of ["fish_prompt.fish", "fish_preexec.fish", "fish_right_prompt.fish"]) queue.push(join(vd, vf)); // F-80/F-81: autoloaded vendor_functions prompt hooks and system fish/zsh startup files shadow/hijack like user rc files, so content-scan them too // F-38: fish auto-sources conf.d/*.fish at startup (user and system), so a cat() there shadows /usr/bin/cat though config.fish and functions/<name>.fish are clean; enqueue them into the same bounded scan (past the 16-file cap the unscanned remainder fails closed below), and an existing-but-unreadable conf.d fails closed instead of being missed // F-50: fish also auto-sources vendor_conf.d/*.fish at startup ($XDG_DATA_HOME/fish/vendor_conf.d, default $HOME/.local/share/fish/vendor_conf.d, plus system vendor dirs), so a cat() there likewise shadows though conf.d/config.fish/functions are clean; enqueue those into the same bounded scan (unreadable existing dir fails closed)
	const required = new Set<string>(); // F-2: files an rc actually sources must be readable/scanned, else fail closed as a shadow instead of returning false
	let qi = 0; let scanned = 0; outer: for (; qi < queue.length; qi += 1) // F-65: cap counts scanned (existing) files, not queue attempts — missing default rc/system files must not consume the 16-file allowance { const f = queue[qi] as string; if (seen.has(f)) continue; seen.add(f); let content: string; try { const st = statSync(f); if (st.size > 262144) { scanFailClosed = true; break outer; } // F-20: an oversize default rc file is unscanned whatever follows its padding (cat() definition, loader, trap), so fail closed like a required sourced file instead of continuing past it // F-29: recorded in the cached scan so every later token for this snapshot also fails closed
		if (!st.isFile()) { if (required.has(f)) { scanFailClosed = true; break outer; } continue; } if (scanned >= 16) { scanFailClosed = true; break outer; } scanned += 1; content = readFileSync(f, "utf8"); } catch { if (required.has(f)) { scanFailClosed = true; break outer; } continue; }
		collectShadowNames(content); { const addDir = (raw: string): void => { const t0 = raw.trim().replace(/^['"]|['"]$/g, "").replace(/[),]+$/, ""); if (!t0 || t0 === "$fish_function_path" || t0 === "${fish_function_path}" || /^\$\{?fpath\}?$/i.test(t0) || /^\$\{?FPATH\}?$/i.test(t0)) return; for (const part of t0.split(":")) { if (!part) continue; const ex = expandTok(part.replace(/^\$\{XDG_DATA_HOME\}|^\$XDG_DATA_HOME/, xdgData)); if (ex === null) { scanHijack = true; return; } if (ex === "") continue; if (isAbsolute(ex)) customDirs.push(ex); else customDirs.push(join(dirname(f), ex), join(home, ex)); } }; for (const m of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else)\s+)set\s+(?:-[A-Za-z]+\s+)*fish_function_path(?:\[[^\]]*\])?\s+([^\n;]+)/g)) for (const tok of (m[1] as string).split(/\s+/)) addDir(tok); for (const m of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else)\s+)(?:typeset\s+(?:-[A-Za-z]+\s+)*|declare\s+(?:-[A-Za-z]+\s+)*)?fpath\s*(?:\+=|=)\s*(\([^\n)]*\)|[^\s;\n]+)/g)) { const v = (m[1] as string).replace(/^\(|\)$/g, ""); for (const tok of v.split(/\s+/)) addDir(tok); } for (const m of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else)\s+)(?:builtin\s+)?autoload\s+([^\n;]+)/g)) for (const tok of (m[1] as string).split(/\s+/)) { const t = tok.replace(/^['"]|['"]$/g, ""); if (t && !t.startsWith("-") && !t.startsWith("+")) autoloadNames.add(t); } } // F-86: fish_function_path/fpath assignments in scanned rc add custom autoload dirs (unresolvable dir hijacks fail-closed; self-referential $fpath/$fish_function_path tokens are the already-statted defaults), and zsh `autoload <nm>` names shadow directly
		if (hijackRe.test(content)) { scanHijack = true; break outer; }
		const envAssignRe = /(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:export\s+|declare\s+(?:-[A-Za-z]+\s+)*|typeset\s+(?:-[A-Za-z]+\s+)*|local\s+|readonly\s+)?(BASH_ENV|ENV)\s*\+?=\s*("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g; const envFishRe = /\bset\s+(?:-[A-Za-z]+\s+)*(?:--export\s+)?(BASH_ENV|ENV)\b\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g; const queueEnvTok = (rawTok0: string): boolean => { const rawTok = rawTok0.replace(/\\([\s\S])/g, "$1").replace(/['"]/g, ""); if (/^~[A-Za-z0-9_-]/.test(rawTok)) return false; const ex = expandTok(rawTok); if (ex === null) return false; if (ex === "") return true; if (isAbsolute(ex)) { if (!seen.has(ex)) { queue.push(ex); try { if (statSync(ex).isFile()) required.add(ex); } catch { /* missing absolute $BASH_ENV/$ENV file sources nothing host-side */ } } return true; } const hit = [join(dirname(f), ex), join(home, ex)].find((t) => { try { return statSync(t).isFile(); } catch { return false; } }); if (hit === undefined) return false; required.add(hit); if (!seen.has(hit)) queue.push(hit); return true; }; // F-90: an rc-assigned $BASH_ENV/$ENV value queues its startup file for this same shadow scan (existing file required like a sourced file; unresolvable/relative-missing fails closed)
		for (const bm of content.matchAll(envAssignRe)) if (!queueEnvTok(bm[2] as string)) { scanFailClosed = true; break outer; } // F-90: `export BASH_ENV=<file>` in an otherwise clean scanned rc names a startup file sourced before any script, so a cat()/hash -p there must shadow a trusted-PATH bare name instead of returning false
		for (const bm of content.matchAll(envFishRe)) if (!queueEnvTok(bm[2] as string)) { scanFailClosed = true; break outer; } // F-90: fish `set -x BASH_ENV <file>` likewise // F-14: rc loader/trap hijack (no bare-name definition) likewise shadows // F-28: hijackRe now also covers PS0/PS1/PS2 assignments containing command substitution, whose payload runs at prompt expansion like PROMPT_COMMAND
		// F-2: follow eval payloads in every spelling (quoted, bare, $/`/substitution-built); an unresolvable payload fails closed, a literal payload's own sources are queued.
		for (const m of content.matchAll(/\beval\b[^\n]*?(?:\s+("[^"\n]*"|'[^'\n]*'|[^\s;&|]+))/g)) { const a = m[1] as string; if (/[$`]/.test(a) || a.includes("(")) { scanFailClosed = true; break outer; } const payload = a.replace(/^["']|["']$/g, ""); collectShadowNames(payload); if (hijackRe.test(payload)) { scanHijack = true; break outer; } for (const bm of payload.matchAll(envAssignRe)) if (!queueEnvTok(bm[2] as string)) { scanFailClosed = true; break outer; } for (const bm of payload.matchAll(envFishRe)) if (!queueEnvTok(bm[2] as string)) { scanFailClosed = true; break outer; } // F-90: an eval-payload $BASH_ENV/$ENV assignment queues its startup file like a bare rc assignment // F-14: eval-payload loader/trap hijack likewise shadows for (const sm of payload.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:(?:builtin|command)\s+)?(?:source|\.)\s+("[^"\n]+"|'[^'\n]+'|[^\s;"'\\]+)/g)) // F-51: then/do/else/!-wrapped eval-payload sources (`if true; then . "$HOME/evil.sh"; fi`) anchor like bare ones, matching collectShadowNames/trap patterns { const ex = expandTok(sm[1] as string); if (ex === null) { scanFailClosed = true; break outer; } if (ex === "") continue; const targets = isAbsolute(ex) ? [ex] : [join(dirname(f), ex), join(home, ex)]; const hit = targets.find((t) => { try { return statSync(t).isFile(); } catch { return false; } }); if (hit === undefined) { scanFailClosed = true; break outer; } required.add(hit); if (!seen.has(hit)) queue.push(hit); // F-64: queue only the candidate that exists (like inventoryStartupCwd), not both as required } }
		for (const lm of content.matchAll(/[^\n]*\beval\b[^\n]*/g)) if (/[$`]/.test(lm[0])) { scanFailClosed = true; break outer; } // any remaining $-built eval line (eval "$x", eval $(...), backticks) is an unproven indirection
		// F-2: broader source spellings (quoted/$-built paths, builtin/command-prefixed) — expandTok rejects variable-built paths, which fail closed instead of being missed by the literal regex.
		for (const m of content.matchAll(/(?:^|[\n;&|{(]\s*|\b(?:then|do|else|!)\s+)(?:(?:builtin|command)\s+)?(?:source|\.)\s+("[^"\n]+"|'[^'\n]+'|[^\s;"'\\]+)/g)) { const ex = expandTok(m[1] as string); if (ex === null) { scanFailClosed = true; break outer; } if (ex === "") continue; const targets = isAbsolute(ex) ? [ex] : [join(dirname(f), ex), join(home, ex)]; const hit = targets.find((t) => { try { return statSync(t).isFile(); } catch { return false; } }); if (hit === undefined) { scanFailClosed = true; break outer; } required.add(hit); if (!seen.has(hit)) queue.push(hit); // F-64: queue only the candidate that exists (like inventoryStartupCwd), not both as required } // F-51: then/do/else/!-wrapped sources in the main rc loop anchor like bare ones
	}
	if (!scanFailClosed && !scanHijack && queue.length > qi) scanFailClosed = true; // F-29: any file still queued past the 16-file BFS cap was never scanned (required or not), so fail closed instead of falling through to the fish-functions stat and returning false // F-3 (review): files queued past the BFS cap were never scanned, so a required sourced file unscanned there must fail closed as a shadow like the in-loop required-file handling, not fall through to false
	if (scanFailClosed) hostProfileFailClosedKey = cacheKey; // F-40: memoize a failed scan's verdict for this snapshot too, not only completed clean scans in the cache below
	const newScan = { names: shadowNames, hijack: scanHijack, failClosed: scanFailClosed, fish: new Map<string, boolean>(), customDirs: [...customDirs], autoloadNames: new Set(autoloadNames) }; if (hostProfileScanCache.size >= 4) hostProfileScanCache.delete(hostProfileScanCache.keys().next().value as string); hostProfileScanCache.set(cacheKey, newScan); if (scanFailClosed || scanHijack || shadowNames.has(nm) || autoloadNames.has(nm)) return true; const fishHit = autoloadHit([join(xdg, "fish", "functions"), join(xdg, "fish", "vendor_functions"), join(xdgData, "fish", "vendor_functions"), join(home, ".local", "share", "fish", "vendor_functions"), "/usr/share/fish/vendor_functions", "/usr/local/share/fish/vendor_functions", "/etc/fish/vendor_functions", ...customDirs]); /* F-70: vendor_functions/<bare>.fish autoloads like functions/<bare>.fish; F-86: custom fish_function_path/fpath dirs from scanned rc lines stat alike (<nm>.fish/<nm>/_<nm>) */ newScan.fish.set(nm, fishHit); return fishHit; // F-30: the completed scan is cached whole per snapshot; later tokens never re-read the rc tree // F-23: cache the clean-scan result too, so repeated bare tokens do not re-read the rc tree
}
function setShellEnvOverride(nm: string, v: string | null): void {
	// F-4: bounded like preRunScriptDigests/untrustedScripts (32): flooding out a recorded name fails closed for stat-less entries instead of growing the map (and the per-token persisted-loader scan) without bound. HOME/PATH are evicted only as a last resort.
	// F-2: loader/startup names are protected like HOME/PATH (evicting one blinded the persisted loader loop for entries archived after the flood); if a loader name must go as a last resort, latch fail-closed state.
	if (shellEnvOverrides.size >= 32 && !shellEnvOverrides.has(nm)) { let victim: string | undefined; for (const k of shellEnvOverrides.keys()) if (k !== "HOME" && k !== "PATH" && !isLoaderEnvName(k)) { victim = k; break; } victim ??= shellEnvOverrides.keys().next().value as string; if (isLoaderEnvName(victim)) shellEnvLoaderEvicted = true; shellEnvEvicted = true; shellEnvOverrides.delete(victim); forgetStatLessSkim(); }
	shellEnvOverrides.set(nm, v);
}
function setPreRunScriptDigest(canonTok: string, digest: string): void {
	// F-6: evicting a recorded digest (FIFO flood by ephemeral scripts) must fail closed for stat-less entries, never silently drop the self-rewrite evidence.
	if (preRunScriptDigests.size >= 32 && !preRunScriptDigests.has(canonTok)) { preRunScriptDigests.delete(preRunScriptDigests.keys().next().value as string); forgetStatLessSkim(); }
	preRunScriptDigests.set(canonTok, digest);
}
/** Scripts proven to rewrite themselves during a run (F-7): a script that mutates a dynamically-built target then rewrites itself benign (or spawns a detached child) evades both mention scans on later runs, so every later run of an untrusted script fails closed for stat-less entries. Bounded like the script-inspection cache. */
const untrustedScripts = new Set<string>();
/** Session latch (F-4): a readable script ran post-phase, so a detached child may still mutate stat-less victims archived later in this session. */
let scriptRanTaint = false;
function markUntrustedScript(canonTok: string): void {
	// F-6: flooding out a proven self-rewriter must fail closed, never rehabilitate it by cache eviction.
	if (untrustedScripts.size >= 32 && !untrustedScripts.has(canonTok)) { untrustedScripts.delete(untrustedScripts.values().next().value as string); forgetStatLessSkim(); }
	untrustedScripts.add(canonTok);
}
/** Read-only tools whose results cannot supersede an archived skim body (F-2): only mutating tools (or bash mentioning the path) evict. */
const READONLY_SKIM_TOOLS = new Set(["read", "read_span", "grep", "glob", "ls", "list", "search", "find", "stat"]);
function evictSkimForInput(input: unknown, toolName?: string, isError = false, cwd?: string, phase: "pre" | "post" = "post"): void {
	// F-4: empty archive — nothing to evict, so skip the input walk, token canonicalization (realpathSync per token) and script reads entirely; the only forgone side effect is clearSkimArchive on overflow, a no-op for an empty archive.
	// F-7: pre-run calls still record script digests even with an empty archive, or a script that rewrote itself during its first run has no pre-run digest to mismatch against post-run.
	if (skimArchiveSize() === 0 && phase !== "pre" && toolName !== "bash") return; // F-3/F-4: bash calls still record persisted shell state (+= env, hash -p, functions) for later calls even with an empty archive, instead of losing it at the post-phase early return
	// F-2: relative script/mention tokens resolve against the host workspace for this call (event cwd, else the last host root set), never the plugin process cwd alone.
	// F-2: a model-supplied cwd names this call's resolution base only; it must never re-point the session skim root for later remember/span calls.
	const baseRoot = resolve(typeof cwd === "string" && cwd.length > 0 ? cwd : skimWorkspaceRoot());
	const cwdOmitted = !(typeof cwd === "string" && cwd.length > 0); // F-2 (review): host-omitted cwd proves no resolution base for relative script/mention tokens; the skimWorkspaceRoot() fallback above must not be treated as the true cwd (see the relative-script fail-closed at the script-token judgment below)
	const strs: string[] = [];
	let overflow = false;
	const walk = (v: unknown, d: number): void => {
		if (d > 4 || strs.length > 64) { overflow = true; return; }
		if (typeof v === "string") { if (v.length > 1024) { overflow = true; strs.push(v.slice(0, 1024)); } else strs.push(v); }
		else if (Array.isArray(v)) for (const x of v) walk(x, d + 1);
		else if (v !== null && typeof v === "object")
			for (const x of Object.values(v as Record<string, unknown>)) walk(x, d + 1);
	};
	walk(input, 0);
	// F-4: never wipe every stat-less entry on an unrelated call. Stat-less entries are served only under an exact expectedHash pin while unresolved, and skimSource archives the omitted body as the sole recovery path, so an unconditional forgetStatLessSkim here (for every tool result, and again for bash/on overflow/after any script run below) destroyed pinned lines for paths never mentioned. Only mentioned/archived paths (below) and paths named by a script that actually ran are evicted.
	// F-1: input-walk overflow (string >1024 chars truncated, depth >4, or >64 strings) means a mention/script token past the inspected prefix was never seen, so the token-count fail-closed path below could never fire for it; stat-less entries (servable under their pin with no on-disk revalidation) fail closed here. Stat-pinned entries revalidate at span time.
	if (overflow) { forgetStatLessSkim(); if (toolName === "bash" || toolName === undefined) { shellStateUntracked = true; shellCwdUnknown = true; startupCwdProvenanceUnknown = false; // F-79: overflow latch is definitive (unseen tail may cd), so a later clean proven-roots inventory must not clear it as provenance-only if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } } } // F-2: the unseen tail past the 1024-char walk bound may run code spawning a detached mutator and may cd, so latch script taint and cwd-unknown, not only untracked state, or a stat-less victim archived afterwards is stamped clean and a later ./script resolves against the stale cwd // F-3: a bash string truncated at the walk bound may carry a persistent definition (export LD_PRELOAD, function, hash -p) past the inspected prefix that persists host-side unrecorded, so latch untracked shell state (not only the current archive) for later trusted-token checks
	// F-5: host-omitted bash input collects no strings and would skip every eviction below; an unknown bash call fails closed for stat-less entries.
	if (strs.length === 0 && (toolName === "bash" || toolName === undefined || !READONLY_SKIM_TOOLS.has(toolName))) { forgetStatLessSkim(); if (toolName === "bash" || toolName === undefined) { shellStateUntracked = true; shellCwdUnknown = true; startupCwdProvenanceUnknown = false; // F-79: omitted-bash latch is definitive (unseen command may cd), so a later clean proven-roots inventory must not clear it as provenance-only if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } } } // F-3 (round+1): host-omitted bash input collects no strings, so the unseen command may run code spawning a detached mutator and may persist definitions like the input-walk overflow branch above; latch script taint + untracked state or a stat-less victim archived afterwards is stamped scriptTainted=false and served under its hash pin after the mutator rewrites it
	for (const s of strs) if ((s.includes("/") || s.includes("\\") || s.includes(".")) && isSkimArchived(s, baseRoot)) forgetSkim(s);
	if (strs.length > 0) forgetSkimMentioned(strs.join("\n"), baseRoot);
	// F-5: with an empty skim archive there is nothing to evict — skip the token canonicalization + script reads entirely.
	if (toolName === "bash") { inventoryStartupCwd(); // F-56: re-derive a provenance-only startup-cwd latch once HOME/ZDOTDIR/XDG_CONFIG_HOME/XDG_DATA_HOME are recorded, before relative script tokens seed from it
		// F-4: run the token loop in post phase even with an empty archive (as the early return above promises), so its recordPersistentShellEnv flush records persisted definitions from this call for later calls; guarding on archive size here lost them on hosts without a pre phase (or a pre fault)
		// F-2: inline interpreter code (python -c, node -e, heredocs) builds targets dynamically with no script file to inspect, and a script may mutate then exit non-zero, so evict stat-less entries fail-closed regardless of isError.
		// F-1: splice adjacent shell word parts (quotes/backslash removed) before testing interpreter/flag spellings, exactly as the host shell and the token loop below do, so py''thon3, 'python3', -''c and -c'code' are recognized.
		const couldExpandToTestFlag = (rawTok: string): boolean => {
			const tok = rawTok.replace(/^[^A-Za-z0-9_./\\\[{*?-]+/, "").replace(/[);:"'`]+$/, "");
			if (!tok.startsWith("-") || !/[*?[{]/.test(tok)) return tok === "--test" || tok.startsWith("--test=");
			const expandBraces = (s: string): string[] => { const m = /\{([^{}]*)\}/.exec(s); if (m === null) return [s]; const pre = s.slice(0, m.index); const suf = s.slice(m.index + m[0].length); return (m[1] as string).split(",").flatMap((a) => expandBraces(pre + a + suf)); };
			const globMatch = (pat: string, str: string): boolean => { let re = "^"; for (let i = 0; i < pat.length;) { const c = pat[i] as string; if (c === "*") { re += ".*"; i += 1; } else if (c === "?") { re += "."; i += 1; } else if (c === "[") { const end = pat.indexOf("]", i + 1); if (end < 0) { re += "\\["; i += 1; } else { let cls = pat.slice(i + 1, end); if (cls.startsWith("!")) cls = `^${cls.slice(1)}`; re += `[${cls.replace(/\\/g, "\\\\")}]`; i = end + 1; } } else { re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); i += 1; } } try { return new RegExp(`${re}$`).test(str); } catch { return false; } };
			return expandBraces(tok).some((c) => c === "--test" || c.startsWith("--test=") || globMatch(c, "--test") || globMatch(c, "--test=x"));
		};
		const decodeShellWord = (raw: string): string => {
			let out = "";
			let i = 0;
			while (i < raw.length) {
				const ch = raw[i] as string;
				if (ch === "\\" && i + 1 < raw.length) { const nx = raw[i + 1] as string; if (nx === "\n") i += 2; else if (nx === "\r" && raw[i + 2] === "\n") i += 3; else { out += nx; i += 2; } continue; }
				if (ch === "$" && raw[i + 1] === "'") {
					i += 2;
					while (i < raw.length) {
						const c = raw[i] as string;
						if (c === "'") { i += 1; break; }
						if (c === "\\" && i + 1 < raw.length) {
							const e = raw[i + 1] as string;
							const simple: Record<string, string> = { a: "\x07", b: "\x08", e: "\x1b", E: "\x1b", f: "\x0c", n: "\n", r: "\r", t: "\t", v: "\x0b", "\\": "\\", "'": "'", '"': '"', "?": "?" };
							const simpleHit = simple[e];
							if (simpleHit !== undefined) { out += simpleHit; i += 2; continue; }
							if (e === "x" || e === "u" || e === "U") { const hexPat = e === "x" ? /^[0-9a-fA-F]{1,2}/ : e === "u" ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/; const hm = hexPat.exec(raw.slice(i + 2)); if (hm !== null) { const cp = parseInt(hm[0], 16); out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "�"; i += 2 + hm[0].length; } else { out += `\\${e}`; i += 2; } continue; }
							if (e === "c" && i + 2 < raw.length) { const cx = raw[i + 2] as string; out += String.fromCharCode(cx === "?" ? 0x7f : cx.toUpperCase().charCodeAt(0) & 0x1f); i += 3; continue; }
							if (/[0-7]/.test(e)) { const om = /^[0-7]{1,3}/.exec(raw.slice(i + 1)) as RegExpExecArray; out += String.fromCharCode(parseInt(om[0], 8) & 0xff); i += 1 + om[0].length; continue; }
							out += `\\${e}`; i += 2; continue;
						}
						out += c; i += 1;
					}
					continue;
				}
				if (ch === "$" && raw[i + 1] === '"') i += 1;
				if (raw[i] === '"') {
					i += 1;
					while (i < raw.length) {
						const c = raw[i] as string;
						if (c === '"') { i += 1; break; }
						if (c === "\\" && i + 1 < raw.length) { const nx = raw[i + 1] as string; if (nx === "\n") { i += 2; continue; } if (nx === "\r" && raw[i + 2] === "\n") { i += 3; continue; } if ('"$`\\'.includes(nx)) { out += nx; i += 2; continue; } out += c; i += 1; continue; }
						out += c; i += 1;
					}
					continue;
				}
				if (ch === "'") {
					i += 1;
					while (i < raw.length && raw[i] !== "'") { out += raw[i] as string; i += 1; }
					if (i < raw.length) i += 1;
					continue;
				}
				out += ch; i += 1;
			}
			return out;
		};
		const splicedToks = (raw: string): string[] => {
			const out: string[] = [];
			const re = /(?:\\.|$'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|'(?:[^'\n]*)'|[^\s"'`;<>()[\]{}|&])+/g;
			let m: RegExpExecArray | null;
			while ((m = re.exec(raw)) !== null) {
				const sp = decodeShellWord(m[0]); // F-5: decode through the one shell-word decoder ($'...' ANSI-C, $"..." locale, quotes, backslash-newline joins) instead of a second splicer that retained a leading $ and never ANSI-decoded, yielding a nonexistent $-prefixed path/token
				if (sp.length > 0) out.push(sp);
			}
			return out;
		};
		for (const s of strs) {
			// F-6: scan per segment for an interpreter token followed (after any intervening flags/assignments, e.g. `python3 -u -c`, `node --input-type=module -e`, `bash -o pipefail -c`, `env python3 -c`) by -c/-e/--eval/stdin/heredoc, rather than requiring the flag immediately after the interpreter.
			let inlineHit = /(?:<\s*<\s*<|<<-?\s*['"]?\s*(?:[^\s]|$)|<<-?\s*['"]?\s*\n|\be(?:''|"")?v(?:''|"")?a(?:''|"")?l\b)/.test(s) // F-2: here-string/heredoc payloads beginning with whitespace or a non-letter (bash <<< ' ./mutate.sh') are inline code too, not files: allow optional whitespace after the quote before any first payload char, and whitespace between the < chars
			|| /(?:^|[\s;&|({])env\s+(?:[^\s;&|]+\s+)*?(?:-[A-Za-z]*S(?:[=\s]|$|\S)|--(?:s|sp|spl|spli|split|split-|split-s|split-st|split-str|split-stri|split-strin|split-string)(?:=|\s|$))/.test(s); // F-2: '(' (subshell/command-substitution) and '{' also put env in command position, so '(env -S./spawner.sh)' must hit inlineHit too instead of evading the anchor and never latching taint // F-1: here-strings (<<< incl. quoted payloads beginning with a newline) and env -S/--split-string payloads (incl. combined -iS) are inline code // F-2: GNU env getopt_long accepts unambiguous abbreviations of --split-string (--spl=./payload.sh, --spl ./payload.sh), so every prefix spelling hits inlineHit like the exact form
			if (!inlineHit) {
				for (const seg of s.replace(/\\[ \t]*\r?\n/g, "").split(/[;&|\n]+/)) { // F-1: delete backslash-newline continuations (as the host shell does) first so a mid-word continuation joining --te/stays in one token/segment
					const toks = splicedToks(seg).flatMap((t) => t.split(/\s+/).filter((x) => x.length > 0)); // F-1: flatten quoted payloads (env -S 'python3 -c ...') into word tokens so an interpreter inside a quoted payload is scanned
					if (!inlineHit) { let rawInterp = ""; for (const rt of seg.split(/\s+/)) { const rb = rt.replace(/^[^A-Za-z0-9_./\\]+/, "").replace(/[)\]};:]+$/, ""); const bb = rb.slice(Math.max(rb.lastIndexOf("/"), rb.lastIndexOf("\\")) + 1); const nm = /^(node|bun)(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.exec(bb); if (nm !== null) rawInterp = (nm[1] as string).toLowerCase(); else if ((rawInterp === "node" || rawInterp === "bun") && couldExpandToTestFlag(rt)) { inlineHit = true; break; } } } // F-3: raw tokens preserve braces/globs splicedToks fragments on, so a brace/glob form expanding to --test after node/bun is inline test discovery
					for (let i = 0; i < toks.length && !inlineHit; i += 1) {
						const rawTok = (toks[i] as string).replace(/^[^A-Za-z0-9_./\\]+/, "").replace(/[)\]};:]+$/, "");
						const b = rawTok.slice(Math.max(rawTok.lastIndexOf("/"), rawTok.lastIndexOf("\\")) + 1);
						if (!/^(?:python(?:3)?|node|bun|deno|perl|ruby|php|lua|sh|bash|zsh|fish|pwsh|powershell)(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) || /^(?:sh|bash|zsh|fish)(?:[-_.]?[0-9][0-9.]*)?(?:-|_|\.)[A-Za-z]/.test(b) && !/^(?:sh|bash|zsh|fish)(?:[-_.]?[0-9][0-9.]*)?$/.test(b) && !/^(?:sh|bash|zsh|fish)[0-9]/.test(b)) continue;
						for (let j = i + 1; j < toks.length; j += 1) {
							const t = toks[j] as string;
							if (t.includes("$") || t.includes("`")) { inlineHit = true; break; } // F-1: any $-expansion/backtick after an interpreter may expand to -c/-e/--eval or the code argument; splicedToks never expands it, so fail closed // F-1: a $VAR flag (e.g. -$X with X=c recorded earlier) may expand to -c/-e/--eval; splicedToks never expands it, so fail closed instead of missing the inline-code run
							if (/^-\w*[cerp]\b/.test(t) || /^-[A-Za-z]*[cep]/.test(t) || t === "--eval" || t.startsWith("--eval=") || t === "--print" || t.startsWith("--print=") || t === "--run" || t.startsWith("--run=") || (/^(?:pwsh|powershell)(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) && /^-{1,2}(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|e|command|comman|comma|comm|com|co|c)(?:[=:]|$)/i.test(t)) || (/^fish(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) && (/^-[A-Za-z]*C/.test(t) || /^--(?:i|in|ini|init|init-|init-c|init-co|init-com|init-comm|init-comma|init-comman|init-command|c|co|com|comm|comma|comman|command)(?:[=:]|$)/.test(t))) || (/^deno(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) && t.toLowerCase() === "eval") || (/^(?:node|bun)(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) && couldExpandToTestFlag(t)) || (/^perl(?:[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.test(b) && /^-[A-Za-z]*E(?:[^A-Za-z]|$)/.test(t)) || t === "-") { inlineHit = true; break; } // F-1: deno eval is a bare subcommand (incl. spliced e''val via splicedToks), perl -E is execute like -e, and pwsh -EncodedCommand carries the payload as its argument
							// F-1: flag arguments (python3 -W ignore -c, bash -o pipefail -c) are non-flag tokens whose predecessor is not a flag; never break on them — scan the whole window for a later -c/-e.
						}
					}
					if (inlineHit) break;
				}
			}
			if (inlineHit) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); break; } // F-3: inline code ran host-side, so latch taint like a readable ran script or stat-less entries archived afterwards (stamped scriptTainted=false) could be served under their hash after a detached child mutates them
		}
		// F-4: a bash invocation alone (including read-only listings) must not wipe stat-less entries for paths it never mentions; only paths mentioned in the command (above) or named by a script that actually ran (below) are evicted.
		// F-3: do not clear unconditionally (that made the script inspection below
		// dead and evicted every entry on any bash result, incl. read-only
		// listings): mentioned paths already evicted above; script targets are
		// evicted by inspection below, unreadable scripts fail closed there.
		const seenScriptToks = new Set<string>();
		let scriptTokOverflow = false;
		let shellCwdLatchedDuringCall = false;
		let shellCwdLatchVersion = 0; // F-3: bumped by recordPersistentShellEnv's cwd latches so the token loop can sync them into its segCwd/cdUnknown locals mid-call // F-2/F-4/F-5: recordPersistentShellEnv cwd latches (sourced/eval/indirect cd, script-token overflow) must survive the post-phase persist below, which writes the token loop's shellCdUnknown over the global
		// F-2: lazy tokenization (no split materializing O(command) tokens) with caps on tokens examined and on aggregate script bytes read synchronously; overflow/budget exhaustion fails closed (clears archive) and stops.
		let tokensScanned = 0;
		let scriptReadBudget = SKIM_SCAN_MAX;
		const interpBase = (t: string): string => {
			const b = t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1);
			const m = /^(python|node|bun|deno|sh|bash|zsh|fish|perl|ruby|php|lua|pwsh|powershell)(?:3|[-_.]?[0-9][0-9.]*)?(?:[-_.][A-Za-z0-9.-]*)?$/i.exec(b);
			return m ? (m[1] as string).toLowerCase() : "";
		};
		const cmdPrefix = new Set(["sudo", "env", "time", "nice", "command", "builtin", "exec", "xargs", ".", "source", "timeout", "stdbuf", "nohup", "setsid", "!", "coproc"]); // F-1: `!` negates the following command, so the next word is in command position and a script there ran host-side // F-1: reserved words that put the next word in command position (`then ./x.sh`, `if ./x.sh`, `while ./x.sh`, `do ./x.sh`, `else ./x.sh`); only the immediately preceding word matters, so an argument merely spelled like one in a non-initial slot is judged by its own predecessor chain exactly as for cd/trap above
		const cmdPosWords = new Set(["then", "do", "else", "elif", "if", "while", "until", "{", "coproc"]);
		// F-2: flags of a command prefix that take a separated argument (sudo -u user, nice -n 10, timeout -s KILL); that argument is never the command/script.
		const WRAP_FLAG_ARGS: Record<string, Set<string>> = {
			sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-U", "--user", "--group", "--host", "--prompt", "--chroot", "--close-from", "--login-class"]),
			nice: new Set(["-n", "--adjustment"]),
			timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
			env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
			stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
			xargs: new Set(["-a", "-d", "-E", "-I", "-L", "-P", "-s", "-S", "-n", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-procs", "--max-chars", "--max-args"]),
			exec: new Set(["-a"]),
		};
		const INTERP_FLAG_ARGS: Record<string, Set<string>> = {
			bash: new Set(["-o", "-O", "-c", "--rcfile", "--init-file"]), sh: new Set(["-o", "-O", "-c", "--rcfile", "--init-file"]), zsh: new Set(["-o", "-O", "-c", "--rcfile", "--init-file"]), fish: new Set(["-c", "-C", "--init-command", "--i", "--in", "--ini", "--init", "--init-", "--init-c", "--init-co", "--init-com", "--init-comm", "--init-comma", "--init-comman", "--command", "--c", "--co", "--com", "--comm", "--comma", "--comman"]),
			python: new Set(["-W", "-X", "-c", "--check-hash-based-pycs"]),
			node: new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "--input-type", "--test"]),
			bun: new Set(["-e", "--eval", "-r", "--require", "--import", "--preload", "--config", "--loader", "--experimental-loader", "--conditions", "--input-type", "--cwd", "--test"]),
			deno: new Set(["-e", "--eval", "--import-map", "--config", "--env-file"]),
			perl: new Set(["-e", "-E", "-I", "-r", "-M", "-m", "-S"]), ruby: new Set(["-e", "-I", "-r", "--require", "-m", "-W", "-S"]),
			php: new Set(["-d", "-c", "-r", "--run", "--define", "--php-ini"]), lua: new Set(["-e", "-l"]),
			pwsh: new Set(["-Command", "--command", "-c", "-EncodedCommand", "-File", "-file"]), powershell: new Set(["-Command", "--command", "-c", "-EncodedCommand", "-File", "-file"]),
		};
		const splitShellSegments = (cmd: string): string[] => { const segs: string[] = []; let cur = ""; let inS = false; let inD = false; let inAnsi = false; for (let i = 0; i < cmd.length; i += 1) { const ch = cmd[i] as string; if (inS) { cur += ch; if (inAnsi && ch === "\\" && i + 1 < cmd.length) { cur += cmd[++i] as string; continue; } if (ch === "'") { inS = false; inAnsi = false; } continue; } if (inD) { cur += ch; if (ch === "\\" && i + 1 < cmd.length && '"$`\\'.includes(cmd[i + 1] as string)) { cur += cmd[++i] as string; continue; } if (ch === '"') inD = false; continue; } if (ch === "\\" && i + 1 < cmd.length) { cur += ch; cur += cmd[++i] as string; continue; } if (ch === "'") { inS = true; inAnsi = i > 0 && cmd[i - 1] === "$"; cur += ch; continue; } if (ch === '"') { inD = true; cur += ch; continue; } if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") { segs.push(cur); cur = ""; continue; } cur += ch; } segs.push(cur); return segs; }; // F-4: split segments only on separators outside quotes/escapes, so a ';' inside a quoted assignment value cannot fragment the segment and lose a later persistent definition in it
		const recordPersistentShellEnv = (cmd: string, depth = 0): void => { cmd = cmd.replace(/(^|[;&|\n{}(])\s*(?:(?:then|do|else|!)\s+)*(?:if|elif|while|until)(?:\s+!)?\s+/g, "$1then "); cmd = cmd.replace(/(^|[;&|\n{}(]\s*|(?:then|do|else|!)\s+)coproc\s+(?:(?!export\b|declare\b|local\b|typeset\b|readonly\b|builtin\b|command\b)[A-Za-z_][A-Za-z0-9_]*\s+)?/g, "$1then "); /* F-1: coproc [NAME] <cmd> places <cmd> at the segment anchor host-side, so rewrite it to the then-anchor (consuming the optional NAME, never a following keyword/command word like export) for every anchored latch below */ /* F-2: an assignment/hook in if/elif/while/until condition position (while export LD_PRELOAD=…, if export …) persists like a then/do-wrapped one, so normalize the condition keyword to then before the anchored latches and segment strip below */ for (const arm of cmd.matchAll(/[A-Za-z_][A-Za-z0-9_]*\+?=\(([^)]*)\)/g)) { const av2 = decodeShellWord(arm[1] as string).replace(/['"]/g, ""); if (/(?:^|[^A-Za-z0-9_])(?:builtin\s+|command\s+)?trap(?:[^A-Za-z0-9_]|$)/.test(av2)) shellStateUntracked = true; if (/(?:^|[^A-Za-z0-9_])(?:cd|pushd|popd)(?:[^A-Za-z0-9_]|$)/.test(av2)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } } /* F-6: array-built values latch at assignment even when the whole-segment test below rejects spaced array forms */ for (const tm of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)(?:!\s+)*(?:(?:builtin|command)(?:\s+(?:-[A-Za-z0-9]+|\d*[<>][^\s;&|]*))*\s+)?trap\b([^\n;&|]*)/g)) { const trest = (tm[1] as string).trim(); if (trest.length === 0 || /^(?:-[A-Za-z]+\s+)*(?:-p|-l)\b/.test(trest) || /^(?:''|"")(?:\s|$)/.test(trest)) continue; shellStateUntracked = true; } for (const sc of cmd.match(/(?:[A-Za-z_][A-Za-z0-9_]*\+?=["']?\$\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*\+?=["']?`[^`]*`|(?:^|[;&|\n(]\s*)\$\([^)]*\)|(?:^|[;&|\n(]\s*)`[^`]*`)/g) ?? []) { if (/\b(?:cd|pushd|popd)\b/.test(sc)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else if (/\btrap\b/.test(sc)) shellStateUntracked = true; } /* F-1/F-2 (round+3): a trap hook (EXIT/DEBUG/…) persists and runs its payload host-side on later commands, so latch untracked state like PROMPT_COMMAND instead of treating the quoted payload as a non-ran token; a cd/trap word built by command substitution in an assignment value or command position (x=$(printf cd), $(printf cd) sub) likewise latches cwd-unknown/untracked here, since the null recorded override misses every cd-value latch below */ if (depth > 0 && /(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)(?:!\s+)*(?:(?:builtin|command)(?:\s+(?:-[A-Za-z0-9]+|\d*[<>][^\s;&|]*))*\s+)?(?:cd|pushd|popd)(?=\s|$)/.test(cmd)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } for (const alm of cmd.matchAll(/\balias\s+(?:-[A-Za-z]+\s+)*[A-Za-z_][A-Za-z0-9_-]*=("[^"]*"|'[^']*'|[^\s;&|]+)/g)) { const av = (alm[1] as string).replace(/^["']|["']$/g, ""); if (/(?:^|[\s;&|])(?:builtin\s+|command\s+)?(?:cd|pushd|popd)(?=\s|$)/.test(av) || /(?:^|\/)(?:cd|pushd|popd)(?:\s|$)/.test(av.trim())) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else if (/(?:^|[\s;&|])(?:builtin\s+|command\s+)?trap(?=\s|$)/.test(av)) shellStateUntracked = true; } for (const vm of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)(?:(?:builtin|command)(?:\s+(?:-[A-Za-z0-9]+|\d*[<>][^\s;&|]*))*\s+)?["']?\$\{?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?["']?\}?(?=[\s;&|'"\[]|$)/g)) { const vv = shellEnvOverrides.get(vm[1] as string); if (vv === null) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else if (vv !== undefined && /(?:^|\/)(?:cd|pushd|popd)(?:\s|$)/.test(vv.trim())) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else if (vv !== undefined && /(?:^|[^A-Za-z0-9_])(?:builtin\s+|command\s+)?trap(?:[^A-Za-z0-9_]|$)/.test(decodeShellWord(vv.trim()).replace(/['"]/g, "").replace(/\(([^()]*)\)/g, " $1 ")))) shellStateUntracked = true; // F-3: decode+broad-boundary $var trap check for spliced/array-built values recorded before the assignment decode } // F-4: an indirect cd spelling in a sourced/eval payload (alias d='cd sub', or $x invoked where x was recorded as cd/pushd/popd) moves the host cwd through a spelling the literal latch above never expands, so latch untracked/unknown for alias values and recorded-var invocations too // F-3: a cd/pushd/popd inside a sourced file or eval/quoted payload replayed here at depth>0 (the sourced-file call passes depth 1) persists host-side but never moves the token loop's segCwd/shellSegCwd, so latch untracked/unknown instead of seeding later calls at baseRoot where a relative script existing only in the new cwd would existsSync-skip uninspected // F-2: eval payloads persist in the host shell; dequote-join eval args and record them recursively, and latch untracked state for opaque persistent writers (printf -v, read, for-loop vars, declare-$indirect, ${!name}) whose assigned names/values cannot be tracked from the command string.
			if (/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+|(?:builtin|command)(?:\s+(?:-[A-Za-z0-9]+|\d*[<>][^\s;&|]*))*\s+)(?:printf\s+-v\s|read\s+(?:-[A-Za-z]+\s+)*[A-Za-z_][A-Za-z0-9_]*\b|for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\b|declare\b[^\n;|&]*\$|\$\{!)/.test(cmd)) shellStateUntracked = true; if (/\b(?:declare|local|typeset|readonly)\b[^\n;|&]*\s-[A-Za-z]*n[A-Za-z]*(?:\s|=|$)/.test(cmd)) shellStateUntracked = true; if (/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+|\b(?:builtin|command)(?:\s+(?:-[A-Za-z0-9]+|\d*[<>][^\s;&|]*))*\s+)(?:export|declare|local|typeset|readonly)\b[^\n;|&]*\$/.test(cmd)) shellStateUntracked = true; // F-3: builtin/command-prefixed writers (builtin declare $indirect, command printf -v, builtin readonly/export with $ built names/values, redirections interspersed) persist like bare ones, so the prefix must not evade the anchored untracked latch in any branch /* F-3: a -n nameref declaration makes later assignments to its alias write the target (e.g. LD_PRELOAD) host-side, which the plain ref= recording cannot see, so latch untracked */ { const decCmd = decodeShellWord(cmd); if (/(?:printf\s+-v\s+(?:CDPATH|\$)|read\s+(?:-[A-Za-z]+\s+)*[^\s;&|]*\bCDPATH\b|read\s+(?:-[A-Za-z]+\s+)*\$|for\s+CDPATH\s+in\b|declare\b[^\n;|&]*\$)/.test(decCmd)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } } // F-5: opaque CDPATH-capable writers (declare-$x, printf -v CDPATH/$x, read CDPATH/$x, for CDPATH) latch cwd-unknown too, so a later relative cd fails closed instead of resolving against stale segCwd and existsSync-skipping a script existing only under the CDPATH target
			if (depth < 4) { const deq = cmd.replace(/\\[ \t]*\r?\n/g, "").replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_m: string, a: string | undefined, b: string | undefined) => a ?? b ?? "").replace(/\\([\s\S])/g, "$1"); for (const em of deq.matchAll(/(?:^|[^\w])eval(?![\w])([^\n]*)/g)) { const payload = (em[1] ?? "").replace(/\\([\s\S])/g, "$1").trim(); if (payload.length === 0) continue; if (payload.includes("$") || payload.includes("`")) shellStateUntracked = true; for (const sm of payload.matchAll(/(?:^|[;&|\n]\s*)(?:\.|source)\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g)) { const sp0 = (sm[1] as string).replace(/^["']|["']$/g, ""); if (sp0.includes("$") || sp0.startsWith("~")) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else { try { const sp = resolve(shellCwd ?? baseRoot, sp0); const sst = statSync(sp); if (!sst.isFile() || sst.size > 262144) throw new Error("unreadable sourced file"); recordPersistentShellEnv(readFileSync(sp, "utf8"), depth + 1); } catch { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } } } /* F-2: an eval payload sourcing a file persists that file's definitions host-side, so read and record its contents (bounded, resolved against the persistent cwd) instead of only latching on the `. file` spelling; unreadable/$/~ targets latch untracked/cwd-unknown */ recordPersistentShellEnv(payload, depth + 1); } if (deq !== cmd) recordPersistentShellEnv(deq, depth + 1); } // F-3/F-5: dequote-join the whole command first (quoted payloads may contain ;/&/newlines and spliced spellings like e''val, and continuations join mid-word), then extract eval payloads to end-of-line and recursively record the dequoted form so sourced-file/eval definitions are recorded for all spellings
			for (const fm of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*(?:\{|\(|\s+(?:if|while|until|for|case|select)\b|\s+(?:!|time)\b|\s+\[\[?)/g)) recordShellFunction(fm[1] as string); // F-2/F-3: brace-group/if-then/do-wrapped definitions persist like bare ones, incl. subshell-bodied forms (cat() ( ... ), function cat ( ... )) and keyword-bodied forms (cat() if ...; then ...; fi, cat() for ...; do ...; done) // F-3: a compound body may also be an if/while/for/case statement, so those starters count like {/ ( for (const fm of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)function\s+([A-Za-z_][A-Za-z0-9_]*)(?!\s*\(\s*\))\s*(?:\{|\(|\s+(?:if|while|until|for|case|select)\b|\s+(?:!|time)\b|\s+\[\[?)/g)) recordShellFunction(fm[1] as string); for (const um of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)unset\s+(?:-f\s+)?([A-Za-z_][A-Za-z0-9_]*)/g)) { if (!shellFunctionsOverflow) shellFunctions.delete(um[1] as string); } for (const am2 of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)alias\s+(?:-[A-Za-z]+\s+)*([^\s;&|]+)/g)) for (const pm of (am2[1] as string).matchAll(/([A-Za-z_][A-Za-z0-9_-]*)=/g)) recordShellFunction(pm[1] as string); // F-3: alias definitions shadow commands like shell functions host-side, so record their names for the allowlist check for (const um2 of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)unalias\s+(?:-[A-Za-z]+\s+)*([A-Za-z_][A-Za-z0-9_-]*)/g)) { if (!shellFunctionsOverflow) shellFunctions.delete(um2[1] as string); } for (const hm of cmd.matchAll(/(?:^|[;&|\n{}(]\s*|(?:then|do|else)\s+)(?:(?:builtin|command)(?:\s+-[A-Za-z]+)*\s+)?hash\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*p[A-Za-z]*(?![A-Za-z])\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g)) // F-2 (round+1): `builtin hash -p ...`/`command hash -p ...` still run hash in the current shell, so the checker-word prefix must not evade the anchored recording (record the redirected name or latch untracked like bare `hash -p`) { const hn = (hm[2] as string).replace(/\\([\s\S])/g, "$1").replace(/^["']|["']$/g, "").replace(/[)\]}]+$/, ""); if (hm[0].includes("$") || hm[0].includes("`") || hn.length === 0) shellStateUntracked = true; else recordShellFunction(hn); } let parenDepth = 0; // F-4: `hash -p <path> <name>` persistently redirects name resolution host-side like a function definition, so record the name (or latch untracked when it is built from $/`), never let a later trusted-PATH use of that name skip inspection for (const segRaw of splitShellSegments(cmd)) { const segStartDepth = parenDepth; for (const ch of segRaw) { if (ch === "(") parenDepth += 1; else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1); } if (segStartDepth !== 0) continue; const seg = segRaw.trim().replace(/^(?:\{\s*|then\s+|do\s+|else\s+|if\s+|elif\s+|while\s+|until\s+|coproc\s+|!\s*)+/, "").replace(/\s+\}\s*$/, "").trim().replace(/^\s*(?:\d*[<>][^\s;&|]*\s+)*(?:(?:builtin|command)(?:\s+(?:--?[A-Za-z0-9=]+|\d*[<>][^\s;&|]*))*\s+)?(?:export|declare|local|typeset|readonly)(?:\s+(?:--?[A-Za-z0-9=]+|\d*[<>][^\s;&|]*))*\s+/, ""); // F-3: builtin/command prefixes (repeated, with flags/long flags/digit flags) and leading/interspersed redirections before or after the keyword strip like bare ones, so command 2>/dev/null export / builtin readonly -x forms still reach the assignment test // F-2: brace-group/if-then/do-wrapped assignments persist like bare ones, so strip those leading wrappers (not '(' subshells) before the assignment test // F-2: declare/local/typeset/readonly assignments (incl. flag forms) persist like export const segAssign = seg.replace(/(?:\s+\d*(?:>>?|<<?)(?:&\d+|\s*[^\s"'&|;]+)?)+\s*$/, "").replace(/\s+(?:(?:builtin|command)(?:\s+(?:--?[A-Za-z0-9=]+|\d*[<>][^\s;&|]*))*\s+)?(?:export|declare|local|typeset|readonly)(?:\s+(?:--?[A-Za-z0-9=]+|\d*[<>][^\s;&|]*))*(?:\s+[A-Za-z_][A-Za-z0-9_]*)+\s*$/, "").replace(/(?:\s+\d*(?:>>?|<<?)(?:&\d+|\s*[^\s"'&|;]+)?)+\s*$/, "").replace(/^\s*(?:\d*(?:>>?|<<?)(?:&\d+|\s*[^\s"'&|;]+)\s+)+/, "").replace(/(?<=[\s])\d*(?:>>?|<<?)(?:&\d+|\s*[^\s"'&|;]+)(?=[\s]|$)/g, " ").trim(); // F-3: redirections in any position (leading, between keyword/prefix and assignment, between assignments, trailing bare-export separated) strip before the whole-segment test so builtin/command persistent assignments with redirs are recorded symmetrically // F-2: a persistent assignment followed only by a bare export of names (LD=x export LD) or carrying a trailing redirection (export LD=x 2>/dev/null) still persists host-side, so strip those trailing forms before the whole-segment assignment test instead of recording nothing if (!/^(?:[A-Za-z_][A-Za-z0-9_]*\+?=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*)+$/.test(segAssign)) continue; for (const m of segAssign.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\+=?("[^"]*"|'[^']*'|[^\s;&|]+)/g)) { const nm = m[1] as string; const rawV = decodeShellWord(m[2] as string); // F-3: splice-decode stored values (t=tr''ap -> trap) instead of stripping only outer quotes, so later $var checks see the host word const expV = rawV.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_mm: string, a: string | undefined, b: string | undefined) => (() => { const vn = (a ?? b) as string; if (shellEnvOverrides.has(vn)) return shellEnvOverrides.get(vn) ?? _mm; return _mm; // unrecorded $VAR (incl. HOME/PATH) stays unresolved/fail-closed, never expanded from plugin env })()); const priorV = shellEnvOverrides.get(nm); const appV = m[0].startsWith(`${nm}+=`) && shellEnvOverrides.has(nm) ? (priorV === null ? null : (priorV as string) + expV) : expV; setShellEnvOverride(nm, appV === null || appV.includes("$") ? null : appV); if (nm === "PROMPT_COMMAND" && (appV === null || appV.length > 0)) shellStateUntracked = true; if ((nm === "HOME" || nm === "XDG_CONFIG_HOME" || /^PS[0124]$/.test(nm)) && (appV === null || appV.length > 0)) shellStateUntracked = true; // F-2: a HOME/PS1/XDG_CONFIG_HOME recorded from a sourced/eval replay (depth>0, never judged as an inline token) redirects a later interactive shell's startup files/prompt host-side, so latch untracked state like PROMPT_COMMAND (flushed as script taint post-phase) or the later bash -i/fish token stamps victims archived afterwards clean if (nm === "CDPATH" && (appV === null || appV.length > 0)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } /* F-1 (round+3): CDPATH redirects a later relative cd host-side away from the plugin-resolved segCwd, so latch cwd-unknown/untracked like PROMPT_COMMAND */ if (appV === null && /\b(?:cd|pushd|popd)\b/.test(rawV)) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } if (appV === null && /\btrap\b/.test(rawV)) shellStateUntracked = true; /* F-2/F-3 (round+3): a null-resolved assignment value built from a cd/trap word (x=$(printf cd)) misses the non-null cd-value latch below, so latch from the raw value too */ // F-2: a persisted PROMPT_COMMAND hook runs after every later host command, so latch untracked state (per-token fail-closed, no trusted-bin skip) instead of recording it as an ordinary override // F-2: an empty PROMPT_COMMAND clears the hook, so only a non-empty/unresolved value latches if (appV !== null && /(?:^|[^A-Za-z0-9_])(?:cd|pushd|popd)(?:[^A-Za-z0-9_]|$)/.test(appV.trim())) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } if (appV !== null && /(?:^|[^A-Za-z0-9_])(?:builtin\s+|command\s+)?trap(?:[^A-Za-z0-9_]|$)/.test(decodeShellWord(appV.trim()).replace(/['"]/g, ""))) shellStateUntracked = true; // F-3: spliced/array-built trap values (t=tr''ap decoded above, a=(trap)) latch at assignment, not only via a later bare $var check // F-4: a persistent assignment carrying cd/pushd/popd (x=cd) can later be invoked as $x to move the host cwd through a spelling the token loop never expands, so latch untracked/unknown at the recorded assignment } } }; // F-4: record every persistent assignment, not only HOME/PATH, so a prior-call $USER/$P/etc. is known here and expandShellPath fails closed instead of falling back to a divergent plugin-env value.
outer: for (let s of strs) { s = s.replace(/\\[ \t]*\r?\n/g, ""); // F-1: delete backslash-newline continuations before tokenizing (as the host shell does) so a mid-word continuation keeps one token and segPrev/segInterpBase instead of resetting at the newline // F-4: never pre-scan the whole string: a later `export PATH=...` must not launder resolution of an earlier token in the same command. Assignments are recorded below only once token processing passes their segment terminator, plus a final flush for later calls (beginSession clears shellEnvOverrides per session at line ~2168).
			const tokRe = /(?:\\[\s\S]|\$'(?:\\.|[^'\\])*'|\$"(?:\\.|[^"\\])*"|"[^"\n]*"|'[^'\n]*'|[^\s"'`;<>()[\]{}|&])+/g; // F-5: $'...'/"..." lex as ONE token (not a bare $ plus a quoted fragment) so decodeShellWord ANSI-decodes the whole word wherever it follows a prefix, instead of leaving a $-prefixed nonexistent path that existsSync-skips // F-5: an escaped newline must stay inside one token (joining mid-word) instead of fragmenting the spelling at the continuation
			let tokMatch: RegExpExecArray | null;
			let segPrev: string | null = null;
			let segLastNonFlag: string | null = null;
			let prevTokEnd = -1;
			// F-1/F-2: per-segment working directory (host root, moved by `cd` segments, restored at subshell close) that script tokens resolve against.
			const seededShellCwd = shellCwd; // F-2: seed from the persistent host-shell cwd recorded by an earlier call's cd wherever it lies (inside or outside this call's root); discarding an outside cwd re-judged a later ./mutate.sh against baseRoot where it does not exist, so it was existsSync-skipped with no digest/forgetStatLessSkim while the host shell ran it from the recorded outside cwd
			let segCwd = seededShellCwd ?? baseRoot;
			let shellSegCwd = seededShellCwd ?? baseRoot; // F-2: parallel cwd moved only by real `cd` (not env -C, which runs in a subshell and must not persist), persisted cross-call at the post-phase flush below
			const cwdStack: Array<{ cwd: string; unknown: boolean; shellCwd: string; shellUnknown: boolean }> = [];
			let pendingCd = false;
			let pendingPushd = false; // F-2: pushd/popd move the host-shell cwd/stack cross-call but are not tracked as shellCwd, so they latch cd/shellCdUnknown below instead of seeding later calls at baseRoot
			let cdDashDash = false;
			let cdUnknown = shellCwdUnknown;
			let shellCdUnknown = cdUnknown;
			let cwdLatchSeen = shellCwdLatchVersion;
			let segConditional = false; let condDepth = 0; let funcBodyDepth = 0; let funcBraceDepth = 0; let funcParenDepth = 0; let funcCompound = false; // F-3: &&/||/|/& guard for the current segment, if/while/for/case body depth, and function-definition body state, under which a cd/pushd must latch unknown instead of moving the tracked cwd
			let expectModule = false;
			let wrapPrefix: string | null = null;
			let wrapFlagPending = false;
			let timeoutDurPending = false;
			let segInterpBase = ""; let segPrevWasFlagArg = false; let segFlagArgDone = false; let envChdirPending = false; let segPrefixBase = ""; let segPipeFed = false; // F-2/F-4: explicit per-segment state so env -C (any cluster/order) and builtin/command cd (after any flags/wrap args) move segCwd without depending on segPrev/segLastNonFlag surviving every intervening token
			let curTokIdx = 0;
			let envRecordedEnd = 0;
			const expandShellPath = (tok: string): string | null => {
				if (tok.startsWith("~")) return null; // HOME provenance unrecorded: plugin process.env.HOME is not proof of host-shell HOME, so any ~ expansion (~, ~/, ~user/…) fails closed instead of resolving to a plugin-side decoy.
				let out = tok;
				let missing = false;
				out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, () => { missing = true; return ""; }); // F-3: plugin process.env is not proof of host-shell expansion for any $VAR (host profile/persistent shell may diverge, as already treated for HOME/PATH/~ and PATH lookup), so every $ expansion fails closed instead of expanding to a plugin-side decoy/nonexistent path that existsSync-skips the real host script/env -C target with no forgetStatLessSkim
				return missing || out.length === 0 || out.includes("$") ? null : out; // F-4: any $ the $VAR/${VAR} replace above left behind ($$ PID, $1/$-/other special or positional params, ${VAR:-default}-style fragments, a lone $) is a host expansion this plugin cannot resolve, so fail closed null instead of returning a $-bearing token that existsSync-skips unlatched while the host expands and runs it
			};
			const isDirectorySync = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } }; // F-5: a cd/env -C target that exists but is a file fails host-side leaving cwd unchanged, so acceptance requires a directory, not existsSync alone
			const resolveOnPath = (name: string, dir: string): string | null => {
				for (const entry of (process.env.PATH ?? "").split(delimiter)) {
					const base = entry.length === 0 ? dir : resolve(dir, entry);
					const cand = resolve(base, name);
					if (existsSync(cand)) return cand;
				}
				return null;
			};
			while ((tokMatch = tokRe.exec(s)) !== null) {
				const tok = tokMatch[0]; curTokIdx = tokMatch.index;
				// F-3: 1024 tokens examined per bash call at most (was 4096); overflow fails closed.
				// F-4: past the caps a script may be uninspected, so fail closed by evicting stat-less entries (stat-pinned revalidate at span time) instead of breaking with nothing evicted.
				if (++tokensScanned > 1024) { forgetStatLessSkim(); shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } break outer; } // F-2: unseen code past the token bound may spawn a detached mutator, so latch script taint for stat-less victims archived afterwards, not only forgetStatLessSkim for entries archived already // F-3: breaking here skips the trailing recordPersistentShellEnv flush, so a definition past the bound persists host-side unrecorded; latch untracked shell state, not only the current archive
				if (scriptTokOverflow) { forgetStatLessSkim(); shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } break outer; } // F-2: break outer skips the after-loop taint flush below, so latch script taint here for stat-less victims archived afterwards
				// F-4: record only assignment segments fully before this token (terminator already passed), never later segments of the same command.
				{ let lastSep = -1; let inS = false; let inD = false; let inAnsi = false; for (let ci = envRecordedEnd; ci < tokMatch.index; ci += 1) { const ch = s[ci] as string; if (inS) { if (inAnsi && ch === "\\") { ci += 1; continue; } if (ch === "'") { inS = false; inAnsi = false; } continue; } if (inD) { if (ch === "\\" && ci + 1 < tokMatch.index && '"$`\\'.includes(s[ci + 1] as string)) { ci += 1; continue; } if (ch === '"') inD = false; continue; } if (ch === "\\") { ci += 1; continue; } if (ch === "'") { inS = true; inAnsi = ci > 0 && s[ci - 1] === "$"; continue; } if (ch === '"') { inD = true; continue; } if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") lastSep = ci; } if (lastSep >= envRecordedEnd) { recordPersistentShellEnv(s.slice(envRecordedEnd, lastSep + 1)); envRecordedEnd = lastSep + 1; } } // F-4: only separators outside quotes/escapes terminate a recorded segment, so a quoted ';' cannot advance envRecordedEnd past a truncated fragment and lose a later persistent definition in the same segment
				if (shellCwdLatchVersion !== cwdLatchSeen) { cwdLatchSeen = shellCwdLatchVersion; cdUnknown = true; shellCdUnknown = true; } // F-3: recordPersistentShellEnv's alias/$var/assignment cwd latches set only the globals, never this string's segCwd/cdUnknown locals, so sync a new latch version into the locals before the next token is judged (e.g. `x=cd; $x sub; ./subonly.sh` must fail closed instead of existsSync-skipping at the seeded cwd)
				// F-6: only a script that actually ran is inspected — command position, after an
				// interpreter (flags may intervene), a command prefix, or an env assignment.
				// A read-only mention (grep foo.py, ls *.sh) must not evict anything.
				const gap = prevTokEnd >= 0 ? s.slice(prevTokEnd, tokMatch.index) : "";
				if (prevTokEnd < 0 || /[;|&\n()]/.test(gap)) {
					if (pendingCd && prevTokEnd >= 0) { const home = expandShellPath("~"); if (home !== null) { segCwd = resolve(home); cdUnknown = false; shellSegCwd = segCwd; shellCdUnknown = false; } else { cdUnknown = true; shellCdUnknown = true; } }
					if (pendingPushd && prevTokEnd >= 0) { cdUnknown = true; shellCdUnknown = true; } // F-2: a bare pushd (no directory) swaps the directory stack host-side, so the new cwd is unknown like an untracked pushd target
					segPrev = null; segLastNonFlag = null; pendingCd = false; pendingPushd = false; cdDashDash = false; expectModule = false; wrapPrefix = null; wrapFlagPending = false; timeoutDurPending = false; segInterpBase = ""; segPrevWasFlagArg = false; segFlagArgDone = false; envChdirPending = false; segPrefixBase = ""; segPipeFed = /\|/.test(gap.replace(/\|\|/g, "")) || (segPipeFed && gap.includes("(") && !/[;|&\n]/.test(gap)); // F-3: a subshell opener right after the pipe inherits pipe-fed stdin, so a bare/wrapped interpreter inside `(...)` keeps segPipeFed instead of losing it at the `(` gap segConditional = /(?:&&|\|\||\||&)/.test(gap); // F-2: a segment reached via a single | (not ||) is pipe-fed: a bare interpreter there reads its program from stdin // F-3: a segment reached only via &&/||/pipe/background runs conditionally on a guard this plugin cannot evaluate, so its cd is not unconditional
					if (gap.includes("(")) cwdStack.push({ cwd: segCwd, unknown: cdUnknown, shellCwd: shellSegCwd, shellUnknown: shellCdUnknown });
					if (gap.includes(")")) { const saved = cwdStack.pop(); segCwd = saved?.cwd ?? seededShellCwd ?? baseRoot; cdUnknown = saved?.unknown ?? false; shellSegCwd = saved?.shellCwd ?? seededShellCwd ?? baseRoot; shellCdUnknown = saved?.shellUnknown ?? false; }
				}
				const prevBase = segPrev !== null ? segPrev.slice(Math.max(segPrev.lastIndexOf("/"), segPrev.lastIndexOf("\\")) + 1) : "";
				const lastBase = segLastNonFlag !== null ? segLastNonFlag.slice(Math.max(segLastNonFlag.lastIndexOf("/"), segLastNonFlag.lastIndexOf("\\")) + 1) : "";
				const prevIsCmdish = segPrev === null || cmdPrefix.has(prevBase) || cmdPosWords.has(prevBase) || (segPrev !== null && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segPrev)) || cmdPrefix.has(lastBase) || cmdPosWords.has(lastBase) || (segLastNonFlag !== null && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segLastNonFlag)) || /(?:^|[;|&\n(])\s*coproc\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*)?$/.test(s.slice(0, tokMatch.index)); /* F-1: after `coproc NAME ` the script token's prevBase is NAME and segLastNonFlag may no longer name coproc, so judge command position from the segment prefix text (coproc with its optional name consumed) exactly as for `coproc ./script.sh` */ // F-1: `!` (in cmdPrefix) and then/do/else/elif/if/while/until put this word in command position, so ranScript/wasCmdPos below judge it a ran script instead of continuing uninspected before canonicalization/digest/mention scan/taint
				const ranScript =
					prevIsCmdish ||
					interpBase(segPrev ?? "") !== "" ||
					(segPrev !== null && segPrev.startsWith("-") && segLastNonFlag !== null && (interpBase(segLastNonFlag) !== "" || cmdPrefix.has(lastBase) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segLastNonFlag))) || (segPrevWasFlagArg && segLastNonFlag !== null && (interpBase(segLastNonFlag) !== "" || cmdPrefix.has(lastBase) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segLastNonFlag))) || (segPrev !== null && segPrev.startsWith("-") && segInterpBase !== "") || (segPrev === "run" && (segInterpBase === "bun" || segInterpBase === "deno")) || (segPrev === "task" && segInterpBase === "deno") || (segPrev === "eval" && segInterpBase === "deno");
				// F-1: `cd <dir>` moves segCwd for the rest of the command (across ;/&&), and `python -m <module>` (incl. -m<module>) names a script with no extension to inspect.
				// F-2: command position survives a prefix/env-assignment chain and its intervening flags (`env VAR=1 mutate`, `xargs -0 mutate`, `env -i mutate`): segLastNonFlag still names the prefix/assignment when segPrev is a flag, so a bare PATH script there is probed instead of skipped.
				const wasCmdPos = prevIsCmdish || (segPrevWasFlagArg && segLastNonFlag !== null && (interpBase(segLastNonFlag) !== "" || cmdPrefix.has(lastBase) || segInterpBase !== ""));
				const inInterpCtx = interpBase(segPrev ?? "") !== "" || (segPrev !== null && segPrev.startsWith("-") && segLastNonFlag !== null && interpBase(segLastNonFlag) !== "") || (segPrevWasFlagArg && segLastNonFlag !== null && interpBase(segLastNonFlag) !== "") || (segPrev !== null && segPrev.startsWith("-") && segInterpBase !== "") || (segFlagArgDone && segInterpBase !== "") || (segFlagArgDone && segInterpBase !== "") || (segPrev === "run" && (segInterpBase === "bun" || segInterpBase === "deno")) || (segPrev === "task" && segInterpBase === "deno") || (segPrev === "eval" && segInterpBase === "deno");
				const subFlagCtx = (name: string): boolean => segLastNonFlag === name && segPrev !== null && segPrev !== name && (segPrev.startsWith("-") || segPrevWasFlagArg); // flags between subcommand and target (`deno run --allow-all mutate`, `bun run --silent build`): segPrev is the last flag/its consumed arg while segLastNonFlag still names run/task
				const isBunRunTarget = segInterpBase === "bun" && (segPrev === "run" || subFlagCtx("run"));
				const isDenoTaskTarget = segInterpBase === "deno" && (segPrev === "task" || subFlagCtx("task")); // F-1/F-2: `bun run <name>`/`deno task <name>` dispatch via package.json/deno.json, not a script file named <name>
				const bareTok = decodeShellWord(tok); // F-2: strip backslash escapes in bareTok itself (not only scriptTok) so segPrev stored from it matches loader/flag names (--requir\e, --load\er) in loaderCtx/flagArgHit/unkFlagArg and attached-flag checks, even with no following main token
				const isCdFlag = pendingCd && !cdDashDash && tok !== "-" && bareTok.startsWith("-") && bareTok !== "--";
				const isCdTarget = pendingCd && (cdDashDash || bareTok === "-" || !bareTok.startsWith("-"));
				{ const gapBraces = (gap.match(/\{/g)?.length ?? 0) - (gap.match(/\}/g)?.length ?? 0); const gapParens = (gap.match(/\(/g)?.length ?? 0) - (gap.match(/\)/g)?.length ?? 0); if (funcBodyDepth > 0 && !funcCompound) { if (funcBraceDepth > 0) { funcBraceDepth += gapBraces; if (funcBraceDepth <= 0) { funcBodyDepth = 0; funcBraceDepth = 0; } } else if (funcParenDepth > 0) { funcParenDepth += gapParens; if (funcParenDepth <= 0) { funcBodyDepth = 0; funcParenDepth = 0; } } } if (funcBodyDepth === 0) { const fprefix = s.slice(0, tokMatch.index); const fh = /(?:\bfunction\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*(\{|\(|if|while|until|for|case|select)?\s*$/.exec(fprefix) ?? /\bfunction\s+[A-Za-z_][A-Za-z0-9_]*\s*(\{|\(|if|while|until|for|case|select)?\s*$/.exec(fprefix); if (fh !== null) { const fkind = fh[1] as string | undefined; if (fkind === "{") { funcBodyDepth = 1; funcBraceDepth = Math.max(1, gapBraces); } else if (fkind === "(") { funcBodyDepth = 1; funcParenDepth = Math.max(1, gapParens); } else if (["if", "while", "until", "for", "case", "select"].includes(bareTok)) { funcBodyDepth = 1; funcCompound = true; } } } if (wasCmdPos || prevBase === "then" || prevBase === "else" || prevBase === "do" || prevBase === "if" || prevBase === "while" || prevBase === "until" || prevBase === "elif") { if (bareTok === "then" || bareTok === "do") condDepth += 1; else if (bareTok === "elif") condDepth = Math.max(0, condDepth - 1); else if (bareTok === "else") { if (condDepth === 0) condDepth = 1; } else if (bareTok === "fi" || bareTok === "done" || bareTok === "esac") condDepth = Math.max(0, condDepth - 1); else if (bareTok === "case") condDepth += 1; } if (funcCompound && (bareTok === "fi" || bareTok === "done" || bareTok === "esac") && condDepth === 0) { funcBodyDepth = 0; funcCompound = false; } }
				const cdConditional = segConditional || condDepth > 0 || funcBodyDepth > 0; // F-3: a cd/pushd/env-C under an unevaluated &&/|| guard, inside an if/while/for/case body, or inside a (possibly never-invoked) function definition does not unconditionally move the host cwd to its resolved target, so it latches unknown below instead of setting a known segCwd/shellSegCwd
				const isPushTarget = pendingPushd && !bareTok.startsWith("-") && !bareTok.startsWith("+"); // F-2: the token after pushd is its directory argument (consumed like a cd target below, but latched unknown), never a ran script
				const isModuleTarget = expectModule && !bareTok.startsWith("-");
				let scriptTok = bareTok; // F-3 (round+1): bareTok already joined backslash-newline continuations and unescaped once (the host-shell spelling), so derive scriptTok directly instead of unescaping a second time, which turned an escaped backslash (`./mut\\ate.sh` -> file `./mut\ate.sh`) into `./mutate.sh` and skipped/wrongly judged the script that ran
				{ const srcCtx = prevBase === "." || prevBase === "source" || lastBase === "." || lastBase === "source"; if (srcCtx && !bareTok.startsWith("-") && (scriptTok.includes("$") || scriptTok.startsWith("~"))) shellStateUntracked = true; }
				{ if (prevBase === "eval") { const sm = /^\s*(?:\.|source)\s+("[^"]*"|'[^']*'|[^\s;&|]+)/.exec(bareTok); if (sm !== null) { const sp0 = decodeShellWord(sm[1] as string); if (sp0.includes("$") || sp0.startsWith("~") || sp0.startsWith("-")) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } else { try { const sp = resolve(segCwd, sp0); const sst = statSync(sp); if (!sst.isFile() || sst.size > 262144) throw new Error("unreadable sourced file"); recordPersistentShellEnv(readFileSync(sp, "utf8"), 1); } catch { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } } } } } // F-2: a quoted eval payload token (ev''al '. ./evil.sh', decoded prevBase eval) sources its file host-side in segCwd, so read+record that file here (latch when unreadable); the recordPersistentShellEnv eval branch alone never resolved the in-payload `. file` to contents // F-3: a sourced target built from $VAR/~ cannot be read plugin-side, so latch untracked now instead of only on the existsSync-skip path below
				{ const isDenoTestBench = segInterpBase === "deno" && (bareTok === "test" || bareTok === "bench") && segPrev !== null && (interpBase(segPrev) === "deno" || segPrev === "deno" || (segLastNonFlag !== null && interpBase(segLastNonFlag) === "deno" && (segPrev.startsWith("-") || segPrevWasFlagArg))); if (isDenoTestBench) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } } // F-1: deno test/bench discover+execute test/bench files in segCwd host-side (no deno.json needed, no script-file token), so fail closed at the test/bench token like bun test instead of existsSync-skipping segCwd/test
				{ const loaderEnvHit = (nm: string, v: string): boolean => v.length > 0 && (/^(?:(?:LD_|DYLD_)\w*|HOME|PS[0124]|XDG_CONFIG_HOME|PROMPT_COMMAND|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PYTHONBREAKPOINT|NODE_PATH|RUBYLIB|PERL5LIB|PERLLIB|LUA_PATH|LUA_CPATH|LUA_INIT(?:_5_[0-9]+)?|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|ZDOTDIR|PHPRC|PHP_INI_SCAN_DIR)$/.test(nm) || (nm === "NODE_OPTIONS" ? /--(?:import|require|loader|experimental-loader)/.test(v) : nm === "RUBYOPT" ? /(?:^|\s)-[A-Za-z0-9]*[erS]|--require/.test(v) : nm === "PERL5OPT" ? /(?:^|\s)-[A-Za-z0-9]*[MmIeES]/.test(v) : false)); const am = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/.exec(bareTok); if (am && loaderEnvHit(am[1] as string, am[2] as string)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } if (am && ((am[1] as string) === "PROMPT_COMMAND" || /^PS[0124]$/.test(am[1] as string)) && (am[2] as string).length > 0) shellStateUntracked = true; // F-5: PS0/PS1/PS2 prompt expansion runs command substitution like PROMPT_COMMAND, so latch untracked on inline assignment too if (am && (am[1] as string) === "CDPATH" && (am[2] as string).length > 0) { shellStateUntracked = true; shellCwdUnknown = true; shellCwdLatchedDuringCall = true; shellCwdLatchVersion += 1; } { const trapRest = bareTok === "trap" && wasCmdPos ? s.slice(tokMatch.index + tok.length).split(/[;&|\n]/)[0] ?? "" : prevBase === "eval" && /(?:^|[\s;&|])(?:builtin\s+|command\s+)?trap(?=\s|$)/.test(bareTok) ? bareTok : null; if (trapRest !== null && /\S/.test(trapRest) && !/^\s*(?:-[A-Za-z]+\s+)*(?:-p|-l)\b/.test(trapRest) && !/^\s*trap\s+(?:''|"")(?:\s|$)/.test(trapRest) && !/^\s*(?:''|"")(?:\s|$)/.test(trapRest)) { forgetStatLessSkim(); shellStateUntracked = true; } } /* F-3/F-4 (round+3): an inline CDPATH assignment (incl. a cd prefix) latches like a recorded one, and a trap token (or an eval payload token beginning with trap) installs a persistent hook whose quoted payload must fail closed now, not only on a later token */ // F-2: an inline/prefix PROMPT_COMMAND assignment in this segment latches untracked state for the following tokens of the same call too, not only later calls { if (unrecordedHostLoaderEnv()) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } } { if (shellEnvLoaderEvicted || shellEnvEvicted || shellStateUntracked) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } } // F-2: any override eviction latches per-token too, so a victim archived after the flood-before-archive gap is evicted on the next token of any spelling, not only tokens reaching expandShellPath // F-2: untracked persistent state (eval/source/indirect) may shadow any later token, so fail closed per token like an evicted loader for (const [nm2, v2] of shellEnvOverrides) if (((v2 === null && isLoaderEnvName(nm2)) || (v2 !== null && loaderEnvHit(nm2, v2))) && (/^(?:LD_|DYLD_)/.test(nm2) || nm2 === "PROMPT_COMMAND" || /^PS[0124]$/.test(nm2) || interpBase(bareTok) !== "" || ((nm2 === "JAVA_TOOL_OPTIONS" || nm2 === "JDK_JAVA_OPTIONS" || nm2 === "_JAVA_OPTIONS") && /^(?:java(?:[-_.]?[0-9][0-9.]*)?|javac|jshell)$/i.test(bareTok.slice(Math.max(bareTok.lastIndexOf("/"), bareTok.lastIndexOf("\\")) + 1))))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } } // F-2: a persisted loader override recorded via recordPersistentShellEnv (sourced/eval replay, where no inline token tainted) executes host-side at this interpreter/startup token (bash -i sources $HOME/.bashrc, PS1 expands at prompt, fish sources $XDG_CONFIG_HOME/fish/config.fish), so latch script taint like the inline loaderEnvHit branch or a stat-less victim archived afterwards is stamped scriptTainted=false and served under its pin after a detached child rewrites it // F-6: persisted LD_/DYLD_ loader env is checked on every token (it hijacks any dynamic executable, incl. a trusted-PATH cat//usr/bin/cat that otherwise skips inspection) and persisted JAVA_* on java/javac/jshell tokens (java is not in interpBase); other persisted loader env still only on its interpreter token // F-4: loader/startup env assignments (LD_PRELOAD/PYTHONPATH-family any non-empty value, NODE_OPTIONS/RUBYOPT/PERL5OPT loader patterns; this call, via env/prefix, or persisted in shellEnvOverrides from an earlier call) load+execute payloads before the main script is judged - even when the main token is nonexistent and skipped - so fail closed for stat-less entries
				const substSegPre = (() => { const upto = s.slice(0, tokMatch.index); const cut = Math.max(upto.lastIndexOf(";"), upto.lastIndexOf("|"), upto.lastIndexOf("&"), upto.lastIndexOf("\n")); return upto.slice(cut + 1); })(); // F-3 (review): the segment text before this token, for command-substitution detection below
				if (wasCmdPos && /(`|\$\()\s*$/.test(substSegPre)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } // F-3 (review): a backtick/$(...) word in command position (`printf ./mutate.sh`, $(printf ./mutate.sh)) runs the substituted script path host-side, but the token regex excludes backticks/parens so it fragments and the substituted path was existsSync-judged literally (nonexistent) and skipped with no digest/mention eviction/scriptRanTaint latch in either phase — fail closed here like the $VAR script-token branch below
				{ const substOpen = /(`|\$\(|<\s*\(|>\s*\()\s*$/.exec(substSegPre); const tokSubst = tok.replace(/\$'(?:\\.|[^'\\])*'|'(?:[^'\n]*)'/g, ""); if (substOpen !== null || /(`|\$\(|<\s*\(|>\s*\()/.test(tokSubst)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } } // F-2: a substitution opener inside the current token itself (a double-quoted "$(./mutate.sh)"/"`./mutate.sh`" word, where the segment prefix ends with the opening quote, not the opener) executes host-side in argument position too, so test the token (single-quoted spans stripped, where no substitution runs) as well as the segment-prefix tail // F-5: a backtick/$(...) substitution always executes its inner command host-side in any position (command position, after an interpreter, or as a plain argument such as `echo `./mutate.sh``), so fail closed unconditionally instead of only when the preceding word is command-position/an interpreter/absent — otherwise the inner script is treated as a plain argument and skipped uninspected, its mentions are never learned and no script-taint latch is set for a stat-less victim served later under its pin (the transparent-prefix cases `! `printf ./mutate.sh``/empty-quoted-prefix splices from F-2 are subsumed)
				{ const isBunInstall = segInterpBase === "bun" && (bareTok === "install" || bareTok === "i" || bareTok === "test") && (segPrev === "bun" || (segLastNonFlag !== null && interpBase(segLastNonFlag) === "bun" && segPrev !== null && (segPrev.startsWith("-") || segPrevWasFlagArg))); if (isBunInstall) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } } // F-1: bun install runs dependency lifecycle/postinstall scripts host-side with no script-file token to inspect, so fail closed instead of existsSync-skipping "install"; bun test with no file token likewise discovers+executes *.test.* in segCwd host-side, so fail closed at the test token instead of existsSync-skipping segCwd/test
				{ if (segInterpBase === "deno" && !isDenoTaskTarget && !bareTok.startsWith("-") && bareTok !== "run" && bareTok !== "task" && bareTok !== "eval" && (segPrev === "run" || subFlagCtx("run") || segPrev === "deno" || (segLastNonFlag !== null && interpBase(segLastNonFlag) === "deno" && segPrev !== null && (segPrev === "run" || segPrevWasFlagArg || segPrev.startsWith("-"))))) { if (/^(?:npm:|jsr:|https?:|data:|node:|file:)/i.test(scriptTok)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } if (!existsSync(resolve(segCwd, scriptTok))) { let d = segCwd; let found = false; for (let dep = 0; dep < 32 && !found; dep += 1) { if (existsSync(resolve(d, "deno.json")) || existsSync(resolve(d, "deno.jsonc"))) found = true; const par = dirname(d); if (par === d) break; d = par; } if (found) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } } } } // F-2: deno run/<bare> targets may resolve host-side via default deno.json discovery (import map) or npm:/jsr:/https: specifiers with no same-named file here, so a nonexistent target under a discovered config (or a specifier target) fails closed instead of existsSync-skipping
				if (/>>?/.test(gap) && !bareTok.startsWith("-") && scriptTok.length > 0 && (scriptTok.includes("/") || scriptTok.includes("\\") || scriptTok.includes(".") || scriptTok.includes(" ") || scriptTok.includes("$") || /[*?[{]/.test(scriptTok))) { const rawRedirMatch = /^[^\s;|&<>]+/.exec(s.slice(tokMatch.index)); const rawRedir = rawRedirMatch !== null ? decodeShellWord(rawRedirMatch[0]) : scriptTok; // F-5: raw-chunk paths decode through decodeShellWord too ($'...'/"..." lose the leading $ and ANSI-decode) instead of retaining a $-prefixed nonexistent redirection target const hasGlobBrace = /[*?[\]{}]/.test(rawRedir) || /[{*?[]/.test(gap) || /[*?[{]/.test(scriptTok); if (hasGlobBrace) forgetStatLessSkim(); else if (scriptTok.includes("$") || rawRedir.includes("$")) { const expandedRedir = expandShellPath(scriptTok) ?? expandShellPath(rawRedir); if (expandedRedir === null || expandedRedir.includes("$") || /[*?[\]{}]/.test(expandedRedir)) forgetStatLessSkim(); else { forgetStatLessSkim(); forgetSkimMentioned(expandedRedir, segCwd); if (isSkimArchived(expandedRedir, segCwd)) forgetSkim(expandedRedir); } } else { if (tok.includes('"') || tok.includes("'") || scriptTok.includes("$") || scriptTok.startsWith("~")) forgetStatLessSkim(); forgetSkimMentioned(scriptTok, segCwd); if (isSkimArchived(scriptTok, segCwd)) forgetSkim(scriptTok); } }
				let moduleUnresolved = false;
				const inlineModule: string | null = !isModuleTarget && !isCdTarget && inInterpCtx && bareTok.startsWith("-m") && bareTok.length > 2 && !bareTok.startsWith("--") ? bareTok.slice(2) : null;
				if (isPushTarget) { cdUnknown = true; shellCdUnknown = true; pendingPushd = false; } // F-2: pushd <dir> moves the persistent host cwd (and stack) to <dir>, which shellCwd tracking never records, so fail closed in-segment and cross-call instead of seeding later relative scripts at baseRoot where a script existing only in <dir> would existsSync-skip
				else if (isCdTarget) {
					const target = bareTok === "-" ? null : expandShellPath(scriptTok); // F-4: cd - resolves from the HOST shell's OLDPWD, which diverges from plugin process.env.OLDPWD after earlier tracked cds, so fail closed unknown like ~/​$VAR targets instead of setting segCwd/shellSegCwd to a plugin-env directory the host never cd'd to
					const resolvedTarget = target !== null && target.length > 0 ? resolve(segCwd, target) : null; const cdpathRecorded = shellEnvOverrides.has("CDPATH") && (shellEnvOverrides.get("CDPATH") === null || (shellEnvOverrides.get("CDPATH") as string).length > 0); const cdpathHost = typeof process.env.CDPATH === "string" && process.env.CDPATH.length > 0; // F-3: host-profile/process-env CDPATH (never assigned via a bash call, so absent from shellEnvOverrides and the inline segment scan) redirects the same bare relative cd host-side const cdSegPrefix = s.slice(0, tokMatch.index).split(/[;&|\n]/).pop() ?? ""; const cdpathInlineM = [...cdSegPrefix.matchAll(/(?:^|\s)(?:export\s+|declare\s+|local\s+|typeset\s+|readonly\s+)?CDPATH\+?=([^\s;&|]*)/g)].pop(); const cdpathInline = cdpathInlineM !== undefined && (cdpathInlineM[1] as string).length > 0 && (cdpathInlineM[1] as string) !== '""' && (cdpathInlineM[1] as string) !== "''"; const cdpathSensitive = target !== null && !isAbsolute(target) && target !== "." && target !== ".." && !target.startsWith("./") && !target.startsWith("../") && !target.startsWith("~"); /* F-1 (round+3): with CDPATH recorded/inline, a bare relative cd target resolves host-side through CDPATH, not resolve(segCwd,target), so it must latch unknown instead of persisting the plugin-resolved directory */
					// F-9/F-5: a cd target that does not exist (or expands from a shell variable absent in the plugin env) cannot be trusted as segCwd; mark unknown so a following script fails closed instead of being skipped via existsSync.
					if (cdConditional || (cdpathSensitive && (cdpathRecorded || cdpathInline || cdpathHost)) || resolvedTarget === null || !isDirectorySync(resolvedTarget)) { cdUnknown = true; shellCdUnknown = true; } else { if (!cdUnknown || isAbsolute(target as string)) { segCwd = resolvedTarget; cdUnknown = false; } if (!shellCdUnknown || isAbsolute(target as string)) { shellSegCwd = resolvedTarget; shellCdUnknown = false; } } // F-2/F-3: a conditional cd never sets a known cwd, and a relative target resolved from a stale segCwd while already unknown must not launder unknown to that guessed directory (only an absolute target is independent of the unknown base)
					pendingCd = false; cdDashDash = false;
				}
				else if (isCdFlag) {
					// F-9: cd flags (-P/-L/-e, any run of them) keep pendingCd for the real target; --help/--version cd no-where, so cancel instead of treating the next word as the target or the bare-cd home fallback as applying.
					if (bareTok === "--help" || bareTok.startsWith("--version")) pendingCd = false;
				}
				else if (bareTok === "cd" && (wasCmdPos || prevBase === "builtin" || lastBase === "builtin" || prevBase === "command" || lastBase === "command" || (segPrefixBase !== "" && (prevIsCmdish || segPrevWasFlagArg || (segPrev !== null && segPrev.startsWith("-")) || segPrefixBase === "builtin" || segPrefixBase === "command") || prevBase === "then" || prevBase === "else" || prevBase === "do" || prevBase === "if" || prevBase === "while" || prevBase === "until" || lastBase === "then" || lastBase === "else" || lastBase === "do" || lastBase === "if" || lastBase === "while" || lastBase === "until")) pendingCd = true; // F-4: a cd after flags/wrap-args to any command prefix (builtin -x cd, command -v cd, env cd via consumed wrapper arguments) still sets pendingCd from the segment's persistent prefix root, not only when segLastNonFlag survived as builtin/command
				else if (bareTok === "pushd" && (wasCmdPos || prevBase === "builtin" || lastBase === "builtin" || prevBase === "command" || lastBase === "command" || (segPrefixBase !== "" && (prevIsCmdish || segPrevWasFlagArg || (segPrev !== null && segPrev.startsWith("-")) || segPrefixBase === "builtin" || segPrefixBase === "command") || prevBase === "then" || prevBase === "else" || prevBase === "do" || prevBase === "if" || prevBase === "while" || prevBase === "until" || lastBase === "then" || lastBase === "else" || lastBase === "do" || lastBase === "if" || lastBase === "while" || lastBase === "until")) pendingPushd = true; // F-2: pushd in command position (incl. builtin/command-prefixed) consumes its directory target as isPushTarget above
				else if (bareTok === "popd" && (wasCmdPos || prevBase === "builtin" || lastBase === "builtin" || prevBase === "command" || lastBase === "command" || (segPrefixBase !== "" && (prevIsCmdish || segPrevWasFlagArg || (segPrev !== null && segPrev.startsWith("-")) || segPrefixBase === "builtin" || segPrefixBase === "command") || prevBase === "then" || prevBase === "else" || prevBase === "do" || prevBase === "if" || prevBase === "while" || prevBase === "until" || lastBase === "then" || lastBase === "else" || lastBase === "do" || lastBase === "if" || lastBase === "while" || lastBase === "until")) { cdUnknown = true; shellCdUnknown = true; } // F-2: popd moves the persistent host cwd to the stack entry this plugin never tracks, so latch unknown in-segment and cross-call (its -n/+n flags are skipped as flag tokens) instead of leaving shellCwd at the pre-popd directory
				else if (pendingCd && bareTok === "--") cdDashDash = true;
				if (!isCdTarget && inInterpCtx && bareTok === "-m") expectModule = true;
				if (isModuleTarget || inlineModule !== null) {
					const mod = isModuleTarget ? bareTok : (inlineModule as string); // F-5: module targets use the decoded word, not the raw $'...' token
					const rel = mod.replace(/\./g, "/");
					const hit = [`${rel}.py`, `${rel}/__main__.py`, `${rel}/__init__.py`, rel].find((c) => existsSync(resolve(segCwd, c)));
					if (hit !== undefined) scriptTok = hit; else moduleUnresolved = true;
					if (isModuleTarget) expectModule = false;
				}
				// F-2: wrapper arguments (timeout duration, sudo -u user, nice -n 10, env VAR=val) are consumed here: never inspected as scripts (even when a same-named file exists in segCwd) and never advance segPrev/segLastNonFlag, so the following token keeps command position.
				{
					const bareBase = bareTok.slice(Math.max(bareTok.lastIndexOf("/"), bareTok.lastIndexOf("\\")) + 1);
					const isEnvAssign = wrapPrefix === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(bareTok);
					const isWrapArg = !isCdTarget && !isModuleTarget && inlineModule === null && (isEnvAssign || envChdirPending || ((wrapFlagPending || (wrapPrefix === "timeout" && timeoutDurPending)) && !bareTok.startsWith("-"))); // F-2: an env -C target (any cluster/order) is consumed as the chdir argument even when it looks like an assignment or starts with -, via explicit envChdirPending rather than segPrev spelling
					if (isWrapArg) { if (segPipeFed && interpBase(bareTok) !== "") { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-3: a pipe-fed interpreter consumed as a wrapper argument (timeout duration position, sudo/env/xargs flag argument) never reaches the bare-interpreter segHasInlineCode latch, so fail closed here for victims archived before and latch taint for victims archived after if (wrapPrefix === "xargs" && segPrev !== null && (/^-[A-Za-z0-9]*I$/.test(segPrev) || /^--(?:r|re|rep|repl|repla|replac|replace)$/.test(segPrev)) && /\{\}|\[\]/.test(gap)) { forgetSkimMentioned(bareTok, segCwd); if (isSkimArchived(bareTok, segCwd)) forgetSkim(bareTok); if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } /* F-1: xargs -I/--replace '{}'/'[]' replace-strings yield no token (the token regex excludes braces/brackets), so the following command is consumed as the -I wrap-flag argument uninspected; fail closed like xargs -a */ if (wrapPrefix === "xargs" && (segPrev === "-a" || segPrev === "--arg-file" || /^--(?:a|ar|arg|arg-|arg-f|arg-fi|arg-fil|arg-file)$/.test(segPrev ?? "") || /^-[A-Za-z0-9]*a$/.test(segPrev ?? "")) { forgetSkimMentioned(bareTok, segCwd); if (isSkimArchived(bareTok, segCwd)) forgetSkim(bareTok); if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-2: xargs -a/--arg-file's separated argument file is read/executed host-side as the command/argument list, so consuming it uninspected left scriptRanTaint clear for later stat-less victims; mention-evict the file itself and latch like a ran script // F-3: GNU xargs getopt_long accepts unambiguous abbreviations of --arg-file (--arg-f ./commands.txt), so every prefix spelling mention-scans+taints like the exact form
if (wrapPrefix === "env" && (/^-[A-Za-z]*S$/.test(segPrev ?? "") || /^--(?:s|sp|spl|spli|split|split-|split-s|split-st|split-str|split-stri|split-strin|split-string)$/.test(segPrev ?? ""))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-1: combined short clusters ending in S (-iS) consume the payload the same way // F-3: env -S/--split-string's separated argument IS the command env runs; consuming it uninspected skipped post-run eviction, so fail closed
						if ((wrapPrefix === "env" || lastBase === "env" || prevBase === "env") && (envChdirPending || segPrev === "--chdir" || (segPrev !== null && (/^--c(?:h(?:d(?:i(?:r)?)?)?)?$/.test(segPrev) || /^-[A-Za-z]*C$/.test(segPrev))))) { const chdirExp = expandShellPath(bareTok); const chdirRes = chdirExp !== null && chdirExp.length > 0 ? resolve(segCwd, chdirExp) : null; if (!cdConditional && chdirRes !== null && isDirectorySync(chdirRes) && (!cdUnknown || isAbsolute(chdirExp as string))) { segCwd = chdirRes; cdUnknown = false; } else cdUnknown = true; // F-2/F-3: a conditional env -C, or a relative one resolved from a stale segCwd while already unknown, must not clear unknown to the guessed directory } envChdirPending = false; // F-5: env -C to an existing file fails host-side leaving cwd unchanged, so acceptance requires a directory here too if (wrapFlagPending) wrapFlagPending = false; else if (wrapPrefix === "timeout") timeoutDurPending = false; prevTokEnd = tokMatch.index + tok.length; continue; } // F-2: consume the chdir target via explicit pending state (any env cluster/order/assignment position), not only segPrev exactly -C/-iC/--chdir
					if (wasCmdPos && cmdPrefix.has(bareBase)) { wrapPrefix = bareBase; segPrefixBase = bareBase; timeoutDurPending = bareBase === "timeout"; wrapFlagPending = false; } // F-4: record the segment prefix root persistently (survives flags/wrap-args) for later cd detection
					else if (wrapPrefix && bareTok.startsWith("-") && !bareTok.includes("=")) { const fl = bareTok; if (WRAP_FLAG_ARGS[wrapPrefix]?.has(fl) || (wrapPrefix === "env" && (/^-[A-Za-z]*S$/.test(fl) || /^-[A-Za-z]*C$/.test(fl))) || (wrapPrefix === "xargs" && (/^-[A-Za-z0-9]*a$/.test(fl) || /^--(?:a|ar|arg|arg-|arg-f|arg-fi|arg-fil|arg-file)$/.test(fl)) || (wrapPrefix === "env" && /^--(?:s|sp|spl|spli|split|split-|split-s|split-st|split-str|split-stri|split-strin|split-string)$/.test(fl))) wrapFlagPending = true; } { const envCtx2 = wrapPrefix === "env" || lastBase === "env" || prevBase === "env"; const parseEnvCluster = (t: string): string | null => { if (!envCtx2 || !/^-[A-Za-z0-9]+$/.test(t) || t.startsWith("--")) return null; for (let ci = 1; ci < t.length; ci += 1) { const cl = t[ci] as string; if (cl === "u" || cl === "S") return null; if (cl === "C") { const rest = t.slice(ci + 1); if (rest.length > 0) return rest.startsWith("=") ? rest.slice(1) : rest; envChdirPending = true; return null; } } return null; }; const longChdir = envCtx2 ? /^--c(?:h(?:d(?:i(?:r)?)?)?)?(?:=(.*))?$/.exec(bareTok) : null; if (longChdir !== null && longChdir[1] === undefined && bareTok !== "" && !bareTok.includes("=")) envChdirPending = true; const clusterAttached = parseEnvCluster(bareTok); const chdirAttached = envCtx2 ? (bareTok.startsWith("--chdir=") ? bareTok.slice(8) : longChdir !== null && longChdir[1] !== undefined ? (longChdir[1] as string) : clusterAttached) : null; if (chdirAttached !== null && chdirAttached.length > 0) { const chdirExp2 = expandShellPath(chdirAttached); const chdirRes2 = chdirExp2 !== null && chdirExp2.length > 0 ? resolve(segCwd, chdirExp2) : null; if (!cdConditional && chdirRes2 !== null && isDirectorySync(chdirRes2) && (!cdUnknown || isAbsolute(chdirExp2 as string))) { segCwd = chdirRes2; cdUnknown = false; } else cdUnknown = true; // F-2/F-3/F-5: attached env -C/--chdir likewise requires a directory, an unconditional segment, and (for a relative target) a known base cwd } else if (chdirAttached !== null) cdUnknown = true; } // F-5: attached env -C/--chdir to an existing file likewise requires a directory // F-2: env chdir in any spelling moves segCwd immediately (separated via envChdirPending for -iC/--chdir-after-assignments/abbreviated --chd, attached via -C=/--chdir=/cluster rest with optional =), not only -[i0]*C/--chdir exact forms, so a following ./mutate.sh resolves in the chdir target instead of existsSync-skipping at baseRoot // F-1: combined env cluster ending in S (-iS) takes the following payload as its argument
					if (wrapPrefix === "xargs" && (/^--(?:a|ar|arg|arg-|arg-f|arg-fi|arg-fil|arg-file)=/.test(bareTok) || (/^-[A-Za-z0-9]*a\S/.test(bareTok) && bareTok !== "-a"))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-2: attached --arg-file=<file>/-a<file> carries the executed file inside the flag token, skipped as a flag below, so latch like the separated form
					if ((wrapPrefix === "env" || prevBase === "env" || lastBase === "env") && (/^--(?:s|sp|spl|spli|split|split-|split-s|split-st|split-str|split-stri|split-strin|split-string)=/.test(bareTok) || /^-[A-Za-z]*S[^\s]/.test(bareTok))) // F-2: prev/last env also counts (wrapPrefix is lost when env was not in clean command position, e.g. after '('), and this attached-S branch latches taint like the separated form so a later-archived stat-less victim is not stamped untainted { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-1: attached combined cluster (-iS<cmd>, -S<cmd>) carries the payload inside the flag token // F-3: attached --split-string=<cmd>/-S<cmd> carries the command inside the flag token, skipped as a flag below
					if (((segInterpBase === "node" || segInterpBase === "bun") && /^--(?:import|require)=/.test(bareTok)) || (segInterpBase === "node" && /^--(?:loader|experimental-loader)=/.test(bareTok)) || (segInterpBase === "bun" && /^--(?:preload|loader|experimental-loader|config)=/.test(bareTok)) || (segInterpBase === "ruby" && /^--r(?:e(?:q(?:u(?:i(?:r)?)?)?)?)?=/.test(bareTok)) || (segInterpBase === "deno" && /^--(?:import-map|config|env-file)=/.test(bareTok)) || ((segInterpBase === "bash" || segInterpBase === "sh" || segInterpBase === "zsh") && /^--(?:r|rc|rcf|rcfi|rcfil|rcfile|i|in|ini|init|init-|init-f|init-fi|init-fil|init-file)=/.test(bareTok)) || (segInterpBase === "php" && /^--(?:d|de|def|defi|defin|define|p|ph|php|php-|php-i|php-in|php-ini)=/.test(bareTok)) || ((segInterpBase === "pwsh" || segInterpBase === "powershell") && /^-{1,2}(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|e|command|comman|comma|comm|com|co|c)[=:]/i.test(bareTok)) || (segInterpBase === "fish" && (/^--(?:i|in|ini|init|init-|init-c|init-co|init-com|init-comm|init-comma|init-comman|init-command|c|co|com|comm|comma|comman|command)(?:[=:]|$)/.test(bareTok) || /^-[A-Za-z]*C/.test(bareTok)))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } if (((segInterpBase === "pwsh" || segInterpBase === "powershell") && /^-{1,2}f(?:i(?:l(?:e)?)?)?[=:]|^--f(?:i(?:l(?:e)?)?)?[=:]?/i.test(bareTok) && /[=:]/.test(bareTok))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-5: pwsh/powershell attached -File=<script>/-File:<script> executes the attached script inside the dash token // F-1: PowerShell prefix-matches parameter names, so every unambiguous prefix spelling (-F/-Fi/-Fil, attached with = or :) carries the script likewise and must latch like the exact -File form // F-3: attached long loader/config forms (bun --config= loads a bunfig whose preload executes inside the dash token, deno --import-map=/--config=, bash --rcfile=, php --define=) carry the loaded file/directive inside the dash token, skipped as a flag below // F-4: attached --import=<file>/--require=<file> loads+executes the file inside the flag token, skipped as a flag below
					if (segInterpBase !== "" && bareTok.startsWith("-") && !bareTok.startsWith("--") && bareTok.length > 2) { const modLetters: Record<string, string> = { lua: "le", perl: "MmrIedE", ruby: "rMmIe", node: "re", bun: "re", python: "X", php: "dcfr", deno: "r" }; const letters = modLetters[segInterpBase] ?? ""; if (letters.length > 0 && bareTok.slice(1).split("").some((ch) => letters.includes(ch))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-1: an attached module flag (lua -l<mod> etc.) executes at startup like its separated form, so latch taint here too or a stat-less victim archived afterwards is stamped scriptTainted=false and served under its hash pin after the module's detached child mutates it // F-3: scan every letter of a combined short cluster (not only the first captured letter), so -xr<file>/ruby -I<path>/perl -I<path>/php -d<k=v>/python -X<opt>/perl -d<mod> attached loaders fail closed wherever the module letter sits in the cluster } // F-3: attached module-loading flags (ruby -rpayload, perl -Mpayload, lua -lpayload, node -rpayload) carry the loaded file inside the dash token, which is skipped as a flag below, so fail closed here
				}
				{ const lnBase = segLastNonFlag !== null ? interpBase(segLastNonFlag) : ""; const loaderCtx = segInterpBase === "node" || segInterpBase === "bun" || lnBase === "node" || lnBase === "bun"; const unescPrev = segPrev !== null ? segPrev.replace(/\\[ \t]*\r?\n/g, "").replace(/\\([\s\S])/g, "$1") : null; const rubyCtx = segInterpBase === "ruby" || lnBase === "ruby"; const loaderHitNow = (loaderCtx && (scriptTok === "--loader" || scriptTok === "--experimental-loader" || scriptTok === "--preload" || scriptTok === "--import" || scriptTok === "--require" || unescPrev === "--loader" || unescPrev === "--experimental-loader" || unescPrev === "--preload" || unescPrev === "--import" || unescPrev === "--require")) || (rubyCtx && (/^--r(?:e(?:q(?:u(?:i(?:r)?)?)?)?)?$/.test(scriptTok) || (unescPrev !== null && /^--r(?:e(?:q(?:u(?:i(?:r)?)?)?)?)?$/.test(unescPrev)))); if (loaderHitNow && phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } // F-3: a loader ran host-side, so latch taint like a readable ran script if (loaderCtx && (scriptTok === "--loader" || scriptTok === "--experimental-loader" || scriptTok === "--preload" || scriptTok === "--import" || scriptTok === "--require")) forgetStatLessSkim(); if (loaderCtx && (unescPrev === "--loader" || unescPrev === "--experimental-loader" || unescPrev === "--preload" || unescPrev === "--import" || unescPrev === "--require") && !scriptTok.startsWith("-")) forgetStatLessSkim(); if (rubyCtx && /^--r(?:e(?:q(?:u(?:i(?:r)?)?)?)?)?$/.test(scriptTok)) forgetStatLessSkim(); if (rubyCtx && unescPrev !== null && /^--r(?:e(?:q(?:u(?:i(?:r)?)?)?)?)?$/.test(unescPrev) && !scriptTok.startsWith("-")) forgetStatLessSkim(); // F-4: ruby prefix-matches long options, so abbreviated --require spellings (e.g. --requir) latch like the exact form } // F-2: ruby --require's separated long-form argument is loaded+executed host-side like node --loader, incl. with no following main token // F-4: separated loader/preload specifiers (incl. bare specifiers resolved via node_modules) are imported host-side before any main script is judged, so fail closed at the flag and at its argument even when the main token is nonexistent and skipped, and even if segInterpBase was cleared
				{ const unkSegRest = s.slice(tokMatch.index + tok.length).split(/[;|&\n]/)[0] ?? ""; const unkFlagArg = !isCdTarget && !isModuleTarget && inlineModule === null && segInterpBase !== "" && !segFlagArgDone && segPrev !== null && segPrev.startsWith("-") && !segPrev.includes("=") && !bareTok.startsWith("-") && !(INTERP_FLAG_ARGS[segInterpBase]?.has(segPrev)) && !(segPrev.length > 2 && !segPrev.startsWith("--") && INTERP_FLAG_ARGS[segInterpBase]?.has(`-${segPrev[segPrev.length - 1]}`)) && unkSegRest.split(/\s+/).some((t) => t.length > 0 && !t.startsWith("-") && !t.includes("=") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)); if (unkFlagArg) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } shellStateUntracked = true; forgetStatLessSkim(); } // F-2: an unenumerated separated flag's argument may be a host-side loader specifier (incl. with a nonexistent main existsSync-skipped later), so latch script taint like loaderHitNow/enumerated flagArgHit loaders and set shellStateUntracked so the post-phase flush latches too, or a stat-less victim archived afterwards is stamped scriptTainted=false // F-4: an unknown separated flag in interpreter context with a following main token: its argument may be a host-side loader specifier, so fail closed instead of existsSync-skipping it and the main uninspected { const curInterp = interpBase(bareTok); const flagArgHit = !isCdTarget && !isModuleTarget && inlineModule === null && segInterpBase !== "" && !segFlagArgDone && segPrev !== null && (segPrev.startsWith("-") || (segInterpBase === "deno" && segPrev === "eval")) && !segPrev.includes("=") && !bareTok.startsWith("-") && ((segInterpBase === "deno" && segPrev === "eval") || ((segInterpBase === "pwsh" || segInterpBase === "powershell") && /^-{1,2}(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|e|command|comman|comma|comm|com|co|c)$/i.test(segPrev)) || ((segInterpBase === "pwsh" || segInterpBase === "powershell") && /^-{1,2}f(?:i(?:l(?:e)?)?)?$/i.test(segPrev ?? "")) || INTERP_FLAG_ARGS[segInterpBase]?.has(segPrev) || ((segInterpBase === "bash" || segInterpBase === "sh" || segInterpBase === "zsh") && /^--(?:r|rc|rcf|rcfi|rcfil|rcfile|i|in|ini|init|init-|init-f|init-fi|init-fil|init-file)$/.test(segPrev ?? "")) || (segInterpBase === "php" && /^--(?:d|de|def|defi|defin|define|p|ph|php|php-|php-i|php-in|php-ini)$/.test(segPrev ?? "")) || (segPrev.length > 2 && !segPrev.startsWith("--") && INTERP_FLAG_ARGS[segInterpBase]?.has(`-${segPrev[segPrev.length - 1]}`)) || ((segInterpBase === "bash" || segInterpBase === "sh" || segInterpBase === "zsh") && /^-[A-Za-z]*[oO]$/.test(segPrev))); if (flagArgHit) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } if (((segInterpBase === "node" || segInterpBase === "bun") && (segPrev === "--test" || segPrev === "--import" || segPrev === "--require" || segPrev === "--loader" || segPrev === "--experimental-loader" || segPrev === "--preload" || segPrev === "-r" || segPrev === "-p" || segPrev === "--print")) || (segInterpBase === "lua" && segPrev === "-l") || ((segInterpBase === "perl" || segInterpBase === "ruby") && (segPrev === "-M" || segPrev === "-m" || segPrev === "-r" || segPrev === "-I" || segPrev === "-S")) || (segInterpBase === "ruby" && segPrev === "--require") || (segInterpBase === "perl" && (segPrev === "-d" || segPrev === "-E")) || (segInterpBase === "python" && segPrev === "-X") || (segInterpBase === "php" && (segPrev === "-d" || segPrev === "-c" || segPrev === "--run" || /^--(?:d|de|def|defi|defin|define|p|ph|php|php-|php-i|php-in|php-ini)$/.test(segPrev ?? ""))) || (segInterpBase === "fish" && /^--(?:i|in|ini|init|init-|init-c|init-co|init-com|init-comm|init-comma|init-comman|init-command|c|co|com|comm|comma|comman|command)$/.test(segPrev ?? "")) || ((segInterpBase === "pwsh" || segInterpBase === "powershell") && (/^-{1,2}(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|e|command|comman|comma|comm|com|co|c)$/i.test(segPrev) || /^-{1,2}f(?:i(?:l(?:e)?)?)?$/i.test(segPrev))) || (segInterpBase === "bun" && segPrev === "--config") || (segInterpBase === "deno" && segPrev === "eval") || (segInterpBase === "deno" && (segPrev === "--import-map" || segPrev === "--config" || segPrev === "--env-file")) || ((segInterpBase === "bash" || segInterpBase === "sh" || segInterpBase === "zsh") && /^--(?:r|rc|rcf|rcfi|rcfil|rcfile|i|in|ini|init|init-|init-f|init-fi|init-fil|init-file)$/.test(segPrev ?? "")) || (segPrev !== null && segPrev.length > 2 && !segPrev.startsWith("--") && (((segInterpBase === "node" || segInterpBase === "bun") && (segPrev.endsWith("r") || segPrev.endsWith("p"))) || (segInterpBase === "lua" && segPrev.endsWith("l")) || (segInterpBase === "perl" && (segPrev.endsWith("M") || segPrev.endsWith("m") || segPrev.endsWith("r") || segPrev.endsWith("I") || segPrev.endsWith("d") || segPrev.endsWith("E"))) || (segInterpBase === "ruby" && (segPrev.endsWith("r") || segPrev.endsWith("m") || segPrev.endsWith("M") || segPrev.endsWith("I"))) || (segInterpBase === "python" && segPrev.endsWith("X")) || (segInterpBase === "php" && (segPrev.endsWith("d") || segPrev.endsWith("c")))))) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } // F-3: separated python -X, ruby/perl -I (load path), perl -d, php -d/-c directives, bun --config (separated form, incl. with no following main token), deno --import-map/--config/--env-file and bash --rcfile/--init-file (incl. clusters ending in those letters) load/resolve code host-side, so their separated arguments fail closed like node --import/--require // F-4: node/bun --import/--require's separated argument is loaded+executed by the host; consuming it as a flag arg skipped inspection/post-run eviction, so fail closed // F-3: lua -l, perl/ruby -M/-m/-r (incl. combined clusters ending in those letters) separated module args load+execute likewise, so fail closed for every module-loading flag in INTERP_FLAG_ARGS, not only node/bun --import/--require
 forgetStatLessSkim(); segFlagArgDone = true; segPrevWasFlagArg = true; prevTokEnd = tokMatch.index + tok.length; continue; } // F-4: every consumed separated flag argument in interpreter context fails closed, not only the enumerated loader flags above if (curInterp !== "") segInterpBase = curInterp; else if (!bareTok.startsWith("-") && !(((segInterpBase === "bun" || segInterpBase === "deno") && bareTok === "run") || (segInterpBase === "deno" && (bareTok === "eval" || bareTok === "task")))) segInterpBase = ""; }
				// F-1: a prefix's flag argument must not overwrite segLastNonFlag, or the following script loses command position and skips inspection.
				{ const prevBeforeUpd = segPrev; const wasFlagArg = !bareTok.startsWith("-") && prevBeforeUpd !== null && prevBeforeUpd.startsWith("-") && segLastNonFlag !== null && (interpBase(segLastNonFlag) !== "" || cmdPrefix.has(lastBase) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segLastNonFlag)); segPrev = bareTok; segPrevWasFlagArg = wasFlagArg; segFlagArgDone = false; if (!bareTok.startsWith("-") && !(prevBeforeUpd !== null && (cmdPrefix.has(prevBase) || (prevBeforeUpd.startsWith("-") && segLastNonFlag !== null && (cmdPrefix.has(lastBase) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segLastNonFlag) || interpBase(segLastNonFlag) !== ""))))) segLastNonFlag = bareTok; }
				prevTokEnd = tokMatch.index + tok.length;
				// F-1: candidates are listed-extension scripts, extensionless/PATH scripts (./mutate, sub/mutate, an interpreter's extensionless argument, a bare command existing in segCwd) and python -m modules; an unresolvable module fails closed for stat-less entries instead of skipping inspection.
				if (isCdTarget || isPushTarget) continue; // F-2: a pushd directory argument is consumed like a cd target, never judged as a ran script (its unknown latch above already failed closed)
				if (moduleUnresolved) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a python -m module ran host-side, so latch taint like a readable ran script
				if (!ranScript && !isModuleTarget && inlineModule === null) { if ((cdUnknown || segFlagArgDone || segPrevWasFlagArg || segInterpBase !== "") && (/\.(sh|py|js|jsx|ts|tsx|mjs|cjs|rb|pl|php|lua)$/.test(scriptTok) || scriptTok.includes("/") || scriptTok.includes("\\") || scriptTok.includes("$") || scriptTok.startsWith("~") || scriptTok.includes(" "))) forgetStatLessSkim(); continue; } // F-6: a ~-prefixed token in interpreter/flag context is a ran script host-side, so fail closed here too instead of continuing past it uninspected
				if (!isModuleTarget && inlineModule === null) {
					if (tok.startsWith("-")) continue;
					const extOk = /\.(sh|py|js|jsx|ts|tsx|mjs|cjs|rb|pl|php|lua)$/.test(scriptTok);
					const slashOk = scriptTok.includes("/") || scriptTok.includes("\\");
					if (!extOk && !slashOk && !inInterpCtx && prevBase !== "." && prevBase !== "source") {
						if (!wasCmdPos) continue;
						if (cdUnknown) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a bare ran script under an unknown cwd ran host-side, so latch taint like a readable ran script
						if (existsSync(resolve(segCwd, scriptTok))) { /* segCwd-relative script */ }
						else {
							// F-3: a preceding shell PATH assignment (PATH=/tmp/evil:$PATH cat, env PATH=...) redefines resolution ahead of the plugin PATH; search its directories first. An allowlisted basename resolved outside the workspace is only skipped when it lands in a trusted system bin dir — a non-system resolution (e.g. an attacker-placed cat via the shell PATH) falls through to script inspection below (pre-run digest + post-run mention/stat-less eviction) instead of being skipped uninspected.
							// F-3: scan the whole command prefix (an `export PATH=...;` in an earlier segment persists in the same shell), allow a quote before PATH= (`env "PATH=..."`) and a quoted value, and expand PATH/HOME/leading-~ per entry; any other $VAR is unresolved and fails closed below instead of falling back to the plugin PATH.
							const shellPrefix = s.slice(0, tokMatch.index);
							const shellDepth = new Int32Array(shellPrefix.length + 1); { let dpth = 0; let inS = false; let inD = false; for (let ci = 0; ci < shellPrefix.length; ci += 1) { shellDepth[ci] = dpth; const ch = shellPrefix[ci] as string; if (inS) { if (ch === "'") inS = false; continue; } if (inD) { if (ch === '"') inD = false; else if (ch === "\\") { shellDepth[ci + 1] = dpth; ci += 1; } continue; } if (ch === "'") inS = true; else if (ch === '"') inD = true; else if (ch === "\\") { shellDepth[ci + 1] = dpth; ci += 1; } else if (ch === "(") dpth += 1; else if (ch === ")") dpth = Math.max(0, dpth - 1); } shellDepth[shellPrefix.length] = dpth; } // F-4: paren depth per prefix position, so a PATH assignment inside a closed subshell no longer resolves tokens after its `)`
							const shellPathVals = [...shellPrefix.matchAll(/(?:^|[\s&;|"'`(=])PATH=("[^"]*"|'[^']*'|[^\s"'`;|&]+)/g)].filter((m) => { const pIdx = m.index + m[0].indexOf("PATH="); const mDepth = shellDepth[pIdx] ?? 0; for (let ci = pIdx; ci < shellPrefix.length; ci += 1) if ((shellDepth[ci] ?? 0) < mDepth) return false; return true; }); // F-4: only assignments whose (sub)shell scope still encloses this token (depth never dropped below the assignment's depth since it) may resolve it; a closed subshell's PATH= is excluded and resolution falls back to recorded outer PATH or fail-closed below
							let shellResolved: string | null = null;
							let shellPathUnresolved = false;
							if (shellPathVals.length > 0) {
								const rawPathVal = (shellPathVals[shellPathVals.length - 1] as RegExpExecArray)[1]!.replace(/^["']|["']$/g, "");
								const inlineAssignedHere = new Set([...s.slice(0, tokMatch.index).matchAll(/(?:^|[\s&;|"'`(=])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/g)].map((m) => m[1] as string)); const homeVal = shellEnvOverrides.get("HOME") ?? ""; const recordedPath = shellEnvOverrides.has("PATH") ? shellEnvOverrides.get("PATH") : undefined;
								const expandedPath = rawPathVal.replace(/\$\{PATH\}|\$PATH/g, recordedPath ?? "").replace(/\$\{HOME\}|\$HOME/g, homeVal).replace(/(^|:)~(?=\/|$|:)/g, (_m: string, pre: string) => `${pre}${homeVal}`); // No plugin process.env.PATH/HOME fallback: only recorded host-shell provenance may expand a shell PATH value.
								// F-4: any $HOME/${HOME}/~ in a shell PATH value is unresolved here regardless of in-command assignments: the host shell's HOME may diverge from the plugin env (profile/persistent shell), so plugin-side expansion to a trusted bin proves nothing about host resolution.
								if (expandedPath.includes("$") || /\$\{?HOME\}?/.test(rawPathVal) || /(^|:)~[^:\s]*/.test(rawPathVal) || (/\$\{?PATH\}?/.test(rawPathVal) && (recordedPath === undefined || recordedPath === null))) shellPathUnresolved = true; // $PATH with no recorded host PATH provenance fails closed instead of falling back to plugin process.env.PATH.
								else for (const dirEnt of expandedPath.split(":")) { const cand = resolve(dirEnt.length === 0 ? segCwd : resolve(segCwd, dirEnt), scriptTok); if (existsSync(cand)) { shellResolved = cand; break; } }
							}
							if (shellPathVals.length === 0 && shellEnvOverrides.has("PATH")) { const pv = shellEnvOverrides.get("PATH"); if (pv === null || pv === undefined || pv.includes("$") || /(^|:)~/.test(pv)) shellPathUnresolved = true; else for (const dirEnt of pv.split(":")) { const cand = resolve(dirEnt.length === 0 ? segCwd : resolve(segCwd, dirEnt), scriptTok); if (existsSync(cand)) { shellResolved = cand; break; } } }
							if (shellPathUnresolved) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-2: the host resolves the evil/unresolved-$ PATH binary and runs it unseen (it may spawn a detached mutator), so latch taint like the fnShadowed/!allowlisted, inline-code, loader, bun/deno and unreadable-script branches or a stat-less victim archived afterwards is stamped scriptTainted=false and served stale under expectedHash after the detached child mutates it naming no token
							const resolvedOnPath = shellResolved ?? resolveOnPath(scriptTok, segCwd);
							const underWorkspace = resolvedOnPath !== null && [segCwd, baseRoot].some((root) => resolvedOnPath === root || resolvedOnPath.startsWith(root.endsWith("/") ? root : `${root}/`));
							// F-2/F-3: logical segment after the token: join backslash-newline continuations (incl. backslash+blank+newline) and do not split on separators/newlines inside quotes or escaped, so a --pre/-exec/--output flag on a continued or quoted following line cannot evade the exclusions.
							const segRestAfterTok = (() => { let out = ""; let inS = false; let inD = false; for (let ci = tokMatch.index + tok.length; ci < s.length; ci += 1) { const ch = s[ci] as string; if (inS) { if (ch === "'") inS = false; else out += ch; continue; } if (ch === "\\" && !inD) { let cj = ci + 1; while (cj < s.length && (s[cj] === " " || s[cj] === "\t")) cj += 1; if (s[cj] === "\n" || (s[cj] === "\r" && s[cj + 1] === "\n")) { ci = cj + (s[cj] === "\r" ? 1 : 0); continue; } if (ci + 1 < s.length) { out += s[ci + 1]; ci += 1; } continue; } if (inD) { if (ch === '"') inD = false; else if (ch === "\\" && ci + 1 < s.length && '"$`\\\n'.includes(s[ci + 1] as string)) { if (s[ci + 1] !== "\n") out += s[ci + 1]; ci += 1; } else out += ch; continue; } if (ch === "'") { inS = true; continue; } if (ch === '"') { inD = true; continue; } if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") break; out += ch; } return out; })(); // splice adjacent shell word parts (quotes/backslash-escapes removed) so --pr''e, --pr\e, -ex''ec, --out''put match the exclusions below as the shell passes them
							let allowlisted = /^(ls|cat|grep|egrep|fgrep|rg|echo|printf|pwd|head|tail|wc|stat|file|du|df|tree|which|type|true|false|test|basename|dirname|realpath|readlink|printenv)$/.test(scriptTok) || interpBase(scriptTok) !== "" || cmdPrefix.has(scriptTok) || (scriptTok === "find" && !/-(exec|execdir|delete|ok|okdir|fprintf|fprint0|fprint|fls)(?![A-Za-z])/.test(segRestAfterTok));
							if (scriptTok === "tree" && /(?:^|[\s"'`(=])(?:--o(?:u(?:t(?:p(?:u(?:t)?)?)?)?)?(?:\s|=|$|["'])|-[A-Za-z]*o)/.test(segRestAfterTok)) allowlisted = false; // F-3: GNU tree parses long options with getopt_long, which accepts unambiguous abbreviations of --output (--o/--out/--outp/…), so every prefix abbreviation of --output takes the same exclusion as the exact form
							// F-2: a $-word after rg/find/tree may expand (in the host shell) to --pre/--pager/-exec/--output (or a short -o value) even when no contiguous spelling appears here, so any $ disqualifies the allowlist and fails closed instead of the trusted-bin skip.
							if ((scriptTok === "rg" || scriptTok === "find" || scriptTok === "tree" || interpBase(scriptTok) === "node" || interpBase(scriptTok) === "bun") && (segRestAfterTok.includes("$") || segRestAfterTok.split(/\s+/).some((t) => /[*?[{]/.test(t) && /^[-*?\[{]/.test(t)))) allowlisted = false; // F-2: any glob/brace word that could expand to a dash flag (first char -, *, ?, [ or {: *, -e*, --p*, [-]-exec, {-exec,x}) disqualifies the trusted-bin skip, not only fragments themselves starting with - after brace reconstruction, since a pre-created file matching the glob expands host-side to -exec/--pre/--pager/--output
							if (scriptTok === "find" && (segRestAfterTok.includes("`") || segRestAfterTok.split(/\s+/).some((t) => { if (!/[*?[{]/.test(t)) return false; if (/^--?[^\s]*[*?[]/.test(t)) return true; const pre = t.split("{")[0] ?? ""; const suf = t.includes("}") ? t.slice(t.lastIndexOf("}") + 1) : ""; const cands: string[] = [t.replace(/^[({[]+/, "")]; for (const bm of t.matchAll(/\{([^}]*)\}/g)) for (const alt of (bm[1] as string).split(",")) cands.push(`${pre}${alt}${suf}`); return cands.some((f) => f.startsWith("-")); }))) allowlisted = false; // F-4: a glob/brace token after find (e.g. -e* expanding host-side to a pre-created -exec file, {-exec,./evil.sh}) can expand to a dangerous flag the literal -(exec|...) regex never sees, so disqualify the find allowlist like rg's brace/glob handling and fail closed below
							// F-2/F-5: `rg --pre <script>` runs a preprocessor and `--pager <cmd>` runs a pager command; neither is in command position, so exclude both (quoted or =-joined forms included) from the allowlist so they fail closed instead of skipping inspection/digest/post-run eviction.
							if (scriptTok === "rg" && (/(?:^|[\s"'`(=])(?:--pre|--pager)(?:\s|=|$|["'])/.test(segRestAfterTok) || segRestAfterTok.split(/[\s,{}()\[\]]+/).some((t) => t === "--pre" || t === "--pager" || t.startsWith("--pre=") || t.startsWith("--pager=")) || /\{[^}]*,[^}]*\}/.test(segRestAfterTok) || segRestAfterTok.includes("`") || segRestAfterTok.split(/\s+/).some((t) => /^--?[^\s]*[*?[]/.test(t)) || segRestAfterTok.split(/\s+/).some((tok) => { const pre = tok.split("{")[0] ?? ""; const suf = tok.includes("}") ? tok.slice(tok.lastIndexOf("}") + 1) : ""; const cands: string[] = [tok.replace(/^[({[]+/, "")]; for (const bm of tok.matchAll(/\{([^}]*)\}/g)) for (const alt of (bm[1] as string).split(",")) cands.push(`${pre}${alt}${suf}`); return cands.some((f) => (f.startsWith("-") && /[*?[]/.test(f)) || f === "--pre" || f === "--pager" || f.startsWith("--pre=") || f.startsWith("--pager=") || (/^--?[A-Za-z]*$/.test(f) && f.length >= 3 && ("--pre".startsWith(f) || "--pager".startsWith(f)))); }))) allowlisted = false; // F-2: brace-expansion candidates are reconstructed (prefix+alt+suffix per {..} group, so {--pre,./evil.sh}, --{pre,pager} and --p{re,ager} all expand to --pre/--pager) and command substitution (backtick) may produce --pre/--pager; any such candidate or flag glob disqualifies the rg trusted-bin skip // F-2: brace expansion ({--pre,./evil.sh}, --{pre,pager}) and glob (--p* matching a --pre file) hide the flag from boundary tests and the splicer, so token fragments, brace pairs, and flag globs all disqualify the rg allowlist
							// F-2: RIPGREP_CONFIG_PATH (prefix assignment in this command, or recorded from an earlier standalone/export assignment) can supply a --pre/--pager that never appears as a token here, so its presence disqualifies the rg allowlist/trusted-bin skip.
							const fnShadowed = shellFunctions.has(scriptTok) || shellFunctionsOverflow || shellPrefix.includes(`${scriptTok}()`) || shellPrefix.includes(`function ${scriptTok}`) || hostProfileFunctionShadow(scriptTok); if (fnShadowed) allowlisted = false; // F-3: record the shadow so the !allowlisted branch below can latch taint (the function body ran host-side but is never inspected) // F-4: a shell function defined in an earlier (or earlier-segment) call shadows the PATH binary host-side, so the name must not take the trusted-bin skip // F-5 (review): a host-profile (rc-file) function/alias definition likewise shadows it though never recorded from a bash call
							if (shellStateUntracked) allowlisted = false; // F-2: untracked eval/source/indirect persistent state may shadow this name host-side, so it must not take the trusted-bin skip
							if (scriptTok === "rg") allowlisted = false; // F-3: rg auto-loads a default per-user config (XDG/HOME) when RIPGREP_CONFIG_PATH is unset and host config provenance is never known here, so that config could supply --pre/--pager with no token present; fail closed for every rg instead of only when RIPGREP_CONFIG_PATH is recorded/inline
							const trustedSystemBin = shellResolved !== null && ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/sbin", "/sbin"].some((d) => shellResolved === d || shellResolved.startsWith(`${d}/`));
							// F-2: a plugin-PATH hit is not proof of the host shell's resolution (its profile/persistent-shell PATH may differ), so only a shell-PATH resolution in a system bin dir may skip uninspected; a shell PATH that resolved nowhere, or a name resolving nowhere, fails closed, and a plugin-only allowlisted hit falls through to inspection below.
							if ((shellPathVals.length > 0 || shellEnvOverrides.has("PATH")) && shellResolved === null) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-2 (round+1): plugin-side resolution can diverge from host-shell resolution here (e.g. a ~user PATH entry the (^|:)~(?=/|$|:) check misses: host bash expands it to that user's directory ahead of any later system entry while plugin-side misses it or lands on the trusted system binary), so the unseen attacker binary may spawn a detached mutator; latch script taint for every allowlisted name like the shellPathUnresolved branch above, not only rg, or a stat-less victim archived afterwards is stamped scriptTainted=false and served under its hash pin after the mutator rewrites it
							// F-4/F-5: an allowlisted command carrying a redirection may write its target, so it must not skip inspection via a trusted/plugin-resolved binary: fall through to the script-read block (post-run forgetStatLessSkim). Read-only allowlisted uses keep the skip.
							const segRest = s.slice(tokMatch.index).replace(/\\\r?\n/g, "").split(/[;|&\n]/)[0] ?? "";
							const segHasRedir = />/.test(segRest);
							// F-6: an allowlisted interpreter (bash/python/node/...) carrying a script argument must fall through to the same inspection/digest/post-run eviction as other script runs, even with no redirection in the segment; a bare interpreter flag-only invocation keeps the skip.
							const segShellStdin = (interpBase(scriptTok) === "bash" || interpBase(scriptTok) === "sh" || interpBase(scriptTok) === "zsh") && (() => { let skipNext = false; for (const t of segRestAfterTok.split(/\s+/)) { if (!t) continue; if (skipNext) { skipNext = false; continue; } if (t === "--") continue; if (!t.startsWith("-")) return false; if (/^-[A-Za-z]*o$/.test(t)) { skipNext = true; continue; } if (/^-[A-Za-z]*s$/.test(t)) return true; } return false; })(); // F-2: a shell -s token (incl. clusters/-o arg before it) puts the shell in stdin-code mode, so the following word is $0/$@, not a script file
							const segHasScriptArg = interpBase(scriptTok) !== "" && !segShellStdin && segRest.slice(scriptTok.length).split(/[\s"'`]+/).some((t) => t.length > 0 && !t.startsWith("-") && !t.includes("="));
							const segInteractiveShell = (() => { const ib = interpBase(scriptTok); if (ib !== "bash" && ib !== "sh" && ib !== "zsh" && ib !== "fish" && ib !== "pwsh" && ib !== "powershell" && ib !== "python" && ib !== "bun" && ib !== "php" && ib !== "ruby" && ib !== "perl" && ib !== "lua" && ib !== "node" && ib !== "deno") return false; if (ib === "python" || ib === "bun" || ib === "php" || ib === "ruby" || ib === "perl" || ib === "lua" || ib === "node" || ib === "deno") { /* F-1/F-2: a bare python (no script/-m/-c main, flags like -u allowed) imports sitecustomize/usercustomize at site startup host-side, and a bare bun (no subcommand/script main) auto-discovers bunfig.toml and executes its preload at startup, so both are startup code like bare fish/zsh when no main token follows (separated flag arguments such as python -W/-X or bun --cwd <dir> are not mains); a main token is judged as the ran script/inline code instead */ /* F-2/F-3 (review): bare php (no script/-r/-d/loader main, incl. php --/php -v) loads php.ini/auto_prepend_file at startup host-side and bare ruby (no -r/-e/script main, incl. trailing --) loads ~/.rubyrc/default gems/RUBYOPT-style startup code host-side, so both are bare startup code like python/bun and must latch script taint instead of taking the trusted-system-bin skip unlatched (with no PHPRC/PHP_INI_SCAN_DIR or RUBYOPT recorded, neither scriptRanTaint nor hadShellShadow latches otherwise, so a stat-less victim archived afterwards is stamped clean and served under its hash pin after a detached startup payload mutates it) */ /* F-1 (review): bare flag-only perl (sitecustomize/PERL5LIB at startup, perl -v incl.), lua (LUA_INIT/LUA_PATH at startup), node (NODE_OPTIONS preloads at startup, node --input-type=module with no script/-c/-e/pipe/heredoc token incl.) and deno (config/env discovery at startup, bare deno/deno -- incl.) load host-profile startup code host-side with no main token, so they are bare startup like python/bun/php/ruby and must latch script taint instead of taking the trusted-system-bin skip unlatched, or a stat-less victim archived afterwards is served under its pin after a detached startup payload mutates it */ const sepArgFlags = ib === "python" ? new Set(["-W", "-X", "--check-hash-based-pycs"]) : ib === "php" ? new Set(["-d", "-c", "-r", "--define", "--php-ini", "--run"]) : ib === "ruby" ? new Set(["-e", "-I", "-r", "-m", "-W", "-S", "--require", "--enable", "--disable", "--external-encoding", "--internal-encoding"]) : ib === "perl" ? new Set(["-e", "-E", "-I", "-M", "-m", "-d", "-F"]) : ib === "lua" ? new Set(["-e", "-l"]) : ib === "node" ? new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "--input-type", "--test"]) : ib === "deno" ? new Set(["--config", "--import-map", "--env-file", "--log-level", "--seed", "--cert", "--location", "--v8-flags"]) : new Set(["--cwd", "--config", "--preload", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "--input-type"]); const restToks = segRestAfterTok.split(/\s+/).filter((t) => t.length > 0); let skipNext = false; for (let ti = 0; ti < restToks.length; ti += 1) { const t = restToks[ti] as string; if (skipNext) { skipNext = false; continue; } if (t === "--") return true; /* F-2: trailing -- (python3 --/bun --, incl. wrapper-prefixed env/timeout/sudo python3 --) is still a bare no-script startup (CPython imports sitecustomize/usercustomize at site init, bun loads bunfig preload before stdin/REPL), so it must latch like bare python3/bun instead of taking the trusted-bin skip; -- with a following token was already treated as startup */ if (/^[0-9]*[<>]/.test(t)) { if (/^[0-9]*[<>]+$/.test(t)) skipNext = true; continue; } if (!t.startsWith("-") && !t.includes("=")) return false; if (t.includes("=") || !t.startsWith("-")) continue; if (sepArgFlags.has(t)) { skipNext = true; continue; } if (ib === "python" && t.length > 2 && !t.startsWith("--") && /[WX]$/.test(t)) skipNext = true; if (ib === "ruby" && t.length > 2 && !t.startsWith("--") && /[erImWS]$/.test(t)) skipNext = true; if (ib === "php" && t.length > 2 && !t.startsWith("--") && /[dcr]$/.test(t)) skipNext = true; if (ib === "perl" && t.length > 2 && !t.startsWith("--") && /[IMmeEd]$/.test(t)) skipNext = true; if (ib === "lua" && t.length > 2 && !t.startsWith("--") && /[el]$/.test(t)) skipNext = true; if (ib === "node" && t.length > 2 && !t.startsWith("--") && /[epr]$/.test(t)) skipNext = true; } return true; } if (ib === "bash" || ib === "sh") return true; /* F-2: non-interactive bash sources $BASH_ENV (interactive sh/dash sources $ENV) host-side at startup before any script argument is opened, and host BASH_ENV/ENV provenance is never recorded in shellEnvOverrides/hadShellShadow, so every bash/sh form incl. script-arg forms (bash missing.sh, bash -v missing.sh) is startup code and must latch/evict at the interpreter token instead of existsSync-skipping the missing script unlatched */ if (ib === "fish" || ib === "pwsh" || ib === "powershell" || ib === "zsh") return true; /* F-3: zsh sources $ZDOTDIR/.zshenv even for script-arg forms and pwsh/powershell load $PROFILE (incl. -File forms) host-side before the script argument is opened, and fish sources its config at startup likewise, with host provenance never recorded in shellEnvOverrides/hadShellShadow, so every fish/pwsh/powershell/zsh form incl. script-arg forms (zsh missing.sh, fish missing.fish, pwsh -File missing.ps1) is startup code and must latch/evict at the interpreter token instead of falling through to the -i/-l loop and existsSync-skipping the missing script unlatched under a recorded trusted PATH */ // F-2: bare sh (incl. flag-only sh -v/--version, no script arg) loads ENV/startup state host-side like bare bash/fish/zsh, so it is startup code and must latch taint instead of taking the trusted-system-bin skip unlatched let seen = false; for (const t of segRestAfterTok.split(/\s+/)) { if (t.length === 0) continue; if (t === "--") break; if (t.startsWith("+")) { if (/^\+[A-Za-z]*i/.test(t)) seen = false; continue; } if (!t.startsWith("-")) break; if (/^--int(?:e(?:r(?:a(?:c(?:t(?:i(?:v(?:e)?)?)?)?)?)?)?)?(?:=|$)/.test(t) || /^--l(?:o(?:g(?:i(?:n)?)?)?)?(?:=|$)/.test(t) || /^--log(?:-|=)/.test(t) || /^-[A-Za-z]*[il][A-Za-z]*$/.test(t)) seen = true; } return seen; })(); // F-3: a bare interactive/login shell (bash -i/-l, sh -i, zsh -i, fish with no script arg) sources the default rc/profile host-side even with no env redirect, so it is startup code like inline code and must not take the trusted-bin skip unlatched // F-2: GNU getopt_long accepts unambiguous prefixes (--int... for --interactive, where --i/--in stay ambiguous with --init-file, and any --l/--lo/--log... prefix of --login), so match those spellings like the rcfile abbreviations, not only the exact long forms // F-3: bare pwsh/powershell (no -Command/-File/script arg) loads $PROFILE host-side like bare fish loads its config, so it too must not take the trusted-bin skip unlatched // F-1: bare zsh (even non-interactive, no script arg) unconditionally sources $ZDOTDIR/.zshenv host-side, so it too is startup code and must latch like bare fish/pwsh instead of taking the trusted-bin skip
const segBunStartup = interpBase(scriptTok) === "bun" && (() => { const mainTok = segRestAfterTok.split(/\s+/).filter((t) => t.length > 0 && !t.startsWith("-")).find((t) => !["run", "test", "install", "build", "x", "exec", "init", "create", "add", "remove", "update", "link"].includes(t)); if (mainTok === undefined || !(/\.[A-Za-z0-9]+$/.test(mainTok) || mainTok.includes("/") || mainTok.includes("\\"))) return false; if (!existsSync(resolve(segCwd, mainTok))) return true; for (let d = segCwd, i = 0; i < 32; i += 1) { if (existsSync(join(d, "bunfig.toml"))) return true; const p = dirname(d); if (p === d) break; d = p; } return false; })(); // F-3 (review): bun auto-discovers bunfig.toml and executes its preload before opening the entry, so a file-like entry that is missing at segCwd (or any entry with a bunfig in scope) is startup code even though no --config/--preload token names it
const segHasInlineCode = interpBase(scriptTok) !== "" && (segRestAfterTok.includes("$") || segRestAfterTok.includes("`") || segRestAfterTok.split(/\s+/).some((t) => /^-\w*[cep]\b/.test(t) || /^-[A-Za-z]*[cep](?:=|$)/.test(t) || t === "--eval" || t.startsWith("--eval=") || t === "--print" || t.startsWith("--print=") || t === "--run" || t.startsWith("--run=") || /^-{1,2}(?:encoded)?command(?:[=:]|$)/i.test(t) || (interpBase(scriptTok) === "deno" && t === "eval") || ((interpBase(scriptTok) === "node" || interpBase(scriptTok) === "bun") && couldExpandToTestFlag(t)) || (interpBase(scriptTok) === "perl" && /^-[A-Za-z]*E(?:[^A-Za-z]|$)/.test(t)) || t === "-") || (segShellStdin || (segPipeFed && !segHasScriptArg) || segInteractiveShell || segBunStartup)); // F-2: a pipe-fed bare interpreter (echo <code> | python3, cat payload | bash) executes its stdin as code host-side with no -c/-e/-stdin/heredoc token in its own segment, so it is inline code too when it carries no script argument (a script argument is judged as the ran script below instead) // F-1: a $-flag/code (e.g. python3 -$X '<code>' with X=c, where both following tokens start with '-' so segHasScriptArg is false) or a -c/-e/--eval/stdin payload is inline code, so the trusted-bin/allowlist skips below must fail closed instead of silently continuing (the code token is never judged as a script file)
							// F-4: plugin-PATH-only resolution (shellResolved null, no recorded PATH) is not proof of host resolution, so fail closed for stat-less entries instead of skipping/inspecting the wrong (plugin-side) binary.
							// F-5: an interpreter token with a script argument must not wipe stat-less entries itself (e.g. `bash missing.sh`): the script token is judged next, and a nonexistent script cannot have run or mutated anything (line ~862 continue). Skip only the interpreter token here.
							if (allowlisted && shellResolved === null && shellPathVals.length === 0 && !shellEnvOverrides.has("PATH")) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } if (segHasInlineCode || !(interpBase(scriptTok) !== "" && segHasScriptArg)) forgetStatLessSkim(); continue; } // F-4: host profile/persistent-shell PATH invisible here may resolve the bare name to an attacker binary spawning a detached mutator, so latch script taint for stat-less victims archived afterwards, not only forgetStatLessSkim for entries archived already
							if (allowlisted && segHasInlineCode) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-1: inline code under a recorded/trusted PATH must evict stat-less entries here, never reach the trusted-bin skip below // F-2: latch taint here too (not only via the inlineHit pre-scan, which cannot see pipe-fed stdin code) so a stat-less victim archived afterwards is stamped tainted
							else if (allowlisted && segPipeFed && !segHasScriptArg && cmdPrefix.has(scriptTok)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a pipe-fed wrapper prefix (env/timeout/sudo/xargs/...) ahead of a bare interpreter must not take the trustedSystemBin/plugin-only continues below unlatched: the wrapped interpreter reads its program from the pipe stdin host-side (or is consumed as a wrap argument and never judged), so latch taint for later victims and evict earlier ones at the wrapper token itself
							else if (allowlisted && resolvedOnPath !== null && !underWorkspace && shellResolved !== null && !trustedSystemBin) scriptTok = resolvedOnPath;
							else if (allowlisted && resolvedOnPath !== null && !underWorkspace && shellResolved !== null && trustedSystemBin && !segHasRedir && !segHasScriptArg) continue; // Plugin-PATH-only resolution (shellResolved null, no recorded shell PATH) is not proof of host-shell resolution: fall through to script inspection and the post-run forgetStatLessSkim below instead of skipping uninspected.
							else if (allowlisted && resolvedOnPath !== null && !underWorkspace) scriptTok = resolvedOnPath;
							else if (underWorkspace || !allowlisted) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-2: every under-workspace/non-allowlisted binary here ran host-side unseen (incl. a find -exec/-execdir payload disallowed via the find exclusion and any other non-allowlisted PATH binary), so latch taint unconditionally or a stat-less victim archived afterwards is stamped clean and served under its hash pin after a detached child mutates it // F-3: a recorded shell function shadowing this name ran host-side (body never inspected), so latch taint here like a ran script or a victim archived after this call is stamped untainted and served stale under its pin
							else if (resolvedOnPath === null) { forgetStatLessSkim(); continue; }
							else continue;
						}
					}
				}
				// F-4: an over-long script token is judged only after canonicalization/existsSync below; a nonexistent long token must not wipe the archive.
				// Bound synchronous script reads (F-5): dedupe tokens and cap distinct script opens like forgetSkimMentioned's 1024-token bound; overflow fails closed.
				// F-3: dedupe by canonical path, not raw spelling, so aliases (x.sh, ./x.sh, /abs/x.sh, a/../x.sh) open/read/scan once per call; the cross-call cache below covers later bash calls.
				// F-3: canonicalize through the bounded token cache (never a fresh realpath per distinct token) and inspect at most 8 distinct scripts per bash call (the cross-call cache size); beyond that fails closed instead of paying per-token canonicalization + reads.
				if (cdUnknown) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a ran script under an unknown cwd ran host-side, so latch taint like a readable ran script
				if (cwdOmitted && seededShellCwd === null && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(scriptTok)) { const pwdAlt2 = process.env.PWD; const pwdProves = typeof pwdAlt2 === "string" && pwdAlt2.length > 0 && isAbsolute(pwdAlt2) && resolve(pwdAlt2) !== segCwd && existsSync(resolve(pwdAlt2, scriptTok)); if (!pwdProves) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } clearSkimArchive(); setSkimWorkspaceRoot(baseRoot); continue; } } // F-2 (review): host omitted cwd and no recorded cd proves it, so a relative script judged against the skimWorkspaceRoot() fallback may be a decoy/missing while the true script in the real cwd runs uninspected; its mentions/detached mutations are unknown, so fail closed for every entry (stat-pinned included, which would otherwise revalidate against the fallback-root file) instead of existsSync-judging at the wrong root. A script existing only at the visible PWD is still inspected there below (F-6).
				// F-5: a script token built from a shell variable absent in the plugin env cannot be resolved; fail closed instead of existsSync-skipping it.
				if (scriptTok.includes("$") || scriptTok.startsWith("~") || scriptTok.includes("`") || scriptTok.includes("$(") || substSegPre.includes("`") || substSegPre.includes("$(")) { // F-6: // F-3 (review): a backtick/$(...) segment prefix (e.g. bash `printf ./mutate.sh`) likewise cannot be resolved plugin-side, so fail closed here instead of existsSync-skipping the fragmented substituted path ~/mutate.sh and python3 ~/mutate.py expand ~ host-side, but expandShellPath rejects ~ as unrecorded-HOME provenance, so fail closed here like $VAR tokens instead of canonTok resolving to nonexistent segCwd/~/... and existsSync-skipping the ran script with no digest/scan/stat-less eviction
					const expanded = expandShellPath(scriptTok);
					if (expanded === null || scriptTok.includes("`") || scriptTok.includes("$(") || substSegPre.includes("`") || substSegPre.includes("$(")) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a $VAR/~ script ran host-side, so latch taint like a readable ran script // F-3 (review): $(...) expansion above leaves the spelling unresolved-but-non-null, so backtick/$(...) tokens must latch here too instead of falling through to the existsSync skip
					scriptTok = expanded;
				}
				{ const trimmedScriptTok = scriptTok.trim(); if (trimmedScriptTok !== scriptTok && trimmedScriptTok.length > 0 && (trimmedScriptTok.includes("/") || trimmedScriptTok.includes("\\") || /\.(sh|py|js|jsx|ts|tsx|mjs|cjs|rb|pl|php|lua)$/.test(trimmedScriptTok))) { forgetStatLessSkim(); scriptTok = trimmedScriptTok; } } // F-2: a quoted here-string payload token retains its leading space/newline (' ./mutate.sh'), which the host strips when parsing stdin code but canonicalSkimPath kept literally, so the token never existed and was skipped uninspected; trim it (fail-closed) so the real script is judged
				{ const rawChunk = /^[^\s;|&<>]+/.exec(s.slice(tokMatch.index))?.[0] ?? scriptTok; const unquotedRaw = rawChunk.replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|"(?:\\.|[^"\\])*"|'(?:[^']*)'|\\./g, " "); if (/[*?[{]/.test(rawChunk) || /[*?[{]/.test(scriptTok) || /[*?[{]/.test(unquotedRaw)) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); continue; } // F-3: a glob/brace script ran host-side, so latch taint like a readable ran script // F-4: test the raw chunk and the judged token as written, quoted/escaped glob chars included (a second parsing layer/host word context can still expand them and quote removal here must not hide them), not only the quote/$VAR-stripped unquotedRaw, and scriptTok covers a quoted chunk the whitespace-bounded rawChunk truncates } // F-1: an unquoted glob/brace script token (./x*.sh, ./{a,b}.sh, ./[xy].sh) expands host-side to the matched script(s), but canonicalizes literally here, never exists, and was skipped with no pre-run digest and no stat-less eviction in either phase; the raw chunk (not the bracket-fragmented scriptTok) is tested with quotes/escapes/$VARs removed, and a hit fails closed in both phases
				if ((isBunRunTarget || isDenoTaskTarget) && !scriptTok.includes("$")) { const cfgNames = isBunRunTarget ? ["package.json"] : ["deno.json", "deno.jsonc"]; const taskName = scriptTok; let cfgDir = segCwd; if (isBunRunTarget) { const segPrefix = (s.slice(0, tokMatch.index).split(/[;&|\n]+/).pop() ?? ""); const cwdM = /--cwd(?:=|\s+)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'`;|&]+))/.exec(segPrefix); if (cwdM !== null) { const cwdRaw = (cwdM[1] ?? cwdM[2] ?? cwdM[3] ?? ""); const cwdExp = cwdRaw.includes("$") ? expandShellPath(cwdRaw) : cwdRaw; if (cwdExp === null) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } // F-3: the host expands the unresolved $VAR and runs the task in that directory unseen, so latch taint or a stat-less victim archived afterwards is stamped scriptTainted=false and served under expectedHash after a detached child mutates it cfgDir = resolve(segCwd, cwdExp); } } // F-7: bun --cwd=<dir>/--cwd <dir> (attached form is skipped as a dash flag) repoints the package.json lookup host-side, so search from that directory, not only segCwd let cfgHit: string | null = null; let cfgFailed = false; for (let depth = 0; depth < 32 && cfgHit === null && !cfgFailed; depth += 1) { for (const cn of cfgNames) { const cfgPath = resolve(cfgDir, cn); if (!existsSync(cfgPath)) continue; try { const cfgFd = openSync(cfgPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK); let cfgText = ""; try { const cfgSt = fstatSync(cfgFd); if (!cfgSt.isFile()) throw new Error("not a regular file"); const cfgBuf = Buffer.alloc(Math.min(cfgSt.size, 262_144)); let cfgFilled = 0; while (cfgFilled < cfgBuf.length) { const cfgN = readSync(cfgFd, cfgBuf, cfgFilled, cfgBuf.length - cfgFilled, null); if (cfgN <= 0) break; cfgFilled += cfgN; } if (cfgFilled < cfgBuf.length) throw new Error("short config read"); cfgText = cfgBuf.subarray(0, cfgFilled).toString("utf8"); } finally { closeSync(cfgFd); } const cfg = JSON.parse(cfgText) as Record<string, unknown>; // F-4: bounded fd read capped at 262144 bytes before any read (mirroring the script read below), never a whole-file readFileSync sliced afterwards, so a huge config in a searched parent cannot hang/OOM this synchronous path const table = (isBunRunTarget ? cfg.scripts : cfg.tasks) as Record<string, unknown> | undefined; const entry = table !== undefined && table !== null && typeof table === "object" ? table[taskName] : undefined; const cmd = typeof entry === "string" ? entry : entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>).command : undefined; if (typeof cmd === "string" && cmd.length > 0) { cfgHit = cfgPath; break; } } catch { cfgFailed = true; break; } } const parent = dirname(cfgDir); if (parent === cfgDir) break; cfgDir = parent; } if (cfgFailed) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); prevTokEnd = tokMatch.index + tok.length; continue; } // F-1: the host follows the symlinked/unreadable/past-bound config and executes the task unseen, so latch taint or a stat-less victim archived afterwards is stamped scriptTainted=false and served under expectedHash after a detached child mutates it if (cfgHit !== null) scriptTok = cfgHit; else if (!existsSync(resolve(segCwd, scriptTok))) continue; } // F-1/F-2: bun run/deno task dispatch through package.json/deno.json: judge that config as the ran script (pre-run digest + post-run forgetStatLessSkim below); an undefined name with no same-named file runs nothing host-side and is skipped, a same-named existing file falls through as before
				let canonTok = cachedCanonicalSkimPath(scriptTok, segCwd);
				if (seenScriptToks.has(canonTok)) continue;
				// F-4: the 8-script cap is enforced below only for tokens that exist host-side
				// F-6: a script token that does not exist cannot have run or mutated anything. // F-4: nonexistent tokens are not added to seenScriptToks (added below, after the existsSync check), so they cannot exhaust the 8-distinct-script cap and overflow-break at the first real script
				if (!existsSync(canonTok)) { if (prevBase === "." || prevBase === "source" || lastBase === "." || lastBase === "source") shellStateUntracked = true; // F-3: sourcing context can also be the segment's last non-flag token (e.g. after source -p <path>), not only the immediately previous token // F-2: a sourced path plugin-side-unresolvable may still persist host-side definitions; latch untracked instead of recording nothing
				{ const pwdAlt = process.env.PWD; if (typeof pwdAlt === "string" && pwdAlt.length > 0 && isAbsolute(pwdAlt) && resolve(pwdAlt) !== segCwd && existsSync(resolve(pwdAlt, scriptTok))) canonTok = cachedCanonicalSkimPath(scriptTok, pwdAlt); else { if (interpBase(prevBase) !== "" || segInterpBase !== "" || seededShellCwd === null) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } forgetStatLessSkim(); } const hadPreRunDigest = preRunScriptDigests.has(canonTok); preRunScriptDigests.delete(canonTok); if (hadPreRunDigest && phase !== "pre") { forgetSkim(canonTok); forgetStatLessSkim(); markUntrustedScript(canonTok); noteSkimScriptRan(); scriptRanTaint = true; } continue; } } } // F-3: a script recorded pre-run that deleted itself during the run is a self-rewriter (like a digest mismatch), never silently dropped. // F-3: self-deletion proves the script ran and may have spawned a detached mutator, so taint stat-less entries archived afterwards like a readable ran script // F-4/F-6 (review): a missing-at-seed entry under an interpreter (host PATH shim/startup ran before the missing main was opened, incl. the plugin-only-PATH suppress-forget branch) or with no recorded cd proving the seed cwd (initial host cwd may diverge; a script existing only at the visible PWD is inspected there above) fails closed instead of existsSync-skipping unlatched
				if (seenScriptToks.size >= 8) { forgetStatLessSkim(); if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } scriptTokOverflow = true; break; } seenScriptToks.add(canonTok); // F-4: cap/add only for existing tokens; overflow at a real script taints like a ran script // F-3: do NOT wipe every stat-less entry here: a script evicts only the paths its mention sets name (below, plus overflow fail-closed inside forgetSkimByMentionSets); stat-less entries for unmentioned paths survive under their expectedHash pin.
				if (scriptTok.length > 1024) { preRunScriptDigests.delete(canonTok); forgetSkim(canonTok); forgetStatLessSkim(); if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } continue; }
				try {
					// Bounded fd read (F-1/F-4), mirroring readSkimSpan: O_NONBLOCK+fstat reject FIFO/device names instead of blocking; the buffer is capped before any read (never a whole-file read sliced afterwards), and a script larger than the scan bound fails closed (a target mentioned past the bound cannot be inspected).
					if (constants.O_NONBLOCK === undefined) throw new Error("O_NONBLOCK unavailable");
					const fd = openSync(canonTok, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
					try {
						const st = fstatSync(fd);
						if (!st.isFile()) throw new Error("not a regular file");
						const scriptFp = `${st.mtimeMs}:${st.size}:${st.dev}:${st.ino}`;
						if (st.size > scriptReadBudget) {
							// F-7: an oversize (or budget-exhausted by a preceding script) script is never scanned, so its target mentions are unknown; fail closed for stat-less entries like an unreadable script.
							if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; }
							preRunScriptDigests.delete(canonTok);
							forgetSkim(canonTok);
							forgetStatLessSkim();
						} else {
							const buf = Buffer.alloc(Math.min(st.size, scriptReadBudget));
							let filled = 0;
							while (filled < buf.length) {
								const n = readSync(fd, buf, filled, buf.length - filled, null);
								if (n <= 0) break;
								filled += n;
							}
							scriptReadBudget -= filled;
							if (filled < st.size) { preRunScriptDigests.delete(canonTok); forgetSkim(canonTok); forgetStatLessSkim(); throw new Error("short script read"); }
							const scriptText = buf.subarray(0, filled).toString("utf8");
							if (prevBase === "." || prevBase === "source" || lastBase === "." || lastBase === "source") recordPersistentShellEnv(scriptText, 1); // F-3: depth 1 marks this as a replayed (sourced) payload, so a cd/pushd/popd inside it latches shellStateUntracked/shellCwdUnknown above instead of only recording env/functions // F-3: same extended sourcing context as the nonexistent-target latch above // F-2: a sourced file persists in the host shell (unlike an executed script), so record its function/env definitions for later calls
							const digestNow = `${scriptFp}:${createHash("sha256").update(scriptText).digest("hex")}`;
							if (phase === "pre") setPreRunScriptDigest(canonTok, digestNow);
							else {
								const preD = preRunScriptDigests.get(canonTok);
								if (preD !== undefined) {
									preRunScriptDigests.delete(canonTok);
									if (preD !== digestNow) { forgetStatLessSkim(); markUntrustedScript(canonTok); }
								}
							}
							if (untrustedScripts.has(canonTok)) forgetStatLessSkim();
							// F-2: a readable script that ran may build its target at runtime (concatenation/chr/join/env) or spawn a detached child mutating after the scans, producing no mention token and no digest mismatch; fail closed for stat-less entries on every post-run of an inspected script, digest match or not (stat-pinned entries still only evict by mention below and revalidate at span time).
							if (phase !== "pre") { forgetStatLessSkim(); noteSkimScriptRan(); scriptRanTaint = true; } // F-4: a detached child of this script may outlive the post-phase and mutate a victim archived stat-less afterwards, so taint later stat-less entries for the rest of the session // F-3/F-4: unreadable, oversize and self-deleted scripts above reach the same detached-child conclusion, so their branches taint identically instead of leaving scriptTainted=false for victims archived afterwards
							// F-4: a cached scan is reused only on an exact fingerprint AND text match; a same-size/same-mtime edit (fp collision) still falls through to a fresh scan via the text comparison, and a changed fingerprint rescans even if the read text were equal.
							// F-6: the fingerprint keys the scriptTextCache reuse/populate below instead of being voided.
							const mentions = cachedScriptMentions(canonTok, scriptFp, scriptText) ?? skimMentionSets(scriptText, segCwd);
							rememberScriptMentions(canonTok, scriptFp, scriptText, mentions);
							forgetSkimByMentionSets(mentions.canonical, mentions.basenames, mentions.overflow);
							// F-4: a script that ran evicts only the paths its mention sets name (above); stat-less entries for unmentioned paths survive, since readSkimSpan serves them only under an exact expectedHash pin while the path stays unresolved.
						}
					} finally {
						closeSync(fd);
					}
				} catch {
					preRunScriptDigests.delete(canonTok);
					// F-8: an unreadable/execute-only script cannot be inspected post-hoc, so its mutation targets are unknown; fail closed for stat-less entries (stat-pinned entries revalidate at span time).
					if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; }
					forgetSkim(canonTok);
					forgetStatLessSkim();
				}
			}
			// F-4: flush trailing assignment segments only after every token of this string was judged, for later calls.
			recordPersistentShellEnv(s.slice(envRecordedEnd));
			if (pendingCd || pendingPushd) { cdUnknown = true; shellCdUnknown = true; } // F-2: trailing bare/flag-only cd (cd, cd -P, cd --) or pushd (pushd, pushd +1/-n) at end of input moves the host cwd with no following token/segment to flush it above, so latch unknown before the post-phase persist below instead of seeding later calls at baseRoot where a script existing only in the pushed/home directory would existsSync-skip uninspected
			if (scriptTokOverflow) { if (phase !== "pre") { noteSkimScriptRan(); scriptRanTaint = true; } shellStateUntracked = true; shellCdUnknown = true; shellCwdLatchedDuringCall = true; if (cwdStack[0] !== undefined) cwdStack[0].shellUnknown = true; } // F-5: the 9th-script break ends the token loop for a single-string command with no next token to convert the overflow, so a cd after it in the unseen remainder must latch unknown here instead of persisting the stale cwd with unknown=false
			if (phase !== "pre") { const outerShell = cwdStack[0]; shellCwd = outerShell !== undefined ? outerShell.shellCwd : shellSegCwd; shellCwdUnknown = outerShell !== undefined ? (outerShell.shellUnknown || shellCwdLatchedDuringCall) : (shellCdUnknown || shellCwdLatchedDuringCall); if (shellCwdLatchedDuringCall) startupCwdProvenanceUnknown = false; // F-56: a mid-call cd latch is definitive, so a later proven-roots inventory must not clear it as provenance-only } // F-2: persist the shell cwd after the post-phase replay of this call's cd segments (pre must not persist, or post would seed from mid-command cwd and re-judge `cd sub` as sub/sub); an unclosed subshell leaves the outer cwd in place
			if (phase !== "pre" && shellStateUntracked) { noteSkimScriptRan(); scriptRanTaint = true; } // F-2: untracked persistent state (opaque writers in recordPersistentShellEnv, eval/source/indirect spellings) may have run unseen code spawning a detached mutator, so latch script taint for stat-less victims archived afterwards, not only the per-token forgetStatLessSkim for entries archived already
		}
	}
}
const GRAPH_BUDGET_DEFAULT = 2_000;
/** Most recent entries kept per seen-set; older entries are forgotten so a long session cannot grow them without limit. */
const SEEN_MAX_ENTRIES = 4_096;
const SHUTDOWN_TIMEOUT_MS = 3_000;
const SESSION_COSTS_MAX = 64;

/** What a host binding may replace in the core. Every field has a host-free default. */
export interface CoreDeps {
	/** Feature flags. Default: read from the environment when the core is created. */
	flags?: Flags;
	/** True when the host already ships its own rtk rewrite for a call in `cwd`, so the core must not double-rewrite. Default: never. */
	rtkExtensionPresent?: (cwd: string) => boolean;
	/** Path of the rtk executable, or null when there is none. Default: `rtk` on PATH. */
	rtkBinary?: () => string | null;
}

/** A tool argument as a string; any other value becomes the empty string. */
function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

interface BudgetState {
	handle: SessionBudget;
	limit: number;
}

const NOTIFY_WARNING_CODE = "TOKEN_OPT_NOTIFY";
const STATUS_WARNING_CODE = "TOKEN_OPT_STATUS";

/** Constructor name only: error messages can carry paths. */
function errorClassName(err: unknown): string {
	if (!(err instanceof Object)) return "unknown";
	return err.constructor.name || "unknown";
}

/** Reports a swallowed failure on Node's warning channel: the operation and error class, never the message. */
function reportFailure(code: string, what: string, error: unknown): void {
	process.emitWarning(`token-opt ${what} failed (${errorClassName(error)})`, { code });
}

function notifySafe(
	ctx: HostCommandContext,
	message: string,
	type: "info" | "warning" | "error",
): void {
	try {
		ctx.notify(message, type);
	} catch (error) {
		reportFailure(NOTIFY_WARNING_CODE, "notify", error);
	}
}

const LEDGER_WARNING_CODE = "TOKEN_OPT_LEDGER";
const FAIL_CLOSED_WARNING_CODE = "TOKEN_OPT_FAIL_CLOSED";
const FAIL_CLOSED_TEXT = "token-opt: tool result omitted (normalization failed)";

/** Surfaces dropped ledger writes through Node's warning channel, as remote-sink does. Carries no paths or content. */
function reportLedgerDrop(drop: LedgerDrop): void {
	switch (drop.kind) {
		case "write-failed":
			process.emitWarning(
				`ledger snapshot write failed (${drop.errorClass}); the snapshot was not saved`,
				{ code: LEDGER_WARNING_CODE },
			);
			return;
		case "overflow":
			process.emitWarning(
				"ledger dropped a pending snapshot write past the pending-session limit",
				{ code: LEDGER_WARNING_CODE },
			);
			return;
		case "flush":
			process.emitWarning(`ledger dropped ${drop.dropped} snapshot write(s) since the last flush`, {
				code: LEDGER_WARNING_CODE,
			});
			return;
	}
}

/** The session id a host offered, or "default" when it offered none the ledger accepts. */
function sessionIdOf(event: SessionStartEvent): string {
	const candidate = event.sessionId;
	return typeof candidate === "string" && isValidSessionId(candidate) ? candidate : "default";
}

function finiteInt(value: unknown, missing: boolean): number | null {
	if (missing || value === undefined || value === null) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
	return value;
}

/** Hosts report timing in milliseconds, possibly with a fraction; anything else is ignored. */
function safeDuration(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	const ms = Math.round(value);
	return Number.isSafeInteger(ms) ? ms : null;
}

function graphDelta(text: string): { baseline: number; current: number; saved: number } | null {
	const match = text.match(/(?:^|\n)graphify-tokens:\s+(\d+)\s+(\d+)\s*(?:\n|$)/);
	if (!match) return null;
	const baseline = Number(match[1]);
	const current = Number(match[2]);
	if (!Number.isSafeInteger(baseline) || !Number.isSafeInteger(current) || baseline < current)
		return null;
	return { baseline, current, saved: baseline - current };
}

function formatStatus(snap: TokenSavingsSnapshot): string {
	const lines = [
		`token-opt ${snap.sessionId}`,
		`baseline ${snap.baselineTokens} current ${snap.currentTokens} saved ${snap.savedTokens}`,
	];
	if (snap.cacheHitPct !== undefined) lines.push(`cache hit ${snap.cacheHitPct}%`);
	if (snap.lastTurnMs !== undefined) lines.push(`last turn ${snap.lastTurnMs}ms`);
	if (snap.lastQueryMs !== undefined) lines.push(`last query ${snap.lastQueryMs}ms`);
	if (snap.rtkSavedTokens !== undefined) lines.push(`rtk saved ${snap.rtkSavedTokens}`);
	if (snap.lastPayloadChars !== undefined) lines.push(`payload ${snap.lastPayloadChars}`);
	if (snap.ttftMs !== undefined) lines.push(`ttft ${snap.ttftMs}ms`);
	const recent = snap.points.slice(-8);
	if (recent.length === 0) {
		lines.push("no points");
	} else {
		for (const point of recent) {
			lines.push(
				`${point.source} at ${point.at} baseline ${point.baseline} current ${point.current} saved ${point.saved}`,
			);
		}
	}
	lines.push(snap.prefixChanged === 1 ? "prefix moved" : "prefix stable");
	lines.push(snap.toolsChanged === 1 ? "tools moved" : "tools stable");
	return lines.join("\n");
}

function graphStatusLine(cwd: string): string {
	try {
		return existsSync(join(cwd, "graphify-out", "graph.json")) ? "graph ready" : "graph missing";
	} catch {
		return "graph missing";
	}
}

function graphReadyFlag(cwd: string | undefined): 0 | 1 {
	const roots: string[] = [];
	if (typeof cwd === "string" && cwd.length > 0) roots.push(cwd);
	const here = process.cwd();
	if (!roots.includes(here)) roots.push(here);
	for (const root of roots) {
		try {
			if (existsSync(join(root, "graphify-out", "graph.json"))) return 1;
		} catch {
			// try the other root
		}
	}
	return 0;
}

function prefixSource(payload: object): string | null {
	if ("system" in payload && payload.system !== undefined) return JSON.stringify(payload.system);
	if ("messages" in payload && Array.isArray(payload.messages) && payload.messages.length > 0) {
		return JSON.stringify(payload.messages[0]);
	}
	return null;
}

function toolNameList(tools: unknown[]): string[] {
	const names: string[] = [];
	for (const tool of tools) {
		if (typeof tool === "string") names.push(tool);
		else if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string")
			names.push(tool.name);
	}
	names.sort();
	return names;
}

/** Unrounded dollars of one message; rounding happens once on the session total. */
function costUsdFrom(usage: UsageInfo): number | null {
	const direct = usage.costUsd;
	const nested = usage.cost && typeof usage.cost === "object" ? usage.cost.total : undefined;
	const dollars = typeof direct === "number" ? direct : nested;
	if (typeof dollars !== "number" || !Number.isFinite(dollars) || dollars < 0) return null;
	return dollars;
}

function callCwd(event: ToolCallEvent): string {
	return typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : process.cwd();
}

async function readStream(
	stream: ReadableStream<Uint8Array> | null | undefined,
	limit: number,
): Promise<{ text: string; truncated: boolean }> {
	if (!stream) return { text: "", truncated: false };
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const step = await reader.read();
			if (step.done) break;
			const value = step.value;
			if (!value || value.byteLength === 0) continue;
			const room = limit - total;
			if (value.byteLength > room) {
				if (room > 0) chunks.push(value.subarray(0, room));
				truncated = true;
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// best-effort
		}
	}
	return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

async function runRtk(argv: string[], cwd?: string): Promise<string | null> {
	const killer = new AbortController();
	const timer = setTimeout(() => killer.abort(), RTK_TIMEOUT_MS);
	try {
		const proc = Bun.spawn(argv, {
			cwd,
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			signal: killer.signal,
		});
		const { text: stdout, truncated } = await readStream(proc.stdout, 65_536);
		const exitCode = await proc.exited;
		// A clipped output is incomplete: a clipped rewrite is a different command, and clipped JSON cannot parse.
		if (truncated || exitCode !== 0) return null;
		return stdout;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function parseRtkTotalSaved(text: string): number | null {
	try {
		const parsed = JSON.parse(text) as { summary?: { total_saved?: unknown } };
		const value = parsed.summary?.total_saved;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
		return value;
	} catch {
		return null;
	}
}

function isEmptyToolResult(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "" || trimmed === "No matches found" || trimmed === "No matches found.")
		return true;
	const lines = trimmed
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^#{1,6}(\s|$)/.test(line));
	return lines.length === 1 && lines[0] === "No matches found";
}

/** Prefix of `text` within `limit` code units, cut at a grapheme-safe point: no lone surrogate, dangling ZWJ, half flag pair, or base whose combining/selector/modifier continuation was cut off. */
function graphemeSafeSliceInfo(text: string, limit: number): {
	text: string;
	retainedInput: number;
	retainedOutLength: number;
	fragment: string;
} {
	if (text.length <= limit)
		return { text, retainedInput: text.length, retainedOutLength: text.length, fragment: text };
	if (limit <= 0) return { text: "", retainedInput: 0, retainedOutLength: 0, fragment: "" };
	// Index-based (F-4): advance `end` and slice once at the end, instead of re-slicing the
	// retained prefix per dropped code point (O(n^2) on a long combining-mark run at the cut).
	let end = limit;
	// Decodes the last code point before `end` in `text` (a lone surrogate decodes as itself, never as half a pair).
	const decodeLast = (e: number): { cp: number; start: number } | null => {
		if (e <= 0) return null;
		const last = text.charCodeAt(e - 1);
		if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
			const hi = text.charCodeAt(e - 2);
			if (hi >= 0xd800 && hi <= 0xdbff)
				return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
		}
		return { cp: last, start: e - 1 };
	};
	const dropLast = (): void => {
		const d = decodeLast(end);
		if (d) end = d.start;
	};
	if (end > 0) {
		const last = text.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	}
	const isExtend = (cp: number): boolean =>
		cp === 0x200d ||
		cp === 0x20e3 ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
		(MARK_CF_RE !== null && MARK_CF_RE.test(String.fromCodePoint(cp)));
	// Isolate depth at each boundary up to the cut (F-4): reserve room for the PDIs balance will
	// append, so balancing never trims this grapheme-cleaned head - its trim could drop one RI
	// of a pair (or re-append PDIs past the parity boundary) after parity was settled here.
	const depthAt: number[] = new Array<number>(limit + 3).fill(0);
	{
		// F-1: isolates inside an escape/C1 payload are opaque, not real depth (as in balanceInfo/headTail).
		let depth = 0;
		let escapeEnd = -1;
		for (let i = 0; i < limit && i < text.length; ) {
			const cp = text.codePointAt(i) ?? 0;
			const len = cp > 0xffff ? 2 : 1;
			if (i < escapeEnd) {
				i += len;
				if (i < depthAt.length) depthAt[i] = depth;
				continue;
			}
			if (cp === 0x1b || cp === 0x9b || cp === 0x9d || cp === 0x90 || cp === 0x98 || cp === 0x9e || cp === 0x9f)
				escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len);
			if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) depth += 1;
			else if (cp === 0x2069 && depth > 0) depth -= 1;
			i += len;
			if (i < depthAt.length) depthAt[i] = depth;
		}
	}
	let escEnd = end;
	for (;;) {
	escEnd = end;
	while (end > 0) {
		if (decodeLast(end)?.cp === 0x200d) {
			// Continue, not break (F-4): dropping the ZWJ can expose a lone RI.
			dropLast();
			continue;
		}
		// Count only the contiguous RI run at the very end, by code point, excluding any RI joined
		// to the run by ZWJ (those are not flag pairs and must not affect parity).
		let trailingRi = 0;
		for (let e = end; e > 0; ) {
			const d = decodeLast(e);
			if (!d || d.cp < 0x1f1e6 || d.cp > 0x1f1ff) break;
			if (decodeLast(d.start)?.cp === 0x200d) break;
			trailingRi += 1;
			e = d.start;
		}
		if (trailingRi % 2 === 1) {
			dropLast();
			// Mirror headTail: dropping the odd RI can expose a ZWJ-joined RI, which drops too.
			const exposed = decodeLast(end);
			if (
				exposed &&
				exposed.cp >= 0x1f1e6 &&
				exposed.cp <= 0x1f1ff &&
				decodeLast(exposed.start)?.cp === 0x200d
			)
				end = exposed.start;
			continue;
		}
		const nextCp = text.codePointAt(end);
		// A following ZWJ alone does not orphan the base (the ZWJ is simply cut away); any other
		// extend continuation (combining mark, selector, modifier) orphans it, so drop the base.
		if (nextCp !== undefined && nextCp !== 0x200d && isExtend(nextCp)) {
			dropLast();
			continue;
		}
		if (end + (depthAt[end] ?? 0) > limit) {
			dropLast();
			continue;
		}
		break;
	}
	// Escape-aware cut (F-3): if the grapheme back-off landed inside a sequence that the
	// full-text scan terminates past `end`, truncate at its introducer (full-text coords)
	// instead of slicing a fragment whose partial sequence normalizes differently.
	escEnd = end;
	// Search only the bounded fragment (F-3): a regex over full text scans to the next introducer however far past the cut, while seqEnd is judged on the full text (F-7: no +1 clamp, which could judge a sequence terminating past the cut as ending at it and slice inside a multi-unit sequence whose final byte sits past the cut).
	const escFrag = text.slice(0, escEnd);
	ESCAPE_INTRO_RE.lastIndex = 0;
	{
		let m: RegExpExecArray | null;
		while ((m = ESCAPE_INTRO_RE.exec(escFrag)) !== null && m.index < escEnd) {
			const seqEnd = escapeSequenceEndAt(text, m.index);
			if (seqEnd > escEnd) {
				escEnd = m.index;
				break;
			}
			ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
		}
		ESCAPE_INTRO_RE.lastIndex = 0;
	}
	// F-4: escape truncation moved the cut left after RI/ZWJ cleanup was judged at
	// the original end; re-judge grapheme safety at the truncated end (loop).
	if (escEnd < end) {
		end = escEnd;
		continue;
	}
	break;
	}
	const fragment = text.slice(0, end);
	const balanced = balanceInfo(fragment, limit);
	return {
		text: balanced.text,
		retainedInput: balanced.retainedInput,
		retainedOutLength: balanced.retainedOut.length,
		fragment,
	};
}

function graphemeSafeSlice(text: string, limit: number): string {
	return graphemeSafeSliceInfo(text, limit).text;
}

/** Retained input coverage of a head after trimUnterminatedEscape (F-2/F-3): balanced lengths count appended PDIs and drop stray PDIs, so coverage comes from balanceInfo/copiedPrefixCoverage, never head.length. The retained-out length excludes appended PDIs (head is a prefix of retainedOut plus its closers), so coverage is measured on exactly the copied prefix that survived the trim — the same accounting the tail side applies via balanceInfo.retainedInput. */
function headRetainedInput(
	info: ReturnType<typeof graphemeSafeSliceInfo>,
	head: string,
): number {
	// Emitted retained chars only (F-1): stray PDIs balance dropped are absent from the
	// emitted head and count as omitted, so coverage of the fragment must not credit them.
	return Math.min(head.length, info.retainedOutLength);
}

/** Length of `texts.join("\n")` without building it (F-3). */
function joinedTextLength(texts: string[]): number {
	let n = texts.length > 0 ? texts.length - 1 : 0;
	for (const t of texts) n += t.length;
	return n;
}

/** Slice [from, to) of the virtual `texts.join("\n")` in O(texts + slice), never O(total) (F-3). */
function joinedSlice(texts: string[], from: number, to: number): string {
	let out = "";
	let pos = 0;
	for (let idx = 0; idx < texts.length; idx += 1) {
		if (idx > 0) {
			if (pos >= from && pos < to) out += "\n";
			pos += 1;
		}
		const t = texts[idx] ?? "";
		const start = Math.max(0, from - pos);
		const end = Math.min(t.length, to - pos);
		if (end > start) out += t.slice(start, end);
		pos += t.length;
		if (pos >= to && idx > 0) break;
	}
	return out;
}

/**
 * Head+tail bounded view of the joined texts (F-3): when the full joined text fits
 * head+tail bounds it is built whole; otherwise only a head prefix (skim/dedupe
 * bound) and a true-tail slice are materialized, so per-call work stays bounded
 * even as capNow() collapses. `length` is always the true joined length.
 */
/** Last `tailLen` chars of the virtual join, walking segments backward instead of scanning every segment from the head (F-8). */
function joinedTailSlice(texts: string[], tailLen: number): string {
	let out = "";
	let remaining = tailLen;
	for (let idx = texts.length - 1; idx >= 0 && remaining > 0; idx -= 1) {
		const t = texts[idx] ?? "";
		const take = Math.min(t.length, remaining);
		if (take > 0) {
			out = t.slice(t.length - take) + out;
			remaining -= take;
		}
		if (remaining > 0 && idx > 0) {
			out = "\n" + out;
			remaining -= 1;
		}
	}
	return out;
}

/**
 * Virtual tail start advanced past any escape/C1 sequence spanning the cut (F-2): the omitted
 * middle may contain the introducer, so a forward native-search scan over introducers (jumping
 * over each sequence, exactly as the normalize scanner walks) finds a spanning sequence wherever
 * it starts; segment-local ends are exact because the "\n" separator aborts a sequence at a
 * segment boundary just as it does in the joined text.
 */
/** Bounded tail-escape window (F-1): per-call work stays O(window), never O(total length). */
const TAIL_ESCAPE_WINDOW = 16_384;
/** Total backward budget for resolving a spanning introducer past the window (F-1): constant-bounded per call, never a scan/materialization to offset 0 on multi-megabyte single-line text. */
const TAIL_ESCAPE_SCAN_MAX = 131_072;

/** Forward scan (chunked, O(sequence length) time, O(window) memory) for the end of the escape sequence at `start`, mirroring scanCsi/scanString/scanOtherEsc: used when a spanning sequence runs past the bounded lookahead, so the tail resumes after its terminator instead of being dropped wholesale. */
function escapeSeqEndForward(slice: (a: number, b: number) => string, start: number, length: number): number {
	const first = slice(start, Math.min(length, start + 2));
	const code = first.charCodeAt(0);
	let kind: "csi" | "string" | "other";
	let i: number;
	if (code === 0x1b) {
		const n = first.charCodeAt(1);
		if (n === 0x5b) { kind = "csi"; i = start + 2; }
		else if (n === 0x5d || n === 0x50 || n === 0x58 || n === 0x5e || n === 0x5f) { kind = "string"; i = start + 2; }
		else { kind = "other"; i = start + 1; }
	} else if (code === 0x9b) { kind = "csi"; i = start + 1; }
	else { kind = "string"; i = start + 1; }
	let phase = 0;
	let sawInter = false;
	for (let p = i; p < length; ) {
		const chunk = slice(p, Math.min(length, p + TAIL_ESCAPE_WINDOW));
		if (chunk.length === 0) break;
		for (let j = 0; j < chunk.length; j += 1, p += 1) {
			const c = chunk.charCodeAt(j);
			if (kind === "string") {
				if (c === 0x07 || c === 0x9c) return p + 1;
				if (c === 0x1b) return p + 1 < length && slice(p + 1, p + 2).charCodeAt(0) === 0x5c ? p + 2 : p;
				if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) return p;
			} else if (kind === "csi") {
				if (phase === 0) {
					if (c >= 0x30 && c <= 0x3f) continue;
					phase = 1;
				}
				if (phase === 1) {
					if (c >= 0x20 && c <= 0x2f) { sawInter = true; continue; }
					if (c >= 0x40 && c <= 0x7e) return p + 1;
					if (sawInter && c >= 0x30 && c <= 0x3f) { phase = 2; continue; }
					return p;
				}
				if (c < 0x20 || c > 0x7e) return p;
			} else {
				if (phase === 0) {
					if (c >= 0x20 && c <= 0x2f) continue;
					phase = 1;
				}
				if (c >= 0x30 && c <= 0x7e) return p + 1;
				return p;
			}
		}
	}
	return length;
}

/** Exact forward scan (chunked, O(window) memory) for a sequence spanning `cut`: resolves a plain run with no LF in the backward budget instead of dropping its tail (F-1). Returns the spanning sequence end, or -1 when the full-text scan is in plain text at the cut. */
function spanningEscapeEndForward(slice: (a: number, b: number) => string, length: number, cut: number): number {
	let pos = 0;
	while (pos < cut) {
		const end = Math.min(length, pos + TAIL_ESCAPE_WINDOW);
		const chunk = slice(pos, end);
		if (chunk.length === 0) break;
		ESCAPE_INTRO_RE.lastIndex = 0;
		const m = ESCAPE_INTRO_RE.exec(chunk);
		if (!m) { pos = end; continue; }
		const p = pos + m.index;
		if (p >= cut) break;
		const seqEnd = escapeSeqEndForward(slice, p, length);
		if (seqEnd > cut) return seqEnd;
		pos = Math.max(seqEnd, p + 1);
	}
	return -1;
}

/**
 * Virtual tail start advanced past any escape/C1 sequence spanning the cut (F-1/F-3), bounded:
 * only the window before the cut is examined. Any LF aborts a string/CSI/other sequence exactly
 * as in the joined-text scanner, and the "\n" join separator is such an LF (F-3), so introducers
 * at or before the last LF in the window cannot span the cut and later segments are plain text.
 * If the window has no LF and does not reach offset 0, a spanning introducer before the window
 * cannot be ruled out within the bound, so the tail is dropped (length) instead of leaking its
 * payload as plain text. A sequence reaching the cut is likewise dropped.
 */
function escapeAdjustedTailStart(texts: string[], tailStart: number): number {
	const length = joinedTextLength(texts);
	if (tailStart <= 0) return tailStart;
	const windowStart = Math.max(0, tailStart - TAIL_ESCAPE_WINDOW);
	const win = joinedSlice(texts, windowStart, tailStart);
	const lastLf = win.lastIndexOf("\n");
	// Judge sequences on an extended fragment past the cut, not the cut fragment alone (F-7): a terminator just past tailStart ends the sequence there in full text too. Same window/LF logic as preCapRaw (F-3/F-7); LF aborts every scanner type, so scanning from lastLf+1 matches the full-text scan alignment. Inconclusive past the lookahead drops the tail. With no LF in the window, a spanning introducer inside the window can still be resolved against the lookahead (F-1); only when none is found is the tail inconclusive.
	// No LF in the window (and it does not reach offset 0): extend the scan to the
	// last LF before the window (or offset 0) instead of dropping the tail. A plain
	// run resolves to no spanning introducer and keeps its tail, and a sequence
	// begun before the window (e.g. a BEL-terminated OSC) resolves against the
	// lookahead past the cut, advancing the tail past its terminator.
	let scanStart = windowStart;
	let scanFrom = lastLf + 1;
	let resyncScan = false;
	if (lastLf === -1 && windowStart > 0) {
		// F-1: search back for an LF only within a constant budget (never to offset 0 on unbounded text, and never materializing from there); if none is found, resync at the first introducer inside the bounded region (every scanner aborts at an introducer, so alignment there matches the full scan), else the tail is inconclusive and dropped.
		const budgetStart = Math.max(0, tailStart - TAIL_ESCAPE_SCAN_MAX);
		let prevLf = -1;
		for (let e = windowStart; e > budgetStart; ) {
			const cs = Math.max(budgetStart, e - TAIL_ESCAPE_WINDOW);
			const idx = joinedSlice(texts, cs, e).lastIndexOf("\n");
			if (idx >= 0) { prevLf = cs + idx; break; }
			e = cs;
		}
		if (prevLf >= 0) { scanStart = prevLf + 1; scanFrom = 0; }
		else { scanStart = budgetStart; resyncScan = true; }
	} else if (lastLf === -1) {
		scanStart = 0;
		scanFrom = 0;
	}
	const extEnd = Math.min(length, tailStart + TAIL_ESCAPE_WINDOW);
	const ext = joinedSlice(texts, scanStart, extEnd);
	const cutInExt = tailStart - scanStart;
	if (resyncScan) {
		// F-3 (review): no LF within TAIL_ESCAPE_SCAN_MAX resyncs inconclusively; never fall back to a forward scan from offset 0 (unbounded O(n) plus repeated joinedSlice chunking on a multi-megabyte single line, per tool result/finalize). Fail closed bounded: drop the tail.
		return length;
	}
	ESCAPE_INTRO_RE.lastIndex = scanFrom;
	let m: RegExpExecArray | null;
	while ((m = ESCAPE_INTRO_RE.exec(ext)) !== null && m.index < cutInExt) {
		const seqEnd = escapeSequenceEndAt(ext, m.index);
		if (seqEnd > cutInExt) {
			ESCAPE_INTRO_RE.lastIndex = 0;
			// Past the lookahead: scan forward to the terminator so the tail resumes after it (verdict preserved) instead of dropping the tail.
			return seqEnd >= ext.length && extEnd < length
				? escapeSeqEndForward((a, b) => joinedSlice(texts, a, b), scanStart + m.index, length)
				: scanStart + seqEnd;
		}
		ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
	}
	ESCAPE_INTRO_RE.lastIndex = 0;
	return tailStart;
}

/** Collapse repeated lines in the already-materialized bounded splice before the emission cut (F-3): legit text in the bounded prefix past the emission head (e.g. after an LF-aborted OSC) becomes retainable once repeated filler collapses, instead of being omitted before collapse runs. The true length shrinks by exactly the chars collapse removed from the retained splice. */
function collapseBoundedSplice(
	bounded: { text: string; length: number; truncated: boolean; prefix: string; tail: string },
	headLen: number,
	tailLen: number,
): { text: string; length: number; truncated: boolean; prefix: string; tail: string } {
	const collapseLines = (s: string): string => {
		const lines = s.split("\n");
		const out: string[] = [];
		let i = 0;
		while (i < lines.length) {
			const line = lines[i] ?? "";
			let j = i + 1;
			while (j < lines.length && lines[j] === line) j += 1;
			const count = j - i;
			out.push(count > 1 ? `${line} ×${count}` : line);
			i = j;
		}
		return out.join("\n");
	};
	// Escape-adjust both cuts by scanning the fragment each cut lands in: a head
	// cut spanning a sequence truncates at its introducer; a tail cut spanning
	// one advances past its end, so no payload suffix ships as plain text.
	const adjustHead = (s: string, end: number): number => {
		let head = Math.min(Math.max(0, end), s.length);
		try {
			ESCAPE_INTRO_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(s)) !== null && m.index < head) {
				const seqEnd = escapeSequenceEndAt(s, m.index);
				if (seqEnd > head) {
					head = m.index;
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
		} catch {
			// fall through with unadjusted head
		} finally {
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		return head;
	};
	const adjustTail = (s: string, start: number): number => {
		let tail = Math.min(Math.max(0, start), s.length);
		try {
			ESCAPE_INTRO_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(s)) !== null && m.index < tail) {
				const seqEnd = escapeSequenceEndAt(s, m.index);
				if (seqEnd > tail) {
					tail = seqEnd;
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
		} catch {
			// fall through with unadjusted tail
		} finally {
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		return tail;
	};
	// Collapse the prefix and tail fragments separately, never across the
	// artificial prefix/tail separator LF: in the original the fragments are
	// separated by the omitted middle, so a repeated line straddling the
	// separator is not a consecutive duplicate and must not merge. Joint
	// collapse would pull the re-derived tail window back across the
	// separator (and the head slice forward into the tail), letting a
	// retained fragment begin/end inside a payload whose introducer sits in
	// the discarded/other fragment, where emission (which only scans
	// bounded.tail) cannot see it.
	const isSplice =
		bounded.text.length === bounded.prefix.length + 1 + bounded.tail.length &&
		bounded.text[bounded.prefix.length] === "\n";
	if (!isSplice) {
		const collapsed = collapseLines(bounded.text);
		const removed = bounded.text.length - collapsed.length;
		if (removed <= 0) return bounded;
		const headEnd = adjustHead(collapsed, headLen);
		const tailStart = advanceTailPastOrphans(
			collapsed,
			adjustTail(collapsed, Math.max(0, collapsed.length - tailLen)),
		);
		return {
			text: collapsed,
			// Keep the true original length (F-3): emissionInfoFromBounded measures omission against it, so collapse-removed chars count as omitted instead of vanishing from the total.
			length: bounded.length,
			truncated: true,
			prefix: collapsed.slice(0, headEnd),
			tail: collapsed.slice(Math.max(tailStart, headEnd)),
		};
	}
	const collapsedPrefix = collapseLines(bounded.prefix);
	const collapsedTail = collapseLines(bounded.tail);
	const collapsed = `${collapsedPrefix}\n${collapsedTail}`;
	const removed = bounded.text.length - collapsed.length;
	if (removed <= 0) return bounded;
	const headEnd = adjustHead(collapsedPrefix, headLen);
	const tailStart = advanceTailPastOrphans(
		collapsedTail,
		adjustTail(collapsedTail, Math.max(0, collapsedTail.length - tailLen)),
	);
	return {
		text: collapsed,
		// Keep the true original length (F-3, see non-splice branch above).
		length: bounded.length,
		truncated: true,
		prefix: collapsedPrefix.slice(0, headEnd),
		tail: collapsedTail.slice(tailStart),
	};
}

function boundedJoined(
	texts: string[],
	headLen: number,
	tailLen: number,
): { text: string; length: number; truncated: boolean; prefix: string; tail: string } {
	const length = joinedTextLength(texts);
	if (length <= headLen + tailLen) {
		const text = texts.join("\n");
		return { text, length, truncated: false, prefix: text, tail: "" };
	}
	const prefix = joinedSlice(texts, 0, headLen);
	const rawTailStart = Math.max(0, length - tailLen);
	// Never splice a tail fragment that began inside an escape sequence whose introducer was
	// omitted (F-2): advance past the spanning sequence so its payload cannot reappear as text.
	let tailStart = tailLen > 0 ? escapeAdjustedTailStart(texts, rawTailStart) : length;
	// Grapheme/RI-adjust the virtual tail start (F-3): drop extend orphans and a lone
	// second-regional-indicator, judged in original joined coordinates, so bounded.tail
	// never begins mid-flag.
	if (tailStart > 0 && tailStart < length) {
		const isRIcp = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
		const cpAtV = (pos: number): number => {
			const s = joinedSlice(texts, pos, Math.min(length, pos + 2));
			return s.length > 0 ? (s.codePointAt(0) ?? 0) : 0;
		};
		const prevCpV = (end: number): { cp: number; start: number } | null => {
			if (end <= 0) return null;
			const s = joinedSlice(texts, Math.max(0, end - 2), end);
			if (s.length === 0) return null;
			const lastU = s.charCodeAt(s.length - 1);
			if (lastU >= 0xdc00 && lastU <= 0xdfff && s.length > 1) {
				const hi = s.charCodeAt(s.length - 2);
				if (hi >= 0xd800 && hi <= 0xdbff)
					return { cp: 0x10000 + ((hi - 0xd800) << 10) + (lastU - 0xdc00), start: end - 2 };
			}
			return { cp: lastU, start: end - 1 };
		};
		const firstU = joinedSlice(texts, tailStart, Math.min(length, tailStart + 1)).charCodeAt(0);
		if (firstU >= 0xdc00 && firstU <= 0xdfff) tailStart += 1;
		let riRunStartV = -1;
		for (;;) {
			const beforeV = tailStart;
			while (tailStart < length) {
				const cp = cpAtV(tailStart);
				const ext =
					cp === 0x200d ||
					cp === 0x20e3 ||
					(cp >= 0xfe00 && cp <= 0xfe0f) ||
					(cp >= 0xe0100 && cp <= 0xe01ef) ||
					(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
					(MARK_CF_RE !== null && MARK_CF_RE.test(String.fromCodePoint(cp)));
				if (isRIcp(cp) || !ext) break;
				tailStart += cp > 0xffff ? 2 : 1;
			}
			if (tailStart < length && isRIcp(cpAtV(tailStart))) {
				if (prevCpV(tailStart)?.cp === 0x200d) {
					tailStart += 2;
				} else {
					let runStart = tailStart;
					let count = 0;
					for (let e = tailStart; e > 0; ) {
						const p = prevCpV(e);
						if (!p || !isRIcp(p.cp)) break;
						if (prevCpV(p.start)?.cp === 0x200d) break;
						runStart = p.start;
						count += 1;
						e = p.start;
					}
					if (runStart !== riRunStartV) {
						riRunStartV = runStart;
						if (count % 2 === 1) tailStart += 2;
					}
				}
			}
			if (tailStart === beforeV) break;
		}
	}
	const tail = tailStart < length ? joinedTailSlice(texts, length - tailStart) : "";
	return { text: `${prefix}\n${tail}`, length, truncated: true, prefix, tail };
}

/** Head-only fallback that still discloses omission (F-5): a bare grapheme slice would show a PASS head with no marker while the omitted middle/tail silently vanished. Omitted is measured against the true total, never the retained prefix. */
function markedHeadFallback(source: string, total: number, cap: number): string {
	const limit = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAP;
	let headLen = limit;
	for (let i = 0; i < 4; i += 1) {
		const info = graphemeSafeSliceInfo(source, headLen);
		const head = trimUnterminatedEscape(info.text);
		const retained = headRetainedInput(info, head);
		const omitted = Math.max(0, total - retained);
		const marker = `\n… omitted ${omitted} chars …\n`;
		if (head.length + marker.length <= limit) return head + marker;
		headLen = Math.max(0, limit - marker.length);
		if (headLen === 0) return marker.length <= limit ? marker : marker.slice(0, limit);
	}
	return graphemeSafeSlice(source, limit);
}

/** Cap-sized emission from a truncated bounded view (F-1): head/tail slices of the true prefix/tail with the TRUE omitted count, never a re-cut of the spliced view (whose marker would understate omission and whose spend would not match a returning caller). */
function emissionInfoFromBounded(
	bounded: { length: number; prefix: string; tail: string },
	cap: number,
): { text: string; omitted: number; markerIndex: number; headAppendedPdi: number; tailAppendedPdi: number } {
	const limit = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAP;
	let effective = limit;
	for (let i = 0; i < 4; i += 1) {
		const markerLen = `\n… omitted ${bounded.length} chars …\n`.length;
		const budget = Math.max(0, effective - markerLen);
		const headLen = Math.floor(budget * 0.6);
		const tailLen = budget - headLen;
		const headInfo = graphemeSafeSliceInfo(bounded.prefix, headLen);
		const head = trimUnterminatedEscape(headInfo.text);
		const headRetained = headRetainedInput(headInfo, head);
		// F-1: the re-cut can land inside a sequence whose introducer is earlier in bounded.tail; advance past that sequence (bounded.tail is tailLen-bounded by construction) so its payload suffix is never emitted as plain text.
		let tailOff = bounded.tail.length > tailLen ? bounded.tail.length - tailLen : 0;
		if (tailOff > 0) {
			ESCAPE_INTRO_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(bounded.tail)) !== null && m.index < tailOff) {
				const seqEnd = escapeSequenceEndAt(bounded.tail, m.index);
				if (seqEnd > tailOff) {
					tailOff = seqEnd;
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		// Extend-orphan + RI-parity drops (F-3/F-7): loop-until-stable in
		// bounded.tail coordinates so a re-cut landing on the second RI of a
		// pair (or after a ZWJ-joined RI) drops that orphan half-flag, and an
		// odd leading RI run keeps only its complete pairs.
		const tailPos = advanceTailPastOrphans(bounded.tail, tailOff);
		const drop = tailPos - tailOff;
		let rawTail = bounded.tail.slice(tailPos);
		const leadSplice = spliceLeadingOddRI(rawTail);
		rawTail = leadSplice.text;
		const spliced = leadSplice.spliced;
		let tailInfo = balanceInfo(rawTail, tailLen);
		if (tailInfo.trimmed) {
			// Balance trim can end after one RI of a pair or inside an escape (F-3/F-5):
			// re-clean the retained end (drop dangling ZWJ, odd trailing RI, unterminated
			// escape) and re-balance so no half-flag or payload suffix ships.
			let retained = trimUnterminatedEscape(tailInfo.retainedOut);
			for (;;) {
				while (retained.endsWith("\u200d")) retained = retained.slice(0, -1);
				let trailingRi = 0;
				for (let e = retained.length; e > 0; ) {
					const lastU = retained.charCodeAt(e - 1);
					const start =
						lastU >= 0xdc00 && lastU <= 0xdfff && e > 1 && retained.charCodeAt(e - 2) >= 0xd800 && retained.charCodeAt(e - 2) <= 0xdbff
							? e - 2
							: e - 1;
					const cp = retained.codePointAt(start) ?? 0;
					if (cp < 0x1f1e6 || cp > 0x1f1ff) break;
					const prevStart = start;
					const prev =
						prevStart > 0
							? ((): number => {
									const pu = retained.charCodeAt(prevStart - 1);
									const ps =
										pu >= 0xdc00 && pu <= 0xdfff && prevStart > 1 && retained.charCodeAt(prevStart - 2) >= 0xd800 && retained.charCodeAt(prevStart - 2) <= 0xdbff
											? prevStart - 2
											: prevStart - 1;
									return retained.codePointAt(ps) ?? 0;
								})()
							: 0;
					if (prev === 0x200d) break;
					trailingRi += 1;
					e = start;
				}
				if (trailingRi % 2 === 0) break;
				const lastU = retained.charCodeAt(retained.length - 1);
				const start =
					lastU >= 0xdc00 && lastU <= 0xdfff && retained.length > 1 && retained.charCodeAt(retained.length - 2) >= 0xd800 && retained.charCodeAt(retained.length - 2) <= 0xdbff
						? retained.length - 2
						: retained.length - 1;
				retained = retained.slice(0, start);
			}
			if (retained !== tailInfo.retainedOut) {
				const rebalanced = balanceInfo(retained, tailLen);
				tailInfo = {
					...rebalanced,
					retainedInput: rebalanced.retainedOut.length,
				};
			}
		}
		const tail = tailInfo.text;
		const headAppendedPdi = Math.max(0, head.length - Math.min(head.length, headInfo.retainedOutLength));
		const tailAppendedPdi = Math.max(0, tailInfo.text.length - tailInfo.retainedOut.length);
		// Omitted in original coordinates (F-3): the gap between head and tail start, plus
		// the dropped bounded.tail prefix (tailOff escape advance + extend drop), plus any
		// rawTail suffix balance trimmed. tailInfo.retainedInput is measured on rawTail, so
		// the dropped prefix must be added back here, not treated as retained.
		const tailStartOrig = bounded.length - bounded.tail.length;
		const omitted = Math.max(
			0,
			tailStartOrig -
				headRetained +
				tailOff +
				drop +
				spliced +
				(rawTail.length - tailInfo.retainedOut.length),
		);
		const out = `${head}\n… omitted ${omitted} chars …\n${tail}`;
		if (out.length <= limit) return { text: out, omitted, markerIndex: head.length, headAppendedPdi, tailAppendedPdi };
		effective -= out.length - limit;
		if (effective <= 0) break;
	}
	return { text: balanceDirectionalIsolates(markedHeadFallback(bounded.prefix, bounded.length, limit), limit), omitted: bounded.length, markerIndex: -1, headAppendedPdi: 0, tailAppendedPdi: 0 };
}

function emissionFromBounded(bounded: { length: number; prefix: string; tail: string }, cap: number): string { return emissionInfoFromBounded(bounded, cap).text; }

/** Re-cut an already-marked emission to a smaller cap preserving the true omitted count (F-2): the old marker's omission is added back instead of being recomputed from truncated text. */
function recutMarkedOmitted(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1): string {
	// F-6: neutralize mixed-delimiter forges before the LF-only marker search, so a forge that would fold to an LF marker cannot be selected by closest-to-60/40.
	text = neutralizeMixedDelimiterMarkers(text);
	// priorOmitted: undefined = trust the selected marker's claim (internal emissions only); >=0 = add-back supplied by a caller that knows the true prior omission (the claim in text is ignored); -1 = untrusted raw text, recompute omission from text.length (oldOmitted = marker length, so the forged claim contributes nothing) (F-1/F-2/F-5).
	// F-6: parse the LAST marker (a fake marker line in the head must not win);
	// reject implausible splits (legit head/tail budgets are 60/40).
	const markerRe = /\n… omitted (\d+) chars …\n/g;
	const matches: RegExpExecArray[] = [];
	let mm: RegExpExecArray | null;
	while ((mm = markerRe.exec(text)) !== null) matches.push(mm);
	// F-3: a known prior must survive even when the genuine marker is gone/stale: bump the fresh cut by prior + its own new claim instead of discarding the prior to headTailWithin.
	if (matches.length === 0) {
		const cut = headTailWithin(text, cap);
		if (priorOmitted !== undefined && priorOmitted > 0) {
			const cm = /\n… omitted (\d+) chars …\n/.exec(cut);
			return bumpMarkerByPrior(cut, priorOmitted + (cm ? Number(cm[1]) : 0), cm ? cm.index : -1);
		}
		return cut;
	}
	// Only a marker whose split matches the genuine 60/40 head/tail budget (within
	// grapheme/balance slack) and whose claim is at least the marker length may
	// supply the add-back count. A lone forged marker fails that shape and is
	// recomputed; a forged marker beside a genuine one is ignored as content
	// (the genuine split, closest to 60/40, wins) instead of laundering the
	// genuine omission through a recompute from already-truncated text (F-3).
	const plausible = (m: RegExpExecArray): boolean => {
		const h = text.slice(0, m.index);
		const t = text.slice(m.index + m[0].length);
		const claimed = Number(m[1]);
		// Explicit/untrusted prior (F-5): the claim is never trusted, so its size must not gate selection; only a non-empty 60/40-ish split is needed to locate the cut. Trusted internal markers keep the claim/size gates below.
		if (priorOmitted !== undefined && priorOmitted !== -1) {
			// F-3: provenance (genuineMarkerIndex) needs no gate; without it a>=0 prior is length-derived only, so require claim plausibility and a 60/40 split (TAB expansion distorts only beyond the slack below) before this marker may locate the recut.
			if (genuineMarkerIndex >= 0) {
				// F-3: provenance index alone never suffices: the marker at that index must still pass claim/split gates (a forged marker coincidentally at a stale index, or with an implausible split/claim exceeding the known prior, must not govern).
				const c0 = Number(m[1]);
				if (!Number.isSafeInteger(c0) || c0 < 0 || c0 > 100_000_000) return false;
				if (c0 > priorOmitted) return false;
				const hh = text.slice(0, m.index);
				const tt = text.slice(m.index + m[0].length);
				if (hh.length === 0 || tt.length === 0) return true;
				const tot = hh.length + tt.length;
				const sl = Math.min(Math.max(64, tot * 0.25), tot * 0.34 + 64);
				return Math.abs(hh.length - tot * 0.6) <= sl && Math.abs(tt.length - tot * 0.4) <= sl;
			}
			const claimed0 = Number(m[1]);
			if (!Number.isSafeInteger(claimed0) || claimed0 < 0 || claimed0 > 100_000_000) return false;
			const h0 = text.slice(0, m.index);
			const t0 = text.slice(m.index + m[0].length);
			if (h0.length === 0 || t0.length === 0) return claimed0 === priorOmitted;
			const tot0 = h0.length + t0.length;
			const slack0 = Math.min(Math.max(64, tot0 * 0.25), tot0 * 0.34 + 64);
			return Math.abs(h0.length - tot0 * 0.6) <= slack0 && Math.abs(t0.length - tot0 * 0.4) <= slack0;
		}
		if (!Number.isSafeInteger(claimed) || claimed < m[0].length) return false;
		// F-2: bound the claim and the marked emission. A genuine marked emission
		// was produced at a cap no larger than the largest cap this session issues
		// (DEFAULT_CAP, or the requested cap when larger), so an oversize marked
		// text carrying a lone forged marker is raw content, not a prior emission,
		// and its claim must not be trusted as an add-back count.
		if (claimed > 100_000_000) return false;
		if (h.length + t.length + m[0].length > Math.max(cap, DEFAULT_CAP) * 8 + 1024) return false;
		// F-6: a genuine internal emission may be marker-only or carry an empty tail (markedHeadFallback, preCapRaw dropTail); with no explicit prior the claim/size gates above already bound trust, so an empty head/tail is selectable instead of discarding the known omission.
		if (h.length === 0 || t.length === 0) return priorOmitted === undefined;
		const total = h.length + t.length;
		const slack = Math.min(Math.max(64, total * 0.25), total * 0.34 + 64);
		return Math.abs(h.length - total * 0.6) <= slack && Math.abs(t.length - total * 0.4) <= slack;
	};
	// F-3: a caller that knows the genuine marker by construction (preCapRaw/preCapMarkerIndex, shrink's own marker) governs by provenance, never by closest-to-60/40 deviation — a forged retained marker must not become the split.
	const genuineM =
		genuineMarkerIndex >= 0
			? matches.find((m) => m.index === genuineMarkerIndex || m.index + 1 === genuineMarkerIndex)
			: undefined;
	// Threaded provenance governs exactly: a stale index selects nothing (recompute) rather than the closest marker, which a forged split-tuned marker can win at collapsed caps. With a known prior and multiple markers but no provenance, likewise recompute instead of trusting closest-to-60/40.
	const candidates =
		genuineMarkerIndex >= 0
			? genuineM && plausible(genuineM)
				? [genuineM]
				: []
			: matches.filter(plausible);
	// F-2/F-8: with a known prior and no provenance, several plausible markers are ambiguous — recompute (neutralize + fresh cut + prior bump below) instead of letting the closest-to-60/40 (attacker-tunable) marker govern.
	const candidates2 =
		(priorOmitted === -1 || priorOmitted === undefined) && genuineMarkerIndex < 0
			? []
			: genuineMarkerIndex < 0 && candidates.length > 1
				? []
				: candidates;
	if (candidates2.length === 0) {
		// F-3: no plausible/genuine candidate (stale provenance or implausible markers) must still preserve a known prior, but never by closest-marker trust over the fresh cut (its retained slices may carry forged markers). Neutralize every marker-shaped line in the input first, so the only marker headTailWithin can emit is its own generated one; bump that marker by its known index (sole-marker provenance) and verify that specific marker, not any marker, carries the total.
		const neutralized = text.replace(/\n… omitted (\d+) chars …\n/g, "\n… omitted $1 chars … \n");
		const cut = headTailWithin(neutralized, cap);
		if (priorOmitted !== undefined && priorOmitted > 0) {
			const cms = [...cut.matchAll(/\n… omitted (\d+) chars …\n/g)];
			const cm = cms.length === 1 ? (cms[0] as RegExpExecArray) : undefined;
			const total = priorOmitted + (cm ? Number(cm[1]) : 0);
			const bumped = bumpMarkerByPrior(cut, total, cm ? cm.index : -1);
			if (cm) {
				const bm = /\n… omitted (\d+) chars …\n/.exec(bumped.slice(cm.index));
				return bm && Number(bm[1]) >= total ? bumped : `${bumped}\n… omitted ${total} chars …\n`;
			}
			return bumped;
		}
		return cut;
	}
	// F-3: never select by claimed count - a forged huge plausible claim must
	// not win beside the genuine marker. The genuine split is the one closest
	// to the exact 60/40 head/tail budget; deviation breaks claim ties only.
	const dev = (x: RegExpExecArray): number => {
		const h = text.slice(0, x.index).length;
		const t = text.slice(x.index + x[0].length).length;
		return Math.abs(h - (h + t) * 0.6) + Math.abs(t - (h + t) * 0.4);
	};
	const lastM = candidates2.reduce((best, cand) => (dev(cand) < dev(best) ? cand : best), candidates2[0] as RegExpExecArray);
	const head = text.slice(0, lastM.index);
	const tail = text.slice(lastM.index + lastM[0].length);
	const claimedOmitted = Number(lastM[1]);
	// The selected marker itself is not retained content in the recut output, so
	// its length counts toward omission in every mode (F-8): without it a
	// defined prior (incl. 0) understates true omission by the marker length
	// and is not anchored to inputLength - retainedCopied.
	// Claims/priors already measure originalLength - retainedCopied with the synthetic marker excluded; only the untrusted (-1) mode counts the marker's own length (F-4).
	const oldOmitted =
		priorOmitted === undefined
			? claimedOmitted
			: priorOmitted === -1
				? lastM[0].length
				: priorOmitted;
	// F-5: copied-input coverage of the emitted segments (excludes appended PDIs
	// and, for the tail, synthesized re-openers) is the increment baseline.
	const trailPdiRun = (s: string): number => { let n = 0; while (n < s.length && s.charCodeAt(s.length - 1 - n) === 0x2069) n += 1; return n; };
	const headRetOut = balanceInfo(head).retainedOut;
	const headOrigCopied = copiedPrefixCoverage(head, Math.max(0, headRetOut.length - trailPdiRun(headRetOut)));
	const tailRetOut = balanceInfo(tail).retainedOut;
	const tailOrigCopied = Math.max(
		0,
		copiedPrefixCoverage(tail, Math.max(0, tailRetOut.length - trailPdiRun(tailRetOut))) - (tailRetOut.match(/^[\u2066-\u2068]*/)?.[0].length ?? 0),
	);
	let omitted = oldOmitted + headOrigCopied + tailOrigCopied;
	for (let i = 0; i < 4; i += 1) {
		const markerLen = `\n… omitted ${omitted} chars …\n`.length;
		const budget = Math.max(0, cap - markerLen);
		const hl = Math.floor(budget * 0.6);
		const tl = budget - hl;
		const headInfo = graphemeSafeSliceInfo(head, hl);
		const h = headInfo.text;
		let tOff = Math.max(0, tail.length - tl);
		// Cross-stage (F-5): a sequence whose introducer sits in the head fragment (before the marker) may span into the tail; judge the tail cut in full-text coordinates over `text`, not tail-locally, so its payload suffix never ships as plain text.
		{
			const tailAbs = lastM.index + lastM[0].length;
			const cutAbs = tailAbs + tOff;
			ESCAPE_INTRO_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(text)) !== null && m.index < cutAbs) {
				const seqEnd = escapeSequenceEndAt(text, m.index, text.length);
				if (seqEnd > cutAbs) {
					// Clamp to the tail: a sequence whose terminator lies past the tail end must not advance tOff beyond tail.length (that would overstate omitted and distort the head budget).
					tOff = Math.min(Math.max(0, seqEnd - tailAbs), tail.length);
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		// Escape-aware re-cut (F-5/F-9): advance past any sequence spanning the cut
		// in the full tail so a payload suffix never ships as plain text.
		{
			ESCAPE_INTRO_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(tail)) !== null && m.index < tOff) {
				const seqEnd = escapeSequenceEndAt(tail, m.index);
				if (seqEnd > tOff) {
					tOff = seqEnd;
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		// F-7: loop-until-stable extend/ZWJ/RI-parity cleanup in full-tail
		// coordinates (parity recounts exclude ZWJ-joined RIs), then splice
		// only the trailing lone RI of an odd leading run.
		tOff = Math.min(Math.max(0, tOff), tail.length);
		const rawT = tail.slice(advanceTailPastOrphans(tail, tOff));
		const t0 = spliceLeadingOddRI(rawT).text;
		// F-5: balance (with its cap trim) the tail and count only copied input.
		let tInfo = balanceInfo(t0, tl);
		if (tInfo.trimmed) {
			const retained = stripUnsafeTail(trimUnterminatedEscape(tInfo.retainedOut));
			if (retained !== tInfo.retainedOut) {
				const rebalanced = balanceInfo(retained, tl);
				tInfo = { ...rebalanced, retainedInput: copiedPrefixCoverage(t0, rebalanced.retainedOut.length) };
			}
		}
		const t = tInfo.text;
		const tailCopiedNew = Math.max(
			0,
			tInfo.retainedInput - (t0.match(/^[\u2066-\u2068]*/)?.[0].length ?? 0),
		);
		omitted = Math.max(
			0,
			oldOmitted +
				Math.max(0, headOrigCopied - headInfo.retainedInput) +
				Math.max(0, tailOrigCopied - tailCopiedNew),
		);
		const out = `${h}\n… omitted ${omitted} chars …\n${t}`;
		if (out.length <= cap) return out;
	}
	// F-5: never fall back to a bare slice with no omission disclosure.
	return markedHeadFallback(head, oldOmitted + headOrigCopied + tailOrigCopied, cap);
}

function l2Key(tenant: string, key: string): string {
	const digest = createHash("sha256").update(tenant).update("\0").update(key).digest("hex");
	return `tokopt:v1:${digest}`;
}

/** Wires token-opt onto `host`. Every behaviour the host cannot support (see `host.capabilities`) is skipped. */
export function createTokenOpt(host: Host, deps: CoreDeps = {}): void {
	host.setLabel?.("Token opt");
	const flags = deps.flags ?? readFlags();
	const rtkExtensionPresent = deps.rtkExtensionPresent ?? (() => false);
	const rtkBinary = deps.rtkBinary ?? (() => Bun.which("rtk"));
	const caps = host.capabilities;

	async function rewriteWithRtk(command: string, cwd: string): Promise<string | null> {
		if (command.trimStart().startsWith("rtk ")) return null;
		if (rtkExtensionPresent(cwd)) return null;
		const bin = rtkBinary();
		if (!bin) return null;
		const stdout = await runRtk([bin, "rewrite", command], cwd);
		if (stdout === null) return null;
		const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
		if (line.length === 0 || line.includes("\n") || !line.startsWith("rtk ")) return null;
		return line;
	}

	async function readRtkTotalSaved(): Promise<number | null> {
		if (!caps.inProcess) return null;
		const bin = rtkBinary();
		if (!bin) return null;
		const stdout = await runRtk([bin, "gain", "--all", "--format", "json"]);
		return stdout === null ? null : parseRtkTotalSaved(stdout);
	}

	const ledger: Ledger = createLedger({
		asyncWrites: flags.asyncLedger,
		reporter: reportLedgerDrop,
	});
	const tenant = process.env.TOKEN_OPT_TENANT || "local";
	const sink: RemoteSink | null = flags.remoteSink
		? createRemoteSink({
				url: process.env.TOKEN_OPT_TIMESCALE_URL || undefined,
				fallbackPath: join(defaultTokenOptDir(), "sink-fallback.jsonl"),
			})
		: null;
	const sharedUrl = flags.graphKeyedCache ? process.env.TOKEN_OPT_SHARED_CACHE_URL : undefined;
	const sharedCache: SharedCache | null = sharedUrl ? createSharedCache({ url: sharedUrl }) : null;
	const l2 =
		sharedCache === null
			? undefined
			: {
					get: (key: string) => sharedCache.get(l2Key(tenant, key)),
					set: (key: string, value: string) => sharedCache.set(l2Key(tenant, key), value),
					// Singleflight needs the keyed cache and a shared store; off by default.
					acquire: flags.graphSingleflight
						? (key: string, ttlMs: number) => sharedCache.acquire(l2Key(tenant, key), ttlMs)
						: undefined,
				};
	// Same grammar as the session budget: a positive safe integer. Unset or invalid uses the default.
	const graphBudget = flags.graphBudget
		? (parseSessionBudget(process.env.TOKEN_OPT_GRAPH_BUDGET) ?? GRAPH_BUDGET_DEFAULT)
		: undefined;
	const seenTiming = new BoundedSet(SEEN_MAX_ENTRIES);
	const seenTimingUnkeyed = new WeakSet<object>();
	const seenMessages = new BoundedSet(SEEN_MAX_ENTRIES);
	const seenUnkeyed = new WeakSet<object>();
	let sessionCostUsd = 0;
	/** Unrounded dollars per session, so switching away and back never falls back to the rounded cents. */
	const sessionCosts = new Map<string, number>();
	/** One `rtk gain` at a time; hook-driven calls are rate limited and a skipped one schedules a trailing read, /token-status forces a fresh read. */
	const refreshRtkDelta = createTrailingRefresh(readRtkDelta, RTK_REFRESH_MIN_MS);
	const seenResults = new Map<string, BoundedSet>();
	let turnStartedAt: number | null = null;
	let lastMessageEndAt: number | null = null;
	let budget: BudgetState | null = null;
	// F-6: no span-dedupe cache (see read_span): repeats always recompute and book.
	let rtkBaseline: number | null = null;
	let rtkEpoch = 0;
	let rtkBaselineRead: Promise<void> = Promise.resolve();
	let prefixHash: string | null = null;
	let toolsHash: string | null = null;
	function openBudget(): BudgetState | null {
		if (!flags.sessionBudget) return null;
		const limit = parseSessionBudget(process.env.TOKEN_OPT_SESSION_TOKEN_BUDGET);
		return limit === null ? null : { handle: createSessionBudget(limit), limit };
	}
	function beginSession(event: SessionStartEvent): void {
		// F-5: clear (which now resets the skim root) before setting this session's root, and set unconditionally so a session omitting cwd falls back to the process directory instead of inheriting the previous workspace.
		const hadShellShadow = shellFunctions.size > 0 || shellFunctionsOverflow || shellStateUntracked || shellEnvLoaderEvicted || shellEnvEvicted || [...shellEnvOverrides].some(([nm, v]) => isLoaderEnvName(nm) && (v === null || v.length > 0)) || unrecordedHostLoaderEnv(); // F-2 (review): CDPATH/PROMPT_COMMAND/trap hooks (latched in shellStateUntracked) and non-LD loader env (PYTHONPATH/NODE_OPTIONS/RUBYOPT/…) recorded in the previous session survive in the persistent host shell across the clear below, so they must count here (and thus in the shellStateUntracked recomputation below) even when their installation latched no scriptRanTaint, or a later CDPATH-redirected relative script or trusted-bin token under the retained hook/loader takes the existsSync/trusted-bin skip uninspected and a stat-less victim archived in the new session is stamped clean and served under its hash pin // F-4 (round+1): a shell function/alias (or hash -p redirect, recorded in shellFunctions) or persisted LD_/DYLD_ loader installed in the previous session survives in the persistent host shell after the clears below, and its definition never latched scriptRanTaint (the definition token took the trusted-bin skip and executed nothing), so nothing would survive plugin-side: the next session's bare cat would take the trusted-bin skip with fnShadowed now false, host-execute the retained shadow/loader which can spawn a detached mutator, and a stat-less victim archived in the new session would be stamped clean and served under its hash pin after the mutator rewrites it via a runtime-built path
		const hadScriptTaint = scriptRanTaint; // F-4 (review): preserve the latch across the boundary — a detached child spawned by a script in the previous session may outlive it and mutate a stat-less victim archived in the new session, so clearSkimArchive below must be followed by the re-latch at the assignment below instead of stamping new-session victims clean
		clearSkimArchive();
		preRunScriptDigests.clear();
		untrustedScripts.clear();
		scriptRanTaint = hadScriptTaint;
		if (hadScriptTaint) noteSkimScriptRan(); // F-3: re-latch skim-level taint after clearSkimArchive so a detached child surviving the session boundary cannot mutate a new-session stat-less victim served under its hash pin
		shellEnvOverrides.clear();
		hostProfileScanCache.clear(); hostProfileFailClosedKey = null; // F-23/F-32: the recorded-override snapshot is gone, so no cached rc scan may be served into the new session // F-40: the memoized fail-closed verdict is per session/snapshot likewise
		/* F-13: plugin-process HOME is not recorded as host provenance (see hostProfileFunctionShadow) */
		shellEnvLoaderEvicted = false;
		shellEnvEvicted = false;
		shellStateUntracked = hadShellShadow || shellCwd !== null || shellCwdUnknown; // F-4 (round+1): retained host-shell shadow/loader state from the previous session is untracked in the new session, so a bare trusted-PATH token must not take the trusted-bin skip (fnShadowed is cleared below); scoped to this boundary only, since a session with no recorded shadow resets it like before // F-1: a plain cd/pushd/popd/trailing bare cd in the previous session likewise persists host-side with neither shadow nor script taint, so the retained cwd state is untracked here too
		// F-1: shellCwd/shellCwdUnknown are intentionally preserved across the boundary (not reset to null/false): the persistent host shell is still in the previous session's cwd (tracked cd) or an unknown one (pushd/popd/bare cd), so seeding the next session at baseRoot would existsSync-skip a relative script existing only there with no taint latch, and a stat-less victim archived afterwards would be stamped clean; preserving the known cwd inspects that script there and preserving unknown fails closed
		shellFunctions.clear();
		shellFunctionsOverflow = false;
		setSkimWorkspaceRoot(typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : undefined);
		startupCwdInventoryKey = null; inventoryStartupCwd(); // F-45: inventory the persistent shell's startup rc/profile for a cwd-moving cd/pushd/popd before any bash call seeds from the session root
		prefixHash = null;
		toolsHash = null;
		seenResults.clear();
		budget = openBudget();
		try {
			turnStartedAt = null;
			lastMessageEndAt = null;
			const epoch = ++rtkEpoch;
			rtkBaselineRead = readRtkTotalSaved()
				.then((total) => {
					if (epoch === rtkEpoch && total !== null) rtkBaseline = total;
				})
				.catch(() => undefined);
			loadSnapshot(sessionIdOf(event));
		} catch {
			try {
				loadSnapshot("default");
			} catch {
				// fail open
			}
		}
	}

	function loadSnapshot(sessionId: string): void {
		const snap = ledger.load(sessionId);
		// Resume the running cost total: the unrounded one when this process has seen the session, else the persisted cents.
		sessionCostUsd = sessionCosts.get(sessionId) ?? (snap.costCents ?? 0) / 100;
		publish(snap);
	}

	function publish(snap: TokenSavingsSnapshot): void {
		try {
			host.emitSavings?.(snap);
		} catch {
			// fail open
		}
	}

	function record(point: SavingsPoint): void {
		const snap = ledger.record(point);
		publish(snap);
		try {
			sink?.push({
				at: point.at,
				sessionId: activeSession(),
				kind: "savings",
				source: point.source,
				baseline: point.baseline,
				current: point.current,
				saved: point.saved,
			});
		} catch {
			// fail open: the ledger point is already booked; a sink fault must not look like
			// record() failed and trigger a second booking (F-1).
		}
	}

	function spendBudget(text: string): void {
		if (budget) budget.handle.spend(estimateTokens(text));
	}

	/**
	 * Spend attempted exactly once per booking (F-1): booking helpers call this AFTER their
	 * ledger record, so a spend fault is swallowed here instead of propagating to a caller
	 * catch / fail-closed retry that would spend (or re-record) a second time for one emission.
	 * A record fault still propagates before any spend, so a caller retry spends once.
	 */
	function trySpendBudget(text: string): void {
		try {
			spendBudget(text);
		} catch {
			// spend already attempted for this emission; never retry it
		}
	}

	function compressRecord(baseline: number, current: number, text: string): void {
		record({ at: Date.now(), source: "compress", baseline, current, saved: baseline - current });
		trySpendBudget(text);
	}

	/**
	 * Telescoping booking (joined -> normalized -> emitted) with exactly one budget spend of the
	 * emitted text: a normalize point when normalization itself saved, a compress point when the
	 * emitted text shrank below the compress baseline, covering every path (main/rtk/skim) so a
	 * sanitized-but-unshrunk result can never skip spendBudget and exceed the session budget.
	 */
	function bookTelescoped(baseline: number, normalizedTokens: number, emittedText: string): void {
		// F-2: no session-persistent dedupe here. A repeat emission is a genuinely new
		// emission (a repeated identical result or read_span), so it must book its
		// normalize/compress split and spend like any other; the callers above book
		// only on the path that actually returns that emission, exactly once.
		// F-1: never throw, and book the normalize+compress pair in ONE ledger commit
		// (recordMany) instead of two sequential records. A fault between two records
		// previously left the normalize point persisted, so a caller-level retry
		// (toolResult fail-closed catch, read_span catch) re-recorded it and inflated
		// saved tokens. One commit is atomic at the snapshot level; the spend below
		// is attempted exactly once per invocation regardless of faults.
		let spent = false;
		try {
			const emittedTokens = estimateTokens(emittedText);
			const compressBaseline = Math.min(baseline, normalizedTokens);
			const hasNormalize = normalizedTokens < baseline && emittedTokens < baseline;
			const hasCompress = emittedTokens < compressBaseline;
			const points: SavingsPoint[] = [];
			if (hasNormalize && !hasCompress) {
				points.push({
					at: Date.now(),
					source: "normalize",
					baseline,
					current: emittedTokens,
					saved: baseline - emittedTokens,
				});
			} else {
				if (hasNormalize) {
					points.push({
						at: Date.now(),
						source: "normalize",
						baseline,
						current: normalizedTokens,
						saved: baseline - normalizedTokens,
					});
				}
				if (hasCompress) {
					points.push({
						at: Date.now(),
						source: "compress",
						baseline: compressBaseline,
						current: emittedTokens,
						saved: compressBaseline - emittedTokens,
					});
				}
			}
			if (points.length > 0) {
				try {
					const snap = ledger.recordMany(points);
					publish(snap);
					for (const point of points) {
						try {
							sink?.push({
								at: point.at,
								sessionId: activeSession(),
								kind: "savings",
								source: point.source,
								baseline: point.baseline,
								current: point.current,
								saved: point.saved,
							});
						} catch {
							// fail open: points are already booked in one commit
						}
					}
				} catch {
					// swallowed: no retry may re-record points this commit may have persisted
				}
			}
		} catch {
			// swallowed before any record (e.g. estimateTokens): spend still attempted once
		}
		if (!spent) {
			spent = true;
			trySpendBudget(emittedText);
		}
	}

	function capNow(): number {
		return budget ? capFor(budget.handle.tier(), DEFAULT_CAP) : DEFAULT_CAP;
	}

	/**
	 * Head/tail pre-cap applied BEFORE normalization on flag-on paths: normalize expands TABs up to 8x and
	 * neutralizeMixedDirection builds a token per code point, so bounding the raw input to the cap itself
	 * (not 8x it, F-7) keeps that token work bounded by roughly the cap for multi-megabyte hostile output;
	 * expansion past the cap is then shrunk/hard-capped, never emitted or spent (F-1). The omitted marker
	 * keeps the cut honest. Inputs at or under the raw limit are untouched.
	 */
	function preCapRaw(text: string, cap: number): { text: string; omitted: number; markerIndex: number; headAppendedPdi: number } {
		// Bound raw by the tier cap itself (F-4): flooring at DEFAULT_CAP kept expansion
		// work and TAB/isolate growth at the normal-tier size after the tier tightened.
		const rawLimit = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAP;
		if (text.length <= rawLimit) return { text, omitted: 0, markerIndex: -1, headAppendedPdi: 0 };
		const headLen = Math.floor(rawLimit * 0.6);
		const tailLen = rawLimit - headLen;
		// F-1/F-5: escape-aware head cut judged on the FULL text, never by LF-snapping the
		// fragment: a literal LF inside a string payload aborts that sequence in the full
		// scan, so a sequence whose full-text end extends past the cut (including a payload
		// LF only after the cut) truncates the head at its introducer. Sequences ending at
		// or before the cut scan identically in fragment and full text and are kept; a
		// fragment-unterminated tail (grapheme back-off) is then trimmed as before.
		// F-4: bound by the escape-safe prefix of the FULL text first (first introducer
		// whose sequence ends past headLen), then grapheme-slice within that bound in
		// full-text coordinates. Judging seqEnd against head.length (the grapheme
		// fragment, possibly shorter, with stray PDIs dropped/balance PDIs appended)
		// diverged from the full-text normalize scan for sequences ending between
		// the fragment end and headLen. trimUnterminatedEscape finally guarantees no
		// partial sequence survives in the retained fragment itself.
		let headBound = headLen;
		// Native search within the bounded head fragment only (F-3), seqEnd judged on full text clamped just past the cut so a long payload is never walked.
		const headFrag = text.slice(0, headBound);
		ESCAPE_INTRO_RE.lastIndex = 0;
		{
			let m: RegExpExecArray | null;
			while ((m = ESCAPE_INTRO_RE.exec(headFrag)) !== null && m.index < headBound) {
				const seqEnd = escapeSequenceEndAt(text, m.index, headBound + 1);
				if (seqEnd > headBound) {
					headBound = m.index;
					break;
				}
				ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
			}
			ESCAPE_INTRO_RE.lastIndex = 0;
		}
		const headInfo = graphemeSafeSliceInfo(text, headBound);
		const head = trimUnterminatedEscape(headInfo.text);
		const headRetained = headRetainedInput(headInfo, head);
		let tailStart = text.length - tailLen;
		if (tailStart < text.length) {
			const first = text.charCodeAt(tailStart);
			if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
		}
		// F-1 tail: if the cut lands inside an escape spanning it, advance past that sequence (found via a
		// bounded backward window); if inconclusive, start at the next LF, else drop the tail fragment.
		// F-4: forward scan from the start, exactly as the normalize scanner walks the
		// full text (each sequence jumped over, aborting introducers re-scanned). The
		// old 4096-byte backward window was inconclusive for a payload spanning it:
		// it could leak payload when a window LF/introducer was not the sequence the
		// full scan was inside, or drop legitimate tail text after a BEL-terminated
		// sequence by falling back to the next LF. This scan is linear and agrees
		// with normalizeCheckedOutput by construction.
		let dropTail = false;
		{
			// F-3/F-7: bounded window scan identical in logic to escapeAdjustedTailStart, instead of walking every introducer from offset 0 over unbounded text on every call. LF aborts string (C0 abort), CSI (stops at <0x20) and other-ESC (intermediates/final exclude LF) sequences, so the full scanner is aligned at plain text after the last LF before the cut and no sequence starting at/before that LF can span it. No LF in window (and window not at 0) is inconclusive, so drop the tail; a spanning sequence is judged on an extended fragment past the cut and the tail dropped if it runs past the lookahead.
			const windowStart = Math.max(0, tailStart - TAIL_ESCAPE_WINDOW);
			const win = text.slice(windowStart, tailStart);
			const lastLf = win.lastIndexOf("\n");
			// No LF in the window: extend the scan to the last LF before it (or
			// offset 0) rather than dropping the tail, so plain long lines keep
			// their tail and a pre-window sequence resolves past the cut.
			let scanStart = windowStart;
			let scanFrom = lastLf + 1;
			let resyncScan = false;
			if (lastLf === -1 && windowStart > 0) {
				// F-1: bounded backward LF search within a constant budget only (never lastIndexOf/materialization to offset 0 on unbounded text); with no LF in budget, resync at the first introducer in the bounded region, else drop the tail as inconclusive.
				const budgetStart = Math.max(0, tailStart - TAIL_ESCAPE_SCAN_MAX);
				let prevLf = -1;
				for (let e = windowStart; e > budgetStart; ) {
					const cs = Math.max(budgetStart, e - TAIL_ESCAPE_WINDOW);
					const idx = text.slice(cs, e).lastIndexOf("\n");
					if (idx >= 0) { prevLf = cs + idx; break; }
					e = cs;
				}
				if (prevLf >= 0) { scanStart = prevLf + 1; scanFrom = 0; }
				else { scanStart = budgetStart; resyncScan = true; }
			} else if (lastLf === -1) {
				scanStart = 0;
				scanFrom = 0;
			}
			if (!dropTail) {
				const extEnd = Math.min(text.length, tailStart + TAIL_ESCAPE_WINDOW);
				const ext = text.slice(scanStart, extEnd);
				const cutInExt = tailStart - scanStart;
				if (resyncScan) {
					// F-3 (review): as in escapeAdjustedTailStart, never scan forward from offset 0 when no LF is found within TAIL_ESCAPE_SCAN_MAX (unbounded O(n) per call on a multi-megabyte single line); fail closed bounded by dropping the tail.
					dropTail = true;
					tailStart = text.length;
					scanFrom = cutInExt;
				}
				ESCAPE_INTRO_RE.lastIndex = scanFrom;
				let m: RegExpExecArray | null;
				while ((m = ESCAPE_INTRO_RE.exec(ext)) !== null && m.index < cutInExt) {
					const seqEnd = escapeSequenceEndAt(ext, m.index);
					if (seqEnd > cutInExt) {
						// Past the lookahead: scan forward to the terminator and resume the tail after it instead of dropping it.
						tailStart =
							seqEnd >= ext.length && extEnd < text.length
								? escapeSeqEndForward((a, b) => text.slice(a, b), scanStart + m.index, text.length)
								: scanStart + seqEnd;
						break;
					}
					ESCAPE_INTRO_RE.lastIndex = Math.max(seqEnd, m.index + 1);
				}
				ESCAPE_INTRO_RE.lastIndex = 0;
			}
		}
		if (tailStart < text.length) {
			const first = text.charCodeAt(tailStart);
			if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
		}
		// Index-based tail cleanup (F-3/F-4): advance tailStart and slice once, instead of
		// re-slicing the retained tail per dropped code point (O(n^2) on a long mark run).
		// RI parity mirrors headTail: a tail starting on the second RI of a pair drops that
		// orphan, and an odd leading RI run drops whole, so no half-flag survives the marker.
		const isRI = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
		const decodePrev = (e: number): { cp: number; start: number } | null => {
			if (e <= 0) return null;
			const last = text.charCodeAt(e - 1);
			if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
				const hi = text.charCodeAt(e - 2);
				if (hi >= 0xd800 && hi <= 0xdbff)
					return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
			}
			return { cp: last, start: e - 1 };
		};
		if (!dropTail) {
			// Parity is judged once per RI run (F-4): re-counting in original-text
			// coordinates after dropping the orphan would count that dropped RI again
			// and drop a valid pair, so remember the run start already judged.
			let riParityRunStart = -1;
			for (;;) {
				const before = tailStart;
				while (tailStart < text.length) {
					const cp = text.codePointAt(tailStart) ?? 0;
					const isExtend =
						cp === 0x200d ||
						cp === 0x20e3 ||
						(cp >= 0xfe00 && cp <= 0xfe0f) ||
						(cp >= 0xe0100 && cp <= 0xe01ef) ||
						(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
						(MARK_CF_RE !== null && MARK_CF_RE.test(String.fromCodePoint(cp)));
					if (isRI(cp) || !isExtend) break;
					tailStart += cp > 0xffff ? 2 : 1;
				}
				if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
					let runStart = tailStart;
					let count = 0;
					for (let e = tailStart; e > 0; ) {
						const d = decodePrev(e);
						if (!d || !isRI(d.cp)) break;
						if (decodePrev(d.start)?.cp === 0x200d) break;
						runStart = d.start;
						count += 1;
						e = d.start;
					}
					if (runStart !== riParityRunStart) {
						riParityRunStart = runStart;
						if (count % 2 === 1) tailStart += 2;
					}
					// Odd run (F-1): keep the even flag pairs here; only the trailing
					// lone RI is dropped when the tail is sliced below.
				}
				if (tailStart === before) break;
			}
		}
		let tail = dropTail ? "" : text.slice(tailStart);
		if (!dropTail) {
			// Re-sliced below after the ZWJ/parity advances; the initial slice is
			// only the dropTail placeholder (F-3).
			// A ZWJ-joined RI is not a pair component (F-3): drop it before counting leading pairs.
			while (tailStart < text.length && tailStart > 0 && text.charCodeAt(tailStart - 1) === 0x200d) {
				const cp0 = text.codePointAt(tailStart) ?? 0;
				if (cp0 < 0x1f1e6 || cp0 > 0x1f1ff) break;
				tailStart += 2;
			}
			// Parity recheck after the ZWJ-joined drop above shifted tailStart (F-5): the splice
			// below judges pairs from the new start, so re-derive offset from the original run.
			if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
				let offset = 0;
				for (let e = tailStart; e > 0; ) {
					const d = decodePrev(e);
					if (!d || !isRI(d.cp)) break;
					if (decodePrev(d.start)?.cp === 0x200d) break;
					offset += 1;
					e = d.start;
				}
				if (offset % 2 === 1) tailStart += 2;
			}
			// Re-slice from the adjusted start (F-3): the slice taken before the
			// ZWJ-joined/parity drops above still holds those dropped RIs, which
			// would ship after the marker and understate the omitted count when
			// the leading run is even or empty.
			tail = text.slice(tailStart);
			let lead = 0;
			while (tailStart + lead * 2 < text.length) {
				const cp = text.codePointAt(tailStart + lead * 2) ?? 0;
				if (cp < 0x1f1e6 || cp > 0x1f1ff) break;
				lead += 1;
			}
			if (lead % 2 === 1) {
				// F-5: splice a following ZWJ (+ its joined RI) with the lone RI, as
				// spliceLeadingOddRI/headTailWithin do, so no leading ZWJ+RI ships
				// and the dropped ZWJ is counted in the omitted total via tail.length.
				let rest = tailStart + lead * 2;
				if (text.codePointAt(rest) === 0x200d) {
					const joined = text.codePointAt(rest + 1) ?? 0;
					rest += joined >= 0x1f1e6 && joined <= 0x1f1ff ? 3 : 1;
				}
				tail = text.slice(tailStart, tailStart + (lead - 1) * 2) + text.slice(rest);
			}
		}
		const omitted = Math.max(0, text.length - headRetained - tail.length);
		const headAppendedPdi = Math.max(0, head.length - Math.min(head.length, headInfo.retainedOutLength));
		return { text: `${head}\n… omitted ${omitted} chars …\n${tail}`, omitted, markerIndex: head.length, headAppendedPdi };
	}

	/** Balance-appended trailing PDIs of `s` (F-3): closers beyond retainedOut only, never real trailing PDIs which retainedOut keeps. */
	function syntheticTrailingPdi(s: string): number {
		const info = balanceInfo(s);
		return Math.max(0, info.text.length - info.retainedOut.length);
	}
	/** Leading isolate openers of `s` (F-3): synthetic re-openers when the caller knows the tail came from an emission, real text otherwise. */
	function leadingOpenerCount(s: string): number {
		let n = 0;
		while (n < s.length && (s.charCodeAt(n) === 0x2066 || s.charCodeAt(n) === 0x2067 || s.charCodeAt(n) === 0x2068)) n += 1;
		return n;
	}
	/** Units normalizeCheckedOutput drops from retained segment `seg` (F-1): delegated to countStrippedUnits in normalize.ts, which mirrors the actual scanner branch-for-branch, so selector/mark/skin-tone/keycap decisions and prevCp updates for dropped points cannot diverge. Synthetic balance parts are sliced off before counting and never counted (F-3): up to `appendedPdi` trailing PDIs (exact generation count from preCapRaw, or syntheticTrailingPdi) and, for emission tails, `leadingOpeners` leading re-openers (0 for raw preCap tails, where leading openers are real retained text normalize drops). */
	function strippedByNormalize(seg: string, isTail: boolean, appendedPdi = 0, leadingOpeners = 0): number {
		// Mirror normalizeCheckedOutput on the retained segment (F-3/F-7): synthetic
		// balance parts sliced off above were appended at generation and were never
		// original chars, so they are excluded from the count entirely (never added
		// back); only units normalize drops from the remaining segment count.
		// Mark-base decisions come from countStrippedUnits, whose hasMarkBase
		// accepts \p{Nd} like normalize.
		let s = seg;
		if (isTail && leadingOpeners > 0) {
			let n = 0;
			while (n < leadingOpeners && n < s.length && (s.charCodeAt(n) === 0x2066 || s.charCodeAt(n) === 0x2067 || s.charCodeAt(n) === 0x2068)) n += 1;
			s = s.slice(n);
		}
		if (appendedPdi > 0) {
			let n = 0;
			while (n < appendedPdi && n < s.length && s.charCodeAt(s.length - 1 - n) === 0x2069) n += 1;
			if (n > 0) s = s.slice(0, s.length - n);
		}
		return countStrippedUnits(s);
	}
	function normalizeCheckedBounded(
		text: string,
		cap: number,
		knownPriorOmitted = 0,
		knownMarkerIndex = -1,
		knownHeadAppendedPdi = -1,
		knownTailAppendedPdi = -1,
	): {
		text: string;
		sanitized: boolean;
		preCapped: boolean;
		priorOmitted: number;
		preCapOmitted: number;
		preCapMarkerLine: number;
		preCapMarkerIndex: number;
	} {
		const boundedInfo = preCapRaw(text, cap);
		const bounded = boundedInfo.text;
		const result = normalizeCheckedOutput(bounded);
		// Prior omission from the marker preCapRaw just generated (trusted, internal): callers that re-cut the normalized (possibly TAB-expanded) text add this back instead of recomputing from truncated text (F-1/F-2).
		const preCapped = bounded !== text || knownPriorOmitted > 0;
		let priorOmitted = (knownPriorOmitted > 0 ? knownPriorOmitted : 0) + boundedInfo.omitted;
		// F-2: units normalize strips from retained text are true omission too; always add them (split at the marker when present) so a later recut/finalize that creates a marker does not lose stripped raw chars.
		{
			let mIndex = -1;
			let mLen = 0;
			let fromPreCap = false;
			if (boundedInfo.omitted > 0 && boundedInfo.markerIndex >= 0) {
				mIndex = boundedInfo.markerIndex;
				mLen = `\n… omitted ${boundedInfo.omitted} chars …\n`.length;
				fromPreCap = true;
			} else if (boundedInfo.omitted > 0 || knownPriorOmitted > 0) {
				// F-6: a caller-known emission marker index governs by provenance, never closest-to-60/40 over attacker content.
				if (knownMarkerIndex >= 0) {
					const reK = /\n… omitted (\d+) chars …\n/g;
					reK.lastIndex = knownMarkerIndex;
					const km = reK.exec(bounded);
					if (km && km.index === knownMarkerIndex) { mIndex = km.index; mLen = km[0].length; }
				}
			}
			if (mIndex >= 0) {
				const headSeg = bounded.slice(0, mIndex);
				const tailSeg = bounded.slice(mIndex + mLen);
				// F-3: exact synthetic counts only — preCap head closers from generation, emission head closers from balanceInfo's appended count (never generic trailing-PDI counting, which exempts real PDIs), preCap tail leading openers are real (0), emission tail re-openers are the leading opener run.
				// F-4: for a caller-known emission marker use its exact generation-appended PDI counts; syntheticTrailingPdi(headSeg) is 0 on an already-balanced head and a hard-coded tail 0 left generation PDIs counted as stripped originals.
				const callerKnown = !fromPreCap && knownMarkerIndex >= 0 && mIndex === knownMarkerIndex;
				priorOmitted +=
					strippedByNormalize(headSeg, false, fromPreCap ? boundedInfo.headAppendedPdi : callerKnown && knownHeadAppendedPdi >= 0 ? knownHeadAppendedPdi : callerKnown ? (headSeg.match(/\u2069*$/)?.[0].length ?? 0) : syntheticTrailingPdi(headSeg)) +
					strippedByNormalize(tailSeg, true, fromPreCap ? 0 : callerKnown && knownTailAppendedPdi >= 0 ? knownTailAppendedPdi : callerKnown ? (tailSeg.match(/\u2069*$/)?.[0].length ?? 0) : 0, fromPreCap ? 0 : leadingOpenerCount(tailSeg));
			} else {
				// F-2: raw fits pre-cap but normalize strips (and may TAB-expand past cap): stripped retained chars are true omission even with no marker, so a later recut/finalize cannot lose them.
				priorOmitted += strippedByNormalize(bounded, false, boundedInfo.omitted > 0 ? boundedInfo.headAppendedPdi : knownPriorOmitted > 0 && knownHeadAppendedPdi >= 0 ? knownHeadAppendedPdi : syntheticTrailingPdi(bounded));
			}
		}
		// F-3: pre-cap truncation is not sanitization; callers book it as compress, never normalize.
		// F-1: expected index (+0 non-CR / -1 CR-fold) can be marker.index+1 in the non-CR case; snap to the actual marker in the normalized text within 1 so provenance, line and neutralization all key on the real regex index.
		// F-4: map a bounded marker span to its index in the actual normalized output with a unique sentinel probe (replacing only that span, so TAB expansion, Cf stripping and per-line isolate wraps are judged in full-text context), never by re-normalizing the head alone. Fallback: the claim-matching marker nearest the head-only estimate, else -1 (never an unsnapped non-marker index).
		const normalizedMarkerIndexOf = (start: number, len: number, omitted: number): number => {
			// F-2: sentinel probe is trusted only when the sentinel survives exactly once in the probe output (attacker-planted sentinel-shaped content that transforms into it yields 0 or >1 hits -> -1, never first-indexOf) AND the verified position holds the claim-matching genuine marker in the real normalized text. No head-only nearest-marker fallback (that estimate is attacker-influenced).
			// F-4: the sentinel carries per-call randomness, never a deterministic sequence: content planting the old growing variants (or text transforming into them after normalize) exhausted 64 tries and forced -1, neutralizing the genuine marker. A fresh random sentinel cannot be pre-planted; retrying with new randomness covers a probe that transforms it away.
			// F-5: the marker index depends only on the head before it, so map it deterministically from the normalized head length (candidates +-1 cover CR-fold merging of the marker's leading LF) and verify the claim-matching marker there in the real output; no probe span replacement can then shift TAB-column or per-line neutralize context at a line boundary. Sentinel probe remains only as a fallback, now with 64 fresh-random tries.
			const headNormLen = normalizeCheckedOutput(bounded.slice(0, start)).text.length;
			for (const cand of [headNormLen, headNormLen - 1, headNormLen + 1]) { if (cand < 0) continue; const vm = /^\n… omitted (\d+) chars …\n/.exec(result.text.slice(cand)); if (vm !== null && Number(vm[1]) === omitted) return cand; }
			for (let tries = 0; tries < 64; tries += 1) {
				const sentinel = `\n\uE000${randomBytes(16).toString("hex")}tokoptgenuinemarker\uE000\n`;
				if (bounded.includes(sentinel) || result.text.includes(sentinel)) continue;
				const probeOut = normalizeCheckedOutput(bounded.slice(0, start) + sentinel + bounded.slice(start + len)).text;
				const si = probeOut.indexOf(sentinel);
				if (si < 0 || probeOut.indexOf(sentinel, si + 1) >= 0) continue;
				const vm = /^\n… omitted (\d+) chars …\n/.exec(result.text.slice(si));
				if (vm !== null && Number(vm[1]) === omitted) return si;
			}
			return -1;
		};
		let preCapMarkerIndex =
			boundedInfo.omitted > 0 && boundedInfo.markerIndex >= 0
				? normalizedMarkerIndexOf(boundedInfo.markerIndex, `\n… omitted ${boundedInfo.omitted} chars …\n`.length, boundedInfo.omitted)
				: -1;
		let preCapMarkerLine =
			boundedInfo.omitted > 0 && boundedInfo.markerIndex >= 0 && preCapMarkerIndex >= 0
				? result.text.slice(0, preCapMarkerIndex + 1).split("\n").length - 1
				: -1;
		let outText = result.text;
		{
			// Neutralize folded forged markers (U+2028/U+2029/NEL/CR delimiters become LF) regardless of knownPriorOmitted: keep only the marker at the genuine pre-cap position (or, with no pre-cap truncation, the single bounded emission marker mapped through normalize); every other marker in the normalized text is forged content.
			const markerReN = /\n… omitted (\d+) chars …\n/g;
			const outMarkers = [...outText.matchAll(markerReN)];
			if (outMarkers.length > 0) {
				let keepIdx = preCapMarkerIndex;
				if (keepIdx < 0 && boundedInfo.omitted === 0 && knownPriorOmitted > 0) {
					// F-6: keep the caller-known emission marker by provenance, never the closest-to-60/40 marker in attacker-influenced text.
					let knownKept = false;
					if (knownMarkerIndex >= 0) {
						const reK = /\n… omitted (\d+) chars …\n/g;
						reK.lastIndex = knownMarkerIndex;
						const km = reK.exec(bounded);
						if (km && km.index === knownMarkerIndex) {
							keepIdx = normalizedMarkerIndexOf(km.index, km[0].length, Number(km[1]));
							knownKept = keepIdx >= 0;
						}
					}
					if (knownKept && preCapMarkerIndex < 0) {
						preCapMarkerIndex = keepIdx;
						preCapMarkerLine = preCapMarkerIndex >= 0 ? result.text.slice(0, preCapMarkerIndex + 1).split("\n").length - 1 : -1;
					}
				}
				if (outMarkers.length > 0) {
					let rebuilt = "";
					let prevN = 0;
					for (const om of outMarkers) {
						rebuilt += outText.slice(prevN, om.index);
						rebuilt += om.index === keepIdx || om.index + 1 === keepIdx || om.index - 1 === keepIdx ? om[0] : `\n… omitted ${om[1]} chars … \n`;
						prevN = om.index + om[0].length;
					}
					outText = rebuilt + outText.slice(prevN);
				}
			}
		}
		// F-2: neutralizing a forged marker is sanitization: callers must not treat the plain-marker case as unchanged and return undefined (host emits the original forged text).
		// F-2: stripped-by-normalize units added to priorOmitted above are sanitize-only omission, not pre-capping; preCapped must reflect only actual truncation (preCapRaw cut or a caller-known prior), or callers book normalize-only savings as compress.
		return { text: outText, sanitized: result.sanitized || outText !== result.text, preCapped, priorOmitted: Number.isSafeInteger(priorOmitted) ? priorOmitted : 0, preCapOmitted: (knownPriorOmitted > 0 ? knownPriorOmitted : 0) + boundedInfo.omitted, preCapMarkerLine, preCapMarkerIndex };
	}

	function normalizeBounded(text: string, cap: number): string {
		return normalizeCheckedBounded(text, cap).text;
	}

	/**
	 * Final closure pass (F-1): runs AFTER preCap/normalize/shrink composition, whose cuts and
	 * joins (head/marker/tail, balance-reopened isolates, appended PDIs) can recombine a split
	 * escape/Cf/grapheme sequence or leave isolates unbalanced after the last scan. Re-normalizing
	 * strips every such recombined control (fresh balance PDIs included; neutralizeMixedDirection
	 * then re-inserts only balanced wraps), iterating to a fixed point. The +64 slack keeps an
	 * already-shrunk text (cap + omitted marker) from being re-shrunk on every pass.
	 */
	/** Hard cap guarantee (F-1/F-4): never emit more than cap, whatever shrink/balance/re-wrap did. */
	function hardCapFinal(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1): string {
		const limit = cap;
		if (text.length <= limit) return balanceDirectionalIsolates(text, limit);
		// headTail emits budget + omitted marker (F-5): shrink its budget by the marker
		// length (re-measured as the omitted count shifts) so the total never exceeds cap.
		// F-6: thread the known prior so a forged in-text marker cannot replace genuine omission.
		let cut = /\n… omitted \d+ chars …\n/.test(text) ? recutMarkedOmitted(text, cap, priorOmitted, genuineMarkerIndex) : headTailWithin(text, cap);
		for (let i = 0; i < 3 && cut.length > limit; i += 1) {
			const markers = cut.match(/\n… omitted \d+ chars …\n/g);
			const marker = markers?.[markers.length - 1] ?? "";
			if (marker.length === 0) break;
			cut = headTailWithin(text, Math.max(0, limit - marker.length));
		}
		if (cut.length > limit) cut = graphemeSafeSlice(cut, limit);
		const balanced = balanceDirectionalIsolates(cut, limit);
		return balanced.length <= limit ? balanced : graphemeSafeSlice(balanced, limit);
	}

	/**
	 * Checked final closure (F-4): iterate normalize -> hard-cap with a strictly
	 * decreasing budget until a normalize pass fits cap, so the returned text has
	 * just passed normalizeCheckedOutput and fits. Balance-only hardCapFinal output
	 * is never returned directly: shrink cuts may have joined fragments into a
	 * recombined escape/Cf sequence that only a fresh scan can strip. The budget
	 * reaches 0 (empty, checked) in the pathological oscillation case.
	 */
	function finalizeChecked(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1): string {
		// F-2: neutralize marker shapes delimited by CR/U+2028/etc. before the first normalize folds them to LF, where they would become well-formed forged markers invisible to the LF-only provenance search. Genuine markers are LF-delimited by construction and unaffected.
		let cur = neutralizeMixedDelimiterMarkers(text);
		let curIdx = genuineMarkerIndex;
		let budget = cap;
		for (let i = 0; i < 8; i += 1) {
			// F-1: re-neutralize each iteration: a hardCap/bump recombination in the previous pass can recombine a marker split by an escape sequence that normalize would strip.
			cur = neutralizeMixedDelimiterMarkers(cur);
			const normalized = normalizeCheckedOutput(cur).text;
			// F-2: remap the genuine marker index through normalize (CRLF/TAB/Cf shifts exceed index/index+1) instead of reusing the pre-normalize index.
			const remapped = remapMarkerIndexAfterNormalize(cur, normalized, curIdx);
			if (remapped >= 0) curIdx = remapped;
			// F-3: second neutralize pass on the normalized text before any fits-cap return: a marker recombined by normalize stripping a droppable inside it must be broken and re-scanned, never returned as a genuine LF marker.
			const reNeutralized = neutralizeMixedDelimiterMarkers(normalized);
			if (reNeutralized !== normalized) { cur = reNeutralized; continue; }
			if (normalized.length <= cap) {
				if (priorOmitted !== undefined && priorOmitted > 0) {
					const bumped = bumpMarkerByPrior(normalized, priorOmitted, curIdx);
					if (bumped.length <= cap) return bumped;
					cur = bumped;
					continue;
				}
				return normalized;
			}
			const excess = normalized.length - budget;
			budget = Math.max(0, budget - excess - 8);
			cur = hardCapFinal(normalized, budget, priorOmitted, curIdx);
			if (budget === 0) {
				const checked = normalizeCheckedOutput(cur).text;
				return checked.length <= cap ? checked : "";
			}
		}
		const finished = normalizeCheckedOutput(cur).text;
		if (finished.length <= cap) return finished;
		// Guaranteed checked closure (F-4): re-scan the grapheme-safe cut; only a fresh
		// normalize pass that fits cap (or the checked empty string) may be returned.
		const cut = normalizeCheckedOutput(graphemeSafeSlice(finished, cap)).text;
		return cut.length <= cap ? cut : "";
	}

	function finalizeNormalized(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1): string {
		if (!flags.normalizeOutput) return text;
		let cur = text;
		for (let i = 0; i < 4; i += 1) {
			const normalized = normalizeCheckedOutput(cur).text;
			// shrinkToolText can return its input unchanged oversize (saved<=0 once the
			// omitted marker is counted, or editable-source no-op): force a headTail cut
			// then (F-2), so TAB/isolate expansion is bounded at every budget tier.
			// Thread the known prior (F-2/F-8): with it defined recut ignores any
			// in-text marker claim instead of trusting a forged marker.
			let sized =
				normalized.length > cap
					? /\n… omitted \d+ chars …\n/.test(normalized)
						? recutMarkedOmitted(normalized, cap, priorOmitted, genuineMarkerIndex)
						: shrinkToolText(normalized, cap, flags.normalizeOutput).text
					: normalized;
			if (sized.length > cap) sized = hardCapFinal(sized, cap, priorOmitted, genuineMarkerIndex);
			if (sized === cur) return finalizeChecked(sized, cap, priorOmitted, genuineMarkerIndex);
			cur = sized;
		}
		// Iteration cap exhausted (F-2/F-4): never return a fresh normalize unchecked or
		// a balance-only hard cap; close through the checked normalize/hard-cap loop.
		return finalizeChecked(cur, cap, priorOmitted, genuineMarkerIndex);
	}

	/**
	 * Final pass for text already normalized and shrunk (F-2): balance isolates and re-cap
	 * WITHOUT re-running normalizeCheckedOutput, which strips every incoming isolate and
	 * re-wraps each run fresh - losing shrink's balanced PDIs/re-openers, expanding past cap,
	 * and oscillating to the iteration fallback. Shrink cuts of escape-free text cannot
	 * recombine an escape, so balancing is the only closure these paths need.
	 */
	function finalizeAlreadyNormalized(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1): string {
		// F-4/F-9: balance-only closure is sound only for genuinely escape-free text. Any live introducer (recombined by a shrink/emission cut of raw archived text, e.g. read_span flag-off) closes through the checked normalize loop instead of shipping a payload suffix as trusted plain text.
		if (/[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/.test(text)) return finalizeChecked(text, cap, priorOmitted, genuineMarkerIndex);
		// F-5: a marked fragment with a threaded prior but no genuine-marker provenance may be a fragment-local cut whose introducer lived in a discarded fragment (payload suffix now plain); balance-only closure would ship it as trusted tail. Force a fresh full-scan closure.
		// F-7: drop the marker-presence condition: a tail-only fragment (marker in the discarded part) with a threaded prior but no genuine provenance is still fragment-local.
		if (flags.normalizeOutput && !(priorOmitted !== undefined && priorOmitted >= 0 && genuineMarkerIndex >= 0)) return finalizeChecked(text, cap, priorOmitted, genuineMarkerIndex); // F-5: undefined/negative prior or no genuine marker (incl. no-marker tail fragments) never takes balance-only closure on the flagged path
	// F-4: threaded provenance that no longer points at a marker (stale index after a fragment-local cut) cannot prove full-context escape adjustment; a payload suffix fragment must close through a fresh full scan, not balance-only trust.
	// F-7: stale provenance also covers a fragment with no marker at all (marker discarded with the head fragment): verify the threaded index unconditionally on a known-prior flagged call.
	if (flags.normalizeOutput && priorOmitted !== undefined && priorOmitted >= 0 && genuineMarkerIndex >= 0) {
		const markerReF = /\n… omitted \d+ chars …\n/g;
		markerReF.lastIndex = genuineMarkerIndex;
		const atF = markerReF.exec(text);
		if (!(atF !== null && (atF.index === genuineMarkerIndex || atF.index + 1 === genuineMarkerIndex))) return finalizeChecked(text, cap, priorOmitted, genuineMarkerIndex);
	}
		// F-5: marked text is evidence of a prior fragment-local cut whose introducer may live in a discarded fragment (payload suffix now looks plain); without a known prior proving full-context escape adjustment, close through a fresh checked scan instead of balance-only trust.
		// F-3: flag-off clean text must not escalate to finalizeChecked (which folds CRLF to LF; the flag-off main path leaves CRLF verbatim). Dirty flag-off text is sanitized just below; flag-on keeps the escalation.
	if ((priorOmitted === undefined || priorOmitted < 0) && flags.normalizeOutput)
		return finalizeChecked(text, cap, priorOmitted, genuineMarkerIndex);
		// Flag-off: the full control set (bare CR, VT/FF, NEL, U+2028/U+2029, bidi/format)
		// must also escalate - balance-only closure would ship it raw (F-1/F-6). Flag-on
		// already-normalized text legitimately carries balanced isolates, so it keeps
		// the introducer-only gate above.
		if (!flags.normalizeOutput) {
			// F-4: balance-only closure and the sanitize clean branch both judge the retained fragment locally — a payload suffix whose OSC/CSI introducer sat in a discarded fragment looks plain there. A marker without verified provenance (genuineMarkerIndex missing/stale, e.g. remapMarkerIndexAfterNormalize returned -1 on multiple claim-matching markers) is exactly that fragment evidence: force the checked sanitize path, never balance-only shipping.
			const markerAtIdx = (idx: number): boolean => { if (idx < 0) return false; const re = /\n… omitted \d+ chars …\n/y; re.lastIndex = idx; if (re.exec(text) !== null) return true; re.lastIndex = idx + 1; return re.exec(text) !== null; };
			const unverifiedMarker = /\n… omitted \d+ chars …\n/.test(text) && !markerAtIdx(genuineMarkerIndex);
			const staleProvenance = genuineMarkerIndex >= 0 && !markerAtIdx(genuineMarkerIndex);
			// F-5: tail-only/unprovenanced fragment (known prior, no genuine marker) may be payload suffix whose introducer was in discarded head; force checked sanitize like flag-on, never balance-only.
			const unprovenancedTail = genuineMarkerIndex < 0 && priorOmitted !== undefined && priorOmitted >= 0;
			if (hasFlagOffControl(text) || unverifiedMarker || staleProvenance || unprovenancedTail) return sanitizeFlagOff(text, cap, priorOmitted, genuineMarkerIndex, unverifiedMarker || staleProvenance || unprovenancedTail);
		}
		// F-2: balance does not repair RI parity/ZWJ/lone surrogates from shrink cuts.
		const repaired0 = repairGraphemeBoundaries(text, genuineMarkerIndex);
		if (repaired0.text !== text || hasLoneSurrogateIn(text)) {
			const gi = repaired0.markerIndex >= 0 ? closestMarkerIndex(repaired0.text) : -1; // No provenance-trusted marker: never select a forged marker by closeness to the 60/40 split; adj stays at the known prior and bumpMarkerByPrior fails closed to its disclosure.
			const adj = (priorOmitted ?? 0) + (gi >= 0 ? (repaired0.drops[gi] ?? 0) : 0);
			// F-3: pre-bump the genuine marker by the known prior so a fits-cap finalizeChecked return (which ignores adj when nothing recuts) cannot drop it.
			return finalizeChecked(bumpMarkerByPrior(repaired0.text, priorOmitted ?? 0, repaired0.markerIndex >= 0 ? repaired0.markerIndex : genuineMarkerIndex), cap, adj, repaired0.markerIndex >= 0 ? repaired0.markerIndex : genuineMarkerIndex);
		}
		// Balance-only closure (F-4): never re-run normalizeCheckedOutput here - it strips
		// shrink-inserted balanced PDIs/re-openers, re-wraps runs fresh, and can expand past
		// cap or lose isolate pairing. Shrink/balance cuts of already-checked text cannot
		// recombine an escape, so balancing plus a cap-inclusive shrink is the only closure.
		let cur = balanceDirectionalIsolates(text);
		let recutApplied = false;
		let priorInRecut = false;
		// Claim of the marker recutMarkedOmitted just generated (F-1): the recut marker sits at a new index/claim, so later repair/bump must key on it, never the pre-recut genuineMarkerIndex/prior alone.
		let recutClaim = -1;
		const recutWithPrior = (t: string): string => {
			recutApplied = true;
			const out = recutMarkedOmitted(t, cap, priorOmitted, genuineMarkerIndex);
			// F-3: only suppress the later bump when the recut actually incorporated the prior (a marker claiming >= prior); stale/missing-marker recuts fall back to headTailWithin and must not lose the prior.
			const rms = [...out.matchAll(/\n… omitted (\d+) chars …\n/g)];
			const rClaim = rms.filter((m) => Number(m[1]) >= (priorOmitted ?? 0)).sort((a, b) => Math.abs(a.index - out.length * 0.6) - Math.abs(b.index - out.length * 0.6))[0];
			priorInRecut = priorOmitted !== undefined && priorOmitted >= 0 && rClaim !== undefined;
			recutClaim = rClaim !== undefined ? Number(rClaim[1]) : -1;
			return out;
		};
		for (let i = 0; i < 3 && cur.length > cap; i += 1) {
			if (/\n… omitted \d+ chars …\n/.test(cur)) {
				cur = balanceDirectionalIsolates(recutWithPrior(cur), cap);
			} else {
				const shrunk = shrinkToolText(cur, cap, true).text;
				if (shrunk.length < cur.length) {
					priorInRecut = false;
					// F-2: locate the shrink-generated marker by claim/index like the recut path, so repair/bump key on it instead of the stale pre-loop index.
					const kms = [...shrunk.matchAll(/\n… omitted (\d+) chars …\n/g)];
					if (kms.length > 0) {
						const best = kms.reduce((a, b) => {
							const dev = (m: RegExpExecArray): number => { const h = m.index; const t = shrunk.length - m.index - m[0].length; const tot = h + t; return Math.abs(h - tot * 0.6) + Math.abs(t - tot * 0.4); };
							return dev(b) < dev(a) ? b : a;
						});
						recutApplied = true;
						recutClaim = Number(best[1]);
					}
					cur = balanceDirectionalIsolates(shrunk, cap);
				} else cur = balanceDirectionalIsolates(recutWithPrior(cur), cap);
			}
		}
		const done = cur.length <= cap ? cur : balanceDirectionalIsolates(recutWithPrior(cur), cap);
		// F-1: after a recut the genuine marker is the recut-generated one at its new index/claim in `done`; re-locate it by claim (unique claim-matching marker, else closest) instead of reusing the pre-recut index, which misses and neutralizes it.
		const doneMarkerIdx = ((): number => {
			if (!recutApplied || recutClaim < 0) return genuineMarkerIndex;
			const hits = [...done.matchAll(/\n… omitted (\d+) chars …\n/g)].filter((m) => Number(m[1]) === recutClaim);
			if (hits.length === 1) return (hits[0] as RegExpExecArray).index;
			const ci = closestMarkerIndex(done);
			if (ci < 0) return -1;
			const all = [...done.matchAll(/\n… omitted (\d+) chars …\n/g)];
			const cm = all[ci];
			return cm !== undefined && Number(cm[1]) === recutClaim ? cm.index : -1;
		})();
		const effectivePrior = recutApplied && recutClaim >= 0 ? Math.max(priorOmitted ?? 0, recutClaim) : (priorOmitted ?? 0);
		const repairedDone = repairGraphemeBoundaries(done, doneMarkerIdx);
		if (repairedDone.text !== done || hasLoneSurrogateIn(done)) {
			const gi = repairedDone.markerIndex >= 0 ? closestMarkerIndex(repairedDone.text) : -1; // No provenance-trusted marker: fail closed to effectivePrior instead of a closest-to-split forged marker.
			// F-1: adj must start from the recut claim (already prior+recut increment), not prior alone on a trusted miss (drops 0), or finalizeChecked appends a prior-only marker understating omission by the recut increment.
			const adj = effectivePrior + (gi >= 0 ? (repairedDone.drops[gi] ?? 0) : 0);
			// Marker index in repaired text: repair shifts it only by head-tail drops before it; re-locate by expected claim (recutClaim+drops) when unique.
			const repairedIdx = ((): number => {
				const want = recutClaim >= 0 ? recutClaim + (gi >= 0 ? (repairedDone.drops[gi] ?? 0) : 0) : -1;
				if (want >= 0) {
					const hits = [...repairedDone.text.matchAll(/\n… omitted (\d+) chars …\n/g)].filter((m) => Number(m[1]) === want);
					if (hits.length === 1) return (hits[0] as RegExpExecArray).index;
				}
				return repairedDone.markerIndex >= 0 ? repairedDone.markerIndex : doneMarkerIdx;
			})();
			return finalizeChecked(bumpMarkerByPrior(repairedDone.text, adj, repairedIdx), cap, adj, repairedIdx);
		}
		// F-3: a balance trim to cap cuts the text end (not a marker-adjacent end,
		// so repairGraphemeBoundaries never sees it): a dangling ZWJ or lone RI
		// just before the appended PDIs must close through the checked loop.
		// F-7: check the text end unconditionally - a balance trim may leave
		// done.length < cap, and `text` here is the pre-balance text.
		{
			const pdis = done.match(/\u2069*$/)?.[0] ?? "";
			const coreEnd = done.slice(0, done.length - pdis.length);
			const stripped = stripUnsafeTail(coreEnd);
			if (stripped !== coreEnd) {
				const dropped = coreEnd.length - stripped.length;
				let adjusted = stripped + pdis;
				const markerRe = /\n… omitted (\d+) chars …\n/g;
				let last: RegExpExecArray | null = null;
				let mm: RegExpExecArray | null;
				while ((mm = markerRe.exec(adjusted)) !== null) last = mm;
				if (last !== null)
					adjusted =
						adjusted.slice(0, last.index) +
						`\n… omitted ${Number(last[1]) + dropped} chars …\n` +
						adjusted.slice(last.index + last[0].length);
				return finalizeChecked(adjusted, cap, (priorOmitted ?? 0) + dropped, genuineMarkerIndex);
			}
		}
		// F-1: when no over-cap recut ran, priorOmitted (stripped-by-normalize + pre-cap chars counted against the normalized length by shrink/preCapRaw) is not yet in the in-text marker claim — add it to the genuine marker (provenance index when threaded, else the closest genuine split) so the common cap-fitting case does not understate omission.
		if (!priorInRecut && ((priorOmitted !== undefined && priorOmitted > 0) || effectivePrior > 0)) {
			// F-3/F-2: apply the prior even when `done` carries no marker (bumpMarkerByPrior appends the disclosure) and recut the bumped text so the prior survives the over-cap path too; key on the shrink/recut-generated marker (doneMarkerIdx/effectivePrior) when present.
			const bumpPrior = Math.max(priorOmitted ?? 0, effectivePrior);
			const bumpIdx = recutApplied && recutClaim >= 0 ? doneMarkerIdx : genuineMarkerIndex;
			const bumped = bumpMarkerByPrior(done, bumpPrior, bumpIdx);
			if (bumped.length <= cap) return bumped;
			return balanceDirectionalIsolates(recutMarkedOmitted(bumped, cap, bumpPrior, bumpIdx), cap);
		}
		return done;
	}

	/** F-4: with normalizeOutput off, ESC/C1/bare-CR payloads still never ship raw - a controlled emission is closed through the checked normalize loop instead of the host emitting the original. Clean text is returned unchanged. */
	function sanitizeFlagOff(text: string, cap: number, priorOmitted?: number, genuineMarkerIndex = -1, forceSanitize = false): string {
		if (flags.normalizeOutput) return text;
		// F-4: a threaded genuine index that no longer points at a marker (remap ambiguity / fragment-local cut) cannot prove full-context escape adjustment — the clean branch would judge a retained payload suffix segment-locally and ship it plain. Force the checked dirty path instead.
		let staleGenuine = false;
		if (genuineMarkerIndex >= 0) {
			const atIdx = /\n… omitted \d+ chars …\n/y;
			atIdx.lastIndex = genuineMarkerIndex;
			staleGenuine = atIdx.exec(text) === null;
			if (staleGenuine) { atIdx.lastIndex = genuineMarkerIndex + 1; staleGenuine = atIdx.exec(text) === null; }
		}
		if (!forceSanitize && !staleGenuine && !hasFlagOffControl(text)) {
			// F-3: CRLF is benign here, so first break mixed-delimiter (CRLF etc.) forged markers the LF-only test below would miss; each broken marker adds one char, so shift the genuine index by breaks before it.
			const mixed = neutralizeMixedDelimiterMarkers(text);
			// F-4: a break/neutralization/prior disclosure can push an at-cap clean text over cap; close any overflow through recut (headTailWithin fallback) so the hard cap holds on this branch too.
			const capClean = (s: string, omitted: number, markerIndex: number): string => { if (s.length <= cap) return s; const recut = recutMarkedOmitted(s, cap, omitted, markerIndex); return recut.length <= cap ? recut : headTailWithin(s, cap, Math.max(0, omitted)); };
			if (!/\n… omitted \d+ chars …\n/.test(mixed)) return capClean(mixed, priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : -1, -1);
			const cleanMarkers = [...mixed.matchAll(/\n… omitted (\d+) chars …\n/g)];
			let keepPos = -1;
			if (genuineMarkerIndex >= 0) {
				let adjGenuine = genuineMarkerIndex;
				for (const mm of text.matchAll(/([\r\n\u2028\u2029\u0085\u000b\u000c]+)… omitted (\d+) chars …([\r\n\u2028\u2029\u0085\u000b\u000c]+)/g)) {
					if (mm.index >= genuineMarkerIndex) break;
					const preOk = (mm[1] as string).endsWith("\n") && !((mm[1] as string).length > 1 && (mm[1] as string).charCodeAt((mm[1] as string).length - 2) === 0x0d);
					if (!preOk || !(mm[3] as string).startsWith("\n")) adjGenuine += 1;
				}
				keepPos = cleanMarkers.findIndex((om) => om.index === adjGenuine || om.index + 1 === adjGenuine);
			} else if (priorOmitted !== undefined && priorOmitted > 0) {
				// F-6: never keep/bump an unverified marker in the clean branch, even a sole marker whose claim exactly equals priorOmitted: without provenance it has no markerSplitPlausible/markedSplitRangeAccepts verification, so a forged marker tuned to the prior would frame following lines as genuine tail. keepPos stays -1; all markers neutralize and the fail-closed disclosure (prior+maxClaim) is appended below.
			}
			if (keepPos < 0) { const neutralized = mixed.replace(/\n… omitted (\d+) chars …\n/g, "\n… omitted $1 chars … \n"); if (priorOmitted !== undefined && priorOmitted > 0) { const maxClaim = cleanMarkers.reduce((mx, om) => Math.max(mx, Number(om[1])), 0); const disc = `\n… omitted ${priorOmitted + maxClaim} chars …\n`; return capClean(neutralized + disc, priorOmitted + maxClaim, neutralized.length); } return capClean(neutralized, priorOmitted ?? -1, -1); } // No verified marker: fail-closed disclosure covers prior + the largest claim present, never understating a genuine shifted claim (F-3).
			let rebuiltClean = "";
			let prevClean = 0;
			let keepIndex = -1;
			let keepClaim = 0;
			cleanMarkers.forEach((om, i) => {
				rebuiltClean += mixed.slice(prevClean, om.index);
				// Only a verified genuine marker reaches here (keepPos >= 0 implies genuineMarkerIndex >= 0 above); an unverified marker is neutralized in the keepPos < 0 branch and never bumped by the prior.
				const claim = priorOmitted !== undefined && priorOmitted > 0 ? Math.max(Number(om[1]), priorOmitted) : Number(om[1]); // F-3: a shifted genuine claim plus the prior, never prior-only.
				if (i === keepPos) { keepIndex = rebuiltClean.length; keepClaim = claim; }
				rebuiltClean += i === keepPos ? `\n… omitted ${claim} chars …\n` : `\n… omitted ${om[1]} chars … \n`;
				prevClean = om.index + om[0].length;
			});
			return capClean(rebuiltClean + mixed.slice(prevClean), keepClaim, keepIndex);
		}
		// F-3: pre-cap before normalizing (the bounded path flag-on uses) so a whole skim span/ZWJ run cannot make normalizeCheckedOutput's per-point lookahead quadratic/unbounded.
		// F-5: neutralize marker-shaped lines delimited by bare CR/U+2028/U+2029/NEL/VT/FF before normalize folds them to LF, where the LF-only genuine search below can no longer tell a forged boundary from a generated one.
		const boundedInfo = preCapRaw(neutralizeMixedDelimiterMarkers(text), cap);
		const preNorm = boundedInfo.text;
		let normalized = normalizeCheckedOutput(preNorm).text;
		// F-2: chars normalize strips from retained head/tail (balanced isolates included) were counted retained by shrink/emission; add them to the genuine marker even when the stripped text then fits cap.
		let adjustedOmitted: number | undefined;
		let untrustedMarker = false;
		let postMarkerIndex = -1;
		{
			const markerRe = /\n… omitted (\d+) chars …\n/g;
			const genuine = (s: string): RegExpExecArray | null => {
				let best: RegExpExecArray | null = null;
				let bestDev = Infinity;
				let m: RegExpExecArray | null;
				markerRe.lastIndex = 0;
				while ((m = markerRe.exec(s)) !== null) {
					const h = m.index;
					const t = s.length - m.index - m[0].length;
					const dev = Math.abs(h - (h + t) * 0.6) + Math.abs(t - (h + t) * 0.4);
					if (dev < bestDev) { bestDev = dev; best = m; }
				}
				return best;
			};
			// F-2: when preCapRaw truncated, the genuine marker is at boundedInfo.markerIndex by construction — take it by provenance, never by closest-to-60/40 search over attacker content (a forged marker near the split must not win). The normalized counterpart is anchored at the normalized head length derived from that index.
			let preM = genuine(preNorm);
			let trustedMarker = false;
			if (genuineMarkerIndex >= 0) {
				markerRe.lastIndex = genuineMarkerIndex;
				const atG = markerRe.exec(preNorm);
				if (atG !== null && atG.index === genuineMarkerIndex) { preM = atG; trustedMarker = true; }
				markerRe.lastIndex = 0;
			}
			if (boundedInfo.omitted > 0 && boundedInfo.markerIndex >= 0) {
				markerRe.lastIndex = boundedInfo.markerIndex;
				const atIdx = markerRe.exec(preNorm);
				if (atIdx !== null && atIdx.index === boundedInfo.markerIndex) { preM = atIdx; trustedMarker = true; }
				markerRe.lastIndex = 0;
			}
			let postM = genuine(normalized);
			if (preM !== null && boundedInfo.omitted > 0) {
				const headSeg = preNorm.slice(0, preM.index);
				const expected = normalizeCheckedOutput(headSeg).text.length + (headSeg.endsWith("\r") ? -1 : 0);
				let best: RegExpExecArray | null = null;
				let bestDev = Infinity;
				markerRe.lastIndex = 0;
				let mm2: RegExpExecArray | null;
				while ((mm2 = markerRe.exec(normalized)) !== null) {
					const dev = Math.abs(mm2.index - expected);
					if (dev < bestDev) { bestDev = dev; best = mm2; }
				}
				if (best !== null) postM = best;
			}
			if (preM !== null && postM !== null) {
				const known = priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0;
				// F-1: never trust the in-text claim when prior is undefined (raw/non-truncated text): a forged marker must not supply the omission base. Only a preCapRaw-generated marker (boundedInfo.omitted>0) or an explicit prior>0 is trusted.
				// F-4: with no threaded prior, a strictly plausible in-text marker (60/40 split within slack, claim at least the marker length, bounded claim and total — the trusted-emission gates in recutMarkedOmitted) may supply the base so a genuine headTail/preCap omission is not laundered by recomputing from the truncated text; an implausible marker supplies nothing.
				const base =
					boundedInfo.omitted > 0 ? known + boundedInfo.omitted
					: priorOmitted !== undefined && priorOmitted >= 0 ? priorOmitted
					: -1;
				// F-1: count units normalize actually drops in retained segments, not net length diff (which counts balance-appended PDIs/synthetic re-openers in preNorm and lets TAB expansion/isolate wraps cancel real stripping). Balance-appended PDIs are excluded via retainedOut; tail synthetic leading openers are excluded; expansions in normalized never subtract.
				// F-3: judge escapes in seg coordinates via strippedByNormalize, never balanceInfo retainedOut (stray-PDI drops recombine ESC+PDI+CSI into a phantom escape and overcount kept payload as dropped).
				const headSegF1 = preNorm.slice(0, preM.index);
				const tailSegF1 = preNorm.slice(preM.index + preM[0].length);
				const trailRunF1 = (s: string): number => { let n = 0; while (n < s.length && s.charCodeAt(s.length - 1 - n) === 0x2069) n += 1; return n; };
				const fromPreCapF1 = boundedInfo.omitted > 0;
				// Trusted emission/shrink segments already carry balance-appended trailing PDIs and synthetic tail re-openers: syntheticTrailingPdi is 0 on an already-balanced head, so exclude the full trailing PDI run (and leading re-openers on the tail) before counting, or synthetic parts inflate the stripped/original claim. Pre-cap segments use their exact generation counts (tail is raw there).
				// F-5: unified balance-part counting with normalizeCheckedBounded — exclude only generation-appended PDIs (exact preCap count, else syntheticTrailingPdi depth-many closers) and count no tail leading openers as synthetic (emission tails carry none; preCap tails are raw). Excluding the full trailing-PDI/leading-opener runs classified real copied PDIs/openers as synthetic here while the bounded path counted them, misstating adjustedOmitted outside markedSplitOmittedRange.
				void trailRunF1;
				const stripped =
					strippedByNormalize(headSegF1, false, fromPreCapF1 ? boundedInfo.headAppendedPdi : trustedMarker ? trailRunF1(headSegF1) : syntheticTrailingPdi(headSegF1)) +
					strippedByNormalize(tailSegF1, true, fromPreCapF1 ? 0 : trustedMarker ? trailRunF1(tailSegF1) : 0, fromPreCapF1 ? 0 : leadingOpenerCount(tailSegF1));
				if (base >= 0 && trustedMarker && Number.isSafeInteger(base)) {
					adjustedOmitted = base + stripped;
					// F-1/F-6: neutralize every other marker-shaped line in retained head/tail so finalize cannot select/bump a forged closest marker and add adjustedOmitted again; only the genuine marker carries it.
					{
						let rebuilt = "";
						let prev = 0;
						for (const om of normalized.matchAll(/\n… omitted (\d+) chars …\n/g)) {
							rebuilt += normalized.slice(prev, om.index);
							if (om.index === postM.index) postMarkerIndex = rebuilt.length;
							rebuilt += om.index === postM.index ? `\n… omitted ${adjustedOmitted} chars …\n` : `\n… omitted ${om[1]} chars … \n`;
							prev = om.index + om[0].length;
						}
						normalized = rebuilt + normalized.slice(prev);
					}
				} else {
					// F-1/F-4: no trusted marker (base=-1, e.g. read_span flag-off with prior -1): a strictly plausible in-content marker must never supply the omission framing or locate the recut — that lets a planted file frame following attacker lines as a genuine tail. Neutralize every marker-shaped line (trailing space breaks the framing pattern) so downstream recut/finalize sees content only, and carry only the true stripped+preCap omission.
					untrustedMarker = true;
					adjustedOmitted = stripped + boundedInfo.omitted + (priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0);
					normalized = normalized.replace(/\n… omitted (\d+) chars …\n/g, "\n… omitted $1 chars … \n");
				}
			} else if (postM !== null && !trustedMarker) {
				normalized = normalized.replace(/\n… omitted (\d+) chars …\n/g, "\n… omitted $1 chars … \n");
			}
		}
		// F-4: no adjusted marker carried a prior (base=-1 / no genuine marker):
		// carry the exact stripped count (never net-length arithmetic, which TAB
		// expansion/isolate wraps can clamp to 0) as the prior for recut/finalize
		// so stripped retained chars are not lost from the final claim.
		// F-6: keep the no-marker fallback separate from adjustedOmitted (which means "already written into normalized's genuine marker") — assigning it unconditionally made the undefined branch in the final bump dead and conflated the two cases.
		let fallbackOmitted: number | undefined;
		if (adjustedOmitted === undefined) {
			fallbackOmitted =
				strippedByNormalize(preNorm, false, boundedInfo.omitted > 0 ? boundedInfo.headAppendedPdi : syntheticTrailingPdi(preNorm)) +
				boundedInfo.omitted +
				(priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0);
		}
		if (normalized.length > cap && /\n… omitted \d+ chars …\n/.test(normalized)) {
			// Raw-derived text (F-5): any marker here is attacker content, never a trusted add-back; recompute from the true normalized length. An adjusted genuine marker instead supplies its true omission.
			const recut = recutMarkedOmitted(normalized, cap, adjustedOmitted ?? fallbackOmitted ?? priorOmitted ?? -1, postMarkerIndex);
			if (!/[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/.test(recut)) return recut;
		}
		const finalized = finalizeChecked(normalized, cap, adjustedOmitted ?? fallbackOmitted ?? priorOmitted ?? -1, postMarkerIndex);
		// F-2: finalizeChecked re-normalizes/recuts from the stripped text, so chars it strips (or drops before any marker existed) must still be counted in the claim: bump the final marker by the uncounted retained delta (finalize's own recut drops are already in its claim, hence the subtraction), or by the pre-sanitize stripped+prior+pre-cap total when no adjusted marker was carried in.
		{
			// F-3/F-4: no closest-to-60/40 selection. Only a marker already written into `normalized` as the adjusted genuine marker (adjustedOmitted defined) may be edited/threaded into recut, and only at its threaded provenance index in finalized text.
			const allFinalMarkers = [...finalized.matchAll(/\n… omitted (\d+) chars …\n/g)];
			const fm = adjustedOmitted !== undefined && postMarkerIndex >= 0 ? (allFinalMarkers.find((m) => m.index === postMarkerIndex || m.index + 1 === postMarkerIndex) ?? null) : null;
			if (fm !== null && Number.isSafeInteger(Number(fm[1]))) {
				// F-6: one consistent rule — add back exactly what finalizeChecked could not have carried: the adjusted total when its marker was neutralized (untrusted) or absent from normalized (fallback total when adjustedOmitted was never written into a marker); when normalized's genuine marker already carries adjustedOmitted, only the exact second-pass stripped count is new.
				// F-1/F-7: finalizeChecked already received adjusted/fallback as its prior (bumpMarkerByPrior delta is prior-claim, recut add-backs preserve it), so only the shortfall below the carried total is new. Never add strippedByNormalize(normalized): normalized already contains synthetic balanced isolates that countStrippedUnits counts as Cf drops, triple-counting omission.
				void untrustedMarker;
				const carried = adjustedOmitted ?? fallbackOmitted ?? (priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0);
				let add = Math.max(0, carried - Number(fm[1]));
				if (add > 0) {
					// F-6: growing the claim can push the text past cap when the digit count grows; recut at cap with the new total instead of returning over-cap.
					// F-2: finalizeChecked already received `carried` as its prior (fallback case), so editing fm by the shortfall double-counts when fm is finalize's own appended marker; append the carried disclosure instead and let recut carry it by provenance.
					if (adjustedOmitted === undefined && fallbackOmitted !== undefined) {
						const bumped = `${finalized}\n… omitted ${carried} chars …\n`;
						return bumped.length <= cap ? bumped : recutMarkedOmitted(bumped, cap, carried, finalized.length);
					}
					const bumped = finalized.slice(0, fm.index) + `\n… omitted ${Number(fm[1]) + add} chars …\n` + finalized.slice(fm.index + fm[0].length);
					return bumped.length <= cap ? bumped : recutMarkedOmitted(bumped, cap, Number(fm[1]) + add, fm.index);
				}
			} else {
				const carried0 = adjustedOmitted ?? fallbackOmitted ?? (priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0);
				if (carried0 > 0 && !allFinalMarkers.some((m) => Number(m[1]) >= carried0)) {
					const bumped0 = `${finalized}\n… omitted ${carried0} chars …\n`;
					return bumped0.length <= cap ? bumped0 : recutMarkedOmitted(bumped0, cap, carried0, finalized.length);
				}
			}
		}
		return finalized;
	}

	function activeSession(): string {
		return ledger.snapshot()?.sessionId ?? "default";
	}

	async function runGraph(args: string[], call: ToolCall): Promise<ToolOutput> {
		if (args[0] === "extract") {
			return {
				content: [{ type: "text" as const, text: "graphify extract is not spawned" }],
				isError: true,
			};
		}
		const result = await runGraphify(call.cwd ?? process.cwd(), args, call.signal, {
			budget: graphBudget,
			keyedCache: flags.graphKeyedCache,
			l2,
		});
		const ok = result.exitCode === 0;
		// Bookkeeping is fail-open: a ledger fault must never replace a graph answer the model already has.
		try {
			const graphReady = graphReadyFlag(call.cwd);
			if (ok && Number.isSafeInteger(result.ms) && result.ms >= 0) {
				publish(ledger.notePerf({ lastQueryMs: result.ms, graphReady }));
			} else {
				publish(ledger.notePerf({ graphReady }));
			}
			// A cache hit replays text whose savings were already recorded, and an error text saved nothing.
			if (ok && !result.cached) {
				const measured = graphDelta(result.text);
				const estimate = estimateTokens(result.text);
				record(
					measured
						? {
								at: Date.now(),
								source: "graph",
								baseline: measured.baseline,
								current: measured.current,
								saved: measured.saved,
							}
						: { at: Date.now(), source: "graph", baseline: estimate, current: estimate, saved: 0 },
				);
			}
		} catch {
			// fail open
		}
		return ok
			? { content: [{ type: "text" as const, text: result.text }] }
			: { content: [{ type: "text" as const, text: result.text }], isError: true };
	}

	// The graph tools run a local program, so a host that is not in this process cannot offer them.
	if (caps.inProcess) {
		host.registerTool({
			name: "graph_query",
			label: "Graph query",
			description: "Query the local graphify graph. Returns CLI text, not graph.json.",
			parameters: { question: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["query", str(params.question)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_query failed" }], isError: true };
				}
			},
		});
	}

	host.registerTool({
		name: "read_span",
		label: "Read span",
		description: "Return up to 200 archived skim lines for a path; pass expectedHash from the skim marker to pin that version. For stat-pinned entries this stats and re-reads/hashes the on-disk file by fd on every span, so it touches disk.",
		parameters: { path: "string", start: "number", end: "number", expectedHash: "string" },
		async execute(params, call) {
			try {
				const path = params.path;
				const start = typeof params.start === "number" ? params.start : Number(params.start);
				const end = typeof params.end === "number" ? params.end : Number(params.end);
				if (typeof path !== "string" || path.length === 0) {
					return {
						content: [{ type: "text", text: "token-opt: read_span rejected" }],
						isError: true,
					};
				}
				if (
					!Number.isSafeInteger(start) ||
					start < 1 ||
					!Number.isSafeInteger(end) ||
					end < start ||
					end - start > 199
				) {
					return {
						content: [{ type: "text", text: "token-opt: read_span rejected" }],
						isError: true,
					};
				}
				const expectedHash =
					typeof params.expectedHash === "string" && params.expectedHash.length > 0
						? params.expectedHash
						: undefined;
				const spanCwdRaw = call?.cwd; // F-9: only host-supplied call.cwd proves the base; params.cwd is not a declared tool parameter and caller/model-supplied values must not defeat spanOmittedRel
				const spanCwd = typeof spanCwdRaw === "string" && spanCwdRaw.length > 0 ? spanCwdRaw : undefined; // F-3/F-8: resolve relative span paths against the calling cwd, not only the session root
				const spanOmittedRel = spanCwd === undefined && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path); // F-2 (review): omitted cwd + relative path has no proven resolution base, so resolving against the skimWorkspaceRoot() fallback could serve another workspace's archived body (revalidated against that workspace's unchanged file) as this call's current content; fail closed like the omitted-cwd rememberSkim skip on the read path
				inventoryStartupCwd(true); // F-45: re-inventory (recorded HOME/ZDOTDIR/XDG may have been recorded after session start) so a startup rc cd latches shellCwdUnknown before the mismatch/unknown checks below
				const spanShellCwdMismatch = shellCwd !== null && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) && ((): boolean => { const canonCwd = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } }; return canonCwd(spanCwd ?? skimWorkspaceRoot()) !== canonCwd(shellCwd); })(); // F-27: a correctly tracked plain cd leaves shellCwdUnknown clear while shellCwd=B may differ from spanCwd/session root A, so resolving a relative span against A would stat/content-pin revalidate A's unchanged file and serve A as B's current content; fail closed when the tracked shell cwd does not match the span base
				const text = spanOmittedRel || spanShellCwdMismatch || (startupCwdProvenanceUnknown && shellCwd === null && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) || (shellCwdUnknown && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) ? null : scriptRanTaint // F-71/F-73: with no tracked shell cwd (shellCwd null) startup-cwd provenance is unproven, so a relative span resolved against the session root may serve that root's stat-pinned body as the true (possibly startup-cd'd) cwd's content; fail closed until a tracked cd or a proven clean startup inventory clears it. spanShellCwdMismatch above already blocks when a tracked shellCwd differs from the supplied span base // F-12: shellCwdUnknown (alias/sourced/indirect cd latched an unresolvable true shell cwd) means a relative span may intend that unknown cwd B, so resolving via spanCwd/session root A could serve A's stat-pinned body (revalidated against unchanged A) as B's current content — fail closed for relative paths; absolute paths are cwd-independent && skimEntryIsStatLess(path, spanCwd) ? null : readSkimSpan(path, start, end, expectedHash, spanCwd); // F-4: stat-less entries archived after a script ran in this session may carry a detached child's mutation with no on-disk revalidation, so fail closed at the handler too
				if (text === null) {
					return {
						content: [{ type: "text", text: "token-opt: path not in skim archive" }],
						isError: true,
					};
				}
				// Normalize before the line cap: bare CR/U+2028/NEL/VT/FF only become LF during
				// normalization, so capping raw \n lines first could emit far more than 200 lines.
				const spanCap = capNow();
				const checkedSpan = flags.normalizeOutput ? normalizeCheckedBounded(text, spanCap) : null;
				// Flag-off always routes through sanitizeFlagOff (it no-ops on clean
				// text) so no control class bypasses it via a narrower pre-check (F-1).
				const normalized = checkedSpan ? checkedSpan.text : sanitizeFlagOff(text, spanCap, -1);
				// F-2: CR-to-LF folding can expand one retained line past 200 lines;
				// a blind slice(0,200) would cut away the preCapRaw marker and tail.
				// Cap lines around the marker, adding dropped chars to its claim.
				let lineCapDropped = 0;
				let insertedOmitted = -1;
				let cappedMarkerIndex = -1;
				// Flag-off pre-cap omission computed once (F-5): sanitizeFlagOff may have
				// inserted/adjusted a genuine marker even when the per-line regex or a
				// re-run check below misses it (CR-folding/adjustment), so this true
				// pre-cap amount must anchor spanPrior instead of the truncated length.
				// F-2: only a span sanitizeFlagOff actually changed (hasFlagOffControl) may anchor spanPrior to a hypothetical pre-cap; a clean span returned unchanged carries only content markers.
	const flagOffPreInfo =
		!checkedSpan && !flags.normalizeOutput && hasFlagOffControl(text) ? preCapRaw(text, spanCap) : null;
				const flagOffPreOmitted = flagOffPreInfo?.omitted ?? 0;
				// F-1: provenance claim sanitizeFlagOff writes for its genuine pre-cap marker: the deterministic preCapRaw omission (genuine marker at markerIndex in flagOffPreInfo.text) plus units normalize strips from its retained segments. A content marker governs this span only when its claim equals this exactly (flag-on: checkedSpan.preCapOmitted exactly) — never by closest-to-60/40 deviation or by a merely-large claim, so a forged marker near the split cannot re-cut the span or supply spanPrior.
				const flagOffAdjustedOmitted = flagOffPreInfo && flagOffPreInfo.omitted > 0 ? flagOffPreInfo.omitted + strippedByNormalize(flagOffPreInfo.text.slice(0, flagOffPreInfo.markerIndex), false, flagOffPreInfo.headAppendedPdi) + strippedByNormalize(flagOffPreInfo.text.slice(flagOffPreInfo.markerIndex + `\n… omitted ${flagOffPreInfo.omitted} chars …\n`.length), true, 0) : 0;
				const cappedLines = ((): string => {
					const lines = normalized.split("\n");
					if (lines.length <= 200) return normalized;
					// F-2: flag-off sanitizeFlagOff may itself have pre-capped (inserting/adjusting a genuine marker) even though checkedSpan is null; only then is its marker genuine (preCapRaw on the raw span proves truncation). Otherwise any marker is content.
					const flagOffPreCapped = flagOffPreOmitted > 0;
					// F-2: locate the genuine marker by preCapRaw provenance (preCapMarkerIndex in normalized text), verifying only that the line there is marker-shaped — never by searching for a claim-equal line, so a forged duplicate later in the content cannot win.
					const markerIdx = checkedSpan?.preCapped
						? checkedSpan.preCapMarkerIndex >= 0
							? ((): number => {
									const idx = normalized.slice(0, checkedSpan.preCapMarkerIndex + 1).split("\n").length - 1;
									return idx >= 0 && /^… omitted \d+ chars …$/.test((lines[idx] ?? "").trim()) ? idx : -1;
								})()
							: checkedSpan.preCapMarkerLine >= 0 &&
									lines[checkedSpan.preCapMarkerLine]?.trim() === `… omitted ${checkedSpan.preCapOmitted} chars …`
								? checkedSpan.preCapMarkerLine
								: -1
						: flagOffPreCapped
							? ((): number => {
									const headSeg = (flagOffPreInfo as NonNullable<typeof flagOffPreInfo>).text.slice(
										0,
										(flagOffPreInfo as NonNullable<typeof flagOffPreInfo>).markerIndex,
									);
									const nHeadLen = normalizeCheckedOutput(headSeg).text.length;
									const pos = nHeadLen + (headSeg.endsWith("\r") ? 0 : 1);
									const idx = normalized.slice(0, pos).split("\n").length - 1;
									const mm = idx >= 0 ? /^… omitted (\d+) chars …$/.exec((lines[idx] ?? "").trim()) : null;
									return mm !== null && Number(mm[1]) === flagOffAdjustedOmitted ? idx : -1;
								})()
							: -1;
					const markerLine = markerIdx >= 0 ? (lines[markerIdx] ?? "") : null;
					const headAvail = markerIdx >= 0 ? lines.slice(0, markerIdx) : lines;
					const tailAvail = markerIdx >= 0 ? lines.slice(markerIdx + 1) : [];
					let headKeep = Math.min(headAvail.length, 120);
					let tailKeep = Math.min(tailAvail.length, 199 - headKeep);
					headKeep = Math.min(headAvail.length, 199 - tailKeep);
					const headLines = headAvail.slice(0, headKeep);
					const tailLines = tailKeep > 0 ? tailAvail.slice(tailAvail.length - tailKeep) : [];
					const droppedHead = headAvail.slice(headKeep);
					const droppedTail = tailAvail.slice(0, tailAvail.length - tailLines.length);
					const droppedChars = [...droppedHead, ...droppedTail].reduce((n, l) => n + l.length + 1, 0);
					let omitted: number;
					if (markerLine !== null) {
						const claimed = Number(/^… omitted (\d+) chars …$/.exec(markerLine)?.[1] ?? 0);
						const baseClaim = checkedSpan ? checkedSpan.priorOmitted : flagOffPreCapped ? flagOffAdjustedOmitted : 0;
						omitted = baseClaim + droppedChars;
						lineCapDropped = droppedChars;
						insertedOmitted = omitted;
					} else {
						const noMarkerTail = lines.slice(lines.length - 79);
						const noMarkerHead = lines.slice(0, 120);
						const retained = noMarkerHead.join("\n").length + (noMarkerTail.length > 0 ? 1 + noMarkerTail.join("\n").length : 0);
						// F-5: when sanitizeFlagOff pre-capped, its omitted amount is already
						// absent from `normalized`, so the claim must add it back rather
						// than recomputing from the already-truncated length alone.
						const baseDropped = Math.max(0, normalized.length - retained);
						lineCapDropped = baseDropped;
						insertedOmitted = baseDropped + (checkedSpan ? checkedSpan.priorOmitted : flagOffPreCapped ? flagOffAdjustedOmitted : 0);
						cappedMarkerIndex = noMarkerHead.join("\n").length;
						return `${noMarkerHead.join("\n")}\n… omitted ${insertedOmitted} chars …\n${noMarkerTail.join("\n")}`;
					}
					const head = headLines.join("\n");
					cappedMarkerIndex = head.length;
					const tail = tailLines.join("\n");
					// F-9: always newline-delimit the marker — with an empty joined head/tail the bare form does not match recutMarkedOmitted's marker regex and an over-cap recut would discard spanPrior.
					return `${head}\n… omitted ${omitted} chars …\n${tail}`;
				})();
				// Re-cut preserving the true prior omission (F-1): when preCapRaw truncated the span or cappedLines inserted/adjusted the marker, its claim is ours (parsed here at generation); otherwise any marker in the normalized span is content and must be recomputed (-1), never trusted. shrinkToolText would recompute from the already-capped text and understate (and could discard marker/tail).
				const cappedClaim = insertedOmitted;
				const spanPrior = checkedSpan?.preCapped
					? checkedSpan.priorOmitted + lineCapDropped
					: cappedLines !== normalized
						? Number.isSafeInteger(cappedClaim) && cappedClaim >= 0
							? cappedClaim
							: lineCapDropped
						: flagOffPreOmitted > 0
							? flagOffAdjustedOmitted
							: checkedSpan && checkedSpan.priorOmitted > 0
								? checkedSpan.priorOmitted
								: -1;
				const spanMarkerIndex = insertedOmitted >= 0 ? cappedMarkerIndex : checkedSpan?.preCapMarkerIndex ?? -1;
				const shrunkSpan =
					cappedLines.length > spanCap ? recutMarkedOmitted(cappedLines, spanCap, spanPrior, spanMarkerIndex) : cappedLines;
				// F-2: a recut moves the genuine marker to its head position, so the pre-recut index/prior can no longer prove provenance in shrunk coordinates; recompute the index against the pre-recut total (cappedLines plus the known prior) like the other shrunk paths.
				const spanMarkerIndexEff = cappedLines.length > spanCap ? genuineMarkerIndexFor(shrunkSpan, cappedLines.length + (spanPrior > 0 ? spanPrior : 0)) : spanMarkerIndex;
				const capped = finalizeAlreadyNormalized(
					shrunkSpan,
					spanCap,
					spanPrior,
					spanMarkerIndexEff,
				);
				// F-6: no span cache. Every repeat span recomputes `capped` at the current cap and books spend below, so a tightened tier re-cuts instead of replaying an untightened emission and no stale key can serve a changed body.
				// Book exactly once (F-2): repeated spans charge the emitted tokens through the same
				// telescoping contract as tool results, so capNow() tiers actually tighten.
				try {
					bookTelescoped(
						estimateTokens(text),
						checkedSpan?.sanitized && !checkedSpan.preCapped
							? estimateTokens(normalized)
							: estimateTokens(text),
						capped,
					);
				} catch {
					// bookTelescoped spends exactly once internally (F-1); this catch fires only
					// on a record fault before spend, so one guarded spend here cannot double-book.
					trySpendBudget(capped);
				}
				return { content: [{ type: "text", text: capped }] };
			} catch {
				return {
					content: [{ type: "text", text: "token-opt: read_span rejected" }],
					isError: true,
				};
			}
		},
	});

	if (caps.inProcess) {
		host.registerTool({
			name: "graph_path",
			label: "Graph path",
			description: "Shortest graphify path between two nodes.",
			parameters: { from: "string", to: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["path", str(params.from), str(params.to)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_path failed" }], isError: true };
				}
			},
		});

		host.registerTool({
			name: "graph_explain",
			label: "Graph explain",
			description: "Explain one graphify node.",
			parameters: { node: "string" },
			async execute(params, call) {
				try {
					return await runGraph(["explain", str(params.node)], call);
				} catch {
					return { content: [{ type: "text", text: "graph_explain failed" }], isError: true };
				}
			},
		});
	}

	async function readRtkDelta(): Promise<void> {
		try {
			await rtkBaselineRead;
			if (rtkBaseline === null) {
				// The session-start read failed or timed out. Retry on each call until a baseline is taken.
				const epoch = rtkEpoch;
				const total = await readRtkTotalSaved();
				if (total === null || epoch !== rtkEpoch) return;
				rtkBaseline = total;
			}
			const latest = await readRtkTotalSaved();
			if (latest === null) return;
			const rtkSavedTokens = Math.max(0, latest - rtkBaseline);
			publish(ledger.notePerf({ rtkSavedTokens }));
		} catch {
			// fail open: omit the field
		}
	}

	async function notifyStatus(ctx: HostCommandContext): Promise<void> {
		await refreshRtkDelta(true);
		const cwd = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
		if (ledger.snapshot()) publish(ledger.notePerf({ graphReady: graphReadyFlag(cwd) }));
		const snap = ledger.snapshot();
		const base = snap ? formatStatus(snap) : "token-opt: no session";
		const budgetLine = budget
			? `\nbudget ${budget.handle.tier()} used ${budget.handle.used()} limit ${budget.limit}`
			: "";
		ctx.notify(
			`${base}\nskim archive ${skimArchiveSize()}\n${graphStatusLine(cwd)}${budgetLine}`,
			"info",
		);
	}

	host.registerCommand({
		name: "token-status",
		description: "Print measured session token totals and the last 8 points",
		handler: async (_args, ctx) => {
			try {
				await notifyStatus(ctx);
			} catch (error) {
				reportFailure(STATUS_WARNING_CODE, "status", error);
			}
		},
	});

	host.registerCommand({
		name: "token-opt",
		description: "Print token status, or compact the session",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().split(/\s+/)[0] ?? "";
			try {
				if (sub === "compact") {
					if (typeof ctx.compact !== "function") {
						ctx.notify("compact unavailable", "info");
						return;
					}
					// The outcome arrives through these callbacks, not through the return value.
					await ctx.compact({
						onComplete: () => notifySafe(ctx, "compacted", "info"),
						onError: (error) =>
							notifySafe(
								ctx,
								`compact failed: ${error instanceof Error ? error.message : String(error)}`,
								"error",
							),
					});
					return;
				}
				await notifyStatus(ctx);
			} catch (error) {
				if (sub === "compact")
					notifySafe(
						ctx,
						`compact failed: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				else reportFailure(STATUS_WARNING_CODE, "status", error);
			}
		},
	});

	host.on("sessionStart", (event) => {
		beginSession(event);
	});
	// Compaction drops earlier results from the model's context, so "repeated result omitted" would point at content it no longer has.
	host.on("sessionCompact", () => {
		seenResults.clear();
	});

	host.on("turnStart", () => {
		try {
			const now = Date.now();
			if (lastMessageEndAt !== null) {
				const lastIdleMs = now - lastMessageEndAt;
				if (Number.isSafeInteger(lastIdleMs) && lastIdleMs >= 0) {
					publish(ledger.notePerf({ lastIdleMs }));
				}
			}
			turnStartedAt = now;
		} catch {
			// fail open
		}
	});

	// The rtk rewrite spawns a local program and replaces the call's input.
	{
		host.on("toolCall", async (event) => {
			try {
				if (event.toolName !== "bash") {
					if (event.toolName && !READONLY_SKIM_TOOLS.has(event.toolName)) evictSkimForInput(event.input, event.toolName, false, event.cwd, "pre");
					return undefined;
				}
				// F-6: inspect scripts/inline code BEFORE execution (a script may rewrite itself benign during the run, defeating post-hoc toolResult inspection); targets named pre-run are evicted now, and toolResult re-inspection still applies.
				evictSkimForInput(event.input, "bash", false, event.cwd, "pre");
				if (!caps.rewriteToolInput || !caps.inProcess) return undefined;
				const command = event.input?.command;
				if (typeof command !== "string") return undefined;
				const rewritten = await rewriteWithRtk(command, callCwd(event));
				if (!rewritten) return undefined;
				return { input: { ...event.input, command: rewritten } };
			} catch {
				return undefined;
			}
		});
	}

	host.on("toolResult", (event) => {
		try {
			if (event.toolName === "bash") void refreshRtkDelta();
			// F-2: any non-read tool result (incl. errors, tools with other/no path fields, bash via scripts/indirection) may have mutated archived files, so evict the whole archive fail-closed; skim entries also re-check on-disk stat at span time.
			if (
				!event.isError &&
				(event.toolName ?? "") !== "read" &&
				(event.toolName ?? "") !== "read_span" &&
				!READONLY_SKIM_TOOLS.has(event.toolName ?? "")
			) {
				evictSkimForInput(event.input, event.toolName ?? undefined, false, event.cwd);
				// No blanket eviction (F-6): read-only intervening results (grep/glob/bash
				// listings) and failed calls must not destroy the archive a later
				// read_span depends on; only path-specific evictions for mutating
				// tools (or bash-mentioned paths) above apply (F-2).
			}
			if (event.isError) {
				// A mutating tool may have partially written before erroring (F-4): evict its path (and bash-mentioned paths) even on error.
				if (!READONLY_SKIM_TOOLS.has(event.toolName ?? "") && (event.toolName ?? "") !== "read_span") {
					evictSkimForInput(event.input, event.toolName ?? undefined, true, event.cwd);
				}
				// No replacement may be returned (or booked) when the host cannot apply one (F-6).
				if (!caps.rewriteToolResult) return undefined;
				// Flag-on errors go through the same normalize/cap closure as successes (F-1): never
				// return emissionFromBounded/headTailWithin output raw, and never return undefined
				// (the host would emit the raw original with its ESC/C1/CR payloads intact).
				let b: ReturnType<typeof boundedJoined> | null = null;
				try {
					const errTexts = event.texts;
					const valid = errTexts.length > 0 && errTexts.every((t) => typeof t === "string");
					if (!valid) {
						if (flags.normalizeOutput && errTexts.length > 0) {
							try {
								spendBudget(FAIL_CLOSED_TEXT);
							} catch {
								// fail open on bookkeeping
							}
							return { text: FAIL_CLOSED_TEXT };
						}
						return undefined;
					}
					const cap = capNow();
					b = boundedJoined(errTexts as string[], cap, cap);
					if (flags.normalizeOutput) {
						const errEmission = b.truncated ? emissionInfoFromBounded(b, cap) : null;
						const source = errEmission ? errEmission.text : b.text;
						const checked = normalizeCheckedBounded(source, cap, errEmission?.omitted ?? 0, errEmission?.markerIndex ?? -1, errEmission?.headAppendedPdi ?? -1, errEmission?.tailAppendedPdi ?? -1);
						const shrunkErr =
							checked.text.length > cap
								? /\n… omitted \d+ chars …\n/.test(checked.text)
									? { text: recutMarkedOmitted(checked.text, cap, checked.priorOmitted, checked.preCapMarkerIndex), saved: 1 }
									: shrinkToolText(checked.text, cap, true)
								: null;
						const outErr = shrunkErr && shrunkErr.saved > 0 ? shrunkErr.text : checked.text;
						// Central gate (F-1): close through the checked normalize loop, never the
						// balance-only pass — preCapRaw/emission re-cuts inside
						// normalizeCheckedBounded can leave an introducer-free payload suffix
						// that balance-only closure would ship as trusted plain text.
						const errRecut = checked.text.length > cap && /\n… omitted \d+ chars …\n/.test(checked.text);
						const errGenuineIdx = shrunkErr && shrunkErr.saved > 0 ? errRecut ? genuineMarkerIndexFor(outErr, checked.text.length + checked.priorOmitted) : genuineMarkerIndexFor(outErr, checked.text.length) : checked.preCapMarkerIndex;
						// F-4/F-6: shrink's marker claim is measured against checked.text and excludes checked.priorOmitted; pass the total (prior + shrink claim) with shrink's genuine index so finalize's bump/recut cannot drop the prior or fall back to a forged closest marker. Recut output already includes the prior in its claim.
						const errLenClaim = (o: string, orig: number): number => { const m = /\n… omitted \d+ chars …\n/.exec(o); return Math.max(0, orig - (o.length - (m ? m[0].length : 0))); };
						const errShrinkClaimRaw = shrunkErr && shrunkErr.saved > 0 && !errRecut ? genuineMarkedOmittedFor(outErr, checked.text.length) : -1;
						const errShrinkClaim = errShrinkClaimRaw >= 0 ? errShrinkClaimRaw : shrunkErr && shrunkErr.saved > 0 && !errRecut ? errLenClaim(outErr, checked.text.length) : -1;
						// F-6: compose additively like the main/rtk/skim paths when the recut claim undershoots the known prior (segmentCopiedRetained over-subtraction must not drop the prior to the smaller recut-derived value); a claim at/above the prior already includes it on this basis, so it stands as the total.
						const errRecutClaimRaw = errRecut && shrunkErr && shrunkErr.saved > 0 ? genuineMarkedOmittedFor(outErr, checked.text.length + checked.priorOmitted) : -1;
						const errRecutClaim = errRecutClaimRaw >= 0 ? errRecutClaimRaw : errRecut && shrunkErr && shrunkErr.saved > 0 ? errLenClaim(outErr, checked.text.length + checked.priorOmitted) : -1;
						const errTotalPrior = errRecut && shrunkErr && shrunkErr.saved > 0 ? (errRecutClaim >= checked.priorOmitted ? errRecutClaim : checked.priorOmitted + Math.max(0, errRecutClaim)) : checked.priorOmitted + (errShrinkClaim > 0 ? errShrinkClaim : 0);
						const emitted = finalizeChecked(outErr, cap, errTotalPrior, errGenuineIdx >= 0 ? errGenuineIdx : shrunkErr && shrunkErr.saved > 0 ? -1 : checked.preCapMarkerIndex);
						const errBaseline = Math.ceil(b.length / 4);
						bookTelescoped(
							errBaseline,
							checked.sanitized && !checked.preCapped ? estimateTokens(checked.text) : errBaseline,
							emitted,
						);
						return { text: emitted };
					}
					if (b.length > cap) {
						// Flag-off oversize errors book like every other emission (F-6): repeated
						// oversize errors spend emitted tokens instead of bypassing the budget.
						// F-4: an intact ESC/C1/CR payload in the head/tail is sanitized, not shipped.
						const errEmissionOff = b.truncated ? emissionInfoFromBounded(b, cap) : null;
						const errTextOff = errEmissionOff ? errEmissionOff.text : headTailWithin(b.text, cap);
						const emitted = sanitizeFlagOff(
							errTextOff,
							cap,
							errEmissionOff ? errEmissionOff.omitted : genuineMarkerIndexFor(errTextOff, b.length) >= 0 ? genuineMarkedOmittedFor(errTextOff, b.length) : -1,
							errEmissionOff ? errEmissionOff.markerIndex : genuineMarkerIndexFor(errTextOff, b.length),
						);
						const errBaseline = Math.ceil(b.length / 4);
						bookTelescoped(errBaseline, errBaseline, emitted);
						return { text: emitted };
					}
				} catch (err) {
					if (flags.normalizeOutput) {
						reportFailure(FAIL_CLOSED_WARNING_CODE, "toolResult normalization", err);
						try {
							spendBudget(FAIL_CLOSED_TEXT);
						} catch {
							// fail open on bookkeeping
						}
						return { text: FAIL_CLOSED_TEXT };
					}
					// Flag-off fail-closed retry (F-4/F-9): emit a booked capped emission, never
					// undefined (host would emit the raw oversize error and bypass the budget).
					try {
						const capE = capNow();
						const ets = event.texts;
						if (ets.length > 0 && ets.every((t) => typeof t === "string")) {
							const be = boundedJoined(ets as string[], capE, capE);
							const errEmissionE = be.truncated ? emissionInfoFromBounded(be, capE) : null;
							const errTextE = errEmissionE ? errEmissionE.text : headTailWithin(be.text, capE);
							const emittedE = sanitizeFlagOff(
								errTextE,
								capE,
								errEmissionE ? errEmissionE.omitted : genuineMarkerIndexFor(errTextE, be.length) >= 0 ? genuineMarkedOmittedFor(errTextE, be.length) : -1,
								errEmissionE ? errEmissionE.markerIndex : genuineMarkerIndexFor(errTextE, be.length),
							);
							const beBaseline = Math.ceil(be.length / 4);
							bookTelescoped(beBaseline, beBaseline, emittedE);
							return { text: emittedE };
						}
					} catch {
						// fall through to spent fail-closed text below
					}
					try {
						spendBudget(FAIL_CLOSED_TEXT);
					} catch {
						// fail open on bookkeeping
					}
					return { text: FAIL_CLOSED_TEXT };
				}
				// Under-cap flag-off error (F-8): charge the original the host emits;
				// when it carries ESC/C1/CR payloads, return a booked rewrite of the
				// bounded text instead of leaving it raw and unspent indefinitely.
				if (b === null) return undefined;
			if (hasFlagOffControl(b.text)) {
					// F-4: never return the raw controlled text; emit the sanitized rewrite.
					const emitted = sanitizeFlagOff(b.text, capNow(), -1);
					const errBaseline = Math.ceil(b.length / 4);
					bookTelescoped(errBaseline, errBaseline, emitted);
					return { text: emitted };
				}
				if (/\n… omitted \d+ chars …\n/.test(b.text)) {
					const emitted = sanitizeFlagOff(b.text, capNow(), -1);
					const errBaseline = Math.ceil(b.length / 4);
					bookTelescoped(errBaseline, errBaseline, emitted);
					return { text: emitted };
				}
				try {
					// F-5: session-persistent dedupe for under-cap flag-off errors too: a repeat spends/books nothing instead of cumulatively tightening capNow() tiers.
					const sessionId = activeSession();
					let seen = seenResults.get(sessionId);
					if (!seen) {
						seen = new BoundedSet(SEEN_MAX_ENTRIES);
						seenResults.set(sessionId, seen);
					}
					const digest = createHash("sha256").update(sessionId).update("\0").update(event.toolName ?? "tool").update("\0").update(b.text).digest("hex");
					seen.add(digest);
					// F-5: book every emission — the host re-emits the full original on every
					// repeat, so a repeat must spend like any other emission, not bypass the budget.
					bookTelescoped(Math.ceil(b.length / 4), Math.ceil(b.length / 4), b.text);
				} catch {
					// fail open on bookkeeping
				}
				return undefined;
			}
			// A host that cannot apply a replacement gets none, and no saving is booked for one.
			if (!caps.rewriteToolResult) return undefined;
			const texts = event.texts;
			if (texts.length === 0) return undefined;
			// Central gate (F-1/F-2): every rewrite return, for every tool, passes through normalizeOutput when
			// the flag is on, so no branch (empty/dedupe pointers, rtk, skim, main) can emit raw ESC/C1/CR. Tool
			// is not a trust boundary here: a read/grep result (or a skim slice of one) is attacker-controlled
			// file content and reaches the same terminal transcript as bash output.
			// F-2: already-normalized text (main/rtk/skim outputs) must not be re-normalized: a second
			// preCap/normalize pass can re-cut shrinkToolText output and unbalance/drop inserted isolates.
			const rewrite = (text: string, alreadyNormalized = false, priorOmitted?: number, genuineMarkerIndex = -1) => ({
				// F-1/F-2: raw text closes with the final normalize pass; already-normalized
				// main/rtk/skim output closes balance-only, never re-normalized (its balanced
				// isolates would be stripped and re-wrapped, expanding past cap).
				text: flags.normalizeOutput
					? alreadyNormalized
						? finalizeAlreadyNormalized(text, capNow(), priorOmitted, genuineMarkerIndex)
						: (() => {
								// F-6: thread caller-known total prior into the checked pass (checkedRaw.priorOmitted then includes it) and thread a genuine index into final closure: the fresh pre-cap index when this pass truncated, else the caller's threaded index.
								const checkedRaw = normalizeCheckedBounded(text, capNow(), priorOmitted !== undefined && priorOmitted > 0 ? priorOmitted : 0, genuineMarkerIndex);
								return finalizeNormalized(checkedRaw.text, capNow(), checkedRaw.priorOmitted, checkedRaw.preCapMarkerIndex >= 0 ? checkedRaw.preCapMarkerIndex : genuineMarkerIndex);
							})()
					: // Flag-off: ESC/C1/bare-CR payloads are sanitized even though the
						// normalize feature is off (F-4); clean oversize text is still
						// capped, and already-normalized marked text re-cuts
						// preserving true omission (F-2).
						// F-8: already-shrunk marked text must not be re-sanitized/recut as raw
						// (TAB/Cf in retained head/tail only); re-cut preserving its omission.
						hasFlagOffControl(text)
							? sanitizeFlagOff(text, capNow(), priorOmitted ?? -1, genuineMarkerIndex)
							: text.length > capNow()
								? alreadyNormalized
									? recutMarkedOmitted(text, capNow(), priorOmitted ?? -1, genuineMarkerIndex)
									: headTailWithin(text, capNow())
								: /\n… omitted \d+ chars …\n/.test(text)
									? sanitizeFlagOff(text, capNow(), priorOmitted ?? -1, genuineMarkerIndex)
									: text,
			});
			// Bounded join first (F-3): cap-independent full joins/scans (empty check,
			// dedupe hash, skim, baseline) must not run over unbounded attacker text
			// before preCapRaw. Head bound shrinks with capNow(); the read/skim path
			// keeps skim's own 262k scan bound via skimSubject (the true prefix).
			const capForJoin = capNow();
			// Cap-independent bounds collapse with the tier (F-3/F-7): never floor the head
			// bound at skim's old 262k scan size, read path included.
			const headBound = Math.max(capForJoin, Math.min(DEDUPE_HASH_MAX_CHARS, capForJoin * 8));
			const allStrings = texts.every((t) => typeof t === "string");
			const bounded = allStrings
				? boundedJoined(texts as string[], headBound, capForJoin)
				: null;
			// Non-string texts fall through to join(), whose throw the fail-closed catch owns.
			const joined = bounded ? bounded.text : texts.join("\n");
			const joinedLength = bounded ? bounded.length : joined.length;
			const baselineTokens = Math.ceil(joinedLength / 4);
			// Skim subject (skim's own cap-independent bound, F-4) is built lazily in the read branch only (F-5): non-read results never pay the SKIM_SCAN_MAX slice copy.
			const toolName = event.toolName ?? "tool";
			// F-2/F-1: mutating/non-read skim eviction already ran at handler top for this same input on the success path; do not re-run it (doubled the bounded script read).
			if (
				toolName === "read" &&
				typeof event.input?.path === "string" &&
				joinedLength <= 8192 &&
				isEmptyToolResult(joined)
			)
				forgetSkim(event.input.path, event.cwd); // F-8: thread per-call cwd so entries archived under it (not the session root) are evicted
			if (joinedLength <= 8192 && isEmptyToolResult(joined)) {
				const pointer = `token-opt: ${toolName} empty`;
				const gated = rewrite(pointer);
				const baseline = baselineTokens;
				const current = estimateTokens(gated.text);
				if (baseline > current) compressRecord(baseline, current, gated.text);
				else spendBudget(gated.text);
				return gated;
			}
			// Oversize repeats skip raw-hash dedupe (F-1/F-5): hashing every segment of a
			// multi-megabyte result is unbounded work before any pre-cap.
			if (joinedLength > DEDUPE_MIN_CHARS && joinedLength <= DEDUPE_HASH_MAX_CHARS) {
				const sessionId = activeSession();
				let seen = seenResults.get(sessionId);
				if (!seen) {
					seen = new BoundedSet(SEEN_MAX_ENTRIES);
					seenResults.set(sessionId, seen);
				}
				// Hash every segment of the true joined content (F-3), never the bounded head+tail
				// view: distinct omitted middles must not collide into a repeated-result pointer.
				const hash = createHash("sha256");
				hash.update(sessionId).update("\0").update(toolName).update("\0");
				// F-5/F-3: the WHOLE tool subject is part of the dedupe key — cwd plus every input field (path canonicalized; command/url/query, read offset/limit, grep pattern/glob, bash cwd, …): identical text produced for a different subject is not a repeat and must not be elided under the first subject's framing or before its own archive entry is created.
				const dedupePath = (event.input as Record<string, unknown> | undefined)?.path; const dedupeOmittedRel = !(typeof event.cwd === "string" && event.cwd.length > 0) && typeof dedupePath === "string" && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(dedupePath); const dedupeBase = typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : dedupeOmittedRel ? `\0omitted-cwd:${Date.now()}:${Math.random()}` : skimWorkspaceRoot(); hash.update(dedupeBase).update("\0"); // F-3: omitted cwd hashes the effective resolution base, never "" colliding across roots // F-4 (review): omitted cwd + relative path cannot prove the true cwd, so a unique per-call base fails closed (no cross-cwd dedupe pointer) instead of colliding on the workspace-root fallback
				{
					const inp = (event.input ?? {}) as Record<string, unknown>;
					for (const k of Object.keys(inp).sort()) {
						const v = inp[k];
						hash.update(k).update("\0");
						if (k === "path" && typeof v === "string" && v.length > 0) hash.update(cachedCanonicalSkimPath(v, dedupeBase));
						else if (typeof v === "string") hash.update(v);
						else { try { hash.update(JSON.stringify(v) ?? String(v)); } catch { hash.update(String(v)); } }
						hash.update("\0");
					}
				}
				if (bounded && bounded.truncated) {
					// F-2/F-8: hash the whole virtual join streaming per segment (O(total + segments), never materializing it and never re-slicing from the head per 64K chunk via joinedSlice, which was O(n^2/64K) segment work): each segment in order with the "\n" join separator reproduces texts.join("\n") exactly.
					hash.update(String(joinedLength)).update("\0");
					(texts as string[]).forEach((t, idx) => { if (idx > 0) hash.update("\n"); hash.update(t); });
				} else if (bounded) {
					for (const t of texts as string[]) hash.update(String(t.length)).update("\0").update(t).update("\0");
				} else {
					hash.update(joined);
				}
				const digest = hash.digest("hex");
				if (seen.has(digest)) {
					// Name the call so the model can re-run it after the original result left its context.
					const rawSubject = str(event.input?.path) || str(event.input?.command);
					const subject = flags.normalizeOutput
						? normalizeBounded(rawSubject, capNow())
						: rawSubject;
					// F-3: embed only the first line of the subject, controls collapsed, marker-shaped text neutralized — a crafted newline+forged-marker+payload subject must not survive rewrite() as token-opt's own omission framing.
					const subjectSlice = (graphemeSafeSlice(subject, 80).split(/[\n\r\u2028\u2029]/)[0] ?? "")
						.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, " ")
						.replace(/…\s+omitted\s+\d+\s+chars\s+…/g, "…")
						.replace(/\s+/g, " ")
						.trim();
					const pointer = `token-opt: repeated ${toolName} result omitted (${joinedLength} chars)${subjectSlice.length > 0 ? ` for ${subjectSlice}` : ""}`;
					const gated = rewrite(pointer);
					const baseline = baselineTokens;
					const current = estimateTokens(gated.text);
					compressRecord(baseline, current, gated.text);
					return gated;
				}
				seen.add(digest);
			}
			if (
				event.toolName === "bash" &&
				String(event.input?.command ?? "")
					.trimStart()
					.startsWith("rtk ")
			) {
				// rtk already rewrote the command, so no shrink here; normalize-on still strips escapes from its
				// output. A CRLF/TAB-only difference is left verbatim, as on the main path below.
				if (flags.normalizeOutput) {
					const rtkCap = capNow();
				const rtkEmission = bounded?.truncated ? emissionInfoFromBounded(bounded, rtkCap) : null;
					const rtkSource = rtkEmission ? rtkEmission.text : joined;
					const {
						text: normalized,
						sanitized,
						preCapped,
						priorOmitted: rtkPriorOmitted,
						preCapMarkerIndex: rtkPreCapMarkerIndex,
					// Normalize the emissionFromBounded view like the main path (F-3), never the spliced prefix+tail `joined` whose length understates omission.
					} = normalizeCheckedBounded(
						rtkSource,
						rtkCap,
						rtkEmission?.omitted ?? 0,
						rtkEmission?.markerIndex ?? -1,
						rtkEmission?.headAppendedPdi ?? -1,
						rtkEmission?.tailAppendedPdi ?? -1,
					);
					if (sanitized || preCapped || joinedLength > rtkCap) {
						const baseline = baselineTokens;
						const normalizedTokens = estimateTokens(normalized);
						const rtkRecutText = normalized.length > rtkCap && /\n… omitted \d+ chars …\n/.test(normalized) ? recutMarkedOmitted(normalized, rtkCap, rtkPriorOmitted, rtkPreCapMarkerIndex) : null;
						const rtkRecutMarker = rtkRecutText !== null ? /\n… omitted \d+ chars …\n/.exec(rtkRecutText) : null;
						const shrunk = rtkRecutText !== null ? { text: rtkRecutText, saved: 1, markerIndex: rtkRecutMarker ? rtkRecutMarker.index : -1 } : normalized.length > rtkCap ? shrinkToolText(normalized, rtkCap, flags.normalizeOutput) : null;
						const out = shrunk && shrunk.saved > 0 ? shrunk.text : normalized;
						const rtkRecut = normalized.length > rtkCap && /\n… omitted \d+ chars …\n/.test(normalized);
						const rtkLenClaim = (o: string, orig: number): number => { const m = /\n… omitted \d+ chars …\n/.exec(o); return Math.max(0, orig - (o.length - (m ? m[0].length : 0))); };
						const rtkClaimRaw = !rtkRecut && shrunk && shrunk.saved > 0 ? genuineMarkedOmittedFor(out, normalized.length) : -1;
						const rtkClaim = rtkClaimRaw >= 0 ? rtkClaimRaw : shrunk && shrunk.saved > 0 && !rtkRecut ? rtkLenClaim(out, normalized.length) : -1;
						const rtkRecutClaimRaw = rtkRecut && shrunk && shrunk.saved > 0 ? genuineMarkedOmittedFor(out, normalized.length + rtkPriorOmitted) : -1;
						const rtkRecutClaim = rtkRecutClaimRaw >= 0 ? rtkRecutClaimRaw : rtkRecut && shrunk && shrunk.saved > 0 ? rtkLenClaim(out, normalized.length + rtkPriorOmitted) : -1;
						const rtkTotalPrior = rtkRecut && shrunk && shrunk.saved > 0 ? (rtkRecutClaim >= rtkPriorOmitted ? rtkRecutClaim : rtkPriorOmitted + Math.max(0, rtkRecutClaim)) : rtkPriorOmitted + (rtkClaim > 0 ? rtkClaim : 0);
						const rtkGenuineIdx = shrunk && shrunk.saved > 0 ? (rtkRecut ? genuineMarkerIndexFor(out, normalized.length + rtkPriorOmitted) : genuineMarkerIndexFor(out, normalized.length)) : -1; const rtkIdxEff = shrunk && shrunk.saved > 0 ? (rtkGenuineIdx >= 0 ? rtkGenuineIdx : rtkRecut ? ((shrunk as { markerIndex?: number }).markerIndex ?? -1) : -1) : rtkPreCapMarkerIndex; // F-4: never apply the pre-shrink preCap index to shrunk text; a recut's own rebuilt index is in shrunk coordinates, and rtkClaim/rtkRecutClaim above already fall back to length-derived claims when the genuine lookup returns -1.
						const emitted = rewrite(out, true, rtkTotalPrior, rtkIdxEff);
						bookTelescoped(baseline, sanitized && !preCapped ? baseline - Math.max(0, estimateTokens(rtkSource) - normalizedTokens) : baseline, emitted.text);
						return emitted;
					}
				}
				if (joinedLength > capNow() || bounded?.truncated || hasFlagOffControl(joined)) {
					const rtkEmissionOff = bounded?.truncated ? emissionInfoFromBounded(bounded, capNow()) : null;
					const src = rtkEmissionOff ? rtkEmissionOff.text : joined;
					const emitted = rewrite(src, true, rtkEmissionOff ? rtkEmissionOff.omitted : -1, rtkEmissionOff ? rtkEmissionOff.markerIndex : -1);
					bookTelescoped(baselineTokens, baselineTokens, emitted.text);
					return emitted;
				}
				if (/\n… omitted \d+ chars …\n/.test(joined)) {
					// Clean flag-off rtk results still neutralize forged LF markers (as rewrite does) instead of returning undefined and letting the host emit the raw marker.
					const emitted = sanitizeFlagOff(joined, capNow(), -1);
					bookTelescoped(baselineTokens, baselineTokens, emitted);
					return { text: emitted };
				}
				// Not truncated: bounded.text is the full joined text the host will emit.
				spendBudget(joined);
				return undefined;
			}
			// Skim applies only to read results. Its slices are file content, so the central gate (not
			// skimmed.length) is what keeps escapes out; fall through to the main path when skim
			// saves nothing so a sanitized-but-not-shorter read result still rewrites instead of
			// returning undefined (F-2).
			if (event.toolName === "read" && typeof event.input?.path === "string") {
				// Skim on the full joined text first (F-2): skimSource is a line scan with no
				// per-code-point work, so it stays bounded, whereas normalizing first would
				// preCapRaw-truncate the middle and lose kept lines there. Normalize only the
				// skimmed result, then shrink to cap so estimates match the emitted text.
				// Cap-scaled skim scan (F-5): per-call hash/scan work shrinks with the tier
				// instead of staying at SKIM_SCAN_MAX however tight capNow() gets.
				// Full subject up to SKIM_SCAN_MAX (F-7): declarations and the skimmed count
				// are against the true joined length, not a cap-scaled prefix.
				// Full joined subject (F-1): never the cap-scaled bounded head+tail
				// splice, so declarations past a collapsed tier cap are still seen;
				// retention still truncates to SKIM_ARCHIVE_MAX_BODY inside
				// rememberSkim, flagged truncated via the full-length marker hash.
				// F-1: slice at most SKIM_SCAN_MAX chars out of the virtual join
				// (joinedSlice walks segments, never materializing the whole join).
				const skimSubject = bounded
					? joinedSlice(texts as string[], 0, Math.min(joinedLength, SKIM_SCAN_MAX))
					: joined.slice(0, SKIM_SCAN_MAX);
				const readCwd = typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : undefined;
				const omittedRelRead = readCwd === undefined && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(event.input.path);
				const skimBase = readCwd ?? (omittedRelRead ? `\0omitted-cwd:${Date.now()}:${Math.random()}` : undefined); // F-2 (review): omitted cwd + relative path cannot prove the true cwd, so a unique per-call base (like dedupe) keeps skimSource's memo/archive lookup from hitting another workspace-root entry with identical bytes and returning its archived pin; the skimmed output is still emitted and rememberSkim below stays skipped, so span recovery fails closed
				const skimmedRaw = skimSource(skimSubject, event.input.path, SKIM_SCAN_MAX, joinedLength, skimBase); // F-3/F-8: memo key resolves against this call's cwd
				// F-2: a read that skim no longer shortens is a superseding version; evict the stale archive (rememberSkim below re-adds when skimmed).
				if (skimmedRaw.length >= skimSubject.length) forgetSkimArchiveEntry(event.input.path, skimBase);
				if (skimmedRaw.length < skimSubject.length) {
					// Reuse the skim marker hash (F-5) so archiving does not re-hash the same subject.
					const skimHashMatch = skimmedRaw.match(/ hash (\d+:[0-9a-f]+)$/);
					(typeof event.cwd === "string" && event.cwd.length > 0 || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(event.input.path) ? rememberSkim(event.input.path, skimSubject, undefined, skimHashMatch?.[1], joinedLength, typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : undefined) : undefined); // F-3/F-8: archive key/stat pin resolve against this read's cwd // F-4 (review): omitted cwd + relative path has no proven resolution base, so do not archive under the workspace-root fallback key (wrong-subject overwrite); skimmed output is still emitted, span recovery fails closed
					const skimChecked = flags.normalizeOutput
						? normalizeCheckedBounded(skimmedRaw, capNow())
						: null;
					const skimBase = skimChecked ? skimChecked.text : skimmedRaw;
					// F-2: a pre-cap-truncated skimBase re-cut by shrinkToolText would
					// recompute omission from skimBase.length and understate it by the
					// pre-cap omission; re-cut with the known prior add-back (mirroring
					// the main alreadyMarked path) and carry it into rewrite.
					// F-3: thread the known prior whenever normalizeCheckedBounded ran, not only when preCapped: priorOmitted is its true omission (0 when nothing was pre-capped), and passing it defined makes recutMarkedOmitted ignore any in-text marker claim instead of trusting a forged marker in skimmedRaw.
					// F-1 (flag-off): never derive the skim prior solely from the closest marker's claim (a forged marker at the exact split wins); max against length-derived claims when shrink actually saved, else -1 (recompute).
					const skimPrior = skimChecked ? skimChecked.priorOmitted : undefined;
					const shrunkSkim =
						skimPrior !== undefined &&
						skimBase.length > capNow() &&
						/\n… omitted \d+ chars …\n/.test(skimBase)
							? {
									text: recutMarkedOmitted(skimBase, capNow(), skimPrior, skimChecked?.preCapMarkerIndex ?? -1),
									baseline: estimateTokens(skimBase),
									current: 0,
									saved: 1,
								}
							: shrinkToolText(skimBase, capNow(), true);
					const baseline = baselineTokens;
					const skimRecut = skimPrior !== undefined && skimBase.length > capNow() && /\n… omitted \d+ chars …\n/.test(skimBase);
					const skimClaim = !skimRecut && shrunkSkim.saved > 0 ? genuineMarkedOmittedFor(shrunkSkim.text, skimBase.length) : -1;
					// F-9: when shrink saved, never fall back to pre-shrink marker indices or drop the claim on a -1 genuine lookup; derive both from the shrunk text (length-derived claim, genuine index in shrunk coordinates, -1 when unverifiable so finalize appends the prior disclosure).
					const skimLenClaim = (o: string, orig: number): number => { const m = /\n… omitted \d+ chars …\n/.exec(o); return Math.max(0, orig - (o.length - (m ? m[0].length : 0))); };
					const skimClaimEff = skimClaim >= 0 ? skimClaim : shrunkSkim.saved > 0 ? skimLenClaim(shrunkSkim.text, skimBase.length) : -1;
					const skimIdxEff = skimRecut ? genuineMarkerIndexFor(shrunkSkim.text, skimBase.length + (skimPrior ?? 0)) : shrunkSkim.saved > 0 ? genuineMarkerIndexFor(shrunkSkim.text, skimBase.length) : skimChecked ? skimChecked.preCapMarkerIndex : genuineMarkerIndexFor(shrunkSkim.text, skimmedRaw.length);
					const emitted = rewrite(shrunkSkim.text, true, skimChecked ? skimChecked.priorOmitted + (skimClaimEff > 0 ? skimClaimEff : 0) : skimClaimEff > 0 ? skimClaimEff : -1, skimIdxEff);
					bookTelescoped(
						baseline,
						skimChecked?.sanitized && !skimChecked.preCapped ? baseline - Math.max(0, estimateTokens(skimmedRaw) - estimateTokens(skimBase)) : baseline,
						emitted.text,
					);
					return emitted;
				}
			}
			// normalizeOutput applies to every tool result (F-1): read/grep file content can carry the same
			// attacker-controlled ESC/C1/bare-CR as bash output and reaches the same transcript.
			// Truncated bounded view (F-1): emit the true-omitted-count capped view, never
			// re-cut the spliced prefix+tail text (understated omission, mismatched spend).
			const boundedEmission = bounded?.truncated ? emissionInfoFromBounded(collapseBoundedSplice(bounded, headBound, capForJoin), capNow()) : null;
			const boundedSource = boundedEmission ? boundedEmission.text : joined;
			const checked = flags.normalizeOutput ? normalizeCheckedBounded(boundedSource, capNow(), boundedEmission?.omitted ?? 0, boundedEmission?.markerIndex ?? -1, boundedEmission?.headAppendedPdi ?? -1, boundedEmission?.tailAppendedPdi ?? -1) : null;
			const normalizedText = checked ? checked.text : boundedSource;
			// Normalize FIRST (TAB expansion/CRLF folding/Cf stripping all count as changed), then
			// shrink the normalized text and book only against the final emitted text. A sanitized
			// result rewrites even when it grows tokens; it just books no saving.
			const sanitized = checked?.sanitized ?? false;
			const preCapped = checked?.preCapped ?? false;
			const text = normalizedText;
			// Cap-inclusive shrink on every path (F-4): a flag-off headTail result
			// (cap+marker) re-cut by rewrite() would recompute omission from the
			// already-truncated length and understate it; inclusive output fits
			// cap so rewrite()'s flag-off pass is a no-op and omission is counted once.
			const shrinkCap = budget ? capFor(budget.handle.tier(), DEFAULT_CAP) : DEFAULT_CAP;
			// Already-truncated text (bounded emission or preCapRaw, possibly TAB-expanded past cap): re-cut adding back the true prior omission instead of shrinkToolText recomputing from truncated text (F-1/F-2). Full text keeps shrinkToolText (duplicate-collapse) exactly once.
			const alreadyMarked =
				(bounded?.truncated || checked?.preCapped) && text.length > shrinkCap && /\n… omitted \d+ chars …\n/.test(text);
			const shrunk = alreadyMarked
				? { text: recutMarkedOmitted(text, shrinkCap, checked?.preCapped ? checked.priorOmitted : boundedEmission ? boundedEmission.omitted : flags.normalizeOutput ? undefined : -1, checked?.preCapMarkerIndex ?? -1), baseline: estimateTokens(text), current: 0, saved: 1 }
				: shrinkToolText(text, shrinkCap, true);
			const out = shrunk.saved > 0 ? shrunk.text : text;
			const baseline = baselineTokens;
			// F-3: thread the known prior omission (checked.priorOmitted already includes boundedEmission.omitted) so a balance-expansion recut in finalizeAlreadyNormalized ignores any forged in-text marker claim instead of trusting the marker closest to the 60/40 split.
			// F-5: shrinkToolText already marked `out` when it saved, so its genuine omission is the known prior; -1 (recompute, never trust a claim) only when shrink returned the raw text unchanged.
			// F-9: when shrink saved but the genuine claim lookup returns -1, derive the claim from lengths (never an in-text claim) and take the marker index in shrunk coordinates; pre-shrink indices (preCap/bounded) must never be applied to shrunk `out`.
			const shrinkLenClaim = (o: string, orig: number): number => { const m = /\n… omitted \d+ chars …\n/.exec(o); return Math.max(0, orig - (o.length - (m ? m[0].length : 0))); };
			const shrinkClaimRaw = !alreadyMarked && shrunk.saved > 0 ? genuineMarkedOmittedFor(out, text.length) : -1;
			const shrinkClaimMain = shrinkClaimRaw >= 0 ? shrinkClaimRaw : shrunk.saved > 0 ? shrinkLenClaim(out, text.length) : -1;
			const mainPrior = checked ? checked.priorOmitted + (shrinkClaimMain > 0 ? shrinkClaimMain : 0) : boundedEmission ? boundedEmission.omitted + (shrinkClaimMain > 0 ? shrinkClaimMain : 0) : flags.normalizeOutput ? shrinkClaimMain > 0 ? shrinkClaimMain : 0 : shrinkClaimMain > 0 ? shrinkClaimMain : -1;
			const mainIdx = shrunk.saved > 0 && !alreadyMarked ? genuineMarkerIndexFor(out, text.length) : alreadyMarked ? genuineMarkerIndexFor(out, text.length + (checked?.priorOmitted ?? boundedEmission?.omitted ?? 0)) : checked ? checked.preCapMarkerIndex : boundedEmission ? boundedEmission.markerIndex : -1; // F-2: unshrunk raw text has no genuine marker; any marker-shaped line in it is forged content. Flag-off keeps the bounded emission's own marker index instead of dropping it to -1.
			const emitted = rewrite(out, true, mainPrior, mainIdx);
			// Returning undefined makes the host emit the FULL original, so this is allowed only when
			// the true joined length fits the cap and the bounded view is the whole text (F-1);
			// spendBudget(text) then charges exactly the emitted original.
			if (
				emitted.text === text &&
				!sanitized &&
				!preCapped &&
				!hasFlagOffControl(text) &&
				shrunk.saved === 0 &&
				!bounded?.truncated &&
				text.length <= capNow() &&
				joinedLength <= capNow()
			) {
				spendBudget(text);
				return undefined;
			}
			// Telescoping split (joined -> normalized -> emitted); the compress baseline is the
			// normalized token count, never a pre-rewrite estimate.
			const normalizedTokens = estimateTokens(text);
			bookTelescoped(baseline, sanitized && !preCapped ? normalizedTokens : baseline, emitted.text);
			return emitted;
		} catch {
			// Fail closed when normalization is on: never emit the raw joined text (ESC/C1/bare CR
			// intact) because a scanner/shrink/ledger step threw. Re-emit a sanitized fallback;
			// if even that throws, emit nothing rather than the unsanitized original.
			if (flags.normalizeOutput) {
				try {
					const cap = capNow();
					const rawTexts = event.texts ?? [];
					// Same bounded join as the main handler (F-3): the fail-closed retry
					// must not re-join unbounded text either. Non-strings throw in join.
					const rawBounded = rawTexts.every((t) => typeof t === "string")
						? boundedJoined(rawTexts as string[], Math.max(cap, Math.min(DEDUPE_HASH_MAX_CHARS, cap * 8)), cap)
						: null;
					const raw = rawBounded
						? rawBounded.truncated
							? emissionFromBounded(rawBounded, cap)
							: rawBounded.text
						: rawTexts.join("\n");
					const rawBaseline = Math.ceil((rawBounded ? rawBounded.length : raw.length) / 4);
					const retryEmission = rawBounded?.truncated ? emissionInfoFromBounded(rawBounded, cap) : null;
					const checkedNorm = normalizeCheckedBounded(raw, cap, retryEmission?.omitted ?? 0, retryEmission?.markerIndex ?? -1, retryEmission?.headAppendedPdi ?? -1, retryEmission?.tailAppendedPdi ?? -1);
					const normalized = checkedNorm.text;
					const shrunk = /\n… omitted \d+ chars …\n/.test(normalized) && normalized.length > cap
						? { text: recutMarkedOmitted(normalized, cap, checkedNorm.priorOmitted, checkedNorm.preCapMarkerIndex), saved: 1 }
						: shrinkToolText(normalized, cap, flags.normalizeOutput);
					const out = shrunk.saved > 0 ? shrunk.text : normalized;
					// F-7: never emit a balance-only hardCapFinal result: close through the checked
					// normalize/hard-cap loop, which re-scans after every recombining cut/join.
					const retryRecut = normalized.length > cap && /\n… omitted \d+ chars …\n/.test(normalized);
					const retryGenuineIdx = shrunk.saved > 0 ? retryRecut ? genuineMarkerIndexFor(out, normalized.length + checkedNorm.priorOmitted) : genuineMarkerIndexFor(out, normalized.length) : checkedNorm.preCapMarkerIndex;
					// F-4/F-6: as on the error path, thread total prior (checkedNorm.prior + shrink claim, disjoint bases) with shrink's genuine index into final closure.
					const retryLenClaim = (o: string, orig: number): number => { const m = /\n… omitted \d+ chars …\n/.exec(o); return Math.max(0, orig - (o.length - (m ? m[0].length : 0))); };
					const retryShrinkClaimRaw = shrunk.saved > 0 && !retryRecut ? genuineMarkedOmittedFor(out, normalized.length) : -1;
					const retryShrinkClaim = retryShrinkClaimRaw >= 0 ? retryShrinkClaimRaw : shrunk.saved > 0 && !retryRecut ? retryLenClaim(out, normalized.length) : -1;
					// F-6: additive composition when the recut claim undershoots the known prior, as on the error path (see errTotalPrior).
					const retryRecutClaimRaw = retryRecut && shrunk.saved > 0 ? genuineMarkedOmittedFor(out, normalized.length + checkedNorm.priorOmitted) : -1;
					const retryRecutClaim = retryRecutClaimRaw >= 0 ? retryRecutClaimRaw : retryRecut && shrunk.saved > 0 ? retryLenClaim(out, normalized.length + checkedNorm.priorOmitted) : -1;
					const retryTotalPrior = retryRecut && shrunk.saved > 0 ? (retryRecutClaim >= checkedNorm.priorOmitted ? retryRecutClaim : checkedNorm.priorOmitted + Math.max(0, retryRecutClaim)) : checkedNorm.priorOmitted + (retryShrinkClaim > 0 ? retryShrinkClaim : 0);
					const emitted = finalizeChecked(out, cap, retryTotalPrior, retryGenuineIdx >= 0 ? retryGenuineIdx : shrunk.saved > 0 ? -1 : checkedNorm.preCapMarkerIndex);
					try {
						// F-8: never book a normalize saving against the spliced
						// emission view; a truncated retry books the true-length
						// baseline as compress only, so mid-booking faults in the
						// first attempt cannot double-book or mismatch omission.
						bookTelescoped(
							rawBaseline,
							checkedNorm.preCapped || rawBounded?.truncated ? rawBaseline : estimateTokens(normalized),
							emitted,
						);
					} catch {
						// Same F-1 contract as read_span: spend only if booking faulted pre-spend.
						trySpendBudget(emitted);
					}
					return { text: emitted };
				} catch (err) {
					// F-10: distinguishable marker plus a warning, never a silent empty result.
					reportFailure(FAIL_CLOSED_WARNING_CODE, "toolResult normalization", err);
					try {
						spendBudget(FAIL_CLOSED_TEXT);
					} catch {
						// fail open on bookkeeping
					}
					return { text: FAIL_CLOSED_TEXT };
				}
			}
			// F-5: flag-off catch must not return undefined (host then emits full oversize original); emit a capped bounded view.
			try {
				const cap = capNow();
				const rawTexts = event.texts ?? [];
				const rb =
					rawTexts.length > 0 && rawTexts.every((t) => typeof t === "string")
						? boundedJoined(rawTexts as string[], cap, cap)
						: null;
				if (rb) {
					// Flag-off fail-closed retry books its emission too (F-6), like the error branch.
					const rbEmission = rb.truncated ? emissionInfoFromBounded(rb, cap) : null;
					const rbText = rbEmission ? rbEmission.text : headTailWithin(rb.text, cap);
					const emitted = sanitizeFlagOff(
						rbText,
						cap,
						rbEmission ? rbEmission.omitted : genuineMarkerIndexFor(rbText, rb.length) >= 0 ? genuineMarkedOmittedFor(rbText, rb.length) : -1,
						rbEmission ? rbEmission.markerIndex : genuineMarkerIndexFor(rbText, rb.length),
					);
					const rbBaseline = Math.ceil(rb.length / 4);
					bookTelescoped(rbBaseline, rbBaseline, emitted);
					return { text: emitted };
				}
			} catch {
				// fall through to fail-closed text
			}
			try {
				spendBudget(FAIL_CLOSED_TEXT);
			} catch {
				// fail open on bookkeeping
			}
			return { text: FAIL_CLOSED_TEXT };
		}
	});

	host.on("messageEnd", (event) => {
		try {
			const message = event.message;
			if (!message || message.role !== "assistant") return;
			lastMessageEndAt = Date.now();
			// Assistant messages carry `responseId` (the provider's id, may be absent) but no `id`.
			const responseId =
				typeof message.responseId === "string" && message.responseId.length > 0
					? message.responseId
					: null;
			if (responseId === null ? seenUnkeyed.has(message) : seenMessages.has(responseId)) return;
			const timed =
				responseId === null ? seenTimingUnkeyed.has(message) : seenTiming.has(responseId);
			if (!timed) {
				const stamped = safeDuration(message.duration);
				let wall: number | null = null;
				if (turnStartedAt !== null) {
					const ms = Date.now() - turnStartedAt;
					wall = Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
				}
				const lastTurnMs = stamped ?? wall;
				const ttftMs = safeDuration(message.ttft);
				const perf: { lastTurnMs?: number; ttftMs?: number } = {};
				if (lastTurnMs !== null) perf.lastTurnMs = lastTurnMs;
				if (ttftMs !== null) perf.ttftMs = ttftMs;
				if (perf.lastTurnMs !== undefined || perf.ttftMs !== undefined)
					publish(ledger.notePerf(perf));
				if (responseId === null) seenTimingUnkeyed.add(message);
				else seenTiming.add(responseId);
			}
			if (!message.usage) return;
			const usage = message.usage;
			const dollars = costUsdFrom(usage);
			const input = finiteInt(usage.input, !("input" in usage));
			const output = finiteInt(usage.output, !("output" in usage));
			const cacheRead = finiteInt(usage.cacheRead, !("cacheRead" in usage));
			const cacheWrite = finiteInt(usage.cacheWrite, !("cacheWrite" in usage));
			if (input === null || output === null || cacheRead === null || cacheWrite === null) return;
			if (dollars !== null) {
				// The ledger field is the session cost: sum unrounded dollars and round once when publishing.
				const nextTotal = sessionCostUsd + dollars;
				const cents = Math.round(nextTotal * 100);
				if (Number.isSafeInteger(cents)) {
					publish(ledger.notePerf({ costCents: cents }));
					sessionCostUsd = nextTotal;
					const costKey = activeSession();
					sessionCosts.delete(costKey);
					sessionCosts.set(costKey, nextTotal);
					if (sessionCosts.size > SESSION_COSTS_MAX) {
						const oldest = sessionCosts.keys().next().value;
						if (oldest !== undefined) sessionCosts.delete(oldest);
					}
					sink?.push({
						at: Date.now(),
						sessionId: activeSession(),
						kind: "perf",
						field: "costCents",
						value: dollars * 100,
					});
				}
			}
			publish(ledger.addProviderUsage(input, cacheRead, cacheWrite, output));
			if (responseId === null) seenUnkeyed.add(message);
			else seenMessages.add(responseId);
		} catch {
			// fail open
		}
	});

	if (caps.providerRequestHook) {
		host.on("providerRequest", (event) => {
			try {
				const text = JSON.stringify(event.payload);
				if (typeof text !== "string") return;
				const lastPayloadChars = text.length;
				if (!Number.isSafeInteger(lastPayloadChars) || lastPayloadChars < 0) return;
				publish(ledger.notePerf({ lastPayloadChars }));
				const payload = event.payload;
				if (!payload || typeof payload !== "object") return;
				const prefix = prefixSource(payload);
				if (prefix !== null) {
					const hash = createHash("sha256").update(prefix).digest("hex").slice(0, 16);
					if (prefixHash === null) prefixHash = hash;
					else if (hash !== prefixHash) publish(ledger.notePerf({ prefixChanged: 1 }));
				}
				if ("tools" in payload && Array.isArray(payload.tools)) {
					const names = JSON.stringify(toolNameList(payload.tools));
					const hash = createHash("sha256").update(names).digest("hex").slice(0, 16);
					if (toolsHash === null) toolsHash = hash;
					else if (hash !== toolsHash) publish(ledger.notePerf({ toolsChanged: 1 }));
				}
			} catch {
				// fail open
			}
		});
	}

	/** Bounded shutdown: flush the ledger, then close the sink and shared cache, all within SHUTDOWN_TIMEOUT_MS. */
	async function shutdown(): Promise<void> {
		let timer: Timer | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
		});
		const work = Promise.allSettled([ledger.flush(), sink?.close(), sharedCache?.close()]);
		try {
			await Promise.race([work, deadline]);
		} finally {
			clearTimeout(timer);
		}
	}
	if (flags.graphPointer && caps.rewriteSystemPrompt) {
		host.on("agentStart", (event) => {
			try {
				const { cwd, systemPrompt } = event;
				if (cwd) setSkimWorkspaceRoot(cwd);
				if (!cwd || !systemPrompt) return undefined;
				if (systemPrompt.some((part) => typeof part === "string" && part.includes(GRAPH_POINTER)))
					return undefined;
				const pointer = pointerFor(cwd);
				if (pointer === null) return undefined;
				return { systemPrompt: [...systemPrompt, pointer] };
			} catch {
				// fail open: keep the prompt unchanged
				return undefined;
			}
		});
	}
	if (flags.asyncLedger || flags.remoteSink || sharedCache !== null) {
		host.on("shutdown", () => shutdown());
	}
}
