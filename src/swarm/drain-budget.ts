// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Budget-guarded pool drain for the single-fiber run executor: the drain
 * carries a wall-clock budget (measured like the startup budget — an
 * injected clock anchored at the first reading, backwards readings
 * clamped, non-negative finite budget). When the budget is exhausted the
 * drain stops at the next commit boundary — between units, never mid-unit —
 * checkpoints its resume cursor (the phase-A cursor journal), and reports
 * the remainder as a typed deferral. A deferred unit is never lost and
 * never double-committed: it was not started, and replaying it through the
 * same drain commits it exactly once under U4's invariants.
 */
import { listAvailableSkills, runPoolTaskAsync } from "./pool.ts";
import type { PoolAsyncRun, PoolTask, PoolTaskResult, WorkerPool } from "./pool.ts";
import {
	advanceCursor,
	appendCheckpoint,
	createCursorJournal,
	initialCursor,
} from "../workflow/cursor.ts";
import type { Cursor, CursorJournal } from "../workflow/cursor.ts";

/** Wall-clock budget for one drain: milliseconds plus an optional clock. */
interface DrainBudget {
	/** Total drain budget in milliseconds; must be non-negative and finite. */
	budgetMs: number;
	/** Injected clock returning epoch milliseconds; defaults to `Date.now`. */
	now?: () => number;
}

/** Typed deferral reason: the drain budget ran out at a commit boundary. */
type DrainDeferralReason = "BUDGET_EXHAUSTED";

/**
 * Typed deferral of the unstarted remainder: the unit ids not yet run, the
 * checkpointed resume cursor to restart from, and why the drain stopped.
 */
interface DrainDeferral {
	remaining: readonly string[];
	cursor: Cursor;
	reason: DrainDeferralReason;
}

/** Options for {@link drainPoolWithinBudget}. */
interface DrainBudgetOptions {
	budget: DrainBudget;
	/** Graph id for a fresh resume cursor; ignored when `cursor` is given. */
	graphId?: string;
	/** Resume cursor to continue from; defaults to a fresh cursor. */
	cursor?: Cursor;
}

/** Outcome of {@link drainPoolWithinBudget}: completed results plus any deferral. */
export interface BudgetDrainResult {
	results: readonly PoolTaskResult[];
	/** The typed deferral when the budget stopped the drain; null when fully drained. */
	deferral: DrainDeferral | null;
}

/**
 * Drains `tasks` FIFO over the pool like {@link drainPoolAsync} (same
 * routing, bounded retries, and worker assignment — U4's invariants), but
 * guarded by `budget`: before each unit starts, the elapsed wall-clock time
 * is checked against `budgetMs`; once exhausted, the drain stops at that
 * commit boundary, checkpoints the resume cursor after the last completed
 * unit, and defers the unstarted remainder. A unit in flight when the
 * budget crosses always runs to its commit boundary.
 */
export async function drainPoolWithinBudget(
	pool: WorkerPool,
	tasks: readonly PoolTask[],
	run: PoolAsyncRun,
	opts: DrainBudgetOptions,
): Promise<BudgetDrainResult> {
	const { budgetMs } = opts.budget;
	if (!Number.isFinite(budgetMs) || budgetMs < 0) {
		throw new RangeError(
			`drainPoolWithinBudget requires a non-negative finite budget, got ${budgetMs}`,
		);
	}
	const rawNow = opts.budget.now ?? Date.now;
	// Startup-clock measurement: anchor at the first reading, clamp any
	// backwards reading up to the previous one so intervals never go negative.
	let lastRead = Number.NEGATIVE_INFINITY;
	const now = (): number => {
		lastRead = Math.max(rawNow(), lastRead);
		return lastRead;
	};
	const start = now();
	let cursor: Cursor = opts.cursor ?? initialCursor(opts.graphId ?? "drain", "");
	const baseJournalSeq = cursor.journalSeq;
	let journal: CursorJournal = createCursorJournal();
	const available = listAvailableSkills(pool.skillsDir);
	const results: PoolTaskResult[] = [];
	for (const [index, task] of tasks.entries()) {
		if (now() - start >= budgetMs) {
			return {
				results,
				deferral: {
					remaining: tasks.slice(index).map((pending) => pending.id),
					cursor,
					reason: "BUDGET_EXHAUSTED",
				},
			};
		}
		const result = await runPoolTaskAsync(
			pool,
			task,
			pool.workers[index % pool.workers.length],
			run,
			available,
		);
		results.push(result);
		// Commit boundary: checkpoint the resume cursor after this unit. The
		// local journal stamps its own sequence; the resume cursor keeps
		// counting from where it was handed in so a resumed drain never
		// moves its journal sequence backwards.
		cursor = advanceCursor(cursor, { nodeId: task.id, stepIndex: cursor.stepIndex + 1 });
		journal = appendCheckpoint(journal, cursor, task.id);
		const checkpoint = journal[journal.length - 1];
		if (checkpoint && checkpoint.kind === "checkpoint") {
			cursor = { ...checkpoint.cursor, journalSeq: baseJournalSeq + journal.length };
		}
	}
	return { results, deferral: null };
}
