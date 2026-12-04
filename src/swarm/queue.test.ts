// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POOL_MAX_SIZE, createPool } from "./pool.ts";
import type { PoolTask, WorkerPool } from "./pool.ts";
import { BackpressureRejected, createWorkStealingQueue, drainPoolQueued } from "./queue.ts";

function skillTree(...names: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-queue-"));
	for (const name of names) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), `# ${name}\n`);
	}
	return dir;
}

function makePool(opts: { size?: number; stages?: Array<PoolTask["stage"]>; skills?: string[] }): {
	pool: WorkerPool;
	cleanup: () => void;
} {
	const dir = skillTree(
		...(opts.skills ?? ["how", "architect", "arena", "tdd", "interrogate", "no-comments"]),
	);
	const created = createPool({ size: opts.size ?? 2, skillsDir: dir, stages: opts.stages });
	if (!created.ok) throw new Error(`expected pool, got blocked: ${created.reason}`);
	return { pool: created.pool, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("bounded work-stealing queue", () => {
	test("enqueue beyond bound rejects with typed BackpressureRejected and depth stays <= bound", async () => {
		const { pool, cleanup } = makePool({ size: 1 });
		try {
			const gate = Promise.withResolvers<void>();
			let started = 0;
			const queue = createWorkStealingQueue(
				pool,
				async () => {
					started++;
					await gate.promise;
					return true;
				},
				{ maxDepth: 2, maxConcurrency: 1 },
			);
			const tasks: PoolTask[] = [
				{ id: "t1", stage: "execute" },
				{ id: "t2", stage: "execute" },
				{ id: "t3", stage: "execute" },
				{ id: "t4", stage: "execute" },
			];
			const accepted = tasks.map((t) => queue.enqueue(t));
			// First task is in flight (blocked on the gate); the next two fill
			// the bound; the fourth must reject, never grow the queue.
			expect(started).toBe(1);
			expect(queue.inFlight).toBe(1);
			expect(queue.depth).toBe(2);
			const rejected = accepted[3]!;
			const err = (await rejected.catch((e: unknown) => e)) as BackpressureRejected;
			expect(err).toBeInstanceOf(BackpressureRejected);
			expect(err.taskId).toBe("t4");
			expect(err.maxDepth).toBe(2);
			expect(err.depth).toBeLessThanOrEqual(2);
			expect(queue.depth).toBeLessThanOrEqual(2);
			gate.resolve();
			const results = await Promise.all(accepted.slice(0, 3));
			expect(results.map((r) => r.taskId)).toEqual(["t1", "t2", "t3"]);
			expect(results.every((r) => r.status === "running")).toBe(true);
			expect(await queue.drain()).toHaveLength(3);
		} finally {
			cleanup();
		}
	});

	test("bulk enqueue never lets depth exceed the configured bound", async () => {
		const { pool, cleanup } = makePool({ size: 2 });
		try {
			const gate = Promise.withResolvers<void>();
			const queue = createWorkStealingQueue(
				pool,
				async () => {
					await gate.promise;
					return true;
				},
				{ maxDepth: 3 },
			);
			let maxDepthSeen = 0;
			const settled: Array<Promise<{ ok: true; r: unknown } | { ok: false; e: unknown }>> = [];
			for (let i = 0; i < 10; i++) {
				settled.push(
					queue.enqueue({ id: `bulk-${i}`, stage: "execute" }).then(
						(r) => ({ ok: true as const, r }),
						(e: unknown) => ({ ok: false as const, e }),
					),
				);
				maxDepthSeen = Math.max(maxDepthSeen, queue.depth);
			}
			expect(maxDepthSeen).toBeLessThanOrEqual(3);
			expect(queue.depth).toBeLessThanOrEqual(3);
			gate.resolve();
			const outcomes = await Promise.all(settled);
			const oks = outcomes.filter((o) => o.ok);
			const rejects = outcomes.filter((o) => !o.ok);
			// 2 workers in flight + 3 pending accepted; the rest rejected.
			expect(oks).toHaveLength(5);
			expect(rejects).toHaveLength(5);
			for (const r of rejects) {
				expect(r).toMatchObject({ e: expect.any(BackpressureRejected) });
			}
			expect(await queue.drain()).toHaveLength(5);
		} finally {
			cleanup();
		}
	});

	test("FIFO order under concurrency=1: execution and results follow enqueue order", async () => {
		const { pool, cleanup } = makePool({ size: 2 });
		try {
			const order: string[] = [];
			const queue = createWorkStealingQueue(
				pool,
				async (_w, task) => {
					order.push(task.id);
					return true;
				},
				{ maxConcurrency: 1 },
			);
			const ids = ["a", "b", "c", "d"];
			const results = await Promise.all(ids.map((id) => queue.enqueue({ id, stage: "execute" })));
			expect(order).toEqual(ids);
			expect(results.map((r) => r.taskId)).toEqual(ids);
			// drain() returns the same enqueue order.
			const { pool: pool2, cleanup: cleanup2 } = makePool({ size: 1 });
			const q2 = createWorkStealingQueue(pool2, async () => true, { maxConcurrency: 1 });
			q2.enqueue({ id: "x", stage: "execute" });
			q2.enqueue({ id: "y", stage: "execute" });
			expect((await q2.drain()).map((r) => r.taskId)).toEqual(["x", "y"]);
			cleanup2();
		} finally {
			cleanup();
		}
	});

	test("in-flight run() calls are capped at pool.workers.length and never above POOL_MAX_SIZE", async () => {
		const { pool, cleanup } = makePool({ size: 3 });
		try {
			let current = 0;
			let peak = 0;
			const gate = Promise.withResolvers<void>();
			const queue = createWorkStealingQueue(
				pool,
				async () => {
					current++;
					peak = Math.max(peak, current);
					await gate.promise;
					current--;
					return true;
				},
				{ maxConcurrency: 100 },
			);
			expect(queue.concurrency).toBeLessThanOrEqual(POOL_MAX_SIZE);
			expect(queue.concurrency).toBeLessThanOrEqual(pool.workers.length);
			const pending = ["s1", "s2", "s3", "s4", "s5"].map((id) =>
				queue.enqueue({ id, stage: "execute" }),
			);
			expect(queue.inFlight).toBeLessThanOrEqual(pool.workers.length);
			gate.resolve();
			await Promise.all(pending);
			expect(peak).toBeLessThanOrEqual(pool.workers.length);
			expect(peak).toBeLessThanOrEqual(POOL_MAX_SIZE);
		} finally {
			cleanup();
		}
	});

	test("accepted tasks are never dropped: bounded retries then degraded", async () => {
		const { pool, cleanup } = makePool({ size: 2 });
		try {
			let calls = 0;
			const results = await drainPoolQueued(
				pool,
				[
					{ id: "n1", stage: "execute" },
					{ id: "n2", stage: "execute" },
				],
				async () => {
					calls++;
					return false;
				},
			);
			expect(results.map((r) => r.taskId)).toEqual(["n1", "n2"]);
			for (const r of results) {
				expect(r.status).toBe("degraded");
				expect(r.attempts).toBe(pool.maxAttempts);
			}
			expect(calls).toBe(2 * pool.maxAttempts);
		} finally {
			cleanup();
		}
	});

	test("fail-closed routing preserved: no exact skill means verification-failed without run", async () => {
		const { pool, cleanup } = makePool({ size: 1, stages: ["execute"], skills: ["tdd"] });
		try {
			// Temp tree holds `tdd` (execute) but no review skill on disk.
			let ran = false;
			const results = await drainPoolQueued(pool, [{ id: "gated", stage: "review" }], async () => {
				ran = true;
				return true;
			});
			expect(ran).toBe(false);
			expect(results).toEqual([
				{ taskId: "gated", workerId: -1, status: "verification-failed", attempts: 0 },
			]);
		} finally {
			cleanup();
		}
	});
});
