// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import type { Clarification } from "../hitl/types.ts";
import type { PlaneRef } from "../mcp/plane/types.ts";

export interface TaskRow {
	graphId: string;
	item: string;
	description: string;
	upliftedPrompt: string;
	agent: string;
	status: string;
	linearState: string;
	repo?: string;
	branch?: string;
}

export interface IssueRow {
	graphId: string;
	nodeId: string;
	item: string;
	thought: string;
}

export interface SubIssueRow {
	graphId: string;
	nodeId: string;
	item: string;
	step: number;
	thought: string;
}

export interface LinearIssuePlan {
	nodeId: string;
	title: string;
	description: string;
}

export interface LinearSubIssuePlan {
	nodeId: string;
	/** 1-based rationale step index; pairs this entry with the SubIssueRow of the same nodeId + step. */
	step: number;
	title: string;
	description: string;
}

export interface HitlPlan {
	blocking: Clarification[];
	nonBlocking: Clarification[];
}

export interface TrackPlan {
	graphId: string;
	task: TaskRow;
	issues: IssueRow[];
	subIssues: SubIssueRow[];
	linearIssues: LinearIssuePlan[];
	linearSubIssues: LinearSubIssuePlan[];
	/**
	 * Published-Linear dependency edges between GoT nodes: a node's id maps to the ids of the nodes it is
	 * `blockedBy`. Absent when the graph had no dependency edges. A dependent node's Linear issue carries a
	 * `blockedBy` link only for dependencies that already have issues; a link whose dependency had no issue
	 * when the node was created is kept as a pending link and made once the dependency's issue exists.
	 */
	dependencies?: Record<string, readonly string[]>;
	hitl: HitlPlan;
}

export interface IssueRef {
	id: string;
	identifier: string;
	url: string;
	title: string;
}

export type TrackingStatus = "complete" | "partial" | "failed";

/** A dependency link deferred because an endpoint had no verified ref yet (§3.5). */
export interface PendingLink {
	nodeId: string;
	dependsOnNodeId: string;
	reason: string;
}

/**
 * The Plane leg's refs (design: wave2-design.md §3.2), recorded only after read-back
 * verification. `steps` is keyed by stepKey(nodeId, step) = `${nodeId}.${step}` for graph
 * plans and `${phaseId}.${taskId}` for milestone plans. A milestone materialisation
 * carries no register card, so `task` is absent there; `nodes` then holds phase issues.
 */
export interface PlaneTrackRefs {
	project?: PlaneRef;
	/** The graph's register card (graph plans only). */
	task?: PlaneRef;
	nodes: Record<string, PlaneRef>;
	steps: Record<string, PlaneRef>;
	/** Plane dependency links deferred because an endpoint had no verified ref (§3.5). */
	pendingLinks?: PendingLink[];
	/** Set when the leg stopped early on a plan/entitlement limit (e.g. a 402). */
	degraded?: boolean;
	errors: string[];
}

export interface TrackingRefs {
	graphId: string;
	status: TrackingStatus;
	linearTeam?: string;
	/** `steps` is keyed by stepKey(nodeId, step) = `${nodeId}.${step}`. */
	linear: { nodes: Record<string, IssueRef>; steps: Record<string, IssueRef> };
	notion: { taskUrl?: string; nodes: Record<string, string>; steps: Record<string, string> };
	/** The Plane leg's refs, present only when Plane is configured (§3.2). */
	plane?: PlaneTrackRefs;
	/**
	 * Linear `blockedBy` links still to make, by node id: the ids of the dependencies that had no issue when the node's issue
	 * was created. A later run adds each link to the existing issue once the dependency has one, then drops it from here.
	 */
	pendingLinks?: Record<string, string[]>;
	/** Short, secret-free error notes, e.g. "notion: login required". */
	errors: string[];
	updatedAt: number;
}
