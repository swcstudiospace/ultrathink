// SPDX-License-Identifier: AGPL-3.0-or-later
import { isCorrelationId } from "../workflow/correlation.ts";
import { stripXmlInvalid } from "../resilience/limits.ts";
import { ROOT_TAGS } from "../types.ts";

/**
 * Input-size safety cap for the live path, at parity with grammar.ts's
 * `MAX_PARSE_INPUT_LENGTH` (not imported here: grammar.ts imports this
 * module). Oversize input is refused before any scan or `removeOriginal`
 * pass, so an untrusted oversized reply cannot stall the uplift path.
 */
export const MAX_UPLIFT_INPUT_LENGTH = 1_000_000;

const NAME_CHAR_RE = /[\w.-]/;
/** Qualified-name chars for hasElement (F-5): includes ':' so `ns:SCOPE` scans whole. */
const QNAME_CHAR_RE = /[\w:.-]/;
const XML_NS_URI = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS_URI = "http://www.w3.org/2000/xmlns/";
/**
 * Legacy five-child gate (F-4); `CONTEXT` is satisfied by `APP_CONTEXT`. Presence-only by
 * design for extras generally: extra sections are ignored by THIS gate and never substitute
 * for a missing legacy child - except root-level MERGE_GATE/SECRETS/SECURITY_REVIEW
 * (F-5), which are rejected as `root_spawn` here too (any case/namespace, direct root
 * child only), matching grammar.ts, so direct host-gate callers cannot bypass the ban. That says nothing about external hosts (F-7): a downstream gate using
 * strict-equality on the legacy five may reject extras, so the prompt must not present
 * the nine-section form as gate-proof. The stricter nine-child skeleton is enforced
 * only by the grammar validator on canonical spec records (grammar.ts); runUplift
 * also runs that validator live on the sanitised reply, tolerating only the staged
 * OUT_OF_SCOPE/ASSUMPTIONS/AMBIGUITIES skeleton gaps (see run.ts).
 */
const REQUIRED_CHILDREN: readonly (readonly string[])[] = [
	["SYSTEM_ROLE"],
	["CONTEXT", "APP_CONTEXT"],
	["SCOPE"],
	["CONSTRAINTS"],
	["ACCEPTANCE_CRITERIA"],
];

/** The kernel removes NUL, C0 controls but tab/LF/CR and lone surrogates; U+FFFE and U+FFFF are not XML characters either. */
function stripInvalid(value: string): string {
	return stripXmlInvalid(value).replace(/[\ufffe\uffff]/g, "");
}

