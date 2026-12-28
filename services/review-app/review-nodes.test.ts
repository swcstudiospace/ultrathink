// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * ULTRATHINK-51: the review-node host service - driver-marked node logs on
 * stored verdict checks are recorded into the review store, idempotently,
 * behind an enablement baseline, failing open on poison deliveries.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyPhaseEvent,
	buildReviewNodeCheckText,
	ensureReviewNode,
	landReviewNode,
	type ReviewNodeLog,
} from "../../src/ship/review-node.ts";
import { createReviewNodeService, detectNodeLog } from "./review-nodes.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";

function store(): ReviewStore {
	const dir = mkdtempSync(join(tmpdir(), "review-nodes-"));
	return openReviewStore(join(dir, "review.sqlite"));
}

function sampleLog(): ReviewNodeLog {
	const log: ReviewNodeLog = { repo: "swcstudiospace/claude-ultrathink", pr: 625, nodes: [] };
	const node = ensureReviewNode(log, { headSha: "aaaa1111", at: "2026-12-28T00:00:00.000Z" });
	applyPhaseEvent(node, { type: "ACTIVATE", at: "2026-12-28T00:01:00.000Z" }, { actor: "driver" });
	landReviewNode(node, {
		at: "2026-12-28T00:02:00.000Z",
		evidence: "driver score 5/5; merge armed",
	});
	return log;
}

/** The check_run webhook payload shape checkDelivery builds and detectNodeLog reads. */
interface CheckPayload {
	repository: { full_name: string };
	check_run: {
		name: string;
		head_sha: string;
		app: { slug: string };
		output: { title: string; summary: string; text: string };
	};
}

function checkDelivery(log: ReviewNodeLog, overrides: Record<string, unknown> = {}) {
	const payload = {
		repository: { full_name: log.repo },
		check_run: {
			name: "Ultrathink Muse Review",
			head_sha: "aaaa1111",
			app: { slug: "muse-code-review" },
			output: { title: "t", summary: "s", text: buildReviewNodeCheckText(log) },
		},
		...overrides,
	};
	return {
		deliveryId: "d-node-1",
		event: "check_run",
		action: "completed",
		payload: JSON.stringify(payload),
		receivedAt: 5000,
	};
}

describe("detectNodeLog", () => {
	test("accepts a verdict check carrying a node log for the delivery's repo", () => {
		const log = sampleLog();
		expect(detectNodeLog(checkDelivery(log))).toEqual(log);
	});

	test("refuses other checks, other apps, foreign repos and marker-less output", () => {
		const log = sampleLog();
		const base = checkDelivery(log);
		const payload = JSON.parse(base.payload) as CheckPayload;
		const variant = (mutate: (p: CheckPayload) => void) => {
			const copy = JSON.parse(JSON.stringify(payload)) as CheckPayload;
			mutate(copy);
			return { ...base, payload: JSON.stringify(copy) };
		};
		expect(detectNodeLog(variant((p) => (p.check_run.name = "Some Other Check")))).toBeUndefined();
		expect(detectNodeLog(variant((p) => (p.check_run.app.slug = "other-app")))).toBeUndefined();
		expect(detectNodeLog(variant((p) => (p.repository.full_name = "other/repo")))).toBeUndefined();
		expect(detectNodeLog(variant((p) => (p.check_run.output.text = "no marker")))).toBeUndefined();
		expect(detectNodeLog({ ...base, event: "pull_request" })).toBeUndefined();
	});
});

describe("createReviewNodeService", () => {
	test("baselines history on first run, then records marked checks exactly once", () => {
		const s = store();
		const log = sampleLog();
		const seed = (deliveryId: string, receivedAt: number) => {
			const d = checkDelivery(log);
			s.recordDelivery({
				deliveryId,
				event: d.event,
				action: d.action,
				installationId: 7,
				payloadSha256: "b".repeat(64),
				payload: d.payload,
				receivedAt,
				status: "recorded",
			});
		};
		// A delivery stored BEFORE enablement is baselined, never recorded.
		seed("d-before", 1000);
		const service = createReviewNodeService({ store: s, now: () => 10_000 });
		expect(service.runOnce()).toEqual({ scanned: 0, recorded: 0 });
		expect(s.getNodeState("baselined")).toBe("10000");
		expect(s.listReviewNodes(log.repo, log.pr)).toHaveLength(0);
		// A delivery stored after enablement is scanned and recorded once.
		seed("d-after", 2000);
		expect(service.runOnce()).toEqual({ scanned: 1, recorded: 1 });
		const stored = s.listReviewNodes(log.repo, log.pr);
		expect(stored).toHaveLength(1);
		expect(stored[0]?.phase).toBe("landed");
		// The watermark moves on: nothing is scanned or recorded twice.
		expect(service.runOnce()).toEqual({ scanned: 0, recorded: 0 });
	});

	test("records a node snapshot into the store with its folded phase and transitions", () => {
		const s = store();
		const log = sampleLog();
		const node = log.nodes[0]!;
		s.recordReviewNode(
			{
				key: node.key,
				repo: node.repo,
				pr: node.pr,
				headSha: node.headSha,
				phase: "landed",
				tier: node.tier,
				transitions: node.transitions,
			},
			1234,
		);
		const stored = s.getReviewNode(node.key);
		expect(stored?.phase).toBe("landed");
		expect(stored?.transitions).toHaveLength(node.transitions.length);
		expect(stored?.transitions.at(-1)?.event).toBe("LAND");
		// Idempotent: recording the same snapshot again changes nothing.
		s.recordReviewNode(
			{
				key: node.key,
				repo: node.repo,
				pr: node.pr,
				headSha: node.headSha,
				phase: "landed",
				tier: node.tier,
				transitions: node.transitions,
			},
			5678,
		);
		expect(s.getReviewNode(node.key)?.transitions).toHaveLength(node.transitions.length);
		expect(s.listReviewNodes(log.repo, log.pr)).toHaveLength(1);
		expect(s.getReviewNode("missing#key@x")).toBeNull();
	});
});
