// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Solana devnet integrity for recall metric batches (Phase 157, Program IV).
 *
 * What this module adds on top of the P3F devnet ledgering hook
 * (`ledger-anchor.ts`, `ledger-adapters.ts`): the batch that gets rooted
 * is a canonical, integer-scaled metric batch; the receipt a caller holds
 * against it is a devnet-pinned proof carrying the batch root, the slot and
 * the transaction reference the fabric returned; and a cross-ledger
 * reconciler checks a local batch against its receipt before anyone cites
 * it. A deterministic drill replay re-derives every root from the fixture
 * inputs so a drill can be re-run and compared byte for byte.
 *
 * Safety interlocks, in one place:
 * 1. Endpoint pin. Only the pinned devnet endpoint is ever accepted
 *    (`DEVNET_RPC_URL`); any other URL is a network substitution and
 *    reconciles as blocking. The network name itself is pinned the same
 *    way: it is the literal `SOLANA_NETWORK` and nothing else round-trips.
 * 2. Integer scaling. Ratios enter the root only as integer basis points
 *    and latencies only as integer microseconds. Floats, non-finite
 *    numbers and out-of-range values never reach a leaf.
 * 3. No custody material. This module holds no field, import or path for
 *    key material or for producing one: it is pure, offline verification
 *    over values a caller already holds, with no network I/O of its own.
 * 4. Pending never blocks. `pending` and `not-yet` reconcile with
 *    `blocks: false`; only tamper-shaped verdicts (root, network, unit,
 *    replay, malformed) block.
 * 5. Strict decoding. Receipts are validated field by field with zero
 *    coercion: a number sent as a string, a float slot, an uppercase root
 *    or a garbage transaction reference is `encoding_error`, never a
 *    best-effort accept.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../shared.ts";
import type { EvidenceAnchorState } from "../gateway/evidence.ts";
import type { RecallMetrics } from "./ledger-adapters.ts";

/** The only network a receipt may ever name: devnet (same pin as U6/P3F). */
export const SOLANA_NETWORK = "devnet" as const;

/** The pinned devnet endpoint. Any other URL is a network substitution. */
export const DEVNET_RPC_URL = "https://api.devnet.solana.com";

/** The receipt kind a fabric memo root is cited under. */
export const RECEIPT_KIND = "recall.ledger.receipt";

/** The batch kind a metric batch is rooted under. */
export const BATCH_KIND = "recall.metric.batch";

/**
 * Metric units for the integer scaling, frozen with the scale factors:
 * ratios are integer basis points (value * 10_000), latencies are integer
 * microseconds (milliseconds * 1_000), counts are plain integers.
 */
export const METRIC_UNITS = {
	ratio: "bp",
	latency: "us",
	count: "count",
} as const;
export type MetricUnit = (typeof METRIC_UNITS)[keyof typeof METRIC_UNITS];

/** Scale: ratios to basis points, latencies from milliseconds to microseconds. */
export const METRIC_SCALE = {
	ratioToBp: 10_000,
	millisToMicros: 1_000,
} as const;

/** Root of an empty leaf set: 64 zero hex digits (same convention as audit-merkle). */
export const EMPTY_ROOT = "0".repeat(64);

const HEX_64 = /^[0-9a-f]{64}$/;
const BASE58_TX = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/;
const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);

/** One integer-scaled metric: the canonical leaf content. */
export interface ScaledMetric {
	name: string;
	scaled: number;
	unit: MetricUnit;
}

/** One canonical metric batch: scaled entries plus the Merkle root over them. */
export interface MetricBatch {
	kind: typeof BATCH_KIND;
	graphId: string;
	policyVersion: string;
	/** Monotonic sequence binding this batch to its receipt; a repeat is a replay. */
	seq: number;
	entries: ScaledMetric[];
	root: string;
	leafCount: number;
	canonical: string;
}

export interface MetricBatchInput {
	graphId: string;
	policyVersion: string;
	seq: number;
	metrics: RecallMetrics;
}

