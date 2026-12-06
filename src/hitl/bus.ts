// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The HTIL bus reference client (FSM Program UT-5, F6): this repo's hitl
 * pipeline speaking to Substrate's shared HTIL bus (SB-4, `htil_ask` /
 * `htil_answer` / `htil_queue` on the desk gateway).
 *
 * Two fingerprints exist on purpose. The local {@link shapeFingerprint} is
 * decision-scoped (impact class, blocking bit, FNV-1a) for in-pipeline
 * dedup. The bus fingerprint below is the cross-project contract: SB-4's
 * algorithm exactly (SHA-256 over canonical JSON of the normalised header,
 * question and sorted option labels), because dedup and inheritance across
 * projects only work when both sides compute the same digest byte for
 * byte. Nothing here renames a Clarification field: the bus question shape
 * is the Clarification shape plus the envelope (project, graph, node).
 *
 * Fail-open throughout, mirroring the brief and loop-recall paths: the bus
 * rides the gateway only (there is no direct-backend bus surface), and any
 * failure - no gateway, a refused call, an unparseable reply - is a typed
 * negative outcome; the local pipeline carries on exactly as before.
 */
import { createHash } from "node:crypto";
import { createGatewayClient } from "../gateway/client.ts";
import { serviceBackend, resolveGateway, type ResolvedGateway } from "../gateway/settings.ts";
import { SUBSTRATE_BACKEND_ENV } from "../gateway/types.ts";
import { isRecord } from "../shared.ts";
import type { SubstrateGatewayBinding } from "../substrate/brief.ts";
import { isHighImpactClass } from "./shape.ts";
import type { Clarification } from "./types.ts";

/** The `payload.action` of an HTIL answer event on the ledger (kind `note`). */
export const HTIL_ANSWER_ACTION = "loop.htil.answer";

/**
 * SB-4's shape-text normalisation, verbatim: trim, lowercase, collapse
 * internal whitespace runs to one space, strip trailing sentence
 * punctuation. Two asks differing only in case, spacing or a final
 * `.`/`?`/`!` are the same shape.
 */
export function normaliseBusShapeText(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/[.?!]+$/g, "")
		.trim();
}

/** Canonical JSON: object keys sorted at every depth (SB-4's `canonicalContractJson`). */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * The bus shape fingerprint of a Clarification: the SHA-256 of the
 * canonical JSON of `{ header, question, options }` - header and question
 * normalised, `options` the sorted normalised option labels. Project,
 * graph, node, why-text, default and severity are NOT in the shape: the
 * same question asked by two projects is one operator item.
 */
export function busShapeFingerprint(input: {
	header: string;
	question: string;
	options?: readonly { label: string }[];
}): string {
	const labels = (input.options ?? []).map((option) => normaliseBusShapeText(option.label)).sort();
	const canonical = canonicalJson({
		header: normaliseBusShapeText(input.header),
		options: labels,
		question: normaliseBusShapeText(input.question),
	});
	return createHash("sha256").update(canonical).digest("hex");
}

/** The envelope a bus ask carries alongside the Clarification fields. */
export interface BusEnvelope {
	project: string;
	graphId: string;
	nodeId?: string;
	correlationId?: string;
	severity?: "critical" | "high" | "normal";
}

/** The outcome of a bus ask: the item's identity, or a typed refusal to ride. */
export type BusAskOutcome =
	| {
			ok: true;
			questionId: string;
			deduped: boolean;
			fingerprint: string;
			status: string;
			dueAt: string;
	  }
	| { ok: false };

/** One open item on the bus queue, as the operator surface reports it. */
export interface BusQueueItem {
	questionId: string;
	header: string;
	question: string;
	project: string;
	graphId: string;
	nodeId?: string;
	severity: string;
	/** SLA burn status word (`breached`, `approaching`, `healthy`, `unknown`, `not-due`). */
	burn: string;
	waitMs?: number;
	dueAt: string;
	expiry?: string;
	askers: number;
}

/** One expired bus question: a finding with its age, never a silent drop. */
export interface BusExpiredItem {
	questionId: string;
	header: string;
	project: string;
	graphId: string;
	dueAt: string;
	expiredAt?: string;
	expiredAgeMs?: number;
}

/** The bus queue read model: counts, open items, expired findings. */
export interface BusQueue {
	counts: Record<string, number>;
	items: BusQueueItem[];
	expired: BusExpiredItem[];
}

export type BusQueueOutcome = { ok: true; queue: BusQueue } | { ok: false };

/**
 * A cross-project inheritance proposal sourced from the bus: a prior
 * answer to the same shape, asked by another (or the same) project. A
 * proposal only - the operator confirms or overrides through the
 * pipeline's existing `resolveInheritance` discipline.
 */
export type BusInheritanceProposal =
	| {
			inherit: true;
			priorAnswer: string;
			sourceProject: string;
			questionId: string;
			shapeFingerprint: string;
	  }
	| { inherit: false };

const MAX_WORD_CHARS = 200;

