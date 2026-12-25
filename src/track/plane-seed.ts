// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The Flow B milestone seeds (design: wave2-design.md §3.1/§3.3; W5): the three
 * outstanding milestones from the W1 forensic — v1.15, v1.30, v1.42 — as versioned
 * seed artefacts under `plane-seeds/`, in exactly the shape `materialiseMilestone`
 * consumes. Every phase carries its forensic status class, and the class decides
 * how (or whether) the phase is seeded:
 *
 * - `landed-baseline` phases are NOT seeded at all — they sit in the seed's
 *   `excluded` register with the reason, so landed work is never re-counted as
 *   open scope. A dependency onto an excluded phase has no verified ref and
 *   defers into `pendingLinks` by the adapter's own rule (§3.5).
 * - `evidence-write-back` phases seed as Todo: the code landed, the record did
 *   not; the seeded tasks are the write-back, never code work.
 * - `human-verification` phases seed as Held + the `hitl` label (§3.4): the
 *   state is visible on the board, the evidence-gathering is a human act.
 * - `no-decision-record` seeds as Held + `hitl` too — undecided, never as
 *   planned work.
 * - `planned-not-programmed` phases seed as Backlog, honestly unstarted.
 *
 * The loader validates a seed completely (closed class set, unique ids, every
 * status mappable through the §3.4 table) before any Plane call can be made
 * from it, so a malformed seed fails on the ground, never mid-run.
 */
import type { PlaneClient } from "../mcp/plane/client.ts";
import {
	deriveProjectIdentifier,
	mapPlaneStateName,
	materialiseMilestone,
	phaseExternalId,
	phaseTaskExternalId,
	planeStateSpec,
	projectExternalId,
	type MilestoneMaterialiseOutcome,
	type MilestonePlan,
	type PlaneExpectedRecord,
} from "./plane.ts";

/** The closed forensic-class set (W1 forensic classifications, W5 seed use). */
export const FORENSIC_CLASSES = [
	"landed-baseline",
	"evidence-write-back",
	"human-verification",
	"partial-applied",
	"partial-code-present",
	"no-decision-record",
	"planned-not-programmed",
	"owner-decision",
] as const;

export type ForensicClass = (typeof FORENSIC_CLASSES)[number];

export interface PlaneSeedTask {
	id: string;
	title: string;
	body?: string;
	/** Defaults to the phase's class; set when the task's class differs (e.g. ZT-03). */
	forensicClass?: ForensicClass;
}

export interface PlaneSeedPhase {
	id: string;
	name: string;
	/** The source status spelling; must map through the §3.4 table. */
	status: string;
	hitlWaiting?: boolean;
	forensicClass: ForensicClass;
	summary?: string;
	dependsOn?: string[];
	tasks: PlaneSeedTask[];
}

export interface PlaneSeedExcluded {
	id: string;
	name: string;
	forensicClass: ForensicClass;
	reason: string;
}

export interface PlaneSeed {
	seedVersion: 1;
	codebase: string;
	/** The milestone id as written in the roadmap, e.g. "v1.42". */
	milestone: string;
	milestoneName: string;
	source: string;
	note?: string;
	phases: PlaneSeedPhase[];
	excluded: PlaneSeedExcluded[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, field: string, where: string): string {
	const value = record[field];
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`plane seed: ${where}.${field} must be a non-empty string`);
	}
	return value;
}

function optionalString(
	record: Record<string, unknown>,
	field: string,
	where: string,
): string | undefined {
	const value = record[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`plane seed: ${where}.${field} must be a string`);
	return value;
}

function requireClass(value: unknown, where: string): ForensicClass {
	if (typeof value === "string" && (FORENSIC_CLASSES as readonly string[]).includes(value)) {
		return value as ForensicClass;
	}
	throw new Error(`plane seed: ${where} has unknown forensic class ${JSON.stringify(value)}`);
}

/**
 * Parses and fully validates one seed artefact. Throws on any shape violation —
 * an unknown forensic class, a duplicate phase or task id, an excluded phase
 * that is also seeded, a `landed-baseline` phase in the seeded set, or a status
 * the §3.4 table cannot map (never defaulted, per the design).
 */
