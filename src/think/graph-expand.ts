// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Guarded XML graph validation + deterministic `.planning/` expansion (Wave B1).
 * Source truth: `docs/graph-schema-decision.md` §§4-5, `docs/fsm-decomposition.md` §6.
 *
 * Two layers, matching `src/think/graph-schema.xsd`:
 * - Structure (id/version, closed node kinds, closed guard vocabulary, exactly
 *   two TERMINALs, edge `from` referencing a known node) is enforced both by
 *   the XSD (xmllint gate) and here, so strict validation works with no
 *   external binary.
 * - Semantics the XSD cannot express (acyclic edges+dependsOn, terminal ids
 *   exactly {merged, failed}, every guard-chain reaches a terminal) are
 *   enforced here only.
 *
 * Strict (default): any malformed graph throws `InvalidTransitionError`
 * (`kind="rejection"`, State unchanged — nothing is written before validation
 * succeeds). Non-strict (`strict: false`): the same failure is returned as a
 * `GateOutcome`-shaped refusal and nothing is written; wiring that refusal
 * into the loop's `recordRefusals` belongs to Wave C integration.
 *
 * Expansion is deterministic: nodes/edges are topologically sorted with a
 * lexicographic tie-break, so the same XML yields byte-identical output
 * whatever the input order. Writes are atomic per file (tmp + fsync +
 * rename) with `fsm-snapshot.json` first and `manifest.json` last; re-runs
 * overwrite identical bytes (idempotent, safe before re-executing the
 * cursor node). No timestamps are emitted anywhere, so re-runs diff empty.
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { NODE_KINDS, type NodeKind } from "./types.ts";

/** Closed guard vocabulary shared with `graph-schema.xsd` (optional `(nodeId)` argument allowed). */
const GUARD_NAMES = [
	"state_persisted",
	"verified",
	"ingest_acked",
	"verify_pass",
	"graph_validated",
	"hitl_resolved",
] as const;

/** Top-level lifecycle States a header may bind to (FSM §1; advisory only). */
export type ExpandLifecycle =
	| "IDLE"
	| "PLANNING"
	| "READY"
	| "EXECUTING"
	| "VERIFYING"
	| "MERGED"
	| "FAILED"
	| "BLOCKED"
	| "CI_WAIT";

const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GUARD_RE =
	/^(state_persisted|verified|ingest_acked|verify_pass|graph_validated|hitl_resolved)(?:\(([A-Za-z0-9_-]{1,64})\))?$/;
const NODE_KIND_SET: ReadonlySet<string> = new Set(NODE_KINDS);

interface ParsedNode {
	id: string;
	kind: NodeKind;
	stateBinding?: string;
	question: string;
	dependsOn: string[];
	rationale: string;
	conclusion: string;
	line: number;
}

interface ParsedEdge {
	from: string;
	to: string;
	guard: string;
	line: number;
}

export interface ParsedGraph {
	id: string;
	version: number;
	nodes: ParsedNode[];
	edges: ParsedEdge[];
	terminals: string[];
	/** SHA-256 of the raw XML bytes; pinned in `fsm-snapshot.json` for resume. */
	digest: string;
}

/**
 * Strict rejection for malformed graphs. Mirrors the FSM shape
 * (`fromState`/`event`/`allowedEvents`, `kind="rejection"`) plus the XML
 * location (`line`, `nodeId`) and a human `reason`; the graph State is
 * unchanged because expansion writes nothing before validation succeeds.
 */
export class InvalidTransitionError extends Error {
	readonly kind = "rejection";
	readonly fromState: string;
	readonly event = "graph_validated";
	readonly allowedEvents: readonly string[] = [];
	readonly line?: number;
	readonly nodeId?: string;
	readonly reason: string;

	constructor(options: {
		fromState: string;
		reason: string;
		line?: number;
		nodeId?: string;
	}) {
		super(
			`graph_validated rejected in ${options.fromState}: ${options.reason}` +
				(options.nodeId !== undefined ? ` (node ${options.nodeId}` : " (graph") +
				(options.line !== undefined ? `, line ${options.line})` : ")"),
		);
		this.name = "InvalidTransitionError";
		this.fromState = options.fromState;
		this.reason = options.reason;
		this.line = options.line;
		this.nodeId = options.nodeId;
	}
}

/** Type guard for rejections raised by strict graph validation. */
export function isInvalidTransitionError(value: unknown): value is InvalidTransitionError {
	return value instanceof InvalidTransitionError;
}

