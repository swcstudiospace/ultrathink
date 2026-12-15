// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Coined-tag registry for the adaptive XML tag grammar (GRAMMAR.md §6, decision D-G1).
 *
 * This is the single checked-in registry file for the grammar: it is amended by PR, like the
 * grammar itself. The uplift prompt instructs the model to reuse a registered tag before
 * coining a new one (§6.2 V3); the validator (grammar.ts) consults this file to distinguish
 * registered tags from provisional coinages (warning `grammar_extension_proposed`, §6.2 V6)
 * and to know which registered tags are subsection vocabulary that must nest under a surface
 * rather than sit at the root (§7.3 `orphan_spawn`).
 *
 * `root: true` means the tag may sit directly under the spec root (core children, surface
 * sections are instance-named so they are not listed individually, and spec-wide sections).
 * `root: false` means the tag is subsection vocabulary: it belongs under its surface/core parent.
 * F-36: conditional root notes (e.g. "root only for spec-wide risk") are advisory model
 * placement intent - `root: true` is what the validator enforces; it cannot judge conditions.
 */
export type TagContentType =
	| "core"
	| "surface"
	| "workflow"
	| "fsm"
	| "risk"
	| "unknowns"
	| "decision"
	| "data-flow"
	| "constraint";

export interface RegistryEntry {
	tag: string;
	type: TagContentType;
	root: boolean;
	note: string;
}

const e = (tag: string, type: TagContentType, root: boolean, note: string): RegistryEntry => ({
	tag,
	type,
	root,
	note,
});

