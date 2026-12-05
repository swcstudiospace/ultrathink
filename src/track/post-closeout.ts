// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Production post-closeout caller over the U8 drift report, the event
 * mirror, the snapshot bus, and the FSM cursor/checkpoints (phase 152).
 *
 * One closed Sub Issue produces one closeout: freeze the drift inputs into
 * a combined report, observe the events it would mirror, validate the
 * frozen report, publish exactly one snapshot + one mirror batch, then
 * seal. Every stage journals a cursor checkpoint before the next starts,
 * so an interruption resumes from the last journaled stage, never by
 * replaying completed stages.
 *
 * Two invariants the journal enforces:
 *
 * - Pre-publication failure is externally invisible: freeze/observe/
 *   validate touch no snapshot and no mirror. Only publish emits, and it
 *   emits snapshot-then-mirror inside one stage; a throw before publish
 *   leaves both sinks untouched.
 * - Resume never double-publishes: publish journals
 *   `PUBLISHED_UNSEALED` as soon as both emissions land. A resume that
 *   finds that stage skips publish entirely and continues at seal; the
 *   snapshot history and mirror stream gain no second record.
 *
 * Seal links supersession: a newly sealed closeout records the previously
 * sealed closeout it supersedes (`supersedes`), so the chain of
 * closeouts is walkable. Seal is also the post-publication drift gate:
 * if the live drift set differs from the frozen report at seal time, the
 * closeout is invalidated (`INVALIDATED` + `sealDrift`) instead of
 * sealing over a stale frozen view; the caller must run a superseding
 * closeout with fresh inputs.
 */

import { createHash } from "node:crypto";
import {
	appendCheckpoint,
	createCursorJournal,
	initialCursor,
	resumeCheck,
	type Cursor,
	type CursorJournal,
} from "../workflow/cursor.ts";
import { snapshotChecksum, type SnapshotRecord } from "../workflow/snapshot-bus.ts";
import { combinedDriftReport, type CombinedDriftReport, type StateDriftEntry } from "./combined.ts";
import {
	driftEventsFromReport,
	publishDriftEvents,
	renderDriftMirror,
	verifyDriftMirror,
	type DriftEvent,
	type DriftEventLog,
} from "./event-mirror.ts";
import type { DriftReport } from "./reconciler.ts";

/** The journaled stages of one post-closeout, in execution order. */
export type CloseoutStage = "freeze" | "observe" | "validate" | "publish" | "seal";

/** Marks stage order; `publish` is the only externally visible stage. */
export const CLOSEOUT_STAGES: readonly CloseoutStage[] = [
	"freeze",
	"observe",
	"validate",
	"publish",
	"seal",
];

/**
 * Where one closeout stands. `PUBLISHED_UNSEALED` is the interruption
 * state: publish has emitted but seal has not journaled. Every other
 * non-sealed value is simply the last completed stage; `INVALIDATED` is
 * terminal for that closeout (a superseding closeout carries the fix).
 */
export type CloseoutStatus =
	| "FROZEN"
	| "OBSERVED"
	| "VALIDATED"
	| "PUBLISHED_UNSEALED"
	| "SEALED"
	| "INVALIDATED";

/** One journaled closeout: frozen inputs, emissions, and seal verdict. */
export interface CloseoutRecord {
	readonly closeoutId: string;
	/** Graph the closeout snapshot is published under: `closeout:<closeoutId>`. */
	readonly graphId: string;
	/** The frozen drift report every later stage reads; never recomputed after freeze. */
	readonly report: CombinedDriftReport;
	/** Checksum of the rendered mirror of `report`; the snapshot payload. */
	readonly reportChecksum: string;
	/** Last completed stage, or `null` before freeze journals. */
	readonly stage: CloseoutStage | null;
	readonly status: CloseoutStatus | null;
	/** The snapshot publish emitted, when it has. */
	readonly snapshot?: SnapshotRecord;
	/** The mirror events publish emitted (seq range in the sink), when it has. */
	readonly mirrorEvents?: readonly DriftEvent[];
	/** Closeout this one supersedes (the previously sealed closeout), when one exists. */
	readonly supersedes?: string;
	/** When sealed, the seal's verdict detail; when invalidated, what drifted. */
	readonly sealDetail?: string;
}

/** The durable caller state: cursor journal + closeout records + seal chain. */
export interface PostCloseoutStore {
	readonly journal: CursorJournal;
	readonly cursor: Cursor;
	readonly closeouts: ReadonlyMap<string, CloseoutRecord>;
	/** Closeout ids in seal order (only sealed closeouts link forward). */
	readonly sealChain: readonly string[];
}

/** Inputs for one closeout: the live drift sets at freeze time. */
export interface PostCloseoutInput {
	readonly closeoutId: string;
	/** Tracking-side drift at freeze time (U5 reconciler output). */
	readonly tracking: DriftReport;
	/** STATE-side drift at freeze time (STATE-vs-records comparison). */
	readonly state: StateDriftEntry[];
}

