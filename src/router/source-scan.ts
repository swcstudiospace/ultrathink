// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pieces of the source scan in `provenance.ts` that read a function's own
 * text. That text comes from whoever supplies the function, so nothing here
 * may backtrack exponentially: in every pattern each character can be consumed
 * in one way only.
 */

/** One step of a member path after its root identifier: `.x`, `[x]` or `?.[x]`, spaced freely. */
export const MEMBER_STEP = String.raw`(?:\s*(?:\?\.\s*)?(?:\.[\w$]+|\[[^\]]+\]))`;

/**
 * Steps between a root identifier and a call: `.x`, `[x]`, and `?.` with an
 * optional name. A `?.[x]` is two steps, so that it reads one way only.
 */
const CALL_PATH_STEP = String.raw`(?:\s*\?\.(?:\s*[\w$]+|\s+\[[^\]]+\]|\s+\.[\w$]+)?|\.[\w$]+|\[[^\]]+\])`;
const SPACED_CALL_PATH_STEP = String.raw`(?:\s*(?:\?\.(?:\s*[\w$]+)?|\.[\w$]+|\[[^\]]+\]))`;

/** A call anywhere in an expression: through a name, an element, or a parenthesis. */
export const CALL_ANYWHERE = new RegExp(
	[
		String.raw`[\w$]+${CALL_PATH_STEP}*\s*(?:\?\.\s*)?(?:\(|${"`"} )`,
		String.raw`\[[^\]]+\]${SPACED_CALL_PATH_STEP}*\s*(?:\?\.\s*)?(?:\(|${"`"})`,
		String.raw`\)+\s*(?:\[[^\]]+\]|\.[\w$]+)*\s*(?:\(|${"`"})`,
	].join("|"),
);

/** Words that may stand before a template literal without calling it. */
const NOT_A_TAG = new Set(
	"await case delete do else in instanceof new of return throw typeof void yield".split(" "),
);

/**
 * Whether `text` calls something through a tagged template: a name, `]` or `)` before an
 * opening backtick. A pattern cannot tell an opening backtick from a closing one, so this
 * reads the text once, stepping over quoted strings, comments, template text and, when
 * `skipRegex` is set, regular expressions.
 */
function hasTaggedTemplate(text: string, skipRegex: boolean): boolean {
	// Braces left open inside each `${` being read, innermost last.
	const holes: number[] = [];
	let inTemplate = false;
	// The name just read, empty after a bracket, and whether a backtick here would call it.
	let word = "";
	let callable = false;
	// Whether the last token was a value, after which a slash divides.
	let value = false;
	for (let at = 0; at < text.length; at += 1) {
		const char = text[at] as string;
		if (inTemplate) {
			if (char === "\\") at += 1;
			else if (char === "`") {
				inTemplate = false;
				value = true;
			} else if (char === "$" && text[at + 1] === "{") {
				holes.push(0);
				inTemplate = false;
				value = false;
				at += 1;
			}
		} else if (char === "`") {
			if (callable && !NOT_A_TAG.has(word)) return true;
			inTemplate = true;
			callable = false;
		} else if (char === "'" || char === '"') {
			for (at += 1; at < text.length && text[at] !== char; at += 1) {
				if (text[at] === "\\") at += 1;
			}
			callable = false;
			value = true;
		} else if (char === "/" && (text[at + 1] === "/" || text[at + 1] === "*")) {
			const close = text[at + 1] === "/" ? "\n" : "*/";
			const end = text.indexOf(close, at + 2);
			if (end < 0) return false;
			at = end + close.length - 1;
		} else if (skipRegex && char === "/" && !value) {
			const end = regexEnd(text, at);
			// With no end on its line the slash was a division after all.
			value = end > at;
			callable = value;
			word = "";
			at = end;
		} else if (/[\w$]/.test(char)) {
			if (!/[\w$]/.test(text[at - 1] ?? "")) word = "";
			word += char;
			callable = true;
			value = !NOT_A_TAG.has(word);
		} else if (char === "]" || char === ")") {
			word = "";
			callable = true;
			value = true;
		} else if ((char === "+" || char === "-") && text[at + 1] === char) {
			// `x++` is still a value and `++x` still waits for one: a slash reads as before.
			at += 1;
			callable = false;
		} else if (!/\s/.test(char)) {
			const depth = holes.at(-1);
			if (depth !== undefined && char === "{") holes[holes.length - 1] = depth + 1;
			else if (depth !== undefined && char === "}") {
				if (depth === 0) {
					holes.pop();
					inTemplate = true;
				} else holes[holes.length - 1] = depth - 1;
			}
			callable = false;
			value = false;
		}
	}
	return false;
}

