// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyPhaseEvent,
	ensureReviewNode,
	gateReviewNode,
	holdReviewNode,
	landReviewNode,
	reviewNodeKey,
	type ReviewNode,
	type ReviewNodeLog,
} from "../../src/ship/review-node.ts";
import { reviewNodeSnapshot } from "./review-nodes.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";
import {
	advanceNodeForWatchdog,
	recordProposedNodeForHead,
	recordReconcilerRun,
} from "./watchdog.ts";

const REPO = "swcstudiospace/ultrathink";
const HEAD = "c".repeat(40);
const AT = new Date(1_765_000_000_000);

function freshStore(): ReviewStore {
	const dir = mkdtempSync(join(tmpdir(), "review-watchdog-"));
	return openReviewStore(join(dir, "review.sqlite"));
}

/** Seeds one stored node in `phase` for HEAD, built with the ship-side helpers. */
function seedNode(store: ReviewStore, phase: "active" | "gated" | "held" | "landed"): ReviewNode {
	const log: ReviewNodeLog = { repo: REPO, pr: 9, nodes: [] };
	const node = ensureReviewNode(log, { headSha: HEAD, at: AT.toISOString(), actor: "driver" });
	// ensureReviewNode opens the node in proposed; every later phase
	// starts by activating it, as the driver's own flow does.
	applyPhaseEvent(node, { type: "ACTIVATE", at: AT.toISOString() }, { actor: "driver" });
	if (phase === "gated") {
		gateReviewNode(node, { at: AT.toISOString(), question: "owner disposition?" });
	} else if (phase === "held") {
		holdReviewNode(node, {
			at: AT.toISOString(),
			reason: "blocked",
			detail: "driver hold",
		});
	} else if (phase === "landed") {
		landReviewNode(node, { at: AT.toISOString(), evidence: "merge abc123, score 5/5" });
	}
	store.recordReviewNode(reviewNodeSnapshot(node), AT.getTime());
	return node;
}

