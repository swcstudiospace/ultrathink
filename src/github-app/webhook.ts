// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub App webhook surface for Ultrathink.
 * Verifies the HMAC signature (fail closed, constant-time compare), then routes
 * `pull_request` opened/synchronize, `check_suite` requested, the Fix with
 * Muse check-run action (`check_run` requested_action) and the
 * `/fix-with-Muse` PR comment command to the review. Every route ends at the
 * same entry: a `workflow_dispatch` of muse-review.yml, which runs the CI
 * driver (`bun src/ship/muse-ci.ts`); this module never reimplements review.
 * The webhook secret lives in the host environment, never in this repo.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { MUSE_FIX_ACTION_ID } from "../ship/muse-check.ts";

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
	/** PR head branch, when the payload names it ("" when it does not). */
	headRef: string;
}

/** The PR comment command that enters the same fix loop as the check-run action. */
export const FIX_COMMENT_COMMAND = "/fix-with-Muse";

/** Author associations trusted to command a fix: the repo's own people, never the public. */
const FIX_COMMAND_ASSOCIATIONS: Readonly<Record<string, true>> = {
	OWNER: true,
	MEMBER: true,
	COLLABORATOR: true,
};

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
	/** check_run.requested_action's identifier, when the delivery carries one. */
	requestedActionId?: string | null | undefined;
	/** issue_comment facts, when the caller parsed the payload. */
	comment?: { body?: string | null; authorAssociation?: string | null; isPullRequest?: boolean };
}): WebhookRoute {
	const event = (input.event ?? "").toLowerCase();
	const action = (input.action ?? "").toLowerCase();
	if (event === "pull_request" && (action === "opened" || action === "synchronize")) {
		return { triggerReview: true, reason: `pull_request ${action}: run the review` };
	}
	if (event === "check_suite" && action === "requested") {
		return { triggerReview: true, reason: "check_suite requested: run the review" };
	}
	if (event === "check_run" && action === "requested_action") {
		if (input.requestedActionId === MUSE_FIX_ACTION_ID) {
			return {
				triggerReview: true,
				reason: "check_run requested_action fix-with-muse: run the fix loop",
			};
		}
		return {
			triggerReview: false,
			reason: `ignored check_run requested_action ${input.requestedActionId || "<missing>"}`,
		};
	}
	if (event === "issue_comment" && action === "created" && input.comment) {
		const body = (input.comment.body ?? "").trim();
		const association = (input.comment.authorAssociation ?? "").toUpperCase();
		if (
			input.comment.isPullRequest === true &&
			FIX_COMMAND_ASSOCIATIONS[association] === true &&
			(body === FIX_COMMENT_COMMAND || body.startsWith(`${FIX_COMMENT_COMMAND} `))
		) {
			return { triggerReview: true, reason: "issue_comment /fix-with-Muse: run the fix loop" };
		}
		return {
			triggerReview: false,
			reason: "ignored issue_comment (not an authorized fix command)",
		};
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
	requestedActionId?: string | null | undefined;
	comment?: { body?: string | null; authorAssociation?: string | null; isPullRequest?: boolean };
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
	const route = routeWebhookEvent({
		event: input.event,
		action: input.action,
		requestedActionId: input.requestedActionId,
		comment: input.comment,
	});
	return { authorized: true, ...route };
}

/**
 * Extracts the review target (owner/repo/pr/head) from a webhook payload.
 * Returns undefined when the payload carries no usable PR reference.
 */
export function extractReviewTarget(payload: unknown): ReviewTarget | undefined {
	const root = (payload ?? {}) as Record<string, unknown>;
	const repo = root.repository as { full_name?: unknown } | undefined;
	if (typeof repo?.full_name !== "string") return undefined;
	const [owner, name] = repo.full_name.split("/");
	if (!owner || !name) return undefined;
	const checkSuite = root.check_suite as
		| { pull_requests?: unknown; head_sha?: unknown; head_branch?: unknown }
		| undefined;
	const checkRun = root.check_run as
		| { pull_requests?: unknown; head_sha?: unknown; head_branch?: unknown }
		| undefined;
	const firstPr = (source: { pull_requests?: unknown } | undefined) =>
		Array.isArray(source?.pull_requests) ? source.pull_requests[0] : undefined;
	const issue = root.issue as { number?: unknown; pull_request?: unknown } | undefined;
	const pr = (root.pull_request ?? firstPr(checkSuite) ?? firstPr(checkRun)) as
		| { number?: unknown; head?: { sha?: unknown; ref?: unknown } }
		| undefined;
	const prNumber =
		typeof pr?.number === "number"
			? pr.number
			: issue?.pull_request && typeof issue.number === "number"
				? issue.number
				: undefined;
	if (prNumber === undefined) return undefined;
	const headSha =
		typeof pr?.head?.sha === "string"
			? pr.head.sha
			: typeof checkRun?.head_sha === "string"
				? checkRun.head_sha
				: typeof checkSuite?.head_sha === "string"
					? checkSuite.head_sha
					: "";
	const headRef =
		typeof pr?.head?.ref === "string"
			? pr.head.ref
			: typeof checkRun?.head_branch === "string"
				? checkRun.head_branch
				: typeof checkSuite?.head_branch === "string"
					? checkSuite.head_branch
					: "";
	return { owner, repo: name, prNumber, headSha, headRef };
}

/**
 * The `workflow_dispatch` that triggers the review for a target: dispatch it
 * (for example with `gh workflow run`) and the workflow runs the CI driver
 * (`bun src/ship/muse-ci.ts`), which reviews, fixes and publishes the verdict.
 */
export function buildWorkflowDispatch(target: ReviewTarget): {
	workflow: string;
	inputs: { pr_number: string; head_ref: string };
} {
	return {
		workflow: REVIEW_WORKFLOW,
		inputs: {
			pr_number: String(target.prNumber),
			head_ref: target.headRef,
		},
	};
}
