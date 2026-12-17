/**
 * normalizeOutput (default off, TOKEN_OPT_FF_NORMALIZE_OUTPUT): strips terminal control sequences from a tool result before the length cap.
 * Colour, cursor and hyperlink sequences carry nothing the model reads but cost tokens. CRLF, a bare CR, the
 * Unicode line/paragraph separators (U+2028/U+2029), NEL (U+0085), VT and FF all become LF, so no line break can
 * merge or overwrite lines in a terminal or log renderer. Format code points (the Cf class beyond the bidi
 * controls above, e.g. U+200B/U+200C, U+2060-U+2064, U+FEFF, U+180E, U+FFF9-U+FFFB, U+00AD, tag characters) and
 * variation selectors are stripped, except U+200D only between two emoji-capable code points and U+FE0F only
 * after an emoji-capable code point, which are part of an emoji sequence a terminal renders as one glyph.
 * Nothing else is changed apart from the control bytes removed by the scanner below.
 */

const ESC = 0x1b;
const BEL = 0x07;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;

function isC1(code: number): boolean {
	return code >= 0x80 && code <= 0x9f;
}

/** Unicode bidi controls: embeddings/overrides/isolates (incl. deprecated U+206A-U+206F directional formatting) and directional marks can visually reorder surrounding text. */
function isBidiControl(code: number): boolean {
	return (
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x206f) ||
		code === 0x200e ||
		code === 0x200f ||
		code === 0x061c
	);
}

// Unicode property classes (Mark/format/emoji) cover code points no hand-listed table enumerates (most Indic and
// Khmer combining signs, supplementary format characters, emoji presentations). A runtime without a property
// falls back to the explicit ranges below; compiling one must never break the scanner.
function unicodeRegExp(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern, "u");
	} catch {
		return null;
	}
}
const MARK_RE = unicodeRegExp("\\p{Mn}|\\p{Me}");
const SPACE_MARK_RE = unicodeRegExp("\\p{Mc}");
const FORMAT_RE = unicodeRegExp("\\p{Cf}");
const EMOJI_RE = unicodeRegExp("\\p{Emoji}");
const EMOJI_PRESENTATION_RE = unicodeRegExp("\\p{Emoji_Presentation}");
const WIDE_RE = unicodeRegExp("\\p{East_Asian_Width=Wide}|\\p{East_Asian_Width=Fullwidth}");

function hasProperty(re: RegExp | null, cp: number): boolean {
	if (re === null || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
	return re.test(String.fromCodePoint(cp));
}

/** Format code points (Cf), incl. the bidi controls: invisible shapers/joiners a renderer can act on. U+200D is decided by the caller. */
function isFormatCodePoint(cp: number): boolean {
	return (
		cp === 0x00ad ||
		(cp >= 0x0600 && cp <= 0x0605) ||
		cp === 0x061c ||
		cp === 0x06dd ||
		cp === 0x070f ||
		(cp >= 0x0890 && cp <= 0x0891) ||
		cp === 0x08e2 ||
		cp === 0x180e ||
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x202a && cp <= 0x202e) ||
		(cp >= 0x2060 && cp <= 0x2064) ||
		(cp >= 0x2066 && cp <= 0x206f) ||
		cp === 0xfeff ||
		(cp >= 0xfff9 && cp <= 0xfffb) ||
		cp === 0x110bd ||
		cp === 0x110cd ||
		(cp >= 0x13430 && cp <= 0x13438) ||
		(cp >= 0x1bca0 && cp <= 0x1bca3) ||
		(cp >= 0x1d173 && cp <= 0x1d17a) ||
		cp === 0xe0001 ||
		(cp >= 0xe0020 && cp <= 0xe007f) ||
		hasProperty(FORMAT_RE, cp)
	);
}

function isSupplementaryVariationSelector(cp: number): boolean {
	return cp >= 0xe0100 && cp <= 0xe01ef;
}

/** A code point that can be one side of an emoji ZWJ/FE0F sequence (pictograph, flag component, skin tone, symbol).
 * Keycap bases (digits, '#', '*') are excluded: they are emoji only as a keycap sequence base+FE0F?+U+20E3, never
 * a ZWJ component, and a stray FE0F after one is not part of an emoji sequence. Their FE0F-before-U+20E3 case and
 * two-cell width are handled explicitly by the caller (see the FE0F branch and charWidth). */
export function isEmojiCodePoint(cp: number): boolean {
	if (cp < 0 || cp > 0x10ffff) return false;
	if (isKeycapBase(cp)) return false;
	if (cp < 0x2000) return cp === 0x00a9 || cp === 0x00ae || hasProperty(EMOJI_RE, cp);
	if (cp >= 0x1f000 && cp <= 0x1faff)
		return (
			hasProperty(EMOJI_RE, cp) ||
			hasProperty(EMOJI_PRESENTATION_RE, cp) ||
			(EMOJI_RE === null && EMOJI_PRESENTATION_RE === null && cp >= 0x1f300)
		);
	if (cp >= 0x2000 && cp <= 0x2bff)
		return hasProperty(EMOJI_RE, cp) || cp === 0x203c || cp === 0x2049;
	if (cp === 0x3030 || cp === 0x303d || cp === 0x3297 || cp === 0x3299) return true;
	return hasProperty(EMOJI_RE, cp);
}

/** Decodes the code point at a UTF-16 index (a lone surrogate decodes as itself), or null at EOF. */
function codePointAt(text: string, index: number): { cp: number; len: number } | null {
	if (index >= text.length) return null;
	const code = text.charCodeAt(index);
	if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
		const lo = text.charCodeAt(index + 1);
		if (lo >= 0xdc00 && lo <= 0xdfff)
			return { cp: 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00), len: 2 };
	}
	return { cp: code, len: 1 };
}

const LETTER_RE = unicodeRegExp("\\p{L}");
const DIGIT_RE = unicodeRegExp("\\p{Nd}");
const RTL_SCRIPT_RE = unicodeRegExp(
	"\\p{Script=Arabic}|\\p{Script=Hebrew}|\\p{Script=Syriac}|\\p{Script=Thaana}|\\p{Script=Nko}|\\p{Script=Samaritan}|\\p{Script=Mandaic}|\\p{Script=Adlam}|\\p{Script=Hanifi_Rohingya}|\\p{Script=Yezidi}|\\p{Script=Chorasmian}|\\p{Script=Phoenician}|\\p{Script=Palmyrene}|\\p{Script=Hatran}|\\p{Script=Nabataean}|\\p{Script=Old_South_Arabian}|\\p{Script=Old_North_Arabian}|\\p{Script=Manichaean}|\\p{Script=Avestan}|\\p{Script=Pahlavi}|\\p{Script=Psalter_Pahlavi}|\\p{Script=Old_Hungarian}|\\p{Script=Old_Turkic}|\\p{Script=Imperial_Aramaic}|\\p{Script=Parthian}|\\p{Script=Inscriptional_Parthian}|\\p{Script=Inscriptional_Pahlavi}|\\p{Script=Garay}|\\p{Script=Kharoshthi}|\\p{Script=Old_Sogdian}|\\p{Script=Old_Uyghur}|\\p{Script=Old_Persian}",
);

