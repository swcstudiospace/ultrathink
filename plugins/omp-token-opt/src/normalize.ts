/**
 * normalizeOutput (default off, TOKEN_OPT_FF_NORMALIZE_OUTPUT): strips terminal control sequences from a tool result before the length cap.
 * Colour, cursor and hyperlink sequences carry nothing the model reads but cost tokens. CRLF, a bare CR and the
 * Unicode line/paragraph separators (U+2028/U+2029) all become LF: a bare CR is a line separator (classic-Mac/CSV),
 * and folding it to LF keeps every frame on its own line instead of letting CR (like BS, already dropped as a C0
 * control) overwrite earlier output in a terminal or log renderer.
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

// CSI body after ESC[ or U+009B: parameter bytes (0x30-0x3F), intermediates (0x20-0x2F), one final byte (0x40-0x7E).
// A parameter byte after intermediates is malformed: consume the printable payload to the next abort (ESC, C1, a C0/DEL
// control, or EOF) so payload bytes never leak as text. Any other non-final byte aborts the sequence unconsumed.
function scanCsi(text: string, start: number): number {
	let i = start;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code < 0x30 || code > 0x3f) break;
		i += 1;
	}
	const intermediatesStart = i;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x2f) break;
		i += 1;
	}
	if (i >= text.length) return i;
	const code = text.charCodeAt(i);
	if (code >= 0x40 && code <= 0x7e) return i + 1;
	if (i > intermediatesStart && code >= 0x30 && code <= 0x3f) {
		while (i < text.length) {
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
function scanString(text: string, start: number): number {
	let i = start;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === BEL || code === 0x9c) return i + 1;
		if (code === ESC) return i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c ? i + 2 : i;
		if (code < 0x20 || code === 0x7f || isC1(code)) return i;
		i += 1;
	}
	return i;
}

// Other ESC sequence after ESC: intermediates (0x20-0x2F), then one final byte (0x30-0x7E). A non-final byte aborts
// the sequence unconsumed.
function scanOtherEsc(text: string, start: number): number {
	let i = start;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x2f) break;
		i += 1;
	}
	if (i >= text.length) return i;
	const code = text.charCodeAt(i);
	return code >= 0x30 && code <= 0x7e ? i + 1 : i;
}

/** Terminal-cell width of one code point: East Asian Wide/Fullwidth and emoji pictographs occupy two cells. */
function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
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
		cp === 0x200b ||
		cp === 0x200c ||
		cp === 0x200d ||
		cp === 0xfeff ||
		(cp >= 0xe0100 && cp <= 0xe01ef)
	);
}

function charWidth(cp: number, prevCp: number, afterZwj: boolean): number {
	if (afterZwj || isZeroWidthCodePoint(cp)) return 0;
	// A skin-tone modifier extends the preceding emoji's single grapheme instead of adding a cell.
	if (cp >= 0x1f3fb && cp <= 0x1f3ff && prevCp >= 0x1f000) return 0;
	return isWideCodePoint(cp) ? 2 : 1;
}

/**
 * Stateful scanner (not a regex) so aborted sequences cannot recombine with following text into a live escape: every
 * ESC and C1 introducer is consumed with its sequence, stray C1 controls and C0 controls other than TAB/LF are
 * dropped, LF aborting a sequence is preserved as ordinary text, CR (bare or in CRLF) folds to LF, and TAB expands
 * to spaces up to the next 8-column stop so it cannot visually displace/hide following text in a renderer.
 * The column is tracked in terminal cells (wide CJK/fullwidth/emoji count 2, combining/zero-width marks and a code
 * point joined by U+200D count 0), so a TAB after such characters still lands on the next 8-cell stop.
 * `sanitized` reports whether anything beyond the neutral CRLF-to-LF fold and TAB expansion was stripped or folded
 * (an escape/C1 sequence, a dropped C0/C1/DEL/bidi control, a bare CR, or U+2028/U+2029): callers use it to leave
 * CRLF/TAB-only differences verbatim instead of rewriting and booking them as normalization.
 * A scanner abort returns the aborting ESC/C1 unconsumed only so the main loop re-scans it as its own sequence and
 * strips it there; that index is never copied to the output, so no live escape can survive via recombination.
 */
export function normalizeCheckedOutput(text: string): { text: string; sanitized: boolean } {
	let out = "";
	let i = 0;
	let col = 0;
	let sanitized = false;
	let prevCp = 0;
	let afterZwj = false;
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
		if (code === CR || code === 0x2028 || code === 0x2029) {
			const crlf = code === CR && i + 1 < text.length && text.charCodeAt(i + 1) === LF;
			// Folding a CRLF pair is neutral; folding a bare CR or U+2028/U+2029 changes line structure.
			if (!crlf) sanitized = true;
			out += "\n";
			col = 0;
			prevCp = code;
			afterZwj = false;
			i += crlf ? 2 : 1;
			continue;
		}
		if (code === TAB) {
			const width = 8 - (col % 8);
			out += " ".repeat(width);
			col += width;
			prevCp = TAB;
			afterZwj = false;
			i += 1;
			continue;
		}
		if (isBidiControl(code) || isC1(code) || code === 0x7f || (code < 0x20 && code !== TAB && code !== LF)) {
			sanitized = true;
			i += 1;
			continue;
		}
		out += text[i];
		if (code === LF) {
			col = 0;
			prevCp = code;
			afterZwj = false;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			// Low surrogate: the pair's width was already counted with its high surrogate.
		} else {
			let cp = code;
			if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
				const lo = text.charCodeAt(i + 1);
				if (lo >= 0xdc00 && lo <= 0xdfff) cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
			}
			col += charWidth(cp, prevCp, afterZwj);
			afterZwj = cp === 0x200d;
			prevCp = cp;
		}
		i += 1;
	}
	return { text: out, sanitized };
}

export function normalizeOutput(text: string): string {
	return normalizeCheckedOutput(text).text;
}
