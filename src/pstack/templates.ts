// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Versioned loop-template bundles per archetype (E7): the code-first
 * equivalent of `${name}.v${n}.json` template files. Each archetype
 * (`feature` / `bugfix` / `refactor` / `research` / `docs`, the
 * {@link WorkbookArchetype} vocabulary of `./archetypes.ts`) ships one
 * typed constant: the phase-loop shape (a legal walk of the phase FSM),
 * the gate set (names drawn only from the precondition registry), the
 * HTIL severity policy, and the workbook step skeleton the archetype's
 * workbook compiles from. `loadTemplate` validates the bundle's version
 * on every load; a bundle from a newer template version is refused
 * typed, never silently downgraded.
 *
 * A milestone that runs off-template records each deviation in a
 * deviation list ({@link recordDeviation}); {@link diffTemplate} computes
 * the list from an actual run shape against its template. Pure: no I/O,
 * no clocks. Deviation lists are plain arrays, appended immutably.
 */
import { isRecord } from "../shared.ts";
import { isWorkbookArchetype, type WorkbookArchetype } from "./archetypes.ts";
import { isVisitedPhaseSequence, type HtilEntry, type PhaseName } from "../workflow/phase-loop.ts";
import { PRECONDITION_REGISTRY } from "../workflow/preconditions.ts";

/** The template bundle version this module loads. Any other version refuses typed. */
export const TEMPLATE_VERSION = 1;

/** HTIL severity vocabulary, derived from the loop's own entry type so the two never drift. */
type HtilSeverity = NonNullable<HtilEntry["severity"]>;

/** Gate names: exactly the precondition registry's entry names. */
type GateName = keyof typeof PRECONDITION_REGISTRY;

/** The workbook step skeleton: routed playbook plus step-id suffixes in run order (see `./archetypes.ts`). */
interface WorkbookSkeleton {
	playbook: string;
	stepSuffixes: readonly string[];
}

/**
 * One versioned loop-template bundle. `phaseLoopShape` is a legal phase
 * walk (Discuss-first, following the FSM edges including the
 * Verify -> Execute loop-back); `gateSet` names precondition registry
 * entries only; `htilPolicy` lists the severities HTIL entries opened
 * during this archetype may carry.
 */
export interface LoopTemplate {
	name: string;
	version: number;
	archetype: WorkbookArchetype;
	phaseLoopShape: readonly PhaseName[];
	gateSet: readonly GateName[];
	htilPolicy: readonly HtilSeverity[];
	workbookSkeleton: WorkbookSkeleton;
}

/** Reason codes for a refused template load or validation. */
export type TemplateReason = "unknown-archetype" | "unsupported-version" | "invalid-template";

/** Typed refusal for an unloadable template (never thrown; returned as a value). */
export class TemplateError extends Error {
	readonly code = "E-TEMPLATE" as const;
	readonly reason: TemplateReason;
	/** The archetype string the caller asked for (trimmed). */
	readonly archetype: string;
	constructor(reason: TemplateReason, archetype: string, detail?: string) {
		super(
			`E-TEMPLATE (${reason}): cannot load a loop template for archetype ${JSON.stringify(archetype)}${detail ? `: ${detail}` : ""}`,
		);
		this.name = "TemplateError";
		this.reason = reason;
		this.archetype = archetype;
	}
}

/** Result of {@link loadTemplate} and {@link validateTemplate}: the bundle, or the typed refusal. */
export type TemplateLoadResult =
	| { ok: true; template: LoopTemplate }
	| { ok: false; error: TemplateError };

/** One field a run deviated from its template in. */
type TemplateDeviationField = "phaseLoopShape" | "gateSet" | "htilPolicy" | "workbookSkeleton";

/** One recorded deviation: what the template said, what the run did, and why. */
export interface TemplateDeviation {
	archetype: WorkbookArchetype;
	field: TemplateDeviationField;
	/** The template's value, rendered for the record. */
	expected: string;
	/** The run's actual value, rendered for the record. */
	actual: string;
	/** Why the run deviated (operator-supplied; may be empty at record time). */
	reason: string;
}

/** The canonical full phase walk: Discuss -> Plan -> Execute -> Verify -> Ship. */
const FULL_WALK: readonly PhaseName[] = ["Discuss", "Plan", "Execute", "Verify", "Ship"];

/** All five registry gates: the default gate set for code-flavored archetypes. */
const ALL_GATES: readonly GateName[] = [
	"plan-gate",
	"ship-confirmation",
	"htil-sla",
	"quorum",
	"workbook-complete",
];

