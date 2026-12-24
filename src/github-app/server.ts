// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Ultrathink GitHub App host (ADR-0020 decoupled auth). A thin HTTP shell
 * around the pure webhook surface: it verifies each delivery, routes it, and
 * when a review of a same-repository pull request is triggered it dispatches
 * muse-review.yml with an App installation token. The App identity never
 * reviews anything itself, and no
 * Muse token passes through a dispatch (workflow inputs are visible in the
 * Actions UI) — the review job reads the Muse OAuth from its own secrets /
 * the host store on the runner side. Enrolling the App (creating it, storing
 * its key, installing it on repos) is an org-owner action; this host only
 * consumes the env it is given and fails closed without it.
 */
import { redactSecrets } from "../redact.ts";
import {
	InstallationTokenCache,
	requestInstallationToken,
	resolveAppConfig,
} from "./installation-token.ts";
import {
	buildWorkflowDispatch,
	extractReviewTarget,
	routeWebhookEvent,
	verifyWebhookSignature,
	type ReviewTarget,
} from "./webhook.ts";

/** Env naming the webhook HMAC secret on the host. */
const WEBHOOK_SECRET_ENV = "GITHUB_APP_WEBHOOK_SECRET";
/** Env override for the ref workflow_dispatch runs from (default: main). */
const DISPATCH_REF_ENV = "ULTRATHINK_APP_DISPATCH_REF";
/** GitHub caps a webhook payload at 25 MB; a larger body is refused unread. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;
/** Body bytes held across all deliveries not yet answered; past it a delivery is refused. */
const MAX_BUFFERED_BYTES = 4 * MAX_BODY_BYTES;

export interface WebhookHttpRequest {
	method: string;
	path: string;
	headers: Record<string, string | undefined>;
	body: string;
}

export interface WebhookHttpResponse {
	status: number;
	body: string;
}

export interface WebhookHandlerDeps {
	secret: string | undefined;
	/** Performs the workflow_dispatch for a routed target, or returns why it will not. Injected for tests. */
	dispatch: (target: ReviewTarget) => Promise<string | void>;
	/** Receives one redacted line per failed dispatch; `console.error` by default. */
	log?: (line: string) => void;
}

/** Facts the router needs from a delivery payload, kept header-independent. */
export function factsFromPayload(payload: unknown): {
	action?: string;
	requestedActionId?: string;
	comment?: { body?: string | null; authorAssociation?: string | null; isPullRequest?: boolean };
} {
	const root = (payload ?? {}) as Record<string, unknown>;
	const action = typeof root.action === "string" ? root.action : undefined;
	const requested = root.requested_action as { identifier?: unknown } | undefined;
	const comment = root.comment as { body?: unknown; author_association?: unknown } | undefined;
	const issue = root.issue as { pull_request?: unknown } | undefined;
	return {
		action,
		requestedActionId: typeof requested?.identifier === "string" ? requested.identifier : undefined,
		comment: comment
			? {
					body: typeof comment.body === "string" ? comment.body : null,
					authorAssociation:
						typeof comment.author_association === "string" ? comment.author_association : null,
					isPullRequest: issue?.pull_request !== undefined,
				}
			: undefined,
	};
}

/**
 * The request handler, transport-free so tests drive it without a socket.
 * Unverifiable deliveries get 401 without being parsed and never dispatch;
 * routed non-triggers, and targets the dispatch refuses, get 200 with the
 * reason; a dispatch reports 202, or 502 with a logged line when it failed (the
 * delivery can then be redelivered by GitHub).
 */
export function createWebhookHandler(
	deps: WebhookHandlerDeps,
): (request: WebhookHttpRequest) => Promise<WebhookHttpResponse> {
	return async (request) => {
		if (request.path === "/healthz") return { status: 200, body: "ok" };
		if (request.method !== "POST" || request.path !== "/webhooks/github") {
			return { status: 404, body: "not found" };
		}
		if (!deps.secret) return { status: 503, body: "webhook secret not configured" };
		const signature = request.headers["x-hub-signature-256"];
		if (!verifyWebhookSignature({ rawBody: request.body, signature, secret: deps.secret })) {
			return { status: 401, body: "invalid signature" };
		}
		let payload: unknown;
		try {
			payload = JSON.parse(request.body);
		} catch {
			return { status: 400, body: "invalid json" };
		}
		const decision = routeWebhookEvent({
			event: request.headers["x-github-event"],
			...factsFromPayload(payload),
		});
		if (!decision.triggerReview) return { status: 200, body: decision.reason };
		const target = extractReviewTarget(payload);
		if (!target) return { status: 422, body: "trigger carried no review target" };
		try {
			const refused = await deps.dispatch(target);
			if (refused) return { status: 200, body: refused };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			(deps.log ?? console.error)(
				redactSecrets(
					`github-app host: dispatch failed for ${target.owner}/${target.repo}#${target.prNumber}: ${message}`,
				),
			);
			return { status: 502, body: "dispatch failed" };
		}
		return { status: 202, body: decision.reason };
	};
}

