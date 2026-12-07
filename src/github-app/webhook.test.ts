// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	buildWorkflowDispatch,
	extractReviewTarget,
	FIX_COMMENT_COMMAND,
	handleWebhookRequest,
	routeWebhookEvent,
	verifyWebhookSignature,
} from "./webhook.ts";

/** Fixture-only secret: never a real credential, never leaves the test. */
const SECRET = "fixture-webhook-secret";
const BODY = JSON.stringify({ action: "opened", pull_request: { number: 7 } });

const sign = (body: string, secret: string): string =>
	`sha256=${createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex")}`;

describe("verifyWebhookSignature", () => {
	test("accepts the valid HMAC", () => {
		expect(
			verifyWebhookSignature({ rawBody: BODY, signature: sign(BODY, SECRET), secret: SECRET }),
		).toBe(true);
	});

	test("rejects a tampered body", () => {
		expect(
			verifyWebhookSignature({
				rawBody: `${BODY} `,
				signature: sign(BODY, SECRET),
				secret: SECRET,
			}),
		).toBe(false);
	});

	test("rejects the wrong secret", () => {
		expect(
			verifyWebhookSignature({
				rawBody: BODY,
				signature: sign(BODY, "other-secret"),
				secret: SECRET,
			}),
		).toBe(false);
	});

	test("fail closed on a missing signature or secret", () => {
		expect(verifyWebhookSignature({ rawBody: BODY, signature: null, secret: SECRET })).toBe(false);
		expect(
			verifyWebhookSignature({ rawBody: BODY, signature: sign(BODY, SECRET), secret: "" }),
		).toBe(false);
		expect(
			verifyWebhookSignature({ rawBody: BODY, signature: sign(BODY, SECRET), secret: undefined }),
		).toBe(false);
	});

	test("rejects malformed signatures", () => {
		for (const signature of ["no-prefix", "sha256=zzzz", "sha256=abcd", `md5=${"ab".repeat(32)}`]) {
			expect(verifyWebhookSignature({ rawBody: BODY, signature, secret: SECRET })).toBe(false);
		}
	});
});

describe("routeWebhookEvent", () => {
	test("triggers on pull_request opened and synchronize", () => {
		expect(routeWebhookEvent({ event: "pull_request", action: "opened" }).triggerReview).toBe(true);
		expect(routeWebhookEvent({ event: "pull_request", action: "synchronize" }).triggerReview).toBe(
			true,
		);
	});

	test("triggers on check_suite requested only", () => {
		expect(routeWebhookEvent({ event: "check_suite", action: "requested" }).triggerReview).toBe(
			true,
		);
		expect(routeWebhookEvent({ event: "check_suite", action: "completed" }).triggerReview).toBe(
			false,
		);
	});

	test("triggers on the Fix with Muse check-run action, and only that action", () => {
		expect(
			routeWebhookEvent({
				event: "check_run",
				action: "requested_action",
				requestedActionId: "fix-with-muse",
			}).triggerReview,
		).toBe(true);
		expect(
			routeWebhookEvent({
				event: "check_run",
				action: "requested_action",
				requestedActionId: "something-else",
			}).triggerReview,
		).toBe(false);
		expect(routeWebhookEvent({ event: "check_run", action: "created" }).triggerReview).toBe(false);
	});

	test("the comment command is spelled exactly /fix-with-Muse", () => {
		expect(FIX_COMMENT_COMMAND).toBe("/fix-with-Muse");
	});

	test("triggers on an authorized /fix-with-Muse PR comment only", () => {
		const comment = { body: "/fix-with-Muse", authorAssociation: "MEMBER", isPullRequest: true };
		expect(
			routeWebhookEvent({ event: "issue_comment", action: "created", comment }).triggerReview,
		).toBe(true);
		expect(
			routeWebhookEvent({
				event: "issue_comment",
				action: "created",
				comment: { ...comment, authorAssociation: "NONE" },
			}).triggerReview,
		).toBe(false);
		expect(
			routeWebhookEvent({
				event: "issue_comment",
				action: "created",
				comment: { ...comment, isPullRequest: false },
			}).triggerReview,
		).toBe(false);
		expect(
			routeWebhookEvent({
				event: "issue_comment",
				action: "created",
				comment: { ...comment, body: "please /fix-with-Muse this" },
			}).triggerReview,
		).toBe(false);
	});

	test("ignores pull_request_review and closed PRs", () => {
		expect(
			routeWebhookEvent({ event: "pull_request_review", action: "submitted" }).triggerReview,
		).toBe(false);
		expect(routeWebhookEvent({ event: "pull_request", action: "closed" }).triggerReview).toBe(
			false,
		);
	});
});

