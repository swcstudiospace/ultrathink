// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../redact.ts";
import type { UltrathinkConfig } from "../config.ts";
import { createMcpClient } from "../mcp/client.ts";
import { type PlaneDeps, planeConfigured, resolvePlane } from "../plane/settings.ts";
import type { McpClient } from "../mcp/client.ts";
import { resolveAuthHeader } from "../mcp/oauth.ts";
import { storePath as defaultStorePath } from "../mcp/store.ts";
import type { ProgressSink } from "../host/progress.ts";
import type { ThoughtGraph } from "../think/types.ts";
import { abortableSleep } from "../resilience/sleep.ts";
import type { TimerPort } from "../shared.ts";
import { createTracking, platformTimers, stepKey, type ToolCaller } from "./create.ts";
import { createPlaneTrackProvider } from "./plane.ts";
import type { StepMover, TrackProvider } from "./provider.ts";
import type { TrackPlan, TrackingRefs } from "./types.ts";
import { notionPageId } from "../mcp/notion-db.ts";
import { isCorrelationId } from "../workflow/correlation.ts";
import { protectedPathGate } from "../workflow/protected-paths.ts";
import {
	compareTrackingRecords,
	proposeRepairs,
	type DriftReport,
	type ProposedRepair,
	type TrackingRecord,
} from "./reconciler.ts";

/** A Notion data source id: a UUID, dashed or not. Any other value never reaches a Notion query. */
const NOTION_DATA_SOURCE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export type Tracker = (input: {
	plan: TrackPlan;
	graph?: ThoughtGraph;
	existing?: TrackingRefs;
	/** Node ids whose think fill is degraded: their tracker rows are created with a "[degraded fill]" marker. */
	degradedNodes?: readonly string[];
	signal?: AbortSignal;
	progress?: ProgressSink;
	/** Called with the live refs after each created row, so the caller can checkpoint them (see `CreateTrackingDeps.onRef`). */
	onRef?: (refs: TrackingRefs) => void;
}) => Promise<TrackingRefs | undefined>;

/** One provider's credential lookup: its auth header, or why there is none. `undefined` header with no error means not logged in. */
interface Lookup {
	header: string | undefined;
	error?: string;
}

/** A short, single-line, secret-free reason for a failed credential lookup. */
function lookupError(error: unknown): string {
	const text = redactSecrets(error instanceof Error ? error.message : String(error));
	return text.replace(/\s+/g, " ").trim().slice(0, 160) || "error";
}

/** D17: minimal stateless streamable-HTTP MCP caller for a local Agent Substrate endpoint (no OAuth, loopback). */
export function substrateCaller(url: string, fetchFn: typeof fetch): ToolCaller {
	const rpc = async (body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
		const res = await fetchFn(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
			...(signal ? { signal } : {}),
		});
		if (!res.ok) throw new Error(`substrate mcp http ${res.status}`);
		const text = await res.text();
		const parsed = parseRpcBody(text);
		if (parsed === undefined) throw new Error("substrate mcp: unparseable response");
		const record = parsed as { error?: { message?: string }; result?: { isError?: boolean } };
		if (record.error) throw new Error(record.error.message ?? "substrate mcp error");
		if (record.result?.isError) throw new Error("substrate mcp tool error");
		return record.result;
	};
	return {
		async call(name, args, signal) {
			await rpc(
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-03-26",
						capabilities: {},
						clientInfo: { name: "ultrathink-kickoff", version: "1" },
					},
				},
				signal,
			);
			await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, signal).catch(
				() => undefined,
			);
			return rpc(
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
				signal,
			);
		},
	};
}

function parseRpcBody(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed.startsWith("{")) {
		try {
			return JSON.parse(trimmed) as unknown;
		} catch {
			return undefined;
		}
	}
	let last: unknown;
	for (const line of trimmed.split("\n")) {
		if (!line.startsWith("data:")) continue;
		try {
			last = JSON.parse(line.slice(5).trim()) as unknown;
		} catch {
			// keep scanning: a split data line is not fatal
		}
	}
	return last;
}
/** The Plane branch of a run, or the reason there is none. A configured Plane without a key reports itself on the refs. */
function planeProvider(
	config: UltrathinkConfig,
	deps: PlaneDeps,
): { provider: TrackProvider; ready: boolean } | undefined {
	if (!planeConfigured(config.plane)) return undefined;
	const resolved = resolvePlane(config.plane, process.env, deps);
	if (resolved.ok) return { provider: createPlaneTrackProvider(resolved.service), ready: true };
	return {
		ready: false,
		provider: {
			id: "plane",
			create: async ({ fail }) => fail(`plane: ${resolved.detail}`),
		},
	};
}