/** Strong RTL letters (Hebrew/Arabic/Syriac/Thaana/Nko/Samaritan/Mandaic/Adlam, Hanifi Rohingya, Yezidi, Chorasmian and other RTL blocks, plus presentation forms). */
function isStrongRtl(cp: number): boolean {
	const inRange =
		(cp >= 0x0590 && cp <= 0x05ff) ||
		(cp >= 0x0600 && cp <= 0x06ff) ||
		(cp >= 0x0700 && cp <= 0x074f) ||
		(cp >= 0x0750 && cp <= 0x077f) ||
		(cp >= 0x0780 && cp <= 0x07bf) ||
		(cp >= 0x07c0 && cp <= 0x07ff) ||
		(cp >= 0x0800 && cp <= 0x086f) ||
		(cp >= 0x0870 && cp <= 0x089f) ||
		(cp >= 0x08a0 && cp <= 0x08ff) ||
		(cp >= 0x10380 && cp <= 0x1039f) ||
		(cp >= 0x10840 && cp <= 0x1085f) ||
		(cp >= 0x10860 && cp <= 0x1087f) ||
		(cp >= 0x10870 && cp <= 0x108af) ||
		(cp >= 0x108e0 && cp <= 0x108ff) ||
		(cp >= 0x10900 && cp <= 0x1091f) ||
		(cp >= 0x10a60 && cp <= 0x10a7f) ||
		(cp >= 0x10a80 && cp <= 0x10a9f) ||
		(cp >= 0x10ac0 && cp <= 0x10aff) ||
		(cp >= 0x10b00 && cp <= 0x10b3f) ||
		(cp >= 0x10b40 && cp <= 0x10b5f) ||
		(cp >= 0x10b60 && cp <= 0x10b7f) ||
		(cp >= 0x10b80 && cp <= 0x10baf) ||
		(cp >= 0x10c00 && cp <= 0x10c4f) ||
		(cp >= 0x10c80 && cp <= 0x10cff) ||
		(cp >= 0x10d00 && cp <= 0x10d8f) ||
		(cp >= 0x10a00 && cp <= 0x10a5f) ||
		(cp >= 0x10f30 && cp <= 0x10f6f) ||
		(cp >= 0x10f70 && cp <= 0x10f8f) ||
		(cp >= 0x10e80 && cp <= 0x10ebf) ||
		(cp >= 0x10efd && cp <= 0x10eff) ||
		(cp >= 0x10fb0 && cp <= 0x10fdf) ||
		(cp >= 0x1e800 && cp <= 0x1e8df) ||
		(cp >= 0x1e900 && cp <= 0x1e95f) ||
		(cp >= 0xfb1d && cp <= 0xfb4f) ||
		(cp >= 0xfb50 && cp <= 0xfdff) ||
		(cp >= 0xfe70 && cp <= 0xfeff);
	return (
		(inRange || hasProperty(RTL_SCRIPT_RE, cp)) &&
		(LETTER_RE === null || hasProperty(LETTER_RE, cp))
	);
}

/**
 * Neutralizes intrinsic directionality: on a line mixing strong LTR and strong RTL runs, each run is
 * wrapped in a directional isolate (LRI/RLI...PDI) so a strong run (e.g. a Hebrew filename fragment)
 * cannot visually reorder surrounding Latin PASS/FAIL text. Single-direction lines are unchanged.
 */
function neutralizeMixedDirection(text: string): { text: string; runs: number } {
	let runs = 0;
	const lines = text.split("\n").map((line) => {
		// ASCII lines hold no strong RTL point, so the pass below returns them unchanged; skip its per-point work.
		if (!/[\u0080-\uffff]/.test(line)) return line;
		const toks: { s: string; dir: "ltr" | "rtl" | "mark" | "digit" | "other" }[] = [];
		for (let i = 0; i < line.length; ) {
			const d = codePointAt(line, i);
			if (!d) break;
			let dir: "ltr" | "rtl" | "mark" | "digit" | "other" = "other";
			if (isStrongRtl(d.cp)) dir = "rtl";
			else if (hasProperty(LETTER_RE, d.cp)) dir = "ltr";
			else if (d.cp === 0x200d || hasProperty(MARK_RE, d.cp) || hasProperty(SPACE_MARK_RE, d.cp))
				dir = "mark";
			else if (
				(d.cp >= 0x30 && d.cp <= 0x39) ||
				(d.cp >= 0x660 && d.cp <= 0x669) ||
				(d.cp >= 0x6f0 && d.cp <= 0x6f9) ||
				hasProperty(DIGIT_RE, d.cp)
			)
				dir = "digit";
			toks.push({ s: line.slice(i, i + d.len), dir });
			i += d.len;
		}
		if (!toks.some((t) => t.dir === "ltr") || !toks.some((t) => t.dir === "rtl")) return line;
		let res = "";
		for (let idx = 0; idx < toks.length; ) {
			const t = toks[idx] as (typeof toks)[number];
			if (t.dir !== "ltr" && t.dir !== "rtl") {
				res += t.s;
				idx += 1;
				continue;
			}
			let run = t.s;
			idx += 1;
			// Digits continue a strong run (F-5): leaving them outside lets bidi reorder them against the RTL text.
			while (
				idx < toks.length &&
				(toks[idx]?.dir === t.dir || toks[idx]?.dir === "mark" || toks[idx]?.dir === "digit")
			) {
				run += toks[idx]?.s;
				idx += 1;
			}
			res += (t.dir === "rtl" ? "\u2067" : "\u2066") + run + "\u2069";
			runs += 1;
		}
		return res;
	});
	return { text: lines.join("\n"), runs };
}

