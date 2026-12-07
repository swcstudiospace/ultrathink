// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * GitHub webhook ingress (Phase 168, shadow): HMAC over the raw body bytes, delivery-GUID dedupe,
 * and delivery + derived job persisted in one transaction before the ack. Payloads are hints - any
 * consequential act in later phases re-reads PR state from the API - but the queue keys work by the
 * head SHA the payload names, and a newer head supersedes the PR's active job in the store.
 *
 * Modes above `shadow` are accepted by config but still only queue work here: no publisher exists
 * until Phase 171, so a queued job in this phase can never post, push, or merge anything.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ReviewAppConfig } from "./config.ts";
import { jsonResponse } from "./http.ts";
import type { NewReviewJob, ReviewStore } from "./store.ts";
import { FIX_WITH_CLAUDE_ACTION_ID, type ReviewJob } from "./types.ts";

/** Events the manifest subscribes to (plus `ping`, which GitHub sends on hook creation). */
const SUPPORTED_EVENTS: Record<string, true> = {
	ping: true,
	pull_request: true,
	check_suite: true,
	check_run: true,
	installation: true,
	installation_repositories: true,
};

const JOB_ACTIONS: Record<string, true> = {
	opened: true,
	synchronize: true,
	reopened: true,
	ready_for_review: true,
};

