// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The TrackPlan → Plane materialisation (design: wave2-design.md §3).
 *
 * The register-card model (§3.2): a graph's TaskRow becomes a top-level work item —
 * the register card — in the graph's target project, and every node issue and step
 * sub-issue joins it by labels and the `graph:<graphId>` marker, never by nesting:
 * Plane's hierarchy has no slot for a card above a project, and the design forbids
 * inventing one. Refs enter TrackingRefs only after read-back verification of id,
 * parent and state group; a row that cannot be verified is an error in `errors[]`,
 * never a recorded ref. Dependencies are created per pair, and only between two
 * verified refs — anything else is deferred into `pendingLinks` with zero POSTs.
 */
import { PLANE_EXTERNAL_SOURCE, PlaneError, type PlaneClient } from "../mcp/plane/client.ts";
import type {
	PlaneCandidateRef,
	PlaneProject,
	PlaneRef,
	PlaneState,
	PlaneStateGroup,
	PlaneWorkItem,
} from "../mcp/plane/types.ts";
import type { PlaneMirrorEntry } from "../mcp/plane/webhook.ts";
import type { PlaneTrackRefs, TrackPlan, TrackingStatus } from "./types.ts";

/** The five-character HTML escape for description bodies (no shared helper exists in the repo). */
function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * The milestone materialisation input (Flow B, §3.3): one milestone of one codebase,
 * its phases and their tasks, in the shape the W5 materialisation driver builds from
 * the repo's `.planning/` record. No such type exists in the tracker today — the
 * Linear/Notion side has no milestone concept — so the adapter defines its own input.
 */
export interface MilestonePlan {
	codebase: string;
	/** The milestone id as written in the roadmap, e.g. "v1.42". */
	id: string;
	phases: MilestonePhasePlan[];
}

export interface MilestonePhasePlan {
	id: string;
	name: string;
	/** The source status spelling; mapped through the §3.4 table, never defaulted. */
	status: string;
	summary?: string;
	/** True when the phase waits on a human (HITL) answer: Held + the `hitl` label (§3.4). */
	hitlWaiting?: boolean;
	dependsOn?: string[];
	tasks: { id: string; title: string; body?: string }[];
}

/** The register project's own external id / identifier (§3.6): one per workspace. */
export const REGISTER_PROJECT_EXTERNAL_ID = "ut:ms:ultrathink:graphs";
export const REGISTER_PROJECT_IDENTIFIER = "UTGRAPH";
export const REGISTER_PROJECT_NAME = "Ultrathink graph register";

export function projectExternalId(codebase: string, milestone: string): string {
	return `ut:ms:${codebase}:${milestone}`;
}

export function graphCardExternalId(graphId: string): string {
	return `ut:graph:${graphId}`;
}

export function nodeExternalId(graphId: string, nodeId: string): string {
	return `ut:graph:${graphId}:node:${nodeId}`;
}

export function stepExternalId(graphId: string, nodeId: string, step: number): string {
	return `ut:graph:${graphId}:node:${nodeId}:step:${step}`;
}

export function phaseExternalId(codebase: string, milestone: string, phaseId: string): string {
	return `ut:ms:${codebase}:${milestone}:phase:${phaseId}`;
}

export function phaseTaskExternalId(
	codebase: string,
	milestone: string,
	phaseId: string,
	taskId: string,
): string {
	return `ut:ms:${codebase}:${milestone}:phase:${phaseId}:task:${taskId}`;
}

