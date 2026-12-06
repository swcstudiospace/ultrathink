// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { withLockMutation } from "../claude/atomic.ts";
import { isDecisionProvenance, type DecisionProvenance } from "../decisions/provenance.ts";
import {
	appendAuditEntry,
	isAppendOnlyExtension,
	isAuditLogEntry,
	isValidAuditLog,
	type AuditLogEntry,
	type AuditLogInput,
} from "./audit-log.ts";
import { isCursor, isCursorEntry } from "./cursor.ts";
import { refusalCodeForMessage } from "./gates.ts";
import {
	type AttemptDelta,
	type AuditRecord,
	type ClosedBy,
	type HtilEntry,
	type HtilStepContext,
	type OverrideDecision,
	type PhaseLoopState,
	type PhaseName,
	type RuntimeRepair,
	isVisitedPhaseSequence,
} from "./phase-loop.ts";

export type CheckpointReason = "pause" | "kill";

/** Written by a pause or a catchable kill. The next accepted transition saves without it. */
export interface Checkpoint {
	reason: CheckpointReason;
	/** Caller-supplied time of the checkpoint, ISO 8601. */
	at: string;
}

/** One stored record: the phase state, a checkpoint when a pause or kill wrote one, and the append-only audit log when one was recorded. */
export interface PhaseLoopRecord extends PhaseLoopState {
	checkpoint?: Checkpoint;
	/** Append-only audit log entries (E7). Absent until one is appended; only ever extended, never rewritten. */
	auditLog?: AuditLogEntry[];
}

/** A record as read from disk. Records written before phase 111 have no humanItems. */
type StoredRecord = Omit<PhaseLoopRecord, "humanItems"> & { humanItems?: HtilEntry[] };

/**
 * Forward-incompatibility boundary: readers at schema v1 only accept
 * `schemaVersion === 1` (or absent) and quarantine anything else, so a v2
 * record restored by a v1 reader is set aside, never misread. This file keeps
 * that quarantine behavior unchanged: unknown versions and unknown keys still
 * quarantine here too.
 */

/**
 * Pure forward migration of a parsed record to schema v2. Derives the
 * cumulative `transitionStats` and `transitionSeq` from the bounded transition
 * ring when they are absent, stamps `schemaVersion` 2, preserves the
 * checkpoint, and normalizes each ring entry's `refusalCodes` to the stable
 * codes for its `refusals` when absent (never prose duplicates). Domain fields
 * are left byte-identical; the ring entries are cloned so the input is never
 * mutated. Idempotent: a v2 record
 * with counters already present keeps them, so cumulative totals that exceed
 * the evicted ring survive a reload.
 */
export function migrateRecordToV2(stored: PhaseLoopRecord): PhaseLoopRecord {
	const transitions = stored.transitions?.map((item) => ({
		...item,
		refusals: [...item.refusals],
		refusalCodes:
			item.refusalCodes === undefined
				? item.refusals.map(refusalCodeForMessage)
				: [...item.refusalCodes],
	}));
	let transitionStats =
		stored.transitionStats === undefined ? undefined : { ...stored.transitionStats };
	let transitionSeq = stored.transitionSeq;
	if (transitions !== undefined) {
		if (transitionStats === undefined) {
			const accepted = transitions.filter((item) => item.accepted).length;
			transitionStats = {
				attempts: transitions.length,
				accepted,
				refused: transitions.length - accepted,
			};
		}
		if (transitionSeq === undefined) {
			let maxSeq = 0;
			for (const item of transitions) {
				if (typeof item.seq === "number" && item.seq > maxSeq) maxSeq = item.seq;
			}
			transitionSeq = Math.max(maxSeq, transitions.length);
		}
	}
	return {
		...stored,
		...(transitions === undefined ? {} : { transitions }),
		...(transitionStats === undefined ? {} : { transitionStats }),
		...(transitionSeq === undefined ? {} : { transitionSeq }),
		schemaVersion: 2,
	};
}

/**
 * Whether a record is already at schema v3 (the top layer needs no migration).
 */
