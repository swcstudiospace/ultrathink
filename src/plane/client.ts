// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Typed client for the parts of Plane's v1 REST API that ultrathink uses. It owns transport only: authentication, the
 * shared rate limit, timeouts, retries, pagination and turning a response into typed rows. Which project or work item to
 * write is the service's job (service.ts).
 *
 * Creates are retried like reads, because a repeat is safe on both endpoints: Plane answers 409 with the existing id for
 * a work item whose `external_source` and `external_id` are taken in the project, and 409 for a project whose name or
 * identifier is taken in the workspace. The caller adopts the row a 409 names.
 *
 * No error or log text ever carries the API key: every message goes through the repo's redactor with the key as an exact
 * secret, and redirects are refused so the key header is never sent to another host.
 */
import { type BodyPrefix, readBodyPrefix } from "../net/body.ts";
import { redactSecrets } from "../redact.ts";
import {
	isTransientFailure,
	parseRetryAfter,
	unwrapRetryError,
	withRetry,
	type RetryPolicy,
} from "../resilience/retry.ts";
import type { abortableSleep } from "../resilience/sleep.ts";
import { isRecord } from "../shared.ts";
import type { RateLimiter } from "./limiter.ts";
import {
	PLANE_GROUPS,
	type PlaneGroup,
	type PlaneProject,
	type PlaneProjectInput,
	type PlaneState,
	type PlaneWorkItem,
	type PlaneWorkItemInput,
} from "./types.ts";

