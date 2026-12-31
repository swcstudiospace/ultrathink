// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
//
// Shared thought-graph vocabulary. The node/step windows are the ADR-0006
// contract (MIN_NODES 6 /
// MAX_NODES 8, MIN_STEPS 5 / MAX_STEPS 8; see the amendment note in
// docs/adr/0006-restore-dense-uplift-defaults-6-8-nodes-no-truncation.md):
// do not change the values without updating ADR-0006 and src/think/graph.test.ts.

import type { DecisionProvenance } from "../decisions/provenance.ts";
export const MIN_NODES = 6;
export const MAX_NODES = 8;

/** Numbered rationale steps each ToT branch fill must produce per node; each step of the selected branch becomes one Sub-Issue. */
export const MIN_STEPS = 5;
export const MAX_STEPS = 8;

/** Per-node ToT branch floor: every node gets at least this many branches (SHAPE §4.2). */
export const MIN_BRANCHES = 5;
/** Per-node ToT branch ceiling: no node gets more than this many branches (SHAPE §§3-4). */
export const MAX_BRANCHES = 8;

/** Candidate branches generated per node before selection: the floor; the per-node count is allocated by kind (SHAPE §4). */
export const TOT_BRANCHES: number = MIN_BRANCHES;

/** How a node's selected branch was produced (SHAPE §5.4). */
export type SelectorMode =
	"wave-bundled" | "per-node" | "single-survivor-skip" | "selector-fallback";

/**
 * The ToT evidence a finished plan record retains for one node (SHAPE §5.4, the F5 fix):
 * every branch, not only the winner, and a non-null selectedBranch on a completed record.
 * Branch and selectedBranch indexes here are 1-based, as in the selector reply.
 */
export interface TotEvidence {
	allocatedBranches: number;
	branches: Array<{
		index: number;
		lens: string;
		steps: number;
		conclusion: string;
		survived: boolean;
	}>;
	selectedBranch: {
		index: number;
		lens: string;
		reason: string;
		selectorMode: SelectorMode;
	} | null;
}

/** How the winning branch of a node's tree was chosen. */
export type BranchSelectionMode = "selector" | "sole-survivor";

export const BRANCH_SELECTION_MODES: readonly BranchSelectionMode[] = [
	"selector",
	"sole-survivor",
] as const;

const BRANCH_SELECTION_MODE_SET: ReadonlySet<string> = new Set(BRANCH_SELECTION_MODES);

/** Boundary guard: true only for one of the three branch-selection modes. */
export function isBranchSelectionMode(value: unknown): value is BranchSelectionMode {
	return typeof value === "string" && BRANCH_SELECTION_MODE_SET.has(value);
}

/**
 * GoT branch provenance (feature 7): which branch won a node's tree, through which lens, how the
 * winner was chosen, and why. Recorded by the fill path on every filled node (see
 * `ThoughtNode.branchProvenance`), so an emitted plan is an auditable artefact: the winning
 * branch and lens for every node, with the selector's stated reason when the selector decided.
 */
export interface BranchProvenance {
	/** 0-based index into the node's `branches` (the surviving candidates, in branch order). */
	branch: number;
	/** The winning branch's lens (one of the pipeline's fixed TOT lenses). */
	lens: string;
	/** How the winner was chosen: a selector call, or the only survivor with no selector call. */
	selection: BranchSelectionMode;
	/** The selector's stated reason, clipped entity-safe and XML-escaped; on the sole-survivor path, the fixed no-selector-call literal. */
	reason?: string;
}

export type NodeKind =
	| "understand"
	| "decompose"
	| "generate"
	| "compare"
	| "critique"
	| "aggregate"
	| "refine"
	| "synthesize";

export const NODE_KINDS: readonly NodeKind[] = [
	"understand",
	"decompose",
	"generate",
	"compare",
	"critique",
	"aggregate",
	"refine",
	"synthesize",
] as const;

const NODE_KIND_SET: ReadonlySet<string> = new Set(NODE_KINDS);

/** Boundary guard: true only for one of the eight planner node kinds. */
export function isNodeKind(value: unknown): value is NodeKind {
	return typeof value === "string" && NODE_KIND_SET.has(value);
}

/** A rationale sentence the install filter judged suspect, kept verbatim in the node's thinking and flagged here with the reasons it was judged (flag-and-keep, owner ruling 2026-12-29). Lives outside the counted steps: step counting reads `thinking` only. */
export interface RationaleFlag {
	sentence: string;
	reasons: string[];
}

/** Citation record of one RAGFlow grounding lookup (Wave 3, enhancement 6): status + source document names, never document text. */
export interface GroundingMarker {
	status: "ok" | "absent" | "degraded";
	/** Document names the grounding hits came from; empty unless `status` is "ok". */
	sources: string[];
}

