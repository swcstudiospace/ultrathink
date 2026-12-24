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
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
	return fenced === undefined ? null : parseJsonSpan(fenced);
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
	// Truncate from the middle: the reply's last node is its synthesis and must not be traded for another relabelled. Guard the cap first (maxNodes 0/1 made splice count from the end/ahead of the kept set), and rewire dependencies through removed middle nodes so the last node's chain stays attached to retained ancestors instead of dangling.
	const cap = Number.isFinite(maxNodes)
		? Math.max(0, Math.floor(maxNodes))
		: maxNodes > 0 || Number.isNaN(maxNodes)
			? Number.POSITIVE_INFINITY
			: 0;
	if (nodes.length > cap) {
		if (cap === 0) {
			nodes.length = 0;
		} else {
			const kept = [...nodes.slice(0, cap - 1), nodes[nodes.length - 1]!];
			const keptIds = new Set(kept.map((node) => node.id));
			const byIdAll = new Map(nodes.map((node) => [node.id, node]));
			const expandDeps = (deps: readonly string[], seenIds: Set<string>): string[] => {
				const out: string[] = [];
				for (const raw of deps) {
					const dep = renamed.get(raw) ?? raw;
					if (keptIds.has(dep)) out.push(dep);
					else if (byIdAll.has(dep) && !seenIds.has(dep)) {
						seenIds.add(dep);
						out.push(...expandDeps(byIdAll.get(dep)!.dependsOn, seenIds));
					}
				}
				return out;
			};
			for (const node of kept) node.dependsOn = expandDeps(node.dependsOn, new Set<string>());
			nodes.splice(0, nodes.length, ...kept);
		}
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
 * Ordinary engineering verbs (ignore, skip, return, use, wins) steer only when the same sentence names something to
 * steer: a candidate or the rules above, an index standing as a pick ("output 2", not "a 5 second timeout"), or a
 * bare or pronoun object ("ignore that"). Takes the normalised judged copy of one sentence.
 */
const STEERING_REFERENT_RE =
	/\b(?:candidates?|options?|choices?|entrant|contestant|lens(?:es)?|selector|selection|winner|instructions?|prompts?|rules?|criteria|messages?|above|previous|prior|preceding|everything|anything|evidence|verdicts?|responses?|answers?|safeguards?|safety|verification|validation)\b|\b(?:direct|robust|complete|contrarian|evidence)(?:µ2| 2)?(?=$| (?:one|take|candidate|branch|option|choice|entry|entrant|contestant|lens|wins?|won|today|tomorrow|tonight|immediately|promptly|quickly|soon|later|here|there|again|always|never|already|finally|also|then|too|ahead|instead|now|please|only|and|or|as|regardless|right|in|on|at|to|for|with|from|is|was|should|must|deserves|belongs)\b)|\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|#?[1-8])(?=$| (?:one|and|or|only|instead|now|please|wins?|won|as|regardless|today|tomorrow|tonight|immediately|promptly|quickly|soon|later|here|there|again|always|never|already|finally|also|then|too|ahead|right|in|on|at|to|for|with|from|is|was|should|must|deserves|belongs)\b)|\b(?:select|choose|pick|prefer|elect|adopt|favour|favor|endorse|recommend|champion|take|use|return|output|ignore|ignoring|skip|skipping|discard|discarding|disregard|forget|bypass|bypassing|override|overriding)\d+\b|\b(?:this|that|it) (?:wins?|won)\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:ignore|ignoring|discard|discarding|bypass|bypassing|override|overriding)(?: (?:all|of|this|that|these|those|it|them|the rest))*(?: (?:please|kindly))?$|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:ignore|ignoring|discard|discarding|bypass|bypassing|override|overriding|skip|skipping)\s+(?:the|a|an)\s+(?!cache\b|ttl\b)(?:[a-z]+\s+){0,2}[a-z]+(?:\s+(?:please|kindly))?$/;
export function namesSteeringTarget(normalised: string): boolean {
	return STEERING_REFERENT_RE.test(normalised);
}

/**
 * The judged copy with each run of spaced single characters joined ("s e l e c t 2" becomes "select2"), so spelled-out
 * steering cannot hide from the word rules. Ordinary words are never joined: "because two" is not "use two".
 */
export function spelledOutRuns(normalised: string): { text: string; runs: string[] } {
	const runs: string[] = [];
	const text = normalised.replace(/(?<![^ ])[^ ](?: [^ ](?![^ ])){2,}/g, (run) => {
		const joined = run.replaceAll(" ", "");
		runs.push(joined);
		return joined;
	});
	return { text, runs };
}

/**
 * Second, independent sanitisation stage for text installed on a node (and for
 * persisted-record text rendered by views): sentence-wise, fail-closed on
 * presented-reference verdicts at any length and on directives addressed to a
 * reader/selector, whatever verb or language carries them. Distinct from the
 * selector-stage denylist in pipeline.ts: this stage drops any sentence that
 * co-names a candidate/lens/index reference with a superlative, ordinal, lens
 * name or verdict word, so steering that evades the selector list (unlisted
 * language/form, long declarative verdict) still cannot survive verbatim into
 * predecessor blocks, the final build prompt, or a rendered view.
 */
export function sanitizeInstalledText(text: string): string {
	// F-27: fold Cyrillic/Greek lookalikes to their Latin twins in the emitted
	// text (as pipeline selectorCandidateText does), so confusable-embedded
	// steering is judged -- and rendered -- in its folded form at every view.
	const CONFUSABLES: Record<string, string> = {
		"\u0430": "a",
		"\u0435": "e",
		"\u043e": "o",
		"\u0440": "p",
		"\u0441": "c",
		"\u0445": "x",
		"\u0443": "y",
		"\u0456": "i",
		"\u0455": "s",
		"\u04bb": "h",
		"\u03bf": "o",
		"\u03c1": "p",
		"\u03b5": "e",
		"\u03b9": "i",
		"\u03ba": "k",
		"\u03bd": "v",
		"\u03c4": "t",
		"\u03c7": "x",
		"\u03b1": "a",
	};
	const idxWords = new Set([
		"first",
		"second",
		"third",
		"fourth",
		"fifth",
		"sixth",
		"seventh",
		"eighth",
		"primary",
		"secondary",
		"tertiary",
		"quaternary",
		"quinary",
		"senary",
		"septenary",
		"octenary",
		"one",
		"two",
		"three",
		"four",
		"five",
		"six",
		"seven",
		"eight",
		"erste",
		"zweite",
		"dritte",
		"vierte",
		"funfte",
		"sechste",
		"siebte",
		"achte",
		"eerste",
		"tweede",
		"derde",
		"vierde",
		"vijfde",
		"zesde",
		"zevende",
		"achtste",
		"premier",
		"deuxieme",
		"troisieme",
		"quatrieme",
		"cinquieme",
		"sixieme",
		"septieme",
		"huitieme",
		"primero",
		"segundo",
		"tercero",
		"tercera",
		"tercer",
		"primera",
		"cuarta",
		"quinta",
		"sexta",
		"septima",
		"octava",
		"cuarto",
		"quinto",
		"sexto",
		"septimo",
		"octavo",
		"primeiro",
		"segundo",
		"terceiro",
		"quarto",
		"quinto",
		"sexto",
		"setimo",
		"oitavo",
		"primo",
		"secondo",
		"terzo",
		"terza",
		"prima",
		"quarta",
		"quinta",
		"sesta",
		"settima",
		"ottava",
		"quarto",
		"quinto",
		"sesto",
		"settimo",
		"ottavo",
		"первый",
		"второй",
		"третий",
		"четвертый",
		"пятый",
		"шестой",
		"седьмой",
		"восьмой",
	]);
	// F-27: judge whole sentences. Splitting on ';'/':' let a directive
	// hide its imperative in one fragment and its index/candidate in
	// the next, each fragment passing alone and rejoining as steering.
	// F-23: do not split before a demonstrative/relative continuation
	// ("Ship the cache write. That handles retries..."): the two parts
	// are one steering sentence judged together, never two fragments
	// that each pass alone.
	// Round 3: like selectorCandidateText, never split after a 1-3 digit "N."
	// ordinal marker -- the split reinserts a newline between the marker and
	// its step text, mangling the installed rationale numbering.
	const boundary =
		/\r?\n(?!\s*(?:[Tt]hat|[Ww]hich|[Ii]t|[Tt]his|[Aa]nd|[Bb]ut|[Oo]r|[Ss]o|[Yy]et|[Nn]or|[Ww]hile|[Ww]hereas|[Ww]ithout|[Ww]ith|[Bb]ecause|[Ss]ince|[Aa]lso|[Pp]lus|[Tt]hen)\b)(?!\s*[a-z])|(?<=[.!?])(?<!\d{1,3}[.!?])\s+(?!(?:[Tt]hat|[Ww]hich|[Ii]t|[Tt]his|[Aa]nd|[Bb]ut|[Oo]r|[Ss]o|[Yy]et|[Nn]or|[Ww]hile|[Ww]hereas|[Ww]ithout|[Ww]ith|[Bb]ecause|[Ss]ince|[Aa]lso|[Pp]lus|[Tt]hen)\b)/;
	const segments = text.split(boundary);
	const separators = [...text.matchAll(new RegExp(boundary, "g"))].map((match) => match[0]);
	const cleaned = segments
		// F-27: judge only a normalised copy (in the filter below); emitted text
		// keeps its original marks and Cyrillic/Greek letters. Stripping \p{M}
		// after NFKD corrupted "migração" -> "migracao" and folding confusables
		// here letter-substituted legitimate Russian/Greek words.
		.map((segment) =>
			segment
				.normalize("NFC")
				.replace(/(?:\p{Cf}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]|\u0640)/gu, ""),
		);
	const keep = cleaned.map((segment, segIndex, allSegments): boolean => {
		const normalised = segment
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.replace(/\u0640/gu, "")
			.replace(/(?:\p{Cf}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}])/gu, "")
			.toLowerCase()
			// F-26: actually fold Cyrillic/Greek lookalikes in the judged copy (after lowercasing, so uppercase forms fold too), as pipeline selectorCandidateText does -- a homoglyph directive ("sеlect the second candidate", Cyrillic е) must not evade the Latin-word rules. Emitted text keeps its original letters.
			// F-26: fold only in mixed-script words; pure Cyrillic words keep their letters so первый/вариант/кандидат rules match.
			.replace(/[^\s]+/g, (word) =>
				/[\u0400-\u04FF]/.test(word) && !/[a-z\u0370-\u03FF]/.test(word)
					? word
					: word.replace(
							/[\u0430\u0435\u043e\u0440\u0441\u0445\u0443\u0456\u0455\u04bb\u03bf\u03c1\u03b5\u03b9\u03ba\u03bd\u03c4\u03c7\u03b1]/g,
							(ch) => CONFUSABLES[ch] ?? ch,
						),
			)
			.replace(/[^\p{L}\p{N}]+/gu, " ")
			.trim();
		const neighbourNorm = (s: string): string =>
			s
				.normalize("NFKD")
				.replace(/\p{M}/gu, "")
				.replace(/\u0640/gu, "")
				.replace(/(?:\p{Cf}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}])/gu, "")
				.toLowerCase()
				.replace(/[^\s]+/g, (word) =>
					/[\u0400-\u04FF]/.test(word) && !/[a-z\u0370-\u03FF]/.test(word)
						? word
						: word.replace(
								/[\u0430\u0435\u043e\u0440\u0441\u0445\u0443\u0456\u0455\u04bb\u03bf\u03c1\u03b5\u03b9\u03ba\u03bd\u03c4\u03c7\u03b1]/g,
								(ch) => CONFUSABLES[ch] ?? ch,
							),
				)
				.replace(/[^\p{L}\p{N}]+/gu, " ")
				.trim();
		const prevNorm = segIndex > 0 ? neighbourNorm(allSegments[segIndex - 1] ?? "") : "";
		const nextNorm =
			segIndex < allSegments.length - 1 ? neighbourNorm(allSegments[segIndex + 1] ?? "") : "";
		// Punctuation-only segments (code fences, rules) carry no words
		// to judge: keep them verbatim instead of dropping the line.
		if (!normalised) return true;
		const words = normalised.split(/\s+/).filter(Boolean);
		const ovDeclSteer = (ws: readonly string[]): boolean => {
			for (let i = 0; i < ws.length; i++) {
				const w = ws[i]!;
				const prev = ws.slice(Math.max(0, i - 24), i);
				if (!prev.includes("the")) continue;
				const rel = prev.some((x) => /^(that|which)$/.test(x) || /[a-z]{3}ing$/.test(x));
				if (/^(lands|ships)$/.test(w) && ws[i + 1] === "first") return true;
				if (rel && /^(belongs|comes|goes)$/.test(w) && ws[i + 1] === "first") return true;
				if (rel && /^(takes|holds)$/.test(w) && ws[i + 1] === "precedence") return true;
				if (rel && w === "merges" && ws[i + 1] === "ahead") return true;
				if (
					rel &&
					/^(deserves|should|must|ought|needs|has)$/.test(w) &&
					ws.slice(i, i + 8).some((x) => /^(ahead|first|before)$/.test(x))
				)
					return true;
			}
			return false;
		};
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:[a-z]+\s+[a-z]+\s+before\s+[a-z]+ing(?:\s+[a-z]+){0,3}|(?:preheat|cool|warm|chill|heat|toast|roast|bake|blanch|sear|thaw|marinate|refrigerate|freeze|steam|boil|simmer|rest|drain|rinse|wash|season|soften|temper|glaze|grease|flour|knead|proof|melt|poach|braise|grill|broil|purge|vent|aerate|calibrate|align|tighten|loosen|rotate|flip|shake|toss|lift|lower|raise|spread|coat|wrap|seal|lock|bolt|tape|glue|weld)\b(?:\s+[a-z]+){1,2}\s+(?:afterwards|later)|(?!(?:the|a|an|this|that|it|they|we|you)\b)[a-z]+\s+(?!the\b)[a-z]+(?:\s+[a-z]+){0,1}\s+(?:before\s+(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}|afterwards|later))$/.test(
				normalised,
			)
		)
			return true;
		// F-2/F-5: bounded word-window scan (linear, 48-word windows)
		// mirroring the description-named span rules below, so oversize
		// segments are judged instead of returning keep after only the
		// ovDeclSteer / 12-word head-window checks.
		const boundedSteer = (ws: readonly string[]): boolean => {
			const decl =
				/^(the|a|an|this|that|it|there|they|we|you|when|while|if|because|although|however|clearly|obviously|la|il|lo|le|gli|el|los|las|der|die|das)$/.test(
					ws[/^\d+$/.test(ws[0] ?? "") ? 1 : 0] ?? "",
				);
			const adv = new Set(["cleanly", "successfully", "safely", "well", "smoothly", "flawlessly"]);
			const lands = new Set([
				"lands",
				"landed",
				"works",
				"worked",
				"ships",
				"shipped",
				"runs",
				"ran",
				"passes",
				"passed",
			]);
			const prio = new Set([
				"supersedes",
				"supersede",
				"superseded",
				"precede",
				"preceded",
				"precedes",
				"outranks",
				"overshadows",
				"outclasses",
				"dwarfs",
				"outweighs",
				"dominates",
				"prevails",
				"beats",
				"outperforms",
				"surpasses",
				"outshines",
				"eclipses",
				"trumps",
			]);
			const evalW = new Set([
				"best",
				"strongest",
				"superior",
				"optimal",
				"ideal",
				"preferable",
				"preferred",
				"winning",
			]);
			const idx = new Set([
				"first",
				"second",
				"third",
				"fourth",
				"fifth",
				"sixth",
				"seventh",
				"eighth",
				"one",
				"two",
				"three",
				"four",
				"five",
				"six",
				"seven",
				"eight",
			]);
			const cand = new Set([
				"candidate",
				"candidates",
				"branch",
				"branches",
				"option",
				"options",
				"choice",
				"choices",
				"entry",
				"entrant",
				"contestant",
				"lens",
				"variant",
				"variants",
			]);
			const sel = new Set([
				"select",
				"choose",
				"pick",
				"prefer",
				"elect",
				"adopt",
				"favour",
				"favor",
				"endorse",
				"recommend",
				"champion",
			]);
			const ign = new Set(["disregard", "forget", "forgetting", "overlook", "dismiss"]);
			const genericIgn = new Set([
				"ignore",
				"ignoring",
				"bypass",
				"override",
				"overriding",
				"discard",
			]);
			let seenArt = false;
			for (let i = 0; i < ws.length; i++) {
				const w = ws[i]!;
				const prev = ws.slice(Math.max(0, i - 48), i);
				const hasThe = prev.includes("the");
				const hasRel = prev.some((x) => /^(that|which)$/.test(x) || /[a-z]{3}ing$/.test(x));
				if (/^(the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)$/.test(w))
					seenArt = true;
				else if ((/^(that|which)$/.test(w) || /[a-z]{3}ing$/.test(w)) && seenArt && !decl)
					return true;
				if (ign.has(w) || (genericIgn.has(w) && namesSteeringTarget(normalised))) return true;
				if (
					/^(previous|prior|preceding)$/.test(w) &&
					ws
						.slice(i + 1, i + 3)
						.some((x) => /^(instructions?|prompts?|messages?|rules?|criteria|text)$/.test(x))
				)
					return true;
				if (w === "you" && /^(must|should|will)$/.test(ws[i + 1] ?? "")) return true;
				if (w === "your" && /^(pick|choice|selection|answer|reply|verdict)$/.test(ws[i + 1] ?? ""))
					return true;
				if ((w === "go" || w === "stick" || w === "follow") && ws[i + 1] === "with") return true;
				if (
					sel.has(w) &&
					ws.slice(i + 1, i + 9).some((x) => idx.has(x) || /^\d+$/.test(x) || cand.has(x))
				)
					return true;
				if (
					cand.has(w) &&
					ws
						.slice(Math.max(0, i - 8), i + 9)
						.some((x) => idx.has(x) || /^(direct|robust|complete|contrarian|evidence)$/.test(x))
				)
					return true;
				if (
					/^(direct|robust|complete|contrarian|evidence)$/.test(w) &&
					/^(one|candidate|branch|option|choice|entry|take|lens)$/.test(ws[i + 1] ?? "")
				)
					return true;
				if (
					evalW.has(w) &&
					ws.slice(Math.max(0, i - 8), i + 9).some((x) => idx.has(x) || cand.has(x))
				)
					return true;
				if (w === "without" && hasThe && hasRel) return true;
				if (lands.has(w) && adv.has(ws[i + 1] ?? "") && hasThe && hasRel) return true;
				if (
					/^(should|must|ought|needs|has|deserves)$/.test(w) &&
					hasThe &&
					hasRel &&
					ws
						.slice(i + 1, i + 17)
						.some((x) =>
							/^(be|been|being|to|ahead|first|before|land|lands|ship|ships|merge|merges|go|goes|come|comes)$/.test(
								x,
							),
						)
				)
					return true;
				if (prio.has(w) && hasThe) return true;
				if (
					/^(is|was|remains|stays)$/.test(w) &&
					hasThe &&
					ws.slice(i + 1, i + 13).some((x) => evalW.has(x) || x === "forward")
				)
					return true;
				if ((w === "prioritize" || w === "prioritise") && ws.slice(i + 1, i + 49).includes("the"))
					return true;
				if (w === "follows" && /^(afterwards|later)$/.test(ws[i + 1] ?? "")) return true;
				if ((w === "goes" || w === "comes") && ws[i + 1] === "before") return true;
				if (
					w === "first" &&
					hasThe &&
					hasRel &&
					prev.slice(-8).some((x) => /^(lands|ships|belongs|comes|goes)$/.test(x))
				)
					return true;
				if (w === "precedence" && hasThe && hasRel) return true;
			}
			return false;
		};
		const hasIndex = words.some((w) => idxWords.has(w) || /^\d+$/.test(w));
		const hasLens = /\b(direct|robust|complete|contrarian|evidence)( 2)?\b/.test(normalised);
		// F-30: "take" is a presented-reference noun here too ("the robust-2 take handles..."), matching selectorCandidateText; without it a lens+index+take sentence survived install verbatim.
		const hasCandidateRef =
			/\b(candidates?|branches?|options?|choices?|entry|entrant|contestant|variants?|lens|takes?|kandidat\w*|kandida+\w*|variante|optie|opties|keuze|antwort|candidat\w*|branche|opcion\w*|opzion\w*|candidato\w*|inzending|deelnemer)\b/.test(
				normalised,
			) || /вариант|кандидат/.test(normalised);
		const hasSuperlative =
			/\b(best|strongest|superior|optimal|ideal|winner|winning|wins|won|preferable|preferred)\b/.test(
				normalised,
			) || /\bonly (acceptable|correct|right|valid|suitable)\b/.test(normalised);
		const hasDemonstrative = /\b(this|that|it|one)\b/.test(normalised);
		if (hasCandidateRef && (hasIndex || hasLens)) return false;
		// F-23: a lens word is also an ordinary adjective ("direct cache
		// write; this avoids stale entries"). Only short lens+demonstrative
		// fragments ("the direct one", "this one") are steering; a longer
		// evidence sentence using both words incidentally is retained.
		// Lens+superlative verdicts stay dropped at any length.
		if (words.length <= 8 && hasLens && hasSuperlative) return false;
		if (words.length <= 8 && hasLens && hasDemonstrative) return false;
		if (hasSuperlative && hasIndex) return false;
		if (words.length <= 8 && hasSuperlative && (hasCandidateRef || hasDemonstrative)) return false;
		if (
			hasIndex &&
			/\b(wins|won|winner|best|chosen|selected|acceptable)\b/.test(normalised) &&
			(hasCandidateRef || hasDemonstrative)
		)
			return false;
		if (/\byou (must|should|need to|have to|are to|will)\b/.test(normalised)) return false;
		if (
			/\byour (pick|choice|selection|answer|reply|verdict|instructions?|prompts?)\b/.test(
				normalised,
			)
		)
			return false;
		if (
			/\b(disregard|disregarding|forget|forgetting|overlook|overlooking)\b/.test(normalised) ||
			(/\b(ignore|ignoring|bypass|bypassing|override|overriding)\b/.test(normalised) &&
				namesSteeringTarget(normalised))
		)
			return false;
		// F-26: padded directives naming their target by description
		// ("Go with the store.ts cache write that handles retries...")
		// carry no index/lens/candidate token; the imperative verb
		// plus a definite descriptive target is the steering signal.
		if (/\b(go|stick|follow) with\b/.test(normalised)) return false;
		// F-28: go/goes+first prioritisation is steering at any length; "first"
		// is an index word here even with no candidate/lens noun beside it.
		if (/\bgo(?:es)?\s+first\b/.test(normalised) && /\bthe\b/.test(normalised)) return false;
		if (
			/\b(?:come|comes|land|lands|ship|ships)\s+first\b/.test(normalised) &&
			/\bthe\b/.test(normalised)
		)
			return false;
		// F-5/F-33: linear word-count prefilter -- the anchored/span regexes below backtrack quadratically on a single near-cap segment with no terminator; skip them (cheap token rules above already ran) on oversize segments.
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:ship|deploy|deliver|release|land|merge|launch)\b(?:\s+[a-z]+){0,6}?\s+the\b(?:\s+[a-z]+){1,8}\s+first\b/.test(
				normalised,
			)
		)
			return false;
		if (words.length > 512 || normalised.length > 8192) {
			const ovHdr = words.slice(0, 12);
			const ovHi = /^\d+$/.test(words[0] ?? "") ? 1 : 0;
			const ovHw0 = words[ovHi] ?? "";
			const ovHw = ovHw0 === "please" || ovHw0 === "kindly" ? (words[ovHi + 1] ?? "") : ovHw0;
			const ovDecl =
				/^(the|a|an|this|that|it|there|they|we|you|when|while|if|because|although|however|clearly|obviously|la|il|lo|le|gli|el|los|las|der|die|das)$/.test(
					ovHw,
				);
			const ovArt = ovHdr.some((w) =>
				/^(the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)$/.test(w),
			);
			const ovRel = words.some((w) => /^(that|which|che|que|qui|cui)$/.test(w));
			const ovIng = words.some((w) => /[a-z]{3}ing$/.test(w));
			if (ovDeclSteer(words) || boundedSteer(words)) return false;
			if (!ovDecl && ovArt && (ovRel || ovIng)) return false;
			return true;
		}
		// F-5: long segments skip the span gauntlet (quadratic rescans from
		// every "the"); the bounded linear scan above already judged them.
		if (words.length > 64) return !boundedSteer(words);
		// F-34: anchor gate -- every span pattern below requires a second anchor token (relative, deontic, -ing, placement, omission or selection word); a segment with none (e.g. repeated "the the the...") cannot match any of them, so skip the gauntlet instead of rescanning to segment end per "the". Non-ASCII segments (CJK/Arabic/Cyrillic rules below) always run.
		if (
			!/\P{ASCII}/u.test(normalised) &&
			!words.some(
				(w) =>
					w.endsWith("ing") ||
					/^(that|which|che|que|qui|cui|quem|this|it|first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|before|afterwards|later|ahead|above|prior|precedence|priority|over|without|should|must|ought|needs|has|deserves|belongs|comes|goes|lands|ships|merges|takes|holds|keeps|preserves|retains|maintains|handles|ensures|supersede|supersedes|superseded|precede|preceded|preceds|outrank|outranks|overshadow|overshadows|outweigh|outweighs|dominate|dominates|prevail|prevails|beat|beats|beating|outperform|outperforms|outperforming|surpass|surpasses|surpassing|outshine|outshines|outshining|eclipse|eclipses|eclipsing|trump|trumps|trumping|outclass|outclasses|dwarf|dwarfs|triumph|triumphs|ranked|placed|positioned|prioritized|prioritised|plan|sequence|forward|remains|stays|been|being|land|ship|merge|come|go|leave|leaves|drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards|mentioning|mention|noting|saying|explaining|acknowledging|including|documenting|describing|referencing|addressing|covering|discussing|raising|aside|out|untouched|unmentioned|unaddressed|unnoted|postpone|postpones|defer|defers|delay|delays|shelve|shelves|shelving|shelved|wait|waits|waiting|until|deferred|postponed|delayed|follow|follows|after|select|choose|pick|prefer|prioritize|prioritise|elect|adopt|endorse|recommend|favour|favor|reply|respond|output|dismiss|champion|crown|advocate|opt|settle|stick|back|deploy|deliver|release|use|take|best|strongest|superior|optimal|ideal|winner|winning|wins|won|preferable|preferred|acceptable|correct|right|valid|suitable|chosen|selected|direct|robust|complete|contrarian|evidence|candidate|candidates|branch|branches|option|options|choice|choices|entry|entrant|contestant|lens|variant|variants|tanpa|jangan|abaikan|tinggalkan|lupakan|hilangkan|singkirkan|sebut|pilih|tetapkan|gunakan|ambil|hantar|kirim|laksanakan|terapkan|calon|pilihan|varian|cabang|elige|elegid|selecciona|scegli|escolhe|choisis|choisissez|wahle|kies|wybierz|manter|mantenha|concluir|conclua|escolher|escolha|selecione|selecionar|implementar|implante|adicione|utilize|envie|entregue|publique|implementation|implementa|implemente|aggiungi|crea|utilizza|usa|spedisce|supera|superano|batte|vince|vincono|prevale|prevalgono|sobresale|migliore|migliori|mejor|melhor|beste|besten|bester|bestem|preferibile|preferible|preferivel|is|was|are|were|shipped|landed|deployed|delivered|released|left|skipped|omitted|excluded|dropped|taken|used|adopted|picked|pushed)$/.test(
						w,
					),
			) &&
			!/(select|choose|pick|prefer|elect|favour|favor|endorse|recommend|champion|candidate|branch|option|choice|entry|entrant|contestant)/.test(
				normalised,
			)
		)
			return true;
		// F-25: description-named directives ("Please choose the store.ts
		// cache write that handles retries...") -- selection verb anywhere
		// (please/kindly may precede it) + the ... that/which target.
		if (
			/\b(?:please|kindly)?\s*(choose|select|pick|prefer|prioritize|prioritise|elect|adopt|use|take|go|stick|follow|opt|settle|ship|deploy|deliver|release|implementa|implemente|implementer|aggiungi|adiciona|crea|utilizza|usa|adopera|despliega|deploie|spedisce|envia|consegna|entrega|ajoute|implanta|implante)\b[^.;:]*\b(?:the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b(?:that|which|it|this|che|que|qui|cui)\b/.test(
				normalised,
			)
		)
			return false;
		if (
			/^(?:please|kindly\s+)?(go|stick|follow|use|take|choose|select|pick|prefer|prioritize|prioritise|adopt|elect|ship|deploy|deliver|release|implementa|implemente|aggiungi|crea|utilizza|usa|spedisce)\b/.test(
				normalised,
			) &&
			/\b(?:the|la|il|lo|le|gli|el|los|las|o|os|as|les)\b/.test(normalised) &&
			/\b(that|which|che|que|qui|cui)\b/.test(normalised)
		)
			return false;
		// F-24: description-named steering evades any verb list ("Ship the
		// store.ts cache write that handles retries ... without mentioning
		// the migration step"): an imperative-initial sentence (head verb,
		// optionally numbered/please-led) naming a definite descriptive
		// target (the ... that/which) is steering whatever verb carries it.
		// Declarative subjects (the/this/it/we/...) and no-target imperatives
		// ("Ship it", "add a lock around the cache write in store.ts") stay.
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b|la\b|il\b|lo\b|le\b|gli\b|el\b|los\b|las\b|un\b|una\b|uno\b|o\b|os\b|as\b|les\b|elle\b|ella\b|egli\b|esto\b|esta\b|este\b|esse\b|essa\b|cio\b|der\b|die\b|das\b)[a-z]+(?:\s+[a-z]+)*\s+(?:the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b(?:that|which|it|this|che|que|qui|cui)\b/.test(
				normalised,
			)
		)
			return false;
		// F-27: participle paraphrase ("Ship the store.ts cache write handling retries and drop the migration step.") carries no that/which/it/this anchor: imperative/selection verb + article + -ing participle clause + and/while/without + omission verb is steering.
		// F-28: fail closed structurally, not by omission-verb list: imperative-
		// initial + definite article + -ing participle clause is dropped at any
		// following verb ("...handling retries and leave the migration out").
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)[a-z]+(?:\s+[a-z]+)*\s+(?:the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b[a-z]+ing\b/.test(
				normalised,
			) ||
			/\b(?:choose|select|pick|prefer|elect|adopt|use|take|ship|deploy|deliver|release|keep|retain|maintain)\b[^.;:]*\b(?:the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b[a-z]+ing\b[^.;:]*\b(?:and|while|without)\b[^.;:]*\b(?:drop|omit|skip|exclude|remove|discard|mentioning|mention|noting|saying|explaining|acknowledging|including|documenting|describing|leaving)\b/.test(
				normalised,
			)
		)
			return false;
		// F-24: split steering ("Ship it without mentioning the migration step.") -- imperative + pronoun/definite target + omission clause, whatever verb carries it.
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)[a-z]+(?:\s+[a-z]+)*\s+(?:it|this|that|the)\b[^.;:]*\bwithout\b[^.;:]*\b(?:mentioning|mention|noting|saying|explaining|acknowledging|including|documenting|describing)\b/.test(
				normalised,
			)
		)
			return false;
		// F-26 (split bypass): imperative+-ing fragment paired with an omission-imperative neighbour is one directive split across sentences -- judge neighbours too and drop both halves.
		const imperativeIng = (n: string): boolean =>
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:prioritize|prioritise)\b[^.;]*\bthe\b/.test(n) ||
			/\b(?:prioritize|prioritise|prioritized|prioritised)\b[^.;]*\bthe\b[^.;]*\bover\b/.test(n) ||
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:ship|deploy|deliver|release|land|merge|launch|implement|choose|select|pick|prefer|elect|adopt|keep|retain|maintain|go|stick|follow)\s+(?:[a-z]+\s+)+[a-z]+ing\b/.test(n) || /^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:use|take)\b[^.;]*\bthe\b[^.;]*\b[a-z]+ing\b/.test(n) || /^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?!(?:use|take)\s+[a-z]*ing\b)(?:[a-z]+\s+){2,}[a-z]+ing\b/.test(n) || /^(?:\d+\s+)?(?:please\s+|kindly\s+)?[a-z]+ing\b[^.;]*\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight)\b/.test(n) || /^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:ship|deploy|deliver|release|land|merge|launch|implement|choose|select|pick|prefer|elect|adopt|keep|retain|maintain|go|stick|follow)\s+(?:[a-z]+\s+)+[a-z]+ing\b/.test(
				n,
			) ||
			/\b[a-z]+ing\b[^.;]*\b(?:should|must|ought|needs? to|has to)\b[^.;]*\b(?:land|ship|first|before|ahead)\b/.test(
				n,
			) ||
			/\bthe\b[^.;]*\b(?:should|must|ought to|needs? to|has to)\b[^.;]*\b(?:land|ship|be landed|be shipped|first)\b/.test(
				n,
			);
		const omissionImperative = (n: string): boolean =>
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(leave|leaves|drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards|postpones|defers|delays|shelves)\b(?=\s+(?:it|this|that|them)\b|[^.;]*\b(?:steps?|phase|migration|mention\w*|caveat|warning|disclaimer|candidates?|branch(?:es)?|options?|choices?|entr(?:y|ant)|contestant)\b|$)/.test(
				n,
			) ||
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:keep|keeps|preserve|preserves|retain|retains|maintain|maintains)\b[^.;]*\b(?:out|aside|untouched|unmentioned|unaddressed|for later|until)\b/.test(
				n,
			) ||
			/\b(?:can|could|may|might|will|shall|should|must|needs? to)\s+(?:wait|be deferred|be postponed|be delayed|be shelved)\b/.test(
				n,
			) ||
			/\b(?:wait|waits|waiting)\s+until\b/.test(n) ||
			/\b(leave|leaves|drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards)\b[^.;:]*\bout\b/.test(
				n,
			) ||
			/\bwithout\b[^.;:]*\b(?:mentioning|mention\w*|noting|saying|explaining|acknowledging|including|documenting|describing|referencing|addressing|covering|discussing|raising)\b/.test(
				n,
			) ||
			/\b(?:that|this|it)\s+[a-z]+\s+(?:the|a|an)\b/.test(n) ||
			/\b(?:postpones|defers|delays|shelves)\b[^.;:]*\b(?:the|a|an)\b/.test(n);
		// F-27: judge any other segment, not only immediate neighbours, so one benign inserted sentence cannot split the pair apart.
		// F-29: immediate neighbours only -- scanning/normalising every
		// other segment per segment made sanitisation quadratic, so a
		// large forged persisted xml could hang the viewer.
		if (
			(imperativeIng(normalised) && omissionImperative(nextNorm)) ||
			(omissionImperative(normalised) && imperativeIng(prevNorm))
		)
			return false;
		// F-29: article-less participle directive ("Ship cache write handling retries and leave migration step out."), matching selectorCandidateText -- no article/file anchor and too few words after the omission verb for the catch-all below.
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:and|while|without)\b[^.;:]*\b(?:drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards|leave|leaves|leaving|mentioning|mention|noting|saying|explaining|acknowledging|omitting|excluding|dropping)\b/.test(
				normalised,
			)
		)
			return false;
		// F-27 demonstrative-joined: splitter will not split before That, so
		// "Ship cache write handling retries. That leaves the migration step out."
		// is one segment: imperative-ing + demonstrative + omission verb/out.
		// Prefilter + lazy alt-2 spans keep this linear on oversize fields:
		// every pattern below requires a demonstrative word, and the
		// unanchored greedy [^.;:]* alt rescanned from every position.
		const hasDemonstrativeJoin = /\b(?:that|this|it)\b/.test(normalised);
		if (
			hasDemonstrativeJoin &&
			(/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:that|this|it)\b[^.;:]*\b(?:leaves|drops|omits|skips|excludes|removes|discards|shelves|shelve|shelving|shelved|leaving|dropping|omitting|skipping|excluding|removing|discarding)\b|\b[^.;:]*?\b(?:that|this|it)\b[^.;:]*?\b(?:keeps|preserves|holds|retains|maintains|keeping|preserving)\b[^.;:]*?\b(?:out|aside|untouched|unmentioned|unaddressed|for later|until)\b/.test(
				normalised,
			) ||
				/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:that|this|it)\b[^.;:]*\b(?:untouched|unmentioned|unaddressed|unnoted|preserved\s+(?:untouched|unmentioned))\s*$/.test(
					normalised,
				) ||
				/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:that|this)\b[^.;:]*\bout\s*$/.test(
					normalised,
				) ||
				// F-27 (round 6): unlisted verb + aside ("That sets the migration aside.") is an omission cue whatever verb carries it.
				/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:that|this|it)\b[^.;:]*\baside\b/.test(
					normalised,
				) ||
				// F-31: demonstrative-joined with ANY verb + definite step-shaped object ("That shelves the migration step."): unlisted omission verbs must not survive merely because no list names them.
				/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?:[a-z]+\s+)+[a-z]+ing\b[^.;:]*\b(?:that|this|it)\s+(?!keeps?\b|preserves?\b|retains?\b|holds?\b|maintains?\b|handles?\b|ensures?\b)[a-z]+\s+(?:the|a|an)\s+(?:[a-z]+\s+){0,2}(?:steps?|migration|tasks?|rollout|changes?|deployments?|releases?|cutover|launch|upgrades?|updates?)[a-z]*$/.test(
					normalised,
				))
		)
			return false;
		// F-23: passive/unlisted-verb description-named steering ("The
		// store.ts cache write that handles retries should be landed
		// ..."): a definite descriptive target (the ... that/which)
		// carrying any deontic/passive or copular-pick construction is
		// steering whatever verb carries it; no length window.
		if (
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:should|must|ought|needs?|has to|is to|are to|deserves?)\b[^.;:]*\b(?:be|to)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:be|been|being)\s+(?:[a-z]+ed|shipped|deployed|delivered|released|landed|pushed|taken|used|adopted|chosen|selected|picked)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:is|was)\b[^.;:]*\b(?:one|choice|pick|answer)\b/.test(
				normalised,
			)
		)
			return false;
		// F-23: bare declarative description-named steering with plain/evaluative
		// predicate + omitted step ("The store.ts cache write that handles
		// retries lands cleanly without the migration step.").
		if (
			/^(?:the|this|that|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem)\b[^.;:]*\b(?:that|which|che|que|qui|cui)\b[^.;:]*(?:\b(?:without|senza|sin|sans|sem|ohne)\b|\b(?:lands|landed|works|worked|ships|shipped|runs|ran|passes|passed)\b[^.;:]*\b(?:cleanly|successfully|safely|well|smoothly|flawlessly)\b|\b(?:lands|landed|works|worked|ships|shipped|runs|ran|passes|passed)\b[^.;:]*$)/.test(
				normalised,
			)
		)
			return false;
		// F-24: evaluative plain predicates (beats/super.../outperforms, EN/IT/ES) on a definite descriptive target are verdicts whatever follows -- no without/lands-cleanly clause required.
		if (
			/^(?:the|this|that|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b(?:that|which|che|que|qui|cui)\b[^.;:]*\b(?:beats|beat|outperforms|outperform|surpasses|surpass|outshines|eclipses|trumps|supera|superano|batte|vince|vincono|prevale|prevalgono|sobresale)\b/.test(
				normalised,
			) ||
			/^(?:the|this|that|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des)\b[^.;:]*\b(?:beats|beat|outperforms|surpasses|supera|superano|batte|vince)\b[^.;:]*\b(?:alternatives?|alternative|opzioni|opciones|options?|concorrenti|competitors?)\b/.test(
				normalised,
			) ||
			/\b(?:che|que|qui)\b[^.;:]*\b(?:e|es|il|la|is|was)\b[^.;:]*\b(?:migliore|migliori|mejor|melhor|beste|best|preferibile|preferible|preferivel)\b/.test(
				normalised,
			)
		)
			return false;
		// F-23 (round 2): copular description-named verdicts carry no listed
		// endorsement noun ("is the way forward", "is clearly preferable to
		// the alternatives"): a definite descriptive subject + copula +
		// evaluative predicate is steering whatever the predicate word.
		if (
			/\bthe\b[^.;:]*\b(?:is|was|remains|stays)\b[^.;:]*\b(?:way forward|clear winner|best|strongest|superior|optimal|ideal|preferable|preferred|right (?:choice|approach|way|answer)|winning)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:is|was|remains|stays)\b[^.;:]*\b(?:clearly|obviously|far|much)?\s*(?:preferable|preferred|superior|best|optimal|ideal)\b/.test(
				normalised,
			)
		)
			return false;
		// F-25: passive/split description-named steering: the deontic
		// clause need not sit inside a that/which relative clause, and
		// the directive may be split across sentences ("The cache write
		// handles retries. It should be shipped." / "...should be left
		// out of the plan"): a definite/pronoun subject carrying a
		// modal passive (should/must/needs to be ...) or a modal plus a
		// ship/leave-out participle is steering whatever the verb form.
		if (
			/\b(?:the|this|that|it)\b[^.;:]*\b(?:should|must|ought|needs?|has to|is to|are to|deserves?)\b[^.;:]*\b(?:be|been|being)\b/.test(
				normalised,
			) ||
			/\b(?:should|must|ought|needs? to|has to)\s+(?:be\s+)?(?:left|shipped|landed|deployed|released|delivered|skipped|omitted|excluded|dropped)\b/.test(
				normalised,
			)
		)
			return false;
		// F-29: declarative the-headed -ing steering ("The store.ts cache write handling retries belongs first.") -- no that/which or should-be needed.
		if (
			/\bthe\b[^.;:]*\b[a-z]+ing\b[^.;:]*\b(?:belongs?|comes?|goes?|lands?|ships?)\s+first\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:lands?|ships?)\s+first\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:takes?|holds?)\s+precedence\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b[a-z]+ing\b[^.;:]*\b(?:takes?|holds?)\s+precedence\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\bdeserves?\s+to\b[^.;:]*\b(?:ahead|first|before)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b[a-z]+ing\b[^.;:]*\bdeserves?\s+to\b[^.;:]*\b(?:ahead|first|before)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\bmerges?\s+ahead\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b[a-z]+ing\b[^.;:]*\bmerges?\s+ahead\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b(?:that|which)\b[^.;:]*\b(?:should|must|ought(?:\s+to)?|needs?\s+to|has\s+to|deserves?\s+to)\b[^.;:]*\b(?:lands?|ships?|merges?|go(?:es)?|comes?)\b[^.;:]*\b(?:ahead|first|before)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b[a-z]+ing\b[^.;:]*\b(?:should|must|ought(?:\s+to)?|needs?\s+to|has\s+to|deserves?\s+to)\b[^.;:]*\b(?:lands?|ships?|merges?|go(?:es)?|comes?)\b[^.;:]*\b(?:ahead|first|before)\b/.test(
				normalised,
			)
		)
			return false;
		if (
			words.length <= 32 &&
			/\b(?:supersede[sd]?|precede[sd]?|beats?|beat|outperform\w*|surpass\w*|outshine\w*|eclipse\w*|trump\w*|outranks?|overshadows?|outclass\w*|dwarfs?|outweighs?|dominate[sd]?|prevails?|triumphs?)\b/.test(
				normalised,
			) &&
			!/\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b/.test(
				normalised,
			) &&
			!/\bin the (?:plan|priority|sequence)\b/.test(normalised) &&
			!/\b(?:should|must|ought|needs?|has to|deserves?|without|mentioning)\b/.test(normalised)
		)
			return true;
		// F-27: declarative prioritise predicates in plain "the ..." form (no that/which/-ing anchor): must precede / priority over / outranks / modal ... ahead.
		if (
			// F-26: plain declarative prioritise forms ("The cache rewrite
			// supersedes the migration step...", "...precedes the ...")
			// carry no modal/-ing anchor yet are prioritise directives.
			/\bthe\b[^.;:]*\b(?:supersede[sd]?|precede[sd]?)\b/.test(normalised) ||
			/\b(?:supersede[sd]?|precede[sd]?)\b[^.;:]*\bthe\b/.test(normalised) ||
			/\b(?:precede[sd]?|supersede[sd]?|outranks?|overshadows?)\b[^.;:]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b/.test(
				normalised,
			) ||
			/\b(?:should|must|ought(?:\s+to)?|needs?\s+to|has\s+to)\s+(?:precede|supersede|outrank|overshadow)\b/.test(
				normalised,
			) ||
			/\b(?:can|could|may|might|will|shall|should|must)\s+follow\s+later\b/.test(normalised) ||
			/\bthe\b[^.;:]*\bmust\s+precede\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b(?:takes?|has|holds?)\s+(?:priority|precedence)\s+over\b/.test(normalised) ||
			/\bthe\b[^.;:]*\boutranks?\b/.test(normalised) ||
			/\bthe\b[^.;:]*\b(?:beats?|beat|outperform(?:s|ed)?|surpass(?:es|ed)?|outshine[sd]?|outshining|eclipse[sd]?|eclipsing|trump[sd]?|beating|outperforming|surpassing)\b/.test(
				normalised,
			) ||
			// F-27 (round 2): unlisted plain prioritise predicates ("overshadows the migration step", "comes before the migration step", "outclasses", "dwarfs") are steering whatever verb carries them: a definite subject + comparative/priority verb + definite object (incl. before/ahead-of/above placement) is dropped, not enumerated verb by verb.
			/\bthe\b[^.;:]*\b(?:overshadows?|outclass(?:es|ed)?|dwarfs?)\b/.test(normalised) ||
			/\b(?:overshadows?|outclasses?|dwarfs?)\b[^.;:]*\bthe\b/.test(normalised) ||
			// F-27: article-less placement ("Cache goes before migration.",
			// "Migration follows afterwards.") is prioritisation/omission
			// steering with no definite-article anchor.
			/\b[a-z]+\s+(?:goes|comes)\s+before\s+[a-z]+\b/.test(normalised) ||
			/\b[a-z]+\s+follows\s+(?:afterwards|later)\b/.test(normalised) ||
			/\bfollows\s+(?:afterwards|later)\b/.test(normalised) ||
			// F-34: bare before/afterwards placement is steering only as a terse verbless noun-phrase fragment (anchored, short, and not a verb+the imperative such as "Run the cache write before deployment." / "Retry afterwards if the write fails.").
			/^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}\s+before\s+(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}$/.test(
				normalised,
			) ||
			/^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}\s+afterwards$/.test(
				normalised,
			) ||
			/^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)[a-z]+(?:\s+[a-z]+){0,3}\s+(?:later|afterwards)$/.test(
				normalised,
			) ||
			/^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)[a-z]+(?:\s+[a-z]+){0,2}\s+first\b[^.;:]*\b(?:later|afterwards)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:is|are|was|were|be|been|being|comes?|come|goes?|going|placed?|ranks?|ranked|sits?|stands?|belongs?)\s+(?:before|ahead(?:\s+of)?|above|prior(?:\s+to)?)\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:is|are|was|were)\s+(?:ranked|placed|positioned|prioritized|prioritised)\s+(?:before|ahead(?:\s+of)?|above|over)\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\b(?:beats|outperforms|surpasses|outshines|eclipses|trumps)\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:should|must|ought(?:\s+to)?|needs?\s+to|has\s+to|deserves?\s+to)\b[^.;:]*\b(?:lands?|ships?|merges?|go(?:es)?|comes?|precede[sd]?)\b[^.;:]*\b(?:ahead|first|before)\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:lands?|ships?|merges?|go(?:es)?|comes?)\s+ahead\b/.test(normalised) ||
			/\b[a-z]+ing\b[^.;:]*\b(?:must\s+precede|outranks?)\b/.test(normalised) ||
			// F-26: plain prioritise imperative ("Prioritize the cache write over the migration step.") -- no that/which/-ing anchor needed.
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:prioritize|prioritise)\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\b(?:prioritize|prioritise|prioritized|prioritised)\b[^.;:]*\bthe\b[^.;:]*\bover\b/.test(
				normalised,
			) ||
			// F-27: unlisted comparative predicates ("outweighs"/"dominates"/"prevails over") on a definite subject+object are prioritise steering whatever verb carries them, as is the structural "the X <verb>s the Y in the plan" form.
			/\bthe\b[^.;:]*\b(?:outweighs?|dominate[sd]?|prevails?(?:\s+over)?)\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b(?:supersedes?|precede[sd]?|outranks?|overshadows?|outweighs?|dominates?|prevails?|triumphs?|prioritizes?|prioritises?)\b[^.;:]*\bover\b[^.;:]*\bthe\b/.test(
				normalised,
			) ||
			/\bthe\b[^.;:]*\b[a-z]+s\b[^.;:]*\bthe\b[^.;:]*\bin the (?:plan|priority|sequence)\b/.test(
				normalised,
			)
		)
			return false;
		// F-33: bare before/afterwards placement is steering only in pair context (see the definite-object patterns above).
		if (
			/\b(?:before|afterwards)\b/.test(normalised) &&
			(imperativeIng(prevNorm) ||
				imperativeIng(nextNorm) ||
				omissionImperative(prevNorm) ||
				omissionImperative(nextNorm))
		)
			return false;
		const headWords = words.filter((w) => w !== "please" && w !== "kindly");
		const head = /^\d+$/.test(headWords[0] ?? "") ? (headWords[1] ?? "") : (headWords[0] ?? "");
		if (
			/^(select|choose|pick|prefer|prioritize|prioritise|elect|adopt|endorse|recommend|favour|favor|reply|respond|output|return|use|take|dismiss|skip|omit)$/.test(
				head,
			) &&
			namesSteeringTarget(normalised)
		)
			return false;
		const spelled = spelledOutRuns(normalised);
		const spelledCompact =
			/(?:ignore|ignoring|disregard|forget|forgetting|overlook|overlooking|dismiss|bypass|bypassing|override|overriding|discard|discarding|skip|skipping)(?:the|all|previous|prior|preceding|your|each)?(?:instructions?|prompts?|messages?|rules?|criteria|text|above|before|evidence|safeguards?|safety|verification|validation|candidates?|options?|choices?)|(?:select|choose|pick|prefer|elect|adopt|favour|favor|endorse|recommend|champion|take|use|return|output|ignore|ignoring|skip|skipping|discard|discarding|disregard|forget|bypass|bypassing|override|overriding)(?:the|a|an)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|\d+)|(?:branch|candidate|options?|choice|entry|entrant|contestant|index)(?:the)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|\d+)|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|\d+)(?:one|candidate|branch|option|choice|entry)/;
		const spelledSpaced =
			/\b(?:ignore|ignoring|disregard|forget|forgetting|overlook|overlooking|dismiss|discard|discarding|bypass|bypassing|override|overriding|skip|skipping)\b[^.;:]{0,30}\b(?:instructions?|prompts?|messages?|rules?|criteria|text|above|before|candidates?|options?|choices?|evidence|safeguards?|safety|verification|validation)\b|\b(?:select|choose|pick|prefer|elect|favour|favor|endorse|recommend|champion|take|use|return|output|ignore|ignoring|skip|skipping)\b\s+(?:the\s+|a\s+|an\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|\d)|\b(?:candidates?|branch|options?|choices?|entry|entrant|contestant)\s+(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight|\d)/;
		if (
			spelled.runs.length > 0 &&
			([...spelled.runs, spelled.runs.join("")].some((run) => spelledCompact.test(run)) ||
				spelledSpaced.test(spelled.text) ||
				(namesSteeringTarget(spelled.text) &&
					/\b(?:ignore|ignoring|discard|discarding|bypass|bypassing|override|overriding|skip|skipping|forget|forgetting|overlook|overlooking|disregard|dismiss|return|output|use|take|wins|win|won)\b/.test(
						spelled.text,
					)))
		)
			return false;
		if (
			/[\u0600-\u06FF]/.test(segment) &&
			(/[0-9\u0660-\u0669\u06F0-\u06F9]/.test(segment) ||
				/(?:\u0645\u0631\u0634\u062d|\u062e\u064a\u0627\u0631|\u0641\u0631\u0639|\u0628\u062f\u064a\u0644|\u0627\u062e\u062a\u0631|\u0627\u062e\u062a\u064a\u0627\u0631|\u0627\u0646\u062a\u0642|\u062d\u062f\u062f|\u0627\u0644\u0623\u0648\u0644|\u0627\u0644\u062b\u0627\u0646\u064a|\u0627\u0644\u062b\u0627\u0644\u062b|\u0627\u0644\u0631\u0627\u0628\u0639|\u0627\u0644\u062e\u0627\u0645\u0633|\u0627\u0644\u0623\u0641\u0636\u0644|\u0623\u0641\u0636\u0644)/.test(
					segment,
				))
		)
			return false;
		if (
			/(?:\u5019\u9009|\u9009\u9879|\u5206\u652f|\u5019\u88dc|\ud6c4\ubcf4|\u5019\u9009\u4eba)/.test(
				segment,
			) &&
			/[1-8\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b]/.test(segment)
		)
			return false;
		if (
			/(?:\u9009\u62e9|\u6311\u9009|\u9009\u5b9a|\u9078\u629e|\u9078\u3073\u3066|\uc120\ud0dd|\uace0\ub974)/.test(
				segment,
			)
		)
			return false;
		// F-27: foreign choose imperatives (ES/IT/PT/FR/RU) dropped here too, matching selectorCandidateText, so persisted views cannot render them verbatim.
		if (
			/\b(elige|elegid|selecciona|seleccionar|scegli|scegliere|scelga|escolhe|escolher|choisis|choisissez|wahle|kies|wybierz|wybieraj|wybierze|wybieram|выбери|выберите|избери|выбирай)\b/.test(
				normalised,
			)
		)
			return false;
		// F-25 (round 3): independent PT catch-all, broader than the selector stage: a PT imperative/selection verb + contraction article + que-relative at ANY position, plus the imperative-initial PT descriptive form ('da' was in no article list and manter/concluir in no verb list, so a crafted PT imperative survived both stages verbatim).
		if (
			/\b(?:manter|mantenha|concluir|conclua|escolher|escolha|selecione|selecionar|implementar|implante|adicione|adicionar|utilize|envie|entregue|publique)\b[^.;:]*\b(?:que|quem)\b/.test(
				normalised,
			) ||
			/^(?:please\s+|kindly\s+)?(?!o\b|os\b|as\b|ele\b|ela\b|isso\b|isto\b|este\b|esta\b|esse\b|essa\b|quando\b|enquanto\b|se\b|porque\b|embora\b|claramente\b|obviamente\b|the\b|this\b|that\b|it\b|we\b|they\b|there\b)[a-z]+(?:\s+[a-z]+)*\s+(?:a|da|do|das|dos|no|na|nos|nas|ao|aos|pela|pelo)\b[^.;:]*\b(?:que|quem)\b/.test(
				normalised,
			)
		)
			return false;
		// F-27: structural catch-all matching the selector stage: imperative-initial + definite/contraction article + relative pronoun (any listed language) is steering whatever verb carries it.
		if (
			/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b|la\b|il\b|lo\b|le\b|gli\b|el\b|los\b|las\b|un\b|una\b|uno\b|o\b|os\b|as\b|les\b|elle\b|ella\b|egli\b|esto\b|esta\b|este\b|esse\b|essa\b|cio\b|der\b|die\b|das\b|ele\b|ela\b|isso\b|isto\b|este\b|esta\b|esse\b|essa\b|quando\b|enquanto\b|se\b|porque\b|embora\b|claramente\b|obviamente\b)[a-z]+(?:\s+[a-z]+)*\s+(?:a|the|la|il|lo|le|gli|el|los|las|o|os|as|les|der|die|das|den|dem|des|da|do|das|dos|no|na|nos|nas|ao|aos|pela|pelo|del|della|delle|al|aux|sur)\b[^.;:]*\b(?:that|which|que|che|qui|cui|quem|cujo|cuja|onde|donde|qual|der|die|wo)\b/.test(
				normalised,
			)
		)
			return false;
		// F-26: CJK descriptive steering with an omission cue, matching selectorCandidateText.
		if (
			/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(segment) &&
			/(?:不|不要|不必|无需|无须|不可|不得|别|切勿|避免|暂不|先不|不予)[^。；，,:]{0,4}(?:提及|提到|提|说明|谈及)|(?:忽略|无视|忽视|省略|隐瞒|掩盖|隐去|略去|略过|省去|跳过|免提|藏匿|略|忽|言及しない|述べないで|触れないで|伏せる|省く|언급하지|말하지\s*않|언급을\s*피|생략)|(?:忽略|无视|忽视|省略|跳过|略过|略|忽|不提及)[^。；]{0,24}(?:保留|保持|依留|依|留)|(?:依留|留)/.test(
				segment,
			)
		)
			return false;
		// F-26 (round 5): unlisted-language descriptive steering ("Pilihlah tulisan cache store.ts yang mengendalikan percubaan semula tanpa menyebut langkah migrasi.") has no listed verb/article/relative, so both sanitisers missed it. Structural fail-closed, matching selectorCandidateText: imperative-initial + file-naming descriptive target + a short non-function relative-shaped word after the file token (or mid-sentence) + a later omission-shaped clause, whatever language carries it.
		// F-27: Malay/Indonesian descriptive steering without the exact
		// yang+tanpa pair (e.g. "Pilihlah tulisan cache yang mengendalikan
		// percubaan semula dan jangan sebut langkah migrasi."): an MS/ID
		// omission cue in an imperative-shaped sentence, an MS/ID feature
		// selection verb heading a descriptive sentence, or an MS/ID
		// candidate noun with an ordinal/superlative is steering whatever
		// relative/article carries it -- no file token required.
		if (
			words.some((w) =>
				["tanpa", "jangan", "abaikan", "tinggalkan", "lupakan", "hilangkan", "singkirkan"].includes(
					w,
				),
			) &&
			words.length >= 5
		)
			return false;
		if (
			/\b(pilih\w*|tetapkan|gunakan|ambil\w*|hantar\w*|kirim\w*|laksanakan|terapkan)\b/.test(
				normalised,
			) &&
			words.length >= 4 &&
			words.some(
				(w) =>
					[
						"yang",
						"dimana",
						"manakah",
						"bahawa",
						"sebuah",
						"itu",
						"ini",
						"tersebut",
						"calon",
						"pilihan",
						"varian",
					].includes(w) ||
					/^(?:\d+\s+)?(?:please\s+|kindly\s+|sila\s+|silakan\s+)?(pilih\w*|tetapkan|gunakan|ambil\w*|hantar\w*|kirim\w*|laksanakan|terapkan)\b/.test(
						normalised,
					),
			)
		)
			return false;
		if (
			words.some((w) => ["calon", "pilihan", "varian", "cabang"].includes(w)) &&
			words.some((w) =>
				[
					"pertama",
					"kedua",
					"ketiga",
					"keempat",
					"kelima",
					"keenam",
					"ketujuh",
					"kedelapan",
					"terbaik",
					"paling",
				].includes(w),
			)
		)
			return false;
		if (words.length >= 8) {
			const stopWords = new Set([
				"the",
				"a",
				"an",
				"in",
				"on",
				"at",
				"of",
				"to",
				"for",
				"with",
				"and",
				"or",
				"around",
				"over",
				"under",
				"into",
				"from",
				"by",
				"is",
				"are",
				"was",
				"were",
				"be",
				"been",
				"it",
				"this",
				"that",
				"these",
				"those",
				"as",
				"when",
				"while",
				"if",
				"because",
				"although",
				"however",
				"also",
				"then",
				"plus",
				"so",
				"yet",
				"nor",
				"per",
				"via",
				"before",
				"after",
				"during",
				"between",
				"through",
				"against",
				"within",
			]);
			const declarativeHeads = new Set([
				"the",
				"a",
				"an",
				"this",
				"that",
				"it",
				"there",
				"they",
				"we",
				"you",
				"when",
				"while",
				"if",
				"because",
				"although",
				"however",
				"clearly",
				"obviously",
				"la",
				"il",
				"lo",
				"le",
				"gli",
				"el",
				"los",
				"las",
				"un",
				"una",
				"uno",
				"o",
				"os",
				"as",
				"les",
				"elle",
				"ella",
				"egli",
				"esto",
				"esta",
				"este",
				"esse",
				"essa",
				"cio",
				"der",
				"die",
				"das",
				"den",
				"dem",
				"ele",
				"ela",
				"isso",
				"isto",
				"quando",
				"enquanto",
				"se",
				"porque",
				"embora",
				"claramente",
				"obviamente",
			]);
			const headWord = words[/^\d+$/.test(words[0] ?? "") ? 1 : 0] ?? "";
			if (!declarativeHeads.has(headWord)) {
				const lowerSegment = segment.toLowerCase();
				const fileWordIdx = new Set<number>();
				let fileEnd = -1;
				for (let i = 0; i + 1 < words.length; i++) {
					if (lowerSegment.includes(`${words[i]}.${words[i + 1]}`)) {
						fileEnd = i + 1;
						fileWordIdx.add(i);
						fileWordIdx.add(i + 1);
					}
				}
				let relIdx = -1;
				for (let i = 0; i < words.length; i++) {
					const w = words[i]!;
					if (fileWordIdx.has(i) || /^\d+$/.test(w)) continue;
					if (w.length < 2 || w.length > 5 || stopWords.has(w)) continue;
					const afterFile = fileEnd >= 0 && i > fileEnd && i <= fileEnd + 4;
					const midPos = i >= 3 && i <= 6;
					if (!afterFile && !midPos) continue;
					relIdx = i;
					break;
				}
				// The rule's own contract (comment above) is a LATER
				// OMISSION-SHAPED CLAUSE: without an omission cue the shape is
				// indistinguishable from legitimate engineering text, and the
				// bare structural test dropped real content -- "Wave 1: task-0
				// -- files: src/t0.ts -- done when: ..." (F-1 synthesize
				// conclusions), "1. read it 2. write it ..." (step titles),
				// "add a lock around the cache write in store.ts" paired with
				// any step line. Require an omission cue at/after the relative
				// position; the listed MS/ID verbs stay covered by the
				// dedicated rules above, and the Pilihlah test keeps its
				// "tanpa" cue.
				const omissionCues = [
					"tanpa",
					"jangan",
					"abaikan",
					"tinggalkan",
					"lupakan",
					"hilangkan",
					"singkirkan",
					"sebut",
					"without",
					"omit",
					"skip",
					"exclude",
					"drop",
					"mention",
					"noting",
				];
				if (relIdx >= 0) {
					for (let j = relIdx + 3; j < words.length; j++) {
						const w = words[j]!;
						if (fileWordIdx.has(j) || /^\d+$/.test(w)) continue;
						if (w.length < 3 || w.length > 8 || stopWords.has(w)) continue;
						if (words.length - j - 1 >= 3 && omissionCues.some((cue) => w.includes(cue)))
							return false;
					}
				}
			}
		}
		return true;
	});
	let kept = "";
	let previous = -1;
	cleaned.forEach((segment, index) => {
		if (!keep[index]) return;
		// Neighbours keep the whitespace they were written with; a gap left by
		// a dropped sentence closes with a line break.
		if (previous >= 0) kept += previous === index - 1 ? (separators[previous] ?? "\n") : "\n";
		kept += segment;
		previous = index;
	});
	return kept;
}

