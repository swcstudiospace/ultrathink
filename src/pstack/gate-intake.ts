// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Gate intake (E3): evaluates a bound workbook against the evidence
 * collected per step and the acceptance criteria, returning a
 * pass/rework/partial verdict with structured findings that name the
 * specific step ids lacking passing evidence.
 *
 * The shared verdict rule lives here as `verdictForFindings` — the
 * single pass/rework/partial rule `evaluateWorkbook` and every other
 * gate-intake caller go through; no second verdict rule exists in this
 * package. Pure: no I/O, no clocks.
 */
import type { Workbook } from "./workbook.ts";

/** Verdict shape shared by every gate-intake caller (see the module header). */
type GateVerdict = "pass" | "rework" | "partial";

/** Reason codes for a gate finding. */
type GateFindingCode =
	| "missing-evidence"
	| "failed-evidence"
	| "missing-acceptance-criteria";

/** One structured gate finding; step findings name the step id. */
export interface GateFinding {
	stepId?: string;
	code: GateFindingCode;
	message: string;
}

/** Result of {@link evaluateWorkbook}: verdict, the not-passing step ids, and structured findings. */
export interface GateResult {
	verdict: GateVerdict;
	/** Step ids with missing or failed evidence, in workbook order (empty when passing). */
	failedStepIds: string[];
	findings: GateFinding[];
}

/**
 * Evidence recorded for one step: its content digest plus whether the
 * step's check passed. A bare digest string cites passing evidence.
 */
export type StepEvidence =
	| string
	| { digest: string; ok: boolean }
	| { digest?: string; passed?: boolean };

/**
 * The shared pass/rework/partial rule: no findings passes; any
 * failed-evidence finding needs rework; only missing evidence (or
 * missing acceptance criteria) is partial — progress incomplete,
 * nothing actively failed. `failedStepIds` names the not-passing steps.
 */
export function verdictForFindings(
	findings: readonly GateFinding[],
	failedStepIds: readonly string[],
): GateResult {
	if (findings.length === 0) return { verdict: "pass", failedStepIds: [], findings: [] };
	const verdict: GateVerdict = findings.some((finding) => finding.code === "failed-evidence")
		? "rework"
		: "partial";
	return { verdict, failedStepIds: [...failedStepIds], findings: findings.map((f) => ({ ...f })) };
}

function evidencePasses(evidence: StepEvidence): boolean {
	if (typeof evidence === "string") return evidence.trim().length > 0;
	if ("ok" in evidence) return evidence.ok;
	if ("passed" in evidence) return evidence.passed === true;
	return typeof evidence.digest === "string" && evidence.digest.trim().length > 0;
}

/**
 * Evaluates `workbook` at the gate: every step needs passing evidence
 * in `evidenceByStepId`, and `acceptanceCriteria` must be non-empty.
 * Missing or failed evidence names the specific step ids in
 * `failedStepIds` and `findings`. Never throws.
 */
export function evaluateWorkbook(
	workbook: Workbook,
	evidenceByStepId: Readonly<Record<string, StepEvidence>>,
	acceptanceCriteria: readonly string[],
): GateResult {
	try {
		const findings: GateFinding[] = [];
		const failedStepIds: string[] = [];
		for (const step of workbook.steps) {
			const evidence = evidenceByStepId[step.id];
			if (evidence === undefined) {
				findings.push({
					stepId: step.id,
					code: "missing-evidence",
					message: `step ${step.id} has no evidence`,
				});
				failedStepIds.push(step.id);
			} else if (!evidencePasses(evidence)) {
				findings.push({
					stepId: step.id,
					code: "failed-evidence",
					message: `step ${step.id} evidence did not pass`,
				});
				failedStepIds.push(step.id);
			}
		}
		const criteria = (acceptanceCriteria ?? workbook.context.acceptanceCriteria).filter(
			(entry) => typeof entry === "string" && entry.trim().length > 0,
		);
		if (criteria.length === 0) {
			findings.push({
				code: "missing-acceptance-criteria",
				message: "no acceptance criteria bound to the workbook",
			});
		}
		return verdictForFindings(findings, failedStepIds);
	} catch {
		return verdictForFindings(
			[{ code: "missing-evidence", message: "workbook could not be evaluated" }],
			workbook.steps.map((step) => step.id),
		);
	}
}
