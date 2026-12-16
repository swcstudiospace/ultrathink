// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Adaptive XML tag grammar validator (GRAMMAR.md §7, enhancements 4-5 of P-SPE-23).
 *
 * Runs on the CANONICAL SPEC RECORD (GRAMMAR §2): the single-rooted XML document produced by
 * the uplift stage, root intact - never on the rendered plan text, whose Specification section
 * is a root-stripped fragment (FORENSIC F6). Four checks - parse, skeleton, nesting,
 * duplicate-surface - with failures in the normative §7.5 format, plus exactly one mechanical
 * repair pass, `repairSpecOnce` (§7.6). This module extends the `checkUpliftXml()` seam in
 * xml.ts; it does not replace it - `checkUpliftXml` keeps the legacy five-child skeleton
 * for its existing callers (host gates, fallback) but was tightened in this PR
 * (direct-root-child, root-namespace, inert-region-aware presence; self-closing
 * counts), and grammar validation is the stricter gate
 * applied to canonical records.
 *
 * Cross-unit note (P-SPE-23 Wave 2): the FSM graph-state record (enhancement 9, U-SHAPE /
 * src/think/) must import the §4.1 vocabulary from tag-registry.ts rather than re-deriving it.
 * This PR also edits src/think/double-uplift.ts (explicit UpliftCheck reason mapping in
 * runSecondUplift); no FSM graph-state record is added here.
 */
import { createHash } from "node:crypto";
import { ROOT_TAGS } from "../types.ts";
import { ensureOriginal, escapeXml, isValidXmlCode, normalizeAttrValue } from "./xml.ts";
import {
	GENERIC_CONTAINER_TAGS,
	SINGULAR_DOUBLET_OF,
	isRegisteredTag,
	registryEntry,
} from "./tag-registry.ts";

export const GRAMMAR_EDITION = "adaptive-tag-grammar/1";
export const MAX_DEPTH = 4;

/** Grammar-required core children of the root (GRAMMAR §7.2 as amended by D-G4). */
export const GRAMMAR_CORE_CHILDREN: readonly (readonly string[])[] = [
	["ORIGINAL"],
	["SYSTEM_ROLE"],
	["CONTEXT", "APP_CONTEXT"],
	["SCOPE"],
	["CONSTRAINTS"],
	["ACCEPTANCE_CRITERIA"],
	["OUT_OF_SCOPE"],
	["ASSUMPTIONS"],
	["AMBIGUITIES"],
];

const CORE_TAGS = new Set(GRAMMAR_CORE_CHILDREN.flat());
/**
 * Structural depth exemption (F-1): exempt only in FSM structural position - a GUARD whose
 * parent is a TRANSITION, ENTRY/EXIT_ACTION under a STATE, a STATE under STATES, a TRANSITION
 * under TRANSITIONS. A same-named tag buried elsewhere is never exempt, and a deep rogue
 * TRANSITION/GUARD still fails via its non-exempt TRANSITIONS/STATE ancestors.
 */
function nsOf(node: SpecNode): string {
	return node.namespaceURI ?? "";
}

/** Required structural parent for FSM/data-flow leaves (F-4); "*_FLOW" for SOURCE/DESTINATION. */
function structuralParentRequirement(node: SpecNode): string | null {
	switch (node.name) {
		case "GUARD":
			return "TRANSITION";
		case "STATE":
			return "STATES";
		case "TRANSITION":
			return "TRANSITIONS";
		case "ENTRY_ACTION":
		case "EXIT_ACTION":
			return "STATE";
		case "SOURCE":
		case "DESTINATION":
			return "*_FLOW";
		default:
			return null;
	}
}

function hasRequiredStructuralParent(node: SpecNode): boolean {
	const required = structuralParentRequirement(node);
	if (!required) return true;
	const p = node.parent;
	if (!p || nsOf(node) !== nsOf(p)) return false;
	return required === "*_FLOW" ? p.name.endsWith("_FLOW") : p.name === required;
}

function isDepthExempt(node: SpecNode): boolean {
	const p = node.parent;
	if (!p) return false;
	// F-5: exemption requires the same expanded namespace URI as the parent -
	// a foreign/rebound-prefix GUARD/STATE/TRANSITION under a same-local-name
	// parent is not the FSM structural leaf, in validator and specMaxDepth alike.
	if (nsOf(node) !== nsOf(p)) return false;
	if (node.name === "GUARD" && p.name === "TRANSITION") return true;
	if ((node.name === "ENTRY_ACTION" || node.name === "EXIT_ACTION") && p.name === "STATE")
		return true;
	if (node.name === "STATE" && p.name === "STATES") return true;
	// F-8 (round 7): only the container form is exempt. A direct TRANSITION beyond
	// the cap (parent depth <= MAX_DEPTH) is NOT exempt, nor is its GUARD chain
	// able to escape via it - depth5/6 FSM no longer passes where non-FSM fails.
	if (node.name === "TRANSITION" && p.name === "TRANSITIONS") return true;
	return false;
}

/**
 * Parent-aware repeatability (§7.4, F-13/F-37): repeated siblings are instances, not duplicate
 * surfaces, only in the specific list/container parents where rows legitimately repeat.
 * DECISION is a single settled choice, so it is never repeatable; CRITERION repeats only
 * under ACCEPTANCE_CRITERIA; ITEM only under a core list parent; WAVE only under PHASE/PHASES;
 * PHASE only under PHASES or a surface-like parent (a depth-2 non-core root child).
 */
const ITEM_LIST_PARENTS = new Set([
	"ACCEPTANCE_CRITERIA",
	"SCOPE",
	"CONSTRAINTS",
	"ASSUMPTIONS",
	"AMBIGUITIES",
	"OUT_OF_SCOPE",
]);
function isRepeatableSibling(
	parent: SpecNode,
	childName: string,
	childNs: string = nsOf(parent),
): boolean {
	// F-7: repeatability is an expanded-name relation - the row must share the
	// container's namespace URI, not merely its local name.
	if (nsOf(parent) !== childNs) return false;
	switch (childName) {
		case "STATE":
			return parent.name === "STATES";
		case "TRANSITION":
			return parent.name === "TRANSITIONS";
		case "GUARD":
			return parent.name === "TRANSITION";
		case "ENTRY_ACTION":
		case "EXIT_ACTION":
			return parent.name === "STATE";
		case "PHASE":
			// F-7: the depth-2 surface branch is an expanded-name relation: the
			// parent must share the root namespace (a foreign-namespace section
			// named like a core/surface tag is not a grammar surface), must not
			// be a core section in that namespace, and must be surface-like.
			return (
				parent.name === "PHASES" ||
				(parent.depth === 2 &&
					parent.parent !== null &&
					nsOf(parent) === nsOf(parent.parent) &&
					!CORE_TAGS.has(parent.name) &&
					isSurfaceLikeTag(parent.name))
			);
		case "WAVE":
			return parent.name === "PHASE" || parent.name === "PHASES";
		case "CRITERION":
			return parent.name === "ACCEPTANCE_CRITERIA";
		case "ITEM":
			return ITEM_LIST_PARENTS.has(parent.name);
		case "CONSTRAINT":
			return parent.name === "CONSTRAINTS";
		case "ASSUMPTION":
			return parent.name === "ASSUMPTIONS";
		case "AMBIGUITY":
			return parent.name === "AMBIGUITIES";
		default:
			return false;
	}
}
export interface SpecNode {
	/** Local name (namespace prefix stripped, F-47) - matched by all grammar checks. */
	name: string;
	/** Raw qualified name as written (`ns:TAG`); absent on hand-built nodes. */
	qname?: string;
	/** Expanded namespace URI resolved from the binding in scope (F-4); "" when none. */
	namespaceURI?: string;
	attrs: Record<string, string>;
	children: SpecNode[];
	parent: SpecNode | null;
	/** Depth with the root as depth 1 (§5 W3). */
	depth: number;
	/** Source spans: start of `<TAG`, end of the open tag, start of `</TAG>`, end of element. */
	start: number;
	openEnd: number;
	closeStart: number;
	end: number;
	selfClosing: boolean;
	text: string;
}

export interface GrammarFailure {
	check: "parse" | "skeleton" | "nesting" | "duplicate";
	code: string;
	tag: string;
	path: string;
	detail: string;
	/** The normative one-line form (GRAMMAR §7.5). */
	line: string;
}

export interface GrammarWarning {
	code: "grammar_extension_proposed" | "generic_container" | "grammar_stamp_missing";
	tag: string;
	path: string;
	detail: string;
	line: string;
}

export interface SpecValidation {
	ok: boolean;
	failures: GrammarFailure[];
	warnings: GrammarWarning[];
	/** The parsed root, when a root element exists at all. */
	root: SpecNode | null;
}

function failure(
	check: GrammarFailure["check"],
	code: string,
	tag: string,
	path: string,
	detail: string,
): GrammarFailure {
	const shownTag = tag ? escapeFailureValue(tag) : tag;
	const shown = shownTag ? `<${shownTag}>` : "(none)";
	return {
		check,
		code,
		tag: shownTag,
		path,
		detail,
		line: `GRAMMAR/${check}/${code}: ${shown} at ${path} \u2014 ${detail}`,
	};
}

function warning(
	code: GrammarWarning["code"],
	tag: string,
	path: string,
	detail: string,
): GrammarWarning {
	const shownTag = escapeFailureValue(tag);
	return {
		code,
		tag: shownTag,
		path,
		detail,
		line: `GRAMMAR/warning/${code}: <${shownTag}> at ${path} \u2014 ${detail}`,
	};
}

/** Cap on retained failures (round F-6): pathological inputs must not allocate ~1M failure objects. */
const MAX_GRAMMAR_FAILURES = 100;
const MAX_GRAMMAR_WARNINGS = 100;
function truncateFailures(list: GrammarFailure[]): void {
	if (list.length > MAX_GRAMMAR_FAILURES) list.length = MAX_GRAMMAR_FAILURES;
}
/** Failure/warning list whose push is count-capped at creation, so no generation site in
 * parseSpec/validateSpecGrammar can retain O(occurrences) objects even before the final
 * truncation (round: cap emission during the scans, including early returns). Hot scan
 * loops guard on length before formatting a failure at all. */
function cappedList<T>(max: number): T[] {
	const list: T[] = [];
	const realPush = list.push.bind(list);
	// F-6 round-3 + F-13: identical (check, code, tag, path, detail) entries
	// repeat O(occurrences) times on adversarial input (200 children of one
	// huge ancestor all fail the same way), so one verdict must not spend
	// the whole cap or the byte budget on duplicates. But a record-keyed
	// dedupe that drops every repeat is also wrong (F-13): identical
	// verdicts at distinct locations are each reportable - the two stray
	// "]]>" failures are one record at two locations. Retention is
	// therefore multiplicity-bounded, not binary: the first
	// MAX_IDENTICAL_VERDICTS copies of an identical record are kept and
	// further copies are dropped. Failure/warning fields are length-bounded
	// at creation, so the JSON key costs O(record size) per push - linear
	// in occurrences, never quadratic. The no_root rebuild clears the list
	// (length = 0) and re-pushes already-retained objects; the counts reset
	// on an empty list so those objects survive the rebuild.
	const MAX_IDENTICAL_VERDICTS = 2;
	const retainedCounts = new Map<string, number>();
	list.push = (...items: T[]): number => {
		if (list.length === 0) retainedCounts.clear();
		const fresh: T[] = [];
		for (const item of items) {
			if (list.length + fresh.length >= max) break;
			const key = JSON.stringify(item);
			const n = retainedCounts.get(key) ?? 0;
			if (n >= MAX_IDENTICAL_VERDICTS) continue;
			retainedCounts.set(key, n + 1);
			fresh.push(item);
		}
		return realPush(...fresh);
	};
	return list;
}
const XML_NS_URI = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS_URI = "http://www.w3.org/2000/xmlns/";
/** Escape a value for the one-line §7.5 format (round F-8): backslash, all control
 * and Unicode line-separator chars, bounded length. */
