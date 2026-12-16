import { estimateTokens } from "./estimate.ts";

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

function headTail(text: string, cap: number): string {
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
		// Tail RI parity, symmetric with the head: pair up RIs from the start of their run in the original
		// text. A tail RI that is the second half of a pair split across the cut is dropped (orphan); a
		// tail starting on a pair boundary keeps its pairs, and a leftover lone RI at the run's end drops.
		if (tailStart < text.length && isRI(text.codePointAt(tailStart) ?? 0)) {
			let offset = 0;
			for (let end = tailStart; end > 0;) {
				const d = decodeLast(end);
				if (!d || !isRI(d.cp)) break;
				const before = decodeLast(d.start);
				if (before?.cp === 0x200d) break;
				offset += 1;
				end = d.start;
			}
			if (offset % 2 === 1) tailStart += 2;
			let lead = 0;
			while (tailStart + lead * 2 < text.length && isRI(text.codePointAt(tailStart + lead * 2) ?? 0)) lead += 1;
			if (lead % 2 === 1) tailStart += (lead - 1) * 2;
		}
		if (tailStart === beforeTail) break;
	}
	// Loop head cleanup until stable: dropping an odd trailing RI can expose a dangling ZWJ (or a
	// ZWJ-joined RI whose pair-mate was just dropped), so re-run the ZWJ strip after each RI drop.
	for (;;) {
		while (headEnd > 0 && text.charCodeAt(headEnd - 1) === 0x200d) headEnd -= 1;
		let trailingRi = 0;
		for (let end = headEnd; end > 0;) {
			const d = decodeLast(end);
			if (!d || !isRI(d.cp)) break;
			const before = decodeLast(d.start);
			if (before?.cp === 0x200d) break;
			trailingRi += 1;
			end = d.start;
		}
		if (trailingRi % 2 === 0) break;
		headEnd -= 2;
		const exposed = decodeLast(headEnd);
		if (exposed && isRI(exposed.cp) && decodeLast(exposed.start)?.cp === 0x200d) headEnd = exposed.start;
	}
	let head = text.slice(0, headEnd);
	let tail = text.slice(tailStart);
	const omitted = text.length - head.length - tail.length;
	return `${head}\n… omitted ${omitted} chars …\n${tail}`;
}

/** Shrink tool text. Never throws. saved === baseline - current, or the original text. */
export function shrinkToolText(text: string, cap: number = DEFAULT_CAP): ShrinkResult {
	const limit = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAP;
	try {
		if (typeof text !== "string" || text.length === 0) return unchanged("");
		// A tighter session-budget cap must also apply to results shorter than NOOP_UNDER.
		if (text.length < Math.min(NOOP_UNDER, limit) || looksLikeEditableSource(text))
			return unchanged(text);
		let next = collapseDuplicateLines(text);
		if (next.length > limit) next = headTail(next, limit);
		const baseline = estimateTokens(text);
		const current = estimateTokens(next);
		const saved = baseline - current;
		if (saved <= 0 || next === text) return unchanged(text);
		return { text: next, baseline, current, saved };
	} catch {
		return unchanged(typeof text === "string" ? text : "");
	}
}
