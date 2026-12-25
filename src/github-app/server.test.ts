// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { createHmac, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	createGithubDispatch,
	createHostFetch,
	createWebhookHandler,
	factsFromPayload,
} from "./server.ts";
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

/** A GitHub API stand-in whose PR 7 has its head in `headRepo` (null: a deleted fork). */
function fakeGithub(headRepo: string | null) {
	const dispatched: string[] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		if (url.endsWith("/pulls/7")) {
			const repo = headRepo === null ? null : { full_name: headRepo };
			return Response.json({ head: { ref: "feat/x", sha: "abc", repo } });
		}
		dispatched.push(`${init?.method} ${url}`);
		return new Response(null, { status: 204 });
	}) as typeof globalThis.fetch;
	return { dispatched, fetch };
}

const opened = JSON.stringify({
	action: "opened",
	repository: { full_name: "acme/app" },
	pull_request: { number: 7, head: { sha: "abc", ref: "feat/x" } },
});
const fixCommand = JSON.stringify({
	action: "created",
	repository: { full_name: "acme/app" },
	issue: { number: 7, pull_request: { url: "https://api.github.com/repos/acme/app/pulls/7" } },
	comment: { body: "/fix-with-Muse", author_association: "MEMBER" },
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

	test("a failing dispatch is 502 so GitHub can redeliver, and is logged without secrets", async () => {
		const lines: string[] = [];
		const failing = createWebhookHandler({
			secret: SECRET,
			log: (line) => lines.push(line),
			dispatch: async () => {
				throw new Error(`workflow dispatch failed (HTTP 403) ghs_${"A".repeat(36)}`);
			},
		});
		expect((await failing(post(opened, "pull_request"))).status).toBe(502);
		expect(lines).toEqual([
			expect.stringMatching(/acme\/app#7: workflow dispatch failed \(HTTP 403\)/),
		]);
		expect(lines[0]).not.toContain("ghs_");
	});

	test("an unsigned body is refused before it is parsed", async () => {
		const response = await handler([])(post("not json", "pull_request", sign("other")));
		expect(response.status).toBe(401);
	});

	test("a fork pull request is never dispatched, from a delivery or a fix command", async () => {
		for (const headRepo of ["mallory/app", null]) {
			const github = fakeGithub(headRepo);
			const handle = createWebhookHandler({
				secret: SECRET,
				dispatch: createGithubDispatch({ token: async () => "t", fetch: github.fetch }),
			});
			for (const [body, event] of [
				[opened, "pull_request"],
				[fixCommand, "issue_comment"],
			] as const) {
				const response = await handle(post(body, event));
				expect(response.status).toBe(200);
				expect(response.body).toContain("fork");
			}
			expect(github.dispatched).toEqual([]);
		}
	});

	test("a lookup that names no head is a failed dispatch, not a fork", async () => {
		const handle = createWebhookHandler({
			secret: SECRET,
			log: () => {
				// reason: the failure line is asserted elsewhere
			},
			dispatch: createGithubDispatch({
				token: async () => "t",
				fetch: (async () => Response.json({ head: {} })) as unknown as typeof fetch,
			}),
		});
		expect((await handle(post(opened, "pull_request"))).status).toBe(502);
	});

	test("the signature is verified over the received bytes, valid UTF-8 or not", async () => {
		const body = Buffer.concat([Buffer.from('{"zen":"'), Buffer.from([0xff]), Buffer.from('"}')]);
		const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
		const response = await createHostFetch(handler([]))(
			new Request("http://host/webhooks/github", {
				method: "POST",
				headers: { "x-hub-signature-256": signature, "x-github-event": "ping" },
				body,
			}),
		);
		expect(response.status).toBe(200);
	});

	test("a same-repository pull request is dispatched once per delivery, whatever the name's case", async () => {
		const github = fakeGithub("Acme/App");
		const handle = createWebhookHandler({
			secret: SECRET,
			dispatch: createGithubDispatch({ token: async () => "t", fetch: github.fetch }),
		});
		expect((await handle(post(fixCommand, "issue_comment"))).status).toBe(202);
		expect(github.dispatched).toEqual([
			"POST https://api.github.com/repos/acme/app/actions/workflows/muse-review.yml/dispatches",
		]);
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

describe("createHostFetch", () => {
	const delivery = (body: ReadableStream | string, signature?: string) =>
		new Request("http://host/webhooks/github", {
			method: "POST",
			headers: signature ? { "x-hub-signature-256": signature } : {},
			body,
		});
	const echo = async (request: { body: string | Buffer }) => ({
		status: 200,
		body: String(request.body),
	});

	test("an unsigned delivery is answered without reading its body", async () => {
		const request = delivery("unread");
		const response = await createHostFetch(echo)(request);
		expect(await response.text()).toBe("");
		expect(request.bodyUsed).toBe(false);
	});

	test("a body over the cap is refused and its upload cancelled", async () => {
		let cancelled = false;
		const endless = new ReadableStream({
			pull: (controller) => controller.enqueue(new Uint8Array(8)),
			cancel: () => {
				cancelled = true;
			},
		});
		const host = createHostFetch(echo, { body: 10, buffered: 100 });
		expect((await host(delivery(endless, "sha256=x"))).status).toBe(413);
		expect(cancelled).toBe(true);
	});

	test("a body still arriving at its deadline is dropped", async () => {
		const stalled = new ReadableStream({
			pull: () => Promise.withResolvers<never>().promise, // no byte ever arrives
		});
		const host = createHostFetch(echo, { deadline: 50 });
		expect((await host(delivery(stalled, "sha256=x"))).status).toBe(503);
	});

	test("past the total held, the oldest slow body is dropped and a new delivery is served", async () => {
		const host = createHostFetch(echo, { body: 8, buffered: 10 });
		// With no read-ahead, the second pull means the host took the first chunk and wants more.
		const taken = Promise.withResolvers<void>();
		let pulls = 0;
		const slow = new ReadableStream(
			{
				async pull(controller) {
					if (pulls++ === 0) return controller.enqueue(new Uint8Array(8));
					taken.resolve();
					await Promise.withResolvers<never>().promise; // no more bytes ever arrive
				},
			},
			{ highWaterMark: 0 },
		);
		const first = host(delivery(slow, "sha256=x"));
		await taken.promise;
		expect((await host(delivery("abc", "sha256=x"))).status).toBe(200);
		expect((await first).status).toBe(503);
		// Nothing of either is still counted.
		expect((await host(delivery("abcdefgh", "sha256=x"))).status).toBe(200);
	});
});

describe("createGithubDispatch", () => {
	test("posts the dispatch with the head the API lookup reports, not the delivery's", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const dispatch = createGithubDispatch({
			token: async () => "fixture-installation-token",
			ref: "main",
			fetch: (async (url: string, init?: RequestInit) => {
				calls.push({ url, init });
				return url.endsWith("/pulls/7")
					? Response.json({
							head: { ref: "feat/current", sha: "def", repo: { full_name: "acme/app" } },
						})
					: new Response(null, { status: 204 });
			}) as typeof fetch,
		});
		await dispatch({ owner: "acme", repo: "app", prNumber: 7, headSha: "abc", headRef: "feat/x" });
		expect(calls).toHaveLength(2);
		expect(calls[1]?.url).toBe(
			"https://api.github.com/repos/acme/app/actions/workflows/muse-review.yml/dispatches",
		);
		expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
			ref: "main",
			inputs: { pr_number: "7", head_ref: "feat/current", head_sha: "def" },
		});
	});
});

/** The host's status line for a raw request, so its body is declared or chunked exactly as written. */
async function statusLine(port: number, head: string, body: Uint8Array = new Uint8Array()) {
	const { promise, resolve } = Promise.withResolvers<string>();
	const request = Buffer.concat([
		Buffer.from(`POST /webhooks/github HTTP/1.1\r\nHost: localhost\r\n${head}\r\n\r\n`),
		body,
	]);
	let sent = 0;
	const send = (socket: { write(data: Uint8Array): number }) => {
		sent += Math.max(0, socket.write(request.subarray(sent)));
	};
	await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			open: send,
			drain: send,
			data: (socket, data) => {
				resolve(data.toString().split("\r\n")[0] ?? "");
				socket.end();
			},
			close: () => resolve(""),
		},
	});
	return promise;
}

