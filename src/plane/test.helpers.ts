// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * An in-process Plane: a real HTTP server on a loopback port that behaves like the documented v1 API, with the details
 * taken from Plane's open source server (makeplane/plane, apps/api/plane/api): a sliding rate window per key, cursor
 * pages, 409 with the holder's id for a taken external id, 409 for a taken project name or identifier, the external id
 * lookup that answers one object or 404, and descriptions that come back re-serialized. Tests never leave the machine.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared.ts";
import { type PlaneClient, createPlaneClient } from "./client.ts";
import { type RateLimiter, createRateLimiter } from "./limiter.ts";
import { type PlaneService, createPlaneService } from "./service.ts";

export const TEST_KEY = "plane_api_UTTESTKEY0123456789abcdef";
const FORBIDDEN = /[&+,:;$^}{*=?@#|'<>.()%!-]/;
const WINDOW_MS = 60_000;

type Row = Record<string, unknown> & { id: string };

export interface FakeRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	body: Record<string, unknown>;
}

/** What a planned fault does: answer instead of the handler, or run the handler and lose its reply. */
type Fault = Response | "lose-reply";

export class FakePlane {
	readonly requests: FakeRequest[] = [];
	readonly projects: Row[] = [];
	readonly states: Row[] = [];
	readonly items: Row[] = [];
	/** Requests a minute per key. */
	limit = 60;
	/** Returns a fault for a request, or undefined to handle it. Called once per request. */
	fault: ((request: FakeRequest, count: number) => Fault | undefined) | undefined;
	/** Project list responses without the external id fields, as a server that does not serialize them answers. */
	hideProjectExternalIds = false;
	throttled = 0;
	private hits: number[] = [];
	private serial = 0;
	private readonly server: Bun.Server<undefined>;

