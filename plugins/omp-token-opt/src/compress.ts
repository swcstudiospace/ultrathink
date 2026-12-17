import { estimateTokens } from "./estimate.ts";
import { escapeSequenceEndAt } from "./normalize.ts";

const NOOP_UNDER = 4000;
export const DEFAULT_CAP = 6000;

interface ShrinkResult {
	text: string;
	baseline: number;
	current: number;
	saved: number;
}

function unchanged(text: string): ShrinkResult {
	const baseline = estimateTokens(text);
	return { text, baseline, current: baseline, saved: 0 };
}

/**
 * Balances directional isolates in a slice (F-5): drops stray PDIs, appends a PDI for every unclosed
 * LRI/RLI/FSI opener, and when `maxLen` is given trims code points from the end first so the result
 * stays within it. A slice ending inside an isolate therefore never emits an unbalanced opener.
 */
interface BalanceInfo {
	text: string;
	/** Length of the retained prefix of `out` (copied input code units only; stray PDIs are dropped from `out`). */
	retainedOut: string;
	/** Input code units covered by the retained prefix, including stray PDIs dropped from `out` (F-3): stray-PDI drops are balance, not a cut, so headTail's omitted count must not count them. */
	retainedInput: number;
	/** True when the `maxLen` trim dropped a copied suffix of `out` (stray-PDI boundaries past the retained prefix do not count, F-3). */
	trimmed: boolean;
}

/**
 * Balances isolates, recording the input coverage at every copied-prefix boundary of the
 * balanced output (`out`, stray PDIs dropped). The `maxLen` trim scans `out` itself and
 * picks the longest prefix of `out` whose own recomputed depth fits
 * (`pos + depth <= maxLen`); boundaries are prefixes of `out` only, so a dropped stray PDI
 * (same output pos, wider input coverage) can never alias a different depth, unlike scan-time
 * boundaries recorded on the input. `retainedInput` is the input end of the last copied
 * code point in the chosen prefix. Empty is returned only when no non-empty prefix fits
 * (e.g. `maxLen < 2` starting with an opener), which the empty prefix always satisfies.
 */