/** Non-strict outcome: the refusal a `GateOutcome` record would persist. Nothing is written. */
export interface ExpandRefusal {
	ok: false;
	reason: string;
	nodeId?: string;
	line?: number;
}

export interface ExpandSuccess {
	ok: true;
	/** Relative paths written, sorted; includes `manifest.json`. */
	files: string[];
	/** Relative path → lowercase hex sha256 of the written bytes (`manifest.json` excluded). */
	manifest: Record<string, string>;
	digest: string;
}

export interface ExpandOptions {
	/** Directory receiving the expansion (created recursively). */
	outDir: string;
	/** Node the traversal resumes from; defaults to the first topological node. */
	cursor?: string;
	/** Lifecycle bound into headers and the snapshot; defaults to `PLANNING`. */
	lifecycle?: ExpandLifecycle;
	/** True (default): throw on malformed XML. False: return an `ExpandRefusal`, write nothing. */
	strict?: boolean;
}
/** One directed edge in the structural shape `parseGraphXml` builds: `guard`/`line` only when parsed from XML. */
export interface GraphEdgeInput {
	from: string;
	to: string;
	guard?: string;
	line?: number;
}

/** One node for code-built graphs: id plus optional embedded `dependsOn` (the `ThoughtNode`/`ParsedNode` shape). */
export interface GraphNodeInput {
	id: string;
	dependsOn?: readonly string[];
	line?: number;
}

/** Explicit `dependsOn` alongside `nodes`: a record, a `Map`, or node-shaped entries. Merged with any embedded `dependsOn`. */
export type GraphDependsOnInput =
	| Readonly<Record<string, readonly string[]>>
	| ReadonlyMap<string, readonly string[]>
	| readonly GraphNodeInput[];

/**
 * Shared edge validator for parsed and programmatic graphs. Mirrors the
 * `parseGraphXml` edge checks (unknown `from`/`to`, terminal `from`,
 * guard-argument refs, unknown/self `dependsOn`) and reports the acyclicity
 * check over edges + `dependsOn` as a named cycle path. Unlike `topoSort`,
 * which silently ignores dangling `dependsOn` and appends cycle members at
 * the end, every problem here is a returned `ExpandRefusal` naming the
 * offending id (or the full cycle). Never throws, never writes.
 */