describe("continuum watchdog (ULTRATHINK-61/62/63)", () => {
	test("a silent head with no stored node is opened and held, with the work order as evidence", () => {
		const store = freshStore();
		const outcome = advanceNodeForWatchdog(store, {
			repo: REPO,
			pr: 9,
			headSha: HEAD,
			kind: "silent_round",
			detail: "No scored verdict after 20 minutes.",
			orderRef: "issue 71",
			at: AT,
		});
		expect(outcome).toBe("held");
		const stored = store.getReviewNode(reviewNodeKey(REPO, 9, HEAD));
		expect(stored?.phase).toBe("held");
		const hold = stored?.transitions.find((t) => t.event === "HOLD");
		expect(hold?.actor).toBe("watchdog");
		expect(hold?.evidence).toContain("silent_round");
		expect(hold?.evidence).toContain("issue 71");
		// A second advance is a no-op: the node is already held.
		const again = advanceNodeForWatchdog(store, {
			repo: REPO,
			pr: 9,
			headSha: HEAD,
			kind: "silent_round",
			detail: "No scored verdict after 20 minutes.",
			at: AT,
		});
		expect(again).toBe("already-held");
		expect(store.getReviewNode(reviewNodeKey(REPO, 9, HEAD))?.transitions).toHaveLength(
			stored?.transitions.length ?? 0,
		);
	});

	test("non-convergence holds with the converge_stop reason", () => {
		const store = freshStore();
		seedNode(store, "active");
		const outcome = advanceNodeForWatchdog(store, {
			repo: REPO,
			pr: 9,
			headSha: HEAD,
			kind: "non_converge",
			detail: "2 fix-loop commit(s) and 2 verdict(s) below 5/5.",
			at: AT,
		});
		expect(outcome).toBe("held");
		const stored = store.getReviewNode(reviewNodeKey(REPO, 9, HEAD));
		expect(stored?.phase).toBe("held");
		expect(stored?.transitions.find((t) => t.event === "HOLD")?.evidence).toContain(
			"converge_stop",
		);
	});

	test("a gated node is the driver's, never double-escalated", () => {
		const store = freshStore();
		const seeded = seedNode(store, "gated");
		const outcome = advanceNodeForWatchdog(store, {
			repo: REPO,
			pr: 9,
			headSha: HEAD,
			kind: "silent_round",
			detail: "silent",
			at: AT,
		});
		expect(outcome).toBe("gated");
		expect(store.getReviewNode(reviewNodeKey(REPO, 9, HEAD))?.transitions).toHaveLength(
			seeded.transitions.length,
		);
	});

	test("a landed node is final", () => {
		const store = freshStore();
		seedNode(store, "landed");
		expect(
			advanceNodeForWatchdog(store, {
				repo: REPO,
				pr: 9,
				headSha: HEAD,
				kind: "non_converge",
				detail: "late tick",
				at: AT,
			}),
		).toBe("landed");
	});

	test("the reconciler records a proposed node for an enqueued head, once (ULTRATHINK-63)", () => {
		const store = freshStore();
		expect(recordProposedNodeForHead(store, { repo: REPO, pr: 9, headSha: HEAD, at: AT })).toBe(
			"recorded",
		);
		const stored = store.getReviewNode(reviewNodeKey(REPO, 9, HEAD));
		expect(stored?.phase).toBe("proposed");
		expect(stored?.transitions[0]?.actor).toBe("reconciler");
		expect(recordProposedNodeForHead(store, { repo: REPO, pr: 9, headSha: HEAD, at: AT })).toBe(
			"exists",
		);
		// A newer head supersedes the still-proposed one, as the driver would.
		const next = "d".repeat(40);
		expect(recordProposedNodeForHead(store, { repo: REPO, pr: 9, headSha: next, at: AT })).toBe(
			"recorded",
		);
		expect(store.getReviewNode(reviewNodeKey(REPO, 9, HEAD))?.phase).toBe("held");
		expect(store.getReviewNode(reviewNodeKey(REPO, 9, next))?.phase).toBe("proposed");
	});

	test("a reconciler run that cannot act leaves its run evidence (ULTRATHINK-63)", () => {
		const store = freshStore();
		recordReconcilerRun(store, { at: AT, outcome: "off", detail: "mode off" });
		expect(store.getNodeState("reconciler:lastrun")).toContain('"outcome":"off"');
		recordReconcilerRun(store, { at: AT, outcome: "unregistered", detail: "no broker" });
		expect(store.getNodeState("reconciler:lastrun")).toContain('"outcome":"unregistered"');
		// The history is one bounded key, newest last - not a row per run
		// for the life of the store (PR #709 F-4).
		const history = JSON.parse(store.getNodeState("reconciler:runs") ?? "[]") as unknown[];
		expect(history).toHaveLength(2);
		for (let i = 0; i < 25; i += 1) {
			recordReconcilerRun(store, { at: AT, outcome: "ran", detail: `run ${i}` });
		}
		const capped = JSON.parse(store.getNodeState("reconciler:runs") ?? "[]") as unknown[];
		expect(capped).toHaveLength(20);
	});

	test("a stored node's full history survives the watchdog's rebuild and re-record (PR #709 F-1)", () => {
		const store = freshStore();
		const log: ReviewNodeLog = { repo: REPO, pr: 9, nodes: [] };
		const node = ensureReviewNode(log, { headSha: HEAD, at: AT.toISOString(), actor: "driver" });
		applyPhaseEvent(node, { type: "ACTIVATE", at: AT.toISOString() }, { actor: "driver" });
		gateReviewNode(node, { at: AT.toISOString(), question: "owner disposition?" });
		applyPhaseEvent(
			node,
			{ type: "GATE_APPROVE", at: AT.toISOString(), note: "approved" },
			{ actor: "owner" },
		);
		store.recordReviewNode(reviewNodeSnapshot(node), AT.getTime());
		const outcome = advanceNodeForWatchdog(store, {
			repo: REPO,
			pr: 9,
			headSha: HEAD,
			kind: "silent_round",
			detail: "silent",
			orderRef: "issue 71",
			at: AT,
		});
		expect(outcome).toBe("held");
		const stored = store.getReviewNode(reviewNodeKey(REPO, 9, HEAD));
		// Every field of every earlier transition - the gate's question
		// included - is still there after the rebuild; the hold is appended.
		expect(stored?.transitions.map((t) => t.event)).toEqual([
			"proposed",
			"ACTIVATE",
			"GATE",
			"GATE_APPROVE",
			"HOLD",
		]);
		expect(stored?.transitions.find((t) => t.event === "GATE")?.note).toBe("owner disposition?");
		expect(stored?.transitions.find((t) => t.event === "GATE_APPROVE")?.actor).toBe("owner");
	});
});
