// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Solana devnet ledgering for big recall shards: golden-set runs, policy-version bumps and deferred-decision
 * ledgers are anchored ONLY as devnet memo roots through the U6 evidence substrate (`desk_evidence_status`,
 * `src/gateway/evidence.ts`). A shard is one canonical digest over {graphId, policyVersion, kind, provenance,
 * metrics}; anchoring emits the shard root as a memo event and then reads the anchor state back, so `anchored`,
 * `pending`, `not-yet` and `unreachable` are reported exactly as the fabric states them. Nothing here is on the
 * recall critical path: the citation never blocks, and a missing gateway reads as `not-yet`. Devnet only.
 */
import { evidenceStatus, type EvidenceAnchorState } from "../gateway/evidence.ts";
import { gatewayEmit } from "../gateway/substrate.ts";
import type { ResolvedGateway } from "../gateway/settings.ts";
import { fingerprintOf } from "../shared.ts";
import type { GoldenReport } from "./golden.ts";
import { policyVersionOf, type RecallMetrics } from "./ledger-adapters.ts";
import type { RecallPolicy } from "./policy.ts";
import { buildProvenance, type RecallProvenanceEntry } from "./provenance.ts";

/** The only network a recall shard may ever be anchored on: devnet, memo roots only (same as U6). */
export const LEDGER_NETWORK = "devnet" as const;

/** Serialized shard size at or above which a shard counts as big (see `isBigShard`). */
export const BIG_SHARD_BYTES = 4_096;

const ANCHOR_KIND = "recall.ledger.anchor";

export type ShardKind = "golden-run" | "policy-bump" | "deferred-decisions" | "recall-shard";

/** One big recall shard, as data: its devnet memo root plus the provenance that produced it. */
export interface AnchoredShard {
	shardId: string;
	/** The memo root: the digest of the shard's canonical form. Cited as the anchor. */
	root: string;
	graphId: string;
	policyVersion: string;
	kind: ShardKind;
	provenance: RecallProvenanceEntry[];
	metrics?: RecallMetrics;
	detail?: string;
	anchoredAt: string;
	byteSize: number;
}

export interface BuildShardInput {
	graphId: string;
	policy: RecallPolicy;
	kind: ShardKind;
	provenance: readonly RecallProvenanceEntry[];
	metrics?: RecallMetrics;
	detail?: string;
	nowMs?: number;
}

export interface LedgerAnchorInput {
	shard: AnchoredShard;
	gateway?: ResolvedGateway;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	now?: () => number;
}

/** The honest anchor position of one shard. `blocks` is always false: the citation never gates recall. */
export interface LedgerAnchorResult {
	shardId: string;
	root: string;
	anchorState: EvidenceAnchorState;
	hourlyRoot?: string;
	emitted: boolean;
	blocks: false;
	readAt: string;
}

/** Build one shard from its canonical form. Throws only on a programming error (an empty graph id). */
export function buildRecallShard(input: BuildShardInput): AnchoredShard {
	const graphId = input.graphId.trim();
	if (!graphId) throw new Error("recall shard needs a graphId");
	const policyVersion = policyVersionOf(input.policy);
	const provenance = buildProvenance(input.provenance);
	const canonical = JSON.stringify({
		graphId,
		policyVersion,
		kind: input.kind,
		provenance,
		metrics: input.metrics ?? null,
		detail: input.detail ?? "",
	});
	const root = fingerprintOf(canonical);
	return {
		shardId: `shard-${root.slice(0, 16)}`,
		root,
		graphId,
		policyVersion,
		kind: input.kind,
		provenance,
		...(input.metrics ? { metrics: { ...input.metrics } } : {}),
		...(input.detail ? { detail: input.detail } : {}),
		anchoredAt: new Date(input.nowMs ?? Date.now()).toISOString(),
		byteSize: canonical.length,
	};
}

