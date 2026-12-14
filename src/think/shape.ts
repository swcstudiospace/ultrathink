// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// GoT×ToT call shape (SHAPE.md, programme P-SPE-23 Wave 2, enhancements 1-3):
// node sizing (§2), variable ToT branching by node kind (§§3-4), the wave-bundled
// selector (§5), shape-violation flags and the plan-record shape block (§7).
// Shape edition: got-tot-shape/1 (§7.3). Any change to sizing, allocation,
// selector grouping or the call sequence bumps the edition major.

import { dependencyLevels } from "./graph.ts";
import {
	MAX_BRANCHES,
	MAX_NODES,
	MIN_BRANCHES,
	MIN_NODES,
	type NodeKind,
	type SelectorMode,
	type ThoughtGraph,
	type ThoughtNode,
	type TotEvidence,
} from "./types.ts";

const SHAPE_EDITION = "got-tot-shape/1";

/** Hard ceiling on summed branch answers per plan (SHAPE §4.2). */
export const BRANCH_BUDGET = 48;

/** One ToT lens: the five base lenses plus the second-pass variants of §3.1, in branch order. */
export interface TotLens {
	name: string;
	instruction: string;
}

export const TOT_LENSES: readonly TotLens[] = [
	{
		name: "direct",
		instruction: "Take the most direct, minimal-change path that fully answers the node.",
	},
	{
		name: "robust",
		instruction:
			"Take the risk-first path: prioritize edge cases, failure modes, and verifiability.",
	},
	{
		name: "complete",
		instruction:
			"Take the most complete long-term path: prioritize completeness and durable design over short-term minimalism.",
	},
	{
		name: "contrarian",
		instruction:
			"Steel-man the strongest objection to the emerging answer and resolve it before concluding.",
	},
	{
		name: "evidence",
		instruction:
			"Ground every step in observable repository evidence: name the files, commands, and checks that prove it.",
	},
	{
		name: "robust-2",
		instruction:
			"Take the risk-first path applied to the branch set itself: start from the failure mode the other branches share (their common blind spot) and resolve it before concluding.",
	},
	{
		name: "evidence-2",
		instruction:
			"Ground every step only in artefacts that already exist today (files, state records, measured numbers): no proposed artefact may be cited as evidence.",
	},
	{
		name: "complete-2",
		instruction:
			"Take the most complete long-term path with an explicit cost statement: name what the long-term path costs in calls, latency and sequencing, and conclude only if the cost is justified.",
	},
];

/** Lens composition by allocated count (§3.1/§4.1): 5 base, 6 = +robust-2, 7 = +evidence-2, 8 = +complete-2. */
export function lensesForCount(count: number): readonly TotLens[] {
	const bounded = Math.max(MIN_BRANCHES, Math.min(MAX_BRANCHES, Math.floor(count)));
	return TOT_LENSES.slice(0, bounded);
}

interface BranchAllocation {
	defaultBranches: number;
	ceiling: number;
	floor: number;
}

/**
 * Allocation by node kind (SHAPE §4.1). The table is normative for the six sizing
 * kinds; `aggregate` and `refine` are pre-existing kinds outside the sizing table
 * (D-S5: the kind inventory is not changed by this programme) and take mid/floor
 * allocations so every node still lands inside 5-8.
 */
const BRANCH_ALLOCATION: Readonly<Record<NodeKind, BranchAllocation>> = {
	understand: { defaultBranches: 6, ceiling: 8, floor: 5 },
	decompose: { defaultBranches: 5, ceiling: 6, floor: 5 },
	generate: { defaultBranches: 7, ceiling: 8, floor: 5 },
	compare: { defaultBranches: 7, ceiling: 8, floor: 5 },
	critique: { defaultBranches: 8, ceiling: 8, floor: 6 },
	synthesize: { defaultBranches: 6, ceiling: 8, floor: 5 },
	aggregate: { defaultBranches: 6, ceiling: 8, floor: 5 },
	refine: { defaultBranches: 5, ceiling: 6, floor: 5 },
};

/** The default branch allocation for one node kind (§4.1), before budget trimming. */
export function defaultBranchesForKind(kind: NodeKind): number {
	return BRANCH_ALLOCATION[kind].defaultBranches;
}

/**
 * Assigns each node its allocated branch count (§4) and applies the §4.2 trim rule
 * when the sum would exceed the 48-branch ceiling: parallel generate nodes above
 * the first down to 5 each, then compare to 6, synthesize to 5, understand to 5.
 * Critique is never trimmed below 6 and no node below 5. Mutates `allocatedBranches`
 * on the nodes and returns the summed branch total.
 */
