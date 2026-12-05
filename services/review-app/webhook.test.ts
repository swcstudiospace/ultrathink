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