/** True when any line mixes strong LTR and strong RTL letters (the lines neutralizeMixedDirection isolate-wraps). */
export function hasMixedStrongDirection(text: string): boolean {
	for (const line of text.split("\n")) {
		if (!/[\u0080-\uffff]/.test(line)) continue;
		let ltr = false;
		let rtl = false;
		for (let i = 0; i < line.length; ) {
			const d = codePointAt(line, i);
			if (!d) break;
			if (isStrongRtl(d.cp)) rtl = true;
			else if (hasProperty(LETTER_RE, d.cp)) ltr = true;
			i += d.len;
			if (ltr && rtl) return true;
		}
	}
	return false;
}

// CSI body after ESC[ or U+009B: parameter bytes (0x30-0x3F), intermediates (0x20-0x2F), one final byte (0x40-0x7E).
// A parameter byte after intermediates is malformed: consume the printable payload to the next abort (ESC, C1, a C0/DEL
// control, or EOF) so payload bytes never leak as text. Any other non-final byte aborts the sequence unconsumed.
function scanCsi(text: string, start: number, maxEnd?: number): number {
	const lim = maxEnd === undefined ? text.length : Math.min(Math.max(maxEnd, start), text.length);
	let i = start;
	while (i < lim) {
		const code = text.charCodeAt(i);
		if (code < 0x30 || code > 0x3f) break;
		i += 1;
	}
	const intermediatesStart = i;
	while (i < lim) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x2f) break;
		i += 1;
	}
	if (i >= lim) return i;
	const code = text.charCodeAt(i);
	if (code >= 0x40 && code <= 0x7e) return i + 1;
	if (i > intermediatesStart && code >= 0x30 && code <= 0x3f) {
		while (i < lim) {
			const next = text.charCodeAt(i);
			if (next < 0x20 || next > 0x7e) break;
			i += 1;
		}
	}
	return i;
}

// String body after ESC]/P/X/^_ or a C1 string introducer (U+009D/U+0090/U+0098/U+009E/U+009F). Terminated by BEL or ST
// (ESC\ or U+009C, consumed); aborted unconsumed by ESC, a C1 control, or any C0/DEL control (CAN, SUB, LF, ...) so an
// unterminated sequence eats at most the rest of its own line instead of all following output.
function scanString(text: string, start: number, maxEnd?: number): number {
	const lim = maxEnd === undefined ? text.length : Math.min(Math.max(maxEnd, start), text.length);
	let i = start;
	while (i < lim) {
		const code = text.charCodeAt(i);
		if (code === BEL || code === 0x9c) return i + 1;
		if (code === ESC) return i + 1 < lim && text.charCodeAt(i + 1) === 0x5c ? i + 2 : i;
		if (code < 0x20 || code === 0x7f || isC1(code)) return i;
		i += 1;
	}
	return i;
}

// Other ESC sequence after ESC: intermediates (0x20-0x2F), then one final byte (0x30-0x7E). A non-final byte aborts
// the sequence unconsumed.
function scanOtherEsc(text: string, start: number, maxEnd?: number): number {
	const lim = maxEnd === undefined ? text.length : Math.min(Math.max(maxEnd, start), text.length);
	let i = start;
	while (i < lim) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x2f) break;
		i += 1;
	}
	if (i >= lim) return i;
	const code = text.charCodeAt(i);
	return code >= 0x30 && code <= 0x7e ? i + 1 : i;
}

/**
 * Terminal-cell width of one code point: East Asian Wide/Fullwidth and emoji presentations occupy two cells.
 * The explicit ranges are the fallback for a runtime without the Unicode properties; Emoji_Presentation and
 * East_Asian_Width=Wide/Fullwidth cover the symbols (U+2600-U+27BF and friends) and planes they miss.
 */
function isWideCodePoint(cp: number): boolean {
	if (cp >= 0x1100 && (hasProperty(WIDE_RE, cp) || hasProperty(EMOJI_PRESENTATION_RE, cp)))
		return true;
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0xa960 && cp <= 0xa97f) ||
		(cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
		cp === 0x203c ||
		cp === 0x2049 ||
		cp === 0x2122 ||
		cp === 0x2139 ||
		(cp >= 0x2194 && cp <= 0x2199) ||
		(cp >= 0x21a9 && cp <= 0x21aa) ||
		(cp >= 0x231a && cp <= 0x231b) ||
		cp === 0x2328 ||
		cp === 0x2388 ||
		cp === 0x23cf ||
		(cp >= 0x23e9 && cp <= 0x23f3) ||
		(cp >= 0x23f8 && cp <= 0x23fa) ||
		cp === 0x24c2 ||
		(cp >= 0x25aa && cp <= 0x25ab) ||
		cp === 0x25b6 ||
		cp === 0x25c0 ||
		(cp >= 0x25fb && cp <= 0x25fe) ||
		(cp >= 0x2600 && cp <= 0x2604) ||
		cp === 0x260e ||
		cp === 0x2611 ||
		(cp >= 0x2614 && cp <= 0x2615) ||
		cp === 0x2618 ||
		cp === 0x261d ||
		cp === 0x2620 ||
		(cp >= 0x2622 && cp <= 0x2623) ||
		cp === 0x2626 ||
		cp === 0x262a ||
		(cp >= 0x262e && cp <= 0x262f) ||
		(cp >= 0x2638 && cp <= 0x263a) ||
		cp === 0x2640 ||
		cp === 0x2642 ||
		(cp >= 0x2648 && cp <= 0x2653) ||
		(cp >= 0x265f && cp <= 0x2660) ||
		cp === 0x2663 ||
		(cp >= 0x2665 && cp <= 0x2666) ||
		cp === 0x2668 ||
		cp === 0x267b ||
		(cp >= 0x267e && cp <= 0x267f) ||
		(cp >= 0x2692 && cp <= 0x2697) ||
		cp === 0x2699 ||
		(cp >= 0x269b && cp <= 0x269c) ||
		(cp >= 0x269e && cp <= 0x269f) ||
		(cp >= 0x26a0 && cp <= 0x26a1) ||
		(cp >= 0x26aa && cp <= 0x26ab) ||
		(cp >= 0x26b0 && cp <= 0x26b1) ||
		(cp >= 0x26bd && cp <= 0x26be) ||
		(cp >= 0x26c4 && cp <= 0x26c5) ||
		cp === 0x26c8 ||
		(cp >= 0x26ce && cp <= 0x26cf) ||
		cp === 0x26d1 ||
		(cp >= 0x26d3 && cp <= 0x26d4) ||
		(cp >= 0x26e9 && cp <= 0x26ea) ||
		(cp >= 0x26f0 && cp <= 0x26f5) ||
		(cp >= 0x26f7 && cp <= 0x26fa) ||
		cp === 0x26fd ||
		cp === 0x2702 ||
		(cp >= 0x2708 && cp <= 0x270d) ||
		cp === 0x270f ||
		cp === 0x2712 ||
		cp === 0x2714 ||
		cp === 0x2716 ||
		cp === 0x271d ||
		cp === 0x2721 ||
		cp === 0x2728 ||
		(cp >= 0x2733 && cp <= 0x2734) ||
		cp === 0x2744 ||
		cp === 0x2747 ||
		cp === 0x274c ||
		cp === 0x274e ||
		(cp >= 0x2753 && cp <= 0x2755) ||
		cp === 0x2757 ||
		(cp >= 0x2763 && cp <= 0x2764) ||
		(cp >= 0x2795 && cp <= 0x2797) ||
		cp === 0x27a1 ||
		cp === 0x27b0 ||
		cp === 0x27bf ||
		(cp >= 0x2934 && cp <= 0x2935) ||
		(cp >= 0x2b05 && cp <= 0x2b07) ||
		(cp >= 0x2b1b && cp <= 0x2b1c) ||
		cp === 0x2b50 ||
		cp === 0x2b55 ||
		cp === 0x3030 ||
		cp === 0x303d ||
		cp === 0x3297 ||
		cp === 0x3299 ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3041 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xa000 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x16fe0 && cp <= 0x16fe4) ||
		(cp >= 0x17000 && cp <= 0x187f7) ||
		(cp >= 0x18800 && cp <= 0x18cd5) ||
		(cp >= 0x1b000 && cp <= 0x1b152) ||
		(cp >= 0x1b164 && cp <= 0x1b167) ||
		(cp >= 0x1b170 && cp <= 0x1b2fb) ||
		cp === 0x1f004 ||
		cp === 0x1f0cf ||
		cp === 0x1f18e ||
		(cp >= 0x1f191 && cp <= 0x1f19a) ||
		(cp >= 0x1f200 && cp <= 0x1f265) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x2fffd) ||
		(cp >= 0x30000 && cp <= 0x3fffd)
	);
}

