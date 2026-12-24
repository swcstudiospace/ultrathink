// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The decoders behind the pre-push credential audit, and the search that follows encodings to any
 * depth. The audit asks one question of a fix commit: does it publish a value this host keeps
 * secret, under any nesting of the encodings below?
 *
 * Decoding whole texts cannot answer that. Every accidental decode ("todo" is valid base64) gives a
 * new variant of the whole text, so the variants multiply about tenfold per round and have to be
 * cut off, and a cut-off search is not an answer. No decoder here reads across whitespace, though,
 * so each word decodes on its own. A word is short and every decode shortens it, which means the
 * set of everything it can decode to is finite, small, and can be listed to the end.
 */

export function rot13(text: string): string {
	return text.replace(/[a-zA-Z]/g, (c) => {
		const base = c <= "Z" ? 65 : 97;
		return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
	});
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decodes base32 runs of any length whose output is printable and encodes back to the same run. */
export function base32Decode(text: string): string {
	return text.replace(/[A-Za-z2-7]{2,}={0,6}/g, (run) => {
		const clean = run.replace(/=+$/, "").toUpperCase();
		if (![0, 2, 4, 5, 7].includes(clean.length % 8)) return run;
		let out = "";
		let bits = 0;
		let bitCount = 0;
		for (const ch of clean) {
			bits = (bits << 5) | BASE32_ALPHABET.indexOf(ch);
			bitCount += 5;
			if (bitCount < 8) continue;
			bitCount -= 8;
			const byte = (bits >> bitCount) & 0xff;
			if (byte < 0x20 || byte > 0x7e) return run;
			out += String.fromCharCode(byte);
			bits &= (1 << bitCount) - 1;
		}
		// Left-over bits must be padding, or the run is not what an encoder prints.
		return out.length > 0 && bits === 0 ? out : run;
	});
}

function codePoint(fallback: string, digits: string, radix: number): string {
	const value = Number.parseInt(digits, radix);
	return value <= 0x10ffff ? String.fromCodePoint(value) : fallback;
}

/** Decodes character escapes: HTML entities, fullwidth forms, \xNN, \u{N}, \uNNNN and %NN. */
export function escapeDecode(text: string): string {
	return text
		.replace(/&#(\d+);/g, (whole, digits: string) => codePoint(whole, digits, 10))
		.replace(/&#x([0-9a-fA-F]+);/gi, (whole, digits: string) => codePoint(whole, digits, 16))
		.replace(/[\uFF01-\uFF5E\u3000]/g, (ch) =>
			ch === "\u3000" ? " " : String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
		)
		.replace(/\\x([0-9a-fA-F]{2})/g, (whole, digits: string) => codePoint(whole, digits, 16))
		.replace(/\\u\{([0-9a-fA-F]+)\}/g, (whole, digits: string) => codePoint(whole, digits, 16))
		.replace(/\\u([0-9a-fA-F]{4})/g, (whole, digits: string) => codePoint(whole, digits, 16))
		.replace(/%([0-9a-fA-F]{2})/g, (whole, digits: string) => codePoint(whole, digits, 16));
}

export function hexDecode(text: string): string {
	return text.replace(/[0-9a-fA-F]{4,}/g, (run) =>
		run.length % 2 ? run : Buffer.from(run, "hex").toString("utf8"),
	);
}

/** Decodes base64 and base64url runs whose output is printable. */
export function base64Decode(text: string): string {
	return text.replace(/[A-Za-z0-9+/=_-]{4,}/g, (run) => {
		const decoded = Buffer.from(run, "base64").toString("utf8");
		return /^[\x20-\x7e]*$/.test(decoded) ? decoded : run;
	});
}

export function reverseText(text: string): string {
	return [...text].reverse().join("");
}

/** Every step a word can take. rot13 and reversal undo themselves; the others only ever shorten a word or narrow its alphabet, so repeating them ends. */
const WORD_STEPS = [
	escapeDecode,
	hexDecode,
	base64Decode,
	base32Decode,
	rot13,
	reverseText,
] as const;

/** Decoded text the search may hold before it gives up: a source file of 50 KB needs about 0.2 million characters. */
const DECODED_CHAR_BUDGET = 64_000_000;
/** Shortest piece that counts as evidence. Any text decodes to every shorter string somewhere, so a value of one to three characters is left to the shallow audit, which compares with the text before the fix. */
const MIN_PIECE = 4;
/** Alphanumeric length from which a secret is also recognised in pieces and with its punctuation removed. */
const MIN_TILED_SECRET = 8;

const alphanumeric = (text: string): string => text.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** What one word says about the secrets: its decoded forms, and for each tiled secret the ranges of it that occur in them. */
interface WordEvidence {
	normalisedForms: string[];
	ranges: Map<number, [from: number, to: number][]>;
}

export type DeepSecretVerdict = "clean" | "leak" | "unfinished";

/**
 * Whether `text` publishes one of `secrets` under any nesting of {@link WORD_STEPS}, whole or as
 * pieces of four characters or more spread over its words in forward or reverse order.
 *
 * "clean" means that every word was decoded to the end. When the deadline or the size budget cuts
 * that short the answer is "unfinished", which a caller must treat as a refusal.
 */
export async function findDeepSecret(
	text: string,
	secrets: readonly string[],
	deadline: number,
	charBudget = DECODED_CHAR_BUDGET,
): Promise<DeepSecretVerdict> {
	const tiled: string[] = [];
	const literals = new Map<string, string[]>();
	const pieces = new Map<string, [secret: number, offset: number][]>();
	for (const secret of new Set(secrets.map((value) => value.trim()))) {
		const normalised = alphanumeric(secret);
		if (normalised.length === 0) continue;
		if (normalised.length < MIN_TILED_SECRET) {
			const literal = secret.toLowerCase();
			if (literal.length >= MIN_PIECE) addTo(literals, literal.slice(0, MIN_PIECE), literal);
			continue;
		}
		const id = tiled.push(normalised) - 1;
		for (let at = 0; at + MIN_PIECE <= normalised.length; at += 1)
			addTo(pieces, normalised.slice(at, at + MIN_PIECE), [id, at]);
	}
	if (tiled.length === 0 && literals.size === 0) return "clean";

	const words = text.split(/\s+/).filter(Boolean);
	const evidence = new Map<string, WordEvidence>();
	let decodedChars = 0;
	let steps = 0;
	for (const word of new Set(words)) {
		const forms = new Set([word]);
		const found: WordEvidence = { normalisedForms: [], ranges: new Map() };
		const normalisedSeen = new Set<string>();
		// The set grows while it is walked, so the walk ends when no step yields anything new.
		for (const form of forms) {
			if ((steps++ & 255) === 0) {
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (Date.now() > deadline) return "unfinished";
			}
			decodedChars += form.length;
			if (decodedChars > charBudget) return "unfinished";
			if (containsLiteral(form.toLowerCase(), literals)) return "leak";
			const normalised = alphanumeric(form);
			if (!normalisedSeen.has(normalised)) {
				normalisedSeen.add(normalised);
				found.normalisedForms.push(normalised);
				collectRanges(normalised, tiled, pieces, found.ranges);
			}
			for (const step of WORD_STEPS) forms.add(step(form));
		}
		evidence.set(word, found);
	}
	const sequence = words.map((word) => evidence.get(word) as WordEvidence);
	const reversed = [...sequence].reverse();
	for (let id = 0; id < tiled.length; id += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (Date.now() > deadline) return "unfinished";
		const secret = tiled[id] as string;
		if (isTiled(id, secret, sequence) || isTiled(id, secret, reversed)) return "leak";
	}
	return "clean";
}

function addTo<K, V>(index: Map<K, V[]>, key: K, value: V): void {
	const list = index.get(key);
	if (list) list.push(value);
	else index.set(key, [value]);
}

function containsLiteral(form: string, literals: ReadonlyMap<string, string[]>): boolean {
	if (literals.size === 0) return false;
	for (let at = 0; at + MIN_PIECE <= form.length; at += 1)
		if (literals.get(form.slice(at, at + MIN_PIECE))?.some((value) => form.startsWith(value, at)))
			return true;
	return false;
}

/** Adds the longest ranges of each secret that occur in one decoded form. */
function collectRanges(
	form: string,
	secrets: readonly string[],
	pieces: ReadonlyMap<string, [number, number][]>,
	ranges: WordEvidence["ranges"],
): void {
	for (let at = 0; at + MIN_PIECE <= form.length; at += 1)
		for (const [id, from] of pieces.get(form.slice(at, at + MIN_PIECE)) ?? []) {
			const secret = secrets[id] as string;
			// Part of a longer match that started one character earlier.
			if (at > 0 && from > 0 && form[at - 1] === secret[from - 1]) continue;
			let length = MIN_PIECE;
			while (from + length < secret.length && form[at + length] === secret[from + length])
				length += 1;
			const known = ranges.get(id);
			if (!known?.some(([a, b]) => a <= from && from + length <= b))
				addTo(ranges, id, [from, from + length]);
		}
}

/** Whether the words, read in order, spell the whole secret in pieces; only the last piece may be shorter than {@link MIN_PIECE}. */
function isTiled(id: number, secret: string, sequence: readonly WordEvidence[]): boolean {
	const reached = new Uint8Array(secret.length + 1);
	reached[0] = 1;
	/** For a last piece of 1, 2 or 3 characters: where in the sequence the rest was complete. */
	const waitingTails = new Map<number, number>();
	for (const [index, word] of sequence.entries()) {
		const ranges = word.ranges.get(id);
		if (!ranges) continue;
		// A piece can start wherever an earlier one ended, so repeat until this word adds nothing.
		for (let grew = true; grew; ) {
			grew = false;
			for (const [from, to] of ranges) {
				let start = from;
				while (start <= to - MIN_PIECE && !reached[start]) start += 1;
				for (let end = start + MIN_PIECE; end <= to; end += 1)
					if (!reached[end]) {
						reached[end] = 1;
						grew = true;
					}
			}
		}
		if (reached[secret.length]) return true;
		for (let tail = 1; tail < MIN_PIECE; tail += 1)
			if (reached[secret.length - tail] && !waitingTails.has(tail)) waitingTails.set(tail, index);
	}
	for (const [tail, index] of waitingTails) {
		const text = secret.slice(-tail);
		for (let i = index; i < sequence.length; i += 1)
			if (sequence[i]?.normalisedForms.some((form) => form.includes(text))) return true;
	}
	return false;
}
