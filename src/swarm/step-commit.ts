// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Atomic step-store commit for the single-fiber run executor: every fiber
 * step writes through ONE commit entry — `{unitId, stepSeq, payload, digest}`
 * — and a step without that commit marker refuses to advance (typed
 * `COMMIT_REFUSED`). Crash recovery replays from the last committed sequence
 * only: attempted-but-uncommitted work never entered the store, so it is
 * never advanced. Every entry embeds the U4 dispatch receipt (wire version
 * + idempotency key), so a committed step verifies against its wire, and
 * replaying the same commit is a no-op with the same entry — the same
 * idempotency contract as the ambient graph commit in the pool drain.
 */
import { createHash } from "node:crypto";
import { idempotencyKeyFor, newDispatchReceipt } from "./contract.ts";
import type { DispatchReceipt } from "./contract.ts";

/**
 * Canonical JSON: object keys sorted lexicographically (recursively),
 * `undefined` members omitted, arrays in order. The single serialization a
 * step digest is computed over, so key insertion order never changes it.
 */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** sha256 hex over the canonical JSON of `{unitId, stepSeq, payload}`. */
function stepDigest(unitId: string, stepSeq: number, payload: unknown): string {
	return createHash("sha256").update(canonicalJson({ unitId, stepSeq, payload })).digest("hex");
}

/** Input to {@link commitStep}: one fiber step attempting to commit. */
export interface StepCommitInput {
	unitId: string;
	/** 1-based sequence of this step within its unit; no gaps. */
	stepSeq: number;
	payload: unknown;
	/** Wire version stamped into the receipt; defaults to the current wire. */
	wireVersion?: string;
}

/** One committed step: the commit marker itself, digest-sealed and receipted. */
export interface StepCommitEntry {
	unitId: string;
	stepSeq: number;
	payload: unknown;
	digest: string;
	/** U4 dispatch receipt: wire version + idempotency key for this unit. */
	receipt: DispatchReceipt;
}

/** The step store: append-only committed entries, in commit order. */
export interface StepStore {
	readonly entries: readonly StepCommitEntry[];
}

/** Typed refusal code for a step that cannot commit or advance. */
export type CommitRefusedCode = "COMMIT_REFUSED";

/**
 * Typed refusal for a step without a (valid) commit marker: advancing past
 * an uncommitted step, committing across a gap, or replaying a sequence
 * with different payload. Never a silent no-op.
 */
export class CommitRefusedError extends Error {
	readonly code: CommitRefusedCode = "COMMIT_REFUSED";
	readonly unitId: string;
	readonly stepSeq: number;
	readonly reason: string;

	constructor(unitId: string, stepSeq: number, reason: string) {
		super(`commit refused for unit ${unitId} step ${stepSeq}: ${reason}`);
		this.name = "CommitRefusedError";
		this.unitId = unitId;
		this.stepSeq = stepSeq;
		this.reason = reason;
	}
}

/** Result of {@link commitStep}: the store holding the entry, and the entry. */
export interface StepCommitResult {
	store: StepStore;
	entry: StepCommitEntry;
}

/** Input to {@link advanceStep}: the step a fiber wants to advance past. */
export interface StepAdvanceInput {
	unitId: string;
	stepSeq: number;
}

/** Crash-recovery resume point: the last committed sequence and what follows. */
export interface StepResume {
	unitId: string;
	/** Last committed sequence for the unit; 0 when nothing committed yet. */
	lastCommittedSeq: number;
	/** The next sequence to replay/commit; always `lastCommittedSeq + 1`. */
	nextSeq: number;
	/** The last committed entry, or null when nothing committed yet. */
	lastEntry: StepCommitEntry | null;
}

/** The committed entry for `unitId` at `stepSeq`, or undefined. */
function findEntry(store: StepStore, unitId: string, stepSeq: number): StepCommitEntry | undefined {
	return store.entries.find((entry) => entry.unitId === unitId && entry.stepSeq === stepSeq);
}

/**
 * Wraps `entries` as one frozen store after validating every marker: digest
 * matches its `{unitId, stepSeq, payload}`, receipt names the unit and
 * carries its idempotency key, and sequences per unit are contiguous from 1.
 * A malformed or gapped history refuses typed ({@link CommitRefusedError});
 * callers rebuild from the last valid store instead of resuming a corrupt one.
 */
