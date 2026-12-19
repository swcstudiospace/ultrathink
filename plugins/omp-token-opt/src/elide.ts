/**
 * blobElision (default off, TOKEN_OPT_FF_BLOB_ELISION): replaces base64/hex blobs in a tool result with a marker that names the
 * archived original, so the model can page the blob back with read_span instead of paying for it in every turn.
 * A blob is a single-line run of 400 or more base64/base64url/hex characters, or a block of consecutive wrapped dump
 * lines (PEM bodies, base64 wrapped at 64 or 76 columns, hex dumps) whose total reaches the same length. Everything else
 * is returned byte for byte.
 */

/** A run shorter than this is not worth a marker. */
export const BLOB_MIN_CHARS = 400;
/** A run drawn from fewer distinct characters (separator lines, repeated padding) is not a blob. */
const MIN_DISTINCT = 12;
/** read_span serves at most this many lines per call. */
const SPAN_LINES = 200;

const SINGLE_LINE_RUN = /[A-Za-z0-9+/_-]{400,}={0,2}/g;
const WRAPPED_LINE = /^[A-Za-z0-9+/_-]{40,120}={0,2}$/;

/** True for the characters a blob line is made of; `=` is included so padding never hides a candidate. */
function isBlobChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 43 ||
		code === 47 ||
		code === 95 ||
		code === 45 ||
		code === 61
	);
}

/**
 * Cheap superset test: a blob is a 400-character run or two adjacent wrapped lines, so text with neither skips the line
 * scan. One pass over char codes, no allocation.
 */
function mayHaveBlob(text: string): boolean {
	let run = 0;
	let prevLineWrapped = false;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (isBlobChar(code)) {
			run += 1;
			if (run >= BLOB_MIN_CHARS) return true;
			continue;
		}
		if (code === 10) {
			const wrapped = run >= 40 && run <= 122;
			if (wrapped && prevLineWrapped) return true;
			prevLineWrapped = wrapped;
		} else prevLineWrapped = false;
		run = 0;
	}
	return prevLineWrapped && run >= 40 && run <= 122;
}

export interface Elision {
	text: string;
	/** Number of blobs replaced by a marker. Zero means `text` is the input, unchanged. */
	count: number;
}

function distinctAtLeast(run: string, min: number): boolean {
	const seen = new Set<string>();
	for (let i = 0; i < run.length; i += 1) {
		seen.add(run[i] as string);
		if (seen.size >= min) return true;
	}
	return false;
}

function marker(chars: number, key: string, start: number, end: number): string {
	return `[token-opt: blob of ${chars} chars elided; read_span path=${key} start=${start} end=${end}]`;
}

/**
 * Elides blobs in `text`. `key` is called at most once, on the first blob, and names the archive entry the caller must
 * fill with `text` itself: the marker line numbers are 1-based lines of that exact input.
 */
export function elideBlobs(text: string, key: () => string): Elision {
	if (text.length < BLOB_MIN_CHARS || !mayHaveBlob(text)) return { text, count: 0 };
	const lines = text.split("\n");
	const out: string[] = [];
	let count = 0;
	let archiveKey: string | null = null;
	const keyOnce = (): string => {
		archiveKey ??= key();
		return archiveKey;
	};
	for (let i = 0; i < lines.length; ) {
		const line = lines[i] as string;
		if (WRAPPED_LINE.test(line)) {
			let j = i;
			let chars = 0;
			while (j < lines.length && WRAPPED_LINE.test(lines[j] as string)) {
				chars += (lines[j] as string).length;
				j += 1;
			}
			if (
				j - i >= 2 &&
				chars >= BLOB_MIN_CHARS &&
				distinctAtLeast(lines.slice(i, j).join(""), MIN_DISTINCT)
			) {
				out.push(marker(chars, keyOnce(), i + 1, Math.min(j, i + SPAN_LINES)));
				count += 1;
				i = j;
				continue;
			}
		}
		if (line.length >= BLOB_MIN_CHARS) {
			let replaced = false;
			const next = line.replace(SINGLE_LINE_RUN, (run) => {
				if (!distinctAtLeast(run, MIN_DISTINCT)) return run;
				replaced = true;
				count += 1;
				return marker(run.length, keyOnce(), i + 1, i + 1);
			});
			out.push(replaced ? next : line);
		} else out.push(line);
		i += 1;
	}
	return count === 0 ? { text, count: 0 } : { text: out.join("\n"), count };
}
