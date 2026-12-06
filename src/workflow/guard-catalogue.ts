// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { createHash } from "node:crypto";
import { FSM_SCHEMA_VERSION } from "./phase-loop.ts";
import type { PreconditionContext } from "./preconditions.ts";
import { evaluatePrecondition, PRECONDITION_REGISTRY } from "./preconditions.ts";

/**
 * The F1 guard catalogue (UT-1): the precondition registry exported as a
 * machine-readable contract artefact: the seed Substrate's registry (SB-1)
 * ingests and the F3 conformance corpus pins. Declarative: every refusal is
 * specified here as a prose template PLUS a probe context, and building the
 * catalogue evaluates each probe against the live registry, so the artefact
 * cannot drift from the guards it describes (a stale template fails the
 * build, and the committed JSON is compared against a fresh build in tests).
 * UT-3 wires this drift check into CI.
 */

/** One refusal a guard can name: its prose template and a probe that produces it verbatim. */
interface GuardRefusalSpec {
	/** Refusal prose with `{placeholder}` slots for the values a probe supplies. */
	readonly template: string;
	/** A context whose evaluation must fail with exactly `probeReason`. */
	readonly probe: PreconditionContext;
	/** The exact refusal prose `probe` produces today. */
	readonly probeReason: string;
}

/** One named check within a guard (single-check guards use the check name `gate`). */
interface GuardCheckSpec {
	readonly check: string;
	readonly refusals: readonly GuardRefusalSpec[];
	/** A context that passes this check. Absent only for refusal-only checks (ship-confirmation's `open-htil` fires per open entry; its pass is the absence of entries, which no single context expresses). */
	readonly passProbe?: PreconditionContext;
}

/** One guard as the catalogue declares it. */
interface GuardSpec {
	readonly name: string;
	readonly inputSource: string;
	/** Where in the loop the guard is evaluated. */
	readonly scope: string;
	readonly checks: readonly GuardCheckSpec[];
}

const NOW = "2026-12-06T00:00:00.000Z";

