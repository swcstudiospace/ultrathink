import { shrinkToolText } from "./compress.ts";
import { estimateTokens } from "./estimate.ts";
/**
 * Output shaping applied to a tool result before the length cap. Each step is behind its own default-off flag.
 *  - normalize: lossless apart from cosmetics (ANSI colour, carriage-return progress frames, trailing blanks).
 *    Overwritten CR frames are preserved (joined) rather than discarded, so a frame cannot hide evidence.
 *  - elide: lossy but recoverable; long base64/hex runs become a marker and the original goes to the skim archive.
 */

// CSI (SGR colour, cursor movement, erase), OSC/DCS/APC string sequences
// (hyperlinks, window titles) terminated by BEL or ST, and other ESC sequences
// (charset selection, save/restore cursor, ...). CSI parameter bytes are
// 0x30-0x3F (`0` to `?`, covering `:` sub-parameters and `> = < ?` privates),
// intermediates 0x20-0x2F, final 0x40-0x7E.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;
// Standard and base64url alphabets on a single line.
const BASE64_RUN = /[A-Za-z0-9+/_-]{400,}={0,2}/g;
const DATA_BASE64 = /data:[^,\s]*;base64,([A-Za-z0-9+/_-]{400,}={0,2})/g;
const HEX_RUN = /\b[0-9a-fA-F]{400,}\b/g;
const MIN_BLOB_CHARS = 400;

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
}

/** Strips ANSI sequences, preserves every carriage-return frame of a line (joined), trims trailing blanks, caps blank runs at two. */
export function normalizeOutput(text: string): string {
	let out = text.replace(/\r\n/g, "\n").replace(ANSI, "");
	if (out.includes("\r")) {
		out = out
			.split("\n")
			.map((line) => {
				if (!line.includes("\r")) return line;
				// Keep every non-empty frame, in order, so an overwritten frame
				// (which may carry the real failure) stays visible instead of
				// being silently dropped in favour of the final frame.
				const frames: string[] = [];
				for (const frame of line.split("\r")) {
					if (frame.length === 0) continue;
					if (frames[frames.length - 1] !== frame) frames.push(frame);
				}
				return frames.join(" | ");
			})
			.join("\n");
	}
	return out.replace(/[ \t]+$/gm, "").replace(/\n{4,}/g, "\n\n\n");
}

/** Whole-line base64 chunk of a line, or null. Allows `=` padding anywhere and a `data:...;base64,` prefix. */
function wrappedChunk(line: string): string | null {
	const trimmed = line.trim();
	const data = /^data:[^,\s]*;base64,([A-Za-z0-9+/_=-]*)$/.exec(trimmed);
	const chunk = data !== null ? data[1] : /^[A-Za-z0-9+/_=-]+$/.test(trimmed) ? trimmed : null;
	if (chunk === null || chunk.length < 4) return null;
	return chunk;
}

/**
 * Replaces blocks of wrapped base64 lines (76/64-column dumps, PEM-style,
 * blank-line separated, short final line, padding-bearing lines). A block
 * needs at least one >=40-char line and >=400 chars joined in total.
 */
function elideWrappedBlocks(text: string): { text: string; count: number } {
	const lines = text.split("\n");
	const out: string[] = [];
	let count = 0;
	let i = 0;
	while (i < lines.length) {
		const first = wrappedChunk(lines[i] ?? "");
		if (first === null || first.length < 40) {
			out.push(lines[i] ?? "");
			i += 1;
			continue;
		}
		let chars = first.length;
		let end = i + 1;
		while (end < lines.length) {
			const chunk = wrappedChunk(lines[end] ?? "");
			if (chunk !== null && (chunk.length >= 40 || chars >= 200)) {
				chars += chunk.length;
				end += 1;
				continue;
			}
			// Blank-line separator: only part of the block when a chunk follows.
			if ((lines[end] ?? "").trim() === "") {
				let next = end + 1;
				while (next < lines.length && (lines[next] ?? "").trim() === "") next += 1;
				const after = next < lines.length ? wrappedChunk(lines[next] ?? "") : null;
				if (after !== null && (after.length >= 40 || chars >= 200)) {
					chars += after.length;
					end = next + 1;
					continue;
				}
			}
			break;
		}
		if (chars >= MIN_BLOB_CHARS) {
			count += 1;
			out.push(`[base64 ${chars} chars elided]`);
			i = end;
		} else {
			out.push(lines[i] ?? "");
			i += 1;
		}
	}
	return { text: out.join("\n"), count };
}

/** Periodic short-unit runs (`QUJDQUJD...`) are dumps, not identifiers. */
function isPeriodicRun(match: string): boolean {
	for (let period = 2; period <= 16; period += 1) {
		if (match.length % period !== 0) continue;
		const unit = match.slice(0, period);
		if (new Set(unit).size < 4) continue;
		if (unit.repeat(match.length / period) === match) return true;
	}
	return false;
}

/**
 * Guards the single-line run against eliding long legitimate alphanumeric
 * tokens (identifiers, concatenated hashes, minified-JS string contents):
 * a bare run must look like base64 — padded, carrying `+/` or base64url
 * `-_` at a valid length, mixed-class with wide alphabet, or a periodic dump.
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
	return isPeriodicRun(match);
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
	const wrapped = elideWrappedBlocks(out);
	out = wrapped.text;
	count += wrapped.count;
	out = out.replace(DATA_BASE64, (_match, group: string) => {
		count += 1;
		return `[base64 ${group.length} chars elided]`;
	});
	out = out.replace(BASE64_RUN, (match) =>
		looksLikeBase64(match) ? replace("base64")(match) : match,
	);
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
	const baseline = estimateTokens(text);
	// The cap's head/tail cut can clip the trailing recovery marker; re-append
	// it so an elided blob is never sent onward with a broken pointer. The
	// check is a suffix match on the final line, not a substring search, so a
	// recovery key pre-seeded in the tool output cannot satisfy it. Only a
	// surviving marker counts as recoverable, so elided is zeroed otherwise.
	if (shaped.elided > 0 && recoveryKey.length > 0 && !hasElisionMarker(out, recoveryKey)) {
		const marker = elisionMarker(shaped.elided, recoveryKey);
		out = out.endsWith("\n") ? `${out}${marker}` : `${out}\n${marker}`;
	}
	const current = estimateTokens(out);
	if (current >= baseline) {
		// Nothing saved: send the original unchanged and claim no recovery
		// pointer, so callers never archive under a key that was not sent.
		return { text, baseline, current: baseline, elided: 0 };
	}
	const elided =
		shaped.elided > 0 && recoveryKey.length > 0 && hasElisionMarker(out, recoveryKey)
			? shaped.elided
			: 0;
	return { text: out, baseline, current, elided };
}
