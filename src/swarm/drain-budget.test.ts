// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Budget-guarded drain: budget exhaustion stops at the next commit boundary,
 * checkpoints the phase-A resume cursor, and defers the unstarted remainder
 * typed — no unit lost, none double-committed when the remainder replays.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, type PoolAsyncRun, type PoolTask } from "./pool.ts";
import { drainPoolWithinBudget } from "./drain-budget.ts";
import { commitStep, createStepStore, resumeFrom } from "./step-commit.ts";

function skillsDir(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "swarm-drain-budget-"));
	mkdirSync(join(dir, "poteto-mode"), { recursive: true });
	for (const file of ["SKILL.md", "worker.md"]) {
		writeFileSync(join(dir, "poteto-mode", file), "# frame\n");
	}
	for (const name of ["tdd", "how", "architect", "arena", "interrogate", "no-comments"]) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const TASKS: readonly PoolTask[] = [
	{ id: "unit-a", stage: "execute" },
	{ id: "unit-b", stage: "execute" },
	{ id: "unit-c", stage: "execute" },
];

/** Deterministic clock: each read returns the next scripted reading (last repeats). */
function scriptedClock(readings: readonly number[]): () => number {
	let index = 0;
	return () => readings[Math.min(index++, readings.length - 1)] ?? 0;
}

describe("budget-guarded drain", () => {
	test("exhaustion defers with a cursor checkpoint and the remainder", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const created = createPool({ size: 1, skillsDir: dir });
			if (!created.ok) throw new Error("pool blocked in drain-budget test");
			let store = createStepStore();
			const run: PoolAsyncRun = async (_worker, task) => {
				store = commitStep(store, { unitId: task.id, stepSeq: 1, payload: "done" }).store;
				return true;
			};
			// Readings: start=0, before unit-a=0, before unit-b=50, before unit-c=150.
			const outcome = await drainPoolWithinBudget(created.pool, TASKS, run, {
				budget: { budgetMs: 100, now: scriptedClock([0, 0, 50, 150]) },
				graphId: "fiber-graph",
			});
			expect(outcome.results.map((r) => r.taskId)).toEqual(["unit-a", "unit-b"]);
			expect(outcome.deferral?.reason).toBe("BUDGET_EXHAUSTED");
			expect(outcome.deferral?.remaining).toEqual(["unit-c"]);
			expect(outcome.deferral?.cursor.graphId).toBe("fiber-graph");
			expect(outcome.deferral?.cursor.nodeId).toBe("unit-b");
			expect(outcome.deferral?.cursor.stepIndex).toBe(2);
			expect(outcome.deferral?.cursor.journalSeq).toBe(2);
			// Committed work stays committed; the deferred unit never started.
			expect(store.entries.map((entry) => entry.unitId)).toEqual(["unit-a", "unit-b"]);
			expect(resumeFrom(store, "unit-c").lastCommittedSeq).toBe(0);

			// Replay the remainder with a fresh budget: no unit lost, none double-committed.
			const resumed = await drainPoolWithinBudget(
				created.pool,
				TASKS.filter((task) => outcome.deferral?.remaining.includes(task.id)),
				run,
				{ budget: { budgetMs: 100, now: scriptedClock([0]) }, graphId: "fiber-graph" },
			);
			expect(resumed.deferral).toBeNull();
			expect([...store.entries.map((entry) => entry.unitId)].sort()).toEqual([
				"unit-a",
				"unit-b",
				"unit-c",
			]);
			// Replaying a committed unit is a no-op: still exactly one entry each.
			const replay = commitStep(store, { unitId: "unit-a", stepSeq: 1, payload: "done" });
			expect(replay.store.entries).toHaveLength(3);
		} finally {
			cleanup();
		}
	});

	test("within budget drains fully with no deferral", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const created = createPool({ size: 1, skillsDir: dir });
			if (!created.ok) throw new Error("pool blocked in drain-budget test");
			const run: PoolAsyncRun = async () => true;
			const outcome = await drainPoolWithinBudget(created.pool, TASKS, run, {
				budget: { budgetMs: 60_000 },
			});
			expect(outcome.deferral).toBeNull();
			expect(outcome.results.map((r) => r.status)).toEqual(["running", "running", "running"]);
		} finally {
			cleanup();
		}
	});

	test("zero budget defers every unit at the origin cursor", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const created = createPool({ size: 1, skillsDir: dir });
			if (!created.ok) throw new Error("pool blocked in drain-budget test");
			let runs = 0;
			const run: PoolAsyncRun = async () => {
				runs++;
				return true;
			};
			const outcome = await drainPoolWithinBudget(created.pool, TASKS, run, {
				budget: { budgetMs: 0, now: scriptedClock([0]) },
			});
			expect(runs).toBe(0);
			expect(outcome.results).toHaveLength(0);
			expect(outcome.deferral?.remaining).toEqual(["unit-a", "unit-b", "unit-c"]);
			expect(outcome.deferral?.cursor.stepIndex).toBe(0);
			expect(outcome.deferral?.cursor.journalSeq).toBe(0);
		} finally {
			cleanup();
		}
	});
});
