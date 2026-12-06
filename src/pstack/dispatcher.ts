// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * In-phase playbook dispatcher for gsd-autonomous (contract operationId
 * `dispatchPhasePlaybook`, contracts/pstack-dispatch.openapi.json@1.3.0).
 *
 * One wave unit per call: it checks the phase PLAN gate (no dispatch before a
 * plan exists), routes the phase type via `PLAYBOOK_ROUTES` (through the
 * shared fleet resolver in `./outcome.ts` + `./subagents.ts`; no second
 * resolver), applies the fail-open/fail-closed rule, and returns one
 * {@link PhaseDispatchRecord} provenance record. Actual `Task` spawning stays
 * with the workflow; this module only decides whether a unit may run and
 * records why. Never throws.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { guardCatalogueNames } from "../workflow/guard-catalogue.ts";
import { playbookForStage, type SubagentFleet } from "./subagents.ts";
import {
	fleetStageFor,
	redactReason,
	resolveFleetOutcome,
	resolveStrictFlag,
	workbookDigest,
	type DispatchUnit,
	type DispatchUnitOutcome,
	type FleetFallback,
	type FleetState,
	type PhaseDispatchRecord,
	type PhaseType,
	type WorkbookRef,
} from "./outcome.ts";
import {
	compileWorkbook,
	workbookHandle,
	type BoundWorkbookRef,
	type WorkbookRegistry,
} from "./workbook.ts";

/** Exported input shape for {@link dispatchPhasePlaybook} so the roster/hook path can adopt workbooks without a new caller here. */
export interface DispatchPhasePlaybookInput {
	phaseType: PhaseType;
	unit: string;
	/** Graph/node identity the bound workbook (§E1) is compiled for. Defaults: graph = phaseType, node = unit. */
	graphId?: string;
	nodeId?: string;
	/** Appendix to which the compiled bound workbook is stored (§E1 put/get by digest). */
	workbookRegistry?: WorkbookRegistry;
	planContext?: string;
	playbookOverride?: string;
	enabled: boolean;
	homeDir: string;
	cursorDir?: string;
	mapping?: Partial<Record<PhaseType, readonly string[]>>;
	forcedOff?: boolean;
	vendoredSkillsDir?: string;
	strict?: boolean;
	configStrict?: boolean;
	env?: Record<string, string | undefined>;
	argv?: readonly string[];
	rosterCap?: number;
	unitOutcome?: DispatchUnitOutcome;
	/** Required workbook files for this unit; every path must exist and be readable (its sha256 digest is recorded) or the unit blocks fail-closed. */
	workbooks?: readonly WorkbookRef[];
	correlationId?: string;
	taskId?: string;
	createdAt?: string;
}

function cloneWorkbooks(workbooks: readonly WorkbookRef[] | undefined): WorkbookRef[] | undefined {
	return workbooks
		? workbooks.map((w) => ({
				kind: w.kind,
				path: w.path,
				...(w.digest ? { digest: w.digest } : {}),
			}))
		: undefined;
}

function workbooksToken(workbooks: readonly WorkbookRef[] | undefined): string {
	if (!workbooks || workbooks.length === 0) return "";
	return ` workbooks=${workbooks.map((w) => `${w.kind}:${w.path}`).join(",")}`;
}

/** Record factory for a unit that must not run: the reason doubles as the unit detail. */
function blockedRecord(input: {
	phaseType: PhaseType;
	playbook: string;
	state: FleetState;
	fallback: FleetFallback;
	strict: boolean;
	reason: string;
	unit: string;
	detail: string;
	workbooks?: readonly WorkbookRef[];
	correlationId?: string;
	taskId?: string;
	summaryLine?: string;
	workbook?: BoundWorkbookRef;
	createdAt?: string;
}): PhaseDispatchRecord {
	const reason = redactReason(input.reason);
	const cloned = cloneWorkbooks(input.workbooks);
	const units: DispatchUnit[] = [
		{
			unit: input.unit,
			outcome: "blocked",
			detail: redactReason(input.detail),
			...(cloned ? { workbooks: cloned } : {}),
		},
	];
	return {
		phaseType: input.phaseType,
		playbook: input.playbook,
		state: input.state,
		fallback: input.fallback,
		strict: input.strict,
		reason,
		units,
		summaryLine: input.summaryLine,
		correlationId: input.correlationId,
		taskId: input.taskId,
		...(input.workbook ? { workbook: input.workbook } : {}),
		createdAt: input.createdAt,
	};
}