function escapeFailureValue(value: string): string {
	const MAXV = 80;
	const cps = [...value];
	const shown = cps.length > MAXV ? cps.slice(0, MAXV).join("") : value;
	let out = "";
	for (const ch of shown) {
		const cp = ch.codePointAt(0)!;
		if (ch === "\\") out += "\\\\";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\t") out += "\\t";
		else if (ch === '"') out += '\\"';
		else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029)
			out += `\\u${cp.toString(16).padStart(4, "0")}`;
		else out += ch;
	}
	return cps.length > MAXV ? `${out}...` : out;
}
/** Validate an offset-0 XML declaration body (between `<?` and `?>`, round F-7). */
function isValidXmlDeclaration(content: string): boolean {
	if (!content.startsWith("xml")) return false;
	let rest = content.slice(3);
	if (rest === "" || !/[ \t\r\n]/.test(rest[0]!)) return false;
	const order = ["version", "encoding", "standalone"];
	let idx = 0;
	const seen = new Set<string>();
	while (rest.replace(/^[ \t\r\n]+/, "") !== "") {
		const m = rest.match(/^[ \t\r\n]+([A-Za-z]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/);
		if (!m) return false;
		const name = m[1]!;
		const val = m[2] ?? m[3] ?? "";
		if (seen.has(name)) return false;
		seen.add(name);
		const at = order.indexOf(name);
		if (at === -1 || at < idx) return false;
		idx = at + 1;
		if (name === "version" && val !== "1.0" && val !== "1.1") return false;
		if (name === "encoding" && !/^[A-Za-z][A-Za-z0-9._-]*$/.test(val)) return false;
		if (name === "standalone" && val !== "yes" && val !== "no") return false;
		rest = rest.slice(m[0].length);
	}
	return seen.has("version");
}
/** Round F-5: rejection reason for a DOCTYPE declaration, or null. Validates the full
 * doctypedecl production (`<!DOCTYPE Name (ExternalID)? ('[' subset ']' )? '>'`) fail-closed:
 * external subsets are rejected, internal subsets may contain only whitespace, comments and
 * PIs (inert), and any other content (markup declarations, `%` refs, garbage, an external
 * identifier after the subset, trailing junk) is malformed for a conforming XML parser. */
function doctypeRejection(decl: string): string | null {
	const malformed =
		"malformed DOCTYPE declaration; expected <!DOCTYPE Name (ExternalID)? (subset)?> with only whitespace, comments and PIs in any internal subset";
	const external = "DOCTYPE external subset is not allowed in a canonical spec record";
	const subsetBad =
		"DOCTYPE internal subset with markup declarations (e.g. ATTLIST defaults) is not allowed in a canonical spec record; only whitespace, comments and PIs may appear in an internal subset";
	if (!decl.startsWith("<!DOCTYPE")) return malformed;
	let i = "<!DOCTYPE".length;
	const skipWs = (): number => {
		const at = i;
		while (i < decl.length && /[ \t\r\n]/.test(decl[i]!)) i++;
		return i - at;
	};
	const literal = (): boolean => {
		const q = decl[i];
		if (q !== '"' && q !== "'") return false;
		const e = decl.indexOf(q, i + 1);
		if (e === -1) return false;
		i = e + 1;
		return true;
	};
	if (skipWs() === 0) return malformed;
	const nameMatch = /^[A-Za-z_][\w:.-]*/.exec(decl.slice(i));
	if (!nameMatch || !isValidQName(nameMatch[0])) return malformed;
	i += nameMatch[0].length;
	const hadWs = skipWs() > 0;
	if (decl.startsWith("SYSTEM", i) || decl.startsWith("PUBLIC", i)) {
		if (!hadWs) return malformed;
		const keyword = decl.startsWith("PUBLIC", i) ? "PUBLIC" : "SYSTEM";
		i += keyword.length;
		if (skipWs() === 0 || !literal()) return malformed;
		if (keyword === "PUBLIC" && (skipWs() === 0 || !literal())) return malformed;
		return external;
	}
	skipWs();
	if (decl[i] === "[") {
		i++;
		for (;;) {
			skipWs();
			if (i >= decl.length) return malformed;
			if (decl[i] === "]") {
				i++;
				break;
			}
			if (decl.startsWith("<!--", i)) {
				const e = decl.indexOf("-->", i + 4);
				if (e === -1) return malformed;
				const content = decl.slice(i + 4, e);
				if (content.includes("--") || content.endsWith("-")) return malformed;
				i = e + 3;
			} else if (decl.startsWith("<?", i)) {
				const e = decl.indexOf("?>", i + 2);
				if (e === -1) return malformed;
				const piBody = decl.slice(i + 2, e);
				const piTarget = piBody.match(/^[^ \t\r\n?>]+/)?.[0] ?? "";
				const piAfter = piBody[piTarget.length];
				if (piAfter !== undefined && !/[ \t\r\n]/.test(piAfter)) return malformed;
				if (!isValidQName(piTarget) || piTarget.toLowerCase() === "xml") return malformed;
				i = e + 2;
			} else return subsetBad;
		}
		skipWs();
	}
	if (decl[i] !== ">" || i !== decl.length - 1) return malformed;
	return null;
}

function pathSegment(name: string): string {
	return name.length > 64 ? `${name.slice(0, 64)}…` : name;
}

function pathOf(node: SpecNode | null): string {
	if (!node) return "/";
	const parts: string[] = [];
	// F-6 round-3: bound each segment's length (not just the segment count),
	// so a ~500KB ancestor name costs O(1) per formatted path instead of
	// copying the huge segment per descendant/comment/attribute failure.
	for (let n: SpecNode | null = node; n; n = n.parent) parts.unshift(pathSegment(n.name));
	// Bounded-work (F-4): never format an unbounded path. Parser depth is capped
	// well below this, so truncation only fires for hand-built deep trees.
	if (parts.length > 40) return `/${parts.slice(0, 40).join("/")}/…`;
	return `/${parts.join("/")}`;
}

// Anchored tag token (F-7/F-40): double- or single-quoted attribute values may contain `>`.
// Attribute values are REQUIRED (real XML rejects bare attributes). Namespaced names are
// accepted only when the prefix is bound (see parseSpec, F-28).
// F-1: XML forbids a literal "<" in attribute values, so [^"<] / [^'<] reject it
// (a literal "<" makes the whole tag fail to match and records a parse failure).
// F-4: separator whitespace is the XML production only (space, tab, CR, LF),
// never the JS \s class (which also matches U+00A0, U+2028, U+3000, ...).
const TAG_AT_RE =
	/<(\/?)([A-Za-z_][\w:.-]*)((?:[ \t\r\n]+[A-Za-z_][\w:.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/y;
// F-2: also match malformed forms (&;, &0;, &#;, &#x;, &#X..;) so they are recorded
// as malformed entities rather than slipping through the bare-"&" fallthrough.
const ENTITY_AT_RE = /&(#x[0-9A-Fa-f]+|#X[0-9A-Fa-f]*|#[0-9]*|[A-Za-z_][\w.-]*|[0-9][\w.-]*|);/y;
/** Next `<` or `&` in one forward scan (F-5): the entity scan jumps to whichever is
 * nearest, so ordinary text is scanned once instead of rescanning to a distant `<`
 * for every entity (quadratic in entity-dense text far from the next `<`). */
const NEXT_SPECIAL_RE = /[<&]/g;

/** A real-XML qualified name: at most one colon, each part an NCName-shaped token (F-57). */
function isValidQName(name: string): boolean {
	const parts = name.split(":");
	return parts.length <= 2 && parts.every((p) => /^[A-Za-z_][\w.-]*$/.test(p));
}

// F-5: isValidXmlCode / decodeEntities / normalizeAttrValue are shared with
// xml.ts (imported above) so the two parsers cannot drift on entity or
// attribute-value decoding; only the grammar parser's own scanning differs.

/** Decode ONLY the predefined XML entities and in-range numeric refs (F-21/F-28/F-39).
 * Custom DOCTYPE entities (&x;) are left unexpanded here and flagged as parse failures
 * in parseSpec, failing closed rather than diverging from a downstream XML consumer.
 * Uppercase `&#X..;` is likewise left unexpanded (F-4): XML allows only lowercase
 * `&#x`, so the tolerant tree must agree with the fail-closed entity scan. */
function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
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

/**
 * XML 1.0 §3.3.3 attribute-value normalisation (F-5): literal TAB/LF/CR in an
 * attribute value become a space (line endings first per §2.11, so CRLF is one
 * space), while character references are preserved - normalise the RAW value
 * before decodeEntities so `&#9;` stays a tab but a literal tab becomes space.
 */
// normalizeAttrValue: shared from xml.ts (F-5), imported above.

/** Genuine unprefixed attribute locals per parseAttrs record (F-6 round-1), so
 * localAttrValue can tell a real unprefixed attribute (no namespace) from a
 * prefixed local-name alias stored under the same key. */
const genuineUnprefixedKeys = new WeakMap<Record<string, string>, Set<string>>();

function parseAttrs(raw: string): Record<string, string> {
	const attrs: Record<string, string> = Object.create(null);
	const entries: [string, string][] = [];
	const genuine = new Set<string>();
	for (const m of raw.matchAll(
		/([A-Za-z_][\w:.-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/g,
	)) {
		entries.push([m[1]!, normalizeAttrValue(m[2] ?? m[3] ?? "")]);
		if (!m[1]!.includes(":")) genuine.add(m[1]!);
	}
	genuineUnprefixedKeys.set(attrs, genuine);
	for (const [key, value] of entries) attrs[key] = value;
	// Also expose the local name (`ns:name` -> `name`) so a namespaced attribute
	// resolves the way a downstream XML consumer's local-name lookup would (F-21).
	// F-6: second pass, so an unprefixed attribute (different expanded name, no
	// namespace) wins the local alias regardless of order; first prefixed wins otherwise.
	for (const [key, value] of entries) {
		const local = key.slice(key.lastIndexOf(":") + 1);
		// Rounds F-4: never alias namespace declarations - `xmlns:*` (local would
		// spoof a plain FSM/stamp attribute such as from/to/name/grammar) nor
		// `*:xmlns` (local `xmlns` would spoof the default-namespace binding).
		// Binding/FSM lookups below read raw qualified names, so such keys must
		// not enter the local-alias map at all.
		// Never alias the grammar edition stamp either: `foo:grammar` must not
		// spoof the plain `grammar` attribute read by stamp warning/verification.
		if (key.startsWith("xmlns:") || local === "xmlns" || local === "grammar" || local === "corr")
			continue;
		if (local !== key && !(local in attrs)) attrs[local] = value;
	}
	return attrs;
}

/**
 * Raw qualified-name attribute lookup (round F-4): the unprefixed name wins,
 * otherwise the first prefixed raw key with that local name - never a
 * namespace declaration (`xmlns:*` is not a plain attribute, and `*:xmlns`
 * is not the default binding). Binding and FSM/stamp resolution use this
 * instead of reading through the local-alias map alone.
 */
function localAttrValue(node: SpecNode, local: string): string | undefined {
	// F-9: mirrors parseAttrs aliasing exactly - the grammar stamp and xmlns
	// are never reached through a prefixed alias (`foo:grammar`, `ns:xmlns`
	// junk keys are not ordinary attributes); only the exact unprefixed raw
	// key qualifies for those names.
	// F-6 round-1: expanded-name semantics - a genuine UNPREFIXED attribute
	// (no namespace) always wins over a prefixed candidate (ns:name is a
	// different expanded name); prefixed resolution below applies only when
	// no unprefixed attribute exists. Hand-built nodes (no parseAttrs record)
	// fall back to treating a present local key as the unprefixed attribute.
	const genuine = genuineUnprefixedKeys.get(node.attrs);
	// F-8: hand-built nodes have no genuine record, so a bare local key may be
	// a prefixed alias (parseAttrs-style) rather than a true unprefixed
	// attribute. When a prefixed same-local key coexists, do not trust the
	// local key as genuine; fall through to the namespace-aware scan below so
	// exported attrs and validator resolution agree. With no prefixed sibling
	// the local key can only be the unprefixed attribute.
	const hasUnprefixed = genuine
		? genuine.has(local)
		: local in node.attrs &&
			!Object.keys(node.attrs).some(
				(k) =>
					k.includes(":") && !k.startsWith("xmlns:") && k.slice(k.lastIndexOf(":") + 1) === local,
			);
	if (hasUnprefixed) return node.attrs[local];
	if (local === "grammar" || local === "xmlns" || local === "corr") return undefined;
	// F-4: a no-record (hand-built) bare local key whose value differs from
	// every prefixed same-local sibling cannot be a parseAttrs-style alias
	// of one, so it is a genuine unprefixed attribute (empty namespaceUri).
	// It must resolve - and win over a same-namespace prefixed candidate -
	// even when the element itself is in a default namespace (uri "urn:x"),
	// matching genuine-record resolution and the exported attrs alignment.
	if (!genuine && local in node.attrs) {
		const bare = node.attrs[local]!;
		const aliasOfPrefixed = Object.keys(node.attrs).some(
			(k) =>
				k.includes(":") &&
				!k.startsWith("xmlns:") &&
				k.slice(k.lastIndexOf(":") + 1) === local &&
				node.attrs[k] === bare,
		);
		if (!aliasOfPrefixed) return bare;
	}
	// F-11: a prefixed candidate resolves by expanded name - prefer the first
	// whose namespace URI equals the element's own, so `b:from` on a
	// `b:TRANSITION` wins over an earlier `a:from` in a foreign namespace.
	// F-6: no foreign-URI fallback - a bound prefixed attribute in a different
	// namespace is a different expanded name and must never resolve as the
	// plain from/to/name an expanded-name consumer would not see.
	// F-6: an unbound prefix has NO namespace URI (undefined), never "" - ""
	// is the no-namespace URI and must not equal an unprefixed element's.
	// Unbound candidates never resolve.
	const attrUriOf = (prefix: string): string | undefined => {
		const key = `xmlns:${prefix}`;
		for (let n: SpecNode | null = node; n; n = n.parent) if (key in n.attrs) return n.attrs[key]!;
		return prefix === "xml" ? XML_NS_URI : undefined;
	};
	for (const k of Object.keys(node.attrs)) {
		if (!k.includes(":") || k.startsWith("xmlns:")) continue;
		const kLocal = k.slice(k.lastIndexOf(":") + 1);
		if (kLocal === "xmlns" || kLocal === "grammar" || kLocal !== local) continue;
		const uri = attrUriOf(k.slice(0, k.indexOf(":")));
		if (uri === undefined) continue;
		if (uri === (node.namespaceURI ?? "")) return node.attrs[k];
	}
	// F-10: hand-built nodes (no parseAttrs record) whose local key coexists
	// with an unresolvable prefixed candidate still resolve to that local
	// key, matching a parsed node where the local key is genuine.
	if (!genuine && local in node.attrs) return node.attrs[local];
	return undefined;
}

/**
 * End offset (just past `>`) of a `<!...>` declaration starting at `start`, or -1 if
 * unterminated. An internal subset `[...]` is skipped as a unit - declarations inside
 * it may contain quoted `>` (F-21) - as are comments/CDATA sections and processing
 * instructions inside it (a PI closes only at `?>`, so brackets, quotes or comment
 * starts in its data must not desync bracket/quote/comment tracking).
 * Token-driven (F-4): the next special character is found by regex scan and comments /
 * CDATA / quoted spans are jumped with indexOf, so the scan only moves forward and
 * never rescans the remainder at every `<!--` - an unterminated comment fails after a
 * single forward scan instead of quadratic work within the size cap.
 */
const DECL_SPECIAL_RE = /[<>"'[\]]/g;
function declarationEnd(xml: string, start: number): number {
	let bracket = 0;
	let quote = "";
	let i = start + 2;
	while (i < xml.length) {
		if (quote) {
			const e = xml.indexOf(quote, i);
			if (e === -1) return -1;
			i = e + 1;
			quote = "";
			continue;
		}
		DECL_SPECIAL_RE.lastIndex = i;
		const m = DECL_SPECIAL_RE.exec(xml);
		if (!m) return -1;
		i = m.index;
		const ch = m[0]!;
		if (ch === "<") {
			if (xml.startsWith("<!--", i)) {
				const e = xml.indexOf("-->", i + 4);
				if (e === -1) return -1;
				i = e + 3;
				continue;
			}
			if (xml.startsWith("<![CDATA[", i)) {
				const e = xml.indexOf("]]>", i + 9);
				if (e === -1) return -1;
				i = e + 3;
				continue;
			}
			if (xml.startsWith("<?", i)) {
				const e = xml.indexOf("?>", i + 2);
				if (e === -1) return -1;
				i = e + 2;
				continue;
			}
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
		} else if (ch === "[") {
			bracket++;
			i++;
		} else if (ch === "]") {
			if (bracket > 0) bracket--;
			i++;
		} else if (bracket === 0) return i + 1;
		else i++;
	}
	return -1;
}

/** F-5: starts of comments inside a declaration (e.g. a DOCTYPE internal subset)
 * whose content contains "--" or ends with "-" - forbidden by the XML Comment
 * production. Quoted spans, CDATA and PIs are skipped, as in declarationEnd. */
function invalidCommentStarts(xml: string, start: number, end: number): number[] {
	const invalid: number[] = [];
	let i = start;
	while (i < end) {
		if (xml.startsWith("<!--", i)) {
			const e = xml.indexOf("-->", i + 4);
			if (e === -1 || e + 3 > end) break;
			const content = xml.slice(i + 4, e);
			if (content.includes("--") || content.endsWith("-")) invalid.push(i);
			i = e + 3;
		} else if (xml.startsWith("<![CDATA[", i)) {
			const e = xml.indexOf("]]>", i + 9);
			if (e === -1) break;
			i = e + 3;
		} else if (xml.startsWith("<?", i)) {
			const e = xml.indexOf("?>", i + 2);
			if (e === -1 || e + 2 > end) break;
			i = e + 2;
		} else if (xml[i] === '"' || xml[i] === "'") {
			const e = xml.indexOf(xml[i]!, i + 1);
			if (e === -1) break;
			i = e + 1;
		} else i++;
	}
	return invalid;
}

/**
 * Direct-text normalisation for emptiness checks (F-21): comments, processing
 * instructions and declarations contribute no text, CDATA contributes its literal
 * content, and entities are decoded - matching a downstream XML text extraction.
 */
function cleanTextSlice(slice: string): string {
	let out = "";
	let pendingStart = 0;
	const flush = (upto: number): void => {
		if (upto > pendingStart) out += decodeEntities(slice.slice(pendingStart, upto));
	};
	let i = 0;
	while (i < slice.length) {
		// F-8: jump to the next markup opener instead of per-char startsWith checks.
		if (slice[i] !== "<") {
			const lt = slice.indexOf("<", i);
			i = lt === -1 ? slice.length : lt;
			continue;
		}
		if (slice.startsWith("<!--", i)) {
			flush(i);
			const endComments = slice.indexOf("-->", i + 4);
			i = endComments === -1 ? slice.length : endComments + 3;
			pendingStart = i;
		} else if (slice.startsWith("<![CDATA[", i)) {
			flush(i);
			const endCdata = slice.indexOf("]]>", i + 9);
			out += endCdata === -1 ? slice.slice(i + 9) : slice.slice(i + 9, endCdata);
			i = endCdata === -1 ? slice.length : endCdata + 3;
			pendingStart = i;
		} else if (slice.startsWith("<?", i)) {
			flush(i);
			const endPi = slice.indexOf("?>", i + 2);
			i = endPi === -1 ? slice.length : endPi + 2;
			pendingStart = i;
		} else if (slice.startsWith("<!", i)) {
			flush(i);
			const endDecl = declarationEnd(slice, i);
			i = endDecl === -1 ? slice.length : endDecl;
			pendingStart = i;
		} else {
			i++;
		}
	}
	flush(slice.length);
	return out;
}

export interface ParseOutcome {
	root: SpecNode | null;
	failures: GrammarFailure[];
}

/**
 * Tolerant single-root parser: builds a best-effort tree and records parse failures, so the
 * remaining checks can still run on a malformed record (GRAMMAR §8.2 requires all five
 * fixture failures to be reported, including the ones after the unclosed tag).
 */
/**
 * Parser safety cap (F-20): far above any legitimate spec depth, it stops the scan
 * before pathological nesting can overflow anything downstream. The truncation is
 * reported as a `depth_exceeded` failure, never a crash.
 */
// F-4: 32 is far above the deepest legitimate record (depth cap 4 plus FSM
// structural leaves) yet bounds pathOf() formatting and every walker's work
// per node, so a ~1MB deeply-nested input cannot force quadratic
// depth×nodes path strings (× up to 100 repair reparses).
const MAX_PARSE_DEPTH = 32;

/** Input-size safety cap (F-67): legitimate canonical records are far below this; beyond it
 * parseSpec rejects in O(1) instead of scanning/reparsing an attacker-sized string. */
export const MAX_PARSE_INPUT_LENGTH = 1_000_000;

export function parseSpec(xml: string): ParseOutcome {
	const failures: GrammarFailure[] = cappedList<GrammarFailure>(MAX_GRAMMAR_FAILURES);
	// F-67: bounded rejection for oversize (wide/shallow or otherwise) input, before any scan.
	if (xml.length > MAX_PARSE_INPUT_LENGTH) {
		failures.push(
			failure(
				"parse",
				"size_exceeded",
				"",
				"/",
				`input length ${xml.length} exceeds the parser safety cap of ${MAX_PARSE_INPUT_LENGTH}; refusing to parse`,
			),
		);
		return { root: null, failures };
	}
	// F-4: literal XML-1.0-invalid characters (e.g. U+0008) are malformed anywhere -
	// text, attribute values, comments, CDATA, PIs and declarations alike; a
	// conforming parser rejects them all, so scan the whole input up front
	// (character REFERENCES to such code points are rejected by the entity scan).
	for (let i = 0; i < xml.length; ) {
		const cp = xml.codePointAt(i)!;
		if (!isValidXmlCode(cp)) {
			if (failures.length < MAX_GRAMMAR_FAILURES) {
				failures.push(
					failure(
						"parse",
						"malformed",
						"",
						"/",
						`invalid XML 1.0 character U+${cp.toString(16).toUpperCase().padStart(4, "0")} at offset ${i}`,
					),
				);
			}
			// F-7: stop scanning once the cap is reached; the cap bounds work, not just retained objects.
			if (failures.length >= MAX_GRAMMAR_FAILURES) break;
		}
		i += cp > 0xffff ? 2 : 1;
	}
	// F-28/F-39/F-40 fail-closed entity scan: custom DOCTYPE-defined entities (&x;) and
	// numeric refs outside the XML 1.0 character range are malformed here, matching a
	// downstream XML consumer instead of silently diverging. Comments/CDATA/PIs/declarations
	// are skipped as units so literal "&x;" inside them is not flagged.
	// F-5 round-1: manual index advance - each skip lands exactly just past its
	// terminator (comment --> / CDATA ]]> / PI ?> / declaration end), so a "&"
	// immediately following the terminator is always entity-scanned next.
	for (let i = 0; i < xml.length; ) {
		// F-8/F-5: jump to the next `<`/`&` in a single scan instead of per-char
		// startsWith checks, and never indexOf both: computing indexOf("<", i) on
		// every ordinary character rescans to a far-away `<` before advancing only
		// to a near `&`, which is quadratic in entity-dense text.
		if (xml[i] !== "<" && xml[i] !== "&") {
			NEXT_SPECIAL_RE.lastIndex = i;
			const at = NEXT_SPECIAL_RE.exec(xml);
			i = at ? at.index : xml.length;
			continue;
		}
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
			const e = declarationEnd(xml, i);
			i = e === -1 ? xml.length : e;
		} else if (xml[i] === "&") {
			ENTITY_AT_RE.lastIndex = i;
			const m = ENTITY_AT_RE.exec(xml);
			if (m) {
				const body = m[1]!;
				const isPredefined = ["amp", "lt", "gt", "quot", "apos"].includes(body);
				const isNumeric = body.startsWith("#");
				// F-9: uppercase `&#X..;` is not a valid XML CharRef - flag it
				// explicitly (not via NaN fallthrough); decodeEntities likewise
				// leaves it unexpanded, so the tolerant tree and the fail-closed
				// scan agree (F-4).
				const code = isNumeric
					? body[1] === "x"
						? Number.parseInt(body.slice(2), 16)
						: body[1] === "X"
							? Number.NaN
							: Number.parseInt(body.slice(1), 10)
					: 0;
				if (
					!isPredefined &&
					(!isNumeric || !isValidXmlCode(code)) &&
					failures.length < MAX_GRAMMAR_FAILURES
				) {
					failures.push(
						failure(
							"parse",
							"malformed",
							"",
							"/",
							`entity reference &${escapeFailureValue(body)}; is not a predefined or valid numeric XML entity (DOCTYPE-defined entities are not expanded by this parser)`,
						),
					);
				}
				if (failures.length >= MAX_GRAMMAR_FAILURES) break;
				i += m[0].length;
			} else {
				if (failures.length < MAX_GRAMMAR_FAILURES)
					// F-66: a bare "&" not opening a valid entity is malformed in real XML
					// (text and attribute values alike); never silently treat it as text.
					failures.push(
						failure(
							"parse",
							"malformed",
							"",
							"/",
							'bare "&" is not a valid entity reference; escape it as &amp;',
						),
					);
				if (failures.length >= MAX_GRAMMAR_FAILURES) break;
				i++;
			}
		} else i++;
	}
	const stack: SpecNode[] = [];
	// F-5: open-element counts by qname, so an unmatched close tag is O(1) when
	// its name is absent from the stack instead of a stack scan (plus pathOf
	// formatting) per unmatched close tag long after the failure cap is hit.
	const openCounts = new Map<string, number>();
	let root: SpecNode | null = null;
	let truncated = false;
	let seenDoctype = false;
	let doctypeName: string | null = null;
	// Manual scan (F-7): comments, CDATA, processing instructions and declarations are
	// skipped as units; non-whitespace text outside the document element is malformed;
	// a stray "<" that opens no valid tag is reported and skipped one char at a time so
	// later tags are still tokenised instead of being swallowed.
	let cursor = 0;
	while (cursor < xml.length) {
		const lt = xml.indexOf("<", cursor);
		const segEnd = lt === -1 ? xml.length : lt;
		if (segEnd > cursor) {
			// F-4: "]]>" must not appear in character data (it is only legal as a
			// CDATA terminator, which this main scan consumes as a unit above).
			const seg = xml.slice(cursor, segEnd);
			for (let at = seg.indexOf("]]>"); at !== -1; at = seg.indexOf("]]>", at + 3)) {
				if (failures.length >= MAX_GRAMMAR_FAILURES) continue;
				const parent = stack[stack.length - 1] ?? null;
				failures.push(
					failure(
						"parse",
						"malformed",
						parent?.name ?? root?.name ?? "",
						pathOf(parent),
						'"]]>" must not appear in character data; escape it as ]]&gt;',
					),
				);
			}
			if (stack.length === 0 && !/^[ \t\r\n]*$/.test(xml.slice(cursor, segEnd))) {
				failures.push(
					failure("parse", "malformed", root?.name ?? "", "/", "text outside the document element"),
				);
			}
			cursor = segEnd;
			if (lt === -1) break;
		}
		if (xml.startsWith("<!--", cursor)) {
			const endComment = xml.indexOf("-->", cursor + 4);
			if (endComment === -1) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						"unterminated comment",
					),
				);
				break;
			}
			if (stack.length === 0) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						"/",
						"comment outside the document element is not allowed in a canonical spec record (single-root contract; prolog/epilog comments are not preserved)",
					),
				);
			}
			// F-4: "--" must not appear inside a comment (and a comment must not
			// end with "-"); either is rejected by a conforming XML parser.
			{
				const content = xml.slice(cursor + 4, endComment);
				if (
					failures.length < MAX_GRAMMAR_FAILURES &&
					(content.includes("--") || content.endsWith("-"))
				) {
					failures.push(
						failure(
							"parse",
							"malformed",
							stack[stack.length - 1]?.name ?? root?.name ?? "",
							pathOf(stack[stack.length - 1] ?? null),
							'comment must not contain "--"',
						),
					);
				}
			}
			cursor = endComment + 3;
			continue;
		}
		if (xml.startsWith("<![CDATA[", cursor)) {
			if (stack.length === 0) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						"/",
						"CDATA section outside the document element",
					),
				);
			}
			const endCdata = xml.indexOf("]]>", cursor + 9);
			if (endCdata === -1) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						"unterminated CDATA section",
					),
				);
				break;
			}
			cursor = endCdata + 3;
			continue;
		}
		if (xml.startsWith("<?", cursor)) {
			const endPi = xml.indexOf("?>", cursor + 2);
			if (endPi === -1) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						"unterminated processing instruction",
					),
				);
				break;
			}
			const piBody = xml.slice(cursor + 2, endPi);
			const piTarget = piBody.match(/^[^ \t\r\n?>]+/)?.[0] ?? "";
			if (
				cursor === 0 &&
				piTarget === "xml" &&
				!isValidXmlDeclaration(xml.slice(cursor + 2, endPi))
			) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						"malformed XML declaration at offset 0 (version pseudo-attribute required; pseudo-attributes must be well-formed, unique and in order)",
					),
				);
			} else if (piTarget.toLowerCase() === "xml" && !(cursor === 0 && piTarget === "xml")) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						`processing instruction target ${escapeFailureValue(piTarget)} is reserved for the XML declaration at the very start of the document`,
					),
				);
			} else if (
				stack.length === 0 &&
				!(cursor === 0 && piTarget === "xml") &&
				isValidQName(piTarget)
			) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						"/",
						"processing instruction outside the document element is not allowed in a canonical spec record; only a position-0 XML declaration may precede the root",
					),
				);
			} else if (piTarget.length < piBody.length && !/[ \t\r\n]/.test(piBody[piTarget.length]!)) {
				// F-5: extraction stops at '?'/'>', but a conforming parser requires
				// whitespace or the closing "?>" immediately after the PITarget,
				// so <?pi?x?> and <?pi>x?> are malformed, not target "pi".
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						`processing instruction target "${escapeFailureValue(piTarget)}" must be followed by whitespace or the closing "?>"`,
					),
				);
			} else if (!isValidQName(piTarget)) {
				// F-6: the PI target must be a Name - reject empty (from "<??>" or
				// a whitespace-prefixed target) and digit-starting targets.
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						`processing instruction target "${escapeFailureValue(piTarget)}" is not a valid Name`,
					),
				);
			}
			cursor = endPi + 2;
			continue;
		}
		if (xml.startsWith("<!", cursor)) {
			// F-66: a <!DOCTYPE ...> declaration is legal only once, in the prolog
			// before the root; any other "<!" declaration, a second DOCTYPE, or one
			// inside element content / after the root is malformed for a real XML
			// consumer and must not be silently skipped.
			const isDoctype = xml.startsWith("<!DOCTYPE", cursor);
			const inProlog = stack.length === 0 && root === null;
			if (!inProlog || !isDoctype || seenDoctype) {
				failures.push(
					failure(
						"parse",
						"malformed",
						stack[stack.length - 1]?.name ?? root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						inProlog && isDoctype
							? "duplicate DOCTYPE declaration"
							: "declaration is only allowed as a single DOCTYPE in the prolog before the document element",
					),
				);
			}
			if (isDoctype) seenDoctype = true;
			const endDecl = declarationEnd(xml, cursor);
			if (endDecl === -1) {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						"unterminated declaration",
					),
				);
				break;
			}
			// F-5: comments inside the declaration (internal subset) are checked
			// for "--" / trailing "-" here - declarationEnd only skips over them.
			for (const _bad of invalidCommentStarts(xml, cursor, endDecl)) {
				if (failures.length >= MAX_GRAMMAR_FAILURES) break;
				failures.push(
					failure(
						"parse",
						"malformed",
						stack[stack.length - 1]?.name ?? root?.name ?? "",
						pathOf(stack[stack.length - 1] ?? null),
						'comment must not contain "--"',
					),
				);
			}
			if (isDoctype) {
				if (doctypeName === null)
					doctypeName =
						xml.slice(cursor, endDecl).match(/^<!DOCTYPE[ \t\r\n]+([A-Za-z_][\w:.-]*)/)?.[1] ??
						null;
				const rej = doctypeRejection(xml.slice(cursor, endDecl));
				if (rej)
					failures.push(
						failure(
							"parse",
							"malformed",
							stack[stack.length - 1]?.name ?? root?.name ?? "",
							pathOf(stack[stack.length - 1] ?? null),
							rej,
						),
					);
			}
			cursor = endDecl;
			continue;
		}
		TAG_AT_RE.lastIndex = cursor;
		const m = TAG_AT_RE.exec(xml);
		if (!m) {
			const parent = stack[stack.length - 1] ?? null;
			if (failures.length < MAX_GRAMMAR_FAILURES)
				failures.push(
					failure(
						"parse",
						"malformed",
						parent?.name ?? "",
						pathOf(parent),
						'stray "<" in text; escape it as &lt;',
					),
				);
			cursor += 1;
			continue;
		}
		const [, slash, name, rawAttrs, selfClose] = m as unknown as [
			string,
			string,
			string,
			string,
			string,
		];
		const at = cursor;
		cursor += m[0]!.length;
		// F-57: a real XML consumer rejects multi-colon/empty-part qualified names and
		// any attribute or self-closing slash on a close tag.
		// F-4: guard pathOf formatting on the live failure count - the cap
		// bounds retention, this also bounds formatting work per bad tag.
		if (!isValidQName(name) && failures.length < MAX_GRAMMAR_FAILURES) {
			failures.push(
				failure(
					"parse",
					"malformed",
					name,
					pathOf(stack[stack.length - 1] ?? null),
					`invalid qualified element name ${escapeFailureValue(name)}`,
				),
			);
		}
		if (
			slash === "/" &&
			(!/^[ \t\r\n]*$/.test(rawAttrs ?? "") || selfClose === "/") &&
			failures.length < MAX_GRAMMAR_FAILURES
		) {
			failures.push(
				failure(
					"parse",
					"malformed",
					name,
					pathOf(stack[stack.length - 1] ?? null),
					`close tag </${escapeFailureValue(name)}> must not carry attributes or a self-closing slash`,
				),
			);
		}
		// F-47: element names are local-name normalised like attribute names, so a bound
		// ns:TRANSITION/ns:STATE/core child is visible to skeleton/FSM/orphan checks.
		const localName = name.slice(name.lastIndexOf(":") + 1);
		if (slash === "/") {
			// F-5: absent qname => unmatched close; skip the stack scan, and
			// skip pathOf/failure formatting entirely once the cap is reached.
			if (!openCounts.has(name)) {
				if (failures.length < MAX_GRAMMAR_FAILURES) {
					const parent = stack[stack.length - 1] ?? null;
					failures.push(
						failure(
							"parse",
							"malformed",
							name,
							pathOf(parent),
							`close tag </${escapeFailureValue(name)}> has no open element`,
						),
					);
				}
				continue;
			}
			// Find the matching open element on the stack.
			let idx = -1;
			for (let i = stack.length - 1; i >= 0; i--) {
				if ((stack[i]!.qname ?? stack[i]!.name) === name) {
					idx = i;
					break;
				}
			}
			if (idx === -1) {
				const parent = stack[stack.length - 1] ?? null;
				failures.push(
					failure(
						"parse",
						"malformed",
						name,
						pathOf(parent),
						`close tag </${escapeFailureValue(name)}> has no open element`,
					),
				);
				continue;
			}
			// Anything still open above the match was never closed.
			for (let i = stack.length - 1; i > idx; i--) {
				const unclosed = stack[i]!;
				if (failures.length < MAX_GRAMMAR_FAILURES)
					failures.push(
						failure(
							"parse",
							"malformed",
							unclosed.name,
							pathOf(unclosed),
							`element not closed before </${escapeFailureValue(name)}>`,
						),
					);
			}
			const node = stack[idx]!;
			node.closeStart = at;
			node.end = at + m[0].length;
			for (let i = idx; i < stack.length; i++) {
				const q = stack[i]!.qname ?? stack[i]!.name;
				const c = (openCounts.get(q) ?? 1) - 1;
				if (c <= 0) openCounts.delete(q);
				else openCounts.set(q, c);
			}
			stack.length = idx;
			continue;
		}
		const parent = stack[stack.length - 1] ?? null;
		if (parent && parent.depth + 1 > MAX_PARSE_DEPTH) {
			failures.push(
				failure(
					"parse",
					"depth_exceeded",
					name,
					pathOf(parent),
					`nesting exceeds the parser safety cap of ${MAX_PARSE_DEPTH}; refusing to descend further`,
				),
			);
			truncated = true;
			break;
		}
		const nodeAttrs = parseAttrs(rawAttrs ?? "");
		// F-4: resolve the expanded namespace URI from the binding in scope
		// (self, then ancestors; default xmlns for unprefixed names), so FSM
		// checks can require URI equality instead of merging by local name.
		const nsUriOf = (attrName: string): string => {
			if (attrName in nodeAttrs) return nodeAttrs[attrName]!;
			for (let anc = parent; anc; anc = anc.parent)
				if (attrName in anc.attrs) return anc.attrs[attrName]!;
			return "";
		};
		const qPrefix = name.includes(":") ? name.slice(0, name.indexOf(":")) : "";
		const namespaceURI = qPrefix
			? qPrefix === "xml"
				? "http://www.w3.org/XML/1998/namespace"
				: qPrefix === "xmlns"
					? "http://www.w3.org/2000/xmlns/"
					: nsUriOf(`xmlns:${qPrefix}`)
			: nsUriOf("xmlns");
		const node: SpecNode = {
			name: localName,
			qname: name,
			namespaceURI,
			attrs: nodeAttrs,
			children: [],
			parent,
			depth: parent ? parent.depth + 1 : 1,
			start: at,
			openEnd: at + m[0].length,
			closeStart: at + m[0].length,
			end: at + m[0].length,
			selfClosing: selfClose === "/",
			text: "",
		};
		// F-5: align the exported local-name alias with the validator's resolution
		// (localAttrValue semantics, F-6 round-1: a genuine unprefixed attribute
		// wins; otherwise the first prefixed attribute whose bound URI equals the
		// element's own - no foreign-URI fallback), so attrs.* readers see the
		// name/from/to the FSM gate certified.
		// F-5 round-2: ONE pass over the attribute keys (prefix URIs cached per
		// element) instead of one localAttrValue scan per distinct local, which
		// was O(A^2) on an element with tens of thousands of never-matching
		// foreign-prefixed attributes despite MAX_PARSE_INPUT_LENGTH.
		{
			const genuine = genuineUnprefixedKeys.get(nodeAttrs);
			const keys = Object.keys(nodeAttrs);
			const snapshot = new Set(keys);
			const prefixUris = new Map<string, string | undefined>();
			const uriOfPrefix = (prefix: string): string | undefined => {
				if (prefixUris.has(prefix)) return prefixUris.get(prefix);
				let uri: string | undefined;
				const key = `xmlns:${prefix}`;
				for (let n: SpecNode | null = node; n; n = n.parent)
					if (key in n.attrs) {
						uri = n.attrs[key]!;
						break;
					}
				if (uri === undefined && prefix === "xml") uri = XML_NS_URI;
				prefixUris.set(prefix, uri);
				return uri;
			};
			const locals = new Set<string>();
			const sameNsPrefixed = new Map<string, string>();
			for (const k of keys) {
				if (k.startsWith("xmlns:")) continue;
				const local = k.slice(k.lastIndexOf(":") + 1);
				if (local === "xmlns" || local === "grammar" || local === "corr") continue;
				locals.add(local);
				if (!k.includes(":") || sameNsPrefixed.has(local)) continue;
				const uri = uriOfPrefix(k.slice(0, k.indexOf(":")));
				if (uri !== undefined && uri === (node.namespaceURI ?? ""))
					sameNsPrefixed.set(local, nodeAttrs[k]!);
			}
			for (const local of locals) {
				// Genuine unprefixed: parseAttrs already aliased its value - keep it.
				if (genuine ? genuine.has(local) : snapshot.has(local)) continue;
				const resolved = sameNsPrefixed.get(local);
				if (resolved === undefined) delete nodeAttrs[local];
				else nodeAttrs[local] = resolved;
			}
		}
		// F-28/F-40: duplicate attributes are malformed in real XML; unbound namespace
		// prefixes (element or attribute names) fail closed instead of passing here only.
		{
			const seenAttrs = new Set<string>();
			// F-5 round-2: lazy, memoised per element - pathOf(parent) copies
			// ancestor names (unbounded length) and must run only when an
			// attribute failure is actually emitted, never per attribute.
			let attrPath: string | undefined;
			const getAttrPath = (): string => {
				if (attrPath === undefined) {
					const p = pathOf(parent);
					attrPath = p === "/" ? `/${pathSegment(name)}` : `${p}/${pathSegment(name)}`;
				}
				return attrPath;
			};
			for (const am of (rawAttrs ?? "").matchAll(
				/([A-Za-z_][\w:.-]*)[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*')/g,
			)) {
				const attrName = am[1]!;
				if (!isValidQName(attrName) && failures.length < MAX_GRAMMAR_FAILURES) {
					failures.push(
						failure(
							"parse",
							"malformed",
							name,
							getAttrPath(),
							`invalid qualified attribute name ${escapeFailureValue(attrName)} on <${escapeFailureValue(name)}>`,
						),
					);
				}
				// F-6: duplicates are by expanded name (namespace URI + local), not local
				// name alone: unprefixed `name` (no namespace) and bound `ns:name` differ.
				const attrLocal = attrName.slice(attrName.lastIndexOf(":") + 1);
				const attrPrefix = attrName.includes(":") ? attrName.slice(0, attrName.indexOf(":")) : "";
				const attrUri =
					attrName === "xmlns" || attrPrefix === "xmlns"
						? "http://www.w3.org/2000/xmlns/"
						: attrPrefix === "xml"
							? "http://www.w3.org/XML/1998/namespace"
							: attrPrefix
								? nsUriOf(`xmlns:${attrPrefix}`)
								: "";
				const expanded = `${attrUri}\u0000${attrLocal}`;
				if (seenAttrs.has(expanded) && failures.length < MAX_GRAMMAR_FAILURES) {
					failures.push(
						failure(
							"parse",
							"malformed",
							name,
							getAttrPath(),
							`duplicate attribute ${escapeFailureValue(attrName)} on <${escapeFailureValue(name)}>`,
						),
					);
				}
				seenAttrs.add(expanded);
			}
			for (const [attrName, attrValue] of Object.entries(node.attrs)) {
				if (
					failures.length < MAX_GRAMMAR_FAILURES &&
					(attrName === "xmlns" || attrName.startsWith("xmlns:")) &&
					attrValue === ""
				) {
					failures.push(
						failure(
							"parse",
							"malformed",
							name,
							pathOf(node),
							`empty namespace binding ${escapeFailureValue(attrName)}="" on <${escapeFailureValue(name)}>; a namespace prefix must not be bound to an empty URI`,
						),
					);
				}
				// Reserved prefixes/URIs fail closed: xmlns must never be declared, xml
				// only to its standard URI, and the reserved URIs only to their prefix.
				if (attrName === "xmlns" || attrName.startsWith("xmlns:")) {
					const declaredPrefix = attrName === "xmlns" ? "" : attrName.slice("xmlns:".length);
					let reservedDetail: string | null = null;
					if (declaredPrefix === "xmlns")
						reservedDetail = `namespace prefix xmlns must not be declared (${escapeFailureValue(attrName)} on <${escapeFailureValue(name)}>)`;
					else if (declaredPrefix === "xml" && attrValue !== XML_NS_URI)
						reservedDetail = `reserved prefix xml must be bound only to ${XML_NS_URI} (${escapeFailureValue(attrName)}="${escapeFailureValue(attrValue)}" on <${escapeFailureValue(name)}>)`;
					else if (attrValue === XMLNS_NS_URI)
						reservedDetail = `namespace ${XMLNS_NS_URI} must not be bound to any prefix or as the default namespace (${escapeFailureValue(attrName)} on <${escapeFailureValue(name)}>)`;
					else if (attrValue === XML_NS_URI && declaredPrefix !== "xml")
						reservedDetail = `namespace ${XML_NS_URI} must be bound only to the reserved prefix xml (${escapeFailureValue(attrName)} on <${escapeFailureValue(name)}>)`;
					if (reservedDetail)
						if (failures.length < MAX_GRAMMAR_FAILURES)
							failures.push(failure("parse", "malformed", name, getAttrPath(), reservedDetail));
				}
			}
			if (qPrefix === "xmlns" && failures.length < MAX_GRAMMAR_FAILURES) {
				failures.push(
					failure(
						"parse",
						"malformed",
						name,
						pathOf(node),
						`reserved prefix xmlns must not be used as an element prefix (<${escapeFailureValue(name)}>)`,
					),
				);
			}
			const prefixes = new Set<string>();
			if (name.includes(":")) prefixes.add(name.slice(0, name.indexOf(":")));
			for (const k of Object.keys(node.attrs))
				if (k.includes(":")) prefixes.add(k.slice(0, k.indexOf(":")));
			for (const prefix of prefixes) {
				if (prefix === "xmlns" || prefix === "xml") continue;
				let bound = `xmlns:${prefix}` in node.attrs;
				for (let anc = parent; anc && !bound; anc = anc.parent)
					bound = `xmlns:${prefix}` in anc.attrs;
				if (!bound && failures.length < MAX_GRAMMAR_FAILURES)
					failures.push(
						failure(
							"parse",
							"malformed",
							name,
							pathOf(node),
							`unbound namespace prefix ${escapeFailureValue(prefix)}: on <${escapeFailureValue(name)}>`,
						),
					);
			}
		}
		if (parent) parent.children.push(node);
		if (!root && !parent) {
			root = node;
		} else if (!parent && root) {
			failures.push(
				failure(
					"parse",
					"malformed",
					name,
					`/${pathSegment(name)}`,
					"junk after document element: second root-level element after the root closed",
				),
			);
		}
		if (!node.selfClosing) {
			openCounts.set(name, (openCounts.get(name) ?? 0) + 1);
			stack.push(node);
		}
	}
	// F-50: truncation must not suppress unclosed failures - report root + deepest
	// still-open element (bounded, not one line per truncated ancestor).
	const unclosedReport = truncated
		? [
				...(root && stack.includes(root) ? [root] : []),
				...(stack.length > 0 && stack[stack.length - 1] !== root ? [stack[stack.length - 1]!] : []),
			]
		: stack;
	// F-6: critical truncation diagnostics (depth_exceeded/unclosed) must
	// survive a full failure list - they replace the last non-critical entry
	// instead of being silently dropped by the capped push that filled the
	// list with earlier trivia during the main scan.
	const criticalSeen = new Set<GrammarFailure>();
	// F-5: a depth_exceeded pushed during the main scan never went through
	// pushCritical, so seed it here or a later pushCritical evicts it when the
	// list is exactly full (specMaxDepth would then clamp the truncated tree).
	for (const f of failures)
		if (f.check === "parse" && f.code === "depth_exceeded") criticalSeen.add(f);
	const pushCritical = (item: GrammarFailure): void => {
		criticalSeen.add(item);
		if (failures.length < MAX_GRAMMAR_FAILURES) {
			failures.push(item);
			return;
		}
		// Replace only a non-critical entry: scanning to index 0 and overwriting
		// whatever sits there evicts an earlier critical (F-6). When every retained
		// entry is critical, drop the new one instead of evicting or duplicating.
		let at = failures.length - 1;
		while (at >= 0 && criticalSeen.has(failures[at]!)) at--;
		if (at < 0) {
			criticalSeen.delete(item);
			return;
		}
		failures[at] = item;
	};
	if (truncated && stack.length > 0 && !failures.some((f) => f.code === "depth_exceeded")) {
		const deepest = stack[stack.length - 1]!;
		pushCritical(
			failure(
				"parse",
				"depth_exceeded",
				deepest.name,
				pathOf(deepest),
				`nesting exceeds the parser safety cap of ${MAX_PARSE_DEPTH}; refusing to descend further`,
			),
		);
	}
	for (const unclosed of unclosedReport) {
		if (unclosed === root) {
			pushCritical(
				failure(
					"parse",
					"unclosed_root",
					unclosed.name,
					pathOf(unclosed),
					"root element not closed",
				),
			);
		} else {
			pushCritical(
				failure("parse", "malformed", unclosed.name, pathOf(unclosed), "element not closed"),
			);
		}
	}
	if (
		!root ||
		root.qname !== root.name ||
		!ROOT_TAGS.includes(root.name as (typeof ROOT_TAGS)[number])
	) {
		// F-5: no_root is failures[0] by contract - rebuild explicitly so it
		// survives even when >MAX earlier parse failures filled the capped list.
		const noRoot = failure(
			"parse",
			"no_root",
			"",
			"/",
			"artefact has no root element; a rendered plan-text fragment is not a canonical spec record",
		);
		// Rebuild within the cap explicitly (F-6): criticals retained by
		// pushCritical must survive ahead of the capped tail (a plain
		// slice(0, cap-1) dropped a critical sitting at the last index),
		// and no second no_root entry may ride along in the rest.
		const rebuilt: GrammarFailure[] = [noRoot];
		const seenRetained = new Set<GrammarFailure>([noRoot]);
		for (const f of failures) {
			if (f.code === "no_root" || seenRetained.has(f) || !criticalSeen.has(f)) continue;
			rebuilt.push(f);
			seenRetained.add(f);
		}
		for (const f of failures) {
			if (f.code === "no_root" || seenRetained.has(f)) continue;
			rebuilt.push(f);
			seenRetained.add(f);
		}
		if (rebuilt.length > MAX_GRAMMAR_FAILURES) rebuilt.length = MAX_GRAMMAR_FAILURES;
		failures.length = 0;
		failures.push(...rebuilt);
		return { root: null, failures };
	}
	if (
		doctypeName !== null &&
		(root.qname ?? root.name) !== doctypeName &&
		failures.length < MAX_GRAMMAR_FAILURES
	) {
		failures.push(
			failure(
				"parse",
				"malformed",
				root.name,
				pathOf(root),
				`DOCTYPE name ${escapeFailureValue(doctypeName)} does not match the root element name`,
			),
		);
	}
	// Fill direct text for emptiness checks - iteratively, so nesting depth can
	// never overflow the call stack before the depth checks run (F-20). Each node's
	// direct text depends only on its own spans and its children's, never on theirs.
	const stack2: SpecNode[] = [root];
	while (stack2.length > 0) {
		const node = stack2.pop()!;
		let text = "";
		let textCursor = node.openEnd;
		for (const child of node.children) {
			text += cleanTextSlice(xml.slice(textCursor, child.start));
			textCursor = child.end;
		}
		text += cleanTextSlice(xml.slice(textCursor, node.closeStart));
		node.text = text;
		for (let i = node.children.length - 1; i >= 0; i--) stack2.push(node.children[i]!);
	}
	truncateFailures(failures);
	return { root, failures };
}

