// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { Database } from "bun:sqlite";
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
			s.transitionJob(id, "gate_ready", { now: 9100, eventKind: "t", eventDetail: "t" });
			expect(s.claimGateReadyJob("merge-main", 1000, 9200)).toMatchObject({ id, attempts: 1 });
			expect(s.claimNextJob("ingestion", 1000, 20_000)).toBeNull();
			expect(s.claimReviewingJob("dispatch-main", 1000, 20_000)).toBeNull();
		} finally {
			s.close();
		}
	});

	test("opening an old database while another process migrates it succeeds", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "review-store-")), "review.db");
		openReviewStore(path).close();
		const old = new Database(path);
		old.exec("ALTER TABLE review_jobs DROP COLUMN held_until");
		old.exec("ALTER TABLE review_jobs DROP COLUMN attempt_stage");
		old.close();
		// openReviewStore blocks this thread, so the competing migration needs its own process,
		// which holds the write lock for a real delay while this one is already waiting on it.
		const other = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const { Database } = require("bun:sqlite");
				const db = new Database(process.env.DB_PATH);
				db.exec("BEGIN IMMEDIATE");
				db.exec("ALTER TABLE review_jobs ADD COLUMN held_until INTEGER");
				db.exec("ALTER TABLE review_jobs ADD COLUMN attempt_stage TEXT");
				process.stdout.write("locked");
				setTimeout(() => db.exec("COMMIT"), 500);`,
			],
			{ env: { ...process.env, DB_PATH: path }, stdout: "pipe" },
		);
		await other.stdout.getReader().read();
		openReviewStore(path).close();
		expect(await other.exited).toBe(0);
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

describe("lease fencing", () => {
	test("a holder whose job was reclaimed under the same owner name can no longer act", () => {
		const s = store();
		try {
			const { jobId } = s.enqueueJob(
				{
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "abc1234",
				},
				100,
				"test",
			);
			s.transitionJob(jobId, "reviewing", { now: 110, eventKind: "t", eventDetail: "t" });
			const stale = s.claimReviewingJob("dispatch-main", 10, 200);
			const fresh = s.claimReviewingJob("dispatch-main", 10, 300);
			expect(s.heartbeatJob(jobId, "dispatch-main", 10, 301, stale?.attempts)).toBe(false);
			expect(
				s.transitionJobIf(
					jobId,
					{ state: "leased", leaseOwner: "dispatch-main", attempts: stale?.attempts },
					"reviewing",
					{ now: 302, eventKind: "t", eventDetail: "t" },
				),
			).toBe(false);
			expect(s.heartbeatJob(jobId, "dispatch-main", 10, 303, fresh?.attempts)).toBe(true);
		} finally {
			s.close();
		}
	});
});
