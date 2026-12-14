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
 * xml.ts; it does not replace it - `checkUpliftXml` keeps its legacy contract for its existing
 * callers (host gates, fallback), and grammar validation is the stricter gate applied to
 * canonical records.
 *
 * Cross-unit note (P-SPE-23 Wave 2): the FSM graph-state record (enhancement 9, U-SHAPE /
 * src/think/) must import the §4.1 vocabulary from tag-registry.ts rather than re-deriving it.
 * No src/think/ file is edited by this unit.
 */
import { createHash } from "node:crypto";
import { ROOT_TAGS } from "../types.ts";
import { ensureOriginal, escapeXml } from "./xml.ts";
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
function isDepthExempt(node: SpecNode): boolean {
	const p = node.parent;
	if (!p) return false;
	if (node.name === "GUARD" && p.name === "TRANSITION") return true;
	if ((node.name === "ENTRY_ACTION" || node.name === "EXIT_ACTION") && p.name === "STATE") return true;
	if (node.name === "STATE" && p.name === "STATES") return true;
	if (node.name === "TRANSITION" && p.name === "TRANSITIONS") return true;
	return false;
}

/**
 * Parent-aware repeatability (§7.4, F-13): repeated siblings are instances, not duplicate
 * surfaces, only in the parent positions where rows legitimately repeat - FSM instances
 * under their containers, and CRITERION/ITEM/DECISION/CONSTRAINT/ASSUMPTION/AMBIGUITY rows
 * under a list/core-or-surface parent (never directly under the root, except PHASE/WAVE groups).
 */
