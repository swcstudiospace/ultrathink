// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Cursor/checkpoint layer over the FSM journal (phase 145). Pure module: no
 * I/O. A {@link Cursor} names one position in an append-only
 * {@link CursorJournal}: every transition and every step-store write appends
 * exactly one checkpoint entry, the cursor advances monotonically along the
 * journal (a move backwards on the same branch refuses with a typed
 * {@link CursorError}), and a rework delta opens a new branch at the delta's
 * start sequence so the old branch stays reachable as history. Silent
 * overwrite is impossible by construction: entries are appended with the
 * next sequence, and an explicit sequence that is already journaled refuses
 * (typed) instead of overlaying. {@link resumeCheck} reports contiguity and
 * names a gap as a repair candidate, never silently.
 */

/** Branch id of the original journal line. Every cursor starts here. */
export const MAIN_BRANCH_ID = "main";

/** One position in the journal: a graph node and micro-step at a journal sequence on a branch. */
export interface Cursor {
	/** Stable graph id the cursor runs against. */
	graphId: string;
	/** Graph node the cursor sits on (empty when the loop carries none). */
	nodeId: string;
	/** Micro-step index within the node's walk; never decreases on a branch. */
	stepIndex: number;
	/** Journal sequence the cursor resumes from; strictly advances on append. */
	journalSeq: number;
	/** Journal branch the cursor sits on; rewinding opens a new branch, never moves this back. */
	branchId: string;
}

/** One checkpoint entry: one transition or one step-store write. `seq` is assigned on append, starting at 1. */
export interface CursorCheckpointEntry {
	kind: "checkpoint";
	seq: number;
	/** The cursor as stamped at this entry; its `journalSeq` equals `seq`. */
	cursor: Cursor;
	/** Step id for a step-store write; absent for a transition checkpoint. */
	step?: string;
}

/** One branch entry: a rework delta opened `branchId` at journal sequence `atSeq`; the `fromBranchId` line is preserved as reachable history. */
export interface CursorBranchEntry {
	kind: "branch";
	seq: number;
	/** Checkpoint sequence the branch point sits on. */
	atSeq: number;
	/** Id of the rework delta that opened the branch. */
	deltaId: string;
	/** Branch the branch point sits on. */
	fromBranchId: string;
	/** The new branch id; cursors resume on it. */
	branchId: string;
}

/** One journal entry, in append order. */
export type CursorEntry = CursorCheckpointEntry | CursorBranchEntry;

/** An append-only cursor journal: every entry's `seq` strictly increases by one step from the first. */
export type CursorJournal = readonly CursorEntry[];

/** Typed refusal codes for cursor operations. */
export type CursorErrorCode =
	| "CURSOR_MOVED_BACKWARDS"
	| "CURSOR_SEQ_CONFLICT"
	| "CURSOR_BRANCH_UNKNOWN"
	| "CURSOR_DELTA_INVALID";

/** A typed cursor refusal: moving backwards, overlaying a journaled sequence, or branching from an unknown point. */
export class CursorError extends Error {
	readonly code: CursorErrorCode;
	constructor(code: CursorErrorCode, message: string) {
		super(message);
		this.name = "CursorError";
		this.code = code;
	}
}

/** A fresh cursor at the origin of the main branch, before any checkpoint. */
export function initialCursor(graphId: string, nodeId = ""): Cursor {
	return { graphId, nodeId, stepIndex: 0, journalSeq: 0, branchId: MAIN_BRANCH_ID };
}

/**
 * Advances `cursor` within its branch: a new node or step index, same
 * journal sequence (the next append stamps it). A step index behind the
 * cursor's own is a move backwards and refuses (typed).
 */
export function advanceCursor(
	cursor: Cursor,
	patch: { nodeId?: string; stepIndex?: number },
): Cursor {
	if (patch.stepIndex !== undefined && patch.stepIndex < cursor.stepIndex) {
		throw new CursorError(
			"CURSOR_MOVED_BACKWARDS",
			`cursor step index ${patch.stepIndex} is behind ${cursor.stepIndex} on branch ${cursor.branchId}`,
		);
	}
	return {
		...cursor,
		...(patch.nodeId === undefined ? {} : { nodeId: patch.nodeId }),
		...(patch.stepIndex === undefined ? {} : { stepIndex: patch.stepIndex }),
	};
}

/** Next sequence for `journal`: the last entry's `seq` plus one, or 1 when empty. */
function nextSeq(journal: CursorJournal): number {
	let max = 0;
	for (const entry of journal) {
		if (entry.seq > max) max = entry.seq;
	}
	return max + 1;
}

