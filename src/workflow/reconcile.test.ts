// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileReconcileIssue, reportFromDriftText } from "../../scripts/reconcile-filing.ts";
import type { ToolCaller } from "../track/create.ts";
import { phaseLoopStatus, resetPhaseLoopStateForTests, type PhaseLoopState } from "./phase-loop.ts";
import { projectPhaseLoop } from "./projection.ts";
import {
	fetchLiveViews,
	formatDriftReport,
	loadPersistedReconcileResults,
	persistReconcileReport,
	RECONCILE_HELP,
	reconcileAll,
	reconcileLoop,
	reconcileResultsPath,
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

describe("live views (gateway-backed fetch)", () => {
	test("seeded live-view drift is detected from mocked Linear/Notion clients", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const linear: ToolCaller = {
			call: async (name) => {
				expect(name).toBe("list_issues");
				return {
					issues: [
						{ description: "ultrathink graph graph-live-1 · node n1", state: "In Progress" },
					],
				};
			},
		};
		const notion: ToolCaller = {
			call: async (name) => {
				expect(name).toBe("notion-query-data-sources");
				return { results: [{ Level: "Task", Status: "Done", url: "https://www.notion.so/x" }] };
			},
		};
		const live = await fetchLiveViews([record], {
			linear,
			notion,
			notionDataSource: "9a8b7c6d-5e4f-4031-2a1b-2c3d4e5f6a7b",
		});
		expect(live.skipped).toEqual([]);
		const report = reconcileAll([{ record, views: live.views[record.runtimeId] ?? {} }]);
		expect(report.findings).toEqual([
			{
				field: "status",
				fsmValue: "Open",
				loopId: "rt-reconcile-001",
				view: "notion",
				viewValue: "Done",
			},
		]);
	});

	const linearReturning = (issues: unknown[]): ToolCaller => ({ call: async () => ({ issues }) });
	const issue = (graphId: string, state: string, step?: number) => ({
		description: `ultrathink graph ${graphId} · node n1${step === undefined ? "" : ` · step ${step}`}`,
		state,
	});

	test("an issue of another graph that only mentions this one leaves the view absent", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const other = issue("graph-other", "Done");
		other.description = `see graph-live-1\n${other.description}`;
		const live = await fetchLiveViews([record], { linear: linearReturning([other]) });
		expect(live.views[record.runtimeId]?.linear).toBeUndefined();
	});

	test("one finished step is not Done while its node issue is in progress", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const linear = linearReturning([
			issue("graph-live-1", "Done", 1),
			issue("graph-live-1", "In Progress"),
		]);
		const live = await fetchLiveViews([record], { linear });
		expect(live.views[record.runtimeId]?.linear).toEqual({ status: "In Progress" });
		expect(reconcileAll([{ record, views: live.views[record.runtimeId] ?? {} }]).findings).toEqual(
			[],
		);
	});

	test("every issue done reports Done", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const linear = linearReturning([
			issue("graph-live-1", "Done", 1),
			issue("graph-live-1", "Done"),
		]);
		const live = await fetchLiveViews([record], { linear });
		expect(live.views[record.runtimeId]?.linear).toEqual({ status: "Done" });
	});

	test("an issue without a status among done ones surfaces as unknown", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const linear = linearReturning([
			issue("graph-live-1", "Done", 1),
			{ description: issue("graph-live-1", "Done").description },
		]);
		const live = await fetchLiveViews([record], { linear });
		expect(live.views[record.runtimeId]?.linear).toEqual({ status: "unknown" });
	});

	test("issues that all lack a status leave the view absent", async () => {
		const record = baseRecord({ graphId: "graph-live-1" });
		const { description } = issue("graph-live-1", "Done");
		const live = await fetchLiveViews([record], {
			linear: linearReturning([{ description }, { description }]),
		});
		expect(live.views[record.runtimeId]?.linear).toBeUndefined();
	});

	test("absent credentials skip live views with a named reason and fabricate no drift", async () => {
		const record = baseRecord();
		const live = await fetchLiveViews([record], {});
		expect(live.skipped).toEqual([
			{ reason: "linear: no usable credential (login required)", view: "linear" },
			{ reason: "notion: no usable credential (login required)", view: "notion" },
		]);
		expect(reconcileAll([{ record, views: live.views[record.runtimeId] ?? {} }]).counts.total).toBe(
			0,
		);
	});

	test("a failed live read is skipped with its reason, not reported as drift", async () => {
		const record = baseRecord();
		const failing: ToolCaller = {
			call: async () => {
				throw new Error("linear down");
			},
		};
		const live = await fetchLiveViews([record], { linear: failing });
		expect(live.skipped[0]?.view).toBe("linear");
		expect(live.skipped[0]?.reason).toContain("linear: live read failed");
		expect(reconcileAll([{ record, views: live.views[record.runtimeId] ?? {} }]).counts.total).toBe(
			0,
		);
	});
});

