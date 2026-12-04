// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Bounded work-stealing FIFO queue over the swarm worker pool — the queued
 * re-semanticization of the drain seam. Workers are the concurrency budget:
 * idle workers steal the oldest queued task, and a semaphore caps in-flight
 * `run` calls at the pool's worker count (never above POOL_MAX_SIZE).
 * Enqueue is bounded: past `maxDepth` pending tasks it rejects with
 * {@link BackpressureRejected} instead of growing unbounded. Accepted tasks
 * are never dropped — each runs through the pool's own single-task core, so
 * maxAttempts and fail-closed skill routing are preserved exactly.
 */
import { POOL_MAX_SIZE, runPoolTaskAsync } from "./pool.ts";
import type { PoolAsyncRun, PoolTask, PoolTaskResult, PoolWorker, WorkerPool } from "./pool.ts";

/** Default bound on pending (queued, not yet started) tasks. */
const DEFAULT_MAX_DEPTH = POOL_MAX_SIZE * 2;

/**
 * Typed backpressure signal: `enqueue` rejects with this when the pending
 * queue is already at its configured bound. The task was not accepted and
 * nothing was dropped — every accepted task still runs to completion.
 */
export class BackpressureRejected extends Error {
	readonly taskId: string;
	/** Pending depth at rejection; never exceeds `maxDepth`. */
	readonly depth: number;
	readonly maxDepth: number;

	constructor(taskId: string, depth: number, maxDepth: number) {
		super(`queue at bound: task ${taskId} rejected with ${depth} pending (maxDepth ${maxDepth})`);
		this.name = "BackpressureRejected";
		this.taskId = taskId;
		this.depth = depth;
		this.maxDepth = maxDepth;
	}
}

/** Options for {@link createWorkStealingQueue} and {@link drainPoolQueued}. */
export interface QueueOptions {
	/**
	 * Maximum pending tasks (accepted, not yet started). Enqueue beyond this
	 * rejects with {@link BackpressureRejected}. Defaults to DEFAULT_MAX_DEPTH.
	 */
	maxDepth?: number;
	/**
	 * Maximum in-flight `run` calls. Clamped into
	 * [1, min(pool.workers.length, POOL_MAX_SIZE)] — never above the pool's
	 * worker count nor POOL_MAX_SIZE. Defaults to the worker count.
	 */
	maxConcurrency?: number;
}

/** One accepted task waiting in the FIFO. */
interface Pending {
	seq: number;
	task: PoolTask;
	resolve: (result: PoolTaskResult) => void;
	reject: (error: unknown) => void;
}

/** Bounded work-stealing FIFO queue over a worker pool. */
export interface WorkStealingQueue {
	/**
	 * Accept `task` into the FIFO and return its eventual result. Rejects
	 * with {@link BackpressureRejected} — without enqueueing — when the
	 * pending depth already reaches `maxDepth`.
	 */
	enqueue(task: PoolTask): Promise<PoolTaskResult>;
	/** Resolve when the queue is empty and nothing is in flight. */
	drain(): Promise<PoolTaskResult[]>;
	/** Resolve when a slot frees (depth below bound) or the queue drains. */
	waitForSlot(): Promise<void>;
	/** Pending (accepted, not yet started) task count; never exceeds `maxDepth`. */
	readonly depth: number;
	/** Currently executing task count; never exceeds {@link concurrency}. */
	readonly inFlight: number;
	/** Effective concurrency cap: min(workers, POOL_MAX_SIZE). */
	readonly concurrency: number;
	/** Configured pending bound. */
	readonly maxDepth: number;
}

function resolveMaxDepth(requested: number | undefined): number {
	if (!requested || !Number.isFinite(requested)) return DEFAULT_MAX_DEPTH;
	return Math.max(1, Math.floor(requested));
}

function resolveConcurrency(pool: WorkerPool, requested: number | undefined): number {
	const ceiling = Math.max(1, Math.min(pool.workers.length || 1, POOL_MAX_SIZE));
	if (!requested || !Number.isFinite(requested)) return ceiling;
	return Math.min(ceiling, Math.max(1, Math.floor(requested)));
}

/**
 * Build a bounded work-stealing FIFO queue over `pool`: each freed worker
 * slot steals the oldest pending task, and in-flight `run` calls are capped
 * at `pool.workers.length` (never above POOL_MAX_SIZE).
 */
