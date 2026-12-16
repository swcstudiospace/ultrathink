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

/**
 * Stateful scanner (not a regex) so aborted sequences cannot recombine with following text into a live escape: every
 * ESC and C1 introducer is consumed with its sequence, stray C1 controls and C0 controls other than TAB/LF are
 * dropped, LF aborting a sequence is preserved as ordinary text, CR (bare or in CRLF) folds to LF, and TAB expands
 * to spaces up to the next 8-column stop so it cannot visually displace/hide following text in a renderer.
 * A scanner abort returns the aborting ESC/C1 unconsumed only so the main loop re-scans it as its own sequence and
 * strips it there; that index is never copied to the output, so no live escape can survive via recombination.
 */
export function normalizeOutput(text: string): string {
	let out = "";
	let i = 0;
	let col = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === ESC) {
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
			i = scanCsi(text, i + 1);
			continue;
		}
		if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
			i = scanString(text, i + 1);
			continue;
		}
		if (code === CR || code === 0x2028 || code === 0x2029) {
			out += "\n";
			col = 0;
			i += code === CR && i + 1 < text.length && text.charCodeAt(i + 1) === LF ? 2 : 1;
			continue;
		}
		if (code === TAB) {
			const width = 8 - (col % 8);
			out += " ".repeat(width);
			col += width;
			i += 1;
			continue;
		}
		if (isBidiControl(code) || isC1(code) || code === 0x7f || (code < 0x20 && code !== TAB && code !== LF)) {
			i += 1;
			continue;
		}
		out += text[i];
		if (code === LF) col = 0;
		else if (code < 0xdc00 || code > 0xdfff) col += 1;
		i += 1;
	}
	return out;
}