export function slugify(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function stateExternalId(group: PlaneStateGroup, name: string): string {
	return `ut:state:${group}:${slugify(name)}`;
}

export function labelExternalId(name: string): string {
	return `ut:label:${slugify(name)}`;
}

/**
 * The project identifier derivation (§3.3): codebase initials plus the milestone's
 * digits, capped at ten characters (U8 — the cap is a design bound, not a Plane doc).
 * `claude-ultrathink` + `v1.42` → `UL142`.
 */
export function deriveProjectIdentifier(codebase: string, milestone: string): string {
	const parts = codebase
		.split(/[^a-zA-Z0-9]+/)
		.filter((part) => part !== "")
		.map((part) => part.replace(/^(claude|agent|the)[-_]?/i, ""))
		.filter((part) => part !== "");
	let base: string;
	if (parts.length >= 2) {
		base = parts.map((part) => part.slice(0, 1).toUpperCase()).join("");
	} else if (parts.length === 1) {
		// One word left (ultrathink): its first two letters — UL142. (The register
		// project's UTGRAPH is the design-pinned exception, not this derivation.)
		base = (parts[0] as string).slice(0, 2).toUpperCase();
	} else {
		base = "UT";
	}
	const digits = milestone.replace(/[^0-9]/g, "");
	return `${base}${digits}`.slice(0, 10);
}

/** The six §3.4 states, in board order. Held stays in the started group (§3.4). */
export interface PlaneStateSpec {
	name: string;
	group: PlaneStateGroup;
	color: string;
	sequence: number;
}

export const PLANE_STATES: readonly PlaneStateSpec[] = [
	{ name: "Backlog", group: "backlog", color: "#6B7280", sequence: 10000 },
	{ name: "Todo", group: "unstarted", color: "#3B82F6", sequence: 20000 },
	{ name: "In Progress", group: "started", color: "#F59E0B", sequence: 30000 },
	{ name: "Held", group: "started", color: "#EF4444", sequence: 35000 },
	{ name: "Done", group: "completed", color: "#22C55E", sequence: 50000 },
	{ name: "Cancelled", group: "cancelled", color: "#9CA3AF", sequence: 60000 },
];

const STATE_BY_NAME = new Map(PLANE_STATES.map((spec) => [spec.name, spec]));

export function planeStateSpec(name: string): PlaneStateSpec | undefined {
	return STATE_BY_NAME.get(name);
}

/**
 * The §3.4 source-status → Plane state table. Keys are the source statuses with
 * case, `-`, `_` and repeated whitespace normalised away. A status with no row is
 * NOT defaulted: the caller records an unmapped-status error (§3.4).
 */
const STATE_BY_SOURCE: Readonly<Record<string, string>> = {
	backlog: "Backlog",
	todo: "Todo",
	"to do": "Todo",
	notstarted: "Todo",
	pending: "Todo",
	inprogress: "In Progress",
	inreview: "In Progress",
	started: "In Progress",
	doing: "In Progress",
	held: "Held",
	blocked: "Held",
	onhold: "Held",
	waiting: "Held",
	done: "Done",
	complete: "Done",
	completed: "Done",
	merged: "Done",
	cancelled: "Cancelled",
	canceled: "Cancelled",
	closed: "Cancelled",
	skipped: "Cancelled",
};

/** Maps a source status to a Plane state name, or undefined when the table has no row. */
export function mapPlaneStateName(sourceStatus: string): string | undefined {
	const normalised = sourceStatus.trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
	return STATE_BY_SOURCE[normalised] ?? STATE_BY_SOURCE[normalised.replace(/ /g, "")];
}

/** Plain text → the description_html subset Plane accepts: escaped, paragraph-wrapped. */
export function textToHtml(text: string): string {
	return text
		.split(/\n{2,}/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== "")
		.map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
		.join("");
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A soft deadline over the remaining tracking budget (§3.7). */
class Deadline {
	private readonly end: number;
	constructor(deadlineMs: number | undefined, now: () => number = Date.now) {
		this.end = deadlineMs === undefined ? Number.POSITIVE_INFINITY : now() + deadlineMs;
	}
	exceeded(now: () => number = Date.now): boolean {
		return now() > this.end;
	}
}

export function planeProjectRef(client: PlaneClient, project: PlaneProject): PlaneRef {
	return {
		id: project.id,
		identifier: project.identifier,
		url: client.projectUrl(project.id),
		title: project.name,
	};
}

export interface EnsureProjectOutcome {
	ref?: PlaneRef;
	created?: boolean;
	reused?: boolean;
	error?: string;
}

/**
 * Create-or-reuse one project (§3.3): reuse matches on the external (id, source) pair;
 * creation goes through bulk-create with a batch of one, falling back to the v1 single
 * create only when bulk-create is refused (U2). An identifier held by a foreign project
 * earns a numeric suffix rather than a collision. The ref is returned only after a
 * read-back of the same external pair confirms the object.
 */
export async function ensureProject(
	client: PlaneClient,
	input: { externalId: string; name: string; identifier: string },
): Promise<EnsureProjectOutcome> {
	let existing: PlaneProject[];
	try {
		existing = await client.listProjects({ externalId: input.externalId });
	} catch (error) {
		return { error: errorText(error) };
	}
	const own = existing.find(
		(project) =>
			project.external_id === input.externalId && project.external_source === PLANE_EXTERNAL_SOURCE,
	);
	if (own) {
		if (own.identifier !== input.identifier) {
			return {
				error: `plane: project ${input.externalId} exists with identifier ${own.identifier}, expected ${input.identifier} (drift)`,
			};
		}
		return { ref: planeProjectRef(client, own), reused: true };
	}
	const create = {
		name: input.name,
		external_id: input.externalId,
		external_source: PLANE_EXTERNAL_SOURCE,
	};
	for (let suffix = 0; suffix < 5; suffix += 1) {
		const identifier = suffix === 0 ? input.identifier : `${input.identifier}${suffix}`;
		try {
			const held = await client.listProjects({ identifier });
			if (held.some((project) => project.identifier === identifier)) continue;
		} catch {
			// A failed occupancy probe must not block creation; the create answers for itself.
		}
		try {
			let made: PlaneProject | undefined;
			try {
				const batch = await client.bulkCreateProjects([{ ...create, identifier }]);
				made = batch.find((project) => project.external_id === input.externalId) ?? batch[0];
			} catch (error) {
				if (
					error instanceof PlaneError &&
					(error.status === 400 || error.status === 404 || error.status === 405)
				) {
					made = await client.createProjectV1({ ...create, identifier });
				} else {
					throw error;
				}
			}
			if (!made) return { error: "plane: project create returned no project" };
			const verified = await client.listProjects({ externalId: input.externalId });
			const confirmed = verified.find(
				(project) =>
					project.id === made.id &&
					project.external_id === input.externalId &&
					project.external_source === PLANE_EXTERNAL_SOURCE,
			);
			if (!confirmed) {
				return {
					error: `plane: project ${input.externalId} was created but did not read back (drift)`,
				};
			}
			return { ref: planeProjectRef(client, confirmed), created: true };
		} catch (error) {
			return { error: errorText(error) };
		}
	}
	return {
		error: `plane: no free identifier for ${input.externalId} near ${input.identifier}`,
	};
}

export interface EnsureStatesOutcome {
	byName: Map<string, PlaneState>;
	errors: string[];
}

/** Ensures the six §3.4 states: upsert the missing, then verify every one by read-back. */
export async function ensureStates(
	client: PlaneClient,
	projectId: string,
): Promise<EnsureStatesOutcome> {
	const errors: string[] = [];
	let current: PlaneState[];
	try {
		current = await client.listStates(projectId);
	} catch (error) {
		return { byName: new Map(), errors: [errorText(error)] };
	}
	const present = new Map(current.map((state) => [state.name, state]));
	for (const spec of PLANE_STATES) {
		const found = present.get(spec.name);
		if (found && found.group === spec.group) continue;
		try {
			await client.upsertState(projectId, {
				name: spec.name,
				group: spec.group,
				color: spec.color,
				sequence: spec.sequence,
				external_id: stateExternalId(spec.group, spec.name),
				external_source: PLANE_EXTERNAL_SOURCE,
			});
		} catch (error) {
			errors.push(`plane: state ${spec.name}: ${errorText(error)}`);
		}
	}
	let after: PlaneState[];
	try {
		after = await client.listStates(projectId);
	} catch (error) {
		return { byName: new Map(), errors: [...errors, errorText(error)] };
	}
	const byName = new Map<string, PlaneState>();
	for (const spec of PLANE_STATES) {
		const found = after.find((state) => state.name === spec.name);
		if (!found) {
			errors.push(`plane: state ${spec.name} did not read back after ensure`);
		} else if (found.group !== spec.group) {
			errors.push(
				`plane: state ${spec.name} read back in group ${found.group}, expected ${spec.group} (drift)`,
			);
		} else {
			byName.set(spec.name, found);
		}
	}
	return { byName, errors };
}

export interface EnsureLabelOutcome {
	label?: { id: string; name: string };
	error?: string;
}

/** Ensures one label by its external pair, verified by a list read-back. */
export async function ensureLabel(
	client: PlaneClient,
	projectId: string,
	name: string,
	color = "#6B7280",
): Promise<EnsureLabelOutcome> {
	const externalId = labelExternalId(name);
	try {
		const labels = await client.listLabels(projectId);
		const own = labels.find(
			(label) =>
				label.external_id === externalId && label.external_source === PLANE_EXTERNAL_SOURCE,
		);
		if (own) return { label: { id: own.id, name: own.name } };
		const made = await client.upsertLabel(projectId, {
			name,
			color,
			external_id: externalId,
			external_source: PLANE_EXTERNAL_SOURCE,
		});
		const after = await client.listLabels(projectId);
		const confirmed = after.find((label) => label.id === made.id);
		if (!confirmed) {
			return { error: `plane: label ${name} was created but did not read back (drift)` };
		}
		return { label: { id: confirmed.id, name: confirmed.name } };
	} catch (error) {
		return { error: errorText(error) };
	}
}

/** Finds one of this system's work items by external id, or undefined. */
export async function findWorkItemByExternalId(
	client: PlaneClient,
	projectId: string,
	externalId: string,
): Promise<PlaneWorkItem | undefined> {
	const matches = await client.listWorkItems(projectId, { externalId });
	return matches.find(
		(item) => item.external_id === externalId && item.external_source === PLANE_EXTERNAL_SOURCE,
	);
}

export interface UpsertVerifiedOutcome {
	ref?: PlaneRef;
	created?: boolean;
	error?: string;
}

/**
 * Upserts one work item and verifies it by read-back (§3.2): the recorded ref exists
 * only when the read-back confirms the same id, the same parent and the expected state
 * group. Anything else is an error and no ref — the honest-refs rule the tests pin.
 */
export async function upsertVerifiedWorkItem(
	client: PlaneClient,
	project: PlaneRef,
	statesByName: ReadonlyMap<string, PlaneState>,
	input: {
		externalId: string;
		name: string;
		descriptionHtml?: string;
		parentId?: string;
		stateName: string;
		labelIds?: string[];
		priority?: string;
	},
): Promise<UpsertVerifiedOutcome> {
	const state = statesByName.get(input.stateName);
	if (!state) {
		return { error: `plane: state ${input.stateName} was not ensured for ${input.externalId}` };
	}
	let candidate: PlaneCandidateRef;
	try {
		candidate = await client.upsertWorkItem(project.id, {
			name: input.name,
			...(input.descriptionHtml ? { description_html: input.descriptionHtml } : {}),
			state_id: state.id,
			...(input.parentId ? { parent_id: input.parentId } : {}),
			...(input.labelIds && input.labelIds.length > 0 ? { label_ids: input.labelIds } : {}),
			...(input.priority ? { priority: input.priority } : {}),
			external_id: input.externalId,
			external_source: PLANE_EXTERNAL_SOURCE,
		});
	} catch (error) {
		return { error: errorText(error) };
	}
	let found: PlaneWorkItem | undefined;
	try {
		found = await findWorkItemByExternalId(client, project.id, input.externalId);
	} catch (error) {
		return { error: errorText(error) };
	}
	if (!found || found.id !== candidate.id) {
		return {
			error: `plane: ${input.externalId} upserted but did not read back (drift); no ref recorded`,
		};
	}
	if ((found.parent_id ?? undefined) !== input.parentId) {
		return {
			error: `plane: ${input.externalId} read back with parent ${found.parent_id ?? "(none)"}, expected ${input.parentId ?? "(none)"} (drift); no ref recorded`,
		};
	}
	const group = [...statesByName.values()].find(
		(candidateState) => candidateState.id === found.state_id,
	)?.group;
	if (group !== state.group) {
		return {
			error: `plane: ${input.externalId} read back in state group ${group ?? "(none)"}, expected ${state.group} (drift); no ref recorded`,
		};
	}
	return {
		ref: {
			id: found.id,
			identifier:
				found.identifier ??
				candidate.identifier ??
				(found.sequence_id !== undefined ? `${project.identifier}-${found.sequence_id}` : found.id),
			url: client.workItemUrl(project.id, found.id),
			title: found.name,
		},
		...(candidate.created !== undefined ? { created: candidate.created } : {}),
	};
}

export type PlaneProjectTarget =
	| { kind: "register" }
	| { kind: "milestone"; codebase: string; milestone: string; name?: string; identifier?: string };

export interface MaterialiseOutcome {
	plane: PlaneTrackRefs;
	status: TrackingStatus;
}

/** The §3.7 leg status from what actually landed: all, some or none of the expected refs. */
function legStatus(refs: PlaneTrackRefs, expectedRows: number): TrackingStatus {
	const landed =
		(refs.task ? 1 : 0) + Object.keys(refs.nodes).length + Object.keys(refs.steps).length;
	if (landed === 0) return "failed";
	return landed >= expectedRows && refs.errors.length === 0 ? "complete" : "partial";
}

/**
 * Flow A (§3.3): materialise one TrackPlan into its target project — ensure the project
 * and its states, upsert the register card, node issues and step sub-issues, then link
 * dependencies per pair between verified refs only. `onRef` fires after each verified
 * row so the caller can checkpoint refs incrementally (§3.7).
 */
export async function materialiseTrackPlan(
	client: PlaneClient,
	plan: TrackPlan,
	target: PlaneProjectTarget,
	opts: {
		deadlineMs?: number;
		onRef?: (refs: PlaneTrackRefs) => Promise<void> | void;
	} = {},
): Promise<MaterialiseOutcome> {
	const refs: PlaneTrackRefs = { nodes: {}, steps: {}, errors: [] };
	const deadline = new Deadline(opts.deadlineMs);
	const checkpoint = async (): Promise<void> => {
		await opts.onRef?.(structuredClone(refs));
	};
	const projectInput =
		target.kind === "register"
			? {
					externalId: REGISTER_PROJECT_EXTERNAL_ID,
					name: REGISTER_PROJECT_NAME,
					identifier: REGISTER_PROJECT_IDENTIFIER,
				}
			: {
					externalId: projectExternalId(target.codebase, target.milestone),
					name: target.name ?? `${target.codebase} ${target.milestone}`,
					identifier:
						target.identifier ?? deriveProjectIdentifier(target.codebase, target.milestone),
				};
	const project = await ensureProject(client, projectInput);
	if (!project.ref) {
		refs.errors.push(project.error ?? "plane: project ensure failed");
		if (project.error?.includes("402") || project.error?.includes("payment")) {
			refs.degraded = true;
		}
		return { plane: refs, status: "failed" };
	}
	const projectRef = project.ref;
	refs.project = projectRef;
	const ensured = await ensureStates(client, projectRef.id);
	refs.errors.push(...ensured.errors);
	const labelIds = new Map<string, string>();
	const labelFor = async (name: string): Promise<string | undefined> => {
		const cached = labelIds.get(name);
		if (cached) return cached;
		const outcome = await ensureLabel(client, projectRef.id, name);
		if (outcome.label) {
			labelIds.set(name, outcome.label.id);
			return outcome.label.id;
		}
		refs.errors.push(outcome.error ?? `plane: label ${name} failed`);
		return undefined;
	};
	const cardLabels: string[] = [];
	for (const name of ["graph", `graph:${plan.graphId}`]) {
		const id = await labelFor(name);
		if (id) cardLabels.push(id);
	}
	// The register card carries the task row's own status through the §3.4 table; an
	// unmapped non-empty status is an error, and the card still lands as Todo (the
	// create default every other leg uses) rather than not landing at all.
	let cardStateName = "Todo";
	if (plan.task.status.trim() !== "") {
		const mapped = mapPlaneStateName(plan.task.status);
		if (mapped) cardStateName = mapped;
		else {
			refs.errors.push(
				`plane: task status "${plan.task.status}" has no §3.4 mapping; register card created as Todo`,
			);
		}
	}
	const cardBody = [plan.task.description, plan.task.upliftedPrompt]
		.filter((part) => part && part.trim() !== "")
		.join("\n\n");
	const card = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
		externalId: graphCardExternalId(plan.graphId),
		name: plan.task.item,
		...(cardBody ? { descriptionHtml: textToHtml(cardBody) } : {}),
		stateName: cardStateName,
		labelIds: cardLabels,
	});
	if (card.ref) {
		refs.task = card.ref;
		await checkpoint();
	} else if (card.error) {
		refs.errors.push(card.error);
	}
	for (const issue of plan.linearIssues) {
		if (deadline.exceeded()) {
			refs.errors.push("plane: deadline exceeded; remaining nodes deferred");
			break;
		}
		const outcome = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
			externalId: nodeExternalId(plan.graphId, issue.nodeId),
			name: issue.title,
			...(issue.description ? { descriptionHtml: textToHtml(issue.description) } : {}),
			stateName: "Todo",
		});
		if (outcome.ref) {
			refs.nodes[issue.nodeId] = outcome.ref;
			await checkpoint();
		} else if (outcome.error) {
			refs.errors.push(outcome.error);
		}
	}
	for (const sub of plan.linearSubIssues) {
		const key = `${sub.nodeId}.${sub.step}`;
		const parentRef = refs.nodes[sub.nodeId];
		if (!parentRef) {
			refs.errors.push(`plane: step ${key} skipped: parent node ${sub.nodeId} has no verified ref`);
			continue;
		}
		if (deadline.exceeded()) {
			refs.errors.push("plane: deadline exceeded; remaining steps deferred");
			break;
		}
		const outcome = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
			externalId: stepExternalId(plan.graphId, sub.nodeId, sub.step),
			name: sub.title,
			...(sub.description ? { descriptionHtml: textToHtml(sub.description) } : {}),
			parentId: parentRef.id,
			stateName: "Todo",
		});
		if (outcome.ref) {
			refs.steps[key] = outcome.ref;
			await checkpoint();
		} else if (outcome.error) {
			refs.errors.push(outcome.error);
		}
	}
	refs.pendingLinks = [];
	for (const [nodeId, dependencies] of Object.entries(plan.dependencies ?? {})) {
		const nodeRef = refs.nodes[nodeId];
		for (const dependency of dependencies) {
			const targetRef = refs.nodes[dependency];
			if (!nodeRef || !targetRef) {
				refs.pendingLinks.push({
					nodeId,
					dependsOnNodeId: dependency,
					reason: `plane: dependency deferred: ${!nodeRef ? nodeId : dependency} has no verified ref`,
				});
				continue;
			}
			try {
				const map = await client.listDependencies(projectRef.id, nodeRef.id);
				if (!map.blocked_by.includes(targetRef.id)) {
					await client.addDependency(projectRef.id, nodeRef.id, targetRef.id);
				}
			} catch (error) {
				refs.pendingLinks.push({
					nodeId,
					dependsOnNodeId: dependency,
					reason: errorText(error),
				});
			}
		}
	}
	const expectedRows = 1 + plan.linearIssues.length + plan.linearSubIssues.length;
	return { plane: refs, status: legStatus(refs, expectedRows) };
}