function walk(start: SpecNode, visit: (n: SpecNode) => void): void {
	// Iterative pre-order traversal (F-20): document order, no call-stack depth.
	const pending: SpecNode[] = [start];
	while (pending.length > 0) {
		const node = pending.pop()!;
		visit(node);
		for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
	}
}

/** All text in a subtree (direct text of every descendant), for emptiness checks. */
function subtreeText(node: SpecNode): string {
	let text = "";
	walk(node, (n) => {
		text += n.text;
	});
	return text;
}

function isCore(tag: string): boolean {
	return CORE_TAGS.has(tag);
}

function isRootAllowedSpawn(tag: string): boolean {
	const entry = registryEntry(tag);
	if (!entry) return true; // An unregistered instance-named section is read as a surface (§3.1).
	return entry.root;
}

/** Surface-like: an instance-named unregistered section, or a registered surface-type tag.
 * Registered spec-wide sections (MERGE_GATE, SECURITY_REVIEW, WORKFLOW, DATA_FLOWS, ...)
 * are root-allowed but are not surfaces, so they are neither PHASE-repeatable parents
 * nor orphan re-nesting candidates. */
function isSurfaceLikeTag(tag: string): boolean {
	const entry = registryEntry(tag);
	return !entry || entry.type === "surface";
}

