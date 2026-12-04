// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

/**
 * Generated STATE.md projection (U8, phase 144).
 *
 * `.planning/STATE.md` is a GENERATED projection of FSM records + git
 * truth, never hand-edited. This script renders it deterministically:
 * same FSM record + same git log + same `generatedAt` always yields
 * byte-identical output.
 *
 * Inputs (one writer rule: the FSM record is the sole writer of truth):
 * - FSM record: `.planning/fsm/<milestone>.json` , milestone, status,
 *   timestamps, plan totals, and the recorded state of every phase.
 * - Git truth: merged PRs from `git log --merges` ("Merge pull request
 *   #NNN") and phase SUMMARY counts from `.planning/phases/*\/*-SUMMARY.md`.
 *
 * The rendered content is not written directly: it is published through
 * the snapshot bus (`publishSnapshot`, phase 146), which is the single
 * entry point for snapshot publication and materializes the file through
 * the protected-path gate as the allowlisted `generate-state` writer.
 *
 * Never invents: a phase state is rendered only when the FSM record
 * carries it. A phase with SUMMARYs but no record entry renders as
 * `unknown`, explicitly. A missing/invalid FSM record refuses (exit 1)
 * instead of guessing.
 *
 * Prompt 1 verdict (see 144 SUMMARY): `src/workflow/projection.ts`
 * (`projectPhaseLoop`) and `src/workflow/reconcile.ts` LANDED as a
 * per-runtime FSM projection , stamped fragments for one PhaseLoopState,
 * with reconciliation of FSM vs projection/linear/notion views. They
 * never reach this repo's home `.planning/STATE.md`: nothing renders
 * the whole file from FSM records + git truth, and no CI check compares
 * a committed STATE.md against a regeneration. This script is the
 * first whole-file consumer of that pattern for the home STATE.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { publishSnapshot } from "../src/workflow/snapshot-bus.ts";

/** One phase's recorded state, exactly as the FSM record states it. */
interface FsmPhaseState {
	phase: string;
	state: string;
}

/** The FSM record: sole writer of milestone/phase truth. */
export interface FsmRecord {
	milestone: string;
	milestoneName?: string;
	status: string;
	lastUpdated: string;
	lastActivity: string;
	totalPlans?: number;
	completedPlans?: number;
	phases: FsmPhaseState[];
}

/** One merged PR recovered from git truth. */
export interface MergedPr {
	number: number;
	branch?: string;
	mergedAt?: string;
}

/** Everything `renderState` needs; collected from disk by `collectInputs`. */
export interface StateInputs {
	fsm: FsmRecord;
	mergedPrs: MergedPr[];
	/** SUMMARY counts keyed by phase directory name. */
	summaryCounts: Record<string, number>;
	generatedAt: string;
}

/** Refuses input the record does not support , never guesses. */
export function validateRecord(record: FsmRecord): void {
	if (record === null || typeof record !== "object") {
		throw new Error("FSM record must be a JSON object; refusing to generate STATE.md");
	}
	for (const field of ["milestone", "status", "lastUpdated", "lastActivity"] as const) {
		const value = record[field];
		if (typeof value !== "string" || value.trim() === "") {
			throw new Error(`FSM record field ${field} is missing or empty; refusing to invent it`);
		}
	}
	if (!Array.isArray(record.phases)) {
		throw new Error("FSM record phases must be an array; refusing to invent phase states");
	}
	for (const entry of record.phases) {
		if (
			entry === null ||
			typeof entry !== "object" ||
			typeof entry.phase !== "string" ||
			entry.phase.trim() === "" ||
			typeof entry.state !== "string" ||
			entry.state.trim() === ""
		) {
			throw new Error(
				"FSM record phase entry lacks phase or state; refusing to invent a phase state",
			);
		}
	}
}

/**
 * Parses `git log --merges` output lines of the form emitted by
 * `git log --merges --format=%s%x1f%ad%x1f%b%x1e --date=short` (subject,
 * date, body), keeping only `Merge pull request #NNN` subjects. Any
 * other merge is ignored , never promoted to a PR it is not.
 */