/**
 * Phase summary line in the data-contract shape
 * (`summaryLineFormat`): `phase=<type> playbook=<playbook> fleet=<token>
 * outcome=<landed|vanilla|blocked> units=<landed>/<total> fallback=<token>`.
 */
function summaryLineFor(input: {
	phaseType: PhaseType;
	playbook: string;
	fleetToken: string;
	outcomeWord: string;
	landed: number;
	total: number;
	fallback: string;
	workbooks?: readonly WorkbookRef[];
}): string {
	return (
		`phase=${input.phaseType} playbook=${input.playbook} ` +
		`fleet=${input.fleetToken} outcome=${input.outcomeWord} ` +
		`units=${input.landed}/${input.total} fallback=${input.fallback}` +
		workbooksToken(input.workbooks)
	);
}

/**
 * Compiles the bound executable workbook for one unit (§E1) once the PLAN
 * gate has passed: one manual-check step for the unit under the routed
 * playbook, acceptance criteria frozen from the (redacted) PLAN context.
 * Returns only the registry citation (`wb:<digest>`); the digest is kept
 * out of `summaryLine` so its token shape stays stable. Never throws **
 * an uncompilable workbook degrades to no citation rather than blocking
 * a dispatch it cannot affect (the input is built valid by construction).
 */
function compileBoundWorkbook(
	input: DispatchPhasePlaybookInput,
	routed: string,
): BoundWorkbookRef | undefined {
	try {
		const graphId = input.graphId ?? input.phaseType;
		const nodeId = input.nodeId ?? input.unit;
		const planContext = redactReason(input.planContext?.trim() ?? "").slice(0, 4000);
		const workbook = compileWorkbook({
			playbook: {
				name: routed,
				version: "1",
				digest: createHash("sha256").update(`${routed}@1`).digest("hex"),
			},
			node: {
				graphId,
				nodeId,
				phase: input.phaseType,
				...(input.correlationId ? { correlationId: input.correlationId } : {}),
			},
			steps: [
				{
					id: input.unit,
					instructionRef: `playbook:${routed}#${input.unit}`,
					requiredTools: [],
					requiredSkills: [],
					check: { kind: "manual" },
					evidenceSlot: { artifact: `dispatch:${input.unit}`, digestField: "digest" },
					exitCriteria: "unit outcome recorded on the dispatch record",
				},
			],
			context: {
				graphPosition: { phase: input.phaseType, nodeId },
				dependencies: [],
				acceptanceCriteria: planContext ? [planContext] : [],
			},
			// UT-6: a step that cites a guard outside the F1 catalogue
			// refuses compilation here, against the live catalogue.
			knownGuards: guardCatalogueNames(),
		});
		if (input.workbookRegistry) {
			try {
				const { handle } = input.workbookRegistry.put(workbook);
				return { handle, digest: workbook.digest };
			} catch {
				return { handle: workbookHandle(workbook.digest), digest: workbook.digest };
			}
		}
		return { handle: workbookHandle(workbook.digest), digest: workbook.digest };
	} catch {
		return undefined;
	}
}