export function allocateBranches(nodes: ThoughtNode[]): number {
	for (const node of nodes) node.allocatedBranches = defaultBranchesForKind(node.kind);
	const total = () => nodes.reduce((sum, node) => sum + (node.allocatedBranches ?? 0), 0);
	if (total() <= BRANCH_BUDGET) return total();
	const trim = (node: ThoughtNode, to: number): void => {
		const floor = BRANCH_ALLOCATION[node.kind].floor;
		const target = Math.max(to, floor);
		if ((node.allocatedBranches ?? 0) > target) node.allocatedBranches = target;
	};
	const generates = nodes.filter((node) => node.kind === "generate");
	for (const node of generates.slice(1)) {
		if (total() <= BRANCH_BUDGET) break;
		trim(node, MIN_BRANCHES);
	}
	for (const kind of ["compare", "synthesize", "understand"] as const) {
		for (const node of nodes.filter((item) => item.kind === kind)) {
			if (total() <= BRANCH_BUDGET) break;
			trim(node, kind === "compare" ? 6 : MIN_BRANCHES);
		}
	}
	// Hard-ceiling backstop (F-15/F-38): the kinds above may still leave critique-heavy
	// graphs over budget. Trim critique to its floor of 6, the first generate to 5,
	// then decrement the largest allocations one step at a time, never below a
	// node's floor. If the floors alone still exceed the ceiling (more than 8
	// nodes, or every node at the critique floor of 6), the hard ceiling wins over
	// the floor: keep decrementing the largest allocation (to at least 1) so the
	// returned total is always <= BRANCH_BUDGET when that is reachable at all.
	for (const node of nodes.filter((item) => item.kind === "critique")) {
		if (total() <= BRANCH_BUDGET) break;
		trim(node, 6);
	}
	if (total() > BRANCH_BUDGET && generates[0]) trim(generates[0], MIN_BRANCHES);
	while (total() > BRANCH_BUDGET) {
		const node = [...nodes]
			.filter((item) => (item.allocatedBranches ?? 0) > (item.kind === "critique" ? 6 : MIN_BRANCHES))
			.sort((a, b) => (b.allocatedBranches ?? 0) - (a.allocatedBranches ?? 0))[0];
		if (!node) break;
		node.allocatedBranches = (node.allocatedBranches ?? 0) - 1;
	}
	while (total() > BRANCH_BUDGET) {
		const node = [...nodes]
			.filter((item) => (item.allocatedBranches ?? 0) > 1)
			.sort((a, b) => (b.allocatedBranches ?? 0) - (a.allocatedBranches ?? 0))[0];
		if (!node) break;
		node.allocatedBranches = (node.allocatedBranches ?? 0) - 1;
	}
	return total();
}

/** Observable request signals the §2.2 sizing table reads. */
export interface SizingSignals {
	surfaces: number;
	deliverables: number;
	/** A real alternative approach must be compared before choosing. */
	hasAlternativeToCompare: boolean;
	/** A deconfliction question against a sibling programme. */
	deconfliction: boolean;
	/** Number of external-resource fit verdicts the request needs. */
	externalResourceVerdicts: number;
	/** Independent generate threads beyond the first. */
	extraGenerateThreads: number;
	/** Programme-scale scope: multiple phases/waves of downstream work. */
	programmeScale: boolean;
	/** The critique node needs a preceding compare of mutually exclusive framings. */
	highAmbiguity: boolean;
}

/**
 * The §2.2 sizing table: the highest row whose conditions all hold. Node count is
 * derived from request signals, never from request length and never a default.
 */
export function prescribedNodeCount(signals: SizingSignals): number {
	// The 5 row is the most specific: exactly one surface and one deliverable with
	// none of the complicating signals. It is checked first, because the 6 row's
	// "1-2 surfaces" wording would otherwise swallow it.
	if (
		signals.surfaces === 1 &&
		signals.deliverables === 1 &&
		!signals.hasAlternativeToCompare &&
		!signals.deconfliction &&
		signals.externalResourceVerdicts === 0 &&
		signals.extraGenerateThreads === 0 &&
		!signals.programmeScale &&
		!signals.highAmbiguity
	)
		return 5;
	if (
		signals.surfaces >= 5 ||
		signals.extraGenerateThreads >= 2 ||
		signals.programmeScale ||
		signals.highAmbiguity
	)
		return 8;
	if (
		(signals.surfaces >= 2 && signals.surfaces <= 4) ||
		signals.deliverables > 1 ||
		signals.deconfliction ||
		signals.externalResourceVerdicts >= 1
	)
		return 7;
	return 6;
}

/** Dependency-level guidance of §2.3 rule 2: ≤3 levels for 5-7 nodes, ≤4 for 8. */
function guidanceMaxLevels(nodeCount: number): number {
	return nodeCount >= 8 ? 4 : 3;
}