/** A golden-set run's shard: the run's recall numbers, cited with the graph id and policy version. */
export function goldenRunShard(
	graphId: string,
	policy: RecallPolicy,
	report: GoldenReport,
	provenance: readonly RecallProvenanceEntry[],
	nowMs?: number,
): AnchoredShard {
	return buildRecallShard({
		graphId,
		policy,
		kind: "golden-run",
		provenance,
		metrics: {
			recallAtK: report.recallAtK,
			mrr: report.mrr,
			p50: report.p50,
			p95: report.p95,
		},
		nowMs,
	});
}

/** A policy-version bump's shard: the new policy, carrying the previous policy's version forward. */
export function policyBumpShard(
	graphId: string,
	policy: RecallPolicy,
	previousPolicy: RecallPolicy,
	provenance: readonly RecallProvenanceEntry[],
	nowMs?: number,
): AnchoredShard {
	return buildRecallShard({
		graphId,
		policy,
		kind: "policy-bump",
		provenance,
		detail: `previous ${policyVersionOf(previousPolicy)}`,
		nowMs,
	});
}

/** A deferred-decision ledger's shard: the decisions a round deferred, counted. */
export function deferredDecisionsShard(
	graphId: string,
	policy: RecallPolicy,
	provenance: readonly RecallProvenanceEntry[],
	deferredCount: number,
	nowMs?: number,
): AnchoredShard {
	return buildRecallShard({
		graphId,
		policy,
		kind: "deferred-decisions",
		provenance,
		detail: `deferred ${deferredCount}`,
		nowMs,
	});
}

/** True when the shard is big enough to anchor: its canonical form is at least `threshold` bytes. */
export function isBigShard(shard: AnchoredShard, threshold: number = BIG_SHARD_BYTES): boolean {
	return shard.byteSize >= threshold;
}

/**
 * One-line honest citation of an anchor position: the hourly root when anchored, otherwise the shard root with
 * its state, never an invented `anchored`.
 */
export function anchorCitation(result: LedgerAnchorResult): string {
	if (result.anchorState === "anchored") {
		return `anchored root ${result.hourlyRoot ?? result.root} (shard ${result.root})`;
	}
	if (result.anchorState === "pending") {
		return `anchor pending for shard ${result.shardId} root ${result.root}`;
	}
	if (result.anchorState === "not-yet") {
		return `anchor not-yet for shard ${result.shardId} root ${result.root}`;
	}
	return `anchor unreachable for shard ${result.shardId} root ${result.root}`;
}

/**
 * Anchor one shard as a devnet memo root through the U6 evidence substrate, then read the position back.
 * Fail-open: without a gateway the shard is `not-yet`, and every outcome has `blocks: false`. Never throws.
 */
export async function anchorShard(input: LedgerAnchorInput): Promise<LedgerAnchorResult> {
	const now = input.now ?? Date.now;
	const readAt = new Date(now()).toISOString();
	const base = { shardId: input.shard.shardId, root: input.shard.root, blocks: false as const };
	if (!input.gateway) {
		return { ...base, anchorState: "not-yet", emitted: false, readAt };
	}
	try {
		const payload: Record<string, unknown> = {
			shard_id: input.shard.shardId,
			root: input.shard.root,
			policy_version: input.shard.policyVersion,
			kind: input.shard.kind,
			provenance: input.shard.provenance,
		};
		if (input.shard.metrics) payload.metrics = input.shard.metrics;
		const emitted = await gatewayEmit(
			input.gateway,
			{
				kind: ANCHOR_KIND,
				summary: `Recall shard ${input.shard.shardId} (${input.shard.kind})`,
				graphId: input.shard.graphId,
				payload,
			},
			input.fetchImpl,
			input.signal,
		);
		const status = await evidenceStatus(
			input.gateway,
			{ graphId: input.shard.graphId, signal: input.signal, now },
			input.fetchImpl,
		);
		return {
			...base,
			...(status.hourlyRoot ? { hourlyRoot: status.hourlyRoot } : {}),
			anchorState: status.anchorState,
			emitted,
			readAt: status.readAt,
		};
	} catch {
		return { ...base, anchorState: "unreachable", emitted: false, readAt };
	}
}
