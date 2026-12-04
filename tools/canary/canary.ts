// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Canary runner (E8 proof): a fixture project runs the full chain
 * uplift -> compile -> workbook -> dispatch -> gate -> delta-rework with
 * ONE planted failure (evidence missing on one step). The rework route
 * must name the broken link in the report.
 *
 * Chain links (real modules, no mocks):
 *  - uplift: the fixture thought graph is the uplift output; the link
 *    checks the goal + node shape the uplift must produce.
 *  - compile: `compileGraph` (src/think/compile.ts) over the fixture graph.
 *  - workbook: `selectWorkbookForArchetype` + `compileWorkbook`.
 *  - dispatch: per-step lifecycle events ingested via `ingestStepEvent`
 *    against a fixture step store, in workbook order, stopping at the
 *    planted failure (evidence never attached for that step).
 *  - gate: `evaluateWorkbook` (gate-intake) over the ingested evidence.
 *  - delta-rework: `planAttemptDelta` (workflow/phase-loop.ts Rework
 *    Delta) naming carried vs reopened steps.
 *  - ship: marked `stub-notary` — labelled only, `executed: false`. No
 *    foreign-tree edit and no notary call happen here; the label is the
 *    whole ship step so CI can prove the chain shape without touching
 *    any tree outside this repo.
 *
 * `runCanary(fixtureRun)` is the pure entry: same fixture in, same
 * report out (fixed timestamps, deterministic evidence digests). The
 * report is `{ link, verdict, evidence }` where `link` is the broken
 * step id the rework route names. `writeCanaryReport` is the only I/O
 * and is never called by the pure entry.
 *
 * CLI: `bun tools/canary/canary.ts` writes the default-fixture report
 * to `tools/canary/canary-report.json`.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { selectWorkbookForArchetype } from "../../src/pstack/archetypes.ts";
import { evaluateWorkbook } from "../../src/pstack/gate-intake.ts";
import { InMemoryStepStateStore, ingestStepEvent } from "../../src/pstack/ingest.ts";
import { compileWorkbook } from "../../src/pstack/workbook.ts";
import { compileGraph, type DurationEstimates } from "../../src/think/compile.ts";
import type { ThoughtGraph, ThoughtNode } from "../../src/think/types.ts";
import { planAttemptDelta } from "../../src/workflow/phase-loop.ts";

const FIXTURE_AT = "2026-01-01T00:00:00Z";

/** One fixture run: the uplift output graph plus canary knobs. */
export interface CanaryFixtureRun {
	/** Uplift output: the thought graph the chain compiles. */
	graph: ThoughtGraph;
	archetype?: string;
	unit?: string;
	acceptanceCriteria?: readonly string[];
	durations?: DurationEstimates;
	/** Step id whose evidence is planted missing. Defaults to the fixture's middle step. */
	plantedFailureStepId?: string;
}

/** The canary report filed for one run: broken link, route verdict, evidence. */
export interface CanaryReport {
	link: string;
	verdict: "rework";
	gateVerdict: "pass" | "rework" | "partial";
	evidence: {
		chain: string[];
		workbookDigest: string;
		plantedStepId: string;
		carriedStepIds: string[];
		failedStepIds: string[];
		carriedEvidenceByStepId: Record<string, string>;
		compiledMakespan: number;
		criticalPath: string[];
		dispatchedStepIds: string[];
		ship: { label: "stub-notary"; executed: false };
	};
}

function node(id: string, dependsOn: string[]): ThoughtNode {
	return {
		id,
		title: `T ${id}`,
		kind: "generate",
		question: `q ${id}`,
		dependsOn,
		thinking: `step ${id} 1\nstep ${id} 2`,
	};
}

/** Deterministic fixture inputs so CI runs the canary identically every time. */
export function makeCanaryFixture(): CanaryFixtureRun {
	return {
		graph: {
			goal: "canary fixture goal",
			nodes: [node("a", []), node("b", ["a"]), node("c", ["a"]), node("d", ["b", "c"])],
		},
		archetype: "feature",
		unit: "canary-unit",
		acceptanceCriteria: ["bun test passes"],
		durations: { a: 2, b: 3, c: 1, d: 2 },
	};
}

function evidenceDigest(workbookDigest: string, stepId: string): string {
	return createHash("sha256").update(`${workbookDigest}:${stepId}`).digest("hex");
}

