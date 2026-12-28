// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Review continuum nodes (ULTRATHINK-51): the review-host half of the node
 * record whose contract lives in `src/ship/review-node.ts`. The CI driver
 * cannot reach this host, so it MARKS its node log on the verdict check
 * (`muse:review-node:v1`); this service scans the deliveries the webhook
 * ingress already stored and records every node into the review store's
 * node tables - the phase history of every reviewed head, queryable on the
 * host instead of only inside PR comments.
 *
 * Discipline mirrors the work-order and KB-pack scanners: everything fails
 * OPEN (a poison delivery is scanned and skipped; recording never throws
 * into the control plane), and enablement is a watermark - the first tick
 * baselines every stored delivery as scanned-without-recording, so
 * deploying this service never replays history.
 */
import {
	parseReviewNodeCheckText,
	reviewNodePhase,
	type ReviewNode,
	type ReviewNodeLog,
} from "../../src/ship/review-node.ts";
import type { ReviewStore, StoredDelivery } from "./store.ts";
import { MUSE_VERDICT_CHECK_NAME } from "./work-orders.ts";

/** The Bot's app slug; only its verdict checks are trusted to carry node records. */
const MUSE_BOT_APP_SLUG = "muse-code-review";

export interface ReviewNodeSummary {
	scanned: number;
	recorded: number;
}

export interface ReviewNodeService {
	runOnce(limit?: number): ReviewNodeSummary;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asText(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A driver-marked node log, from a stored check_run delivery; undefined when the delivery carries none. */
export function detectNodeLog(delivery: StoredDelivery): ReviewNodeLog | undefined {
	if (delivery.event !== "check_run") return undefined;
	if (delivery.action !== "created" && delivery.action !== "completed") return undefined;
	let payload: unknown;
	try {
		payload = JSON.parse(delivery.payload);
	} catch {
		return undefined;
	}
	const root = asRecord(payload);
	if (!root) return undefined;
	const checkRun = asRecord(root.check_run);
	if (!checkRun || asText(checkRun.name) !== MUSE_VERDICT_CHECK_NAME) return undefined;
	const app = asRecord(checkRun.app);
	if (!app || asText(app.slug) !== MUSE_BOT_APP_SLUG) return undefined;
	const output = asRecord(checkRun.output);
	const text = output ? asText(output.text) : undefined;
	if (text === undefined) return undefined;
	const log = parseReviewNodeCheckText(text);
	if (!log) return undefined;
	// A marker naming another repo than the delivery's is not ours to record.
	const repository = asRecord(root.repository);
	if (!repository || asText(repository.full_name) !== log.repo) return undefined;
	return log;
}

/** Maps one ship-side node to its store snapshot, folding the phase through the kernel record. */
function toSnapshot(node: ReviewNode) {
	return {
		key: node.key,
		repo: node.repo,
		pr: node.pr,
		headSha: node.headSha,
		phase: reviewNodePhase(node),
		tier: node.tier,
		transitions: node.transitions.map((t) => ({
			at: t.at,
			actor: t.actor,
			event: t.event,
			...(t.from ? { from: t.from } : {}),
			...(t.to ? { to: t.to } : {}),
			...(t.note ? { note: t.note } : {}),
			...(t.evidence ? { evidence: t.evidence } : {}),
		})),
	};
}

export function createReviewNodeService(deps: {
	store: ReviewStore;
	now?: () => number;
	log?: (message: string) => void;
}): ReviewNodeService {
	const now = deps.now ?? (() => Date.now());
	const log = deps.log ?? (() => undefined);
	return {
		runOnce(limit = 25): ReviewNodeSummary {
			const summary: ReviewNodeSummary = { scanned: 0, recorded: 0 };
			if (deps.store.getNodeState("baselined") === null) {
				const baselined = deps.store.baselineNodeScans(now());
				deps.store.setNodeState("baselined", String(now()));
				if (baselined > 0) {
					log(
						`ultrathink-review review-nodes: baselined ${baselined} pre-enablement deliveries (scanned, not recorded)`,
					);
				}
			}
			const deliveries = deps.store.listNodeUnscannedDeliveries(limit);
			for (const delivery of deliveries) {
				summary.scanned += 1;
				try {
					const nodeLog = detectNodeLog(delivery);
					if (nodeLog) {
						for (const node of nodeLog.nodes) {
							deps.store.recordReviewNode(toSnapshot(node), now());
							summary.recorded += 1;
						}
					}
				} catch (error) {
					// Fail open, always: a poison delivery is scanned and
					// skipped, never a wedge in front of every later record.
					log(
						`ultrathink-review review-nodes: scan error: ${error instanceof Error ? error.message : String(error)}`,
					);
				} finally {
					deps.store.recordNodeScan(delivery.deliveryId, now());
				}
			}
			return summary;
		},
	};
}