export function escapeXml(value: string): string {
	return stripInvalid(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * Element-text escape for the uplift payload. In element content only `&`, `<` and `>` are structural, so quotes stay
 * as written and harness framing in the transcript (for example a skill invocation line) keeps its exact wording.
 */
export function escapeXmlText(value: string): string {
	return stripInvalid(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Strips one leading fence line and one trailing fence line by index scans, so hostile whitespace or backticks stay linear. */
export function stripFences(text: string): string {
	let value = text.trim();
	if (value.startsWith("```")) {
		const newline = value.indexOf("\n");
		if (newline !== -1) value = value.slice(newline + 1);
	}
	const last = value.lastIndexOf("\n");
	if (last !== -1 && value.slice(last + 1).trimEnd() === "```") value = value.slice(0, last);
	return value.trim();
}

function matchRootTag(xml: string): string | null {
	const match = xml.trim().match(/^<([A-Za-z_][\w.-]*)\b/);
	return match?.[1] ?? null;
}

export function looksLikeUpliftXml(text: string): boolean {
	return matchRootTag(stripFences(text)) !== null;
}

/** Index and name of the first `<ROOT_TAG` opener (case-insensitive, whole tag name) at or after `start`, or undefined. */
function findRootOpen(text: string, start = 0): { index: number; name: string } | undefined {
	for (let from = text.indexOf("<", start); from !== -1; from = text.indexOf("<", from + 1)) {
		const head = text.slice(from + 1, from + 1 + 16);
		for (const tag of ROOT_TAGS) {
			if (head.slice(0, tag.length).toUpperCase() !== tag) continue;
			if (NAME_CHAR_RE.test(head.charAt(tag.length))) continue;
			return { index: from, name: head.slice(0, tag.length) };
		}
	}
	return undefined;
}

/**
 * Index of the close matching the root opener (case-insensitive whole-qname),
 * counting nested same-name elements, or -1. Inert regions and quoted
 * attribute values are skipped whole, so a `</name>` there never matches;
 * the FIRST matching close wins (single-root seam, F-5) - content after it
 * is judged by the caller, never silently absorbed into `inner`.
 */
function findMatchingClose(text: string, name: string, min: number): number {
	const wanted = name.toUpperCase();
	let depth = 1;
	for (let i = min; i < text.length; ) {
		if (text[i] !== "<") {
			const nextLt = text.indexOf("<", i);
			i = nextLt === -1 ? text.length : nextLt;
			continue;
		}
		if (text.startsWith("<!--", i)) {
			const e = text.indexOf("-->", i + 4);
			if (e === -1) return -1;
			i = e + 3;
			continue;
		}
		if (text.startsWith("<![CDATA[", i)) {
			const e = text.indexOf("]]>", i + 9);
			if (e === -1) return -1;
			i = e + 3;
			continue;
		}
		if (text.startsWith("<?", i)) {
			const e = text.indexOf("?>", i + 2);
			if (e === -1) return -1;
			i = e + 2;
			continue;
		}
		if (text.startsWith("<!", i)) {
			const e = declarationEndAt(text, i);
			if (e === -1) return -1;
			i = e + 1;
			continue;
		}
		const isClose = text[i + 1] === "/" && /[A-Za-z_]/.test(text[i + 2] ?? "");
		const isOpen = !isClose && /[A-Za-z_]/.test(text[i + 1] ?? "");
		if (!isClose && !isOpen) {
			i++;
			continue;
		}
		let e = tagEndAt(text, i);
		if (e === -1) {
			// Malformed tag: retokenise from a nested '<' outside quotes
			// (unless it starts an attribute value), else jump the lenient
			// span as one unit - never rescan its interior char-by-char.
			let quote = "";
			let nested = -1;
			for (let j = i + 1; j < text.length; j++) {
				const ch = text[j]!;
				if (quote) {
					if (ch === quote) quote = "";
				} else if (ch === '"' || ch === "'") quote = ch;
				else if (ch === "<") {
					nested = j;
					break;
				} else if (ch === ">") break;
			}
			if (nested !== -1) {
				let p = nested - 1;
				while (p > i && /[ \t\r\n]/.test(text[p]!)) p--;
				if (text[p] !== "=") {
					i = nested;
					continue;
				}
			}
			e = tagEndAtLenient(text, i);
			if (e === -1) return -1;
		}
		const nameStart = i + 1 + (isClose ? 1 : 0);
		let nameEnd = nameStart;
		while (nameEnd < text.length && QNAME_CHAR_RE.test(text[nameEnd]!)) nameEnd++;
		if (text.slice(nameStart, nameEnd).toUpperCase() === wanted) {
			if (isClose) {
				depth--;
				if (depth === 0) return i;
			} else if (selfClosingSlashAt(text, i, e) === -1) depth++;
		}
		i = e + 1;
	}
	return -1;
}

/**
 * True when `tail` (text after the matching root close) carries any element
 * (open, close or self-closing, any name) outside inert regions - i.e. a
 * second root/document element (F-5). Plain trailing prose is not an
 * element and stays droppable, preserving the pre-existing contract. An
 * unterminated inert region swallows the rest of the tail as inert text,
 * so it is likewise not an element (F-8): bare replies ending in one drop
 * as trailing prose instead of rejecting as second_root.
 */
function hasElementAfterClose(tail: string): boolean {
	for (let i = 0; i < tail.length; ) {
		const lt = tail.indexOf("<", i);
		if (lt === -1) return false;
		i = lt;
		if (tail.startsWith("<!--", i)) {
			const e = tail.indexOf("-->", i + 4);
			if (e === -1) return false;
			i = e + 3;
			continue;
		}
		if (tail.startsWith("<![CDATA[", i)) {
			const e = tail.indexOf("]]>", i + 9);
			if (e === -1) return false;
			i = e + 3;
			continue;
		}
		if (tail.startsWith("<?", i)) {
			const e = tail.indexOf("?>", i + 2);
			if (e === -1) return false;
			i = e + 2;
			continue;
		}
		if (tail.startsWith("<!", i)) {
			const e = declarationEndAt(tail, i);
			if (e === -1) return false;
			i = e + 1;
			continue;
		}
		const isClose = tail[i + 1] === "/" && /[A-Za-z_]/.test(tail[i + 2] ?? "");
		const isOpen = !isClose && /[A-Za-z_]/.test(tail[i + 1] ?? "");
		if (isClose || isOpen) return true;
		i++;
	}
	return false;
}

/**
 * Uppercase raw qnames of the top-level elements after the first uplift
 * root's matching close (staged-tail seam, F-5): inert regions are skipped
 * whole and quoted attribute values never tokenise, a stray close at tail
 * depth counts as an element, and an unterminated inert region ends the
 * scan: at tail top level the tags collected so far stand (droppable
 * trailing prose, parity with hasElementAfterClose). A well-formed tag
 * records only when its element closes (a self-closing tag records at
 * once), so prose placeholders such as `<stage>` in a markdown-rendered
 * staged tail never count as elements; an element still open at the end
 * of the scan yields a "" sentinel only when its name is reserved staged
 * vocabulary (an allowed sibling or a spawn tag) or its opener was
 * malformed, so reserved names fail closed while generic unclosed prose
 * opens stay droppable. Null when no closed uplift root precedes the tail.
 */
export function trailingStagedSiblingTags(raw: string): string[] | null {
	const stripped = stripFences(stripInvalid(raw));
	const root = findRootOpen(stripped);
	if (!root) return null;
	let openEnd = tagEndAt(stripped, root.index);
	if (openEnd === -1) openEnd = tagEndAtLenient(stripped, root.index);
	if (openEnd === -1) return null;
	if (selfClosingSlashAt(stripped, root.index, openEnd) !== -1) return null;
	const close = findMatchingClose(stripped, root.name, openEnd + 1);
	if (close === -1) return null;
	const tail = stripped.slice(stripped.indexOf(">", close) + 1);
	const tags: string[] = [];
	const stack: Array<{
		name: string;
		malformed: boolean;
		recordOnClose: boolean;
		spawnUnder?: boolean;
	}> = [];
	const TAIL_SPAWN = new Set(["MERGE_GATE", "SECRETS", "SECURITY_REVIEW"]);
	const isAllowedSibling = (qname: string): boolean =>
		["GRAPH_OF_THOUGHT", "ISSUES"].includes(qname.split(":").pop() ?? "");
	const isReservedTailName = (qname: string): boolean =>
		isAllowedSibling(qname) || qname.split(":").some((part) => TAIL_SPAWN.has(part));
	for (let i = 0; i < tail.length; ) {
		if (tail[i] !== "<") {
			const nextLt = tail.indexOf("<", i);
			i = nextLt === -1 ? tail.length : nextLt;
			continue;
		}
		if (tail.startsWith("<!--", i) || tail.startsWith("<![CDATA[", i) || tail.startsWith("<?", i)) {
			const endMark = tail.startsWith("<!--", i)
				? "-->"
				: tail.startsWith("<![CDATA[", i)
					? "]]>"
					: "?>";
			const from = tail.startsWith("<![CDATA[", i)
				? i + 9
				: tail.startsWith("<!--", i)
					? i + 4
					: i + 2;
			const e = tail.indexOf(endMark, from);
			if (e === -1) {
				// F-7: unterminated inert tail is droppable prose (parity with
				// hasElementAfterClose), never a ""/second_root sentinel.
				break;
			}
			i = e + endMark.length;
			continue;
		}
		if (tail.startsWith("<!", i)) {
			const e = declarationEndAt(tail, i);
			if (e === -1) {
				// F-7: unterminated declaration tail is inert/droppable too.
				break;
			}
			i = e + 1;
			continue;
		}
		const isClose = tail[i + 1] === "/" && /[A-Za-z_]/.test(tail[i + 2] ?? "");
		const isOpen = !isClose && /[A-Za-z_]/.test(tail[i + 1] ?? "");
		if (!isClose && !isOpen) {
			i++;
			continue;
		}
		const e = tagEndAt(tail, i);
		const nameStart = i + 1 + (isClose ? 1 : 0);
		let nameEnd = nameStart;
		while (nameEnd < tail.length && QNAME_CHAR_RE.test(tail[nameEnd]!)) nameEnd++;
		const qname = tail.slice(nameStart, nameEnd).toUpperCase();
		const isSpawn = qname.split(":").some((part) => TAIL_SPAWN.has(part));
		if (e === -1) {
			// F-6: malformed/unterminated tag fails closed; never the lenient
			// span, which swallows a nested '<' tag as attribute text (so a
			// smuggled MERGE_GATE sibling was never classified). Rescan past
			// this '<' so the nested tag is still classified.
			// F-8: a malformed TOP-LEVEL opener is itself the first trailing
			// element: record its qname and push it, so a rescanned nested
			// spawn stays nested under it (second_root) instead of being
			// rescanned at depth 0 and misclassified root_spawn.
			if (!isClose && stack.length === 0 && qname) {
				tags.push(qname);
				stack.push({ name: qname, malformed: true, recordOnClose: false });
				i++;
				continue;
			}
			tags.push("");
			// F-5: a malformed nested spawn counts only at tail top level or
			// inside an allowed sibling, never under a disallowed element
			// (that element itself is the second_root verdict).
			if (isSpawn && qname && (stack.length === 0 || isAllowedSibling(stack[0]!.name)))
				tags.push(qname);
			i++;
			continue;
		}
		if (isClose) {
			if (stack.length === 0) {
				// F-7: a stray allowed-name close is malformed, not a sibling.
				if (qname)
					tags.push(
						["GRAPH_OF_THOUGHT", "ISSUES"].includes(qname.split(":").pop() ?? "") ? "" : qname,
					);
			} else {
				const top = stack.length - 1;
				let wellFormed = false;
				for (let s = stack.length - 1; s >= 0; s--) {
					const entry = stack.pop()!;
					if (entry.name === qname) {
						wellFormed = s === top;
						if (wellFormed && entry.recordOnClose) tags.push(entry.name);
						break;
					}
				}
				if (!wellFormed) tags.push("");
			}
		} else {
			// F-5/F-7: spawn tags nested inside an allowed sibling still
			// classify; nested under any other trailing element they do not
			// (that element is itself the second_root verdict). Recording
			// waits for the matching close so an unclosed prose opener
			// never counts as an element; a self-closing tag is balanced
			// at once and records immediately.
			const recordOnClose =
				stack.length === 0 || (isSpawn && qname !== "" && isAllowedSibling(stack[0]!.name));
			// F-12/F-14: a spawn tag nested under an unclosed generic opener is never
			// recorded, so mark the opener; the end-of-scan check fails it closed.
			if (isSpawn && qname !== "" && stack.length > 0 && !recordOnClose) {
				stack[0]!.spawnUnder = true;
			}
			if (selfClosingSlashAt(tail, i, e) === -1) {
				stack.push({ name: qname, malformed: false, recordOnClose });
			} else if (recordOnClose && qname) {
				tags.push(qname);
			}
		}
		i = e + 1;
	}
	// F-7: an unclosed allowed sibling is malformed, never allowed. Generic
	// unclosed prose opens stay droppable unless a spawn tag is nested under one
	// (F-12/F-14): that spawn is never recorded, so the opener fails closed.
	if (
		stack.some((entry) => entry.malformed || entry.spawnUnder || isReservedTailName(entry.name))
	) {
		tags.push("");
	}
	return tags;
}

/**
 * Valid XML 1.0 character range, mirroring grammar.ts `isValidXmlCode`:
 * rejects NUL, C0 controls (except tab/LF/CR), surrogates and FFFE/FFFF.
 */
export function isValidXmlCode(code: number): boolean {
	return (
		code === 0x9 ||
		code === 0xa ||
		code === 0xd ||
		(code >= 0x20 && code <= 0xd7ff) ||
		(code >= 0xe000 && code <= 0xfffd) ||
		(code >= 0x10000 && code <= 0x10ffff)
	);
}

/**
 * Decode an attribute value exactly as grammar.ts `normalizeAttrValue`/
 * `decodeEntities` do (F-5 parity): literal TAB/LF/CR first become a space
 * (CRLF one space), so a literal tab never equals a `&#9;` reference;
 * predefined entities and in-range numeric references decode, while
 * invalid references (`&#0;`, controls, surrogates) stay unexpanded text.
 * Duplicated here because grammar.ts imports this module (no cycle).
 */
function decodeEntities(raw: string): string {
	return raw.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
		if (body === "amp") return "&";
		if (body === "lt") return "<";
		if (body === "gt") return ">";
		if (body === "quot") return '"';
		if (body === "apos") return "'";
		const code =
			body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
		return Number.isFinite(code) && isValidXmlCode(code) ? String.fromCodePoint(code) : entity;
	});
}

/** Shared with grammar.ts (F-5): attribute-value normalisation, then entity decode. */
export function normalizeAttrValue(raw: string): string {
	return decodeEntities(raw.replace(/\r\n|\r/g, "\n").replace(/[\t\n]/g, " "));
}

function decodeAttrValue(raw: string): string {
	return normalizeAttrValue(raw);
}

const ATTR_NAME_AT_RE = /[A-Za-z_][\w:.-]*/y;
/**
 * Namespace bindings declared on one tag (`inner` = text between tag name and `>`, quote-aware):
 * key "" for the default `xmlns`, the prefix for `xmlns:prefix`; last duplicate wins, as in grammar.ts.
 */
function parseNamespaceBindings(inner: string): Map<string, string> {
	const bindings = new Map<string, string>();
	const skipWs = (at: number): number => {
		while (at < inner.length && /[ \t\r\n]/.test(inner[at]!)) at++;
		return at;
	};
	let i = 0;
	while (i < inner.length) {
		i = skipWs(i);
		if (i >= inner.length) break;
		ATTR_NAME_AT_RE.lastIndex = i;
		const m = ATTR_NAME_AT_RE.exec(inner);
		if (!m) {
			i++;
			continue;
		}
		const name = m[0];
		i = skipWs(i + name.length);
		let value: string | undefined;
		if (inner[i] === "=") {
			i = skipWs(i + 1);
			const q = inner[i];
			if (q === '"' || q === "'") {
				const e = inner.indexOf(q, i + 1);
				value = decodeAttrValue(e === -1 ? inner.slice(i + 1) : inner.slice(i + 1, e));
				i = e === -1 ? inner.length : e + 1;
			} else {
				const start = i;
				while (i < inner.length && !/[ \t\r\n]/.test(inner[i]!)) i++;
				// Unquoted value at the tag end absorbs a trailing self-close `/`
				// (`xmlns:ns=urn:x/>`, `xmlns:ns=urn:x/ >`): that slash is markup,
				// not part of the URI. A `/` with a following attribute, or inside
				// the value (`urn:x/y`), stays in the value.
				const raw = inner.slice(start, i);
				const atTagEnd = inner.slice(i).trim() === "";
				value = decodeAttrValue(atTagEnd && raw.endsWith("/") ? raw.slice(0, -1) : raw);
			}
		}
		if (value === undefined) continue;
		if (name === "xmlns") bindings.set("", value);
		else if (name.startsWith("xmlns:")) {
			const prefix = name.slice("xmlns:".length);
			if (prefix.length > 0 && !prefix.includes(":")) bindings.set(prefix, value);
		}
	}
	return bindings;
}

/**
 * Context-aware element presence (F-7): scans tags as units - comments, CDATA,
 * PIs and declarations are skipped whole, and a quoted attribute value is jumped
 * quote-aware via tagEndAt - so a required tag appearing only inside one of
 * those inert regions never satisfies the gate, matching a conforming XML
 * consumer (and the strict grammar parser) instead of the old lowercased
 * substring search. Case-sensitive whole-qname match (exact uppercase wanted
 * name and exact close qname; a mixed-case close such as `<SCOPE>x</scope>`
 * is not credited here - grammar parity; case-insensitive credit exists only
 * via the separate legacyHasElement union in legacy presence mode); a non-self-closing
 * opener must be followed by its close tag, as before. A self-closing direct
 * child counts as present (F-4): grammar.ts's skeleton likewise counts
 * presence regardless of self-closing: its only empty-section exception
 * (RESEARCH AMBIGUITIES, P-R1) is grammar-only and does not apply here. Only a DIRECT child
 * of the root counts (F-6): a required tag nested inside a wrapper element
 * does not satisfy the gate, matching downstream direct-child consumers.
 * One pass collects every wanted name; a direct child counts only when its
 * expanded namespace equals the root's (child's own binding wins, else the
 * root's; unprefixed uses the default binding) - an unbound prefix, an empty
 * prefix binding, or a foreign URI never counts, as in grammar.ts (F-5).
 * openCounts makes unmatched closes O(1); matched-close scans pop what they
 * scan, so the pass is linear (F-6), like grammar.ts parseSpec.
 */
export interface CheckUpliftXmlOptions {
	/**
	 * "strict" (default): direct root child only, root-namespace only,
	 * case-sensitive, inert-region aware; a non-self-closing opener counts
	 * only when its matching close arrives. "legacy": a migration shim for
	 * direct checkUpliftXml callers only (sanitizeUpliftXml always forces
	 * strict; runUplift never passes it - its seam stays strict, see run.ts) - NOT a reproduction of the pre-tightening
	 * contract, whose hasElement likewise required a following close: it
	 * unions strict credit with case-insensitive whole-qname local match at
	 * any depth/namespace, where an opener alone credits, but it is
	 * tag-aware: inert regions (comments/CDATA/PIs/declarations) and quoted
	 * attribute values are skipped whole and never credit
	 * (legacyHasElement) (F-7).
	 */
	presence?: "strict" | "legacy";
	/**
	 * Root-spawn rejection (F-5) is on by default in both presence modes.
	 * `allowRootSpawn: true` opts out at this seam for direct checkUpliftXml
	 * callers only (sanitizeUpliftXml always forces it off); runUplift always passes
	 * `allowRootSpawn: false` (also under its advisory grammar gate), so live
	 * replies never opt out here.
	 */
	allowRootSpawn?: boolean;
}

/** Root-spawn tags (F-5, parity with grammar.ts ROOT_SPAWN_TAGS): never direct root children. */
const ROOT_SPAWN_TAGS = new Set(["MERGE_GATE", "SECRETS", "SECURITY_REVIEW"]);

/**
 * True when `inner` (root content) carries a MERGE_GATE/SECRETS/SECURITY_REVIEW
 * element as a DIRECT root child - any case/namespace (prefix stripped), open or
 * self-closing. Inert regions (comment/CDATA/PI/declaration) and quoted attribute
 * values are skipped whole, and nested occurrences do not count.
 */
function hasRootSpawnChild(inner: string): boolean {
	// F-4 round-2: pop-through stack like hasElement/grammar.ts, not a depth
	// counter: `</WRAP>` closes <WRAP><INNER> through both frames, so a
	// following MERGE_GATE is a root child (a counter would leave depth 1).
	const openStack: string[] = [];
	const openCounts = new Map<string, number>();
	// F-7/F-5: a mismatched (non-top) or unmatched close is malformed in
	// grammar.ts (which pops through a matched close and reports the
	// intervening unclosed frames, and reports unmatched closes outright).
	// Mirror that here: once malformed is set, any spawn is fail-closed
	// (returned as a spawn) and an earlier nested spawn seals the verdict,
	// so a malformed document grammar.ts would reject in enforce mode is
	// not accepted by direct strict seam callers merely because the spawn
	// stayed nested under a wrapper the mismatched close popped through.
	// A malformed subtree carrying no spawn stays tolerated (see the
	// linear junk-subtree test), matching the documented seam tolerance.
	let malformed = false;
	let seenSpawn = false;
	for (let i = 0; i < inner.length; ) {
		if (inner[i] !== "<") {
			const nextLt = inner.indexOf("<", i);
			i = nextLt === -1 ? inner.length : nextLt;
			continue;
		}
		// F-10: unterminated inert region proves no spawn; stop scanning
		// (grammar parse will report malformed) instead of misclassifying.
		if (inner.startsWith("<!--", i)) {
			const e = inner.indexOf("-->", i + 4);
			if (e === -1) break;
			i = e + 3;
			continue;
		}
		if (inner.startsWith("<![CDATA[", i)) {
			const e = inner.indexOf("]]>", i + 9);
			if (e === -1) break;
			i = e + 3;
			continue;
		}
		if (inner.startsWith("<?", i)) {
			const e = inner.indexOf("?>", i + 2);
			if (e === -1) break;
			i = e + 2;
			continue;
		}
		if (inner.startsWith("<!", i)) {
			const e = declarationEndAt(inner, i);
			if (e === -1) break;
			i = e + 1;
			continue;
		}
		const isClose = inner[i + 1] === "/" && /[A-Za-z_]/.test(inner[i + 2] ?? "");
		const isOpen = !isClose && /[A-Za-z_]/.test(inner[i + 1] ?? "");
		if (!isClose && !isOpen) {
			i++;
			continue;
		}
		const e = tagEndAt(inner, i);
		if (e === -1) {
			// F-5 round-3: fail closed on a malformed tag instead of jumping
			// its lenient span (which hid a nested <MERGE_GATE> opener) or
			// returning false on an unterminated quote. A spawn-named opener
			// at root counts; otherwise re-tokenise from the nested '<'
			// outside quotes (grammar.ts parity), else fail closed.
			// F-7: a malformed tag is malformed here too (grammar.ts reports
			// it and pops through), so a spawn rescanned from inside it is
			// fail-closed at any depth, not only at the root.
			malformed = true;
			if (!isClose) {
				const ns = i + 1;
				let ne = ns;
				while (ne < inner.length && QNAME_CHAR_RE.test(inner[ne]!)) ne++;
				if (
					inner
						.slice(ns, ne)
						.split(":")
						.some((p) => ROOT_SPAWN_TAGS.has(p.toUpperCase()))
				)
					return true;
			}
			let quote = "";
			let nested = -1;
			let stopAtGt = false;
			for (let j = i + 1; j < inner.length; j++) {
				const ch = inner[j]!;
				if (quote) {
					if (ch === quote) quote = "";
				} else if (ch === '"' || ch === "'") quote = ch;
				else if (ch === "<") {
					nested = j;
					break;
				} else if (ch === ">") {
					stopAtGt = true;
					break;
				}
			}
			if (nested === -1 && stopAtGt) {
				// F-8: a '>' ended the malformed tag before any nested '<';
				// keep scanning so later sibling spawns still fail closed
				// (malformed is already set) instead of abandoning the check.
				i++;
				continue;
			}
			if (nested === -1) {
				if (quote === "") return seenSpawn;
				// F-8: unterminated quote to inner EOF - later '<' tokens exist
				// only inside the quote. Scan them once (linear) so a spawn
				// opener there fails closed instead of being abandoned.
				for (let at = inner.indexOf("<", i + 1); at !== -1; at = inner.indexOf("<", at + 1)) {
					if (!/[A-Za-z_]/.test(inner[at + 1] ?? "")) continue;
					let ne = at + 1;
					while (ne < inner.length && QNAME_CHAR_RE.test(inner[ne]!)) ne++;
					if (
						inner
							.slice(at + 1, ne)
							.split(":")
							.some((p) => ROOT_SPAWN_TAGS.has(p.toUpperCase()))
					)
						return true;
				}
				return seenSpawn;
			}
			i = nested;
			continue;
		}
		const nameStart = i + 1 + (isClose ? 1 : 0);
		let nameEnd = nameStart;
		while (nameEnd < inner.length && QNAME_CHAR_RE.test(inner[nameEnd]!)) nameEnd++;
		const rawName = inner.slice(nameStart, nameEnd);
		const qparts = rawName.split(":");
		// F-5 round-3: any colon segment matching a spawn tag counts, including
		// multi-colon names (<a:b:MERGE_GATE>) whose localUpper was "" before.
		const spawnName = qparts.some((p) => ROOT_SPAWN_TAGS.has(p.toUpperCase()));
		const qnameUpper = rawName.toUpperCase();
		if (isClose) {
			if ((openCounts.get(qnameUpper) ?? 0) > 0) {
				if (openStack[openStack.length - 1] !== qnameUpper) {
					malformed = true;
					if (seenSpawn) return true;
				}
				for (let s = openStack.length - 1; s >= 0; s--) {
					const frame = openStack[s]!;
					const c = (openCounts.get(frame) ?? 1) - 1;
					if (c <= 0) openCounts.delete(frame);
					else openCounts.set(frame, c);
					openStack.pop();
					if (frame === qnameUpper) break;
				}
			} else {
				malformed = true;
				if (seenSpawn) return true;
			}
		} else {
			if (spawnName) {
				if (malformed || openStack.length === 0) return true;
				seenSpawn = true;
			}
			if (selfClosingSlashAt(inner, i, e) === -1) {
				openStack.push(qnameUpper);
				openCounts.set(qnameUpper, (openCounts.get(qnameUpper) ?? 0) + 1);
			}
		}
		i = e + 1;
	}
	return false;
}

/**
 * Legacy presence (F-7/F-9 migration shim for direct checkUpliftXml callers
 * only; runUplift never uses it): case-insensitive whole-qname local match,
 * any depth/namespace, but tag-aware: inert regions and quoted attribute
 * values are skipped whole, so comment/PI/CDATA/attribute text never credits.
 */
function legacyHasElement(inner: string, wantedNames: ReadonlySet<string>): Set<string> {
	const found = new Set<string>();
	const wantedLower = new Set([...wantedNames].map((n) => n.toLowerCase()));
	for (let i = 0; i < inner.length; ) {
		if (inner[i] !== "<") {
			const n = inner.indexOf("<", i);
			i = n === -1 ? inner.length : n;
			continue;
		}
		if (inner.startsWith("<!--", i)) {
			const e = inner.indexOf("-->", i + 4);
			i = e === -1 ? inner.length : e + 3;
			continue;
		}
		if (inner.startsWith("<![CDATA[", i)) {
			const e = inner.indexOf("]]>", i + 9);
			i = e === -1 ? inner.length : e + 3;
			continue;
		}
		if (inner.startsWith("<?", i)) {
			const e = inner.indexOf("?>", i + 2);
			i = e === -1 ? inner.length : e + 2;
			continue;
		}
		if (inner.startsWith("<!", i)) {
			const e = declarationEndAt(inner, i);
			i = e === -1 ? inner.length : e + 1;
			continue;
		}
		const isClose = inner[i + 1] === "/" && /[A-Za-z_]/.test(inner[i + 2] ?? "");
		const isOpen = !isClose && /[A-Za-z_]/.test(inner[i + 1] ?? "");
		if (!isClose && !isOpen) {
			i++;
			continue;
		}
		const e = tagEndAt(inner, i);
		if (e === -1) {
			const le = tagEndAtLenient(inner, i);
			i = le === -1 ? inner.length : le + 1;
			continue;
		}
		const ns = i + 1 + (isClose ? 1 : 0);
		let ne = ns;
		while (ne < inner.length && QNAME_CHAR_RE.test(inner[ne]!)) ne++;
		const local = inner.slice(ns, ne).split(":").pop()!.toLowerCase();
		if (!isClose && wantedLower.has(local)) {
			for (const w of wantedNames) if (w.toLowerCase() === local) found.add(w);
		}
		i = e + 1;
	}
	return found;
}

function hasElement(
	inner: string,
	wantedNames: ReadonlySet<string>,
	rootNs: { uri: string; prefixes: Map<string, string> },
): Set<string> {
	const found = new Set<string>();
	// F-8: a close matching a non-top frame is malformed (grammar.ts rejects
	// it); poison further credit instead of popping intervening frames.
	let broken = false;
	const openStack: {
		name: string;
		local: string;
		wanted: string | null;
	}[] = [];
	const openCounts = new Map<string, number>();
	// F-7: pending-direct state is per stack frame, cleared on pop: a direct
	// frame counts only when ITS OWN close arrives (even interleaved,
	// <SCOPE><B></SCOPE></B>); a stray/nested close with the same name, or a
	// close after the frame was popped by a mismatched ancestor, never does.
	for (let i = 0; i < inner.length; ) {
		if (inner[i] !== "<") {
			const nextLt = inner.indexOf("<", i);
			i = nextLt === -1 ? inner.length : nextLt;
			continue;
		}
		if (inner.startsWith("<!--", i)) {
			const e = inner.indexOf("-->", i + 4);
			if (e === -1) break;
			i = e + 3;
		} else if (inner.startsWith("<![CDATA[", i)) {
			const e = inner.indexOf("]]>", i + 9);
			if (e === -1) break;
			i = e + 3;
		} else if (inner.startsWith("<?", i)) {
			const e = inner.indexOf("?>", i + 2);
			if (e === -1) break;
			i = e + 2;
		} else if (inner.startsWith("<!", i)) {
			// Declaration: skip quote/bracket-aware (internal subset as a unit,
			// comments/CDATA/PIs inside it skipped), never scanning its content.
			let j = i + 2;
			let bracket = 0;
			let quote = "";
			while (j < inner.length) {
				if (quote) {
					if (inner[j] === quote) quote = "";
					j++;
				} else if (inner.startsWith("<!--", j)) {
					const e = inner.indexOf("-->", j + 4);
					if (e === -1) {
						j = inner.length;
						break;
					}
					j = e + 3;
				} else if (inner.startsWith("<![CDATA[", j)) {
					const e = inner.indexOf("]]>", j + 9);
					if (e === -1) {
						j = inner.length;
						break;
					}
					j = e + 3;
				} else if (inner.startsWith("<?", j)) {
					const e = inner.indexOf("?>", j + 2);
					if (e === -1) {
						j = inner.length;
						break;
					}
					j = e + 2;
				} else if (inner[j] === '"' || inner[j] === "'") {
					quote = inner[j]!;
					j++;
				} else if (inner[j] === "[") {
					bracket++;
					j++;
				} else if (inner[j] === "]") {
					if (bracket > 0) bracket--;
					j++;
				} else if (inner[j] === ">" && bracket === 0) break;
				else j++;
			}
			i = j < inner.length ? j + 1 : inner.length;
		} else {
			const isClose = inner[i + 1] === "/" && /[A-Za-z_]/.test(inner[i + 2] ?? "");
			const isOpen = !isClose && /[A-Za-z_]/.test(inner[i + 1] ?? "");
			if (!isClose && !isOpen) {
				i++;
				continue;
			}
			const e0 = tagEndAt(inner, i);
			if (e0 === -1) {
				// F-5: malformed tag (nested '<' outside quotes / unterminated quote).
				// Jump it as ONE unit leniently, never rescan its interior char-by-char:
				// inert quoted/attribute '<' content must not tokenise as elements.
				// Unterminated quote => fail closed (break), counting nothing further.
				const le = tagEndAtLenient(inner, i);
				if (le === -1) break;
				i = le + 1;
				continue;
			}
			const e = e0;
			const nameStart = i + 1 + (isClose ? 1 : 0);
			let nameEnd = nameStart;
			while (nameEnd < inner.length && QNAME_CHAR_RE.test(inner[nameEnd]!)) nameEnd++;
			const rawName = inner.slice(nameStart, nameEnd);
			// F-5: local-name match only with a valid QName (at most one colon,
			// non-empty parts); the namespace check below decides eligibility.
			const qparts = rawName.split(":");
			const validQname = qparts.length <= 2 && qparts.every((p) => p.length > 0);
			const localName = validQname ? qparts[qparts.length - 1]! : "";
			const localUpper = localName;
			// F-5: close matching is qname-exact and case-sensitive (whole raw
			// qname, as written), never local-only: a same-local close under a different
			// prefix/namespace cannot pop or credit this frame, matching grammar.ts.
			const qnameUpper = rawName;
			if (isClose) {
				if ((openCounts.get(qnameUpper) ?? 0) > 0) {
					const top = openStack[openStack.length - 1]!;
					if (top.name === qnameUpper) {
						openStack.pop();
						const c = (openCounts.get(qnameUpper) ?? 1) - 1;
						if (c <= 0) openCounts.delete(qnameUpper);
						else openCounts.set(qnameUpper, c);
						if (!broken) {
							if (top.wanted !== null) found.add(top.wanted);
							if (found.size === wantedNames.size) return found;
						}
						// F-7: only this frame's own close credits it (per-frame
						// pending): a nested same-qname frame has wanted=null, so
						// its close never satisfies an enclosing direct child, and
						// enclosing same-qname frames stay open for their own
						// close (`<SCOPE><SCOPE>s</SCOPE></SCOPE>` credits the outer
						// SCOPE, as in grammar.ts's tree). An unclosed outer frame
						// keeps following elements nested under it, not root
						// children - no recovery credit for a malformed document.
					} else {
						// F-8: interleaved/mismatched close - pop through the
						// matched frame WITHOUT crediting it or intervening
						// frames (grammar.ts: element not closed), and poison
						// (`broken`) credit until the stack next reaches root.
						broken = true;
						for (let s = openStack.length - 1; s >= 0; s--) {
							const frame = openStack[s]!;
							const n = frame.name;
							const c = (openCounts.get(n) ?? 1) - 1;
							if (c <= 0) openCounts.delete(n);
							else openCounts.set(n, c);
							openStack.pop();
							if (n === qnameUpper) break;
						}
					}
				} else {
					// F-6: a close matching the innermost open frame only
					// case-insensitively (e.g. `</scope>` for `<SCOPE>`) pops
					// that frame WITHOUT crediting it (strict exact-case
					// credit), and does not poison following siblings: the
					// frame is closed, just malformed, so later well-formed
					// root children still credit on their own closes.
					const topFrame = openStack[openStack.length - 1];
					if (topFrame && topFrame.name.toUpperCase() === qnameUpper.toUpperCase()) {
						openStack.pop();
						const c = (openCounts.get(topFrame.name) ?? 1) - 1;
						if (c <= 0) openCounts.delete(topFrame.name);
						else openCounts.set(topFrame.name, c);
					} else {
						// F-9: a close matching no open frame is malformed, but the
						// open frames STAY (grammar.ts/hasRootSpawnChild pop-through
						// parity): following elements remain nested under an unclosed
						// wrapper (e.g. `<WRAP></B><SCOPE>`) and never credit as direct
						// root children. Poison credit until the stack drains.
						broken = true;
					}
				}
				// F-9: poisoning is scoped to the affected subtree: reaching
				// root level (stack empty) ends it, so later well-formed root
				// siblings may credit again.
				if (openStack.length === 0) broken = false;
			} else {
				let wanted: string | null = null;
				if (validQname && wantedNames.has(localUpper)) {
					const own = parseNamespaceBindings(inner.slice(nameEnd, e));
					if (openStack.length === 0) {
						let uri: string | undefined;
						if (qparts.length === 2) {
							const prefix = qparts[0]!;
							uri =
								prefix === "xml"
									? XML_NS_URI
									: prefix === "xmlns"
										? XMLNS_NS_URI
										: (own.get(prefix) ?? rootNs.prefixes.get(prefix));
							if (uri === "") uri = undefined;
						} else {
							uri = own.get("") ?? rootNs.uri;
						}
						if (uri !== undefined && uri === rootNs.uri) wanted = localUpper;
					}
				}
				if (selfClosingSlashAt(inner, i, e) !== -1) {
					// F-6: a self-closing direct child is present (grammar skeleton
					// counts presence regardless of self-closing); credit it now.
					if (!broken) {
						if (wanted !== null) found.add(wanted);
						if (found.size === wantedNames.size) return found;
					}
				} else {
					openStack.push({ name: qnameUpper, local: localUpper, wanted });
					openCounts.set(qnameUpper, (openCounts.get(qnameUpper) ?? 0) + 1);
				}
			}
			i = e + 1;
		}
	}
	return found;
}

/** Quote-aware end (`>` index) of the tag starting at `start`, or -1 (unclosed, or a nested `<` outside quotes). */
function tagEndAt(xml: string, start: number): number {
	let quote = "";
	for (let i = start + 1; i < xml.length; i++) {
		const ch = xml[i]!;
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "<") return -1;
		else if (ch === ">") return i;
	}
	return -1;
}

/**
 * Lenient quote-aware tag end ignoring a nested `<` (F-4): only used to strip a
 * model-written ORIGINAL whose (invalid-XML) attribute contains `<`, so it is
 * removed instead of surviving beside the code-owned ORIGINAL, and as a legacy
 * root-open fallback. Never used to certify strict validity.
 */
function tagEndAtLenient(xml: string, start: number): number {
	let quote = "";
	for (let i = start + 1; i < xml.length; i++) {
		const ch = xml[i]!;
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ">") return i;
	}
	return -1;
}

