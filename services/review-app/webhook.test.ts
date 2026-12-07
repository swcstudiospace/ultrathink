// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewConfig } from "./config.ts";
import { openReviewStore, type ReviewStore } from "./store.ts";
import { handleWebhook, verifyWebhookSignature } from "./webhook.ts";

const SECRET = "webhook-secret-fixture";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "review-webhook-"));
	const store = openReviewStore(join(dir, "review.sqlite"));
	const config = loadReviewConfig({
		ULTRATHINK_REVIEW_STATE_DIR: dir,
		ULTRATHINK_REVIEW_MODE: "shadow",
		GITHUB_APP_ID: "12345",
	});
	// The secret comes from a file in production; tests inject the loaded value directly.
	return { store, config: { ...config, webhookSecret: SECRET } };
}

function signature(body: string): string {
	return `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
}

function request(
	body: string,
	opts: { event?: string; delivery?: string; signature?: string; contentType?: string } = {},
): Request {
	return new Request("http://127.0.0.1:8796/github/webhook", {
		method: "POST",
		headers: {
			"content-type": opts.contentType ?? "application/json",
			"x-github-event": opts.event ?? "pull_request",
			"x-github-delivery": opts.delivery ?? "delivery-1",
			"x-hub-signature-256": opts.signature ?? signature(body),
		},
		body,
	});
}

function seedInstallation(store: ReviewStore): void {
	store.upsertInstallation({
		id: 7,
		accountLogin: "swcstudiospace",
		accountType: "Organization",
		status: "active",
		permissions: { checks: "write" },
		now: 1,
	});
}

function prPayload(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		action: "opened",
		installation: { id: 7 },
		repository: { id: 42, full_name: "swcstudiospace/ultrathink" },
		pull_request: {
			number: 9,
			draft: false,
			head: { sha: "abc1234" },
			base: { sha: "def4567" },
		},
		...overrides,
	});
}

describe("verifyWebhookSignature", () => {
	test("accepts the HMAC of the exact bytes and rejects everything else", () => {
		const body = new TextEncoder().encode('{"a":1}');
		expect(verifyWebhookSignature(SECRET, body, signature('{"a":1}'))).toBe(true);
		expect(verifyWebhookSignature(SECRET, body, signature('{"a":2}'))).toBe(false);
		expect(verifyWebhookSignature(SECRET, body, "sha1=abc")).toBe(false);
		expect(verifyWebhookSignature(SECRET, body, null)).toBe(false);
	});
});

describe("handleWebhook", () => {
	test("a bad signature is a 401 and stores nothing", async () => {
		const { store, config } = fixture();
		try {
			const response = await handleWebhook(
				request(prPayload(), { signature: `sha256=${"0".repeat(64)}` }),
				{
					config,
					store,
				},
			);
			expect(response.status).toBe(401);
			expect(store.counts().deliveries).toBe(0);
		} finally {
			store.close();
		}
	});

	test("a signed pull_request delivery queues one job; its redelivery is a 200 duplicate", async () => {
		const { store, config } = fixture();
		try {
			seedInstallation(store);
			const first = await handleWebhook(request(prPayload()), { config, store, now: () => 1000 });
			expect(first.status).toBe(202);
			const body = (await first.json()) as { status: string; jobId?: string };
			expect(body.status).toBe("accepted");
			expect(body.jobId).toBeDefined();
			const second = await handleWebhook(request(prPayload()), { config, store, now: () => 1001 });
			expect(second.status).toBe(200);
			expect(store.listJobsForPr(42, 9)).toHaveLength(1);
			expect(store.getJob(body.jobId as string)).toMatchObject({
				state: "queued",
				headSha: "abc1234",
			});
		} finally {
			store.close();
		}
	});

	test("an unknown installation records the delivery and queues nothing", async () => {
		const { store, config } = fixture();
		try {
			const response = await handleWebhook(request(prPayload()), { config, store });
			expect(response.status).toBe(202);
			expect(store.getDelivery("delivery-1")?.status).toBe("dropped_unknown_installation");
			expect(store.listJobsForPr(42, 9)).toEqual([]);
		} finally {
			store.close();
		}
	});

	test("wrong content type is a 415 and an oversize body is a 413", async () => {
		const { store, config } = fixture();
		try {
			const wrongType = await handleWebhook(request(prPayload(), { contentType: "text/plain" }), {
				config,
				store,
			});
			expect(wrongType.status).toBe(415);
			const big = "x".repeat(config.maxBodyBytes + 1);
			const oversize = await handleWebhook(request(big, { delivery: "big-1" }), { config, store });
			expect(oversize.status).toBe(413);
			expect(store.counts().deliveries).toBe(0);
		} finally {
			store.close();
		}
	});

	test("an unsupported event is recorded as ignored; installation events upsert", async () => {
		const { store, config } = fixture();
		try {
			const unsupported = await handleWebhook(
				request("{}", { event: "star", delivery: "d-star" }),
				{
					config,
					store,
				},
			);
			expect(unsupported.status).toBe(202);
			expect(store.getDelivery("d-star")?.status).toBe("ignored_unsupported");

			const created = JSON.stringify({
				action: "created",
				installation: {
					id: 7,
					account: { login: "swcstudiospace", type: "Organization" },
					permissions: { checks: "write" },
				},
				repositories: [{ id: 42, full_name: "swcstudiospace/ultrathink" }],
			});
			const installed = await handleWebhook(
				request(created, { event: "installation", delivery: "d-inst" }),
				{ config, store, now: () => 50 },
			);
			expect(installed.status).toBe(202);
			expect(store.getInstallation(7)?.status).toBe("active");
			expect(store.listInstallationRepositories(7)).toEqual([
				{ id: 42, fullName: "swcstudiospace/ultrathink" },
			]);
		} finally {
			store.close();
		}
	});

	test("mode off answers 404 even with a secret configured", async () => {
		const { store, config } = fixture();
		try {
			const response = await handleWebhook(request(prPayload()), {
				config: { ...config, mode: "off" },
				store,
			});
			expect(response.status).toBe(404);
		} finally {
			store.close();
		}
	});
});

describe("check_run requested_action fix_with_claude", () => {
	function seedScoredJob(store: ReviewStore): string {
		seedInstallation(store);
		const { jobId } = store.enqueueJob(
			{
				installationId: 7,
				repoId: 42,
				repoFullName: "swcstudiospace/ultrathink",
				prNumber: 9,
				headSha: "abc1234",
				baseSha: "def4567",
			},
			900,
			"test",
		);
		store.completeReviewJob(jobId, {
			score: 3,
			checkRunId: 9001,
			reviewId: 77,
			now: 950,
			eventDetail: "score 3.00",
		});
		return jobId;
	}

	function fixPayload(opts: {
		jobId: string;
		appId?: number;
		identifier?: string;
		headSha?: string;
		externalId?: string;
		headRepoName?: string;
		omitPullRequests?: boolean;
	}): string {
		const headSha = opts.headSha ?? "abc1234";
		return JSON.stringify({
			action: "requested_action",
			requested_action: { identifier: opts.identifier ?? "fix_with_claude" },
			installation: { id: 7 },
			repository: { id: 42, full_name: "swcstudiospace/ultrathink" },
			check_run: {
				id: 9001,
				head_sha: headSha,
				external_id: opts.externalId ?? `job:${opts.jobId}`,
				app: { id: opts.appId ?? 12345 },
				...(opts.omitPullRequests
					? { pull_requests: [] }
					: {
							pull_requests: [
								{
									number: 9,
									head: {
										sha: headSha,
										repo: { full_name: opts.headRepoName ?? "swcstudiospace/ultrathink" },
									},
									base: { sha: "def4567", repo: { full_name: "swcstudiospace/ultrathink" } },
								},
							],
						}),
			},
		});
	}

	test("our button enqueues exactly one fix round; duplicate and repeat clicks enqueue none", async () => {
		const { store, config } = fixture();
		try {
			const jobId = seedScoredJob(store);
			const fixConfig = { ...config, mode: "fix" as const };
			const first = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-fix-1" }),
				{ config: fixConfig, store, now: () => 1000 },
			);
			expect(first.status).toBe(202);
			const body = (await first.json()) as { status: string; jobId?: string };
			expect(body.jobId).toBeDefined();
			expect(body.jobId).not.toBe(jobId);
			expect(store.getDelivery("d-fix-1")?.status).toBe("queued");
			const jobs = store.listJobsForPr(42, 9);
			expect(jobs).toHaveLength(2);
			expect(store.getJob(body.jobId as string)).toMatchObject({
				state: "queued",
				headSha: "abc1234",
				round: 1,
			});
			expect(store.getJob(jobId)?.state).toBe("superseded");
			expect(store.listJobEvents(body.jobId as string).map((e) => e.kind)).toContain(
				"fix.requested",
			);
			const duplicate = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-fix-1" }),
				{ config: fixConfig, store, now: () => 1001 },
			);
			expect(duplicate.status).toBe(200);
			expect(store.listJobsForPr(42, 9)).toHaveLength(2);
			const repeat = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-fix-2" }),
				{ config: fixConfig, store, now: () => 1002 },
			);
			expect(repeat.status).toBe(202);
			expect(store.getDelivery("d-fix-2")?.status).toBe("ignored_job_state");
			expect(store.listJobsForPr(42, 9)).toHaveLength(2);
		} finally {
			store.close();
		}
	});

	test("a foreign app id and an unknown identifier are ignored and change nothing", async () => {
		const { store, config } = fixture();
		try {
			const jobId = seedScoredJob(store);
			const fixConfig = { ...config, mode: "fix" as const };
			const foreign = await handleWebhook(
				request(fixPayload({ jobId, appId: 999 }), { event: "check_run", delivery: "d-foreign" }),
				{ config: fixConfig, store, now: () => 1000 },
			);
			expect(foreign.status).toBe(202);
			expect(store.getDelivery("d-foreign")?.status).toBe("ignored_foreign_app");
			const unknown = await handleWebhook(
				request(fixPayload({ jobId, identifier: "merge_now" }), {
					event: "check_run",
					delivery: "d-unknown",
				}),
				{ config: fixConfig, store, now: () => 1001 },
			);
			expect(unknown.status).toBe(202);
			expect(store.getDelivery("d-unknown")?.status).toBe("ignored_unknown_action");
			expect(store.listJobsForPr(42, 9)).toHaveLength(1);
			expect(store.getJob(jobId)?.state).toBe("gate_ready");
		} finally {
			store.close();
		}
	});

	test("outside fix/merge mode and without a stored job the click is ignored", async () => {
		const { store, config } = fixture();
		try {
			const jobId = seedScoredJob(store);
			const shadow = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-mode" }),
				{ config, store, now: () => 1000 },
			);
			expect(shadow.status).toBe(202);
			expect(store.getDelivery("d-mode")?.status).toBe("ignored_mode");
			const missing = await handleWebhook(
				request(fixPayload({ jobId, headSha: "deadbeef", externalId: "job:missing" }), {
					event: "check_run",
					delivery: "d-missing",
				}),
				{ config: { ...config, mode: "fix" as const }, store, now: () => 1001 },
			);
			expect(missing.status).toBe(202);
			expect(store.getDelivery("d-missing")?.status).toBe("ignored_unknown_job");
			expect(store.listJobsForPr(42, 9)).toHaveLength(1);
			expect(store.getJob(jobId)?.state).toBe("gate_ready");
		} finally {
			store.close();
		}
	});

	test("a delivery recorded without its fix.requested event recovers on redelivery", async () => {
		const { store, config } = fixture();
		try {
			const jobId = seedScoredJob(store);
			// Simulate the pre-atomic crash window: the delivery and its round-1 job landed,
			// the process died before fix.requested was appended.
			const crashed = store.recordDelivery({
				deliveryId: "d-crash",
				event: "check_run",
				action: "requested_action",
				installationId: 7,
				payloadSha256: "a".repeat(64),
				payload: fixPayload({ jobId }),
				receivedAt: 1000,
				status: "queued",
				job: {
					installationId: 7,
					repoId: 42,
					repoFullName: "swcstudiospace/ultrathink",
					prNumber: 9,
					headSha: "abc1234",
					baseSha: "def4567",
					round: 1,
				},
			});
			const enqueuedId = crashed.jobId as string;
			expect(store.listJobEvents(enqueuedId).map((e) => e.kind)).not.toContain("fix.requested");
			const redelivered = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-crash" }),
				{ config: { ...config, mode: "fix" as const }, store, now: () => 1001 },
			);
			expect(redelivered.status).toBe(200);
			expect(
				store.listJobEvents(enqueuedId).filter((e) => e.kind === "fix.requested"),
			).toHaveLength(1);
			expect(store.listJobsForPr(42, 9)).toHaveLength(2);
			const again = await handleWebhook(
				request(fixPayload({ jobId }), { event: "check_run", delivery: "d-crash" }),
				{ config: { ...config, mode: "fix" as const }, store, now: () => 1002 },
			);
			expect(again.status).toBe(200);
			expect(
				store.listJobEvents(enqueuedId).filter((e) => e.kind === "fix.requested"),
			).toHaveLength(1);
			expect(store.listJobsForPr(42, 9)).toHaveLength(2);
		} finally {
			store.close();
		}
	});

	test("absent or mismatched head.repo identity enqueues nothing", async () => {
		const { store, config } = fixture();
		try {
			const jobId = seedScoredJob(store);
			const fixConfig = { ...config, mode: "fix" as const };
			const absent = await handleWebhook(
				request(fixPayload({ jobId, omitPullRequests: true }), {
					event: "check_run",
					delivery: "d-no-head-repo",
				}),
				{ config: fixConfig, store, now: () => 1000 },
			);
			expect(absent.status).toBe(202);
			expect(store.getDelivery("d-no-head-repo")?.status).toBe("ignored_unknown_head_repo");
			const fork = await handleWebhook(
				request(fixPayload({ jobId, headRepoName: "contributor/ultrathink" }), {
					event: "check_run",
					delivery: "d-fork",
				}),
				{ config: fixConfig, store, now: () => 1001 },
			);
			expect(fork.status).toBe(202);
			expect(store.getDelivery("d-fork")?.status).toBe("ignored_fork");
			expect(store.listJobsForPr(42, 9)).toHaveLength(1);
			expect(store.getJob(jobId)?.state).toBe("gate_ready");
		} finally {
			store.close();
		}
	});
});