/** Freezes one entry (and its cursor) so stored entries cannot be mutated. */
function freezeEntry(entry: CursorEntry): CursorEntry {
	if (entry.kind === "checkpoint") {
		return Object.freeze({ ...entry, cursor: Object.freeze({ ...entry.cursor }) });
	}
	return Object.freeze({ ...entry });
}

/** Wraps `entries` as one frozen journal, in the given (seq) order. */
export function createCursorJournal(entries: readonly CursorEntry[] = []): CursorJournal {
	return Object.freeze(entries.map(freezeEntry));
}

/**
 * Appends one entry to `journal` and returns the new frozen journal. With no
 * `seq` the next sequence is assigned. An explicit `seq` that is already
 * journaled (or not after the last entry) refuses (typed
 * `CURSOR_SEQ_CONFLICT`): the journal is append-only, so a silent overlay on
 * a journaled sequence can never be written.
 */
export function appendEntry(
	journal: CursorJournal,
	entry: (Omit<CursorCheckpointEntry, "seq"> | Omit<CursorBranchEntry, "seq">) & { seq?: number },
): CursorJournal {
	const seq = entry.seq ?? nextSeq(journal);
	if (!Number.isInteger(seq) || seq < 1 || seq < nextSeq(journal)) {
		throw new CursorError(
			"CURSOR_SEQ_CONFLICT",
			`cursor sequence ${seq} is already journaled or not after the journal tip`,
		);
	}
	return Object.freeze([...journal, freezeEntry({ ...entry, seq })]);
}

/**
 * Records one micro-step checkpoint and returns the new journal. `cursor`
 * names the step being checkpointed; the entry is stamped with the next
 * journal sequence (the checkpoint's cursor `journalSeq` equals its entry
 * `seq`, so checkpoints read back contiguously). A cursor whose
 * `journalSeq` is behind the branch's last checkpoint is a move backwards
 * and refuses (typed `CURSOR_MOVED_BACKWARDS`); a cursor resumed exactly at
 * the branch tip advances it. `step` names the step-store write when this
 * checkpoint records one.
 */
export function appendCheckpoint(
	journal: CursorJournal,
	cursor: Cursor,
	step?: string,
): CursorJournal {
	for (let index = journal.length - 1; index >= 0; index--) {
		const entry = journal[index];
		if (
			entry === undefined ||
			entry.kind !== "checkpoint" ||
			entry.cursor.branchId !== cursor.branchId
		)
			continue;
		if (cursor.journalSeq !== 0 && entry.cursor.journalSeq > cursor.journalSeq) {
			throw new CursorError(
				"CURSOR_MOVED_BACKWARDS",
				`cursor sequence ${cursor.journalSeq} is behind journal sequence ${entry.cursor.journalSeq} on branch ${cursor.branchId}`,
			);
		}
		break;
	}
	const seq = nextSeq(journal);
	return appendEntry(journal, {
		kind: "checkpoint",
		cursor: { ...cursor, journalSeq: seq },
		...(step === undefined ? {} : { step }),
	});
}

/** The branch opened by {@link openBranch}: the new journal, the new branch id, and the cursor to resume from. */
export interface BranchOpened {
	journal: CursorJournal;
	branchId: string;
	cursor: Cursor;
}

/**
 * Opens a new branch at journal sequence `atSeq` for rework delta `deltaId`
 * and returns the new journal plus the cursor to resume from. The branch
 * point must be a journaled checkpoint, otherwise the rewind refuses
 * (typed `CURSOR_BRANCH_UNKNOWN`); the old branch is preserved as reachable
 * history, never overwritten. The resumed cursor sits on the new branch at
 * the branch point (same node and step, `journalSeq` at `atSeq`); the next
 * checkpoint on the new branch resumes from there.
 */
export function openBranch(journal: CursorJournal, atSeq: number, deltaId: string): BranchOpened {
	if (deltaId.trim() === "") {
		throw new CursorError("CURSOR_DELTA_INVALID", "openBranch needs a nonblank delta id");
	}
	const branchPoint = journal.find((entry) => entry.seq === atSeq && entry.kind === "checkpoint");
	if (branchPoint === undefined || branchPoint.kind !== "checkpoint") {
		throw new CursorError(
			"CURSOR_BRANCH_UNKNOWN",
			`cursor branch point sequence ${atSeq} is not a journaled checkpoint`,
		);
	}
	const seq = nextSeq(journal);
	const branchId = `branch-${seq}`;
	const next = appendEntry(journal, {
		kind: "branch",
		atSeq,
		deltaId,
		fromBranchId: branchPoint.cursor.branchId,
		branchId,
	});
	return {
		journal: next,
		branchId,
		cursor: { ...branchPoint.cursor, journalSeq: atSeq, branchId },
	};
}