/** Root-spawn tags (registry `root: false`): never direct children of the root, in any
 * case or namespace - the same set the live gate in run.ts rejects as root_spawn. */
const ROOT_SPAWN_TAGS: readonly string[] = ["MERGE_GATE", "SECRETS", "SECURITY_REVIEW"];

/** Tags that are subsection vocabulary and therefore orphans when found at the root (§7.3). */
function isOrphanAtRoot(node: SpecNode): boolean {
	if (node.parent === null || node.parent.parent !== null) return false;
	// F-58/F-8: MERGE_GATE/SECRETS/SECURITY_REVIEW at root are not orphan_spawn;
	// validateSpecGrammar emits the dedicated root_spawn failure for them instead,
	// so both the live gate and toCanonicalSpecRecord's full gate reject them.
	if (ROOT_SPAWN_TAGS.includes(node.name.toUpperCase())) return false;
	// F-7: orphan/core classification is by expanded name. A foreign-namespace
	// element is not grammar vocabulary at root, and a foreign-namespace
	// same-local core tag does not occupy the core slot (see skeleton check).
	if (nsOf(node) !== nsOf(node.parent)) return false;
	if (CORE_TAGS.has(node.name)) return false;
	return !isRootAllowedSpawn(node.name);
}

/** Validate a canonical spec record against the grammar (GRAMMAR §7 checks 1-4). */
export function validateSpecGrammar(xml: string): SpecValidation {
	const { root, failures } = parseSpec(xml);
	const warnings: GrammarWarning[] = cappedList<GrammarWarning>(MAX_GRAMMAR_WARNINGS);
	if (!root) {
		truncateFailures(failures);
		return { ok: false, failures, warnings, root: null };
	}
	// F-6: a parse failure short-circuits every later check. The tolerant tree
	// is partial after a malformed element (siblings may be nested inside the
	// unclosed element, stages may be dropped), so skeleton/nesting/duplicate
	// verdicts computed from it are unreliable and their failure lists
	// incomplete (and a malformed record must never be reported ok on the
	// strength of the checks that happen to survive). Parse failures alone
	// are the complete, honest verdict for a malformed record.
	if (failures.length > 0) {
		truncateFailures(failures);
		return { ok: false, failures, warnings, root };
	}

	// §7.5 warning: edition stamp (V7) - surfaced, not a hard failure (D-G6: session record only).
	if (root.attrs.grammar !== GRAMMAR_EDITION) {
		warnings.push(
			warning(
				"grammar_stamp_missing",
				root.name,
				pathOf(root),
				`root does not carry grammar="${GRAMMAR_EDITION}" (V7)`,
			),
		);
	}

	// Check 2 - skeleton (§7.2, D-G4: present-and-possibly-empty).
	for (const alternatives of GRAMMAR_CORE_CHILDREN) {
		if (
			!alternatives.some((name) =>
				root.children.some((c) => c.name === name && nsOf(c) === nsOf(root)),
			)
		) {
			failures.push(
				failure(
					"skeleton",
					"missing_child",
					alternatives[0]!,
					pathOf(root),
					"grammar-required core child absent",
				),
			);
		}
	}
	// F-1: CONTEXT/APP_CONTEXT are alternatives - exactly one, never both.
	if (
		root.children.some((c) => c.name === "CONTEXT" && nsOf(c) === nsOf(root)) &&
		root.children.some((c) => c.name === "APP_CONTEXT" && nsOf(c) === nsOf(root))
	) {
		failures.push(
			failure(
				"skeleton",
				"conflicting_child",
				"APP_CONTEXT",
				pathOf(root),
				"CONTEXT and APP_CONTEXT are alternatives; exactly one of them must be present",
			),
		);
	}
	// F-19: a RESEARCH spec's AMBIGUITIES must be non-empty (P-R1) - presence alone
	// passes for every other root type, but an empty/self-closing section fails here.
	// Text in descendant AMBIGUITY rows counts.
	if (root.name === "RESEARCH_PROMPT") {
		const ambiguities = root.children.find(
			(c) => c.name === "AMBIGUITIES" && nsOf(c) === nsOf(root),
		);
		if (ambiguities && subtreeText(ambiguities).trim() === "") {
			failures.push(
				failure(
					"skeleton",
					"empty_ambiguities",
					"AMBIGUITIES",
					pathOf(ambiguities),
					"RESEARCH spec AMBIGUITIES must be non-empty (P-R1)",
				),
			);
		}
	}

	// F-4: root-level MERGE_GATE/SECRETS/SECURITY_REVIEW (any case/namespace, as in
	// run.ts) are root spawns - registry root:false. Emitted here, not as
	// orphan_spawn (isOrphanAtRoot exempts them), so validateSpecGrammar is never
	// weaker than the live gate and toCanonicalSpecRecord rejects the same shape.
	for (const child of root.children) {
		if (!ROOT_SPAWN_TAGS.includes(child.name.toUpperCase())) continue;
		if (failures.length >= MAX_GRAMMAR_FAILURES) break;
		failures.push(
			failure(
				"nesting",
				"root_spawn",
				child.name,
				pathOf(child),
				"spawned tag at root; belongs under its surface, never at root (GRAMMAR §3)",
			),
		);
	}

	// Check 3 - nesting (§7.3) + Check 4 - duplicates (§7.4), one walk.
	const depthSuppressed = new Set<SpecNode>();
	walk(root, (node) => {
		// The depth cap governs section nesting (§5 W3). FSM elements in structural
		// position (STATE under STATES, TRANSITION under TRANSITIONS, GUARD/ENTRY/EXIT
		// leaves) are exempt by position, not by name anywhere (F-1) - so an FSM under a
		// sub-surface (STATES at depth 4, leaves at depth 6) counts its containers only.
		// F-8: O(1) ancestor check - walk visits parents before children, so a
		// node has an exceeding ancestor iff its parent is in depthSuppressed
		// (itself exceeding, or suppressed for the same reason; F-50/F-6).
		const exceedsDepth = node.depth > MAX_DEPTH && !isDepthExempt(node);
		const ancestorExceeds = node.parent !== null && depthSuppressed.has(node.parent);
		if (exceedsDepth || ancestorExceeds) depthSuppressed.add(node);
		if (exceedsDepth) {
			if (!ancestorExceeds && failures.length < MAX_GRAMMAR_FAILURES)
				failures.push(
					failure(
						"nesting",
						"depth_exceeded",
						node.name,
						pathOf(node),
						`depth ${node.depth} exceeds the cap of ${MAX_DEPTH} (W3); promote a surface or use prose`,
					),
				);
		}
		const requiredParent = structuralParentRequirement(node);
		if (
			requiredParent &&
			!hasRequiredStructuralParent(node) &&
			failures.length < MAX_GRAMMAR_FAILURES
		) {
			failures.push(
				failure(
					"nesting",
					"structural_parent",
					node.name,
					pathOf(node),
					requiredParent === "*_FLOW"
						? `<${node.name}> must nest directly under a *_FLOW element, not <${node.parent?.name ?? "(none)"}>`
						: `<${node.name}> must nest directly under <${requiredParent}>, not <${node.parent?.name ?? "(none)"}>`,
				),
			);
		}
		if (isOrphanAtRoot(node) && failures.length < MAX_GRAMMAR_FAILURES) {
			failures.push(
				failure(
					"nesting",
					"orphan_spawn",
					node.name,
					pathOf(node),
					"spawned tag at root; belongs under its surface (GRAMMAR §3)",
				),
			);
		}
		// F-8: capped warnings must not pay pathOf formatting past the cap.
		if (warnings.length < MAX_GRAMMAR_WARNINGS) {
			if (GENERIC_CONTAINER_TAGS.has(node.name) && !isCore(node.name)) {
				warnings.push(
					warning(
						"generic_container",
						node.name,
						pathOf(node),
						"generic container tag (W2); name the instance, not the category",
					),
				);
			} else if (!isCore(node.name) && !isRegisteredTag(node.name) && node !== root) {
				warnings.push(
					warning(
						"grammar_extension_proposed",
						node.name,
						pathOf(node),
						"provisional coinage not in the tag registry (V6); register it by PR or reuse an existing tag",
					),
				);
			}
		}
		// Duplicate siblings under this parent (§7.4).
		const seen = new Map<string, SpecNode>();
		for (const child of node.children) {
			if (isRepeatableSibling(node, child.name, nsOf(child))) continue;
			// F-7: duplicates are by expanded name (namespace URI + local name);
			// same-local siblings in distinct namespaces are legal, non-duplicates.
			const key = `${nsOf(child)}\u0000${child.name}`;
			const prior = seen.get(key);
			if (prior) {
				if (failures.length >= MAX_GRAMMAR_FAILURES) continue;
				failures.push(
					failure(
						"duplicate",
						"duplicate_surface",
						child.name,
						pathOf(node),
						"second sibling section with this tag; merge into the first",
					),
				);
			} else seen.set(key, child);
		}
	});
	// FSM integrity (§4.2/§7.3, F-2/F-3, F-16/F-17): EVERY TRANSITION anywhere - under a
	// TRANSITIONS container in any layout, or directly under a surface - is checked,
	// including transitions whose from/to are missing or empty. Declared states are scoped
	// per surface: the climb stops at the transition's top-level surface (the root child's
	// subtree), never the whole document, so a sibling surface's STATES cannot satisfy it.
	// A transition directly under the root sees only root-level STATES sections.
	{
		const transitions: SpecNode[] = [];
		// One grouping pass over the whole tree (carrying each node's top-level
		// surface) builds every per-surface/per-URI declared set, so a transition
		// rebound to a distinct URI is an O(1) lookup, never a subtree rescan.
		const scopeDeclared = new Map<SpecNode, Map<string, Set<string>>>();
		const scopeHasOwn = new Map<SpecNode, Set<string>>();
		const rootDeclaredByUri = new Map<string, Set<string>>();
		for (const s of root.children) {
			if (s.name !== "STATES") continue;
			const uri = nsOf(s);
			let set = rootDeclaredByUri.get(uri);
			if (!set) {
				set = new Set();
				rootDeclaredByUri.set(uri, set);
			}
			for (const state of s.children) {
				// F-6/F-7: declare the trimmed name (matching the emptiness test
				// and transition lookup); a repeat in the same scope is ambiguous.
				const nm = localAttrValue(state, "name")?.trim();
				if (state.name !== "STATE" || nsOf(state) !== uri || !nm) continue;
				if (set.has(nm) && failures.length < MAX_GRAMMAR_FAILURES)
					failures.push(
						failure(
							"nesting",
							"fsm_duplicate_state",
							"STATE",
							pathOf(state),
							`duplicate STATE name "${escapeFailureValue(nm)}" in this surface; merge into the first declaration`,
						),
					);
				set.add(nm);
			}
		}
		const pendingTop: { node: SpecNode; top: SpecNode }[] = [{ node: root, top: root }];
		while (pendingTop.length > 0) {
			const { node: n, top } = pendingTop.pop()!;
			if (n.name === "TRANSITION") transitions.push(n);
			// F-16: a STATE with no (or empty) name declares nothing - fail it rather
			// than silently skipping it when building the declared set.
			if (
				n.name === "STATE" &&
				n.parent?.name === "STATES" &&
				nsOf(n) === nsOf(n.parent) &&
				!localAttrValue(n, "name")?.trim() &&
				failures.length < MAX_GRAMMAR_FAILURES
			) {
				failures.push(
					failure(
						"nesting",
						"fsm_unnamed_state",
						"STATE",
						pathOf(n),
						"STATE has no non-empty name attribute; it declares no state",
					),
				);
			}
			if (n.name === "STATES") {
				const uri = nsOf(n);
				let has = scopeHasOwn.get(top);
				if (!has) {
					has = new Set();
					scopeHasOwn.set(top, has);
				}
				has.add(uri);
				let byUri = scopeDeclared.get(top);
				if (!byUri) {
					byUri = new Map();
					scopeDeclared.set(top, byUri);
				}
				let declared = byUri.get(uri);
				if (!declared) {
					declared = new Set();
					byUri.set(uri, declared);
				}
				for (const s of n.children) {
					// F-6/F-7: trimmed declaration; duplicates in the same scope
					// fail. Root-direct STATES are reported by the root loop above.
					const nm = localAttrValue(s, "name")?.trim();
					if (s.name !== "STATE" || nsOf(s) !== uri || !nm) continue;
					if (declared.has(nm) && n.parent !== root && failures.length < MAX_GRAMMAR_FAILURES)
						failures.push(
							failure(
								"nesting",
								"fsm_duplicate_state",
								"STATE",
								pathOf(s),
								`duplicate STATE name "${escapeFailureValue(nm)}" in this surface; merge into the first declaration`,
							),
						);
					declared.add(nm);
				}
			}
			for (let i = n.children.length - 1; i >= 0; i--) {
				const child = n.children[i]!;
				pendingTop.push({ node: child, top: n === root ? child : top });
			}
		}
		// F-48: exactly one scope per transition - its top-level surface subtree (root
		// child). STATES may nest at any depth / in a sibling sub-surface of that
		// surface; never union multiple ancestor scopes, never cross to another surface.
		// A root-level transition sees only root-direct STATES sections.
		// F-4: declared states are scoped by expanded namespace URI as well as
		// surface - a TRANSITION in urn:b never sees STATEs declared in urn:a
		// (or rebound prefixes), matching a namespace-aware consumer.
		// F-5: unresolved scopes get a fresh empty set per lookup, never a shared
		// mutable one another scope/lookup could pollute.
		const declaredFor = (t: SpecNode): ReadonlySet<string> => {
			const uri = t.namespaceURI ?? "";
			if (t.parent === root) return rootDeclaredByUri.get(uri) ?? new Set<string>();
			let top = t;
			while (top.parent && top.parent !== root) top = top.parent;
			if (scopeHasOwn.get(top)?.has(uri))
				return scopeDeclared.get(top)?.get(uri) ?? new Set<string>();
			// F-8: exactly one scope - the root-direct fallback applies ONLY to
			// a root-level FSM container (TRANSITIONS/STATES), never to a core
			// section (SCOPE, CONSTRAINTS, ...) or a registered spec-wide
			// section (WORKFLOW, SECURITY_REVIEW, ...) that merely lacks STATES
			// of its own; scope must not leak by registration accident.
			// F-11 (round-1): only a TRANSITION directly under that container
			// qualifies - one nested under a WRAP inside root TRANSITIONS must
			// not leak root scope, matching a WRAP at root under a surface.
			if ((top.name === "TRANSITIONS" || top.name === "STATES") && t.parent === top)
				return rootDeclaredByUri.get(uri) ?? new Set<string>();
			return new Set<string>();
		};
		const seenTransitions = new Map<SpecNode, Set<string>>();
		for (const t of transitions) {
			const declared = declaredFor(t);
			for (const endpoint of ["from", "to"] as const) {
				// F-17 (round-1): cap emission during the scan, as for unnamed
				// STATE above - cappedList bounds retention, this bounds formatting.
				if (failures.length >= MAX_GRAMMAR_FAILURES) break;
				const target = localAttrValue(t, endpoint);
				if (!target?.trim()) {
					failures.push(
						failure(
							"nesting",
							"fsm_dangling_transition",
							"TRANSITION",
							pathOf(t),
							`${endpoint} attribute missing or empty on TRANSITION`,
						),
					);
				} else if (!declared.has(target.trim())) {
					failures.push(
						failure(
							"nesting",
							"fsm_dangling_transition",
							"TRANSITION",
							pathOf(t),
							`${endpoint}="${escapeFailureValue(target)}" names no declared STATE in this surface`,
						),
					);
				}
			}
			// F-4: only a GUARD in the transition's own namespace counts.
			const guards = t.children.filter(
				(c) => c.name === "GUARD" && (c.namespaceURI ?? "") === (t.namespaceURI ?? ""),
			).length;
			if (guards !== 1 && failures.length < MAX_GRAMMAR_FAILURES) {
				failures.push(
					failure(
						"nesting",
						"fsm_guard_count",
						"TRANSITION",
						pathOf(t),
						`transition carries ${guards} GUARD elements; exactly one is required (write <GUARD>always</GUARD> when unconditional)`,
					),
				);
			}
			// F-7: an identical TRANSITION (same surface scope + namespace,
			// trimmed from/to, same guard text) is an ambiguous duplicate row.
			{
				let top: SpecNode = t.parent === root ? root : t;
				while (top.parent && top.parent !== root) top = top.parent;
				// declaredFor resolves a direct child of a root-level
				// TRANSITIONS/STATES container against rootDeclaredByUri, so
				// key it by root like a root-direct TRANSITION.
				if ((top.name === "TRANSITIONS" || top.name === "STATES") && t.parent === top) top = root;
				let seen = seenTransitions.get(top);
				if (!seen) {
					seen = new Set();
					seenTransitions.set(top, seen);
				}
				const guardText = t.children
					.filter((c) => c.name === "GUARD" && (c.namespaceURI ?? "") === (t.namespaceURI ?? ""))
					.map((c) => subtreeText(c).trim())
					.join("\u0000");
				const fromT = localAttrValue(t, "from")?.trim() ?? "";
				const toT = localAttrValue(t, "to")?.trim() ?? "";
				const key = `${t.namespaceURI ?? ""}\u0000${fromT}\u0000${toT}\u0000${guardText}`;
				if (seen.has(key) && failures.length < MAX_GRAMMAR_FAILURES)
					failures.push(
						failure(
							"nesting",
							"fsm_duplicate_transition",
							"TRANSITION",
							pathOf(t),
							`duplicate TRANSITION from="${escapeFailureValue(fromT)}" to="${escapeFailureValue(toT)}" with identical guard in this surface`,
						),
					);
				seen.add(key);
			}
		}
	}
	// Vocabulary doublets (§7.4, V4, F-14): only a ROOT-level singular doubles the core
	// plural. A singular nested under its plural/surface (CONSTRAINT under CONSTRAINTS,
	// ASSUMPTION under a surface) is a legitimate local row, not a doublet.
	for (const child of root.children) {
		if (nsOf(child) !== nsOf(root)) continue; // F-7: foreign-ns singular is not the core doublet
		const plural = SINGULAR_DOUBLET_OF.get(child.name);
		if (plural) {
			failures.push(
				failure(
					"duplicate",
					"vocabulary_doublet",
					child.name,
					pathOf(child),
					`singular doublet of core <${plural}> (V4)`,
				),
			);
		}
	}
	truncateFailures(failures);
	return { ok: failures.length === 0, failures, warnings, root };
}

