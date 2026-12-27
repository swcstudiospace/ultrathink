// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Session Lane work-order emission (Muse Code Actions DESIGN §7, step 2).
 *
 * The CI driver cannot reach Substrate from a GitHub runner, so it MARKS its
 * escalations instead: a `muse:work-order:v1` marker rides in the verdict
 * check run's output text (built by `src/ship/muse-work-order.ts`). This
 * service is the other half. It scans the deliveries the webhook ingress
 * already stored, and turns each mark into a real order:
 *
 *   1. Substrate first - `actions_work_order_open` over the loopback MCP
 *      endpoint, in the host's enrolled writer identity.
 *   2. The §7.3 fallback when Substrate is unreachable or refuses - one
 *      labelled issue in the order's repo, opened as the Muse Bot, its body
 *      carrying the order as a fenced JSON block.
 *
 * A `muse: wonder` label applied to a PR is the second feed: a summons from
 * an OWNER / MEMBER / COLLABORATOR (the shipped /fix-with-Muse rule)
 * opens the same order shape. The check is the applier's effective repo
 * permission (admin | write | maintain | triage) or the repo owner's own
 * login. One narrowing is recorded honestly: org membership ALONE is not
 * checkable - neither App holds the members permission, and the permission
 * endpoint answers `read` for any GitHub user on a public repo, so a plain
 * MEMBER whose only grant is org-base read is refused (members with team
 * grants hold write and pass). The `@muse` comment summons is NOT
 * receivable here - the App does not subscribe to `issue_comment` (changing
 * that is an owner action in the App's GitHub settings), and §7.4's drainer
 * discovery already backstops it.
 *
 * Enablement is a watermark, not a replay: the first tick baselines every
 * delivery received before it as scanned-without-emitting, so turning this
 * service on never re-fires historical labels or checks as fresh orders.
 *
 * Discipline: emission fails OPEN. Nothing in this service may throw into
 * the control plane's loops, fail a review, or block a merge - the worst
 * case is the loop's own stop comment standing as the record, exactly as
 * before this service existed. Dedupe is a ledger in the store (one claim
 * per repo + PR + head + trigger), and the Substrate order id is derived
 * deterministically from that key, so a retried emission meets the queue's
 * own id-uniqueness refusal and resolves as already-open instead of
 * duplicating the order.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createAppJwt, createTokenBroker, type TokenBroker } from "./app-auth.ts";
import type { ReviewAppConfig } from "./config.ts";
import { GitHubApiError, type GitHubClient } from "./github-client.ts";
import {
	ESCALATION_DELIVERY_PREFIX,
	type ReviewStore,
	type StoredDelivery,
	type WorkOrderEmission,
} from "./store.ts";

/** The verdict check's name - the contract twin of MUSE_CHECK_NAME in `src/ship/muse-check.ts`. */
export const MUSE_VERDICT_CHECK_NAME = "Ultrathink Muse Review";

/**
 * The App that posts the verdict check. A check run with the right NAME from
 * any other app is not a driver mark: check runs can be created by any app
 * with checks:write, so the marker is only honoured on the Bot's own runs.
 */
const MUSE_BOT_APP_SLUG = "muse-code-review";

/** Marker framing - the contract twin of `src/ship/muse-work-order.ts`; both sides pin the same vector in tests. */
const MARKER_PREFIX = "<!-- muse:work-order:v1 ";
const MARKER_SUFFIX = " -->";

/** The label that summons the session lane (DESIGN §7.2d). */
export const WONDER_LABEL = "muse: wonder";
/** The fallback transport's labels (DESIGN §7.3). */
export const WORK_ORDER_LABEL = "muse:work-order";
export const ENGINE_LABEL = "engine:wonder";

/** A `pending` emission claim older than this belonged to a crashed emitter and may be reclaimed. */
const PENDING_RECLAIM_MS = 10 * 60 * 1000;
/** A `failed` emission becomes retryable this long after its last attempt... */
const FAILED_RETRY_MS = 15 * 60 * 1000;
/** ...and stops being retried this long after its first attempt. The loop's own stop record stands thereafter. */
const FAILED_GIVE_UP_MS = 24 * 60 * 60 * 1000;
const SUBSTRATE_TIMEOUT_MS = 15_000;
const API_BASE_URL = "https://api.github.com";