/** Feature: implement under the full walk with every gate armed. */
export const FEATURE_TEMPLATE_V1: LoopTemplate = {
	name: "feature",
	version: TEMPLATE_VERSION,
	archetype: "feature",
	phaseLoopShape: FULL_WALK,
	gateSet: ALL_GATES,
	htilPolicy: ["normal", "high"],
	workbookSkeleton: {
		playbook: "feature",
		stepSuffixes: ["implement", "deslop", "no-comments", "test", "record"],
	},
};

/**
 * Bugfix: the full walk with one Verify -> Execute rework loop recorded
 * in the shape; quorum stays armed (overrides still need it).
 */
export const BUGFIX_TEMPLATE_V1: LoopTemplate = {
	name: "bugfix",
	version: TEMPLATE_VERSION,
	archetype: "bugfix",
	phaseLoopShape: ["Discuss", "Plan", "Execute", "Verify", "Execute", "Verify", "Ship"],
	gateSet: ALL_GATES,
	htilPolicy: ["high", "normal"],
	workbookSkeleton: {
		playbook: "feature",
		stepSuffixes: ["reproduce", "fix", "deslop", "no-comments", "test"],
	},
};

/** Refactor: behavior is characterized before it is touched; no quorum gate. */
export const REFACTOR_TEMPLATE_V1: LoopTemplate = {
	name: "refactor",
	version: TEMPLATE_VERSION,
	archetype: "refactor",
	phaseLoopShape: FULL_WALK,
	gateSet: ["plan-gate", "ship-confirmation", "htil-sla", "workbook-complete"],
	htilPolicy: ["normal"],
	workbookSkeleton: {
		playbook: "feature",
		stepSuffixes: ["characterize", "refactor", "deslop", "no-comments", "test"],
	},
};

/** Research: reads under the investigation playbook; no ship-confirmation gate (nothing ships). */
export const RESEARCH_TEMPLATE_V1: LoopTemplate = {
	name: "research",
	version: TEMPLATE_VERSION,
	archetype: "research",
	phaseLoopShape: FULL_WALK,
	gateSet: ["plan-gate", "htil-sla", "workbook-complete"],
	htilPolicy: ["high", "normal"],
	workbookSkeleton: { playbook: "investigation", stepSuffixes: ["survey", "synthesize"] },
};

/** Docs: draft and check under the feature playbook; no quorum gate. */
export const DOCS_TEMPLATE_V1: LoopTemplate = {
	name: "docs",
	version: TEMPLATE_VERSION,
	archetype: "docs",
	phaseLoopShape: FULL_WALK,
	gateSet: ["plan-gate", "htil-sla", "workbook-complete"],
	htilPolicy: ["normal"],
	workbookSkeleton: { playbook: "feature", stepSuffixes: ["draft", "check"] },
};

/** Every shipped template bundle by archetype, for enumeration. */
export const TEMPLATE_REGISTRY: Readonly<Record<WorkbookArchetype, LoopTemplate>> = {
	feature: FEATURE_TEMPLATE_V1,
	bugfix: BUGFIX_TEMPLATE_V1,
	refactor: REFACTOR_TEMPLATE_V1,
	research: RESEARCH_TEMPLATE_V1,
	docs: DOCS_TEMPLATE_V1,
};

/** Severities the HTIL policy vocabulary admits. */
const HTIL_SEVERITIES: readonly HtilSeverity[] = ["critical", "high", "normal"];

/**
 * Validates an unknown value as a loop template bundle of the current
 * version: archetype vocabulary, version equality, a legal phase walk,
 * registry-only gate names, policy severities, and a non-empty skeleton.
 * Never throws; reports the first problem as a typed refusal.
 */