export function validateGraphEdges(
	nodes: readonly (string | GraphNodeInput)[],
	terminals: readonly string[],
	edges: readonly GraphEdgeInput[],
	dependsOn: GraphDependsOnInput = {},
): ExpandRefusal[] {
	const refusals: ExpandRefusal[] = [];
	const nodeIds: string[] = [];
	const nodeLine = new Map<string, number>();
	const nodeSet = new Set<string>();
	const depsOf = new Map<string, Set<string>>();
	const addDep = (nodeId: string, dep: string): void => {
		let set = depsOf.get(nodeId);
		if (set === undefined) {
			set = new Set<string>();
			depsOf.set(nodeId, set);
		}
		set.add(dep);
	};
	for (const node of nodes) {
		const id = typeof node === "string" ? node : node.id;
		if (!nodeSet.has(id)) {
			nodeSet.add(id);
			nodeIds.push(id);
		}
		if (typeof node !== "string" && node.line !== undefined && !nodeLine.has(id)) {
			nodeLine.set(id, node.line);
		}
		if (!depsOf.has(id)) depsOf.set(id, new Set<string>());
		if (typeof node !== "string") {
			for (const dep of node.dependsOn ?? []) addDep(id, dep);
		}
	}
	if (dependsOn instanceof Map) {
		for (const [nodeId, deps] of dependsOn) for (const dep of deps) addDep(nodeId, dep);
	} else if (Array.isArray(dependsOn)) {
		for (const entry of dependsOn) {
			if (entry && typeof entry.id === "string") {
				for (const dep of entry.dependsOn ?? []) addDep(entry.id, dep);
			}
		}
	} else {
		for (const [nodeId, deps] of Object.entries(dependsOn)) {
			for (const dep of deps ?? []) addDep(nodeId, dep);
		}
	}
	const terminalSet = new Set(terminals);
	for (const edge of edges) {
		if (terminalSet.has(edge.from)) {
			refusals.push({
				ok: false,
				reason: `edge from="${edge.from}" starts at a terminal (edges start at nodes)`,
				line: edge.line,
			});
		} else if (!nodeSet.has(edge.from)) {
			refusals.push({
				ok: false,
				reason: `edge from="${edge.from}" references unknown node`,
				line: edge.line,
			});
		}
		if (!nodeSet.has(edge.to) && !terminalSet.has(edge.to)) {
			refusals.push({
				ok: false,
				reason: `edge to="${edge.to}" references unknown node or terminal`,
				line: edge.line,
			});
		}
		const arg = edge.guard === undefined ? undefined : GUARD_RE.exec(edge.guard)?.[2];
		if (arg !== undefined && !nodeSet.has(arg)) {
			refusals.push({
				ok: false,
				reason: `edge guard "${edge.guard}" references unknown node "${arg}"`,
				line: edge.line,
			});
		}
	}
	for (const nodeId of nodeIds) {
		for (const dep of depsOf.get(nodeId) ?? []) {
			if (dep === nodeId) {
				refusals.push({
					ok: false,
					reason: `node "${nodeId}" depends on itself`,
					nodeId,
					line: nodeLine.get(nodeId),
				});
			} else if (!nodeSet.has(dep)) {
				refusals.push({
					ok: false,
					reason: `<DEPENDS_ON> references unknown node "${dep}"`,
					nodeId,
					line: nodeLine.get(nodeId),
				});
			}
		}
	}
	const forward = new Map<string, Set<string>>();
	for (const id of nodeIds) forward.set(id, new Set<string>());
	for (const edge of edges) {
		if (nodeSet.has(edge.from) && nodeSet.has(edge.to)) {
			forward.get(edge.from)?.add(edge.to);
		}
	}
	for (const nodeId of nodeIds) {
		for (const dep of depsOf.get(nodeId) ?? []) {
			if (dep !== nodeId && nodeSet.has(dep)) forward.get(dep)?.add(nodeId);
		}
	}
	const state = new Map<string, number>();
	const stack: string[] = [];
	let cycle: string[] | undefined;
	const visit = (id: string): void => {
		if (cycle !== undefined) return;
		state.set(id, 1);
		stack.push(id);
		for (const next of [...(forward.get(id) ?? [])].sort()) {
			if (cycle !== undefined) return;
			const seen = state.get(next) ?? 0;
			if (seen === 1) {
				cycle = [...stack.slice(stack.indexOf(next)), next];
				return;
			}
			if (seen === 0) visit(next);
		}
		stack.pop();
		state.set(id, 2);
	};
	for (const id of nodeIds) {
		if (cycle !== undefined) break;
		if ((state.get(id) ?? 0) === 0) visit(id);
	}
	if (cycle !== undefined) {
		const first = cycle[0] as string;
		refusals.push({
			ok: false,
			reason: `cyclic dependency involving node "${first}": ${cycle.join(" -> ")}`,
			nodeId: first,
			line: nodeLine.get(first),
		});
	}
	return refusals;
}

/** SHA-256 of UTF-8 bytes as lowercase hex. */
export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** First-line header every emitted markdown file carries. */
export function headerFor(
	id: string,
	version: number,
	cursor: string,
	lifecycle: ExpandLifecycle,
): string {
	return `<!-- graph:${id} version:${version} node:${cursor} phase:${lifecycle} -->`;
}

function lineOf(xml: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (xml[i] === "\n") line++;
	}
	return line;
}

function unescapeXml(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

interface RawAttrs {
	values: Map<string, string>;
	line: number;
}

function parseAttrs(attrText: string, line: number, element: string, fromState: string): RawAttrs {
	const values = new Map<string, string>();
	const re = /([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(attrText)) !== null) {
		const name = m[1] ?? "";
		if (values.has(name)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `duplicate attribute "${name}" on <${element}>`,
				line,
			});
		}
		values.set(name, unescapeXml(m[3] ?? m[4] ?? ""));
	}
	const rest = attrText.replace(/([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g, "").trim();
	if (rest !== "" && rest !== "/") {
		throw new InvalidTransitionError({
			fromState,
			reason: `malformed attributes on <${element}>: "${rest}"`,
			line,
		});
	}
	return { values, line };
}

function requireAttr(
	attrs: RawAttrs,
	element: string,
	name: string,
	allowed: ReadonlySet<string>,
	fromState: string,
	nodeId?: string,
): string {
	for (const key of attrs.values.keys()) {
		if (!allowed.has(key)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `unknown attribute "${key}" on <${element}> (closed markup)`,
				line: attrs.line,
				nodeId,
			});
		}
	}
	const value = attrs.values.get(name);
	if (value === undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: `missing required attribute "${name}" on <${element}>`,
			line: attrs.line,
			nodeId,
		});
	}
	return value;
}

