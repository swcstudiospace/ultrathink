// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The client side of Agent Substrate's data plane for ultrathink plans (CF-ULTRATHINK-01..18): the ledger facts a
 * host reports about a plan, and the queries it asks before it acts.
 *
 * Opt-in: nothing is sent unless `ULTRATHINK_DATAPLANE=1` and a Substrate URL is set (`SUBSTRATE_DISABLED=1` wins).
 * Both use the direct server only (`POST /events`, `POST /mcp`): the desk gateway carries no node or repository and
 * no data plane tool. Nothing here throws; an unsent fact is `false` and an unanswered query says why.
 */
import { createHash } from "node:crypto";
import { readBodyPrefix } from "../net/body.ts";
import { checkServiceUrl } from "../net/safe-url.ts";
import { isRecord } from "../shared.ts";
import { resolveSubstrate } from "./brief.ts";
import { hostToEventSurface, hostToSurface, resolveSubstrateToken } from "./surface.ts";

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_REPLY_BYTES = 256 * 1024;
/** Unanswered calls in a row after which a client stops asking for a while, so a hung server costs no more. */
const MAX_FAILURES = 3;
const COOLDOWN_MS = 30_000;

type Empty = Record<string, never>;

/** The payload of every fact a host reports, by ledger action. */
interface FactPayloads {
	"ultrathink.plan.revision": { revision: number };
	"ultrathink.plan.delegate": { to: string };
	"ultrathink.plan.paths": { paths: readonly string[] };
	"ultrathink.plan.amend.ack": { amendment: string };
	"ultrathink.wave.ack": { gate: string; instructionDigest: string };
	"ultrathink.node.failed": Empty;
	"ultrathink.node.side_effect": { effectId: string; reversible: boolean };
	"ultrathink.node.report": Empty;
	"ultrathink.compensation.step": { compensation: string; effectId: string; ok: boolean };
	/** Not `remainingTokens`: Substrate redacts payload keys naming a token unless they are known counters. */
	"ultrathink.budget.daily": { remaining: number };
	"ultrathink.stage.usage": { request: string; tokens: number };
	"ultrathink.stage.boundary": { stage: string };
	"ultrathink.overlap.accept": { overlap: string; first?: string; split?: string };
	"ultrathink.contest.candidate": { contest: string; engine: string; planDigest: string };
	"ultrathink.spec.ack": { specDigest: string };
	"ultrathink.spec.report": { specDigest: string };
	"ultrathink.repo.diff": {
		baseCommit: string;
		headCommit: string;
		paths: readonly string[];
		renamedFrom: readonly string[];
	};
	"ultrathink.drift.verdict": { drift: string; headCommit: string; interfacesChanged: boolean };
	"ultrathink.tracker.result": { saga: string; externalId?: string; error?: string };
	"ultrathink.tracker.lookup": { saga: string; found: boolean; externalId?: string };
	"ultrathink.tracker.closed": { saga: string; externalId: string };
	"ultrathink.erasure.surface_confirmed": { erasure: string; surface: string };
	"ultrathink.erasure.surface_unreachable": { erasure: string; surface: string };
	"ultrathink.commit.lines": { commit: string; path: string; startLine: number; endLine: number };
	"ultrathink.constraint.verdict": { constraint: string; held: boolean };
	/** A continuum machine's applied transition (W3, ULTRATHINK-163): the actor system's ledger fact, append-only. */
	"ultrathink.continuum.transition": {
		machine: string;
		machineVersion?: string;
		from: string;
		to: string;
		eventType: string;
		eventId?: string;
		at: string;
		head?: string;
	};
	"ultrathink.constraint.recall_failed": { why: string };
}

type FactAction = keyof FactPayloads;

export type Fact = {
	[A in FactAction]: {
		action: A;
		/** The planning session: the plan's graph id. */
		graphId: string;
		nodeId?: string;
		repo?: string;
		payload: FactPayloads[A];
	};
}[FactAction];

/** A query the server answered, or why it could not be asked or was refused. */
type Answer<T> = { ok: true; result: T } | { ok: false; reason: string };

interface DispatchAnswer {
	allowed: boolean;
	wave?: number;
	basis: string;
}

interface DriftAnswer {
	blocked: boolean;
	status: string;
	drift?: string;
}

interface FenceAnswer {
	allowed: boolean;
	fence: number;
}

/** A record as a create or action reply names it. */
interface RecordAnswer {
	key: string;
	state: string;
}

interface OverlapAnswer {
	overlaps: readonly { key: string; state: string; paths: readonly string[] }[];
}

interface GrantAnswer {
	state: string;
	tokens: number;
}

interface ClosureAnswer {
	closable: boolean;
	open: readonly { key: string; state: string }[];
	recallFailures?: number;
}