/**
 * Dispatches one wave unit to the routed playbook. Gates, in order:
 * 1. No phase PLAN context (blank `planContext`) → `blocked`, 0 units run,
 *    regardless of the fleet (AC-46).
 * 2. Any required workbook file absent or unreadable → `blocked` fail-closed with
 *    offending path named; 0 improvised steps (mirrors the missing-playbook
 *    rule, AC-48), before any fleet fallback can run the unit vanilla.
 * 3. Fleet unresolvable/disabled/forced-off → fail-open: the unit runs vanilla
 *    (recorded, never a stop); strict: the phase stops `blocked` with the
 *    named reason and 0 vanilla units run (AC-44/AC-45).
 * 4. Routed (or overridden) playbook file absent → the unit stops `blocked`
 *    with the absent path named; 0 improvised steps (AC-48).
 * 5. Otherwise the unit runs under the routed playbook; a red unit
 *    (`unitOutcome: "failed"`) is recorded and the phase does not advance
 *    (`shouldAdvancePhase` returns false, AC-50).
 */
export function dispatchPhasePlaybook(input: DispatchPhasePlaybookInput): PhaseDispatchRecord {
	try {
		const routed = input.playbookOverride ?? playbookForStage(fleetStageFor(input.phaseType));
		const strict = resolveStrictFlag(input);
		let workbooks = cloneWorkbooks(input.workbooks);
		if (!input.planContext?.trim()) {
			const detail = "no phase PLAN: 0 subagents spawned";
			return blockedRecord({
				phaseType: input.phaseType,
				playbook: routed,
				state: "blocked",
				fallback: strict ? "blocked" : "vanilla",
				strict,
				reason: detail,
				unit: input.unit,
				detail,
				workbooks,
				correlationId: input.correlationId,
				taskId: input.taskId,
				summaryLine: summaryLineFor({
					phaseType: input.phaseType,
					playbook: routed,
					fleetToken: "none",
					outcomeWord: "blocked",
					landed: 0,
					total: 1,
					fallback: strict ? "blocked" : "vanilla",
					workbooks,
				}),
				createdAt: input.createdAt,
			});
		}
		const boundWorkbook = compileBoundWorkbook(input, routed);
		if (workbooks) {
			const digested: WorkbookRef[] = [];
			let failure: string | undefined;
			for (const w of workbooks) {
				if (!w.path || !existsSync(w.path)) {
					failure = `missing workbook ${w.path} (kind=${w.kind}): 0 improvised steps`;
					break;
				}
				try {
					digested.push({ kind: w.kind, path: w.path, digest: workbookDigest(w.path) });
				} catch {
					failure = `unreadable workbook ${w.path} (kind=${w.kind}): 0 improvised steps`;
					break;
				}
			}
			if (failure) {
				return blockedRecord({
					phaseType: input.phaseType,
					playbook: routed,
					state: "blocked",
					fallback: strict ? "blocked" : "vanilla",
					strict,
					reason: failure,
					unit: input.unit,
					detail: failure,
					workbooks,
					correlationId: input.correlationId,
					taskId: input.taskId,
					summaryLine: summaryLineFor({
						phaseType: input.phaseType,
						playbook: routed,
						fleetToken: "blocked",
						outcomeWord: "blocked",
						landed: 0,
						total: 1,
						fallback: strict ? "blocked" : "vanilla",
						workbooks,
					}),
					createdAt: input.createdAt,
					workbook: boundWorkbook,
				});
			}
			workbooks = digested;
		}
		const outcome = resolveFleetOutcome({ ...input });
		if (!outcome.ok || !outcome.fleet?.ok) {
			if (strict) {
				const detail = redactReason(outcome.reason);
				return blockedRecord({
					phaseType: input.phaseType,
					playbook: routed,
					state: "blocked",
					fallback: "blocked",
					strict,
					reason: detail,
					unit: input.unit,
					detail,
					workbooks,
					correlationId: input.correlationId,
					taskId: input.taskId,
					summaryLine: summaryLineFor({
						phaseType: input.phaseType,
						playbook: routed,
						fleetToken: "blocked",
						outcomeWord: "blocked",
						landed: 0,
						total: 1,
						fallback: "blocked",
						workbooks,
					}),
					createdAt: input.createdAt,
					workbook: boundWorkbook,
				});
			}
			return {
				phaseType: input.phaseType,
				playbook: routed,
				state: outcome.state,
				fallback: outcome.fallback,
				strict,
				reason: redactReason(outcome.reason),
				units: [
					{
						unit: input.unit,
						outcome: "landed",
						detail: redactReason(`vanilla executor (fallback: ${outcome.reason})`),
						...(workbooks ? { workbooks } : {}),
					},
				],
				summaryLine: summaryLineFor({
					phaseType: input.phaseType,
					playbook: routed,
					fleetToken: "vanilla",
					outcomeWord: "vanilla",
					landed: 1,
					total: 1,
					fallback: outcome.fallback,
					workbooks,
				}),
				correlationId: input.correlationId,
				taskId: input.taskId,
				createdAt: input.createdAt,
				...(boundWorkbook ? { workbook: boundWorkbook } : {}),
			};
		}
		const fleet: Extract<SubagentFleet, { ok: true }> = outcome.fleet;
		const title = outcome.playbook ?? routed;
		const route = fleet.playbooks.find((entry) => entry.title === title);
		if (!route) {
			const absent = `playbooks/${title}.md`;
			const reason = `missing playbook ${absent}: 0 improvised steps`;
			return blockedRecord({
				phaseType: input.phaseType,
				playbook: title,
				state: "blocked",
				fallback: strict ? "blocked" : "vanilla",
				strict,
				reason,
				unit: input.unit,
				detail: reason,
				workbooks,
				correlationId: input.correlationId,
				taskId: input.taskId,
				summaryLine: summaryLineFor({
					phaseType: input.phaseType,
					playbook: title,
					fleetToken: "blocked",
					outcomeWord: "blocked",
					landed: 0,
					total: 1,
					fallback: strict ? "blocked" : "vanilla",
					workbooks,
				}),
				workbook: boundWorkbook,
				createdAt: input.createdAt,
			});
		}
		const unitOutcome: DispatchUnitOutcome = input.unitOutcome ?? "landed";
		const skillNames = fleet.skills.map((skill) => skill.name).join("+") || "resolved";
		const detail =
			unitOutcome === "failed"
				? redactReason(`red unit under ${route.path}; phase does not advance`)
				: redactReason(`playbook ${route.path}`);
		return {
			phaseType: input.phaseType,
			playbook: title,
			state: "ok",
			fallback: outcome.fallback,
			strict,
			reason: redactReason(outcome.reason),
			units: [
				{
					unit: input.unit,
					outcome: unitOutcome,
					detail,
					...(workbooks ? { workbooks } : {}),
				},
			],
			summaryLine: summaryLineFor({
				phaseType: input.phaseType,
				playbook: title,
				fleetToken: skillNames,
				outcomeWord: unitOutcome === "failed" ? "failed" : "landed",
				landed: unitOutcome === "landed" ? 1 : 0,
				total: 1,
				fallback: "none",
				workbooks,
			}),
			correlationId: input.correlationId,
			taskId: input.taskId,
			createdAt: input.createdAt,
			...(boundWorkbook ? { workbook: boundWorkbook } : {}),
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return blockedRecord({
			phaseType: input.phaseType,
			playbook: input.playbookOverride ?? playbookForStage(fleetStageFor(input.phaseType)),
			state: "blocked",
			fallback: "blocked",
			strict: resolveStrictFlag(input),
			reason: `resolution failed: ${reason}`,
			unit: input.unit,
			detail: `resolution failed: ${reason}`,
			workbooks: input.workbooks,
			correlationId: input.correlationId,
			taskId: input.taskId,
		});
	}
}

/**
 * A phase advances only when every recorded unit landed (AC-50): a red unit
 * holds the phase no matter the fleet state.
 */
export function shouldAdvancePhase(record: PhaseDispatchRecord): boolean {
	return record.units.length > 0 && record.units.every((unit) => unit.outcome === "landed");
}