const ROOT_ATTRS: ReadonlySet<string> = new Set(["id", "version"]);
const NODE_ATTRS: ReadonlySet<string> = new Set(["id", "kind", "stateBinding"]);
const EDGE_ATTRS: ReadonlySet<string> = new Set(["from", "to", "guard"]);
const TERMINAL_ATTRS: ReadonlySet<string> = new Set(["id"]);

const COMMENT_RE = /<!--[\s\S]*?-->/g;

/** Overwrites [start, end) with spaces, keeping newlines so later line numbers stay exact. */
function blankSpan(text: string, start: number, end: number): string {
	return text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, " ") + text.slice(end);
}

/**
 * Strict parse: returns the validated graph or throws `InvalidTransitionError`
 * carrying `line`/`nodeId`/`reason`. Never writes.
 */
export function parseGraphXml(xml: string, fromState = "IDLE"): ParsedGraph {
	const rootOpen = /<GRAPH_OF_THOUGHT\b([^>]*)>/.exec(xml);
	if (rootOpen === null || rootOpen.index === undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: "missing <GRAPH_OF_THOUGHT> root",
			line: 1,
		});
	}
	const rootLine = lineOf(xml, rootOpen.index);
	const rootAttrs = parseAttrs(rootOpen[1] ?? "", rootLine, "GRAPH_OF_THOUGHT", fromState);
	const id = requireAttr(rootAttrs, "GRAPH_OF_THOUGHT", "id", ROOT_ATTRS, fromState);
	if (!NODE_ID_RE.test(id)) {
		throw new InvalidTransitionError({
			fromState,
			reason: `graph id "${id}" must match [A-Za-z0-9_-]{1,64}`,
			line: rootLine,
		});
	}
	const versionRaw = requireAttr(rootAttrs, "GRAPH_OF_THOUGHT", "version", ROOT_ATTRS, fromState);
	if (!/^[1-9][0-9]*$/.test(versionRaw)) {
		throw new InvalidTransitionError({
			fromState,
			reason: `graph version "${versionRaw}" must be a positive integer`,
			line: rootLine,
		});
	}
	const version = Number.parseInt(versionRaw, 10);

	const closeTag = "</GRAPH_OF_THOUGHT>";
	const closeIndex = xml.indexOf(closeTag, rootOpen.index);
	if (closeIndex === -1) {
		throw new InvalidTransitionError({
			fromState,
			reason: "missing </GRAPH_OF_THOUGHT>",
			line: rootLine,
		});
	}
	const bodyStart = rootOpen.index + rootOpen[0].length;
	const body = xml.slice(bodyStart, closeIndex);

	const trailing = xml
		.slice(closeIndex + closeTag.length)
		.replace(COMMENT_RE, "")
		.trim();
	if (trailing !== "") {
		throw new InvalidTransitionError({
			fromState,
			reason: "content after </GRAPH_OF_THOUGHT>",
			line: lineOf(xml, closeIndex + closeTag.length),
		});
	}

	const nodes: ParsedNode[] = [];
	const edges: ParsedEdge[] = [];
	const terminals: string[] = [];
	// Copy of the body with every accepted element blanked (newlines kept);
	// whatever still looks like a tag afterwards is an unknown element.
	let scrubbed = body;

	const nodeRe = /<NODE\b([^>]*?)(?:\/>|>([\s\S]*?)<\/NODE\s*>)/g;
	let nm: RegExpExecArray | null;
	while ((nm = nodeRe.exec(body)) !== null) {
		const relIndex = nm.index ?? 0;
		const nodeLine = lineOf(xml, bodyStart + relIndex);
		const attrs = parseAttrs(nm[1] ?? "", nodeLine, "NODE", fromState);
		const nodeId = requireAttr(attrs, "NODE", "id", NODE_ATTRS, fromState);
		if (!NODE_ID_RE.test(nodeId)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `node id "${nodeId}" must match [A-Za-z0-9_-]{1,64}`,
				line: nodeLine,
				nodeId,
			});
		}
		const kindRaw = requireAttr(attrs, "NODE", "kind", NODE_ATTRS, fromState, nodeId);
		if (!NODE_KIND_SET.has(kindRaw)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `unknown node kind "${kindRaw}" (expected one of ${NODE_KINDS.join(", ")})`,
				line: nodeLine,
				nodeId,
			});
		}
		const inner = nm[2] ?? "";
		const children = new Map<string, string>();
		const childRe = /<(QUESTION|DEPENDS_ON|RATIONALE|CONCLUSION)\s*>([\s\S]*?)<\/\s*\1\s*>/g;
		let cm: RegExpExecArray | null;
		while ((cm = childRe.exec(inner)) !== null) {
			const tag = cm[1] ?? "";
			if (children.has(tag)) {
				throw new InvalidTransitionError({
					fromState,
					reason: `duplicate <${tag}> in node "${nodeId}"`,
					line: nodeLine,
					nodeId,
				});
			}
			children.set(tag, unescapeXml(cm[2] ?? "").trim());
		}
		const innerStripped = inner
			.replace(
				/<(QUESTION|DEPENDS_ON|RATIONALE|CONCLUSION)\s*>[\s\S]*?<\/\s*(?:QUESTION|DEPENDS_ON|RATIONALE|CONCLUSION)\s*>/g,
				" ",
			)
			.replace(COMMENT_RE, " ");
		if (/<[^>]*>/.test(innerStripped)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `unknown child element in node "${nodeId}" (closed markup)`,
				line: nodeLine,
				nodeId,
			});
		}
		const dependsRaw = children.get("DEPENDS_ON") ?? "";
		const dependsOn = dependsRaw
			.split(/[,\s]+/)
			.map((s) => s.trim())
			.filter((s) => s !== "");
		nodes.push({
			id: nodeId,
			kind: kindRaw as NodeKind,
			stateBinding: attrs.values.get("stateBinding"),
			question: children.get("QUESTION") ?? "",
			dependsOn,
			rationale: children.get("RATIONALE") ?? "",
			conclusion: children.get("CONCLUSION") ?? "",
			line: nodeLine,
		});
		scrubbed = blankSpan(scrubbed, relIndex, relIndex + nm[0].length);
	}

	// Both legal EDGE spellings: self-closed <EDGE ... /> and paired-empty <EDGE ...></EDGE>.
	const edgeRe = /<EDGE\b([^>]*?)(?:\/>|>\s*<\/EDGE\s*>)/g;
	let em: RegExpExecArray | null;
	while ((em = edgeRe.exec(body)) !== null) {
		const relIndex = em.index ?? 0;
		const edgeLine = lineOf(xml, bodyStart + relIndex);
		const attrs = parseAttrs(em[1] ?? "", edgeLine, "EDGE", fromState);
		const from = requireAttr(attrs, "EDGE", "from", EDGE_ATTRS, fromState);
		const to = requireAttr(attrs, "EDGE", "to", EDGE_ATTRS, fromState);
		const guard = requireAttr(attrs, "EDGE", "guard", EDGE_ATTRS, fromState);
		if (GUARD_RE.exec(guard) === null) {
			throw new InvalidTransitionError({
				fromState,
				reason: `unknown edge guard "${guard}" (expected ${GUARD_NAMES.join(", ")}, optional (nodeId) argument)`,
				line: edgeLine,
			});
		}
		edges.push({ from, to, guard, line: edgeLine });
		scrubbed = blankSpan(scrubbed, relIndex, relIndex + em[0].length);
	}
	const edgeLeftover = /<EDGE\b/.exec(scrubbed);
	if (edgeLeftover !== null && edgeLeftover.index !== undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: "malformed <EDGE> (expected self-closed <EDGE ... /> or paired-empty)",
			line: lineOf(xml, bodyStart + edgeLeftover.index),
		});
	}

	const terminalRe = /<TERMINAL\b([^>]*?)(?:\/>|>\s*<\/TERMINAL\s*>)/g;
	let tm: RegExpExecArray | null;
	while ((tm = terminalRe.exec(body)) !== null) {
		const relIndex = tm.index ?? 0;
		const terminalLine = lineOf(xml, bodyStart + relIndex);
		const attrs = parseAttrs(tm[1] ?? "", terminalLine, "TERMINAL", fromState);
		const terminalId = requireAttr(attrs, "TERMINAL", "id", TERMINAL_ATTRS, fromState);
		if (!NODE_ID_RE.test(terminalId)) {
			throw new InvalidTransitionError({
				fromState,
				reason: `terminal id "${terminalId}" must match [A-Za-z0-9_-]{1,64}`,
				line: terminalLine,
			});
		}
		terminals.push(terminalId);
		scrubbed = blankSpan(scrubbed, relIndex, relIndex + tm[0].length);
	}

	const unknown = /<([A-Za-z?!/][^>\s/]*)/.exec(scrubbed.replace(COMMENT_RE, " "));
	if (unknown !== null && unknown.index !== undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: `unknown element <${unknown[1] ?? "?"}> (closed markup)`,
			line: lineOf(xml, bodyStart + unknown.index),
		});
	}

	if (nodes.length === 0) {
		throw new InvalidTransitionError({ fromState, reason: "graph has no <NODE>", line: rootLine });
	}
	const seen = new Map<string, number>();
	for (const node of nodes) {
		const first = seen.get(node.id);
		if (first !== undefined) {
			throw new InvalidTransitionError({
				fromState,
				reason: `duplicate node id "${node.id}" (first at line ${first})`,
				line: node.line,
				nodeId: node.id,
			});
		}
		seen.set(node.id, node.line);
	}

	if (terminals.length !== 2 || !terminals.includes("merged") || !terminals.includes("failed")) {
		throw new InvalidTransitionError({
			fromState,
			reason: `graph must declare exactly the two terminals <TERMINAL id="merged" /> and <TERMINAL id="failed" /> (found: ${terminals.join(", ") || "none"})`,
			line: rootLine,
		});
	}
	const terminalSet = new Set(terminals);

	const firstRefusal = validateGraphEdges(nodes, terminals, edges, {})[0];
	if (firstRefusal !== undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: firstRefusal.reason,
			line: firstRefusal.line,
			nodeId: firstRefusal.nodeId,
		});
	}

	// Every guard-chain must reach a terminal (traversal termination).
	const reverse = new Map<string, Set<string>>();
	for (const edge of edges) {
		let set = reverse.get(edge.to);
		if (set === undefined) {
			set = new Set();
			reverse.set(edge.to, set);
		}
		set.add(edge.from);
	}
	const reachable = new Set<string>(terminalSet);
	const queue = [...terminalSet];
	while (queue.length > 0) {
		const current = queue.pop() as string;
		for (const prev of reverse.get(current) ?? []) {
			if (!reachable.has(prev)) {
				reachable.add(prev);
				queue.push(prev);
			}
		}
	}
	const stranded = nodes
		.filter((n) => !reachable.has(n.id))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const firstStranded = stranded[0];
	if (firstStranded !== undefined) {
		throw new InvalidTransitionError({
			fromState,
			reason: `node "${firstStranded.id}" reaches no terminal (every guard-chain must reach merged or failed)`,
			line: firstStranded.line,
			nodeId: firstStranded.id,
		});
	}

	return {
		id,
		version,
		nodes,
		edges: [...edges].sort((a, b) =>
			a.from !== b.from
				? a.from < b.from
					? -1
					: 1
				: a.to !== b.to
					? a.to < b.to
						? -1
						: 1
					: a.guard < b.guard
						? -1
						: 1,
		),
		terminals: [...terminals].sort(),
		digest: sha256Hex(xml),
	};
}