function word(value: unknown): string {
	return typeof value === "string" ? value.trim().slice(0, MAX_WORD_CHARS) : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function parseAsk(payload: Record<string, unknown>): BusAskOutcome {
	const questionId = word(payload.question_id ?? payload.questionId);
	if (!questionId) return { ok: false };
	return {
		ok: true,
		questionId,
		deduped: payload.deduped === true,
		fingerprint: word(payload.fingerprint),
		status: word(payload.status),
		dueAt: word(payload.due_at ?? payload.dueAt),
	};
}

function parseQueueItem(raw: unknown): BusQueueItem | undefined {
	if (!isRecord(raw)) return undefined;
	const questionId = word(raw.question_id ?? raw.questionId);
	if (!questionId) return undefined;
	const waitMs = raw.wait_ms ?? raw.waitMs;
	return {
		questionId,
		header: word(raw.header),
		question: word(raw.question),
		project: word(raw.project),
		graphId: word(raw.graph_id ?? raw.graphId),
		nodeId: word(raw.node_id ?? raw.nodeId) || undefined,
		severity: word(raw.severity),
		burn: word(raw.burn) || "unknown",
		waitMs:
			typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs >= 0
				? Math.floor(waitMs)
				: undefined,
		dueAt: word(raw.due_at ?? raw.dueAt),
		expiry: word(raw.expiry) || undefined,
		askers: count(raw.askers),
	};
}

function parseExpiredItem(raw: unknown): BusExpiredItem | undefined {
	if (!isRecord(raw)) return undefined;
	const questionId = word(raw.question_id ?? raw.questionId);
	if (!questionId) return undefined;
	const age = raw.expired_age_ms ?? raw.expiredAgeMs;
	return {
		questionId,
		header: word(raw.header),
		project: word(raw.project),
		graphId: word(raw.graph_id ?? raw.graphId),
		dueAt: word(raw.due_at ?? raw.dueAt),
		expiredAt: word(raw.expired_at ?? raw.expiredAt) || undefined,
		expiredAgeMs:
			typeof age === "number" && Number.isFinite(age) && age >= 0 ? Math.floor(age) : undefined,
	};
}

function parseQueue(payload: Record<string, unknown>): BusQueue {
	const counts: Record<string, number> = {};
	if (isRecord(payload.counts)) {
		for (const [key, value] of Object.entries(payload.counts)) counts[key] = count(value);
	}
	const items: BusQueueItem[] = [];
	if (Array.isArray(payload.items)) {
		for (const raw of payload.items) {
			const item = parseQueueItem(raw);
			if (item) items.push(item);
		}
	}
	const expired: BusExpiredItem[] = [];
	if (Array.isArray(payload.expired)) {
		for (const raw of payload.expired) {
			const item = parseExpiredItem(raw);
			if (item) expired.push(item);
		}
	}
	return { counts, items, expired };
}

/** The bus's own burn order (SB-4's queue model): breached first, not-due last. */
const BURN_ORDER: Record<string, number> = {
	breached: 0,
	approaching: 1,
	unknown: 2,
	healthy: 3,
	"not-due": 4,
};

/**
 * Pure: queue items ordered by SLA burn - burn status rank (the bus's own
 * order), then longest wait first inside a status. The input array is
 * never mutated.
 */
export function orderBusQueue(items: readonly BusQueueItem[]): BusQueueItem[] {
	return [...items].sort((a, b) => {
		const rank = (BURN_ORDER[a.burn] ?? 5) - (BURN_ORDER[b.burn] ?? 5);
		if (rank !== 0) return rank;
		return (b.waitMs ?? -1) - (a.waitMs ?? -1);
	});
}

/** Ask a Clarification on the bus through a resolved gateway; fail-open. */
export async function gatewayBusAsk(
	gateway: ResolvedGateway,
	clarification: Clarification,
	envelope: BusEnvelope,
	fetchImpl?: typeof fetch,
): Promise<BusAskOutcome> {
	try {
		const client = createGatewayClient({ ...gateway, fetch: fetchImpl });
		const args: Record<string, unknown> = {
			project: envelope.project,
			graph_id: envelope.graphId,
			question_id: clarification.id,
			header: clarification.header,
			question: clarification.question,
			blocking: clarification.blocking,
		};
		if (envelope.nodeId) args.node_id = envelope.nodeId;
		if (envelope.correlationId) args.correlation_id = envelope.correlationId;
		if (envelope.severity) args.severity = envelope.severity;
		if (clarification.why) args.why = clarification.why;
		if (clarification.options.length > 0) {
			args.options = clarification.options.map((option) =>
				option.description === undefined
					? { label: option.label }
					: { label: option.label, description: option.description },
			);
		}
		if (clarification.default !== undefined) args.default = clarification.default;
		const result = await client.call("htil_ask", args);
		if (!result.ok) return { ok: false };
		return parseAsk(result.value);
	} catch {
		return { ok: false };
	}
}

/** Answer an open bus question through a resolved gateway; fail-open. */
export async function gatewayBusAnswer(
	gateway: ResolvedGateway,
	input: { questionId: string; answer: string; answeredBy?: string },
	fetchImpl?: typeof fetch,
): Promise<{ ok: boolean }> {
	try {
		const client = createGatewayClient({ ...gateway, fetch: fetchImpl });
		const args: Record<string, unknown> = {
			question_id: input.questionId,
			answer: input.answer,
		};
		if (input.answeredBy) args.answered_by = input.answeredBy;
		const result = await client.call("htil_answer", args);
		return { ok: result.ok };
	} catch {
		return { ok: false };
	}
}

/** Read the bus queue through a resolved gateway; fail-open. */
export async function gatewayBusQueue(
	gateway: ResolvedGateway,
	input: { project?: string } = {},
	fetchImpl?: typeof fetch,
): Promise<BusQueueOutcome> {
	try {
		const client = createGatewayClient({ ...gateway, fetch: fetchImpl });
		const args: Record<string, unknown> = {};
		if (input.project) args.project = input.project;
		const result = await client.call("htil_queue", args);
		if (!result.ok) return { ok: false };
		return { ok: true, queue: parseQueue(result.value) };
	} catch {
		return { ok: false };
	}
}

/** Most answer events one inheritance lookup reads from the ledger. */
const MAX_ANSWER_EVENTS = 100;

/**
 * Propose inheritance from the bus: the newest `loop.htil.answer` event
 * whose payload fingerprint equals this Clarification's bus fingerprint.
 * The answer events are the bus's routing back to asking graphs, so they
 * are the read path for prior answers. High-impact classes never inherit
 * (the pipeline's rule, reused) - they are not even looked up.
 */
export async function gatewayBusInheritanceProposal(
	gateway: ResolvedGateway,
	clarification: Clarification,
	fetchImpl?: typeof fetch,
): Promise<BusInheritanceProposal> {
	if (isHighImpactClass(clarification.impactClass)) return { inherit: false };
	const fingerprint = busShapeFingerprint(clarification);
	try {
		const client = createGatewayClient({ ...gateway, fetch: fetchImpl });
		const result = await client.call("events_query", {
			kind: "note",
			include_payload: true,
			order: "desc",
			limit: MAX_ANSWER_EVENTS,
		});
		if (!result.ok) return { inherit: false };
		const events = result.value.events;
		if (!Array.isArray(events)) return { inherit: false };
		for (const raw of events) {
			if (!isRecord(raw) || !isRecord(raw.payload)) continue;
			const payload = raw.payload;
			if (payload.action !== HTIL_ANSWER_ACTION) continue;
			if (payload.fingerprint !== fingerprint) continue;
			const answer = typeof payload.answer === "string" ? payload.answer.trim() : "";
			if (!answer) continue;
			return {
				inherit: true,
				priorAnswer: answer,
				sourceProject: word(payload.project),
				questionId: word(payload.question_id ?? payload.questionId),
				shapeFingerprint: fingerprint,
			};
		}
		return { inherit: false };
	} catch {
		return { inherit: false };
	}
}

/**
 * The gateway a bus call goes through: undefined when the backend is
 * direct (no gateway path exists, so the bus is absent by definition);
 * otherwise the resolved gateway, or undefined when it cannot be
 * resolved. Mirrors the loop-recall gate, so the brief, the recall and
 * the bus cannot disagree.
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

/** Ask a Clarification on the bus through the merged-config binding; fail-open and never rejects. */
export async function askOnBus(
	clarification: Clarification,
	envelope: BusEnvelope,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<BusAskOutcome> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { ok: false };
		return await gatewayBusAsk(gateway, clarification, envelope, binding?.fetch);
	} catch {
		return { ok: false };
	}
}

/** Answer an open bus question through the merged-config binding; fail-open and never rejects. */
export async function answerOnBus(
	input: { questionId: string; answer: string; answeredBy?: string },
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<{ ok: boolean }> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { ok: false };
		return await gatewayBusAnswer(gateway, input, binding?.fetch);
	} catch {
		return { ok: false };
	}
}

/** Read the bus queue through the merged-config binding; fail-open and never rejects. */
export async function fetchBusQueue(
	input: { project?: string } = {},
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<BusQueueOutcome> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { ok: false };
		return await gatewayBusQueue(gateway, input, binding?.fetch);
	} catch {
		return { ok: false };
	}
}

/** Propose a bus inheritance through the merged-config binding; fail-open and never rejects. */
export async function proposeBusInheritance(
	clarification: Clarification,
	env: Record<string, string | undefined> = process.env,
	binding?: SubstrateGatewayBinding,
): Promise<BusInheritanceProposal> {
	try {
		const gateway = gatewayFor(binding, env);
		if (!gateway) return { inherit: false };
		return await gatewayBusInheritanceProposal(gateway, clarification, binding?.fetch);
	} catch {
		return { inherit: false };
	}
}