export function balanceInfo(text: string, maxLen?: number): BalanceInfo {
	if (typeof text !== "string")
		return { text: "", retainedOut: "", trimmed: false, retainedInput: 0 };
	let out = "";
	const stack: number[] = [];
	// boundInput[k] = input code units covered by the first k code points of `out`.
	const boundInput: number[] = [0];
	const boundLone: number[] = [0];
	let loneDropped = 0;
	// F-3: isolates inside an escape payload are opaque bytes, not real depth.
	let escapeEnd = -1;
	const isIntro = (c: number): boolean =>
		c === 0x1b || c === 0x9b || c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f;
	// Per-copied-code-point metadata recorded in original-text coordinates (F-1): the
	// maxLen trim must reuse this, never re-derive escape payload boundaries, depth or
	// grapheme state by rescanning `out` (dropped stray PDIs can recombine an introducer
	// with following text there and alias payload boundaries).
	const metaCp: number[] = [];
	const metaInEsc: boolean[] = [];
	const metaIntro: boolean[] = [];
	const metaDepth: number[] = [];
	const metaRiRun: number[] = [];
	const metaEscStart: number[] = [];
	const metaOutEnd: number[] = [];
	let metaRiRunVal = 0;
	let metaPrevVisible = -1;
	let curEscStart = -1;
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i) ?? 0;
		const len = cp > 0xffff ? 2 : 1;
		const s = text.slice(i, i + len);
		if (i < escapeEnd) {
			out += s;
			boundInput.push(i + len);
			boundLone.push(loneDropped);
			metaCp.push(cp); metaInEsc.push(true); metaIntro.push(false);
			metaDepth.push(stack.length); metaRiRunVal = 0; metaRiRun.push(metaRiRunVal);
			metaEscStart.push(curEscStart); metaOutEnd.push(out.length);
			metaPrevVisible = -1;
			i += len;
			continue;
		}
		const intro = isIntro(cp);
		if (intro) { escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len); curEscStart = metaCp.length; }
		let copied = true;
		// F-8: drop lone surrogates — copying a lone high, a dropped stray PDI, and a lone low adjacently would recombine them into an astral point never contiguous in the input (normalize's guard runs only later / not at all on flag-off paths).
		if (len === 1 && cp >= 0xd800 && cp <= 0xdfff) { copied = false; loneDropped += 1; }
		if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) {
			stack.push(cp);
		} else if (cp === 0x2069) {
			if (stack.length > 0) stack.pop();
			else copied = false;
			// Stray PDI: dropped from `out` and recorded nowhere; it is not a copied
			// boundary, so it cannot share a pos with a different depth/coverage.
		}
		if (copied) {
			out += s;
			boundInput.push(i + len);
			boundLone.push(loneDropped);
			const visible = !intro;
			if (!visible) metaRiRunVal = 0;
			else if (cp >= 0x1f1e6 && cp <= 0x1f1ff) metaRiRunVal = metaPrevVisible === 0x200d ? 0 : metaRiRunVal + 1;
			else metaRiRunVal = 0;
			metaCp.push(cp); metaInEsc.push(false); metaIntro.push(intro);
			metaDepth.push(stack.length); metaRiRun.push(metaRiRunVal);
			metaEscStart.push(intro ? curEscStart : -1); metaOutEnd.push(out.length);
			metaPrevVisible = visible ? cp : -1;
		}
		i += len;
	}

	const bounded = maxLen !== undefined && Number.isSafeInteger(maxLen) && maxLen >= 0;
	if (bounded && maxLen !== undefined && out.length + stack.length > maxLen) {
		let bestPos = 0;
		let bestDepth = 0;
		let bestBoundary = 0;
		// Trim scan over the original-context metadata (F-1): depth, RI/ZWJ state and
		// the next-code-point extend test all use the next copied point's own recorded
		// escape status, so payload boundaries never alias real grapheme boundaries.
		for (let k = 0; k < metaCp.length; k += 1) {
			const cp = metaCp[k] as number;
			const i = metaOutEnd[k] as number;
			const depth = metaDepth[k] as number;
			const inEsc = metaInEsc[k] as boolean;
			const intro = metaIntro[k] as boolean;
			const nextCp = k + 1 < metaCp.length ? (metaCp[k + 1] as number) : -1;
			const nextExtend =
				!inEsc &&
				!intro &&
				nextCp >= 0 &&
				nextCp !== 0x200d &&
				metaInEsc[k + 1] !== true &&
				metaIntro[k + 1] !== true &&
				(nextCp === 0x20e3 ||
					(nextCp >= 0xfe00 && nextCp <= 0xfe0f) ||
					(nextCp >= 0xe0100 && nextCp <= 0xe01ef) ||
					(nextCp >= 0x1f3fb && nextCp <= 0x1f3ff) ||
					(nextCp <= 0x10ffff && /\p{M}/u.test(String.fromCodePoint(nextCp))));
			if (i + depth <= maxLen && (inEsc || intro || cp !== 0x200d) && ((metaRiRun[k] as number) % 2 === 0) && !nextExtend) {
				bestPos = i;
				bestDepth = depth;
				bestBoundary = k + 1;
			}
		}
		let kept = out.slice(0, bestPos);
		let bestInput = (boundInput[bestBoundary] ?? bestPos) - (boundLone[bestBoundary] ?? 0);
		// Stray PDIs dropped from `out` just past the retained prefix are balance, not a cut:
		// when the retained depth is 0 a following input PDI can only be stray, so cover it.
		if (bestDepth === 0) {
			{ let rawPos = bestInput + (boundLone[bestBoundary] ?? 0); while (rawPos < text.length) { const cp0 = text.codePointAt(rawPos) ?? 0; const len0 = cp0 > 0xffff ? 2 : 1; if (len0 === 1 && cp0 >= 0xd800 && cp0 <= 0xdfff) { rawPos += len0; continue; } if (cp0 !== 0x2069) break; rawPos += len0; bestInput += len0; } }
		}
		// Defensive clamp (F-2): kept+closers fits by construction; never emit over maxLen.
		if (kept.length + bestDepth > maxLen) {
			const target = Math.max(0, maxLen - bestDepth);
			kept = kept.slice(0, target);
			const last = kept.charCodeAt(kept.length - 1);
			if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
			// F-5: count retained code points in original meta coordinates (metaOutEnd), never by rescanning kept — a code-unit slice can split a pair and kept may recombine points dropped as stray PDIs/lone surrogates, misaligning boundInput.
			let cps = 0;
			while (cps < metaOutEnd.length && (metaOutEnd[cps] as number) <= kept.length) cps += 1;
			bestInput = (boundInput[cps] ?? kept.length) - (boundLone[cps] ?? 0);
		}
		// F-4: no escape trim by rescanning kept/out - dropped stray PDIs can recombine an introducer with following text there and alias payload boundaries/depth. The meta-based trim below cuts in original coordinates.
		// Depth unconditionally from the original-context metadata at the final kept
		// boundary (clamp and/or escape trim may have shortened it): never rescanned
		// from `kept`, whose dropped stray PDIs could alias payload boundaries (F-1).
		{
			// Meta-based escape trim: a kept prefix ending inside (or at the introducer
			// of) an escape sequence in original coordinates cuts to its introducer,
			// regardless of what a rescan of `out`/`kept` would recombine.
			// F-5: meta-index count (see clamp above), not a rescan of kept.
			let keptCps = 0;
			while (keptCps < metaOutEnd.length && (metaOutEnd[keptCps] as number) <= kept.length) keptCps += 1;
			if (keptCps > 0 && keptCps <= metaCp.length) {
				const lastK = keptCps - 1;
				if (metaInEsc[lastK] === true || metaIntro[lastK] === true) {
					const escStart = metaEscStart[lastK] as number;
					if (escStart >= 0 && escStart < keptCps) {
						kept = out.slice(0, escStart > 0 ? (metaOutEnd[escStart - 1] as number) : 0);
						keptCps = escStart;
						bestInput = (boundInput[escStart] ?? kept.length) - (boundLone[escStart] ?? 0);
					}
				}
			}
			bestDepth = keptCps > 0 && keptCps <= metaDepth.length ? (metaDepth[keptCps - 1] as number) : 0;
		}
		return {
			text: kept + "\u2069".repeat(bestDepth),
			retainedOut: kept,
			retainedInput: bestInput,
			trimmed: kept.length < out.length,
		};
	}
	return {
		text: out + "\u2069".repeat(stack.length),
		retainedOut: out,
		retainedInput: text.length - loneDropped,
		trimmed: false,
	};
}