export type WorkOrderTriggerKind =
	| "converge_stop"
	| "cycling"
	| "workflow_files"
	| "summons"
	| "silent_round"
	| "non_converge";

/** The §7.3 work order, as marked by the driver or built from a summons. */
export interface WorkOrder {
	engine: "wonder";
	repo: string;
	ref: { kind: "pull_request" | "issue"; number: number };
	head_sha?: string;
	task: string;
	trigger: { kind: WorkOrderTriggerKind; evidence?: Record<string, unknown> };
	requester: string;
}

const TRIGGER_KINDS: readonly string[] = [
	"converge_stop",
	"cycling",
	"workflow_files",
	"summons",
	"silent_round",
	"non_converge",
];

/**
 * Parses the first well-formed marker out of a text (check output, comment,
 * issue body). Malformed or foreign text is undefined, never a guess: every
 * field the drainer acts on is type-checked before the order is returned.
 * Contract twin of the parser in `src/ship/muse-work-order.ts`.
 */
export function parseWorkOrderMarker(text: string): WorkOrder | undefined {
	const start = text.indexOf(MARKER_PREFIX);
	if (start < 0) return undefined;
	const jsonStart = start + MARKER_PREFIX.length;
	const end = text.indexOf(MARKER_SUFFIX, jsonStart);
	if (end < 0) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(jsonStart, end));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	const ref = record.ref as Record<string, unknown> | undefined;
	const trigger = record.trigger as Record<string, unknown> | undefined;
	if (record.engine !== "wonder") return undefined;
	if (typeof record.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(record.repo)) return undefined;
	if (
		!ref ||
		(ref.kind !== "pull_request" && ref.kind !== "issue") ||
		typeof ref.number !== "number" ||
		!Number.isInteger(ref.number) ||
		ref.number <= 0
	) {
		return undefined;
	}
	if (typeof record.task !== "string" || record.task.length === 0) return undefined;
	if (!trigger || typeof trigger.kind !== "string" || !TRIGGER_KINDS.includes(trigger.kind)) {
		return undefined;
	}
	if (typeof record.requester !== "string" || record.requester.length === 0) return undefined;
	if (
		record.head_sha !== undefined &&
		(typeof record.head_sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(record.head_sha))
	) {
		return undefined;
	}
	const evidence =
		trigger.evidence && typeof trigger.evidence === "object" && !Array.isArray(trigger.evidence)
			? (trigger.evidence as Record<string, unknown>)
			: undefined;
	return {
		engine: "wonder",
		repo: record.repo,
		ref: { kind: ref.kind, number: ref.number },
		...(typeof record.head_sha === "string" ? { head_sha: record.head_sha } : {}),
		task: record.task,
		trigger: {
			kind: trigger.kind as WorkOrderTriggerKind,
			...(evidence ? { evidence } : {}),
		},
		requester: record.requester,
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asId(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** An Authorization header value for a bearer credential; the value itself is never logged. */
function bearerHeader(value: string): string {
	return ["Bearer", value].join(" ");
}

/** One line of a failure, secrets never included (errors here are names and statuses by construction). */
function oneLine(error: unknown): string {
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

/**
 * The deterministic Substrate order id for one dedupe key (the queue refuses
 * a second open of it). Derived SOLELY from the key - no date, no clock - so
 * a retried or reclaimed emission always names the same order.
 */
export function workOrderIdFor(dedupeKey: string): string {
	const digest = createHash("sha256").update(dedupeKey).digest("hex").slice(0, 32);
	return `wo-${digest}`;
}

interface Candidate {
	order: WorkOrder;
	dedupeKey: string;
	/** The repo's GitHub id, when the delivery carried it: fallback tokens are scoped to it. */
	repoId?: number;
	/** Summons candidates only: what the authorisation check needs. */
	summons?: {
		sender: string;
		installationId: number;
		repoId: number;
		repoOwner: string;
	};
}

/** A driver-marked escalation, from a stored check_run delivery. */
function detectMarkedOrder(
	delivery: StoredDelivery,
	payload: Record<string, unknown>,
): Candidate | undefined {
	if (delivery.action !== "created" && delivery.action !== "completed") return undefined;
	const checkRun = asRecord(payload.check_run);
	if (!checkRun || asText(checkRun.name) !== MUSE_VERDICT_CHECK_NAME) return undefined;
	const app = asRecord(checkRun.app);
	if (!app || asText(app.slug) !== MUSE_BOT_APP_SLUG) return undefined;
	const output = asRecord(checkRun.output);
	const text = output ? asText(output.text) : undefined;
	if (text === undefined) return undefined;
	const order = parseWorkOrderMarker(text);
	if (!order) return undefined;
	const repository = asRecord(payload.repository);
	// A marker naming another repo than the delivery's is not ours to emit.
	if (!repository || asText(repository.full_name) !== order.repo) return undefined;
	const headSha = order.head_sha ?? asText(checkRun.head_sha);
	const withHead = headSha ? { ...order, head_sha: headSha } : order;
	return {
		order: withHead,
		dedupeKey: `${order.repo}#${order.ref.number}@${headSha ?? "nohead"}:${order.trigger.kind}`,
		...(asId(repository.id) !== undefined ? { repoId: asId(repository.id) } : {}),
	};
}

/** A `muse: wonder` summons, from a stored pull_request labeled delivery. */
function detectSummons(
	delivery: StoredDelivery,
	payload: Record<string, unknown>,
): Candidate | undefined {
	if (delivery.action !== "labeled") return undefined;
	const label = asRecord(payload.label);
	if (!label || asText(label.name) !== WONDER_LABEL) return undefined;
	const sender = asRecord(payload.sender);
	const senderLogin = sender ? asText(sender.login) : undefined;
	const repository = asRecord(payload.repository);
	const repoFullName = repository ? asText(repository.full_name) : undefined;
	const repoId = repository ? asId(repository.id) : undefined;
	const owner = repository ? asRecord(repository.owner) : undefined;
	const repoOwner = owner ? asText(owner.login) : undefined;
	const pullRequest = asRecord(payload.pull_request);
	const prNumber = pullRequest ? asId(pullRequest.number) : undefined;
	const head = pullRequest ? asRecord(pullRequest.head) : undefined;
	const headSha = head ? asText(head.sha) : undefined;
	const installation = asRecord(payload.installation);
	const installationId = installation ? asId(installation.id) : undefined;
	if (
		senderLogin === undefined ||
		repoFullName === undefined ||
		repoId === undefined ||
		repoOwner === undefined ||
		prNumber === undefined ||
		headSha === undefined ||
		installationId === undefined
	) {
		return undefined;
	}
	// Bots never summon: a label applied by automation is not a human's ask.
	if (sender?.type === "Bot" || senderLogin.endsWith("[bot]")) return undefined;
	const title = pullRequest ? asText(pullRequest.title) : undefined;
	const order: WorkOrder = {
		engine: "wonder",
		repo: repoFullName,
		ref: { kind: "pull_request", number: prNumber },
		head_sha: headSha,
		task: [
			`Summons by ${senderLogin} (the ${WONDER_LABEL} label): bring this PR to a mergeable state - diagnose what blocks it, apply the fixes it needs, and shepherd it through the review gate.`,
			...(title ? [`PR title: ${title}`] : []),
			"The PR merges only on a genuine 5/5 with green CI; report what was done on the PR.",
		].join("\n"),
		trigger: {
			kind: "summons",
			evidence: { via: "label", label: WONDER_LABEL, requester: senderLogin },
		},
		requester: senderLogin,
	};
	return {
		order,
		dedupeKey: `${repoFullName}#${prNumber}@${headSha}:summons:label`,
		repoId,
		summons: { sender: senderLogin, installationId, repoId, repoOwner },
	};
}

function detectCandidate(delivery: StoredDelivery): Candidate | undefined {
	let payload: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(delivery.payload);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		payload = parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
	if (delivery.event === "check_run") return detectMarkedOrder(delivery, payload);
	if (delivery.event === "pull_request") return detectSummons(delivery, payload);
	return undefined;
}

/** The fallback issue's body: the human summary, then the order as a fenced JSON block (§7.3). */
export function fallbackIssueBody(order: WorkOrder, orderId: string): string {
	const refText =
		order.ref.kind === "pull_request" ? `PR #${order.ref.number}` : `issue #${order.ref.number}`;
	const lines = [
		`<!-- muse:work-order-id ${orderId} -->`,
		"Session Lane work order - fallback transport (Substrate was unreachable or refused when this order was emitted; the queue remains the primary transport).",
		"",
		`**Engine:** ${order.engine} · **Trigger:** ${order.trigger.kind} · **Requester:** ${order.requester}`,
		`**Ref:** ${order.repo} ${refText}${order.head_sha ? ` · **Head:** ${order.head_sha}` : ""}`,
		"",
		"Task:",
		order.task,
		"",
		"```json",
		JSON.stringify(order, null, 2),
		"```",
	];
	return lines.join("\n");
}

export interface WorkOrderSummary {
	scanned: number;
	candidates: number;
	emitted: number;
	duplicates: number;
	refused: number;
	failed: number;
}

export interface WorkOrderServiceDeps {
	config: Pick<ReviewAppConfig, "substrate" | "museBot">;
	store: ReviewStore;
	github: GitHubClient;
	/** The operator App's broker: read tokens for the summons authorisation check. */
	broker: TokenBroker;
	/** The Muse Bot's broker; defaults to one built from `config.museBot`. */
	botBroker?: TokenBroker;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (message: string) => void;
}

export interface WorkOrderService {
	runOnce(limit?: number): Promise<WorkOrderSummary>;
	/**
	 * Emits one host-detected escalation through the same ledger as driver marks
	 * and returns its record. Idempotent per dedupe key; calling again retries a
	 * failed emission once its backoff is due.
	 */
	escalate(input: {
		order: WorkOrder;
		dedupeKey: string;
		repoId: number;
	}): Promise<WorkOrderEmission | null>;
	/** A Muse Bot token for one repo, or undefined when the Bot is not configured or installed there. */
	botToken(
		repo: { id: number; fullName: string },
		role: "escalationReceipt",
	): Promise<string | undefined>;
}

export function createWorkOrderService(deps: WorkOrderServiceDeps): WorkOrderService {
	const now = deps.now ?? Date.now;
	const fetchImpl = deps.fetch ?? fetch;
	const log = deps.log ?? (() => undefined);
	let botBrokerResolved = false;
	let botBrokerCache: TokenBroker | undefined;
	/** The Muse Bot broker, built lazily so a missing identity never breaks service construction. */
	function resolveBotBroker(): TokenBroker | undefined {
		if (deps.botBroker) return deps.botBroker;
		if (botBrokerResolved) return botBrokerCache;
		botBrokerResolved = true;
		if (!deps.config.museBot) return undefined;
		try {
			botBrokerCache = createTokenBroker({
				appId: deps.config.museBot.appId,
				...(deps.config.museBot.clientId !== undefined
					? { clientId: deps.config.museBot.clientId }
					: {}),
				privateKeyPem: readFileSync(deps.config.museBot.privateKeyPath, "utf8"),
				...(deps.fetch ? { fetch: deps.fetch } : {}),
				...(deps.now ? { now: deps.now } : {}),
			});
		} catch (error) {
			log(`ultrathink-review work-orders: muse bot broker unavailable: ${oneLine(error)}`);
		}
		return botBrokerCache;
	}
	const botInstallationCache = new Map<string, number>();

	/** The Muse Bot's installation id on one repo, resolved with its App JWT and cached per repo. */
	async function botInstallationId(repoFullName: string): Promise<number | undefined> {
		const cached = botInstallationCache.get(repoFullName);
		if (cached !== undefined) return cached;
		if (!deps.config.museBot || !resolveBotBroker()) return undefined;
		const jwt = createAppJwt({
			clientId: deps.config.museBot.clientId ?? String(deps.config.museBot.appId),
			privateKeyPem: readFileSync(deps.config.museBot.privateKeyPath, "utf8"),
			now: now(),
		});
		const [owner, repo] = repoFullName.split("/");
		const response = await fetchImpl(
			`${API_BASE_URL}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}/installation`,
			{
				method: "GET",
				redirect: "error",
				headers: {
					authorization: bearerHeader(jwt),
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					"user-agent": "ultrathink-review-app",
				},
			},
		);
		if (!response.ok) return undefined;
		const parsed: unknown = await response.json().catch(() => undefined);
		const id = asRecord(parsed) ? asId(asRecord(parsed)?.id) : undefined;
		if (id !== undefined) botInstallationCache.set(repoFullName, id);
		return id;
	}

	/**
	 * The summons authorisation (DESIGN §7.2d): the label's applier must stand
	 * in one of the rule's relationships to the repo - its owner, or a
	 * collaborator/member whose effective permission is admin, write,
	 * maintain or triage (every level that itself confers label-applying
	 * rights). `read` is refused: on a public repo the endpoint answers
	 * `read` for ANY GitHub user, so it proves no relationship. An inactive
	 * installation refuses outright; an API failure is `unknown`, not a
	 * refusal - the caller retries it rather than dropping the summons.
	 */
	/**
	 * The verdict is three-valued on purpose: `refused` is a verified "no"
	 * (final - the delivery is scanned and done), while `unknown` is a
	 * transient verification failure, which the caller records as a failed
	 * emission so the retry pass re-checks it instead of dropping a human's
	 * summons on a network hiccup.
	 */
	async function summonsAuthorised(
		candidate: Candidate,
	): Promise<"authorised" | "refused" | "unknown"> {
		const summons = candidate.summons;
		if (!summons) return "refused";
		const installation = deps.store.getInstallation(summons.installationId);
		if (!installation || installation.status !== "active") return "refused";
		if (summons.sender === summons.repoOwner) return "authorised";
		try {
			const token = await deps.broker.mint({
				installationId: summons.installationId,
				repositoryId: summons.repoId,
				role: "ingestion",
			});
			const permission = await deps.github.getCollaboratorPermission(
				candidate.order.repo,
				summons.sender,
				token.token,
			);
			return permission === "admin" ||
				permission === "write" ||
				permission === "maintain" ||
				permission === "triage"
				? "authorised"
				: "refused";
		} catch {
			return "unknown";
		}
	}

	/** Opens the order in Substrate; an id the queue already holds resolves as already-open. */
	async function openViaSubstrate(
		order: WorkOrder,
		orderId: string,
	): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
		const token = deps.config.substrate.token;
		if (!token) return { ok: false, error: "substrate token not configured" };
		let response: Response;
		try {
			response = await fetchImpl(deps.config.substrate.url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(SUBSTRATE_TIMEOUT_MS),
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: bearerHeader(token),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "actions_work_order_open",
						arguments: {
							order_id: orderId,
							engine: order.engine,
							repo: order.repo,
							ref: order.ref,
							...(order.head_sha ? { head_sha: order.head_sha } : {}),
							task: order.task,
							trigger: {
								kind: order.trigger.kind,
								evidence: {
									...(order.trigger.evidence ?? {}),
									emitter: "ultrathink-review",
									requester: order.requester,
								},
							},
						},
					},
				}),
			});
		} catch (error) {
			return { ok: false, error: oneLine(error) };
		}
		const raw = await response.text().catch(() => "");
		if (!response.ok) return { ok: false, error: `substrate http ${response.status}` };
		// The MCP endpoint answers plain JSON or an SSE stream of `data:` lines.
		let message: Record<string, unknown> | undefined;
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			const jsonText = trimmed.startsWith("data:") ? trimmed.slice("data:".length).trim() : trimmed;
			if (!jsonText.startsWith("{")) continue;
			try {
				const parsed: unknown = JSON.parse(jsonText);
				if (asRecord(parsed)) message = asRecord(parsed);
			} catch {
				// Not the result line; keep scanning.
			}
		}
		if (!message) return { ok: false, error: "substrate reply unparseable" };
		if (message.error)
			return { ok: false, error: `substrate rpc error: ${oneLine(message.error)}` };
		const result = asRecord(message.result);
		if (!result) return { ok: false, error: "substrate reply has no result" };
		const content = Array.isArray(result.content) ? result.content : [];
		const firstText = content
			.map((entry) => asRecord(entry))
			.find((entry) => entry && entry.type === "text");
		const resultText = firstText ? asText(firstText.text) : undefined;
		let resultJson: Record<string, unknown> | undefined;
		if (resultText) {
			try {
				const parsed: unknown = JSON.parse(resultText);
				resultJson = asRecord(parsed);
			} catch {
				resultJson = undefined;
			}
		}
		if (result.isError === true) {
			const refusal = resultJson ? asText(resultJson.message) : undefined;
			// The queue's own id discipline is the retry contract: a repeat open
			// of the same deterministic id is an already-open order, not a failure.
			if (refusal?.includes("already names an order")) return { ok: true, ref: orderId };
			return { ok: false, error: `substrate refused: ${refusal ?? resultText ?? "unknown"}` };
		}
		const openedId = resultJson ? asText(resultJson.order_id) : undefined;
		return { ok: true, ref: openedId ?? orderId };
	}

	/** Opens the order as the fallback: one labelled issue in its repo, as the Muse Bot. */
	async function openViaIssue(
		candidate: Candidate,
		orderId: string,
	): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
		const order = candidate.order;
		const botBroker = resolveBotBroker();
		if (!botBroker || !deps.config.museBot) {
			return { ok: false, error: "muse bot identity not configured" };
		}
		try {
			const installationId = await botInstallationId(order.repo);
			if (installationId === undefined) {
				return { ok: false, error: "muse bot is not installed on the order repo" };
			}
			const token = await botBroker.mint({
				installationId,
				...(candidate.repoId !== undefined ? { repositoryId: candidate.repoId } : {}),
				role: "workOrder",
			});
			// Idempotency: an earlier attempt may have created this order's
			// issue and died before recording it. Adopt that issue instead of
			// opening a second one for the same order.
			const existing = await deps.github.searchWorkOrderIssue(order.repo, orderId, token.token);
			if (existing) return { ok: true, ref: `${order.repo}#${existing.number}` };
			for (const label of [
				{
					name: WORK_ORDER_LABEL,
					color: "5319e7",
					description: "Session Lane work order (fallback transport)",
				},
				{
					name: ENGINE_LABEL,
					color: "fbca04",
					description: "Session Lane engine: Wonder (Muse session)",
				},
			]) {
				try {
					await deps.github.createLabel(order.repo, label, token.token);
				} catch (error) {
					if (!(error instanceof GitHubApiError && error.status === 422)) throw error;
				}
			}
			const title = `[muse:work-order] ${order.repo} ${order.ref.kind === "pull_request" ? "PR" : "issue"} #${order.ref.number}: ${order.trigger.kind}`;
			const body = fallbackIssueBody(order, orderId);
			try {
				const issue = await deps.github.createIssue(
					order.repo,
					{ title, body, labels: [WORK_ORDER_LABEL, ENGINE_LABEL] },
					token.token,
				);
				return { ok: true, ref: `${order.repo}#${issue.number}` };
			} catch (error) {
				if (!(error instanceof GitHubApiError && error.status === 422)) throw error;
				// A label vanished between ensure and create: the order still lands, unlabelled.
				const issue = await deps.github.createIssue(
					order.repo,
					{ title, body, labels: [] },
					token.token,
				);
				return { ok: true, ref: `${order.repo}#${issue.number}` };
			}
		} catch (error) {
			return { ok: false, error: oneLine(error) };
		}
	}

	async function emit(
		candidate: Candidate,
	): Promise<{ transport: string; orderRef?: string; detail?: string }> {
		const orderId = workOrderIdFor(candidate.dedupeKey);
		const viaSubstrate = await openViaSubstrate(candidate.order, orderId);
		if (viaSubstrate.ok) return { transport: "substrate", orderRef: viaSubstrate.ref };
		const viaIssue = await openViaIssue(candidate, orderId);
		if (viaIssue.ok) {
			return {
				transport: "issue",
				orderRef: viaIssue.ref,
				detail: `substrate: ${viaSubstrate.error}`,
			};
		}
		return {
			transport: "failed",
			detail: `substrate: ${viaSubstrate.error}; issue: ${viaIssue.error}`,
		};
	}

	type ProcessOutcome = "emitted" | "failed" | "duplicates" | "refused" | "parked";

	/** Authorises, claims, emits and records one candidate. Shared by the scan and the retry pass. */
	async function processCandidate(
		candidate: Candidate,
		deliveryId: string,
		summary: WorkOrderSummary,
	): Promise<ProcessOutcome> {
		if (candidate.summons) {
			const verdict = await summonsAuthorised(candidate);
			if (verdict === "refused") {
				summary.refused += 1;
				log(
					`ultrathink-review work-orders: summons on ${candidate.order.repo} by ${candidate.summons.sender} not authorised; ignored`,
				);
				return "refused";
			}
			if (verdict === "unknown") {
				// Unverifiable right now is not a refusal: park the order as a
				// failed emission so the retry pass re-checks the summons.
				const parked = deps.store.claimWorkOrderEmission({
					dedupeKey: candidate.dedupeKey,
					deliveryId,
					now: now(),
					pendingReclaimMs: PENDING_RECLAIM_MS,
					failedRetryMs: FAILED_RETRY_MS,
					failedGiveUpMs: FAILED_GIVE_UP_MS,
				});
				if (!parked) {
					summary.duplicates += 1;
					return "duplicates";
				}
				deps.store.resolveWorkOrderEmission(candidate.dedupeKey, {
					transport: "failed",
					detail: "summons authorisation unverified (transient); retry scheduled",
					now: now(),
				});
				summary.failed += 1;
				return "parked";
			}
		}
		const claimed = deps.store.claimWorkOrderEmission({
			dedupeKey: candidate.dedupeKey,
			deliveryId,
			now: now(),
			pendingReclaimMs: PENDING_RECLAIM_MS,
			failedRetryMs: FAILED_RETRY_MS,
			failedGiveUpMs: FAILED_GIVE_UP_MS,
		});
		if (!claimed) {
			summary.duplicates += 1;
			return "duplicates";
		}
		const outcome = await emit(candidate);
		deps.store.resolveWorkOrderEmission(candidate.dedupeKey, {
			transport: outcome.transport,
			...(outcome.orderRef ? { orderRef: outcome.orderRef } : {}),
			...(outcome.detail ? { detail: outcome.detail } : {}),
			now: now(),
		});
		if (outcome.transport === "failed") {
			summary.failed += 1;
			log(
				`ultrathink-review work-orders: emission failed for ${candidate.dedupeKey}: ${outcome.detail ?? "unknown"}`,
			);
			return "failed";
		}
		summary.emitted += 1;
		return "emitted";
	}

	/**
	 * One retry of a recorded emission (a stale `pending` left by a crashed
	 * emitter, or a due `failed`). The row always ends resolved or re-dated:
	 * a summons refused on retry closes as `refused` (terminal), and an
	 * order that no longer detects re-dates its failure so it can never
	 * head-of-line block the retry queue.
	 */
	async function retryEmission(
		emission: WorkOrderEmission,
		summary: WorkOrderSummary,
	): Promise<void> {
		const candidate = redetect(emission.deliveryId);
		if (!candidate || candidate.dedupeKey !== emission.dedupeKey) {
			deps.store.resolveWorkOrderEmission(emission.dedupeKey, {
				transport: "failed",
				detail: "order no longer detectable from its original delivery; retrying on backoff",
				now: now(),
			});
			return;
		}
		summary.candidates += 1;
		const outcome = await processCandidate(candidate, emission.deliveryId, summary);
		if (outcome === "refused") {
			deps.store.resolveWorkOrderEmission(emission.dedupeKey, {
				transport: "refused",
				detail: "summons refused on retry; terminal",
				now: now(),
			});
		}
	}

	/** Re-detects the candidate a failed emission originally came from, or undefined when it no longer resolves. */
	function redetect(deliveryId: string): Candidate | undefined {
		const stored = deps.store.getDelivery(deliveryId);
		const payload = deps.store.getDeliveryPayload(deliveryId);
		if (!stored || payload === null) return undefined;
		let action = "";
		try {
			const parsed: unknown = JSON.parse(payload);
			const record = asRecord(parsed);
			action = record ? (asText(record.action) ?? "") : "";
		} catch {
			return undefined;
		}
		return detectCandidate({
			deliveryId,
			event: stored.event,
			action,
			payload,
			receivedAt: 0,
		});
	}

	return {
		async escalate({ order, dedupeKey, repoId }) {
			const summary: WorkOrderSummary = {
				scanned: 0,
				candidates: 1,
				emitted: 0,
				duplicates: 0,
				refused: 0,
				failed: 0,
			};
			await processCandidate(
				{ order, dedupeKey, repoId },
				`${ESCALATION_DELIVERY_PREFIX}${dedupeKey}`,
				summary,
			);
			return deps.store.getWorkOrderEmission(dedupeKey);
		},
		async botToken(repo, role) {
			const broker = resolveBotBroker();
			const installationId = await botInstallationId(repo.fullName);
			if (!broker || installationId === undefined) return undefined;
			return (await broker.mint({ installationId, repositoryId: repo.id, role })).token;
		},
		async runOnce(limit = 25): Promise<WorkOrderSummary> {
			const summary: WorkOrderSummary = {
				scanned: 0,
				candidates: 0,
				emitted: 0,
				duplicates: 0,
				refused: 0,
				failed: 0,
			};
			if (deps.store.getWorkOrderState("baselined") === null) {
				const baselined = deps.store.baselineWorkOrderScans(now());
				deps.store.setWorkOrderState("baselined", String(now()));
				if (baselined > 0) {
					log(
						`ultrathink-review work-orders: baselined ${baselined} pre-enablement deliveries (scanned, not emitted)`,
					);
				}
			}
			const deliveries = deps.store.listUnscannedDeliveries(limit);
			for (const delivery of deliveries) {
				summary.scanned += 1;
				try {
					const candidate = detectCandidate(delivery);
					if (!candidate) continue;
					summary.candidates += 1;
					await processCandidate(candidate, delivery.deliveryId, summary);
				} catch (error) {
					// Fail open, always: a poison delivery is scanned and skipped,
					// never a wedge in front of every later order.
					log(`ultrathink-review work-orders: scan error: ${oneLine(error)}`);
				} finally {
					deps.store.recordWorkOrderScan(delivery.deliveryId, now());
				}
			}
			// Retry pass: stale pendings (a crashed emitter) and due failures
			// are re-detected from their original deliveries and retried on
			// their backoffs until the give-up window closes - an escalation
			// is retried, never silently dropped.
			const stalePendings = deps.store.listStalePendingEmissions({
				now: now(),
				reclaimMs: PENDING_RECLAIM_MS,
				limit,
			});
			const dueFailures = deps.store.listDueFailedEmissions({
				now: now(),
				retryMs: FAILED_RETRY_MS,
				giveUpMs: FAILED_GIVE_UP_MS,
				limit,
			});
			for (const emission of [...stalePendings, ...dueFailures]) {
				try {
					await retryEmission(emission, summary);
				} catch (error) {
					log(`ultrathink-review work-orders: retry error: ${oneLine(error)}`);
				}
			}
			return summary;
		},
	};
}
