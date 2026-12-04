// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { redactSecrets } from "../redact.ts";
import type { AuditRecord, GateOutcome, PhaseLifecycle } from "./phase-loop.ts";

/**
 * Append-only audit log (E7). Pure module: no I/O. Entries carry the
 * transition identity `{seq, from, to, event, actor, phaseId, at}` plus
 * optional correlation ids; ordering is by `seq` alone (deterministic,
 * never by timestamp), and `seq` is derived sequentially from the last
 * entry so callers never supply it. Prior entries are never mutated:
 * every append freezes the new entry and returns a fresh frozen array,
 * leaving the input array and its entries untouched. Secret-bearing
 * reasons are redacted through the shared `redactSecrets` before they
 * are recorded. Builders accept the existing `AuditRecord` /
 * `GateOutcome` shapes from `phase-loop.ts`; this module deliberately
 * does not import any transition module, so it stays merge-decoupled.
 */

/** One append-only audit entry. `seq` is assigned on append, starting at 1. */
export interface AuditLogEntry {
	seq: number;
	from: PhaseLifecycle;
	to: PhaseLifecycle;
	event: string;
	actor: string;
	phaseId: string;
	linearId?: string;
	graphId?: string;
	/** Caller-supplied ISO 8601 timestamp. Ordering never depends on it. */
	at: string;
	/** Redacted reason (e.g. refusal text). Absent when there is none. */
	reason?: string;
}

/** Caller-supplied fields for one append; `seq` is always derived. */
export type AuditLogInput = Omit<AuditLogEntry, "seq">;

/** Context shared by the shape builders below. */
export interface AuditLogContext {
	from: PhaseLifecycle;
	to: PhaseLifecycle;
	event: string;
	actor: string;
	phaseId: string;
	at: string;
	linearId?: string;
	graphId?: string;
}

/** Redacts secret-bearing reason text before it enters the log. */
function redactAuditReason(reason: string): string {
	return redactSecrets(reason);
}

/** Next sequence for `log`: the last entry's `seq` plus one, or 1 when empty. */
export function nextAuditSeq(log: readonly AuditLogEntry[]): number {
	const last = log.at(-1);
	return last === undefined ? 1 : last.seq + 1;
}

/** Freezes one entry (and its identity) so stored entries cannot be mutated. */
function freezeEntry(entry: AuditLogEntry): AuditLogEntry {
	return Object.freeze({ ...entry });
}

/**
 * Creates a frozen log from existing entries, in the given (seq) order.
 * Entries are copied and frozen; later mutation of the input array or
 * its objects does not affect the log.
 */
export function createAuditLog(entries: readonly AuditLogEntry[] = []): readonly AuditLogEntry[] {
	return Object.freeze(entries.map(freezeEntry));
}

/**
 * Appends one entry to `log` and returns a new frozen log. The input
 * array and its entries are never mutated; the new entry's `seq` is
 * derived as `nextAuditSeq(log)`. The `reason`, when present, is
 * redacted before recording.
 */
export function appendAuditEntry(
	log: readonly AuditLogEntry[],
	input: AuditLogInput,
): readonly AuditLogEntry[] {
	const entry = freezeEntry({
		...input,
		seq: nextAuditSeq(log),
		...(input.reason === undefined ? {} : { reason: redactAuditReason(input.reason) }),
	});
	return Object.freeze([...log, entry]);
}

/**
 * Builds an input from a `GateOutcome`: a refused outcome records its
 * refusals as the (redacted) reason; an accepted one records no reason.
 * `from`/`to`/`event` come from the caller's context — the outcome has
 * no transition identity of its own.
 */
export function auditInputFromGateOutcome(
	outcome: GateOutcome,
	context: AuditLogContext,
): AuditLogInput {
	return {
		...context,
		...(outcome.accepted || outcome.refusals.length === 0
			? {}
			: { reason: redactAuditReason(outcome.refusals.join("; ")) }),
	};
}

/**
 * Builds an input from an `AuditRecord`: the audit id and result become
 * the (redacted) reason, so a recorded pass/fail is traceable in the log
 * without ever storing evidence text.
 */
export function auditInputFromAuditRecord(
	audit: AuditRecord,
	context: AuditLogContext,
): AuditLogInput {
	return {
		...context,
		reason: redactAuditReason(`${audit.id} ${audit.kind} ${audit.result}`),
	};
}

/** Type guard for one entry read back from storage. */
export function isAuditLogEntry(value: unknown): value is AuditLogEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	const keys = Object.keys(entry);
	if (
		!keys.every((key) =>
			[
				"seq",
				"from",
				"to",
				"event",
				"actor",
				"phaseId",
				"linearId",
				"graphId",
				"at",
				"reason",
			].includes(key),
		)
	)
		return false;
	return (
		typeof entry.seq === "number" &&
		Number.isInteger(entry.seq) &&
		(entry.seq as number) >= 1 &&
		typeof entry.from === "string" &&
		entry.from !== "" &&
		typeof entry.to === "string" &&
		entry.to !== "" &&
		typeof entry.event === "string" &&
		entry.event !== "" &&
		typeof entry.actor === "string" &&
		entry.actor !== "" &&
		typeof entry.phaseId === "string" &&
		entry.phaseId !== "" &&
		(entry.linearId === undefined || typeof entry.linearId === "string") &&
		(entry.graphId === undefined || typeof entry.graphId === "string") &&
		typeof entry.at === "string" &&
		entry.at !== "" &&
		(entry.reason === undefined || typeof entry.reason === "string")
	);
}

/** Structural equality of two entries (key order independent). */
function sameEntry(a: AuditLogEntry, b: AuditLogEntry): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if (a[key as keyof AuditLogEntry] !== b[key as keyof AuditLogEntry]) return false;
	}
	return true;
}

/**
 * Whether `log` is a valid append-only sequence: every entry is an
 * `AuditLogEntry` and `seq` values are strictly increasing by exactly
 * one step from the first. Empty logs are valid.
 */
export function isValidAuditLog(log: readonly AuditLogEntry[]): boolean {
	for (let index = 0; index < log.length; index++) {
		const entry = log[index];
		if (!isAuditLogEntry(entry)) return false;
		if (index === 0) continue;
		const prev = log[index - 1];
		if (prev === undefined || entry.seq !== prev.seq + 1) return false;
	}
	return true;
}

/**
 * Whether `next` extends `prior` append-only: `prior` is a prefix of
 * `next` entry-for-entry (deep equality) and `next` is a valid sequence.
 * Any truncation, reordering, gap, or in-place edit of a prior entry
 * makes this false.
 */
export function isAppendOnlyExtension(
	prior: readonly AuditLogEntry[],
	next: readonly AuditLogEntry[],
): boolean {
	if (next.length < prior.length) return false;
	if (!isValidAuditLog(next)) return false;
	for (let index = 0; index < prior.length; index++) {
		const priorEntry = prior[index];
		const nextEntry = next[index];
		if (priorEntry === undefined || nextEntry === undefined) return false;
		if (!sameEntry(priorEntry, nextEntry)) return false;
	}
	return true;
}