/** Index of the trailing self-closing `/` before the `>` at `openEnd`, or -1. Quote-aware
 * (F-7/F-8): a `/` inside a quoted attribute value (`data-x="a/"`) never counts, whitespace
 * before `>` (`data-x="a/" />`) still detects the real slash, and any other char resets it. */
function selfClosingSlashAt(xml: string, start: number, openEnd: number): number {
	let quote = "";
	let slash = -1;
	for (let i = start + 1; i < openEnd; i++) {
		const ch = xml[i]!;
		if (quote) {
			if (ch === quote) quote = "";
			slash = -1;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			slash = -1;
		} else if (ch === "/") slash = i;
		else if (!/[ \t\r\n]/.test(ch)) slash = -1;
	}
	return slash;
}

/** Bracket-aware end (`>` index) of a `<!` declaration, or -1: internal subsets,
 * comments/CDATA/PIs and quoted spans inside it are skipped as units. */
function declarationEndAt(xml: string, start: number): number {
	let j = start + 2;
	let bracket = 0;
	let quote = "";
	while (j < xml.length) {
		if (quote) {
			if (xml[j] === quote) quote = "";
			j++;
		} else if (xml.startsWith("<!--", j)) {
			const e = xml.indexOf("-->", j + 4);
			if (e === -1) return -1;
			j = e + 3;
		} else if (xml.startsWith("<![CDATA[", j)) {
			const e = xml.indexOf("]]>", j + 9);
			if (e === -1) return -1;
			j = e + 3;
		} else if (xml.startsWith("<?", j)) {
			const e = xml.indexOf("?>", j + 2);
			if (e === -1) return -1;
			j = e + 2;
		} else if (xml[j] === '"' || xml[j] === "'") {
			quote = xml[j]!;
			j++;
		} else if (xml[j] === "[") {
			bracket++;
			j++;
		} else if (xml[j] === "]") {
			if (bracket > 0) bracket--;
			j++;
		} else if (xml[j] === ">" && bracket === 0) return j;
		else j++;
	}
	return -1;
}

