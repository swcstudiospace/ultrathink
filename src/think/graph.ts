// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { splitRationaleSteps } from "../track/plan.ts";
import { escapeXml } from "../uplift/xml.ts";
import { isCorrelationId } from "../workflow/correlation.ts";
import {
	FALLBACK_GRAPH,
	MAX_STEPS,
	MIN_STEPS,
	NODE_KINDS,
	type NodeKind,
	type ThoughtGraph,
	type ThoughtNode,
} from "./types.ts";
import { validateGraphEdges, type ExpandRefusal } from "./graph-expand.ts";

export { validateGraphEdges };
export type { ExpandRefusal };

/**
 * Thought-graph adapter over the shared `validateGraphEdges`: a thought
 * graph has no guarded edges or terminals, so its `dependsOn` links are the
 * only edge-like relation; this checks them for dangling ids,
 * self-dependencies, and cycles (reported in `dep -> node` direction).
 */
export function validateThoughtGraphEdges(
	graph: ThoughtGraph | readonly ThoughtNode[],
): ExpandRefusal[] {
	const nodes: readonly ThoughtNode[] = "nodes" in graph ? graph.nodes : graph;
	return validateGraphEdges(
		nodes,
		[],
		[],
		new Map(nodes.map((n: ThoughtNode) => [n.id, n.dependsOn])),
	);
}

export function extractTag(xml: string, tag: string): string {
	const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
	return xml.match(re)?.[1]?.trim() ?? "";
}

export function extractJsonObject(text: string): unknown {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const raw = (fenced?.[1] ?? text).trim();
	try {
		return JSON.parse(raw);
	} catch {
		// reason: fall through
	}
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			return JSON.parse(raw.slice(start, end + 1));
		} catch {
			return null;
		}
	}
	return null;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function isNodeKind(value: string): value is NodeKind {
	return (NODE_KINDS as readonly string[]).includes(value);
}

function parseDependsOn(value: unknown): string[] {
	if (Array.isArray(value)) return value.map((item) => asString(item)).filter(Boolean);
	if (typeof value === "string") {
		return value
			.split(/[,\s]+/)
			.map((part) => part.trim())
			.filter(Boolean);
	}
	return [];
}

