// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Plane MCP tool roster (design: wave2-design.md §5.3). Handlers are thin: every Plane
 * semantic lives in the client (§1 surface) or the track adapter (§3 mapping); a handler
 * validates its arguments, resolves external ids to live objects, and shapes the result.
 *
 * Conventions (§5.3): every write tool returns `{ ref?, verified, ... , error? }` — a ref is
 * present only after read-back verification. Callers address objects by external id; raw
 * Plane UUIDs appear only inside verified refs. Dependency creation between unverified
 * endpoints returns `pending` and attempts no POST (§3.5).
 */
import type { PlaneClient } from "./client.ts";
import type { PlaneProject, PlaneRef, PlaneWorkItem } from "./types.ts";
import { PLANE_RELATION_TYPES } from "./types.ts";
import {
	ensureLabel,
	ensureProject,
	ensureStates,
	findWorkItemByExternalId,
	graphCardExternalId,
	mapPlaneStateName,
	materialiseTrackPlan,
	mirrorDrift,
	nodeExternalId,
	planeProjectRef,
	planeStateSpec,
	projectExternalId,
	proposePlaneRepairs,
	reconcilePlane,
	stepExternalId,
	upsertVerifiedWorkItem,
	type PlaneExpectedRecord,
} from "../../track/plane.ts";
import type { TrackPlan } from "../../track/types.ts";
import type { TrackingRecord } from "../../track/reconciler.ts";
import type { PlaneMirrorEntry } from "./webhook.ts";

export interface PlaneToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export type PlaneToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

function schema(
	properties: Record<string, unknown>,
	required: string[] = [],
): Record<string, unknown> {
	return {
		type: "object",
		properties,
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false,
	};
}

const str = { type: "string" };

function requireString(args: Record<string, unknown>, name: string): string {
	const value = args[name];
	if (typeof value !== "string" || value.trim() === "")
		throw new Error(`plane tool: ${name} must be a non-empty string`);
	return value;
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
	const value = args[name];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`plane tool: ${name} must be a string`);
	return value;
}

function optionalStringArray(args: Record<string, unknown>, name: string): string[] | undefined {
	const value = args[name];
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
		throw new Error(`plane tool: ${name} must be an array of strings`);
	return value as string[];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The structural shape of a webhook mirror entry, as the receiver records it (§6.2):
 * entries that do not carry it are dropped from a reconcile's mirror input, never guessed at.
 */
function isMirrorEntry(value: unknown): value is PlaneMirrorEntry {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.eventId === "string" &&
		typeof entry.event === "string" &&
		typeof entry.entityType === "string" &&
		typeof entry.entityId === "string" &&
		typeof entry.echo === "boolean" &&
		typeof entry.receivedAt === "number"
	);
}

/** Resolves a project by its external id; throws a secret-free error when absent. */
async function resolveProject(
	client: PlaneClient,
	projectExternalId: string,
): Promise<PlaneProject> {
	const matches = await client.listProjects({ externalId: projectExternalId });
	const project = matches.find((candidate) => candidate.external_id === projectExternalId);
	if (!project) throw new Error(`plane: project ${projectExternalId} not found`);
	return project;
}

function itemRef(client: PlaneClient, project: PlaneProject, item: PlaneWorkItem): PlaneRef {
	return {
		id: item.id,
		identifier:
			item.identifier ??
			(item.sequence_id !== undefined ? `${project.identifier}-${item.sequence_id}` : item.id),
		url: client.workItemUrl(project.id, item.id),
		title: item.name,
	};
}