export function parseMergedPrs(logOutput: string): MergedPr[] {
	const prs: MergedPr[] = [];
	for (const record of logOutput.split("\u{1e}")) {
		const line = record.replace(/^\n+/, "");
		if (line.trim() === "") continue;
		const parts = line.split("\u{1f}");
		const subject = (parts[0] ?? "").trim();
		const mergedAt = (parts[1] ?? "").trim() || undefined;
		const body = parts[2] ?? "";
		const match = subject.match(/^Merge pull request #(\d+)(?: from (\S+))?/);
		if (match === null) continue;
		const branch =
			match[2] ??
			body
				.split("\n")
				.find((l) => l.trim().startsWith("from "))
				?.trim()
				.replace(/^from /, "");
		prs.push({
			branch: branch || undefined,
			mergedAt,
			number: Number(match[1]),
		});
	}
	prs.sort((a, b) => a.number - b.number);
	return prs;
}

/** Counts `*-SUMMARY.md` files per `.planning/phases/*` directory. */
function countSummaries(phasesDir: string): Record<string, number> {
	const counts: Record<string, number> = {};
	if (!existsSync(phasesDir)) return counts;
	for (const dir of readdirSync(phasesDir).sort()) {
		const dirPath = join(phasesDir, dir);
		let entries: string[];
		try {
			entries = readdirSync(dirPath);
		} catch {
			continue;
		}
		const summaries = entries.filter((name) => name.endsWith("-SUMMARY.md")).length;
		if (summaries > 0) counts[dir] = summaries;
	}
	return counts;
}

/** Reads the FSM record for a milestone; refuses when absent or invalid. */
function loadFsmRecord(root: string, milestone?: string): FsmRecord {
	const fsmDir = join(root, ".planning", "fsm");
	if (!existsSync(fsmDir)) {
		throw new Error(
			`no FSM records at ${fsmDir}; refusing to invent milestone state (add .planning/fsm/<milestone>.json)`,
		);
	}
	const files = readdirSync(fsmDir)
		.filter((name) => name.endsWith(".json"))
		.sort();
	if (files.length === 0) {
		throw new Error(`no FSM record JSON files in ${fsmDir}; refusing to invent milestone state`);
	}
	const names = milestone === undefined ? files : files.filter((f) => f === `${milestone}.json`);
	if (names.length === 0) {
		throw new Error(
			`no FSM record for milestone ${milestone ?? ""} in ${fsmDir}; refusing to invent it`,
		);
	}
	const record = JSON.parse(readFileSync(join(fsmDir, names[0] as string), "utf8")) as FsmRecord;
	validateRecord(record);
	return record;
}

/** Runs `git log --merges` in `root` and parses the merged PRs. */
function gitMergedPrs(root: string): MergedPr[] {
	const output = execFileSync(
		"git",
		["log", "--merges", "--format=%s%x1f%ad%x1f%b%x1e", "--date=short"],
		{ cwd: root, encoding: "utf8" },
	);
	return parseMergedPrs(output);
}

/** All render inputs for `root`: FSM record + git PRs + SUMMARY counts. */
export function collectInputs(
	root: string,
	options: { milestone?: string; generatedAt?: string } = {},
): StateInputs {
	const fsm = loadFsmRecord(root, options.milestone);
	return {
		fsm,
		generatedAt: options.generatedAt ?? new Date().toISOString(),
		mergedPrs: gitMergedPrs(root),
		summaryCounts: countSummaries(join(root, ".planning", "phases")),
	};
}

function phaseSortKey(phase: string): [number, string] {
	const match = phase.match(/^(\d+)/);
	return [match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]), phase];
}

function phaseDisplay(_phase: string, summaries: number | undefined): string {
	const noun = summaries === 1 ? "SUMMARY" : "SUMMARYs";
	return summaries === undefined ? "" : ` (${summaries} ${noun})`;
}

/**
 * Renders the whole `.planning/STATE.md` from FSM records + git truth.
 * Deterministic and byte-stable for fixed inputs. Phase states come
 * only from the FSM record; phases present on disk without a record
 * entry render as `unknown`, never as an invented state.
 */