describe("persisted reconcile result", () => {
	test("persistence round-trip: phaseLoopStatus reads the result after a restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "ut-reconcile-persist-"));
		try {
			const record = baseRecord({ runtimeId: "rt-persist" });
			const report = reconcileAll([{ record, views: { notion: { status: "Done" } } }]);
			persistReconcileReport(dir, report, [record.runtimeId], GENERATED_AT);
			expect(existsSync(reconcileResultsPath(dir))).toBe(true);
			// Secret-free: the file carries ids/enum values only.
			expect(readFileSync(reconcileResultsPath(dir), "utf8")).not.toContain("title");
			expect(phaseLoopStatus(record).signals.reconcile).toEqual({
				counts: { linear: 0, notion: 1, projection: 0 },
				drifted: true,
			});
			// Simulate a process restart: in-memory registrations are gone,
			// then the persisted file re-registers the same signal.
			resetPhaseLoopStateForTests();
			expect(phaseLoopStatus(record).signals.reconcile).toBeUndefined();
			expect(loadPersistedReconcileResults(dir)).toBe(1);
			expect(phaseLoopStatus(record).signals.reconcile).toEqual({
				counts: { linear: 0, notion: 1, projection: 0 },
				drifted: true,
			});
		} finally {
			resetPhaseLoopStateForTests();
			rmSync(dir, { force: true, recursive: true });
		}
	});

	test("CLI subprocess persists its report next to the loop records", () => {
		const dir = mkdtempSync(join(tmpdir(), "ut-reconcile-cli-"));
		try {
			const record = baseRecord({ runtimeId: "rt-cli" });
			writeFileSync(join(dir, "record.json"), JSON.stringify(record));
			const viewsPath = join(dir, "views.json");
			writeFileSync(viewsPath, JSON.stringify({ "rt-cli": { notion: { status: "Done" } } }));
			const cli = join(dirname(fileURLToPath(import.meta.url)), "reconcile.ts");
			const proc = Bun.spawnSync(
				[process.execPath, cli, "--all", "--state-dir", dir, "--views-json", viewsPath],
				{ stderr: "pipe", stdout: "pipe" },
			);
			expect(proc.exitCode).toBe(1);
			expect(new TextDecoder().decode(proc.stdout)).toContain("rt-cli [notion.status]");
			expect(existsSync(reconcileResultsPath(dir))).toBe(true);
			resetPhaseLoopStateForTests();
			expect(loadPersistedReconcileResults(dir)).toBe(1);
			expect(phaseLoopStatus(record).signals.reconcile?.drifted).toBe(true);
		} finally {
			resetPhaseLoopStateForTests();
			rmSync(dir, { force: true, recursive: true });
		}
	});
});

describe("reconcile filing helper", () => {
	const driftReport = () =>
		reconcileAll([
			{ record: baseRecord({ runtimeId: "rt-file" }), views: { notion: { status: "Done" } } },
		]);

	test("non-empty drift files exactly one Linear issue via the mocked client", async () => {
		const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
		const linear: ToolCaller = {
			call: async (name, args) => {
				calls.push({ args, name });
				return { issue: { identifier: "ENG-9" } };
			},
		};
		const result = await fileReconcileIssue(driftReport(), { linear, team: "Acme" });
		expect(result.filed).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("save_issue");
		expect(calls[0]?.args.team).toBe("Acme");
		expect(String(calls[0]?.args.title)).toContain("1 finding(s)");
	});

	test("clean run files nothing, and a missing caller files nothing with a reason", async () => {
		const calls: unknown[] = [];
		const linear: ToolCaller = {
			call: async (name, args) => {
				calls.push({ args, name });
				return {};
			},
		};
		expect(await fileReconcileIssue(reconcileAll([]), { linear })).toEqual({
			filed: false,
			reason: "no drift",
		});
		expect(calls).toEqual([]);
		expect(await fileReconcileIssue(driftReport(), {})).toEqual({
			filed: false,
			reason: "linear: no usable credential (login required)",
		});
	});

	test("report text from the workflow round-trips into one filing", async () => {
		const report = reportFromDriftText(formatDriftReport(driftReport()));
		expect(report.counts.total).toBe(1);
		const calls: unknown[] = [];
		const linear: ToolCaller = {
			call: async (name, args) => {
				calls.push({ args, name });
				return {};
			},
		};
		await fileReconcileIssue(report, { linear });
		expect(calls).toHaveLength(1);
		expect(reportFromDriftText("reconcile: clean (no drift)").counts.total).toBe(0);
	});
});