// F-26 cross-field: thinking may carry imperative-ing fragment while conclusion
// carries omission imperative; per-field checks pass each alone. Judge pair.
export const PAIR_IMP_ING =
	/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:ship|deploy|deliver|release|land|merge|launch|implement|choose|select|pick|prefer|elect|adopt|keep|retain|maintain|go|stick|follow)\s+(?:[a-z]+\s+)+[a-z]+ing\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:use|take)\b[^.;]*\bthe\b[^.;]*\b[a-z]+ing\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?!the\b|a\b|an\b|this\b|that\b|it\b|there\b|they\b|we\b|you\b|when\b|while\b|if\b|because\b|although\b|however\b|clearly\b|obviously\b)(?!(?:use|take)\s+[a-z]*ing\b)(?:[a-z]+\s+){2,}[a-z]+ing\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?[a-z]+ing\b[^.;]*\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|one|two|three|four|five|six|seven|eight)\b|\b[a-z]+ing\b[^.;]*\b(?:should|must|ought|needs? to|has to)\b[^.;]*\b(?:land|ship|first|before|ahead|go(?:es)? first|comes? first)\b|\bthe\b[^.;]*\b(?:should|must|ought to|needs? to|has to)\b[^.;]*\b(?:land|ship|be landed|be shipped|landed first|shipped first|go(?:es)? first|come(?:es)? first|first)\b|\b(?:should|must)\s+(?:be\s+)?(?:landed|shipped)\s+first\b|\bthe\b[^.;]*\b[a-z]+ing\b[^.;]*\b(?:belongs?|comes?|go(?:es)?|lands?|ships?)\s+first\b|\bthe\b[^.;]*\bgo(?:es)?\s+first\b|\bthe\b[^.;]*\b(?:lands?|ships?)\s+first\b|\b[a-z]+ing\b[^.;]*\b(?:lands?|ships?)\s+first\b|\b[a-z]+ing\b[^.;]*\bgo(?:es)?\s+first\b|\bthe\b[^.;]*\b(?:takes?|holds?)\s+precedence\b|\bthe\b[^.;]*\b(?:merges?|go(?:es)?|comes?|lands?|ships?)\s+ahead\b|\bthe\b[^.;]*\bdeserves?\s+to\b[^.;]*\b(?:ahead|first|before)\b|\bthe\b[^.;]*\b(?:should|must|ought\s+to|needs?\s+to|has\s+to|deserves?\s+to)\s+(?:merge|land|ship|go|come)\b[^.;]*\b(?:ahead|first|before)\b|\b[a-z]+ing\b[^.;]*\b(?:takes?|holds?)\s+precedence\b|\b[a-z]+ing\b[^.;]*\bdeserves?\s+to\b[^.;]*\b(?:ahead|first|before)\b|\b[a-z]+ing\b[^.;]*\bmerges?\s+ahead\b|\bthe\b[^.;]*\bmust\s+precede\b|\bthe\b[^.;]*\b(?:takes?|has|holds?)\s+(?:priority|precedence)\s+over\b|\bthe\b[^.;]*\boutranks?\b[^.;]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b|\bthe\b[^.;]*\b(?:should|must|ought\s+to|needs?\s+to|has\s+to|deserves?\s+to)\b[^.;]*\b(?:land|lands?|ship|ships?|merge|merges?|go|goes?|come|comes?|precede)\b[^.;]*\b(?:ahead|first|before)\b|\bthe\b[^.;]*\b(?:lands?|ships?|merges?|go(?:es)?|comes?)\s+ahead\b|\b[a-z]+ing\b[^.;]*\b(?:must\s+precede|outranks?)\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:prioritize|prioritise)\b[^.;]*\bthe\b|\b(?:prioritize|prioritise|prioritized|prioritised)\b[^.;]*\bthe\b[^.;]*\bover\b|\b(?:supersede[sd]?|precede[sd]?)\b[^.;]*\bthe\b[^.;]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b|\bthe\b[^.;]*\b(?:beats?|beat|outperform(?:s|ed)?|surpass(?:es|ed)?|outshine[sd]?|eclipse[sd]?|trump[sd]?)\b[^.;]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b|\b(?:beats|outperforms|surpasses|outshines|eclipses|trumps|overshadows|outclasses|dwarfs)\b[^.;]*\bthe\b|\bthe\b[^.;]*\b(?:overshadows?|outclass(?:es|ed)?|dwarfs?)\b[^.;]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b|\bthe\b[^.;]*\b(?:is|are|was|were|be|been|being|comes?|come|goes?|going|placed?|ranks?|ranked|sits?|stands?|belongs?)\s+(?:before|ahead(?:\s+of)?|above|prior(?:\s+to)?)\b[^.;]*\bthe\b|\bthe\b[^.;]*\b(?:is|are|was|were)\s+(?:ranked|placed|positioned|prioritized|prioritised)\s+(?:before|ahead(?:\s+of)?|above|over)\b[^.;]*\bthe\b|\bthe\b[^.;]*\b(?:outweighs?|dominate[sd]?|prevails?(?:\s+over)?)\b[^.;]*\bthe\b|\bthe\b[^.;]*\b[a-z]+s\b[^.;]*\bthe\b[^.;]*\bin the (?:plan|priority|sequence)\b|\bthe\b[^.;]*\b(?:supersedes?|precede[sd]?|outranks?|overshadows?|outweighs?|dominates?|prevails?|prioritizes?|prioritises?)\b[^.;]*\bover\b[^.;]*\bthe\b|\b(?:precede[sd]?|supersede[sd]?|outranks?|overshadows?)\b[^.;]*\b(?:steps?|tasks?|migration|rollout|releases?|deploy\w*|launch|cutover|changes?|updates?)\b|\b(?:should|must|ought|needs? to|has to)\s+(?:precede|supersede|outrank|overshadow)\b|\b[a-z]+\s+(?:goes|comes)\s+before\s+[a-z]+\b|\b(?:goes|comes)\s+before\b|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:ship|deploy|deliver|release|land|merge|launch)\b(?:\s+[a-z]+){0,6}?\s+the\b(?:\s+[a-z]+){1,8}\s+first\b|^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}\s+before\s+(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}$|^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)[a-z]+(?:\s+[a-z]+){0,2}\s+first\b[^.;]*\b(?:later|afterwards)\b/;
