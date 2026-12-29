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
 * writes that already happen at the same points.
 *
 * Integrity discipline (hardened in the PR #708 review rounds):
 *   - Appends run under the journal's file lock (the same `withFileLock`
 *     discipline the session record uses), so concurrent runs for one
 *     session cannot interleave a read-derive-append and break the
 *     seq / from-chain.
 *   - An append after a torn final line first terminates that line, so
 *     the fragment stays a skipped line of its own and the new entry
 *     lands intact instead of concatenating onto the fragment.
 *   - Reads validate every field of an entry - status and phase enums,
 *     a parseable timestamp, a positive integer seq - and skip lines
 *     that fail, exactly like torn ones: a forged or corrupt line can
 *     never steer a replay. Entries are rebuilt from the known fields
 *     only, so nothing extra a line carries reaches a consumer.
 *   - Gated questions are projected to their declared fields at write
 *     time; a pending request's other fields never reach the ledger.
 *   - When a best-effort append failed after its meta write landed, the
 *     meta stands ahead of the ledger: the next append first records a
 *     `meta-recovery` entry carrying that status (its evidence names
 *     the recovery), so the from-chain never silently skips the
 *     transition the run actually made.
 *
 * Appends are best-effort by design - a ledger failure never fails a
 * plan - and reads fail open: a missing or partly malformed ledger
 * replays what it can, and callers fall back to the meta for pre-ledger
 * sessions (the marked backfill in sessions.ts). No transition is ever
 * rewritten or removed.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock } from "../claude/atomic.ts";

/** The journal statuses a client-driven session can stand in (journal.ts's union). */
export type LedgerSessionStatus = "needs-model" | "planned" | "invalid" | "skipped";

/** The Graph Phase Continuum phases a session node moves through. */
type SessionPhase = "proposed" | "active" | "gated" | "held" | "landed";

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

const STATUSES: ReadonlySet<string> = new Set(["needs-model", "planned", "invalid", "skipped"]);
const PHASES: ReadonlySet<string> = new Set(["proposed", "active", "gated", "held", "landed"]);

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

/** Projects one pending request to the question fields the ledger declares. */
function projectQuestion(raw: unknown): PendingQuestion | null {
	if (typeof raw !== "object" || raw === null) return null;
	const q = raw as Record<string, unknown>;
	if (typeof q.key !== "string" || typeof q.stage !== "string") return null;
	return {
		key: q.key,
		stage: q.stage,
		...(typeof q.nodeId === "string" ? { nodeId: q.nodeId } : {}),
		...(typeof q.nodeKind === "string" ? { nodeKind: q.nodeKind } : {}),
		...(typeof q.nodeTitle === "string" ? { nodeTitle: q.nodeTitle } : {}),
	};
}

/**
 * Validates one parsed line into a ledger entry, or returns null: every
 * field must carry its declared shape - the status and phase enums, a
 * parseable timestamp, a positive integer seq - and the entry is rebuilt
 * from the known fields only.
 */
function validateEntry(parsed: unknown): SessionTransition | null {
	if (typeof parsed !== "object" || parsed === null) return null;
	const raw = parsed as Record<string, unknown>;
	if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 1) return null;
	if (typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))) return null;
	if (raw.from !== null && (typeof raw.from !== "string" || !STATUSES.has(raw.from))) return null;
	if (typeof raw.to !== "string" || !STATUSES.has(raw.to)) return null;
	if (typeof raw.phase !== "string" || !PHASES.has(raw.phase)) return null;
	if (typeof raw.event !== "string" || raw.event.length === 0) return null;
	const questions: PendingQuestion[] = [];
	if (raw.questions !== undefined) {
		if (!Array.isArray(raw.questions)) return null;
		for (const q of raw.questions) {
			const projected = projectQuestion(q);
			if (projected === null) return null;
			questions.push(projected);
		}
	}
	return {
		seq: raw.seq,
		at: raw.at,
		from: raw.from as LedgerSessionStatus | null,
		to: raw.to as LedgerSessionStatus,
		phase: raw.phase as SessionPhase,
		event: raw.event,
		...(typeof raw.evidence === "string" ? { evidence: raw.evidence } : {}),
		...(raw.questions !== undefined ? { questions } : {}),
	};
}