export function balanceDirectionalIsolates(text: string, maxLen?: number): string {
	try {
		return balanceInfo(text, maxLen).text;
	} catch {
		return typeof text === "string" ? text : "";
	}
}

const ISOLATE_RE = /[\u2066-\u2069]/g;
/* Tail RI parity is recounted in original coordinates on every iteration and every top-level call (F-2): after dropping an orphan the recount from the new tailStart is even, so no cross-call cache is needed and no input string is retained. */
/**
 * Openers of isolates still open at `end`, outermost first (F-5 tail re-openers), materializing
 * at most `maxOpeners` (F-8) but scanning every isolate before `end`: stopping at the cap (F-2)
 * returned spurious still-open isolates for text whose isolates closed before the cut, and
 * balance then trimmed real tail text. Depth beyond the cap is counted, not stored; its opener
 * types are innermost and are popped away before any stored opener is touched, so the stored
 * prefix is exact whenever the true depth at `end` is at most the cap.
 */
/** Input coverage of the first `outLen` copied code units of `text` under balanceInfo's mapping (stray PDIs dropped from out, covered at depth 0): exact replacement for out-length arithmetic, which overstates coverage when re-clean drops copied points past interleaved stray PDIs (F-5). */
export function copiedPrefixCoverage(text: string, outLen: number): number {
	let copied = 0;
	let depth = 0;
	let i = 0;
	let coverage = 0;
	// Lone surrogates outside escapes are dropped by balanceInfo and excluded from its retainedInput count, so coverage is a retained count (raw covered index minus lone drops), never a raw index that counts them.
	let loneDropped = 0;
	let escapeEnd = -1;
	const isIntroCp = (c: number): boolean =>
		c === 0x1b || c === 0x9b || c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f;
	while (i < text.length && copied < outLen) {
		const cp = text.codePointAt(i) ?? 0;
		const len = cp > 0xffff ? 2 : 1;
		const inEsc = i < escapeEnd;
		if (!inEsc && isIntroCp(cp)) escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len);
		// F-8/F-7: lone surrogates outside escapes are not copied by balanceInfo, so they neither count toward copied coverage nor advance it (they are omitted, not covered).
		if (!inEsc && len === 1 && cp >= 0xd800 && cp <= 0xdfff) {
			loneDropped += 1;
			i += len;
			continue;
		}
		if (!inEsc && cp === 0x2069 && depth === 0) {
			i += len;
			continue;
		}
		if (!inEsc && (cp === 0x2066 || cp === 0x2067 || cp === 0x2068)) depth += 1;
		else if (!inEsc && cp === 0x2069) depth -= 1;
		copied += len;
		i += len;
		coverage = i - loneDropped;
	}
	if (depth === 0) {
		// Escape-aware stray-PDI extension: PDIs inside an escape payload (or after an introducer at the stop point) are payload, not stray balance PDIs, and never extend coverage.
		while (i < text.length) {
			if (i < escapeEnd) break;
			const cp = text.codePointAt(i) ?? 0;
			if (isIntroCp(cp)) {
				escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + 1);
				break;
			}
			// Lone surrogates are dropped by balanceInfo (excluded from retainedInput), so they must not advance coverage here either (F-6); a following stray PDI covers only itself, not the lone drops skipped before it.
			if (cp >= 0xd800 && cp <= 0xdfff) { loneDropped += 1; i += 1; continue; } if (cp !== 0x2069) break;
			i += 1;
			coverage = i - loneDropped;
		}
	}
	return coverage;
}

function isolateOpenersBeforeInfo(
	text: string,
	end: number,
	maxOpeners = 1024,
): { openers: string; overflow: number } {
	const stack: string[] = [];
	const capOpen = Math.max(0, maxOpeners);
	if (capOpen === 0) return { openers: "", overflow: 0 };
	let overflow = 0;
	let escapeEnd = -1;
	const lim = Math.max(0, Math.min(end, text.length));
	for (let i = 0; i < lim; ) {
		const cp = text.codePointAt(i) ?? 0;
		const len = cp > 0xffff ? 2 : 1;
		if (i < escapeEnd) {
			i += len;
			continue;
		}
		if (cp === 0x1b || cp === 0x9b || cp === 0x9d || cp === 0x90 || cp === 0x98 || cp === 0x9e || cp === 0x9f) {
			escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len);
			i += len;
			continue;
		}
		if (cp === 0x2069) {
			if (overflow > 0) overflow -= 1;
			else stack.pop();
		} else if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) {
			if (overflow === 0 && stack.length < capOpen) stack.push(String.fromCodePoint(cp));
			else overflow += 1;
		}
		i += len;
	}
	return { openers: stack.join(""), overflow };
}