/** Node ids key plain-object maps downstream (tracking refs, XML attributes): short word characters only, never a prototype key. */
const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function normalizeGraph(
	raw: unknown,
	fallbackGoal: string,
	minNodes: number,
	maxNodes: number,
): ThoughtGraph {
	const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const sourceNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
	const nodes: ThoughtNode[] = [];
	const seen = new Set<string>();
	/** Model id → the positional id that replaced it, so dependsOn references follow the rename. */
	const renamed = new Map<string, string>();
	// Valid ids the model wrote are kept, so a positional fallback must skip every one of them and every id already used.
	const reserved = new Set<string>();
	for (const entry of sourceNodes) {
		const raw =
			entry && typeof entry === "object" ? asString((entry as Record<string, unknown>).id) : "";
		if (NODE_ID.test(raw) && !Object.hasOwn(Object.prototype, raw)) reserved.add(raw);
	}
	const freshId = (index: number): string => {
		let k = index + 1;
		while (reserved.has(`n${k}`) || seen.has(`n${k}`)) k += 1;
		return `n${k}`;
	};

	for (const [index, entry] of sourceNodes.entries()) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const rawId = asString(rec.id);
		const id =
			NODE_ID.test(rawId) && !Object.hasOwn(Object.prototype, rawId) ? rawId : freshId(index);
		if (seen.has(id)) continue;
		seen.add(id);
		if (rawId && rawId !== id && !renamed.has(rawId)) renamed.set(rawId, id);
		const kindRaw = asString(rec.kind).toLowerCase();
		const kind: NodeKind = isNodeKind(kindRaw) ? kindRaw : index === 0 ? "understand" : "generate";
		nodes.push({
			id,
			// One line: a title is spliced into markdown lists, tracker rows and XML attributes, where a newline injects structure.
			title: asString(rec.title).replace(/\s+/g, " ").trim() || id,
			kind,
			question: asString(rec.question) || asString(rec.prompt) || `Reason about ${id}`,
			dependsOn: parseDependsOn(rec.depends_on ?? rec.dependsOn),
		});
		if (nodes.length >= maxNodes) break;
	}

	if (nodes.length < minNodes) {
		return {
			goal: FALLBACK_GRAPH.goal,
			nodes: FALLBACK_GRAPH.nodes.map((node) => ({ ...node, dependsOn: [...node.dependsOn] })),
		};
	}

	const position = new Map(nodes.map((node, index) => [node.id, index]));
	for (const [index, node] of nodes.entries()) {
		// A dependency at or after the node's own position is a back edge (cycle or forward reference): dropping it keeps the model's order topological.
		const deps = new Set<string>();
		for (const raw of node.dependsOn) {
			const dep = renamed.get(raw) ?? raw;
			const at = position.get(dep);
			if (at !== undefined && at < index) deps.add(dep);
		}
		node.dependsOn = [...deps];
	}

	const last = nodes[nodes.length - 1];
	if (last) {
		last.kind = "synthesize";
		// The synthesis reads every branch: each leaf (a node nothing depends on) feeds it.
		const consumed = new Set(nodes.flatMap((node) => node.dependsOn));
		const fanIn = new Set(last.dependsOn);
		for (const node of nodes) {
			if (node !== last && !consumed.has(node.id)) fanIn.add(node.id);
		}
		last.dependsOn = [...fanIn];
	}

	return {
		goal: asString(obj.goal) || fallbackGoal || FALLBACK_GRAPH.goal,
		nodes,
	};
}

/** The fields isFallbackGraph reads; a partially validated graph object satisfies it without a cast. */
interface FallbackGraphCandidate {
	goal: string;
	nodes: ReadonlyArray<{ id?: unknown; kind?: unknown; question?: unknown }>;
}

/**
 * True when the graph is the boilerplate fallback: normalizeGraph substitutes it whenever fewer
 * than minNodes parse, so a model echoing it verbatim is boilerplate too and reports the same.
 */
export function isFallbackGraph(graph: FallbackGraphCandidate): boolean {
	if (graph.goal !== FALLBACK_GRAPH.goal || graph.nodes.length !== FALLBACK_GRAPH.nodes.length)
		return false;
	return FALLBACK_GRAPH.nodes.every((node, index) => {
		const item = graph.nodes[index];
		return (
			item !== undefined &&
			item.id === node.id &&
			item.kind === node.kind &&
			item.question === node.question
		);
	});
}

export function topoSort(nodes: ThoughtNode[]): ThoughtNode[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const incoming = new Map<string, number>();
	const children = new Map<string, string[]>();

	for (const node of nodes) {
		incoming.set(node.id, 0);
		children.set(node.id, []);
	}

	for (const node of nodes) {
		for (const dep of node.dependsOn) {
			if (!byId.has(dep)) continue;
			incoming.set(node.id, (incoming.get(node.id) ?? 0) + 1);
			children.get(dep)?.push(node.id);
		}
	}

	const queue = nodes.filter((node) => (incoming.get(node.id) ?? 0) === 0).map((node) => node.id);
	const ordered: ThoughtNode[] = [];

	while (queue.length > 0) {
		const id = queue.shift();
		if (!id) break;
		const node = byId.get(id);
		if (node) ordered.push(node);
		for (const child of children.get(id) ?? []) {
			const next = (incoming.get(child) ?? 1) - 1;
			incoming.set(child, next);
			if (next === 0) queue.push(child);
		}
	}

	for (const node of nodes) {
		if (!ordered.includes(node)) ordered.push(node);
	}

	return ordered;
}