/** The catalogue declaration: every registry guard, every check, every refusal, each with its probe. */
const GUARD_CATALOGUE_SPEC: readonly GuardSpec[] = [
	{
		name: "plan-gate",
		inputSource: "plan",
		scope: "attemptPhase: every phase attempt",
		checks: [
			{
				check: "gate",
				refusals: [
					{
						template: "runtime is not connected",
						probe: {
							inputSource: "plan",
							runtimeConnected: false,
							isNextPhase: true,
							phase: "Discuss",
						},
						probeReason: "runtime is not connected",
					},
					{
						template: "Ship starts only through confirmShip",
						probe: {
							inputSource: "plan",
							runtimeConnected: true,
							isNextPhase: true,
							phase: "Ship",
						},
						probeReason: "Ship starts only through confirmShip",
					},
					{
						template: "{phase} is not the next phase",
						probe: {
							inputSource: "plan",
							runtimeConnected: true,
							isNextPhase: false,
							phase: "Plan",
						},
						probeReason: "Plan is not the next phase",
					},
				],
				passProbe: {
					inputSource: "plan",
					runtimeConnected: true,
					isNextPhase: true,
					phase: "Discuss",
				},
			},
		],
	},
	{
		name: "ship-confirmation",
		inputSource: "ship",
		scope: "confirmShip: the Ship close",
		checks: [
			{
				check: "after-verify",
				refusals: [
					{
						template: "confirmation is not after Verify",
						probe: { inputSource: "ship", check: "after-verify", afterVerify: false },
						probeReason: "confirmation is not after Verify",
					},
				],
				passProbe: { inputSource: "ship", check: "after-verify", afterVerify: true },
			},
			{
				check: "verify-last",
				refusals: [
					{
						template: "Verify is not the last recorded phase",
						probe: { inputSource: "ship", check: "verify-last", verifyIsLast: false },
						probeReason: "Verify is not the last recorded phase",
					},
				],
				passProbe: { inputSource: "ship", check: "verify-last", verifyIsLast: true },
			},
			{
				check: "runtime-connected",
				refusals: [
					{
						template: "runtime is not connected",
						probe: { inputSource: "ship", check: "runtime-connected", runtimeConnected: false },
						probeReason: "runtime is not connected",
					},
				],
				passProbe: { inputSource: "ship", check: "runtime-connected", runtimeConnected: true },
			},
			{
				check: "close-record",
				refusals: [
					{
						template: "no passing audit or override",
						probe: { inputSource: "ship", check: "close-record", closedByPresent: false },
						probeReason: "no passing audit or override",
					},
				],
				passProbe: { inputSource: "ship", check: "close-record", closedByPresent: true },
			},
			{
				check: "open-htil",
				refusals: [
					{
						template: "open HTIL entry {htilId}",
						probe: { inputSource: "ship", check: "open-htil", htilId: "htil-7" },
						probeReason: "open HTIL entry htil-7",
					},
				],
			},
		],
	},
	{
		name: "htil-sla",
		inputSource: "htil",
		scope: "open: recording an HTIL entry",
		checks: [
			{
				check: "closed-loop",
				refusals: [
					{
						template: "loop is closed by Ship; HTIL entry {id} is not recorded",
						probe: { inputSource: "htil", check: "closed-loop", closed: true, id: "htil-7" },
						probeReason: "loop is closed by Ship; HTIL entry htil-7 is not recorded",
					},
				],
				passProbe: { inputSource: "htil", check: "closed-loop", closed: false, id: "htil-7" },
			},
			{
				check: "needs-id",
				refusals: [
					{
						template: "HTIL entry needs an id",
						probe: { inputSource: "htil", check: "needs-id", id: "  " },
						probeReason: "HTIL entry needs an id",
					},
				],
				passProbe: { inputSource: "htil", check: "needs-id", id: "htil-7" },
			},
			{
				check: "needs-owner",
				refusals: [
					{
						template: "HTIL entry {id} needs an owner",
						probe: { inputSource: "htil", check: "needs-owner", id: "htil-7", owner: " " },
						probeReason: "HTIL entry htil-7 needs an owner",
					},
				],
				passProbe: { inputSource: "htil", check: "needs-owner", id: "htil-7", owner: "ove" },
			},
			{
				check: "duplicate",
				refusals: [
					{
						template: "HTIL entry {id} already exists",
						probe: { inputSource: "htil", check: "duplicate", id: "htil-7", exists: true },
						probeReason: "HTIL entry htil-7 already exists",
					},
				],
				passProbe: { inputSource: "htil", check: "duplicate", id: "htil-7", exists: false },
			},
			{
				check: "step",
				refusals: [
					{
						template: "step {stepId} is not in workbook {workbookDigest}",
						probe: {
							inputSource: "htil",
							check: "step",
							stepId: "s-2",
							workbookDigest: "wb-abc",
							stepFound: false,
							isManual: false,
						},
						probeReason: "step s-2 is not in workbook wb-abc",
					},
					{
						template: "step {stepId} in workbook {workbookDigest} is not a manual check",
						probe: {
							inputSource: "htil",
							check: "step",
							stepId: "s-2",
							workbookDigest: "wb-abc",
							stepFound: true,
							isManual: false,
						},
						probeReason: "step s-2 in workbook wb-abc is not a manual check",
					},
				],
				passProbe: {
					inputSource: "htil",
					check: "step",
					stepId: "s-2",
					workbookDigest: "wb-abc",
					stepFound: true,
					isManual: true,
				},
			},
		],
	},
	{
		name: "quorum",
		inputSource: "override",
		scope: "confirmShip: the override decisions a close cites",
		checks: [
			{
				check: "gate",
				refusals: [
					{
						template: "override {decisionId} requires a clock to check expiry",
						probe: {
							inputSource: "override",
							decision: {
								decisionId: "ov-1",
								owner: "ove",
								decidedAt: NOW,
								reason: "probe",
								quorumRequired: 1,
								approvals: ["ove"],
							},
						},
						probeReason: "override ov-1 requires a clock to check expiry",
					},
					{
						template:
							"override {decisionId} needs {required} approvals for quorum ({have} recorded)",
						probe: {
							inputSource: "override",
							now: NOW,
							decision: {
								decisionId: "ov-1",
								owner: "ove",
								decidedAt: NOW,
								reason: "probe",
								quorumRequired: 2,
								approvals: ["ove"],
							},
						},
						probeReason: "override ov-1 needs 2 approvals for quorum (1 recorded)",
					},
				],
				passProbe: {
					inputSource: "override",
					now: NOW,
					decision: {
						decisionId: "ov-1",
						owner: "ove",
						decidedAt: NOW,
						reason: "probe",
						quorumRequired: 1,
						approvals: ["ove"],
					},
				},
			},
		],
	},
	{
		name: "workbook-complete",
		inputSource: "workbook",
		scope: "attemptPhase: loop-back attempts carrying a declared workbook",
		checks: [
			{
				check: "gate",
				refusals: [
					{
						template:
							"workbook {workbookDigest} is incomplete: steps {stepIds} are not check-passed with evidence attached",
						probe: {
							inputSource: "workbook",
							workbookDigest: "wb-abc",
							incompleteStepIds: ["s-2", "s-5"],
						},
						probeReason:
							"workbook wb-abc is incomplete: steps s-2, s-5 are not check-passed with evidence attached",
					},
				],
				passProbe: { inputSource: "workbook", workbookDigest: "wb-abc", incompleteStepIds: [] },
			},
		],
	},
	{
		name: "budget-gate",
		inputSource: "budget",
		scope: "attemptPhase: Execute attempts, per node",
		checks: [
			{
				check: "blocked",
				refusals: [
					{
						template:
							"budget block: Execute attempt for node {nodeId} is blocked by open HTIL entry {entryId} (budget block100 for node {nodeId}); resolve {entryId} to unblock Execute",
						probe: {
							inputSource: "budget",
							check: "blocked",
							nodeId: "node-a",
							entryId: "budget:node-a",
							openEntry: true,
						},
						probeReason:
							"budget block: Execute attempt for node node-a is blocked by open HTIL entry budget:node-a (budget block100 for node node-a); resolve budget:node-a to unblock Execute",
					},
				],
				passProbe: {
					inputSource: "budget",
					check: "blocked",
					nodeId: "node-a",
					entryId: "budget:node-a",
					openEntry: false,
				},
			},
			{
				check: "scope-cut",
				refusals: [
					{
						template:
							"budget scope-cut: Execute attempt for node {nodeId} is refused; node {nodeId} was cut from scope by budget decision {decisionId}; a cut node does not re-enter this loop",
						probe: {
							inputSource: "budget",
							check: "scope-cut",
							nodeId: "node-a",
							decisionId: "ov-9",
						},
						probeReason:
							"budget scope-cut: Execute attempt for node node-a is refused; node node-a was cut from scope by budget decision ov-9; a cut node does not re-enter this loop",
					},
				],
			},
		],
	},
	{
		name: "train-proof",
		inputSource: "train",
		scope: "confirmShip: closes presenting a train proof",
		checks: [
			{
				check: "closeout-hash",
				refusals: [
					{
						template: "train proof: closeout hash does not match the closeout record it cites",
						probe: {
							inputSource: "train",
							check: "closeout-hash",
							closeoutHashValid: false,
						},
						probeReason: "train proof: closeout hash does not match the closeout record it cites",
					},
				],
				passProbe: {
					inputSource: "train",
					check: "closeout-hash",
					closeoutHashValid: true,
				},
			},
			{
				check: "inclusion",
				refusals: [
					{
						template:
							"train verification failed: the closeout hash is not included in the joint root ({reason}); ship is blocked until an HTIL override records why",
						probe: {
							inputSource: "train",
							check: "inclusion",
							inclusion: "failed",
							inclusionReason:
								"the inclusion path from the closeout hash reaches root-a, not the cited joint root root-b",
							overridden: false,
						},
						probeReason:
							"train verification failed: the closeout hash is not included in the joint root (the inclusion path from the closeout hash reaches root-a, not the cited joint root root-b); ship is blocked until an HTIL override records why",
					},
				],
				passProbe: {
					inputSource: "train",
					check: "inclusion",
					inclusion: "verified",
					overridden: false,
				},
			},
			{
				check: "joint-verdict",
				refusals: [
					{
						template:
							"train verification failed: the joint anchor verification for root {jointRoot} failed at {verdictAt}; ship is blocked until an HTIL override records why",
						probe: {
							inputSource: "train",
							check: "joint-verdict",
							jointVerdictFailed: true,
							jointRoot: "root-b",
							verdictAt: "2026-12-07T00:00:00.000Z",
							overridden: false,
						},
						probeReason:
							"train verification failed: the joint anchor verification for root root-b failed at 2026-12-07T00:00:00.000Z; ship is blocked until an HTIL override records why",
					},
				],
				passProbe: {
					inputSource: "train",
					check: "joint-verdict",
					jointVerdictFailed: false,
					jointRoot: "root-b",
					verdictAt: "2026-12-07T00:00:00.000Z",
					overridden: false,
				},
			},
		],
	},
];

