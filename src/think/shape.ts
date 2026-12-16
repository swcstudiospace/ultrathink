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

/** The default branch allocation for one node kind (§4.1), before budget trimming. F-29: an unknown/bogus kind from a forged or legacy record floors to critique (the maximum default), matching every persisted view's bogus-kind floor instead of MIN_BRANCHES. */
export function defaultBranchesForKind(kind: NodeKind): number {
	return BRANCH_ALLOCATION[kind]?.defaultBranches ?? BRANCH_ALLOCATION.critique.defaultBranches;
}

/**
 * Assigns each node its allocated branch count (§4) and applies the §4.2 trim rule
 * when the sum would exceed the 48-branch ceiling: parallel generate nodes above
 * the first down to 5 each, then compare to 6, synthesize to 5, understand to 5.
 * Critique is never trimmed below 6 and no node below 5. Mutates `allocatedBranches`
 * on the nodes and returns the summed branch total.
 */
export function allocateBranches(nodes: ThoughtNode[]): number {
	// F-26: a forged record may carry null/non-object entries (unstampedNodes preserved them); replace each with a critique placeholder so total()/trim filters never dereference null and the entry fails closed at the maximum kind default instead of throwing.
	for (let i = 0; i < nodes.length; i++) {
		const entry: unknown = nodes[i];
		if (typeof entry !== "object" || entry === null || Array.isArray(entry))
			nodes[i] = {
				id: `forged-${i + 1}`,
				title: "",
				kind: "critique",
				question: "",
				dependsOn: [],
			} as ThoughtNode;
	}
	// F-23: never stamp a frozen node (e.g. FALLBACK_GRAPH by reference) -- assignment throws in strict mode. Frozen nodes keep their (absent) allocation and read back the kind default via branchCountFor/defaultBranchesForKind; runThink copies the fallback before allocating.
	for (const node of nodes)
		if (!Object.isFrozen(node)) node.allocatedBranches = defaultBranchesForKind(node.kind);
	const total = () =>
		nodes.reduce(
			(sum, node) => sum + (node.allocatedBranches ?? defaultBranchesForKind(node.kind)),
			0,
		);
	if (total() <= BRANCH_BUDGET) return total();
	const trim = (node: ThoughtNode, to: number): void => {
		const floor = BRANCH_ALLOCATION[node.kind]?.floor ?? MIN_BRANCHES;
		const target = Math.max(to, floor);
		if (!Object.isFrozen(node) && (node.allocatedBranches ?? 0) > target)
			node.allocatedBranches = target;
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
	// nodes, or every node at the critique floor of 6), the floors win over the
	// ceiling (F-27): the returned total stays at the floor sum and
	// computeShapeFlags flags branch_budget_exceeded -- never decrement below a floor.
	for (const node of nodes.filter((item) => item.kind === "critique")) {
		if (total() <= BRANCH_BUDGET) break;
		trim(node, 6);
	}
	if (total() > BRANCH_BUDGET && generates[0]) trim(generates[0], MIN_BRANCHES);
	while (total() > BRANCH_BUDGET) {
		const node = [...nodes]
			.filter(
				(item) =>
					!Object.isFrozen(item) &&
					(item.allocatedBranches ?? defaultBranchesForKind(item.kind)) >
						(item.kind === "critique" ? 6 : MIN_BRANCHES),
			)
			.sort(
				(a, b) =>
					(b.allocatedBranches ?? defaultBranchesForKind(b.kind)) -
					(a.allocatedBranches ?? defaultBranchesForKind(a.kind)),
			)[0];
		if (!node) break;
		node.allocatedBranches = (node.allocatedBranches ?? defaultBranchesForKind(node.kind)) - 1;
	}
	// F-29: the 48 ceiling is hard, not advisory: when the kind floors alone
	// still exceed it (e.g. 10 critique nodes at floor 6 = 60), decrement the
	// largest allocations below their floors (never below 1) until the sum
	// fits. branchCountFor honours these sub-floor stamps, and the launch
	// reservation gate in the pipeline blocks anything past 48 regardless.
	while (total() > BRANCH_BUDGET) {
		const node = [...nodes]
			.filter(
				(item) =>
					!Object.isFrozen(item) &&
					(item.allocatedBranches ?? defaultBranchesForKind(item.kind)) > 1,
			)
			.sort(
				(a, b) =>
					(b.allocatedBranches ?? defaultBranchesForKind(b.kind)) -
					(a.allocatedBranches ?? defaultBranchesForKind(a.kind)),
			)[0];
		if (!node) break;
		node.allocatedBranches = (node.allocatedBranches ?? defaultBranchesForKind(node.kind)) - 1;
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
		return MIN_NODES;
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
	| "tot_evidence_missing";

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
// F-24: forged/persisted graphs may carry null or non-object nodes;
// skip them (as promptAccounting does) instead of throwing on access.
const isUsableNode = (value: unknown): value is ThoughtNode =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** F-26: the allocation actually summed -- a finite integer is clamped to MIN..MAX (branchCountFor semantics), anything else (negative, fractional, non-finite, non-number) is the kind default. Integer 0-4 must not be summed as-is: it understates used and can mask branch_budget_exceeded. */
function normalizedAllocatedBranches(node: ThoughtNode): number {
	const v = node.allocatedBranches;
	if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < 0)
		return defaultBranchesForKind(node.kind);
	// F-29: honour sub-floor stamps (allocateBranches' hard trim below the
	// kind floor) instead of clamping back up to MIN_BRANCHES, which would
	// resurrect an over-ceiling sum in `used` for a graph trimmed to 48.
	return Math.min(MAX_BRANCHES, v);
}

function computeShapeFlags(
	graph: ThoughtGraph,
	prescribed?: number,
	actualBranchCalls?: number,
): ShapeFlag[] {
	const flags: ShapeFlag[] = [];
	const rawNodes: readonly unknown[] = Array.isArray(graph?.nodes) ? graph.nodes : [];
	const nodes = rawNodes.filter(isUsableNode);
	const nodeCount = rawNodes.length;
	if (nodeCount < MIN_NODES || nodeCount > MAX_NODES) {
		flags.push({
			code: "node_count_out_of_range",
			expected: `${MIN_NODES}..${MAX_NODES}`,
			actual: nodeCount,
		});
	}
	if (prescribed !== undefined && nodeCount < prescribed) {
		flags.push({ code: "node_count_below_sizing_table", prescribed, actual: nodeCount });
	}
	let used = 0;
	for (const node of nodes) {
		// F-23: a negative integer allocation is as forged as a fractional one:
		// normalize it to the kind default instead of summing it as-is (which
		// understated `used` and could mask branch_budget_exceeded).
		// F-26: summed value is the normalized (clamped/defaulted) allocation.
		const allocated = normalizedAllocatedBranches(node);
		const summed = allocated;
		used += summed;
		const delivered = Array.isArray(node.branches) ? node.branches.length : undefined;
		const rawAllocated = node.allocatedBranches;
		const rawInvalid =
			rawAllocated !== undefined &&
			(typeof rawAllocated !== "number" ||
				!Number.isFinite(rawAllocated) ||
				!Number.isInteger(rawAllocated) ||
				rawAllocated < MIN_BRANCHES ||
				rawAllocated > MAX_BRANCHES);
		if (rawInvalid || (delivered !== undefined && delivered > allocated)) {
			flags.push({
				code: "branch_count_out_of_range",
				nodeId: node.id,
				allocated: summed,
				actual: delivered ?? summed,
			});
		}
		// F-35: flag only a completed, shape-stamped node. Degraded nodes (including
		// graph-failure skips, stamped degraded by skipFillsAfterGraphFailure) and
		// legacy/pre-shape records (no allocatedBranches, never evidence-stamped)
		// are not evidence-missing; a node with no conclusion and no evidence was
		// never filled, not filled-without-evidence.
		// F-24: a forged non-string conclusion must not throw on .trim();
		// its presence still marks a filled node, so missing/invalid
		// evidence flags below instead of throwing.
		const hasConclusion =
			typeof node.conclusion === "string" ? node.conclusion.trim() !== "" : node.conclusion != null;
		if (node.allocatedBranches !== undefined && (hasConclusion || node.totEvidence)) {
			const evidence = node.totEvidence;
			// F-31: a selector-fallback node carries full branch evidence and a
			// selected branch; only the verdict is synthetic. Flagging it
			// tot_evidence_missing conflates fallback with missing evidence.
			if (
				!evidence ||
				typeof evidence !== "object" ||
				!Array.isArray(evidence.branches) ||
				evidence.branches.length !== evidence.allocatedBranches ||
				evidence.allocatedBranches !== node.allocatedBranches ||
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
							: evidence.allocatedBranches !== node.allocatedBranches
								? "evidence allocatedBranches mismatch"
								: "branches short of allocatedBranches",
				});
			}
		}
	}
	// F-28: flag either bound breached -- summed allocation over the ceiling,
	// or measured spend (retries/repair included, reported as
	// branchBudget.used) over it -- so record-only consumers attesting budget
	// compliance from flags cannot miss an amplified actual spend.
	if (used > BRANCH_BUDGET)
		flags.push({
			code: "branch_budget_exceeded",
			budget: BRANCH_BUDGET,
			actual: used,
		});
	else if (actualBranchCalls !== undefined && actualBranchCalls > BRANCH_BUDGET)
		flags.push({
			code: "branch_budget_exceeded",
			budget: BRANCH_BUDGET,
			actual: actualBranchCalls,
			allocated: used,
		});
	const levels = dependencyLevels(nodes).length;
	if (levels > guidanceMaxLevels(nodeCount)) {
		flags.push({
			code: "wave_depth_exceeds_call_budget",
			nodeCount,
			levels,
			guidanceMaxLevels: guidanceMaxLevels(nodeCount),
		});
	}
	return flags;
}