export const TAG_REGISTRY: readonly RegistryEntry[] = [
	// Core skeleton (GRAMMAR §7.2) - root children, exactly once each.
	e("ORIGINAL", "core", true, "Verbatim user request; code-owned via ensureOriginal()."),
	e("SYSTEM_ROLE", "core", true, "Coding-agent stance for the work."),
	e("CONTEXT", "core", true, "Background context (alternates with APP_CONTEXT)."),
	e("APP_CONTEXT", "core", true, "Product/app context (alternates with CONTEXT)."),
	e("SCOPE", "core", true, "What to implement now."),
	e("CONSTRAINTS", "core", true, "Spec-wide constraints (§3.8)."),
	e("ACCEPTANCE_CRITERIA", "core", true, "Observable, testable outcomes."),
	e("OUT_OF_SCOPE", "core", true, "Adjacent work not to start (promoted to required, §7.2/D-G4)."),
	e("ASSUMPTIONS", "core", true, "Statements proceeded on without proof (§3.5; D-G4)."),
	e(
		"AMBIGUITIES",
		"core",
		true,
		"Open questions, each with its default where required (§3.5; D-G4).",
	),
	// FSM shared vocabulary (GRAMMAR §4.1) - one vocabulary for spec content and the run record.
	e("STATES", "fsm", false, "Container of STATE elements for a surface lifecycle."),
	e("STATE", "fsm", false, "One state; its name is the `name` attribute value, never a tag (V5)."),
	e("TRANSITIONS", "fsm", false, "Container of TRANSITION elements."),
	e(
		"TRANSITION",
		"fsm",
		false,
		"Move between states; from/to name declared STATEs; exactly one GUARD.",
	),
	e("GUARD", "fsm", false, "Checkable predicate for a transition; `always` when unconditional."),
	e("ENTRY_ACTION", "fsm", false, "Work performed on entering a state."),
	e("EXIT_ACTION", "fsm", false, "Work performed on leaving a state."),
	e("PHASE", "fsm", false, "Named grouping of states forming one loop arc."),
	e("WAVE", "fsm", false, "Dependency level of parallel work inside a phase."),
	e("PHASES", "fsm", false, "Container form observed in the union for phase-loop content."),
	// Workflows (§3.2).
	e(
		"WORKFLOW",
		"workflow",
		true,
		"Generic procedure only when no domain name exists; root only when the workflow is the request's subject.",
	),
	e("PROCEDURE", "workflow", false, "Ordered procedure under its surface."),
	e("DEPLOY_AND_RESTART", "workflow", false, "Deployment procedure (union example)."),
	e("PREFLIGHT_VERIFICATION", "workflow", false, "Verification before an action boundary."),
	e("POST_DEPLOY_VERIFICATION", "workflow", false, "Verification after a deploy boundary."),
	e("CLOSING_VERIFICATION", "workflow", false, "Final verification step of a workflow."),
	// Risks / security (§3.4).
	e(
		"SECURITY_AND_VALIDATION",
		"risk",
		true,
		"A surface's combined risk treatment; root only for spec-wide risk.",
	),
	e(
		"SECURITY_REVIEW",
		"risk",
		false,
		"Security review scope; nests under the surface at risk, never at root (spec-wide text goes in CONSTRAINTS).",
	),
	e("HARDENING", "risk", true, "Hardening scope; root only for spec-wide risk."),
	e(
		"GRACEFUL_DEGRADATION",
		"risk",
		true,
		"Failure behaviour; nests under the surface at risk, root only for spec-wide risk.",
	),
	e(
		"SECRETS",
		"risk",
		false,
		"Credential handling; env var names / paths only, never values; nests under the surface at risk, never at root.",
	),
	e("KNOWN_INGESTION_DEFECTS", "risk", false, "Risk content named by its domain (union example)."),
	e("HARD_GATES", "decision", true, "Spec-wide gates governing the whole spec."),
	// Decisions (§3.6).
	e(
		"DECISION",
		"decision",
		true,
		"A single settled decision with rationale; root only when spec-wide.",
	),
	e("DECISION_OWNER", "decision", false, "Owner named for a decision."),
	e("HOSTING_DECISION", "decision", false, "Hosting choice grouping section (union example)."),
	e("HITL", "decision", true, "Decisions explicitly deferred to the operator."),
	e("HITL_DECISIONS_TO_SURFACE", "decision", true, "HITL decisions listed for the operator."),
	e(
		"MERGE_GATE",
		"decision",
		false,
		"Merge gate (§3.6); nests under the surface it governs, never at root (spec-wide text goes in CONSTRAINTS).",
	),
	e("MERGE_POLICY", "decision", true, "Spec-wide merge policy."),
	e("EVALUATION_RULE", "decision", true, "Spec-wide evaluation rule."),
	e("ADMISSION_DISCIPLINE", "decision", false, "Admission rules for a surface (union example)."),
	e(
		"PROGRAMME_MATERIALISATION",
		"decision",
		true,
		"Programme materialisation section (union example).",
	),
	// Data flows (§3.7, D-G2: pattern as specified; property P-P4 inactive until ratified).
	e(
		"DATA_FLOWS",
		"data-flow",
		true,
		"Grouping for >=3 flows in one spec; root level when neither endpoint is a section in this spec.",
	),
	e("SOURCE", "data-flow", false, "Flow source endpoint inside a _FLOW section."),
	e("DESTINATION", "data-flow", false, "Flow destination endpoint inside a _FLOW section."),
	e("CONSUMERS", "data-flow", false, "Consumers of a surface's output (union example)."),
	e("SOURCE_MATERIAL", "surface", false, "Source material section (union example)."),
	// Constraints (§3.8) - local forms nest under the surface they bind.
	e("TYPESCRIPT_ONLY", "constraint", false, "Local constraint: TypeScript only."),
	e("SINGLE_WRITER", "constraint", false, "Local constraint: single writer."),
	e("SINGLE_RESTART", "constraint", false, "Local constraint: single restart (union example)."),
	e("ADDITIVE_ONLY", "constraint", false, "Local constraint: additive changes only."),
	e(
		"NO_INVENTED_FACTS",
		"constraint",
		false,
		"Prohibition named by what it forbids (union model).",
	),
	e("NO_INVENTED_REPO_FACTS", "constraint", false, "Prohibition: no invented repository facts."),
	e("LOOP_BOUND", "constraint", false, "Bound on a loop; a GUARD when it guards a transition."),
	e("LOOP_SAFETY", "constraint", false, "Loop safety constraints (union example)."),
	e("PLATFORM_CONSTRAINTS", "constraint", true, "Spec-wide platform constraints."),
	e("CURRENT_STATE", "surface", false, "Before-state of a changed surface (§8 P-C1)."),
	e("DESIGN_SYSTEM_CONTINUITY", "surface", false, "Design-system continuity section."),
	e("STATES_AND_DEGRADATION", "fsm", false, "FSM section fused with degradation behaviour (§3.3)."),
	e("OUTER_LOOP", "fsm", false, "Phase-loop outer arc (union example)."),
	e("INNER_EXECUTION", "fsm", false, "Phase-loop inner execution (union example)."),
	e("CLIENT_SURFACE", "surface", false, "Client surface section (union example)."),
];

/** Tags forbidden as spawned tags (GRAMMAR §5 W2): generic containers, never domain names. */
export const GENERIC_CONTAINER_TAGS: ReadonlySet<string> = new Set([
	"ITEM",
	"CONTENT",
	"SECTION",
	"SURFACE",
	"SUBSECTION",
]);

const BY_TAG = new Map(TAG_REGISTRY.map((entry) => [entry.tag, entry]));

export function registryEntry(tag: string): RegistryEntry | undefined {
	return BY_TAG.get(tag);
}

export function isRegisteredTag(tag: string): boolean {
	return BY_TAG.has(tag);
}

/** Singular forms whose plural collection form is canonical (GRAMMAR §6.2 V4).
 * Detection map only (F-6): repair merges a root singular into the plural only
 * when the plural already exists; a lone singular (e.g. a root CONSTRAINT with
 * no CONSTRAINTS) is reported as a doublet, never renamed/merged by repair. */
export const SINGULAR_DOUBLET_OF: ReadonlyMap<string, string> = new Map([
	["AMBIGUITY", "AMBIGUITIES"],
	["ASSUMPTION", "ASSUMPTIONS"],
	["CONSTRAINT", "CONSTRAINTS"],
]);