function isRepeatableSibling(parent: SpecNode, childName: string): boolean {
	const atRoot = parent.parent === null;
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
		case "WAVE":
			return !atRoot;
		case "CRITERION":
			return parent.name === "ACCEPTANCE_CRITERIA" || !atRoot;
		case "ITEM":
			return !atRoot;
		case "DECISION":
			return !atRoot;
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
	name: string;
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
	const shown = tag ? `<${tag}>` : "(none)";
	return {
		check,
		code,
		tag,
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
	return {
		code,
		tag,
		path,
		detail,
		line: `GRAMMAR/warning/${code}: <${tag}> at ${path} \u2014 ${detail}`,
	};
}

function pathOf(node: SpecNode | null): string {
	if (!node) return "/";
	const parts: string[] = [];
	for (let n: SpecNode | null = node; n; n = n.parent) parts.unshift(n.name);
	return `/${parts.join("/")}`;
}

// Anchored tag token (F-7): double- or single-quoted attribute values may contain `>`.
const TAG_AT_RE =
	/^<(\/?)([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/;

function parseAttrs(raw: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	for (const m of raw.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
		attrs[m[1]!] = m[2] ?? m[3] ?? "";
	}
	return attrs;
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
export function parseSpec(xml: string): ParseOutcome {
	const failures: GrammarFailure[] = [];
	const stack: SpecNode[] = [];
	let root: SpecNode | null = null;
	// Manual scan (F-7): comments, CDATA, processing instructions and declarations are
	// skipped as units; non-whitespace text outside the document element is malformed;
	// a stray "<" that opens no valid tag is reported and skipped one char at a time so
	// later tags are still tokenised instead of being swallowed.
	let cursor = 0;
	while (cursor < xml.length) {
		const lt = xml.indexOf("<", cursor);
		const segEnd = lt === -1 ? xml.length : lt;
		if (segEnd > cursor) {
			if (stack.length === 0 && xml.slice(cursor, segEnd).trim() !== "") {
				failures.push(
					failure(
						"parse",
						"malformed",
						root?.name ?? "",
						"/",
						"text outside the document element",
					),
				);
			}
			cursor = segEnd;
			if (lt === -1) break;
		}
		if (xml.startsWith("<!--", cursor)) {
			const endComment = xml.indexOf("-->", cursor + 4);
			if (endComment === -1) {
				failures.push(
					failure("parse", "malformed", root?.name ?? "", pathOf(stack[stack.length - 1] ?? null), "unterminated comment"),
				);
				break;
			}
			cursor = endComment + 3;
			continue;
		}
		if (xml.startsWith("<![CDATA[", cursor)) {
			const endCdata = xml.indexOf("]]>", cursor + 9);
			if (endCdata === -1) {
				failures.push(
					failure("parse", "malformed", root?.name ?? "", pathOf(stack[stack.length - 1] ?? null), "unterminated CDATA section"),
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
					failure("parse", "malformed", root?.name ?? "", pathOf(stack[stack.length - 1] ?? null), "unterminated processing instruction"),
				);
				break;
			}
			cursor = endPi + 2;
			continue;
		}
		if (xml.startsWith("<!", cursor)) {
			const endDecl = xml.indexOf(">", cursor + 2);
			if (endDecl === -1) {
				failures.push(
					failure("parse", "malformed", root?.name ?? "", pathOf(stack[stack.length - 1] ?? null), "unterminated declaration"),
				);
				break;
			}
			cursor = endDecl + 1;
			continue;
		}
		const m = TAG_AT_RE.exec(xml.slice(cursor));
		if (!m) {
			const parent = stack[stack.length - 1] ?? null;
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
		if (slash === "/") {
			// Find the matching open element on the stack.
			let idx = -1;
			for (let i = stack.length - 1; i >= 0; i--) {
				if (stack[i]!.name === name) {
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
						`close tag </${name}> has no open element`,
					),
				);
				continue;
			}
			// Anything still open above the match was never closed.
			for (let i = stack.length - 1; i > idx; i--) {
				const unclosed = stack[i]!;
				failures.push(
					failure(
						"parse",
						"malformed",
						unclosed.name,
						pathOf(unclosed),
						`element not closed before </${name}>`,
					),
				);
			}
			const node = stack[idx]!;
			node.closeStart = at;
			node.end = at + m[0].length;
			stack.length = idx;
			continue;
		}
		const parent = stack[stack.length - 1] ?? null;
		const node: SpecNode = {
			name,
			attrs: parseAttrs(rawAttrs ?? ""),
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
		if (parent) parent.children.push(node);
		if (!root && !parent) {
			root = node;
		} else if (!parent && root) {
			failures.push(
				failure(
					"parse",
					"malformed",
					name,
					`/${name}`,
					"junk after document element: second root-level element after the root closed",
				),
			);
		}
		if (!node.selfClosing) stack.push(node);
	}
	for (const unclosed of stack) {
		if (unclosed === root) {
			failures.push(
				failure(
					"parse",
					"unclosed_root",
					unclosed.name,
					pathOf(unclosed),
					"root element not closed",
				),
			);
		} else {
			failures.push(
				failure("parse", "malformed", unclosed.name, pathOf(unclosed), "element not closed"),
			);
		}
	}
	if (!root || !ROOT_TAGS.includes(root.name as (typeof ROOT_TAGS)[number])) {
		failures.unshift(
			failure(
				"parse",
				"no_root",
				"",
				"/",
				"artefact has no root element; a rendered plan-text fragment is not a canonical spec record",
			),
		);
		return { root: null, failures };
	}
	// Fill direct text for emptiness checks.
	const fillText = (node: SpecNode): void => {
		let text = "";
		let cursor = node.openEnd;
		for (const child of node.children) {
			text += xml.slice(cursor, child.start);
			cursor = child.end;
		}
		text += xml.slice(cursor, node.closeStart);
		node.text = text;
		for (const child of node.children) fillText(child);
	};
	fillText(root);
	return { root, failures };
}

function walk(node: SpecNode, visit: (n: SpecNode) => void): void {
	visit(node);
	for (const child of node.children) walk(child, visit);
}

function isCore(tag: string): boolean {
	return CORE_TAGS.has(tag);
}

function isRootAllowedSpawn(tag: string): boolean {
	const entry = registryEntry(tag);
	if (!entry) return true; // An unregistered instance-named section is read as a surface (§3.1).
	return entry.root;
}

/** Tags that are subsection vocabulary and therefore orphans when found at the root (§7.3). */
function isOrphanAtRoot(node: SpecNode): boolean {
	if (node.parent === null || node.parent.parent !== null) return false;
	if (isCore(node.name)) return false;
	return !isRootAllowedSpawn(node.name);
}

/** Validate a canonical spec record against the grammar (GRAMMAR §7 checks 1-4). */
export function validateSpecGrammar(xml: string): SpecValidation {
	const { root, failures } = parseSpec(xml);
	const warnings: GrammarWarning[] = [];
	if (!root) return { ok: false, failures, warnings, root: null };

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
		if (!alternatives.some((name) => root.children.some((c) => c.name === name))) {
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

	// Check 3 - nesting (§7.3) + Check 4 - duplicates (§7.4), one walk.
	const allTags = new Set<string>();
	walk(root, (node) => {
		allTags.add(node.name);
		// The depth cap governs section nesting (§5 W3). FSM elements in structural
		// position (STATE under STATES, TRANSITION under TRANSITIONS, GUARD/ENTRY/EXIT
		// leaves) are exempt by position, not by name anywhere (F-1) - so an FSM under a
		// sub-surface (STATES at depth 4, leaves at depth 6) counts its containers only.
		if (node.depth > MAX_DEPTH && !isDepthExempt(node)) {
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
		if (isOrphanAtRoot(node)) {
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
		// Duplicate siblings under this parent (§7.4).
		const seen = new Map<string, SpecNode>();
		for (const child of node.children) {
			if (isRepeatableSibling(node, child.name)) continue;
			const prior = seen.get(child.name);
			if (prior) {
				failures.push(
					failure(
						"duplicate",
						"duplicate_surface",
						child.name,
						pathOf(node),
						"second sibling section with this tag; merge into the first",
					),
				);
			} else seen.set(child.name, child);
		}
	});
	// FSM integrity (§4.2/§7.3, F-2/F-3): EVERY TRANSITION anywhere - under a TRANSITIONS
	// container in any layout, or directly under a surface - is checked. Declared states are
	// scoped to the nearest ancestor subtree containing a STATES section; with no STATES
	// anywhere above it the declared set is empty, so dangling endpoints still fail.
	{
		const transitions: SpecNode[] = [];
		walk(root, (n) => {
			if (n.name === "TRANSITION") transitions.push(n);
		});
		for (const t of transitions) {
			const declared = new Set<string>();
			for (let anc: SpecNode | null = t.parent; anc; anc = anc.parent) {
				let found = false;
				walk(anc, (n) => {
					if (n.name !== "STATES") return;
					found = true;
					for (const s of n.children) {
						if (s.name === "STATE" && s.attrs.name) declared.add(s.attrs.name);
					}
				});
				if (found) break;
			}
			for (const endpoint of ["from", "to"] as const) {
				const target = t.attrs[endpoint];
				if (target && !declared.has(target)) {
					failures.push(
						failure(
							"nesting",
							"fsm_dangling_transition",
							"TRANSITION",
							pathOf(t),
							`${endpoint}="${target}" names no declared STATE`,
						),
					);
				}
			}
			const guards = t.children.filter((c) => c.name === "GUARD").length;
			if (guards !== 1) {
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
		}
	}
	// Vocabulary doublets (§7.4, V4, F-14): only a ROOT-level singular doubles the core
	// plural. A singular nested under its plural/surface (CONSTRAINT under CONSTRAINTS,
	// ASSUMPTION under a surface) is a legitimate local row, not a doublet.
	for (const child of root.children) {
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
 */
export function repairSpecOnce(input: string): RepairOutcome {
	let xml = input;
	const repairs: string[] = [];

	// 1. Normalise ROOT singular doublets into the plural core section (F-4/F-14). Each
	// iteration splices spans from ONE parse in descending-offset order, so a singular
	// before the plural cannot shift the removal target (order-independent). All root
	// singulars are handled (loop, not first-only); with no plural present the first
	// singular is renamed to the plural (content-preserving) and the rest merge into it.
	const spliceDesc = (
		ops: { start: number; end: number; text: string }[],
	): void => {
		for (const op of [...ops].sort((a, b) => b.start - a.start)) {
			xml = xml.slice(0, op.start) + op.text + xml.slice(op.end);
		}
	};
	const openAttrs = (node: SpecNode): string =>
		xml.slice(node.start + 1 + node.name.length, node.openEnd).replace(/>$/, "").replace(/\s*\/\s*$/, "");
	for (let iter = 0; iter < 100; iter++) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		const s = parsed.root.children.find((c) => SINGULAR_DOUBLET_OF.has(c.name)) ?? null;
		if (!s) break;
		const plural = SINGULAR_DOUBLET_OF.get(s.name)!;
		const p = parsed.root.children.find((c) => c.name === plural) ?? null;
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
					text: `<${p.name}${openAttrs(p)}>${innerSlice(xml, p)}${inner}</${p.name}>`,
				},
				{ start: s.start, end: s.end, text: "" },
			]);
		} else {
			spliceDesc([
				{
					start: s.start,
					end: s.end,
					text: `<${plural}${openAttrs(s)}>${inner}</${plural}>`,
				},
			]);
		}
		repairs.push(`normalised doublet <${s.name}> into <${plural}>`);
	}

	// 2. Merge exact duplicate sibling sections into the first, in document order (F-5).
	// Both spans come from ONE parse and splice in descending-offset order - no re-parse
	// first/second-match hunting by parent.start, which could hit the wrong element.
	for (let iter = 0; iter < 100; iter++) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let dup: { first: SpecNode; later: SpecNode } | null = null;
		walk(parsed.root, (node) => {
			if (dup) return;
			const seen = new Map<string, SpecNode>();
			for (const child of node.children) {
				if (isRepeatableSibling(node, child.name)) continue;
				const prior = seen.get(child.name);
				if (prior) {
					dup = { first: prior, later: child };
					return;
				}
				seen.set(child.name, child);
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
					text: `<${first.name}${openAttrs(first)}>${inner}</${first.name}>`,
				},
				{ start: later.start, end: later.end, text: "" },
			]);
		} else {
			spliceDesc([
				{ start: first.closeStart, end: first.closeStart, text: inner },
				{ start: later.start, end: later.end, text: "" },
			]);
		}
		repairs.push(`merged duplicate sibling <${later.name}> into its first section`);
	}

	// 3. Re-nest an orphan spawn under its surface when exactly one candidate exists (F-6).
	// Self-closing surfaces are never candidates (insertion would corrupt them); removal
	// and insertion splice from ONE parse in descending-offset order.
	for (let iter = 0; iter < 100; iter++) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		const orphan = parsed.root.children.find((c) => isOrphanAtRoot(c)) ?? null;
		if (!orphan) break;
		const candidates = new Map<string, SpecNode>();
		for (const child of parsed.root.children) {
			if (child === orphan || isCore(child.name)) continue;
			if (registryEntry(child.name)?.root === false) continue;
			if (child.selfClosing) continue;
			if (child.end === child.openEnd || child.closeStart <= child.openEnd) continue;
			if (!candidates.has(child.name)) candidates.set(child.name, child);
		}
		if (candidates.size !== 1) break;
		const surface = [...candidates.values()][0]!;
		const slice = elementSlice(xml, orphan);
		spliceDesc([
			{ start: surface.closeStart, end: surface.closeStart, text: slice },
			{ start: orphan.start, end: orphan.end, text: "" },
		]);
		repairs.push(`re-nested orphan <${orphan.name}> under <${surface.name}>`);
	}

	return { xml, repairs, result: validateSpecGrammar(xml) };
}

/** sha256 hex digest of a canonical spec record (GRAMMAR §2 / SHAPE §7.2 `specDigest`). */
export function specDigest(xml: string): string {
	return createHash("sha256").update(xml, "utf8").digest("hex");
}

/** Storage path of the canonical record beside the session state (D-G5 default form). */
export function canonicalSpecPath(sessionId: string): string {
	// F-9: a sessionId is interpolated into a filesystem path - refuse traversal/absolute forms.
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) || sessionId.includes("..")) {
		throw new Error(`unsafe session id for canonical spec path: ${JSON.stringify(sessionId)}`);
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
	const withoutDecl = xml.replace(/^\s*<\?xml[^>]*\?>/, "");
	let record = ensureOriginal(withoutDecl, original, correlationId);
	let at = 0;
	for (;;) {
		const rest = record.slice(at).replace(/^\s+/, "");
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
			const e = rest.indexOf(">");
			if (e === -1) break;
			at += e + 1;
		} else break;
	}
	const open = /^<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/.exec(
		record.slice(at),
	);
	if (!open || !ROOT_TAGS.includes(open[1] as (typeof ROOT_TAGS)[number])) {
		throw new Error(
			`canonical spec record requires a valid root element (one of ${ROOT_TAGS.join(", ")}); got ${open ? `<${open[1]}>` : "no root element"}`,
		);
	}
	if (!/\sgrammar\s*=/.test(open[2] ?? "")) {
		const selfClose = open[3] === "/";
		const stamped = `<${open[1]}${open[2] ?? ""} grammar="${GRAMMAR_EDITION}"${selfClose ? "/" : ""}>`;
		record = record.slice(0, at) + stamped + record.slice(at + open[0]!.length);
	}
	const verify = parseSpec(record);
	if (!verify.root || verify.root.name !== open[1] || verify.root.attrs.grammar !== GRAMMAR_EDITION) {
		throw new Error("canonical spec record failed grammar-stamp verification");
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
	const { root } = parseSpec(xml);
	if (!root) return 0;
	let max = 0;
	walk(root, (n) => {
		if (isDepthExempt(n)) return;
		if (n.depth > max) max = n.depth;
	});
	return max;
}