/** One guard as published in the artefact (probes stripped; templates and scope kept). */
interface GuardCatalogueEntry {
	readonly name: string;
	readonly inputSource: string;
	readonly scope: string;
	readonly checks: readonly {
		readonly check: string;
		readonly refusals: readonly string[];
		readonly passable: boolean;
	}[];
}

/** The published catalogue: contract identity, the guards, and a content digest over both. */
export interface GuardCatalogue {
	readonly contract: "loop-contract";
	readonly artefact: "guard-catalogue";
	readonly version: 1;
	readonly fsmSchemaVersion: number;
	readonly guards: readonly GuardCatalogueEntry[];
	/** sha256 of the canonical JSON of every field above except this one. */
	readonly digest: string;
}

/**
 * Builds the catalogue from the spec, validating it against the live
 * registry: the spec must name exactly the registry's guards with matching
 * input sources, every refusal probe must produce its declared prose, and
 * every pass probe must pass. Throws on the first mismatch: a catalogue
 * that disagrees with the code is never published.
 */
export function buildGuardCatalogue(): GuardCatalogue {
	const registryNames = Object.keys(PRECONDITION_REGISTRY).sort();
	const specNames = GUARD_CATALOGUE_SPEC.map((guard) => guard.name).sort();
	if (JSON.stringify(specNames) !== JSON.stringify(registryNames)) {
		throw new Error(
			`guard catalogue spec names ${specNames.join(", ")} do not match the precondition registry ${registryNames.join(", ")}`,
		);
	}
	const guards: GuardCatalogueEntry[] = GUARD_CATALOGUE_SPEC.map((guard) => {
		const entry = PRECONDITION_REGISTRY[guard.name as keyof typeof PRECONDITION_REGISTRY];
		if (entry === undefined || entry.inputSource !== guard.inputSource) {
			throw new Error(
				`guard ${guard.name} input source ${guard.inputSource} does not match the registry`,
			);
		}
		return {
			name: guard.name,
			inputSource: guard.inputSource,
			scope: guard.scope,
			checks: guard.checks.map((check) => {
				for (const refusal of check.refusals) {
					const outcome = evaluatePrecondition(refusal.probe);
					if (outcome.ok || outcome.reason !== refusal.probeReason) {
						throw new Error(
							`guard ${guard.name} check ${check.check}: probe produced ${JSON.stringify(outcome)}, expected refusal ${JSON.stringify(refusal.probeReason)}`,
						);
					}
				}
				if (check.passProbe !== undefined) {
					const outcome = evaluatePrecondition(check.passProbe);
					if (!outcome.ok) {
						throw new Error(
							`guard ${guard.name} check ${check.check}: pass probe was refused (${outcome.reason})`,
						);
					}
				}
				return {
					check: check.check,
					refusals: check.refusals.map((refusal) => refusal.template),
					passable: check.passProbe !== undefined,
				};
			}),
		};
	});
	const body = {
		contract: "loop-contract" as const,
		artefact: "guard-catalogue" as const,
		version: 1 as const,
		fsmSchemaVersion: FSM_SCHEMA_VERSION,
		guards,
	};
	const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return { ...body, digest };
}

/**
 * The catalogue's guard names, sorted: the citation vocabulary for
 * workbook steps (UT-6). Derived from {@link buildGuardCatalogue}, so
 * the names a step may cite can never drift from the published
 * catalogue; a citation outside this set is refused at compile time
 * when the caller supplies it as the workbook's `knownGuards`.
 */
export function guardCatalogueNames(): string[] {
	return buildGuardCatalogue()
		.guards.map((guard) => guard.name)
		.sort();
}
