// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Substrate loop recall and graph health through the desk gateway.
 *
 * Uplift folds prior graphs' outcomes into the Graph of Thought, and resume
 * reconciles the fabric's projection of a graph against the local FSM record.
 * Both ride the same fail-open gateway pattern as `desk_brief`: a gateway
 * failure is a typed `absent` outcome and the caller carries on exactly as
 * before. The fetch cost is measured against the startup budget
 * (`src/pstack/startup.ts` {@link budgetCheck}); a fetch over budget is
 * reported as a typed `deferred` outcome for the capsule/background path,
 * never silently dropped.
 */
import { serviceBackend, resolveGateway, type ResolvedGateway } from "./settings.ts";
import { SUBSTRATE_BACKEND_ENV, GRAPH_ID_PATTERN } from "./types.ts";
import { createGatewayClient } from "./client.ts";
import { budgetCheck } from "../pstack/startup.ts";
import { isRecord } from "../shared.ts";
import type { SubstrateGatewayBinding } from "../substrate/brief.ts";

/** One prior graph as the fabric records it: how it ended and how much looping it cost. */
export interface PriorGraphRecord {
	graphId: string;
	repo: string;
	/** Recorded outcome word (`shipped`, `failed`, …); empty when unrecorded. */
	outcome: string;
	loopBacks: number;
	htilCount: number;
	/** Shipped/failed verdict; mirrors `outcome` on current records. */
	verdict: string;
}

/** The fabric's projection of one graph: the sequence it recorded, and whether it reports drift. */
export interface HealthProjection {
	seq: number;
	drift: boolean;
}

/** Default recall budget in milliseconds: a fetch over this defers to the capsule/background path. */
const DEFAULT_RECALL_BUDGET_MS = 5_000;

export type LoopRecallOutcome =
	| { kind: "priors"; priors: PriorGraphRecord[]; ms: number }
	| { kind: "absent" }
	| { kind: "deferred"; ms: number; budgetMs: number };

export type GraphHealthOutcome =
	| { kind: "health"; health: HealthProjection; ms: number }
	| { kind: "absent" }
	| { kind: "deferred"; ms: number; budgetMs: number };

export interface LoopRecallInput {
	repo?: string;
	signal?: AbortSignal;
	/** Startup budget the fetch is measured against; defaults to {@link DEFAULT_RECALL_BUDGET_MS}. */
	budgetMs?: number;
	/** Clock for the cost measurement; defaults to `Date.now`. */
	now?: () => number;
}

export interface GraphHealthInput {
	graphId: string;
	signal?: AbortSignal;
	budgetMs?: number;
	now?: () => number;
}

const MAX_WORD_CHARS = 200;

function word(value: unknown): string {
	return typeof value === "string" ? value.trim().slice(0, MAX_WORD_CHARS) : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function parsePrior(raw: unknown): PriorGraphRecord | undefined {
	if (!isRecord(raw)) return undefined;
	const graphId = word(raw.graph_id ?? raw.graphId);
	if (!graphId) return undefined;
	const outcome = word(raw.outcome).toLowerCase();
	return {
		graphId,
		repo: word(raw.repo),
		outcome,
		loopBacks: count(raw.loop_backs ?? raw.loopBacks),
		htilCount: count(raw.htil_count ?? raw.htilCount ?? raw.htil),
		verdict: word(raw.verdict).toLowerCase() || outcome,
	};
}

function parsePriors(payload: Record<string, unknown>): PriorGraphRecord[] {
	const list = isRecord(payload)
		? (payload.priors ?? payload.graphs ?? payload.records)
		: undefined;
	if (!Array.isArray(list)) return [];
	const priors: PriorGraphRecord[] = [];
	for (const raw of list) {
		const prior = parsePrior(raw);
		if (prior) priors.push(prior);
	}
	return priors;
}

function parseHealth(payload: Record<string, unknown>): HealthProjection | undefined {
	const seq = payload.seq;
	if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) return undefined;
	const drift =
		payload.drift === true || (typeof payload.drift === "string" && payload.drift.trim() !== "");
	return { seq: Math.floor(seq), drift };
}

