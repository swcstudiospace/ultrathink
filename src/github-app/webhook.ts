// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub App webhook surface for Ultrathink.
 * Verifies the HMAC signature (fail closed, constant-time compare), then routes
 * `pull_request` opened/synchronize and `check_suite` requested to the review.
 * The review itself is the existing ship CLI entry
 * (`bun src/ship/cli.ts review --state <sessions/<id>.json>`), triggered directly
 * or through a `workflow_dispatch` that runs it; this module never reimplements review.
 * The webhook secret lives in the host environment, never in this repo.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Review workflow a `workflow_dispatch` targets. */
const REVIEW_WORKFLOW = "muse-review.yml";
/**
 * True only when `signature` is the valid HMAC-SHA256 of `rawBody` under `secret`.
 * Fail closed: a missing secret, a missing or malformed signature, or any mismatch
 * returns false. The digest compare is constant-time; length mismatch returns
 * false without throwing so no oracle leaks through exceptions.
 */
export function verifyWebhookSignature(input: {
	rawBody: string | Uint8Array;
	signature: string | null | undefined;
	secret: string | null | undefined;
}): boolean {
	const { rawBody, signature, secret } = input;
	if (!secret || !signature) return false;
	if (!signature.startsWith("sha256=")) return false;
	const hex = signature.slice("sha256=".length);
	if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) return false;
	const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
	const expected = createHmac("sha256", secret).update(body).digest();
	const actual = Buffer.from(hex, "hex");
	if (actual.length !== expected.length) return false;
	return timingSafeEqual(actual, expected);
}

/** Where a webhook decision came from: enough to point the review at the PR. */
export interface ReviewTarget {
	owner: string;
	repo: string;
	prNumber: number;
	headSha: string;
}

/** What the webhook decided: whether the review runs, and why. */
export interface WebhookRoute {
	triggerReview: boolean;
	reason: string;
}

/**
 * Routes a verified delivery to the review. Only `pull_request` opened/synchronize
 * and `check_suite` requested trigger the review; everything else (including
 * `pull_request_review` and `pull_request` closed) is acknowledged and ignored.
 */
export function routeWebhookEvent(input: {
	event: string | null | undefined;
	action?: string | null | undefined;
}): WebhookRoute {
	const event = (input.event ?? "").toLowerCase();
	const action = (input.action ?? "").toLowerCase();
	if (event === "pull_request" && (action === "opened" || action === "synchronize")) {
		return { triggerReview: true, reason: `pull_request ${action}: run the review` };
	}
	if (event === "check_suite" && action === "requested") {
		return { triggerReview: true, reason: "check_suite requested: run the review" };
	}
	return {
		triggerReview: false,
		reason: `ignored ${event || "<missing>"} ${action || "<missing>"}`,
	};
}

/** A verified delivery plus its routing: authorization first, routing second. */
export interface WebhookDecision extends WebhookRoute {
	authorized: boolean;
}

/**
 * Verifies the signature, then routes. An unverifiable delivery is unauthorized
 * and never triggers the review, whatever event it claims.
 */
export function handleWebhookRequest(input: {
	rawBody: string | Uint8Array;
	signature: string | null | undefined;
	secret: string | null | undefined;
	event: string | null | undefined;
	action?: string | null | undefined;
}): WebhookDecision {
	if (
		!verifyWebhookSignature({
			rawBody: input.rawBody,
			signature: input.signature,
			secret: input.secret,
		})
	) {
		return { authorized: false, triggerReview: false, reason: "invalid signature" };
	}
	const route = routeWebhookEvent({ event: input.event, action: input.action });
	return { authorized: true, ...route };
}

/**
 * Extracts the review target (owner/repo/pr/head) from a webhook payload.
 * Returns undefined when the payload carries no usable PR reference.
 */
export function extractReviewTarget(payload: unknown): ReviewTarget | undefined {
	const root = (payload ?? {}) as Record<string, unknown>;
	const repo = root.repository as { full_name?: unknown } | undefined;
	const checkSuite = root.check_suite as { pull_requests?: unknown } | undefined;
	const firstPr = Array.isArray(checkSuite?.pull_requests)
		? checkSuite.pull_requests[0]
		: undefined;
	const pr = (root.pull_request ?? firstPr) as
		| { number?: unknown; head?: { sha?: unknown } }
		| undefined;
	if (typeof repo?.full_name !== "string" || typeof pr?.number !== "number") return undefined;
	const [owner, name] = repo.full_name.split("/");
	if (!owner || !name) return undefined;
	const head = pr.head;
	return {
		owner,
		repo: name,
		prNumber: pr.number,
		headSha: typeof head?.sha === "string" ? head.sha : "",
	};
}

/**
 * The `workflow_dispatch` that triggers the review for a target: dispatch it
 * (for example with `gh workflow run`) and the workflow runs SHIP_REVIEW_ENTRY.
 * The local alternative is running SHIP_REVIEW_ENTRY directly.
 */
export function buildWorkflowDispatch(target: ReviewTarget): {
	workflow: string;
	inputs: { owner: string; repo: string; prNumber: string; headSha: string };
} {
	return {
		workflow: REVIEW_WORKFLOW,
		inputs: {
			owner: target.owner,
			repo: target.repo,
			prNumber: String(target.prNumber),
			headSha: target.headSha,
		},
	};
}