/** Kahn's algorithm with lexicographic tie-break; null on cycle. Deterministic for any input order. */
function topoSortIds(ids: string[], precedence: Map<string, Set<string>>): string[] | null {
	const remaining = new Map<string, Set<string>>();
	for (const id of ids) remaining.set(id, new Set(precedence.get(id)));
	const order: string[] = [];
	for (;;) {
		const ready = [...remaining.entries()]
			.filter(([, deps]) => deps.size === 0)
			.map(([id]) => id)
			.sort();
		if (ready.length === 0) break;
		for (const id of ready) {
			remaining.delete(id);
			order.push(id);
		}
		for (const deps of remaining.values()) {
			for (const id of ready) deps.delete(id);
		}
	}
	return remaining.size === 0 ? order : null;
}

/** Depth waves over node->node precedence: a node's wave is one past its deepest dependency. */
function waveOf(order: string[], precedence: Map<string, Set<string>>): Map<string, number> {
	const waves = new Map<string, number>();
	for (const id of order) {
		let depth = 0;
		for (const dep of precedence.get(id) ?? []) {
			depth = Math.max(depth, (waves.get(dep) ?? 0) + 1);
		}
		waves.set(id, depth);
	}
	return waves;
}

function atomicWriteFile(path: string, content: string): void {
	const tmp = `${path}.tmp-${process.pid}`;
	const fd = openSync(tmp, "w");
	try {
		writeSync(fd, content, null, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
}

function nodeMarkdown(
	graph: ParsedGraph,
	node: ParsedNode,
	cursor: string,
	lifecycle: ExpandLifecycle,
): string {
	const outgoing = graph.edges
		.filter((e) => e.from === node.id)
		.sort((a, b) => (a.to !== b.to ? (a.to < b.to ? -1 : 1) : a.guard < b.guard ? -1 : 1));
	const lines = [
		headerFor(graph.id, graph.version, cursor, lifecycle),
		`# ${node.id} (${node.kind})`,
		"",
		`kind: ${node.kind}`,
		`stateBinding: ${node.stateBinding ?? "(advisory: none)"}`,
		`dependsOn: ${node.dependsOn.length > 0 ? [...node.dependsOn].sort().join(", ") : "(none)"}`,
		"",
		"## QUESTION",
		"",
		node.question,
		"",
		"## RATIONALE",
		"",
		node.rationale,
		"",
		"## CONCLUSION",
		"",
		node.conclusion,
		"",
		"## OUTGOING",
		"",
		...(outgoing.length > 0
			? outgoing.map((e) => `- ${e.from} -> ${e.to} [${e.guard}]`)
			: ["(none)"]),
		"",
	];
	return lines.join("\n");
}

function stateMarkdown(
	graph: ParsedGraph,
	order: string[],
	waves: Map<string, number>,
	cursor: string,
	lifecycle: ExpandLifecycle,
): string {
	const maxWave = Math.max(...[...waves.values()]);
	const waveLines: string[] = [];
	for (let w = 0; w <= maxWave; w++) {
		waveLines.push(`- wave ${w}: ${order.filter((id) => waves.get(id) === w).join(", ")}`);
	}
	const lines = [
		headerFor(graph.id, graph.version, cursor, lifecycle),
		`# STATE — ${graph.id} v${graph.version}`,
		"",
		`cursor: ${cursor}`,
		`lifecycle: ${lifecycle}`,
		`digest: ${graph.digest}`,
		"",
		"## ORDER",
		"",
		...order.map((id, i) => `${i + 1}. ${id}`),
		"",
		"## WAVES",
		"",
		...waveLines,
		"",
		"## EDGES",
		"",
		...graph.edges.map((e) => `- ${e.from} -> ${e.to} [${e.guard}]`),
		"",
		"## TERMINALS",
		"",
		...graph.terminals.map((t) => `- ${t}`),
		"",
	];
	return lines.join("\n");
}

function snapshotJson(
	graph: ParsedGraph,
	order: string[],
	cursor: string,
	lifecycle: ExpandLifecycle,
): string {
	const payload = {
		graphId: graph.id,
		graphVersion: graph.version,
		nodeId: cursor,
		cursor,
		lifecycle,
		digest: graph.digest,
		order,
		edges: graph.edges.map((e) => ({ from: e.from, to: e.to, guard: e.guard })),
		terminals: graph.terminals,
	};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Validate strictly, then expand deterministically into `outDir`.
 * Strict (default): throws `InvalidTransitionError`, writes nothing.
 * Non-strict: returns `{ ok: false, ... }`, writes nothing.
 * Success writes `fsm-snapshot.json` first, then node files + `STATE.md`,
 * then `manifest.json` — all atomically (tmp + fsync + rename).
 */
export function expandGraphXml(xml: string, options: ExpandOptions): ExpandSuccess | ExpandRefusal {
	const lifecycle: ExpandLifecycle = options.lifecycle ?? "PLANNING";
	const strict = options.strict ?? true;
	let graph: ParsedGraph;
	try {
		graph = parseGraphXml(xml, lifecycle);
	} catch (error) {
		if (strict || !isInvalidTransitionError(error)) throw error;
		return { ok: false, reason: error.reason, nodeId: error.nodeId, line: error.line };
	}

	// Pre-write hook: re-validate the parsed graph's edges before any write,
	// so a bad graph can never leave a partial expansion behind.
	const preWrite = validateGraphEdges(graph.nodes, graph.terminals, graph.edges, {})[0];
	if (preWrite !== undefined) {
		if (strict) {
			throw new InvalidTransitionError({
				fromState: lifecycle,
				reason: preWrite.reason,
				line: preWrite.line,
				nodeId: preWrite.nodeId,
			});
		}
		return { ok: false, reason: preWrite.reason, nodeId: preWrite.nodeId, line: preWrite.line };
	}

	const precedence = new Map<string, Set<string>>();
	for (const node of graph.nodes) precedence.set(node.id, new Set());
	for (const edge of graph.edges) {
		if (precedence.has(edge.to)) precedence.get(edge.to)?.add(edge.from);
	}
	for (const node of graph.nodes) {
		for (const dep of node.dependsOn) precedence.get(node.id)?.add(dep);
	}
	const order =
		topoSortIds(
			graph.nodes.map((n) => n.id),
			precedence,
		) ?? [];
	const first = order[0] as string;
	const cursor = options.cursor ?? first;
	if (!precedence.has(cursor)) {
		if (strict) {
			throw new InvalidTransitionError({
				fromState: lifecycle,
				reason: `unknown cursor node "${cursor}"`,
				nodeId: cursor,
			});
		}
		return { ok: false, reason: `unknown cursor node "${cursor}"`, nodeId: cursor };
	}
	const waves = waveOf(order, precedence);
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));

	mkdirSync(options.outDir, { recursive: true });
	const manifest: Record<string, string> = {};
	const record = (relative: string, content: string): void => {
		atomicWriteFile(join(options.outDir, relative), content);
		manifest[relative] = sha256Hex(content);
	};

	// fsm-snapshot.json first (crash-resume anchor), manifest.json last.
	record("fsm-snapshot.json", snapshotJson(graph, order, cursor, lifecycle));
	for (const id of order) {
		record(`${id}.md`, nodeMarkdown(graph, byId.get(id) as ParsedNode, cursor, lifecycle));
	}
	record("STATE.md", stateMarkdown(graph, order, waves, cursor, lifecycle));

	const files = [...Object.keys(manifest), "manifest.json"].sort();
	const listed: Record<string, string> = {};
	for (const f of files) {
		if (f !== "manifest.json") listed[f] = manifest[f] as string;
	}
	const manifestPayload = {
		graph: { id: graph.id, version: graph.version, digest: graph.digest },
		files: listed,
	};
	atomicWriteFile(
		join(options.outDir, "manifest.json"),
		`${JSON.stringify(manifestPayload, null, 2)}\n`,
	);

	return { ok: true, files, manifest, digest: graph.digest };
}

/**
 * Loop transition pointer pinned by one joint loop⇔graph-store commit (Wave C
 * wiring). Structural twin of `GraphStatePtr` in
 * `src/workflow/phase-loop.ts`; kept structural (not imported) so the think
 * layer stays free of workflow imports.
 */
export interface GraphPointer {
	graphId: string;
	loopSeq: number;
	at: string;
	/** Pinned graph digest. Absent means no staleness check applies. */
	graphDigest?: string;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Durably pins a loop transition pointer into an existing expansion's
 * `manifest.json` — the checksum file `expandGraphXml` writes last, so pinning
 * there leaves every `files` entry (and `fsm-snapshot.json`) untouched.
 * Returns true when pinned, false on skew: unknown graph id, digest mismatch,
 * or a missing/corrupt expansion. Atomic (tmp + fsync + rename) and
 * idempotent: re-committing the same pointer rewrites byte-identical JSON.
 * Never throws on skew; IO and parse failures also read as skew (false), so
 * the loop's joint-commit rule commits alone.
 */
export function commitGraphPointer(outDir: string, pointer: GraphPointer): boolean {
	try {
		if (typeof pointer.graphId !== "string" || pointer.graphId.trim() === "") return false;
		if (!Number.isInteger(pointer.loopSeq) || pointer.loopSeq < 0) return false;
		if (typeof pointer.at !== "string" || pointer.at.trim() === "") return false;
		if (
			pointer.graphDigest !== undefined &&
			(typeof pointer.graphDigest !== "string" || pointer.graphDigest.trim() === "")
		)
			return false;
		const manifestPath = join(outDir, "manifest.json");
		const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (!isJsonRecord(parsed)) return false;
		const graph = parsed.graph;
		if (!isJsonRecord(graph)) return false;
		if (typeof graph.id !== "string" || typeof graph.digest !== "string") return false;
		if (graph.id !== pointer.graphId) return false;
		if (pointer.graphDigest !== undefined && graph.digest !== pointer.graphDigest) return false;
		if (!isJsonRecord(parsed.files)) return false;
		const pinned: GraphPointer = {
			graphId: pointer.graphId,
			loopSeq: pointer.loopSeq,
			at: pointer.at,
			...(pointer.graphDigest === undefined ? {} : { graphDigest: pointer.graphDigest }),
		};
		const next: Record<string, unknown> = {
			...parsed,
			graph: parsed.graph,
			files: parsed.files,
			pointer: pinned,
		};
		atomicWriteFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
		return true;
	} catch {
		return false;
	}
}
