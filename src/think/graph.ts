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
	// The whole reply first: a ``` inside a JSON string value is content, not a fence.
	const whole = parseJsonSpan(text);
	if (whole !== null) return whole;
	// The shortest fence, then the one running to the last ``` for a fenced graph whose strings contain ```.
	for (const fence of [/```(?:json)?\s*([\s\S]*?)```/i, /```(?:json)?\s*([\s\S]*)```/i]) {
		const fenced = text.match(fence)?.[1];
		const parsed = fenced === undefined ? null : parseJsonSpan(fenced);
		if (parsed !== null) return parsed;
	}
	return null;
}

/** The text as JSON, else its outermost brace slice; null when neither parses. */
function parseJsonSpan(text: string): unknown {
	try {
		return JSON.parse(text.trim());
	} catch {
		// reason: fall through
	}
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			return JSON.parse(text.slice(start, end + 1));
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
	}
	// Truncate from the middle: the reply's last node is its synthesis and must not be traded for another relabelled.
	if (nodes.length > maxNodes) nodes.splice(maxNodes - 1, nodes.length - maxNodes);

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
	// F-29 (round 2): bound the work on any input (forged persisted records reach this with thousands of nodes/edges): only the first 2048 nodes are levelled, and per-node dependency lists are capped in depsOf below, so a cyclic/deep forged graph fails closed in linear time instead of hanging the viewer.
	if (nodes.length > 2048) nodes = nodes.slice(0, 2048);
	// Iterative Kahn: a deep acyclic forged chain must not overflow the stack.
	const byId = new Map<string, ThoughtNode>();
	// F-27: first occurrence wins so the node emitted below is the one levelled.
	// F-31: trim ids/deps so padded forged ids (' n1 ') level against the same identity callers/views trim to.
	for (const n of nodes)
		if (typeof n?.id === "string" && n.id.trim() !== "" && !byId.has(n.id.trim()))
			byId.set(n.id.trim(), n);
	const depsOf = (node: ThoughtNode): string[] => {
		const raw = Array.isArray(node.dependsOn) ? node.dependsOn : [];
		const own = typeof node.id === "string" ? node.id.trim() : "";
		return [
			...new Set(
				raw
					.slice(0, 2048)
					.filter(
						(d) =>
							typeof d === "string" && d.trim() !== "" && d.trim() !== own && byId.has(d.trim()),
					)
					.map((d) => (d as string).trim()),
			),
		];
	};
	const indegree = new Map<string, number>();
	const children = new Map<string, string[]>();
	for (const id of byId.keys()) {
		indegree.set(id, 0);
		children.set(id, []);
	}
	for (const [key, node] of byId.entries()) {
		const deps = depsOf(node);
		indegree.set(key, deps.length);
		for (const d of deps) children.get(d)?.push(key);
	}
	const depth = new Map<string, number>([...byId.keys()].map((id) => [id, 0] as const));
	const queue = [...byId.keys()].filter((id) => indegree.get(id) === 0);
	for (let head = 0; head < queue.length; head++) {
		const id = queue[head]!;
		for (const child of children.get(id) ?? []) {
			depth.set(child, Math.max(depth.get(child) ?? 0, (depth.get(id) ?? 0) + 1));
			const next = (indegree.get(child) ?? 0) - 1;
			indegree.set(child, next);
			if (next === 0) queue.push(child);
		}
	}
	// Cycle remnants (F-28): linear continuation of Kahn. Remaining-dep
	// counts + a ready queue assign each remnant once a predecessor is
	// assigned; when stuck, break the cycle at a precomputed SCC member
	// (Kosaraju, O(V+E)) -- never rescanning/DFS per pick and never relaxing
	// to a fixpoint, so a large forged cycle stays linear. Levels are fixed
	// at assignment from already-assigned deps (the only depended-on-edge
	// violated is the cycle edge(s) into the break node), preserving the
	// downstream-after-cycle property.
	{
		let settledMax = -1;
		for (const id of byId.keys())
			if ((indegree.get(id) ?? 0) === 0) settledMax = Math.max(settledMax, depth.get(id) ?? 0);
		const floor = settledMax + 1;
		const unsettledList: string[] = [];
		const unsettled = new Set<string>();
		for (const id of byId.keys())
			if ((indegree.get(id) ?? 0) > 0) {
				unsettled.add(id);
				unsettledList.push(id);
			}
		if (unsettled.size > 0) {
			const depsById = new Map<string, string[]>();
			for (const id of unsettledList) depsById.set(id, depsOf(byId.get(id)!));
			// Kosaraju pass 1: finishing order over unsettled dep edges.
			const visited = new Set<string>();
			const finishOrder: string[] = [];
			for (const start of unsettledList) {
				if (visited.has(start)) continue;
				const stack: Array<[string, number]> = [[start, 0]];
				visited.add(start);
				while (stack.length > 0) {
					const top = stack[stack.length - 1]!;
					const deps = depsById.get(top[0])!;
					if (top[1] < deps.length) {
						const d = deps[top[1]++]!;
						if (unsettled.has(d) && !visited.has(d)) {
							visited.add(d);
							stack.push([d, 0]);
						}
					} else {
						finishOrder.push(top[0]);
						stack.pop();
					}
				}
			}
			// Kosaraju pass 2 on reversed edges (children map, restricted):
			// components of size > 1 are exactly the cycle members.
			const inBigScc = new Set<string>();
			const assignedScc = new Set<string>();
			for (let i = finishOrder.length - 1; i >= 0; i--) {
				const start = finishOrder[i]!;
				if (assignedScc.has(start)) continue;
				const comp: string[] = [];
				const stack = [start];
				assignedScc.add(start);
				while (stack.length > 0) {
					const cur = stack.pop()!;
					comp.push(cur);
					for (const child of children.get(cur) ?? [])
						if (unsettled.has(child) && !assignedScc.has(child)) {
							assignedScc.add(child);
							stack.push(child);
						}
				}
				if (comp.length > 1) for (const id of comp) inBigScc.add(id);
			}
			const cycleMembers = unsettledList.filter((id) => inBigScc.has(id));
			const assigned = new Set<string>();
			for (const id of byId.keys()) if (!unsettled.has(id)) assigned.add(id);
			const remaining = new Map<string, number>();
			const ready: string[] = [];
			for (const id of unsettledList) {
				const rem = (depsById.get(id) ?? []).filter((d) => unsettled.has(d)).length;
				remaining.set(id, rem);
				if (rem === 0) ready.push(id);
			}
			let cyclePtr = 0;
			let fallbackPtr = 0;
			const assign = (id: string): void => {
				let level = 0;
				let hasAssignedDep = false;
				for (const d of depsById.get(id) ?? [])
					if (assigned.has(d)) {
						hasAssignedDep = true;
						level = Math.max(level, (depth.get(d) ?? 0) + 1);
					}
				if (!hasAssignedDep) level = floor;
				depth.set(id, level);
				assigned.add(id);
				unsettled.delete(id);
				for (const child of children.get(id) ?? []) {
					if (!unsettled.has(child)) continue;
					const next = (remaining.get(child) ?? 1) - 1;
					remaining.set(child, next);
					if (next === 0) ready.push(child);
				}
			};
			for (let head = 0; head < ready.length || unsettled.size > 0; ) {
				if (head < ready.length) {
					const id = ready[head++]!;
					if (unsettled.has(id)) assign(id);
					continue;
				}
				// Stuck: only a cycle remains. Break at the next unassigned
				// SCC member in input order (amortised O(V) over all breaks).
				let pick: string | undefined;
				while (cyclePtr < cycleMembers.length) {
					const cand = cycleMembers[cyclePtr++]!;
					if (unsettled.has(cand)) {
						pick = cand;
						break;
					}
				}
				while (pick === undefined && fallbackPtr < unsettledList.length) {
					const cand = unsettledList[fallbackPtr++]!;
					if (unsettled.has(cand)) pick = cand;
				}
				if (pick === undefined) break;
				assign(pick);
			}
		}
	}
	const levels: ThoughtNode[][] = [];
	// F-32: emit only the first string-id occurrence per id (the node that
	// was levelled); duplicate-id and non-string-id entries are dropped
	// instead of collapsing into wave 0 and inflating wave/accounting
	// counts, matching promptAccounting's first-wins dedupe by id.
	const emitted = new Set<string>();
	for (const node of nodes) {
		if (!node || typeof node !== "object" || typeof node.id !== "string" || node.id.trim() === "")
			continue;
		const key = node.id.trim();
		if (emitted.has(key) || !depth.has(key)) continue;
		emitted.add(key);
		const d = depth.get(key) ?? 0;
		(levels[d] ??= []).push(node);
	}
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

