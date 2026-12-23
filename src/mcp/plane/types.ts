// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Plane API v2 wire types, trimmed to the fields Ultrathink reads or writes
 * (design: wave2-design.md §5.2). Plane field names are snake_case on the wire;
 * these interfaces mirror the wire exactly so no mapping layer can drift.
 */

/** Plane state groups (§3.4): the Kanban column truth is the group, not the state name. */
export type PlaneStateGroup =
	| "backlog"
	| "unstarted"
	| "started"
	| "completed"
	| "cancelled"
	| "triage";

/** The six dependency/relation types a Plane work-item dependency map carries (§3.5). */
export const PLANE_RELATION_TYPES = [
	"blocked_by",
	"blocking",
	"start_before",
	"start_after",
	"finish_before",
	"finish_after",
] as const;
export type PlaneRelationType = (typeof PLANE_RELATION_TYPES)[number];

/** A verified pointer at a Plane object: recorded only after read-back (§3.2). */
export interface PlaneRef {
	id: string;
	identifier: string;
	url: string;
	title: string;
}

/** The unverified shape an upsert returns before read-back (§5.2). */
export interface PlaneCandidateRef {
	id: string;
	identifier?: string;
	sequence_id?: number;
	/** True when Plane reported the upsert as a creation (the X-Plane-Upsert response header). */
	created?: boolean;
}

/** Every Plane write answers in this shape (§5.2): a ref only when verified. */
export interface PlaneWriteResult {
	ref?: PlaneRef;
	verified: boolean;
	created?: boolean;
	error?: string;
}

export interface PlaneWorkspace {
	id: string;
	name: string;
	slug: string;
}

export interface PlaneProject {
	id: string;
	name: string;
	identifier: string;
	external_id?: string | null;
	external_source?: string | null;
	description?: string;
}

export interface PlaneProjectCreate {
	name: string;
	identifier: string;
	external_id: string;
	external_source: string;
	description?: string;
}

export interface PlaneState {
	id: string;
	name: string;
	group: PlaneStateGroup;
	color?: string;
	sequence?: number;
	external_id?: string | null;
	external_source?: string | null;
	is_triage?: boolean;
}

export interface PlaneStateUpsert {
	name: string;
	group: PlaneStateGroup;
	color: string;
	sequence: number;
	external_id: string;
	external_source: string;
}

export interface PlaneLabel {
	id: string;
	name: string;
	color?: string;
	external_id?: string | null;
	external_source?: string | null;
}

export interface PlaneLabelUpsert {
	name: string;
	color: string;
	external_id: string;
	external_source: string;
}

export interface PlaneWorkItem {
	id: string;
	name: string;
	identifier?: string;
	sequence_id?: number;
	description_html?: string;
	state_id?: string | null;
	parent_id?: string | null;
	label_ids?: string[];
	priority?: string;
	external_id?: string | null;
	external_source?: string | null;
}

export interface PlaneWorkItemUpsert {
	name: string;
	description_html?: string;
	state_id?: string;
	parent_id?: string;
	label_ids?: string[];
	priority?: string;
	external_id: string;
	external_source: string;
}

/** The six-key dependency map (§3.5), values are Plane work-item ids. */
export type PlaneDependencyMap = Record<PlaneRelationType, string[]>;

export interface PlaneWebhook {
	id: string;
	url: string;
	is_active?: boolean;
	/** Event scopes the webhook is subscribed to (field name varies by Plane version). */
	events?: string[];
	event?: string[];
}

/** RFC 9457 problem+json, the shape Plane errors arrive in (§5.2). */
export interface PlaneProblem {
	type?: string;
	title?: string;
	status?: number;
	detail?: string;
	code?: string;
	instance?: string;
}
