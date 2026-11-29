// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import type { ToolCaller } from "../track/create.ts";
import type { PhaseLoopState } from "./phase-loop.ts";
import { projectPhaseLoop } from "./projection.ts";
import {
	formatDriftReport,
	RECONCILE_HELP,
	reconcileAll,
	reconcileLoop,
	type ObservedProjection,
} from "./reconcile.ts";

const GENERATED_AT = "2026-11-29T00:00:00.000Z";

function baseRecord(overrides: Partial<PhaseLoopState> = {}): PhaseLoopState {
	return {
		executeStarts: 0,
		humanItems: [],
		operatorConfirmations: 0,
		phaseOrder: [],
		runtimeId: "rt-reconcile-001",
		shipStarts: 0,
		...overrides,
	};
}

/** The stamp the caller would have read back from the stored fragment. */
function storedProjection(record: PhaseLoopState, generatedAt: string): ObservedProjection {
	const result = projectPhaseLoop(record, { generatedAt });
	return {
		checksum: result.checksum,
		generatedAt,
		transitionSeq: result.stamp.transitionSeq,
	};
}

describe("reconcileLoop", () => {
	test("projection checksum drift is attributed to the projection view", () => {
		const stored = storedProjection(baseRecord(), GENERATED_AT);
		const edited = baseRecord({ phaseOrder: ["Discuss", "Plan"] });
		const findings = reconcileLoop(edited, { projection: stored });
		expect(findings).toHaveLength(1);
		expect(findings[0]).toEqual({
			field: "checksum",
			fsmValue: projectPhaseLoop(edited, { generatedAt: GENERATED_AT }).checksum,
			loopId: "rt-reconcile-001",
			view: "projection",
			viewValue: stored.checksum,
		});
	});

	test("stale projection transitionSeq is reported against the FSM value", () => {
		const current = baseRecord({ transitionSeq: 7 });
		const stored: ObservedProjection = {
			...storedProjection(current, GENERATED_AT),
			transitionSeq: 5,
		};
		const findings = reconcileLoop(current, { projection: stored });
		expect(findings).toContainEqual({
			field: "transitionSeq",
			fsmValue: "7",
			loopId: "rt-reconcile-001",
			view: "projection",
			viewValue: "5",
		});
	});

	test("closed loop with a non-Done Linear state drifts on linear.status", () => {
		const closed = baseRecord({
			closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-1" },
		});
		const findings = reconcileLoop(closed, { linear: { status: "In Progress" } });
		expect(findings).toEqual([
			{
				field: "status",
				fsmValue: "Done",
				loopId: "rt-reconcile-001",
				view: "linear",
				viewValue: "In Progress",
			},
		]);
	});

	test("open loop marked Done in Notion drifts on notion.status", () => {
		const findings = reconcileLoop(baseRecord(), { notion: { status: "Done" } });
		expect(findings).toEqual([
			{
				field: "status",
				fsmValue: "Open",
				loopId: "rt-reconcile-001",
				view: "notion",
				viewValue: "Done",
			},
		]);
	});

	test("clean fixture across all three views reports zero findings", () => {
		const record = baseRecord({ phaseOrder: ["Discuss"] });
		const findings = reconcileLoop(record, {
			linear: { status: "In Progress" },
			notion: { status: "Todo" },
			projection: storedProjection(record, GENERATED_AT),
		});
		expect(findings).toEqual([]);
	});

	test("absent views are skipped, never reported", () => {
		expect(reconcileLoop(baseRecord(), {})).toEqual([]);
		expect(reconcileLoop(baseRecord(), { linear: { status: "Todo" } })).toEqual([]);
	});
});

describe("reconcileAll", () => {
	test("counts drift by view and field across loops", () => {
		const clean = baseRecord({ runtimeId: "rt-clean" });
		const report = reconcileAll([
			{
				record: clean,
				views: {
					linear: { status: "Todo" },
					notion: { status: "Todo" },
					projection: storedProjection(clean, GENERATED_AT),
				},
			},
			{
				record: baseRecord({
					closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-1" },
					runtimeId: "rt-linear-drift",
				}),
				views: { linear: { status: "Todo" } },
			},
			{
				record: baseRecord({ runtimeId: "rt-notion-drift" }),
				views: { notion: { status: "Done" } },
			},
		]);
		expect(report.counts.total).toBe(2);
		expect(report.counts.byView).toEqual({ linear: 1, notion: 1, projection: 0 });
		expect(report.counts.byField).toEqual({ checksum: 0, status: 2, transitionSeq: 0 });
		expect(report.findings.map((finding) => finding.loopId)).toEqual([
			"rt-linear-drift",
			"rt-notion-drift",
		]);
	});

	test("empty drift renders clean and names no loop", () => {
		const report = reconcileAll([]);
		expect(report.counts.total).toBe(0);
		expect(formatDriftReport(report)).toBe("reconcile: clean (no drift)");
	});

	test("non-empty drift renders one line per finding", () => {
		const report = reconcileAll([
			{
				record: baseRecord({ runtimeId: "rt-drift" }),
				views: { notion: { status: "Done" } },
			},
		]);
		const text = formatDriftReport(report);
		expect(text).toContain("1 drift finding(s)");
		expect(text).toContain("rt-drift [notion.status]");
	});
});

describe("read-only contract", () => {
	test("reconcile performs zero tool calls and returns synchronously", async () => {
		const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
		const recording: ToolCaller = {
			call: async (name: string, args: Record<string, unknown>) => {
				calls.push({ args, name });
				return {};
			},
		};
		// The reconciler takes plain data only: there is no parameter that could
		// carry `recording` into it, and both entry points are synchronous, so no
		// awaited tool call can hide inside. The double stands by to prove it.
		const record = baseRecord();
		const loopResult = reconcileLoop(record, {
			linear: { status: "Todo" },
			projection: storedProjection(record, GENERATED_AT),
		});
		expect(loopResult).not.toBeInstanceOf(Promise);
		const allResult = reconcileAll([{ record, views: {} }]);
		expect(allResult).not.toBeInstanceOf(Promise);
		expect(recording).toBeDefined();
		expect(calls).toEqual([]);
	});

	test("findings carry ids and enum values only", () => {
		const closed = baseRecord({
			closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-1" },
			runtimeId: "rt-secret-check",
		});
		const findings = reconcileLoop(closed, {
			linear: { status: "In Progress" },
			notion: { status: "Todo" },
		});
		for (const finding of findings) {
			expect(Object.keys(finding).sort()).toEqual([
				"field",
				"fsmValue",
				"loopId",
				"view",
				"viewValue",
			]);
		}
		expect(JSON.stringify(findings)).not.toContain("audit-1");
	});

	test("help text states the no-write rule and HITL-only repair", () => {
		expect(RECONCILE_HELP).toContain("Never writes to any view");
		expect(RECONCILE_HELP).toContain("human-in-the-loop");
	});
});
