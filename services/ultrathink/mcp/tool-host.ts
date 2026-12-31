// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * The tool side of the MCP connector, shared by every transport: the HTTP router builds it with a planner, its metrics
 * and its ledger; a stdio server builds the same host without a planner. It runs the twelve tools, never speaks JSON-RPC
 * (mcp.ts does) and never logs or counts on its own: the caller wraps `call` for that, and `onPlanFinished` reports
 * each finished server plan once.
 */

import type { HeadlessPlanner, JobOutcome, ResultView, StartResult } from "../engine/headless.ts";
import {
	type JournalOptions,
	type JournalResult,
	abandonSession,
	answerRequest,
	isSessionId,
	listPendingRequests,
	sessionStatus,
	showRequest,
	startPlan,
} from "../engine/journal.ts";
import { planningShadow } from "../../../src/continuum/kernel/planning-shadow.ts";
import { clientPlanView } from "../engine/plan-view.ts";
import { sessionVisibleTo } from "../engine/sessions.ts";
import type { CommandCatalog } from "./commands.ts";
import type { McpToolHost, ToolOutcome } from "./mcp.ts";
import type { ResourceRegistry } from "./resources.ts";
import {
	ABANDON_TOOL,
	CANCEL_TOOL,
	COMMAND_TOOL,
	GRAPH_TOOL,
	type PlanningInfo,
	SESSIONS_TOOL,
	createConnectorHandlers,
	requestCaller,
	textOutcome,
} from "./tools-connector.ts";

/** Finished plans remembered so each is counted once; the oldest are forgotten first. */
const COUNTED_PLANS_MAX = 2000;

/**
 * The tools that take an explicit session id. Each reaches only the sessions its caller may see, as
 * ultrathink_graph does: another principal's session reads exactly like one that does not exist.
 */
const EXPLICIT_SESSION_TOOLS: Record<string, true> = {
	ultrathink_abandon: true,
	ultrathink_pending: true,
	ultrathink_show: true,
	ultrathink_answer: true,
	ultrathink_status: true,
	ultrathink_result: true,
	ultrathink_plan: true,
	ultrathink_uplift: true,
};

export interface ToolHostDeps {
	journalOpts: JournalOptions;
	/** Absent in a host that cannot plan on the server: ultrathink_uplift is then refused and no tool waits on a job. */
	planner?: HeadlessPlanner;
	catalog: CommandCatalog;
	resources?: ResourceRegistry;
	/** Planning mode, ceilings and usage for ultrathink_sessions. Absent where there is no ledger. */
	planningInfo?: () => PlanningInfo;
	/** Called once for every server plan that reaches a final status, with the finished view. */
	onPlanFinished?: (view: ResultView) => void;
	/** Read for `ULTRATHINK_STATECHART`; absent means no chart shadows client-answered plans. */
	env?: Record<string, string | undefined>;
}

export interface ToolHost extends McpToolHost {
	capabilities(): { serverPlanning: boolean };
	/** Counts a server job that reached its final status, once; a later poll of the same plan does not count it again. */
	recordOutcome(outcome: JobOutcome): void;
}

/**
 * A journal result as a tool outcome. A refusal that carries `retryAfterSec` names it as its last error line, since the
 * MCP result has no other field for it.
 */
export function toOutcome(result: JournalResult<unknown> | StartResult): ToolOutcome {
	if (result.ok) return { ok: true, data: result.data as Record<string, unknown> };
	const hint = "retryAfterSec" in result ? result.retryAfterSec : undefined;
	const errors = [
		...(result.errors ?? []),
		...(hint === undefined ? [] : [`retry after ${hint}s`]),
	];
	return {
		ok: false,
		code: result.code,
		...(errors.length > 0 ? { errors } : {}),
	};
}

