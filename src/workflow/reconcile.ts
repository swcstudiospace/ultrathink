// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { writeFileAtomic } from "../claude/atomic.ts";
import { claudeConfigPaths, loadConfig } from "../config.ts";
import { createMcpClientIfCredentialed } from "../mcp/client.ts";
import { storePath as mcpStorePath } from "../mcp/store.ts";
import type { ToolCaller } from "../track/create.ts";
import { hasJoinKey } from "../track/join-key.ts";
import { projectPhaseLoop, transitionSeqOf } from "./projection.ts";
import { setReconcileResult, type PhaseLoopState } from "./phase-loop.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Read-only reconciler: compares the FSM record (sole writer of lifecycle
 * truth) against the views that mirror it, and reports drift as data.
 *
 * The reconciler NEVER writes to any view. It receives already-fetched,
 * plain-data snapshots - callers fetch through the tracking-gateway read
 * paths; no live tool calls happen inside. Repair is a separate, human-in-
 * the-loop action and is out of scope here (see RECONCILE_HELP).
 */

/** The views a loop is reconciled against. */
export type ReconcileView = "projection" | "linear" | "notion";

/** The only fields drift is ever reported on. */
export type DriftField = "checksum" | "transitionSeq" | "status";

/**
 * One attributed drift: which loop, which view, which field, and the two
 * disagreeing values. Values are ids and enum spellings ONLY - never titles,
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
 * reported - absence is not drift.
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
		if (isDone(snapshot.status) !== expectedClosed) {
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
	"Never writes to any view. Findings carry ids and enum values only - no titles, bodies, or prompts.",
	"Repair is a separate human-in-the-loop action and is out of scope here; file or fix drift by hand.",
	"Empty drift is silent (no issue); non-empty drift is reported once with counts by view and field.",
].join("\n");
// ---------------------------------------------------------------------------
// Live views (gateway-backed) + persisted latest result
//
// `reconcileLoop`/`reconcileAll` stay pure: they take plain snapshots. This
// section is the impure edge that FETCHES those snapshots through the MCP
// clients the tracking gateway uses (Linear `list_issues`, Notion
// `notion-query-data-sources`), and that persists the latest report next to
// the loop records so a restarted process can re-register it. A provider
// with no usable credential/config is skipped with a named reason - its
// views are simply absent, which the pure core never reports as drift.

/** A tracker client for live reads; real MCP clients also carry `close`. */
export type LiveViewClient = ToolCaller & { close?: () => void };

/** One live view that was not observed, with its secret-free reason. */
export interface SkippedLiveView {
	view: "linear" | "notion";
	reason: string;
}

/** Injected live-read clients/config. Every field absent = that view is skipped. */
export interface LiveViewsDeps {
	linear?: LiveViewClient;
	notion?: LiveViewClient;
	/** Notion data source uuid (without `collection://`); required for Notion reads. */
	notionDataSource?: string;
	/** Named reason a provider is unavailable, overriding the credential default. */
	unavailable?: Partial<Record<"linear" | "notion", string>>;
}

/** Live snapshots keyed by runtime id, plus every skipped view and why. */
export interface LiveViewsResult {
	views: Record<string, ReconcileViews>;
	skipped: SkippedLiveView[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function listEntries(result: unknown): Array<Record<string, unknown>> {
	let value = result;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return [];
		}
	}
	const record = asRecord(value);
	const list = Array.isArray(value)
		? value
		: (["issues", "nodes", "results", "rows", "pages", "data"]
				.map((key) => record?.[key])
				.find(Array.isArray) as unknown[] | undefined);
	return (list ?? []).map(asRecord).filter((e): e is Record<string, unknown> => !!e);
}

function statusOf(entry: Record<string, unknown>): string | undefined {
	for (const key of ["state", "status", "Status"]) {
		const value = entry[key];
		if (typeof value === "string" && value.trim() !== "") return value;
		const nested = asRecord(value);
		if (nested) {
			if (typeof nested.name === "string" && nested.name.trim() !== "") return nested.name;
			if (typeof nested.type === "string" && /^(completed?|done)$/i.test(nested.type.trim()))
				return "Done";
		}
	}
	for (const key of ["workflowState", "stateType"]) {
		const nested = asRecord(entry[key]);
		if (nested && typeof nested.name === "string" && nested.name.trim() !== "") return nested.name;
	}
	return undefined;
}