export function validateTemplate(value: unknown): TemplateLoadResult {
	if (!isRecord(value)) {
		return {
			ok: false,
			error: new TemplateError("invalid-template", "", "template must be an object"),
		};
	}
	const archetype = typeof value.archetype === "string" ? value.archetype : "";
	if (!isWorkbookArchetype(archetype)) {
		return { ok: false, error: new TemplateError("unknown-archetype", archetype) };
	}
	if (value.version !== TEMPLATE_VERSION) {
		return {
			ok: false,
			error: new TemplateError(
				"unsupported-version",
				archetype,
				`template version ${JSON.stringify(value.version)} is not ${TEMPLATE_VERSION}`,
			),
		};
	}
	const invalid = (detail: string): TemplateLoadResult => ({
		ok: false,
		error: new TemplateError("invalid-template", archetype, detail),
	});
	if (typeof value.name !== "string" || value.name.trim() === "") {
		return invalid("name must be a non-empty string");
	}
	const shape = value.phaseLoopShape;
	if (
		!Array.isArray(shape) ||
		shape.length === 0 ||
		!shape.every((phase) => typeof phase === "string") ||
		!isVisitedPhaseSequence(shape as PhaseName[])
	) {
		return invalid("phaseLoopShape must be a legal phase walk");
	}
	const gateSet = value.gateSet;
	if (
		!Array.isArray(gateSet) ||
		gateSet.length === 0 ||
		!gateSet.every((gate) => typeof gate === "string" && gate in PRECONDITION_REGISTRY)
	) {
		return invalid("gateSet must name precondition registry entries");
	}
	const htilPolicy = value.htilPolicy;
	if (
		!Array.isArray(htilPolicy) ||
		htilPolicy.length === 0 ||
		!htilPolicy.every((severity) => HTIL_SEVERITIES.includes(severity as HtilSeverity))
	) {
		return invalid("htilPolicy must list HTIL severities");
	}
	const skeleton = value.workbookSkeleton;
	if (
		!isRecord(skeleton) ||
		typeof skeleton.playbook !== "string" ||
		skeleton.playbook.trim() === "" ||
		!Array.isArray(skeleton.stepSuffixes) ||
		skeleton.stepSuffixes.length === 0 ||
		!skeleton.stepSuffixes.every((suffix) => typeof suffix === "string" && suffix.trim() !== "")
	) {
		return invalid("workbookSkeleton must name a playbook and step suffixes");
	}
	return { ok: true, template: value as unknown as LoopTemplate };
}

/**
 * Loads the shipped template bundle for one archetype, validating its
 * version (and the whole bundle) on the way out. An unknown archetype
 * refuses typed (`E-TEMPLATE`); never throws.
 */
export function loadTemplate(archetype: string): TemplateLoadResult {
	const requested = typeof archetype === "string" ? archetype.trim().toLowerCase() : "";
	if (!isWorkbookArchetype(requested)) {
		return { ok: false, error: new TemplateError("unknown-archetype", requested) };
	}
	return validateTemplate(TEMPLATE_REGISTRY[requested]);
}

/** The run shape {@link diffTemplate} compares against a template; every field optional. */
export interface ActualRunShape {
	phaseLoopShape?: readonly PhaseName[];
	gateSet?: readonly string[];
	htilPolicy?: readonly HtilSeverity[];
	workbookSkeleton?: WorkbookSkeleton;
}

/**
 * Computes the deviations of an actual run shape from its template, one
 * per field that differs, in template field order. Pure; an empty result
 * means the run followed the template exactly.
 */
export function diffTemplate(template: LoopTemplate, actual: ActualRunShape): TemplateDeviation[] {
	const deviations: TemplateDeviation[] = [];
	const push = (
		field: TemplateDeviationField,
		expected: readonly string[],
		got: readonly string[],
	) => {
		if (expected.length !== got.length || !expected.every((item, index) => item === got[index])) {
			deviations.push({
				archetype: template.archetype,
				field,
				expected: expected.join(","),
				actual: got.join(","),
				reason: "",
			});
		}
	};
	if (actual.phaseLoopShape !== undefined) {
		push("phaseLoopShape", template.phaseLoopShape, actual.phaseLoopShape);
	}
	if (actual.gateSet !== undefined) {
		push("gateSet", template.gateSet, actual.gateSet);
	}
	if (actual.htilPolicy !== undefined) {
		push("htilPolicy", template.htilPolicy, actual.htilPolicy);
	}
	if (actual.workbookSkeleton !== undefined) {
		push(
			"workbookSkeleton",
			[`${template.workbookSkeleton.playbook}:`, ...template.workbookSkeleton.stepSuffixes],
			[`${actual.workbookSkeleton.playbook}:`, ...actual.workbookSkeleton.stepSuffixes],
		);
	}
	return deviations;
}

/**
 * Records one deviation in a milestone's deviation list, returning the
 * new list (the input list is never mutated). A deviation with no reason
 * yet is still recorded; the reason is filled in by the operator.
 */
export function recordDeviation(
	deviations: readonly TemplateDeviation[],
	deviation: TemplateDeviation,
): TemplateDeviation[] {
	return [...deviations, deviation];
}
