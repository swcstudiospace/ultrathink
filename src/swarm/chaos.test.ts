// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Drain chaos matrix for the Swarm pool: failures injected at each seam of
 * the drain → ambient graph commit path. Invariants, every scenario: no unit
 * lost, no unit double-committed, replay is a no-op with the same receipt.
 * The ambient graph commit below models the phase-loop store: commit is
 * keyed by unit id and carries the idempotency key, so a replay returns the
 * stored receipt without recording a second commit.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, drainPoolAsync, type PoolAsyncRun } from "./pool.ts";
import type { PoolTask } from "./pool.ts";
import { newDispatchReceipt, type DispatchReceipt } from "./contract.ts";

type AmbientStore = {
	commit(unitId: string): DispatchReceipt;
	receipts: Map<string, DispatchReceipt>;
	commitCount: Map<string, number>;
};

function ambientStore(): AmbientStore {
	const receipts = new Map<string, DispatchReceipt>();
	const commitCount = new Map<string, number>();
	return {
		receipts,
		commitCount,
		commit(unitId: string): DispatchReceipt {
			const stored = receipts.get(unitId);
			if (stored) return stored; // replay: no-op, same receipt
			const receipt = newDispatchReceipt(unitId);
			receipts.set(unitId, receipt);
			commitCount.set(unitId, (commitCount.get(unitId) ?? 0) + 1);
			return receipt;
		},
	};
}

function skillsDir(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "swarm-chaos-"));
	mkdirSync(join(dir, "poteto-mode"), { recursive: true });
	for (const file of ["SKILL.md", "worker.md"]) {
		writeFileSync(join(dir, "poteto-mode", file), "# frame\n");
	}
	for (const name of ["tdd"]) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	for (const name of ["how", "architect", "arena", "interrogate", "no-comments"]) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function poolFor(dir: string) {
	const created = createPool({ size: 1, skillsDir: dir });
	if (!created.ok) throw new Error("pool blocked in chaos test");
	return created.pool;
}

const TASKS: readonly PoolTask[] = [
	{ id: "unit-a", stage: "execute" },
	{ id: "unit-b", stage: "execute" },
];

describe("drain chaos matrix", () => {
	test("lane stalls mid-unit: retry commits the unit exactly once", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const store = ambientStore();
			const pool = poolFor(dir);
			const attempts = new Map<string, number>();
			const run: PoolAsyncRun = async (_worker, task) => {
				const attempt = (attempts.get(task.id) ?? 0) + 1;
				attempts.set(task.id, attempt);
				if (task.id === "unit-a" && attempt === 1) return false; // stall mid-unit
				store.commit(task.id);
				return true;
			};
			const results = await drainPoolAsync(pool, TASKS, run);
			expect(results.map((r) => r.status)).toEqual(["running", "running"]);
			expect([...store.receipts.keys()].sort()).toEqual(["unit-a", "unit-b"]);
			expect(store.commitCount.get("unit-a")).toBe(1);
			expect(store.commitCount.get("unit-b")).toBe(1);
		} finally {
			cleanup();
		}
	});

	test("lane dies after commit before ack: replay is a no-op with the same receipt", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const store = ambientStore();
			const first = store.commit("unit-a");
			// Ack never arrives; the lane is retried and replays the commit.
			const replay = store.commit("unit-a");
			expect(replay).toEqual(first);
			expect(store.commitCount.get("unit-a")).toBe(1);

			const pool = poolFor(dir);
			const run: PoolAsyncRun = async (_worker, task) => {
				store.commit(task.id);
				return true;
			};
			const results = await drainPoolAsync(pool, TASKS, run);
			expect(results.every((r) => r.status === "running")).toBe(true);
			expect([...store.receipts.keys()].sort()).toEqual(["unit-a", "unit-b"]);
			expect(store.commitCount.get("unit-a")).toBe(1);
			expect(store.commitCount.get("unit-b")).toBe(1);
		} finally {
			cleanup();
		}
	});

	test("adapter throws between drain and commit: no unit lost, no double commit", async () => {
		const { dir, cleanup } = skillsDir();
		try {
			const store = ambientStore();
			const pool = poolFor(dir);
			let thrownOnce = false;
			const run: PoolAsyncRun = async (_worker, task) => {
				if (task.id === "unit-a" && !thrownOnce) {
					thrownOnce = true;
					throw new Error("adapter died between drain and commit");
				}
				store.commit(task.id);
				return true;
			};
			// First drain aborts on the throw before any commit ...
			await expect(drainPoolAsync(pool, TASKS, run)).rejects.toThrow("adapter died");
			expect(store.receipts.size).toBe(0);
			// ... and the redrain commits every unit exactly once.
			const results = await drainPoolAsync(pool, TASKS, run);
			expect(results.every((r) => r.status === "running")).toBe(true);
			expect([...store.receipts.keys()].sort()).toEqual(["unit-a", "unit-b"]);
			expect(store.commitCount.get("unit-a")).toBe(1);
			expect(store.commitCount.get("unit-b")).toBe(1);
		} finally {
			cleanup();
		}
	});
});