export interface RepairOutcome {
	xml: string;
	/** Human-readable list of the repairs actually attempted, in order (§7.6). */
	repairs: string[];
	/** Full re-validation of the repaired record. Still failing ⇒ the spec is rejected. */
	result: SpecValidation;
}

function elementSlice(xml: string, node: SpecNode): string {
	return xml.slice(node.start, node.end);
}

function innerSlice(xml: string, node: SpecNode): string {
	return xml.slice(node.openEnd, node.closeStart);
}

/**
 * The one repair pass (GRAMMAR §7.6, normative). Mechanical and content-preserving only:
 * normalise singular doublets, merge exact duplicate siblings, re-nest an orphan spawn when
 * exactly one well-formed surface candidate exists. It never invents content - a
 * `missing_child` is never repairable - never renames a tag, and is a single pass: callers
 * must not loop it. The repaired record is re-validated in full; a still-failing result is a
 * rejection carrying the failure list.
 * F-41/F-6: all phases share one budget of 100 one-repair reparses in total
 * (not 100 per phase), bounding work even for pathological counts near the size cap.
 */
export function repairSpecOnce(input: string): RepairOutcome {
	// F-67: oversize input is rejected without the per-phase reparse loops.
	if (input.length > MAX_PARSE_INPUT_LENGTH) {
		return { xml: input, repairs: [], result: validateSpecGrammar(input) };
	}
	let xml = input;
	const repairs: string[] = [];

	// 1. Merge ROOT singular doublets into an ALREADY-PRESENT plural core section
	// (F-6): a lone singular with no plural sibling is reported
	// (vocabulary_doublet), never renamed in place - renaming would invent the
	// plural section and silently change semantics (§7.6: never invents/merges
	// distinct concepts). Each iteration splices spans from ONE parse in
	// descending-offset order, so a singular before the plural cannot shift it.
	const spliceDesc = (ops: { start: number; end: number; text: string }[]): void => {
		for (const op of [...ops].sort((a, b) => b.start - a.start)) {
			xml = xml.slice(0, op.start) + op.text + xml.slice(op.end);
		}
	};
	// F-49: an unclosed element has end===openEnd (default span); splicing it would
	// move/delete only its open tag and strand its content. Closed/self-closing only.
	// F-55: splicing also requires every descendant closed (an unclosed descendant's
	// default span would strand its content outside the moved/merged section).
	// F-7: memoised per node (WeakMap keyed by the parsed node), computed once
	// per parse in post-order, so repeat checks are O(1) instead of O(subtree).
	const wfMemo = new WeakMap<SpecNode, boolean>();
	const subtreeWellFormed = (node: SpecNode): boolean => {
		const hit = wfMemo.get(node);
		if (hit !== undefined) return hit;
		const order: SpecNode[] = [];
		const pending: SpecNode[] = [node];
		while (pending.length > 0) {
			const n = pending.pop()!;
			if (wfMemo.has(n)) continue;
			order.push(n);
			for (const c of n.children) pending.push(c);
		}
		for (let i = order.length - 1; i >= 0; i--) {
			const n = order[i]!;
			if (wfMemo.has(n)) continue;
			const own = n.selfClosing || (n.end > n.openEnd && n.closeStart >= n.openEnd);
			wfMemo.set(n, own && n.children.every((c) => wfMemo.get(c) === true));
		}
		return wfMemo.get(node) === true;
	};
	// F-7: strip exactly the parser-confirmed self-closing slash (the char
	// before `>` on a selfClosing node); never strip a `/` from a quoted
	// attribute value on a non-self-closing tag.
	const openAttrs = (node: SpecNode): string => {
		const raw = xml
			.slice(node.start + 1 + (node.qname ?? node.name).length, node.openEnd)
			.replace(/>$/, "");
		return node.selfClosing ? raw.replace(/\/$/, "") : raw;
	};
	// F-6: a splice is namespace-safe only if every prefix (or the default
	// namespace) relied on by the moved content resolves to the SAME URI at
	// its destination as at its origin. Declarations inside the moved slice
	// travel with it; declarations on a discarded open tag (merge) or shadowed
	// by the destination surface (re-nesting) do not.
	const bindingOf = (node: SpecNode, prefix: string): string | undefined => {
		const key = prefix === "" ? "xmlns" : `xmlns:${prefix}`;
		if (key in node.attrs) return node.attrs[key];
		// F-8: the xml/xmlns prefixes have fixed URIs even with no explicit
		// binding, so a use of them never compares equal to an unbound prefix.
		if (prefix === "xml") return "http://www.w3.org/XML/1998/namespace";
		if (prefix === "xmlns") return "http://www.w3.org/2000/xmlns/";
		return undefined;
	};
	const collectNsUses = (roots: SpecNode[]): { node: SpecNode; prefix: string }[] => {
		const uses: { node: SpecNode; prefix: string }[] = [];
		for (const r of roots)
			walk(r, (n) => {
				const q = n.qname ?? n.name;
				uses.push({ node: n, prefix: q.includes(":") ? q.slice(0, q.indexOf(":")) : "" });
				for (const k of Object.keys(n.attrs)) {
					if (k === "xmlns" || k.startsWith("xmlns:") || !k.includes(":")) continue;
					uses.push({ node: n, prefix: k.slice(0, k.indexOf(":")) });
				}
			});
		return uses;
	};
	// Merging `later`'s innerSlice into `first` discards later's open tag.
	const mergeNamespaceSafe = (first: SpecNode, later: SpecNode): boolean => {
		// F-8: merging discards later's open tag; the per-use check below
		// proves each moved use resolves to the same URI at the destination
		// (an identical binding on the kept first element therefore merges,
		// a rebound/foreign one refuses).
		for (const use of collectNsUses(later.children)) {
			let orig: string | undefined;
			let dest: string | undefined;
			for (let n: SpecNode | null = use.node; n && orig === undefined; n = n.parent)
				orig = bindingOf(n, use.prefix);
			for (let n: SpecNode | null = use.node; n && n !== later && dest === undefined; n = n.parent)
				dest = bindingOf(n, use.prefix);
			if (dest === undefined) dest = bindingOf(first, use.prefix);
			// Destination ancestors are first's (the moved slice lands inside
			// first), including the default-namespace binding (prefix "").
			for (let n = first.parent; n && dest === undefined; n = n.parent)
				dest = bindingOf(n, use.prefix);
			if ((orig ?? "") !== (dest ?? "")) return false;
		}
		return true;
	};
	// Re-nesting the orphan element under `surface` inserts surface's bindings
	// between the orphan and the root bindings it originally resolved against.
	const renestNamespaceSafe = (orphan: SpecNode, surface: SpecNode): boolean => {
		for (const use of collectNsUses([orphan])) {
			let orig: string | undefined;
			let dest: string | undefined;
			for (let n: SpecNode | null = use.node; n && orig === undefined; n = n.parent)
				orig = bindingOf(n, use.prefix);
			for (let n: SpecNode | null = use.node; n && dest === undefined; n = n.parent) {
				dest = bindingOf(n, use.prefix);
				if (n === orphan) break;
			}
			for (let n: SpecNode | null = surface; n && dest === undefined; n = n.parent)
				dest = bindingOf(n, use.prefix);
			if ((orig ?? "") !== (dest ?? "")) return false;
		}
		return true;
	};
	// F-6: shared reparse budget across all three phases (100 total, not per phase).
	// F-9 round-1: large inputs get a far smaller budget - each reparse re-walks
	// the whole tree, so 100 reparses of a ~500KB wide duplicate set is ~50MB of
	// re-scanning; a still-failing result is reported honestly instead.
	const repairBudget = input.length > 100_000 ? 10 : 100;
	let repairsUsed = 0;
	while (repairsUsed < repairBudget) {
		repairsUsed++;
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let s: SpecNode | null = null;
		let p: SpecNode | null = null;
		for (const c of parsed.root.children) {
			if (
				!SINGULAR_DOUBLET_OF.has(c.name) ||
				nsOf(c) !== nsOf(parsed.root!) ||
				!subtreeWellFormed(c)
			)
				continue;
			const candPlural = SINGULAR_DOUBLET_OF.get(c.name)!;
			const candP =
				parsed.root.children.find((x) => x.name === candPlural && nsOf(x) === nsOf(c)) ?? null;
			if (!candP) continue; // F-6: no plural present - report only, never rename lone singular
			if (!subtreeWellFormed(candP)) continue; // F-49/F-55: never splice an unclosed plural
			// F-6: mergeNamespaceSafe(candP, c) treats candP as the kept
			// destination and c (the singular) as the discarded open tag;
			// refuse outright when the destination plural itself carries a
			// namespace declaration, whose binding would silently rebind
			// every unprefixed/prefixed use in the moved singular content.
			if (Object.keys(candP.attrs).some((k) => k === "xmlns" || k.startsWith("xmlns:"))) continue;
			if (candP && !mergeNamespaceSafe(candP, c)) continue; // F-6: discarded open-tag bindings
			// F-10: merging discards the singular's open tag; refuse when it
			// carries non-xmlns attributes, which would be lost silently.
			if (Object.keys(c.attrs).some((k) => k !== "xmlns" && !k.startsWith("xmlns:"))) continue;
			s = c;
			p = candP;
			break;
		}
		if (!s) break;
		const plural = SINGULAR_DOUBLET_OF.get(s.name)!;
		const inner = s.selfClosing ? "" : innerSlice(xml, s);
		if (p && !p.selfClosing) {
			spliceDesc([
				{ start: p.closeStart, end: p.closeStart, text: inner },
				{ start: s.start, end: s.end, text: "" },
			]);
		} else if (p) {
			spliceDesc([
				{
					start: p.start,
					end: p.end,
					text: `<${p.qname ?? p.name}${openAttrs(p)}>${innerSlice(xml, p)}${inner}</${p.qname ?? p.name}>`,
				},
				{ start: s.start, end: s.end, text: "" },
			]);
		}
		// No else branch (F-6): p is always the pre-existing plural (checked above);
		// a lone singular is left untouched so re-validation still reports it.
		repairs.push(`normalised doublet <${s.qname ?? s.name}> into <${plural}>`);
	}

	// 2. Merge exact duplicate sibling sections into the first, in document order (F-5).
	// Both spans come from ONE parse and splice in descending-offset order - no re-parse
	// first/second-match hunting by parent.start, which could hit the wrong element.
	while (repairsUsed < repairBudget) {
		repairsUsed++;
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let dup: { first: SpecNode; later: SpecNode } | null = null;
		walk(parsed.root, (node) => {
			if (dup) return;
			const seen = new Map<string, SpecNode>();
			for (const child of node.children) {
				if (isRepeatableSibling(node, child.name, nsOf(child))) continue;
				if (!subtreeWellFormed(child)) continue; // F-49/F-55: unclosed dup stays a parse failure, never spliced
				const key = `${nsOf(child)}\u0000${child.name}`; // F-7: merge only same expanded name
				const prior = seen.get(key);
				// F-6 (round-2): symmetric well-formedness - never splice into a
				// malformed first occurrence (unclosed span strands later content).
				if (prior && !subtreeWellFormed(prior)) continue;
				if (prior) {
					// F-10 (phase 1): merging discards later's open tag; refuse when it
					// carries non-xmlns attributes, which would be lost silently.
					if (Object.keys(child.attrs).some((k) => k !== "xmlns" && !k.startsWith("xmlns:")))
						continue;
					// F-6: never merge when later's discarded xmlns declarations
					// (or first's shadowing ones) would rebind inner content.
					if (mergeNamespaceSafe(prior, child)) {
						dup = { first: prior, later: child };
						return;
					}
					continue;
				}
				seen.set(key, child);
			}
		});
		if (!dup) break;
		const { first, later }: { first: SpecNode; later: SpecNode } = dup;
		const inner = later.selfClosing ? "" : innerSlice(xml, later);
		if (first.selfClosing) {
			spliceDesc([
				{
					start: first.start,
					end: first.end,
					text: `<${first.qname ?? first.name}${openAttrs(first)}>${inner}</${first.qname ?? first.name}>`,
				},
				{ start: later.start, end: later.end, text: "" },
			]);
		} else {
			spliceDesc([
				{ start: first.closeStart, end: first.closeStart, text: inner },
				{ start: later.start, end: later.end, text: "" },
			]);
		}
		repairs.push(`merged duplicate sibling <${later.qname ?? later.name}> into its first section`);
	}

	// 3. Re-nest an orphan spawn under its surface when exactly one candidate exists (F-6).
	// Self-closing surfaces are never candidates (insertion would corrupt them); removal
	// and insertion splice from ONE parse in descending-offset order.
	// F-5: only inherently surface-bound types may be re-nested. Spec-wide-capable
	// groupings (decision/risk, e.g. HOSTING_DECISION) are never laundered into a
	// surface by repair; they stay orphan failures for a human/model to place.
	const RENESTABLE_TYPES = new Set(["surface", "fsm", "workflow", "constraint", "data-flow"]);
	while (repairsUsed < repairBudget) {
		repairsUsed++;
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let orphan: SpecNode | null = null;
		let surface: SpecNode | null = null;
		// F-4/F-6: build the surface-candidate map ONCE per parse (not per
		// orphan), stopping after a third distinct candidate: with >2 distinct
		// candidates no single orphan exclusion can leave exactly one, and
		// with 2 only an orphan that is itself one candidate can qualify.
		// This bounds phase 3 to O(root-children) instead of O(n^2).
		const candidates = new Map<string, SpecNode>();
		for (const child of parsed.root.children) {
			if (nsOf(child) !== nsOf(parsed.root)) continue; // F-7: candidates are root-namespace surfaces only
			if (CORE_TAGS.has(child.name)) continue;
			if (GENERIC_CONTAINER_TAGS.has(child.name)) continue; // F-8: never launder an orphan under a generic container
			if (!isSurfaceLikeTag(child.name)) continue;
			if (registryEntry(child.name)?.root === false) continue;
			if (child.selfClosing) continue;
			// F-56: empty non-self-closing <SURF></SURF> (closeStart===openEnd, end>openEnd) IS a candidate; only unclosed spans are excluded (F-55).
			if (!(child.end > child.openEnd && child.closeStart >= child.openEnd)) continue;
			if (!subtreeWellFormed(child)) continue;
			const candKey = `${nsOf(child)}\u0000${child.name}`;
			if (!candidates.has(candKey)) {
				candidates.set(candKey, child);
				if (candidates.size > 2) break;
			}
		}
		const candidateValues = [...candidates.values()];
		for (const candOrphan of parsed.root.children) {
			if (
				!isOrphanAtRoot(candOrphan) ||
				!subtreeWellFormed(candOrphan) ||
				!RENESTABLE_TYPES.has(registryEntry(candOrphan.name)?.type ?? "") ||
				structuralParentRequirement(candOrphan) !== null
			)
				continue; // F-49/F-55/F-5
			// Effective candidates exclude the orphan itself (as before).
			const effective =
				candidateValues.length === 1
					? candidateValues[0] === candOrphan
						? null
						: candidateValues[0]!
					: candidateValues.length === 2 && candidateValues.includes(candOrphan)
						? candidateValues.find((c) => c !== candOrphan)!
						: null;
			if (!effective) continue;
			const candSurface = effective;
			// F-6: never re-nest when the surface's bindings would rebind the orphan.
			if (!renestNamespaceSafe(candOrphan, candSurface)) continue;
			orphan = candOrphan;
			surface = candSurface;
			break;
		}
		if (!orphan || !surface) break;
		const slice = elementSlice(xml, orphan);
		spliceDesc([
			{ start: surface.closeStart, end: surface.closeStart, text: slice },
			{ start: orphan.start, end: orphan.end, text: "" },
		]);
		repairs.push(
			`re-nested orphan <${orphan.qname ?? orphan.name}> under <${surface.qname ?? surface.name}>`,
		);
	}

	return { xml, repairs, result: validateSpecGrammar(xml) };
}