export function verifyWebhookSignature(
	secret: string,
	rawBody: Uint8Array,
	signatureHeader: string | null,
): boolean {
	if (!signatureHeader?.startsWith("sha256=")) return false;
	const suppliedHex = signatureHeader.slice("sha256=".length);
	if (!/^[0-9a-f]{64}$/i.test(suppliedHex)) return false;
	const expected = createHmac("sha256", secret).update(rawBody).digest();
	const supplied = Buffer.from(suppliedHex, "hex");
	return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asId(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function asText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function repoList(value: unknown): { id: number; fullName: string }[] {
	if (!Array.isArray(value)) return [];
	const repos: { id: number; fullName: string }[] = [];
	for (const entry of value) {
		const repo = asRecord(entry);
		const id = repo ? asId(repo.id) : undefined;
		const fullName = repo ? asText(repo.full_name) : undefined;
		if (id !== undefined && fullName !== undefined) repos.push({ id, fullName });
	}
	return repos;
}

function permissionMap(value: unknown): Record<string, string> {
	const record = asRecord(value);
	if (!record) return {};
	return Object.fromEntries(
		Object.entries(record).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

/** Applies an `installation` event to the store. Unknown shapes change nothing. */
function applyInstallationEvent(
	store: ReviewStore,
	payload: Record<string, unknown>,
	action: string | undefined,
	now: number,
): void {
	const installation = asRecord(payload.installation);
	const id = installation ? asId(installation.id) : undefined;
	if (!installation || id === undefined) return;
	const account = asRecord(installation.account);
	const status = action === "deleted" ? "deleted" : action === "suspend" ? "suspended" : "active";
	store.upsertInstallation({
		id,
		accountLogin: account ? (asText(account.login) ?? "") : "",
		accountType: account ? (asText(account.type) ?? "") : "",
		status,
		permissions: permissionMap(installation.permissions),
		now,
	});
	const repos = repoList(payload.repositories);
	if (repos.length > 0) store.setInstallationRepositories(id, repos);
}

/** Applies an `installation_repositories` event (added/removed lists) to the store. */
function applyInstallationRepositoriesEvent(
	store: ReviewStore,
	payload: Record<string, unknown>,
): void {
	const installation = asRecord(payload.installation);
	const id = installation ? asId(installation.id) : undefined;
	if (id === undefined || !store.getInstallation(id)) return;
	store.addInstallationRepositories(id, repoList(payload.repositories_added));
	store.removeInstallationRepositories(
		id,
		repoList(payload.repositories_removed).map((repo) => repo.id),
	);
}

/** The review job a `pull_request` payload starts, or the reason it starts none. */
function derivePullRequestJob(
	store: ReviewStore,
	payload: Record<string, unknown>,
	installationId: number | undefined,
	action: string | undefined,
): { job?: NewReviewJob; status: string } {
	if (!action || !JOB_ACTIONS[action]) return { status: "recorded" };
	if (installationId === undefined) return { status: "dropped_unknown_installation" };
	const installation = store.getInstallation(installationId);
	if (!installation) return { status: "dropped_unknown_installation" };
	if (installation.status !== "active") return { status: "dropped_suspended_installation" };
	const repository = asRecord(payload.repository);
	const pullRequest = asRecord(payload.pull_request);
	const head = pullRequest ? asRecord(pullRequest.head) : undefined;
	const base = pullRequest ? asRecord(pullRequest.base) : undefined;
	const repoId = repository ? asId(repository.id) : undefined;
	const repoFullName = repository ? asText(repository.full_name) : undefined;
	const prNumber = pullRequest ? asId(pullRequest.number) : undefined;
	const headSha = head ? asText(head.sha) : undefined;
	if (
		repoId === undefined ||
		repoFullName === undefined ||
		prNumber === undefined ||
		headSha === undefined
	) {
		return { status: "dropped_malformed_payload" };
	}
	if (pullRequest?.draft === true && action !== "ready_for_review") return { status: "recorded" };
	return {
		status: "queued",
		job: {
			installationId,
			repoId,
			repoFullName,
			prNumber,
			headSha,
			...(base && asText(base.sha) ? { baseSha: asText(base.sha) } : {}),
		},
	};
}

/** The first PR GitHub links to a check run, when the payload names one. */
function checkRunPullRequest(
	checkRun: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const pullRequests = checkRun.pull_requests;
	if (!Array.isArray(pullRequests)) return undefined;
	return asRecord(pullRequests[0]);
}

/**
 * Locates the stored job a check run belongs to: the publisher's `external_id = job:<id>`
 * first (validated against `check_run.head_sha`), then the PR's jobs for that head.
 */
function locateCheckRunJob(
	store: ReviewStore,
	payload: Record<string, unknown>,
	checkRun: Record<string, unknown>,
): ReviewJob | undefined {
	const headSha = asText(checkRun.head_sha);
	if (headSha === undefined) return undefined;
	const externalId = asText(checkRun.external_id);
	if (externalId?.startsWith("job:")) {
		const byId = store.getJob(externalId.slice("job:".length));
		if (byId && byId.headSha === headSha) return byId;
	}
	const repository = asRecord(payload.repository);
	const repoId = repository ? asId(repository.id) : undefined;
	const pullRequest = checkRunPullRequest(checkRun);
	const prNumber = pullRequest ? asId(pullRequest.number) : undefined;
	if (repoId === undefined || prNumber === undefined) return undefined;
	const checkRunId = asId(checkRun.id);
	const byHead = store
		.listJobsForPr(repoId, prNumber)
		.filter((candidate) => candidate.headSha === headSha);
	return (
		byHead.find((candidate) => checkRunId !== undefined && candidate.checkRunId === checkRunId) ??
		byHead.at(-1)
	);
}

/**
 * The fix job a `check_run` `requested_action` click starts, or the reason it starts none.
 * Only our own App's Fix with Muse action in `fix`/`merge` mode may enqueue, and only for a
 * scored sub-5/5 job resting at `gate_ready`: the next round for the same head supersedes it,
 * so a second click (or a click landing mid-round) finds no `gate_ready` job and is ignored.
 */
function deriveRequestedFixJob(
	store: ReviewStore,
	payload: Record<string, unknown>,
	installationId: number | undefined,
	appId: number | undefined,
	config: ReviewAppConfig,
): { job?: NewReviewJob; status: string } {
	if (appId === undefined || config.appId === undefined || appId !== config.appId) {
		return { status: "ignored_foreign_app" };
	}
	const requested = asRecord(payload.requested_action);
	const identifier = requested ? asText(requested.identifier) : undefined;
	if (identifier !== FIX_WITH_CLAUDE_ACTION_ID) return { status: "ignored_unknown_action" };
	if (config.mode !== "fix" && config.mode !== "merge") return { status: "ignored_mode" };
	const checkRun = asRecord(payload.check_run);
	if (!checkRun) return { status: "ignored_unknown_job" };
	const located = locateCheckRunJob(store, payload, checkRun);
	if (!located) return { status: "ignored_unknown_job" };
	if (installationId !== undefined && located.installationId !== installationId) {
		return { status: "ignored_unknown_job" };
	}
	const installation = store.getInstallation(located.installationId);
	if (!installation || installation.status !== "active") {
		return { status: "ignored_inactive_installation" };
	}
	const pullRequest = checkRunPullRequest(checkRun);
	const head = pullRequest ? asRecord(pullRequest.head) : undefined;
	const headRepo = head ? asRecord(head.repo) : undefined;
	const headRepoName = headRepo ? asText(headRepo.full_name) : undefined;
	// Same-repo identity must be positively shown by the payload (publish.ts fails closed the
	// same way): an absent pull_requests/head.repo - the fork-PR shape - enqueues nothing.
	if (headRepoName === undefined) return { status: "ignored_unknown_head_repo" };
	if (headRepoName !== located.repoFullName) return { status: "ignored_fork" };
	if (located.state !== "gate_ready") return { status: "ignored_job_state" };
	if (located.score === null || located.score >= 5) return { status: "ignored_not_fixable" };
	return {
		status: "queued",
		job: {
			installationId: located.installationId,
			repoId: located.repoId,
			repoFullName: located.repoFullName,
			prNumber: located.prNumber,
			headSha: located.headSha,
			...(located.baseSha ? { baseSha: located.baseSha } : {}),
			round: located.round + 1,
		},
	};
}

/**
 * Completes an earlier accepted Fix with Muse click whose `fix.requested` event never
 * landed on the job it enqueued (the pre-atomic crash window): re-verifies our App and the
 * identifier from this redelivered payload, finds the next-round job for the check run's
 * head via the publisher's `external_id`, and appends the event once while that job still
 * awaits dispatch. A redelivery after the atomic path lands finds the event and no-ops.
 */
function ensureRequestedFixEvent(
	store: ReviewStore,
	payload: Record<string, unknown>,
	config: ReviewAppConfig,
	now: number,
): void {
	const checkRun = asRecord(payload.check_run);
	if (!checkRun) return;
	const app = asRecord(checkRun.app);
	const appId = app ? asId(app.id) : undefined;
	if (appId === undefined || config.appId === undefined || appId !== config.appId) return;
	const requested = asRecord(payload.requested_action);
	const identifier = requested ? asText(requested.identifier) : undefined;
	if (identifier !== FIX_WITH_CLAUDE_ACTION_ID) return;
	const headSha = asText(checkRun.head_sha);
	const externalId = asText(checkRun.external_id);
	if (headSha === undefined || !externalId?.startsWith("job:")) return;
	const original = store.getJob(externalId.slice("job:".length));
	if (!original || original.headSha !== headSha) return;
	const enqueued = store
		.listJobsForPr(original.repoId, original.prNumber)
		.find((candidate) => candidate.headSha === headSha && candidate.round === original.round + 1);
	if (!enqueued) return;
	if (
		enqueued.state !== "queued" &&
		enqueued.state !== "leased" &&
		enqueued.state !== "reviewing"
	) {
		return;
	}
	if (store.listJobEvents(enqueued.id).some((event) => event.kind === "fix.requested")) return;
	store.appendJobEvent(
		enqueued.id,
		"fix.requested",
		`check_run requested_action ${FIX_WITH_CLAUDE_ACTION_ID} head ${headSha}`,
		now,
	);
}

export interface WebhookDeps {
	config: ReviewAppConfig;
	store: ReviewStore;
	now?: () => number;
}

/**
 * One webhook POST. Status contract: 404 while off/unconfigured, 415 wrong content type, 413
 * oversize, 401 bad signature (nothing stored), 400 malformed protocol fields, 503 when the store
 * refuses the write (GitHub marks the delivery failed; the reconciler recovers it - never
 * ack-then-lose), 200 for a duplicate delivery, 202 for everything accepted or knowingly ignored.
 */
export async function handleWebhook(req: Request, deps: WebhookDeps): Promise<Response> {
	const { config, store } = deps;
	if (config.mode === "off" || !config.webhookSecret) {
		return jsonResponse({ error: "not_found" }, 404);
	}
	const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
	if (!contentType.startsWith("application/json")) {
		return jsonResponse({ error: "unsupported_media_type" }, 415);
	}
	const deliveryId = req.headers.get("x-github-delivery");
	const event = req.headers.get("x-github-event");
	if (!deliveryId || !event) return jsonResponse({ error: "bad_request" }, 400);

	const rawBody = new Uint8Array(await req.arrayBuffer());
	if (rawBody.byteLength > config.maxBodyBytes) {
		return jsonResponse({ error: "payload_too_large" }, 413);
	}
	if (
		!verifyWebhookSignature(config.webhookSecret, rawBody, req.headers.get("x-hub-signature-256"))
	) {
		return jsonResponse({ error: "unauthorized" }, 401);
	}

	let payload: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return jsonResponse({ error: "bad_request" }, 400);
		}
		payload = parsed as Record<string, unknown>;
	} catch {
		return jsonResponse({ error: "bad_request" }, 400);
	}

	const now = (deps.now ?? Date.now)();
	const action = asText(payload.action);
	const installation = asRecord(payload.installation);
	const installationId = installation ? asId(installation.id) : undefined;
	const payloadSha256 = createHash("sha256").update(rawBody).digest("hex");

	let status = "recorded";
	let job: NewReviewJob | undefined;
	let fixRequested = false;
	let requestedAction = false;
	try {
		if (!SUPPORTED_EVENTS[event]) {
			status = "ignored_unsupported";
		} else if (event === "installation") {
			applyInstallationEvent(store, payload, action, now);
		} else if (event === "installation_repositories") {
			applyInstallationRepositoriesEvent(store, payload);
		} else if (event === "pull_request") {
			const derived = derivePullRequestJob(store, payload, installationId, action);
			status = derived.status;
			job = derived.job;
		} else if (event === "check_run") {
			const checkRun = asRecord(payload.check_run);
			const app = checkRun ? asRecord(checkRun.app) : undefined;
			const appId = app ? asId(app.id) : undefined;
			if (action === "requested_action") {
				requestedAction = true;
				const derived = deriveRequestedFixJob(store, payload, installationId, appId, config);
				status = derived.status;
				job = derived.job;
				fixRequested = derived.job !== undefined;
			} else if (appId !== undefined && appId === config.appId && action !== "rerequested") {
				status = "ignored_self";
			}
		} else if (event === "check_suite" && action === "completed") {
			const suite = asRecord(payload.check_suite);
			const headSha = suite ? asText(suite.head_sha) : undefined;
			if (headSha !== undefined) store.requeueAwaitingCi(headSha, now);
		}
		const recorded = store.recordDelivery({
			deliveryId,
			event,
			...(action ? { action } : {}),
			...(installationId !== undefined ? { installationId } : {}),
			payloadSha256,
			payload: new TextDecoder().decode(rawBody),
			receivedAt: now,
			status,
			...(job ? { job } : {}),
			...(fixRequested && job
				? {
						jobEvent: {
							kind: "fix.requested",
							detail: `check_run requested_action ${FIX_WITH_CLAUDE_ACTION_ID} head ${job.headSha}`,
						},
					}
				: {}),
		});
		if (recorded.duplicate) {
			// A redelivery of an accepted click whose fix.requested never landed (crash in the
			// pre-atomic window) completes that acceptance instead of acking a lost fix.
			if (requestedAction) ensureRequestedFixEvent(store, payload, config, now);
			return jsonResponse({ status: "duplicate" }, 200);
		}
		return jsonResponse(
			{ status: "accepted", ...(recorded.jobId ? { jobId: recorded.jobId } : {}) },
			202,
		);
	} catch {
		return jsonResponse({ error: "unavailable" }, 503);
	}
}