/** A devnet-pinned receipt proof for one batch: what the fabric returned, as data. */
export interface ReceiptProof {
	kind: typeof RECEIPT_KIND;
	network: string;
	endpoint: string;
	graphId: string;
	policyVersion: string;
	seq: number;
	root: string;
	leafCount: number;
	units: { ratio: MetricUnit; latency: MetricUnit; count: MetricUnit };
	txRef: string;
	slot: number;
	anchorState: EvidenceAnchorState;
	readAt: string;
}

export type ReconcileVerdict =
	| "ok"
	| "pending"
	| "not-yet"
	| "root_mismatch"
	| "network_mismatch"
	| "unit_mismatch"
	| "replay"
	| "encoding_error";

export interface ReconcileResult {
	verdict: ReconcileVerdict;
	/** True only for tamper-shaped verdicts; pending and not-yet never block. */
	blocks: boolean;
	detail: string;
	root: string;
	seq: number;
}

/** True when `url` is exactly the pinned devnet endpoint (one trailing slash tolerated). */
export function isPinnedEndpoint(url: unknown): boolean {
	if (typeof url !== "string") return false;
	const trimmed = url.trim();
	const normalized = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
	return normalized === DEVNET_RPC_URL;
}

/** Typed verdict for an endpoint: the interlock behind every receipt. */
export function endpointPin(url: unknown): { ok: true } | { ok: false; reason: string } {
	if (isPinnedEndpoint(url)) return { ok: true };
	return {
		ok: false,
		reason: `endpoint is not the pinned devnet endpoint (${DEVNET_RPC_URL})`,
	};
}

function assertScalable(name: string, value: unknown): asserts value is number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new TypeError(`metric ${name} must be a finite number`);
	}
}

function scaledRatio(name: string, value: number): ScaledMetric {
	assertScalable(name, value);
	if (value < 0 || value > 1) throw new RangeError(`metric ${name} ratio out of range (0..1)`);
	const scaled = Math.round(value * METRIC_SCALE.ratioToBp);
	if (!Number.isSafeInteger(scaled))
		throw new RangeError(`metric ${name} overflows the integer scale`);
	return { name, scaled, unit: METRIC_UNITS.ratio };
}

function scaledLatency(name: string, value: number): ScaledMetric {
	assertScalable(name, value);
	if (value < 0) throw new RangeError(`metric ${name} latency must be >= 0`);
	const scaled = Math.round(value * METRIC_SCALE.millisToMicros);
	if (!Number.isSafeInteger(scaled))
		throw new RangeError(`metric ${name} overflows the integer scale`);
	return { name, scaled, unit: METRIC_UNITS.latency };
}

/** Integer-scale one recall metric. Throws TypeError/RangeError; callers that accept user data catch it. */
export function scaleMetric(name: string, value: number): ScaledMetric {
	if (name === "recall_at_k" || name === "mrr") return scaledRatio(name, value);
	if (name === "p50" || name === "p95") return scaledLatency(name, value);
	throw new RangeError(`unknown metric ${name}`);
}

