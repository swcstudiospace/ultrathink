// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The planning session's append-only transition ledger (ULTRATHINK-59,
 * Wave 4 of the Continuum Upgrade): every status a client-driven planning
 * session passes through is recorded when the transition happens, as one
 * JSON line in `transitions.jsonl` inside the session's journal directory,
 * alongside the journal meta the status used to be written into alone.
 *
 * A session's history can now be replayed as recorded phase changes: each
 * entry carries the status before and after (`from` / `to`), the event
 * that caused it, the Graph Phase Continuum phase the session node stands
 * in after the transition, and the evidence the transition cites. The
 * `needs-model` entry is the continuum's gated phase: its evidence is the
 * pending model requests themselves, carried as the gate's named
 * questions - key, stage and the graphed prompt node each request belongs
 * to (nodeId / nodeKind / nodeTitle), so the graph nodes a session is
 * waiting on are recorded moving into `gated` with it.
 *
 * The client protocol does not change (ULTRATHINK-58 scope): the ledger is
 * the server's record of the answer/plan cycle, written beside the meta
 * writes that already happen at the same points. Appends are best-effort
 * by design - a ledger failure never fails a plan - and reads fail open:
 * a missing or partly malformed ledger replays what it can, and callers
 * fall back to the meta for pre-ledger sessions (the marked backfill in
 * sessions.ts). No transition is ever rewritten or removed.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The journal statuses a client-driven session can stand in (journal.ts's union). */
export type LedgerSessionStatus = "needs-model" | "planned" | "invalid" | "skipped";

/** The Graph Phase Continuum phases a session node moves through. */
export type SessionPhase = "proposed" | "active" | "gated" | "held" | "landed";

/** One pending model request as a gated phase's named question. */
export interface PendingQuestion {
	key: string;
	stage: string;
	nodeId?: string;
	nodeKind?: string;
	nodeTitle?: string;
}

/** One recorded transition in a session's ledger. */
export interface SessionTransition {
	/** 1-based position in the ledger; entries are append-only and never renumbered. */
	seq: number;
	/** ISO timestamp of the transition. */
	at: string;
	/** Status before the transition; null for the session's first recorded transition. */
	from: LedgerSessionStatus | null;
	/** Status after the transition. */
	to: LedgerSessionStatus;
	/** Continuum phase the session node stands in after the transition. */
	phase: SessionPhase;
	/** The event that caused the transition (run-started, model-requested, plan-skipped, plan-checked). */
	event: string;
	/** What the transition cites: a record path, a skip reason, check errors, a pending count. */
	evidence?: string;
	/** The gated phase's named questions; present on model-requested entries only. */
	questions?: PendingQuestion[];
}

export const SESSION_TRANSITIONS_FILE = "transitions.jsonl";

/**
 * The continuum phase a transition leaves the session in. The phase is a
 * property of the event, not only of the status: a run that has started
 * stands `active` even though the journal meta already reads needs-model,
 * and only the model-requested transition gates it on its questions.
 */
function phaseFor(event: string, to: LedgerSessionStatus): SessionPhase {
	switch (event) {
		case "run-started":
			return "active";
		case "model-requested":
			return "gated";
		case "plan-skipped":
		case "plan-checked":
			return "landed";
		default:
			return to === "needs-model" ? "gated" : "landed";
	}
}

/** Reads a journal directory's ledger; a missing file is an empty ledger, malformed lines are skipped. */
export function readSessionTransitions(dir: string): SessionTransition[] {
	const path = join(dir, SESSION_TRANSITIONS_FILE);
	if (!existsSync(path)) return [];
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	const entries: SessionTransition[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed = JSON.parse(trimmed) as SessionTransition;
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				typeof parsed.seq === "number" &&
				typeof parsed.to === "string" &&
				typeof parsed.event === "string"
			) {
				entries.push(parsed);
			}
		} catch {
			// A torn final line (a crash mid-append) is skipped, never fatal:
			// the entries before it still replay.
		}
	}
	return entries;
}

/** The status replaying the ledger reproduces: the last entry's `to`, or undefined for an empty ledger. */
export function replaySessionStatus(
	entries: readonly SessionTransition[],
): LedgerSessionStatus | undefined {
	return entries.at(-1)?.to;
}

/** When the ledger last moved, in epoch milliseconds; undefined for an empty ledger. */
export function latestTransitionMs(entries: readonly SessionTransition[]): number | undefined {
	const at = entries.at(-1)?.at;
	if (at === undefined) return undefined;
	const ms = Date.parse(at);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Appends one transition to a session journal directory's ledger, deriving
 * `seq` and `from` from the entries already recorded. Best-effort: returns
 * false instead of throwing when the append cannot be made, so a plan is
 * never failed by its own record.
 */
export function appendSessionTransition(
	dir: string,
	input: {
		to: LedgerSessionStatus;
		event: string;
		evidence?: string;
		questions?: PendingQuestion[];
		at?: Date;
	},
): boolean {
	try {
		const prior = readSessionTransitions(dir);
		const entry: SessionTransition = {
			seq: prior.length + 1,
			at: (input.at ?? new Date()).toISOString(),
			from: prior.at(-1)?.to ?? null,
			to: input.to,
			phase: phaseFor(input.event, input.to),
			event: input.event,
			...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
			...(input.questions !== undefined ? { questions: input.questions } : {}),
		};
		appendFileSync(join(dir, SESSION_TRANSITIONS_FILE), `${JSON.stringify(entry)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}