function isDone(status: string): boolean {
	return status.trim().toLowerCase() === "done";
}

function shortReason(error: unknown): string {
	const text = (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
	return text || "error";
}

/**
 * Fetches Linear + Notion status snapshots for each record through the
 * injected tracker clients. The lookup key is the loop's `graphId` (the id
 * tracker rows are stamped with) or, absent one, its runtime id. A row with
 * no readable status, a missing row, a failed read, or an unconfigured
 * provider leaves that view absent - never a fabricated finding.
 */
export async function fetchLiveViews(
	records: ReadonlyArray<PhaseLoopState>,
	deps: LiveViewsDeps = {},
): Promise<LiveViewsResult> {
	const views: Record<string, ReconcileViews> = {};
	for (const record of records) views[record.runtimeId] = {};
	const skipped: SkippedLiveView[] = [];
	const skip = (view: "linear" | "notion", reason: string) => {
		if (!skipped.some((entry) => entry.view === view)) skipped.push({ reason, view });
	};
	const keyOf = (record: PhaseLoopState) => record.graphId ?? record.runtimeId;

	if (deps.linear === undefined) {
		skip("linear", deps.unavailable?.linear ?? "linear: no usable credential (login required)");
	} else {
		for (const record of records) {
			try {
				const key = keyOf(record);
				const result = await deps.linear.call("list_issues", { limit: 250, query: key });
				// The search is free text: only issues stamped with this graph's footer belong to the loop.
				const statuses = listEntries(result)
					.filter((e) => typeof e.description === "string" && hasJoinKey(e.description, key))
					.map(statusOf);
				const known = statuses.filter((s): s is string => s !== undefined);
				// Done only when every issue of the loop is done. A gap beside known statuses is "unknown";
				// no known status at all leaves the view absent.
				const status =
					known.find((s) => !isDone(s)) ??
					(known.length > 0 && known.length < statuses.length ? "unknown" : known[0]);
				if (status !== undefined) (views[record.runtimeId] as ReconcileViews).linear = { status };
			} catch (error) {
				skip("linear", `linear: live read failed (${shortReason(error)})`);
			}
		}
	}

	const dataSource = deps.notionDataSource?.replace(/^collection:\/\//, "").trim() ?? "";
	if (deps.notion === undefined) {
		skip("notion", deps.unavailable?.notion ?? "notion: no usable credential (login required)");
	} else if (dataSource === "") {
		skip("notion", deps.unavailable?.notion ?? "notion: no data source configured");
	} else {
		const collection = `collection://${dataSource}`;
		for (const record of records) {
			try {
				const result = await deps.notion.call("notion-query-data-sources", {
					data: {
						data_source_urls: [collection],
						params: [keyOf(record)],
						query: `SELECT url, "Level", "Item", "Step", "Status" FROM "${collection}" WHERE "Graph ID" = ?`,
					},
				});
				const entries = listEntries(result);
				const task = entries.find((e) => e.Level === "Task");
				const status = statusOf(task ?? {}) ?? entries.map(statusOf).find((s) => s !== undefined);
				if (status !== undefined) (views[record.runtimeId] as ReconcileViews).notion = { status };
			} catch (error) {
				skip("notion", `notion: live read failed (${shortReason(error)})`);
			}
		}
	}
	return { skipped, views };
}

/**
 * Production live-view deps: the gateway's own gating (Linear team / Notion
 * data source from config) plus a credentialed MCP client per configured
 * provider (`createMcpClientIfCredentialed`, the `src/mcp` read path).
 * Unconfigured or uncredentialed providers come back client-less with a
 * named `unavailable` reason, so the CLI skips them instead of drifting.
 */
export function createGatewayLiveViewsDeps(cwd: string = process.cwd()): LiveViewsDeps {
	const config = loadConfig(claudeConfigPaths(cwd));
	const unavailable: Partial<Record<"linear" | "notion", string>> = {};
	let linear: LiveViewClient | undefined;
	let notion: LiveViewClient | undefined;
	if (config.linear.team.trim() === "") {
		unavailable.linear = "linear: team not configured (linear.team is empty)";
	} else {
		linear = createMcpClientIfCredentialed("linear", { storePath: mcpStorePath() });
		if (linear === undefined) unavailable.linear = "linear: no usable credential (login required)";
	}
	const dataSource = config.notion.dataSourceUrl.trim().replace(/^collection:\/\//, "");
	const notionDataSource =
		/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(dataSource)
			? dataSource
			: "";
	if (notionDataSource === "") {
		unavailable.notion =
			dataSource === ""
				? "notion: data source not configured (notion.dataSourceUrl is empty)"
				: "notion: data source is not a Notion data source id; Notion tracking is off";
	} else {
		notion = createMcpClientIfCredentialed("notion", { storePath: mcpStorePath() });
		if (notion === undefined) unavailable.notion = "notion: no usable credential (login required)";
	}
	return {
		...(linear ? { linear } : {}),
		...(notion ? { notion } : {}),
		...(notionDataSource ? { notionDataSource } : {}),
		unavailable,
	};
}

/** File holding the latest reconcile result, at the root of the state directory. */
export const RECONCILE_RESULTS_FILE = "reconcile-latest.json";

export function reconcileResultsPath(stateDir: string): string {
	return join(stateDir, RECONCILE_RESULTS_FILE);
}

/** On-disk latest result: store-shaped (one JSON file, atomic replace, secret-free findings only). */
export interface PersistedReconcileResults {
	version: 1;
	generatedAt: string;
	results: Record<string, { findings: DriftFinding[] }>;
}

/**
 * Registers the report in-process (so `phaseLoopStatus` sees it now) and
 * persists it in `stateDir` (so a restarted process can
 * re-register it via {@link loadPersistedReconcileResults}). Clean loops
 * are persisted with empty findings, which reads back as a clean signal.
 * Returns the file written.
 */
export function persistReconcileReport(
	stateDir: string,
	report: ReconcileReport,
	runtimeIds: ReadonlyArray<string>,
	generatedAt: string = new Date().toISOString(),
): string {
	for (const runtimeId of runtimeIds) {
		setReconcileResult(runtimeId, {
			findings: report.findings.filter((finding) => finding.loopId === runtimeId),
		});
	}
	const results: PersistedReconcileResults["results"] = {};
	for (const runtimeId of runtimeIds) {
		results[runtimeId] = {
			findings: report.findings
				.filter((finding) => finding.loopId === runtimeId)
				.map((finding) => ({ ...finding })),
		};
	}
	const persisted: PersistedReconcileResults = { generatedAt, results, version: 1 };
	const path = reconcileResultsPath(stateDir);
	writeFileAtomic(path, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600 });
	return path;
}

const RECONCILE_VIEWS: Record<string, true> = { linear: true, notion: true, projection: true };
const DRIFT_FIELDS: Record<string, true> = { checksum: true, status: true, transitionSeq: true };

function isPersisted(value: unknown): value is PersistedReconcileResults {
	const record = asRecord(value);
	if (!record || record.version !== 1 || typeof record.generatedAt !== "string") return false;
	const results = asRecord(record.results);
	if (!results) return false;
	for (const [runtimeId, entry] of Object.entries(results)) {
		const findings = asRecord(entry)?.findings;
		if (!Array.isArray(findings)) return false;
		for (const finding of findings) {
			const f = asRecord(finding);
			if (
				!f ||
				f.loopId !== runtimeId ||
				typeof f.view !== "string" ||
				RECONCILE_VIEWS[f.view] !== true ||
				typeof f.field !== "string" ||
				DRIFT_FIELDS[f.field] !== true ||
				typeof f.fsmValue !== "string" ||
				typeof f.viewValue !== "string"
			)
				return false;
		}
	}
	return true;
}

/** Reads the persisted latest result; undefined when absent or malformed (never a partial read). */
export function readPersistedReconcileResults(
	stateDir: string,
): PersistedReconcileResults | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(reconcileResultsPath(stateDir), "utf8"));
		return isPersisted(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Re-registers every persisted result via `setReconcileResult`, so
 * `phaseLoopStatus` derives the same signal after a process restart as it
 * did in the process that ran the reconcile. Returns runtimes registered.
 */
export function loadPersistedReconcileResults(stateDir: string): number {
	const persisted = readPersistedReconcileResults(stateDir);
	if (persisted === undefined) return 0;
	let count = 0;
	for (const [runtimeId, entry] of Object.entries(persisted.results)) {
		setReconcileResult(runtimeId, { findings: entry.findings });
		count++;
	}
	return count;
}

/**
 * CLI honoring the nightly-job contract (see reconcile-schedule.yml):
 * `bun reconcile.ts --all [--state-dir <dir>] [--views-json <file>] [--verbose] [--help]`.
 * Loads every `*.json` record under `<dir>/phase-loop` and `<dir>` (the former wins per runtime id)
 * (`$ULTRATHINK_STATE_DIR`, else cwd; a missing dir is quiet, not an error),
 * prints the loaded record count on stderr, and compares against view snapshots:
 * `--views-json` (`{runtimeId: {projection?, linear?, notion?}}`) is the
 * injected source (tests, offline runs); without it, live Linear/Notion
 * status is fetched through the gateway-backed MCP clients, and any view
 * whose provider has no usable credential is skipped with a named reason on
 * stderr (absent view = no drift, never fabricated). The report is
 * registered via `setReconcileResult` and persisted to
 * `reconcile-latest.json` in `<dir>`, so `phaseLoopStatus` reads
 * it after a restart via `loadPersistedReconcileResults`. Exit 0 when clean
 * (silent unless `--verbose`), exit 1 printing `formatDriftReport` when
 * drift is non-empty, exit 2 on usage errors.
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
	if (!existsSync(stateDir)) {
		console.error(`${stateDir}: no state directory; nothing to reconcile`);
		process.exit(0);
	}
	// Hosts keep the records in `<stateDir>/phase-loop/`; records can also sit in the directory itself.
	const hostDir = join(stateDir, "phase-loop");
	const byRuntime = new Map<string, PhaseLoopState>();
	for (const dir of existsSync(hostDir) ? [hostDir, stateDir] : [stateDir]) {
		for (const name of readdirSync(dir).sort()) {
			if (!name.endsWith(".json") || name === RECONCILE_RESULTS_FILE) continue;
			try {
				const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as PhaseLoopState;
				if (typeof record.runtimeId !== "string") throw new Error("not a phase-loop record");
				if (!byRuntime.has(record.runtimeId)) byRuntime.set(record.runtimeId, record);
			} catch (error) {
				console.error(
					`${name}: skipped (${error instanceof Error ? error.message : String(error)})`,
				);
			}
		}
	}
	const records = [...byRuntime.values()];
	console.error(`reconcile: ${records.length} loop record(s) read from ${stateDir}`);
	let snapshots: Record<string, ReconcileViews>;
	if (viewsFlag !== -1) {
		const viewsPath = resolve(argv[viewsFlag + 1] as string);
		if (!existsSync(viewsPath)) {
			console.error(`${viewsPath}: no such views file`);
			process.exit(2);
		}
		snapshots = JSON.parse(readFileSync(viewsPath, "utf8")) as Record<string, ReconcileViews>;
	} else {
		const deps = createGatewayLiveViewsDeps();
		try {
			const live = await fetchLiveViews(records, deps);
			snapshots = live.views;
			for (const skipped of live.skipped)
				console.error(`reconcile: live view skipped: ${skipped.reason}`);
		} finally {
			deps.linear?.close?.();
			deps.notion?.close?.();
		}
	}
	const entries: ReconcileEntry[] = records.map((record) => ({
		record,
		views: snapshots[record.runtimeId] ?? {},
	}));
	const report = reconcileAll(entries);
	persistReconcileReport(
		stateDir,
		report,
		records.map((record) => record.runtimeId),
	);
	if (report.counts.total === 0) {
		if (verbose) console.log(formatDriftReport(report));
		process.exit(0);
	}
	console.log(formatDriftReport(report));
	process.exit(1);
}