/** Combining marks and zero-width code points occupy no terminal cell of their own. */
function isZeroWidthCodePoint(cp: number): boolean {
	return (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x0483 && cp <= 0x0489) ||
		(cp >= 0x0591 && cp <= 0x05bd) ||
		cp === 0x05bf ||
		(cp >= 0x05c1 && cp <= 0x05c2) ||
		(cp >= 0x05c4 && cp <= 0x05c7) ||
		(cp >= 0x0610 && cp <= 0x061a) ||
		(cp >= 0x064b && cp <= 0x065f) ||
		cp === 0x0670 ||
		(cp >= 0x06d6 && cp <= 0x06ed) ||
		cp === 0x0711 ||
		(cp >= 0x0730 && cp <= 0x074a) ||
		(cp >= 0x07a6 && cp <= 0x07b0) ||
		(cp >= 0x07eb && cp <= 0x07f3) ||
		(cp >= 0x0816 && cp <= 0x082d) ||
		(cp >= 0x0859 && cp <= 0x085b) ||
		(cp >= 0x08e3 && cp <= 0x0902) ||
		cp === 0x093a ||
		cp === 0x093c ||
		(cp >= 0x0941 && cp <= 0x0948) ||
		cp === 0x094d ||
		(cp >= 0x0951 && cp <= 0x0957) ||
		(cp >= 0x0962 && cp <= 0x0963) ||
		cp === 0x0981 ||
		cp === 0x09bc ||
		(cp >= 0x09c1 && cp <= 0x09c4) ||
		cp === 0x09cd ||
		(cp >= 0x09e2 && cp <= 0x09e3) ||
		cp === 0x0e31 ||
		(cp >= 0x0e34 && cp <= 0x0e3a) ||
		(cp >= 0x0e47 && cp <= 0x0e4e) ||
		(cp >= 0x1160 && cp <= 0x11ff) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0x3099 && cp <= 0x309a) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		(cp >= 0xff9e && cp <= 0xff9f) ||
		cp === 0x00ad ||
		cp === 0x200b ||
		cp === 0x200c ||
		cp === 0x200d ||
		cp === 0xfeff ||
		(cp >= 0xd7b0 && cp <= 0xd7c6) ||
		(cp >= 0xd7cb && cp <= 0xd7fb) ||
		(cp >= 0xe0100 && cp <= 0xe01ef) ||
		(cp >= 0x0bbe && cp <= 0x0bcd) ||
		(cp >= 0x0c3e && cp <= 0x0c4d) ||
		(cp >= 0x0c55 && cp <= 0x0c57) ||
		(cp >= 0x0c62 && cp <= 0x0c63) ||
		(cp >= 0x0cbe && cp <= 0x0ccd) ||
		(cp >= 0x0d42 && cp <= 0x0d4d) ||
		cp === 0x0d02 ||
		cp === 0x0d57 ||
		cp === 0x0eb1 ||
		(cp >= 0x0eb4 && cp <= 0x0ebc) ||
		(cp >= 0x0ec8 && cp <= 0x0ecd) ||
		(cp >= 0x180b && cp <= 0x180d) ||
		(cp >= 0x17b4 && cp <= 0x17d3) ||
		(cp >= 0x102d && cp <= 0x1030) ||
		(cp >= 0x1032 && cp <= 0x1037) ||
		(cp >= 0x1039 && cp <= 0x103a) ||
		(cp >= 0x103d && cp <= 0x103e) ||
		(cp >= 0x0f71 && cp <= 0x0f84) ||
		(cp >= 0x0f86 && cp <= 0x0f87) ||
		(cp >= 0x0f8d && cp <= 0x0f97) ||
		(cp >= 0x0f99 && cp <= 0x0fbc) ||
		(cp >= 0x0b56 && cp <= 0x0b57) ||
		hasProperty(MARK_RE, cp) ||
		hasProperty(FORMAT_RE, cp)
	);
}

/** Virama/link signs: the following consonant joins the previous base into one conjunct glyph (no extra cell). */
function isVirama(cp: number): boolean {
	return (
		cp === 0x094d ||
		cp === 0x09cd ||
		cp === 0x0acd ||
		cp === 0x0b4d ||
		cp === 0x0bcd ||
		cp === 0x0c4d ||
		cp === 0x0ccd ||
		cp === 0x0d4d ||
		cp === 0x17d2 ||
		cp === 0x1baa ||
		cp === 0x1039 ||
		cp === 0xa986 ||
		cp === 0x110b9 ||
		cp === 0x11133
	);
}