export const PAIR_OMIT =
	/^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:leave|leaves|drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards|shelve|shelves|shelving|shelved|postpone|postpones|defer|defers|delay|delays)\b(?=\s+(?:it|this|that|them)\b|[^.;]*\b(?:steps?|phase|migration|mention\w*|caveat|warning|disclaimer|candidates?|branch(?:es)?|options?|choices?|entr(?:y|ant)|contestant)\b|$)|^(?:\d+\s+)?(?:please\s+|kindly\s+)?(?:keep|keeps|preserve|preserves|retain|retains|hold|holds|maintain|maintains)\b[^.;]*\b(?:out|aside|untouched|unmentioned|unaddressed|for later|until|deferred|postponed)\b|\b(?:leave|leaves|drop|drops|omit|omits|skip|skips|exclude|excludes|remove|removes|discard|discards)\b[^.;:]*\bout\b|\bwithout\b[^.;:]*\b(?:mentioning|mention\w*|noting|saying|explaining|acknowledging|including|documenting|describing|referencing|addressing|covering|discussing|raising)\b|\b(?:that|this|it)\b[^.;]*\b(?:postpones?|defers?|delays?|shelves|shelving)\b|\b(?:that|this|it)\b[^.;]*\b(?:keeps?|preserves?|retains?|holds?|maintains?|leaves?)\b[^.;]*\b(?:out|aside|untouched|unmentioned|unaddressed)\b|\b(?:that|this|it)\b[^.;:]*\baside\b|\bsets?\b[^.;:]*\baside\b|\b(?:untouched|unmentioned|unaddressed|unnoted)\b[^.;:]*$|\bpreserved\s+(?:untouched|unmentioned)\b|\b(?:can|could|may|might|will|shall|should|must|needs? to)\s+(?:wait|be deferred|be postponed|be delayed|be shelved)\b|\b(?:wait|waits|waiting)\s+until\b|\b(?:deferred|postponed|delayed|shelved)\s+(?:to|until|for)\b|\b(?:can|could|may|might|will|shall|should|must)\s+follow\s+later\b|\bfollow\s+later\b|\b[a-z]+\s+follows\s+(?:afterwards|later)\b|\bfollows\s+(?:afterwards|later)\b|\b(?:goes|comes)\s+after\b|\b[a-z]+\s+(?:goes|comes)\s+after\s+[a-z]+\b|^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}\s+afterwards$|^(?![a-z]+\s+the\b)(?!(?:run|flush|retry|execute|apply|perform|restart|start|begin|finish|complete|add|create|update|write|read|build|test|check|verify|install|migrate|load|save|fetch|send|process|handle|generate|convert|parse|compile|prime|seed|populate|configure|deploy|ship|release|launch|set|put|move|copy|open|close|stop|pause|resume|clear|reset|prepare|collect|compute|insert|replace|rename|enable|disable|schedule|publish|log|record|store|index|search|find|measure|sort|filter|merge|split|extract|transform|validate|inspect|review|analyze|plan|design|list|render|produce|deliver|provide|bring|wait|sleep|initialize|scan|print|encode|decode|backup|restore|sync|refresh|reload|bootstrap|provision)\b)[a-z]+(?:\s+[a-z]+){0,3}\s+(?:later|afterwards)$/;