function isolateOpenersBefore(text: string, end: number, maxOpeners = 1024): string {
	const info = isolateOpenersBeforeInfo(text, end, maxOpeners);
	// Depth past the cap cannot be faithfully re-opened (F-6): the stored prefix alone would mis-pair the tail's PDIs and, under the tailLen trim, suppress real tail text. Emit the tail standalone-balanced instead (pre-cut PDIs drop as stray).
	return info.overflow > 0 ? "" : info.openers;
}

function looksLikeEditableSource(text: string): boolean {
	const start = text.trimStart();
	if (/^diff(?:\s|--git)/.test(start) || (start.startsWith("--- ") && text.includes("\n+++ ")))
		return true;
	if (start.startsWith("[") && /^\[[^\n]*#[^\n]*\]/.test(start)) return true;
	return false;
}

function collapseDuplicateLines(text: string): string {
	const lines = text.split("\n");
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
}

const ESCAPE_INTRO_RE_C = /[\x1b\u0090\u0098\u009b\u009d\u009e\u009f]/g;

/** Advance/truncate cuts spanning an escape sequence (F-1): a head cut inside a sequence truncates at its introducer; a tail cut inside one advances past its end, so payload suffixes never ship as plain text on flag-off paths. */
function escapeAdjustedCuts(text: string, headEnd: number, tailStart: number): [number, number] {
	let head = headEnd;
	let tail = tailStart;
	try {
		ESCAPE_INTRO_RE_C.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = ESCAPE_INTRO_RE_C.exec(text)) !== null && m.index < tail) {
			const seqEnd = escapeSequenceEndAt(text, m.index);
			if (m.index < head && seqEnd > head) head = m.index;
			if (m.index < tail && seqEnd > tail) tail = seqEnd;
			ESCAPE_INTRO_RE_C.lastIndex = Math.max(seqEnd, m.index + 1);
		}
	} catch {
		// fall through with unadjusted cuts
	} finally {
		ESCAPE_INTRO_RE_C.lastIndex = 0;
	}
	return [head, tail];
}