type ShapeFlagCode =
	| "node_count_out_of_range"
	| "node_count_below_sizing_table"
	| "node_padding_suspected"
	| "branch_count_out_of_range"
	| "branch_budget_exceeded"
	| "wave_depth_exceeds_call_budget"
	| "top_level_calls_out_of_range"
	| "tot_evidence_missing"
	| "selector_fallback_used";

interface ShapeFlag {
	code: ShapeFlagCode;
	[key: string]: unknown;
}

export interface ShapeBlock {
	shapeEdition: string;
	nodeCount: number;
	branchBudget: { ceiling: number; used: number };
	/** Null until P-SPE-22 journaling supplies a measured count (§7.1): never an estimate. */
	topLevelCalls: number | null;
	dependencyLevels: number;
	flags: ShapeFlag[];
}

/**
 * Shape-violation flags (§7.1), computed from the graph itself at plan time.
 * Record-only (D-S4): a flag never blocks delivery. `prescribed` is set only when
 * the caller derived the request's sizing signals; padding detection is a
 * graph-stage self-check and is never inferred here by string equality.
 */
function computeShapeFlags(graph: ThoughtGraph, prescribed?: number): ShapeFlag[] {
	const flags: ShapeFlag[] = [];
	const nodes = graph.nodes;
	if (nodes.length < MIN_NODES || nodes.length > MAX_NODES) {
		flags.push({
			code: "node_count_out_of_range",
			expected: `${MIN_NODES}..${MAX_NODES}`,
			actual: nodes.length,
		});
	}
	if (prescribed !== undefined && nodes.length < prescribed) {
		flags.push({ code: "node_count_below_sizing_table", prescribed, actual: nodes.length });
	}
	let used = 0;
	for (const node of nodes) {
		const allocated = node.allocatedBranches ?? defaultBranchesForKind(node.kind);
		used += allocated;
		const delivered = node.branches?.length;
		if (
			allocated < MIN_BRANCHES ||
			allocated > MAX_BRANCHES ||
			(delivered !== undefined && delivered > allocated)
		) {
			flags.push({
				code: "branch_count_out_of_range",
				nodeId: node.id,
				allocated,
				actual: delivered ?? allocated,
			});
		}
		// F-35: flag only a completed, shape-stamped node. Degraded nodes (including
		// graph-failure skips, stamped degraded by skipFillsAfterGraphFailure) and
		// legacy/pre-shape records (no allocatedBranches, never evidence-stamped)
		// are not evidence-missing; a node with no conclusion and no evidence was
		// never filled, not filled-without-evidence.
		if (
			!node.degraded &&
			node.allocatedBranches !== undefined &&
			(node.conclusion?.trim() || node.totEvidence)
		) {
			const evidence = node.totEvidence;
			if (
				!evidence ||
				evidence.branches.length !== evidence.allocatedBranches ||
				evidence.selectedBranch === null ||
				evidence.selectedBranch === undefined
			) {
				flags.push({
					code: "tot_evidence_missing",
					nodeId: node.id,
					detail: !evidence
						? "totEvidence absent"
						: evidence.selectedBranch == null
							? "selectedBranch null"
							: "branches short of allocatedBranches",
				});
			}
			if (evidence?.selectedBranch?.selectorMode === "fallback-lens-order") {
				flags.push({
					code: "selector_fallback_used",
					nodeId: node.id,
					lens: evidence.selectedBranch.lens,
				});
			}
		}
	}
	if (used > BRANCH_BUDGET)
		flags.push({ code: "branch_budget_exceeded", budget: BRANCH_BUDGET, actual: used });
	const levels = dependencyLevels(nodes).length;
	if (levels > guidanceMaxLevels(nodes.length)) {
		flags.push({
			code: "wave_depth_exceeds_call_budget",
			nodeCount: nodes.length,
			levels,
			guidanceMaxLevels: guidanceMaxLevels(nodes.length),
		});
	}
	return flags;
}

/** The §7.2 shape block for a finished graph. */
export function buildShapeBlock(graph: ThoughtGraph, prescribed?: number): ShapeBlock {
	const used = graph.nodes.reduce(
		(sum, node) => sum + (node.allocatedBranches ?? defaultBranchesForKind(node.kind)),
		0,
	);
	return {
		shapeEdition: SHAPE_EDITION,
		nodeCount: graph.nodes.length,
		branchBudget: { ceiling: BRANCH_BUDGET, used },
		topLevelCalls: null,
		dependencyLevels: dependencyLevels(graph.nodes).length,
		flags: computeShapeFlags(graph, prescribed),
	};
}

/**
 * Derived top-level call count under the §6 sequence (SHAPE §8 derived method):
 * start + uplift + graph + clarify (4) + one tot bundle per dependency level +
 * one tot-select key per level that needs selection. A level needs selection
 * unless every node in it is single-survivor or degraded. Derived, never measured.
 */
