// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { PlaneMirrorEntry } from "../../../src/mcp/plane/webhook.ts";
import { failureLabel } from "../obs/log.ts";

export type RunStatus =
	| "queued"
	| "discovering"
	| "discussing"
	| "planning"
	| "executing"
	| "paused-for-decision"
	| "paused-for-blocker"
	| "complete"
	| "failed";

export interface Run {
	id: string;
	ownerId: string;
	request: string;
	route: string;
	status: RunStatus;
	currentPhase: string | null;
	reason: string | null;
	createdAt: number;
	updatedAt: number;
}

type PhaseStatus = "complete" | "failed";

export interface PhaseRecord {
	runId: string;
	phase: string;
	attempt: number;
	status: PhaseStatus;
	output: string | null;
	createdAt: number;
}

export class DuplicatePhaseError extends Error {}

/** Thrown when `PRAGMA quick_check` reports problems; the message names them and passes through `openStore` unchanged. */
class QuickCheckError extends Error {}

export interface Store {
	readonly db: Database;
	ping(): boolean;
	createRun(input: { ownerId: string; request: string; route: string }): Run;
	getRunForOwner(runId: string, ownerId: string): Run | null;
	listRunsForOwner(ownerId: string, limit: number): Run[];
	updateRun(
		runId: string,
		patch: { status?: RunStatus; currentPhase?: string | null; reason?: string | null },
	): void;
	recordPhase(input: {
		runId: string;
		phase: string;
		attempt: number;
		status: PhaseStatus;
		output: string | null;
	}): void;
	getPhase(runId: string, phase: string, attempt: number): PhaseRecord | null;
	listPhases(runId: string): PhaseRecord[];
	/** True when a Plane webhook `event_id` has already been recorded (the dedupe read, §6.2). */
	seenPlaneEvent(eventId: string): boolean;
	/**
	 * Records one accepted Plane delivery atomically: the `event_id` dedupe row and, when the
	 * delivery produced one, its mirror entry. Recording an already-seen `event_id` is a no-op
	 * that reports `duplicate: true`. Verify + dedupe + append is one transaction, so a storage
	 * failure leaves nothing recorded and Plane's retry is processed fresh (§6.2).
	 */
	recordPlaneDelivery(input: { eventId: string; receivedAt: number; entry?: PlaneMirrorEntry }): {
		duplicate: boolean;
	};
	/** The mirrored Plane events, oldest first: the reconciler's webhook drift input (§6.2). */
	listPlaneMirror(limit: number): PlaneMirrorEntry[];
	/**
	 * Records one outbound write of ours against a Plane entity — its external id and the state
	 * group written — the record the receiver's echo check compares incoming events against (§6.2).
	 */
	recordPlaneOutboundWrite(input: { externalId: string; stateGroup?: string; at: number }): void;
	/** The most recent outbound write recorded for an external id, or null when we never wrote it. */
	latestPlaneOutboundWrite(externalId: string): { stateGroup?: string; at: number } | null;
	/**
	 * `PRAGMA quick_check`: `ok` when the file structure is sound, else the first few problems SQLite reports, clipped
	 * to QUICK_CHECK_DETAIL_CHARS. An exception (closed handle, I/O error) is reported as `ok: false`; never throws.
	 */
	quickCheck(): { ok: true } | { ok: false; detail: string };
	/**
	 * `PRAGMA wal_checkpoint(PASSIVE)`: moves WAL frames into the main file without waiting on readers or writers.
	 * `ok` is false when the checkpoint was blocked (busy) or threw; never throws, and a false result is not corruption.
	 */
	checkpoint(): { ok: boolean };
	/** Runs `PRAGMA optimize` best-effort, then closes the handle. */
	close(): void;
}

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS runs (
	id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL,
	request TEXT NOT NULL,
	route TEXT NOT NULL,
	status TEXT NOT NULL,
	current_phase TEXT,
	reason TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS phases (
	run_id TEXT NOT NULL REFERENCES runs(id),
	phase TEXT NOT NULL,
	attempt INTEGER NOT NULL,
	status TEXT NOT NULL,
	output TEXT,
	created_at INTEGER NOT NULL,
	PRIMARY KEY(run_id, phase, attempt)
);
CREATE TABLE IF NOT EXISTS plane_webhook_events (
	event_id TEXT PRIMARY KEY,
	received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plane_webhook_mirror (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id TEXT NOT NULL,
	entry TEXT NOT NULL,
	received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plane_outbound_writes (
	external_id TEXT PRIMARY KEY,
	state_group TEXT,
	written_at INTEGER NOT NULL
);
`;

interface RunRow {
	id: string;
	owner_id: string;
	request: string;
	route: string;
	status: RunStatus;
	current_phase: string | null;
	reason: string | null;
	created_at: number;
	updated_at: number;
}

interface PhaseRow {
	run_id: string;
	phase: string;
	attempt: number;
	status: PhaseStatus;
	output: string | null;
	created_at: number;
}

function toRun(row: RunRow): Run {
	return {
		id: row.id,
		ownerId: row.owner_id,
		request: row.request,
		route: row.route,
		status: row.status,
		currentPhase: row.current_phase,
		reason: row.reason,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function toPhase(row: PhaseRow): PhaseRecord {
	return {
		runId: row.run_id,
		phase: row.phase,
		attempt: row.attempt,
		status: row.status,
		output: row.output,
		createdAt: row.created_at,
	};
}

function clampLimit(limit: number): number {
	if (Number.isNaN(limit)) return 1;
	return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function isUniqueViolation(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (
		"code" in error &&
		(error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || error.code === "SQLITE_CONSTRAINT_UNIQUE")
	) {
		return true;
	}
	return error.message.includes("UNIQUE constraint failed");
}

/** Size of the WAL file after a checkpoint; SQLite truncates it back to this when it has grown past it. */
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Problem rows `quick_check` is asked for, and the character cap on the detail built from them. */
const QUICK_CHECK_MAX_ROWS = 10;
const QUICK_CHECK_DETAIL_CHARS = 512;

interface QuickCheckRow {
	quick_check: string;
}

interface CheckpointRow {
	busy: number;
	log: number;
	checkpointed: number;
}

function quickCheck(db: Database): { ok: true } | { ok: false; detail: string } {
	let detail: string;
	try {
		const rows = db.query<QuickCheckRow, []>(`PRAGMA quick_check(${QUICK_CHECK_MAX_ROWS})`).all();
		if (rows.length === 1 && rows[0]?.quick_check === "ok") return { ok: true };
		detail =
			rows.length === 0
				? "quick_check returned no rows"
				: rows.map((row) => String(row.quick_check)).join("; ");
	} catch (error) {
		detail = failureLabel(error);
	}
	return {
		ok: false,
		detail:
			detail.length > QUICK_CHECK_DETAIL_CHARS
				? `${detail.slice(0, QUICK_CHECK_DETAIL_CHARS - 1)}…`
				: detail,
	};
}

function createStore(db: Database): Store {
	const insertRun = db.query(
		`INSERT INTO runs (id, owner_id, request, route, status, current_phase, reason, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)`,
	);
	const selectRunForOwner = db.query<RunRow, [string, string]>(
		"SELECT * FROM runs WHERE id = ? AND owner_id = ?",
	);
	const selectRunsForOwner = db.query<RunRow, [string, number]>(
		"SELECT * FROM runs WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
	);
	const insertPhase = db.query(
		`INSERT INTO phases (run_id, phase, attempt, status, output, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	const selectPhase = db.query<PhaseRow, [string, string, number]>(
		"SELECT * FROM phases WHERE run_id = ? AND phase = ? AND attempt = ?",
	);
	const selectPhases = db.query<PhaseRow, [string]>(
		"SELECT * FROM phases WHERE run_id = ? ORDER BY created_at, phase, attempt",
	);
	const selectPlaneEvent = db.query<{ event_id: string }, [string]>(
		"SELECT event_id FROM plane_webhook_events WHERE event_id = ?",
	);
	const insertPlaneEvent = db.query(
		"INSERT INTO plane_webhook_events (event_id, received_at) VALUES (?, ?)",
	);
	const insertPlaneMirror = db.query(
		"INSERT INTO plane_webhook_mirror (event_id, entry, received_at) VALUES (?, ?, ?)",
	);
	const selectPlaneMirror = db.query<{ entry: string }, [number]>(
		"SELECT entry FROM plane_webhook_mirror ORDER BY seq ASC LIMIT ?",
	);
	const upsertPlaneOutboundWrite = db.query(
		`INSERT INTO plane_outbound_writes (external_id, state_group, written_at) VALUES (?, ?, ?)
		 ON CONFLICT(external_id) DO UPDATE SET state_group = excluded.state_group, written_at = excluded.written_at`,
	);
	const selectPlaneOutboundWrite = db.query<
		{ state_group: string | null; written_at: number },
		[string]
	>("SELECT state_group, written_at FROM plane_outbound_writes WHERE external_id = ?");
	/** One delivery, recorded whole or not at all: dedupe row plus mirror entry (§6.2). */
	const recordDeliveryTx = db.transaction(
		(eventId: string, receivedAt: number, entryJson: string | null): { duplicate: boolean } => {
			if (selectPlaneEvent.get(eventId)) return { duplicate: true };
			insertPlaneEvent.run(eventId, receivedAt);
			if (entryJson !== null) insertPlaneMirror.run(eventId, entryJson, receivedAt);
			return { duplicate: false };
		},
	);

	return {
		db,

		ping(): boolean {
			try {
				db.query("SELECT 1").get();
				return true;
			} catch {
				return false;
			}
		},

		createRun(input): Run {
			const now = Date.now();
			const run: Run = {
				id: randomUUID(),
				ownerId: input.ownerId,
				request: input.request,
				route: input.route,
				status: "queued",
				currentPhase: null,
				reason: null,
				createdAt: now,
				updatedAt: now,
			};
			insertRun.run(run.id, run.ownerId, run.request, run.route, now, now);
			return run;
		},

		getRunForOwner(runId, ownerId): Run | null {
			const row = selectRunForOwner.get(runId, ownerId);
			return row ? toRun(row) : null;
		},

		listRunsForOwner(ownerId, limit): Run[] {
			return selectRunsForOwner.all(ownerId, clampLimit(limit)).map(toRun);
		},

		updateRun(runId, patch): void {
			const sets: string[] = ["updated_at = ?"];
			const params: (string | number | null)[] = [Date.now()];
			if (patch.status !== undefined) {
				sets.push("status = ?");
				params.push(patch.status);
			}
			if (patch.currentPhase !== undefined) {
				sets.push("current_phase = ?");
				params.push(patch.currentPhase);
			}
			if (patch.reason !== undefined) {
				sets.push("reason = ?");
				params.push(patch.reason);
			}
			params.push(runId);
			db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...params);
		},

		recordPhase(input): void {
			try {
				insertPhase.run(
					input.runId,
					input.phase,
					input.attempt,
					input.status,
					input.output,
					Date.now(),
				);
			} catch (error) {
				if (isUniqueViolation(error)) {
					throw new DuplicatePhaseError(
						`phase ${input.phase} attempt ${input.attempt} already recorded for run ${input.runId}`,
					);
				}
				throw new Error(`recordPhase: ${failureLabel(error)}`, { cause: error });
			}
		},

		getPhase(runId, phase, attempt): PhaseRecord | null {
			const row = selectPhase.get(runId, phase, attempt);
			return row ? toPhase(row) : null;
		},

		listPhases(runId): PhaseRecord[] {
			return selectPhases.all(runId).map(toPhase);
		},

		seenPlaneEvent(eventId): boolean {
			return selectPlaneEvent.get(eventId) !== null;
		},

		recordPlaneDelivery(input): { duplicate: boolean } {
			return recordDeliveryTx(
				input.eventId,
				input.receivedAt,
				input.entry ? JSON.stringify(input.entry) : null,
			);
		},

		listPlaneMirror(limit): PlaneMirrorEntry[] {
			return selectPlaneMirror
				.all(clampLimit(limit))
				.map((row) => JSON.parse(row.entry) as PlaneMirrorEntry);
		},

		recordPlaneOutboundWrite(input): void {
			upsertPlaneOutboundWrite.run(input.externalId, input.stateGroup ?? null, input.at);
		},

		latestPlaneOutboundWrite(externalId): { stateGroup?: string; at: number } | null {
			const row = selectPlaneOutboundWrite.get(externalId);
			if (!row) return null;
			return {
				...(row.state_group !== null ? { stateGroup: row.state_group } : {}),
				at: row.written_at,
			};
		},

		quickCheck(): { ok: true } | { ok: false; detail: string } {
			return quickCheck(db);
		},

		checkpoint(): { ok: boolean } {
			try {
				const row = db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(PASSIVE)").get();
				return { ok: row !== null && row.busy === 0 };
			} catch {
				return { ok: false };
			}
		},

		close(): void {
			try {
				db.exec("PRAGMA optimize;");
			} catch {
				// reason: Statistics are a hint; a failed optimize must not keep the handle open.
			}
			db.close();
		},
	};
}

/**
 * Opens (creating when absent) the SQLite store at `dbPath` in WAL mode and applies the migrations. The file is
 * verified with `PRAGMA quick_check` before any migration runs, so a corrupt database fails fast with
 * `sqlite quick_check failed: <detail>` instead of a confusing migration error later.
 */
export function openStore(dbPath: string): Store {
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create: true });
	try {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`);
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA foreign_keys = ON;");
		const check = quickCheck(db);
		if (!check.ok) throw new QuickCheckError(`sqlite quick_check failed: ${check.detail}`);
		db.exec(MIGRATIONS);
	} catch (error) {
		db.close();
		if (error instanceof QuickCheckError) throw error;
		throw new Error(`openStore: ${failureLabel(error)}`, { cause: error });
	}
	return createStore(db);
}
