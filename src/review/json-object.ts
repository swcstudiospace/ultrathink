// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Finding the review answer inside a model reply. Reasoning models restate the reply schema, quote
 * code with stray braces, or wrap the answer in prose, so "the first `{...}`" is not reliably the
 * answer. The answer is the last balanced object that parses and carries a numeric `score`; nothing
 * here supplies a score the model did not write.
 */

/** Candidate `{` positions tried per reply, so a brace-heavy reply cannot make extraction quadratic. */
const MAX_CANDIDATES = 1000;

/** Index of the `}` closing the object that opens at `start`, honouring string literals and escapes; -1 when it never closes. */
export function balancedObjectEnd(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i] as string;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * The last balanced object in `text` that parses to an object with a numeric `score`, or undefined.
 * Candidates are tried from the end: the answer comes last, and an unbalanced `{` earlier in the
 * reply (quoted code, a half-written plan) can only fail its own candidate, never hide a later one.
 */
export function lastScoredJsonObject(text: string): string | undefined {
	let tried = 0;
	let start = text.lastIndexOf("{");
	while (start !== -1 && tried++ < MAX_CANDIDATES) {
		const end = balancedObjectEnd(text, start);
		if (end !== -1) {
			const slice = text.slice(start, end + 1);
			try {
				const value: unknown = JSON.parse(slice);
				if (
					typeof value === "object" &&
					value !== null &&
					!Array.isArray(value) &&
					typeof (value as { score?: unknown }).score === "number"
				)
					return slice;
			} catch {
				// Not JSON (a schema placeholder, quoted code): try the previous brace.
			}
		}
		start = start === 0 ? -1 : text.lastIndexOf("{", start - 1);
	}
	return undefined;
}
