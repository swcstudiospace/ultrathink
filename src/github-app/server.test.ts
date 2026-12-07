// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createGithubDispatch, createWebhookHandler, factsFromPayload } from "./server.ts";
import type { ReviewTarget } from "./webhook.ts";

/** Fixture-only secret: never a real credential, never leaves the test. */
const SECRET = "fixture-webhook-secret";

const sign = (body: string): string =>
	`sha256=${createHmac("sha256", SECRET).update(Buffer.from(body, "utf8")).digest("hex")}`;

function handler(dispatched: ReviewTarget[]) {
	return createWebhookHandler({
		secret: SECRET,
		dispatch: async (target) => {
			dispatched.push(target);
		},
	});
}

const post = (body: string, event: string, signature?: string) => ({
	method: "POST",
	path: "/webhooks/github",
	headers: { "x-hub-signature-256": signature ?? sign(body), "x-github-event": event },
	body,
});

describe("createWebhookHandler", () => {
	test("healthz answers without a signature", async () => {
		const response = await handler([])({ method: "GET", path: "/healthz", headers: {}, body: "" });
		expect(response.status).toBe(200);
	});

	test("a signed PR delivery dispatches the review for its target", async () => {
		const dispatched: ReviewTarget[] = [];
		const body = JSON.stringify({
			action: "opened",
			repository: { full_name: "acme/app" },
			pull_request: { number: 7, head: { sha: "abc", ref: "feat/x" } },
		});
		const response = await handler(dispatched)(post(body, "pull_request"));
		expect(response.status).toBe(202);
		expect(dispatched).toEqual([
			{ owner: "acme", repo: "app", prNumber: 7, headSha: "abc", headRef: "feat/x" },
		]);
	});

	test("a bad signature is 401 and dispatches nothing", async () => {
		const dispatched: ReviewTarget[] = [];
		const body = JSON.stringify({ action: "opened", repository: { full_name: "acme/app" } });
		const response = await handler(dispatched)(post(body, "pull_request", sign("other")));
		expect(response.status).toBe(401);
		expect(dispatched).toEqual([]);
	});

	test("a signed non-trigger delivery is 200 with no dispatch", async () => {
		const dispatched: ReviewTarget[] = [];
		const body = JSON.stringify({ action: "closed", repository: { full_name: "acme/app" } });
		const response = await handler(dispatched)(post(body, "pull_request"));
		expect(response.status).toBe(200);
		expect(dispatched).toEqual([]);
	});

	test("a failing dispatch is 502 so GitHub can redeliver", async () => {
		const failing = createWebhookHandler({
			secret: SECRET,
			dispatch: async () => {
				throw new Error("boom");
			},
		});
		const body = JSON.stringify({
			action: "opened",
			repository: { full_name: "acme/app" },
			pull_request: { number: 7, head: { sha: "abc", ref: "feat/x" } },
		});
		expect((await failing(post(body, "pull_request"))).status).toBe(502);
	});

	test("an unconfigured host refuses deliveries", async () => {
		const bare = createWebhookHandler({ secret: undefined, dispatch: async () => undefined });
		const body = JSON.stringify({ action: "opened" });
		expect((await bare(post(body, "pull_request"))).status).toBe(503);
	});
});

describe("factsFromPayload", () => {
	test("extracts the requested_action identifier and comment facts", () => {
		expect(
			factsFromPayload({
				action: "requested_action",
				requested_action: { identifier: "fix-with-muse" },
			}),
		).toEqual({
			action: "requested_action",
			requestedActionId: "fix-with-muse",
			comment: undefined,
		});
		expect(
			factsFromPayload({
				action: "created",
				comment: { body: "/fix-with-Muse", author_association: "MEMBER" },
				issue: { pull_request: { url: "x" } },
			}).comment,
		).toEqual({ body: "/fix-with-Muse", authorAssociation: "MEMBER", isPullRequest: true });
	});
});

describe("createGithubDispatch", () => {
	test("posts the dispatch for the target repo and workflow with the target inputs", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const dispatch = createGithubDispatch({
			token: async () => "fixture-installation-token",
			ref: "main",
			fetch: (async (url: string, init?: RequestInit) => {
				calls.push({ url, init });
				return new Response(null, { status: 204 });
			}) as typeof fetch,
		});
		await dispatch({ owner: "acme", repo: "app", prNumber: 7, headSha: "abc", headRef: "feat/x" });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(
			"https://api.github.com/repos/acme/app/actions/workflows/muse-review.yml/dispatches",
		);
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
			ref: "main",
			inputs: { pr_number: "7", head_ref: "feat/x" },
		});
	});
});