describe("handleWebhookRequest", () => {
	test("good signature routes per event", () => {
		const opened = handleWebhookRequest({
			rawBody: BODY,
			signature: sign(BODY, SECRET),
			secret: SECRET,
			event: "pull_request",
			action: "opened",
		});
		expect(opened).toEqual({ authorized: true, triggerReview: true, reason: expect.any(String) });

		const closed = handleWebhookRequest({
			rawBody: BODY,
			signature: sign(BODY, SECRET),
			secret: SECRET,
			event: "pull_request",
			action: "closed",
		});
		expect(closed.authorized).toBe(true);
		expect(closed.triggerReview).toBe(false);
	});

	test("bad signature never triggers, even for trigger events", () => {
		const decision = handleWebhookRequest({
			rawBody: BODY,
			signature: sign(BODY, "wrong-secret"),
			secret: SECRET,
			event: "pull_request",
			action: "opened",
		});
		expect(decision).toEqual({
			authorized: false,
			triggerReview: false,
			reason: "invalid signature",
		});
	});
});

describe("review target and dispatch", () => {
	test("extracts owner/repo/pr/head from a pull_request payload", () => {
		expect(
			extractReviewTarget({
				repository: { full_name: "swcstudiospace/claude-ultrathink" },
				pull_request: { number: 7, head: { sha: "abc123", ref: "feat/x" } },
			}),
		).toEqual({
			owner: "swcstudiospace",
			repo: "claude-ultrathink",
			prNumber: 7,
			headSha: "abc123",
			headRef: "feat/x",
		});
	});

	test("extracts the target from a check_run payload", () => {
		expect(
			extractReviewTarget({
				repository: { full_name: "acme/app" },
				check_run: {
					head_sha: "def456",
					head_branch: "feat/y",
					pull_requests: [{ number: 9 }],
				},
			}),
		).toEqual({ owner: "acme", repo: "app", prNumber: 9, headSha: "def456", headRef: "feat/y" });
	});

	test("extracts the PR number from an issue_comment payload (head resolved by the workflow)", () => {
		expect(
			extractReviewTarget({
				repository: { full_name: "acme/app" },
				issue: { number: 11, pull_request: { url: "https://api.github.com/x" } },
			}),
		).toEqual({ owner: "acme", repo: "app", prNumber: 11, headSha: "", headRef: "" });
	});

	test("returns undefined without a PR", () => {
		expect(extractReviewTarget({ repository: { full_name: "a/b" } })).toBeUndefined();
		expect(extractReviewTarget(null)).toBeUndefined();
	});

	test("dispatch points at the review workflow with the PR inputs", () => {
		expect(
			buildWorkflowDispatch({
				owner: "o",
				repo: "r",
				prNumber: 7,
				headSha: "abc123",
				headRef: "feat/x",
			}).inputs,
		).toEqual({ pr_number: "7", head_ref: "feat/x" });
	});
});

describe("manifest", () => {
	test("carries the ADR-0020 least-privilege permissions and events", () => {
		const manifest = JSON.parse(readFileSync(join(import.meta.dir, "manifest.json"), "utf8")) as {
			default_permissions: Record<string, string>;
			default_events: string[];
		};
		expect(manifest.default_permissions).toEqual({
			checks: "write",
			contents: "read",
			pull_requests: "read",
			metadata: "read",
			actions: "write",
		});
		expect(manifest.default_events).toEqual([
			"pull_request",
			"pull_request_review",
			"check_suite",
			"check_run",
			"issue_comment",
		]);
	});
});
