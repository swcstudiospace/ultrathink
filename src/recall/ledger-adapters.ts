// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Gated recall-ledger writers: one thin writer per substrate (Hindsight, LightRAG, DragonflyDB, GreptimeDB,
 * TimescaleDB). Every writer is contract-gated: without its config it returns a typed refusal and never invents a
 * wire protocol, endpoint behaviour or credentials; with its config it writes one entry carrying the graph id, the
 * policy version (the digest of U1's canonical policy) and the U1 recall provenance. Hindsight has a direct client
 * (`src/hindsight/client.ts`); LightRAG rides the substrate route (`desk_event_emit`, the same path the Substrate
 * brief uses); the three databases are stub/fixture sinks, never a guessed protocol. Writers fail open: a failed
 * write is a typed `write_failed` refusal, never a throw, and never blocks the caller.
 */
import { createHindsightClient } from "../hindsight/client.ts";
import type { HindsightClient } from "../hindsight/types.ts";
import { gatewayEmit } from "../gateway/substrate.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { errorMessage, fingerprintOf } from "../shared.ts";
import { canonicalPolicyJson, type RecallPolicy } from "./policy.ts";
import { buildProvenance, type RecallProvenanceEntry } from "./provenance.ts";

export const LEDGER_ADAPTERS = [
	"hindsight",
	"lightrag",
	"dragonfly",
	"greptime",
	"timescale",
] as const;
export type LedgerAdapterName = (typeof LEDGER_ADAPTERS)[number];

/** The recall numbers a metric store is asked to keep: the merged golden-set row's shape (see golden.ts). */
export interface RecallMetrics {
	recallAtK: number;
	mrr: number;
	p50: number;
	p95: number;
}

/** One ledger entry: what the fabric is told about a recall write-back, and which policy produced it. */
export interface LedgerEntry {
	graphId: string;
	/** Digest of the canonical policy (see `policyVersionOf`): a policy bump changes it. */
	policyVersion: string;
	/** U1 recall provenance: one entry per adapter per round (source, state, items). */
	provenance: RecallProvenanceEntry[];
	metrics?: RecallMetrics;
}

export interface LedgerEntryInput {
	graphId: string;
	policy: RecallPolicy;
	provenance: readonly RecallProvenanceEntry[];
	metrics?: RecallMetrics;
}

export type LedgerRefusal =
	| "missing_config"
	| "missing_contract"
	| "write_failed"
	| "invalid_entry";

export type LedgerWriteResult =
	| { ok: true; adapter: LedgerAdapterName; entry: LedgerEntry; receipt: string }
	| { ok: false; adapter: LedgerAdapterName; reason: LedgerRefusal; detail: string };

/** One time-series row a metric writer (GreptimeDB/TimescaleDB) records for an entry. */
export interface MetricRow {
	metric: string;
	value: number;
	at: string;
	graphId: string;
	policyVersion: string;
}

/** The fixture contract a metric store implements to accept rows; the real wire is never guessed here. */
export type MetricSink = (rows: readonly MetricRow[]) => Promise<void>;

/** The fixture contract a DragonflyDB store implements to accept one key/value pair. */
export type DragonflySet = (key: string, value: string) => Promise<void>;

export interface HindsightLedgerConfig {
	/** A ready Hindsight client; wins over the url/apiKey/bank fields. */
	client?: HindsightClient;
	url?: string;
	apiKey?: string;
	bank?: string;
	timeoutMs?: number;
	retainTimeoutMs?: number;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}

export interface LightragLedgerConfig {
	/** The desk gateway (substrate route); needed unless `emit` is injected. */
	gateway?: ResolvedGateway;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	/** An injected emit; tests and callers that already hold one use this instead of the gateway. */
	emit?: (input: {
		kind: string;
		summary: string;
		graphId?: string;
		payload?: Record<string, unknown>;
	}) => Promise<boolean>;
}

export interface DragonflyLedgerConfig {
	endpoint?: string;
	/** The injected set contract; an endpoint alone never suffices (no protocol is invented here). */
	set?: DragonflySet;
	signal?: AbortSignal;
}

export interface GreptimeLedgerConfig {
	endpoint?: string;
	insertRows?: MetricSink;
	signal?: AbortSignal;
}

export interface TimescaleLedgerConfig {
	endpoint?: string;
	insertRows?: MetricSink;
	signal?: AbortSignal;
}

export type LedgerAdapterConfig =
	| HindsightLedgerConfig
	| LightragLedgerConfig
	| DragonflyLedgerConfig
	| GreptimeLedgerConfig
	| TimescaleLedgerConfig;

export type LedgerConfigs = Partial<Record<LedgerAdapterName, LedgerAdapterConfig>>;

const LIGHTRAG_KIND = "recall.ledger.lightrag";

/** The policy version of `policy`: the SHA-256 digest of its canonical JSON (see policy.ts). */
export function policyVersionOf(policy: RecallPolicy): string {
	return fingerprintOf(canonicalPolicyJson(policy));
}

/**
 * Build the ledger entry for `input`: graph id, policy version and a fresh copy of the provenance.
 * Throws only on a programming error (an empty graph id); the writers turn that into `invalid_entry`.
 */
export function buildLedgerEntry(input: LedgerEntryInput): LedgerEntry {
	const graphId = input.graphId.trim();
	if (!graphId) throw new Error("recall ledger entry needs a graphId");
	return {
		graphId,
		policyVersion: policyVersionOf(input.policy),
		provenance: buildProvenance(input.provenance),
		...(input.metrics ? { metrics: { ...input.metrics } } : {}),
	};
}

/**
 * The time-series rows for `entry`: one row per recall number (recall@k, MRR, p50, p95) at `atMs`,
 * each cited with the graph id and policy version. An entry without metrics yields one provenance-count row.
 */
export function metricRowsFor(entry: LedgerEntry, atMs: number = Date.now()): MetricRow[] {
	const at = new Date(atMs).toISOString();
	const row = (metric: string, value: number): MetricRow => ({
		metric,
		value,
		at,
		graphId: entry.graphId,
		policyVersion: entry.policyVersion,
	});
	if (!entry.metrics) return [row("recall_provenance_entries", entry.provenance.length)];
	return [
		row("recall_at_k", entry.metrics.recallAtK),
		row("mrr", entry.metrics.mrr),
		row("p50", entry.metrics.p50),
		row("p95", entry.metrics.p95),
	];
}

function checkedEntry(input: LedgerEntryInput): LedgerEntry | undefined {
	try {
		return buildLedgerEntry(input);
	} catch {
		return undefined;
	}
}

function refused(
	adapter: LedgerAdapterName,
	reason: LedgerRefusal,
	detail: string,
): LedgerWriteResult {
	return { ok: false, adapter, reason, detail };
}

/** Write `input` to Hindsight, via the direct client. A client wins; otherwise url+apiKey+bank build one. */
export async function writeHindsightLedger(
	config: HindsightLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	const adapter = "hindsight" as const;
	const entry = checkedEntry(input);
	if (!entry) return refused(adapter, "invalid_entry", "graphId must be non-empty");
	if (config?.signal?.aborted) return refused(adapter, "write_failed", "aborted");
	let client = config?.client;
	if (!client) {
		const url = config?.url?.trim() ?? "";
		const apiKey = config?.apiKey?.trim() ?? "";
		const bank = config?.bank?.trim() ?? "";
		if (!url || !apiKey || !bank) {
			return refused(adapter, "missing_config", "hindsight needs a client or url+apiKey+bank");
		}
		try {
			client = createHindsightClient({
				url,
				apiKey,
				bank,
				timeoutMs: config?.timeoutMs ?? 5_000,
				retainTimeoutMs: config?.retainTimeoutMs ?? 15_000,
				fetch: config?.fetchImpl,
				signal: config?.signal,
			});
		} catch (error) {
			return refused(adapter, "missing_contract", errorMessage(error));
		}
	}
	const documentId = `recall-ledger-${entry.graphId}-${entry.policyVersion.slice(0, 12)}`;
	try {
		const result = await client.retain({
			documentId,
			content: JSON.stringify(entry),
			tags: ["recall-ledger", "hindsight"],
			metadata: { graph_id: entry.graphId, policy_version: entry.policyVersion },
		});
		if (!result.ok) return refused(adapter, "write_failed", result.error.message);
		return { ok: true, adapter, entry, receipt: `hindsight:${documentId}` };
	} catch (error) {
		return refused(adapter, "write_failed", errorMessage(error));
	}
}

/** Write `input` to LightRAG over the substrate route (`desk_event_emit`); an injected emit wins over the gateway. */
export async function writeLightragLedger(
	config: LightragLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	const adapter = "lightrag" as const;
	const entry = checkedEntry(input);
	if (!entry) return refused(adapter, "invalid_entry", "graphId must be non-empty");
	if (config?.signal?.aborted) return refused(adapter, "write_failed", "aborted");
	const emit = config?.emit;
	const gateway = config?.gateway;
	if (!emit && !gateway) {
		return refused(adapter, "missing_config", "lightrag needs the substrate gateway or an emit");
	}
	const payload: Record<string, unknown> = {
		graph_id: entry.graphId,
		policy_version: entry.policyVersion,
		provenance: entry.provenance,
	};
	if (entry.metrics) payload.metrics = entry.metrics;
	const summary = `Recall ledger (LightRAG): ${entry.graphId} ${entry.policyVersion}`;
	try {
		const ok = emit
			? await emit({ kind: LIGHTRAG_KIND, summary, graphId: entry.graphId, payload })
			: await gatewayEmit(
					gateway!,
					{ kind: LIGHTRAG_KIND, summary, graphId: entry.graphId, payload },
					config?.fetchImpl,
					config?.signal,
				);
		if (!ok) return refused(adapter, "write_failed", "substrate emit was rejected");
		return { ok: true, adapter, entry, receipt: `lightrag:${LIGHTRAG_KIND}` };
	} catch (error) {
		return refused(adapter, "write_failed", errorMessage(error));
	}
}

/** Write `input` to DragonflyDB, via its injected set contract. An endpoint without a contract is refused. */
export async function writeDragonflyLedger(
	config: DragonflyLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	const adapter = "dragonfly" as const;
	const entry = checkedEntry(input);
	if (!entry) return refused(adapter, "invalid_entry", "graphId must be non-empty");
	if (config?.signal?.aborted) return refused(adapter, "write_failed", "aborted");
	if (!config)
		return refused(adapter, "missing_config", "dragonfly needs endpoint and a set contract");
	if (!config.set) {
		return refused(adapter, "missing_contract", "dragonfly needs an injected set contract");
	}
	const key = `recall-ledger:${entry.graphId}:${entry.policyVersion}`;
	try {
		await config.set(key, JSON.stringify(entry));
		return { ok: true, adapter, entry, receipt: `dragonfly:${key}` };
	} catch (error) {
		return refused(adapter, "write_failed", errorMessage(error));
	}
}

async function writeMetricLedger(
	adapter: "greptime" | "timescale",
	config: GreptimeLedgerConfig | TimescaleLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	const entry = checkedEntry(input);
	if (!entry) return refused(adapter, "invalid_entry", "graphId must be non-empty");
	if (config?.signal?.aborted) return refused(adapter, "write_failed", "aborted");
	if (!config)
		return refused(adapter, "missing_config", `${adapter} needs endpoint and an insertRows sink`);
	if (!config.insertRows) {
		return refused(adapter, "missing_contract", `${adapter} needs an injected insertRows sink`);
	}
	const rows = metricRowsFor(entry);
	try {
		await config.insertRows(rows);
		return { ok: true, adapter, entry, receipt: `${adapter}:${rows.length}` };
	} catch (error) {
		return refused(adapter, "write_failed", errorMessage(error));
	}
}

/** Write `input`'s recall numbers to GreptimeDB as time-series rows (see `metricRowsFor`). */
export async function writeGreptimeLedger(
	config: GreptimeLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	return writeMetricLedger("greptime", config, input);
}

/** Write `input`'s recall numbers to TimescaleDB as time-series rows (see `metricRowsFor`). */
export async function writeTimescaleLedger(
	config: TimescaleLedgerConfig | undefined,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	return writeMetricLedger("timescale", config, input);
}

/** Dispatch to the writer for `adapter`, gating on its own config. Never throws. */
export async function writeLedgerEntry(
	adapter: LedgerAdapterName,
	configs: LedgerConfigs,
	input: LedgerEntryInput,
): Promise<LedgerWriteResult> {
	const config = configs[adapter];
	switch (adapter) {
		case "hindsight":
			return writeHindsightLedger(config as HindsightLedgerConfig | undefined, input);
		case "lightrag":
			return writeLightragLedger(config as LightragLedgerConfig | undefined, input);
		case "dragonfly":
			return writeDragonflyLedger(config as DragonflyLedgerConfig | undefined, input);
		case "greptime":
			return writeGreptimeLedger(config as GreptimeLedgerConfig | undefined, input);
		case "timescale":
			return writeTimescaleLedger(config as TimescaleLedgerConfig | undefined, input);
	}
}