export interface Dataplane {
	/** The surface the records are created as and the executors are named by. */
	readonly surface: string;
	report(fact: Fact): Promise<boolean>;
	/** Makes a feature's record; the same input replays it. */
	create(feature: string, input: Record<string, unknown>): Promise<Answer<RecordAnswer>>;
	/** Moves a feature's record. */
	act(
		feature: string,
		key: string,
		action: string,
		input?: Record<string, unknown>,
	): Promise<Answer<RecordAnswer>>;
	/** Registers a plan no tracker registered, so records can be made about it. */
	registerGraph(graphId: string): Promise<boolean>;
	/** CF-ULTRATHINK-05: the decision on a token ceiling request. */
	ceilingGrant(key: string): Promise<Answer<GrantAnswer>>;
	/** CF-ULTRATHINK-06: other sessions planning edits to the same paths. */
	overlaps(planSessionId: string): Promise<Answer<OverlapAnswer>>;
	/** CF-ULTRATHINK-02: may an executor dispatch this node. */
	dispatch(planSessionId: string, nodeId: string): Promise<Answer<DispatchAnswer>>;
	/** CF-ULTRATHINK-10: compare the plan's commit with the repository's head; creating it again replays. */
	compare(
		planSessionId: string,
		baseCommit: string,
		headCommit: string,
		repo: string | undefined,
	): Promise<boolean>;
	/** CF-ULTRATHINK-10: may this node run at `headCommit`. */
	drift(planSessionId: string, nodeId: string, headCommit: string): Promise<Answer<DriftAnswer>>;
	/** CF-ULTRATHINK-12: may this host dispatch with its fence. */
	fence(planSessionId: string, host: string, fence: number): Promise<Answer<FenceAnswer>>;
	/** CF-ULTRATHINK-14: has every binding constraint of the node been honoured or overridden. */
	constraintClosure(planSessionId: string, nodeId: string): Promise<Answer<ClosureAnswer>>;
	/** CF-ULTRATHINK-15: is every criterion bound to the node proven. */
	evidenceClosure(planSessionId: string, nodeId: string): Promise<Answer<ClosureAnswer>>;
}

export interface DataplaneOptions {
	env: Record<string, string | undefined>;
	/** The configured `substrate.url`; `SUBSTRATE_URL` wins. */
	url?: string;
	/** The plugin host, which names the bearer and the surface the facts are reported as. */
	host?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
}

/** SHA-256 hex of a value's JSON, the digest the server compares instructions, specs and resolutions by. */
export function factDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The resolution digest an overlap split is accepted by: path owners in the record's (sorted) path order. */
export function splitDigest(owners: Readonly<Record<string, string>>): string {
	return factDigest(
		Object.keys(owners)
			.sort()
			.map((path) => [path, owners[path]]),
	).slice(0, 32);
}

/** The text of a JSON-RPC reply, from a JSON body or the `data:` lines of an event stream. */
function rpcReply(text: string): unknown {
	const body = text.trimStart().startsWith("{")
		? text
		: text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5))
				.join("");
	try {
		return JSON.parse(body) as unknown;
	} catch {
		return undefined;
	}
}

/** The text of a `tools/call` reply's first content block. */
function toolText(reply: unknown): { text: string; isError: boolean } | undefined {
	const result = isRecord(reply) && isRecord(reply.result) ? reply.result : undefined;
	const content =
		result && Array.isArray(result.content) ? (result.content[0] as unknown) : undefined;
	const text = isRecord(content) && typeof content.text === "string" ? content.text : undefined;
	return result === undefined || text === undefined
		? undefined
		: { text, isError: result.isError === true };
}

/** A data plane tool's outcome: its `field` when it succeeded, else why not. */
function toolAnswer<T>(reply: unknown, field: "result" | "record"): Answer<T> {
	const content = toolText(reply);
	let outcome: unknown;
	try {
		outcome = content === undefined ? undefined : JSON.parse(content.text);
	} catch {
		return { ok: false, reason: "unreadable reply" };
	}
	if (!isRecord(outcome)) return { ok: false, reason: "no data plane reply" };
	const value = outcome[field];
	if (outcome.ok === true && isRecord(value)) return { ok: true, result: value as T };
	return { ok: false, reason: typeof outcome.code === "string" ? outcome.code : "refused" };
}