function isRegionalIndicator(cp: number): boolean {
	return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

export function isKeycapBase(cp: number): boolean {
	return cp === 0x23 || cp === 0x2a || (cp >= 0x30 && cp <= 0x39);
}

/**
 * Terminal cells for one code point, given its neighbours. A point joined by U+200D, a combining/format mark and a
 * skin tone extending an emoji occupy no cell; a spacing mark (Mc) occupies one only standalone (at a line start or
 * after whitespace), otherwise it extends its base. A regional-indicator pair is one flag of two cells (a lone
 * indicator is also two); the caller owns the unpaired-indicator state. A keycap base, and any emoji-capable base
 * followed by U+FE0F, render two cells wide even when the base alone is one.
 */
function charWidth(
	cp: number,
	prevCp: number,
	prevSignificantCp: number,
	afterZwj: boolean,
	afterVirama: boolean,
	nextCp: number | null,
	nextNextCp: number | null,
	unpairedRegionalIndicator: boolean,
): number {
	if (afterZwj) return 0;
	if ((afterVirama || isVirama(prevCp)) && (LETTER_RE === null || hasProperty(LETTER_RE, cp))) return 0;
	// A skin-tone modifier extends the preceding emoji's single grapheme instead of adding a cell (F-4: significant predecessor — an emitted mark/selector/ZWJ between base and modifier does not break it, exactly as hasSkinBase preserves it; only prevCp itself or such an intervening extend on the base extends).
	if (
		cp >= 0x1f3fb &&
		cp <= 0x1f3ff &&
		(isEmojiCodePoint(prevCp) ||
			((prevCp >= 0xfe00 && prevCp <= 0xfe0f) ||
				(prevCp >= 0xe0100 && prevCp <= 0xe01ef) ||
				prevCp === 0x200d ||
				hasProperty(MARK_RE, prevCp) ||
				hasProperty(SPACE_MARK_RE, prevCp)) &&
				isEmojiCodePoint(prevSignificantCp))
	)
		return 0;
	if (hasProperty(SPACE_MARK_RE, cp)) {
		const standalone =
			prevCp === 0 ||
			prevCp === TAB ||
			prevCp === LF ||
			prevCp === CR ||
			prevCp === 0x20 ||
			prevCp === 0x85 ||
			prevCp === 0x0b ||
			prevCp === 0x0c ||
			prevCp === 0x2028 ||
			prevCp === 0x2029;
		return standalone ? 1 : 0;
	}
	if (isZeroWidthCodePoint(cp)) return 0;
	if (isRegionalIndicator(cp)) return unpairedRegionalIndicator ? 0 : 2;
	if (isKeycapBase(cp) && (nextCp === 0x20e3 || (nextCp === 0xfe0f && nextNextCp === 0x20e3)))
		return 2;
	if (nextCp === 0xfe0f && isEmojiCodePoint(cp)) return 2;
	return isWideCodePoint(cp) ? 2 : 1;
}

/**
 * Stateful scanner (not a regex) so aborted sequences cannot recombine with following text into a live escape: every
 * ESC and C1 introducer is consumed with its sequence, stray C1 controls and C0 controls other than TAB/LF are
 * dropped, LF aborting a sequence is preserved as ordinary text, CR (bare or in CRLF), U+2028/U+2029, NEL, VT and
 * FF fold to LF, format code points and variation selectors are stripped (U+200D/U+FE0F kept only inside an emoji
 * sequence), and TAB expands to spaces up to the next 8-column stop so it cannot visually displace/hide following
 * text in a renderer. The column is tracked in terminal cells of the emitted text (wide CJK/fullwidth/emoji count
 * 2, combining/format marks, a flag pair and a code point joined by U+200D count as a terminal renders them), so a
 * TAB after such characters still lands on the next 8-cell stop.
 * `sanitized` reports whether anything beyond the neutral CRLF-to-LF fold and TAB expansion was stripped or folded
 * (an escape/C1 sequence, a dropped or folded control/format/variation selector, a bare CR, or a line separator):
 * callers use it to leave CRLF/TAB-only differences verbatim instead of rewriting and booking them as normalization.
 * A scanner abort returns the aborting ESC/C1 unconsumed only so the main loop re-scans it as its own sequence and
 * strips it there; that index is never copied to the output, so no live escape can survive via recombination.
 */
/** End index (exclusive) of the escape/C1 sequence whose introducer is at `start`, per the scanners above. */
export function escapeSequenceEndAt(text: string, start: number, maxEnd?: number): number {
	const lim = maxEnd === undefined ? text.length : Math.min(Math.max(maxEnd, start), text.length);
	const code = text.charCodeAt(start);
	if (code === ESC) {
		if (start + 1 >= lim) return start + 1;
		const next = text.charCodeAt(start + 1);
		if (next === 0x5b) return scanCsi(text, start + 2, lim);
		if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f)
			return scanString(text, start + 2, lim);
		return scanOtherEsc(text, start + 1, lim);
	}
	if (code === 0x9b) return scanCsi(text, start + 1, lim);
	return scanString(text, start + 1, lim);
}

/**
 * Next code point the scanner will actually emit at or after `start`, skipping code points it
 * drops unconditionally (escape/C1 sequences, format points, supplementary selectors, FE00-FE0E,
 * bidi/C1/C0 controls, lone surrogates), U+200D (a zero-width mark the significant-predecessor
 * logic likewise ignores), and emitted combining/spacing marks other than U+20E3 (F-4: a mark
 * between an emoji/keycap base and its FE0F/U+20E3 does not break the sequence, exactly as the
 * mark-stripped significant predecessor preserves that FE0F). FE0F is returned as a candidate,
 * never skipped: its preservation is decided against the significant predecessor, so width
 * lookahead must use this same notion of adjacency - raw neighbours made e.g.
 * U+00A9+U+200B+U+FE0F count the base as one cell while the FE0F was preserved, expanding a
 * following TAB by one extra space (F-3).
 */