export interface MilestoneMaterialiseOutcome {
	plane: PlaneTrackRefs;
	status: TrackingStatus;
}

/**
 * Flow B (§3.3): materialise one milestone's phases as issues in the milestone's
 * project, tasks as their sub-issues, phase dependencies per pair. A HITL-waiting
 * phase shows as Held with the `hitl` label — the HITL record itself never maps
 * to Plane (§3.4). An unmapped phase status is an error, never a silent default.
 */
export async function materialiseMilestone(
	client: PlaneClient,
	milestone: MilestonePlan,
	opts: {
		deadlineMs?: number;
		onRef?: (refs: PlaneTrackRefs) => Promise<void> | void;
	} = {},
): Promise<MilestoneMaterialiseOutcome> {
	const refs: PlaneTrackRefs = { nodes: {}, steps: {}, errors: [] };
	const deadline = new Deadline(opts.deadlineMs);
	const checkpoint = async (): Promise<void> => {
		await opts.onRef?.(structuredClone(refs));
	};
	const project = await ensureProject(client, {
		externalId: projectExternalId(milestone.codebase, milestone.id),
		name: `${milestone.codebase} ${milestone.id}`,
		identifier: deriveProjectIdentifier(milestone.codebase, milestone.id),
	});
	if (!project.ref) {
		refs.errors.push(project.error ?? "plane: project ensure failed");
		return { plane: refs, status: "failed" };
	}
	const projectRef = project.ref;
	refs.project = projectRef;
	const ensured = await ensureStates(client, projectRef.id);
	refs.errors.push(...ensured.errors);
	const labelIds = new Map<string, string>();
	const labelFor = async (name: string): Promise<string | undefined> => {
		const cached = labelIds.get(name);
		if (cached) return cached;
		const outcome = await ensureLabel(client, projectRef.id, name);
		if (outcome.label) {
			labelIds.set(name, outcome.label.id);
			return outcome.label.id;
		}
		refs.errors.push(outcome.error ?? `plane: label ${name} failed`);
		return undefined;
	};
	const phaseRefs = new Map<string, PlaneRef>();
	for (const phase of milestone.phases) {
		if (deadline.exceeded()) {
			refs.errors.push("plane: deadline exceeded; remaining phases deferred");
			break;
		}
		const stateName = mapPlaneStateName(phase.status);
		if (!stateName) {
			refs.errors.push(
				`plane: phase ${phase.id} has unmapped status "${phase.status}"; not materialised`,
			);
			continue;
		}
		const labels: string[] = [];
		const phaseLabel = await labelFor("phase");
		if (phaseLabel) labels.push(phaseLabel);
		if (stateName === "Held") {
			const held = await labelFor("held");
			if (held) labels.push(held);
			if (phase.hitlWaiting) {
				const hitl = await labelFor("hitl");
				if (hitl) labels.push(hitl);
			}
		}
		const outcome = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
			externalId: phaseExternalId(milestone.codebase, milestone.id, phase.id),
			name: phase.name,
			descriptionHtml: phase.summary ? textToHtml(phase.summary) : undefined,
			stateName,
			labelIds: labels,
		});
		if (!outcome.ref) {
			if (outcome.error) refs.errors.push(outcome.error);
			continue;
		}
		phaseRefs.set(phase.id, outcome.ref);
		refs.nodes[phase.id] = outcome.ref;
		await checkpoint();
		for (const task of phase.tasks) {
			const taskOutcome = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
				externalId: phaseTaskExternalId(milestone.codebase, milestone.id, phase.id, task.id),
				name: task.title,
				descriptionHtml: task.body ? textToHtml(task.body) : undefined,
				parentId: outcome.ref.id,
				stateName: "Todo",
			});
			if (taskOutcome.ref) {
				refs.steps[`${phase.id}.${task.id}`] = taskOutcome.ref;
				await checkpoint();
			} else if (taskOutcome.error) {
				refs.errors.push(taskOutcome.error);
			}
		}
	}
	refs.pendingLinks = [];
	for (const phase of milestone.phases) {
		const phaseRef = phaseRefs.get(phase.id);
		for (const dependency of phase.dependsOn ?? []) {
			const targetRef = phaseRefs.get(dependency);
			if (!phaseRef || !targetRef) {
				refs.pendingLinks.push({
					nodeId: phase.id,
					dependsOnNodeId: dependency,
					reason: `plane: dependency deferred: ${!phaseRef ? phase.id : dependency} has no verified ref`,
				});
				continue;
			}
			try {
				const map = await client.listDependencies(projectRef.id, phaseRef.id);
				if (!map.blocked_by.includes(targetRef.id)) {
					await client.addDependency(projectRef.id, phaseRef.id, targetRef.id);
				}
			} catch (error) {
				refs.pendingLinks.push({
					nodeId: phase.id,
					dependsOnNodeId: dependency,
					reason: errorText(error),
				});
			}
		}
	}
	const expectedRows =
		milestone.phases.length + milestone.phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
	return { plane: refs, status: legStatus(refs, expectedRows) };
}

