import { shrinkToolText } from "./compress.ts";
import { estimateTokens } from "./estimate.ts";
/**
 * Output shaping applied to a tool result before the length cap. Each step is behind its own default-off flag.
 *  - normalize: strips terminal control sequences; carriage-return frames become separate lines, so no overwritten frame is lost.
 *  - elide: lossy but recoverable; long base64/hex runs become a marker and the original goes to the skim archive.
 */

// CSI (SGR colour, cursor movement, erase), OSC string sequences
// (hyperlinks, window titles) terminated by BEL or ST, DCS/APC/PM/SOS
// string sequences terminated only by ST (BEL is ordinary payload content
// there), and other ESC sequences (charset selection, save/restore
// cursor, ...). CSI parameter bytes are 0x30-0x3F (`0` to `?`, covering
// `:` sub-parameters and `> = < ?` privates), intermediates 0x20-0x2F,
// final 0x40-0x7E.
const ANSI =
	/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b)|$)|\x1b[PX^_][^\x1b]*(?:\x1b\\|(?=\x1b)|$)|\x1b(?:\[[0-?]*[ -/]*|[ -/]*)$|\x1b[ -/]*[0-~]/g;
// Single-byte C1 equivalents (CSI U+009B, OSC U+009D, DCS/SOS/PM/APC
// U+0090/U+0098/U+009E/U+009F), terminated by BEL, C1 ST (U+009C) or ESC ST.
const C1_ANSI =
	/\u009b[0-?]*[ -/]*[@-~]|\u009d[^\x07\u009c\x1b]*(?:\x07|\u009c|\x1b\\|(?=\x1b)|(?=\u009c)|$)|\u0090[^\x1b\u009c]*(?:\u009c|\x1b\\|(?=\x1b)|(?=\u009c)|$)|\u0098[^\x1b\u009c]*(?:\u009c|\x1b\\|(?=\x1b)|(?=\u009c)|$)|\u009e[^\x1b\u009c]*(?:\u009c|\x1b\\|(?=\x1b)|(?=\u009c)|$)|\u009f[^\x1b\u009c]*(?:\u009c|\x1b\\|(?=\x1b)|(?=\u009c)|$)|\u009b[0-?]*[ -/]*$/g;
// Remaining C0 controls (BS/BEL/...), DEL and stray C1 controls, except tab,
// LF and CR (CR becomes LF below). ESC is gone by this pass except strays.
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g;
// Standard and base64url alphabets on a single line.
const BASE64_RUN = /[A-Za-z0-9+/_-]{400,}={0,2}/g;
const HEX_RUN = /\b[0-9a-fA-F]{400,}\b/g;
// Wrapped dumps (base64 wrapped at 64/76 columns, PEM bodies, hex dumps):
// consecutive pure-token lines whose stripped total reaches the single-line
// threshold. The replacer re-checks the stripped length and alphabet.
const WRAPPED_HEX = /^[0-9a-fA-F]{40,120}(?:\r?\n[0-9a-fA-F]{40,120})+/gm;
const WRAPPED_B64 = /^[A-Za-z0-9+/_-]{40,120}={0,2}(?:\r?\n[A-Za-z0-9+/_-]{40,120}={0,2})+/gm;

function elisionMarker(count: number, recoveryKey: string): string {
	return `token-opt: ${count} blob(s) elided; full text: read_span path=${recoveryKey}`;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True only when `text` ends with a complete elision marker line naming
 * `recoveryKey` as its final non-empty line. A substring match anywhere else
 * (e.g. a key pre-seeded in attacker-controlled tool output) does not count.
 */
export function hasElisionMarker(text: string, recoveryKey: string): boolean {
	if (recoveryKey.length === 0) return false;
	const trimmed = text.replace(/\s+$/, "");
	const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
	return new RegExp(
		`^token-opt: \\d+ blob\\(s\\) elided; full text: read_span path=${escapeRegExp(recoveryKey)}$`,
	).test(lastLine);
}

export interface ShapeFlags {
	normalizeOutput: boolean;
	blobElision: boolean;
}

export interface Shaped {
	text: string;
	/** Number of blobs replaced by a marker. Zero means the text carries no recovery pointer. */
	elided: number;
	/**
	 * Pre-elision text for the archive, always normalized (terminal sequences
	 * stripped) regardless of `normalizeOutput`: recovery must never
	 * reintroduce escapes or APC/OSC payloads the visible view may carry raw
	 * when normalization is off.
	 */
	archivableText: string;
}

/** Strips ANSI/C1 sequences and C0 controls, and turns carriage returns into newlines. No frame is dropped. */
export function normalizeOutput(text: string): string {
	return text.replace(ANSI, "").replace(C1_ANSI, "").replace(CONTROLS, "").replace(/\r\n?/g, "\n");
}

/**
 * Guards the single-line run against eliding long legitimate alphanumeric
 * tokens (identifiers, concatenated hashes, minified-JS string contents):
 * a bare run must look like base64: padded, carrying `+/` or base64url
 * `-_` at a valid length, or mixed-class with a wide alphabet.
 */
function looksLikeBase64(match: string): boolean {
	if (match.endsWith("=")) return true;
	if (/[+/]/.test(match)) return true;
	if (/[-_]/.test(match)) return match.length % 4 === 0;
	if (
		new Set(match).size >= 20 &&
		/[A-Z]/.test(match) &&
		/[a-z]/.test(match) &&
		/[0-9]/.test(match)
	)
		return true;
	return false;
}

/** Replaces long base64 and hex runs. The caller archives the original so `read_span` can recover it. */
export function elideBlobs(text: string, recoveryKey: string): { text: string; count: number } {
	let count = 0;
	const replace = (kind: string) => (match: string) => {
		count += 1;
		return `[${kind} ${match.length} chars elided]`;
	};
	// Wrapped hex/base64 blocks first: a wrapped dump never matches the
	// single-line runs below, so without this it would fall through to the
	// irrecoverable cap instead of the recoverable marker path. Hex first:
	// it is the stricter pattern, and every hex run also matches base64.
	let out = text.replace(WRAPPED_HEX, (match) => {
		const stripped = match.replace(/\s/g, "");
		if (stripped.length < 400 || new Set(stripped).size < 4) return match;
		count += 1;
		return `[hex ${stripped.length} chars elided]`;
	});
	out = out.replace(WRAPPED_B64, (match) => {
		const stripped = match.replace(/\s/g, "");
		if (stripped.length < 400 || !looksLikeBase64(stripped)) return match;
		count += 1;
		return `[base64 ${stripped.length} chars elided]`;
	});
	out = out.replace(HEX_RUN, (match) => (new Set(match).size >= 4 ? replace("hex")(match) : match));
	out = out.replace(BASE64_RUN, (match) =>
		looksLikeBase64(match) ? replace("base64")(match) : match,
	);
	if (count === 0) return { text, count };
	return { text: `${out}\n${elisionMarker(count, recoveryKey)}`, count };
}

export function shapeToolText(text: string, flags: ShapeFlags, recoveryKey: string): Shaped {
	// Normalize once: the visible form uses it iff the flag is on, the
	// archivable form always does. One pass, so the two cannot diverge.
	const normalized = normalizeOutput(text);
	let next = flags.normalizeOutput ? normalized : text;
	let elided = 0;
	if (flags.blobElision) {
		const result = elideBlobs(next, recoveryKey);
		next = result.text;
		elided = result.count;
	}
	return { text: next, elided, archivableText: normalized };
}

export interface ShapedShrink {
	/** Text to send onward; equals the input when nothing saved tokens. */
	text: string;
	baseline: number;
	current: number;
	elided: number;
	/**
	 * Pre-elision text for the archive: always the normalized form, even when
	 * `normalizeOutput` is off, so recovery never resurrects terminal
	 * sequences or string-sequence payloads.
	 */
	archivableText: string;
}

/** The whole non-read tool-result pipeline: shape, then cap. `baseline` is always measured on the original text. */
export function shapeAndShrink(
	text: string,
	flags: ShapeFlags,
	cap: number,
	recoveryKey: string,
): ShapedShrink {
	const shaped = shapeToolText(text, flags, recoveryKey);
	const archivableText = shaped.archivableText;
	const shrunk = shrinkToolText(shaped.text, cap);
	let out = shrunk.saved > 0 ? shrunk.text : shaped.text;
	const baseline = estimateTokens(text);
	// The cap's head/tail cut can clip the trailing recovery marker; re-append
	// it so an elided blob is never sent onward with a broken pointer. The
	// check is a suffix match on the final line, not a substring search, so a
	// recovery key pre-seeded in the tool output cannot satisfy it. Only a
	// surviving marker counts as recoverable, so elided is zeroed otherwise.
	let markerKept = false;
	if (shaped.elided > 0 && recoveryKey.length > 0) {
		// Never trust a marker-shaped final line that survived the cap: it may
		// be planted partial content, and the cap may have clipped our own
		// marker to a prefix. Strip every trailing marker line (or clipped
		// marker prefix) for this key, then append exactly one marker of our
		// own. An empty base keeps no marker: there is nothing to recover to.
		const marker = elisionMarker(shaped.elided, recoveryKey);
		let base = out.replace(/\s+$/, "");
		for (;;) {
			const cut = base.lastIndexOf("\n");
			const lastLine = cut === -1 ? base : base.slice(cut + 1);
			const isMarkerLine = hasElisionMarker(base, recoveryKey);
			const isClippedMarker =
				lastLine.length > 0 &&
				lastLine.startsWith("token-opt:") &&
				marker.startsWith(lastLine);
			if (!isMarkerLine && !isClippedMarker) break;
			base = cut === -1 ? "" : base.slice(0, cut).replace(/\s+$/, "");
		}
		if (base.length > 0) {
			out = `${base}\n${marker}`;
			markerKept = true;
		} else {
			out = base;
		}
	}
	const current = estimateTokens(out);
	if (current >= baseline) {
		// Nothing saved: send the original unchanged and claim no recovery
		// pointer, so callers never archive under a key that was not sent.
		return { text, baseline, current: baseline, elided: 0, archivableText };
	}
	// elided is zeroed here, inside shapeAndShrink, exactly when no marker
	// was kept; callers archive iff elided > 0 and need no re-check.
	const elided = markerKept ? shaped.elided : 0;
	return { text: out, baseline, current, elided, archivableText };
}
