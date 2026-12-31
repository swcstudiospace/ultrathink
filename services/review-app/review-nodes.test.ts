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
		pull_requests?: { number: number; head: { sha: string } }[];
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

	test("binds the log to the check's own head and PR (F-2/F-12)", () => {
		const log = sampleLog();
		const base = checkDelivery(log);
		const payload = JSON.parse(base.payload) as CheckPayload;
		const variant = (mutate: (p: CheckPayload) => void) => {
			const copy = JSON.parse(JSON.stringify(payload)) as CheckPayload;
			mutate(copy);
			return { ...base, payload: JSON.stringify(copy) };
		};
		// A check judged at another head must not import this log: the
		// log's latest node belongs to the head the check actually judged.
		expect(detectNodeLog(variant((p) => (p.check_run.head_sha = "bbbb2222")))).toBeUndefined();
		// A check the API binds to a different PR must not import it either.
		expect(
			detectNodeLog(
				variant((p) => (p.check_run.pull_requests = [{ number: 999, head: { sha: "aaaa1111" } }])),
			),
		).toBeUndefined();
		// A check naming the log's own PR accepts it.
		expect(
			detectNodeLog(
				variant(
					(p) => (p.check_run.pull_requests = [{ number: log.pr, head: { sha: "aaaa1111" } }]),
				),
			),
		).toEqual(log);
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
		// A delivery received after the enablement instant (10_000) is
		// scanned and recorded once.
		seed("d-after", 20_000);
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

	test("recordReviewNode extends, no-ops and rejects by stored prefix (F-1/F-13)", () => {
		const s = store();
		const log = sampleLog();
		const node = log.nodes[0]!;
		const snap = (transitions: typeof node.transitions, phase: string) => ({
			key: node.key,
			repo: node.repo,
			pr: node.pr,
			headSha: node.headSha,
			phase,
			tier: node.tier,
			transitions,
		});
		const prefix = snap(node.transitions.slice(0, 2), "active");
		expect(s.recordReviewNode(prefix, 100)).toBe("recorded");
		// The identical snapshot is a verified no-op, not another write.
		expect(s.recordReviewNode(prefix, 200)).toBe("unchanged");
		// An exact extension appends and moves the folded phase.
		expect(s.recordReviewNode(snap(node.transitions, "landed"), 300)).toBe("recorded");
		expect(s.getReviewNode(node.key)?.phase).toBe("landed");
		expect(s.getReviewNode(node.key)?.transitions).toHaveLength(node.transitions.length);
		// A shorter snapshot would regress the phase: rejected whole.
		expect(s.recordReviewNode(prefix, 400)).toBe("rejected");
		expect(s.getReviewNode(node.key)?.phase).toBe("landed");
		// A snapshot diverging at any stored position is rejected whole,
		// and the stored history is untouched.
		const diverged = snap(
			node.transitions.map((t, i) => (i === 1 ? { ...t, evidence: "forged" } : t)),
			"landed",
		);
		expect(s.recordReviewNode(diverged, 500)).toBe("rejected");
		expect(s.getReviewNode(node.key)?.transitions.at(1)?.evidence).toBe(
			node.transitions[1]?.evidence,
		);
	});

	test("a delivery received before enablement is never recorded, however late it is inserted (F-7)", () => {
		const s = store();
		const log = sampleLog();
		const service = createReviewNodeService({ store: s, now: () => 10_000 });
		// The first tick baselines at 10_000 with nothing stored.
		expect(service.runOnce()).toEqual({ scanned: 0, recorded: 0 });
		// A pre-enablement delivery backfilled afterwards (received_at
		// before the baseline instant) stays pre-enablement history.
		const d = checkDelivery(log);
		s.recordDelivery({
			deliveryId: "d-backfill",
			event: d.event,
			action: d.action,
			installationId: 7,
			payloadSha256: "b".repeat(64),
			payload: d.payload,
			receivedAt: 9_999,
			status: "recorded",
		});
		expect(service.runOnce()).toEqual({ scanned: 0, recorded: 0 });
		expect(s.listReviewNodes(log.repo, log.pr)).toHaveLength(0);
	});

	test("a store error leaves the delivery unscanned for retry, and re-recording does not double-count (F-6/F-10)", () => {
		const real = store();
		const log = sampleLog();
		let failOnce = true;
		const flaky: ReviewStore = {
			...real,
			recordReviewNode: (node, now) => {
				if (failOnce) {
					failOnce = false;
					throw new Error("store busy");
				}
				return real.recordReviewNode(node, now);
			},
		};
		const service = createReviewNodeService({ store: flaky, now: () => 10_000 });
		expect(service.runOnce()).toEqual({ scanned: 0, recorded: 0 });
		const seedInto = (deliveryId: string, receivedAt: number) => {
			const d = checkDelivery(log);
			real.recordDelivery({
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
		seedInto("d-1", 20_000);
		// The store error strands the node: scanned for the summary, but
		// the delivery is NOT marked scanned, so the next tick retries it.
		expect(service.runOnce()).toEqual({ scanned: 1, recorded: 0 });
		expect(service.runOnce()).toEqual({ scanned: 1, recorded: 1 });
		expect(real.listReviewNodes(log.repo, log.pr)).toHaveLength(1);
		// The same check redelivered under a new delivery id scans, but
		// records nothing new: the store's no-op is not a recorded node.
		seedInto("d-2", 21_000);
		expect(service.runOnce()).toEqual({ scanned: 1, recorded: 0 });
	});
});