export function isV3(record: PhaseLoopRecord): boolean {
	return record.schemaVersion === 3;
}

/**
 * Pure forward migration of a parsed record to schema v3. Runs the v2
 * migration first (so the transition ring and counters normalize exactly as
 * they always have), then stamps schema 3, derives `workbookRef` from the
 * latest loop-back delta's digest when one was recorded, and starts
 * `preconditionOutcomes` empty (v2 recorded none). A v3 record is returned
 * as-is, so a v3 load is identity and a migrated v2 record is never
 * rewritten in place. Idempotent: migrating twice equals migrating once.
 */
export function migrateRecordToV3(stored: PhaseLoopRecord): PhaseLoopRecord {
	if (isV3(stored)) return stored;
	const v2 = migrateRecordToV2(stored);
	const workbookRef = v2.workbookRef ?? v2.attemptHistory?.at(-1)?.workbookDigest;
	return {
		...v2,
		schemaVersion: 3,
		...(workbookRef === undefined ? {} : { workbookRef }),
		preconditionOutcomes: v2.preconditionOutcomes ?? {},
	};
}

/**
 * Outcome of reading one record. A quarantined record was unparseable or of the wrong shape; it
 * was moved aside under a new name with its bytes intact. `quarantinedAs` is the store's
 * locator for that moved copy.
 */
export type LoadOutcome =
	| { status: "found"; record: PhaseLoopRecord }
	| { status: "absent" }
	| { status: "quarantined"; quarantinedAs: string };

/** Durable home for phase loop records, one per runtime id. */
export interface PhaseLoopStore {
	load(runtimeId: string): LoadOutcome;
	/** Commits the record before returning. Throws when the write fails. */
	save(runtimeId: string, record: PhaseLoopRecord): void;
	/** The SHA-256 hex digest of the current record file, or undefined when it is absent. */
	digest?(runtimeId: string): string | undefined;
	/** Atomically commits only when the current record still has the expected digest; a mismatch returns false. */
	saveIfUnchanged?(
		runtimeId: string,
		record: PhaseLoopRecord,
		expectedDigest: string | undefined,
	): boolean;
	/**
	 * Guarded append-only audit path: appends one entry to the stored record's
	 * audit log under the record's lock and returns the appended entry. Throws
	 * when the record is absent or corrupt, so an audit entry never starts a
	 * fresh record or overwrites a quarantined one.
	 */
	appendAuditLog?(runtimeId: string, input: AuditLogInput): AuditLogEntry;
}

/**
 * Appends one audit entry to a record and returns the next record. The
 * input record and its prior entries are never mutated; the result's
 * `auditLog` extends the prior log append-only (checked), so a caller
 * cannot truncate, reorder, or edit a prior entry through this path.
 */