export interface ThoughtNode {
	id: string;
	title: string;
	kind: NodeKind;
	question: string;
	dependsOn: string[];
	thinking?: string;
	/** Suspect sentences in `thinking`, flagged not removed (flag-and-keep); absent when nothing was flagged. */
	rationaleFlags?: RationaleFlag[];
	conclusion?: string;
	/** Every successful branch candidate, in branch order; `lens` names the lens that produced it. */
	branches?: Array<{ thinking: string; conclusion: string; lens?: string }>;
	/** 0-based index into branches. */
	selectedBranch?: number;
	/** Which branch won, through which lens, how it was chosen, and why (feature 7). Set on every filled node; absent on degraded nodes and on nodes written before feature 7. */
	branchProvenance?: BranchProvenance;
	/** Branches allocated to this node by kind before filling (SHAPE §4); absent on nodes written before the shape change. */
	allocatedBranches?: number;
	/** Full ToT evidence for the plan record (SHAPE §5.4); absent on nodes written before the shape change. */
	totEvidence?: TotEvidence;
	/** Set when every fill attempt failed: thinking and conclusion stay empty and the spec XML marks the node. */
	degraded?: boolean;
	/** Measured branch provider calls for this node, retries/repair included (F-27); absent on legacy/hand-built nodes. */
	branchAttempts?: number;
	/** Measured selector provider calls for this node, retries included (F-27); absent on legacy/hand-built nodes. */
	selectionAttempts?: number;
	/** Where the decision that shaped this node came from (`jev` / `default` / `local-rubric`), set by `attachProvenance`. Absent on nodes written before U2. */
	decisionProvenance?: DecisionProvenance;
	/** RAGFlow grounding for this node's question (Wave 3, enhancement 6): which documents its branch payloads were grounded in. Absent on nodes written before grounding, on nodes past the per-plan grounding cap, and when no grounding deps were given. */
	grounding?: GroundingMarker;
}

export interface ThoughtGraph {
	goal: string;
	nodes: ThoughtNode[];
	/** Shape block (SHAPE §7.2), stamped by runThink on a finished graph; absent on graphs written before the shape change. */
	shape?: import("./shape.ts").ShapeBlock;
}

export const THINK_ENGINES = ["auto", "claude", "grok", "muse"] as const;

export type ThinkEngine = (typeof THINK_ENGINES)[number];

const THINK_ENGINE_SET: ReadonlySet<string> = new Set(THINK_ENGINES);

/** Boundary guard: true only for a known planning engine name. */
export function isThinkEngine(value: unknown): value is ThinkEngine {
	return typeof value === "string" && THINK_ENGINE_SET.has(value);
}

/** Highest provider reasoning effort a native planning call uses; "inherit" leaves the session's own level alone. */
export const THINK_REASONING_CEILINGS = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"inherit",
] as const;
export type ThinkReasoningCeiling = (typeof THINK_REASONING_CEILINGS)[number];

const THINK_REASONING_CEILING_SET: ReadonlySet<string> = new Set(THINK_REASONING_CEILINGS);

/** Boundary guard: true only for a known reasoning ceiling. */
export function isThinkReasoningCeiling(value: unknown): value is ThinkReasoningCeiling {
	return typeof value === "string" && THINK_REASONING_CEILING_SET.has(value);
}

export interface ThinkConfig {
	enabled: boolean;
	minNodes: number;
	maxNodes: number;
	engine: ThinkEngine;
	/** Highest reasoning effort a planning stage call uses; a lower session level is kept. */
	reasoningCeiling: ThinkReasoningCeiling;
	/** Extra attempts per node fill after the first one (kernel backoff between them). */
	fillRetries: number;
	/** One dependency-ordered repair pass over failed fills and the successors that read them. */
	repair: boolean;
}

function freezeGraph(graph: ThoughtGraph): ThoughtGraph {
	for (const node of graph.nodes) {
		Object.freeze(node.dependsOn);
		Object.freeze(node);
	}
	Object.freeze(graph.nodes);
	return Object.freeze(graph) as ThoughtGraph;
}

export const FALLBACK_GRAPH: ThoughtGraph = freezeGraph({
	goal: "Understand the request, decompose it, weigh approaches, and produce an execution plan",
	nodes: [
		{
			id: "n1",
			title: "Understand",
			kind: "understand",
			question: "What is the user actually asking for, including implicit goals and quality bar?",
			dependsOn: [],
		},
		{
			id: "n2",
			title: "Decompose",
			kind: "decompose",
			question: "What subproblems must be solved, in what order, and what does each depend on?",
			dependsOn: ["n1"],
		},
		{
			id: "n3",
			title: "Approaches",
			kind: "generate",
			question: "What are 2-3 viable approaches and the tradeoffs of each for this specific task?",
			dependsOn: ["n2"],
		},
		{
			id: "n4",
			title: "Risks",
			kind: "critique",
			question:
				"What could go wrong: missing constraints, edge cases, regressions, or over-scoping?",
			dependsOn: ["n3"],
		},
		{
			id: "n5",
			title: "Tradeoffs",
			kind: "aggregate",
			question:
				"Which approaches survive the risks, and what tradeoffs does the chosen approach carry?",
			dependsOn: ["n4"],
		},
		{
			id: "n6",
			title: "Plan",
			kind: "synthesize",
			question: "What is the concrete execution plan for the coding agent, in order?",
			dependsOn: ["n5"],
		},
	],
});
