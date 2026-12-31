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
 * deploying this service never replays history. A store error is not
 * poison: it leaves the delivery unscanned, so the next tick retries the
 * nodes the error stranded (re-recording is prefix-checked in the store,
 * so the retry can never rewrite history).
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

interface ReviewNodeSummary {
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
	// The log must also belong to THIS check, not merely to this repo: its
	// latest node is the node for the head the verdict was computed on, and
	// its PR is one of the PRs the check names. Without the binding, any
	// check-shaped delivery could record nodes for a head or a PR it never
	// reviewed - the store would hold a landed history no run produced.
	const headSha = asText(checkRun.head_sha);
	if (headSha !== undefined && log.nodes.at(-1)?.headSha !== headSha) return undefined;
	const pullRequests = Array.isArray(checkRun.pull_requests) ? checkRun.pull_requests : [];
	const namesThePr = pullRequests.some((entry) => {
		const pr = asRecord(entry);
		return pr !== undefined && pr.number === log.pr;
	});
	if (pullRequests.length > 0 && !namesThePr) return undefined;
	if (headSha === undefined && pullRequests.length === 0) return undefined;
	return log;
}

/** Maps one ship-side node to its store snapshot, folding the phase through the kernel record. */
export function reviewNodeSnapshot(node: ReviewNode) {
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
				// One instant, used for both the baseline rows and the
				// eligibility bound below: a delivery received at or before
				// it is pre-enablement history, never to be recorded.
				const baselineAt = now();
				const baselined = deps.store.baselineNodeScans(baselineAt);
				deps.store.setNodeState("baselined", String(baselineAt));
				if (baselined > 0) {
					log(
						`ultrathink-review review-nodes: baselined ${baselined} pre-enablement deliveries (scanned, not recorded)`,
					);
				}
			}
			const baselinedAt = Number(deps.store.getNodeState("baselined") ?? 0);
			const deliveries = deps.store.listNodeUnscannedDeliveries(limit, baselinedAt);
			for (const delivery of deliveries) {
				summary.scanned += 1;
				let failed = false;
				try {
					const nodeLog = detectNodeLog(delivery);
					if (nodeLog) {
						for (const node of nodeLog.nodes) {
							try {
								const outcome = deps.store.recordReviewNode(reviewNodeSnapshot(node), now());
								// Only an actual write counts as recorded: a
								// re-recorded snapshot is a verified no-op in
								// the store, and a divergent one is rejected.
								if (outcome === "recorded") {
									summary.recorded += 1;
								} else if (outcome === "rejected") {
									// A divergent snapshot is permanent, not
									// transient: logged, scanned, never retried
									// into a different answer.
									log(
										`ultrathink-review review-nodes: divergent snapshot rejected for ${node.key} (delivery ${delivery.deliveryId})`,
									);
								}
							} catch (error) {
								failed = true;
								log(
									`ultrathink-review review-nodes: record error: ${error instanceof Error ? error.message : String(error)}`,
								);
							}
						}
					}
				} catch (error) {
					failed = true;
					log(
						`ultrathink-review review-nodes: scan error: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				// Fail open, always: a poison delivery is scanned and
				// skipped, never a wedge in front of every later record. A
				// store error is different - the delivery stays unscanned,
				// so the next tick retries the nodes the error stranded.
				if (!failed) deps.store.recordNodeScan(delivery.deliveryId, now());
			}
			return summary;
		},
	};
}