/** The §7.2 shape block for a finished graph. `actualBranchCalls` (when given) is the real spend including retries, so `used` and the exceeded flag reflect actual calls, not just the per-attempt allocation. */
export function buildShapeBlock(
	graph: ThoughtGraph,
	prescribed?: number,
	actualBranchCalls?: number,
): ShapeBlock {
	const rawNodes: readonly unknown[] = Array.isArray(graph?.nodes) ? graph.nodes : [];
	const safeNodes = rawNodes.filter(isUsableNode);
	// F-26: normalized allocation (clamped to MIN..MAX, else kind default).
	const allocated = safeNodes.reduce((sum, node) => sum + normalizedAllocatedBranches(node), 0);
	const used = actualBranchCalls ?? allocated;
	return {
		shapeEdition: SHAPE_EDITION,
		nodeCount: rawNodes.length,
		branchBudget: { ceiling: BRANCH_BUDGET, used },
		topLevelCalls: null,
		dependencyLevels: dependencyLevels(safeNodes).length,
		flags: computeShapeFlags(graph, prescribed, actualBranchCalls),
	};
}

/**
 * Derived top-level call count under the §6 sequence (SHAPE §8 derived method):
 * start + uplift + graph + clarify (4) + one tot bundle per dependency level +
 * one tot-select key per level that needs selection. A level needs selection
 * unless every node in it is single-survivor or degraded. Derived, never measured.
 */