/** Where the regular expression opened at `from` closes, or `from` when its line has no end to it. */
function regexEnd(text: string, from: number): number {
	let inClass = false;
	for (let at = from + 1; at < text.length && text[at] !== "\n"; at += 1) {
		const char = text[at];
		if (char === "\\") at += 1;
		else if (char === "[") inClass = true;
		else if (char === "]") inClass = false;
		else if (char === "/" && !inClass) return at;
	}
	return from;
}

/**
 * Whether an expression calls something anywhere, tagged templates included. A slash can
 * be read two ways without a parser, so both readings are tried and either one counts.
 */
export const callsAnywhere = (text: string): boolean =>
	CALL_ANYWHERE.test(text) || hasTaggedTemplate(text, false) || hasTaggedTemplate(text, true);

/** An expression that starts with a call through a name. */
export const LEADING_CALL = new RegExp(
	String.raw`^\(?\s*[\w$]+${CALL_PATH_STEP}*\s*(?:\?\.\s*)?(?:\(|${"`"})`,
);

/** A statement that calls a computed member: `receiver.path[key](args`. */
export interface ComputedCall {
	receiver: string;
	/** Source text between the brackets, without the space around it. */
	key: string;
	/** Everything after the opening parenthesis. */
	args: string;
}

const ROOT = /\s*([A-Za-z_$][\w$]*)/y;
const STEP = new RegExp(MEMBER_STEP, "y");
const OPEN_BRACKET = /\s*(?:\?\.\s*)?\[/y;
const CLOSE_AND_CALL = /\s*\]\s*(?:\?\.\s*)?\(/y;

/** Where a sticky pattern that starts at `at` ends, or -1. */
function matchEnd(pattern: RegExp, text: string, at: number): number {
	pattern.lastIndex = at;
	return pattern.test(text) ? pattern.lastIndex : -1;
}

/**
 * Reads a computed key from `start` up to a `]` that is followed by a call.
 *
 * The key is a run of quoted strings and other characters. A `]`, `'` or
 * backtick counts only inside a string, but a `"` may also stand alone, so one
 * text can have many readings. The readings are tried longest unit first;
 * a position that led nowhere is never tried twice, which keeps the scan
 * linear in the number of positions where a regular expression would go
 * through every combination.
 */
function readComputedKey(text: string, start: number): { end: number; args: number } | null {
	const dead = new Set<number>();
	// Each entry is a position and how many of its readings have been tried.
	const path: { at: number; tried: number }[] = [{ at: start, tried: 0 }];
	for (;;) {
		const here = path.at(-1);
		if (here === undefined) return null;
		const reading = here.tried;
		here.tried += 1;
		const char = text[here.at];
		let next = -1;
		if (reading === 0) {
			if (char === "'" || char === '"' || char === "`") {
				const close = text.indexOf(char, here.at + 1);
				if (close >= 0) next = close + 1;
			}
		} else if (reading === 1) {
			if (char !== undefined && char !== "]" && char !== "'" && char !== "`") next = here.at + 1;
		} else {
			// Nothing longer worked: the key may end here, if it has begun.
			if (path.length > 1) {
				const args = matchEnd(CLOSE_AND_CALL, text, here.at);
				if (args >= 0) return { end: here.at, args };
			}
			dead.add(here.at);
			path.pop();
			continue;
		}
		if (next >= 0 && !dead.has(next)) path.push({ at: next, tried: 0 });
	}
}

/** The computed member call that a statement starts with, or null. */
export function leadingComputedCall(statement: string): ComputedCall | null {
	ROOT.lastIndex = 0;
	const root = ROOT.exec(statement);
	if (root === null) return null;
	// The bracket nearest the receiver that reads as a call wins.
	for (let at = ROOT.lastIndex; at >= 0; at = matchEnd(STEP, statement, at)) {
		const inside = matchEnd(OPEN_BRACKET, statement, at);
		if (inside < 0) continue;
		const key = readComputedKey(statement, inside);
		if (key !== null)
			return {
				receiver: root[1] as string,
				key: statement.slice(inside, key.end).trim(),
				args: statement.slice(key.args),
			};
	}
	return null;
}