	constructor(private readonly now: () => number = Date.now) {
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => this.handle(request),
		});
	}

	get url(): string {
		return `http://127.0.0.1:${this.server.port}`;
	}

	stop(): void {
		this.server.stop(true);
	}

	uuid(): string {
		this.serial += 1;
		return `00000000-0000-4000-8000-${String(this.serial).padStart(12, "0")}`;
	}

	/** Titles of the work items in one state group, in creation order. */
	titlesIn(group: string): unknown[] {
		const ids = new Set(this.states.filter((s) => s.group === group).map((s) => s.id));
		return this.items.filter((item) => ids.has(item.state as string)).map((item) => item.name);
	}

	addProject(fields: Partial<Row> & { name: string; identifier: string }): Row {
		const project: Row = {
			id: this.uuid(),
			description: "",
			external_id: null,
			external_source: null,
			archived_at: null,
			created_at: new Date(this.now()).toISOString(),
			...fields,
		};
		this.projects.push(project);
		const columns: [string, string, number][] = [
			// Listed out of board order on purpose: `sequence` decides it.
			["Done", "completed", 45_000],
			["Backlog", "backlog", 15_000],
			["In Review", "started", 38_000],
			["In Progress", "started", 35_000],
			["Todo", "unstarted", 25_000],
			["Cancelled", "cancelled", 55_000],
		];
		for (const [name, group, sequence] of columns)
			this.states.push({ id: this.uuid(), project: project.id, name, group, sequence });
		return project;
	}

	private json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
		return Response.json(body, { status, headers });
	}

	private async handle(raw: Request): Promise<Response> {
		const url = new URL(raw.url);
		const prefix = "/api/v1/workspaces/acme/";
		const body = raw.method === "GET" ? {} : ((await raw.json()) as Record<string, unknown>);
		const request: FakeRequest = {
			method: raw.method,
			path: url.pathname.slice(prefix.length),
			query: Object.fromEntries(url.searchParams),
			body,
		};
		if (raw.headers.get("x-api-key") !== TEST_KEY)
			return this.json({ detail: "Given API token is not valid" }, 401);
		const now = this.now();
		this.hits = this.hits.filter((at) => now - at < WINDOW_MS);
		if (this.hits.length >= this.limit) {
			this.throttled += 1;
			const wait = Math.ceil(((this.hits[0] ?? now) + WINDOW_MS - now) / 1000);
			return this.json({ detail: "Request was throttled." }, 429, { "Retry-After": String(wait) });
		}
		this.hits.push(now);
		this.requests.push(request);
		if (!url.pathname.startsWith(prefix)) return this.json({ detail: "Not found." }, 404);
		if (!url.pathname.endsWith("/")) return Response.redirect(`${raw.url}/`, 301);
		const fault = this.fault?.(request, this.requests.length);
		if (fault instanceof Response) return fault;
		const response = this.route(request);
		response.headers.set("X-RateLimit-Remaining", String(this.limit - this.hits.length));
		response.headers.set("X-RateLimit-Reset", String(Math.floor((now + WINDOW_MS) / 1000)));
		// The row was written, the answer is lost: the client sees a gateway error.
		return fault === "lose-reply"
			? new Response("<html>Bad Gateway</html>", { status: 502 })
			: response;
	}

	private page(rows: Row[], query: Record<string, string>, view: (row: Row) => unknown): Response {
		const size = Number(query.per_page ?? "20");
		if (size > 100) return this.json({ detail: "Invalid per_page value." }, 400);
		const page = Number((query.cursor ?? "0:0:0").split(":")[1]);
		const slice = rows.slice(page * size, (page + 1) * size);
		return this.json({
			total_count: rows.length,
			next_cursor: `${size}:${page + 1}:0`,
			prev_cursor: `${size}:${page - 1}:1`,
			next_page_results: (page + 1) * size < rows.length,
			prev_page_results: page > 0,
			count: slice.length,
			total_pages: Math.ceil(rows.length / size),
			total_results: rows.length,
			extra_stats: null,
			results: slice.map(view),
		});
	}

	private route(request: FakeRequest): Response {
		const parts = request.path.split("/").filter(Boolean);
		if (parts[0] === "work-items" && parts.length === 2) return this.byName(parts[1] as string);
		if (parts[0] !== "projects") return this.json({ detail: "Not found." }, 404);
		if (parts.length === 1)
			return request.method === "POST"
				? this.createProject(request.body)
				: this.listProjects(request);
		const project = this.projects.find((row) => row.id === parts[1]);
		if (!project) return this.json({ detail: "You do not have permission." }, 403);
		if (parts[2] === "states")
			return this.page(
				this.states.filter((state) => state.project === project.id),
				request.query,
				(row) => row,
			);
		if (parts[2] !== "work-items") return this.json({ detail: "Not found." }, 404);
		if (parts.length === 4) return this.item(project, parts[3] as string, request);
		return request.method === "POST"
			? this.createItem(project, request.body)
			: this.listItems(project, request);
	}

	private listProjects({ query }: FakeRequest): Response {
		return this.page(this.projects, query, (row) => {
			const { external_id, external_source, ...rest } = row;
			return this.hideProjectExternalIds ? rest : { ...rest, external_id, external_source };
		});
	}

	private createProject(body: Record<string, unknown>): Response {
		const name = String(body.name ?? "");
		const identifier = String(body.identifier ?? "")
			.trim()
			.toUpperCase();
		if (FORBIDDEN.test(name) || FORBIDDEN.test(identifier))
			return this.json(
				{ non_field_errors: ["Project name cannot contain special characters."] },
				400,
			);
		if (identifier === "" || identifier.length > 12)
			return this.json({ identifier: ["Ensure this field has no more than 12 characters."] }, 400);
		if (this.projects.some((row) => row.identifier === identifier))
			return this.json({ identifier: "The project identifier is already taken" }, 409);
		if (this.projects.some((row) => row.name === name))
			return this.json({ name: "The project name is already taken" }, 409);
		return this.json(this.addProject({ ...body, name, identifier }), 201);
	}

	private view(item: Row, query: Record<string, string> = {}): Record<string, unknown> {
		const wanted = query.fields?.split(",");
		return wanted
			? Object.fromEntries(Object.entries(item).filter(([key]) => wanted.includes(key)))
			: item;
	}

	private live(project: Row): Row[] {
		return this.items.filter((item) => item.project === project.id && !item.archived_at);
	}

	private listItems(project: Row, { query }: FakeRequest): Response {
		if (query.external_id && query.external_source) {
			const found = this.items.find(
				(item) =>
					item.project === project.id &&
					item.external_id === query.external_id &&
					item.external_source === query.external_source,
			);
			return found
				? this.json(this.view(found, query))
				: this.json({ error: "The requested resource does not exist." }, 404);
		}
		return this.page([...this.live(project)].reverse(), query, (row) => this.view(row, query));
	}

	/** Field rules of Plane's work item serializer that this integration can meet. */
	private invalid(project: Row, body: Record<string, unknown>): Response | undefined {
		if (typeof body.name === "string" && body.name.length > 255)
			return this.json({ name: ["Ensure this field has no more than 255 characters."] }, 400);
		if (body.state && !this.states.some((s) => s.id === body.state && s.project === project.id))
			return this.json(
				{ non_field_errors: ["State is not valid please pass a valid state_id"] },
				400,
			);
		if (body.parent && !this.items.some((i) => i.id === body.parent && i.project === project.id))
			return this.json({ non_field_errors: ["Parent is not valid issue_id"] }, 400);
		return undefined;
	}

	/** Plane parses, sanitizes and prints the HTML again, so what is stored is never byte-equal to what was sent. */
	private stored(body: Record<string, unknown>): Record<string, unknown> {
		return typeof body.description_html === "string"
			? {
					...body,
					description_html: `<div>${body.description_html.replaceAll("&quot;", '"')}</div>`,
				}
			: body;
	}

	private createItem(project: Row, body: Record<string, unknown>): Response {
		const invalid = this.invalid(project, body);
		if (invalid) return invalid;
		const holder = this.items.find(
			(item) =>
				body.external_id &&
				item.project === project.id &&
				item.external_id === body.external_id &&
				item.external_source === body.external_source,
		);
		if (holder)
			return this.json(
				{
					error: "Issue with the same external id and external source already exists",
					id: holder.id,
				},
				409,
			);
		const item: Row = {
			id: this.uuid(),
			project: project.id,
			priority: "none",
			parent: null,
			archived_at: null,
			sequence_id: this.items.filter((row) => row.project === project.id).length + 1,
			state: this.states.find((s) => s.project === project.id && s.group === "backlog")?.id,
			...this.stored(body),
		};
		this.items.push(item);
		return this.json(item, 201);
	}

	private item(project: Row, id: string, request: FakeRequest): Response {
		const item = this.live(project).find((row) => row.id === id);
		if (!item) return this.json({ error: "The requested resource does not exist." }, 404);
		if (request.method === "GET") return this.json(this.view(item, request.query));
		const invalid = this.invalid(project, request.body);
		if (invalid) return invalid;
		Object.assign(item, this.stored(request.body));
		return this.json(item);
	}

	private byName(name: string): Response {
		const [identifier, sequence] = name.split("-");
		const project = this.projects.find((row) => row.identifier === identifier);
		const item = project && this.live(project).find((row) => row.sequence_id === Number(sequence));
		return item ? this.json(item) : this.json({ error: "Work item not found" }, 404);
	}

	/** Every request of one method whose path ends with `suffix`. */
	count(method: string, suffix = ""): number {
		return this.requests.filter((r) => r.method === method && r.path.endsWith(suffix)).length;
	}
}

