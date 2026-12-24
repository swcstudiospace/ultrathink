// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openReviewStore, type RecordDeliveryInput } from "./store.ts";

function store() {
	const dir = mkdtempSync(join(tmpdir(), "review-store-"));
	return openReviewStore(join(dir, "review.sqlite"));
}

function delivery(overrides: Partial<RecordDeliveryInput> = {}): RecordDeliveryInput {
	return {
		deliveryId: "delivery-1",
		event: "pull_request",
		action: "opened",
		installationId: 7,
		payloadSha256: "a".repeat(64),
		payload: "{}",
		receivedAt: 1000,
		status: "queued",
		job: {
			installationId: 7,
			repoId: 42,
			repoFullName: "swcstudiospace/ultrathink",
			prNumber: 9,
			headSha: "abc1234",
			baseSha: "def4567",
		},
		...overrides,
	};
}

describe("review store", () => {
	test("installations upsert and repositories replace, add, and remove", () => {
		const s = store();
		try {
			s.upsertInstallation({
				id: 7,
				accountLogin: "swcstudiospace",
				accountType: "Organization",
				status: "active",
				permissions: { checks: "write" },
				now: 10,
			});
			s.setInstallationRepositories(7, [{ id: 42, fullName: "swcstudiospace/ultrathink" }]);
			s.addInstallationRepositories(7, [{ id: 43, fullName: "swcstudiospace/other" }]);
			s.removeInstallationRepositories(7, [43]);
			expect(s.getInstallation(7)).toMatchObject({
				accountLogin: "swcstudiospace",
				status: "active",
			});
			expect(s.listInstallationRepositories(7)).toEqual([
				{ id: 42, fullName: "swcstudiospace/ultrathink" },
			]);
			expect(s.counts().installations).toBe(1);
		} finally {
			s.close();
		}
	});

	test("a duplicate delivery changes nothing and creates no second job", () => {
		const s = store();
		try {
			const first = s.recordDelivery(delivery());
			const second = s.recordDelivery(delivery());
			expect(first.duplicate).toBe(false);
			expect(first.jobId).toBeDefined();
			expect(second).toEqual({ duplicate: true });
			expect(s.listJobsForPr(42, 9)).toHaveLength(1);
			expect(s.counts()).toMatchObject({ deliveries: 1, jobsQueued: 1 });
		} finally {
			s.close();
		}
	});

	test("a new head supersedes the active job for the same PR", () => {
		const s = store();
		try {
			const first = s.recordDelivery(delivery());
			const second = s.recordDelivery(
				delivery({
					deliveryId: "delivery-2",
					action: "synchronize",
					receivedAt: 2000,
					job: {
						installationId: 7,
						repoId: 42,
						repoFullName: "swcstudiospace/ultrathink",
						prNumber: 9,
						headSha: "9999999",
					},
				}),
			);
			const jobs = s.listJobsForPr(42, 9);
			expect(jobs).toHaveLength(2);
			expect(s.getJob(first.jobId as string)).toMatchObject({
				state: "superseded",
				terminalReason: "superseded_by_new_head",
			});
			expect(s.getJob(second.jobId as string)).toMatchObject({
				state: "queued",
				headSha: "9999999",
			});
		} finally {
			s.close();
		}
	});

	test("the same head from a second delivery returns the existing job", () => {
		const s = store();
		try {
			const first = s.recordDelivery(delivery());
			const second = s.recordDelivery(delivery({ deliveryId: "delivery-again" }));
			expect(second.jobId).toBe(first.jobId);
			expect(s.listJobsForPr(42, 9)).toHaveLength(1);
		} finally {
			s.close();
		}
	});

	test("a delivery job event lands in the same transaction as its job, once per kind", () => {
		const s = store();
		try {
			const jobEvent = {
				kind: "fix.requested",
				detail: "check_run requested_action fix_with_claude head abc1234",
			};
			const first = s.recordDelivery(delivery({ jobEvent }));
			expect(first.duplicate).toBe(false);
			expect(s.listJobEvents(first.jobId as string).map((e) => e.kind)).toEqual([
				"loop.queued",
				"fix.requested",
			]);
			const second = s.recordDelivery(delivery({ deliveryId: "delivery-again", jobEvent }));
			expect(second.jobId).toBe(first.jobId);
			expect(
				s.listJobEvents(first.jobId as string).filter((e) => e.kind === "fix.requested"),
			).toHaveLength(1);
			expect(s.listJobsForPr(42, 9)).toHaveLength(1);
		} finally {
			s.close();
		}
	});

	test("manifest state is single-use and expires", () => {
		const s = store();
		try {
			s.createManifestState("hash-1", 5000);
			expect(s.consumeManifestState("hash-1", 4000)).toBe(true);
			expect(s.consumeManifestState("hash-1", 4000)).toBe(false);
			s.createManifestState("hash-2", 5000);
			expect(s.consumeManifestState("hash-2", 5000)).toBe(false);
			expect(s.consumeManifestState("missing", 1000)).toBe(false);
		} finally {
			s.close();
		}
	});
	test("claims lease one job at a time, heartbeat extends, expiry reclaims, transitions audit", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			const claimed = s.claimNextJob("worker-a", 1000, 2000);
			expect(claimed).toMatchObject({
				id: jobId,
				state: "leased",
				leaseOwner: "worker-a",
				attempts: 1,
			});
			expect(s.claimNextJob("worker-b", 1000, 2100)).toBeNull();
			expect(s.heartbeatJob(jobId as string, "worker-b", 1000, 2200)).toBe(false);
			expect(s.heartbeatJob(jobId as string, "worker-a", 1000, 2200)).toBe(true);
			expect(s.getJob(jobId as string)?.leaseExpiresAt).toBe(3200);
			const reclaimed = s.claimNextJob("worker-a", 1000, 3201);
			expect(reclaimed).toMatchObject({ id: jobId, leaseOwner: "worker-a", attempts: 2 });
			s.transitionJob(jobId as string, "reviewing", {
				now: 3300,
				eventKind: "ingestion.verified",
				eventDetail: "files 1",
			});
			expect(s.getJob(jobId as string)).toMatchObject({ state: "reviewing", leaseOwner: null });
			expect(s.listJobEvents(jobId as string).map((e) => e.kind)).toEqual([
				"loop.queued",
				"lease.acquired",
				"lease.acquired",
				"ingestion.verified",
			]);
		} finally {
			s.close();
		}
	});
	test("an expired dispatch or merger lease is reclaimed only by its own stage", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			const id = jobId as string;
			s.transitionJob(id, "reviewing", { now: 1500, eventKind: "t", eventDetail: "t" });
			s.claimReviewingJob("dispatch-main", 1000, 2000);
			expect(s.claimNextJob("ingestion", 1000, 9000)).toBeNull();
			expect(s.claimGateReadyJob("merge-main", 1000, 9000)).toBeNull();
			expect(s.claimReviewingJob("dispatch-main", 1000, 9000)).toMatchObject({ id, attempts: 2 });
			// Restarted holder with a different owner identity still reclaims the expired
			// same-stage lease, and an expired lease cannot be revived by heartbeat.
			expect(s.heartbeatJob(id, "dispatch-main", 1000, 10_001, s.getJob(id)?.leaseToken)).toBe(false);
			expect(s.claimReviewingJob("dispatch-restarted", 1000, 10_001)).toMatchObject({
				id,
				leaseOwner: "dispatch-restarted",
			});
			s.transitionJob(id, "gate_ready", { now: 9100, eventKind: "t", eventDetail: "t" });
			expect(s.claimGateReadyJob("merge-main", 1000, 9200)).toMatchObject({ id, attempts: 1 });
			expect(s.claimNextJob("ingestion", 1000, 20_000)).toBeNull();
			expect(s.claimReviewingJob("dispatch-main", 1000, 20_000)).toBeNull();
		} finally {
			s.close();
		}
	});

	test("a held job is not claimed before it is due", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			s.transitionJob(jobId as string, "queued", {
				now: 1500,
				heldUntil: 5000,
				eventKind: "ingestion.retryable",
				eventDetail: "503",
			});
			expect(s.claimNextJob("ingestion", 1000, 4999)).toBeNull();
			expect(s.claimNextJob("ingestion", 1000, 5000)).toMatchObject({
				id: jobId,
				heldUntil: null,
			});
		} finally {
			s.close();
		}
	});

	test("awaiting_ci jobs requeue to reviewing for their head only", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			s.transitionJob(jobId as string, "awaiting_ci", {
				now: 1500,
				eventKind: "review.completed",
				eventDetail: "awaiting CI",
			});
			expect(s.requeueAwaitingCi("9999999", 1600)).toBe(0);
			expect(s.requeueAwaitingCi("abc1234", 1600)).toBe(1);
			expect(s.getJob(jobId as string)?.state).toBe("reviewing");
			expect(s.requeueAwaitingCi("abc1234", 1700)).toBe(0);
		} finally {
			s.close();
		}
	});

	test("a reclaimed lease gets a new fencing token and fences the stale holder", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			const id = jobId as string;
			const first = s.claimNextJob("worker-a", 1000, 2000);
			expect(first?.leaseToken).toBeTruthy();
			const reclaimed = s.claimNextJob("worker-a", 1000, 3001);
			expect(reclaimed?.leaseToken).toBeTruthy();
			expect(reclaimed?.leaseToken).not.toBe(first?.leaseToken);
			expect(s.heartbeatJob(id, "worker-a", 1000, 3100, first?.leaseToken)).toBe(false);
			expect(
				s.transitionJobIf(
					id,
					{ state: "leased", leaseOwner: "worker-a", leaseToken: first?.leaseToken, now: 3100 },
					"reviewing",
					{ now: 3100, eventKind: "t", eventDetail: "t" },
				),
			).toBe(false);
			expect(
				s.transitionJobIf(
					id,
					{ state: "leased", leaseOwner: "worker-a", leaseToken: reclaimed?.leaseToken, now: 99999 },
					"reviewing",
					{ now: 99999, eventKind: "t", eventDetail: "t" },
				),
			).toBe(false);
			expect(s.heartbeatJob(id, "worker-a", 1000, 3100, reclaimed?.leaseToken)).toBe(true);
		} finally {
			s.close();
		}
	});

	test("an explicit null lease token and an expired owner-only lease are fenced", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			const id = jobId as string;
			const claimed = s.claimNextJob("worker-a", 1000, 2000);
			expect(s.heartbeatJob(id, "worker-a", 1000, 2100, null)).toBe(false);
			expect(
				s.transitionJobIf(
					id,
					{ state: "leased", leaseOwner: "worker-a", leaseToken: null, now: 2100 },
					"reviewing",
					{ now: 2100, eventKind: "t", eventDetail: "t" },
				),
			).toBe(false);
			expect(
				s.transitionJobIf(
					id,
					{ state: "leased", leaseOwner: "worker-a", now: 3001 },
					"reviewing",
					{ now: 3001, eventKind: "t", eventDetail: "t" },
				),
			).toBe(false);
			expect(s.getJob(id)?.leaseToken).toBe(claimed?.leaseToken);
			expect(s.getJob(id)?.state).toBe("leased");
		} finally {
			s.close();
		}
	});

	test("gate-ready claims fence merger transitions by lease owner", () => {
		const s = store();
		try {
			const { jobId } = s.recordDelivery(delivery());
			s.transitionJob(jobId as string, "gate_ready", {
				now: 1500,
				eventKind: "review.completed",
				eventDetail: "score 5.00",
			});
			const claimed = s.claimGateReadyJob("merge-main", 1000, 2000);
			expect(claimed).toMatchObject({ id: jobId, state: "leased", leaseOwner: "merge-main" });
			expect(
				s.transitionJobIf(
					jobId as string,
					{ state: "leased", leaseOwner: "other-owner" },
					"merging",
					{ now: 2100, eventKind: "merge.automerge_armed", eventDetail: "method SQUASH" },
				),
			).toBe(false);
			expect(s.getJob(jobId as string)?.state).toBe("leased");
			expect(
				s.transitionJobIf(
					jobId as string,
					{ state: "leased", leaseOwner: "merge-main" },
					"merging",
					{ now: 2200, eventKind: "merge.automerge_armed", eventDetail: "method SQUASH" },
				),
			).toBe(true);
			expect(s.listJobsByState("merging").map((job) => job.id)).toEqual([jobId as string]);
			expect(
				s.transitionJobIf(jobId as string, { state: "leased" }, "merged", {
					now: 2300,
					eventKind: "merge.completed",
					eventDetail: "merged",
				}),
			).toBe(false);
		} finally {
			s.close();
		}
	});
});
