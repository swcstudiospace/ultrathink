// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Workbook conformance (E8 proof): the shared, pure conformance check for a
 * bound workbook, exported for agent-swarm intake reuse. No cross-repo
 * dependency: this module only imports the in-repo workbook / ingest /
 * gate-intake modules and performs no I/O.
 *
 * {@link runWorkbookConformance} checks, in order:
 *  1. schema: `validateWorkbook` accepts the workbook as-is;
 *  2. determinism: recompiling the workbook's own bound inputs twice
 *     yields the same digest, equal to the workbook's digest;
 *  3. execution: every step ingests `started -> check-passed ->
 *     evidence-attached` to completion against a fixture step store,
 *     and gate-intake (`evaluateWorkbook`) passes over that evidence.
 *
 * Pure: fixed timestamps, deterministic evidence digests derived from the
 * workbook digest + step id; no clocks, no randomness, no I/O. Never
 * throws: a non-conforming workbook returns `ok: false` with the failed
 * checks named.
 */
import { createHash } from "node:crypto";
import { evaluateWorkbook } from "./gate-intake.ts";
import { InMemoryStepStateStore, ingestStepEvent } from "./ingest.ts";
import { compileWorkbook, validateWorkbook, type Workbook } from "./workbook.ts";

/** Fixed timestamp recorded on every fixture ingest event (verbatim, pure). */
const FIXTURE_AT = "2026-01-01T00:00:00Z";

/** One conformance check outcome. */
interface ConformanceCheck {
	name: "schema" | "determinism" | "execution" | "gate";
	ok: boolean;
	detail?: string;
}

/** Result of {@link runWorkbookConformance}. */
export interface WorkbookConformanceResult {
	ok: boolean;
	workbookDigest: string;
	checks: ConformanceCheck[];
	/** Step ids completed by the fixture execution, in workbook order. */
	completedStepIds: string[];
	/** Gate verdict over the fixture evidence (`pass` only when conforming). */
	gateVerdict: "pass" | "rework" | "partial" | null;
}

/** Deterministic fixture evidence digest for one step. */
function fixtureEvidenceDigest(workbookDigest: string, stepId: string): string {
	return createHash("sha256").update(`${workbookDigest}:${stepId}`).digest("hex");
}

/**
 * Runs the workbook conformance suite against `workbook`. Pure and total:
 * every failure is a named check, never a throw. `acceptanceCriteria`
 * defaults to the workbook's bound criteria; an empty set cannot pass the
 * gate check (gate-intake requires bound criteria), so a conforming
 * workbook must bind its criteria.
 */
export function runWorkbookConformance(
	workbook: Workbook,
	options?: { acceptanceCriteria?: readonly string[] },
): WorkbookConformanceResult {
	const checks: ConformanceCheck[] = [];
	const fail = (name: ConformanceCheck["name"], detail: string): WorkbookConformanceResult => ({
		ok: false,
		workbookDigest: workbook?.digest ?? "",
		checks: [...checks, { name, ok: false, detail }],
		completedStepIds: [],
		gateVerdict: null,
	});

	// 1. Schema.
	const schema = validateWorkbook(workbook);
	if (!schema.ok) return fail("schema", schema.errors.join("; "));
	checks.push({ name: "schema", ok: true });

	// 2. Determinism: recompile the bound inputs twice; both digests must
	// equal the workbook's digest.
	const boundInput = {
		playbook: workbook.playbook,
		node: workbook.node,
		steps: workbook.steps,
		context: workbook.context,
		...(workbook.predecessor ? { predecessor: workbook.predecessor } : {}),
	};
	let first: string;
	let second: string;
	try {
		first = compileWorkbook(boundInput).digest;
		second = compileWorkbook(boundInput).digest;
	} catch (error) {
		return fail("determinism", String(error));
	}
	if (first !== workbook.digest || second !== workbook.digest) {
		return fail(
			"determinism",
			`recompiled digests ${first} / ${second} do not match workbook digest ${workbook.digest}`,
		);
	}
	checks.push({ name: "determinism", ok: true });

	// 3. Execution: ingest every step to completion against a fixture store.
	const store = new InMemoryStepStateStore();
	const completedStepIds: string[] = [];
	for (const step of workbook.steps) {
		const evidenceDigest = fixtureEvidenceDigest(workbook.digest, step.id);
		for (const transition of ["started", "check-passed", "evidence-attached"] as const) {
			const result = ingestStepEvent(
				{
					workbookDigest: workbook.digest,
					stepId: step.id,
					transition,
					...(transition === "evidence-attached" ? { evidenceDigest } : {}),
					at: FIXTURE_AT,
				},
				store,
				workbook,
			);
			if (!result.ok) return fail("execution", `${step.id} ${transition}: ${result.error.message}`);
		}
		completedStepIds.push(step.id);
	}
	checks.push({ name: "execution", ok: true });

	// 4. Gate: the ingested evidence must pass gate-intake.
	const criteria = options?.acceptanceCriteria ?? workbook.context.acceptanceCriteria;
	const evidenceByStepId: Record<string, string> = {};
	for (const stepId of completedStepIds) {
		evidenceByStepId[stepId] = fixtureEvidenceDigest(workbook.digest, stepId);
	}
	const gate = evaluateWorkbook(workbook, evidenceByStepId, criteria);
	if (gate.verdict !== "pass") {
		return {
			ok: false,
			workbookDigest: workbook.digest,
			checks: [
				...checks,
				{
					name: "gate",
					ok: false,
					detail: `gate verdict ${gate.verdict}: ${gate.findings.map((f) => f.message).join("; ")}`,
				},
			],
			completedStepIds,
			gateVerdict: gate.verdict,
		};
	}
	checks.push({ name: "gate", ok: true });
	return {
		ok: true,
		workbookDigest: workbook.digest,
		checks,
		completedStepIds,
		gateVerdict: gate.verdict,
	};
}