describe("reconcileLoop status spelling and projection ordering", () => {
	test("Done matching is case-insensitive and trims whitespace on both views", () => {
		const closed = baseRecord({
			closedBy: { kind: "audit", recordedAt: GENERATED_AT, recordId: "audit-1" },
		});
		expect(
			reconcileLoop(closed, { linear: { status: " done " }, notion: { status: "DONE" } }),
		).toEqual([]);
		expect(reconcileLoop(baseRecord(), { linear: { status: " done" } })).toEqual([
			{
				field: "status",
				fsmValue: "Open",
				loopId: "rt-reconcile-001",
				view: "linear",
				viewValue: " done",
			},
		]);
	});

	test("transitionSeq drift is reported before checksum drift", () => {
		const record = baseRecord({ transitionSeq: 3 });
		const stored: ObservedProjection = {
			checksum: "0".repeat(64),
			generatedAt: GENERATED_AT,
			transitionSeq: 1,
		};
		const findings = reconcileLoop(record, { projection: stored });
		expect(findings.map((f) => f.field)).toEqual(["transitionSeq", "checksum"]);
		expect(findings[0]).toMatchObject({ fsmValue: "3", view: "projection", viewValue: "1" });
		expect(findings[1]?.viewValue).toBe("0".repeat(64));
	});

	test("an injected reprojector is called with the observed generatedAt", () => {
		const record = baseRecord({ transitionSeq: 2 });
		const seen: string[] = [];
		const clean = reconcileLoop(
			record,
			{
				projection: {
					checksum: "custom-sum",
					generatedAt: "2026-01-01T00:00:00.000Z",
					transitionSeq: 2,
				},
			},
			{
				reproject: (_rec, generatedAt) => {
					seen.push(generatedAt);
					return { checksum: "custom-sum", transitionSeq: 2 };
				},
			},
		);
		expect(seen).toEqual(["2026-01-01T00:00:00.000Z"]);
		expect(clean).toEqual([]);
		const drift = reconcileLoop(
			record,
			{
				projection: { checksum: "stored-sum", generatedAt: GENERATED_AT, transitionSeq: 2 },
			},
			{ reproject: () => ({ checksum: "fresh-sum", transitionSeq: 2 }) },
		);
		expect(drift).toEqual([
			{
				field: "checksum",
				fsmValue: "fresh-sum",
				loopId: "rt-reconcile-001",
				view: "projection",
				viewValue: "stored-sum",
			},
		]);
	});
});

describe("reconcileAll counts and rendering", () => {
	test("checksum and transitionSeq drift count by field and render exactly", () => {
		const record = baseRecord({ runtimeId: "rt-proj-drift", transitionSeq: 5 });
		const report = reconcileAll([
			{
				record,
				views: {
					projection: { checksum: "f".repeat(64), generatedAt: GENERATED_AT, transitionSeq: 4 },
				},
			},
		]);
		expect(report.counts).toEqual({
			byField: { checksum: 1, status: 0, transitionSeq: 1 },
			byView: { linear: 0, notion: 0, projection: 2 },
			total: 2,
		});
		const lines = formatDriftReport(report).split("\n");
		expect(lines[0]).toBe("reconcile: 2 drift finding(s) (projection 2, linear 0, notion 0)");
		expect(lines[1]).toBe("- rt-proj-drift [projection.transitionSeq]: fsm=5 view=4");
		expect(lines[2]).toContain("- rt-proj-drift [projection.checksum]: fsm=");
		expect(lines).toHaveLength(3);
	});

	test("deps are passed through to every loop in reconcileAll", () => {
		let calls = 0;
		const report = reconcileAll(
			[
				{
					record: baseRecord({ runtimeId: "rt-a" }),
					views: {
						projection: { checksum: "x", generatedAt: GENERATED_AT, transitionSeq: 0 },
					},
				},
				{ record: baseRecord({ runtimeId: "rt-b" }), views: {} },
			],
			{
				reproject: () => {
					calls += 1;
					return { checksum: "x", transitionSeq: 0 };
				},
			},
		);
		expect(calls).toBe(1);
		expect(report.counts.total).toBe(0);
	});
});