/** One expected row for the reconciler: what the record says Plane should hold. */
export interface PlaneExpectedRecord {
	externalId: string;
	kind: "card" | "issue" | "sub-issue";
	parentExternalId?: string;
	stateGroup?: PlaneStateGroup;
	dependsOnExternalIds?: string[];
}

export type PlaneDriftClass =
	| "plane-missing"
	| "plane-orphan"
	| "state-mismatch"
	| "parent-mismatch"
	| "dependency-missing"
	| "dependency-extra"
	| "dependency-type-mismatch";

export interface PlaneDrift {
	class: PlaneDriftClass;
	externalId: string;
	detail: string;
}

export interface PlaneProposedRepair {
	driftClass: PlaneDriftClass;
	externalId: string;
	action: string;
	/** Always false: repairs are proposed for a HITL batch, never applied (§5.3). */
	approved: false;
}

const REPAIR_FOR: Record<PlaneDriftClass, string> = {
	"plane-missing": "re-materialise the missing work item",
	"plane-orphan": "propose archival of the orphaned work item",
	"state-mismatch": "propose moving the work item to the recorded state",
	"parent-mismatch": "propose re-parenting the work item",
	"dependency-missing": "propose creating the missing dependency link",
	"dependency-extra": "propose removing the unrecorded dependency link",
	"dependency-type-mismatch": "propose correcting the dependency link type",
};

