// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Persisted, idempotent KB ping queue (DESIGN.md §2).
 *
 * Layout under `ULTRATHINK_KB_DIR` (one shared ledger):
 *   .kb-pings/queue.jsonl      - every accepted ping envelope + its lifecycle
 *                                status (`queued` → `applied`/`coalesced`/`stale`/`failed`),
 *                                plus `acceptedGeneration` and the manifest digest
 *                                filled on apply. Doubles as the PR/run provenance
 *                                store (§4) - the join key incident/report tooling reads.
 *   .kb-pings/last-applied.json - per-repo {repo, lastAppliedSha, generation,
 *                                appliedAt, result}; written atomically (tmp +
 *                                rename, the lifecycle.ts #510 discipline) so a
 *                                crash leaves the prior file byte-identical.
 *   .kb-pings/nonces.jsonl     - rolling nonce ledger (last 4096 repo|nonce
 *                                pairs) rejecting exact resends inside the
 *                                freshness window.
 *
 * The dedupe that makes SC2 a verifiable no-op is the queue itself: `enqueue`
 * consults `queue.jsonl`, and a `repo + mergeSha` already `queued`/`applied`
 * returns `{status: "duplicate"}` with zero bytes written.
 *
 * The ledger is append-only with last-write-wins per (repo, mergeSha): status
 * transitions append the updated record, so no in-place rewrite can tear a
 * line and a replayed transition is idempotent.
 *
 * Phase 191, KB-42-01 / KB-42-02.
 */
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { PingEnvelope, PingPrRef } from "./ping-envelope.ts";

/** Queue lifecycle for one ping. `coalesced`/`stale` are terminal no-op outcomes. */
export type PingStatus = "queued" | "applied" | "coalesced" | "stale" | "failed";

/** One `queue.jsonl` record: the accepted envelope plus its lifecycle fields. */
export interface QueueRecord extends PingEnvelope {
	status: PingStatus;
	acceptedAt: string;
	acceptedGeneration?: number;
	manifest?: { dbSha256?: string; counts?: Record<string, number> };
	error?: string;
}

/** The per-repo `last-applied.json` shape (§2). */
export interface LastApplied {
	repo: string;
	lastAppliedSha: string;
	generation: number;
	appliedAt: string;
	result: "applied" | "coalesced" | "failed" | "stale";
}

/** The receiver-facing enqueue verdict. */
export type EnqueueResult =
	| { status: "accepted"; record: QueueRecord }
	| { status: "duplicate"; existingStatus: PingStatus };

/** In-memory view of the ledger, collapsed last-write-wins per key. */
export interface QueueView {
	/** All collapsed records in first-seen order. */
	all(): QueueRecord[];
	/** Distinct repos present in the ledger. */
	repos(): string[];
	/** Collapsed records for one repo, first-seen order. */
	recordsFor(repo: string): QueueRecord[];
	/** The latest record for the dedupe key, whatever its status. */
	find(repo: string, mergeSha: string): QueueRecord | undefined;
	lastApplied(repo: string): LastApplied | null;
}

/** The drain plan the consumer executes (single-flight, coalescing, §2/§3). */
export interface PingDrainPlan {
	repo: string;
	/** Newest queued SHA - the single `applyGeneration` target. */
	target: QueueRecord;
	/** Queued records older than the target; marked `coalesced` when the apply lands. */
	coalesce: QueueRecord[];
}

/** Cap on the rolling nonce ledger (§2: last 4096 repo|nonce pairs). */
export const KB_PING_NONCE_LEDGER_LIMIT = 4096;

/** Paths for one queue directory; exported so tests and the receiver share them. */
export function pingQueuePaths(dir: string): {
	pingDir: string;
	queueFile: string;
	noncesFile: string;
	lastAppliedFile: string;
	incidentsDir: string;
} {
	const pingDir = join(dir, ".kb-pings");
	return {
		pingDir,
		queueFile: join(pingDir, "queue.jsonl"),
		noncesFile: join(pingDir, "nonces.jsonl"),
		lastAppliedFile: join(pingDir, "last-applied.json"),
		incidentsDir: join(pingDir, "incidents"),
	};
}

/** tmp + rename in the same dir (lifecycle.ts writeFileAtomically discipline). */
function writeAtomically(target: string, content: string): void {
	mkdirSync(dirname(target), { recursive: true });
	const tmpTarget = `${target}.tmp-${process.pid}`;
	try {
		writeFileSync(tmpTarget, content);
		renameSync(tmpTarget, target);
	} catch (error) {
		rmSync(tmpTarget, { force: true });
		throw error;
	}
}

function readJsonl(file: string): unknown[] {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const rows: unknown[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		try {
			rows.push(JSON.parse(trimmed));
		} catch {
			// A torn row can only predate append discipline; skip it - the reader
			// must never crash the daemon over one bad line.
		}
	}
	return rows;
}

function isQueueRecord(value: unknown): value is QueueRecord {
	if (value === null || typeof value !== "object") return false;
	const record = value as Partial<QueueRecord>;
	return typeof record.repo === "string" && typeof record.mergeSha === "string";
}

function parseLastAppliedMap(file: string): Map<string, LastApplied> {
	const map = new Map<string, LastApplied>();
	let raw: unknown = null;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return map;
	}
	const entries = Array.isArray(raw) ? raw : [raw];
	for (const entry of entries) {
		if (
			entry !== null &&
			typeof entry === "object" &&
			typeof (entry as LastApplied).repo === "string" &&
			typeof (entry as LastApplied).lastAppliedSha === "string"
		) {
			map.set((entry as LastApplied).repo, entry as LastApplied);
		}
	}
	return map;
}

