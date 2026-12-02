// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Pstack subagent fleet — pure resolution and roster rendering.
 * Resolves each stage's workbook (poteto-mode frame, stage skills, routed
 * playbook, named principles) vendored-first with Cursor-cache fallback and
 * renders a per-stage skill roster for the GSD phase loop; the fleet changes
 * how each unit runs, never sequencing. Fail-closed: a required workbook file
 * absent from both sources refuses the whole fleet, never a partial roster.
 * Never throws: every failure is a `reason` or `null`.
 */
import { join } from "node:path";
import {
	DEFAULT_MAPPING,
	resolvePstack,
	resolveWorkbookFile,
	type StageMapping,
	type WorkbookFile,
	type WorkbookSource,
	type WorkbookSourceDir,
} from "../cursor/pstack.ts";
import { resolveVendoredSkillsDir } from "../swarm/pool.ts";

export type { WorkbookFile, WorkbookSource } from "../cursor/pstack.ts";

export type FleetStage = "discuss" | "plan" | "execute" | "review";

export interface FleetSkill {
	stage: FleetStage;
	name: string;
	path: string;
	purpose: string;
	/** The resolved workbook file for this skill, with the source that served it. */
	workbook: WorkbookFile;
}

export interface PlaybookRoute {
	/** The GSD stage this playbook plays. */
	stage: FleetStage;
	/** Playbook filename under poteto-mode/playbooks (without .md). */
	title: string;
	/** Absolute path to playbooks/<title>.md. */
	path: string;
	/** The resolved workbook file for this playbook, with the source that served it. */
	workbook: WorkbookFile;
}

/** A principle leaf skill named by the caller, resolved to its workbook file. */
export interface PrincipleWorkbook {
	/** Kebab name as passed by the caller (the `<name>` in `principle-<name>`). */
	name: string;
	/** Skill directory name: `principle-<name>`. */
	skillName: string;
	workbook: WorkbookFile;
}

/** The full workbook set one stage's unit must read first. */
export interface StageWorkbook {
	stage: FleetStage;
	frame: WorkbookFile[];
	skills: FleetSkill[];
	playbook: PlaybookRoute | null;
	principles: PrincipleWorkbook[];
}

export type SubagentFleet =
	| {
			ok: true;
			root: string;
			version: string;
			skills: FleetSkill[];
			playbooks: PlaybookRoute[];
			potetoModePath: string;
			/** Poteto-mode frame files (SKILL.md + worker.md), in read order. */
			frame: WorkbookFile[];
			principles: PrincipleWorkbook[];
			/** Per-stage workbook sets, in stage order. */
			workbooks: StageWorkbook[];
	  }
	| { ok: false; reason: string };

const STAGE_ORDER: readonly FleetStage[] = ["discuss", "plan", "execute", "review"];

/** Poteto playbook per GSD stage: the poteto command auto-selects this playbook for phase units of that stage. */
export const PLAYBOOK_ROUTES: ReadonlyArray<readonly [FleetStage, string]> = [
	["discuss", "investigation"],
	["plan", "multi-phase-plan"],
	["execute", "feature"],
	["review", "shipping"],
];

/** The routed playbook title for one stage (contract PLAYBOOK_ROUTES). */
export function playbookForStage(stage: FleetStage): string {
	return PLAYBOOK_ROUTES.find(([entry]) => entry === stage)?.[1] ?? "feature";
}

/** Purpose wording matches pstack.ts PURPOSES. */
const PURPOSES: Record<string, string> = {
	how: "read-only walkthrough of how the subsystem works before discussing changes",
	architect: "settle caller usage, types and module shape before the plan locks a design",
	arena: "run parallel alternative attempts and keep the best parts before committing to a design",
	tdd: "write the failing test first, then the fix, while executing",
	interrogate: "have different models try to break the diff during verification or review",
	"no-comments":
		"strip comments before review and fix accepted findings during verification or review",
};

/** Kebab-case principle names: lowercase words joined by single hyphens. */
const KEBAB_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Poteto-mode frame files, in read order. */
const FRAME_FILES: readonly string[] = ["poteto-mode/SKILL.md", "poteto-mode/worker.md"];

