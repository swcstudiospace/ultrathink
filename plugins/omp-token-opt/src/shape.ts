import { shrinkToolText } from "./compress.ts";
import { estimateTokens } from "./estimate.ts";
/**
 * Output shaping applied to a tool result before the length cap. Each step is behind its own default-off flag.
 *  - normalize: lossless apart from cosmetics (ANSI colour, carriage-return progress frames, trailing blanks).
 *  - elide: lossy but recoverable; long base64/hex runs become a marker and the original goes to the skim archive.
 */

// ESC [ params intermediates final: SGR colour, cursor movement, erase.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const BASE64_RUN = /[A-Za-z0-9+/]{400,}={0,2}/g;
const HEX_RUN = /\b[0-9a-fA-F]{400,}\b/g;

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
	out = out.replace(BASE64_RUN, replace("base64"));
	if (count === 0) return { text, count };
	return {
		text: `${out}\ntoken-opt: ${count} blob(s) elided; full text: read_span path=${recoveryKey}`,
		count,
	};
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
	const out = shrunk.saved > 0 ? shrunk.text : shaped.text;
	return {
		text: out,
		baseline: estimateTokens(text),
		current: estimateTokens(out),
		elided: shaped.elided,
	};
}