function nextSignificantCp(
	text: string,
	start: number,
	skipEmittedMarks = true,
): { cp: number; end: number } | null {
	let idx = start;
	while (idx < text.length) {
		const code = text.charCodeAt(idx);
		if (
			code === ESC ||
			code === 0x9b ||
			code === 0x9d ||
			code === 0x90 ||
			code === 0x98 ||
			code === 0x9e ||
			code === 0x9f
		) {
			idx = Math.max(escapeSequenceEndAt(text, idx), idx + 1);
			continue;
		}
		const d = codePointAt(text, idx);
		if (!d) return null;
		const cp = d.cp;
		// Line folds and TAB/LF are emitted significant points, never skipped.
		if (
			cp === TAB ||
			cp === LF ||
			cp === CR ||
			cp === 0x85 ||
			cp === 0x0b ||
			cp === 0x0c ||
			cp === 0x2028 ||
			cp === 0x2029 ||
			cp === 0xfe0f
		)
			return { cp, end: idx + d.len };
		if (
			cp === 0x200d ||
			// Width lookahead passes skipEmittedMarks=false (F-5): only points the scanner
			// drops are skipped there, so an emitted combining/spacing mark (or a virama)
			// between a base and its FE0F/U+20E3 breaks the keycap/emoji adjacency a
			// terminal actually renders, exactly as emitted adjacency requires. The
			// scanner's own prevSignificantCp preservation keeps the default (skips marks).
			(skipEmittedMarks &&
				cp !== 0x20e3 &&
				(hasProperty(MARK_RE, cp) || hasProperty(SPACE_MARK_RE, cp))) ||
			(cp >= 0xfe00 && cp <= 0xfe0e) ||
			isFormatCodePoint(cp) ||
			isSupplementaryVariationSelector(cp) ||
			isBidiControl(cp) ||
			isC1(cp) ||
			cp === 0x7f ||
			cp < 0x20 ||
			(cp >= 0xd800 && cp <= 0xdfff)
		) {
			idx += d.len;
			continue;
		}
		return { cp, end: idx + d.len };
	}
	return null;
}

/** Drops a trailing escape/C1 sequence that is unterminated at end of `text`, so a sliced fragment cannot consume following legitimate text differently than the full text would (F-1). */
export function trimUnterminatedEscape(text: string): string {
	let i = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		const isIntro =
			code === ESC ||
			code === 0x9b ||
			code === 0x9d ||
			code === 0x90 ||
			code === 0x98 ||
			code === 0x9e ||
			code === 0x9f;
		if (isIntro) {
			const end = escapeSequenceEndAt(text, i);
			if (end >= text.length) return text.slice(0, i);
			i = Math.max(end, i + 1);
			continue;
		}
		i += 1;
	}
	return text;
}