/**
 * The read-only reconciler (§3.7): compares the expected records against the live
 * project and reports drift in the Plane classes. Repairs are proposed with
 * `approved: false` for a human batch — this function never writes.
 */
export async function reconcilePlane(
	client: PlaneClient,
	projectId: string,
	expected: PlaneExpectedRecord[],
): Promise<{ drift: PlaneDrift[]; proposedRepairs: PlaneProposedRepair[] }> {
	const drift: PlaneDrift[] = [];
	const states = await client.listStates(projectId);
	const groupByStateId = new Map(states.map((state) => [state.id, state.group]));
	const own = await client.listOwnWorkItems(projectId);
	const byExternalId = new Map<string, PlaneWorkItem>();
	const externalById = new Map<string, string>();
	for (const item of own) {
		if (item.external_id) {
			byExternalId.set(item.external_id, item);
			externalById.set(item.id, item.external_id);
		}
	}
	const expectedIds = new Set(expected.map((record) => record.externalId));
	for (const item of own) {
		if (item.external_id && !expectedIds.has(item.external_id)) {
			drift.push({
				class: "plane-orphan",
				externalId: item.external_id,
				detail: `plane: ${item.external_id} exists in Plane with no tracking record`,
			});
		}
	}
	for (const record of expected) {
		const item = byExternalId.get(record.externalId);
		if (!item) {
			drift.push({
				class: "plane-missing",
				externalId: record.externalId,
				detail: `plane: ${record.externalId} has a tracking record but no Plane work item`,
			});
			continue;
		}
		if (record.stateGroup) {
			const group = item.state_id ? groupByStateId.get(item.state_id) : undefined;
			if (group !== record.stateGroup) {
				drift.push({
					class: "state-mismatch",
					externalId: record.externalId,
					detail: `plane: ${record.externalId} is in group ${group ?? "(none)"}, record says ${record.stateGroup}`,
				});
			}
		}
		if (record.kind === "sub-issue") {
			const parentExternalId = item.parent_id ? externalById.get(item.parent_id) : undefined;
			if (parentExternalId !== record.parentExternalId) {
				drift.push({
					class: "parent-mismatch",
					externalId: record.externalId,
					detail: `plane: ${record.externalId} hangs under ${parentExternalId ?? "(none)"}, record says ${record.parentExternalId ?? "(none)"}`,
				});
			}
		}
		if (record.dependsOnExternalIds) {
			const map = await client.listDependencies(projectId, item.id);
			const actualBlockedBy = new Set(
				map.blocked_by
					.map((id) => externalById.get(id))
					.filter((id): id is string => id !== undefined),
			);
			for (const dependency of record.dependsOnExternalIds) {
				if (!actualBlockedBy.has(dependency)) {
					const carriedElsewhere = (
						["blocking", "start_before", "start_after", "finish_before", "finish_after"] as const
					).some((type) => map[type].some((id) => externalById.get(id) === dependency));
					drift.push({
						class: carriedElsewhere ? "dependency-type-mismatch" : "dependency-missing",
						externalId: record.externalId,
						detail: carriedElsewhere
							? `plane: ${record.externalId} relates to ${dependency} under the wrong relation type`
							: `plane: ${record.externalId} is not blocked_by ${dependency} in Plane`,
					});
				}
			}
			for (const extra of actualBlockedBy) {
				if (!record.dependsOnExternalIds.includes(extra)) {
					drift.push({
						class: "dependency-extra",
						externalId: record.externalId,
						detail: `plane: ${record.externalId} is blocked_by ${extra} in Plane with no record of the link`,
					});
				}
			}
		}
	}
	return { drift, proposedRepairs: proposePlaneRepairs(drift) };
}