/** Load and collapse the ledger. Pure read; safe to call per request. */
export function loadQueue(dir: string): QueueView {
	const paths = pingQueuePaths(dir);
	const order: string[] = [];
	const byKey = new Map<string, QueueRecord>();
	for (const row of readJsonl(paths.queueFile)) {
		if (!isQueueRecord(row)) continue;
		const key = `${row.repo}\u0000${row.mergeSha}`;
		if (!byKey.has(key)) order.push(key);
		byKey.set(key, row);
	}
	const records = order.map((key) => byKey.get(key) as QueueRecord);
	const lastAppliedMap = parseLastAppliedMap(paths.lastAppliedFile);
	return {
		all: () => records.slice(),
		repos: () => [...new Set(records.map((record) => record.repo))],
		recordsFor: (repo) => records.filter((record) => record.repo === repo),
		find: (repo, mergeSha) => byKey.get(`${repo}\u0000${mergeSha}`),
		lastApplied: (repo) => lastAppliedMap.get(repo) ?? null,
	};
}

/**
 * Idempotent enqueue: a `repo + mergeSha` already recorded is a duplicate - no
 * bytes written (KB-42-01 dedupe, SC2 replay). The only exception is a
 * previously `failed` key, which re-enqueues so a fixed cause can retry.
 */
export function enqueuePing(dir: string, envelope: PingEnvelope, nowIso: string): EnqueueResult {
	const existing = loadQueue(dir).find(envelope.repo, envelope.mergeSha);
	if (existing && existing.status !== "failed") {
		return { status: "duplicate", existingStatus: existing.status };
	}
	const record: QueueRecord = {
		repo: envelope.repo,
		mergeSha: envelope.mergeSha,
		baseSha: envelope.baseSha,
		changedPaths: envelope.changedPaths ?? null,
		...(envelope.truncated === true ? { truncated: true } : {}),
		pr: envelope.pr ?? null,
		runId: envelope.runId,
		ts: envelope.ts,
		nonce: envelope.nonce,
		status: "queued",
		acceptedAt: nowIso,
	};
	const paths = pingQueuePaths(dir);
	mkdirSync(dirname(paths.queueFile), { recursive: true });
	appendFileSync(paths.queueFile, `${JSON.stringify(record)}\n`, "utf8");
	return { status: "accepted", record };
}

/** Atomically rewrite `last-applied.json` for one repo (multi-repo map on disk). */
export function recordLastApplied(dir: string, entry: LastApplied): void {
	const paths = pingQueuePaths(dir);
	const map = parseLastAppliedMap(paths.lastAppliedFile);
	map.set(entry.repo, entry);
	writeAtomically(paths.lastAppliedFile, `${JSON.stringify([...map.values()], null, 2)}\n`);
}

/**
 * Transition records by appending updated copies (append-only ledger; the
 * collapse in `loadQueue` makes last-write-wins the semantics). Transitions
 * for keys absent from the ledger are ignored - enqueue is the only writer of
 * fresh keys.
 */