/**
 * Undefined when neither `linear.team`, `notion.dataSourceUrl` nor `plane.workspace` is configured; an unconfigured
 * provider is never contacted and never reported. For a configured one, a credential lookup that fails (corrupt store, lock, refresh) is
 * logged and reported on the refs as a credential error, apart from "login required" (no credential at all).
 */
export function createGatewayTracker(
	config: UltrathinkConfig,
	deps: {
		storePath?: string;
		fetch?: typeof fetch;
		timers?: TimerPort;
		log?: (message: string) => void;
		/** Graph-level correlation id for this uplift (ADR-0018); forwarded to `CreateTrackingDeps.correlationId` when well-formed. */
		correlationId?: string;
		/** Agent Substrate MCP endpoint (D17); defaults to ULTRATHINK_SUBSTRATE_MCP_URL. Unset = no graph_register. */
		substrateUrl?: string;
		/** Surface named on the substrate registration; unset = the substrate server's caller surface. */
		substrateSurface?: string;
		/** Test seams of the Plane branch: its state directory, clock and wait. */
		plane?: PlaneDeps;
	} = {},
): Tracker | undefined {
	const linearTeam = config.linear.team.trim();
	const timers = deps.timers ?? platformTimers;
	const log = deps.log ?? (() => undefined);
	const dataSource = config.notion.dataSourceUrl.trim().replace(/^collection:\/\//, "");
	// The id is interpolated into the Notion query, so a value that is not a UUID is refused here, before any Notion call.
	const notionDataSource = NOTION_DATA_SOURCE_ID.test(dataSource) ? dataSource : "";
	if (dataSource !== "" && notionDataSource === "")
		log("tracker: notion.dataSourceUrl is not a Notion data source id; Notion tracking is off");
	const substrateUrl = (deps.substrateUrl ?? process.env.ULTRATHINK_SUBSTRATE_MCP_URL ?? "").trim();
	if (!linearTeam && !notionDataSource && !substrateUrl && !planeConfigured(config.plane))
		return undefined;
	return async ({ plan, graph, existing, degradedNodes, signal, progress, onRef }) => {
		if (signal?.aborted) return undefined;
		const clientDeps = { storePath: deps.storePath ?? defaultStorePath(), fetch: deps.fetch };
		const clients: McpClient[] = [];
		// Credential resolution can wait on the store lock and a token refresh; bound it by the
		// budget (none when `track.budgetMs` is 0) and the caller's signal so a set budget is never exceeded.
		const stop = Promise.withResolvers<"stop">();
		// Ending the wait also ends every credential step still in flight: no lock polls, no token refresh afterwards.
		const lookups = new AbortController();
		const budgetMs = config.track.budgetMs;
		const onAbort = () => {
			stop.resolve("stop");
			lookups.abort();
		};
		const timer = budgetMs > 0 ? timers.setTimeout(onAbort, budgetMs) : undefined;
		// Both abort listeners are named so the finally removes them: a long-lived signal must not collect one per call.
		const closeClients = () => {
			for (const client of clients) client.close();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		signal?.addEventListener("abort", closeClients, { once: true });
		const startedAt = Date.now();
		// Only the credential lookups get these seams: their token requests and lock waits end with the wait above.
		const authDeps = {
			storePath: clientDeps.storePath,
			fetch: ((input: string | URL | Request, init?: RequestInit) =>
				(deps.fetch ?? fetch)(input, {
					...init,
					signal: init?.signal ? AbortSignal.any([init.signal, lookups.signal]) : lookups.signal,
				})) as typeof fetch,
			sleep: (ms: number) => abortableSleep(ms, lookups.signal),
		};
		const lookup = (provider: "linear" | "notion"): Promise<Lookup> =>
			resolveAuthHeader(provider, authDeps).then(
				(header) => ({ header }),
				(error: unknown) => ({ header: undefined, error: lookupError(error) }),
			);
		try {
			const auth = await Promise.race([
				Promise.all([
					linearTeam ? lookup("linear") : undefined,
					notionDataSource ? lookup("notion") : undefined,
				]),
				stop.promise,
			]);
			if (auth === "stop" || signal?.aborted) return undefined;
			// 0 means no limit: createTracking receives 0 and creates no abort timer.
			const remainingMs = budgetMs > 0 ? budgetMs - (Date.now() - startedAt) : 0;
			if (budgetMs > 0 && remainingMs <= 0) return undefined;
			const [linearAuth, notionAuth] = auth;
			const credentialErrors: { linear?: string; notion?: string } = {};
			for (const [provider, found] of [
				["linear", linearAuth],
				["notion", notionAuth],
			] as const) {
				if (found?.error !== undefined) {
					credentialErrors[provider] = found.error;
					log(`tracker: ${provider} credential error: ${found.error}`);
				} else if (found && found.header === undefined) {
					log(`tracker: ${provider} login required`);
				}
			}
			const plane = planeProvider(config, {
				storePath: clientDeps.storePath,
				fetch: deps.fetch,
				log,
				...deps.plane,
			});
			if (plane && !plane.ready) log("tracker: plane has no usable API key");
			const substrate = substrateUrl
				? substrateCaller(substrateUrl, deps.fetch ?? fetch)
				: undefined;
			if (
				linearAuth?.header === undefined &&
				notionAuth?.header === undefined &&
				substrate === undefined &&
				plane?.ready !== true
			)
				return undefined;
			const linear =
				linearAuth?.header === undefined ? undefined : createMcpClient("linear", clientDeps);
			const notion =
				notionAuth?.header === undefined ? undefined : createMcpClient("notion", clientDeps);
			if (linear) clients.push(linear);
			if (notion) clients.push(notion);
			return await createTracking(plan, graph, existing, {
				linear,
				notion,
				...(linearTeam ? { linearTeam } : {}),
				...(notionDataSource ? { notionDataSource } : {}),
				...(substrate ? { substrate } : {}),
				...(plane ? { providers: [plane.provider] } : {}),
				...(deps.substrateSurface ? { substrateSurface: deps.substrateSurface } : {}),
				...(degradedNodes ? { degradedNodes } : {}),
				...(isCorrelationId(deps.correlationId) ? { correlationId: deps.correlationId } : {}),
				...(credentialErrors.linear !== undefined || credentialErrors.notion !== undefined
					? { credentialErrors }
					: {}),
				concurrency: config.track.concurrency,
				budgetMs: remainingMs,
				progress,
				...(onRef ? { onRef } : {}),
			});
		} catch (error) {
			log(`tracker: setup failed: ${lookupError(error)}`);
			return undefined;
		} finally {
			timers.clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			signal?.removeEventListener("abort", closeClients);
			closeClients();
		}
	};
}

/**
 * One shell word for a command line printed into the agent's context: plain paths stay as they are, anything else
 * (spaces, quotes, `$`…) is POSIX single-quoted so the line can be run as-is.
 */
export function shellArg(value: string): string {
	return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export function trackCommand(
	repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
): string {
	return `${shellArg(resolve(repoRoot, "bin", "ultrathink-mcp"))} track complete`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sub-issue closeout
//
// The one code path that closes a finished Sub Issue after its work is done. It exists so an agent (or a
// future hook) never has to guess the order or the gates: the Linear sub-issue moves to Done first, and only
// then is the Notion step row set to Done. Only the trackers the user configured take part, so one of the two
// is enough. Plane is a third, independent tracker: it closes whether or not the pair could. Both gates run before
// any Linear or Notion call, and the parent (node) issue is never addressed there: only `linear.steps[key]` / `notion.steps[key]` are touched. Row creation is
// untouched: this helper never creates a row, it refuses a step whose row is missing.

/** What `closeSubIssue` needs to know about one finished Sub Issue. */
export interface CloseSubIssueInput {
	/** The refs `createTracking` recorded: `linear.steps` / `notion.steps` hold the step rows. */
	readonly refs: Pick<TrackingRefs, "linear" | "notion" | "plane" | "moved">;
	readonly nodeId: string;
	readonly step: number;
	/** ISO timestamp for the Notion `Completed` property; defaults to now. */
	readonly completedAt?: string;
	readonly signal?: AbortSignal;
	/**
	 * The join key of the graph being closed. When `tracking` (below) is supplied, the reconciler runs first and
	 * only drift for this graph blocks the closeout; when absent, tracking records for every graph are checked.
	 */
	readonly graphId?: string;
	/**
	 * Plain-data snapshots of the three tracking records, compared by the reconciler before any tracker write.
	 * A caller that already ran the reconciler may pass `driftReport` instead so the report is not recomputed.
	 */
	readonly tracking?: {
		readonly linear: readonly TrackingRecord[];
		readonly notion: readonly TrackingRecord[];
		readonly substrate: readonly TrackingRecord[];
	};
	/** A precomputed reconciler report; takes precedence over `tracking` when both are supplied. */
	readonly driftReport?: DriftReport;
}

/** Tracker callers and the vendor spellings, for the closeout. The defaults follow the repo's existing
 *  MCP call patterns (`save_issue` like src/track/create.ts, `notion-update-page`
 *  like the `notion-*` family in src/mcp/notion-db.ts); override only when a hosted server renames a field. */
export interface CloseSubIssueDeps {
	readonly linear?: ToolCaller;
	readonly notion?: ToolCaller;
	/** Moves the Plane sub-issue. */
	readonly plane?: StepMover;
	/**
	 * Which trackers the user configured. A configured one without a caller above has no usable credential, which blocks
	 * the closeout by name; one that is not configured is left out. Absent = the trackers with a caller.
	 */
	readonly configured?: { linear?: boolean; notion?: boolean; plane?: boolean };
	/** Linear workflow-state value that marks an issue done (default `"Done"`). */
	readonly linearDoneState?: string;
	/** Field the Linear `save_issue` call sets to move the state (default `"state"`; e.g. `"stateId"`). */
	readonly linearStateField?: string;
	/** Linear tool name (default `"save_issue"`). */
	readonly linearTool?: string;
	/** Notion tool name (default `"notion-update-page"`). */
	readonly notionTool?: string;
	/** Field carrying the page id on the Notion update (default `"page_id"`). */
	readonly notionPageIdField?: string;
	readonly now?: () => string;
}

/** The ordered, gated plan for one closeout, or the reasons it is blocked. Pure: no tracker call. */
export type SubIssueCloseoutPlan =
	| {
			blocked: false;
			key: string;
			/** Absent when Linear is not configured. */
			linearIdentifier?: string;
			/** Absent, with `notionUrl`, when Notion is not configured. */
			notionPageId?: string;
			notionUrl?: string;
	  }
	| { blocked: true; key: string; reasons: string[] };

/** The trackers that take part in a closeout: those with a caller and those the config names. */
function closeoutTrackers(deps: CloseSubIssueDeps): {
	linear: boolean;
	notion: boolean;
	plane: boolean;
} {
	return {
		linear: deps.linear !== undefined || deps.configured?.linear === true,
		notion: deps.notion !== undefined || deps.configured?.notion === true,
		plane: deps.plane !== undefined || deps.configured?.plane === true,
	};
}

/**
 * Whether `input` may close its Sub Issue in Linear and Notion: every configured one of the two has the step's row (a
 * missing or blocked tracker row never marks the sub-issue done) and a caller. Returns every blocking
 * reason, never a bare boolean, so the caller can report why nothing was closed.
 */
export function planSubIssueCloseout(
	input: CloseSubIssueInput,
	deps: CloseSubIssueDeps = {},
): SubIssueCloseoutPlan {
	const key = stepKey(input.nodeId, input.step);
	const on = closeoutTrackers(deps);
	const reasons: string[] = [];
	const linearRef = on.linear ? input.refs.linear.steps[key] : undefined;
	if (on.linear && !linearRef?.identifier)
		reasons.push(`no Linear sub-issue row recorded for ${key}`);
	const notionUrl = on.notion ? input.refs.notion.steps[key] : undefined;
	const pageId = notionUrl ? notionPageId(notionUrl) : undefined;
	if (on.notion && pageId === undefined) reasons.push(`no Notion step row recorded for ${key}`);
	if (on.linear && deps.linear === undefined) reasons.push("Linear has no usable login");
	if (on.notion && deps.notion === undefined) reasons.push("Notion has no usable login");
	if (!on.linear && !on.notion) reasons.push("neither Linear nor Notion is configured");
	if (reasons.length > 0) return { blocked: true, key, reasons };
	return {
		blocked: false,
		key,
		...(linearRef ? { linearIdentifier: linearRef.identifier } : {}),
		...(notionUrl && pageId ? { notionPageId: pageId, notionUrl } : {}),
	};
}

/** The closeout result: which step was closed, where, and in which order the writes happened. */
export interface CloseSubIssueResult {
	readonly key: string;
	readonly linearIdentifier?: string;
	readonly notionUrl?: string;
	readonly planeIdentifier?: string;
	/** Linear before Notion whenever both took part: the Linear write resolved before the Notion write was issued. */
	readonly closedInOrder: readonly CloseoutTracker[];
}

type CloseoutTracker = "linear" | "notion" | "plane";

function closeoutError(key: string, message: string): Error {
	return new Error(`closeSubIssue ${key}: ${message}`);
}

/**
 * Closes one finished Sub Issue: moves its Linear sub-issue to Done, then sets its Notion step row to
 * `Status`/`Linear State` `"Done"` with `Completed` set. Throws (starting with `closeSubIssue <key>:`) when
 * a configured tracker has no step row or no login, or a write fails; a refused or
 * failed closeout makes no tracker call beyond the one that failed, in particular a failed Linear write
 * leaves the Notion row untouched. The parent (node) issue is never addressed.
 */
export async function closeSubIssue(
	input: CloseSubIssueInput,
	deps: CloseSubIssueDeps,
): Promise<CloseSubIssueResult> {
	const plan = planSubIssueCloseout(input, deps);
	if (plan.blocked) throw closeoutError(plan.key, plan.reasons.join("; "));
	const closedInOrder: CloseoutTracker[] = [];
	// Step 1: the Linear sub-issue itself is marked Done. Only a resolved write earns the Notion update.
	if (plan.linearIdentifier !== undefined) {
		try {
			await deps.linear?.call(
				deps.linearTool ?? "save_issue",
				{
					id: plan.linearIdentifier,
					[deps.linearStateField ?? "state"]: deps.linearDoneState ?? "Done",
				},
				input.signal,
			);
		} catch (error) {
			throw closeoutError(
				plan.key,
				`linear ${plan.linearIdentifier} not marked done: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		closedInOrder.push("linear");
	}
	if (plan.notionUrl === undefined)
		return {
			key: plan.key,
			...(plan.linearIdentifier === undefined ? {} : { linearIdentifier: plan.linearIdentifier }),
			closedInOrder,
		};
	// Step 2: the issue is marked done, so the Notion step row may now say Done too.
	const completedAt = input.completedAt ?? deps.now?.() ?? new Date().toISOString();
	try {
		await deps.notion?.call(
			deps.notionTool ?? "notion-update-page",
			{
				[deps.notionPageIdField ?? "page_id"]: plan.notionPageId,
				command: "update_properties",
				properties: {
					Status: "Done",
					"Linear State": "Done",
					"date:Completed:start": completedAt,
				},
			},
			input.signal,
		);
	} catch (error) {
		throw closeoutError(
			plan.key,
			`notion step row not marked done${plan.linearIdentifier === undefined ? "" : ` (linear ${plan.linearIdentifier} is already Done)`}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return {
		key: plan.key,
		...(plan.linearIdentifier === undefined ? {} : { linearIdentifier: plan.linearIdentifier }),
		notionUrl: plan.notionUrl,
		closedInOrder: [...closedInOrder, "notion"],
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Production wiring (SPE-35425)
//
// `closeSubIssue` above is the throwing core. This wrapper is the production entry point a host calls when a
// Sub Issue has finished: it never throws, so a tracker failure can never take the planning path down with it,
// and it never stays silent: every outcome the host must see, a closure, a hold, or a no-op in an offline or
// test context with no tracker callers, carries a short text for the agent.

/** One ledger event: written once per closed Sub Issue, after every tracker write resolved. */
export interface SubIssueCloseoutLedgerEvent extends CloseSubIssueResult {
	readonly at: string;
}

/**
 * The outcome of one production closeout attempt. `holdText` (or `note`) is what the host surfaces to the
 * agent; an empty text is a bug, never a silent outcome.
 */
export type SubIssueCloseoutOutcome =
	| {
			readonly status: "closed";
			readonly key: string;
			readonly result: CloseSubIssueResult;
			/** Set when the ledger write itself failed after both tracker writes resolved (the closure still stands). */
			readonly ledgerError?: string;
			/** The reconciler report when one ran (a closed outcome always carries a clean one). */
			readonly drift?: DriftReport;
			/** Repairs proposed for any drift found; empty on a clean report. */
			readonly proposedRepairs?: readonly ProposedRepair[];
	  }
	| { readonly status: "already-closed"; readonly key: string }
	| {
			readonly status: "blocked";
			readonly key: string;
			readonly reasons: readonly string[];
			readonly holdText: string;
			/**
			 * Unexplained drift that blocked the closeout (U5): the closeout presents no clean story while the
			 * tracking records disagree. Present only when the reconciler ran and found drift for this graph.
			 */
			readonly drift?: DriftReport;
			/** The HTIL repair batch proposed for the drift; unapproved, never applied. */
			readonly proposedRepairs?: readonly ProposedRepair[];
	  }
	| {
			readonly status: "held";
			readonly key: string;
			readonly holdText: string;
			/** Linear and Notion were written and only Plane failed: record it, so a retry does not write the pair again. */
			readonly pairDone?: true;
	  }
	| { readonly status: "unavailable"; readonly key: string; readonly note: string };

/** Production deps: the tracker callers plus the idempotency set and the ledger hook. */
export interface CloseSubIssueProductionDeps extends CloseSubIssueDeps {
	/**
	 * Keys already closed in this process: a key in this set short-circuits to `already-closed` with no tracker
	 * call and no ledger event. A long-lived host keeps one set per session; a one-shot host closes each event
	 * fresh, and repeat writes stay vendor-idempotent (marking an already-Done row Done again changes nothing
	 * the tracker holds, except the Notion `Completed` stamp the closeout sets).
	 */
	readonly closed?: Set<string>;
	/** Called exactly once per closure, after both writes resolved. A throw is reported as `ledgerError`, never rethrown. */
	readonly onLedgerEvent?: (event: SubIssueCloseoutLedgerEvent) => void;
	/**
	 * When set, each closure's ledger event is also written as JSON to this
	 * file, through the protected-path gate as the allowlisted `closeout`
	 * writer (phase 146). A throw is reported as `ledgerError`, never rethrown.
	 */
	readonly ledgerPath?: string;
	readonly log?: (message: string) => void;
}

/** The Plane half of a closeout. Never throws. */
async function closeInPlane(
	input: CloseSubIssueInput,
	deps: CloseSubIssueDeps,
): Promise<{ ok: true; identifier: string } | { ok: false; reason: string }> {
	if (!deps.plane) return { ok: false, reason: "Plane has no usable API key" };
	const key = stepKey(input.nodeId, input.step);
	if (!input.refs.plane) return { ok: false, reason: `no Plane sub-issue recorded for ${key}` };
	try {
		const ref = await deps.plane.complete(input.refs.plane, input.nodeId, input.step, input.signal);
		return { ok: true, identifier: ref.identifier };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Produces the production closeout for one finished Sub Issue, without ever throwing:
 * configured trackers first (none, no writes, just a note), then the Plane row on its own, then `planSubIssueCloseout`
 * gates (a blocked plan makes no Linear or Notion call), then `closeSubIssue` (Linear to Done, then the Notion step row to Done).
 * A failed write returns `held` with the failure in `holdText`; the parent (node) issue is never addressed,
 * and a failed Linear write already left the Notion row untouched inside `closeSubIssue`.
 */
export async function runSubIssueCloseout(
	input: CloseSubIssueInput,
	deps: CloseSubIssueProductionDeps,
): Promise<SubIssueCloseoutOutcome> {
	const key = stepKey(input.nodeId, input.step);
	const closed = deps.closed ?? new Set<string>();
	const log = deps.log ?? (() => undefined);
	if (closed.has(key)) return { status: "already-closed", key };
	const on = closeoutTrackers(deps);
	if (!on.linear && !on.notion && !on.plane) {
		return {
			status: "unavailable",
			key,
			note: `Sub-Issue ${key} closeout unavailable: no tracker is configured; no tracker call was made`,
		};
	}
	// U5: the reconciler runs first. Unexplained drift for this graph blocks the closeout, it discloses the drift
	// and the proposed (never applied) repairs instead of presenting a clean story. No tracking input, no check.
	const drift =
		input.driftReport ??
		(input.tracking === undefined
			? undefined
			: compareTrackingRecords(
					[...input.tracking.linear],
					[...input.tracking.notion],
					[...input.tracking.substrate],
				));
	if (drift !== undefined) {
		const entries =
			input.graphId === undefined
				? drift.entries
				: drift.entries.filter((entry) => entry.graphId === input.graphId);
		if (entries.length > 0) {
			const proposedRepairs = proposeRepairs({ entries });
			const reasons = entries.map((entry) => `${entry.drift} (${entry.detail})`);
			return {
				status: "blocked",
				key,
				reasons,
				holdText: `HTIL hold: Sub-Issue ${key} not closed, unexplained tracking drift: ${reasons.join("; ")}`,
				drift: { entries },
				proposedRepairs,
			};
		}
	}
	// Plane does not wait for the pair, nor the pair for Plane: both writes run together under the caller's deadline, so
	// a tracker that is slow or down holds up only its own row. `closeInPlane` never rejects, so it is safe to await late.
	const planeWrite = on.plane ? closeInPlane(input, deps) : undefined;
	const alsoPlane = async (): Promise<string> => {
		const done = await planeWrite;
		if (done === undefined) return "";
		return done.ok ? `; Plane ${done.identifier} is Done` : `; Plane: ${done.reason}`;
	};
	let result: CloseSubIssueResult = { key, closedInOrder: [] };
	// An earlier closeout wrote the pair and was held by Plane alone: only Plane is left to write.
	if ((on.linear || on.notion) && input.refs.moved?.[key] !== "paired") {
		const plan = planSubIssueCloseout(input, deps);
		if (plan.blocked) {
			return {
				status: "blocked",
				key: plan.key,
				reasons: plan.reasons,
				holdText: `HTIL hold: Sub-Issue ${key} not closed, ${plan.reasons.join("; ")}${await alsoPlane()}`,
			};
		}
		try {
			result = await closeSubIssue(input, deps);
		} catch (error) {
			const holdText = `HTIL hold: ${error instanceof Error ? error.message : String(error)}${await alsoPlane()}`;
			log(holdText);
			return { status: "held", key, holdText };
		}
	}
	const plane = await planeWrite;
	if (plane && !plane.ok) {
		const elsewhere =
			result.closedInOrder.length > 0
				? ` (${result.closedInOrder.map((id) => (id === "linear" ? "Linear" : "Notion")).join(" and ")} is Done)`
				: "";
		const holdText = `HTIL hold: Sub-Issue ${key} not closed in Plane, ${plane.reason}${elsewhere}`;
		log(holdText);
		const pairDone = result.closedInOrder.length > 0 || input.refs.moved?.[key] === "paired";
		return { status: "held", key, holdText, ...(pairDone ? { pairDone } : {}) };
	}
	if (plane?.ok)
		result = {
			...result,
			planeIdentifier: plane.identifier,
			closedInOrder: [...result.closedInOrder, "plane"],
		};
	closed.add(key);
	const at = input.completedAt ?? deps.now?.() ?? new Date().toISOString();
	let ledgerError: string | undefined;
	if (deps.onLedgerEvent !== undefined || deps.ledgerPath !== undefined) {
		try {
			const event: SubIssueCloseoutLedgerEvent = { ...result, at };
			deps.onLedgerEvent?.(event);
			if (deps.ledgerPath !== undefined) {
				protectedPathGate.writeProtectedFile(
					deps.ledgerPath,
					`${JSON.stringify(event)}\n`,
					"closeout",
				);
			}
		} catch (error) {
			ledgerError = error instanceof Error ? error.message : String(error);
			log(`closeSubIssue ${key}: ledger event failed after the tracker writes: ${ledgerError}`);
		}
	}
	return {
		status: "closed",
		key,
		result,
		...(drift !== undefined ? { drift, proposedRepairs: [] as ProposedRepair[] } : {}),
		...(ledgerError !== undefined ? { ledgerError } : {}),
	};
}

/**
 * Binds one tracker configuration to a closeout function, sharing one idempotency set across every call. A
 * session-scoped host keeps the returned function for the session; each finished Sub Issue then closes at most
 * once per host process.
 */
export function createSubIssueCloser(
	deps: CloseSubIssueProductionDeps,
): (input: CloseSubIssueInput) => Promise<SubIssueCloseoutOutcome> {
	const closed = deps.closed ?? new Set<string>();
	return (input: CloseSubIssueInput) => runSubIssueCloseout(input, { ...deps, closed });
}