/** Pure canary entry: runs the chain over `fixtureRun` and files the report. */
export function runCanary(fixtureRun: CanaryFixtureRun): CanaryReport {
	const chain = ["uplift", "compile", "workbook", "dispatch", "gate", "delta-rework", "ship"];

	// uplift link: the fixture graph is the uplift output; it must carry a
	// goal and nodes (the shape uplift guarantees downstream).
	if (
		typeof fixtureRun.graph?.goal !== "string" ||
		fixtureRun.graph.goal.trim().length === 0 ||
		!Array.isArray(fixtureRun.graph.nodes) ||
		fixtureRun.graph.nodes.length === 0
	) {
		throw new Error("canary uplift link: fixture graph needs a goal and nodes");
	}

	// compile link.
	const compiled = compileGraph({
		graph: fixtureRun.graph,
		durations: fixtureRun.durations,
	});

	// workbook link.
	const selection = selectWorkbookForArchetype({
		archetype: fixtureRun.archetype ?? "feature",
		unit: fixtureRun.unit ?? "canary-unit",
		graphId: "canary-graph",
		acceptanceCriteria: fixtureRun.acceptanceCriteria ?? ["bun test passes"],
	});
	if (!selection.ok) throw new Error(`canary workbook link: ${selection.error.message}`);
	const workbook = compileWorkbook({
		playbook: selection.selection.playbook,
		node: selection.selection.node,
		steps: selection.selection.steps,
		context: selection.selection.context,
	});

	// dispatch link: ingest in workbook order; the planted step gets
	// started + check-passed but its evidence is missing, so dispatch
	// stops there and later steps stay pending.
	const stepIds = workbook.steps.map((step) => step.id);
	const plantedStepId = fixtureRun.plantedFailureStepId ?? stepIds[Math.floor(stepIds.length / 2)]!;
	if (!stepIds.includes(plantedStepId)) {
		throw new Error(`canary dispatch link: planted step ${plantedStepId} is not in the workbook`);
	}
	const store = new InMemoryStepStateStore();
	const dispatchedStepIds: string[] = [];
	for (const step of workbook.steps) {
		if (step.id === plantedStepId) {
			for (const transition of ["started", "check-passed"] as const) {
				const result = ingestStepEvent(
					{ workbookDigest: workbook.digest, stepId: step.id, transition, at: FIXTURE_AT },
					store,
					workbook,
				);
				if (!result.ok) throw new Error(`canary dispatch link: ${result.error.message}`);
			}
			dispatchedStepIds.push(step.id);
			break;
		}
		const digest = evidenceDigest(workbook.digest, step.id);
		for (const transition of ["started", "check-passed", "evidence-attached"] as const) {
			const result = ingestStepEvent(
				{
					workbookDigest: workbook.digest,
					stepId: step.id,
					transition,
					...(transition === "evidence-attached" ? { evidenceDigest: digest } : {}),
					at: FIXTURE_AT,
				},
				store,
				workbook,
			);
			if (!result.ok) throw new Error(`canary dispatch link: ${result.error.message}`);
		}
		dispatchedStepIds.push(step.id);
	}

	// gate link: evidence only for steps that completed dispatch.
	const evidenceByStepId: Record<string, string> = {};
	for (const stepId of dispatchedStepIds) {
		if (stepId !== plantedStepId)
			evidenceByStepId[stepId] = evidenceDigest(workbook.digest, stepId);
	}
	const gate = evaluateWorkbook(
		workbook,
		evidenceByStepId,
		fixtureRun.acceptanceCriteria ?? ["bun test passes"],
	);

	// delta-rework link: complete steps are carried by digest; the planted
	// step (and everything after it) is reopened. The first reopened step
	// is the broken link the rework route names.
	const delta = planAttemptDelta(workbook, store);
	const link = delta.failedStepIds[0] ?? plantedStepId;

	// ship link: labelled stub only — no foreign-tree edit, no notary call.
	return {
		link,
		verdict: "rework",
		gateVerdict: gate.verdict,
		evidence: {
			chain,
			workbookDigest: workbook.digest,
			plantedStepId,
			carriedStepIds: delta.carriedStepIds,
			failedStepIds: delta.failedStepIds,
			carriedEvidenceByStepId: delta.carriedEvidenceByStepId,
			compiledMakespan: compiled.makespan,
			criticalPath: compiled.criticalPath,
			dispatchedStepIds,
			ship: { label: "stub-notary", executed: false },
		},
	};
}

/** Files the report as JSON. The only I/O in this module; the pure entry never calls it. */
function writeCanaryReport(report: CanaryReport, path: string): void {
	writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

if (import.meta.main) {
	const report = runCanary(makeCanaryFixture());
	const out = new URL("./canary-report.json", import.meta.url);
	writeCanaryReport(report, out.pathname);
	console.log(`canary: link=${report.link} verdict=${report.verdict} wrote ${out.pathname}`);
}
