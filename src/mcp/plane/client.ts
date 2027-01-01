// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Plane API v2 client (design: wave2-design.md §5.2, §5.5). One client per
 * (workspace, key); every call flows through the same discipline:
 *   - `X-Api-Key` auth; the key is never placed in an error, a log line or a URL.
 *   - a 50 requests/minute token bucket (Plane's per-key limit is 60/min; §3.7);
 *   - writes serialised through one queue so concurrent callers cannot race a
 *     read-modify-write or double-create; reads capped at four in flight;
 *   - 429 honours `Retry-After` exactly; 5xx and transport failures retry with
 *     bounded backoff; a 402 stops the caller (§5.5) and is never retried.
 * Transport is injectable (`deps.fetch`) so tests pin the wire without a network.
 */
import { readStore, storePath as defaultStorePath } from "../store.ts";
import { redactSecrets } from "../../redact.ts";
import type {
	PlaneCandidateRef,
	PlaneDependencyMap,
	PlaneLabel,
	PlaneLabelUpsert,
	PlaneProblem,
	PlaneProject,
	PlaneProjectCreate,
	PlaneState,
	PlaneStateUpsert,
	PlaneWebhook,
	PlaneWorkItem,
	PlaneWorkItemUpsert,
	PlaneWorkspace,
} from "./types.ts";
import { PLANE_RELATION_TYPES } from "./types.ts";

export const PLANE_PROVIDER = "plane";
export const PLANE_API_KEY_ENV = "PLANE_API_KEY";
export const PLANE_WORKSPACE_SLUG_ENV = "PLANE_WORKSPACE_SLUG";
export const PLANE_BASE_URL_ENV = "PLANE_BASE_URL";
export const PLANE_WEBHOOK_SECRET_ENV = "PLANE_WEBHOOK_SECRET";
export const DEFAULT_PLANE_BASE_URL = "https://api.plane.so";
/** The external_source every object this system creates carries (§3.6). */
export const PLANE_EXTERNAL_SOURCE = "ultrathink";

/** Sustained requests per minute: Plane allows 60 per API key; the design budgets 50. */
const REQUESTS_PER_MINUTE = 50;
const MAX_READ_CONCURRENCY = 4;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 200;

export interface PlaneClientDeps {
	fetch?: typeof fetch;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Test seam: sustained bucket rate (default 50/min). */
	requestsPerMinute?: number;
}

export interface PlaneKeyResolution {
	key: string;
	source: "store" | "env";
}

/**
 * The stored Plane key wins; PLANE_API_KEY is the fallback — the credential-store
 * pattern the repo already uses (resolveHindsightKey). Never throws, never logs.
 */
export function resolvePlaneKey(
	storePath?: string,
	env: Record<string, string | undefined> = process.env,
): PlaneKeyResolution | undefined {
	try {
		const store = readStore(storePath ?? defaultStorePath(env), { strict: true });
		const entry = store.providers[PLANE_PROVIDER];
		if (entry && entry.kind === "api_key") {
			const key = entry.apiKey.trim();
			if (key) return { key, source: "store" };
		}
	} catch {
		// An unreadable store is "no stored key"; the env fallback still applies.
	}
	const fromEnv = env[PLANE_API_KEY_ENV]?.trim();
	return fromEnv ? { key: fromEnv, source: "env" } : undefined;
}

export type PlaneClientResolution =
	| { ok: true; client: PlaneClient }
	| { ok: false; reason: string };

/**
 * Resolves a ready Plane client from config + environment + credential store (§5.4):
 * PLANE_WORKSPACE_SLUG wins over `plane.workspace`, PLANE_BASE_URL over `plane.baseUrl`,
 * the stored key over PLANE_API_KEY. An unconfigured Plane resolves to a named reason —
 * callers treat it as "never contacted, never reported", never as an error to surface raw.
 */
export function resolvePlaneClient(opts: {
	configWorkspace?: string;
	configBaseUrl?: string;
	env?: Record<string, string | undefined>;
	storePath?: string;
	deps?: PlaneClientDeps;
}): PlaneClientResolution {
	const env = opts.env ?? process.env;
	const workspaceSlug = env[PLANE_WORKSPACE_SLUG_ENV]?.trim() || opts.configWorkspace?.trim() || "";
	if (!workspaceSlug) return { ok: false, reason: "plane: workspace slug not configured" };
	const key = resolvePlaneKey(opts.storePath, env);
	if (!key) return { ok: false, reason: "plane: api key not set (auth set-key plane)" };
	const baseUrl =
		env[PLANE_BASE_URL_ENV]?.trim() || opts.configBaseUrl?.trim() || DEFAULT_PLANE_BASE_URL;
	return {
		ok: true,
		client: new PlaneClient({ baseUrl, workspaceSlug, apiKey: key.key }, opts.deps ?? {}),
	};
}

/** A Plane failure with a secret-free message; `status`/`code` are Plane's own, never the key. */
export class PlaneError extends Error {
	readonly status?: number;
	readonly code?: string;
	constructor(message: string, opts: { status?: number; code?: string } = {}) {
		super(message);
		this.name = "PlaneError";
		this.status = opts.status;
		this.code = opts.code;
	}
}

/** 402: the workspace's plan does not entitle the call. Stop and report (§5.5); never retried. */
export class PlanePaymentRequiredError extends PlaneError {
	constructor(message: string) {
		super(message, { status: 402 });
		this.name = "PlanePaymentRequiredError";
	}
}

/** Fixed-window token bucket: a caller past the budget waits for the next window. */
class TokenBucket {
	private windowStart: number;
	private used = 0;
	constructor(
		private readonly perWindow: number,
		private readonly windowMs: number,
		private readonly now: () => number,
		private readonly sleep: (ms: number) => Promise<void>,
	) {
		this.windowStart = now();
	}

	async take(): Promise<void> {
		for (;;) {
			const at = this.now();
			if (at - this.windowStart >= this.windowMs) {
				this.windowStart = at;
				this.used = 0;
			}
			if (this.used < this.perWindow) {
				this.used += 1;
				return;
			}
			await this.sleep(this.windowMs - (at - this.windowStart));
		}
	}
}

/** Counting semaphore for the read path. */
class Semaphore {
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	constructor(private readonly max: number) {}
	async acquire(): Promise<void> {
		if (this.active < this.max) {
			this.active += 1;
			return;
		}
		await new Promise<void>((resolve) => this.waiters.push(resolve));
		this.active += 1;
	}
	release(): void {
		this.active -= 1;
		this.waiters.shift()?.();
	}
}

interface ListBody<T> {
	results?: T[];
	/** Plane v2 list endpoints wrap items in `data`, not the v1 `results`. */
	data?: T[];
	next?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}

export class PlaneClient {
	readonly baseUrl: string;
	readonly workspaceSlug: string;
	private readonly apiKey: string;
	private readonly doFetch: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly bucket: TokenBucket;
	private readonly readSlots = new Semaphore(MAX_READ_CONCURRENCY);
	private writeTail: Promise<unknown> = Promise.resolve();

	constructor(
		config: { baseUrl: string; workspaceSlug: string; apiKey: string },
		deps: PlaneClientDeps = {},
	) {
		this.baseUrl = config.baseUrl.replace(/\/+$/, "");
		this.workspaceSlug = config.workspaceSlug;
		this.apiKey = config.apiKey;
		this.doFetch = deps.fetch ?? fetch;
		this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.bucket = new TokenBucket(
			deps.requestsPerMinute ?? REQUESTS_PER_MINUTE,
			60_000,
			deps.now ?? Date.now,
			this.sleep,
		);
	}

	/** The web origin for human URLs: the API host's `api.` prefix becomes `app.`. */
	webOrigin(): string {
		try {
			const url = new URL(this.baseUrl);
			if (url.hostname.startsWith("api.")) url.hostname = `app.${url.hostname.slice(4)}`;
			return url.origin;
		} catch {
			return this.baseUrl;
		}
	}

	workItemUrl(projectId: string, itemId: string): string {
		return `${this.webOrigin()}/${this.workspaceSlug}/projects/${projectId}/issues/${itemId}`;
	}

	projectUrl(projectId: string): string {
		return `${this.webOrigin()}/${this.workspaceSlug}/projects/${projectId}/issues`;
	}

	private apiV2(path: string): string {
		return `${this.baseUrl}/api/v2/workspaces/${this.workspaceSlug}${path}`;
	}

	private apiV1(path: string): string {
		return `${this.baseUrl}/api/v1/workspaces/${this.workspaceSlug}${path}`;
	}

	private redact(text: string): string {
		return redactSecrets(text, this.apiKey);
	}

	/** Serialises writes: each queued write runs only after the previous one settled. */
	private write<T>(run: () => Promise<T>): Promise<T> {
		const task = this.writeTail.then(run, run);
		this.writeTail = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	private async read<T>(run: () => Promise<T>): Promise<T> {
		await this.readSlots.acquire();
		try {
			return await run();
		} finally {
			this.readSlots.release();
		}
	}

	private async parseBody(response: Response): Promise<unknown> {
		const text = await response.text();
		if (text.trim() === "") return undefined;
		try {
			return JSON.parse(text) as unknown;
		} catch {
			return text;
		}
	}

	private problemMessage(body: unknown, status: number): string {
		const problem = asRecord(body) as PlaneProblem | undefined;
		const parts = [problem?.title, problem?.detail].filter(
			(part): part is string => typeof part === "string" && part !== "",
		);
		const code = typeof problem?.code === "string" ? problem.code : undefined;
		const message =
			parts.length > 0 ? `plane: HTTP ${status}: ${parts.join(" — ")}` : `plane: HTTP ${status}`;
		return this.redact(code ? `${message} [${code}]` : message);
	}

	private problemCode(body: unknown): string | undefined {
		const problem = asRecord(body) as PlaneProblem | undefined;
		return typeof problem?.code === "string" ? problem.code : undefined;
	}

	/**
	 * One logical request: bucket, attempts, retry discipline. Resolves with the parsed
	 * body (and response headers, for the upsert created signal); throws PlaneError —
	 * PlanePaymentRequiredError on 402 — with the API key scrubbed from every message.
	 */
	private async request(
		method: string,
		url: string,
		body?: unknown,
	): Promise<{ body: unknown; headers: Headers }> {
		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
			await this.bucket.take();
			let response: Response;
			try {
				response = await this.doFetch(url, {
					method,
					headers: {
						"X-Api-Key": this.apiKey,
						...(body !== undefined ? { "Content-Type": "application/json" } : {}),
						Accept: "application/json",
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				});
			} catch (error) {
				lastError = new PlaneError(
					this.redact(
						`plane: transport failure: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
				if (attempt < MAX_ATTEMPTS) await this.sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
				continue;
			}
			if (response.status === 402) {
				throw new PlanePaymentRequiredError(
					this.problemMessage(await this.parseBody(response), 402),
				);
			}
			if (response.status === 429 && attempt < MAX_ATTEMPTS) {
				const header = response.headers.get("Retry-After");
				const seconds = header ? Number(header) : Number.NaN;
				await this.sleep(
					Number.isFinite(seconds) && seconds >= 0
						? seconds * 1000
						: RETRY_BASE_MS * 2 ** (attempt - 1),
				);
				continue;
			}
			if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
				lastError = new PlaneError(
					this.problemMessage(await this.parseBody(response), response.status),
					{
						status: response.status,
					},
				);
				await this.sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
				continue;
			}
			const parsed = await this.parseBody(response);
			if (!response.ok) {
				throw new PlaneError(this.problemMessage(parsed, response.status), {
					status: response.status,
					...(this.problemCode(parsed) ? { code: this.problemCode(parsed) } : {}),
				});
			}
			return { body: parsed, headers: response.headers };
		}
		throw lastError instanceof Error ? lastError : new PlaneError("plane: request failed");
	}

	/** Follows a list body's `next` URL for at most ten pages. */
	private async list<T>(firstUrl: string): Promise<T[]> {
		const items: T[] = [];
		let url: string | undefined = firstUrl;
		for (let page = 0; page < 10 && url; page += 1) {
			const { body } = await this.request("GET", url);
			if (Array.isArray(body)) {
				items.push(...(body as T[]));
				break;
			}
			const listBody = asRecord(body) as ListBody<T> | undefined;
			const pageItems = listBody?.results ?? listBody?.data;
			if (pageItems) items.push(...pageItems);
			const next = listBody?.next;
			url = typeof next === "string" && next !== "" ? next : undefined;
		}
		return items;
	}

	private withQuery(path: string, query: Record<string, string | undefined>): string {
		const params = new URLSearchParams();
		for (const [name, value] of Object.entries(query)) {
			if (value !== undefined && value !== "") params.set(name, value);
		}
		const qs = params.toString();
		return qs ? `${path}?${qs}` : path;
	}

	// --- workspace & projects -------------------------------------------------

	async getWorkspace(): Promise<PlaneWorkspace> {
		return this.read(async () => {
			const { body } = await this.request("GET", this.apiV2("/"));
			const workspace = asRecord(body) as unknown as PlaneWorkspace | undefined;
			if (!workspace || typeof workspace.slug !== "string")
				throw new PlaneError("plane: workspace read returned no workspace");
			return workspace;
		});
	}

	async listProjects(
		filter: { externalId?: string; identifier?: string } = {},
	): Promise<PlaneProject[]> {
		return this.read(() =>
			this.list<PlaneProject>(
				this.withQuery(this.apiV2("/projects/"), {
					external_id: filter.externalId,
					identifier: filter.identifier,
				}),
			),
		);
	}

	/** Bulk create with a batch of one (§3.3): v2 has no single-project create (U2). */
	async bulkCreateProjects(creates: PlaneProjectCreate[]): Promise<PlaneProject[]> {
		return this.write(async () => {
			const { body } = await this.request("POST", this.apiV2("/projects/bulk/"), {
				projects: creates,
			});
			if (Array.isArray(body)) return body as PlaneProject[];
			const record = asRecord(body);
			const results = record?.results ?? record?.projects;
			return Array.isArray(results) ? (results as PlaneProject[]) : [];
		});
	}

	/** The v1 single-project create: the U2 fallback when bulk-create is refused. */
	async createProjectV1(create: PlaneProjectCreate): Promise<PlaneProject> {
		return this.write(async () => {
			const { body } = await this.request("POST", this.apiV1("/projects/"), create);
			const project = asRecord(body) as unknown as PlaneProject | undefined;
			if (!project || typeof project.id !== "string")
				throw new PlaneError("plane: project create returned no project");
			return project;
		});
	}

	// --- states & labels ------------------------------------------------------

	async listStates(projectId: string): Promise<PlaneState[]> {
		return this.read(() => this.list<PlaneState>(this.apiV2(`/projects/${projectId}/states/`)));
	}

	async upsertState(projectId: string, state: PlaneStateUpsert): Promise<PlaneState> {
		return this.write(async () => {
			const { body } = await this.request(
				"POST",
				this.apiV2(`/projects/${projectId}/states/upsert/`),
				state,
			);
			const created = asRecord(body) as unknown as PlaneState | undefined;
			if (!created || typeof created.id !== "string")
				throw new PlaneError("plane: state upsert returned no state");
			return created;
		});
	}

	async listLabels(projectId: string): Promise<PlaneLabel[]> {
		return this.read(() => this.list<PlaneLabel>(this.apiV2(`/projects/${projectId}/labels/`)));
	}

	async upsertLabel(projectId: string, label: PlaneLabelUpsert): Promise<PlaneLabel> {
		return this.write(async () => {
			const { body } = await this.request(
				"POST",
				this.apiV2(`/projects/${projectId}/labels/upsert/`),
				label,
			);
			const created = asRecord(body) as unknown as PlaneLabel | undefined;
			if (!created || typeof created.id !== "string")
				throw new PlaneError("plane: label upsert returned no label");
			return created;
		});
	}

	// --- work items -----------------------------------------------------------

	async listWorkItems(
		projectId: string,
		filter: {
			externalId?: string;
			parentId?: string;
			stateId?: string;
			stateGroup?: string;
		} = {},
	): Promise<PlaneWorkItem[]> {
		return this.read(() =>
			this.list<PlaneWorkItem>(
				this.withQuery(this.apiV2(`/projects/${projectId}/work-items/`), {
					external_id: filter.externalId,
					parent_id: filter.parentId,
					state_id: filter.stateId,
					state_group: filter.stateGroup,
				}),
			),
		);
	}

	/** Every work item this system owns in the project (the read-back surface). */
	async listOwnWorkItems(projectId: string): Promise<PlaneWorkItem[]> {
		return this.listWorkItems(projectId);
	}

	async getWorkItem(projectId: string, itemId: string): Promise<PlaneWorkItem> {
		return this.read(async () => {
			const { body } = await this.request(
				"GET",
				this.apiV2(`/projects/${projectId}/work-items/${itemId}/`),
			);
			const item = asRecord(body) as unknown as PlaneWorkItem | undefined;
			if (!item || typeof item.id !== "string")
				throw new PlaneError("plane: work-item read returned no item");
			return item;
		});
	}

	/**
	 * Idempotent upsert keyed on (external_id, external_source). `created` comes from
	 * Plane's `X-Plane-Upsert` response header, falling back to the 201 status; the
	 * result is a candidate until the caller verifies it by read-back (§3.2).
	 */
	async upsertWorkItem(projectId: string, upsert: PlaneWorkItemUpsert): Promise<PlaneCandidateRef> {
		return this.write(async () => {
			const { body, headers } = await this.request(
				"POST",
				this.apiV2(`/projects/${projectId}/work-items/upsert/`),
				upsert,
			);
			const item = asRecord(body) as unknown as PlaneWorkItem | undefined;
			if (!item || typeof item.id !== "string")
				throw new PlaneError("plane: work-item upsert returned no item");
			const header = headers.get("X-Plane-Upsert");
			return {
				id: item.id,
				...(item.identifier ? { identifier: item.identifier } : {}),
				...(item.sequence_id !== undefined ? { sequence_id: item.sequence_id } : {}),
				created: header ? header.toLowerCase() === "created" : undefined,
			};
		});
	}

	/** Partial update (the state move of §5.3); label_ids replaces wholesale — callers merge. */
	async patchWorkItem(
		projectId: string,
		itemId: string,
		patch: { state_id?: string; label_ids?: string[] },
	): Promise<PlaneWorkItem> {
		return this.write(async () => {
			const { body } = await this.request(
				"PATCH",
				this.apiV2(`/projects/${projectId}/work-items/${itemId}/`),
				patch,
			);
			const item = asRecord(body) as unknown as PlaneWorkItem | undefined;
			if (!item || typeof item.id !== "string")
				throw new PlaneError("plane: work-item patch returned no item");
			return item;
		});
	}

	// --- dependencies ---------------------------------------------------------

	/** Reads the six-key dependency map, normalised so every key is present. */
	async listDependencies(projectId: string, itemId: string): Promise<PlaneDependencyMap> {
		return this.read(async () => {
			const { body } = await this.request(
				"GET",
				this.apiV2(`/projects/${projectId}/work-items/${itemId}/dependencies/`),
			);
			const record = asRecord(body) ?? {};
			const map = {} as PlaneDependencyMap;
			for (const type of PLANE_RELATION_TYPES) map[type] = stringArray(record[type]);
			return map;
		});
	}

	/** Records `itemId` as blocked by `blockerId` (§3.5; v2 body: relation_type + work_item_ids). */
	async addDependency(projectId: string, itemId: string, blockerId: string): Promise<void> {
		await this.write(async () => {
			await this.request(
				"POST",
				this.apiV2(`/projects/${projectId}/work-items/${itemId}/dependencies/`),
				{ relation_type: "blocked_by", work_item_ids: [blockerId] },
			);
		});
	}

	async removeDependency(projectId: string, itemId: string, relatedId: string): Promise<void> {
		await this.write(async () => {
			await this.request(
				"DELETE",
				this.apiV2(`/projects/${projectId}/work-items/${itemId}/dependencies/${relatedId}/`),
			);
		});
	}

	// --- webhooks -------------------------------------------------------------

	async listWebhooks(): Promise<PlaneWebhook[]> {
		return this.read(() => this.list<PlaneWebhook>(this.apiV2("/webhooks/")));
	}

	/**
	 * Creates a webhook. Plane returns the signing secret once, in this response; it is
	 * deliberately not surfaced — capturing it into the receiver's env is the W4 wiring
	 * act, and no tool result may carry it (§5.3).
	 */
	async createWebhook(input: { url: string; scopes: string[] }): Promise<{ id: string }> {
		return this.write(async () => {
			const { body } = await this.request("POST", this.apiV2("/webhooks/"), {
				url: input.url,
				events: input.scopes,
			});
			const hook = asRecord(body) as unknown as PlaneWebhook | undefined;
			if (!hook || typeof hook.id !== "string")
				throw new PlaneError("plane: webhook create returned no webhook");
			return { id: hook.id };
		});
	}
}
