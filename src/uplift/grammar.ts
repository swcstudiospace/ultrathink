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
import { ensureOriginal } from "./xml.ts";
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
/** FSM instance tags: repeated siblings are instances, not duplicate surfaces (§7.4). */
const REPEATABLE_TAGS = new Set(["STATE", "TRANSITION", "PHASE", "WAVE", "GUARD"]);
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

const TAG_TOKEN_RE =
	/<(\/?)([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>/g;

function parseAttrs(raw: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	for (const m of raw.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g)) attrs[m[1]!] = m[2]!;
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
	let rootClosed = false;
	TAG_TOKEN_RE.lastIndex = 0;
	for (let m = TAG_TOKEN_RE.exec(xml); m; m = TAG_TOKEN_RE.exec(xml)) {
		const [, slash, name, rawAttrs, selfClose] = m as unknown as [
			string,
			string,
			string,
			string,
			string,
		];
		const at = m.index;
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
			if (node === root) rootClosed = true;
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
		} else if (!parent && root && rootClosed) {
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
		else if (node === root) rootClosed = true;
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
		// The depth cap governs section nesting (§5 W3). The FSM leaf elements of §4.2's
		// normative form (GUARD inside TRANSITION, ENTRY/EXIT_ACTION inside STATE) sit at
		// depth 5 by construction and are content leaves, not sections, so they are exempt.
		if (node.depth > MAX_DEPTH && !["GUARD", "ENTRY_ACTION", "EXIT_ACTION"].includes(node.name)) {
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
			if (REPEATABLE_TAGS.has(child.name)) continue;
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
		// FSM integrity (§4.2/§7.3) for each STATES section under this node.
		for (const child of node.children) {
			if (child.name !== "STATES") continue;
			const declared = new Set(
				child.children
					.filter((s) => s.name === "STATE")
					.map((s) => s.attrs.name)
					.filter(Boolean),
			);
			const transitions = node.children.find((c) => c.name === "TRANSITIONS");
			if (!transitions) continue;
			for (const t of transitions.children.filter((c) => c.name === "TRANSITION")) {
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
	});
	// Vocabulary doublets (§7.4, V4): singular + plural of one concept anywhere in the spec.
	for (const [singular, plural] of SINGULAR_DOUBLET_OF) {
		if (allTags.has(singular) && allTags.has(plural)) {
			failures.push(
				failure(
					"duplicate",
					"vocabulary_doublet",
					singular,
					pathOf(root),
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

	// 1. Normalise singular doublets into the plural core section.
	for (const [singular, plural] of SINGULAR_DOUBLET_OF) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let singularNode: SpecNode | null = null;
		let pluralNode: SpecNode | null = null;
		walk(parsed.root, (n) => {
			if (n.name === singular && !singularNode) singularNode = n;
			if (n.name === plural && n.parent === parsed.root && !pluralNode) pluralNode = n;
		});
		if (singularNode && pluralNode) {
			const s: SpecNode = singularNode;
			const p: SpecNode = pluralNode;
			const inner = innerSlice(xml, s);
			xml = xml.slice(0, p.closeStart) + inner + xml.slice(p.closeStart);
			// Recompute the singular span after the insertion (it sits after the plural here only
			// when it followed it; recompute from a fresh parse to stay exact).
			const again = parseSpec(xml);
			if (again.root) {
				let target: SpecNode | null = null;
				walk(again.root, (n) => {
					if (n.name === singular && !target) target = n;
				});
				if (target) {
					const t: SpecNode = target;
					xml = xml.slice(0, t.start) + xml.slice(t.end);
				}
			}
			repairs.push(`normalised doublet <${singular}> into <${plural}>`);
		}
	}

	// 2. Merge exact duplicate sibling sections into the first, in document order.
	for (;;) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		let dup: { first: SpecNode; later: SpecNode } | null = null;
		walk(parsed.root, (node) => {
			if (dup) return;
			const seen = new Map<string, SpecNode>();
			for (const child of node.children) {
				if (REPEATABLE_TAGS.has(child.name)) continue;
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
		const inner = innerSlice(xml, later);
		xml = xml.slice(0, first.closeStart) + inner + xml.slice(first.closeStart);
		const again = parseSpec(xml);
		if (!again.root) break;
		// Remove the later duplicate (now the second sibling with this tag under that parent).
		let removed = false;
		walk(again.root, (node) => {
			if (removed) return;
			const matches = node.children.filter((c) => c.name === later.name);
			if (matches.length > 1 && node.start === (first.parent?.start ?? -1)) {
				const t = matches[1]!;
				xml = xml.slice(0, t.start) + xml.slice(t.end);
				removed = true;
			}
		});
		if (!removed) break;
		repairs.push(`merged duplicate sibling <${later.name}> into its first section`);
	}

	// 3. Re-nest an orphan spawn under its surface when exactly one candidate surface exists.
	for (;;) {
		const parsed = parseSpec(xml);
		if (!parsed.root) break;
		const orphan = parsed.root.children.find((c) => isOrphanAtRoot(c)) ?? null;
		if (!orphan) break;
		// Candidate surfaces: well-formed, non-core root sections other than the orphan itself,
		// counted by distinct tag (a duplicated surface is one surface, §8.2 fixture shape).
		const candidates = new Map<string, SpecNode>();
		for (const child of parsed.root.children) {
			if (child === orphan || isCore(child.name)) continue;
			if (registryEntry(child.name)?.root === false) continue;
			if (child.end === child.openEnd && !child.selfClosing) continue;
			if (!candidates.has(child.name)) candidates.set(child.name, child);
		}
		if (candidates.size !== 1) break;
		const surface = [...candidates.values()][0]!;
		const slice = elementSlice(xml, orphan);
		xml = xml.slice(0, orphan.start) + xml.slice(orphan.end);
		const again = parseSpec(xml);
		if (!again.root) break;
		const target = again.root.children.find((c) => c.name === surface.name) ?? null;
		if (!target) break;
		xml = xml.slice(0, target.closeStart) + slice + xml.slice(target.closeStart);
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
	let record = ensureOriginal(xml, original, correlationId);
	const open = record.match(/^<([A-Za-z_][\w.-]*)\b([^>]*)>/);
	if (open && !/\sgrammar="/.test(open[2] ?? "")) {
		const stamped = `<${open[1]}${open[2] ?? ""} grammar="${GRAMMAR_EDITION}">`;
		record = stamped + record.slice(open[0].length);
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
		if (["GUARD", "ENTRY_ACTION", "EXIT_ACTION"].includes(n.name)) return;
		if (n.depth > max) max = n.depth;
	});
	return max;
}