/**
 * The journal meta's recorded status and timestamp, read directly (the
 * ledger module cannot import the journal's own reader without a cycle).
 * Only the two fields the recovery rule needs, validated to the same
 * shapes the ledger itself accepts; anything else is no meta.
 */
function readMetaStatus(
	dir: string,
): { status: LedgerSessionStatus; updatedAt: number } | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const meta = parsed as { status?: unknown; updatedAt?: unknown };
		if (typeof meta.status !== "string" || !STATUSES.has(meta.status)) return undefined;
		if (typeof meta.updatedAt !== "number" || !Number.isFinite(meta.updatedAt)) return undefined;
		return { status: meta.status as LedgerSessionStatus, updatedAt: meta.updatedAt };
	} catch {
		return undefined;
	}
}

/** Parses ledger text into its valid entries; malformed lines are skipped. */
function parseLedger(text: string): SessionTransition[] {
	const entries: SessionTransition[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const entry = validateEntry(JSON.parse(trimmed));
			if (entry !== null) entries.push(entry);
		} catch {
			// A torn final line (a crash mid-append) is skipped, never fatal:
			// the entries before it still replay.
		}
	}
	return entries;
}

/** Reads a journal directory's ledger; a missing file is an empty ledger, malformed lines are skipped. */
export function readSessionTransitions(dir: string): SessionTransition[] {
	const path = join(dir, SESSION_TRANSITIONS_FILE);
	if (!existsSync(path)) return [];
	try {
		return parseLedger(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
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
 * Appends one transition to a session journal directory's ledger, under
 * the journal's file lock, deriving `seq` and `from` from the entries
 * already recorded. A torn tail is terminated first so the new entry
 * lands on its own line. Best-effort: returns false instead of throwing
 * when the append cannot be made (including a lock that stays held), so
 * a plan is never failed by its own record.
 */
export function appendSessionTransition(
	dir: string,
	input: {
		to: LedgerSessionStatus;
		event: string;
		evidence?: string;
		questions?: readonly PendingQuestion[];
		at?: Date;
	},
): boolean {
	try {
		const path = join(dir, SESSION_TRANSITIONS_FILE);
		return withFileLock(
			path,
			(): boolean => {
				let raw = "";
				try {
					raw = readFileSync(path, "utf8");
				} catch {
					// No ledger yet: this append starts it.
				}
				const prior = parseLedger(raw);
				const lines: SessionTransition[] = [];
				let last = prior.at(-1);
				// F-13 recovery: a failed append after its meta write left
				// the meta ahead of this ledger (newer-or-equal recorded
				// timestamp, a different status than both the ledger tail
				// and the incoming entry). Record that transition first,
				// as a recovery, so the chain stays continuous.
				if (last !== undefined) {
					const meta = readMetaStatus(dir);
					if (
						meta !== undefined &&
						meta.updatedAt >= Date.parse(last.at) &&
						meta.status !== last.to &&
						meta.status !== input.to
					) {
						const recovery: SessionTransition = {
							seq: last.seq + 1,
							at: new Date(meta.updatedAt).toISOString(),
							from: last.to,
							to: meta.status,
							phase: phaseFor("meta-recovery", meta.status),
							event: "meta-recovery",
							evidence: "status recovered from the journal meta after a failed append",
						};
						lines.push(recovery);
						last = recovery;
					}
				}
				const entry: SessionTransition = {
					seq: (last?.seq ?? 0) + 1,
					at: (input.at ?? new Date()).toISOString(),
					from: last?.to ?? null,
					to: input.to,
					phase: phaseFor(input.event, input.to),
					event: input.event,
					...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
					...(input.questions !== undefined
						? {
								questions: input.questions
									.map((q) => projectQuestion(q))
									.filter((q): q is PendingQuestion => q !== null),
							}
						: {}),
				};
				lines.push(entry);
				// A torn final line has no terminator: give it one, so the
				// fragment stays a skipped line and this entry lands intact.
				const prefix = raw.length > 0 && !raw.endsWith("\n") ? "\n" : "";
				appendFileSync(
					path,
					`${prefix}${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
					"utf8",
				);
				return true;
			},
			{ timeoutMs: 30_000, onTimeout: "throw" },
		);
	} catch {
		return false;
	}
}