/** Contiguity report for resuming `cursor` from `journal`. A gap is a repair candidate; resumeCheck never silently passes one. */
export interface ResumeReport {
	/** Every journal entry read and the cursor in range, with no gaps or duplicates. */
	ok: boolean;
	/** How many journal entries were checked. */
	checked: number;
	/** Missing journal sequences in `1..maxSeq`. */
	gaps: number[];
	/** Journal sequences journaled more than once. */
	duplicates: number[];
	/** The cursor's journal sequence. */
	cursorSeq: number;
	/** True when the report is not ok: the caller should treat the resume as a repair candidate. */
	repairCandidate: boolean;
	/** First problem found, when not ok. */
	reason?: string;
}

/**
 * Checks that `cursor` resumes contiguously from `journal`: entries must be
 * well-formed with sequences `1..maxSeq` and no duplicates, and the cursor's
 * sequence must sit within the journal (sequence 0 with an empty journal is
 * the origin). The result is a report, never a throw: a gap or a cursor
 * past the journal tip comes back as a repair candidate (`ok: false`), so
 * resume can route to repair instead of silently continuing.
 */
export function resumeCheck(journal: CursorJournal, cursor: Cursor): ResumeReport {
	const seen = new Set<number>();
	const duplicates: number[] = [];
	let maxSeq = 0;
	for (const entry of journal) {
		if (!isCursorEntry(entry)) {
			return {
				ok: false,
				checked: journal.length,
				gaps: [],
				duplicates,
				cursorSeq: cursor.journalSeq,
				repairCandidate: true,
				reason: "journal holds a malformed cursor entry",
			};
		}
		if (seen.has(entry.seq)) {
			duplicates.push(entry.seq);
		}
		seen.add(entry.seq);
		if (entry.seq > maxSeq) maxSeq = entry.seq;
	}
	const gaps: number[] = [];
	for (let seq = 1; seq <= maxSeq; seq++) {
		if (!seen.has(seq)) gaps.push(seq);
	}
	const cursorInRange =
		journal.length === 0
			? cursor.journalSeq === 0
			: cursor.journalSeq >= 1 && cursor.journalSeq <= maxSeq;
	const reason =
		duplicates.length > 0
			? `journal sequence ${duplicates[0]} is journaled more than once`
			: gaps.length > 0
				? `journal is missing sequence ${gaps[0]}`
				: !cursorInRange
					? `cursor sequence ${cursor.journalSeq} is outside the journal (tip ${maxSeq})`
					: undefined;
	const ok = reason === undefined;
	return {
		ok,
		checked: journal.length,
		gaps,
		duplicates,
		cursorSeq: cursor.journalSeq,
		repairCandidate: !ok,
		...(reason === undefined ? {} : { reason }),
	};
}

/** Whether `value` is a well-formed cursor. Runtime armor for callers that bypass the type checker. */
export function isCursor(value: unknown): value is Cursor {
	if (typeof value !== "object" || value === null) return false;
	const cursor = value as Record<string, unknown>;
	return (
		typeof cursor.graphId === "string" &&
		typeof cursor.nodeId === "string" &&
		typeof cursor.stepIndex === "number" &&
		Number.isInteger(cursor.stepIndex) &&
		(cursor.stepIndex as number) >= 0 &&
		typeof cursor.journalSeq === "number" &&
		Number.isInteger(cursor.journalSeq) &&
		(cursor.journalSeq as number) >= 0 &&
		typeof cursor.branchId === "string" &&
		(cursor.branchId as string).trim() !== ""
	);
}

/** Type guard for one journal entry read back from storage. */
export function isCursorEntry(value: unknown): value is CursorEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	if (typeof entry.seq !== "number" || !Number.isInteger(entry.seq) || (entry.seq as number) < 1) {
		return false;
	}
	if (entry.kind === "checkpoint") {
		return isCursor(entry.cursor) && (entry.step === undefined || typeof entry.step === "string");
	}
	if (entry.kind === "branch") {
		return (
			typeof entry.atSeq === "number" &&
			Number.isInteger(entry.atSeq) &&
			(entry.atSeq as number) >= 1 &&
			typeof entry.deltaId === "string" &&
			(entry.deltaId as string).trim() !== "" &&
			typeof entry.fromBranchId === "string" &&
			(entry.fromBranchId as string).trim() !== "" &&
			typeof entry.branchId === "string" &&
			(entry.branchId as string).trim() !== ""
		);
	}
	return false;
}
