// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Per-archetype workbook selection (§E2, here side only): maps a work
 * archetype to the playbook it runs under and the ordered step shape that
 * replaces the generic unit step the dispatcher compiles for one unit
 * (`compileBoundWorkbook` in `./dispatcher.ts`: a single manual-check
 * step under the routed playbook, evidence on `dispatch:<unit>`).
 *
 * The selection is compile-ready: `playbook` / `node` / `steps` /
 * `context` feed `compileWorkbook` (`./workbook.ts`) unchanged, so
 * `swarm_plan` (agent-swarm side) compiles the chosen archetype and
 * cites it with `workbookRefFor` (`./contract.ts`). Playbook titles stay
 * inside the fleet's routed set (`PLAYBOOK_ROUTES` in `./subagents.ts`):
 * the execute-flavored archetypes run under `feature`, research under
 * `investigation`; an unknown archetype refuses typed, never throws.
 */
import { createHash } from "node:crypto";
import type { CompileWorkbookInput } from "./workbook.ts";

/** Work archetype a unit is dispatched as. */
export type WorkbookArchetype = "feature" | "bugfix" | "refactor" | "research" | "docs";

type Step = CompileWorkbookInput["steps"][number];
type Playbook = CompileWorkbookInput["playbook"];
type Node = CompileWorkbookInput["node"];
type Context = CompileWorkbookInput["context"];

/**
 * Archetype to routed playbook (fleet titles only, see the module
 * header): `feature` / `bugfix` / `refactor` / `docs` execute under
 * `feature`, `research` reads under `investigation`. The playbook digest
 * derivation (`<name>@1`) matches `compileBoundWorkbook` in the
 * dispatcher, so a playbook citation agrees across both paths.
 */
const ARCHETYPE_PLAYBOOKS: Readonly<Record<WorkbookArchetype, string>> = {
	feature: "feature",
	bugfix: "feature",
	refactor: "feature",
	research: "investigation",
	docs: "feature",
};

/** How one archetype's steps override the generic unit step (see the module header). */
interface ArchetypeStepOverride {
	/** The generic unit step id this archetype replaces (the unit itself). */
	replaces: string;
	/** Archetype step ids included, in run order. */
	included: string[];
	/** Generic step id to leading archetype step id. */
	renamed: Record<string, string>;
	/** Generic step ids omitted: the generic single-step shape is not used. */
	omitted: string[];
}

/** One selected workbook, compile-ready for `compileWorkbook` plus its step override. */
interface WorkbookArchetypeSelection {
	archetype: WorkbookArchetype;
	playbook: Playbook;
	node: Node;
	steps: Step[];
	context: Context;
	override: ArchetypeStepOverride;
}

/** Reason codes for a refused archetype selection. */
export type ArchetypeReason = "unknown-archetype" | "invalid-unit";

/** Typed refusal for an unselectable archetype (never thrown; returned as a value). */
export class ArchetypeError extends Error {
	readonly code = "E-ARCHETYPE" as const;
	readonly reason: ArchetypeReason;
	/** The archetype string the caller asked for (trimmed). */
	readonly archetype: string;
	constructor(reason: ArchetypeReason, archetype: string) {
		super(
			`E-ARCHETYPE (${reason}): cannot select a workbook for archetype ${JSON.stringify(archetype)}`,
		);
		this.name = "ArchetypeError";
		this.reason = reason;
		this.archetype = archetype;
	}
}

/** Result of {@link selectWorkbookForArchetype}: the selection, or the typed refusal. */
export type ArchetypeSelectionResult =
	| { ok: true; selection: WorkbookArchetypeSelection }
	| { ok: false; error: ArchetypeError };

/** Type guard for a workbook archetype. */
export function isWorkbookArchetype(value: unknown): value is WorkbookArchetype {
	return (
		value === "feature" ||
		value === "bugfix" ||
		value === "refactor" ||
		value === "research" ||
		value === "docs"
	);
}

/**
 * Ordered steps for one archetype, each derived from the generic unit
 * step: `instructionRef` under the routed playbook, no required tools or
 * skills (fleet parity), and the archetype's own evidence artifact. The
 * code-flavored shapes carry explicit deslop and no-comments steps before
 * their command check; the last step of the code-flavored shapes records
 * the unit outcome on the dispatch, word for word with the dispatcher's
 * generic exit criteria.
 */
