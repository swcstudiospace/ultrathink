// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pstack verification worker pool — swarm pool surface for pstack
 * verification subagents. Pure config + queue-drain helpers; never spawns.
 * Status vocabulary mirrors `src/pstack/background-host.ts` (running /
 * degraded / blocked / stopped / orphaned) and retry bounds mirror its
 * `MAX_START_ATTEMPTS` (2 attempts total). Skill paths resolve under an
 * explicit `skillsDir`, defaulting to the vendored `adapters/pstack/skills`
 * tree — never a hardcoded home-dir path.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Pool task outcome: host states plus the fail-closed routing verdict — a task
whose stage has no exact skill on disk is `verification-failed`, never run on a fallback skill. */
type PoolTaskStatus =
	| "running"
	| "degraded"
	| "blocked"
	| "stopped"
	| "orphaned"
	| "verification-failed";

/** Absolute pool-size bounds: a pool never runs 0 workers nor fans out unbounded. */
export const POOL_MIN_SIZE = 1;
export const POOL_MAX_SIZE = 8;
/** Default pool size when none is requested. */
export const DEFAULT_POOL_SIZE = 4;
/**
 * Bounded attempts per queued task (ASSUMPTION, mirrors host
 * MAX_START_ATTEMPTS): 2 attempts total, then degraded — never infinite.
 */
export const MAX_TASK_ATTEMPTS = 2;

export type PoolStage = "discuss" | "plan" | "execute" | "review";

/** One pstack skill per subtask stage; each worker picks exactly one entry. */
export const STAGE_SKILLS: Readonly<Record<PoolStage, readonly string[]>> = {
	discuss: ["how"],
	plan: ["architect", "arena"],
	execute: ["tdd"],
	review: ["interrogate", "no-comments"],
};

const STAGE_ORDER: readonly PoolStage[] = ["discuss", "plan", "execute", "review"];

export interface PoolWorker {
	id: number;
	stage: PoolStage;
	skill: string;
	skillPath: string;
}

export interface PoolOptions {
	/** Requested worker count; clamped into [minSize, maxSize] ∩ [POOL_MIN_SIZE, POOL_MAX_SIZE]. */
	size?: number;
	minSize?: number;
	maxSize?: number;
	/** Skill tree root; defaults to the vendored adapters/pstack/skills dir. */
	skillsDir?: string;
	/** Attempts per task before it goes degraded; default MAX_TASK_ATTEMPTS. */
	maxAttempts?: number;
	/** Stage rotation for worker skill selection; default STAGE_ORDER round-robin. */
	stages?: readonly PoolStage[];
}

export interface WorkerPool {
	skillsDir: string;
	size: number;
	maxAttempts: number;
	workers: readonly PoolWorker[];
}

export interface PoolTask {
	id: string;
	stage: PoolStage;
}

export interface PoolTaskResult {
	taskId: string;
	workerId: number;
	status: PoolTaskStatus;
	attempts: number;
}

/** Vendored skill tree, repo-relative: `<repo>/adapters/pstack/skills`. */
const VENDORED_SKILLS_SUFFIX = join("adapters", "pstack", "skills");

/**
 * Locate the vendored skill tree by walking up from `startDir` (default:
 * this file's directory). Returns undefined when no ancestor holds it —
 * callers then report blocked, never fall back to a home-dir path.
 */