const PAGE_SIZE = 100;
/** Pages one list may read (20,000 rows). A server that keeps reporting more pages fails the list instead of looping. */
const MAX_PAGES = 200;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 240;
/** Plane counts requests over a minute, so a 429 without a hint waits a good part of one. */
const DEFAULT_THROTTLE_MS = 15_000;
const RETRY_POLICY: RetryPolicy = { maxAttempts: 4, baseMs: 750, capMs: 10_000 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The columns read for a work item; the rest of the row (stripped text, dates, assignees) is not transferred. */
const ITEM_FIELDS =
	"id,name,description_html,state,parent,priority,sequence_id,external_id,external_source,project";

export function isUuid(value: string): boolean {
	return UUID.test(value);
}

/** A failed Plane request. `status` is absent when no HTTP answer arrived. Its message is safe to print. */
export class PlaneApiError extends Error {
	override readonly name = "PlaneApiError";
	readonly status: number | undefined;
	readonly retryAfterMs: number | undefined;
	/** The id Plane names in a 409 body: the row that already holds the external id. */
	readonly conflictId: string | undefined;
	/** An answer that asking again cannot change, such as one too large to read. */
	readonly permanent: boolean;

	constructor(
		message: string,
		fields: {
			status?: number;
			retryAfterMs?: number;
			conflictId?: string;
			permanent?: boolean;
		} = {},
	) {
		super(message);
		this.permanent = fields.permanent ?? false;
		this.status = fields.status;
		this.retryAfterMs = fields.retryAfterMs;
		this.conflictId = fields.conflictId;
	}
}

export interface PlaneClientOptions {
	/** API origin without `/api/v1`, already checked by the settings resolver. */
	baseUrl: string;
	workspace: string;
	apiKey: string;
	timeoutMs: number;
	limiter: RateLimiter;
	fetch?: typeof fetch;
	sleep?: typeof abortableSleep;
	random?: () => number;
	now?: () => number;
	/** One short line per retry; never carries a body or the key. */
	log?: (message: string) => void;
}

export interface PlaneClient {
	listProjects(signal?: AbortSignal): Promise<PlaneProject[]>;
	createProject(input: PlaneProjectInput, signal?: AbortSignal): Promise<PlaneProject>;
	listStates(projectId: string, signal?: AbortSignal): Promise<PlaneState[]>;
	listWorkItems(projectId: string, signal?: AbortSignal): Promise<PlaneWorkItem[]>;
	/** The work item holding this external id in the project, or undefined. */
	findWorkItem(
		projectId: string,
		source: string,
		externalId: string,
		signal?: AbortSignal,
	): Promise<PlaneWorkItem | undefined>;
	/** Undefined when Plane answers 404: deleted, archived, a draft, or not visible to this key. */
	getWorkItem(
		projectId: string,
		id: string,
		signal?: AbortSignal,
	): Promise<PlaneWorkItem | undefined>;
	/** Looks a work item up by its printed name, for example `CORE-12`. */
	getWorkItemByName(name: string, signal?: AbortSignal): Promise<PlaneWorkItem | undefined>;
	createWorkItem(
		projectId: string,
		input: PlaneWorkItemInput,
		signal?: AbortSignal,
	): Promise<PlaneWorkItem>;
	updateWorkItem(
		projectId: string,
		id: string,
		input: PlaneWorkItemInput,
		signal?: AbortSignal,
	): Promise<PlaneWorkItem>;
}

interface PlaneRequest {
	method: "GET" | "POST" | "PATCH";
	/** Path below `/api/v1/workspaces/<slug>/`, with its trailing slash: Plane redirects a path without one. */
	path: string;
	query?: Record<string, string>;
	body?: object;
	signal?: AbortSignal;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** A relation as an id: Plane returns the id, or the related object when a field is expanded. */
function relationId(value: unknown): string | undefined {
	return text(value) ?? (isRecord(value) ? text(value.id) : undefined);
}

function malformed(what: string): PlaneApiError {
	return new PlaneApiError(`plane returned a ${what} this client cannot read`);
}

function parseProject(value: unknown): PlaneProject {
	if (!isRecord(value)) throw malformed("project");
	const id = text(value.id);
	const name = text(value.name);
	const identifier = text(value.identifier);
	if (!id || !isUuid(id) || !name || !identifier) throw malformed("project");
	return {
		id,
		name,
		identifier,
		description: text(value.description) ?? "",
		externalId: text(value.external_id),
		externalSource: text(value.external_source),
		archived: text(value.archived_at) !== undefined,
		createdAt: text(value.created_at) ?? "",
	};
}

/** A board column, or undefined for a group outside the five board groups (triage is Plane's intake queue). */
function parseState(value: unknown): PlaneState | undefined {
	if (!isRecord(value)) throw malformed("state");
	const id = text(value.id);
	const name = text(value.name);
	if (!id || !isUuid(id) || !name) throw malformed("state");
	const group = value.group;
	if (typeof group !== "string" || !(PLANE_GROUPS as readonly string[]).includes(group))
		return undefined;
	return {
		id,
		name,
		group: group as PlaneGroup,
		sequence: typeof value.sequence === "number" ? value.sequence : Number.MAX_SAFE_INTEGER,
	};
}

function parseWorkItem(value: unknown): PlaneWorkItem {
	if (!isRecord(value)) throw malformed("work item");
	const id = text(value.id);
	const sequenceId = value.sequence_id;
	if (!id || !isUuid(id) || typeof sequenceId !== "number") throw malformed("work item");
	return {
		id,
		name: text(value.name) ?? "",
		descriptionHtml: text(value.description_html) ?? "",
		state: relationId(value.state),
		parent: relationId(value.parent),
		priority: text(value.priority),
		sequenceId,
		externalId: text(value.external_id),
		externalSource: text(value.external_source),
		project: relationId(value.project),
	};
}

/** The human part of an error body: `error` or `detail`, else the field errors as `field: reason`. */
function errorDetail(body: unknown): string {
	if (typeof body === "string") return /^\s*</.test(body) ? "" : body;
	if (Array.isArray(body)) return body.filter((entry) => typeof entry === "string").join("; ");
	if (!isRecord(body)) return "";
	const direct = text(body.error) ?? text(body.detail) ?? text(body.message);
	if (direct) return direct;
	return Object.entries(body)
		.map(([field, reason]) => {
			const why = Array.isArray(reason) ? reason.join(", ") : reason;
			return typeof why === "string" ? `${field}: ${why}` : "";
		})
		.filter(Boolean)
		.join("; ");
}

export function createPlaneClient(options: PlaneClientOptions): PlaneClient {
	const { apiKey, limiter, timeoutMs } = options;
	const fetchFn = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const root = `${options.baseUrl}/api/v1/workspaces/${encodeURIComponent(options.workspace)}/`;

	/** One line, redacted before it is cut, so a cut can never leave part of a secret. */
	const safe = (message: string): string =>
		redactSecrets(message, apiKey).replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_CHARS);

	/** The pause Plane asks for: `Retry-After`, else the time left until `X-RateLimit-Reset`. */
	const pauseOf = (headers: Headers): number | undefined => {
		const hinted = parseRetryAfter(headers.get("retry-after"), now());
		if (hinted !== undefined) return hinted;
		const reset = Number(headers.get("x-ratelimit-reset"));
		const wait = reset * 1000 - now();
		return Number.isFinite(wait) && wait > 0 ? Math.min(wait, 60_000) : undefined;
	};

	const once = async (request: PlaneRequest): Promise<unknown> => {
		await limiter.acquire(request.signal);
		const query = new URLSearchParams(request.query).toString();
		const label = `plane ${request.method} ${request.path}`;
		const timeout = AbortSignal.timeout(timeoutMs);
		let response: Response;
		let read: BodyPrefix;
		const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
		try {
			response = await fetchFn(`${root}${request.path}${query === "" ? "" : `?${query}`}`, {
				method: request.method,
				headers: {
					"X-API-Key": apiKey,
					Accept: "application/json",
					...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
				},
				...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
				// A redirect would resend the key to wherever it points, so it is an error.
				redirect: "error",
				signal,
			});
			read = await readBodyPrefix(response, MAX_BODY_BYTES, signal);
		} catch (error) {
			if (request.signal?.aborted)
				throw Object.assign(new Error("plane request aborted"), { name: "AbortError" });
			if (timeout.aborted) throw new PlaneApiError(`${label}: timed out after ${timeoutMs} ms`);
			const reason = error instanceof Error ? error.message : String(error);
			throw new PlaneApiError(safe(`${label}: no response (${reason})`));
		}
		if (!read.complete)
			throw new PlaneApiError(`${label}: response too large`, { permanent: true });
		const raw = read.text;
		let body: unknown = raw;
		try {
			body = raw === "" ? undefined : JSON.parse(raw);
		} catch {
			// reason: an error page is often HTML; a success that is not JSON is refused below
			if (response.ok)
				throw new PlaneApiError(`${label}: response is not JSON`, { permanent: true });
		}
		if (response.ok) {
			// Another machine may share the key: when Plane says the window is used up, every process here waits.
			if (response.headers.get("x-ratelimit-remaining") === "0")
				limiter.block(pauseOf(response.headers) ?? DEFAULT_THROTTLE_MS);
			return body;
		}
		const { status } = response;
		let retryAfterMs: number | undefined;
		if (status === 429) {
			retryAfterMs = pauseOf(response.headers) ?? DEFAULT_THROTTLE_MS;
			limiter.block(retryAfterMs);
		} else if (status >= 500)
			retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
		const detail = errorDetail(body);
		throw new PlaneApiError(safe(`${label}: HTTP ${status}${detail ? `: ${detail}` : ""}`), {
			status,
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
			...(status === 409 && isRecord(body) ? { conflictId: text(body.id) } : {}),
		});
	};

	const send = async (request: PlaneRequest): Promise<unknown> => {
		try {
			const { value } = await withRetry(() => once(request), RETRY_POLICY, {
				signal: request.signal,
				sleep: options.sleep,
				random: options.random,
				now,
				// The limiter holds the pause of a 429 for every process, so the retry itself adds none on top.
				classify: (error, at) => {
					if (error instanceof PlaneApiError && error.permanent)
						return { transient: false, reason: "unreadable answer" };
					const verdict = isTransientFailure(error, at);
					return verdict.status === 429
						? { transient: true, status: 429, reason: verdict.reason }
						: verdict;
				},
				onRetry: ({ attempt, delayMs, reason }) =>
					options.log?.(
						`plane ${request.method} retry ${attempt} in ${Math.round(delayMs)} ms: ${reason}`,
					),
			});
			return value;
		} catch (error) {
			throw unwrapRetryError(error);
		}
	};

	/** Reads every page. A plain array is accepted too: some self-hosted versions do not paginate short lists. */
	const listAll = async (
		path: string,
		query: Record<string, string>,
		signal: AbortSignal | undefined,
	): Promise<unknown[]> => {
		const rows: unknown[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const body = await send({
				method: "GET",
				path,
				query: {
					...query,
					per_page: String(PAGE_SIZE),
					...(cursor === undefined ? {} : { cursor }),
				},
				signal,
			});
			if (Array.isArray(body)) return body;
			if (!isRecord(body) || !Array.isArray(body.results)) throw malformed("list");
			rows.push(...body.results);
			if (body.next_page_results !== true) return rows;
			const next = text(body.next_cursor);
			if (next === undefined || next === cursor) throw malformed("page cursor");
			cursor = next;
		}
		throw new PlaneApiError(`plane GET ${path}: more than ${MAX_PAGES} pages`);
	};

	/** `undefined` for a 404, the only answer that means "not there". */
	const optional = async (request: PlaneRequest): Promise<unknown> => {
		try {
			return await send(request);
		} catch (error) {
			if (error instanceof PlaneApiError && error.status === 404) return undefined;
			throw error;
		}
	};

	/** Ids come from tool arguments and config, so only a UUID is ever put in a path. */
	const segment = (id: string): string => {
		if (!isUuid(id)) throw new PlaneApiError("not a plane id: expected a UUID");
		return id;
	};
	const items = (projectId: string): string => `projects/${segment(projectId)}/work-items/`;

	return {
		async listProjects(signal) {
			return (await listAll("projects/", {}, signal)).map(parseProject);
		},
		async createProject(input, signal) {
			return parseProject(await send({ method: "POST", path: "projects/", body: input, signal }));
		},
		async listStates(projectId, signal) {
			const rows = await listAll(`projects/${segment(projectId)}/states/`, {}, signal);
			return rows
				.map(parseState)
				.filter((state): state is PlaneState => state !== undefined)
				.sort((a, b) => a.sequence - b.sequence);
		},
		async listWorkItems(projectId, signal) {
			return (await listAll(items(projectId), { fields: ITEM_FIELDS }, signal)).map(parseWorkItem);
		},
		async findWorkItem(projectId, source, externalId, signal) {
			const body = await optional({
				method: "GET",
				path: items(projectId),
				query: { external_source: source, external_id: externalId, fields: ITEM_FIELDS },
				signal,
			});
			if (body === undefined) return undefined;
			// Plane answers this lookup with the one item. A server that ignores or lists the filter is checked row by row.
			const rows =
				isRecord(body) && Array.isArray(body.results)
					? body.results
					: isRecord(body) && "id" in body
						? [body]
						: [];
			return rows
				.map(parseWorkItem)
				.find((item) => item.externalId === externalId && item.externalSource === source);
		},
		async getWorkItem(projectId, id, signal) {
			const body = await optional({
				method: "GET",
				path: `${items(projectId)}${segment(id)}/`,
				query: { fields: ITEM_FIELDS },
				signal,
			});
			return body === undefined ? undefined : parseWorkItem(body);
		},
		async getWorkItemByName(name, signal) {
			if (!/^[A-Za-z0-9_]{1,12}-\d{1,9}$/.test(name)) return undefined;
			const body = await optional({
				method: "GET",
				path: `work-items/${name.toUpperCase()}/`,
				query: { fields: ITEM_FIELDS },
				signal,
			});
			return body === undefined ? undefined : parseWorkItem(body);
		},
		async createWorkItem(projectId, input, signal) {
			return parseWorkItem(
				await send({ method: "POST", path: items(projectId), body: input, signal }),
			);
		},
		async updateWorkItem(projectId, id, input, signal) {
			return parseWorkItem(
				await send({
					method: "PATCH",
					path: `${items(projectId)}${segment(id)}/`,
					body: input,
					signal,
				}),
			);
		},
	};
}
