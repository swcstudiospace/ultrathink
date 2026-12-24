// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pstack verification worker pool — swarm pool surface for pstack
 * verification subagents. Pure config and skill routing; never spawns or
 * queues. Skill paths resolve under an explicit `skillsDir`, defaulting to the
 * vendored `adapters/pstack/skills` tree, never a hardcoded home-dir path.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Absolute pool-size bounds: a pool never runs 0 workers nor fans out unbounded. */
export const POOL_MIN_SIZE = 1;
export const POOL_MAX_SIZE = 8;
/** Default pool size when none is requested. */
export const DEFAULT_POOL_SIZE = 4;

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
	/** Stage rotation for worker skill selection; default STAGE_ORDER round-robin. */
	stages?: readonly PoolStage[];
}

export interface WorkerPool {
	skillsDir: string;
	size: number;
	workers: readonly PoolWorker[];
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

/** The poteto-mode frame files a workbook requires: `<skillsDir>/poteto-mode/SKILL.md` + `worker.md`. */
const WORKBOOK_FRAME_FILES: readonly string[] = ["SKILL.md", "worker.md"];

/** Absolute paths of the workbook frame files under a skills tree. */
export function workbookFramePaths(skillsDir: string): string[] {
	return WORKBOOK_FRAME_FILES.map((file) => join(skillsDir, "poteto-mode", file));
}

/** Whether both workbook frame files exist as files under `skillsDir`. */
export function hasWorkbookFrame(skillsDir: string): boolean {
	return workbookFramePaths(skillsDir).every((path) => {
		try {
			return statSync(path).isFile();
		} catch {
			return false;
		}
	});
}

/**
 * Pick one skill for a worker on `stage`: the stage's first skill present
 * on disk, else null. Null means no exact match, so the caller refuses the
 * work, never a silent fallback skill. Fail-closed on the
 * workbook frame too: when the poteto-mode frame (`SKILL.md` + `worker.md`)
 * is missing from the vendored skills dir (or `skillsDir` when given), no
 * skill is selected at all.
 */
export function selectSkillForStage(
	stage: PoolStage,
	available: readonly string[],
	skillsDir?: string,
): string | null {
	const frameDir = skillsDir ?? resolveVendoredSkillsDir();
	if (!frameDir || !hasWorkbookFrame(frameDir)) return null;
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
		pool: { skillsDir, size: workers.length, workers },
		availableSkills: available,
		clamped: (opts.size ?? DEFAULT_POOL_SIZE) !== size,
	};
}
