// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Graph of Thought x Tree of Thought views of a finished plan: a structured, capped `GraphView` for tool results
 * and the MCP App, a Mermaid flowchart and a plain-text wave tree for chats. Derived from `SessionRecord.graph`
 * only; there is no second reasoning model. Every string comes from a model and is untrusted: it is flattened,
 * capped and, for Mermaid, reduced to a character whitelist inside quoted labels.
 */
import type { SessionRecord } from "../../../src/claude/state.ts";
import {
	hasPairHalfTexts,
	hasSplitPairTexts,
	isFallbackGraph,
	sanitizeInstalledGraph,
	sanitizeInstalledText,
	topoSort,
	workflowWaves,
} from "../../../src/think/graph.ts";
import { sanitizeNodePair, selectorCandidateText } from "../../../src/think/pipeline.ts";
import {
	NODE_KINDS,
	type NodeKind,
	type ThoughtNode,
	type TotEvidence,
} from "../../../src/think/types.ts";
import { splitRationaleSteps } from "../../../src/track/plan.ts";
import { promptAccounting } from "../../../src/think/double-uplift.ts";
import { allocateBranches } from "../../../src/think/shape.ts";

export interface GraphViewNode {
	/** Model-supplied id, one line, at most 40 chars. */
	id: string;
	/** One line, at most 120 chars. */
	title: string;
	kind: NodeKind;
	/** Collapsed to one paragraph, at most 1000 chars. */
	question: string;
	/** Ids present in this graph; unknown ids dropped. */
	dependsOn: string[];
	/** 1-based dependency level. */
	wave: number;
	/** Tree of Thought steps in order, each at most 600 chars, at most 12 per node. */
	steps: string[];
	/** At most 2000 chars. */
	conclusion: string;
	/** This node's fill was boilerplate (record.degraded has "fill:<id>"). */
	fallback?: true;
	/**
	 * Tree of Thought evidence (SHAPE S5.4). Never populated by `buildGraphView`:
	 * a persisted record carries no provenance, so its `totEvidence` cannot be
	 * authenticated as a genuine selector verdict and is always omitted here.
	 * (In-memory evidence at plan time is unaffected.)
	 */
	totEvidence?: TotEvidence;
}

interface GraphViewWave {
	wave: number;
	parallel: boolean;
	ids: string[];
}

export interface GraphView {
	version: 1;
	/** One line, at most 300 chars. */
	goal: string;
	/** Topological order. */
	nodes: GraphViewNode[];
	waves: GraphViewWave[];
	counts: { nodes: number; edges: number; waves: number; steps: number };
	degraded: { fills: string[] };
	/** Some field was cut by the caps above. */
	truncated?: true;
	/** F-26: the persisted nodes claim >48 branches in sum (forged or amplified spend); flagged here since totEvidence is never rendered for persisted records. */
	branchBudgetExceeded?: true;
	/** F-27 (round 3): stamp-derived prompt accounting from the persisted nodes' measured branch/selection attempts (retries/repair/internal attempts included), present only when stamps are recorded; absent stamps derive nothing here rather than displaying the nominal allocation as measured spend. */
	promptAccounting?: string;
	/** F-27: stamps were present but no stamp-derived line survived (e.g. duplicate ids); mirrors PlanView's accountingLaundered gate in host/view.ts. */
	accountingLaundered?: true;
}

const ID_MAX = 40;
const TITLE_MAX = 120;
const QUESTION_MAX = 1_000;
const STEP_MAX = 600;
const STEPS_MAX = 12;
const CONCLUSION_MAX = 2_000;
const GOAL_MAX = 300;
/** At most this many nodes are drawn; the pipeline itself never produces more than 8. */
const NODES_MAX = 24;
/** A record on disk may hold anything: bound the work before the real cap applies. */
const NODES_READ_MAX = 256;
const THINKING_READ_MAX = 100_000;

const LABEL_MAX = 44;
const TREE_GOAL_MAX = 160;
const TREE_TITLE_MAX = 60;

/** Fill and stroke per kind, chosen for contrast on light and dark chat backgrounds. */
const PALETTE: Record<NodeKind, { fill: string; stroke: string }> = {
	understand: { fill: "#dbeafe", stroke: "#1d4ed8" },
	decompose: { fill: "#e0e7ff", stroke: "#4338ca" },
	generate: { fill: "#dcfce7", stroke: "#15803d" },
	compare: { fill: "#fef9c3", stroke: "#a16207" },
	critique: { fill: "#fee2e2", stroke: "#b91c1c" },
	aggregate: { fill: "#ede9fe", stroke: "#6d28d9" },
	refine: { fill: "#ffedd5", stroke: "#c2410c" },
	synthesize: { fill: "#ccfbf1", stroke: "#0f766e" },
};
const TEXT_COLOR = "#0f172a";