/**
 * Whether sticky `re` matches the sentence with its spaces removed, starting where a token starts: spelled-out steering
 * ("s e l e c t 2", "sel ect two") is caught, "because two" (a mid-word "use two") is not.
 */
export function matchesSqueezed(normalised: string, re: RegExp): boolean {
	const squeezed = normalised.replace(/\s+/g, "");
	let start = 0;
	for (const token of normalised.split(/\s+/)) {
		re.lastIndex = start;
		if (re.test(squeezed)) return true;
		start += token.length;
	}
	return false;
}

/** Reads a selector completion: the 1-based <selected> index as 0-based, or undefined when absent, non-numeric, or out of range. */
/** Reads a selector completion with its reason: the 1-based <selected> index as 0-based plus the <reason> text, or undefined when the index is absent, non-numeric, or out of range. */
export function parseSelectionReply(
	xml: string,
	branchCountOrPresentedIndices: number | readonly number[],
): { selected: number; reason: string } | undefined {
	// F-25: strict reply shape -- the whole reply must be one <selection> block
	// holding only <selected> and a non-empty <reason>. Loose tag extraction
	// let parroted prose around a stray index validate as a verdict.
	// One code fence wrapping the whole reply is transport framing, not prose.
	const match = xml
		.trim()
		.replace(/^```(?:xml)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, "$1")
		.trim()
		.match(
			/^<selection>\s*<selected>(\d+)<\/selected>\s*<reason>([\s\S]*?)<\/reason>\s*<\/selection>$/,
		);
	if (!match) return undefined;
	const reason = match[2]!.trim();
	if (!reason) return undefined;
	const value = Number(match[1]);
	// Presented indices are allocated branch indexes (gaps allowed); the
	// reply names one of those index attributes, mapped back to its position.
	if (typeof branchCountOrPresentedIndices === "number") {
		if (branchCountOrPresentedIndices <= 0) return undefined;
		return value >= 1 && value <= branchCountOrPresentedIndices
			? { selected: value - 1, reason }
			: undefined;
	}
	if (!Array.isArray(branchCountOrPresentedIndices)) return undefined;
	const at = branchCountOrPresentedIndices.indexOf(value);
	if (at === -1) return undefined;
	return { selected: at, reason };
}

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
	// Forged persisted records can carry non-string fields, and escapeXml's
	// .replace would throw on them, so a non-string renders as "".
	const str = (v: unknown): string => (typeof v === "string" ? v : "");
	return [
		`	<NODE id="${escapeXml(str(node.id))}"${corr} kind="${escapeXml(str(node.kind))}" title="${escapeXml(str(node.title))}"${node.degraded ? ' degraded="true"' : ""}>`,
		`		<QUESTION>${escapeXml(str(node.question))}</QUESTION>`,
		deps,
		`		<RATIONALE>${escapeXml(str(node.thinking))}</RATIONALE>`,
		`		<CONCLUSION>${escapeXml(str(node.conclusion))}</CONCLUSION>`,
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
	// Planner text renders exactly as recorded (XML-escaped only): steering is part of the plan.
	const goalText = typeof graph.goal === "string" ? graph.goal : "";
	return [
		"<GRAPH_OF_THOUGHT>",
		`	<GOAL>${escapeXml(goalText)}</GOAL>`,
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