export function headTail(text: string, cap: number, extraOmitted = 0): string {
	const headLen = Math.floor(cap * 0.6);
	const tailLen = cap - headLen;
	if (text.length <= headLen + tailLen) return text;
	let headEnd = headLen;
	let tailStart = text.length - tailLen;
	// A slice can split a surrogate pair at the cut; drop the orphan half so neither side carries a lone surrogate.
	if (headEnd > 0) {
		const last = text.charCodeAt(headEnd - 1);
		if (last >= 0xd800 && last <= 0xdbff) headEnd -= 1;
	}
	if (tailStart < text.length) {
		const first = text.charCodeAt(tailStart);
		if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
	}
	[headEnd, tailStart] = escapeAdjustedCuts(text, headEnd, tailStart);
	const isRI = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
	const cpLen = (cp: number): number => (cp > 0xffff ? 2 : 1);
	// Decodes the last code point before `end` (a lone surrogate decodes as itself).
	const decodeLast = (end: number): { cp: number; start: number } | null => {
		if (end <= 0) return null;
		const last = text.charCodeAt(end - 1);
		if (last >= 0xdc00 && last <= 0xdfff && end > 1) {
			const hi = text.charCodeAt(end - 2);
			if (hi >= 0xd800 && hi <= 0xdbff)
				return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: end - 2 };
		}
		return { cp: last, start: end - 1 };
	};
	// Grapheme-safe cuts: never start the tail with a combining/format/joiner/selector/skin-tone orphan,
	// and never end the head with a dangling ZWJ or half a flag pair. RI parity is counted in code
	// points (never code-unit length modulo, and never counting a ZWJ-joined RI as part of a pair).
	const leadingOrphan = (cp: number): boolean =>
		cp === 0x200d ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
		/\p{M}|\p{Cf}/u.test(String.fromCodePoint(cp));
	// Loop tail cleanup until stable: RI-parity advances can land on a ZWJ/orphan the leadingOrphan
	// pass would drop, and dropping that orphan can land on another RI needing its own parity check.
	for (;;) {
		const beforeTail = tailStart;
		while (tailStart < text.length) {
			const cp = text.codePointAt(tailStart) ?? 0;
			if (isRI(cp) || !leadingOrphan(cp)) break;
			tailStart += cpLen(cp);
		}
		// A ZWJ-joined RI is not a flag-pair component (F-5): drop it before parity/splice counting,
		// otherwise the splice below mis-pairs the following run.
		if (
			tailStart < text.length &&
			isRI(text.codePointAt(tailStart) ?? 0) &&
			decodeLast(tailStart)?.cp === 0x200d
		)
			tailStart += 2;
		// Tail RI parity, symmetric with the head: pair up RIs from the start of their run in the original
		// text. A tail RI that is the second half of a pair split across the cut is dropped (orphan); a
		// tail starting on a pair boundary keeps its pairs, and a leftover lone RI at the run's end drops.
		if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
			let offset = 0;
			for (let end = tailStart; end > 0; ) {
				const d = decodeLast(end);
				if (!d || !isRI(d.cp)) break;
				const before = decodeLast(d.start);
				if (before?.cp === 0x200d) break;
				offset += 1;
				end = d.start;
			}
			// Recount per iteration/call (F-2/F-3): offset counts RIs before tailStart in original
			// coordinates, so after the orphan drop the recount is even and pairs stay aligned.
			if (offset % 2 === 1) tailStart += 2;
			// Odd run (F-1): keep even pairs; drop only the trailing lone RI when slicing the tail below.
		}
		if (tailStart === beforeTail) break;
	}
	// Isolate depth at each head boundary (F-3/F-4): reserve room for the PDIs balance will append,
	// so balancing never trims this grapheme-cleaned head (trimming could drop one RI of a pair).
	// Escape-aware (F-1): isolates inside escape payloads are opaque, not real depth.
	const headDepthAt: number[] = new Array<number>(headEnd + 1).fill(0);
	{
		let depth = 0;
		let escapeEnd = -1;
		for (let i = 0; i < headEnd; ) {
			const cp = text.codePointAt(i) ?? 0;
			const len = cp > 0xffff ? 2 : 1;
			if (i < escapeEnd) {
				i += len;
				if (i <= headEnd) headDepthAt[i] = depth;
				continue;
			}
			if (cp === 0x1b || cp === 0x9b || cp === 0x9d || cp === 0x90 || cp === 0x98 || cp === 0x9e || cp === 0x9f)
				escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len);
			if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) depth += 1;
			else if (cp === 0x2069 && depth > 0) depth -= 1;
			i += len;
			if (i <= headEnd) headDepthAt[i] = depth;
		}
	}
	// Loop head cleanup until stable: dropping an odd trailing RI can expose a dangling ZWJ (or a
	// ZWJ-joined RI whose pair-mate was just dropped), so re-run the ZWJ strip after each RI drop.
	for (;;) {
		while (headEnd > 0 && text.charCodeAt(headEnd - 1) === 0x200d) headEnd -= 1;
		let trailingRi = 0;
		for (let end = headEnd; end > 0; ) {
			const d = decodeLast(end);
			if (!d || !isRI(d.cp)) break;
			const before = decodeLast(d.start);
			if (before?.cp === 0x200d) break;
			trailingRi += 1;
			end = d.start;
		}
		if (trailingRi % 2 === 0) {
			if (headEnd + (headDepthAt[headEnd] ?? 0) <= headLen) break;
			const dl = decodeLast(headEnd);
			if (!dl) break;
			headEnd = dl.start;
			continue;
		}
		headEnd -= 2;
		const exposed = decodeLast(headEnd);
		if (exposed && isRI(exposed.cp) && decodeLast(exposed.start)?.cp === 0x200d)
			headEnd = exposed.start;
	}
	// Balance isolates across the cuts (F-5): close any opener still open at the head cut, and re-open
	// on the tail any isolate the cut landed inside (even when leadingOrphan dropped its opener there).
	// Bound each side to its own slice budget (F-1): raw isolate-heavy text would otherwise emit
	// one PDI per unclosed head opener and duplicate every pre-tail opener plus its PDI, blowing
	// past cap and making the omitted count negative. Omitted counts original chars between cuts.
	const headInfo = balanceInfo(text.slice(0, headEnd), headLen);
	const tailOpeners = isolateOpenersBefore(text, tailStart);
	// Odd leading RI run (F-1): splice out only the trailing lone RI, keeping complete pairs.
	// F-4: a ZWJ after the spliced RI must go with its ZWJ-joined RI, else the splice
	// leaves a leading ZWJ + lone RI at the junction.
	let tailLead = 0;
	while (tailStart + tailLead * 2 < text.length && isRI(text.codePointAt(tailStart + tailLead * 2) ?? 0))
		tailLead += 1;
	let tailRest = tailStart + tailLead * 2;
	if (tailLead % 2 === 1 && text.codePointAt(tailRest) === 0x200d) {
		const joined = text.codePointAt(tailRest + 1) ?? 0;
		tailRest += isRI(joined) ? 3 : 1;
	}
	const tailText =
		tailLead % 2 === 1
			? text.slice(tailStart, tailStart + (tailLead - 1) * 2) + text.slice(tailRest)
			: text.slice(tailStart);
	let tailInfo = balanceInfo(tailOpeners + tailText, tailLen);
	if (tailInfo.trimmed) {
		// The trim cut the tail end after grapheme cleanup ran: re-clean the retained end
		// (dangling ZWJ / odd RI run) and re-balance, so no half-flag or dangling joiner ships (F-3/F-4).
		let retained = tailInfo.retainedOut;
		const decodeLastIn = (s: string, e: number): { cp: number; start: number } | null => {
			if (e <= 0) return null;
			const last = s.charCodeAt(e - 1);
			if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
				const hi = s.charCodeAt(e - 2);
				if (hi >= 0xd800 && hi <= 0xdbff)
					return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
			}
			return { cp: last, start: e - 1 };
		};
		for (;;) {
			while (retained.endsWith("\u200d")) retained = retained.slice(0, -1);
			let trailingRi = 0;
			for (let e = retained.length; e > 0; ) {
				const d = decodeLastIn(retained, e);
				if (!d || !isRI(d.cp)) break;
				if (decodeLastIn(retained, d.start)?.cp === 0x200d) break;
				trailingRi += 1;
				e = d.start;
			}
			if (trailingRi % 2 === 0) break;
			const dl = decodeLastIn(retained, retained.length);
			if (!dl) break;
			retained = retained.slice(0, dl.start);
			const exposed = decodeLastIn(retained, retained.length);
			if (exposed && isRI(exposed.cp) && decodeLastIn(retained, exposed.start)?.cp === 0x200d)
				retained = retained.slice(0, exposed.start);
		}
		if (retained !== tailInfo.retainedOut) {
			const synthetic = tailOpeners + tailText;
			tailInfo = balanceInfo(retained, tailLen);
			// F-5: exact input coverage of the final retained prefix in synthetic coordinates, not out-length arithmetic over dropped stray PDIs/copied points.
			tailInfo = {
				...tailInfo,
				retainedInput: copiedPrefixCoverage(synthetic, tailInfo.retainedOut.length),
			};
		}
	}
	// Omitted counts original chars between the cuts and any copied suffix balance trimmed
	// (F-3): retainedInput includes stray PDIs balance dropped from the output, so they are
	// not counted as omitted; only chars neither retained side covered are.
	const tailRetained = Math.max(0, tailInfo.retainedInput - tailOpeners.length);
	const omitted = Math.max(0, text.length + extraOmitted - headInfo.retainedInput - tailRetained);
	return `${headInfo.text}\n… omitted ${omitted} chars …\n${tailInfo.text}`;
}