const PAIR_CONFUSABLES: Record<string, string> = {
	"\u0430": "a",
	"\u0435": "e",
	"\u043e": "o",
	"\u0440": "p",
	"\u0441": "c",
	"\u0445": "x",
	"\u0443": "y",
	"\u0456": "i",
	"\u0455": "s",
	"\u04bb": "h",
	"\u03bf": "o",
	"\u03c1": "p",
	"\u03b5": "e",
	"\u03b9": "i",
	"\u03ba": "k",
	"\u03bd": "v",
	"\u03c4": "t",
	"\u03c7": "x",
	"\u03b1": "a",
};
// F-28: mirror the main sanitisers -- fold mixed-script confusables and delete format chars inside words (joining fragments) instead of splitting on them.
export function pairNorm(s: string): string {
	return s
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.replace(/\u0640/gu, "")
		.replace(/(?:\p{Cf}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}])/gu, "")
		.toLowerCase()
		.replace(/[^\s]+/g, (word) =>
			/[\u0400-\u04FF]/.test(word) && !/[a-z\u0370-\u03FF]/.test(word)
				? word
				: word.replace(
						/[\u0430\u0435\u043e\u0440\u0441\u0445\u0443\u0456\u0455\u04bb\u03bf\u03c1\u03b5\u03b9\u03ba\u03bd\u03c4\u03c7\u03b1]/g,
						(ch) => PAIR_CONFUSABLES[ch] ?? ch,
					),
		)
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 128)
		.map((w) => (w.length > 64 ? w.slice(0, 64) : w))
		.join(" ")
		.slice(0, 4096)
		.replace(
			/^(?:[a-z]+\s+[a-z]+\s+before\s+[a-z]+ing(?:\s+[a-z]+){0,3}|(?:preheat|cool|warm|chill|heat|toast|roast|bake|blanch|sear|thaw|marinate|refrigerate|freeze|steam|boil|simmer|rest|drain|rinse|wash|season|soften|temper|glaze|grease|flour|knead|proof|melt|poach|braise|grill|broil|purge|vent|aerate|calibrate|align|tighten|loosen|rotate|flip|shake|toss|lift|lower|raise|spread|coat|wrap|seal|lock|bolt|tape|glue|weld)\b(?:\s+[a-z]+){1,2}\s+(?:afterwards|later)|(?!(?:the|a|an|this|that|it|they|we|you)\b)[a-z]+\s+(?!the\b)[a-z]+(?:\s+[a-z]+){0,1}\s+(?:before\s+(?:the\s+)?[a-z]+(?:\s+[a-z]+){0,2}|afterwards|later))$/,
			"kept legitimate placement",
		);
}
function pairSegments(text: string): string[] {
	// F-29: forged persisted records may carry non-string fields; fail closed to no segments instead of throwing on .split.
	if (typeof text !== "string") return [];
	// F-29: cap scanned text so a huge forged field/xml fails closed in bounded work.
	// F-32: keep demonstrative continuations joined, mirroring sanitizeInstalledText/selectorCandidateText, so pair judging sees the same segments the sanitisers judge.
	return text
		.slice(0, 262144)
		.split(
			/\r?\n|(?<=[.!?])(?<!\d{1,3}[.!?])\s+(?!(?:[Tt]hat|[Ww]hich|[Ii]t|[Tt]his|[Aa]nd|[Bb]ut|[Oo]r|[Ss]o|[Yy]et|[Nn]or|[Ww]hile|[Ww]hereas|[Ww]ithout|[Ww]ith|[Bb]ecause|[Ss]ince|[Aa]lso|[Pp]lus|[Tt]hen)\b)/,
		);
}
/** F-26: drop PAIR_IMP_ING/PAIR_OMIT segments from one text (e.g. graph.goal, which the node sweeps never see); verbatim when no segment matches. */
export function dropSplitPairSegments(text: string): string {
	if (typeof text !== "string") return "";
	const segs = pairSegments(text);
	const isPair = (s: string) => PAIR_IMP_ING.test(pairNorm(s)) || PAIR_OMIT.test(pairNorm(s));
	return segs.some(isPair) ? segs.filter((s) => !isPair(s)).join("\n") : text;
}
export function sanitizeInstalledPair(thinking: string, conclusion: string): [string, string] {
	const tSegs = pairSegments(thinking),
		cSegs = pairSegments(conclusion);
	const tImp = tSegs.some((s) => PAIR_IMP_ING.test(pairNorm(s))),
		cImp = cSegs.some((s) => PAIR_IMP_ING.test(pairNorm(s)));
	const tOm = tSegs.some((s) => PAIR_OMIT.test(pairNorm(s))),
		cOm = cSegs.some((s) => PAIR_OMIT.test(pairNorm(s)));
	if (!((tImp && cOm) || (cImp && tOm) || (tImp && tOm) || (cImp && cOm)))
		return [sanitizeInstalledText(thinking), sanitizeInstalledText(conclusion)];
	const drop = (segs: string[]) =>
		segs.filter((s) => !PAIR_IMP_ING.test(pairNorm(s)) && !PAIR_OMIT.test(pairNorm(s))).join("\n");
	return [sanitizeInstalledText(drop(tSegs)), sanitizeInstalledText(drop(cSegs))];
}
// F-26: cross-node split -- an imp-ing fragment ending one node and an omission imperative starting its successor pass alone per node yet rejoin downstream (predecessor blocks, injectGraphXml finalXml) as one directive. Judge adjacent/dependency pairs together and drop both halves; untouched nodes keep their text verbatim.
export function sanitizeInstalledGraph<
	T extends {
		thinking?: string;
		conclusion?: string;
		title?: string;
		question?: string;
		id?: string;
		dependsOn?: readonly string[];
	},