export function createPlaneTools(client: PlaneClient): {
	defs: PlaneToolDef[];
	handlers: Map<string, PlaneToolHandler>;
} {
	const defs: PlaneToolDef[] = [];
	const handlers = new Map<string, PlaneToolHandler>();
	const tool = (
		name: string,
		description: string,
		inputSchema: Record<string, unknown>,
		handler: PlaneToolHandler,
	): void => {
		defs.push({ name, description, inputSchema });
		handlers.set(name, handler);
	};

	tool("plane_get_workspace", "Reads the configured Plane workspace.", schema({}), async () => {
		const workspace = await client.getWorkspace();
		return { id: workspace.id, name: workspace.name, slug: workspace.slug };
	});

	tool(
		"plane_list_projects",
		"Lists projects this system owns (external_source=ultrathink), optionally filtered by external id.",
		schema({ externalId: str }),
		async (args) => {
			const externalId = optionalString(args, "externalId");
			const projects = await client.listProjects(externalId ? { externalId } : {});
			return {
				projects: projects.map((project) => ({
					ref: planeProjectRef(client, project),
					name: project.name,
					identifier: project.identifier,
					verified: true,
				})),
			};
		},
	);

	tool(
		"plane_ensure_project",
		"Create-or-reuse the Plane project for one codebase milestone set; the ref is read-back verified.",
		schema({ codebase: str, milestone: str, name: str, identifier: str }, [
			"codebase",
			"milestone",
			"name",
			"identifier",
		]),
		async (args) => {
			const outcome = await ensureProject(client, {
				externalId: projectExternalId(
					requireString(args, "codebase"),
					requireString(args, "milestone"),
				),
				name: requireString(args, "name"),
				identifier: requireString(args, "identifier"),
			});
			return {
				...(outcome.ref ? { ref: outcome.ref } : {}),
				verified: outcome.ref !== undefined,
				...(outcome.created ? { created: true } : {}),
				...(outcome.reused ? { reused: true } : {}),
				...(outcome.error ? { error: outcome.error } : {}),
			};
		},
	);

	tool(
		"plane_ensure_states",
		"Ensures the six §3.4 states (Backlog/Todo/In Progress/Held/Done/Cancelled) on a project, verified by read-back.",
		schema({ projectExternalId: str }, ["projectExternalId"]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const ensured = await ensureStates(client, project.id);
			return {
				states: [...ensured.byName.entries()].map(([name, state]) => ({
					name,
					group: state.group,
					stateId: state.id,
					verified: true,
				})),
				...(ensured.errors.length > 0 ? { errors: ensured.errors } : {}),
			};
		},
	);

	tool(
		"plane_ensure_label",
		"Ensures one label on a project by its external pair, verified by read-back.",
		schema({ projectExternalId: str, name: str, color: str }, ["projectExternalId", "name"]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const outcome = await ensureLabel(
				client,
				project.id,
				requireString(args, "name"),
				optionalString(args, "color"),
			);
			return {
				...(outcome.label ? { labelId: outcome.label.id, name: outcome.label.name } : {}),
				verified: outcome.label !== undefined,
				...(outcome.error ? { error: outcome.error } : {}),
			};
		},
	);

	tool(
		"plane_upsert_work_item",
		"Upserts one work item by external pair and verifies it by read-back. A named parent must already exist; labels are additive (read-modify-write, never blind-set).",
		schema(
			{
				projectExternalId: str,
				externalId: str,
				name: str,
				descriptionHtml: str,
				stateName: str,
				parentExternalId: str,
				labelNames: { type: "array", items: str },
				priority: str,
			},
			["projectExternalId", "externalId", "name"],
		),
		async (args) => {
			const projectExternalId = requireString(args, "projectExternalId");
			const externalId = requireString(args, "externalId");
			const project = await resolveProject(client, projectExternalId);
			const projectRef = planeProjectRef(client, project);
			const ensured = await ensureStates(client, project.id);
			if (ensured.errors.length > 0 && ensured.byName.size === 0) {
				return { verified: false, error: ensured.errors[0] };
			}
			const parentExternalId = optionalString(args, "parentExternalId");
			let parentId: string | undefined;
			if (parentExternalId) {
				const parent = await findWorkItemByExternalId(client, project.id, parentExternalId);
				if (!parent) {
					return {
						verified: false,
						error: `plane: parent ${parentExternalId} not found; sub-issue not attempted`,
					};
				}
				parentId = parent.id;
			}
			const labelNames = optionalStringArray(args, "labelNames") ?? [];
			const labelIds = new Set<string>();
			const existing = await findWorkItemByExternalId(client, project.id, externalId);
			for (const id of existing?.label_ids ?? []) labelIds.add(id);
			for (const name of labelNames) {
				const outcome = await ensureLabel(client, project.id, name);
				if (outcome.label) labelIds.add(outcome.label.id);
				else return { verified: false, error: outcome.error };
			}
			const outcome = await upsertVerifiedWorkItem(client, projectRef, ensured.byName, {
				externalId,
				name: requireString(args, "name"),
				...(optionalString(args, "descriptionHtml")
					? { descriptionHtml: optionalString(args, "descriptionHtml") }
					: {}),
				...(parentId ? { parentId } : {}),
				stateName: optionalString(args, "stateName") ?? "Todo",
				labelIds: [...labelIds],
				...(optionalString(args, "priority") ? { priority: optionalString(args, "priority") } : {}),
			});
			return {
				...(outcome.ref ? { ref: outcome.ref } : {}),
				verified: outcome.ref !== undefined,
				...(outcome.created !== undefined
					? outcome.created
						? { created: true }
						: { updated: true }
					: {}),
				...(outcome.error ? { error: outcome.error } : {}),
			};
		},
	);

	tool(
		"plane_get_work_item",
		"Reads one work item by external id, with its state group, parent external id and label names.",
		schema({ projectExternalId: str, externalId: str }, ["projectExternalId", "externalId"]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const externalId = requireString(args, "externalId");
			const item = await findWorkItemByExternalId(client, project.id, externalId);
			if (!item) return { item: undefined, error: `plane: ${externalId} not found` };
			const states = await client.listStates(project.id);
			const labels = await client.listLabels(project.id);
			const own = await client.listOwnWorkItems(project.id);
			const parentExternalId = item.parent_id
				? own.find((candidate) => candidate.id === item.parent_id)?.external_id
				: undefined;
			return {
				item: {
					ref: itemRef(client, project, item),
					name: item.name,
					stateGroup: states.find((state) => state.id === item.state_id)?.group,
					...(parentExternalId ? { parentExternalId } : {}),
					labelNames: (item.label_ids ?? [])
						.map((id) => labels.find((label) => label.id === id)?.name)
						.filter((name): name is string => name !== undefined),
				},
			};
		},
	);

	tool(
		"plane_list_work_items",
		"Lists this system's work items in a project, optionally filtered by parent external id or state group.",
		schema({ projectExternalId: str, parentExternalId: str, stateGroup: str }, [
			"projectExternalId",
		]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const states = await client.listStates(project.id);
			const groupByStateId = new Map(states.map((state) => [state.id, state.group]));
			const all = await client.listOwnWorkItems(project.id);
			const externalById = new Map<string, string>();
			for (const item of all) {
				if (item.external_id) externalById.set(item.id, item.external_id);
			}
			let items = all;
			const parentExternalId = optionalString(args, "parentExternalId");
			if (parentExternalId) {
				const parent = items.find((item) => item.external_id === parentExternalId);
				items = parent ? items.filter((item) => item.parent_id === parent.id) : [];
			}
			const stateGroup = optionalString(args, "stateGroup");
			if (stateGroup) {
				items = items.filter(
					(item) => item.state_id != null && groupByStateId.get(item.state_id) === stateGroup,
				);
			}
			return {
				items: items.map((item) => ({
					ref: itemRef(client, project, item),
					name: item.name,
					stateGroup: item.state_id ? groupByStateId.get(item.state_id) : undefined,
					...(item.parent_id && externalById.get(item.parent_id)
						? { parentExternalId: externalById.get(item.parent_id) }
						: {}),
				})),
			};
		},
	);

	tool(
		"plane_set_work_item_state",
		"Moves one work item to a named §3.4 state (PATCH of state_id, held label toggled by read-modify-write), verified by read-back.",
		schema({ projectExternalId: str, externalId: str, stateName: str }, [
			"projectExternalId",
			"externalId",
			"stateName",
		]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const externalId = requireString(args, "externalId");
			const stateName = requireString(args, "stateName");
			const spec = planeStateSpec(stateName);
			if (!spec) return { verified: false, error: `plane: unknown state ${stateName}` };
			const item = await findWorkItemByExternalId(client, project.id, externalId);
			if (!item) return { verified: false, error: `plane: ${externalId} not found` };
			const ensured = await ensureStates(client, project.id);
			const state = ensured.byName.get(stateName);
			if (!state) {
				return {
					verified: false,
					error: ensured.errors[0] ?? `plane: state ${stateName} not ensured`,
				};
			}
			const labels = await client.listLabels(project.id);
			const currentStateName = [...ensured.byName.entries()].find(
				([, candidate]) => candidate.id === item.state_id,
			)?.[0];
			let labelIds: string[] | undefined;
			const held = labels.find((label) => label.name === "held");
			if (stateName === "Held" || currentStateName === "Held") {
				const outcome = await ensureLabel(client, project.id, "held");
				const heldId = outcome.label?.id ?? held?.id;
				const current = new Set(item.label_ids ?? []);
				if (stateName === "Held" && heldId) current.add(heldId);
				if (stateName !== "Held" && heldId) current.delete(heldId);
				labelIds = [...current];
			}
			try {
				await client.patchWorkItem(project.id, item.id, {
					state_id: state.id,
					...(labelIds ? { label_ids: labelIds } : {}),
				});
			} catch (error) {
				return { verified: false, error: errorText(error) };
			}
			const after = await client.getWorkItem(project.id, item.id);
			const group = [...ensured.byName.values()].find(
				(candidate) => candidate.id === after.state_id,
			)?.group;
			if (group !== spec.group) {
				return {
					verified: false,
					error: `plane: ${externalId} read back in group ${group ?? "(none)"}, expected ${spec.group} (drift)`,
				};
			}
			return { ref: itemRef(client, project, after), verified: true };
		},
	);

	tool(
		"plane_add_dependency",
		"Links externalId as blocked_by blockedByExternalId. Returns pending — with no POST attempted — when either endpoint is not a live, verified item.",
		schema({ projectExternalId: str, externalId: str, blockedByExternalId: str }, [
			"projectExternalId",
			"externalId",
			"blockedByExternalId",
		]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const externalId = requireString(args, "externalId");
			const blockedByExternalId = requireString(args, "blockedByExternalId");
			const item = await findWorkItemByExternalId(client, project.id, externalId);
			const target = await findWorkItemByExternalId(client, project.id, blockedByExternalId);
			if (!item || !target) {
				return {
					status: "pending",
					reason: `plane: dependency deferred: ${!item ? externalId : blockedByExternalId} has no Plane work item yet`,
				};
			}
			const map = await client.listDependencies(project.id, item.id);
			if (map.blocked_by.includes(target.id)) return { status: "already-linked" };
			await client.addDependency(project.id, item.id, target.id);
			return { status: "linked" };
		},
	);

	tool(
		"plane_list_dependencies",
		"Reads one work item's six-key dependency map, ids translated back to external ids where they are ours.",
		schema({ projectExternalId: str, externalId: str }, ["projectExternalId", "externalId"]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const externalId = requireString(args, "externalId");
			const item = await findWorkItemByExternalId(client, project.id, externalId);
			if (!item) throw new Error(`plane: ${externalId} not found`);
			const own = await client.listOwnWorkItems(project.id);
			const externalById = new Map(
				own.map((candidate) => [candidate.id, candidate.external_id ?? candidate.id]),
			);
			const map = await client.listDependencies(project.id, item.id);
			const translated = {} as Record<string, string[]>;
			for (const type of PLANE_RELATION_TYPES) {
				translated[type] = map[type].map((id) => externalById.get(id) ?? id);
			}
			return translated;
		},
	);

	tool(
		"plane_remove_dependency",
		"Removes the dependency between two of this system's work items, whichever type it carries.",
		schema({ projectExternalId: str, externalId: str, relatedExternalId: str }, [
			"projectExternalId",
			"externalId",
			"relatedExternalId",
		]),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const item = await findWorkItemByExternalId(
				client,
				project.id,
				requireString(args, "externalId"),
			);
			const related = await findWorkItemByExternalId(
				client,
				project.id,
				requireString(args, "relatedExternalId"),
			);
			if (!item || !related)
				return { removed: false, error: "plane: dependency endpoint not found" };
			await client.removeDependency(project.id, item.id, related.id);
			return { removed: true };
		},
	);

	tool(
		"plane_reconcile",
		"Read-only drift comparison of expected tracking records against the live Plane project; repairs are proposed, never applied. An optional `mirror` array of webhook mirror entries folds Plane-side changes (board drags, deletes) into the same drift stream.",
		schema(
			{
				projectExternalId: str,
				expected: { type: "array", items: { type: "object" } },
				mirror: { type: "array", items: { type: "object" } },
			},
			["projectExternalId", "expected"],
		),
		async (args) => {
			const project = await resolveProject(client, requireString(args, "projectExternalId"));
			const raw = args.expected;
			if (!Array.isArray(raw)) throw new Error("plane tool: expected must be an array");
			const expected: PlaneExpectedRecord[] = [];
			for (const entry of raw as TrackingRecord[]) {
				const stateName = entry.state ? mapPlaneStateName(entry.state) : undefined;
				const stateGroup = stateName ? planeStateSpec(stateName)?.group : undefined;
				if (entry.kind === "card") {
					expected.push({
						externalId: graphCardExternalId(entry.graphId),
						kind: "card",
						...(stateGroup ? { stateGroup } : {}),
					});
				} else if (entry.kind === "issue" && entry.nodeId) {
					expected.push({
						externalId: nodeExternalId(entry.graphId, entry.nodeId),
						kind: "issue",
						...(stateGroup ? { stateGroup } : {}),
					});
				} else if (entry.kind === "sub-issue" && entry.nodeId && entry.step !== undefined) {
					expected.push({
						externalId: stepExternalId(entry.graphId, entry.nodeId, entry.step),
						kind: "sub-issue",
						parentExternalId: nodeExternalId(entry.graphId, entry.parentNodeId ?? entry.nodeId),
						...(stateGroup ? { stateGroup } : {}),
					});
				}
			}
			const outcome = await reconcilePlane(client, project.id, expected);
			let drift = outcome.drift;
			if (Array.isArray(args.mirror)) {
				const entries = args.mirror.filter(isMirrorEntry);
				const extra = mirrorDrift(entries, expected).filter(
					(entry) =>
						!drift.some(
							(known) => known.class === entry.class && known.externalId === entry.externalId,
						),
				);
				drift = [...drift, ...extra];
			}
			return { drift, proposedRepairs: proposePlaneRepairs(drift) };
		},
	);

	tool(
		"plane_track_materialise",
		"Materialises a whole TrackPlan into Plane: ensure project and states, register card, node issues, step sub-issues, dependency links with pending-link deferral, all refs read-back verified.",
		schema(
			{
				plan: { type: "object" },
				project: { type: "object" },
			},
			["plan", "project"],
		),
		async (args) => {
			const plan = args.plan as TrackPlan | undefined;
			if (!plan || typeof plan.graphId !== "string" || !plan.task)
				throw new Error("plane tool: plan must be a TrackPlan");
			const projectArg = (args.project ?? {}) as Record<string, unknown>;
			const outcome =
				projectArg.register === true
					? await materialiseTrackPlan(client, plan, { kind: "register" })
					: await materialiseTrackPlan(client, plan, {
							kind: "milestone",
							codebase: requireString(projectArg, "codebase"),
							milestone: requireString(projectArg, "milestone"),
							...(typeof projectArg.name === "string" ? { name: projectArg.name } : {}),
							...(typeof projectArg.identifier === "string"
								? { identifier: projectArg.identifier }
								: {}),
						});
			return { refs: outcome.plane, status: outcome.status };
		},
	);

	tool(
		"plane_ensure_webhook",
		"Creates a workspace webhook and verifies it by listing it back. The one-time secret is never returned by this tool; capturing it into the receiver's env is the W4 wiring act.",
		schema({ url: str, scopes: { type: "array", items: str } }, ["url", "scopes"]),
		async (args) => {
			const url = requireString(args, "url");
			const scopes = optionalStringArray(args, "scopes") ?? [];
			const created = await client.createWebhook({ url, scopes });
			const hooks = await client.listWebhooks();
			return {
				webhookId: created.id,
				verified: hooks.some((hook) => hook.id === created.id),
			};
		},
	);

	return { defs, handlers };
}