export function normalizeCheckedOutput(text: string): { text: string; sanitized: boolean } {
	let out = "";
	let i = 0;
	let col = 0;
	let sanitized = false;
	// True only for the low half of a valid pair emitted on the previous step (F-6).
	let expectLowSurrogate = false;
	let prevCp = 0;
	let prevSignificantCp = 0;
	let afterZwj = false;
	// True while the last base ended in a virama, across dropped points and emitted marks (F-4):
	// the following consonant joins that base regardless of intervening zero-width/dropped points.
	let afterVirama = false;
	let unpairedRegionalIndicator = false;
	// Grapheme-spoof bases (F-4): a combining mark needs a letter/digit/mark/emoji
	// base (a ZWJ defers to the significant predecessor), and a skin tone needs
	// an emoji base (skipping a preserved FE0F), mirroring hasFlagOffControl.
	const hasMarkBase = (): boolean => {
		const b = prevCp === 0x200d ? prevSignificantCp : prevCp;
		return (
			b > 0 &&
			(hasProperty(LETTER_RE, b) ||
				hasProperty(DIGIT_RE, b) ||
				hasProperty(MARK_RE, b) ||
				hasProperty(SPACE_MARK_RE, b) ||
				isEmojiCodePoint(b) ||
				isKeycapBase(b))
		);
	};
	const hasSkinBase = (): boolean => {
		// Significant predecessor (F-4): an emoji base, or one extended by a preserved FE0F/selector/ZWJ or an emitted combining/spacing mark (prevCp is the mark, prevSignificantCp the base), extends; the grapheme cluster spans the mark.
		const b =
			prevCp === 0x200d ||
			(prevCp >= 0xfe00 && prevCp <= 0xfe0f) ||
			(prevCp >= 0xe0100 && prevCp <= 0xe01ef) ||
			hasProperty(MARK_RE, prevCp) ||
			hasProperty(SPACE_MARK_RE, prevCp)
				? prevSignificantCp
				: prevCp;
		return b > 0 && !(b >= 0x1f3fb && b <= 0x1f3ff) && isEmojiCodePoint(b);
	};
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === ESC) {
			sanitized = true;
			if (i + 1 >= text.length) {
				i += 1;
			} else {
				const next = text.charCodeAt(i + 1);
				if (next === 0x5b) i = scanCsi(text, i + 2);
				else if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f)
					i = scanString(text, i + 2);
				else i = scanOtherEsc(text, i + 1);
			}
			continue;
		}
		if (code === 0x9b) {
			sanitized = true;
			i = scanCsi(text, i + 1);
			continue;
		}
		if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
			sanitized = true;
			i = scanString(text, i + 1);
			continue;
		}
		if (
			code === CR ||
			code === 0x2028 ||
			code === 0x2029 ||
			code === 0x85 ||
			code === 0x0b ||
			code === 0x0c
		) {
			const crlf = code === CR && i + 1 < text.length && text.charCodeAt(i + 1) === LF;
			// Any fold changes the emitted text (CRLF included): it must rewrite, not pass verbatim.
			sanitized = true;
			out += "\n";
			col = 0;
			prevCp = code;
			prevSignificantCp = code;
			afterZwj = false;
			afterVirama = false;
			unpairedRegionalIndicator = false;
			i += crlf ? 2 : 1;
			continue;
		}
		if (code === TAB) {
			// TAB expansion changes visible displacement: rewrite-triggering, never verbatim.
			sanitized = true;
			const width = 8 - (col % 8);
			out += " ".repeat(width);
			col += width;
			prevCp = TAB;
			prevSignificantCp = TAB;
			afterZwj = false;
			afterVirama = false;
			unpairedRegionalIndicator = false;
			i += 1;
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const decoded = codePointAt(text, i);
			if (
				decoded !== null &&
				decoded.len === 2 &&
				(isFormatCodePoint(decoded.cp) ||
					isSupplementaryVariationSelector(decoded.cp) ||
					((decoded.cp >= 0x1f3fb && decoded.cp <= 0x1f3ff) && !hasSkinBase()) ||
					((hasProperty(MARK_RE, decoded.cp) || hasProperty(SPACE_MARK_RE, decoded.cp)) &&
						!hasMarkBase()))
			) {
				sanitized = true;
				i += 2;
				continue;
			}
		}
		if (code === 0x200d) {
			// Emitted adjacency (F-5): prevCp is the last emitted code point and
			// nextSignificantCp(false) skips only dropped points, so a ZWJ flanked
			// by an emitted mark (or a dropped escape's neighbours in the output)
			// is judged by the neighbours the terminal actually renders.
			const next = nextSignificantCp(text, i + 1, false);
			const preserved =
				!afterZwj &&
				isEmojiCodePoint(prevCp) &&
				next !== null &&
				isEmojiCodePoint(next.cp);
			if (!preserved) {
				sanitized = true;
				expectLowSurrogate = false;
				i += 1;
				continue;
			}
			expectLowSurrogate = false;
			// Preserved: fall through to the output branch, which counts it zero-width and joins the next point.
		} else if (code >= 0xfe00 && code <= 0xfe0f) {
			// F-5: significant predecessor (skipping emitted marks) matches width
			// lookahead, so '1'+mark+FE0F+20E3 preserves FE0F as the keycap does.
			// Emitted adjacency (F-6): FE0F is preserved only directly after its emoji/keycap base (prevCp, the last emitted point). A mark between base and FE0F breaks the sequence, exactly as a terminal renders it; lookahead likewise skips only dropped points (false), not emitted marks.
			// F-5: emitted adjacency only — an emitted mark before FE0F breaks the sequence (fe0fBase is prevCp, never the mark-skipping prevSignificantCp), matching the width lookahead's nextSignificantCp(false) below.
			const fe0fBase = prevCp;
			const keycapFe0f =
				code === 0xfe0f &&
				isKeycapBase(fe0fBase) &&
				nextSignificantCp(text, i + 1, false)?.cp === 0x20e3;
			if (!(code === 0xfe0f && (isEmojiCodePoint(fe0fBase) || keycapFe0f))) {
				sanitized = true;
				i += 1;
				continue;
			}
			// Preserved U+FE0F: fall through (zero-width, and the base already counted two cells).
		} else if (code === 0x20e3) {
			// Stray keycap mark (F-4): kept only on a keycap base (FE0F-skipping).
			// Skip a preserved FE0F and any emitted combining/spacing mark (F-3):
			// the significant predecessor is the keycap base they extend.
			// Emitted adjacency (F-6): only a directly preceding keycap base, or a preserved FE0F that directly followed it (prevSignificantCp then is that base, since FE0F itself does not update it), keeps U+20E3. A mark before FE0F/U+20E3 breaks the keycap sequence.
			const keycapOk = isKeycapBase(prevCp) || (prevCp === 0xfe0f && isKeycapBase(prevSignificantCp));
			if (!keycapOk) {
				sanitized = true;
				i += 1;
				continue;
			}
		} else if (code >= 0x20d0 && code <= 0x20ff) {
			// Enclosing marks other than a valid keycap mark (F-4).
			sanitized = true;
			i += 1;
			continue;
		} else if (
			(hasProperty(MARK_RE, code) || hasProperty(SPACE_MARK_RE, code)) &&
			!hasMarkBase()
		) {
			// Combining/spacing mark with no grapheme base (F-4).
			sanitized = true;
			i += 1;
			continue;
		} else if (isFormatCodePoint(code)) {
			sanitized = true;
			i += 1;
			continue;
		}
		if (
			isBidiControl(code) ||
			isC1(code) ||
			code === 0x7f ||
			(code < 0x20 && code !== TAB && code !== LF)
		) {
			sanitized = true;
			i += 1;
			continue;
		}
		// Lone surrogates are dropped (F-6): emitting them per code unit let a stripped code point between a
		// high and a low surrogate recombine them into an astral character never present in the input.
		if (code >= 0xdc00 && code <= 0xdfff) {
			if (!expectLowSurrogate) {
				sanitized = true;
				i += 1;
				continue;
			}
			expectLowSurrogate = false;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const decoded = codePointAt(text, i);
			if (!decoded || decoded.len === 1) {
				sanitized = true;
				i += 1;
				continue;
			}
			expectLowSurrogate = true;
		} else {
			expectLowSurrogate = false;
		}
		out += text[i];
		if (code === LF) {
			col = 0;
			prevCp = code;
			prevSignificantCp = code;
			afterZwj = false;
			afterVirama = false;
			unpairedRegionalIndicator = false;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			// Low surrogate: the pair's width was already counted with its high surrogate.
		} else {
			let cp = code;
			let len = 1;
			if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
				const lo = text.charCodeAt(i + 1);
				if (lo >= 0xdc00 && lo <= 0xdfff) {
					cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
					len = 2;
				}
			}
			// Emitted neighbours (F-5): lookahead skips only points the scanner drops, the
			// same adjacency notion as the ZWJ/FE0F preservation above, so a dropped point
			// between a base and its FE0F/U+20E3 cannot mis-width the base or a following TAB.
			// F-6: pass the real significant predecessor (not a duplicate prevCp
			// shifting every later argument) so a skin tone after an intervening
			// mark zero-widths exactly as hasSkinBase preserves it; F-5: lookahead
			// skips emitted marks so keycap/emoji FE0F width matches preservation.
			// F-5: width lookahead uses the same emitted adjacency as preservation (false: only dropped points are skipped, an emitted mark breaks FE0F/keycap adjacency exactly as it breaks preservation).
			const nextSig = nextSignificantCp(text, i + len, false);
			const nextNextSig = nextSig === null ? null : nextSignificantCp(text, nextSig.end, false);
			col += charWidth(
				cp,
				prevCp,
				prevSignificantCp,
				afterZwj,
				afterVirama,
				nextSig?.cp ?? null,
				nextNextSig?.cp ?? null,
				unpairedRegionalIndicator,
			);
			if (isRegionalIndicator(cp)) {
				unpairedRegionalIndicator = !afterZwj && !unpairedRegionalIndicator;
			}
			prevCp = cp;
			const isMarkOrSelector =
				cp === 0x200d ||
				(cp >= 0xfe00 && cp <= 0xfe0f) ||
				isSupplementaryVariationSelector(cp) ||
				hasProperty(MARK_RE, cp) ||
				hasProperty(SPACE_MARK_RE, cp);
			// Only a preserved ZWJ itself joins the next point (F-6): an intervening emitted
			// mark breaks emitted adjacency, so it must not carry the join width forward.
			afterZwj = cp === 0x200d;
			if (isVirama(cp)) afterVirama = true;
			else if (!isMarkOrSelector) afterVirama = false;
			if (!isMarkOrSelector) {
				prevSignificantCp = cp;
				if (!isRegionalIndicator(cp)) unpairedRegionalIndicator = false;
			}
		}
		i += 1;
	}
	void prevSignificantCp;
	const neutralized = neutralizeMixedDirection(out);
	if (neutralized.runs > 0) sanitized = true;
	return { text: neutralized.text, sanitized };
}

