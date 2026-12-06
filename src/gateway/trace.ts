// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Resume-by-trace (UT-7): the SB-5 five-layer loop trace, consumed at
 * resume and reconciled against the local FSM record.
 *
 * The U3 reconciliation (`reconcile-resume.ts`) compares the local seq
 * against the fabric's `graph_health` projection: one seq and a drift
 * flag. SB-5 assembles the real trace (the `graph_trace` /
 * `graph_node_trace` tools): per-node entries in ledger order across
 * the five layers, each entry carrying its native seq and seq space,
 * plus the answer's drift section (the projection watermark against
 * the FSM truth). This module is the trace-side upgrade of the same
 * discipline: the node's ultrathink-layer entries (the envelope seq
 * space, the states UT-6 emits) are reconciled against the local
 * record's seq AND lifecycle; drift is surfaced with both seqs and
 * both states; the local record governs and is never written; a
 * repeated drift raises a real HTIL item on the bus (UT-5's client)
 * instead of only teeing an event.
 *
 * Fail-open throughout, like every Ultrathink-to-fabric path: a
 * gateway failure, an unknown node, or a trace with no ultrathink
 * layer for the node is the typed `fabric-absent` outcome, and resume
 * proceeds on the local record alone.
 */
import { askOnBus, type BusAskOutcome, type BusEnvelope } from "../hitl/bus.ts";
import type { Clarification } from "../hitl/types.ts";
import { isRecord } from "../shared.ts";
import type { SubstrateGatewayBinding } from "../substrate/brief.ts";
import { budgetCheck } from "../pstack/startup.ts";
import { createGatewayClient } from "./client.ts";
import { resolveGateway, serviceBackend, type ResolvedGateway } from "./settings.ts";
import { GRAPH_ID_PATTERN, SUBSTRATE_BACKEND_ENV } from "./types.ts";

/** The five loop layers, in SB-5's canonical order (Swarm X10's taxonomy). */
const TRACE_LAYERS = ["ultrathink", "swarm", "workbook", "realm", "pstack"] as const;
type TraceLayer = (typeof TRACE_LAYERS)[number];

/** One trace entry as SB-5 assembles it, parsed defensively from the wire answer. */
export interface TraceEntryView {
	layer: TraceLayer;
	ledgerPos: number;
	/** The source event's own sequence, or null when it carries none. */
	seq: number | null;
	/** `"envelope"` for substrate loop transitions, `"f1:<table>"` for F1 events, null when no seq. */
	seqSpace: string | null;
	fromState: string;
	toState: string;
	/** True for a legacy projection diff, false for an FSM emission, null for non-envelope entries. */
	inferred: boolean | null;
}

/** One layer's status in a trace answer. */
export interface TraceLayerStatus {
	layer: TraceLayer;
	presence: "present" | "marker-only" | "absent";
	entries: number;
	markers: number;
}

/** The trace answer's drift section: the projection watermark against the FSM truth. */
export interface TraceDrift {
	stale: boolean;
	projectedThroughSeq: number;
	fsmSeq: number;
	lagMs: number;
}

/** One node's assembled trace: its entries in ledger order, its layer statuses, the graph's drift. */
export interface NodeTraceView {
	graphId: string;
	nodeId: string;
	entries: TraceEntryView[];
	layers: TraceLayerStatus[];
	drift?: TraceDrift;
}

export type NodeTraceOutcome =
	| { kind: "trace"; trace: NodeTraceView; ms: number }
	| { kind: "absent" }
	| { kind: "deferred"; ms: number; budgetMs: number };

export interface NodeTraceInput {
	graphId: string;
	nodeId: string;
	signal?: AbortSignal;
	/** Startup budget the fetch is measured against; defaults to {@link DEFAULT_TRACE_BUDGET_MS}. */
	budgetMs?: number;
	/** Clock for the cost measurement; defaults to `Date.now`. */
	now?: () => number;
}

/** Default trace budget in milliseconds: a fetch over this defers to the capsule/background path. */
const DEFAULT_TRACE_BUDGET_MS = 5_000;

const MAX_WORD_CHARS = 200;

function word(value: unknown): string {
	return typeof value === "string" ? value.trim().slice(0, MAX_WORD_CHARS) : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function intOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function parseEntry(raw: unknown): TraceEntryView | undefined {
	if (!isRecord(raw)) return undefined;
	const layer = word(raw.layer);
	if (!(TRACE_LAYERS as readonly string[]).includes(layer)) return undefined;
	return {
		layer: layer as TraceLayer,
		ledgerPos: count(raw.ledger_pos ?? raw.ledgerPos),
		seq: intOrNull(raw.seq),
		seqSpace:
			typeof (raw.seq_space ?? raw.seqSpace) === "string"
				? word(raw.seq_space ?? raw.seqSpace)
				: null,
		fromState: word(raw.from_state ?? raw.fromState),
		toState: word(raw.to_state ?? raw.toState),
		inferred: typeof raw.inferred === "boolean" ? raw.inferred : null,
	};
}

function parseLayerStatus(raw: unknown): TraceLayerStatus | undefined {
	if (!isRecord(raw)) return undefined;
	const layer = word(raw.layer);
	if (!(TRACE_LAYERS as readonly string[]).includes(layer)) return undefined;
	const presence = word(raw.presence);
	return {
		layer: layer as TraceLayer,
		presence: presence === "present" || presence === "marker-only" ? presence : "absent",
		entries: count(raw.entries),
		markers: count(raw.markers),
	};
}

function parseDrift(raw: unknown): TraceDrift | undefined {
	if (!isRecord(raw)) return undefined;
	const projected = raw.projectedThroughSeq ?? raw.projected_through_seq;
	const fsm = raw.fsmSeq ?? raw.fsm_seq;
	if (typeof projected !== "number" || typeof fsm !== "number") return undefined;
	return {
		stale: raw.stale === true,
		projectedThroughSeq: Math.max(0, Math.floor(projected)),
		fsmSeq: Math.max(0, Math.floor(fsm)),
		lagMs: count(raw.lagMs ?? raw.lag_ms),
	};
}

function parseNodeTrace(
	payload: Record<string, unknown>,
	input: NodeTraceInput,
): NodeTraceView | undefined {
	const rawEntries = Array.isArray(payload.entries) ? payload.entries : undefined;
	if (!rawEntries) return undefined;
	const entries: TraceEntryView[] = [];
	for (const raw of rawEntries) {
		const entry = parseEntry(raw);
		if (entry) entries.push(entry);
	}
	const layers: TraceLayerStatus[] = [];
	if (Array.isArray(payload.layers)) {
		for (const raw of payload.layers) {
			const status = parseLayerStatus(raw);
			if (status) layers.push(status);
		}
	}
	return {
		graphId: word(payload.graph_id ?? payload.graphId) || input.graphId,
		nodeId: word(payload.node_id ?? payload.nodeId) || input.nodeId,
		entries,
		layers,
		drift: parseDrift(payload.drift),
	};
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

/** One node's trace through the gateway, fail-open: any failure is the typed `absent` outcome. */
export async function gatewayNodeTrace(
	gateway: ResolvedGateway,
	input: NodeTraceInput,
	fetchImpl?: typeof fetch,
): Promise<NodeTraceOutcome> {
	if (input.signal?.aborted) return { kind: "absent" };
	if (!GRAPH_ID_PATTERN.test(input.graphId)) return { kind: "absent" };
	if (!input.nodeId) return { kind: "absent" };
	const now = input.now ?? Date.now;
	const budgetMs = input.budgetMs ?? DEFAULT_TRACE_BUDGET_MS;
	const started = now();
	const client = createGatewayClient({ ...gateway, fetch: fetchImpl, signal: input.signal });
	const result = await client.call("graph_node_trace", {
		graph_id: input.graphId,
		node_id: input.nodeId,
	});
	if (!result.ok) return { kind: "absent" };
	const deferred = overBudget(started, now, budgetMs);
	if (deferred !== undefined) return { kind: "deferred", ms: deferred, budgetMs };
	const trace = parseNodeTrace(result.value, input);
	if (!trace) return { kind: "absent" };
	return { kind: "trace", trace, ms: Math.max(0, Math.floor(now() - started)) };
}

/**
 * The gateway a trace fetch goes through: undefined when the backend is
 * direct (no gateway path exists, so the fabric is absent by definition);
 * otherwise the resolved gateway, or undefined when it cannot be resolved.
 * Mirrors the loop-recall gate, so the brief, the recall and the trace
 * cannot disagree.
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

/** Node trace through the merged-config binding; fail-open and never rejects. */
export async function fetchNodeTrace(
	input: NodeTraceInput,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<NodeTraceOutcome> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { kind: "absent" };
		return await gatewayNodeTrace(gateway, input, binding?.fetch);
	} catch {
		return { kind: "absent" };
	}
}

/** The local FSM record a resume reconciles: the loop's sequence and derived lifecycle. */
export interface LocalTraceState {
	seq: number;
	/** The local record's lifecycle word (the phase loop's derived state). */
	lifecycle: string;
	nodeId: string;
}

export type TraceVerdict = "agree" | "drift" | "fabric-absent";

export interface TraceReconcileResult {
	verdict: TraceVerdict;
	localSeq: number;
	localState: string;
	/** The trace's latest envelope seq for the node; set on agree and on seq-bearing drift. */
	fabricSeq?: number;
	/** The trace's latest state for the node; set whenever a latest entry exists. */
	fabricState?: string;
	/** The latest trace entry was an inferred projection, not an emission. */
	inferred: boolean;
	/** The trace answer's drift section, when the answer carried one. */
	drift?: TraceDrift;
	/** The drift should be teed back as an event. Only true on `drift`. */
	teeEvent: boolean;
	/** This is a repeated drift on the same graph: raise an HTIL item. */
	htilRepeat: boolean;
	driftCount: number;
}

/** Drift count at which a repeated drift raises an HTIL item (the U3 threshold). */
const HTIL_DRIFT_REPEAT = 2;

/**
 * Reconciles the local FSM record against the node's trace. Only the
 * ultrathink layer's envelope entries are the loop's own record: other
 * layers and other seq spaces are never silently merged into the
 * comparison. `driftCount` is how many times drift on this graph has
 * already been seen (caller-held). The local record governs:
 * reconciliation never writes it.
 */
export function reconcileByTrace(
	local: LocalTraceState,
	trace: NodeTraceView | "absent",
	driftCount = 0,
): TraceReconcileResult {
	const localSeq = Math.max(0, Math.floor(local.seq));
	const base = { localSeq, localState: local.lifecycle, inferred: false };
	if (trace === "absent")
		return { ...base, verdict: "fabric-absent", teeEvent: false, htilRepeat: false, driftCount };
	const loopEntries = trace.entries.filter(
		(entry) => entry.layer === "ultrathink" && entry.seqSpace === "envelope",
	);
	const latest = loopEntries.reduce<TraceEntryView | undefined>(
		(best, entry) => (best === undefined || entry.ledgerPos >= best.ledgerPos ? entry : best),
		undefined,
	);
	if (!latest)
		return {
			...base,
			verdict: "fabric-absent",
			drift: trace.drift,
			teeEvent: false,
			htilRepeat: false,
			driftCount,
		};
	const fabricSeq = latest.seq ?? undefined;
	const agree = fabricSeq === localSeq && latest.toState === local.lifecycle;
	if (agree)
		return {
			...base,
			verdict: "agree",
			fabricSeq,
			fabricState: latest.toState,
			inferred: latest.inferred === true,
			drift: trace.drift,
			teeEvent: false,
			htilRepeat: false,
			driftCount,
		};
	return {
		...base,
		verdict: "drift",
		fabricSeq,
		fabricState: latest.toState,
		inferred: latest.inferred === true,
		drift: trace.drift,
		teeEvent: true,
		htilRepeat: driftCount >= HTIL_DRIFT_REPEAT,
		driftCount: driftCount + 1,
	};
}

/** The one-line resume report for a trace reconciliation, with both seqs and both states on drift. */
export function formatTraceReconciliationLine(
	result: TraceReconcileResult,
	graphId?: string,
): string {
	const named = graphId ? ` for graph ${graphId}` : "";
	switch (result.verdict) {
		case "agree":
			return `Resume trace reconciliation${named}: agree (local seq ${result.localSeq} = trace seq ${result.fabricSeq}, state ${result.localState}).`;
		case "drift": {
			const fabricSeq = result.fabricSeq === undefined ? "unrecorded" : String(result.fabricSeq);
			let line = `Resume trace reconciliation${named}: drift (local seq ${result.localSeq}, state ${result.localState}; trace seq ${fabricSeq}, state ${result.fabricState ?? "unrecorded"}; local record governs).`;
			if (result.inferred)
				line += " Latest trace entry is an inferred projection, not an emission.";
			if (result.drift?.stale)
				line += ` Fabric projection through seq ${result.drift.projectedThroughSeq} of FSM seq ${result.drift.fsmSeq}.`;
			return line;
		}
		case "fabric-absent":
			return `Resume trace reconciliation${named}: fabric-absent (no fabric trace of this loop; local record governs, local seq ${result.localSeq}, state ${result.localState}).`;
	}
}

/**
 * The HTIL item a repeated drift raises: what disagrees, with both
 * seqs and both states, and the standing rule as the default. The id
 * is stable per graph and node, so repeat raises share the bus shape
 * and dedup there.
 */
export function driftClarification(
	result: TraceReconcileResult,
	where: { graphId: string; nodeId: string },
): Clarification {
	const fabricSeq = result.fabricSeq === undefined ? "unrecorded" : String(result.fabricSeq);
	return {
		id: `resume-drift:${where.graphId}:${where.nodeId}`,
		header: "Resume drift",
		question: `Resume reconciliation for graph ${where.graphId} node ${where.nodeId} keeps drifting: local record is at seq ${result.localSeq} in state ${result.localState}, the fabric trace is at seq ${fabricSeq} in state ${result.fabricState ?? "unrecorded"}. The local record governs and the resume proceeded on it. Inspect the drift?`,
		why: "Repeated drift between the local FSM record and the fabric trace means one side is losing transitions: emitted events not reaching the ledger, or a local record advanced without emission. The resume is safe (the local record governs), but the trace other projects reconcile against is wrong until the cause is found.",
		options: [
			{
				label: "Proceed on local record",
				description:
					"The standing rule: the local FSM record governs; note the drift and continue.",
			},
			{
				label: "Pause for inspection",
				description:
					"Stop and compare the local transition ring against the ledger before continuing.",
			},
		],
		default: "Proceed on local record",
		blocking: false,
	};
}

/**
 * Raises the repeated-drift HTIL item on the bus (UT-5's client).
 * A no-op typed refusal unless the reconciliation is a repeated
 * drift; fail-open like the bus client itself.
 */
export async function raiseDriftOnBus(
	result: TraceReconcileResult,
	envelope: BusEnvelope,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<BusAskOutcome> {
	if (!result.htilRepeat || !envelope.nodeId) return { ok: false };
	return askOnBus(
		driftClarification(result, { graphId: envelope.graphId, nodeId: envelope.nodeId }),
		envelope,
		env,
		binding,
	);
}