export function resolveVendoredSkillsDir(
	startDir: string = dirname(new URL(import.meta.url).pathname),
): string | undefined {
	let dir = startDir;
	for (;;) {
		const candidate = join(dir, VENDORED_SKILLS_SUFFIX);
		try {
			if (statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* keep walking */
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function isSkillDir(skillsDir: string, name: string): boolean {
	try {
		return statSync(join(skillsDir, name, "SKILL.md")).isFile();
	} catch {
		return false;
	}
}

/** Skill names present on disk under `skillsDir` (dirs holding SKILL.md). */
export function listAvailableSkills(skillsDir: string): string[] {
	let entries: string[] = [];
	try {
		entries = readdirSync(skillsDir);
	} catch {
		return [];
	}
	return entries.filter((name) => isSkillDir(skillsDir, name)).sort();
}

function clampSize(requested: number | undefined, minSize: number, maxSize: number): number {
	const size = requested ?? DEFAULT_POOL_SIZE;
	return Math.min(Math.max(Math.floor(size), minSize), maxSize);
}

/**
 * Pick one skill for a worker on `stage`: the stage's first skill present
 * on disk, else null. Null means no exact match — the caller marks the task
 * `verification-failed`, never a silent fallback skill.
 */
export function selectSkillForStage(stage: PoolStage, available: readonly string[]): string | null {
	for (const name of STAGE_SKILLS[stage] ?? []) {
		if (available.includes(name)) return name;
	}
	return null;
}

export interface CreatePoolResult {
	ok: true;
	pool: WorkerPool;
	availableSkills: string[];
	clamped: boolean;
}

export interface CreatePoolBlocked {
	ok: false;
	status: "blocked";
	reason: string;
}

/**
 * Build a worker pool: resolve the skill tree (explicit `skillsDir`, else
 * the vendored tree), clamp the size into bounds, and give each worker
 * exactly one skill for its subtask stage. Never throws: an unusable skill
 * tree is `blocked`, and so is a tree missing any rotated stage's skill —
 * a worker never runs on a fallback skill.
 */
export function createPool(opts: PoolOptions = {}): CreatePoolResult | CreatePoolBlocked {
	const minSize = Math.max(opts.minSize ?? POOL_MIN_SIZE, POOL_MIN_SIZE);
	const maxSize = Math.min(opts.maxSize ?? POOL_MAX_SIZE, POOL_MAX_SIZE);
	const floor = Math.min(minSize, maxSize);
	const ceiling = Math.max(minSize, maxSize);
	const skillsDir = opts.skillsDir ?? resolveVendoredSkillsDir();
	if (!skillsDir || !existsSync(skillsDir)) {
		return { ok: false, status: "blocked", reason: "no pstack skills resolved" };
	}
	const available = listAvailableSkills(skillsDir);
	if (available.length === 0) {
		return { ok: false, status: "blocked", reason: "no pstack skills resolved" };
	}
	const size = clampSize(opts.size, floor, ceiling);
	const stages = opts.stages ?? STAGE_ORDER;
	const maxAttempts =
		opts.maxAttempts && opts.maxAttempts > 0 ? Math.floor(opts.maxAttempts) : MAX_TASK_ATTEMPTS;
	const workers: PoolWorker[] = [];
	for (let id = 0; id < size; id++) {
		const stage = stages[id % stages.length] ?? "execute";
		// Fail-closed: a stage with no exact skill on disk blocks the whole
		// pool — the lane refusal carries the stage, never a fallback skill.
		const skill = selectSkillForStage(stage, available);
		if (!skill) {
			return { ok: false, status: "blocked", reason: `no pstack skill for stage ${stage}` };
		}
		workers.push({ id, stage, skill, skillPath: join(skillsDir, skill, "SKILL.md") });
	}
	return {
		ok: true,
		pool: { skillsDir, size: workers.length, maxAttempts, workers },
		availableSkills: available,
		clamped: (opts.size ?? DEFAULT_POOL_SIZE) !== size,
	};
}

/**
 * Drain `tasks` FIFO over the pool with bounded retries: each task runs on
 * the next worker round-robin; a `false` from `run` retries up to
 * `pool.maxAttempts`, then the task is `degraded`. A task whose stage has no
 * exact skill on disk is `verification-failed` without invoking `run` — never
 * a silent fallback skill. An empty queue drains to `blocked` per task id.
 * Synchronous and pure — `run` is the only effect.
 */
export function drainPool(
	pool: WorkerPool,
	tasks: readonly PoolTask[],
	run: (worker: PoolWorker, task: PoolTask, attempt: number) => boolean,
): PoolTaskResult[] {
	const available = listAvailableSkills(pool.skillsDir);
	return tasks.map((task, index) => {
		// Fail-closed routing: no exact stage skill means the task cannot run
		// as specified, so it is `verification-failed` with zero attempts.
		if (!selectSkillForStage(task.stage, available)) {
			return { taskId: task.id, workerId: -1, status: "verification-failed" as const, attempts: 0 };
		}
		const worker = pool.workers[index % pool.workers.length];
		if (!worker) return { taskId: task.id, workerId: -1, status: "blocked" as const, attempts: 0 };
		let attempts = 0;
		for (let attempt = 1; attempt <= pool.maxAttempts; attempt++) {
			attempts = attempt;
			if (run(worker, task, attempt)) {
				return { taskId: task.id, workerId: worker.id, status: "running" as const, attempts };
			}
		}
		return { taskId: task.id, workerId: worker.id, status: "degraded" as const, attempts };
	});
}