/**
 * Remove every genuine unprefixed `corr` attribute from a root open tag's
 * attribute text, quote-aware: `corr=` inside a quoted value is text and is
 * preserved verbatim, as is a prefixed `ns:corr` from another vocabulary
 * (exact-name match only, F-5). Code-owned stamp: model `corr` is never adopted, with
 * or without a caller id (F-5); minting, when valid, happens separately.
 */
function stripCorrAttributes(inner: string): string {
	const skipWs = (at: number): number => {
		while (at < inner.length && /[ \t\r\n]/.test(inner[at]!)) at++;
		return at;
	};
	let out = "";
	let i = 0;
	while (i < inner.length) {
		const wsStart = i;
		i = skipWs(i);
		const ws = inner.slice(wsStart, i);
		if (i >= inner.length) {
			out += ws;
			break;
		}
		const m = /^[A-Za-z_][\w:.-]*/.exec(inner.slice(i));
		if (!m) {
			out += ws + inner[i];
			i++;
			continue;
		}
		const name = m[0];
		let end = i + name.length;
		const afterName = skipWs(end);
		if (inner[afterName] === "=") {
			let j = skipWs(afterName + 1);
			const q = inner[j];
			if (q === '"' || q === "'") {
				const e = inner.indexOf(q, j + 1);
				end = e === -1 ? inner.length : e + 1;
			} else {
				while (j < inner.length && !/[ \t\r\n]/.test(inner[j]!)) j++;
				end = j;
			}
		}
		if (name !== "corr") out += ws + inner.slice(i, end);
		i = end;
	}
	return out;
}

