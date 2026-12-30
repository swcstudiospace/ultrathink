// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Durable state for the review control plane: SQLite (`bun:sqlite` WAL), same open discipline as
 * `services/ultrathink/store/store.ts` - `quick_check` before migrations, fail fast on corruption.
 *
 * Phase 168 writes deliveries, installations, manifest states and queued jobs. The schema already
 * carries the full job FSM columns and the append-only `job_events` audit table so later phases
 * (leases, publisher, fix loop, merger) extend behavior without a migration rewrite.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	ACTIVE_JOB_STATES,
	type InstallationRecord,
	type JobState,
	type ReviewJob,
} from "./types.ts";

/** Thrown when `PRAGMA quick_check` reports problems; passes through `openReviewStore` unchanged. */
class QuickCheckError extends Error {}

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS installations (
	id INTEGER PRIMARY KEY,
	account_login TEXT NOT NULL,
	account_type TEXT NOT NULL,
	status TEXT NOT NULL,
	permissions_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS installation_repos (
	installation_id INTEGER NOT NULL REFERENCES installations(id),
	repo_id INTEGER NOT NULL,
	full_name TEXT NOT NULL,
	PRIMARY KEY (installation_id, repo_id)
);
CREATE TABLE IF NOT EXISTS deliveries (
	delivery_id TEXT PRIMARY KEY,
	event TEXT NOT NULL,
	action TEXT,
	installation_id INTEGER,
	payload_sha256 TEXT NOT NULL,
	payload TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	status TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER
);
CREATE TABLE IF NOT EXISTS review_jobs (
	id TEXT PRIMARY KEY,
	installation_id INTEGER NOT NULL,
	repo_id INTEGER NOT NULL,
	repo_full_name TEXT NOT NULL,
	pr_number INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	base_sha TEXT,
	round INTEGER NOT NULL,
	state TEXT NOT NULL,
	lease_owner TEXT,
	lease_expires_at INTEGER,
	attempts INTEGER NOT NULL DEFAULT 0,
	score REAL,
	check_run_id INTEGER,
	review_id INTEGER,
	terminal_reason TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (repo_id, pr_number, head_sha, round)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_one_active_per_pr
	ON review_jobs (repo_id, pr_number)
	WHERE state IN (${ACTIVE_JOB_STATES.map((state) => `'${state}'`).join(", ")});
CREATE TABLE IF NOT EXISTS job_events (
	job_id TEXT NOT NULL REFERENCES review_jobs(id),
	seq INTEGER NOT NULL,
	kind TEXT NOT NULL,
	detail_redacted TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (job_id, seq)
);
CREATE TABLE IF NOT EXISTS worker_results (
	job_id TEXT NOT NULL REFERENCES review_jobs(id),
	phase TEXT NOT NULL,
	input_digest TEXT NOT NULL,
	outcome TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (job_id, phase)
);
CREATE TABLE IF NOT EXISTS manifest_states (
	state_hash TEXT PRIMARY KEY,
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);
CREATE TABLE IF NOT EXISTS work_order_scans (
	delivery_id TEXT PRIMARY KEY,
	scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS work_order_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_order_emissions (
	dedupe_key TEXT PRIMARY KEY,
	delivery_id TEXT NOT NULL,
	transport TEXT NOT NULL,
	order_ref TEXT,
	detail TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_pack_scans (
	delivery_id TEXT PRIMARY KEY,
	scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_pack_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_pack_emissions (
	dedupe_key TEXT PRIMARY KEY,
	delivery_id TEXT NOT NULL,
	transport TEXT NOT NULL,
	order_ref TEXT,
	detail TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_nodes (
	key TEXT PRIMARY KEY,
	repo TEXT NOT NULL,
	pr_number INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	phase TEXT NOT NULL,
	tier INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_node_transitions (
	node_key TEXT NOT NULL REFERENCES review_nodes(key),
	seq INTEGER NOT NULL,
	at TEXT NOT NULL,
	actor TEXT NOT NULL,
	event TEXT NOT NULL,
	from_phase TEXT,
	to_phase TEXT,
	note TEXT,
	evidence TEXT,
	PRIMARY KEY (node_key, seq)
);
CREATE TABLE IF NOT EXISTS review_node_scans (
	delivery_id TEXT PRIMARY KEY,
	scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_node_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

/**
 * Columns added after the first schema, applied to new and existing databases alike.
 * `held_until` parks a retrying job until it is due; `attempt_stage` names the claim stage
 * `attempts` is counting, so each stage gets its own retry bound.
 */
const ADDED_JOB_COLUMNS = [
	["held_until", "ALTER TABLE review_jobs ADD COLUMN held_until INTEGER"],
	["attempt_stage", "ALTER TABLE review_jobs ADD COLUMN attempt_stage TEXT"],
] as const;

/** The claim stages; each has its own `attempts` count. */
type ClaimStage = "ingestion" | "dispatch" | "merge";

interface InstallationRow {
	id: number;
	account_login: string;
	account_type: string;
	status: InstallationRecord["status"];
	permissions_json: string;
	updated_at: number;
}

interface JobRow {
	id: string;
	installation_id: number;
	repo_id: number;
	repo_full_name: string;
	pr_number: number;
	head_sha: string;
	base_sha: string | null;
	round: number;
	state: JobState;
	lease_owner: string | null;
	lease_expires_at: number | null;
	attempts: number;
	score: number | null;
	check_run_id: number | null;
	review_id: number | null;
	terminal_reason: string | null;
	held_until: number | null;
	created_at: number;
	updated_at: number;
}

interface CountRow {
	n: number;
}

interface QuickCheckRow {
	quick_check: string;
}

function toInstallation(row: InstallationRow): InstallationRecord {
	let permissions: Record<string, string> = {};
	try {
		const parsed = JSON.parse(row.permissions_json) as unknown;
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			permissions = Object.fromEntries(
				Object.entries(parsed).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				),
			);
		}
	} catch {
		permissions = {};
	}
	return {
		id: row.id,
		accountLogin: row.account_login,
		accountType: row.account_type,
		status: row.status,
		permissions,
		updatedAt: row.updated_at,
	};
}

function toJob(row: JobRow): ReviewJob {
	return {
		id: row.id,
		installationId: row.installation_id,
		repoId: row.repo_id,
		repoFullName: row.repo_full_name,
		prNumber: row.pr_number,
		headSha: row.head_sha,
		baseSha: row.base_sha,
		round: row.round,
		state: row.state,
		leaseOwner: row.lease_owner,
		leaseExpiresAt: row.lease_expires_at,
		attempts: row.attempts,
		score: row.score,
		checkRunId: row.check_run_id,
		reviewId: row.review_id,
		terminalReason: row.terminal_reason,
		heldUntil: row.held_until,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/** A job the webhook derived from one delivery; the store assigns the id inside the transaction. */
export interface NewReviewJob {
	installationId: number;
	repoId: number;
	repoFullName: string;
	prNumber: number;
	headSha: string;
	baseSha?: string;
	round?: number;
}

/** One stored delivery, as the work-order service scans it (DESIGN §7 step 2). */
export interface StoredDelivery {
	deliveryId: string;
	event: string;
	action: string | null;
	payload: string;
	receivedAt: number;
}

/** One KB-pack emission in its dedupe ledger; the same shape as a work-order emission. */
export type KbPackEmission = WorkOrderEmission;

/** One recorded transition of a review continuum node (ULTRATHINK-51), as stored. */
interface ReviewNodeTransitionRecord {
	at: string;
	actor: string;
	event: string;
	from?: string;
	to?: string;
	note?: string;
	evidence?: string;
}

/**
 * One review continuum node snapshot (ULTRATHINK-51): the shape the driver
 * serialises (src/ship/review-node.ts) and the host stores - identity, the
 * folded phase, the current tier and the full append-only transition log.
 */
interface ReviewNodeSnapshot {
	key: string;
	repo: string;
	pr: number;
	headSha: string;
	phase: string;
	tier: number;
	transitions: ReviewNodeTransitionRecord[];
}

/**
 * The outcome of recording one review-node snapshot (ULTRATHINK-51):
 * `recorded` - the snapshot wrote (a new node, or new transitions appended);
 * `unchanged` - the snapshot is exactly what is stored, a verified no-op;
 * `rejected` - the snapshot diverges from the stored history (shorter, or
 * different at any stored position) and nothing was written.
 */
type ReviewNodeRecordOutcome = "recorded" | "unchanged" | "rejected";

/** One work-order emission in the dedupe ledger: `pending` while in flight, then its transport. */
/**
 * The `delivery_id` prefix of an emission the escalation tick raised. No stored delivery stands
 * behind it, so the work-order retry pass leaves it to the tick that owns it.
 */
export const ESCALATION_DELIVERY_PREFIX = "escalation:";

export interface WorkOrderEmission {
	dedupeKey: string;
	deliveryId: string;
	transport: string;
	orderRef: string | null;
	detail: string | null;
	/** The first attempt. The give-up window runs from here, however often the emission is claimed again. */
	createdAt: number;
	/** The latest claim, or the outcome of it. */
	updatedAt: number;
}

interface WorkOrderEmissionRow {
	dedupe_key: string;
	delivery_id: string;
	transport: string;
	order_ref: string | null;
	detail: string | null;
	created_at: number;
	updated_at: number;
}

interface StoredDeliveryRow {
	delivery_id: string;
	event: string;
	action: string | null;
	payload: string;
	received_at: number;
}

/** One verified delivery to persist, with its derived job when the event starts review work. */
export interface RecordDeliveryInput {
	deliveryId: string;
	event: string;
	action?: string;
	installationId?: number;
	payloadSha256: string;
	payload: string;
	receivedAt: number;
	status: string;
	job?: NewReviewJob;
	/**
	 * Audit event for the derived job, appended inside the same transaction (once per kind):
	 * the delivery, its job, and this event land together or not at all.
	 */
	jobEvent?: { kind: string; detail: string };
}

/** What a worker was asked: a stored result answers only the job, phase and input it was given for. */
export interface WorkerQuestion {
	jobId: string;
	phase: "review" | "fix";
	inputDigest: string;
}

interface TransitionOptions {
	terminalReason?: string;
	heldUntil?: number;
	/** Gives back the claim's attempt: the holder is releasing the job, not failing it. */
	refundAttempt?: boolean;
	now: number;
	eventKind: string;
	eventDetail: string;
}

export interface ReviewStore {
	ping(): boolean;
	quickCheck(): { ok: true } | { ok: false; detail: string };
	counts(): { deliveries: number; jobsQueued: number; installations: number };
	upsertInstallation(input: {
		id: number;
		accountLogin: string;
		accountType: string;
		status: InstallationRecord["status"];
		permissions: Record<string, string>;
		now: number;
	}): void;
	getInstallation(id: number): InstallationRecord | null;
	listInstallations(): InstallationRecord[];
	setInstallationRepositories(
		installationId: number,
		repos: readonly { id: number; fullName: string }[],
	): void;
	addInstallationRepositories(
		installationId: number,
		repos: readonly { id: number; fullName: string }[],
	): void;
	removeInstallationRepositories(installationId: number, repoIds: readonly number[]): void;
	listInstallationRepositories(installationId: number): { id: number; fullName: string }[];
	/**
	 * Persists the delivery and its derived job in one transaction. A duplicate delivery id changes
	 * nothing and reports `duplicate: true`. A job for a new head supersedes the PR's active job; a
	 * job for an already-known (repo, PR, head, round) returns the existing job id.
	 */
	recordDelivery(input: RecordDeliveryInput): { duplicate: boolean; jobId?: string };
	getDelivery(deliveryId: string): { status: string; event: string } | null;
	/** Deliveries the work-order service has not scanned yet, oldest first. */
	listUnscannedDeliveries(limit: number): StoredDelivery[];
	/** Marks one delivery scanned by the work-order service, whether or not it carried an order. */
	recordWorkOrderScan(deliveryId: string, now: number): void;
	/** One work-order service state value (the enablement baseline flag), or null when unset. */
	getWorkOrderState(key: string): string | null;
	setWorkOrderState(key: string, value: string): void;
	/**
	 * The enablement baseline: marks every delivery received before `now` as scanned without
	 * emitting anything, so a first deployment never replays history as fresh orders. Returns
	 * how many deliveries were baselined.
	 */
	baselineWorkOrderScans(now: number): number;
	/**
	 * Claims one dedupe key for emission: true when this caller owns the emission. A key
	 * resolved to a transport (substrate | issue) is never re-claimed. A `pending` claim made more
	 * than `pendingReclaimMs` ago (a crashed emitter) is; a `failed` emission is re-claimable once
	 * it is `failedRetryMs` old, until `failedGiveUpMs` after its first attempt - a transient
	 * dual-transport outage must not permanently drop an escalation.
	 */
	claimWorkOrderEmission(input: {
		dedupeKey: string;
		deliveryId: string;
		now: number;
		pendingReclaimMs: number;
		failedRetryMs: number;
		failedGiveUpMs: number;
	}): boolean;
	/** `pending` emissions whose emitter crashed before resolving them (oldest first). */
	listStalePendingEmissions(input: {
		now: number;
		reclaimMs: number;
		limit: number;
	}): WorkOrderEmission[];
	/** Failed emissions due for a retry (oldest first), inside their give-up window. */
	listDueFailedEmissions(input: {
		now: number;
		retryMs: number;
		giveUpMs: number;
		limit: number;
	}): WorkOrderEmission[];
	/** A stored delivery's raw payload, for re-detecting a retry's order. */
	getDeliveryPayload(deliveryId: string): string | null;
	/** Resolves a claimed emission with its outcome. */
	resolveWorkOrderEmission(
		dedupeKey: string,
		input: { transport: string; orderRef?: string; detail?: string; now: number },
	): void;
	getWorkOrderEmission(dedupeKey: string): WorkOrderEmission | null;
	/** Deliveries the KB-pack service has not scanned yet, oldest first (its own watermark). */
	listKbUnscannedDeliveries(limit: number): StoredDelivery[];
	/** Marks one delivery scanned by the KB-pack service, whether or not it carried work. */
	recordKbPackScan(deliveryId: string, now: number): void;
	/** One KB-pack service state value (the enablement baseline flag, write-back sets), or null. */
	getKbPackState(key: string): string | null;
	setKbPackState(key: string, value: string): void;
	/** The KB-pack enablement baseline, mirroring baselineWorkOrderScans. */
	baselineKbPackScans(now: number): number;
	/** Claims one KB dedupe key for emission; the same claim/reclaim contract as work orders. */
	claimKbPackEmission(input: {
		dedupeKey: string;
		deliveryId: string;
		now: number;
		pendingReclaimMs: number;
		failedRetryMs: number;
		failedGiveUpMs: number;
	}): boolean;
	/** `pending` KB emissions whose assembler crashed before resolving them (oldest first). */
	listStalePendingKbEmissions(input: {
		now: number;
		reclaimMs: number;
		limit: number;
	}): KbPackEmission[];
	/** Failed KB emissions due for a retry (oldest first), inside their give-up window. */
	listDueFailedKbEmissions(input: {
		now: number;
		retryMs: number;
		giveUpMs: number;
		limit: number;
	}): KbPackEmission[];
	/** Resolves a claimed KB emission with its outcome. */
	resolveKbPackEmission(
		dedupeKey: string,
		input: { transport: string; orderRef?: string; detail?: string; now: number },
	): void;
	getKbPackEmission(dedupeKey: string): KbPackEmission | null;
	/**
	 * Records one review-node snapshot (ULTRATHINK-51): the stored history
	 * is append-only, so a snapshot is accepted only as an exact extension
	 * of it - the node row's phase/tier move only when new transitions
	 * append, and a shorter or divergent snapshot is rejected whole.
	 * Idempotent - re-recording the same snapshot changes nothing.
	 */
	recordReviewNode(node: ReviewNodeSnapshot, now: number): ReviewNodeRecordOutcome;
	/** Reconstructs one stored review node by key, or null. */
	getReviewNode(key: string): ReviewNodeSnapshot | null;
	/** Every stored review node for one PR, in creation order. */
	listReviewNodes(repo: string, prNumber: number): ReviewNodeSnapshot[];
	/**
	 * Deliveries the review-node service has not scanned yet, oldest first
	 * (its own watermark). Only deliveries received after `receivedAfter`
	 * (the enablement baseline instant) are eligible: one received at or
	 * before it is pre-enablement history, however late it was inserted.
	 */
	listNodeUnscannedDeliveries(limit: number, receivedAfter: number): StoredDelivery[];
	/** Marks one delivery scanned by the review-node service, whether or not it carried a node. */
	recordNodeScan(deliveryId: string, now: number): void;
	/** The review-node enablement baseline, mirroring baselineKbPackScans. */
	baselineNodeScans(now: number): number;
	/** One review-node service state value (the enablement baseline flag), or null. */
	getNodeState(key: string): string | null;
	setNodeState(key: string, value: string): void;
	getJob(id: string): ReviewJob | null;
	listJobsForPr(repoId: number, prNumber: number): ReviewJob[];
	/** Enqueues a job without a delivery (reconciler). Same supersede/existing-head rules as deliveries. */
	enqueueJob(job: NewReviewJob, now: number, source: string): { jobId: string; created: boolean };
	/**
	 * Claims the oldest queued job that is not held, or one whose lease `owner` let expire.
	 * `attempts` counts claims within one stage and restarts at 1 when the job changes stage.
	 */
	claimNextJob(
		owner: string,
		leaseMs: number,
		now: number,
		excludeIds?: readonly string[],
	): ReviewJob | null;
	/** Claims the oldest verified (`reviewing`) job for dispatch; expired dispatch leases reclaim. */
	claimReviewingJob(
		owner: string,
		leaseMs: number,
		now: number,
		excludeIds?: readonly string[],
	): ReviewJob | null;
	/** Claims the oldest `gate_ready` job for the merger; expired merger leases reclaim. */
	claimGateReadyJob(
		owner: string,
		leaseMs: number,
		now: number,
		excludeIds?: readonly string[],
	): ReviewJob | null;
	/** Jobs currently in `state`, oldest first (the merger sweeps `merging` jobs with this). */
	listJobsByState(state: JobState): ReviewJob[];
	/** Records a published review outcome and moves the job to `state` (default `gate_ready`). */
	completeReviewJob(
		jobId: string,
		opts: {
			score: number | null;
			checkRunId?: number;
			reviewId?: number;
			now: number;
			eventDetail: string;
			state?: JobState;
			eventKind?: string;
		},
	): void;
	/** Moves `awaiting_ci` jobs for a head back to `reviewing`; returns how many moved. */
	requeueAwaitingCi(headSha: string, now: number): number;
	/**
	 * Extends a live lease; false when the job is no longer leased to `owner`. `attempts`, as
	 * returned by the claim, also rejects a holder whose job was reclaimed under the same name.
	 */
	heartbeatJob(
		jobId: string,
		owner: string,
		leaseMs: number,
		now: number,
		attempts?: number,
	): boolean;
	/**
	 * Moves a job to `state`, clears its lease, and appends the audit event in one transaction.
	 * `heldUntil` keeps the job from being claimed again before that time.
	 */
	transitionJob(jobId: string, state: JobState, opts: TransitionOptions): void;
	/**
	 * Like `transitionJob`, but only when the job is still in `condition.state` (and, when
	 * `condition.leaseOwner` is given, still leased to exactly that owner). Returns false without
	 * touching the job when a supersede or reclaim moved it first - the merger's fencing check.
	 */
	transitionJobIf(
		jobId: string,
		condition: { state: JobState; leaseOwner?: string | null; attempts?: number },
		state: JobState,
		opts: TransitionOptions,
	): boolean;
	appendJobEvent(jobId: string, kind: string, detail: string, now: number): void;
	listJobEvents(jobId: string): { seq: number; kind: string; detail: string; createdAt: number }[];
	/**
	 * Keeps a finished worker result until the job leaves dispatch, and appends `event` in the same transaction. A job
	 * that has already left it, because a new head superseded it, gets only the event.
	 */
	saveWorkerResult(
		question: WorkerQuestion,
		input: { outcome: unknown; now: number; event: { kind: string; detail: string } },
	): void;
	/** The stored result for exactly this question, or undefined when the worker has to be asked. */
	getWorkerResult(question: WorkerQuestion): unknown;
	createManifestState(stateHash: string, expiresAt: number): void;
	/** Single-use: true exactly once, for an unexpired state. */
	consumeManifestState(stateHash: string, now: number): boolean;
	close(): void;
}

function quickCheck(db: Database): { ok: true } | { ok: false; detail: string } {
	try {
		const rows = db.query<QuickCheckRow, []>("PRAGMA quick_check(10)").all();
		if (rows.length === 1 && rows[0]?.quick_check === "ok") return { ok: true };
		const detail =
			rows.length === 0
				? "quick_check returned no rows"
				: rows.map((row) => String(row.quick_check)).join("; ");
		return { ok: false, detail: detail.length > 512 ? `${detail.slice(0, 511)}…` : detail };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.name : "unknown error" };
	}
}

function createStore(db: Database): ReviewStore {
	const insertDelivery = db.query(
		`INSERT INTO deliveries
			(delivery_id, event, action, installation_id, payload_sha256, payload, received_at, status, attempts, next_attempt_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
	);
	const selectDelivery = db.query<{ status: string; event: string }, [string]>(
		"SELECT status, event FROM deliveries WHERE delivery_id = ?",
	);
	const selectUnscannedDeliveries = db.query<StoredDeliveryRow, [number]>(
		`SELECT d.delivery_id, d.event, d.action, d.payload, d.received_at
		 FROM deliveries d
		 LEFT JOIN work_order_scans s ON s.delivery_id = d.delivery_id
		 WHERE s.delivery_id IS NULL
		 ORDER BY d.received_at ASC
		 LIMIT ?`,
	);
	const insertWorkOrderScan = db.query(
		"INSERT OR IGNORE INTO work_order_scans (delivery_id, scanned_at) VALUES (?, ?)",
	);
	const baselineScans = db.query(
		`INSERT OR IGNORE INTO work_order_scans (delivery_id, scanned_at)
		 SELECT delivery_id, ? FROM deliveries WHERE received_at < ?`,
	);
	const selectWorkOrderState = db.query<{ value: string }, [string]>(
		"SELECT value FROM work_order_state WHERE key = ?",
	);
	const upsertWorkOrderState = db.query(
		`INSERT INTO work_order_state (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	);
	const selectEmission = db.query<WorkOrderEmissionRow, [string]>(
		"SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at FROM work_order_emissions WHERE dedupe_key = ?",
	);
	const insertEmission = db.query(
		`INSERT OR IGNORE INTO work_order_emissions
			(dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at)
		 VALUES (?, ?, 'pending', NULL, NULL, ?, ?)`,
	);
	const reclaimEmission = db.query(
		`UPDATE work_order_emissions
		 SET delivery_id = ?, updated_at = ?
		 WHERE dedupe_key = ? AND transport = 'pending' AND updated_at <= ?`,
	);
	const reclaimFailedEmission = db.query(
		`UPDATE work_order_emissions
		 SET delivery_id = ?, transport = 'pending', updated_at = ?
		 WHERE dedupe_key = ? AND transport = 'failed' AND updated_at <= ? AND created_at > ?`,
	);
	const selectDueFailedEmissions = db.query<WorkOrderEmissionRow, [number, number, number]>(
		`SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at
		 FROM work_order_emissions
		 WHERE transport = 'failed' AND updated_at <= ? AND created_at > ?
		   AND delivery_id NOT LIKE '${ESCALATION_DELIVERY_PREFIX}%'
		 ORDER BY updated_at ASC
		 LIMIT ?`,
	);
	const selectStalePendingEmissions = db.query<WorkOrderEmissionRow, [number, number]>(
		`SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at
		 FROM work_order_emissions
		 WHERE transport = 'pending' AND updated_at <= ?
		   AND delivery_id NOT LIKE '${ESCALATION_DELIVERY_PREFIX}%'
		 ORDER BY updated_at ASC
		 LIMIT ?`,
	);
	const selectDeliveryPayload = db.query<{ payload: string }, [string]>(
		"SELECT payload FROM deliveries WHERE delivery_id = ?",
	);
	const resolveEmission = db.query(
		`UPDATE work_order_emissions
		 SET transport = ?, order_ref = ?, detail = ?, updated_at = ?
		 WHERE dedupe_key = ?`,
	);
	const selectKbUnscannedDeliveries = db.query<StoredDeliveryRow, [number]>(
		`SELECT d.delivery_id, d.event, d.action, d.payload, d.received_at
		 FROM deliveries d
		 LEFT JOIN kb_pack_scans s ON s.delivery_id = d.delivery_id
		 WHERE s.delivery_id IS NULL
		 ORDER BY d.received_at ASC
		 LIMIT ?`,
	);
	const insertKbPackScan = db.query(
		"INSERT OR IGNORE INTO kb_pack_scans (delivery_id, scanned_at) VALUES (?, ?)",
	);
	const baselineKbScans = db.query(
		`INSERT OR IGNORE INTO kb_pack_scans (delivery_id, scanned_at)
		 SELECT delivery_id, ? FROM deliveries WHERE received_at < ?`,
	);
	const upsertReviewNode = db.query(
		`INSERT INTO review_nodes (key, repo, pr_number, head_sha, phase, tier, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET phase = excluded.phase, tier = excluded.tier, updated_at = excluded.updated_at`,
	);
	const insertReviewNodeTransition = db.query(
		`INSERT OR IGNORE INTO review_node_transitions
		 (node_key, seq, at, actor, event, from_phase, to_phase, note, evidence)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const selectReviewNode = db.query<
		{ key: string; repo: string; pr_number: number; head_sha: string; phase: string; tier: number },
		[string]
	>("SELECT key, repo, pr_number, head_sha, phase, tier FROM review_nodes WHERE key = ?");
	const selectReviewNodesForPr = db.query<
		{ key: string; repo: string; pr_number: number; head_sha: string; phase: string; tier: number },
		[string, number]
	>(
		"SELECT key, repo, pr_number, head_sha, phase, tier FROM review_nodes WHERE repo = ? AND pr_number = ? ORDER BY created_at ASC, key ASC",
	);
	const selectReviewNodeTransitions = db.query<
		{
			at: string;
			actor: string;
			event: string;
			from_phase: string | null;
			to_phase: string | null;
			note: string | null;
			evidence: string | null;
		},
		[string]
	>(
		"SELECT at, actor, event, from_phase, to_phase, note, evidence FROM review_node_transitions WHERE node_key = ? ORDER BY seq ASC",
	);
	const selectNodeUnscannedDeliveries = db.query<StoredDeliveryRow, [number, number]>(
		`SELECT d.delivery_id, d.event, d.action, d.payload, d.received_at
		 FROM deliveries d
		 LEFT JOIN review_node_scans s ON s.delivery_id = d.delivery_id
		 WHERE s.delivery_id IS NULL AND d.received_at > ?
		 ORDER BY d.received_at ASC
		 LIMIT ?`,
	);
	const insertNodeScan = db.query(
		"INSERT OR IGNORE INTO review_node_scans (delivery_id, scanned_at) VALUES (?, ?)",
	);
	// The baseline covers everything stored when it runs - insertion is the
	// dividing line, so a skewed or backfilled received_at can neither slip
	// a pre-enablement delivery past it nor hide a stored one from it.
	const baselineNodeScanRows = db.query(
		`INSERT OR IGNORE INTO review_node_scans (delivery_id, scanned_at)
		 SELECT delivery_id, ? FROM deliveries`,
	);
	const selectNodeState = db.query<{ value: string }, [string]>(
		"SELECT value FROM review_node_state WHERE key = ?",
	);
	const upsertNodeState = db.query(
		"INSERT INTO review_node_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	);
	const readReviewNode = (key: string): ReviewNodeSnapshot | null => {
		const row = selectReviewNode.get(key);
		if (!row) return null;
		return {
			key: row.key,
			repo: row.repo,
			pr: row.pr_number,
			headSha: row.head_sha,
			phase: row.phase,
			tier: row.tier,
			transitions: selectReviewNodeTransitions.all(key).map((t) => ({
				at: t.at,
				actor: t.actor,
				event: t.event,
				...(t.from_phase ? { from: t.from_phase } : {}),
				...(t.to_phase ? { to: t.to_phase } : {}),
				...(t.note ? { note: t.note } : {}),
				...(t.evidence ? { evidence: t.evidence } : {}),
			})),
		};
	};
	const selectKbPackState = db.query<{ value: string }, [string]>(
		"SELECT value FROM kb_pack_state WHERE key = ?",
	);
	const upsertKbPackState = db.query(
		`INSERT INTO kb_pack_state (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	);
	const selectKbEmission = db.query<WorkOrderEmissionRow, [string]>(
		"SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at FROM kb_pack_emissions WHERE dedupe_key = ?",
	);
	const insertKbEmission = db.query(
		`INSERT OR IGNORE INTO kb_pack_emissions
			(dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at)
		 VALUES (?, ?, 'pending', NULL, NULL, ?, ?)`,
	);
	const reclaimKbEmission = db.query(
		`UPDATE kb_pack_emissions
		 SET delivery_id = ?, updated_at = ?
		 WHERE dedupe_key = ? AND transport = 'pending' AND updated_at <= ?`,
	);
	const reclaimFailedKbEmission = db.query(
		`UPDATE kb_pack_emissions
		 SET delivery_id = ?, transport = 'pending', updated_at = ?
		 WHERE dedupe_key = ? AND transport = 'failed' AND updated_at <= ? AND created_at > ?`,
	);
	const selectDueFailedKbEmissions = db.query<WorkOrderEmissionRow, [number, number, number]>(
		`SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at
		 FROM kb_pack_emissions
		 WHERE transport = 'failed' AND updated_at <= ? AND created_at > ?
		 ORDER BY updated_at ASC
		 LIMIT ?`,
	);
	const selectStalePendingKbEmissions = db.query<WorkOrderEmissionRow, [number, number]>(
		`SELECT dedupe_key, delivery_id, transport, order_ref, detail, created_at, updated_at
		 FROM kb_pack_emissions
		 WHERE transport = 'pending' AND updated_at <= ?
		 ORDER BY updated_at ASC
		 LIMIT ?`,
	);
	const resolveKbEmission = db.query(
		`UPDATE kb_pack_emissions
		 SET transport = ?, order_ref = ?, detail = ?, updated_at = ?
		 WHERE dedupe_key = ?`,
	);
	const insertJob = db.query(
		`INSERT INTO review_jobs
			(id, installation_id, repo_id, repo_full_name, pr_number, head_sha, base_sha, round, state,
			 lease_owner, lease_expires_at, attempts, score, check_run_id, review_id, terminal_reason,
			 created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, 0, NULL, NULL, NULL, NULL, ?, ?)`,
	);
	const selectJob = db.query<JobRow, [string]>("SELECT * FROM review_jobs WHERE id = ?");
	const selectJobByKey = db.query<JobRow, [number, number, string, number]>(
		"SELECT * FROM review_jobs WHERE repo_id = ? AND pr_number = ? AND head_sha = ? AND round = ?",
	);
	const selectJobsForPr = db.query<JobRow, [number, number]>(
		"SELECT * FROM review_jobs WHERE repo_id = ? AND pr_number = ? ORDER BY created_at, rowid",
	);
	const supersedeActive = db.query(
		`UPDATE review_jobs SET state = 'superseded', terminal_reason = 'superseded_by_new_head',
			lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
		 WHERE repo_id = ? AND pr_number = ?
			AND state IN (${ACTIVE_JOB_STATES.map((state) => `'${state}'`).join(", ")})`,
	);
	const nextEventSeq = db.query<{ next: number }, [string]>(
		"SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM job_events WHERE job_id = ?",
	);
	const insertEvent = db.query(
		"INSERT INTO job_events (job_id, seq, kind, detail_redacted, created_at) VALUES (?, ?, ?, ?, ?)",
	);
	const upsertInstallationRow = db.query(
		`INSERT INTO installations (id, account_login, account_type, status, permissions_json, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET account_login = excluded.account_login,
			account_type = excluded.account_type, status = excluded.status,
			permissions_json = excluded.permissions_json, updated_at = excluded.updated_at`,
	);
	const selectInstallation = db.query<InstallationRow, [number]>(
		"SELECT * FROM installations WHERE id = ?",
	);
	const deleteRepos = db.query("DELETE FROM installation_repos WHERE installation_id = ?");
	const insertRepo = db.query(
		"INSERT OR IGNORE INTO installation_repos (installation_id, repo_id, full_name) VALUES (?, ?, ?)",
	);
	const deleteRepo = db.query(
		"DELETE FROM installation_repos WHERE installation_id = ? AND repo_id = ?",
	);
	const selectRepos = db.query<{ repo_id: number; full_name: string }, [number]>(
		"SELECT repo_id, full_name FROM installation_repos WHERE installation_id = ? ORDER BY repo_id",
	);

	const selectInstallations = db.query<InstallationRow, []>(
		"SELECT * FROM installations ORDER BY id",
	);
	// A stage reclaims only the leases it took itself: an expired dispatch or merger lease must
	// never be pulled back into an earlier stage.
	const candidateFor = (ready: JobState) =>
		db.query<JobRow, [number, string, number, string]>(
			`SELECT * FROM review_jobs
			 WHERE ((state = '${ready}' AND (held_until IS NULL OR held_until <= ?))
					OR (state = 'leased' AND lease_owner = ? AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
				AND id NOT IN (SELECT value FROM json_each(?))
			 ORDER BY created_at, rowid LIMIT 1`,
		);
	const selectCandidate = {
		ingestion: candidateFor("queued"),
		dispatch: candidateFor("reviewing"),
		merge: candidateFor("gate_ready"),
	};
	const selectJobsByState = db.query<JobRow, [string]>(
		"SELECT * FROM review_jobs WHERE state = ? ORDER BY created_at, rowid",
	);
	const completeReviewRow = db.query(
		`UPDATE review_jobs SET state = ?, score = ?, check_run_id = ?, review_id = ?,
			lease_owner = NULL, lease_expires_at = NULL, held_until = NULL, updated_at = ?
		 WHERE id = ?`,
	);
	const selectAwaitingCi = db.query<{ id: string }, [string]>(
		"SELECT id FROM review_jobs WHERE head_sha = ? AND state = 'awaiting_ci'",
	);
	const requeueAwaitingCiRow = db.query(
		"UPDATE review_jobs SET state = 'reviewing', updated_at = ? WHERE id = ? AND state = 'awaiting_ci'",
	);
	const claimJobRow = db.query(
		`UPDATE review_jobs SET state = 'leased', lease_owner = ?, lease_expires_at = ?,
			attempts = CASE WHEN attempt_stage = ? THEN attempts + 1 ELSE 1 END, attempt_stage = ?,
			held_until = NULL, updated_at = ?
		 WHERE id = ?`,
	);
	const heartbeatJobRow = db.query(
		`UPDATE review_jobs SET lease_expires_at = ?, updated_at = ?
		 WHERE id = ? AND state = 'leased' AND lease_owner = ? AND attempts = COALESCE(?, attempts)`,
	);
	const transitionJobRow = db.query(
		`UPDATE review_jobs SET state = ?, terminal_reason = ?, lease_owner = NULL,
			lease_expires_at = NULL, held_until = ?, attempts = attempts - ?, updated_at = ?
		 WHERE id = ?`,
	);
	const selectEvents = db.query<
		{ seq: number; kind: string; detail_redacted: string; created_at: number },
		[string]
	>("SELECT seq, kind, detail_redacted, created_at FROM job_events WHERE job_id = ? ORDER BY seq");

	const upsertWorkerResult = db.query(
		`INSERT OR REPLACE INTO worker_results (job_id, phase, input_digest, outcome, created_at)
		 SELECT id, ?, ?, ?, ? FROM review_jobs WHERE id = ? AND state IN ('reviewing', 'leased')`,
	);
	/** Run after every change that can take a job out of dispatch; the table holds at most one job's rows for each PR. */
	const dropSettledResults = db.query(
		`DELETE FROM worker_results
		 WHERE job_id IN (SELECT id FROM review_jobs WHERE state NOT IN ('reviewing', 'leased'))`,
	);
	const selectWorkerResult = db.query<{ outcome: string }, [string, string, string]>(
		"SELECT outcome FROM worker_results WHERE job_id = ? AND phase = ? AND input_digest = ?",
	);

	function appendEvent(jobId: string, kind: string, detail: string, now: number): void {
		const seq = nextEventSeq.get(jobId)?.next ?? 1;
		insertEvent.run(jobId, seq, kind, detail, now);
	}

	/** Moves the job and appends its audit event; false when there is no such job. */
	function writeTransition(jobId: string, state: JobState, opts: TransitionOptions): boolean {
		const { changes } = transitionJobRow.run(
			state,
			opts.terminalReason ?? null,
			opts.heldUntil ?? null,
			opts.refundAttempt ? 1 : 0,
			opts.now,
			jobId,
		);
		if (changes !== 1) return false;
		dropSettledResults.run();
		appendEvent(jobId, opts.eventKind, opts.eventDetail, opts.now);
		return true;
	}

	function claim(
		stage: ClaimStage,
		owner: string,
		leaseMs: number,
		now: number,
		excludeIds: readonly string[],
	): ReviewJob | null {
		return db
			.transaction((): ReviewJob | null => {
				const candidate = selectCandidate[stage].get(now, owner, now, JSON.stringify(excludeIds));
				if (!candidate) return null;
				claimJobRow.run(owner, now + leaseMs, stage, stage, now, candidate.id);
				appendEvent(candidate.id, "lease.acquired", `owner ${owner}`, now);
				const claimed = selectJob.get(candidate.id);
				return claimed ? toJob(claimed) : null;
			})
			.immediate();
	}

	/** Inserts a derived job inside the caller's transaction; an existing head returns its job id. */
	function insertDerivedJob(
		job: NewReviewJob,
		now: number,
		detail: string,
	): { jobId: string; created: boolean } {
		const round = job.round ?? 0;
		const existing = selectJobByKey.get(job.repoId, job.prNumber, job.headSha, round);
		if (existing) return { jobId: existing.id, created: false };
		supersedeActive.run(now, job.repoId, job.prNumber);
		dropSettledResults.run();
		const jobId = randomUUID();
		insertJob.run(
			jobId,
			job.installationId,
			job.repoId,
			job.repoFullName,
			job.prNumber,
			job.headSha,
			job.baseSha ?? null,
			round,
			now,
			now,
		);
		appendEvent(jobId, "loop.queued", detail, now);
		return { jobId, created: true };
	}

	const recordDeliveryTx = db.transaction(
		(input: RecordDeliveryInput): { duplicate: boolean; jobId?: string } => {
			if (selectDelivery.get(input.deliveryId)) return { duplicate: true };
			insertDelivery.run(
				input.deliveryId,
				input.event,
				input.action ?? null,
				input.installationId ?? null,
				input.payloadSha256,
				input.payload,
				input.receivedAt,
				input.status,
			);
			if (!input.job) return { duplicate: false };
			const inserted = insertDerivedJob(
				input.job,
				input.receivedAt,
				`delivery ${input.deliveryId} event ${input.event}`,
			);
			if (
				input.jobEvent &&
				!selectEvents.all(inserted.jobId).some((row) => row.kind === input.jobEvent?.kind)
			) {
				appendEvent(inserted.jobId, input.jobEvent.kind, input.jobEvent.detail, input.receivedAt);
			}
			return { duplicate: false, jobId: inserted.jobId };
		},
	);

	return {
		ping(): boolean {
			try {
				return db.query<{ one: number }, []>("SELECT 1 AS one").get()?.one === 1;
			} catch {
				return false;
			}
		},
		quickCheck() {
			return quickCheck(db);
		},
		counts() {
			const count = (sql: string): number => db.query<CountRow, []>(sql).get()?.n ?? 0;
			return {
				deliveries: count("SELECT COUNT(*) AS n FROM deliveries"),
				jobsQueued: count("SELECT COUNT(*) AS n FROM review_jobs WHERE state = 'queued'"),
				installations: count("SELECT COUNT(*) AS n FROM installations"),
			};
		},
		upsertInstallation(input): void {
			upsertInstallationRow.run(
				input.id,
				input.accountLogin,
				input.accountType,
				input.status,
				JSON.stringify(input.permissions),
				input.now,
			);
		},
		getInstallation(id): InstallationRecord | null {
			const row = selectInstallation.get(id);
			return row ? toInstallation(row) : null;
		},
		setInstallationRepositories(installationId, repos): void {
			db.transaction(() => {
				deleteRepos.run(installationId);
				for (const repo of repos) insertRepo.run(installationId, repo.id, repo.fullName);
			})();
		},
		addInstallationRepositories(installationId, repos): void {
			db.transaction(() => {
				for (const repo of repos) insertRepo.run(installationId, repo.id, repo.fullName);
			})();
		},
		removeInstallationRepositories(installationId, repoIds): void {
			db.transaction(() => {
				for (const repoId of repoIds) deleteRepo.run(installationId, repoId);
			})();
		},
		listInstallationRepositories(installationId) {
			return selectRepos
				.all(installationId)
				.map((row) => ({ id: row.repo_id, fullName: row.full_name }));
		},
		recordDelivery(input) {
			return recordDeliveryTx.immediate(input);
		},
		getDelivery(deliveryId) {
			return selectDelivery.get(deliveryId) ?? null;
		},
		listUnscannedDeliveries(limit) {
			return selectUnscannedDeliveries.all(limit).map((row) => ({
				deliveryId: row.delivery_id,
				event: row.event,
				action: row.action,
				payload: row.payload,
				receivedAt: row.received_at,
			}));
		},
		recordWorkOrderScan(deliveryId, now) {
			insertWorkOrderScan.run(deliveryId, now);
		},
		getWorkOrderState(key) {
			return selectWorkOrderState.get(key)?.value ?? null;
		},
		setWorkOrderState(key, value) {
			upsertWorkOrderState.run(key, value);
		},
		baselineWorkOrderScans(now) {
			return baselineScans.run(now, now).changes;
		},
		claimWorkOrderEmission(input) {
			const inserted = insertEmission.run(input.dedupeKey, input.deliveryId, input.now, input.now);
			if (inserted.changes > 0) return true;
			const row = selectEmission.get(input.dedupeKey);
			if (!row) return false;
			if (row.transport === "pending") {
				if (row.updated_at > input.now - input.pendingReclaimMs) return false;
				const reclaimed = reclaimEmission.run(
					input.deliveryId,
					input.now,
					input.dedupeKey,
					input.now - input.pendingReclaimMs,
				);
				return reclaimed.changes > 0;
			}
			if (row.transport === "failed") {
				const reclaimed = reclaimFailedEmission.run(
					input.deliveryId,
					input.now,
					input.dedupeKey,
					input.now - input.failedRetryMs,
					input.now - input.failedGiveUpMs,
				);
				return reclaimed.changes > 0;
			}
			return false;
		},
		listDueFailedEmissions(input) {
			return selectDueFailedEmissions
				.all(input.now - input.retryMs, input.now - input.giveUpMs, input.limit)
				.map((row) => ({
					dedupeKey: row.dedupe_key,
					deliveryId: row.delivery_id,
					transport: row.transport,
					orderRef: row.order_ref,
					detail: row.detail,
					createdAt: row.created_at,
					updatedAt: row.updated_at,
				}));
		},
		listStalePendingEmissions(input) {
			return selectStalePendingEmissions
				.all(input.now - input.reclaimMs, input.limit)
				.map((row) => ({
					dedupeKey: row.dedupe_key,
					deliveryId: row.delivery_id,
					transport: row.transport,
					orderRef: row.order_ref,
					detail: row.detail,
					createdAt: row.created_at,
					updatedAt: row.updated_at,
				}));
		},
		getDeliveryPayload(deliveryId) {
			return selectDeliveryPayload.get(deliveryId)?.payload ?? null;
		},
		resolveWorkOrderEmission(dedupeKey, input) {
			resolveEmission.run(
				input.transport,
				input.orderRef ?? null,
				input.detail ?? null,
				input.now,
				dedupeKey,
			);
		},
		getWorkOrderEmission(dedupeKey) {
			const row = selectEmission.get(dedupeKey);
			if (!row) return null;
			return {
				dedupeKey: row.dedupe_key,
				deliveryId: row.delivery_id,
				transport: row.transport,
				orderRef: row.order_ref,
				detail: row.detail,
				createdAt: row.created_at,
				updatedAt: row.updated_at,
			};
		},
		listKbUnscannedDeliveries(limit) {
			return selectKbUnscannedDeliveries.all(limit).map((row) => ({
				deliveryId: row.delivery_id,
				event: row.event,
				action: row.action,
				payload: row.payload,
				receivedAt: row.received_at,
			}));
		},
		recordKbPackScan(deliveryId, now) {
			insertKbPackScan.run(deliveryId, now);
		},
		getKbPackState(key) {
			return selectKbPackState.get(key)?.value ?? null;
		},
		setKbPackState(key, value) {
			upsertKbPackState.run(key, value);
		},
		baselineKbPackScans(now) {
			return baselineKbScans.run(now, now).changes;
		},
		recordReviewNode(node, now) {
			let outcome: ReviewNodeRecordOutcome = "recorded";
			db.transaction(() => {
				const stored = readReviewNode(node.key);
				if (stored) {
					// Append-only: the incoming snapshot must extend the
					// stored history exactly. A shorter snapshot would
					// regress the phase; a divergent one would pair new
					// phase/tier values with transitions that never led
					// there. Both are rejected whole - nothing is written.
					if (node.transitions.length < stored.transitions.length) {
						outcome = "rejected";
						return;
					}
					for (let seq = 0; seq < stored.transitions.length; seq += 1) {
						const have = stored.transitions[seq]!;
						const incoming = node.transitions[seq]!;
						if (
							have.at !== incoming.at ||
							have.actor !== incoming.actor ||
							have.event !== incoming.event ||
							(have.from ?? null) !== (incoming.from ?? null) ||
							(have.to ?? null) !== (incoming.to ?? null) ||
							(have.note ?? null) !== (incoming.note ?? null) ||
							(have.evidence ?? null) !== (incoming.evidence ?? null)
						) {
							outcome = "rejected";
							return;
						}
					}
					if (node.transitions.length === stored.transitions.length) {
						outcome = "unchanged";
						return;
					}
				}
				upsertReviewNode.run(
					node.key,
					node.repo,
					node.pr,
					node.headSha,
					node.phase,
					node.tier,
					now,
					now,
				);
				node.transitions.forEach((t, seq) => {
					if (stored && seq < stored.transitions.length) return;
					insertReviewNodeTransition.run(
						node.key,
						seq,
						t.at,
						t.actor,
						t.event,
						t.from ?? null,
						t.to ?? null,
						t.note ?? null,
						t.evidence ?? null,
					);
				});
			})();
			return outcome;
		},
		getReviewNode(key) {
			return readReviewNode(key);
		},
		listReviewNodes(repo, prNumber) {
			return selectReviewNodesForPr
				.all(repo, prNumber)
				.map((row) => readReviewNode(row.key))
				.filter((node) => node !== null);
		},
		listNodeUnscannedDeliveries(limit, receivedAfter) {
			return selectNodeUnscannedDeliveries.all(receivedAfter, limit).map((row) => ({
				deliveryId: row.delivery_id,
				event: row.event,
				action: row.action,
				payload: row.payload,
				receivedAt: row.received_at,
			}));
		},
		recordNodeScan(deliveryId, now) {
			insertNodeScan.run(deliveryId, now);
		},
		baselineNodeScans(now) {
			return baselineNodeScanRows.run(now).changes;
		},
		getNodeState(key) {
			return selectNodeState.get(key)?.value ?? null;
		},
		setNodeState(key, value) {
			upsertNodeState.run(key, value);
		},
		claimKbPackEmission(input) {
			const inserted = insertKbEmission.run(
				input.dedupeKey,
				input.deliveryId,
				input.now,
				input.now,
			);
			if (inserted.changes > 0) return true;
			const row = selectKbEmission.get(input.dedupeKey);
			if (!row) return false;
			if (row.transport === "pending") {
				if (row.updated_at > input.now - input.pendingReclaimMs) return false;
				const reclaimed = reclaimKbEmission.run(
					input.deliveryId,
					input.now,
					input.dedupeKey,
					input.now - input.pendingReclaimMs,
				);
				return reclaimed.changes > 0;
			}
			if (row.transport === "failed") {
				const reclaimed = reclaimFailedKbEmission.run(
					input.deliveryId,
					input.now,
					input.dedupeKey,
					input.now - input.failedRetryMs,
					input.now - input.failedGiveUpMs,
				);
				return reclaimed.changes > 0;
			}
			return false;
		},
		listDueFailedKbEmissions(input) {
			return selectDueFailedKbEmissions
				.all(input.now - input.retryMs, input.now - input.giveUpMs, input.limit)
				.map((row) => ({
					dedupeKey: row.dedupe_key,
					deliveryId: row.delivery_id,
					transport: row.transport,
					orderRef: row.order_ref,
					detail: row.detail,
					createdAt: row.created_at,
					updatedAt: row.updated_at,
				}));
		},
		listStalePendingKbEmissions(input) {
			return selectStalePendingKbEmissions
				.all(input.now - input.reclaimMs, input.limit)
				.map((row) => ({
					dedupeKey: row.dedupe_key,
					deliveryId: row.delivery_id,
					transport: row.transport,
					orderRef: row.order_ref,
					detail: row.detail,
					createdAt: row.created_at,
					updatedAt: row.updated_at,
				}));
		},
		resolveKbPackEmission(dedupeKey, input) {
			resolveKbEmission.run(
				input.transport,
				input.orderRef ?? null,
				input.detail ?? null,
				input.now,
				dedupeKey,
			);
		},
		getKbPackEmission(dedupeKey) {
			const row = selectKbEmission.get(dedupeKey);
			if (!row) return null;
			return {
				dedupeKey: row.dedupe_key,
				deliveryId: row.delivery_id,
				transport: row.transport,
				orderRef: row.order_ref,
				detail: row.detail,
				createdAt: row.created_at,
				updatedAt: row.updated_at,
			};
		},
		getJob(id): ReviewJob | null {
			const row = selectJob.get(id);
			return row ? toJob(row) : null;
		},
		listJobsForPr(repoId, prNumber): ReviewJob[] {
			return selectJobsForPr.all(repoId, prNumber).map(toJob);
		},
		listInstallations(): InstallationRecord[] {
			return selectInstallations.all().map(toInstallation);
		},
		enqueueJob(job, now, source) {
			return db.transaction(() => insertDerivedJob(job, now, `source ${source}`)).immediate();
		},
		claimNextJob(owner, leaseMs, now, excludeIds = []): ReviewJob | null {
			return claim("ingestion", owner, leaseMs, now, excludeIds);
		},
		claimReviewingJob(owner, leaseMs, now, excludeIds = []): ReviewJob | null {
			return claim("dispatch", owner, leaseMs, now, excludeIds);
		},
		claimGateReadyJob(owner, leaseMs, now, excludeIds = []): ReviewJob | null {
			return claim("merge", owner, leaseMs, now, excludeIds);
		},
		listJobsByState(state): ReviewJob[] {
			return selectJobsByState.all(state).map(toJob);
		},
		completeReviewJob(jobId, opts): void {
			db.transaction(() => {
				const result = completeReviewRow.run(
					opts.state ?? "gate_ready",
					opts.score,
					opts.checkRunId ?? null,
					opts.reviewId ?? null,
					opts.now,
					jobId,
				);
				if (result.changes !== 1) return;
				dropSettledResults.run();
				appendEvent(jobId, opts.eventKind ?? "review.completed", opts.eventDetail, opts.now);
			}).immediate();
		},
		requeueAwaitingCi(headSha, now): number {
			return db
				.transaction((): number => {
					let moved = 0;
					for (const row of selectAwaitingCi.all(headSha)) {
						if (requeueAwaitingCiRow.run(now, row.id).changes === 1) {
							appendEvent(row.id, "ci.completed", "check_suite completed", now);
							moved += 1;
						}
					}
					return moved;
				})
				.immediate();
		},
		heartbeatJob(jobId, owner, leaseMs, now, attempts): boolean {
			return heartbeatJobRow.run(now + leaseMs, now, jobId, owner, attempts ?? null).changes === 1;
		},
		transitionJob(jobId, state, opts): void {
			db.transaction(() => writeTransition(jobId, state, opts)).immediate();
		},
		transitionJobIf(jobId, condition, state, opts): boolean {
			return db
				.transaction((): boolean => {
					const row = selectJob.get(jobId);
					if (!row || row.state !== condition.state) return false;
					if (condition.leaseOwner !== undefined && row.lease_owner !== condition.leaseOwner) {
						return false;
					}
					if (condition.attempts !== undefined && row.attempts !== condition.attempts) {
						return false;
					}
					return writeTransition(jobId, state, opts);
				})
				.immediate();
		},
		appendJobEvent(jobId, kind, detail, now): void {
			db.transaction(() => appendEvent(jobId, kind, detail, now)).immediate();
		},
		listJobEvents(jobId) {
			return selectEvents.all(jobId).map((row) => ({
				seq: row.seq,
				kind: row.kind,
				detail: row.detail_redacted,
				createdAt: row.created_at,
			}));
		},
		saveWorkerResult({ jobId, phase, inputDigest }, { outcome, now, event }): void {
			db.transaction(() => {
				appendEvent(jobId, event.kind, event.detail, now);
				upsertWorkerResult.run(phase, inputDigest, JSON.stringify(outcome), now, jobId);
			}).immediate();
		},
		getWorkerResult({ jobId, phase, inputDigest }): unknown {
			const row = selectWorkerResult.get(jobId, phase, inputDigest);
			return row ? (JSON.parse(row.outcome) as unknown) : undefined;
		},
		createManifestState(stateHash, expiresAt): void {
			db.query(
				"INSERT INTO manifest_states (state_hash, expires_at, used_at) VALUES (?, ?, NULL)",
			).run(stateHash, expiresAt);
		},
		consumeManifestState(stateHash, now): boolean {
			const result = db
				.query(
					"UPDATE manifest_states SET used_at = ? WHERE state_hash = ? AND used_at IS NULL AND expires_at > ?",
				)
				.run(now, stateHash, now);
			return result.changes === 1;
		},
		close(): void {
			try {
				db.exec("PRAGMA optimize;");
			} catch {
				// reason: statistics are a hint; a failed optimize must not keep the handle open.
			}
			db.close();
		},
	};
}

/**
 * Opens (creating when absent) the review SQLite store in WAL mode and applies the migrations.
 * The file is verified with `quick_check` before any migration runs, so a corrupt database fails
 * fast instead of acking webhooks into a store that cannot hold them.
 */
export function openReviewStore(dbPath: string): ReviewStore {
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create: true });
	try {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA foreign_keys = ON;");
		const check = quickCheck(db);
		if (!check.ok) throw new QuickCheckError(`sqlite quick_check failed: ${check.detail}`);
		db.exec(MIGRATIONS);
		// The server and the reconciler may open an old database at once: the write lock is taken
		// before the columns are read, so the second opener sees what the first one added.
		db.transaction(() => {
			const columns = new Set(
				db
					.query<{ name: string }, []>("PRAGMA table_info(review_jobs)")
					.all()
					.map((column) => column.name),
			);
			for (const [name, statement] of ADDED_JOB_COLUMNS) {
				if (!columns.has(name)) db.exec(statement);
			}
		}).immediate();
	} catch (error) {
		db.close();
		if (error instanceof QuickCheckError) throw error;
		throw new Error(`openReviewStore: ${error instanceof Error ? error.name : "unknown error"}`, {
			cause: error,
		});
	}
	return createStore(db);
}