/** Shrink tool text. Never throws. saved === baseline - current, or the original text. */
export function shrinkToolText(
	text: string,
	cap: number = DEFAULT_CAP,
	capInclusive = false,
): ShrinkResult {
	const limit = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAP;
	try {
		if (typeof text !== "string" || text.length === 0) return unchanged("");
		// A tighter session-budget cap must also apply to results shorter than NOOP_UNDER.
		if (text.length < Math.min(NOOP_UNDER, limit)) return unchanged(text);
		// Editable-source no-op at any size (F-3): never collapse or re-cut diff/hashline source here; a caller that must cap oversize editable text cuts the full original via headTailWithin, so omission is counted against its true length.
		if (looksLikeEditableSource(text)) return unchanged(text);
		const collapsed = collapseDuplicateLines(text);
		let next = collapsed;
		if (next.length > limit)
			next = capInclusive ? headTailWithin(next, limit, text.length - collapsed.length) : headTail(next, limit, text.length - collapsed.length);
		else if (next !== text) {
			// F-1: pure collapse under cap still drops duplicate lines, so disclose it with a marker whose claim satisfies omitted = original - retained; without it callers deriving a prior from the original length overstate/understate against marker-less text. When the marker cannot fit a cap-inclusive budget, cut the collapsed text with the collapse omission as extraOmitted instead.
			const marker = `\n… omitted ${text.length - collapsed.length} chars …\n`;
			next = !capInclusive || collapsed.length + marker.length <= limit ? collapsed + marker : headTailWithin(collapsed, limit, text.length - collapsed.length);
		}
		const baseline = estimateTokens(text);
		const current = estimateTokens(next);
		const saved = baseline - current;
		// Saved<=0 (or no change) returns the original unchanged (F-3): no oversize fallback cut. Callers that must cap return-to-original oversize text cut it themselves from the full text, so a marker is counted exactly once against the true length.
		if (saved <= 0 || next === text) return unchanged(text);
		return { text: next, baseline, current, saved };
	} catch {
		return unchanged(typeof text === "string" ? text : "");
	}
}