/** Copy [from, to) of xml, escaping any mangled `<` offsets (F-8 round-2). */
function copyMangled(xml: string, from: number, to: number, mangles: number[]): string {
	let out = "";
	let cursor = from;
	for (const m of mangles) {
		if (m < cursor || m >= to) continue;
		out += `${xml.slice(cursor, m)}&lt;`;
		cursor = m + 1;
	}
	return out + xml.slice(cursor, to);
}

/**
 * Every model-written ORIGINAL block (or lone tag) is removed; the code, not the model, owns that text.
 * Context-aware (F-5): comments, CDATA, PIs and declarations are skipped as units and other
 * tags are jumped quote-aware, so an ORIGINAL-like string inside an attribute value,
 * comment, CDATA or PI is text, never an element to strip.
 */
function removeOriginal(xml: string): string {
	const spans: { start: number; end: number }[] = [];
	const unclosed: { start: number; end: number }[] = [];
	// F-8 round-2: `<` offsets inside jumped malformed tags that carry an
	// ORIGINAL-like literal; escaped to `&lt;` on output so the element
	// count stays code-owned (exactly one ORIGINAL).
	const mangles: number[] = [];
	for (let i = 0; i < xml.length; ) {
		if (xml.startsWith("<!--", i)) {
			const e = xml.indexOf("-->", i + 4);
			i = e === -1 ? xml.length : e + 3;
		} else if (xml.startsWith("<![CDATA[", i)) {
			const e = xml.indexOf("]]>", i + 9);
			i = e === -1 ? xml.length : e + 3;
		} else if (xml.startsWith("<?", i)) {
			const e = xml.indexOf("?>", i + 2);
			i = e === -1 ? xml.length : e + 2;
		} else if (xml.startsWith("<!", i)) {
			// F-16: an unterminated declaration is inert as a unit (matching
			// grammar.ts declarationEnd fail-closed); never rescan its interior
			// char-by-char, which could tokenise inert ORIGINAL-like text.
			const e = declarationEndAt(xml, i);
			i = e === -1 ? xml.length : e + 1;
		} else if (xml[i] === "<") {
			// A stray `<` in text (not a tag opener) is one char, not a jump to the next
			// `>`: jumping would skip a following `<ORIGINAL>` opener inside that span.
			const after = xml[i + 1] ?? "";
			const isTagStart =
				/[A-Za-z_]/.test(after) || (after === "/" && /[A-Za-z_]/.test(xml[i + 2] ?? ""));
			if (!isTagStart) {
				i++;
				continue;
			}
			// F-8: one quote-aware whole-qname tokenisation for every tag -
			// strict end, else the lenient end jumped as ONE unit - so a
			// distinct tag (<ORIGINAL-FOO>) or an ORIGINAL-like opener inside
			// a malformed attribute is never tokenised as an element.
			let e = tagEndAt(xml, i);
			if (e === -1) {
				// F-5: a nested '<' outside quotes is not always inert attribute
				// content. When it does not start an attribute value (prev
				// non-ws char is not '='), rescan from the nested '<' so a real
				// <ORIGINAL> opener there is tokenised and stripped; jumping
				// the whole lenient span would skip the opener and leak its
				// text (e.g. '<FOO <ORIGINAL>evil</ORIGINAL>').
				let quote = "";
				let nested = -1;
				for (let j = i + 1; j < xml.length; j++) {
					const ch = xml[j]!;
					if (quote) {
						if (ch === quote) quote = "";
					} else if (ch === '"' || ch === "'") quote = ch;
					else if (ch === "<") {
						nested = j;
						break;
					} else if (ch === ">") break;
				}
				if (nested !== -1) {
					let p = nested - 1;
					while (p > i && /[ \t\r\n]/.test(xml[p]!)) p--;
					if (xml[p] !== "=") {
						i = nested;
						continue;
					}
				}
				e = tagEndAtLenient(xml, i);
				// F-8 round-2: the jumped span is inert text, but a literal
				// `<ORIGINAL` inside it must never survive to output as a
				// second ORIGINAL-looking opener: escape its `<` to `&lt;`.
				if (e !== -1) {
					for (let j = xml.indexOf("<", i + 1); j !== -1 && j <= e; j = xml.indexOf("<", j + 1)) {
						const nameAt = j + 1 + (xml[j + 1] === "/" ? 1 : 0);
						let ne = nameAt;
						while (ne < xml.length && QNAME_CHAR_RE.test(xml[ne]!)) ne++;
						const parts = xml.slice(nameAt, ne).split(":");
						if (
							parts.length <= 2 &&
							parts.every((q) => /^[A-Za-z_][\w.-]*$/.test(q)) &&
							parts[parts.length - 1]!.toUpperCase() === "ORIGINAL"
						)
							mangles.push(j);
					}
				}
				// F-6: unterminated quote/malformed tag must not abandon the
				// tail: a later model <ORIGINAL> in it is still stripped
				// (fail closed, never verbatim). But rescanning one char at a
				// time re-runs the lenient scan to EOF per malformed opener
				// (quadratic on repeated '<A a=<' with no '>'), so jump
				// straight to the next ORIGINAL opener candidate; with none
				// left there is nothing to strip and the scan stops.
				if (e === -1) {
					let at = -1;
					for (let j = xml.indexOf("<", i + 1); j !== -1; j = xml.indexOf("<", j + 1)) {
						const nameAt = j + 1 + (xml[j + 1] === "/" ? 1 : 0);
						let nameEnd = nameAt;
						while (nameEnd < xml.length && QNAME_CHAR_RE.test(xml[nameEnd]!)) nameEnd++;
						const parts = xml.slice(nameAt, nameEnd).split(":");
						if (
							parts.length <= 2 &&
							parts.every((p) => /^[A-Za-z_][\w.-]*$/.test(p)) &&
							parts[parts.length - 1]!.toUpperCase() === "ORIGINAL"
						) {
							at = j;
							break;
						}
					}
					if (at === -1) break;
					i = at;
					continue;
				}
			}
			const isCloseTag = xml[i + 1] === "/";
			const nameStart = i + 1 + (isCloseTag ? 1 : 0);
			let nameEnd = nameStart;
			while (nameEnd <= e && QNAME_CHAR_RE.test(xml[nameEnd]!)) nameEnd++;
			const qparts = xml.slice(nameStart, nameEnd).split(":");
			const isOriginal =
				qparts.length <= 2 &&
				qparts.every((p) => /^[A-Za-z_][\w.-]*$/.test(p)) &&
				qparts[qparts.length - 1]!.toUpperCase() === "ORIGINAL";
			if (!isOriginal) {
				i = e + 1;
				continue;
			}
			const selfClosing = !isCloseTag && selfClosingSlashAt(xml, i, e) !== -1;
			if (!isCloseTag && !selfClosing) {
				unclosed.push({ start: i, end: e + 1 });
			} else if (selfClosing) {
				spans.push({ start: i, end: e + 1 });
			} else {
				// A close pairs with the most recent opener; any earlier unclosed
				// opener is stripped with its content by the trailing pass below.
				const opener = unclosed.pop();
				spans.push({ start: opener ? opener.start : i, end: e + 1 });
			}
			i = e + 1;
		} else i++;
	}
	// F-7: openers the model never closed strip their content up to the root
	// close (a trailing `</root>` is preserved) or end of input, so unclosed
	// model ORIGINAL text can never survive outside the code-owned element.
	const tailClose = /<\/[A-Za-z_][\w:.-]*>\s*$/.exec(xml);
	const bound = tailClose ? xml.length - tailClose[0].length : xml.length;
	for (const u of unclosed) spans.push({ start: u.start, end: Math.max(u.end, bound) });
	spans.sort((a, b) => a.start - b.start);
	let out = "";
	let copied = 0;
	for (const s of spans) {
		out += copyMangled(xml, copied, s.start, mangles);
		copied = Math.max(copied, s.end);
	}
	return out + copyMangled(xml, copied, xml.length, mangles);
}