export function appendAuditLogToRecord(
	record: PhaseLoopRecord,
	input: AuditLogInput,
): PhaseLoopRecord {
	const prior = record.auditLog ?? [];
	const next = appendAuditEntry(prior, input);
	if (!isAppendOnlyExtension(prior, next)) {
		throw new Error(`audit log for ${record.runtimeId} is not append-only`);
	}
	return { ...record, auditLog: [...next] };
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** How many times a blind save retries a held per-record guard before giving up. */
const SAVE_LOCK_ATTEMPTS = 50;
const LIFECYCLES: Record<string, true> = {
	ready: true,
	discussing: true,
	planning: true,
	executing: true,
	verifying: true,
	"awaiting-decision": true,
	blocked: true,
	paused: true,
	failed: true,
	completed: true,
	"cleaned-up": true,
};
const RECORD_KEYS: Record<string, true> = {
	runtimeId: true,
	phaseOrder: true,
	executeStarts: true,
	shipStarts: true,
	operatorConfirmations: true,
	humanItems: true,
	closedBy: true,
	audits: true,
	overrides: true,
	runtimeSessionId: true,
	runtimeRepair: true,
	schemaVersion: true,
	transitions: true,
	transitionSeq: true,
	transitionStats: true,
	cleanedUpAt: true,
	cleanedUpBy: true,
	cleanedUpReason: true,
	graphId: true,
	correlationId: true,
	attemptHistory: true,
	auditLog: true,
	checkpoint: true,
	workbookRef: true,
	preconditionOutcomes: true,
	decisionProvenanceByNode: true,
	cursor: true,
	cursorJournal: true,
};
function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Hex of the UTF-8 id: filename-safe, injective, and unable to escape the directory. */
function recordName(runtimeId: string): string {
	return `${Buffer.from(runtimeId, "utf8").toString("hex")}.json`;
}

function isCheckpoint(value: unknown): value is Checkpoint {
	if (typeof value !== "object" || value === null) return false;
	const checkpoint = value as Record<string, unknown>;
	return (
		(checkpoint.reason === "pause" || checkpoint.reason === "kill") &&
		typeof checkpoint.at === "string"
	);
}

const HTIL_KEYS: Record<string, true> = {
	id: true,
	owner: true,
	state: true,
	evidenceId: true,
	decisionId: true,
	resolvedBy: true,
	resolvedAt: true,
	afterShip: true,
	createdAt: true,
	dueAt: true,
	severity: true,
	escalatedTo: true,
	escalationCount: true,
	stepContext: true,
	budgetExit: true,
};

/** Strict ISO 8601 timestamp (`YYYY-MM-DDTHH:MM[:SS[.fff]](Z|±HH[:MM])`): lenient `Date.parse` forms (date-only, prose) are rejected; the parse guard still drops regex-passing impossible dates (month 13). Mirrors `phase-loop.ts` `isIsoTime`. */
const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
function isIsoString(value: unknown): value is string {
	return typeof value === "string" && STRICT_ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/** Workbook and step context on a manual-gate HTIL entry (E4). */
function isHtilStepContext(value: unknown): value is HtilStepContext {
	if (typeof value !== "object" || value === null) return false;
	const context = value as Record<string, unknown>;
	return (
		Object.keys(context).every(
			(key) =>
				key === "workbookDigest" ||
				key === "workbookId" ||
				key === "stepId" ||
				key === "artifact" ||
				key === "digestField",
		) &&
		typeof context.workbookDigest === "string" &&
		typeof context.workbookId === "string" &&
		typeof context.stepId === "string" &&
		typeof context.artifact === "string" &&
		typeof context.digestField === "string"
	);
}

/** One Verify -> Execute rework delta in the attempt history (E4). */
function isAttemptDelta(value: unknown): value is AttemptDelta {
	if (typeof value !== "object" || value === null) return false;
	const delta = value as Record<string, unknown>;
	const isStringArray = (v: unknown): boolean =>
		Array.isArray(v) && v.every((item) => typeof item === "string");
	const isDigestRecord = (v: unknown): boolean =>
		typeof v === "object" &&
		v !== null &&
		Object.values(v).every((item) => typeof item === "string");
	return (
		Object.keys(delta).every(
			(key) =>
				key === "attempt" ||
				key === "phase" ||
				key === "workbookDigest" ||
				key === "failedStepIds" ||
				key === "carriedStepIds" ||
				key === "carriedEvidenceByStepId" ||
				key === "at",
		) &&
		isCount(delta.attempt) &&
		delta.phase === "Execute" &&
		typeof delta.workbookDigest === "string" &&
		isStringArray(delta.failedStepIds) &&
		isStringArray(delta.carriedStepIds) &&
		isDigestRecord(delta.carriedEvidenceByStepId) &&
		(delta.at === undefined || typeof delta.at === "string")
	);
}

const BUDGET_EXIT_KEYS: Record<string, true> = {
	kind: true,
	tokenLimit: true,
	costLimitUsd: true,
	decisionId: true,
};

/** The declared exit a budget entry was resolved by (UT-9): an extension naming at least one positive limit, or a scope-cut citing its decision. */
function isBudgetExit(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const exit = value as Record<string, unknown>;
	if (!Object.keys(exit).every((key) => BUDGET_EXIT_KEYS[key] === true)) return false;
	if (exit.kind === "extension") {
		const hasLimit = exit.tokenLimit !== undefined || exit.costLimitUsd !== undefined;
		const limitsValid =
			(exit.tokenLimit === undefined ||
				(typeof exit.tokenLimit === "number" &&
					Number.isFinite(exit.tokenLimit) &&
					exit.tokenLimit > 0)) &&
			(exit.costLimitUsd === undefined ||
				(typeof exit.costLimitUsd === "number" &&
					Number.isFinite(exit.costLimitUsd) &&
					exit.costLimitUsd > 0));
		return hasLimit && limitsValid && exit.decisionId === undefined;
	}
	if (exit.kind === "scope-cut") {
		return (
			typeof exit.decisionId === "string" &&
			exit.decisionId.trim() !== "" &&
			exit.tokenLimit === undefined &&
			exit.costLimitUsd === undefined
		);
	}
	return false;
}

function isHtilEntry(value: unknown): value is HtilEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	if (!Object.keys(entry).every((key) => HTIL_KEYS[key] === true)) return false;
	return (
		typeof entry.id === "string" &&
		typeof entry.owner === "string" &&
		(entry.state === "open" || entry.state === "done" || entry.state === "deferred") &&
		(entry.evidenceId === undefined || typeof entry.evidenceId === "string") &&
		(entry.decisionId === undefined || typeof entry.decisionId === "string") &&
		(entry.resolvedBy === undefined || typeof entry.resolvedBy === "string") &&
		(entry.resolvedAt === undefined || isIsoString(entry.resolvedAt)) &&
		(entry.afterShip === undefined || entry.afterShip === true) &&
		(entry.createdAt === undefined || isIsoString(entry.createdAt)) &&
		(entry.dueAt === undefined || isIsoString(entry.dueAt)) &&
		(entry.severity === undefined ||
			entry.severity === "critical" ||
			entry.severity === "high" ||
			entry.severity === "normal") &&
		(entry.escalatedTo === undefined ||
			(typeof entry.escalatedTo === "string" && entry.escalatedTo.trim() !== "")) &&
		(entry.escalationCount === undefined || isCount(entry.escalationCount)) &&
		(entry.stepContext === undefined || isHtilStepContext(entry.stepContext)) &&
		(entry.budgetExit === undefined || isBudgetExit(entry.budgetExit))
	);
}

function isClosedBy(value: unknown): value is ClosedBy {
	if (typeof value !== "object" || value === null) return false;
	const closedBy = value as Record<string, unknown>;
	return (
		(closedBy.kind === "audit" || closedBy.kind === "validation" || closedBy.kind === "override") &&
		typeof closedBy.recordId === "string" &&
		typeof closedBy.recordedAt === "string"
	);
}

const AUDIT_KEYS: Record<string, true> = {
	id: true,
	kind: true,
	result: true,
	recordedAt: true,
	evidenceRef: true,
};

function isAuditRecord(value: unknown): value is AuditRecord {
	if (typeof value !== "object" || value === null) return false;
	const audit = value as Record<string, unknown>;
	if (!Object.keys(audit).every((key) => AUDIT_KEYS[key] === true)) return false;
	return (
		typeof audit.id === "string" &&
		(audit.kind === "audit" || audit.kind === "validation") &&
		(audit.result === "pass" || audit.result === "fail") &&
		typeof audit.recordedAt === "string" &&
		(audit.evidenceRef === undefined || typeof audit.evidenceRef === "string")
	);
}

/** A nonblank string. Runtime armor for callers that bypass the type checker. */
function isNonBlankString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/**
 * An override decision: the four legacy fields plus the optional quorum, expiry,
 * and revocation fields. New fields are validated only when present, so legacy
 * records stay loadable; a partially revoked decision (only some of
 * revokedAt/revokedBy/revokeReason) never loads.
 */
function isOverrideDecision(value: unknown): value is OverrideDecision {
	if (typeof value !== "object" || value === null) return false;
	const decision = value as Record<string, unknown>;
	if (
		typeof decision.decisionId !== "string" ||
		typeof decision.owner !== "string" ||
		typeof decision.decidedAt !== "string" ||
		typeof decision.reason !== "string"
	)
		return false;
	if (decision.expiresAt !== undefined && !isIsoString(decision.expiresAt)) return false;
	if (
		decision.quorumRequired !== undefined &&
		(!Number.isInteger(decision.quorumRequired) || (decision.quorumRequired as number) < 1)
	)
		return false;
	if (
		decision.approvals !== undefined &&
		(!Array.isArray(decision.approvals) || !decision.approvals.every(isNonBlankString))
	)
		return false;
	const revocation = [decision.revokedAt, decision.revokedBy, decision.revokeReason].filter(
		(field) => field !== undefined,
	);
	if (revocation.length > 0) {
		if (revocation.length !== 3) return false;
		if (!isIsoString(decision.revokedAt)) return false;
		if (!isNonBlankString(decision.revokedBy) || !isNonBlankString(decision.revokeReason))
			return false;
	}
	return true;
}

function isRuntimeRepair(value: unknown): value is RuntimeRepair {
	if (typeof value !== "object" || value === null) return false;
	const repair = value as Record<string, unknown>;
	return typeof repair.reason === "string" && typeof repair.at === "string";
}

/** P3 transition sources: which caller made the attempt. */
const TRANSITION_SOURCES: Record<string, true> = {
	omp: true,
	ship: true,
	direct: true,
};

function isTransitionStats(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const stats = value as Record<string, unknown>;
	if (
		!Object.keys(stats).every(
			(key) => key === "attempts" || key === "accepted" || key === "refused",
		)
	)
		return false;
	const attempts = stats.attempts;
	const accepted = stats.accepted;
	const refused = stats.refused;
	return (
		isCount(attempts) && isCount(accepted) && isCount(refused) && attempts === accepted + refused
	);
}

/**
 * Cross-field consistency between the P3 counters, checked only where the counters are present.
 * The bounded transitions ring is a subset of the cumulative stats, so its counts never exceed them.
 */
function isTransitionConsistency(row: Record<string, unknown>): boolean {
	const transitions = row.transitions;
	const transitionSeq = row.transitionSeq;
	const stats = row.transitionStats;
	if (Array.isArray(transitions) && transitionSeq !== undefined) {
		for (const item of transitions) {
			const seq = (item as Record<string, unknown>).seq;
			if (seq !== undefined && (seq as number) > (transitionSeq as number)) return false;
		}
	}
	if (stats === undefined) return true;
	const counters = stats as { attempts: number; accepted: number; refused: number };
	if (transitionSeq !== undefined && counters.attempts !== transitionSeq) return false;
	if (!Array.isArray(transitions)) return true;
	const accepted = transitions.filter(
		(item) => (item as Record<string, unknown>).accepted === true,
	).length;
	const refused = transitions.length - accepted;
	return (
		transitions.length <= counters.attempts &&
		accepted <= counters.accepted &&
		refused <= counters.refused
	);
}

/**
 * A snapshot pointer pinned on a joint loop⇔graph-store commit: the graph id, the
 * loop sequence it was recorded under, the transition timestamp, and the pinned
 * graph digest when one was pinned.
 */
function isGraphStatePtr(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	return (
		Object.keys(row).every(
			(key) => key === "graphId" || key === "loopSeq" || key === "at" || key === "graphDigest",
		) &&
		typeof row.graphId === "string" &&
		(row.graphId as string).trim() !== "" &&
		isCount(row.loopSeq) &&
		typeof row.at === "string" &&
		(row.at as string) !== "" &&
		(row.graphDigest === undefined ||
			(typeof row.graphDigest === "string" && (row.graphDigest as string).trim() !== ""))
	);
}

function isTransition(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	const keys = Object.keys(row);
	return (
		keys.every(
			(key) =>
				key === "at" ||
				key === "from" ||
				key === "event" ||
				key === "to" ||
				key === "accepted" ||
				key === "refusals" ||
				key === "seq" ||
				key === "source" ||
				key === "traceId" ||
				key === "refusalCodes" ||
				key === "graphPtr",
		) &&
		typeof row.at === "string" &&
		row.at !== "" &&
		typeof row.from === "string" &&
		LIFECYCLES[row.from] === true &&
		typeof row.event === "string" &&
		row.event !== "" &&
		typeof row.to === "string" &&
		LIFECYCLES[row.to] === true &&
		typeof row.accepted === "boolean" &&
		Array.isArray(row.refusals) &&
		row.refusals.every((item) => typeof item === "string") &&
		(row.seq === undefined || isCount(row.seq)) &&
		(row.source === undefined ||
			(typeof row.source === "string" && TRANSITION_SOURCES[row.source] === true)) &&
		(row.traceId === undefined || (typeof row.traceId === "string" && row.traceId.trim() !== "")) &&
		(row.refusalCodes === undefined ||
			(Array.isArray(row.refusalCodes) &&
				row.refusalCodes.every((item) => typeof item === "string" && item.trim() !== ""))) &&
		(row.graphPtr === undefined || isGraphStatePtr(row.graphPtr))
	);
}

/**
 * Schema-v3 precondition outcomes: a map from precondition name to
 * pass/fail plus the failing reason. An outcome is `{ok}` with an optional
 * string reason, and carries no other keys.
 */
function isPreconditionOutcomes(value: unknown): value is PhaseLoopRecord["preconditionOutcomes"] {
	if (typeof value !== "object" || value === null) return false;
	return Object.values(value as Record<string, unknown>).every((outcome) => {
		if (typeof outcome !== "object" || outcome === null) return false;
		const row = outcome as Record<string, unknown>;
		return (
			Object.keys(row).every((key) => key === "ok" || key === "reason") &&
			typeof row.ok === "boolean" &&
			(row.reason === undefined || typeof row.reason === "string")
		);
	});
}

/** Decision provenance by graph node id: every value a known provenance. */
function isDecisionProvenanceByNode(
	value: unknown,
): value is Partial<Record<string, DecisionProvenance>> {
	if (typeof value !== "object" || value === null) return false;
	return Object.values(value as Record<string, unknown>).every(isDecisionProvenance);
}

function isPhaseLoopRecord(value: unknown): value is StoredRecord {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	if (!Object.keys(row).every((key) => RECORD_KEYS[key] === true)) return false;
	return (
		typeof row.runtimeId === "string" &&
		Array.isArray(row.phaseOrder) &&
		isVisitedPhaseSequence(row.phaseOrder as PhaseName[]) &&
		isCount(row.executeStarts) &&
		isCount(row.shipStarts) &&
		isCount(row.operatorConfirmations) &&
		(row.checkpoint === undefined || isCheckpoint(row.checkpoint)) &&
		(row.humanItems === undefined ||
			(Array.isArray(row.humanItems) && row.humanItems.every(isHtilEntry))) &&
		(row.closedBy === undefined || isClosedBy(row.closedBy)) &&
		(row.audits === undefined || (Array.isArray(row.audits) && row.audits.every(isAuditRecord))) &&
		(row.overrides === undefined ||
			(Array.isArray(row.overrides) && row.overrides.every(isOverrideDecision))) &&
		(row.runtimeSessionId === undefined || typeof row.runtimeSessionId === "string") &&
		(row.runtimeRepair === undefined || isRuntimeRepair(row.runtimeRepair)) &&
		(row.schemaVersion === undefined ||
			row.schemaVersion === 1 ||
			row.schemaVersion === 2 ||
			row.schemaVersion === 3) &&
		(row.transitions === undefined ||
			(Array.isArray(row.transitions) && row.transitions.every(isTransition))) &&
		(row.transitionSeq === undefined || isCount(row.transitionSeq)) &&
		(row.transitionStats === undefined || isTransitionStats(row.transitionStats)) &&
		(row.cleanedUpAt === undefined || typeof row.cleanedUpAt === "string") &&
		(row.cleanedUpBy === undefined || typeof row.cleanedUpBy === "string") &&
		(row.cleanedUpReason === undefined || typeof row.cleanedUpReason === "string") &&
		(row.graphId === undefined ||
			(typeof row.graphId === "string" && (row.graphId as string).trim() !== "")) &&
		(row.correlationId === undefined ||
			(typeof row.correlationId === "string" && (row.correlationId as string).trim() !== "")) &&
		(row.attemptHistory === undefined ||
			(Array.isArray(row.attemptHistory) && row.attemptHistory.every(isAttemptDelta))) &&
		(row.workbookRef === undefined ||
			(typeof row.workbookRef === "string" && (row.workbookRef as string).trim() !== "")) &&
		(row.preconditionOutcomes === undefined || isPreconditionOutcomes(row.preconditionOutcomes)) &&
		(row.decisionProvenanceByNode === undefined ||
			isDecisionProvenanceByNode(row.decisionProvenanceByNode)) &&
		(row.auditLog === undefined ||
			(Array.isArray(row.auditLog) &&
				row.auditLog.every(isAuditLogEntry) &&
				isValidAuditLog(row.auditLog as AuditLogEntry[]))) &&
		(row.cursor === undefined || isCursor(row.cursor)) &&
		(row.cursorJournal === undefined ||
			(Array.isArray(row.cursorJournal) && row.cursorJournal.every(isCursorEntry))) &&
		isTransitionConsistency(row)
	);
}

/**
 * Unparseable, wrong-shape, or mismatched text yields undefined, which means quarantine. A record
 * without humanItems was written before phase 111 and reads with an empty list.
 */
function parseRecord(text: string, runtimeId: string): PhaseLoopRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isPhaseLoopRecord(value) || value.runtimeId !== runtimeId) return undefined;
	return { ...value, humanItems: value.humanItems ?? [] };
}