/** Injected sinks and clocks; the bus and mirror are the production seams. */
export interface PostCloseoutDeps {
	/** Publishes the closeout snapshot; production is the snapshot bus. */
	readonly publishSnapshot: (graphId: string, payload: string) => Promise<SnapshotRecord>;
	/** Append-only drift projection log; production is the phase 147 mirror. */
	readonly mirror: DriftEventLog;
}

/** Test hooks: simulate interruption and capture the halted store for resume. */
export interface PostCloseoutHooks {
	readonly failAt?: CloseoutStage;
	/** Called with the journaled store just before `failAt` throws. */
	readonly capture?: (store: PostCloseoutStore) => void;
}

export function freshStore(): PostCloseoutStore {
	const cursor = initialCursor("post-closeout");
	return {
		journal: createCursorJournal(),
		cursor,
		closeouts: new Map(),
		sealChain: [],
	};
}

function sha(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Deterministic report identity: rendered mirror checksum. */
function reportChecksum(report: CombinedDriftReport): string {
	return sha(renderDriftMirror(driftEventsFromReport(report)));
}

/** Stage journal uses the cursor's node for the closeout, step for the stage. */
function journalStage(
	store: PostCloseoutStore,
	closeoutId: string,
	stage: CloseoutStage,
): PostCloseoutStore {
	const cursor: Cursor = {
		...store.cursor,
		graphId: "post-closeout",
		nodeId: closeoutId,
		stepIndex: CLOSEOUT_STAGES.indexOf(stage),
	};
	const journal = appendCheckpoint(store.journal, cursor, stage);
	const tip = journal[journal.length - 1];
	// appendCheckpoint stamps the checkpoint cursor with the entry seq.
	const stamped = tip?.kind === "checkpoint" ? tip.cursor : cursor;
	return { ...store, journal, cursor: stamped };
}

function withRecord(store: PostCloseoutStore, record: CloseoutRecord): PostCloseoutStore {
	const closeouts = new Map(store.closeouts);
	closeouts.set(record.closeoutId, record);
	return { ...store, closeouts };
}

function maybeFail(
	store: PostCloseoutStore,
	hooks: PostCloseoutHooks | undefined,
	stage: CloseoutStage,
): void {
	if (hooks?.failAt !== stage) return;
	hooks.capture?.(store);
	throw new Error(`simulated interruption after ${stage}`);
}

/**
 * Post-publication drift gate: does the live drift set still equal the
 * frozen report? Any difference — new, moved, or cleared entries —
 * invalidates the seal, because the published snapshot/mirror already
 * described the frozen view.
 */
export function sealDriftDetected(
	frozen: CombinedDriftReport,
	live: { tracking: DriftReport; state: StateDriftEntry[] },
): boolean {
	const fresh = combinedDriftReport(live.tracking, live.state);
	return reportChecksum(fresh) !== reportChecksum(frozen);
}

/** Outcome of one run/resume: the closeout record plus what this call emitted. */
export interface PostCloseoutOutcome {
	readonly record: CloseoutRecord;
	/** True when this call emitted the snapshot (publish ran now). */
	readonly publishedNow: boolean;
	/** True when this call emitted mirror events (publish ran now). */
	readonly mirroredNow: boolean;
}

function errorFor(closeoutId: string, message: string): Error {
	return new Error(`post-closeout ${closeoutId}: ${message}`);
}

/**
 * Runs one post-closeout through freeze → observe → validate → publish →
 * seal, journaling each stage. Idempotent: a `closeoutId` that already
 * sealed (or invalidated) returns its record without touching either
 * sink; a `PUBLISHED_UNSEALED` resume skips straight to seal.
 *
 * `live` supplies the drift sets seal re-checks; defaults to the frozen
 * inputs (no post-publication drift). Pass a fresh set when drift may
 * have moved after publish.
 */
export async function runPostCloseout(
	store: PostCloseoutStore,
	input: PostCloseoutInput,
	deps: PostCloseoutDeps,
	live?: { tracking: DriftReport; state: StateDriftEntry[] },
	hooks?: PostCloseoutHooks,
): Promise<{ store: PostCloseoutStore; outcome: PostCloseoutOutcome }> {
	const { closeoutId } = input;
	const existing = store.closeouts.get(closeoutId);

	// Terminal: sealed/invalidated closeouts replay nothing.
	if (
		existing !== undefined &&
		(existing.status === "SEALED" || existing.status === "INVALIDATED")
	) {
		return { store, outcome: { record: existing, publishedNow: false, mirroredNow: false } };
	}

	let current: PostCloseoutStore = store;
	let record: CloseoutRecord | undefined = existing;
	let publishedNow = false;
	let mirroredNow = false;

	// Fresh closeout guard: freeze must not silently adopt a different
	// input set under an id that already journaled.
	if (record === undefined && input.closeoutId.trim() === "") {
		throw errorFor(closeoutId, "closeoutId must not be blank");
	}

	// --- freeze -----------------------------------------------------------
	if (record === undefined || record.stage === null) {
		const report = combinedDriftReport(input.tracking, input.state);
		record = {
			closeoutId,
			graphId: `closeout:${closeoutId}`,
			report,
			reportChecksum: reportChecksum(report),
			stage: "freeze",
			status: "FROZEN",
		};
		current = withRecord(current, record);
		current = journalStage(current, closeoutId, "freeze");
		maybeFail(current, hooks, "freeze");
	}

	// --- observe ----------------------------------------------------------
	if (record.stage === "freeze") {
		// Pure observation of the frozen report; no sink writes here, so a
		// failure is externally invisible.
		const events = driftEventsFromReport(record.report);
		record = { ...record, stage: "observe", status: "OBSERVED" };
		// Keep the derivation honest: re-rendering must reproduce identity.
		if (reportChecksum(record.report) !== sha(renderDriftMirror(events))) {
			throw errorFor(closeoutId, "observe derivation diverged from frozen report");
		}
		current = withRecord(current, record);
		current = journalStage(current, closeoutId, "observe");
		maybeFail(current, hooks, "observe");
	}

	// --- validate ---------------------------------------------------------
	if (record.stage === "observe") {
		if (
			!verifyDriftMirror(record.report, renderDriftMirror(driftEventsFromReport(record.report)))
		) {
			throw errorFor(closeoutId, "frozen report failed mirror round-trip validation");
		}
		record = { ...record, stage: "validate", status: "VALIDATED" };
		current = withRecord(current, record);
		current = journalStage(current, closeoutId, "validate");
		maybeFail(current, hooks, "validate");
	}

	// --- publish ----------------------------------------------------------
	// The only externally visible stage. On resume from
	// PUBLISHED_UNSEALED this block is skipped: no second snapshot, no
	// second mirror batch, ever.
	if (record.stage === "validate") {
		const payload = renderDriftMirror(driftEventsFromReport(record.report));
		// Snapshot first, then mirror; both land before the journal marks
		// PUBLISHED_UNSEALED, so a crash before that mark is the only
		// window where publish emitted without journaling — the crash
		// point here is after the mark, never between the two emissions.
		const snapshot = await deps.publishSnapshot(record.graphId, payload);
		if (snapshot.checksum !== snapshotChecksum(payload)) {
			throw errorFor(closeoutId, "snapshot checksum mismatch at publish");
		}
		const mirrorEvents = publishDriftEvents(deps.mirror, record.report);
		record = {
			...record,
			stage: "publish",
			status: "PUBLISHED_UNSEALED",
			snapshot,
			mirrorEvents,
		};
		current = withRecord(current, record);
		current = journalStage(current, closeoutId, "publish");
		publishedNow = true;
		mirroredNow = mirrorEvents.length > 0;
		maybeFail(current, hooks, "publish");
	}

	// --- seal -------------------------------------------------------------
	const frozenInput = { tracking: record.report.tracking, state: record.report.state };
	const drift = sealDriftDetected(record.report, live ?? frozenInput);
	if (drift) {
		record = {
			...record,
			stage: "seal",
			status: "INVALIDATED",
			sealDetail: "live drift differs from frozen report at seal; superseding closeout required",
		};
		current = withRecord(current, record);
		// Invalidation still journals seal: the interruption state must
		// never be mistaken for a sealed closeout on resume.
		current = journalStage(current, closeoutId, "seal");
		return { store: current, outcome: { record, publishedNow, mirroredNow } };
	}

	const prior = current.sealChain[current.sealChain.length - 1];
	record = {
		...record,
		stage: "seal",
		status: "SEALED",
		...(prior !== undefined ? { supersedes: prior } : {}),
		sealDetail: "sealed over frozen report; no post-publication drift",
	};
	current = withRecord(current, record);
	current = journalStage(current, closeoutId, "seal");
	current = {
		...current,
		sealChain: [...current.sealChain, closeoutId],
	};
	return { store: current, outcome: { record, publishedNow, mirroredNow } };
}

/**
 * Resume helper: re-enter a closeout after interruption without
 * re-supplying inputs. The frozen report inside the record is the only
 * input; publish is skipped when already journaled.
 */
export async function resumePostCloseout(
	store: PostCloseoutStore,
	closeoutId: string,
	deps: PostCloseoutDeps,
	live?: { tracking: DriftReport; state: StateDriftEntry[] },
	hooks?: PostCloseoutHooks,
): Promise<{ store: PostCloseoutStore; outcome: PostCloseoutOutcome }> {
	const record = store.closeouts.get(closeoutId);
	if (record === undefined) {
		throw errorFor(closeoutId, "no journaled closeout to resume");
	}
	const check = resumeCheck(store.journal, store.cursor);
	if (!check.ok) {
		throw errorFor(
			closeoutId,
			`cursor does not resume contiguously: ${check.reason ?? "unknown gap"}`,
		);
	}
	// Re-run with frozen inputs: freeze is skipped because the record
	// already exists, so the frozen report is reused verbatim.
	return runPostCloseout(
		store,
		{ closeoutId, tracking: record.report.tracking, state: record.report.state },
		deps,
		live,
		hooks,
	);
}
