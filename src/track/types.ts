// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import type { Clarification } from "../hitl/types.ts";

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

/** The rows a tracker other than Linear and Notion holds for a plan. */
export interface ProviderRefs {
	/** The project the rows were written to. */
	project?: { id: string; identifier: string; url: string };
	nodes: Record<string, IssueRef>;
	/** Keyed like `TrackingRefs.linear.steps`. */
	steps: Record<string, IssueRef>;
	/** How many steps each node's plan has, by node id, whether or not their rows were written. */
	planned?: Record<string, number>;
}

type TrackingStatus = "complete" | "partial" | "failed";

/** A Sub Issue move the todo hook recorded, in the order it advances. */
export type MoveMark = "started" | "paired" | "completed";

export interface TrackingRefs {
	graphId: string;
	status: TrackingStatus;
	linearTeam?: string;
	/** `steps` is keyed by stepKey(nodeId, step) = `${nodeId}.${step}`. */
	linear: { nodes: Record<string, IssueRef>; steps: Record<string, IssueRef> };
	notion: { taskUrl?: string; nodes: Record<string, string>; steps: Record<string, string> };
	/** Plane rows; absent in records of a plan that Plane was not configured for. */
	plane?: ProviderRefs;
	/**
	 * How far each Sub Issue was moved by the todo hook, by step key, so a later hook process does not move it again.
	 * `paired`: Linear and Notion are Done and only Plane is still to be written.
	 */
	moved?: Record<string, MoveMark>;
	/**
	 * Linear `blockedBy` links still to make, by node id: the ids of the dependencies that had no issue when the node's issue
	 * was created. A later run adds each link to the existing issue once the dependency has one, then drops it from here.
	 */
	pendingLinks?: Record<string, string[]>;
	/** Short, secret-free error notes, e.g. "notion: login required". */
	errors: string[];
	updatedAt: number;
}