/**
 * Replaces any model-written ORIGINAL with the escaped verbatim user text, inserted as the first child of the root.
 * Oversize input (`xml.length > MAX_UPLIFT_INPUT_LENGTH`) returns `""` (the refusal
 * value) before any scan, preserving the pre-existing non-throwing contract for direct
 * callers: an empty string never parses as a usable document downstream.
 * `checkUpliftXml` caps before calling this and reports its `oversize` reason instead.
 */
export function ensureOriginal(xml: string, original: string, correlationId?: string): string {
	if (xml.length > MAX_UPLIFT_INPUT_LENGTH) return "";
	// removeOriginal always runs first (F-4), so even a malformed root tag
	// cannot bypass stripping of model-written ORIGINAL elements.
	const trimmed = removeOriginal(xml.trim());
	const originalEl = `<ORIGINAL>${escapeXml(original)}</ORIGINAL>`;
	// F-12: the stamp is code-owned - when the caller supplies a valid id it
	// wins over any model-supplied root `corr` (mint-once must not adopt an
	// unvalidated model value verbatim). Strip existing corr attributes from
	// the root open tag before minting; with no valid caller id, stamp nothing.
	// F-5: model corr is always stripped (quote-aware); only a valid caller
	// id is minted. With no/invalid caller id nothing is stamped.
	const strippedInner = (inner: string): string => stripCorrAttributes(inner);
	const mintCorr = (): string => (isCorrelationId(correlationId) ? ` corr="${correlationId}"` : "");
	// Strict root open tag (F-4/F-5): quoted attribute values (no `<` inside)
	// and a separately captured self-closing slash, so a self-closing root or
	// an attribute value ending in `/` can never be minted into `<TAG/ corr=..>`.
	// A `>` inside a quoted value is part of the value, not the tag end.
	const strictOpen =
		/^<([A-Za-z_][\w:.-]*)((?:[ \t\r\n]+[A-Za-z_][\w:.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/.exec(
			trimmed,
		);
	if (strictOpen) {
		const [, tag, rawInner = "", selfClose = ""] = strictOpen;
		const inner = strippedInner(rawInner);
		const rest = trimmed.slice(strictOpen[0].length);
		if (selfClose === "/") return `<${tag}${inner}${mintCorr()}>${originalEl}</${tag}>${rest}`;
		return `<${tag}${inner}${mintCorr()}>\n${originalEl}\n${rest}`;
	}
	// Legacy fallback for a non-strict (bare/unquoted-attribute or `<`-bearing)
	// root open tag: quote-aware (lenient only on a nested `<`) placement.
	const openMatch = /^<([A-Za-z_][\w:.-]*)\b/.exec(trimmed);
	if (!openMatch) {
		// F-9: root not at string start - still strip a model corr from the
		// first root tag (quote-aware) instead of returning it verbatim.
		const rootAt = findRootOpen(trimmed);
		if (!rootAt) return trimmed;
		let rEnd = tagEndAt(trimmed, rootAt.index);
		if (rEnd === -1) rEnd = tagEndAtLenient(trimmed, rootAt.index);
		const rTag = trimmed.slice(rootAt.index + 1, rootAt.index + 1 + rootAt.name.length);
		if (rEnd === -1)
			return `${trimmed.slice(0, rootAt.index)}<${rTag}${stripCorrAttributes(trimmed.slice(rootAt.index + 1 + rootAt.name.length))}${mintCorr()}`;
		const rInner = stripCorrAttributes(trimmed.slice(rootAt.index + 1 + rootAt.name.length, rEnd));
		const rSlash = selfClosingSlashAt(trimmed, rootAt.index, rEnd) !== -1;
		const synthetic = `<${rTag}${rInner}`;
		const innerSlashAt = selfClosingSlashAt(synthetic, 0, synthetic.length) - (1 + rTag.length);
		const rAttrs =
			rSlash && innerSlashAt !== -1
				? rInner.slice(0, innerSlashAt) + rInner.slice(innerSlashAt + 1)
				: rInner;
		return `${trimmed.slice(0, rootAt.index)}<${rTag}${rAttrs}${mintCorr()}${rSlash ? "/" : ""}>${trimmed.slice(rEnd + 1)}`;
	}
	let openEnd = tagEndAt(trimmed, 0);
	if (openEnd === -1) openEnd = tagEndAtLenient(trimmed, 0);
	// F-9: unterminated root tag - strip model corr (quote-aware to EOF) and
	// mint only a valid caller id, never return the forged corr verbatim.
	if (openEnd === -1)
		return `<${openMatch[1]!}${stripCorrAttributes(trimmed.slice(1 + openMatch[1]!.length))}${mintCorr()}`;
	const tag = openMatch[1]!;
	const inner = stripCorrAttributes(trimmed.slice(1 + tag.length, openEnd));
	const corrAttr = mintCorr();
	const rest = trimmed.slice(openEnd + 1);
	const slashAt = selfClosingSlashAt(trimmed, 0, openEnd);
	if (slashAt !== -1) {
		// Recompute the slash on the corr-stripped `inner`: offsets into the
		// unstripped text are wrong once a model `corr` attribute is removed.
		const synthetic = `<${tag}${inner}`;
		const innerSlashAt = selfClosingSlashAt(synthetic, 0, synthetic.length) - (1 + tag.length);
		const attrs =
			innerSlashAt === -1 ? inner : inner.slice(0, innerSlashAt) + inner.slice(innerSlashAt + 1);
		return `<${tag}${attrs}${corrAttr}>${originalEl}</${tag}>${rest}`;
	}
	return `<${tag}${inner}${corrAttr}>\n${originalEl}\n${rest}`;
}

/** Why a reply was refused: an unclosed known root (cut off), no usable known root, or a closed root short of children. */
export type UpliftCheck =
	| { ok: true; xml: string }
	| { ok: false; reason: "unclosed_root" | "no_root" | "oversize" | "root_spawn" | "second_root" }
	| { ok: false; reason: "missing_child"; missing: string[] };

/**
 * Accepts only a complete uplift: a closed root named in ROOT_TAGS carrying every required child. Everything before the
 * opener (prose, fences, declarations, thinking) and plain trailing prose after the closer is dropped, but any
 * element after the first matching root close is a second root and rejects (single-root seam, F-5) - checked last,
 * after missing_child/root_spawn, so staged siblings never mask those verdicts (F-6). A refusal says why.
 */
export function checkUpliftXml(
	raw: string,
	original: string,
	correlationId?: string,
	opts?: CheckUpliftXmlOptions,
): UpliftCheck {
	// F-7: refuse oversize input before any scan (hasElement/removeOriginal);
	// sanitizeUpliftXml delegates here, so the live path is capped throughout.
	if (raw.length > MAX_UPLIFT_INPUT_LENGTH) return { ok: false, reason: "oversize" };
	const stripped = stripFences(stripInvalid(raw));
	const first = findRootOpen(stripped);
	if (!first) return { ok: false, reason: "no_root" };
	let root: { index: number; name: string } = first;
	let openEnd: number;
	let close: number;
	// A preamble may name the root tag ("the root is <FIX_PROMPT>."): an opener that never closes is
	// passed over for the next one. A closing tag in between means a cut-off document, not prose. The
	// retry count is capped because each attempt scans to the end of the reply.
	for (let retries = 0; ; retries++) {
		// F-4: quote-aware root open end - a `>` (or trailing `/`) inside a quoted
		// root attribute value must not truncate the tag or fake a self-close.
		openEnd = tagEndAt(stripped, root.index);
		if (openEnd === -1) openEnd = tagEndAtLenient(stripped, root.index);
		if (openEnd !== -1) {
			if (selfClosingSlashAt(stripped, root.index, openEnd) !== -1)
				return { ok: false, reason: "no_root" };
			close = findMatchingClose(stripped, root.name, openEnd + 1);
			if (close !== -1) break;
		}
		const next: ReturnType<typeof findRootOpen> =
			retries < 8 ? findRootOpen(stripped, root.index + 1) : undefined;
		// Only a prose opener may be passed over: the reply must carry prose before
		// the first opener (e.g. "the root is <BUILD_PROMPT> (see <example>)"),
		// and non-empty text between this opener and the next. A document that
		// opens with the root has no such prefix, so a cut-off outer root followed
		// by inner/nested content is unclosed_root, never silently discarded.
		const between = next
			? stripped.slice(
					openEnd !== -1 ? openEnd + 1 : root.index + 1 + root.name.length,
					next.index,
				)
			: "";
		const hasProsePrefix = stripped.slice(0, first.index).trim() !== "";
		if (!next || between.trim() === "" || !hasProsePrefix)
			return { ok: false, reason: "unclosed_root" };
		root = next;
	}
	const closeEnd = stripped.indexOf(">", close) + 1;
	// F-5: single-root seam - slice to the FIRST matching close (above), never
	// the last, and reject any element after it instead of absorbing a second
	// root (whose spawn tags would otherwise nest and evade hasRootSpawnChild).
	// Legacy presence (migration shim) tolerates a trailing element: it is
	// dropped here because the sanitised slice ends at the first close.
	// F-6: the second_root verdict is deferred until after the missing_child
	// and root_spawn checks (pre- and post-sanitise) below. Staged artifacts
	// legitimately carry GRAPH_OF_THOUGHT/ISSUES siblings after the root, so
	// an early second_root would mask missing_child/root_spawn for them -
	// validateArtifacts still inspects that tail (only GRAPH_OF_THOUGHT/ISSUES
	// siblings allowed; root_spawn/second_root there are fatal), so an
	// incomplete or spawn-carrying first root must surface here first.
	const inner = stripped.slice(openEnd + 1, close);
	const rootBindings = parseNamespaceBindings(
		stripped.slice(root.index + 1 + root.name.length, openEnd),
	);
	const rootPrefixes = new Map<string, string>();
	for (const [prefix, uri] of rootBindings) if (prefix !== "") rootPrefixes.set(prefix, uri);
	const found = hasElement(inner, new Set(REQUIRED_CHILDREN.flat()), {
		uri: rootBindings.get("") ?? "",
		prefixes: rootPrefixes,
	});
	if (opts?.presence === "legacy")
		for (const n of legacyHasElement(inner, new Set(REQUIRED_CHILDREN.flat()))) found.add(n);
	const missing = REQUIRED_CHILDREN.filter(
		(alternatives) => !alternatives.some((name) => found.has(name)),
	).map((alternatives) => alternatives[0]!);
	if (missing.length > 0) return { ok: false, reason: "missing_child", missing };
	// F-5: root-level MERGE_GATE/SECRETS/SECURITY_REVIEW reject at this seam too,
	// not only in runUplift's grammar pass, so direct host-gate callers are covered.
	if (!opts?.allowRootSpawn && hasRootSpawnChild(inner)) return { ok: false, reason: "root_spawn" };
	const sanitized = ensureOriginal(stripped.slice(root.index, closeEnd), original, correlationId);
	// F-9: re-check presence on the SANITISED document. removeOriginal's
	// trailing pass extends an unclosed model ORIGINAL opener to the root
	// close, deleting following siblings; never return that truncation as ok.
	const allMissing = REQUIRED_CHILDREN.map((alternatives) => alternatives[0]!);
	// Anchor at 0 with the original root's name: sanitized is the root slice
	// transformed in place, so a root found later (after truncation/minting
	// elsewhere) must not credit children. A minted self-closing expansion
	// (`<TAG><ORIGINAL>..</ORIGINAL></TAG>rest`) is also refused below; the
	// pre-check already rejects self-closing roots, so this is fail-closed
	// defence if that pre-check ever changes.
	const sRoot = findRootOpen(sanitized);
	if (sRoot && (sRoot.index !== 0 || sRoot.name.toUpperCase() !== root.name.toUpperCase()))
		return { ok: false, reason: "missing_child", missing: allMissing };
	let sOpenEnd = sRoot ? tagEndAt(sanitized, sRoot.index) : -1;
	if (sRoot && sOpenEnd === -1) sOpenEnd = tagEndAtLenient(sanitized, sRoot.index);
	const sClose =
		sRoot && sOpenEnd !== -1 ? findMatchingClose(sanitized, sRoot.name, sOpenEnd + 1) : -1;
	// Minted self-closing expansion: `<TAG><ORIGINAL>..</ORIGINAL></TAG>rest`
	// (children in `rest` were after a self-closing root, never its children).
	if (
		sRoot &&
		sOpenEnd !== -1 &&
		sClose !== -1 &&
		/^\s*<ORIGINAL(?:[ \t\r\n][^>]*)?>[\s\S]*?<\/ORIGINAL>\s*$/i.test(
			sanitized.slice(sOpenEnd + 1, sClose),
		)
	)
		return { ok: false, reason: "missing_child", missing: allMissing };
	if (!sRoot || sOpenEnd === -1 || sClose === -1)
		return { ok: false, reason: "missing_child", missing: allMissing };
	const sBindings = parseNamespaceBindings(
		sanitized.slice(sRoot.index + 1 + sRoot.name.length, sOpenEnd),
	);
	const sPrefixes = new Map<string, string>();
	for (const [prefix, uri] of sBindings) if (prefix !== "") sPrefixes.set(prefix, uri);
	const sFound = hasElement(
		sanitized.slice(sOpenEnd + 1, sClose),
		new Set(REQUIRED_CHILDREN.flat()),
		{
			uri: sBindings.get("") ?? "",
			prefixes: sPrefixes,
		},
	);
	if (opts?.presence === "legacy")
		for (const n of legacyHasElement(
			sanitized.slice(sOpenEnd + 1, sClose),
			new Set(REQUIRED_CHILDREN.flat()),
		))
			sFound.add(n);
	const sMissing = REQUIRED_CHILDREN.filter(
		(alternatives) => !alternatives.some((name) => sFound.has(name)),
	).map((alternatives) => alternatives[0]!);
	if (sMissing.length > 0) return { ok: false, reason: "missing_child", missing: sMissing };
	// F-5 defence-in-depth: re-scan the sanitised document (ORIGINAL removal
	// cannot create a root spawn, but the accepted artefact must never carry one).
	if (!opts?.allowRootSpawn && hasRootSpawnChild(sanitized.slice(sOpenEnd + 1, sClose)))
		return { ok: false, reason: "root_spawn" };
	// F-6: only a first root that passes every check above may be rejected
	// for trailing elements (second_root, F-5).
	if (opts?.presence !== "legacy" && hasElementAfterClose(stripped.slice(closeEnd)))
		return { ok: false, reason: "second_root" };
	return { ok: true, xml: sanitized };
}

/**
 * The accepted uplift XML, or null for any refusal (see `checkUpliftXml` for the reason).
 * Always strict (strict presence, root spawns rejected): caller-supplied
 * `presence:"legacy"`/`allowRootSpawn:true` are ignored, never forwarded, so
 * this seam cannot be downgraded to the pre-tightening contract. The legacy
 * shim remains available only via direct `checkUpliftXml` calls.
 */
export function sanitizeUpliftXml(
	raw: string,
	original: string,
	correlationId?: string,
	opts?: CheckUpliftXmlOptions,
): string | null {
	void opts;
	const checked = checkUpliftXml(raw, original, correlationId, {
		presence: "strict",
		allowRootSpawn: false,
	});
	return checked.ok ? checked.xml : null;
}