/** Everything but letters, digits, space and `. , : + - _ / '` is replaced inside a Mermaid label. */
const LABEL_UNSAFE_RE = /[^\p{L}\p{N} .,:+_/'-]/gu;
const CONTROL_RE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
/** Controls other than line breaks and tabs; used where line structure is kept. */
const BLOCK_CONTROL_RE = /(?![\n\t])\p{Cc}|[\u202A-\u202E\u2066-\u2069]/gu;

interface Ctx {
	truncated: boolean;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** The first `max` UTF-16 code units, minus a trailing high surrogate that would be left without its pair. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	let end = Math.max(0, max);
	const last = text.charCodeAt(end - 1);
	if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
	return text.slice(0, end);
}

/** Cuts to at most `max` characters, ellipsis included, without splitting a surrogate pair. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${cut(text, Math.max(0, max - 1)).trimEnd()}…`;
}

/** One line: controls become spaces, whitespace collapses. */
function flat(value: unknown): string {
	return str(value).replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

function bound(text: string, max: number, ctx: Ctx): string {
	if (text.length <= max) return text;
	ctx.truncated = true;
	return clip(text, max);
}

/** Keeps line structure (conclusions carry lists), drops control characters and runs of blank lines. */
function block(value: unknown): string {
	return str(value)
		.replace(/\r\n?/g, "\n")
		.replace(BLOCK_CONTROL_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// F-27: mirror buildPlanView's quote-aware xmlDecodedText (src/host/view.ts) so xml
// halves carried only in comments, CDATA or attribute values are judged here too.
const decodeXmlEntities = (s: string): string =>
	s
		.replace(/&#x([0-9a-fA-F]+);/g, (m, h: string) => {
			const cp = Number.parseInt(h, 16);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/&#(\d+);/g, (m, d: string) => {
			const cp = Number(d);
			return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
// F-30: linear quote-aware tag-end scan (mirrors src/host/view.ts); a
// missing '>' scans to end-of-input once instead of once per '<' start.
function xmlTagEnd(xml: string, start: number): number {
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
function xmlDecodedText(xml: string): string {
	const parts: string[] = [];
	let last = 0;
	let pos = 0;
	for (;;) {
		const lt = xml.indexOf("<", pos);
		if (lt === -1) break;
		if (xml.startsWith("<![CDATA[", lt)) {
			const end = xml.indexOf("]]>", lt + 9);
			if (end === -1) break;
			parts.push(decodeXmlEntities(xml.slice(last, lt)), xml.slice(lt + 9, end));
			pos = last = end + 3;
			continue;
		}
		if (xml.startsWith("<!--", lt)) {
			const end = xml.indexOf("-->", lt + 4);
			if (end === -1) break;
			parts.push(decodeXmlEntities(xml.slice(last, lt)), xml.slice(lt + 4, end));
			pos = last = end + 3;
			continue;
		}
		// F-27: one-pass tag scan -- stop at the next unquoted '<' instead of
		// rescanning to a distant '>' from every '<' start (mirrors view.ts).
		let end = -1;
		let innerLt = -1;
		{
			let quote = "";
			for (let i = lt + 1; i < xml.length; i++) {
				const ch = xml[i]!;
				if (quote) {
					if (ch === quote) quote = "";
				} else if (ch === '"' || ch === "'") quote = ch;
				else if (ch === ">") { end = i; break; }
				else if (ch === "<") { innerLt = i; break; }
			}
		}
		if (end === -1 && innerLt === -1) break;
		if (innerLt !== -1) { pos = innerLt; continue; }
		parts.push(decodeXmlEntities(xml.slice(last, lt)));
		for (const a of xml
			.slice(lt, end + 1)
			.matchAll(/\b[\w:-]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g))
			parts.push(decodeXmlEntities(a[1] ?? a[2] ?? a[3] ?? ""));
		parts.push(" ");
		pos = last = end + 1;
	}
	parts.push(decodeXmlEntities(xml.slice(last)));
	return parts.join(" ");
}

function isNodeKind(value: unknown): value is NodeKind {
	return typeof value === "string" && (NODE_KINDS as readonly string[]).includes(value);
}

/** Steps as the tracker derives them (`nodeSteps` in src/track/plan.ts): a node with no rationale still has one. */
function nodeSteps(thinking: string, conclusion: string, question: string): string[] {
	const steps = splitRationaleSteps(thinking);
	return steps.length > 0 ? steps : [conclusion || question];
}

/**
 * The structured view of a finished plan. Null when there is no graph, no nodes, or only the boilerplate fallback
 * graph. Hostile or malformed input (duplicate ids, unknown, self or cyclic dependencies, oversized text) is repaired:
 * the result is always an acyclic graph with unique ids.
 */
export function buildGraphView(record: SessionRecord): GraphView | null {
	const graph = record?.graph;
	if (!graph || typeof graph !== "object" || !Array.isArray(graph.nodes)) return null;
	const items = graph.nodes.filter(
		(item): item is ThoughtNode => typeof item === "object" && item !== null,
	);
	if (items.length === 0) return null;
	if (isFallbackGraph({ goal: graph.goal, nodes: items })) return null;

	const ctx: Ctx = { truncated: false };
	const readAll = items.slice(0, NODES_READ_MAX);
	if (readAll.length < items.length) ctx.truncated = true;
	// F-26: drop duplicate/empty raw-id nodes first-wins, exactly as buildPlanView, so both views render the same node set (accounting below still reads readAll, whose stamp gate rejects duplicates).
	const seenRawIdsRender = new Set<string>();
	const read = readAll.filter((item) => {
		// F-28 (round 2): dedupe by trimmed id (the rendered identity below), matching buildPlanView, so ' n1 ' and 'n1' are the same node in both views.
		if (typeof item.id !== "string" || item.id.trim() === "" || seenRawIdsRender.has(item.id.trim()))
			return false;
		seenRawIdsRender.add(item.id.trim());
		return true;
	});
	if (read.length < readAll.length) ctx.truncated = true;

	// Unique, bounded ids. The first node with a given id owns it (dependencies resolve to it); later duplicates,
	// empty ids and ids that collide once cut get a generated one.
	const taken = new Set<string>();
	const ids: string[] = read.map(() => "");
	const byRaw = new Map<string, string>();
	for (const [i, item] of read.entries()) {
		const raw = str(item.id).trim();
		if (!raw || byRaw.has(raw)) continue;
		const id = bound(flat(raw), ID_MAX, ctx);
		if (!id || taken.has(id)) continue;
		taken.add(id);
		ids[i] = id;
		byRaw.set(raw, id);
	}
	for (const [i, item] of read.entries()) {
		if (ids[i]) continue;
		let id = `n${i + 1}`;
		for (let n = 2; taken.has(id); n++) id = `n${i + 1}-${n}`;
		taken.add(id);
		ids[i] = id;
		const raw = str(item.id).trim();
		if (raw && !byRaw.has(raw)) byRaw.set(raw, id);
	}

	// Dependencies resolved to view ids: unknown, self and repeated ones dropped.
	const skeleton: ThoughtNode[] = read.map((item, i) => {
		const own = ids[i]!;
		const deps: string[] = [];
		for (const dep of Array.isArray(item.dependsOn) ? item.dependsOn : []) {
			const id = byRaw.get(str(dep).trim());
			if (id !== undefined && id !== own && !deps.includes(id)) deps.push(id);
		}
		return {
			id: own,
			title: "",
			kind: isNodeKind(item.kind) ? item.kind : "critique",
			question: "",
			dependsOn: deps,
		};
	});

	// Dependencies first; nodes caught in a cycle come last, in input order, so a back edge is detectable by position.
	const ordered = topoSort(skeleton);
	if (ordered.length > NODES_MAX) ctx.truncated = true;
	const kept = ordered.slice(0, NODES_MAX);
	const position = new Map(kept.map((node, i) => [node.id, i] as const));
	const acyclic: ThoughtNode[] = kept.map((node, i) => ({
		...node,
		dependsOn: node.dependsOn.filter((dep) => {
			const at = position.get(dep);
			return at !== undefined && at < i;
		}),
	}));
	const waves = workflowWaves({ goal: "", nodes: acyclic });

	const degraded = new Set<string>();
	for (const entry of Array.isArray(record.degraded) ? record.degraded : []) {
		if (typeof entry === "string" && entry.startsWith("fill:"))
			degraded.add(entry.slice("fill:".length).trim());
	}

	const sourceById = new Map<string, ThoughtNode>();
	// F-26/F-27: cap every forged text field at source (262144) BEFORE jointTexts,
	// sanitizeInstalledGraph and per-node sanitisation, so multi-MB fields bound work.
	const cappedGoalText = str(graph.goal).slice(0, 262144);
	// F-28: bound total materialised capped text across all read nodes before
	// the 1MiB joint budget runs -- slice-copying 256 nodes x 4 near-cap
	// fields first allocates hundreds of MiB on a forged record. Genuine
	// records are far below this; past the budget fields fail closed to ""
	// and the joint loop below flags truncation.
	let cappedFieldBudget = 4 * 1024 * 1024;
	const capField = <T>(v: T): T => {
		if (typeof v !== "string") return v;
		const take = Math.min(v.length, 262144, Math.max(0, cappedFieldBudget));
		cappedFieldBudget -= take;
		return v.length === take ? v : (v.slice(0, take) as T);
	};
	const cappedRead = read.map((item) => ({
		...item,
		title: capField(item.title),
		question: capField(item.question),
		thinking: capField(item.thinking),
		conclusion: capField(item.conclusion),
	}));
	// F-26: cross-node split halves are dropped graph-wide before per-node rendering, so they cannot rejoin in steps/conclusions.
	// F-30: build jointTexts incrementally against the 1MiB joint budget --
	// check each field's capped length before slicing/copying it, so a forged
	// record's near-cap fields (4096 subIssues x 262144 alone) are never fully
	// materialised before truncation. Node fields reuse cappedRead strings.
	const jointTexts: string[] = [];
	let jointTruncated = false;
	{
		const JOINT_BUDGET = 1048576;
		let jointRemaining = JOINT_BUDGET;
		const pushJoint = (source: string): void => {
			const cappedLen = source.length > 262144 ? 262144 : source.length;
			if (cappedLen === 0) {
				jointTexts.push("");
				return;
			}
			if (cappedLen <= jointRemaining) {
				jointTexts.push(source.length === cappedLen ? source : source.slice(0, cappedLen));
				jointRemaining -= cappedLen;
			} else {
				jointTruncated = true;
				if (jointRemaining > 0) {
					jointTexts.push(source.slice(0, jointRemaining));
					jointRemaining = 0;
				} else jointTexts.push("");
			}
		};
		pushJoint(flat(cappedGoalText));
		// F-26: a forged record may carry non-string node fields ({} / number / array);
		// coerce through str() so hasSplitPairTexts never reaches text.split on them.
		for (const n of cappedRead) {
			pushJoint(str(n.title));
			pushJoint(str(n.question));
			pushJoint(str(n.thinking));
			pushJoint(str(n.conclusion));
		}
		if (Array.isArray(record.clarifications)) {
			for (const c of record.clarifications
				.slice(0, 256)
				.filter((c) => typeof c === "object" && c !== null && !Array.isArray(c))) {
				// F-28: bound clarification text materialised into jointTexts by the
				// remaining budget (length checked O(1) before any slice), like
				// subIssues below -- near-cap fields past the budget fail closed.
				for (const field of [c.question, c.answer, c.default]) {
					if (typeof field !== "string" || field.length === 0) {
						jointTexts.push("");
						continue;
					}
					if (jointRemaining <= 0) {
						jointTruncated = true;
						continue;
					}
					const take = Math.min(field.length, 262144, jointRemaining);
					jointTexts.push(field.slice(0, take));
					jointRemaining -= take;
					if (field.length > take) jointTruncated = true;
				}
			}
		}
		if (Array.isArray(record.plan?.subIssues)) {
			for (const row of record.plan.subIssues.slice(0, 4096)) {
				if (typeof row?.item !== "string") continue;
				if (jointRemaining <= 0 && row.item.length > 0) {
					jointTruncated = true;
					continue;
				}
				const take = Math.min(row.item.length, 262144, jointRemaining);
				const stripped = row.item.slice(0, take).replace(/^\[[^\]]*\]\s*/, "");
				jointTexts.push(stripped);
				jointRemaining -= stripped.length;
				if (row.item.length > take) jointTruncated = true;
			}
		}
		// F-30: cap before decoding (mirroring buildPlanView's safeXml gate) so oversize xml is never decoded.
		pushJoint(
			typeof record.result?.xml === "string" && record.result.xml.length <= 262144
				? xmlDecodedText(record.result.xml.slice(0, 262144))
				: "",
		);
		if (jointTruncated) ctx.truncated = true;
	}
	if (
		(Array.isArray(record.clarifications) && record.clarifications.length > 256) ||
		(Array.isArray(record.plan?.subIssues) && record.plan.subIssues.length > 4096)
	) {
		jointTruncated = true;
		ctx.truncated = true;
	}
	const jointSplitPairEarly = hasSplitPairTexts(jointTexts) || jointTruncated;
	const cleanRead = jointSplitPairEarly ? cappedRead : sanitizeInstalledGraph(cappedRead, jointTexts);
	for (const [i, item] of cleanRead.entries()) sourceById.set(ids[i]!, item);
	const dependsById = new Map(acyclic.map((node) => [node.id, node.dependsOn] as const));
	const waveOf = new Map<string, number>();
	for (const wave of waves) for (const id of wave.ids) waveOf.set(id, wave.wave);
	// F-23/F-26: persisted totEvidence is never rendered (see viewTotEvidence
	// note on GraphViewNode.totEvidence), so the shape flags/shape block that
	// used to gate it are not read at all here -- a forged flags value (null
	// entries, non-iterable) cannot throw and needs no evidence omission.

	// F-27: align with buildPlanView, which pair-judges clarification answers/recommended and step titles against node texts and blanks the node half -- judge those extra texts against the node fields here too (including a sanitiser-dropped extra half paired with any pair half in the nodes), so the same record never attests a conclusion in GraphView that PlanView blanks.
	// F-26: mirror buildPlanView exactly -- blank only a node carrying a pair half itself (nodePair) when a split pair exists in the joint raw texts; never blank innocent siblings on extra-text evidence alone.
	const jointSplitPair = jointSplitPairEarly;
	const built = new Map<string, GraphViewNode>();
	for (const id of position.keys()) {
		const source = sourceById.get(id)!;
		const raw = str(source.id).trim();
		let thinking = source.degraded ? "" : str(source.thinking);
		if (thinking.length > THINKING_READ_MAX) {
			thinking = cut(thinking, THINKING_READ_MAX);
			ctx.truncated = true;
		}
		// Persisted thinking/conclusion are unauthenticated record text:
		// render only after the independent installed-text sanitisation.
		const nodeJoint =
			jointSplitPair &&
			hasPairHalfTexts([
				str(source.title),
				str(source.question),
				str(source.thinking),
				str(source.conclusion),
			]);
		const [sanThinking, sanConclusion] = nodeJoint
			? (["", ""] as const)
			: sanitizeNodePair(thinking, block(source.conclusion));
		thinking = nodeJoint ? "" : sanThinking;
		const conclusion = source.degraded || nodeJoint ? "" : sanConclusion;
		// F-27: persisted question text is unauthenticated steering surface
		// exactly like thinking/conclusion: sanitise before it can ride
		// verbatim into nodeSteps or the rendered question field.
		const question = nodeJoint
			? ""
			: sanitizeInstalledText(selectorCandidateText(flat(source.question)));
		const steps = nodeSteps(thinking, conclusion, question);
		if (steps.length > STEPS_MAX) ctx.truncated = true;
		const node: GraphViewNode = {
			id,
			title: nodeJoint
				? ""
				: bound(sanitizeInstalledText(selectorCandidateText(flat(source.title))), TITLE_MAX, ctx),
			kind: isNodeKind(source.kind) ? source.kind : "critique",
			question: bound(question, QUESTION_MAX, ctx),
			dependsOn: [...(dependsById.get(id) ?? [])],
			wave: waveOf.get(id) ?? 1,
			steps: steps
				.slice(0, STEPS_MAX)
				.map((step) => bound(flat(step), STEP_MAX, ctx))
				.filter((step) => step.length > 0),
			conclusion: bound(conclusion, CONCLUSION_MAX, ctx),
		};
		if (degraded.has(raw) && byRaw.get(raw) === id) node.fallback = true;
		built.set(id, node);
	}

	const nodes: GraphViewNode[] = [];
	for (const wave of waves) for (const id of wave.ids) nodes.push(built.get(id)!);

	const view: GraphView = {
		version: 1,
		goal: bound(
			jointSplitPair && hasPairHalfTexts([flat(cappedGoalText)])
				? ""
				: sanitizeInstalledText(selectorCandidateText(flat(cappedGoalText))),
			GOAL_MAX,
			ctx,
		),
		nodes,
		waves: waves.map((wave) => ({ wave: wave.wave, parallel: wave.parallel, ids: [...wave.ids] })),
		counts: {
			nodes: nodes.length,
			edges: nodes.reduce((sum, node) => sum + node.dependsOn.length, 0),
			waves: waves.length,
			steps: nodes.reduce((sum, node) => sum + node.steps.length, 0),
		},
		degraded: { fills: nodes.filter((node) => node.fallback).map((node) => node.id) },
	};
	if (ctx.truncated) view.truncated = true;
	// F-26: persisted totEvidence is omitted above, so flag a forged record
	// whose own nodes claim more branches than the 48 ceiling.
	let claimedBranches = 0;
	for (const item of readAll) {
		const evidence = item.totEvidence;
		const candidates = [
			item.branchAttempts,
			item.allocatedBranches,
			Array.isArray(item.branches) ? item.branches.length : undefined,
			evidence?.allocatedBranches,
			Array.isArray(evidence?.branches) ? evidence.branches.length : undefined,
		].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
		claimedBranches += candidates.length > 0 ? Math.max(...candidates) : 0;
	}
	if (claimedBranches > 48) view.branchBudgetExceeded = true;
	// F-25: shape.branchBudget.used (incl. overflow in older records) governs
	// too; never present under-ceiling spend when the recorded used exceeds it.
	const shapeUsed = (graph as { shape?: { branchBudget?: { used?: unknown } } }).shape?.branchBudget
		?.used;
	if (typeof shapeUsed === "number" && shapeUsed > 48) view.branchBudgetExceeded = true;
	const shapeFlags = (graph as { shape?: { flags?: unknown } }).shape?.flags;
	if (
		Array.isArray(shapeFlags) &&
		shapeFlags.some(
			(f) =>
				typeof f === "object" &&
				f !== null &&
				(f as { code?: unknown }).code === "branch_budget_exceeded",
		)
	)
		view.branchBudgetExceeded = true;
	// F-27 (round 3): surface measured spend from valid stamps instead of discarding it for the kind-derived nominal allocation.
	// F-30: stamp evidence reads readAll (same sliced raw set stampedLine scans), not deduped read, so duplicate-id stamped records agree with PlanView.
	const hasStamp = readAll.some(
		(item) =>
			(Number.isInteger(item.branchAttempts) && (item.branchAttempts ?? -1) >= 0) ||
			(Number.isInteger(item.selectionAttempts) && (item.selectionAttempts ?? -1) >= 0),
	);
	// F-28: stamps and a recorded line come from the same unauthenticated
	// persisted record, so self-consistency is not authentication -- a
	// forged record with self-consistent stamps and a matching forged line
	// must not be presented as measured spend. Never honour the recorded
	// line verbatim and never label it "(measured)": stamp-derived spend
	// from a persisted record is labelled (derived), matching host/view.ts.
	// F-26 (round 4): a fully stamped record displays its stamp sums, exactly
	// as src/host/view.ts measuredPromptAccounting does for the same record
	// (labelled (derived): stamps+line from one persisted record are not
	// authentication). Partial/invalid stamps fall back to the unstamped
	// derivation below, so the two views never disagree on a stamped record.
	let stampedLine = ((): string | undefined => {
		let branches = 0;
		let selections = 0;
		let missingBranch = 0;
		let missingSelection = 0;
		let stampedAny = false;
		const seenStampIds = new Set<string>();
		for (const item of readAll) {
			// F-28: duplicate/empty raw ids reject stamp accounting, matching measuredPromptAccounting in src/host/view.ts.
			if (typeof item.id !== "string" || item.id.trim() === "" || seenStampIds.has(item.id.trim()))
				return undefined;
			seenStampIds.add(item.id.trim());
			if (!isNodeKind(item.kind)) return undefined;
			// F-28: partial stamps are genuine (branch-phase degraded node: branchAttempts only) and a reported zero-attempt call stamps 0; missing contributes 0, present-but-invalid rejects. The derived-floor guard after derivedLine rejects laundered low sums.
			if (
				item.branchAttempts !== undefined &&
				(!Number.isInteger(item.branchAttempts) || item.branchAttempts < 0)
			)
				return undefined;
			if (
				item.selectionAttempts !== undefined &&
				(!Number.isInteger(item.selectionAttempts) || item.selectionAttempts < 0)
			)
				return undefined;
			if (item.branchAttempts === undefined && item.selectionAttempts !== undefined) missingBranch++;
			if (item.selectionAttempts === undefined && item.branchAttempts !== undefined) missingSelection++;
			if (item.branchAttempts === undefined && item.selectionAttempts === undefined) continue;
			stampedAny = true;
			branches += item.branchAttempts ?? 0;
			selections += item.selectionAttempts ?? 0;
		}
		if (!stampedAny) return undefined;
		// F-27: over-ceiling (>48) stamp sums are rejected like host/view
		// measuredPromptAccounting -- fall back to the derived line (no
		// '80 branches') with branchBudgetExceeded flagged, so both views agree.
		if (branches > 48) return undefined;
		// F-28: stamp sums below the trim-aware derived floor are laundered low spend -- enforced against derivedLine below (a flat 5/node floor rejected genuine partial-stamp records).
		// F-28: a recorded line mismatching the stamp sums is unauthenticated,
		// exactly as host/view measuredPromptAccounting treats it: fall back
		// to the unstamped derivation below instead of showing stamp sums.
		const recorded = record.promptAccounting;
		if (typeof recorded === "string") {
			const m =
				/^1 graph \+ (\d+) node trees \((\d+) branches \+ (\d+) selections\) \+ 2 uplifts = (\d+)$/.exec(
					recorded,
				);
			// F-29: partial stamps (branch-phase degraded node: branchAttempts only) mismatch a recorded line counting its derived selection by exactly the partial nodes -- yield the stamp line instead of falling back to derived accounting, matching src/host/view.ts. Fully-stamped mismatches still reject.
			const exactMatch =
				m &&
				Number(m[1]) === seenStampIds.size &&
				Number(m[2]) === branches &&
				Number(m[3]) === selections &&
				Number(m[4]) === branches + selections + 3;
			const adjustedMatch =
				m &&
				Number(m[1]) === seenStampIds.size &&
				Number(m[2]) === branches + missingBranch &&
				Number(m[3]) === selections + missingSelection &&
				Number(m[4]) === branches + missingBranch + selections + missingSelection + 3;
			// F-26: exact stamp/line match is the genuine shape -- honour it (adjustedMatch includes exact).
			if (!adjustedMatch) return undefined;
		}
		return `1 graph + ${seenStampIds.size} node trees (${branches} branches + ${selections} selections) + 2 uplifts = ${branches + selections + 3}`;
	})();
	// F-27: dedupe by raw id first-wins (dropping empty/non-string/array entries), matching host/view.ts unstampedNodes, so a duplicate-id stamped record derives the same totals in both views even though rendered duplicates carry generated view ids.
	const seenRawIds = new Set<string>();
	const unstamped = read
		.map((item, i) => ({ item, i }))
		.filter(({ item }) => {
			if (
				Array.isArray(item) ||
				typeof item.id !== "string" ||
				item.id.trim() === "" ||
				seenRawIds.has(item.id.trim())
			)
				return false;
			seenRawIds.add(item.id.trim());
			return true;
		})
		.map(({ item, i }) => {
			const copy: Record<string, unknown> = {
				...(item as unknown as Record<string, unknown>),
				id: ids[i],
			};
			// F-27: judge degraded on the ORIGINAL node (see src/host/view.ts): forged degraded on a filled/evidenced node is stripped so its kind default counts; only genuinely empty degraded keeps promptAccounting's zero exemption.
			const origHasFill =
				(typeof copy.conclusion === "string" && copy.conclusion.trim() !== "") ||
				(typeof copy.thinking === "string" && copy.thinking.trim() !== "") ||
				(Array.isArray(copy.branches) && copy.branches.length > 0) ||
				(typeof copy.totEvidence === "object" && copy.totEvidence !== null);
			delete copy.branchAttempts;
			delete copy.selectionAttempts;
			delete copy.allocatedBranches;
			delete copy.branches;
			delete copy.totEvidence;
			delete copy.selectedBranch;
			if (origHasFill) delete copy.degraded;
			// F-29: strip degraded (see src/host/view.ts unstampedNodes):
			// promptAccounting counts a genuinely empty degraded node as zero
			// (branches/evidence stripped above, so no fill resurrects it), while
			// a forged degraded stamp on a filled node still counts its kind
			// default. Deleting it here made the partial-stamp fallback diverge.
			// F-28: a bogus/missing kind floors to critique (max default), matching
			// src/host/view.ts unstampedNodes, never MIN_BRANCHES via deletion.
			if (!isNodeKind(copy.kind)) copy.kind = "critique";
			return copy;
		}) as unknown as ThoughtNode[];
	// F-28: allocate (trimming kind defaults to the 48 ceiling) BEFORE deriving
	// the displayed line, so the displayed (derived) accounting and the >48
	// flag below read the same trim-aware total for a compliant 8-node graph.
	allocateBranches(unstamped);
	const derivedLine = promptAccounting(unstamped);
	const derivedMatch = /^\d+ graph \+ \d+ node trees \((\d+) branches/.exec(derivedLine);
	if (derivedMatch && Number(derivedMatch[1]) > 48) view.branchBudgetExceeded = true;
	// F-30: below-floor stamp sums are laundered (mirroring measuredPromptAccounting in host/view.ts) even when no recorded line corroborates them.
	if (stampedLine !== undefined && derivedMatch) {
		const sm = /^\d+ graph \+ \d+ node trees \((\d+) branches/.exec(stampedLine);
		if (sm && Number(sm[1]) < Number(derivedMatch[1])) stampedLine = undefined;
	}
	const stampedMatch =
		stampedLine !== undefined
			? /^\d+ graph \+ \d+ node trees \((\d+) branches/.exec(stampedLine)
			: null;
	if (
		stampedLine !== undefined &&
		stampedMatch &&
		derivedMatch &&
		Number(stampedMatch[1]) >= Number(derivedMatch[1])
	)
		view.promptAccounting = `${stampedLine} (derived)`;
	else if (hasStamp) view.promptAccounting = `${derivedLine} (derived)`;
	// F-27: mirror host/view.ts accountingLaundered -- stamps present but no stamp-derived line survives (duplicate ids, invalid/mismatching stamps, or sums below the derived floor) flags the forgery instead of presenting the derived line clean.
	if (
		hasStamp &&
		(stampedLine === undefined ||
			(stampedMatch !== null &&
				derivedMatch !== null &&
				Number(stampedMatch[1]) < Number(derivedMatch[1])))
	)
		view.accountingLaundered = true;
	// F-28: duplicate/empty raw ids dropped from the rendered set (first-wins, matching PlanView) flag the record laundered even without stamps, so GraphView never attests a clean node set PlanView suppresses.
	if (read.length < readAll.length) view.accountingLaundered = true;
	return view;
}

/** A Mermaid label body: whitelisted characters only, so no quote, bracket, tag or directive can survive. */
function labelText(value: string): string {
	return value.replace(LABEL_UNSAFE_RE, " ").replace(/\s+/g, " ").trim();
}

function nodeLabel(node: GraphViewNode, position: number): string {
	const joined = [labelText(node.id), labelText(node.title)]
		.filter((part) => part.length > 0)
		.join(": ");
	return clip(joined || `node ${position}`, LABEL_MAX);
}

/**
 * Mermaid flowchart source, no fences. Node ids are positional and subgraph ids and labels come from numbers, so the
 * model's text appears only inside double-quoted, sanitized node labels.
 */
export function renderMermaid(view: GraphView): string {
	const nodes = view.nodes.slice(0, NODES_MAX);
	const index = new Map<string, number>();
	for (const [i, node] of nodes.entries()) if (!index.has(node.id)) index.set(node.id, i);
	const placed = new Set<number>();
	const lines = ["flowchart TD"];
	for (const [w, wave] of view.waves.entries()) {
		const members = wave.ids
			.map((id) => index.get(id))
			.filter((i): i is number => i !== undefined && !placed.has(i));
		if (members.length === 0) continue;
		lines.push(`  subgraph W${w + 1}["Wave ${w + 1}${wave.parallel ? " - parallel" : ""}"]`);
		for (const i of members) {
			placed.add(i);
			lines.push(`    N${i + 1}["${nodeLabel(nodes[i]!, i + 1)}"]`);
		}
		lines.push("  end");
	}
	const edges = new Set<string>();
	for (const [i, node] of nodes.entries()) {
		if (!placed.has(i)) continue;
		for (const dep of node.dependsOn) {
			const from = index.get(dep);
			if (from === undefined || from === i || !placed.has(from)) continue;
			edges.add(`  N${from + 1} --> N${i + 1}`);
		}
	}
	lines.push(...edges);
	const byKind = new Map<NodeKind, number[]>();
	for (const [i, node] of nodes.entries()) {
		if (!placed.has(i)) continue;
		const kind = isNodeKind(node.kind) ? node.kind : "understand";
		byKind.set(kind, [...(byKind.get(kind) ?? []), i + 1]);
	}
	for (const kind of NODE_KINDS) {
		const members = byKind.get(kind);
		if (!members) continue;
		const { fill, stroke } = PALETTE[kind];
		lines.push(`  classDef ${kind} fill:${fill},stroke:${stroke},color:${TEXT_COLOR}`);
		lines.push(`  class ${members.map((n) => `N${n}`).join(",")} ${kind}`);
	}
	return lines.join("\n");
}

const pad = (text: string, width: number): string =>
	text + " ".repeat(Math.max(0, width - text.length));

/** Plain-text wave tree: one aligned line per node, every model string collapsed to one line. */
export function renderTree(view: GraphView): string {
	const lines = [`Goal: ${clip(flat(view.goal), TREE_GOAL_MAX)}`];
	const byId = new Map(view.nodes.map((node) => [node.id, node] as const));
	const rows: Array<{
		wave: number;
		id: string;
		title: string;
		kind: string;
		steps: string;
		after: string;
	}> = [];
	for (const [w, wave] of view.waves.entries()) {
		for (const id of wave.ids) {
			const node = byId.get(id);
			if (!node) continue;
			const count = node.steps.length;
			rows.push({
				wave: w,
				id: clip(flat(node.id), ID_MAX),
				title: clip(flat(node.title), TREE_TITLE_MAX) || "(untitled)",
				kind: `[${flat(node.kind)}]`,
				steps: `${count} ${count === 1 ? "step" : "steps"}`,
				after:
					node.dependsOn.length > 0
						? `after ${node.dependsOn.map((dep) => clip(flat(dep), ID_MAX)).join(", ")}`
						: "",
			});
		}
	}
	const width = (pick: (row: (typeof rows)[number]) => string): number =>
		rows.reduce((max, row) => Math.max(max, pick(row).length), 0);
	const idW = width((row) => row.id);
	const titleW = width((row) => row.title);
	const kindW = width((row) => row.kind);
	const stepsW = width((row) => row.steps);
	for (const [w, wave] of view.waves.entries()) {
		const members = rows.filter((row) => row.wave === w);
		if (members.length === 0) continue;
		lines.push(`Wave ${w + 1}${wave.parallel ? " (parallel)" : ""}`);
		for (const row of members) {
			const cells = [
				pad(row.id, idW),
				pad(row.title, titleW),
				pad(row.kind, kindW),
				pad(row.steps, stepsW),
				row.after,
			];
			lines.push(`  ${cells.join("  ")}`.trimEnd());
		}
	}
	return lines.join("\n");
}

/** Fenced block whose fence is longer than any backtick run inside, so the content cannot close it. */
export function fenced(text: string, info = ""): string {
	let longest = 0;
	for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}${info}\n${text}\n${fence}`;
}

/** Shown when the caps cut the view, so a client that displays only text can tell it is incomplete. */
const TRUNCATED_NOTE =
	'Note: this view is shortened (some nodes or steps were left out). Call ultrathink_result with detail "full" for the whole plan.';

/** The plan-text block: heading, one instruction for the chat model, the wave tree first and the diagram second. */
export function renderGraphBlock(view: GraphView): string {
	return [
		"## Graph of Thought x Tree of Thought",
		"Show the user the wave tree below first, unchanged, in a code block. If your interface renders Mermaid, also show the diagram after it as a mermaid code block.",
		fenced(renderTree(view), "text"),
		...(view.truncated === true ? [TRUNCATED_NOTE] : []),
		fenced(renderMermaid(view), "mermaid"),
	].join("\n\n");
}