/** The data plane client, or undefined while the integration is off. */
export function createDataplane(options: DataplaneOptions): Dataplane | undefined {
	const { env } = options;
	if (env.ULTRATHINK_DATAPLANE !== "1") return undefined;
	const target = resolveSubstrate(env, options.url ?? "");
	if (!target) return undefined;
	const token = resolveSubstrateToken(env, hostToSurface(options.host));
	// Checked without a bearer too: the URL can come from a workspace's config, and the facts are posted to it.
	const base = checkServiceUrl(target.url);
	if (!base.ok) return undefined;
	const doFetch = options.fetch ?? fetch;
	const timeout = Number(env.SUBSTRATE_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;

	let failures = 0;
	let retryAt = 0;
	const unanswered = (): void => {
		// The caller giving up says nothing about the server.
		if (options.signal?.aborted) return;
		if (++failures >= MAX_FAILURES) retryAt = Date.now() + COOLDOWN_MS;
	};
	/** A fresh request timeout, cut short when the caller cancels. */
	const bounded = (): AbortSignal => {
		const deadline = AbortSignal.timeout(timeoutMs);
		return options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
	};

	const post = async (path: string, body: unknown): Promise<Response | undefined> => {
		if (failures >= MAX_FAILURES && Date.now() < retryAt) return undefined;
		try {
			return await doFetch(`${base.url}${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					...(token ? { authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify(body),
				signal: bounded(),
				// A redirect would resend the bearer wherever it points.
				redirect: "error",
			});
		} catch {
			unanswered();
			return undefined;
		}
	};

	const tool = (name: string, args: Record<string, unknown>): Promise<Response | undefined> =>
		post("/mcp", {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		});

	/** The JSON-RPC reply of one tool call, or why there is none. */
	const rpc = async (name: string, args: Record<string, unknown>): Promise<Answer<unknown>> => {
		const response = await tool(name, args);
		if (!response) return { ok: false, reason: "unreachable" };
		if (!response.ok) {
			failures = 0;
			await response.body?.cancel().catch(() => undefined);
			return { ok: false, reason: `http-${response.status}` };
		}
		try {
			const body = await readBodyPrefix(response, MAX_REPLY_BYTES, bounded());
			failures = 0;
			return { ok: true, result: rpcReply(body.text) };
		} catch {
			unanswered();
			return { ok: false, reason: "unreachable" };
		}
	};

	const answer = async <T>(
		name: string,
		args: Record<string, unknown>,
		field: "result" | "record",
	): Promise<Answer<T>> => {
		const reply = await rpc(name, args);
		return reply.ok ? toolAnswer<T>(reply.result, field) : reply;
	};

	const query = <T>(
		feature: string,
		name: string,
		input: Record<string, unknown>,
	): Promise<Answer<T>> => answer<T>("dataplane_query", { feature, query: name, input }, "result");

	const create = (feature: string, input: Record<string, unknown>): Promise<Answer<RecordAnswer>> =>
		answer<RecordAnswer>("dataplane_act", { feature, action: "create", input }, "record");

	const surface = hostToSurface(options.host);

	return {
		surface,
		create,
		act: (feature, key, action, input) =>
			answer<RecordAnswer>(
				"dataplane_act",
				{ feature, key, action, ...(input === undefined ? {} : { input }) },
				"record",
			),
		async registerGraph(graphId) {
			const reply = await rpc("graph_register", { graph_id: graphId, surface });
			const content = reply.ok ? toolText(reply.result) : undefined;
			return content !== undefined && !content.isError;
		},
		ceilingGrant: (key) => query("CF-ULTRATHINK-05", "grant", { key }),
		overlaps: (planSessionId) => query("CF-ULTRATHINK-06", "for-plan", { planSessionId }),
		async report(fact) {
			const response = await post("/events", {
				kind: fact.action === "ultrathink.commit.lines" ? "commit" : "note",
				summary: fact.action,
				surface: hostToEventSurface(options.host),
				session_id: `ultrathink:${fact.graphId}`,
				graph_id: fact.graphId,
				node_id: fact.nodeId,
				repo: fact.repo,
				payload: { ...fact.payload, action: fact.action },
			});
			if (!response) return false;
			failures = 0;
			await response.body?.cancel().catch(() => undefined);
			return response.ok;
		},
		async compare(planSessionId, baseCommit, headCommit, repo) {
			const created = await create("CF-ULTRATHINK-10", {
				planSessionId,
				baseCommit,
				headCommit,
				...(repo === undefined ? {} : { repo }),
			});
			return created.ok;
		},
		dispatch: (planSessionId, nodeId) =>
			query("CF-ULTRATHINK-02", "dispatch", { planSessionId, nodeId }),
		drift: (planSessionId, nodeId, headCommit) =>
			query("CF-ULTRATHINK-10", "node", { planSessionId, nodeId, headCommit }),
		fence: (planSessionId, host, fence) =>
			query("CF-ULTRATHINK-12", "fence", { planSessionId, host, fence }),
		constraintClosure: (planSessionId, nodeId) =>
			query("CF-ULTRATHINK-14", "closure", { planSessionId, nodeId }),
		evidenceClosure: (planSessionId, nodeId) =>
			query("CF-ULTRATHINK-15", "closure", { planSessionId, nodeId }),
	};
}