export function resolveSubagentFleet(input: {
	enabled: boolean;
	cursorDir?: string;
	homeDir: string;
	mapping?: Partial<Record<FleetStage, readonly string[]>>;
	forcedOff?: boolean;
	/** Kebab principle names; each must resolve to `skills/principle-<name>/SKILL.md`. */
	principles?: readonly string[];
	/** Vendored skills dir override (tests/fixtures); default: repo-relative via `resolveVendoredSkillsDir`. */
	vendoredSkillsDir?: string;
}): SubagentFleet {
	try {
		if (input.forcedOff)
			return { ok: false, reason: "pstack bridge forced off (ULTRATHINK_PSTACK=0)" };
		if (!input.enabled) return { ok: false, reason: "pstack bridge disabled" };

		const vendoredSkillsDir = input.vendoredSkillsDir ?? resolveVendoredSkillsDir();
		const cache = resolvePstack(input.cursorDir ?? join(input.homeDir, ".cursor"));
		const sources: WorkbookSourceDir[] = [];
		if (vendoredSkillsDir) sources.push({ source: "vendored", skillsDir: vendoredSkillsDir });
		if (!("reason" in cache)) sources.push({ source: "cache", skillsDir: cache.skillsDir });
		if (sources.length === 0)
			return {
				ok: false,
				reason: "reason" in cache ? cache.reason : "no workbook source available",
			};

		const required = (relativePath: string): WorkbookFile | { reason: string } => {
			const resolved = resolveWorkbookFile(sources, relativePath);
			if (!("reason" in resolved)) return resolved.file;
			// Keep the cache failure visible alongside the missing workbook path.
			return {
				reason: "reason" in cache ? `${resolved.reason}; ${cache.reason}` : resolved.reason,
			};
		};

		// Frame first: every stage's workbook starts from poteto-mode.
		const frame: WorkbookFile[] = [];
		for (const relativePath of FRAME_FILES) {
			const file = required(relativePath);
			if ("reason" in file) return { ok: false, reason: file.reason };
			frame.push(file);
		}

		const mapping: StageMapping = input.mapping ?? DEFAULT_MAPPING;
		const skills: FleetSkill[] = [];
		const playbooks: PlaybookRoute[] = [];
		const workbookSkills = new Map<FleetStage, FleetSkill[]>();
		const workbookPlaybooks = new Map<FleetStage, PlaybookRoute>();
		for (const stage of STAGE_ORDER) {
			const stageSkills: FleetSkill[] = [];
			for (const name of mapping[stage] ?? []) {
				const file = required(join(name, "SKILL.md"));
				if ("reason" in file) return { ok: false, reason: file.reason };
				const skill: FleetSkill = {
					stage,
					name,
					path: file.path,
					purpose: PURPOSES[name] ?? `pstack ${name} skill`,
					workbook: file,
				};
				skills.push(skill);
				stageSkills.push(skill);
			}
			workbookSkills.set(stage, stageSkills);
			const title = playbookForStage(stage);
			// Playbooks stay optional here: the dispatcher fail-closes per unit
			// when its routed playbook is absent from both sources.
			const resolved = resolveWorkbookFile(
				sources,
				join("poteto-mode", "playbooks", `${title}.md`),
			);
			if (!("reason" in resolved)) {
				const route: PlaybookRoute = {
					stage,
					title,
					path: resolved.file.path,
					workbook: resolved.file,
				};
				playbooks.push(route);
				workbookPlaybooks.set(stage, route);
			}
		}
		if (skills.length === 0) return { ok: false, reason: "no pstack skills resolved" };

		const principles: PrincipleWorkbook[] = [];
		for (const name of [...new Set(input.principles ?? [])]) {
			if (!KEBAB_NAME.test(name))
				return {
					ok: false,
					reason: `invalid principle name "${name}": expected kebab-case (skills/principle-<name>/SKILL.md)`,
				};
			const skillName = `principle-${name}`;
			const file = required(join(skillName, "SKILL.md"));
			if ("reason" in file) return { ok: false, reason: file.reason };
			principles.push({ name, skillName, workbook: file });
		}

		const workbooks: StageWorkbook[] = STAGE_ORDER.map((stage) => ({
			stage,
			frame,
			skills: workbookSkills.get(stage) ?? [],
			playbook: workbookPlaybooks.get(stage) ?? null,
			principles,
		}));

		return {
			ok: true,
			root: "reason" in cache ? vendoredSkillsDir! : cache.root,
			version: "reason" in cache ? "vendored" : cache.version,
			skills,
			playbooks,
			potetoModePath: frame[0]!.path,
			frame,
			principles,
			workbooks,
		};
	} catch (error) {
		return { ok: false, reason: String(error) };
	}
}