export function loadPlaneSeed(raw: unknown): PlaneSeed {
	if (!isRecord(raw)) throw new Error("plane seed: the seed artefact must be an object");
	const where = "seed";
	if (raw.seedVersion !== 1) throw new Error("plane seed: seedVersion must be 1");
	const codebase = requireString(raw, "codebase", where);
	const milestone = requireString(raw, "milestone", where);
	const milestoneName = requireString(raw, "milestoneName", where);
	const source = requireString(raw, "source", where);
	const note = optionalString(raw, "note", where);
	if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
		throw new Error("plane seed: phases must be a non-empty array");
	}
	if (!Array.isArray(raw.excluded)) throw new Error("plane seed: excluded must be an array");
	const phases: PlaneSeedPhase[] = [];
	const phaseIds = new Set<string>();
	for (const [index, entry] of raw.phases.entries()) {
		const at = `phases[${index}]`;
		if (!isRecord(entry)) throw new Error(`plane seed: ${at} must be an object`);
		const id = requireString(entry, "id", at);
		if (phaseIds.has(id)) throw new Error(`plane seed: duplicate phase id ${id}`);
		phaseIds.add(id);
		const forensicClass = requireClass(entry.forensicClass, `${at} (phase ${id})`);
		if (forensicClass === "landed-baseline") {
			throw new Error(
				`plane seed: phase ${id} is landed-baseline and must sit in excluded, never in the seeded phases`,
			);
		}
		const status = requireString(entry, "status", at);
		if (!mapPlaneStateName(status)) {
			throw new Error(
				`plane seed: phase ${id} has unmapped status "${status}" (design §3.4: never defaulted)`,
			);
		}
		if (entry.hitlWaiting !== undefined && typeof entry.hitlWaiting !== "boolean") {
			throw new Error(`plane seed: ${at}.hitlWaiting must be a boolean`);
		}
		const dependsOn: string[] = [];
		if (entry.dependsOn !== undefined) {
			if (!Array.isArray(entry.dependsOn))
				throw new Error(`plane seed: ${at}.dependsOn must be an array`);
			for (const dep of entry.dependsOn) {
				if (typeof dep !== "string" || dep === "") {
					throw new Error(`plane seed: ${at}.dependsOn entries must be non-empty strings`);
				}
				dependsOn.push(dep);
			}
		}
		if (!Array.isArray(entry.tasks)) throw new Error(`plane seed: ${at}.tasks must be an array`);
		const tasks: PlaneSeedTask[] = [];
		const taskIds = new Set<string>();
		for (const [taskIndex, taskEntry] of entry.tasks.entries()) {
			const taskAt = `${at}.tasks[${taskIndex}]`;
			if (!isRecord(taskEntry)) throw new Error(`plane seed: ${taskAt} must be an object`);
			const taskId = requireString(taskEntry, "id", taskAt);
			if (taskIds.has(taskId))
				throw new Error(`plane seed: duplicate task id ${taskId} in phase ${id}`);
			taskIds.add(taskId);
			tasks.push({
				id: taskId,
				title: requireString(taskEntry, "title", taskAt),
				...(optionalString(taskEntry, "body", taskAt) !== undefined
					? { body: optionalString(taskEntry, "body", taskAt) as string }
					: {}),
				...(taskEntry.forensicClass !== undefined
					? { forensicClass: requireClass(taskEntry.forensicClass, `${taskAt} (task ${taskId})`) }
					: {}),
			});
		}
		phases.push({
			id,
			name: requireString(entry, "name", at),
			status,
			...(entry.hitlWaiting === true ? { hitlWaiting: true } : {}),
			forensicClass,
			...(optionalString(entry, "summary", at) !== undefined
				? { summary: optionalString(entry, "summary", at) as string }
				: {}),
			...(dependsOn.length > 0 ? { dependsOn } : {}),
			tasks,
		});
	}
	const excluded: PlaneSeedExcluded[] = [];
	for (const [index, entry] of raw.excluded.entries()) {
		const at = `excluded[${index}]`;
		if (!isRecord(entry)) throw new Error(`plane seed: ${at} must be an object`);
		const id = requireString(entry, "id", at);
		if (phaseIds.has(id)) throw new Error(`plane seed: phase ${id} is both seeded and excluded`);
		excluded.push({
			id,
			name: requireString(entry, "name", at),
			forensicClass: requireClass(entry.forensicClass, `${at} (phase ${id})`),
			reason: requireString(entry, "reason", at),
		});
	}
	return {
		seedVersion: 1,
		codebase,
		milestone,
		milestoneName,
		source,
		...(note !== undefined ? { note } : {}),
		phases,
		excluded,
	};
}

/** The Flow B input (§3.3) for one seed: the adapter consumes this verbatim. */
export function seedToMilestonePlan(seed: PlaneSeed): MilestonePlan {
	return {
		codebase: seed.codebase,
		id: seed.milestone,
		phases: seed.phases.map((phase) => ({
			id: phase.id,
			name: phase.name,
			status: phase.status,
			...(phase.summary !== undefined ? { summary: phase.summary } : {}),
			...(phase.hitlWaiting === true ? { hitlWaiting: true } : {}),
			...(phase.dependsOn !== undefined ? { dependsOn: [...phase.dependsOn] } : {}),
			tasks: phase.tasks.map((task) => ({
				id: task.id,
				title: task.title,
				...(task.body !== undefined ? { body: task.body } : {}),
			})),
		})),
	};
}