/** The four scaled entries for `metrics`, sorted by name so the batch is canonical. */
export function scaleRecallMetrics(metrics: RecallMetrics): ScaledMetric[] {
	const entries = [
		scaledRatio("recall_at_k", metrics.recallAtK),
		scaledRatio("mrr", metrics.mrr),
		scaledLatency("p50", metrics.p50),
		scaledLatency("p95", metrics.p95),
	];
	return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function leafHash(leaf: string): string {
	return createHash("sha256").update(LEAF_PREFIX).update(leaf, "utf8").digest("hex");
}

function nodeHash(left: string, right: string): string {
	return createHash("sha256")
		.update(NODE_PREFIX)
		.update(Buffer.from(left, "hex"))
		.update(Buffer.from(right, "hex"))
		.digest("hex");
}

/**
 * Merkle root over canonical leaf strings, RFC 6962 domain separation,
 * no last leaf ever duplicated: an odd node is promoted unchanged, so
 * [a,b,c] and [a,b,c,c] root differently. Empty yields {@link EMPTY_ROOT}.
 */
export function merkleRootOf(leaves: readonly string[]): string {
	if (leaves.length === 0) return EMPTY_ROOT;
	let level = leaves.map(leafHash);
	while (level.length > 1) {
		const next: string[] = [];
		for (let i = 0; i < level.length; i += 2) {
			const left = level[i] as string;
			const right = level[i + 1];
			next.push(right === undefined ? left : nodeHash(left, right));
		}
		level = next;
	}
	return level[0] as string;
}

/** One leaf string binding every field that must travel with the value. */
export function metricLeaf(
	batch: { graphId: string; policyVersion: string; seq: number },
	entry: ScaledMetric,
): string {
	return [
		BATCH_KIND,
		batch.graphId,
		batch.policyVersion,
		String(batch.seq),
		entry.name,
		String(entry.scaled),
		entry.unit,
	].join("|");
}

export function canonicalBatchOf(
	identity: { graphId: string; policyVersion: string; seq: number },
	entries: readonly ScaledMetric[],
): string {
	return JSON.stringify({
		kind: BATCH_KIND,
		graphId: identity.graphId,
		policyVersion: identity.policyVersion,
		seq: identity.seq,
		entries: entries.map((entry) => ({
			name: entry.name,
			scaled: entry.scaled,
			unit: entry.unit,
		})),
	});
}

/** Build one canonical metric batch. Throws only on a programming error or an unscalable metric. */
export function buildMetricBatch(input: MetricBatchInput): MetricBatch {
	const graphId = input.graphId.trim();
	if (!graphId) throw new Error("metric batch needs a graphId");
	if (typeof input.policyVersion !== "string" || !HEX_64.test(input.policyVersion)) {
		throw new TypeError("metric batch needs a 64-hex policyVersion");
	}
	if (!Number.isSafeInteger(input.seq) || input.seq < 0) {
		throw new RangeError("metric batch seq must be a safe integer >= 0");
	}
	const entries = scaleRecallMetrics(input.metrics);
	const canonical = canonicalBatchOf(input, entries);
	const root = merkleRootOf(entries.map((entry) => metricLeaf(input, entry)));
	return {
		kind: BATCH_KIND,
		graphId,
		policyVersion: input.policyVersion,
		seq: input.seq,
		entries,
		root,
		leafCount: entries.length,
		canonical,
	};
}

export interface ReceiptProofInput {
	endpoint: string;
	txRef: string;
	slot: number;
	anchorState?: EvidenceAnchorState;
	readAt: string;
}

/**
 * Wrap `batch` in the receipt the fabric returned for it. The endpoint pin
 * is checked first and fails closed: an unpinned endpoint always throws.
 * Pure: no fetch, no emit, nothing the caller did not hand in.
 */
export function buildReceiptProof(batch: MetricBatch, receipt: ReceiptProofInput): ReceiptProof {
	if (!isPinnedEndpoint(receipt.endpoint)) {
		throw new RangeError(`endpoint is not the pinned devnet endpoint (${DEVNET_RPC_URL})`);
	}
	if (!HEX_64.test(receipt.txRef) && !BASE58_TX.test(receipt.txRef)) {
		throw new TypeError("txRef must be 64 lowercase hex or 87-88 base58 characters");
	}
	if (!Number.isSafeInteger(receipt.slot) || receipt.slot < 0) {
		throw new RangeError("slot must be a safe integer >= 0");
	}
	if (Number.isNaN(Date.parse(receipt.readAt))) {
		throw new TypeError("readAt must be an ISO timestamp");
	}
	return {
		kind: RECEIPT_KIND,
		network: SOLANA_NETWORK,
		endpoint: DEVNET_RPC_URL,
		graphId: batch.graphId,
		policyVersion: batch.policyVersion,
		seq: batch.seq,
		root: batch.root,
		leafCount: batch.leafCount,
		units: { ...METRIC_UNITS },
		txRef: receipt.txRef,
		slot: receipt.slot,
		anchorState: receipt.anchorState ?? "anchored",
		readAt: receipt.readAt,
	};
}
type ParsedReceipt =
	| { ok: true; receipt: ReceiptProof }
	| { ok: false; verdict: "network_mismatch" | "unit_mismatch" | "encoding_error"; detail: string };

const ANCHOR_STATES: readonly string[] = ["anchored", "pending", "not-yet", "unreachable"];

/** Strictly decode one receipt with zero coercion; anything off-shape is a typed refusal. */
export function parseReceiptProof(value: unknown): ParsedReceipt {
	if (!isRecord(value)) {
		return { ok: false, verdict: "encoding_error", detail: "receipt is not an object" };
	}
	const network = value.network;
	if (typeof network !== "string" || network !== SOLANA_NETWORK) {
		return {
			ok: false,
			verdict: "network_mismatch",
			detail: "receipt network is not the pinned devnet network",
		};
	}
	if (!isPinnedEndpoint(value.endpoint)) {
		return {
			ok: false,
			verdict: "network_mismatch",
			detail: "receipt endpoint is not the pinned devnet endpoint",
		};
	}
	const bad = (field: string): ParsedReceipt => ({
		ok: false,
		verdict: "encoding_error",
		detail: `receipt field ${field} is malformed`,
	});
	if (value.kind !== RECEIPT_KIND) return bad("kind");
	if (typeof value.graphId !== "string" || !value.graphId.trim()) return bad("graphId");
	if (typeof value.policyVersion !== "string" || !HEX_64.test(value.policyVersion)) {
		return bad("policyVersion");
	}
	if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 0) {
		return bad("seq");
	}
	if (typeof value.root !== "string" || !HEX_64.test(value.root)) return bad("root");
	if (
		typeof value.leafCount !== "number" ||
		!Number.isSafeInteger(value.leafCount) ||
		value.leafCount < 0
	) {
		return bad("leafCount");
	}
	if (
		typeof value.txRef !== "string" ||
		(!HEX_64.test(value.txRef) && !BASE58_TX.test(value.txRef))
	) {
		return bad("txRef");
	}
	if (typeof value.slot !== "number" || !Number.isSafeInteger(value.slot) || value.slot < 0) {
		return bad("slot");
	}
	if (typeof value.anchorState !== "string" || !ANCHOR_STATES.includes(value.anchorState)) {
		return bad("anchorState");
	}
	if (typeof value.readAt !== "string" || Number.isNaN(Date.parse(value.readAt))) {
		return bad("readAt");
	}
	if (!isRecord(value.units)) return bad("units");
	if (
		value.units.ratio !== METRIC_UNITS.ratio ||
		value.units.latency !== METRIC_UNITS.latency ||
		value.units.count !== METRIC_UNITS.count
	) {
		return {
			ok: false,
			verdict: "unit_mismatch",
			detail: "receipt units do not match METRIC_UNITS",
		};
	}
	return {
		ok: true,
		receipt: {
			kind: RECEIPT_KIND,
			network: SOLANA_NETWORK,
			endpoint: DEVNET_RPC_URL,
			graphId: value.graphId,
			policyVersion: value.policyVersion,
			seq: value.seq,
			root: value.root,
			leafCount: value.leafCount,
			units: { ...METRIC_UNITS },
			txRef: value.txRef,
			slot: value.slot,
			anchorState: value.anchorState as EvidenceAnchorState,
			readAt: value.readAt,
		},
	};
}