/** sha256 hex digest of a canonical spec record (GRAMMAR §2 / SHAPE §7.2 `specDigest`). */
export function specDigest(xml: string): string {
	return createHash("sha256").update(xml, "utf8").digest("hex");
}

/** Storage path of the canonical record beside the session state (D-G5 default form). */
export function canonicalSpecPath(sessionId: string): string {
	// F-9/F-30: refuse traversal/absolute forms, trailing dots (stripped on some
	// filesystems, colliding ids), over-long ids, and Windows reserved device names.
	// F-4: single trailing-punctuation rule - only a trailing dot is rejected
	// (Windows strips trailing dots/spaces from the final filename component,
	// so `evil.` could collide; spaces are already excluded by the id regex).
	// Hyphen/underscore are legitimate id characters anywhere, including at
	// the end and immediately before a dot (`s1-`), and empty
	// dot-separated segments (`a..b`) are rejected under the same rule.
	// COM0/LPT0 and the CONSOLE alias are reserved too.
	// F-4 (round-1): the COM/LPT alternative is single-digit on purpose -
	// Windows reserves only COM1-COM9/LPT1-LPT9, so COM10/LPT10 ids are safe.
	// F-4: dotted ids are allowed; Windows sees only the segment before the
	// first dot of `state/<sessionId>.spec.xml` as the device-name stem, so
	// reserved-name testing applies to that segment (`CON.foo` /
	// `CON.txt` are reserved, `COM1x.txt` is not). Trailing -/_ is stripped
	// from the stem first (F-8 below), so `con-.txt` / `con_.txt` also
	// reduce to CON and are reserved.
	// The trailing-punctuation rule below still rejects `CON.` / `evil.`.
	// F-8: strip trailing -/_ from the stem too: `CON-`/`CON_.txt` must not
	// slip past the reserved-name check Raw charset still allows them for
	// non-reserved stems (s1-, a-).
	const stem = sessionId
		.split(".")[0]!
		.replace(/[-_]+$/, "")
		.toUpperCase();
	const reserved = /^(CON|CONSOLE|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/.test(stem);
	if (
		// 128-char ASCII-only cap bounds `<id>.spec.xml` to 137 bytes, below
		// the 255-byte component limit; a separate byte-length check is dead
		// code and removed rather than implying filesystem-length enforcement.
		sessionId.length > 128 ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) ||
		/\.$|\.\./.test(sessionId) ||
		reserved
	) {
		// F-8: escapeFailureValue, not JSON.stringify - the latter leaves
		// U+2028/U+2029/U+0085 literal, able to forge log lines.
		throw new Error(`unsafe session id for canonical spec path: ${escapeFailureValue(sessionId)}`);
	}
	return `state/${sessionId}.spec.xml`;
}