/** Pairs every drift entry with its proposed repair; `approved` is always false (§3.6). */
export function proposePlaneRepairs(drift: readonly PlaneDrift[]): PlaneProposedRepair[] {
	return drift.map((entry) => ({
		driftClass: entry.class,
		externalId: entry.externalId,
		action: REPAIR_FOR[entry.class],
		approved: false as const,
	}));
}

/**
 * Folds webhook mirror entries into drift (§6.2): the Plane-side changes the receiver
 * mirrored — a human dragging a card on the Kanban board is the canonical case — stated in
 * the same classes reconcilePlane reports, so a reconcile pass sees one drift stream.
 * Entries the receiver marked as echoes of our own writes are excluded, as are entries
 * carrying no external id of ours (not ours to drift against). Entries fold in delivery
 * order into the latest observation per entity, and drift is derived from that observation:
 * an entity dragged out of its recorded group and back again drifts not at all.
 * Read-only, like the reconciler itself — repairs are proposed from the merged drift by
 * proposePlaneRepairs, never applied here.
 */
export function mirrorDrift(
	entries: readonly PlaneMirrorEntry[],
	expected: readonly PlaneExpectedRecord[],
): PlaneDrift[] {
	const byExternalId = new Map(expected.map((record) => [record.externalId, record]));
	// The latest observation per entity, folded in delivery order: a delete is the last word
	// until a later create or update supersedes it, and the last state group seen is the one
	// compared against the record — an entity dragged out and dragged back drifts not at all.
	interface Observation {
		deleted: boolean;
		created: boolean;
		stateGroup?: string;
		eventId: string;
	}
	const observed = new Map<string, Observation>();
	for (const entry of entries) {
		if (entry.echo || !entry.entityExternalId) continue;
		if (
			!entry.event.endsWith(".created") &&
			!entry.event.endsWith(".updated") &&
			!entry.event.endsWith(".deleted")
		) {
			continue;
		}
		const seen: Observation = observed.get(entry.entityExternalId) ?? {
			deleted: false,
			created: false,
			eventId: entry.eventId,
		};
		seen.eventId = entry.eventId;
		if (entry.event.endsWith(".deleted")) {
			seen.deleted = true;
			seen.stateGroup = undefined;
		} else {
			seen.deleted = false;
			if (entry.event.endsWith(".created")) seen.created = true;
			if (entry.planeStateGroup) seen.stateGroup = entry.planeStateGroup;
		}
		observed.set(entry.entityExternalId, seen);
	}
	const drift: PlaneDrift[] = [];
	for (const [externalId, seen] of observed) {
		const record = byExternalId.get(externalId);
		if (seen.deleted) {
			if (record) {
				drift.push({
					class: "plane-missing",
					externalId,
					detail: `plane: ${externalId} was deleted in Plane (webhook ${seen.eventId})`,
				});
			}
			continue;
		}
		if (!record) {
			if (seen.created) {
				drift.push({
					class: "plane-orphan",
					externalId,
					detail: `plane: ${externalId} appeared in Plane with no tracking record (webhook ${seen.eventId})`,
				});
			}
			continue;
		}
		if (seen.stateGroup && record.stateGroup && seen.stateGroup !== record.stateGroup) {
			drift.push({
				class: "state-mismatch",
				externalId,
				detail: `plane: ${externalId} is in group ${seen.stateGroup} in Plane, record says ${record.stateGroup} (webhook ${seen.eventId})`,
			});
		}
	}
	return drift;
}