export function createToolHost(deps: ToolHostDeps): ToolHost {
	const { journalOpts, planner } = deps;
	const countedPlans = new Set<string>();

	/** Counts a finished server plan once. A held one is not finished: it counts when a resume ends it. */
	function recordFinished(view: ResultView): void {
		const unfinished = view.status === "running" || view.status === "held";
		if (view.mode !== "server" || unfinished || countedPlans.has(view.sessionId)) return;
		countedPlans.add(view.sessionId);
		if (countedPlans.size > COUNTED_PLANS_MAX) {
			const oldest = countedPlans.values().next().value;
			if (oldest !== undefined) countedPlans.delete(oldest);
		}
		deps.onPlanFinished?.(view);
	}

	/** A finished job as the view the plan metrics read: counts and the status, no text. */
	function recordOutcome(outcome: JobOutcome): void {
		recordFinished({
			sessionId: outcome.sessionId,
			status: outcome.status,
			mode: "server",
			text: "",
			usage: {
				calls: outcome.calls,
				inputTokens: outcome.inputTokens,
				outputTokens: outcome.outputTokens,
			},
			...(outcome.error === undefined ? {} : { error: outcome.error }),
		});
	}

	const connector = createConnectorHandlers({
		stateDir: journalOpts.stateDir,
		...(planner ? { planner } : {}),
		catalog: deps.catalog,
		...(deps.planningInfo ? { planningInfo: deps.planningInfo } : {}),
		onFinished: recordFinished,
	});

	/** The chart shadow of a client-answered plan. It only records; the journal stays the authority. */
	const shadow = (sessionId: unknown) =>
		deps.env && isSessionId(sessionId)
			? planningShadow({
					env: deps.env,
					stateDir: journalOpts.stateDir,
					actorId: `mcp:${sessionId}`,
				})
			: undefined;

	/** ultrathink_result without a planner: the views of client-driven sessions, validated as the planner would. */
	function clientResult(args: Record<string, unknown>): JournalResult<ResultView> {
		const { sessionId, detail, waitSeconds } = args;
		if (!isSessionId(sessionId)) return { ok: false, code: "invalid_session_id" };
		// Nothing to wait for without a planner, but a malformed value is refused as the planner would.
		if (
			waitSeconds !== undefined &&
			(typeof waitSeconds !== "number" || Number.isNaN(waitSeconds))
		) {
			return { ok: false, code: "invalid_input" };
		}
		if (detail !== undefined && detail !== "brief" && detail !== "full")
			return { ok: false, code: "invalid_input" };
		return clientPlanView(journalOpts.stateDir, sessionId, detail === "full" ? "full" : "brief");
	}

	async function call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
		const { sessionId } = args;
		if (
			Object.hasOwn(EXPLICIT_SESSION_TOOLS, name) &&
			isSessionId(sessionId) &&
			!sessionVisibleTo(journalOpts.stateDir, sessionId, requestCaller())
		)
			return { ok: false, code: "not_found" };
		switch (name) {
			case "ultrathink_plan": {
				// A server job and a client-driven plan share one session file; the reverse guard lives in headless start.
				if (planner?.status({ sessionId: args.sessionId }) != null)
					return { ok: false, code: "session_conflict" };
				const planned = await startPlan(journalOpts, {
					prompt: args.prompt,
					sessionId: args.sessionId,
				});
				if (planned.ok) {
					const { status } = planned.data;
					shadow(planned.data.sessionId)?.client(
						status === "needs-model" || status === "planned" ? status : "abandoned",
					);
				}
				return toOutcome(planned);
			}
			case "ultrathink_pending": {
				const pending = listPendingRequests(journalOpts, { sessionId: args.sessionId });
				return toOutcome(pending.ok ? { ok: true, data: { pending: pending.data } } : pending);
			}
			case "ultrathink_show":
				return toOutcome(
					showRequest(journalOpts, { sessionId: args.sessionId, key: args.key, part: args.part }),
				);
			case "ultrathink_answer": {
				const answered = answerRequest(journalOpts, {
					sessionId: args.sessionId,
					key: args.key,
					answer: args.answer,
				});
				if (answered.ok) shadow(args.sessionId)?.client("answered");
				return toOutcome(answered);
			}
			case "ultrathink_status": {
				const server = planner?.status({ sessionId: args.sessionId });
				return toOutcome(server ?? sessionStatus(journalOpts, { sessionId: args.sessionId }));
			}
			case "ultrathink_uplift": {
				if (!planner) return { ok: false, code: "disabled" };
				const started = await planner.start({ prompt: args.prompt, sessionId: args.sessionId });
				if (started.ok && started.data.status !== "running") {
					// The start view carries no usage; the finished view does.
					const finished = await planner.result({
						sessionId: started.data.sessionId,
						waitSeconds: 0,
					});
					if (finished.ok) recordFinished(finished.data);
				}
				return toOutcome(started);
			}
			case "ultrathink_result": {
				const result = planner
					? await planner.result({
							sessionId: args.sessionId,
							waitSeconds: args.waitSeconds,
							detail: args.detail,
						})
					: clientResult(args);
				if (!result.ok) return toOutcome(result);
				recordFinished(result.data);
				// The text stays in the structured data: Claude Code shows the model structuredContent instead of content.
				return textOutcome({ ...result.data }, result.data.text);
			}
			case CANCEL_TOOL: {
				if (planner?.cancel === undefined) return { ok: false, code: "disabled" };
				return toOutcome(planner.cancel({ sessionId: args.sessionId }));
			}
			case ABANDON_TOOL: {
				// Client-driven sessions have no server job to cancel; the journal marks them abandoned.
				if (planner?.status({ sessionId: args.sessionId }) != null)
					return { ok: false, code: "session_conflict" };
				return toOutcome(abandonSession(journalOpts, { sessionId: args.sessionId }));
			}
			case GRAPH_TOOL:
				return connector.graph(args);
			case SESSIONS_TOOL:
				return connector.sessions(args);
			case COMMAND_TOOL:
				return connector.command(args);
			default:
				return { ok: false, code: "unknown_tool" };
		}
	}

	const host: ToolHost = {
		capabilities: () => ({ serverPlanning: planner?.enabled === true }),
		recordOutcome,
		call,
	};
	if (deps.resources) host.resources = deps.resources;
	return host;
}