export interface CanonicalSpecRecord {
	xml: string;
	digest: string;
	grammar: string;
	path: string;
}

/**
 * F-4: remove every model-written ORIGINAL element regardless of prefix
 * (`<u:ORIGINAL>`, `<x:ORIGINAL/>`, lone close). ensureOriginal's
 * removeOriginal only matches the unprefixed form, so a prefixed model
 * ORIGINAL bound to the root namespace survived as a duplicate expanded
 * name, and one bound to a foreign namespace survived silently beside the
 * code-owned element. Mirrors removeOriginal's open/close tracking.
 */
function stripModelOriginals(xml: string): string {
	// PR #503 F-21: a literal "<" inside a quoted attribute value makes the
	// tag tokeniser reject that tag and tokenise the value's interior markup
	// as real elements; span-deleting an "ORIGINAL" found that way reconnects
	// the host tag's fragments into a healed, well-formed record for input
	// that is actually malformed. Fail closed instead: when the input carries
	// any parse failure, strip nothing - the caller's verification then
	// rejects the record (duplicate ORIGINAL / grammar gate) rather than
	// certifying healed fragments.
	const parsedForStrip = parseSpec(xml);
	if (parsedForStrip.failures.some((f) => f.check === "parse")) return xml;
	// F-5/F-6: locate ORIGINAL elements by parsed span, not regex over raw bytes -
	// parseSpec skips comments/CDATA/PIs and quoted attribute values as units, so an
	// ORIGINAL-like string in those contexts is not an element and is never stripped,
	// while every real ORIGINAL element (any prefix/namespace, incl. nested in another
	// ORIGINAL) is removed by its span (an unclosed ORIGINAL is extended below).
	const { root } = parseSpec(xml);
	// F-7 round-1: fail closed when parseSpec cannot build a tree (oversize,
	// no_root/multi-root): returning xml unchanged let ensureOriginal insert
	// the code-owned ORIGINAL beside a model ORIGINAL parseSpec never saw.
	if (!root)
		throw new Error(
			"canonical spec record cannot strip model ORIGINAL elements: input does not parse to a single-root tree",
		);
	// F-6: an unclosed ORIGINAL's parsed span is only its open tag
	// (end === openEnd, not self-closing); stripping just that span would
	// leak its text/children as root siblings for ensureOriginal's
	// code-owned element to sit beside. Extend it through the root close,
	// mirroring xml.ts removeOriginal, so leaked content never survives.
	const bound = !root.selfClosing && root.end > root.openEnd ? root.closeStart : xml.length;
	const spans: { start: number; end: number }[] = [];
	// Iterative walk (F-5): a recursive collect overflowed the call stack on
	// trees nested near MAX_PARSE_DEPTH, despite parseSpec itself being iterative.
	walk(root, (n) => {
		if (n.name !== "ORIGINAL") return;
		const unclosed = !n.selfClosing && n.end === n.openEnd;
		spans.push({ start: n.start, end: unclosed ? Math.max(n.end, bound) : n.end });
	});
	if (spans.length === 0) return xml;
	spans.sort((a, b) => a.start - b.start);
	let out = "";
	let copied = 0;
	let coveredUntil = -1;
	for (const span of spans) {
		if (span.start < coveredUntil) continue;
		out += xml.slice(copied, span.start);
		copied = span.end;
		coveredUntil = span.end;
	}
	return out + xml.slice(copied);
}

