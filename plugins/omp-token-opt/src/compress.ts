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
	let head = text.slice(0, headLen);
	let tail = text.slice(text.length - tailLen);
	// A slice can split a surrogate pair at the cut; drop the orphan half so neither side carries a lone surrogate.
	if (head.length > 0) {
		const last = head.charCodeAt(head.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
	}
	if (tail.length > 0) {
		const first = tail.charCodeAt(0);
		if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
	}
	// Grapheme-safe cuts: never start the tail with a combining/format/joiner/selector/skin-tone/
	// regional-indicator orphan, and never end the head with a dangling ZWJ or half a flag pair.
	const leadingOrphan = (cp: number): boolean =>
		cp === 0x200d ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0x1f3fb && cp <= 0x1f3ff) ||
		(cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
		/\p{M}|\p{Cf}/u.test(String.fromCodePoint(cp));
	while (tail.length > 0) {
		const cp = tail.codePointAt(0) ?? 0;
		if (!leadingOrphan(cp)) break;
		tail = tail.slice(cp > 0xffff ? 2 : 1);
	}
	while (head.endsWith("\u200d")) head = head.slice(0, -1);
	const trailingFlags = head.match(/(?:[\uD83C\uD83D][\uDDE6-\uDDFF])+$/);
	if (trailingFlags && trailingFlags[0].length % 4 !== 0) head = head.slice(0, -2);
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