/**
 * Groups nodes into dependency levels: a node's level is one past its deepest dependency, memoised, so no input order
 * or cycle can place a node before a dependency. Unknown ids are ignored and an edge that closes a cycle is skipped.
 */
export function dependencyLevels(nodes: ThoughtNode[]): ThoughtNode[][] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const depth = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (node: ThoughtNode): number => {
		const known = depth.get(node.id);
		if (known !== undefined) return known;
		visiting.add(node.id);
		let deepest = 0;
		for (const dep of node.dependsOn) {
			const target = byId.get(dep);
			if (!target || target === node || visiting.has(target.id)) continue;
			deepest = Math.max(deepest, depthOf(target) + 1);
		}
		visiting.delete(node.id);
		depth.set(node.id, deepest);
		return deepest;
	};
	const levels: ThoughtNode[][] = [];
	for (const node of nodes) (levels[depthOf(node)] ??= []).push(node);
	return levels.filter((group) => group.length > 0);
}

export interface WorkflowWave {
	wave: number;
	parallel: boolean;
	ids: string[];
}

/** Execution waves: nodes in the same wave have every dependency in an earlier wave. */
export function workflowWaves(graph: ThoughtGraph): WorkflowWave[] {
	return dependencyLevels(topoSort(graph.nodes)).map((group, index) => ({
		wave: index + 1,
		parallel: group.length > 1,
		ids: group.map((node) => node.id),
	}));
}

export interface NodeFill {
	/** True only for a closed rationale of MIN_STEPS to MAX_STEPS numbered steps plus a closed conclusion. */
	ok: boolean;
	thinking: string;
	conclusion: string;
	steps: string[];
}

const REJECTED_FILL: NodeFill = { ok: false, thinking: "", conclusion: "", steps: [] };

/** The rationale and conclusion text of one node-branch completion exactly as written: unvalidated and unclipped. */
export function readNodeText(xml: string): { thinking: string; conclusion: string } {
	const body = extractTag(xml, "node") || xml;
	// "rationale" is current; "thinking"/"chain_of_thought" accepted for back-compat with older completions.
	const thinking =
		extractTag(body, "rationale") ||
		extractTag(body, "thinking") ||
		extractTag(body, "chain_of_thought");
	const conclusion = extractTag(body, "conclusion") || extractTag(body, "answer");
	return { thinking, conclusion };
}

/**
 * Reads one node-branch completion. Only closed markup counts: a refusal, an error body, a truncated reply or free text is
 * `ok: false` with every field empty, so a failed attempt can never flow on as a conclusion.
 */
export function parseNodeFill(xml: string): NodeFill {
	const { thinking, conclusion } = readNodeText(xml);
	if (!thinking || !conclusion) return REJECTED_FILL;
	const steps = splitRationaleSteps(thinking);
	if (steps.length < MIN_STEPS || steps.length > MAX_STEPS) return REJECTED_FILL;
	return {
		ok: true,
		thinking,
		conclusion,
		steps,
	};
}

/**
 * The <selection> block of a selector completion, so a stray <selected>/<reason> elsewhere in the
 * reply (quoted candidate text, a misplaced tag) cannot pose as the selector's own. A present
 * wrapper never falls back to the whole reply: an empty wrapper, or wrappers none of which carry
 * a <selected>, yield "" so stray tags stay ignored. A reply with no <selection> wrapper at all
 * yields "" too: neither a pick nor a reason is read from unwrapped text, so tags quoted from
 * candidate content cannot pose as the selector's own (review F-1/F-3). When several wrappers
 * are present, the verdict is the reply's FINAL block and only that block: quoted or echoed
 * candidate blocks sit earlier in the selector's reasoning (review F-4/F-6), and if the final
 * block itself makes no selection the reply carries no verdict at all (review F-8) \u2014 the
 * fill falls back rather than reaching back into the reasoning for a quoted pick.
 */