/**
 * Dispatches the review workflow for a target with an installation token, for
 * same-repository pull requests only: muse-review.yml checks out the PR head
 * next to its secrets, and its own fork guard covers only `pull_request` runs.
 * The inputs name the head the API lookup reports, not the delivery's snapshot.
 * Resolves with the reason when the pull request is from a fork.
 */
export function createGithubDispatch(input: {
	token: () => Promise<string>;
	fetch?: typeof fetch;
	ref?: string;
}): (target: ReviewTarget) => Promise<string | void> {
	const doFetch = input.fetch ?? fetch;
	const ref = input.ref ?? "main";
	return async (target): Promise<string | void> => {
		const repository = `${target.owner}/${target.repo}`;
		const headers = {
			authorization: `Bearer ${await input.token()}`,
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
		};
		// Asked of the API: an issue_comment delivery does not say which repository the head is in.
		const lookup = await doFetch(
			`https://api.github.com/repos/${repository}/pulls/${target.prNumber}`,
			{ headers },
		);
		if (!lookup.ok) throw new Error(`pull request lookup failed (HTTP ${lookup.status})`);
		const pull = (await lookup.json()) as {
			head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
		};
		const headRepo = pull.head?.repo?.full_name;
		// GitHub owner and repository names are case-insensitive.
		if (typeof headRepo !== "string" || headRepo.toLowerCase() !== repository.toLowerCase()) {
			return `ignored fork pull request #${target.prNumber}: only same-repository branches are reviewed`;
		}
		const { ref: headRef, sha: headSha } = pull.head ?? {};
		if (typeof headRef !== "string" || typeof headSha !== "string") {
			throw new Error("pull request lookup named no head branch");
		}
		const dispatch = buildWorkflowDispatch({ ...target, headRef, headSha });
		const response = await doFetch(
			`https://api.github.com/repos/${repository}/actions/workflows/${dispatch.workflow}/dispatches`,
			{
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({ ref, inputs: dispatch.inputs }),
			},
		);
		if (!response.ok) throw new Error(`workflow dispatch failed (HTTP ${response.status})`);
	};
}

/**
 * The host's `fetch`: reads a delivery's body under the per-delivery and total caps, then runs the handler.
 * A request without a signature is answered unread.
 */
export function createHostFetch(
	handler: (request: WebhookHttpRequest) => Promise<WebhookHttpResponse>,
	limits = { body: MAX_BODY_BYTES, buffered: MAX_BUFFERED_BYTES },
): (request: Request) => Promise<Response> {
	let buffered = 0;
	return async (request) => {
		const signature = request.headers.get("x-hub-signature-256") ?? undefined;
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			// Bun 1.2 holds only a declared Content-Length to maxRequestBodySize, so a chunked body is counted here.
			for await (const chunk of (signature && request.body) || []) {
				size += chunk.byteLength;
				buffered += chunk.byteLength;
				if (size > limits.body) return new Response("payload too large", { status: 413 });
				if (buffered > limits.buffered) return new Response("busy", { status: 503 });
				chunks.push(chunk);
			}
			const result = await handler({
				method: request.method,
				path: new URL(request.url).pathname,
				headers: {
					"x-hub-signature-256": signature,
					"x-github-event": request.headers.get("x-github-event") ?? undefined,
				},
				body: Buffer.concat(chunks).toString("utf8"),
			});
			return new Response(result.body, { status: result.status });
		} finally {
			buffered -= size;
		}
	};
}

async function main(): Promise<void> {
	const env = process.env;
	const config = resolveAppConfig(env);
	const secret = env[WEBHOOK_SECRET_ENV];
	if (!config || !secret) {
		console.error(
			"github-app host: not configured (App id, private key, installation id and webhook secret env are required); refusing to start",
		);
		process.exit(2);
	}
	const cache = new InstallationTokenCache(() => requestInstallationToken({ config }));
	const handler = createWebhookHandler({
		secret,
		dispatch: createGithubDispatch({
			token: () => cache.get(),
			ref: env[DISPATCH_REF_ENV] ?? "main",
		}),
	});
	const port = Number(env.PORT ?? 8787);
	const server = Bun.serve({
		port,
		maxRequestBodySize: MAX_BODY_BYTES,
		fetch: createHostFetch(handler),
	});
	console.log(`github-app host: listening on :${server.port}`);
}

if (import.meta.main) {
	await main();
}