export function derivedTopLevelCalls(graph: ThoughtGraph): number {
	const levels = dependencyLevels(graph.nodes);
	let selectCalls = 0;
	const fallbackAttempts = (node: ThoughtNode): number => {
		const reason = node.totEvidence?.selectedBranch?.reason ?? "";
		const parsed = Number(reason.match(/attempts=(\d+)/)?.[1]);
		return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
	};
	for (const level of levels) {
		const modes = level.map((node) => node.totEvidence?.selectedBranch?.selectorMode);
		if (modes.some((mode) => mode !== undefined)) {
			// Evidence-based (F-36): selection is per-node now, so each per-node verdict
			// costs its own call and each fallback node cost its recorded attempt count
			// of selector calls. Legacy wave-bundled records keep the one-call-per-level
			// reading for wave nodes (and their wave-missing fallbacks cost no extra).
			const wave = modes.filter((m) => m === "wave-bundled").length;
			const perNode = modes.filter((m) => m === "per-node").length;
			const fallback = level.filter(
				(node) => node.totEvidence?.selectedBranch?.selectorMode === "fallback-lens-order",
			);
			selectCalls +=
				(wave > 0 ? 1 : 0) +
				perNode +
				(wave > 0 ? 0 : fallback.reduce((sum, node) => sum + fallbackAttempts(node), 0));
			continue;
		}
		// Pre-fill derivation (F-36): per-node selection, so every multi-branch node
		// in the level needs its own call — a 3-node wave with 7 survivors each is 3.
		selectCalls += level.filter((node) => {
			if (node.degraded) return false;
			const count = node.branches?.length ?? node.allocatedBranches ?? 0;
			return count >= 2;
		}).length;
	}
	return 4 + levels.length + selectCalls;
}

/** One parsed verdict of a wave-bundled selector reply (§5.2). */
export interface WaveSelection {
	selected: number;
	reason: string;
}

const SELECTION_BLOCK_RE = /<selection\b[^>]*\bnode="([^"]+)"[^>]*>([\s\S]*?)<\/selection>/g;
const SELECTED_RE = /<selected>\s*(\d+)\s*<\/selected>/;
const REASON_RE = /<reason>([\s\S]*?)<\/reason>/;

/**
 * Parses a `<selections>` wave reply (§5.2): one verdict per named node. A node
 * missing from the reply, or named with an out-of-range index, is absent from the
 * result - the caller falls back for that node only; the other verdicts stand.
 */
/** Unescapes the five predefined XML entities (&amp; last, so `&amp;lt;` stays literal text). */
export function unescapeXmlEntities(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

export function parseWaveSelections(
	raw: string,
	branchCounts: ReadonlyMap<string, number>,
): Map<string, WaveSelection> {
	const verdicts = new Map<string, WaveSelection>();
	for (const match of raw.matchAll(SELECTION_BLOCK_RE)) {
		const nodeId = unescapeXmlEntities(match[1]!);
		const count = branchCounts.get(nodeId);
		if (count === undefined || verdicts.has(nodeId)) continue;
		const selectedRaw = match[2]!.match(SELECTED_RE);
		if (!selectedRaw) continue;
		const value = Number(selectedRaw[1]);
		if (!Number.isInteger(value) || value < 1 || value > count) continue;
		const reasonRaw = match[2]!.match(REASON_RE)?.[1] ?? "";
		// A reason carrying a literal selection tag is injection from echoed candidate
		// text forging a block boundary: reject this verdict entirely.
		// F-43: test the unescaped form too — `&lt;selection` must not survive into
		// the stored reason once unescaping turns it back into a literal tag.
		const reason = unescapeXmlEntities(reasonRaw).trim();
		if (/<\/?selection\b/i.test(reasonRaw) || /<\/?selection\b/i.test(reason)) continue;
		verdicts.set(nodeId, { selected: value - 1, reason });
	}
	return verdicts;
}

/** Builds the §5.4 totEvidence block for one filled node. */
export function buildTotEvidence(input: {
	allocatedBranches: number;
	branches: Array<{
		index?: number;
		lens: string;
		steps: number;
		conclusion: string;
		survived?: boolean;
	}>;
	selectedBranch: {
		index: number;
		lens: string;
		reason: string;
		selectorMode: SelectorMode;
	} | null;
}): TotEvidence {
	return {
		allocatedBranches: input.allocatedBranches,
		branches: input.branches.map((branch, i) => ({
			index: branch.index ?? i + 1,
			lens: branch.lens,
			steps: branch.steps,
			conclusion: branch.conclusion,
			survived: branch.survived ?? true,
		})),
		selectedBranch: input.selectedBranch
			? {
					index: input.selectedBranch.index + 1,
					lens: input.selectedBranch.lens,
					reason: input.selectedBranch.reason,
					selectorMode: input.selectedBranch.selectorMode,
				}
			: null,
	};
}