/** A clock that only sleeping moves, so a test of a minute-long wait takes no time. */
export class VirtualClock {
	time = 1_700_000_000_000;
	slept = 0;
	readonly now = (): number => this.time;
	readonly sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
		if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		this.time += ms;
		this.slept += ms;
	};
}

export interface PlaneBench {
	plane: FakePlane;
	clock: VirtualClock;
	dir: string;
	client: PlaneClient;
	service: PlaneService;
	limiter: RateLimiter;
	/** A second process on the same machine: its own client and service, the same key, clock and state directory. */
	another(overrides?: { projects?: Record<string, string>; perMinute?: number }): {
		client: PlaneClient;
		service: PlaneService;
	};
	close(): void;
}

export function planeBench(overrides: { perMinute?: number } = {}): PlaneBench {
	const clock = new VirtualClock();
	const plane = new FakePlane(clock.now);
	const dir = mkdtempSync(join(tmpdir(), "ut-plane-"));
	const build = (
		projects: Record<string, string> = {},
		perMinute = overrides.perMinute ?? 1000,
	) => {
		const limiter = createRateLimiter({
			path: join(dir, "rate.json"),
			perMinute,
			now: clock.now,
			sleep: clock.sleep,
		});
		const client = createPlaneClient({
			baseUrl: plane.url,
			workspace: "acme",
			apiKey: TEST_KEY,
			timeoutMs: 5_000,
			limiter,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
		});
		const service = createPlaneService({
			client,
			workspace: "acme",
			appUrl: "https://app.plane.so",
			projects,
			inboxProject: "ultrathink inbox",
			lockDir: dir,
		});
		return { limiter, client, service };
	};
	// The fake's own limit is out of the way unless a test lowers it.
	plane.limit = 100_000;
	return {
		plane,
		clock,
		dir,
		...build(),
		another: ({ projects, perMinute } = {}) => build(projects, perMinute),
		close() {
			plane.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function record(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("expected an object");
	return value;
}