export function renderState(inputs: StateInputs): string {
	validateRecord(inputs.fsm);
	const { fsm } = inputs;
	const recorded = new Map(fsm.phases.map((entry) => [entry.phase, entry.state]));
	const diskPhases = Object.keys(inputs.summaryCounts);
	const allPhases = [...new Set([...fsm.phases.map((e) => e.phase), ...diskPhases])].sort(
		(a, b) => {
			const [na, ta] = phaseSortKey(a);
			const [nb, tb] = phaseSortKey(b);
			return na - nb || ta.localeCompare(tb);
		},
	);
	const phaseStates = allPhases.map((phase) => ({
		phase,
		state: recorded.get(phase) ?? "unknown",
		summaries: inputs.summaryCounts[phase],
	}));
	const totalPhases = phaseStates.length;
	const completedPhases = phaseStates.filter((p) => p.state === "complete").length;
	const totalSummaries = phaseStates.reduce((sum, p) => sum + (p.summaries ?? 0), 0);
	const totalPlans = fsm.totalPlans ?? totalSummaries;
	const completedPlans =
		fsm.completedPlans ??
		phaseStates
			.filter((p) => p.state === "complete")
			.reduce((sum, p) => sum + (p.summaries ?? 0), 0);
	const percent = totalPhases === 0 ? 0 : Math.round((100 * completedPhases) / totalPhases);
	const prs = [...inputs.mergedPrs].sort((a, b) => a.number - b.number);

	const lines: string[] = [
		"---",
		'gsd_state_version: "1.0"',
		`milestone: ${fsm.milestone}`,
		`milestone_name: ${fsm.milestoneName ?? fsm.milestone}`,
		`status: ${fsm.status}`,
		`last_updated: ${JSON.stringify(fsm.lastUpdated)}`,
		`last_activity: ${fsm.lastActivity}`,
		"progress:",
		`  total_phases: ${totalPhases}`,
		`  completed_phases: ${completedPhases}`,
		`  total_plans: ${totalPlans}`,
		`  completed_plans: ${completedPlans}`,
		`  percent: ${percent}`,
		"---",
		"",
		"# Project State",
		"",
		"<!-- GENERATED by scripts/generate-state.ts from FSM records + git truth. Do not hand-edit. -->",
		"",
		"## Current Position",
		"",
		`Milestone: ${fsm.milestone}`,
		`Status: ${fsm.status}`,
		`Last activity: ${fsm.lastActivity}`,
		"",
		"## Phase States",
		"",
		...phaseStates.map((p) => `- ${p.phase}: ${p.state}${phaseDisplay(p.phase, p.summaries)}`),
		"",
		"## Merged PRs",
		"",
		...(prs.length === 0
			? ["(none recovered from git truth)"]
			: prs.map(
					(pr) =>
						`- #${pr.number}${pr.branch ? ` ${pr.branch}` : ""}${pr.mergedAt ? ` (${pr.mergedAt})` : ""}`,
				)),
		"",
	];
	return lines.join("\n") + "\n";
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	let root = process.cwd();
	let out: string | undefined;
	let generatedAt: string | undefined;
	let milestone: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--root") root = argv[++i] ?? root;
		else if (arg === "--out") out = argv[++i];
		else if (arg === "--generated-at") generatedAt = argv[++i];
		else if (arg === "--milestone") milestone = argv[++i];
		else {
			console.error(
				"usage: bun generate-state.ts [--root <dir>] [--out <path>] [--generated-at <iso>] [--milestone <vX.Y>]",
			);
			process.exit(2);
		}
	}
	try {
		const resolved = resolve(root);
		const inputs = collectInputs(resolved, { generatedAt, milestone });
		const rendered = renderState(inputs);
		const target = out === undefined ? join(resolved, ".planning", "STATE.md") : resolve(out);
		// Single-writer rule (phase 146): the bus is the only publication
		// entry, and it materializes STATE.md through the protected-path
		// gate as the allowlisted `generate-state` writer.
		const snapshot = await publishSnapshot(milestone ?? "state", rendered, {
			writer: "generate-state",
			targetPath: target,
		});
		console.log(
			`${target}: ${rendered.split("\n").length} lines, generated (seq ${snapshot.seq}, sha256 ${snapshot.checksum})`,
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