function fsyncDirectory(dir: string): void {
	const fd = openSync(dir, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** The SHA-256 of the record file's exact bytes, or undefined when the file is absent. */
function digestOfRecord(path: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Atomically replaces one record file with the next record. */
function writeRecord(stateDir: string, target: string, record: PhaseLoopRecord): void {
	const temp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		const fd = openSync(temp, "wx", FILE_MODE);
		try {
			writeFileSync(fd, `${JSON.stringify(record)}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	fsyncDirectory(stateDir);
}

/** The one file call a store makes that a test can race: moving a corrupt record aside. */
export interface PhaseLoopFs {
	renameSync(from: string, to: string): void;
}

const defaultFs: PhaseLoopFs = { renameSync };

/** Moves a corrupt record aside under a unique name. Its bytes are kept and never overwritten. */
function quarantine(path: string, fs: PhaseLoopFs): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const target = `${path}.corrupt-${stamp}-${randomBytes(4).toString("hex")}`;
	fs.renameSync(path, target);
	return target;
}

/** The outcome for a record that is not at its name: its latest quarantined copy, or absent when there is none. */
function outcomeWithoutRecord(path: string): LoadOutcome {
	const copies = quarantinedCopies(path);
	const latest = copies[copies.length - 1];
	if (latest === undefined) return { status: "absent" };
	return { status: "quarantined", quarantinedAs: latest };
}

/** Quarantined copies of one record path, oldest first. A missing directory has none. */
function quarantinedCopies(path: string): string[] {
	const dir = dirname(path);
	const prefix = `${basename(path)}.corrupt-`;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	return names
		.filter((name) => name.startsWith(prefix))
		.sort()
		.map((name) => join(dir, name));
}

/**
 * One JSON record per runtime id under stateDir. A save writes a temp file in the same
 * directory, fsyncs it, renames it over the record, and fsyncs the directory, so a reader sees
 * the old record or the new one. A filesystem without directory fsync makes save throw.
 * Reads address the record by exact name, so a temp file left by a crash is never read.
 *
 * An unparseable or wrong-shape record is renamed to `<record>.corrupt-<timestamp>-<random>`
 * and reported as quarantined, so it is never silently overwritten. The block is sticky: while
 * a quarantined copy exists and no record is present, every load of that id reports the same
 * copy. A valid record written over the record name, or removal of the copy by an operator,
 * ends it. A missing record with no copy is absent. Any other read failure throws, so a
 * permissions error cannot restart the loop from empty.
 */
export function fileStore(stateDir: string, fs: PhaseLoopFs = defaultFs): PhaseLoopStore {
	return {
		load(runtimeId): LoadOutcome {
			const path = join(stateDir, recordName(runtimeId));
			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				return outcomeWithoutRecord(path);
			}
			const record = parseRecord(text, runtimeId);
			// Dual-read: v1 (or unversioned) records load, but callers only ever see
			// the v3-migrated in-memory copy. The file itself is left untouched here;
			// it is rewritten only by the next commit that saves (no mass rewrite).
			if (record) return { status: "found", record: migrateRecordToV3(record) };
			try {
				return { status: "quarantined", quarantinedAs: quarantine(path, fs) };
			} catch (error) {
				// reason: a concurrent load moved the record aside first, so its copy is the one this load reports
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				return outcomeWithoutRecord(path);
			}
		},
		save(runtimeId, record) {
			mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
			const target = join(stateDir, recordName(runtimeId));
			// The guard is keyed by the record file, so sessions writing different records
			// never block each other. The callback never calls back into the store: the
			// guard is non-reentrant, so a nested store call would fail its own lock.
			const guard = new Int32Array(new SharedArrayBuffer(4));
			for (let attempt = 0; attempt < SAVE_LOCK_ATTEMPTS; attempt++) {
				const wrote = withLockMutation(target, () => {
					writeRecord(stateDir, target, record);
					return true;
				});
				if (wrote === true) return;
				Atomics.wait(guard, 0, 0, 5);
			}
			throw new Error(`phase record for ${runtimeId} is locked; save not recorded`);
		},
		digest(runtimeId) {
			return digestOfRecord(join(stateDir, recordName(runtimeId)));
		},
		saveIfUnchanged(runtimeId, record, expectedDigest) {
			mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
			const target = join(stateDir, recordName(runtimeId));
			// Per-record read-modify-write: the digest check and the write hold the same
			// record-keyed guard, so a concurrent writer to this record loses CAS and
			// retries on the fresh row instead of silently overwriting it. Writers to
			// other records hold other guards and never wait here. The mutation callback
			// never calls back into the store: the guard is non-reentrant.
			const wrote = withLockMutation(target, () => {
				if (digestOfRecord(target) !== expectedDigest) return false;
				writeRecord(stateDir, target, record);
				return true;
			});
			return wrote === true;
		},
		appendAuditLog(runtimeId, input) {
			mkdirSync(stateDir, { recursive: true, mode: DIR_MODE });
			const target = join(stateDir, recordName(runtimeId));
			// Guarded read-modify-write under the same per-record guard: the load,
			// append-only check, and write hold together, so a concurrent append
			// cannot interleave and lose an entry. Absent/corrupt records throw
			// instead of starting fresh or overwriting a quarantined file.
			const guard = new Int32Array(new SharedArrayBuffer(4));
			for (let attempt = 0; attempt < SAVE_LOCK_ATTEMPTS; attempt++) {
				let appended: AuditLogEntry | undefined;
				const wrote = withLockMutation(target, () => {
					const text = readFileSync(target, "utf8");
					const stored = parseRecord(text, runtimeId);
					if (stored === undefined) {
						throw new Error(`phase record for ${runtimeId} is corrupt; audit append refused`);
					}
					const next = appendAuditLogToRecord(migrateRecordToV3(stored), input);
					writeRecord(stateDir, target, next);
					appended = next.auditLog?.at(-1);
					return true;
				});
				if (wrote === true && appended !== undefined) return appended;
				Atomics.wait(guard, 0, 0, 5);
			}
			throw new Error(`phase record for ${runtimeId} is locked; audit append not recorded`);
		},
	};
}