function stepsFor(archetype: WorkbookArchetype, unit: string, playbook: string): Step[] {
	const record: Step = {
		id: `${unit}-record`,
		instructionRef: `playbook:${playbook}#${unit}-record`,
		requiredTools: [],
		requiredSkills: [],
		check: { kind: "manual" },
		evidenceSlot: { artifact: `dispatch:${unit}`, digestField: "digest" },
		exitCriteria: "unit outcome recorded on the dispatch record",
	};
	const test: Step = {
		id: `${unit}-test`,
		instructionRef: `playbook:${playbook}#${unit}-test`,
		requiredTools: [],
		requiredSkills: [],
		check: { kind: "command", command: "bun test" },
		evidenceSlot: { artifact: "test-report", digestField: "sha256" },
		exitCriteria: "bun test passes",
	};
	const step = (id: string, artifact: string, exitCriteria: string): Step => ({
		id,
		instructionRef: `playbook:${playbook}#${id}`,
		requiredTools: [],
		requiredSkills: [],
		check: { kind: "manual" },
		evidenceSlot: { artifact, digestField: "digest" },
		exitCriteria,
	});
	const clean: Step[] = [
		step(`${unit}-deslop`, `deslop:${unit}`, "code deslop applied"),
		step(`${unit}-no-comments`, `no-comments:${unit}`, "no comments in the change"),
	];
	switch (archetype) {
		case "feature":
			return [
				step(`${unit}-implement`, `impl:${unit}`, "feature implemented"),
				...clean,
				test,
				record,
			];
		case "bugfix":
			return [
				step(`${unit}-reproduce`, `repro:${unit}`, "failing test recorded"),
				step(`${unit}-fix`, `impl:${unit}`, "fix implemented"),
				...clean,
				test,
			];
		case "refactor":
			return [
				step(
					`${unit}-characterize`,
					`characterization:${unit}`,
					"behavior characterized by a passing test",
				),
				step(`${unit}-refactor`, `impl:${unit}`, "refactor implemented"),
				...clean,
				test,
			];
		case "research":
			return [
				step(`${unit}-survey`, `survey:${unit}`, "sources surveyed"),
				step(`${unit}-synthesize`, `research:${unit}`, "findings synthesized"),
			];
		case "docs":
			return [
				step(`${unit}-draft`, `docs:${unit}`, "docs drafted"),
				step(`${unit}-check`, `docs-check:${unit}`, "links and code samples checked"),
			];
	}
}

/**
 * Selects the workbook for one archetype: the routed playbook, the
 * archetype step shape that overrides the generic unit step, and the
 * node/context `compileWorkbook` freezes into the digest. `unit` (the
 * graph node id) is required; `phase` defaults to `execute`. An unknown
 * archetype or a blank unit refuses typed (`E-ARCHETYPE`); never throws.
 */
export function selectWorkbookForArchetype(input: {
	archetype: string;
	unit: string;
	graphId?: string;
	phase?: string;
	correlationId?: string;
	dependencies?: readonly string[];
	acceptanceCriteria?: readonly string[];
}): ArchetypeSelectionResult {
	try {
		const requested = input.archetype.trim().toLowerCase();
		const unit = input.unit.trim();
		if (!isWorkbookArchetype(requested)) {
			return { ok: false, error: new ArchetypeError("unknown-archetype", requested) };
		}
		if (unit.length === 0) {
			return { ok: false, error: new ArchetypeError("invalid-unit", requested) };
		}
		const playbookName = ARCHETYPE_PLAYBOOKS[requested];
		const phase = (input.phase ?? "execute").trim() || "execute";
		const steps = stepsFor(requested, unit, playbookName);
		const selection: WorkbookArchetypeSelection = {
			archetype: requested,
			playbook: {
				name: playbookName,
				version: "1",
				digest: createHash("sha256").update(`${playbookName}@1`).digest("hex"),
			},
			node: {
				graphId: (input.graphId ?? phase).trim() || phase,
				nodeId: unit,
				phase,
				...(input.correlationId ? { correlationId: input.correlationId } : {}),
			},
			steps,
			context: {
				graphPosition: { phase, nodeId: unit },
				dependencies: [...(input.dependencies ?? [])],
				acceptanceCriteria: [...(input.acceptanceCriteria ?? [])],
			},
			override: {
				replaces: unit,
				included: steps.map((entry) => entry.id),
				renamed: { [unit]: steps[0]!.id },
				omitted: [unit],
			},
		};
		return { ok: true, selection };
	} catch {
		// reason: a selector must never throw past its caller; an unexpected
		// failure (e.g. a malformed input object) is a refused selection.
		return {
			ok: false,
			error: new ArchetypeError("unknown-archetype", String(input?.archetype ?? "")),
		};
	}
}