export function createStepStore(entries: readonly StepCommitEntry[] = []): StepStore {
	const lastByUnit = new Map<string, number>();
	for (const entry of entries) {
		if (!entry.unitId || !Number.isInteger(entry.stepSeq) || entry.stepSeq < 1) {
			throw new CommitRefusedError(
				entry.unitId,
				entry.stepSeq,
				"entry has an invalid unit id or step sequence",
			);
		}
		if (entry.digest !== stepDigest(entry.unitId, entry.stepSeq, entry.payload)) {
			throw new CommitRefusedError(
				entry.unitId,
				entry.stepSeq,
				"entry digest does not match its unit, sequence, and payload",
			);
		}
		if (
			entry.receipt.unitId !== entry.unitId ||
			entry.receipt.idempotencyKey !== idempotencyKeyFor(entry.unitId)
		) {
			throw new CommitRefusedError(
				entry.unitId,
				entry.stepSeq,
				"entry receipt does not carry this unit's wire version and idempotency key",
			);
		}
		const last = lastByUnit.get(entry.unitId) ?? 0;
		if (entry.stepSeq !== last + 1) {
			throw new CommitRefusedError(
				entry.unitId,
				entry.stepSeq,
				`sequence gap: last committed is ${last}, this entry is ${entry.stepSeq}`,
			);
		}
		lastByUnit.set(entry.unitId, entry.stepSeq);
	}
	return Object.freeze({ entries: Object.freeze(entries.map((entry) => Object.freeze(entry))) });
}

/**
 * Atomically commits one fiber step: validates the marker, seals it with
 * its digest and U4 receipt, and appends it to the store. Replaying the
 * same `{unitId, stepSeq}` with the same payload is a no-op returning the
 * stored entry (idempotent, no double commit); the same sequence with a
 * different payload, or a sequence past the next one (the intervening step
 * was attempted without a commit marker), refuses typed
 * ({@link CommitRefusedError}).
 */
export function commitStep(store: StepStore, input: StepCommitInput): StepCommitResult {
	const { unitId, stepSeq, payload } = input;
	if (!unitId || !Number.isInteger(stepSeq) || stepSeq < 1) {
		throw new CommitRefusedError(
			unitId,
			stepSeq,
			"unit id is required and step sequence must be a positive integer",
		);
	}
	const existing = findEntry(store, unitId, stepSeq);
	if (existing) {
		if (existing.digest === stepDigest(unitId, stepSeq, payload)) {
			return { store, entry: existing }; // replay: no-op, same entry
		}
		throw new CommitRefusedError(
			unitId,
			stepSeq,
			"sequence already committed with a different payload",
		);
	}
	const last = lastCommittedSeq(store, unitId);
	if (stepSeq !== last + 1) {
		throw new CommitRefusedError(
			unitId,
			stepSeq,
			`sequence gap: last committed is ${last}, step ${stepSeq} was attempted without a commit marker for ${last + 1}`,
		);
	}
	const entry: StepCommitEntry = Object.freeze({
		unitId,
		stepSeq,
		payload,
		digest: stepDigest(unitId, stepSeq, payload),
		receipt: newDispatchReceipt(unitId, input.wireVersion),
	});
	const next: StepStore = Object.freeze({
		entries: Object.freeze([...store.entries, entry]),
	});
	return { store: next, entry };
}

/**
 * Advances past one step: returns its committed entry when the commit
 * marker exists, and refuses typed ({@link CommitRefusedError}) when the
 * step was only attempted. A fiber must commit before it advances — this
 * gate is what keeps crash recovery on committed work alone.
 */
export function advanceStep(store: StepStore, input: StepAdvanceInput): StepCommitEntry {
	const entry = findEntry(store, input.unitId, input.stepSeq);
	if (!entry) {
		throw new CommitRefusedError(
			input.unitId,
			input.stepSeq,
			"step attempted without a commit marker",
		);
	}
	return entry;
}

/** The last committed sequence for `unitId`; 0 when nothing committed yet. */
export function lastCommittedSeq(store: StepStore, unitId: string): number {
	let last = 0;
	for (const entry of store.entries) {
		if (entry.unitId === unitId && entry.stepSeq > last) last = entry.stepSeq;
	}
	return last;
}

/**
 * Crash-recovery resume point for `unitId`: replays from the last committed
 * sequence only — `nextSeq` is where the recovered fiber resumes, and any
 * work attempted past it (never committed) is discarded, never advanced.
 */
export function resumeFrom(store: StepStore, unitId: string): StepResume {
	const lastCommittedSeqValue = lastCommittedSeq(store, unitId);
	const lastEntry = findEntry(store, unitId, lastCommittedSeqValue) ?? null;
	return {
		unitId,
		lastCommittedSeq: lastCommittedSeqValue,
		nextSeq: lastCommittedSeqValue + 1,
		lastEntry,
	};
}