describe("webhook host", () => {
	test("refuses a body over 25 MB, declared or chunked, and still serves a signed delivery", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const entry = join(import.meta.dir, "server.ts");
		const host = Bun.spawn([process.execPath, "--no-env-file", entry], {
			env: {
				PATH: process.env.PATH,
				PORT: "0",
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
				GITHUB_APP_WEBHOOK_SECRET: SECRET,
			},
			stdout: "pipe",
			stderr: "inherit",
		});
		try {
			const reader = host.stdout.getReader();
			const decoder = new TextDecoder();
			let printed = "";
			while (!/listening on :\d+\n/.test(printed)) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`the host exited before listening: ${printed}`);
				printed += decoder.decode(value);
			}
			const port = Number(/listening on :(\d+)/.exec(printed)?.[1]);

			const cap = 25 * 1024 * 1024;
			expect(await statusLine(port, `Content-Length: ${cap + 1}`)).toContain("413");
			// One chunk of exactly the cap, then one byte more.
			const chunked = Buffer.concat([
				Buffer.from(`${cap.toString(16)}\r\n`),
				new Uint8Array(cap),
				Buffer.from("\r\n1\r\ny\r\n0\r\n\r\n"),
			]);
			const signed = `Transfer-Encoding: chunked\r\nX-Hub-Signature-256: ${sign("")}`;
			expect(await statusLine(port, signed, chunked)).toContain("413");

			const body = JSON.stringify({ zen: "ping" });
			const response = await fetch(`http://127.0.0.1:${port}/webhooks/github`, {
				method: "POST",
				headers: { "x-hub-signature-256": sign(body), "x-github-event": "ping" },
				body,
			});
			expect(response.status).toBe(200);
		} finally {
			host.kill();
			await host.exited;
		}
	}, 30_000);
});