export function createWorkStealingQueue(
	pool: WorkerPool,
	run: PoolAsyncRun,
	opts: QueueOptions = {},
): WorkStealingQueue {
	const maxDepth = resolveMaxDepth(opts.maxDepth);
	const concurrency = resolveConcurrency(pool, opts.maxConcurrency);
	const pending: Pending[] = [];
	const idle: PoolWorker[] = pool.workers.slice(0, concurrency);
	const settled: Array<PoolTaskResult | undefined> = [];
	let inFlight = 0;
	let nextSeq = 0;
	const slotWaiters: Array<() => void> = [];
	const drainWaiters: Array<() => void> = [];

	function notifySlot(): void {
		const waiters = slotWaiters.splice(0);
		for (const waiter of waiters) waiter();
	}

	function notifyDrain(): void {
		if (pending.length === 0 && inFlight === 0) {
			const waiters = drainWaiters.splice(0);
			for (const waiter of waiters) waiter();
		}
	}

	// Start oldest-first while a worker slot is free: the idle worker steals
	// the head of the FIFO, so execution order follows enqueue order. An
	// empty pool still progresses — the task core reports `blocked`.
	function pump(): void {
		while (
			inFlight < concurrency &&
			pending.length > 0 &&
			(idle.length > 0 || pool.workers.length === 0)
		) {
			const entry = pending.shift();
			if (!entry) break;
			const worker = idle.shift();
			inFlight++;
			void (async () => {
				try {
					const result = await runPoolTaskAsync(pool, entry.task, worker, run);
					settled[entry.seq] = result;
					entry.resolve(result);
				} catch (error) {
					// runPoolTaskAsync never throws for `false` outcomes (retries
					// degrade); a throw here is a run() bug — surface it on the
					// task's promise, never drop the task silently.
					entry.reject(error);
				} finally {
					inFlight--;
					if (worker) idle.push(worker);
					pump();
					notifySlot();
					notifyDrain();
				}
			})();
		}
	}

	return {
		get depth() {
			return pending.length;
		},
		get inFlight() {
			return inFlight;
		},
		concurrency,
		maxDepth,
		enqueue(task: PoolTask): Promise<PoolTaskResult> {
			if (pending.length >= maxDepth) {
				return Promise.reject(new BackpressureRejected(task.id, pending.length, maxDepth));
			}
			if (pending.length === 0 && inFlight === 0) {
				settled.length = 0;
				nextSeq = 0;
			}
			const { promise, resolve, reject } = Promise.withResolvers<PoolTaskResult>();
			pending.push({ seq: nextSeq++, task, resolve, reject });
			pump();
			return promise;
		},
		async drain(): Promise<PoolTaskResult[]> {
			while (pending.length > 0 || inFlight > 0) {
				const { promise, resolve } = Promise.withResolvers<void>();
				drainWaiters.push(resolve);
				await promise;
			}
			return settled.filter((r): r is PoolTaskResult => r !== undefined);
		},
		async waitForSlot(): Promise<void> {
			while (pending.length >= maxDepth && inFlight > 0) {
				const { promise, resolve } = Promise.withResolvers<void>();
				slotWaiters.push(resolve);
				await promise;
			}
		},
	};
}

/**
 * Drain `tasks` through a bounded work-stealing queue over `pool`, async: the
 * queued re-semanticization of {@link drainPoolAsync}. Tasks are enqueued in
 * order; when the queue is at its bound the drain waits for a slot instead of
 * dropping or rejecting the task, so a bulk drain never loses a task.
 * Results are returned in enqueue order.
 */
export async function drainPoolQueued(
	pool: WorkerPool,
	tasks: readonly PoolTask[],
	run: PoolAsyncRun,
	opts: QueueOptions = {},
): Promise<PoolTaskResult[]> {
	const queue = createWorkStealingQueue(pool, run, opts);
	const promised: Array<Promise<PoolTaskResult>> = [];
	for (const task of tasks) {
		const taskPromise = queue.enqueue(task).catch(async (error: unknown) => {
			if (error instanceof BackpressureRejected) {
				await queue.waitForSlot();
				return queue.enqueue(task);
			}
			throw error;
		});
		promised.push(taskPromise);
	}
	return Promise.all(promised);
}
