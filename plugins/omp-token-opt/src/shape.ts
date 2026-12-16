import { shrinkToolText } from "./compress.ts";
import { estimateTokens } from "./estimate.ts";
/**
 * Output shaping applied to a tool result before the length cap. Each step is behind its own default-off flag.
 *  - normalize: lossless apart from cosmetics (ANSI colour, carriage-return progress frames, trailing blanks).
 *  - elide: lossy but recoverable; long base64/hex runs become a marker and the original goes to the skim archive.
 */

// CSI (SGR colour, cursor movement, erase), OSC/DCS/APC string sequences
// (hyperlinks, window titles) terminated by BEL or ST, and other ESC sequences
// (charset selection, save/restore cursor, ...).
const ANSI =
	/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;
// Standard and base64url alphabets on a single line.
const BASE64_RUN = /[A-Za-z0-9+/_-]{400,}={0,2}/g;
// Wrapped dumps (`base64` at 76 columns, PEM at 64): whole lines holding only
// base64/base64url characters. The replacer applies the 400-char floor to the
// joined block, so short token lines are left alone.
const WRAPPED_BASE64_LINES = /^(?:[ \t]*[A-Za-z0-9+/_-]{40,}={0,2}[ \t]*\r?\n?)+/gm;
const HEX_RUN = /\b[0-9a-fA-F]{400,}\b/g;
const MIN_BLOB_CHARS = 400;

function elisionMarker(count: number, recoveryKey: string): string {
	return `token-opt: ${count} blob(s) elided; full text: read_span path=${recoveryKey}`;
}

export interface ShapeFlags {
	normalizeOutput: boolean;
	blobElision: boolean;
}

export interface Shaped {
	text: string;
	/** Number of blobs replaced by a marker. Zero means the text carries no recovery pointer. */
	elided: number;
}

/** Strips ANSI sequences, keeps only the last carriage-return frame of a line, trims trailing blanks, caps blank runs at two. */
export function normalizeOutput(text: string): string {
	let out = text.replace(/\r\n/g, "\n").replace(ANSI, "");
	if (out.includes("\r")) {
		out = out
			.split("\n")
			.map((line) => {
				const at = line.lastIndexOf("\r");
				if (at === -1) return line;
				// A trailing \r leaves an empty last frame; fall back to the previous non-empty one.
				const frames = line.split("\r").filter((frame) => frame.length > 0);
				return frames.length > 0 ? (frames[frames.length - 1] ?? "") : "";
			})
			.join("\n");
	}
	return out.replace(/[ \t]+$/gm, "").replace(/\n{4,}/g, "\n\n\n");
}

/** Replaces long base64 and hex runs. The caller archives the original so `read_span` can recover it. */
export function elideBlobs(text: string, recoveryKey: string): { text: string; count: number } {
	let count = 0;
	const replace = (kind: string) => (match: string) => {
		count += 1;
		return `[${kind} ${match.length} chars elided]`;
	};
	// Hex first: it is the stricter pattern, and every hex run also matches the base64 alphabet.
	let out = text.replace(HEX_RUN, replace("hex"));
	out = out.replace(WRAPPED_BASE64_LINES, (match) => {
		const chars = match.replace(/\s/g, "").length;
		if (chars < MIN_BLOB_CHARS) return match;
		count += 1;
		return `[base64 ${chars} chars elided]${/\r?\n$/.test(match) ? "\n" : ""}`;
	});
	out = out.replace(BASE64_RUN, replace("base64"));
	if (count === 0) return { text, count };
	return { text: `${out}\n${elisionMarker(count, recoveryKey)}`, count };
}

export function shapeToolText(text: string, flags: ShapeFlags, recoveryKey: string): Shaped {
	let next = text;
	if (flags.normalizeOutput) next = normalizeOutput(next);
	let elided = 0;
	if (flags.blobElision) {
		const result = elideBlobs(next, recoveryKey);
		next = result.text;
		elided = result.count;
	}
	return { text: next, elided };
}

export interface ShapedShrink {
	/** Text to send onward; equals the input when nothing saved tokens. */
	text: string;
	baseline: number;
	current: number;
	elided: number;
}

/** The whole non-read tool-result pipeline: shape, then cap. `baseline` is always measured on the original text. */
export function shapeAndShrink(
	text: string,
	flags: ShapeFlags,
	cap: number,
	recoveryKey: string,
): ShapedShrink {
	const shaped = shapeToolText(text, flags, recoveryKey);
	const shrunk = shrinkToolText(shaped.text, cap);
	let out = shrunk.saved > 0 ? shrunk.text : shaped.text;
	// The cap's head/tail cut can clip the trailing recovery marker; re-append
	// it so an elided blob is never sent onward with a broken pointer. Only a
	// surviving key counts as recoverable, so elided is zeroed otherwise.
	if (shaped.elided > 0 && recoveryKey.length > 0 && !out.includes(recoveryKey)) {
		const marker = elisionMarker(shaped.elided, recoveryKey);
		out = out.endsWith("\n") ? `${out}${marker}` : `${out}\n${marker}`;
	}
	const elided =
		shaped.elided > 0 && recoveryKey.length > 0 && out.includes(recoveryKey)
			? shaped.elided
			: 0;
	return {
		text: out,
		baseline: estimateTokens(text),
		current: estimateTokens(out),
		elided,
	};
}