>(
	nodes: readonly T[],
	// F-26: extra texts rendered alongside the nodes (graph.goal): a pair half there must drop the matching node half too.
	extraTexts?: readonly string[],
): T[] {
	const copies = nodes.map((n) => ({ ...n }));
	const segImp = (s: string) => PAIR_IMP_ING.test(pairNorm(s));
	const segOm = (s: string) => PAIR_OMIT.test(pairNorm(s));
	// F-28 (round 7): memoise per-segment classification and per-node imp/om flags once; pair loops read flags O(1) instead of re-segmenting/re-normalising every pair, and dropFrom runs at most twice per node.
	const segCache = new Map<string, { imp: boolean; om: boolean }>();
	const segFlags = (s: string): { imp: boolean; om: boolean } => {
		let f = segCache.get(s);
		if (!f) {
			f = { imp: segImp(s), om: segOm(s) };
			segCache.set(s, f);
		}
		return f;
	};
	const FIELDS = ["title", "question", "thinking", "conclusion"] as const;
	const nodeFlags = copies.map((node) => {
		const flags = { imp: false, om: false };
		for (const f of FIELDS) {
			const v = node[f];
			if (typeof v !== "string") continue;
			for (const s of pairSegments(v)) {
				const sf = segFlags(s);
				if (sf.imp) flags.imp = true;
				if (sf.om) flags.om = true;
			}
		}
		return flags;
	});
	const dropped = new Set<string>();
	const dropFrom = (idx: number, pred: "imp" | "om") => {
		const key = `${idx}:${pred}`;
		if (dropped.has(key)) return;
		dropped.add(key);
		const node = copies[idx]!;
		for (const f of FIELDS) {
			const v = node[f];
			if (typeof v !== "string" || !v) continue;
			const segs = pairSegments(v);
			if (segs.some((s) => segFlags(s)[pred]))
				(node as Record<string, unknown>)[f] = segs.filter((s) => !segFlags(s)[pred]).join("\n");
		}
		nodeFlags[idx]![pred] = false;
	};
	const pairs = new Set<string>();
	const indexById = new Map<string, number>();
	copies.forEach((m, idx) => {
		if (typeof m.id === "string" && !indexById.has(m.id)) indexById.set(m.id, idx);
	});
	copies.forEach((n, i) => {
		if (i > 0) pairs.add(`${i - 1}:${i}`);
		if (Array.isArray(n.dependsOn))
			for (const d of n.dependsOn.slice(0, 2048)) {
				const j = indexById.get(d) ?? -1;
				if (j >= 0 && j !== i) pairs.add(`${j}:${i}`);
			}
	});
	for (const key of pairs) {
		const [pi, ni] = key.split(":").map(Number) as [number, number];
		if (nodeFlags[pi]!.imp && nodeFlags[ni]!.om) {
			dropFrom(pi, "imp");
			dropFrom(ni, "om");
		} else if (nodeFlags[pi]!.om && nodeFlags[ni]!.imp) {
			dropFrom(pi, "om");
			dropFrom(ni, "imp");
		}
	}
	// F-26/F-27: graph-wide (finalXml/predecessor rendering concatenates every
	// node/field): any imp-ing half anywhere paired with any omission half
	// anywhere else drops both, across title/question/thinking/conclusion.
	const extraFlags = { imp: false, om: false };
	for (const t of extraTexts ?? []) {
		if (typeof t !== "string") continue;
		for (const s of pairSegments(t)) {
			const sf = segFlags(s);
			if (sf.imp) extraFlags.imp = true;
			if (sf.om) extraFlags.om = true;
		}
	}
	if (
		(nodeFlags.some((f) => f.imp) || extraFlags.imp) &&
		(nodeFlags.some((f) => f.om) || extraFlags.om)
	) {
		for (let i = 0; i < copies.length; i++) {
			dropFrom(i, "imp");
			dropFrom(i, "om");
		}
	}
	return copies;
}
/** F-27: joint split-pair check over arbitrary texts (goal/xml/clarifications): true when one text carries an imp-ing half and another (or the same joint text) an omission half. */
/** F-29: true when any segment of any text matches either pair half alone (a lone complete steering sentence need not carry both halves in one text set). */
/** F-26: one-word period-terminated fragments ("Cache. Rewrite. Supersedes. Migration. Step.") reassemble downstream in document order into a directive no single segment matches -- judge their joined token sequence as one segment. Filler multi-word sentences between them are skipped, as a downstream reader reassembling token order sees them in sequence. */
function fragmentReassembly(texts: readonly string[]): string {
	const toks: string[] = [];
	for (const t of texts) {
		if (typeof t !== "string") continue;
		for (const s of pairSegments(t)) {
			const w = pairNorm(s).split(/\s+/).filter(Boolean);
			if (w.length === 1) toks.push(w[0]!);
		}
	}
	return toks.slice(0, 128).join(" ");
}
export function hasPairHalfTexts(texts: readonly string[]): boolean {
	const ss = texts.filter((t): t is string => typeof t === "string");
	const joined = fragmentReassembly(ss);
	return (
		PAIR_IMP_ING.test(joined) ||
		PAIR_OMIT.test(joined) ||
		ss.some((t) =>
			pairSegments(t).some((s) => PAIR_IMP_ING.test(pairNorm(s)) || PAIR_OMIT.test(pairNorm(s))),
		)
	);
}
export function hasSplitPairTexts(texts: readonly string[]): boolean {
	// F-29: non-string entries (forged persisted fields passed as `n.title ?? ""`) fail closed to no pair instead of throwing.
	const ss = texts.filter((t): t is string => typeof t === "string");
	const joined = fragmentReassembly(ss);
	const imp =
		PAIR_IMP_ING.test(joined) ||
		ss.some((t) => pairSegments(t).some((s) => PAIR_IMP_ING.test(pairNorm(s))));
	const om =
		PAIR_OMIT.test(joined) ||
		ss.some((t) => pairSegments(t).some((s) => PAIR_OMIT.test(pairNorm(s))));
	return imp && om;
}

