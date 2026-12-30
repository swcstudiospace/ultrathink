// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NewReviewJob, openReviewStore, type RecordDeliveryInput } from "./store.ts";

/** The tables a job and a KB emission lived in before any column or table was added to them. */
const FIRST_SCHEMA = `
CREATE TABLE review_jobs (
	id TEXT PRIMARY KEY,
	installation_id INTEGER NOT NULL,
	repo_id INTEGER NOT NULL,
	repo_full_name TEXT NOT NULL,
	pr_number INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	base_sha TEXT,
	round INTEGER NOT NULL,
	state TEXT NOT NULL,
	lease_owner TEXT,
	lease_expires_at INTEGER,
	attempts INTEGER NOT NULL DEFAULT 0,
	score REAL,
	check_run_id INTEGER,
	review_id INTEGER,
	terminal_reason TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (repo_id, pr_number, head_sha, round)
);
CREATE TABLE job_events (
	job_id TEXT NOT NULL REFERENCES review_jobs(id),
	seq INTEGER NOT NULL,
	kind TEXT NOT NULL,
	detail_redacted TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (job_id, seq)
);
CREATE TABLE kb_pack_emissions (
	dedupe_key TEXT PRIMARY KEY,
	delivery_id TEXT NOT NULL,
	transport TEXT NOT NULL,
	order_ref TEXT,
	detail TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);`;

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

	describe.each([
		["work order", "claimWorkOrderEmission", "resolveWorkOrderEmission", "getWorkOrderEmission"],
		["KB pack", "claimKbPackEmission", "resolveKbPackEmission", "getKbPackEmission"],
	] as const)("%s emission clocks", (_name, claim, resolve, get) => {
		const windows = { pendingReclaimMs: 100, failedRetryMs: 200, failedGiveUpMs: 1000 };
		const key = { dedupeKey: "k", deliveryId: "d", ...windows };

		test("claiming a row again keeps the time of its first attempt, so it is given up on schedule", () => {
			const s = store();
			try {
				expect(s[claim]({ ...key, now: 1000 })).toBe(true);
				// Two emitters crash in a row; each claim is taken over once it is stale.
				expect(s[claim]({ ...key, now: 1050 })).toBe(false);
				expect(s[claim]({ ...key, now: 1100 })).toBe(true);
				expect(s[claim]({ ...key, now: 1200 })).toBe(true);
				expect(s[get]("k")).toMatchObject({ createdAt: 1000, updatedAt: 1200 });
				s[resolve]("k", { transport: "failed", now: 1210 });
				expect(s[claim]({ ...key, now: 1410 })).toBe(true);
				s[resolve]("k", { transport: "failed", now: 1420 });
				expect(s[claim]({ ...key, now: 2000 })).toBe(false);
			} finally {
				s.close();
			}
		});

		test("a retry in progress is not stale just because its first attempt was long ago", () => {
			const s = store();
			try {
				s[claim]({ ...key, now: 1000 });
				s[resolve]("k", { transport: "failed", now: 1010 });
				expect(s[claim]({ ...key, now: 1500 })).toBe(true);
				expect(s[claim]({ ...key, now: 1501 })).toBe(false);
				const stale = { now: 1501, reclaimMs: windows.pendingReclaimMs, limit: 5 };
				expect(s.listStalePendingEmissions(stale)).toEqual([]);
				expect(s.listStalePendingKbEmissions(stale)).toEqual([]);
				expect(s[claim]({ ...key, now: 1600 })).toBe(true);
			} finally {
				s.close();
			}
		});
	});

	describe("worker results", () => {
		const question = { phase: "review", inputDigest: "digest-1" } as const;

		/** A job claimed for dispatch, with a stored review. */
		function reviewed() {
			const s = store();
			const jobId = s.recordDelivery(delivery()).jobId as string;
			s.transitionJob(jobId, "reviewing", { now: 1500, eventKind: "t", eventDetail: "t" });
			s.claimReviewingJob("dispatch-main", 1000, 2000);
			s.saveWorkerResult(
				{ jobId, ...question },
				{ outcome: { score: 4 }, now: 2100, event: { kind: "model.invocation", detail: "{}" } },
			);
			return { s, jobId };
		}

		test("a result answers only the job, phase and input it was given for", () => {
			const { s, jobId } = reviewed();
			try {
				expect(s.getWorkerResult({ jobId, ...question })).toEqual({ score: 4 });
				expect(s.getWorkerResult({ jobId, ...question, phase: "fix" })).toBeUndefined();
				expect(s.getWorkerResult({ jobId, ...question, inputDigest: "other" })).toBeUndefined();
				expect(s.getWorkerResult({ ...question, jobId: "other" })).toBeUndefined();
				expect(s.listJobEvents(jobId).at(-1)?.kind).toBe("model.invocation");
			} finally {
				s.close();
			}
		});

		test("it outlives a retry and an expired lease, and goes when the job leaves dispatch", () => {
			const { s, jobId } = reviewed();
			try {
				s.transitionJob(jobId, "reviewing", { now: 2200, eventKind: "t", eventDetail: "t" });
				s.claimReviewingJob("dispatch-main", 1000, 2300);
				s.claimReviewingJob("dispatch-main", 1000, 9000);
				expect(s.getWorkerResult({ jobId, ...question })).toEqual({ score: 4 });
				s.completeReviewJob(jobId, { score: 4, now: 9100, eventDetail: "t", state: "awaiting_ci" });
				expect(s.getWorkerResult({ jobId, ...question })).toBeUndefined();
			} finally {
				s.close();
			}
		});

		test("a superseded job loses its result, and one that arrives late is not kept", () => {
			const { s, jobId } = reviewed();
			try {
				const next = { ...delivery().job, headSha: "9999999" } as NewReviewJob;
				s.enqueueJob(next, 3000, "test");
				expect(s.getWorkerResult({ jobId, ...question })).toBeUndefined();
				s.saveWorkerResult(
					{ jobId, ...question },
					{ outcome: {}, now: 3100, event: { kind: "model.invocation", detail: "late" } },
				);
				expect(s.getWorkerResult({ jobId, ...question })).toBeUndefined();
				expect(s.listJobEvents(jobId).at(-1)?.detail).toBe("late");
			} finally {
				s.close();
			}
		});
	});

	test("a database from before worker results opens with its rows, and works as a new one does", () => {
		const path = join(mkdtempSync(join(tmpdir(), "review-store-")), "review.db");
		const old = new Database(path);
		old.exec(FIRST_SCHEMA);
		old.exec(`
			INSERT INTO review_jobs VALUES
				('job-1', 7, 42, 'swcstudiospace/ultrathink', 9, 'abc1234', 'def4567', 0, 'leased',
				 'dispatch-main', 1000, 1, NULL, 55, NULL, NULL, 100, 200);
			INSERT INTO job_events VALUES ('job-1', 1, 'loop.queued', 'delivery', 100);
			INSERT INTO kb_pack_emissions VALUES
				('waiting', 'd1', 'failed', NULL, 'verdict comment not posted yet', 1000, 5000),
				('crashed', 'd2', 'pending', NULL, NULL, 1000, 4000);`);
		old.close();

		openReviewStore(path).close();
		const s = openReviewStore(path);
		try {
			expect(s.quickCheck()).toEqual({ ok: true });
			expect(s.getKbPackEmission("waiting")).toMatchObject({ createdAt: 1000, updatedAt: 5000 });
			const windows = { pendingReclaimMs: 600, failedRetryMs: 900, failedGiveUpMs: 10_000 };
			for (const dedupeKey of ["waiting", "crashed"]) {
				expect(s.claimKbPackEmission({ dedupeKey, deliveryId: "d", now: 6000, ...windows })).toBe(
					true,
				);
				expect(s.getKbPackEmission(dedupeKey)).toMatchObject({
					transport: "pending",
					createdAt: 1000,
					updatedAt: 6000,
				});
			}
			expect(s.claimReviewingJob("dispatch-main", 1000, 2000)).toMatchObject({
				id: "job-1",
				checkRunId: 55,
				heldUntil: null,
			});
			const question = { jobId: "job-1", phase: "review", inputDigest: "digest" } as const;
			const event = { kind: "model.invocation", detail: "{}" };
			s.saveWorkerResult(question, { outcome: { score: 5 }, now: 2100, event });
			expect(s.getWorkerResult(question)).toEqual({ score: 5 });
			s.completeReviewJob("job-1", { score: 5, now: 2200, eventDetail: "t" });
			expect(s.getWorkerResult(question)).toBeUndefined();
			expect(s.listJobEvents("job-1").map(({ kind }) => kind)).toEqual([
				"loop.queued",
				"lease.acquired",
				"model.invocation",
				"review.completed",
			]);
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
