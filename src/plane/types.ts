// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Shared types of the Plane integration (plane.so). The REST surface is Plane's documented v1 API
 * (https://developers.plane.so/api-reference/introduction): base `https://api.plane.so`, header `X-API-Key`, 60 requests
 * a minute per key, cursor pagination with at most 100 rows a page.
 */

/** Value of `external_source` on every project and work item ultrathink writes. */
export const PLANE_SOURCE = "ultrathink";
export const PLANE_KEY_ENV = "PLANE_API_KEY";
export const PLANE_KILL_ENV = "ULTRATHINK_PLANE";
export const PLANE_CLOUD_API = "https://api.plane.so";
export const PLANE_CLOUD_APP = "https://app.plane.so";

export interface PlaneConfig {
	/** Workspace slug (the first path segment of a Plane URL); "" = Plane is not configured and never contacted. */
	workspace: string;
	/** API origin, without `/api/v1`. A self-hosted instance sets its own. */
	baseUrl: string;
	/** Origin of the web app, used only to print links; "" derives it from `baseUrl`. */
	appUrl: string;
	/**
	 * Which project a repository's plans go to: `owner/repo` (lower case) to a Plane project id, a project identifier such
	 * as `CORE`, or another `owner/repo` this one is an alias of. A repository without an entry gets its own project.
	 */
	projects: Record<string, string>;
	/** Name of the project that receives plans made outside any repository. */
	inboxProject: string;
	/** Requests a minute this machine allows itself per key. Plane Cloud allows 60. */
	requestsPerMinute: number;
	/** Per-request timeout. */
	timeoutMs: number;
}

export const DEFAULT_PLANE_CONFIG: PlaneConfig = {
	workspace: "",
	baseUrl: PLANE_CLOUD_API,
	appUrl: "",
	projects: {},
	inboxProject: "ultrathink inbox",
	requestsPerMinute: 55,
	timeoutMs: 20_000,
};

/** Plane's state groups in board order. Every column of a Kanban board belongs to exactly one. */
export const PLANE_GROUPS = ["backlog", "unstarted", "started", "completed", "cancelled"] as const;
export type PlaneGroup = (typeof PLANE_GROUPS)[number];

export const PLANE_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export type PlanePriority = (typeof PLANE_PRIORITIES)[number];

export interface PlaneProject {
	id: string;
	name: string;
	identifier: string;
	description: string;
	externalId?: string;
	externalSource?: string;
	archived: boolean;
	createdAt: string;
}

export interface PlaneState {
	id: string;
	name: string;
	group: PlaneGroup;
	sequence: number;
}

export interface PlaneWorkItem {
	id: string;
	name: string;
	descriptionHtml: string;
	/** State id. */
	state?: string;
	parent?: string;
	priority?: string;
	sequenceId: number;
	externalId?: string;
	externalSource?: string;
	/** Project id, when the response carries it. */
	project?: string;
}

/** The writable fields of a work item this integration uses, spelled as the API spells them. */
export interface PlaneWorkItemInput {
	name?: string;
	description_html?: string;
	state?: string;
	parent?: string;
	priority?: PlanePriority;
	external_id?: string;
	external_source?: string;
}

export interface PlaneProjectInput {
	name: string;
	identifier: string;
	description?: string;
	external_id?: string;
	external_source?: string;
}