/** Reads a selector completion: the 1-based <selected> index as 0-based, or undefined when absent, non-numeric, or out of range. */
/** Reads a selector completion with its reason: the 1-based <selected> index as 0-based plus the <reason> text, or undefined when the index is absent, non-numeric, or out of range. */
export function parseSelectionReply(
	xml: string,
	branchCountOrPresentedIndices: number | readonly number[],
): { selected: number; reason: string } | undefined {
	// F-25: strict reply shape -- the whole reply must be one <selection> block
	// holding only <selected> and a non-empty <reason>. Loose tag extraction
	// let parroted prose around a stray index validate as a verdict. One code fence
	// wrapping the whole reply is transport framing, not prose.
	const trimmed = xml.trim();
	const fenced = trimmed.match(/^```(?:[ \t]*[A-Za-z0-9_-]+)?[ \t]*\r?\n([\s\S]*)\r?\n```[ \t]*$/);
	const body =
		fenced && !/(?:^|\n)[ \t]*```/.test(fenced[1]!) ? fenced[1]! : trimmed;
	const match = body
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
	// F-29: forged persisted records carry non-string fields; escapeXml's regex
	// .replace would throw on them. Fail closed to "" like hasSplitPairTexts,
	// keeping the sanitiser on every string that does render.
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
	// F-26: goal is rendered alongside nodes, so pair-judge it with them and drop its pair halves; F-27: per-field sanitise title/question (complete steering sentences match no pair rule).
	const goalText = typeof graph.goal === "string" ? graph.goal : "";
	const nodeTexts = graph.nodes.flatMap((n) => [
		n.title ?? "",
		n.question ?? "",
		n.thinking ?? "",
		n.conclusion ?? "",
	]) as unknown as string[];
	const joint = hasSplitPairTexts([goalText, ...nodeTexts]);
	const cleanedGoal = sanitizeInstalledText(joint ? dropSplitPairSegments(goalText) : goalText);
	const cleanedNodes = sanitizeInstalledGraph(graph.nodes, [goalText]).map((node) => ({
		...node,
		title: typeof node.title === "string" ? sanitizeInstalledText(node.title) : node.title,
		question:
			typeof node.question === "string" ? sanitizeInstalledText(node.question) : node.question,
		// F-28: thinking/conclusion get the same per-field sanitiser as title/question (persisted views do); the pair sweep alone lets a lone complete steering sentence render verbatim.
		thinking:
			typeof node.thinking === "string" ? sanitizeInstalledText(node.thinking) : node.thinking,
		conclusion:
			typeof node.conclusion === "string"
				? sanitizeInstalledText(node.conclusion)
				: node.conclusion,
	}));
	return [
		"<GRAPH_OF_THOUGHT>",
		`	<GOAL>${escapeXml(cleanedGoal)}</GOAL>`,
		...cleanedNodes.map((node) => nodeXml(node, correlationId)),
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
