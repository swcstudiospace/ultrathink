// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * What ultrathink does in Plane: one project per git repository, issues and sub-issues addressed by a stable key, and
 * moves between the columns of the project's board.
 *
 * Identity lives in Plane, not in a local file. A project carries `external_source=ultrathink` and
 * `external_id=repo:<owner>/<repo>` (its description repeats the id, for a server that does not return the fields), and
 * a work item carries its key as `external_id`. A second run, another machine or a run resumed after a failure therefore
 * finds the same rows. Plane checks a work item's external id when it is created but has no uniqueness rule in its
 * database, so two creates at the same instant could both pass; a per-key lock closes that window on this machine.
 *
 * Columns are resolved by state group, never by name: a team may rename "In Progress", the group stays `started`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { withStoreLock } from "../mcp/store.ts";
import { abortableSleep } from "../resilience/sleep.ts";
import { isAbortError } from "../shared.ts";
import { type PlaneClient, PlaneApiError, isUuid } from "./client.ts";
import {
	itemContent,
	numberedIdentifier,
	projectIdentifier,
	projectName,
	revisionOf,
} from "./content.ts";
import {
	PLANE_SOURCE,
	type PlaneGroup,
	type PlanePriority,
	type PlaneProject,
	type PlaneState,
	type PlaneWorkItem,
} from "./types.ts";

const INBOX_ID = "inbox";
/** Names and identifiers tried before a project create gives up. */
const MAX_PROJECT_ATTEMPTS = 12;
/** Rows written at once. The shared limiter decides the pace; this only bounds the open requests. */
const SYNC_CONCURRENCY = 4;
const REPO_SLUG = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
/** How far along a group is; `cancelled` ends a row like `completed` does. */
const RANK: Record<PlaneGroup, number> = {
	backlog: 0,
	unstarted: 1,
	started: 2,
	completed: 3,
	cancelled: 3,
};

/** A problem the caller can fix: a bad project reference, an archived project, a board without a needed column. */
export class PlaneUsageError extends Error {
	override readonly name = "PlaneUsageError";
}

export interface PlaneProjectRef {
	id: string;
	name: string;
	identifier: string;
	/** The project's work items in the web app: a Kanban board once its Board layout is chosen. */
	url: string;
}

export interface PlaneItemRef {
	id: string;
	/** For example `CORE-12`. */
	identifier: string;
	url: string;
	title: string;
	key?: string;
	column?: PlaneGroup;
	parentId?: string;
}

type PlaneUpsertAction = "created" | "updated" | "unchanged";

interface PlaneUpsertInput {
	/** The row's stable key: its external id in Plane. Build one with `externalId`. */
	key: string;
	title: string;
	description: string;
	/** Printed last in the description, for example the join key shared with other trackers. */
	footer?: string;
	priority?: PlanePriority;
	/** Column of a new row (default `unstarted`). An existing row moves to it only when that is a step forward. */
	column?: PlaneGroup;
	/** Work item id of the parent; set for a sub-issue. */
	parentId?: string;
}

export interface PlaneSyncItem extends Omit<PlaneUpsertInput, "parentId"> {
	subIssues: Omit<PlaneUpsertInput, "parentId">[];
}

export interface PlaneSyncResult {
	status: "complete" | "partial" | "failed";
	items: Record<string, PlaneItemRef>;
	counts: Record<PlaneUpsertAction, number>;
	/** Rows of the plan that have no work item yet. */
	missing: number;
	errors: string[];
}

interface PlaneSyncHooks {
	/** Rows the caller already holds a reference to: taken as written, with no request. */
	have?: Readonly<Record<string, PlaneItemRef>>;
	/**
	 * Skips the read that finds the rows of earlier runs, for a caller that keeps its own references or knows the plan is
	 * new. Nothing is written twice either way: a taken key answers the create with the row that holds it.
	 */
	skipLookup?: boolean;
	/** Called after each row is written or found, so a caller can save the reference before the next row. */
	onItem?: (key: string, ref: PlaneItemRef, action: PlaneUpsertAction) => void;
	onError?: (message: string) => void;
	signal?: AbortSignal;
}

interface PlaneBoardColumn {
	name: string;
	group: PlaneGroup;
	total: number;
	items: (PlaneItemRef & { subIssues: { done: number; total: number } })[];
}

