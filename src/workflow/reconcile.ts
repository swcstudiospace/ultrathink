// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { projectPhaseLoop, transitionSeqOf } from "./projection.ts";
import type { PhaseLoopState } from "./phase-loop.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Read-only reconciler: compares the FSM record (sole writer of lifecycle
 * truth) against the views that mirror it, and reports drift as data.
 *
 * The reconciler NEVER writes to any view. It receives already-fetched,
 * plain-data snapshots — callers fetch through the tracking-gateway read
 * paths; no live tool calls happen inside. Repair is a separate, human-in-
 * the-loop action and is out of scope here (see RECONCILE_HELP).
 */

/** The views a loop is reconciled against. */
export type ReconcileView = "projection" | "linear" | "notion";

/** The only fields drift is ever reported on. */
export type DriftField = "checksum" | "transitionSeq" | "status";

/**
 * One attributed drift: which loop, which view, which field, and the two
 * disagreeing values. Values are ids and enum spellings ONLY — never titles,
 * bodies, prompts, or any other secret-bearing text.
 */
export interface DriftFinding {
	loopId: string;
	view: ReconcileView;
	field: DriftField;
	fsmValue: string;
	viewValue: string;
}

/**
 * The stored projection stamp as last generated (produced earlier by
 * `projectPhaseLoop`, read back from disk by the caller). Compared against a
 * fresh in-memory reprojection of the same record at the same `generatedAt`.
 */
export interface ObservedProjection {
	checksum: string;
	transitionSeq: number;
	generatedAt: string;
}

/** An observed tracker state: the vendor's workflow-state spelling or id. */
export interface ObservedStatus {
	status: string;
}

/**
 * Injected plain-data snapshots. Every view is optional: an absent view was
 * not observed (provider unconfigured, row missing) and is skipped, never
 * reported — absence is not drift.
 */
export interface ReconcileViews {
	projection?: ObservedProjection;
	linear?: ObservedStatus;
	notion?: ObservedStatus;
}

/** Seam for tests: replaces the in-memory reprojection (pure by default). */
export interface ReconcileDeps {
	reproject?: (
		record: PhaseLoopState,
		generatedAt: string,
	) => {
		checksum: string;
		transitionSeq: number;
	};
}

function defaultReproject(
	record: PhaseLoopState,
	generatedAt: string,
): { checksum: string; transitionSeq: number } {
	const result = projectPhaseLoop(record, { generatedAt });
	return { checksum: result.checksum, transitionSeq: result.stamp.transitionSeq };
}

/**
 * Reconciles one loop against its observed views. Pure and synchronous: it
 * takes data, returns findings, and cannot perform a tool call. Returns an
 * empty array when clean.
 */
export function reconcileLoop(
	record: PhaseLoopState,
	views: ReconcileViews = {},
	deps: ReconcileDeps = {},
): DriftFinding[] {
	const loopId = record.runtimeId;
	const findings: DriftFinding[] = [];
	const reproject = deps.reproject ?? defaultReproject;

	const observed = views.projection;
	if (observed !== undefined) {
		const expectedSeq = transitionSeqOf(record);
		if (observed.transitionSeq !== expectedSeq) {
			findings.push({
				field: "transitionSeq",
				fsmValue: String(expectedSeq),
				loopId,
				view: "projection",
				viewValue: String(observed.transitionSeq),
			});
		}
		const fresh = reproject(record, observed.generatedAt);
		if (fresh.checksum !== observed.checksum) {
			findings.push({
				field: "checksum",
				fsmValue: fresh.checksum,
				loopId,
				view: "projection",
				viewValue: observed.checksum,
			});
		}
	}

	// The FSM's expected closed-ness: Done only once an accepted close is
	// recorded (`closedBy`); anything earlier is Open. A vendor spelling counts
	// as done when it matches `Done` case-insensitively (Linear and Notion).
	const expectedClosed = record.closedBy !== undefined;
	const expected = expectedClosed ? "Done" : "Open";
	for (const view of ["linear", "notion"] as const) {
		const snapshot = views[view];
		if (snapshot === undefined) continue;
		if ((snapshot.status.trim().toLowerCase() === "done") !== expectedClosed) {
			findings.push({
				field: "status",
				fsmValue: expected,
				loopId,
				view,
				viewValue: snapshot.status,
			});
		}
	}
	return findings;
}

/** One loop plus the snapshots to reconcile it against. */
export interface ReconcileEntry {
	record: PhaseLoopState;
	views: ReconcileViews;
}

/** Drift counts by view and by field. */
export interface ReconcileCounts {
	total: number;
	byView: Record<ReconcileView, number>;
	byField: Record<DriftField, number>;
}

/** The outcome of reconciling a set of loops: every finding plus its counts. */
export interface ReconcileReport {
	findings: DriftFinding[];
	counts: ReconcileCounts;
}

/**
 * Reconciles every active loop. Pure and synchronous. An empty `findings`
 * (total 0) means silent: no nightly issue is filed.
 */