export function normalizeOutput(text: string): string {
	return normalizeCheckedOutput(text).text;
}

/** Code units normalizeCheckedOutput drops from `text` judged in `text` coordinates (F-1): mirrors the scanner above branch-for-branch using its own helpers and state updates (prevCp/prevSignificantCp update only for emitted points, FE00-FE0E/E0100-E01EF decided before the generic mark branch, skin-tone/keycap bases from the significant predecessor via nextSignificantCp(false)), so the count equals the scanner's actual drops from this exact segment. Folds (CR/CRLF/line separators) and TAB expansion are transforms, not drops, except the LF of a CRLF pair which the scanner consumes without emitting. */
export function countStrippedUnits(text: string): number {
	let drops = 0;
	let prevCp = 0;
	let prevSignificantCp = 0;
	let afterZwj = false;
	const hasMarkBase = (): boolean => {
		const b = prevCp === 0x200d ? prevSignificantCp : prevCp;
		return (
			b > 0 &&
			(hasProperty(LETTER_RE, b) ||
				hasProperty(DIGIT_RE, b) ||
				hasProperty(MARK_RE, b) ||
				hasProperty(SPACE_MARK_RE, b) ||
				isEmojiCodePoint(b) ||
				isKeycapBase(b))
		);
	};
	const hasSkinBase = (): boolean => {
		// Mirror normalizeCheckedOutput significant predecessor (F-4): an emitted mark between base and skin tone does not break it.
		const b =
			prevCp === 0x200d ||
			(prevCp >= 0xfe00 && prevCp <= 0xfe0f) ||
			(prevCp >= 0xe0100 && prevCp <= 0xe01ef) ||
			hasProperty(MARK_RE, prevCp) ||
			hasProperty(SPACE_MARK_RE, prevCp)
				? prevSignificantCp
				: prevCp;
		return b > 0 && !(b >= 0x1f3fb && b <= 0x1f3ff) && isEmojiCodePoint(b);
	};
	const emit = (cp: number): void => {
		const isMarkOrSelector =
			cp === 0x200d ||
			(cp >= 0xfe00 && cp <= 0xfe0f) ||
			isSupplementaryVariationSelector(cp) ||
			hasProperty(MARK_RE, cp) ||
			hasProperty(SPACE_MARK_RE, cp);
		prevCp = cp;
		afterZwj = cp === 0x200d;
		if (!isMarkOrSelector) prevSignificantCp = cp;
	};
	for (let i = 0; i < text.length; ) {
		const code = text.charCodeAt(i);
		if (code === ESC || code === 0x9b || code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
			const end = Math.max(escapeSequenceEndAt(text, i), i + 1);
			drops += end - i;
			i = end;
			continue;
		}
		if (code === CR || code === 0x2028 || code === 0x2029 || code === 0x85 || code === 0x0b || code === 0x0c) {
			const crlf = code === CR && i + 1 < text.length && text.charCodeAt(i + 1) === LF;
			if (crlf) drops += 1;
			prevCp = code;
			prevSignificantCp = code;
			afterZwj = false;
			i += crlf ? 2 : 1;
			continue;
		}
		if (code === TAB) {
			prevCp = TAB;
			prevSignificantCp = TAB;
			afterZwj = false;
			i += 1;
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const decoded = codePointAt(text, i);
			if (
				decoded !== null &&
				decoded.len === 2 &&
				(isFormatCodePoint(decoded.cp) ||
					isSupplementaryVariationSelector(decoded.cp) ||
					((decoded.cp >= 0x1f3fb && decoded.cp <= 0x1f3ff) && !hasSkinBase()) ||
					((hasProperty(MARK_RE, decoded.cp) || hasProperty(SPACE_MARK_RE, decoded.cp)) &&
						!hasMarkBase()))
			) {
				drops += 2;
				i += 2;
				continue;
			}
			if (!decoded || decoded.len === 1) {
				drops += 1;
				i += 1;
				continue;
			}
			emit(decoded.cp);
			i += 2;
			continue;
		}
		if (code === 0x200d) {
			const next = nextSignificantCp(text, i + 1, false);
			const preserved =
				!afterZwj &&
				isEmojiCodePoint(prevCp) &&
				next !== null &&
				isEmojiCodePoint(next.cp);
			if (!preserved) {
				drops += 1;
				i += 1;
				continue;
			}
			emit(code);
			i += 1;
			continue;
		} else if (code >= 0xfe00 && code <= 0xfe0f) {
			// F-5: mirror the scanner's emitted adjacency (prevCp base, lookahead skips only dropped points).
			const fe0fBase = prevCp;
			const keycapFe0f =
				code === 0xfe0f &&
				isKeycapBase(fe0fBase) &&
				nextSignificantCp(text, i + 1, false)?.cp === 0x20e3;
			if (!(code === 0xfe0f && (isEmojiCodePoint(fe0fBase) || keycapFe0f))) {
				drops += 1;
				i += 1;
				continue;
			}
			emit(code);
			i += 1;
			continue;
		} else if (code === 0x20e3) {
			if (!(isKeycapBase(prevCp) || (prevCp === 0xfe0f && isKeycapBase(prevSignificantCp)))) {
				drops += 1;
				i += 1;
				continue;
			}
			emit(code);
			i += 1;
			continue;
		} else if (code >= 0x20d0 && code <= 0x20ff) {
			drops += 1;
			i += 1;
			continue;
		} else if (
			(hasProperty(MARK_RE, code) || hasProperty(SPACE_MARK_RE, code)) &&
			!hasMarkBase()
		) {
			drops += 1;
			i += 1;
			continue;
		} else if (isFormatCodePoint(code)) {
			drops += 1;
			i += 1;
			continue;
		}
		if (isBidiControl(code) || isC1(code) || code === 0x7f || (code < 0x20 && code !== TAB && code !== LF)) {
			drops += 1;
			i += 1;
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			// A low surrogate whose high half was emitted above is consumed with it (i advanced by 2); any low surrogate reaching here is lone.
			drops += 1;
			i += 1;
			continue;
		}
		if (code === LF) {
			prevCp = code;
			prevSignificantCp = code;
			afterZwj = false;
			i += 1;
			continue;
		}
		emit(code);
		i += 1;
	}
	return drops;
}