export interface PlaneService {
	listProjects(signal?: AbortSignal): Promise<PlaneProjectRef[]>;
	/** The project of a repository (`owner/repo`), or the inbox project without one. Undefined when there is none yet. */
	findProject(repo: string | undefined, signal?: AbortSignal): Promise<PlaneProjectRef | undefined>;
	/** Like `findProject`, and creates the project when there is none. */
	ensureProject(repo: string | undefined, signal?: AbortSignal): Promise<PlaneProjectRef>;
	/** A project named by id, by identifier (`CORE`) or by repository (`owner/repo`). Never creates one. */
	resolveProject(reference: string, signal?: AbortSignal): Promise<PlaneProjectRef>;
	upsert(
		project: PlaneProjectRef,
		input: PlaneUpsertInput,
		signal?: AbortSignal,
	): Promise<{ ref: PlaneItemRef; action: PlaneUpsertAction }>;
	/** A work item named by id, by printed name (`CORE-12`) or by key. */
	findItem(
		project: PlaneProjectRef,
		reference: string,
		signal?: AbortSignal,
	): Promise<PlaneItemRef | undefined>;
	/** Moves a row to a column. With `forwardOnly` a row that is already as far along stays where it is. */
	setColumn(
		project: PlaneProjectRef,
		reference: string,
		column: PlaneGroup,
		options?: { forwardOnly?: boolean; signal?: AbortSignal },
	): Promise<{ ref: PlaneItemRef; moved: boolean }>;
	listItems(project: PlaneProjectRef, signal?: AbortSignal): Promise<PlaneItemRef[]>;
	board(
		project: PlaneProjectRef,
		options?: { includeSubIssues?: boolean; limitPerColumn?: number; signal?: AbortSignal },
	): Promise<PlaneBoardColumn[]>;
	/** Writes a whole breakdown. One failed row never stops the others, and a repeat writes only what is missing or changed. */
	sync(
		project: PlaneProjectRef,
		items: readonly PlaneSyncItem[],
		hooks?: PlaneSyncHooks,
	): Promise<PlaneSyncResult>;
}

export interface PlaneServiceOptions {
	client: PlaneClient;
	workspace: string;
	/** Origin of the web app, for links. */
	appUrl: string;
	projects: Readonly<Record<string, string>>;
	inboxProject: string;
	/** Directory of the per-key create locks; undefined takes none (one process, tests). */
	lockDir?: string;
}

/** `owner/repo` in lower case, or undefined for anything that is not a repository slug. */
export function normalizeRepo(repo: string | undefined): string | undefined {
	const slug =
		repo
			?.trim()
			.toLowerCase()
			.replace(/\.git$/, "") ?? "";
	return REPO_SLUG.test(slug) ? slug : undefined;
}

function marker(identity: string): string {
	return `ultrathink project ${identity}`;
}

function owns(project: PlaneProject, identity: string): boolean {
	if (project.externalSource !== undefined)
		return project.externalSource === PLANE_SOURCE && project.externalId === identity;
	// Only a server that does not serialize the external fields is read by the description marker.
	return project.description.split("\n").some((line) => line.trim() === marker(identity));
}

function errorText(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 240);
}

/** A refusal that every later request of this run would meet too: a bad key, no access, a missing workspace. */
function refusesAll(error: unknown): boolean {
	return error instanceof PlaneApiError && (error.status === 401 || error.status === 403);
}

async function pool<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) await work(items[next++] as T);
	};
	await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, items.length) }, worker));
}