export function derivedTopLevelCalls(graph: ThoughtGraph): number {
	// F-30: count the same node set promptAccounting counts (usable object,
	// non-empty string id, first occurrence wins) so selection totals agree
	// for the same record, duplicate/empty-id forged entries included.
	const seenDerivedIds = new Set<string>();
	const safeNodes = (Array.isArray(graph?.nodes) ? graph.nodes : []).filter(
		(n): n is ThoughtNode => {
			if (!isUsableNode(n) || typeof n.id !== "string" || n.id === "" || seenDerivedIds.has(n.id))
				return false;
			seenDerivedIds.add(n.id);
			return true;
		},
	);
	const levels = dependencyLevels(safeNodes);
	// F-23: only a non-negative integer selectionAttempts is measured spend;
	// a forged negative/fractional value falls back to verdict derivation.
	const measuredSelectionAttempts = (node: ThoughtNode): number | undefined =>
		typeof node.selectionAttempts === "number" &&
		Number.isInteger(node.selectionAttempts) &&
		node.selectionAttempts >= 0
			? node.selectionAttempts
			: undefined;
	let selectCalls = 0;
	for (const level of levels) {
		// Per node (F-25, as promptAccounting): a level-wide evidence switch
		// undercounts a verdict-less node (mode undefined: repaired, or a
		// null selectedBranch) sitting beside a per-node sibling.
		// Legacy wave-bundled records cost one call per level, as actually
		// made (F-24): counting one per wave node would inflate legacy
		// records past the §6 sequence this helper documents.
		// F-24: selector-fallback attempted selection at least once: count 1 (measured may exceed with retries); single-survivor-skip: zero.
		// F-26: a mixed level (a measured sibling beside a wave-bundled node) still cost the one bundled call for its unmeasured bundled nodes; measured stamps are counted per-node below, independently, as promptAccounting does.
		const hasPresentFill = (node: ThoughtNode): boolean =>
			(Array.isArray(node.branches) && node.branches.length > 0) ||
			(typeof node.totEvidence === "object" && node.totEvidence !== null);
		if (
			level.some(
				(node) =>
					!(node.degraded && !hasPresentFill(node)) &&
					measuredSelectionAttempts(node) === undefined &&
					node.totEvidence?.selectedBranch?.selectorMode === "wave-bundled",
			)
		)
			selectCalls += 1;
		for (const node of level) {
			// F-27: measured attempts (retries included) when the record carries
			// them, instead of re-deriving one selection from the verdict mode.
			const measured = measuredSelectionAttempts(node);
			if (measured !== undefined) {
				selectCalls += measured;
				continue;
			}
			if (node.degraded && !hasPresentFill(node)) continue;
			const mode = node.totEvidence?.selectedBranch?.selectorMode;
			if (mode === "per-node" || mode === "selector-fallback") selectCalls += 1;
			else if (mode === undefined) {
				// Pre-fill/mixed derivation (F-15): one call per node needing it.
				// F-29: degraded nodes with a present fill count here, mirroring
				// promptAccounting (line above already skips fill-less degraded).
				const count =
					(Array.isArray(node.totEvidence?.branches) && node.totEvidence.branches.length > 0
						? node.totEvidence.branches.filter((b) => b?.survived !== false).length
						: undefined) ??
					(Array.isArray(node.branches) && node.branches.length > 0
						? node.branches.length
						: undefined) ??
					// F-25: mirror promptAccounting exactly -- a forged
					// non-integer/non-numeric allocatedBranches falls through
					// to the kind default (>=5) instead of counting none.
					(typeof node.allocatedBranches === "number" &&
					Number.isInteger(node.allocatedBranches) &&
					node.allocatedBranches >= 0
						? Math.min(MAX_BRANCHES, Math.max(MIN_BRANCHES, node.allocatedBranches))
						: undefined) ??
					defaultBranchesForKind(node.kind);
				if (count >= 2) selectCalls += 1;
			}
		}
	}
	return 4 + levels.length + selectCalls;
}

/** Builds the §5.4 totEvidence block for one filled node. Branch and selectedBranch indexes are 1-based, matching TotEvidence (F-26). */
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
					index: input.selectedBranch.index,
					lens: input.selectedBranch.lens,
					reason: input.selectedBranch.reason,
					selectorMode: input.selectedBranch.selectorMode,
				}
			: null,
	};
}