function selectionBlock(xml: string): string {
	const blocks = [...xml.matchAll(/<selection(?:\s[^>]*)?>([\s\S]*?)<\/selection>/gi)].map(
		(match) => match[1] ?? "",
	);
	const last = blocks[blocks.length - 1];
	if (last === undefined) return "";
	const selected = last.match(/<selected(?:\s[^>]*)?>([\s\S]*?)<\/selected>/i)?.[1];
	return selected !== undefined && selected.trim() !== "" ? last : "";
}

/** Reads a selector completion: the 1-based <selected> index as 0-based, or undefined when absent, non-numeric, or out of range. */
export function parseBranchSelection(xml: string, branchCount: number): number | undefined {
	if (branchCount <= 0) return undefined;
	const raw = extractTag(selectionBlock(xml), "selected").trim();
	if (!/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	return value >= 1 && value <= branchCount ? value - 1 : undefined;
}

/**
 * Reads a selector completion's <reason>: the stated grounds for the pick, whitespace-collapsed.
 * Undefined when the tag is absent or empty (an unusable or terse selector reply never blocks the
 * fill; the provenance record simply carries no reason). When `maxChars` is given, the plain text
 * is clipped to fit it counting each character's escaped width, and only then escaped, so the
 * recorded text is at most `maxChars` and can never end in a split entity.
 */
export function parseBranchSelectionReason(xml: string, maxChars?: number): string | undefined {
	const raw = extractTag(selectionBlock(xml), "reason");
	if (raw === "") return undefined;
	// The stored reason is spliced into plan artefacts, so it must never carry live markup: drop
	// nested tags, decode entities to their plain characters in one pass (no double-decoding),
	// then re-escape XML metacharacters so the recorded text is inert wherever it is rendered.
	const decoded = raw
		.replace(/<[^>]*>/g, " ")
		.replace(/&(#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body: string) => {
			// Named entities match case-sensitively, as HTML defines them: &Lt; is a distinct
			// entity, not "<", so folding case would rewrite the recorded text (review F-5). The
			// all-capitals spellings HTML defines for four of the XML five are listed explicitly.
			const named: Record<string, string> = {
				lt: "<",
				gt: ">",
				amp: "&",
				quot: '"',
				apos: "'",
				LT: "<",
				GT: ">",
				AMP: "&",
				QUOT: '"',
			};
			if (Object.hasOwn(named, body)) return named[body]!;
			const code = body.startsWith("#x")
				? Number.parseInt(body.slice(2), 16)
				: body.startsWith("#")
					? Number.parseInt(body.slice(1), 10)
					: Number.NaN;
			// Only XML-valid characters decode: C0/C1 controls, DEL, surrogates and the
			// U+*FFFE/U+*FFFF noncharacters stay literal, and so do the bidi controls, whose
			// reordering would make the recorded grounds read differently to an auditor than
			// the text that was extracted (review F-9/F-11).
			if (
				!Number.isInteger(code) ||
				!(
					code === 0x9 ||
					code === 0xa ||
					code === 0xd ||
					(code >= 0x20 && code <= 0xd7ff) ||
					(code >= 0xe000 && code <= 0xfffd) ||
					(code >= 0x10000 && code <= 0x10ffff)
				) ||
				(code & 0xfffe) === 0xfffe ||
				code === 0x61c ||
				code === 0x200e ||
				code === 0x200f ||
				(code >= 0x202a && code <= 0x202e) ||
				(code >= 0x2066 && code <= 0x2069)
			)
				return entity;
			return String.fromCodePoint(code);
		});
	// Literal (non-entity) control and bidi characters get the same treatment as decoded
	// ones: replaced by a space before whitespace collapsing (review F-11).
	const plain = decoded
		.replace(
			/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
			" ",
		)
		.replace(/\s+/g, " ")
		.trim();
	if (plain === "") return undefined;
	const escaped = escapeXml(plain);
	if (maxChars === undefined || escaped.length <= maxChars) return escaped;
	// Clip the plain text, not the escaped text: slicing after escapeXml could cut inside
	// &amp;/&lt;/&gt;/&quot;, leaving a bare `&` or truncated entity in the recorded reason.
	const marker = "…[clipped]";
	if (maxChars <= marker.length) return marker.slice(0, Math.max(0, maxChars));
	const budget = maxChars - marker.length;
	let head = "";
	for (const ch of plain) {
		const escapedCh = escapeXml(ch);
		if (head.length + escapedCh.length > budget) break;
		head += escapedCh;
	}
	return head + marker;
}

function nodeXml(node: ThoughtNode, correlationId?: string): string {
	const deps =
		node.dependsOn.length > 0
			? `		<DEPENDS_ON>${escapeXml(node.dependsOn.join(","))}</DEPENDS_ON>`
			: "		<DEPENDS_ON></DEPENDS_ON>";
	const corr = isCorrelationId(correlationId) ? ` corr="${correlationId}"` : "";
	return [
		`	<NODE id="${escapeXml(node.id)}"${corr} kind="${escapeXml(node.kind)}" title="${escapeXml(node.title)}"${node.degraded ? ' degraded="true"' : ""}>`,
		`		<QUESTION>${escapeXml(node.question)}</QUESTION>`,
		deps,
		`		<RATIONALE>${escapeXml(node.thinking ?? "")}</RATIONALE>`,
		`		<CONCLUSION>${escapeXml(node.conclusion ?? "")}</CONCLUSION>`,
		"	</NODE>",
	].join("\n");
}

function workflowXml(graph: ThoughtGraph): string[] {
	return [
		"	<WORKFLOW>",
		...workflowWaves(graph).map(
			(wave) =>
				`		<WAVE n="${wave.wave}" parallel="${wave.parallel}">${escapeXml(wave.ids.join(", "))}</WAVE>`,
		),
		"	</WORKFLOW>",
	];
}

export function graphToXml(graph: ThoughtGraph, correlationId?: string): string {
	return [
		"<GRAPH_OF_THOUGHT>",
		`	<GOAL>${escapeXml(graph.goal)}</GOAL>`,
		...graph.nodes.map((node) => nodeXml(node, correlationId)),
		...workflowXml(graph),
		"</GRAPH_OF_THOUGHT>",
	].join("\n");
}

const GRAPH_BLOCK_RE = /<GRAPH_OF_THOUGHT\b[\s\S]*?<\/GRAPH_OF_THOUGHT>/i;

export function injectGraphXml(
	upliftXml: string,
	graph: ThoughtGraph,
	correlationId?: string,
): string {
	const graphXml = graphToXml(graph, correlationId);
	if (GRAPH_BLOCK_RE.test(upliftXml)) {
		return upliftXml.replace(GRAPH_BLOCK_RE, () => graphXml);
	}

	const trimmed = upliftXml.trim();
	const open = trimmed.match(/^<([A-Za-z_][\w.-]*)\b([^>]*)>/);
	if (!open) return trimmed ? `${trimmed}\n${graphXml}` : graphXml;

	const tag = open[1]!;
	const closeRe = new RegExp(`</${tag}\\s*>\\s*$`, "i");
	if (!closeRe.test(trimmed)) return `${trimmed}\n${graphXml}`;
	return trimmed.replace(closeRe, () => `\n${graphXml}\n</${tag}>`);
}

export function graphSketch(graph: ThoughtGraph): string {
	return graph.nodes
		.map((node) => {
			const deps = node.dependsOn.length > 0 ? `  deps=${node.dependsOn.join(",")}` : "";
			const title = node.title.replace(/\s+/g, " ").trim();
			return `${node.id}  ${title}  ${node.kind}${deps}`;
		})
		.join("\n");
}
