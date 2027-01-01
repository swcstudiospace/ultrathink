// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * An in-memory Plane API fake for tests: just enough of the v2 surface (plus the v1
 * project create) for the client and the track adapter to run against, with realistic
 * read-back behaviour — an upsert is visible to later reads, a state move changes the
 * item's group, dependencies accumulate per item. Every call is recorded so tests can
 * pin sequences and prove a POST never happened.
 */
export interface RecordedCall {
	method: string;
	url: string;
	body?: unknown;
}

interface FakeProject {
	id: string;
	name: string;
	identifier: string;
	external_id: string | null;
	external_source: string | null;
}

interface FakeState {
	id: string;
	name: string;
	group: string;
	color?: string;
	sequence?: number;
	external_id: string | null;
	external_source: string | null;
}

interface FakeLabel {
	id: string;
	name: string;
	color?: string;
	external_id: string | null;
	external_source: string | null;
}

interface FakeItem {
	id: string;
	projectId: string;
	name: string;
	identifier: string;
	sequence_id: number;
	description_html?: string;
	state_id: string | null;
	parent_id: string | null;
	label_ids: string[];
	priority?: string;
	external_id: string | null;
	external_source: string | null;
}

const RELATION_TYPES = [
	"blocked_by",
	"blocking",
	"start_before",
	"start_after",
	"finish_before",
	"finish_after",
] as const;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

function problem(status: number, title: string, detail: string, code: string): Response {
	return json({ type: "about:blank", title, status, detail, code }, status, {
		"Content-Type": "application/problem+json",
	});
}

export class FakePlane {
	readonly calls: RecordedCall[] = [];
	readonly projects: FakeProject[] = [];
	readonly states = new Map<string, FakeState[]>();
	readonly labels = new Map<string, FakeLabel[]>();
	readonly items: FakeItem[] = [];
	readonly dependencies = new Map<string, Record<string, string[]>>();
	readonly webhooks: { id: string; url: string }[] = [];
	/** When set, work-item list reads hide items (the read-back-miss scenario). */
	hideItemsFromReads = false;
	private sequence = 0;

	constructor(readonly slug = "acme") {}

	seedProject(input: {
		id?: string;
		name: string;
		identifier: string;
		external_id?: string | null;
		external_source?: string | null;
	}): FakeProject {
		const project: FakeProject = {
			id: input.id ?? `proj-${this.projects.length + 1}`,
			name: input.name,
			identifier: input.identifier,
			external_id: input.external_id ?? null,
			external_source: input.external_source ?? null,
		};
		this.projects.push(project);
		return project;
	}

	postCalls(fragment: string): RecordedCall[] {
		return this.calls.filter((call) => call.method === "POST" && call.url.includes(fragment));
	}

	readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = (init?.method ?? "GET").toUpperCase();
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
		this.calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
		const parsed = new URL(url);
		const v2 = parsed.pathname.match(/^\/api\/v2\/workspaces\/[^/]+(\/.*)$/);
		const v1 = parsed.pathname.match(/^\/api\/v1\/workspaces\/[^/]+(\/.*)$/);
		if (v1 && method === "POST" && v1[1] === "/projects/") {
			const create = body as Omit<FakeProject, "id">;
			const project = this.seedProject(create);
			return json(project, 201);
		}
		if (!v2) return problem(404, "Not found", `no route for ${parsed.pathname}`, "not_found");
		const rest = v1 ? "" : (v2[1] as string);
		const query = parsed.searchParams;
		if (method === "GET" && rest === "/") {
			return json({ id: "ws-1", name: "Acme", slug: this.slug });
		}
		if (rest === "/projects/" && method === "GET") {
			let out = this.projects;
			const externalId = query.get("external_id");
			const identifier = query.get("identifier");
			if (externalId) out = out.filter((project) => project.external_id === externalId);
			if (identifier) out = out.filter((project) => project.identifier === identifier);
			return json({ results: out });
		}
		if (rest === "/projects/bulk/" && method === "POST") {
			const creates = (body as { projects: Omit<FakeProject, "id">[] }).projects;
			return json(
				creates.map((create) => this.seedProject(create)),
				201,
			);
		}
		if (rest === "/webhooks/" && method === "GET") return json({ results: this.webhooks });
		if (rest === "/webhooks/" && method === "POST") {
			const hook = { id: `hook-${this.webhooks.length + 1}`, url: (body as { url: string }).url };
			this.webhooks.push(hook);
			return json({ ...hook, secret: "whsec_never_surface_me" }, 201);
		}
		const projectMatch = rest.match(/^\/projects\/([^/]+)(\/.*)$/);
		if (!projectMatch) return problem(404, "Not found", "no such route", "not_found");
		const projectId = projectMatch[1] as string;
		const sub = projectMatch[2] as string;
		const project = this.projects.find((candidate) => candidate.id === projectId);
		if (!project) return problem(404, "Not found", "no such project", "not_found");
		if (sub === "/states/" && method === "GET") {
			return json({ results: this.states.get(projectId) ?? [] });
		}
		if (sub === "/states/upsert/" && method === "POST") {
			const upsert = body as Omit<FakeState, "id">;
			const list = this.states.get(projectId) ?? [];
			const found = list.find(
				(state) => state.external_id === upsert.external_id && upsert.external_id !== null,
			);
			if (found) {
				Object.assign(found, upsert);
				return json(found);
			}
			const state: FakeState = { ...upsert, id: `state-${upsert.external_id}` };
			list.push(state);
			this.states.set(projectId, list);
			return json(state, 201);
		}
		if (sub === "/labels/" && method === "GET") {
			return json({ results: this.labels.get(projectId) ?? [] });
		}
		if (sub === "/labels/upsert/" && method === "POST") {
			const upsert = body as Omit<FakeLabel, "id">;
			const list = this.labels.get(projectId) ?? [];
			const found = list.find(
				(label) => label.external_id === upsert.external_id && upsert.external_id !== null,
			);
			if (found) return json(found);
			const label: FakeLabel = { ...upsert, id: `label-${upsert.external_id}` };
			list.push(label);
			this.labels.set(projectId, list);
			return json(label, 201);
		}
		if (sub === "/work-items/" && method === "GET") {
			if (this.hideItemsFromReads) return json({ results: [] });
			let out = this.items.filter((item) => item.projectId === projectId);
			const externalId = query.get("external_id");
			if (externalId) out = out.filter((item) => item.external_id === externalId);
			return json({ results: out.map((item) => this.wire(item)) });
		}
		if (sub === "/work-items/upsert/" && method === "POST") {
			const upsert = body as {
				name: string;
				description_html?: string;
				state_id?: string;
				parent_id?: string;
				label_ids?: string[];
				priority?: string;
				external_id: string;
				external_source: string;
			};
			const found = this.items.find(
				(item) =>
					item.projectId === projectId &&
					item.external_id === upsert.external_id &&
					item.external_source === upsert.external_source,
			);
			if (found) {
				found.name = upsert.name;
				found.description_html = upsert.description_html;
				found.state_id = upsert.state_id ?? found.state_id;
				found.parent_id = upsert.parent_id ?? found.parent_id;
				found.label_ids = upsert.label_ids ?? found.label_ids;
				return json(this.wire(found), 200, { "X-Plane-Upsert": "updated" });
			}
			this.sequence += 1;
			const item: FakeItem = {
				id: `item-${upsert.external_id}`,
				projectId,
				name: upsert.name,
				identifier: `${project.identifier}-${this.sequence}`,
				sequence_id: this.sequence,
				description_html: upsert.description_html,
				state_id: upsert.state_id ?? null,
				parent_id: upsert.parent_id ?? null,
				label_ids: upsert.label_ids ?? [],
				priority: upsert.priority,
				external_id: upsert.external_id,
				external_source: upsert.external_source,
			};
			this.items.push(item);
			return json(this.wire(item), 201, { "X-Plane-Upsert": "created" });
		}
		const itemMatch = sub.match(/^\/work-items\/([^/]+)(\/.*)?$/);
		if (itemMatch) {
			const itemId = decodeURIComponent(itemMatch[1] as string);
			const tail = itemMatch[2] ?? "/";
			const item = this.items.find(
				(candidate) => candidate.id === itemId && candidate.projectId === projectId,
			);
			if (!item) return problem(404, "Not found", "no such work item", "not_found");
			if (tail === "/" && method === "GET") return json(this.wire(item));
			if (tail === "/" && method === "PATCH") {
				const patch = body as { state_id?: string; label_ids?: string[] };
				if (patch.state_id !== undefined) item.state_id = patch.state_id;
				if (patch.label_ids !== undefined) item.label_ids = patch.label_ids;
				return json(this.wire(item));
			}
			if (tail === "/dependencies/" && method === "GET") {
				const map = this.dependencies.get(item.id) ?? {};
				const out: Record<string, string[]> = {};
				for (const type of RELATION_TYPES) out[type] = [...(map[type] ?? [])];
				return json(out);
			}
			if (tail === "/dependencies/" && method === "POST") {
				const depBody = body as { relation_type: string; work_item_ids: string[] };
				const reverseOf: Record<string, string> = {
					blocked_by: "blocking",
					blocking: "blocked_by",
					start_before: "start_after",
					start_after: "start_before",
					finish_before: "finish_after",
					finish_after: "finish_before",
				};
				const map = this.dependencies.get(item.id) ?? {};
				map[depBody.relation_type] = [
					...new Set([...(map[depBody.relation_type] ?? []), ...depBody.work_item_ids]),
				];
				this.dependencies.set(item.id, map);
				const reverseType = reverseOf[depBody.relation_type];
				if (reverseType) {
					for (const otherId of depBody.work_item_ids) {
						const reverse = this.dependencies.get(otherId) ?? {};
						reverse[reverseType] = [...new Set([...(reverse[reverseType] ?? []), item.id])];
						this.dependencies.set(otherId, reverse);
					}
				}
				return json({}, 201);
			}
			const removeMatch = tail.match(/^\/dependencies\/([^/]+)\/$/);
			if (removeMatch && method === "DELETE") {
				const relatedId = decodeURIComponent(removeMatch[1] as string);
				const map = this.dependencies.get(item.id) ?? {};
				for (const type of RELATION_TYPES) {
					if (map[type]) map[type] = map[type].filter((id) => id !== relatedId);
				}
				this.dependencies.set(item.id, map);
				return new Response(null, { status: 204 });
			}
		}
		return problem(404, "Not found", `no route for ${method} ${rest}`, "not_found");
	};

	private wire(item: FakeItem): Record<string, unknown> {
		return {
			id: item.id,
			name: item.name,
			identifier: item.identifier,
			sequence_id: item.sequence_id,
			description_html: item.description_html,
			state_id: item.state_id,
			parent_id: item.parent_id,
			label_ids: item.label_ids,
			priority: item.priority,
			external_id: item.external_id,
			external_source: item.external_source,
		};
	}
}

import { PlaneClient } from "./client.ts";

export function fakeClient(fake: FakePlane, apiKey = "test-key"): { client: PlaneClient } {
	return {
		client: new PlaneClient(
			{ baseUrl: "https://api.plane.so", workspaceSlug: fake.slug, apiKey },
			{ fetch: fake.fetch as typeof fetch, requestsPerMinute: 100_000 },
		),
	};
}