/**
 * Produce the canonical spec record (GRAMMAR §2): root intact, ORIGINAL code-owned via
 * ensureOriginal(), grammar edition stamped on the root (V7), digest computed over the final
 * bytes. Repo-side artefact production only - the driver-side write of the sibling file
 * (connector bin/, owned by P-SPE-22) is deferred to the joint schema change (D-G5).
 */
export function toCanonicalSpecRecord(
	xml: string,
	original: string,
	sessionId: string,
	correlationId?: string,
): CanonicalSpecRecord {
	// F-8/F-10: strip a leading XML declaration (ensureOriginal anchors at string start),
	// then locate the root skipping whitespace/PIs/comments/declarations, require a valid
	// ROOT_TAG (fail loudly instead of emitting an unstamped "canonical" record), stamp
	// the grammar edition, and verify the result parses with stamp + escaped ORIGINAL.
	// F-8: strip only a position-0 XML declaration, scanning quote-aware so a
	// quoted ">" does not truncate it. Whitespace before <?xml is left in place:
	// parseSpec then rejects it as a misplaced xml PI and verification fails
	// closed instead of the producer masking a malformed prolog.
	let withoutDecl = xml;
	if (xml.startsWith("<?xml")) {
		// F-7: end the declaration at the FIRST `?>`, exactly as parseSpec's
		// PI scan does - a quote-aware scan could strip past a quoted `?>`
		// that the standalone parser treats as the declaration end, so the
		// producer and parser would disagree on what was stripped/validated.
		const declEndAt = xml.indexOf("?>", 2);
		const declEnd = declEndAt === -1 ? -1 : declEndAt + 2;
		if (declEnd === -1)
			throw new Error("canonical spec record has an unterminated XML declaration");
		// F-5 (round-1): validate the declaration before stripping it, so a
		// version-less/malformed declaration (`<?xml?>`) fails closed here
		// instead of being silently dropped while parseSpec standalone rejects it.
		if (!isValidXmlDeclaration(xml.slice(2, declEnd - 2)))
			throw new Error("canonical spec record has an invalid XML declaration");
		withoutDecl = xml.slice(declEnd);
	}
	// F-1/F-6: ensureOriginal anchors at string start, so locate the root first
	// and apply it to the root slice. Canonical records are a single root
	// element: after the stripped position-0 XML declaration only whitespace
	// may precede the root - a comment/PI/DOCTYPE prolog is rejected here
	// rather than preserved verbatim into the stored/digested record.
	const rootAt = /^[ \t\r\n]*/.exec(withoutDecl)![0].length;
	if (
		rootAt < withoutDecl.length &&
		(withoutDecl.startsWith("<?", rootAt) ||
			withoutDecl.startsWith("<!--", rootAt) ||
			withoutDecl.startsWith("<!", rootAt))
	) {
		throw new Error(
			"canonical spec record must be a single root element with no prolog (comments, processing instructions and DOCTYPE are not preserved); only a position-0 XML declaration, stripped above, may precede the root",
		);
	}
	// F-7: never fall back to ensureOriginal on the whole string - it anchors at
	// string start, so a leading comment/PI/DOCTYPE in that path silently dropped
	// ORIGINAL. Apply it to the root slice at rootAt, or reject consistently.
	if (
		!(
			rootAt < withoutDecl.length &&
			withoutDecl.startsWith("<", rootAt) &&
			!withoutDecl.startsWith("<?", rootAt) &&
			!withoutDecl.startsWith("<!--", rootAt) &&
			!withoutDecl.startsWith("<!", rootAt)
		)
	) {
		throw new Error(
			`canonical spec record requires a valid root element (one of ${ROOT_TAGS.join(", ")}); got no root element`,
		);
	}
	// F-5: validate the raw root qname BEFORE ensureOriginal mutates the slice,
	// so a prefixed/non-root element (ns:BUILD_PROMPT, <NOPE>) fails here with
	// the same root contract parseSpec enforces (unprefixed ROOT_TAGS name).
	{
		const preRe =
			/<([A-Za-z_][\w:.-]*)((?:[ \t\r\n]+[A-Za-z_][\w:.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/y;
		preRe.lastIndex = rootAt;
		const pre = preRe.exec(withoutDecl);
		if (!pre || !ROOT_TAGS.includes(pre[1] as (typeof ROOT_TAGS)[number])) {
			throw new Error(
				`canonical spec record requires a valid root element (one of ${ROOT_TAGS.join(", ")}); got ${pre ? `<${pre[1]}>` : "no root element"}`,
			);
		}
	}
	// F-4: strip prefixed model ORIGINALs first (see stripModelOriginals).
	// The pre-check above guarantees an unprefixed ROOT_TAGS root, so the
	// unprefixed ORIGINAL ensureOriginal inserts inherits any default
	// namespace binding on the root and shares the root's expanded
	// namespace - the skeleton check then finds it. A prefixed root is
	// rejected above, before ensureOriginal can mangle it, matching
	// parseSpec's no_root contract for qname !== name.
	const record0 =
		withoutDecl.slice(0, rootAt) +
		ensureOriginal(stripModelOriginals(withoutDecl.slice(rootAt)), original, correlationId);
	let record = record0;
	let at = 0;
	for (;;) {
		const rest = record.slice(at).replace(/^[ \t\r\n]+/, "");
		at = record.length - rest.length;
		if (rest.startsWith("<?")) {
			const e = rest.indexOf("?>");
			if (e === -1) break;
			at += e + 2;
		} else if (rest.startsWith("<!--")) {
			const e = rest.indexOf("-->");
			if (e === -1) break;
			at += e + 3;
		} else if (rest.startsWith("<!")) {
			const e = declarationEnd(record, at);
			if (e === -1) break;
			at = e;
		} else break;
	}
	const openRe =
		/<([A-Za-z_][\w:.-]*)((?:[ \t\r\n]+[A-Za-z_][\w:.-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/y;
	openRe.lastIndex = at;
	const open = openRe.exec(record);
	if (!open || !ROOT_TAGS.includes(open[1] as (typeof ROOT_TAGS)[number])) {
		throw new Error(
			`canonical spec record requires a valid root element (one of ${ROOT_TAGS.join(", ")}); got ${open ? `<${open[1]}>` : "no root element"}`,
		);
	}
	// F-10: restamp a stale grammar attribute instead of failing closed on it.
	// Parse attributes quote-aware (a " grammar=" inside another value is not
	// an attribute) and replace the unprefixed grammar value in place,
	// whatever quote style or edition it carried; append when absent.
	{
		const attrsStr = open[2] ?? "";
		const attrRe = /([A-Za-z_][\w:.-]*)[ \t\r\n]*=[ \t\r\n]*("[^"<]*"|'[^'<]*')/g;
		const spans: [number, number][] = [];
		let am: RegExpExecArray | null;
		while ((am = attrRe.exec(attrsStr)) !== null) {
			if (am[1] !== "grammar") continue;
			const vStart = am.index + am[0].indexOf(am[2]!);
			spans.push([vStart, vStart + am[2]!.length]);
		}
		let newAttrs = attrsStr;
		for (const [s, e] of spans.reverse())
			newAttrs = `${newAttrs.slice(0, s)}"${GRAMMAR_EDITION}"${newAttrs.slice(e)}`;
		if (spans.length === 0) newAttrs += ` grammar="${GRAMMAR_EDITION}"`;
		const selfClose = open[3] === "/";
		const stamped = `<${open[1]}${newAttrs}${selfClose ? "/" : ""}>`;
		record = record.slice(0, at) + stamped + record.slice(at + open[0]!.length);
	}
	const verify = parseSpec(record);
	if (
		!verify.root ||
		verify.root.name !== open[1] ||
		verify.root.attrs.grammar !== GRAMMAR_EDITION
	) {
		throw new Error("canonical spec record failed grammar-stamp verification");
	}
	// F-4: exactly one ORIGINAL root child, in the root's namespace (the
	// default-namespace case), carrying the escaped verbatim text.
	// F-6: exactly one ORIGINAL by expanded name - one root-namespace ORIGINAL and
	// no other ORIGINAL (foreign-namespace or duplicate) root child at all.
	const rootNs = verify.root.namespaceURI ?? "";
	// F-7 round-1: exactly one ORIGINAL anywhere in the tree (a nested model
	// ORIGINAL surviving a truncated parse must fail here, not only root-level
	// duplicates), and it must be that root child in the root namespace.
	const allOriginals: SpecNode[] = [];
	walk(verify.root, (n) => {
		if (n.name === "ORIGINAL") allOriginals.push(n);
	});
	const originals = allOriginals.filter((c) => (c.namespaceURI ?? "") === rootNs);
	if (
		allOriginals.length !== 1 ||
		originals.length !== 1 ||
		originals[0]!.parent !== verify.root ||
		!record.slice(originals[0]!.start, originals[0]!.end).includes(escapeXml(original))
	) {
		throw new Error(
			"canonical spec record does not contain exactly one code-owned ORIGINAL in the root namespace",
		);
	}
	// F-29/F-33: a "canonical" record must be well-formed AND pass the full grammar gate
	// (no second root, outside text, unclosed elements, missing core children, dangling FSM).
	if (verify.failures.length > 0) {
		throw new Error(
			`canonical spec record failed parse verification: ${verify.failures.map((f) => f.line).join("; ")}`,
		);
	}
	// F-54/F-6: single root only - after the root element closes only
	// whitespace may follow; comments/PIs or anything else rejects instead
	// of riding into the stored/digested record.
	{
		const tail = record.slice(verify.root.end);
		if (!/^[ \t\r\n]*$/.test(tail)) {
			throw new Error(
				"canonical spec record has content after the document element (single root required; epilog comments/PIs are not preserved)",
			);
		}
	}
	const gated = validateSpecGrammar(record);
	if (!gated.ok) {
		throw new Error(
			`canonical spec record failed grammar verification: ${gated.failures.map((f) => f.line).join("; ")}`,
		);
	}
	if (!record.includes(escapeXml(original))) {
		throw new Error("canonical spec record does not contain the escaped ORIGINAL text");
	}
	return {
		xml: record,
		digest: specDigest(record),
		grammar: GRAMMAR_EDITION,
		path: canonicalSpecPath(sessionId),
	};
}

/** All tag names in a canonical record (document order, duplicates kept). */
export function specTags(xml: string): string[] {
	const { root } = parseSpec(xml);
	if (!root) return [];
	const tags: string[] = [];
	walk(root, (n) => tags.push(n.name));
	return tags;
}

/** Maximum section nesting depth of a canonical record, root = 1 (§5 W3; FSM leaves exempt, as in the validator). */
export function specMaxDepth(xml: string): number {
	const { root, failures } = parseSpec(xml);
	// F-9: any root=null parse failure (oversize, no_root, malformed) is
	// fail-closed above the cap, so specMaxDepth(xml) <= MAX_DEPTH never
	// accepts depthless garbage.
	if (!root) return MAX_DEPTH + 1;
	let max = 0;
	walk(root, (n) => {
		if (isDepthExempt(n)) return;
		if (n.depth > max) max = n.depth;
	});
	// F-5 (round-1): fail closed for ANY unparseable input - a shallow
	// malformed tree (e.g. `<BUILD_PROMPT><A>`, true depth 2) must never
	// pass a <=MAX_DEPTH gate, so report at least MAX_DEPTH+1 whenever
	// the parse recorded failures, preserving the true depth when deeper.
	return failures.length > 0 ? Math.max(max, MAX_DEPTH + 1) : max;
}