export interface ReconcileOptions {
	/** Highest sequence already reconciled; a receipt at or below it is a replay. */
	lastSeq?: number;
}

/**
 * Reconcile one local batch against the receipt held for it. Order of
 * checks: network pin, encoding, anchor position (pending never blocks),
 * identity (graph/policy/seq), units, root, replay. Never throws.
 */
export function reconcileBatch(
	batch: MetricBatch,
	receipt: unknown,
	options: ReconcileOptions = {},
): ReconcileResult {
	const base = { root: batch.root, seq: batch.seq };
	if (receipt === undefined || receipt === null) {
		return { ...base, verdict: "not-yet", blocks: false, detail: "no receipt held yet" };
	}
	const parsed = parseReceiptProof(receipt);
	if (!parsed.ok) {
		return { ...base, verdict: parsed.verdict, blocks: true, detail: parsed.detail };
	}
	const proof = parsed.receipt;
	if (proof.anchorState === "pending" || proof.anchorState === "not-yet") {
		return {
			...base,
			verdict: "pending",
			blocks: false,
			detail: `anchor ${proof.anchorState}: held, never blocking`,
		};
	}
	if (proof.anchorState === "unreachable") {
		return {
			...base,
			verdict: "pending",
			blocks: false,
			detail: "anchor unreachable: held, never blocking",
		};
	}
	if (proof.graphId !== batch.graphId || proof.policyVersion !== batch.policyVersion) {
		return {
			...base,
			verdict: "replay",
			blocks: true,
			detail: "receipt identity does not match the batch",
		};
	}
	if (proof.seq !== batch.seq) {
		return {
			...base,
			verdict: "replay",
			blocks: true,
			detail: "receipt sequence does not match the batch",
		};
	}
	if (options.lastSeq !== undefined && proof.seq <= options.lastSeq) {
		return {
			...base,
			verdict: "replay",
			blocks: true,
			detail: "receipt sequence already reconciled",
		};
	}
	if (proof.leafCount !== batch.leafCount) {
		return {
			...base,
			verdict: "root_mismatch",
			blocks: true,
			detail: "leaf count does not match the batch",
		};
	}
	if (proof.root !== batch.root) {
		return {
			...base,
			verdict: "root_mismatch",
			blocks: true,
			detail: "receipt root does not match the batch root",
		};
	}
	return { ...base, verdict: "ok", blocks: false, detail: "receipt matches the batch root" };
}