export interface SeedCounts {
	phases: number;
	tasks: number;
	excluded: number;
	phasesByClass: Record<string, number>;
	tasksByClass: Record<string, number>;
	/** Dependency links whose target is not a seeded phase — these defer (§3.5). */
	deferredLinks: { phaseId: string; dependsOn: string }[];
}

/** Counts a seed honestly: seeded rows only; excluded rows are counted apart. */
export function countSeed(seed: PlaneSeed): SeedCounts {
	const phasesByClass: Record<string, number> = {};
	const tasksByClass: Record<string, number> = {};
	const seededIds = new Set(seed.phases.map((phase) => phase.id));
	const deferredLinks: { phaseId: string; dependsOn: string }[] = [];
	let tasks = 0;
	for (const phase of seed.phases) {
		phasesByClass[phase.forensicClass] = (phasesByClass[phase.forensicClass] ?? 0) + 1;
		for (const dependency of phase.dependsOn ?? []) {
			if (!seededIds.has(dependency))
				deferredLinks.push({ phaseId: phase.id, dependsOn: dependency });
		}
		for (const task of phase.tasks) {
			tasks += 1;
			const cls = task.forensicClass ?? phase.forensicClass;
			tasksByClass[cls] = (tasksByClass[cls] ?? 0) + 1;
		}
	}
	return {
		phases: seed.phases.length,
		tasks,
		excluded: seed.excluded.length,
		phasesByClass,
		tasksByClass,
		deferredLinks,
	};
}

/**
 * The reconciler's expected records for one seed (§3.6): what Plane should hold
 * after a seed run — phase issues in their mapped state group, task sub-issues
 * under them (seeded Todo, the `unstarted` group), dependencies as recorded.
 */
export function expectedRecordsForSeed(seed: PlaneSeed): PlaneExpectedRecord[] {
	const records: PlaneExpectedRecord[] = [];
	const seededIds = new Set(seed.phases.map((phase) => phase.id));
	for (const phase of seed.phases) {
		const stateName = mapPlaneStateName(phase.status);
		const spec = stateName ? planeStateSpec(stateName) : undefined;
		// Only links between two seeded phases are expected: a link onto an
		// excluded phase defers by design (§3.5) and is reported through the
		// run's pendingLinks, not as reconciler drift.
		const liveDeps = (phase.dependsOn ?? []).filter((dependency) => seededIds.has(dependency));
		records.push({
			externalId: phaseExternalId(seed.codebase, seed.milestone, phase.id),
			kind: "issue",
			...(spec ? { stateGroup: spec.group } : {}),
			...(liveDeps.length > 0
				? {
						dependsOnExternalIds: liveDeps.map((dependency) =>
							phaseExternalId(seed.codebase, seed.milestone, dependency),
						),
					}
				: {}),
		});
		for (const task of phase.tasks) {
			records.push({
				externalId: phaseTaskExternalId(seed.codebase, seed.milestone, phase.id, task.id),
				kind: "sub-issue",
				parentExternalId: phaseExternalId(seed.codebase, seed.milestone, phase.id),
				stateGroup: "unstarted",
			});
		}
	}
	return records;
}

export interface SeedRunOutcome {
	outcome: MilestoneMaterialiseOutcome;
	counts: SeedCounts;
	/** The derived project identifier the run ensured (§3.1, e.g. UL142). */
	projectIdentifier: string;
	/** The project's external id (§3.6). */
	projectExternalId: string;
}

/**
 * One idempotent seed run over Flow B: materialise the seed's milestone into
 * its project. Re-running over the same workspace creates nothing twice — the
 * adapter's create-or-reuse and external-pair upserts carry the idempotency,
 * and refs are only ever recorded after read-back (§3.6).
 */
export async function runSeed(
	client: PlaneClient,
	seed: PlaneSeed,
	opts: { deadlineMs?: number } = {},
): Promise<SeedRunOutcome> {
	const outcome = await materialiseMilestone(client, seedToMilestonePlan(seed), opts);
	return {
		outcome,
		counts: countSeed(seed),
		projectIdentifier: deriveProjectIdentifier(seed.codebase, seed.milestone),
		projectExternalId: projectExternalId(seed.codebase, seed.milestone),
	};
}