export function createPlaneService(options: PlaneServiceOptions): PlaneService {
	const { client, workspace } = options;
	const states = new Map<string, Promise<PlaneState[]>>();

	/**
	 * Runs one create under a machine-wide lock for its key. A lock that cannot be taken (an unwritable directory, a stuck
	 * holder) does not stop the create: Plane's own external id check still refuses a second row.
	 */
	const locked = async <T>(
		key: string,
		signal: AbortSignal | undefined,
		work: () => Promise<T>,
	): Promise<T> => {
		if (options.lockDir === undefined) return await work();
		const name = createHash("sha256").update(`${workspace}\0${key}`).digest("hex").slice(0, 24);
		let started = false;
		const run = (): Promise<T> => {
			started = true;
			return work();
		};
		try {
			return await withStoreLock(join(options.lockDir, `create-${name}`), run, {
				sleep: (ms) => abortableSleep(ms, signal),
			});
		} catch (error) {
			if (started || isAbortError(error)) throw error;
			return await run();
		}
	};

	const projectRef = (project: PlaneProject): PlaneProjectRef => ({
		id: project.id,
		name: project.name,
		identifier: project.identifier,
		url: `${options.appUrl}/${workspace}/projects/${project.id}/issues/`,
	});

	const usable = (project: PlaneProject): PlaneProjectRef => {
		if (project.archived)
			throw new PlaneUsageError(
				`Plane project ${project.identifier} is archived; restore it in Plane or map the repository to another project in plane.projects`,
			);
		return projectRef(project);
	};

	/** The columns of a project in board order. Read once per service: a board's columns rarely change during a run. */
	const columns = (projectId: string, signal?: AbortSignal): Promise<PlaneState[]> => {
		const known = states.get(projectId);
		if (known) return known;
		const loading = client.listStates(projectId, signal);
		states.set(projectId, loading);
		loading.catch(() => states.delete(projectId));
		return loading;
	};

	/** The first column of a group. A board without a To do column uses its backlog; other missing groups are an error. */
	const columnFor = (
		all: PlaneState[],
		group: PlaneGroup,
		project: PlaneProjectRef,
	): PlaneState => {
		const found =
			all.find((state) => state.group === group) ??
			(group === "unstarted" ? all.find((state) => state.group === "backlog") : undefined);
		if (!found)
			throw new PlaneUsageError(
				`Plane project ${project.identifier} has no column in the "${group}" group; add one in the project's state settings`,
			);
		return found;
	};

	const itemRef = (
		project: PlaneProjectRef,
		item: PlaneWorkItem,
		all: PlaneState[],
	): PlaneItemRef => {
		const identifier = `${project.identifier}-${item.sequenceId}`;
		const column = all.find((state) => state.id === item.state)?.group;
		return {
			id: item.id,
			identifier,
			url: `${options.appUrl}/${workspace}/browse/${identifier}/`,
			title: item.name,
			...(item.externalSource === PLANE_SOURCE && item.externalId ? { key: item.externalId } : {}),
			...(column ? { column } : {}),
			...(item.parent ? { parentId: item.parent } : {}),
		};
	};

	/** The project carrying `identity`. Two can exist after a race between machines: the older one always wins. */
	const byIdentity = (projects: PlaneProject[], identity: string): PlaneProject | undefined =>
		projects
			.filter((project) => owns(project, identity))
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];

	const byReference = (projects: PlaneProject[], reference: string): PlaneProject | undefined => {
		const wanted = reference.trim().toLowerCase();
		return projects.find(
			(project) =>
				project.id.toLowerCase() === wanted || project.identifier.toLowerCase() === wanted,
		);
	};

	/** The repository whose project is meant (following renames), or the project the user mapped it to. */
	const target = (repo: string | undefined): { repo?: string; mapped?: string } => {
		const slug = normalizeRepo(repo);
		if (slug === undefined) return {};
		const entry = Object.hasOwn(options.projects, slug) ? options.projects[slug] : undefined;
		if (entry === undefined) return { repo: slug };
		let alias = normalizeRepo(entry);
		if (alias === undefined) return { repo: slug, mapped: entry };
		// A repository renamed twice has two entries; `seen` stops a map that points back at itself.
		const seen = new Set([slug]);
		while (!seen.has(alias) && Object.hasOwn(options.projects, alias)) {
			seen.add(alias);
			const next: string = options.projects[alias] as string;
			const further = normalizeRepo(next);
			if (further === undefined) return { repo: alias, mapped: next };
			alias = further;
		}
		return { repo: alias };
	};

	const locate = (
		projects: PlaneProject[],
		wanted: { repo?: string; mapped?: string },
	): PlaneProject | undefined => {
		if (wanted.mapped === undefined)
			return byIdentity(projects, wanted.repo ? `repo:${wanted.repo}` : INBOX_ID);
		const mapped = byReference(projects, wanted.mapped);
		if (!mapped)
			throw new PlaneUsageError(
				`plane.projects maps ${wanted.repo} to "${wanted.mapped}", which is no project this key can see`,
			);
		return mapped;
	};

	const createProject = async (
		repo: string | undefined,
		listed: PlaneProject[],
		signal?: AbortSignal,
	): Promise<PlaneProject> => {
		const identity = repo ? `repo:${repo}` : INBOX_ID;
		const [owner = "", short = ""] = repo?.split("/") ?? [];
		const base = (repo ? projectName(short) : projectName(options.inboxProject)) || "ultrathink";
		const names = [base, projectName(`${owner} ${base}`)];
		const identifier = projectIdentifier(repo ? short : base);
		const takenNames = new Set(listed.map((project) => project.name.toLowerCase()));
		const takenIdentifiers = new Set(listed.map((project) => project.identifier.toUpperCase()));
		const nextName = (): string => {
			for (let n = 0; ; n++) {
				const name = names[n] ?? `${names[1]} ${n}`;
				if (name !== "" && !takenNames.has(name.toLowerCase())) return name;
			}
		};
		const nextIdentifier = (): string => {
			for (let n = 1; ; n++) {
				const candidate = numberedIdentifier(identifier, n);
				if (!takenIdentifiers.has(candidate)) return candidate;
			}
		};
		let refusal: unknown;
		for (let attempt = 0; attempt < MAX_PROJECT_ATTEMPTS; attempt++) {
			const name = nextName();
			const code = nextIdentifier();
			try {
				return await client.createProject(
					{
						name,
						identifier: code,
						description: `${repo ? `Plans and issues for ${repo}.` : "Plans made outside a repository."}\n${marker(identity)}`,
						external_source: PLANE_SOURCE,
						external_id: identity,
					},
					signal,
				);
			} catch (error) {
				const taken =
					error instanceof PlaneApiError &&
					(error.status === 409 ||
						(error.status === 400 && /\b(?:taken|already exists)\b/i.test(error.message)));
				if (!taken) throw error;
				refusal = error;
				// The refused create may be this project: a retry after a lost reply, or another machine.
				const now = byIdentity(await client.listProjects(signal), identity);
				if (now) return now;
				const onIdentifier = /identifier/i.test(error.message);
				const onName = /\bname\b/i.test(error.message);
				// A project this key cannot list (a private one) holds the name or identifier: try the next. A refusal that
				// names neither field may mean either, so both move on; only a taken name or identifier is retried at all.
				if (onIdentifier || !onName) takenIdentifiers.add(code);
				if (onName || !onIdentifier) takenNames.add(name.toLowerCase());
			}
		}
		throw refusal;
	};

	const upsertItem = async (
		project: PlaneProjectRef,
		input: PlaneUpsertInput,
		known: ReadonlyMap<string, PlaneWorkItem> | undefined,
		signal?: AbortSignal,
	): Promise<{ ref: PlaneItemRef; action: PlaneUpsertAction }> => {
		const all = await columns(project.id, signal);
		const content = itemContent(input);
		const revise = async (item: PlaneWorkItem) => {
			const changes: Parameters<PlaneClient["updateWorkItem"]>[2] = {};
			const mark = revisionOf(item.descriptionHtml);
			const reprioritised = input.priority !== undefined && mark?.priority !== input.priority;
			if (mark?.revision !== content.revision || reprioritised) {
				changes.name = content.name;
				changes.description_html = content.html;
				if (input.priority) changes.priority = input.priority;
			}
			// A parent somebody chose in Plane stays; only a row that lost its parent is attached again.
			if (input.parentId && !item.parent) changes.parent = input.parentId;
			if (input.column) {
				const from = all.find((state) => state.id === item.state)?.group;
				if (from === undefined || RANK[input.column] > RANK[from])
					changes.state = columnFor(all, input.column, project).id;
			}
			if (Object.keys(changes).length === 0)
				return { ref: itemRef(project, item, all), action: "unchanged" as const };
			const next = await client.updateWorkItem(project.id, item.id, changes, signal);
			return { ref: itemRef(project, next, all), action: "updated" as const };
		};

		/** A ref is only ever taken from the project asked for: an answer naming another is an error, never adopted. */
		const inProject = (item: PlaneWorkItem): PlaneWorkItem => {
			if (item.project !== undefined && item.project !== project.id)
				throw new PlaneUsageError(
					`Plane answered ${input.key} with a work item of another project than ${project.identifier}`,
				);
			return item;
		};
		const existing = known?.get(input.key);
		if (existing) return await revise(existing);
		return await locked(`item\0${project.id}\0${input.key}`, signal, async () => {
			try {
				const created = await client.createWorkItem(
					project.id,
					{
						name: content.name,
						description_html: content.html,
						state: columnFor(all, input.column ?? "unstarted", project).id,
						...(input.priority ? { priority: input.priority } : {}),
						...(input.parentId ? { parent: input.parentId } : {}),
						external_source: PLANE_SOURCE,
						external_id: input.key,
					},
					signal,
				);
				return { ref: itemRef(project, inProject(created), all), action: "created" as const };
			} catch (error) {
				if (!(error instanceof PlaneApiError) || error.status !== 409) throw error;
				const holder = error.conflictId
					? await client.getWorkItem(project.id, error.conflictId, signal)
					: await client.findWorkItem(project.id, PLANE_SOURCE, input.key, signal);
				if (!holder)
					throw new PlaneUsageError(
						`the Plane work item for ${input.key} is archived or in intake; restore it in Plane to update it`,
					);
				return await revise(inProject(holder));
			}
		});
	};

	const find = async (
		project: PlaneProjectRef,
		reference: string,
		signal?: AbortSignal,
	): Promise<PlaneWorkItem | undefined> => {
		const wanted = reference.trim();
		if (isUuid(wanted)) return await client.getWorkItem(project.id, wanted, signal);
		if (wanted.toUpperCase().startsWith(`${project.identifier.toUpperCase()}-`)) {
			const named = await client.getWorkItemByName(wanted, signal);
			// Looked up across the workspace, so a row of another project is not this one.
			if (named && (named.project === undefined || named.project === project.id)) return named;
		}
		return await client.findWorkItem(project.id, PLANE_SOURCE, wanted, signal);
	};

	const service: PlaneService = {
		async listProjects(signal) {
			return (await client.listProjects(signal))
				.filter((project) => !project.archived)
				.map(projectRef);
		},
		async findProject(repo, signal) {
			const found = locate(await client.listProjects(signal), target(repo));
			return found && usable(found);
		},
		async ensureProject(repo, signal) {
			const wanted = target(repo);
			const found = locate(await client.listProjects(signal), wanted);
			if (found) return usable(found);
			return await locked(`project\0${wanted.repo ?? INBOX_ID}`, signal, async () => {
				// Listed again under the lock: another process may have created it while this one waited.
				const listed = await client.listProjects(signal);
				const now = locate(listed, wanted);
				return usable(now ?? (await createProject(wanted.repo, listed, signal)));
			});
		},
		async resolveProject(reference, signal) {
			if (normalizeRepo(reference) !== undefined) {
				const found = await service.findProject(reference, signal);
				if (found) return found;
				throw new PlaneUsageError(
					`no Plane project for ${reference} yet; create it with plane_ensure_project`,
				);
			}
			const found = byReference(await client.listProjects(signal), reference);
			if (!found)
				throw new PlaneUsageError(`no Plane project "${reference}" that this key can see`);
			return usable(found);
		},
		upsert: (project, input, signal) => upsertItem(project, input, undefined, signal),
		async findItem(project, reference, signal) {
			const item = await find(project, reference, signal);
			return item && itemRef(project, item, await columns(project.id, signal));
		},
		async setColumn(project, reference, column, { forwardOnly = false, signal } = {}) {
			const [item, all] = await Promise.all([
				find(project, reference, signal),
				columns(project.id, signal),
			]);
			if (!item)
				throw new PlaneUsageError(
					`no work item "${reference}" in Plane project ${project.identifier}`,
				);
			const from = all.find((state) => state.id === item.state)?.group;
			if (from === column || (forwardOnly && from !== undefined && RANK[from] >= RANK[column]))
				return { ref: itemRef(project, item, all), moved: false };
			const state = columnFor(all, column, project).id;
			const next = await client.updateWorkItem(project.id, item.id, { state }, signal);
			return { ref: itemRef(project, next, all), moved: true };
		},
		async listItems(project, signal) {
			const [items, all] = await Promise.all([
				client.listWorkItems(project.id, signal),
				columns(project.id, signal),
			]);
			return items.map((item) => itemRef(project, item, all));
		},
		async board(project, { includeSubIssues = false, limitPerColumn = 50, signal } = {}) {
			const [items, all] = await Promise.all([
				client.listWorkItems(project.id, signal),
				columns(project.id, signal),
			]);
			const progress = new Map<string, { done: number; total: number }>();
			const finished = new Set(
				all.filter((state) => state.group === "completed").map((state) => state.id),
			);
			for (const item of items) {
				if (!item.parent) continue;
				const count = progress.get(item.parent) ?? { done: 0, total: 0 };
				count.total += 1;
				if (item.state && finished.has(item.state)) count.done += 1;
				progress.set(item.parent, count);
			}
			return all.map((state) => {
				const inColumn = items
					.filter((item) => item.state === state.id && (includeSubIssues || !item.parent))
					.sort((a, b) => a.sequenceId - b.sequenceId);
				return {
					name: state.name,
					group: state.group,
					total: inColumn.length,
					items: inColumn.slice(0, limitPerColumn).map((item) => ({
						...itemRef(project, item, all),
						subIssues: progress.get(item.id) ?? { done: 0, total: 0 },
					})),
				};
			});
		},
		async sync(project, items, hooks = {}) {
			const { signal } = hooks;
			const result: PlaneSyncResult = {
				status: "failed",
				items: Object.create(null) as Record<string, PlaneItemRef>,
				counts: { created: 0, updated: 0, unchanged: 0 },
				missing: 0,
				errors: [],
			};
			const total = items.reduce((sum, item) => sum + 1 + item.subIssues.length, 0);
			let stopped = false;
			const fail = (message: string): void => {
				result.errors.push(message);
				hooks.onError?.(message);
			};
			/** Ends the run after one line: every later row would fail for the same reason. */
			const stop = (error: unknown): void => {
				if (stopped) return;
				stopped = true;
				fail(isAbortError(error) ? "plane: time budget exhausted" : `plane: ${errorText(error)}`);
			};
			const write = async (
				known: ReadonlyMap<string, PlaneWorkItem>,
				input: PlaneUpsertInput,
			): Promise<PlaneItemRef | undefined> => {
				if (stopped) return undefined;
				const held =
					hooks.have && Object.hasOwn(hooks.have, input.key) ? hooks.have[input.key] : undefined;
				if (held) {
					result.items[input.key] = held;
					result.counts.unchanged += 1;
					return held;
				}
				try {
					const { ref, action } = await upsertItem(project, input, known, signal);
					result.items[input.key] = ref;
					result.counts[action] += 1;
					hooks.onItem?.(input.key, ref, action);
					return ref;
				} catch (error) {
					if (isAbortError(error) || signal?.aborted || refusesAll(error)) stop(error);
					else fail(`plane ${input.key}: ${errorText(error)}`);
					return undefined;
				}
			};
			try {
				// One paged read finds every row an earlier run made. A row it misses is still not duplicated: its create
				// answers 409 and the existing item is adopted.
				const [listed] = await Promise.all([
					hooks.skipLookup ? [] : client.listWorkItems(project.id, signal),
					columns(project.id, signal),
				]);
				const known = new Map(
					listed
						.filter((item) => item.externalSource === PLANE_SOURCE && item.externalId)
						.map((item) => [item.externalId as string, item]),
				);
				// Issues first and in order, so the board numbers them as the plan does; sub-issues follow in parallel.
				for (const item of items) await write(known, item);
				const children = items.flatMap((item) =>
					item.subIssues.map((sub) => ({ parent: item.key, sub })),
				);
				await pool(children, async ({ parent, sub }) => {
					const parentId = result.items[parent]?.id;
					if (parentId === undefined) {
						if (!stopped) fail(`plane ${sub.key}: not written, because its issue was not`);
						return;
					}
					await write(known, { ...sub, parentId });
				});
			} catch (error) {
				stop(error);
			}
			const written = Object.keys(result.items).length;
			result.missing = total - written;
			result.status =
				result.missing === 0 && result.errors.length === 0
					? "complete"
					: written > 0
						? "partial"
						: "failed";
			return result;
		},
	};
	return service;
}