/** Cap-inclusive head+tail for flag-on normalized output: head, omitted marker and tail together never exceed cap. Flag-off shrink keeps headTail. */
export function headTailWithin(text: string, cap: number, extraOmitted = 0): string {
	if (text.length <= cap) {
		if (!(extraOmitted > 0)) return text;
		const earlyMarker = `\n… omitted ${extraOmitted} chars …\n`;
		if (text.length + earlyMarker.length <= cap) return text + earlyMarker;
		// Marker cannot fit alongside the full text: fall through to the cut below, whose omitted count already includes extraOmitted.
	}
	// Cap-inclusive (F-4): budget the head+tail content so head+marker+tail never
	// exceeds cap. The omitted count is at most text.length, so its digit count
	// bounds the marker length.
	const markerLen = `\n… omitted ${text.length + Math.max(0, extraOmitted)} chars …\n`.length;
	const budget = Math.max(0, cap - markerLen);
	if (budget === 0) {
		// F-5: a bare head slice discloses no omission; emit the marker itself
		// (truncated only when cap cannot hold it whole) instead of silent text.
		const marker = `\n… omitted ${text.length + Math.max(0, extraOmitted)} chars …\n`;
		return marker.length <= cap ? marker : marker.slice(0, Math.max(0, cap));
	}
	const headLen = Math.floor(budget * 0.6);
	const tailLen = budget - headLen;
	let headEnd = headLen;
	let tailStart = text.length - tailLen;
	// A slice can split a surrogate pair at the cut; drop the orphan half so neither side carries a lone surrogate.
	if (headEnd > 0) {
		const last = text.charCodeAt(headEnd - 1);
		if (last >= 0xd800 && last <= 0xdbff) headEnd -= 1;
	}
	if (tailStart < text.length) {
		const first = text.charCodeAt(tailStart);
		if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
	}
	[headEnd, tailStart] = escapeAdjustedCuts(text, headEnd, tailStart);
	const isRI = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
	const cpLen = (cp: number): number => (cp > 0xffff ? 2 : 1);
	// Decodes the last code point before `end` (a lone surrogate decodes as itself).
	const decodeLast = (end: number): { cp: number; start: number } | null => {
		if (end <= 0) return null;
		const last = text.charCodeAt(end - 1);
		if (last >= 0xdc00 && last <= 0xdfff && end > 1) {
			const hi = text.charCodeAt(end - 2);
			if (hi >= 0xd800 && hi <= 0xdbff)
				return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: end - 2 };
		}
		return { cp: last, start: end - 1 };
	};
	// Grapheme-safe cuts: never start the tail with a combining/format/joiner/selector/skin-tone orphan,
	// and never end the head with a dangling ZWJ or half a flag pair. RI parity is counted in code
	// points (never code-unit length modulo, and never counting a ZWJ-joined RI as part of a pair).
	const leadingOrphan = (cp: number): boolean =>
		cp === 0x200d ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
		/\p{M}|\p{Cf}/u.test(String.fromCodePoint(cp));
	// Loop tail cleanup until stable: RI-parity advances can land on a ZWJ/orphan the leadingOrphan
	// pass would drop, and dropping that orphan can land on another RI needing its own parity check.
	for (;;) {
		const beforeTail = tailStart;
		while (tailStart < text.length) {
			const cp = text.codePointAt(tailStart) ?? 0;
			if (isRI(cp) || !leadingOrphan(cp)) break;
			tailStart += cpLen(cp);
		}
		// A ZWJ-joined RI is not a flag-pair component (F-5): drop it before parity/splice counting,
		// otherwise the splice below mis-pairs the following run.
		if (
			tailStart < text.length &&
			isRI(text.codePointAt(tailStart) ?? 0) &&
			decodeLast(tailStart)?.cp === 0x200d
		)
			tailStart += 2;
		// Tail RI parity, symmetric with the head: pair up RIs from the start of their run in the original
		// text. A tail RI that is the second half of a pair split across the cut is dropped (orphan); a
		// tail starting on a pair boundary keeps its pairs, and a leftover lone RI at the run's end drops.
		if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
			let offset = 0;
			for (let end = tailStart; end > 0; ) {
				const d = decodeLast(end);
				if (!d || !isRI(d.cp)) break;
				const before = decodeLast(d.start);
				if (before?.cp === 0x200d) break;
				offset += 1;
				end = d.start;
			}
			// Recount per iteration/call (F-2/F-3): offset counts RIs before tailStart in original
			// coordinates, so after the orphan drop the recount is even and pairs stay aligned.
			if (offset % 2 === 1) tailStart += 2;
			// Odd run (F-1): keep the even flag pairs here; only the trailing lone RI
			// is dropped when the tail is sliced below, not the complete pairs before it.
		}
		if (tailStart === beforeTail) break;
	}
	// Isolate depth at each head boundary (F-3/F-4): reserve room for the PDIs balance will append,
	// so balancing never trims this grapheme-cleaned head (trimming could drop one RI of a pair).
	// Escape-aware (F-1): isolates inside escape payloads are opaque, not real depth.
	const headDepthAt: number[] = new Array<number>(headEnd + 1).fill(0);
	{
		let depth = 0;
		let escapeEnd = -1;
		for (let i = 0; i < headEnd; ) {
			const cp = text.codePointAt(i) ?? 0;
			const len = cp > 0xffff ? 2 : 1;
			if (i < escapeEnd) {
				i += len;
				if (i <= headEnd) headDepthAt[i] = depth;
				continue;
			}
			if (cp === 0x1b || cp === 0x9b || cp === 0x9d || cp === 0x90 || cp === 0x98 || cp === 0x9e || cp === 0x9f)
				escapeEnd = Math.max(escapeSequenceEndAt(text, i), i + len);
			if (cp === 0x2066 || cp === 0x2067 || cp === 0x2068) depth += 1;
			else if (cp === 0x2069 && depth > 0) depth -= 1;
			i += len;
			if (i <= headEnd) headDepthAt[i] = depth;
		}
	}
	// Loop head cleanup until stable: dropping an odd trailing RI can expose a dangling ZWJ (or a
	// ZWJ-joined RI whose pair-mate was just dropped), so re-run the ZWJ strip after each RI drop.
	for (;;) {
		while (headEnd > 0 && text.charCodeAt(headEnd - 1) === 0x200d) headEnd -= 1;
		let trailingRi = 0;
		for (let end = headEnd; end > 0; ) {
			const d = decodeLast(end);
			if (!d || !isRI(d.cp)) break;
			const before = decodeLast(d.start);
			if (before?.cp === 0x200d) break;
			trailingRi += 1;
			end = d.start;
		}
		if (trailingRi % 2 === 0) {
			if (headEnd + (headDepthAt[headEnd] ?? 0) <= headLen) break;
			const dl = decodeLast(headEnd);
			if (!dl) break;
			headEnd = dl.start;
			continue;
		}
		headEnd -= 2;
		const exposed = decodeLast(headEnd);
		if (exposed && isRI(exposed.cp) && decodeLast(exposed.start)?.cp === 0x200d)
			headEnd = exposed.start;
	}
	// Balance isolates across the cuts (F-5): close any opener still open at the head cut, and re-open
	// on the tail any isolate the cut landed inside (even when leadingOrphan dropped its opener there).
	// Bound each side to its own slice budget (F-1): raw isolate-heavy text would otherwise emit
	// one PDI per unclosed head opener and duplicate every pre-tail opener plus its PDI, blowing
	// past cap and making the omitted count negative. Omitted counts original chars between cuts.
	const headInfo = balanceInfo(text.slice(0, headEnd), headLen);
	const tailOpeners = isolateOpenersBefore(text, tailStart);
	// Odd leading RI run (F-1): splice out only the trailing lone RI, keeping complete pairs.
	// F-4: a ZWJ after the spliced RI must go with its ZWJ-joined RI, else the splice
	// leaves a leading ZWJ + lone RI at the junction.
	let tailLead = 0;
	while (tailStart + tailLead * 2 < text.length && isRI(text.codePointAt(tailStart + tailLead * 2) ?? 0))
		tailLead += 1;
	let tailRest = tailStart + tailLead * 2;
	if (tailLead % 2 === 1 && text.codePointAt(tailRest) === 0x200d) {
		const joined = text.codePointAt(tailRest + 1) ?? 0;
		tailRest += isRI(joined) ? 3 : 1;
	}
	const tailText =
		tailLead % 2 === 1
			? text.slice(tailStart, tailStart + (tailLead - 1) * 2) + text.slice(tailRest)
			: text.slice(tailStart);
	let tailInfo = balanceInfo(tailOpeners + tailText, tailLen);
	if (tailInfo.trimmed) {
		// The trim cut the tail end after grapheme cleanup ran: re-clean the retained end
		// (dangling ZWJ / odd RI run) and re-balance, so no half-flag or dangling joiner ships (F-3/F-4).
		let retained = tailInfo.retainedOut;
		const decodeLastIn = (s: string, e: number): { cp: number; start: number } | null => {
			if (e <= 0) return null;
			const last = s.charCodeAt(e - 1);
			if (last >= 0xdc00 && last <= 0xdfff && e > 1) {
				const hi = s.charCodeAt(e - 2);
				if (hi >= 0xd800 && hi <= 0xdbff)
					return { cp: 0x10000 + ((hi - 0xd800) << 10) + (last - 0xdc00), start: e - 2 };
			}
			return { cp: last, start: e - 1 };
		};
		for (;;) {
			while (retained.endsWith("\u200d")) retained = retained.slice(0, -1);
			let trailingRi = 0;
			for (let e = retained.length; e > 0; ) {
				const d = decodeLastIn(retained, e);
				if (!d || !isRI(d.cp)) break;
				if (decodeLastIn(retained, d.start)?.cp === 0x200d) break;
				trailingRi += 1;
				e = d.start;
			}
			if (trailingRi % 2 === 0) break;
			const dl = decodeLastIn(retained, retained.length);
			if (!dl) break;
			retained = retained.slice(0, dl.start);
			const exposed = decodeLastIn(retained, retained.length);
			if (exposed && isRI(exposed.cp) && decodeLastIn(retained, exposed.start)?.cp === 0x200d)
				retained = retained.slice(0, exposed.start);
		}
		if (retained !== tailInfo.retainedOut) {
			const synthetic = tailOpeners + tailText;
			tailInfo = balanceInfo(retained, tailLen);
			tailInfo = {
				...tailInfo,
				retainedInput: copiedPrefixCoverage(synthetic, tailInfo.retainedOut.length),
			};
		}
	}
	// Omitted counts original chars between the cuts and any copied suffix balance trimmed
	// (F-3): retainedInput includes stray PDIs balance dropped from the output, so they are
	// not counted as omitted; only chars neither retained side covered are.
	const tailRetained = Math.max(0, tailInfo.retainedInput - tailOpeners.length);
	const omitted = Math.max(0, text.length + extraOmitted - headInfo.retainedInput - tailRetained);
	return `${headInfo.text}\n… omitted ${omitted} chars …\n${tailInfo.text}`;
}