export interface DrillStep {
	seq: number;
	batch: MetricBatch;
	receipt: ReceiptProof;
	result: ReconcileResult;
}

export interface DrillResult {
	ok: boolean;
	steps: DrillStep[];
	/** The sequence of reconciled seqs, in order: the drill's replay footprint. */
	footprint: number[];
}

export interface DrillInput {
	batches: MetricBatchInput[];
	receipts: ReceiptProof[];
}

/**
 * Replay one anchoring drill offline: rebuild every batch from its input,
 * reconcile it against the fixture receipt in order, and thread `lastSeq`
 * so a repeated sequence in the fixture is caught as a replay. Pure and
 * idempotent: replaying the same drill yields the same footprint.
 */
export function replayDrill(drill: DrillInput): DrillResult {
	const steps: DrillStep[] = [];
	let lastSeq: number | undefined;
	for (let i = 0; i < drill.batches.length; i++) {
		const input = drill.batches[i] as MetricBatchInput;
		const batch = buildMetricBatch(input);
		const receipt = drill.receipts[i] as ReceiptProof;
		const result = reconcileBatch(batch, receipt, { lastSeq });
		steps.push({ seq: batch.seq, batch, receipt, result });
		if (result.verdict === "ok") lastSeq = batch.seq;
	}
	return {
		ok: steps.every((step) => step.result.verdict === "ok"),
		steps,
		footprint: steps.map((step) => step.seq),
	};
}

/** A one-line citation of a reconciliation, for logs and drill reports. */
export function reconcileCitation(result: ReconcileResult): string {
	return `${result.verdict} seq ${result.seq} root ${result.root}${result.blocks ? " [blocking]" : ""}: ${result.detail}`;
}