export function markRecords(
	dir: string,
	updates: {
		repo: string;
		mergeSha: string;
		status: PingStatus;
		acceptedGeneration?: number;
		manifest?: QueueRecord["manifest"];
		error?: string;
	}[],
): void {
	const paths = pingQueuePaths(dir);
	const view = loadQueue(dir);
	const lines: string[] = [];
	for (const update of updates) {
		const base = view.find(update.repo, update.mergeSha);
		if (!base || base.status === update.status) continue;
		const next: QueueRecord = { ...base, status: update.status };
		if (update.acceptedGeneration !== undefined)
			next.acceptedGeneration = update.acceptedGeneration;
		if (update.manifest !== undefined) next.manifest = update.manifest;
		if (update.error !== undefined) next.error = update.error;
		lines.push(JSON.stringify(next));
	}
	if (lines.length === 0) return;
	mkdirSync(dirname(paths.queueFile), { recursive: true });
	appendFileSync(paths.queueFile, `${lines.join("\n")}\n`, "utf8");
}

/**
 * Plan one coalescing drain for a repo (§2): newest queued record is the
 * target; everything older in the queue coalesces into the single range apply.
 * The consumer derives `base` from `lastApplied` / the live pointer, never from
 * the plan - N merges during one daemon sleep produce one re-index (SC3).
 */
export function planDrain(queue: QueueView, repo: string): PingDrainPlan | null {
	const pending = queue.recordsFor(repo).filter((record) => record.status === "queued");
	if (pending.length === 0) return null;
	const target = pending[pending.length - 1] as QueueRecord;
	return { repo, target, coalesce: pending.slice(0, pending.length - 1) };
}

/** Nonce replay ledger: rolling, persisted `repo|nonce` pairs (§2 check 2). */
export class NonceLedger {
	private readonly file: string;
	private readonly seen = new Set<string>();
	private order: string[] = [];

	constructor(dir: string) {
		this.file = pingQueuePaths(dir).noncesFile;
		for (const row of readJsonl(this.file)) {
			if (typeof row !== "string" || row.length === 0 || row.length > 260) continue;
			if (this.seen.has(row)) continue;
			this.seen.add(row);
			this.order.push(row);
		}
		const excess = this.order.length - KB_PING_NONCE_LEDGER_LIMIT;
		if (excess > 0) {
			this.trim(excess);
			this.persist();
		}
	}

	/** True when this exact `repo|nonce` resend was already accepted. */
	rejects(repo: string, nonce: string): boolean {
		return this.seen.has(`${repo}|${nonce}`);
	}

	/** Record an accepted nonce; persists, trimming to the rolling window. */
	accept(repo: string, nonce: string): void {
		const key = `${repo}|${nonce}`;
		if (this.seen.has(key)) return;
		this.seen.add(key);
		this.order.push(key);
		mkdirSync(dirname(this.file), { recursive: true });
		appendFileSync(this.file, `${JSON.stringify(key)}\n`, "utf8");
		const excess = this.order.length - KB_PING_NONCE_LEDGER_LIMIT;
		if (excess > 0) {
			this.trim(excess);
			this.persist();
		}
	}

	private trim(count: number): void {
		for (const key of this.order.splice(0, count)) this.seen.delete(key);
	}

	private persist(): void {
		writeAtomically(this.file, `${this.order.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	}
}

/** Health payload served from the persisted ledger (§2, §5 evidence). */
export interface PingHealth {
	repos: {
		repo: string;
		queued: number;
		lastApplied: LastApplied | null;
		lastPing: { mergeSha: string; acceptedAt: string; pr: PingPrRef | null; runId: string } | null;
	}[];
}

export function pingHealth(dir: string): PingHealth {
	const queue = loadQueue(dir);
	return {
		repos: queue.repos().map((repo) => {
			const records = queue.recordsFor(repo);
			const last = records[records.length - 1] ?? null;
			return {
				repo,
				queued: records.filter((record) => record.status === "queued").length,
				lastApplied: queue.lastApplied(repo),
				lastPing: last
					? { mergeSha: last.mergeSha, acceptedAt: last.acceptedAt, pr: last.pr, runId: last.runId }
					: null,
			};
		}),
	};
}