export function renderSubagentRoster(fleet: SubagentFleet, cap = 4000): string | null {
	try {
		if (!fleet.ok) return null;
		// Cap budget: `cap` is a hard ceiling, never raised to fit prose. The roster
		// stays under it by factoring each source's absolute root onto one
		// "Workbook roots" line and listing every workbook as a relative path under
		// its source root, instead of repeating a long absolute path (plus purpose
		// prose) on every line. Over-cap still fails open with null.
		const roots = new Map<WorkbookSource, string>();
		const display = (file: WorkbookFile, relativePath: string): string => {
			const suffix = `/${relativePath}`;
			if (!relativePath || !file.path.endsWith(suffix)) return file.path;
			const root = file.path.slice(0, -suffix.length);
			if (!roots.has(file.source)) roots.set(file.source, root);
			return roots.get(file.source) === root ? relativePath : file.path;
		};
		const frame = fleet.frame.map((file, index) => ({
			file,
			shown: display(file, FRAME_FILES[index] ?? ""),
		}));
		const skills = fleet.skills.map((skill) => ({
			skill,
			shown: display(skill.workbook, join(skill.name, "SKILL.md")),
		}));
		const playbooks = fleet.playbooks.map((route) => ({
			route,
			shown: display(route.workbook, join("poteto-mode", "playbooks", `${route.title}.md`)),
		}));
		const principles = fleet.principles.map((principle) => ({
			principle,
			shown: display(principle.workbook, join(principle.skillName, "SKILL.md")),
		}));
		const lines = ["## PSTACK subagent fleet", "## Required workbooks"];
		if (roots.size > 0) {
			lines.push(
				`Workbook roots: ${[...roots]
					.map(([source, root]) => `(${source}) ${root}`)
					.join("; ")} (join the root for a line's source with its relative path)`,
			);
		}
		lines.push(
			"Read first: before any other work, read every workbook file listed for your stage, in the order listed; if any is unreadable, stop and report it - never improvise a substitute.",
		);
		for (const { file, shown } of frame) {
			lines.push(`- [frame] ${shown} (source: ${file.source})`);
		}
		lines.push(
			`- poteto-mode - read ${frame[0]?.shown ?? fleet.potetoModePath} first - the poteto command auto-selects the playbook for each phase`,
		);
		for (const { skill, shown } of skills) {
			lines.push(
				`- [${skill.stage}] ${skill.name} - read ${shown} (source: ${skill.workbook.source})`,
			);
		}
		for (const { route, shown } of playbooks) {
			lines.push(
				`- [playbook:${route.stage}] playbooks/${route.title}.md - read ${shown} (source: ${route.workbook.source})`,
			);
		}
		for (const { principle, shown } of principles) {
			lines.push(
				`- [principle] ${principle.skillName} - read ${shown} (source: ${principle.workbook.source})`,
			);
		}
		lines.push(
			"Spawn one subagent per unit in ONE message that reads poteto-mode/SKILL.md + worker.md first, then the selected playbook; units of the same wave run concurrently (no shared files within a wave), matching the GSDExecutor flow",
		);
		lines.push(
			"The GSD phase loop still sequences the waves (TodoWrite, .planning artifacts, verify gate); the fleet only changes how each unit runs. Absent this section, spawn generic Task subagents.",
		);
		const block = lines.join("\n");
		return block.length > cap ? null : block;
	} catch {
		return null;
	}
}