export function reconcileAll(
	entries: ReadonlyArray<ReconcileEntry>,
	deps: ReconcileDeps = {},
): ReconcileReport {
	const findings = entries.flatMap((entry) => reconcileLoop(entry.record, entry.views, deps));
	const byView: Record<ReconcileView, number> = { linear: 0, notion: 0, projection: 0 };
	const byField: Record<DriftField, number> = { checksum: 0, status: 0, transitionSeq: 0 };
	for (const finding of findings) {
		byView[finding.view] += 1;
		byField[finding.field] += 1;
	}
	return { counts: { byField, byView, total: findings.length }, findings };
}

/**
 * One-screen human rendering of a report. Read-only formatting; writing or
 * filing it is the caller's decision (the nightly job files exactly one
 * issue on non-empty drift, nothing on empty).
 */
export function formatDriftReport(report: ReconcileReport): string {
	if (report.counts.total === 0) return "reconcile: clean (no drift)";
	const lines = [
		`reconcile: ${report.counts.total} drift finding(s) ` +
			`(projection ${report.counts.byView.projection}, ` +
			`linear ${report.counts.byView.linear}, notion ${report.counts.byView.notion})`,
	];
	for (const finding of report.findings) {
		lines.push(
			`- ${finding.loopId} [${finding.view}.${finding.field}]: fsm=${finding.fsmValue} view=${finding.viewValue}`,
		);
	}
	return lines.join("\n");
}

/**
 * Operator contract for this module. Repair is a separate human-in-the-loop
 * action and is out of scope: this module reports drift, it never fixes it.
 */
export const RECONCILE_HELP = [
	"reconcile (read-only): compares the FSM record against its projection, Linear, and Notion views.",
	"Never writes to any view. Findings carry ids and enum values only — no titles, bodies, or prompts.",
	"Repair is a separate human-in-the-loop action and is out of scope here; file or fix drift by hand.",
	"Empty drift is silent (no issue); non-empty drift is reported once with counts by view and field.",
].join("\n");

/**
 * CLI honoring the nightly-job contract (see reconcile-schedule.yml):
 * `bun reconcile.ts --all [--state-dir <dir>] [--views-json <file>] [--verbose] [--help]`.
 * Loads every `*.json` record under `<dir>` (`$ULTRATHINK_STATE_DIR`, else cwd;
 * a missing dir is quiet, not an error), regenerates each projection in memory,
 * and compares against caller-supplied view snapshots from `--views-json`
 * (`{runtimeId: {projection?, linear?, notion?}}`; absent views are skipped,
 * never drift — live gateway reads are the explicit follow-up and do not
 * exist in this repo yet). Writes nothing. Exit 0 when clean (silent unless
 * `--verbose`), exit 1 printing `formatDriftReport` when drift is non-empty,
 * exit 2 on usage errors.
 */
if (import.meta.main) {
	const argv = process.argv.slice(2);
	if (argv.includes("--help")) {
		console.log(
			[
				"usage: bun reconcile.ts --all --state-dir <dir> [--views-json <file>] [--verbose]",
				...RECONCILE_HELP.split("\n"),
			].join("\n"),
		);
		process.exit(0);
	}
	const all = argv[0] === "--all";
	const dirFlag = argv.indexOf("--state-dir");
	const viewsFlag = argv.indexOf("--views-json");
	const verbose = argv.includes("--verbose");
	const usage =
		!all ||
		(dirFlag !== -1 && argv[dirFlag + 1] === undefined) ||
		(viewsFlag !== -1 && argv[viewsFlag + 1] === undefined);
	if (usage) {
		console.error(
			"usage: bun reconcile.ts --all [--state-dir <dir>] [--views-json <file>] [--verbose]",
		);
		process.exit(2);
	}
	const stateDir =
		dirFlag !== -1
			? resolve(argv[dirFlag + 1] as string)
			: process.env.ULTRATHINK_STATE_DIR !== undefined && process.env.ULTRATHINK_STATE_DIR !== ""
				? resolve(process.env.ULTRATHINK_STATE_DIR)
				: process.cwd();
	let snapshots: Record<string, ReconcileViews> = {};
	if (viewsFlag !== -1) {
		const viewsPath = resolve(argv[viewsFlag + 1] as string);
		if (!existsSync(viewsPath)) {
			console.error(`${viewsPath}: no such views file`);
			process.exit(2);
		}
		snapshots = JSON.parse(readFileSync(viewsPath, "utf8")) as Record<string, ReconcileViews>;
	}
	if (!existsSync(stateDir)) {
		console.error(`${stateDir}: no state directory; nothing to reconcile`);
		process.exit(0);
	}
	const entries: ReconcileEntry[] = [];
	for (const name of readdirSync(stateDir).sort()) {
		if (!name.endsWith(".json")) continue;
		try {
			const record = JSON.parse(readFileSync(join(stateDir, name), "utf8")) as PhaseLoopState;
			if (typeof record.runtimeId !== "string") throw new Error("not a phase-loop record");
			entries.push({ record, views: snapshots[record.runtimeId] ?? {} });
		} catch (error) {
			console.error(`${name}: skipped (${error instanceof Error ? error.message : String(error)})`);
		}
	}
	const report = reconcileAll(entries);
	if (report.counts.total === 0) {
		if (verbose) console.log(formatDriftReport(report));
		process.exit(0);
	}
	console.log(formatDriftReport(report));
	process.exit(1);
}