/** Measured against the startup budget via `budgetCheck`; over budget defers. */
function overBudget(startedMs: number, now: () => number, budgetMs: number): number | undefined {
	const ms = Math.max(0, Math.floor(now() - startedMs));
	const entries = [
		{ phase: "command" as const, atMs: startedMs },
		{ phase: "uplift-complete" as const, atMs: startedMs + ms },
	];
	return budgetCheck(entries, budgetMs).ok ? undefined : ms;
}

/** Prior graphs for one repo, fail-open: any failure is the typed `absent` outcome. */
export async function gatewayLoopRecall(
	gateway: ResolvedGateway,
	input: LoopRecallInput,
	fetchImpl?: typeof fetch,
): Promise<LoopRecallOutcome> {
	if (input.signal?.aborted) return { kind: "absent" };
	const now = input.now ?? Date.now;
	const budgetMs = input.budgetMs ?? DEFAULT_RECALL_BUDGET_MS;
	const started = now();
	const client = createGatewayClient({ ...gateway, fetch: fetchImpl, signal: input.signal });
	const args: Record<string, unknown> = {};
	if (input.repo) args.repo = input.repo.slice(0, MAX_WORD_CHARS);
	const result = await client.call("desk_loop_recall", args);
	if (!result.ok) return { kind: "absent" };
	const deferred = overBudget(started, now, budgetMs);
	if (deferred !== undefined) return { kind: "deferred", ms: deferred, budgetMs };
	const priors = parsePriors(result.value);
	return { kind: "priors", priors, ms: Math.max(0, Math.floor(now() - started)) };
}

/** Graph health for one graph id, fail-open: any failure is the typed `absent` outcome. */
export async function gatewayGraphHealth(
	gateway: ResolvedGateway,
	input: GraphHealthInput,
	fetchImpl?: typeof fetch,
): Promise<GraphHealthOutcome> {
	if (input.signal?.aborted) return { kind: "absent" };
	if (!GRAPH_ID_PATTERN.test(input.graphId)) return { kind: "absent" };
	const now = input.now ?? Date.now;
	const budgetMs = input.budgetMs ?? DEFAULT_RECALL_BUDGET_MS;
	const started = now();
	const client = createGatewayClient({ ...gateway, fetch: fetchImpl, signal: input.signal });
	const result = await client.call("desk_graph_health", { graph_id: input.graphId });
	if (!result.ok) return { kind: "absent" };
	const deferred = overBudget(started, now, budgetMs);
	if (deferred !== undefined) return { kind: "deferred", ms: deferred, budgetMs };
	const health = parseHealth(result.value);
	if (!health) return { kind: "absent" };
	return { kind: "health", health, ms: Math.max(0, Math.floor(now() - started)) };
}

/**
 * The gateway a loop recall goes through: undefined when the backend is direct (no gateway path exists, so the
 * fabric is absent by definition); otherwise the resolved gateway, or absent when it cannot be resolved. Mirrors
 * the brief path's gate in `src/substrate/brief.ts`, so the brief and the recall cannot disagree.
 */
function gatewayFor(
	binding: SubstrateGatewayBinding | undefined,
	env: Record<string, string | undefined>,
): ResolvedGateway | undefined {
	if (!binding || serviceBackend(binding.backend, env, SUBSTRATE_BACKEND_ENV) !== "gateway")
		return undefined;
	if (env.SUBSTRATE_DISABLED === "1") return undefined;
	const resolved = resolveGateway(binding.gateway, env, { storePath: binding.storePath });
	return resolved.ok ? resolved.gateway : undefined;
}

/** Loop recall through the merged-config binding; fail-open and never rejects. */
export async function fetchLoopRecall(
	input: LoopRecallInput,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<LoopRecallOutcome> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { kind: "absent" };
		return await gatewayLoopRecall(gateway, input, binding?.fetch);
	} catch {
		return { kind: "absent" };
	}
}

/** Graph health through the merged-config binding; fail-open and never rejects. */
export async function fetchGraphHealth(
	input: GraphHealthInput,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<GraphHealthOutcome> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { kind: "absent" };
		return await gatewayGraphHealth(gateway, input, binding?.fetch);
	} catch {
		return { kind: "absent" };
	}
}
