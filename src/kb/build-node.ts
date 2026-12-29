// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The per-repo build node (ULTRATHINK-64/65/66, Wave 4 of the Continuum
 * Upgrade): the KB build daemon's supervision state used to live only in
 * `.daemon-state.json` counters, so a parked build was a flag in a JSON
 * blob and "is the index fresh?" needed the daemon's own bookkeeping.
 * This module records the build as a Graph Phase Continuum node in
 * `build-node.json` beside the KB dir:
 *
 *   proposed -> active -> landed            (a build cycle)
 *   active --HOLD--> held                   (the park: failure count and
 *                                            last error ride the hold)
 *   held --RESUME--> active                 (the kick / unpark)
 *
 * A landed node is terminal in the kernel, so the next build cycle is a
 * NEW proposal of the same per-repo node, recorded as a `proposed`
 * domain record in the same file (not the kernel REPROPOSE event, which
 * returns a held node to proposed): the fold restarts at each one.
 *
 * Lifecycle transitions are folded through the kernel phase machine
 * (`createPhaseNode`), exactly as review nodes are; run outcomes that
 * are not phase changes (a failure below the park threshold, a
 * lock-skipped run) are recorded as domain events on the node, the same
 * self-loop records review nodes carry. Every write is best-effort: a
 * build node that cannot be recorded never fails the build it describes.
 *
 * `buildFreshness` reads ONLY this record - never the daemon state,
 * never the lock - so freshness answers with the daemon stopped, naming
 * the last landed run (its build SHA and time) from the records alone.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../claude/atomic.ts";
import { createPhaseNode, type PhaseNode, type PhaseState } from "../continuum/kernel/driver.ts";
import type { PhaseEvent } from "../continuum/kernel/phase-state.machine.ts";

/** The build node record file, beside the KB dir's daemon state. */
const BUILD_NODE_FILE = "build-node.json";

interface BuildTransition {
	at: string;
	actor: string;
	/** A kernel lifecycle event name, "proposed", or a domain event name. */
	event: string;
	from?: PhaseState;
	to?: PhaseState;
	note?: string;
	evidence?: string;
}

export interface BuildNodeRecord {
	version: 1;
	transitions: BuildTransition[];
}

/** Freshness read from the build node record alone (ULTRATHINK-66). */
export interface BuildFreshness {
	/** The node's current phase, or null when no record exists yet. */
	phase: PhaseState | null;
	/** The last landed run: its build SHA (the run id) and when it landed. */
	lastLanded: { buildSha: string; at: string } | null;
	/** Run failures recorded since the last landed run (or record start). */
	consecutiveFailures: number;
	/** The most recent failure's recorded evidence, when the count is > 0. */
	lastError: string | null;
	/** The park reason while held, from the hold's record. */
	parkReason: string | null;
	/** Timestamp of the node's most recent recorded transition. */
	updatedAt: string | null;
}

function buildNodePath(dir: string): string {
	return join(dir, BUILD_NODE_FILE);
}

const PHASES: readonly string[] = ["proposed", "active", "gated", "held", "landed"];

/** Reads the build node record; null when absent or unusable. Never throws. */
export function readBuildNode(dir: string): BuildNodeRecord | null {
	try {
		const parsed = JSON.parse(readFileSync(buildNodePath(dir), "utf8")) as {
			version?: unknown;
			transitions?: unknown;
		};
		if (parsed.version !== 1 || !Array.isArray(parsed.transitions)) return null;
		for (const t of parsed.transitions as BuildTransition[]) {
			if (typeof t?.at !== "string" || typeof t?.actor !== "string" || typeof t?.event !== "string")
				return null;
			if (t.to !== undefined && !PHASES.includes(t.to)) return null;
			if (t.from !== undefined && !PHASES.includes(t.from)) return null;
			if (t.note !== undefined && typeof t.note !== "string") return null;
			if (t.evidence !== undefined && typeof t.evidence !== "string") return null;
		}
		return { version: 1, transitions: parsed.transitions as BuildTransition[] };
	} catch {
		return null;
	}
}

function writeBuildNode(dir: string, record: BuildNodeRecord): void {
	const path = buildNodePath(dir);
	mkdirSync(dirname(path), { recursive: true });
	// Atomic rename, never a truncating write: a crash mid-write leaves
	// the previous record whole (PR #710 F-2/F-9). The daemon is the
	// record's single writer by design - one daemon holds the KB dir's
	// lock and its runs are single-flight - so the read-modify-write
	// cycle has exactly one participant.
	writeFileAtomic(path, `${JSON.stringify(record, null, "\t")}\n`);
}

const LIFECYCLE: ReadonlySet<string> = new Set([
	"ACTIVATE",
	"GATE",
	"GATE_APPROVE",
	"GATE_REJECT",
	"LAND",
	"HOLD",
	"BLOCK",
	"RESUME",
	"REPROPOSE",
]);

/** Rebuilds the kernel event a stored lifecycle transition records. */
function eventFor(t: BuildTransition): PhaseEvent {
	return {
		type: t.event,
		at: t.at,
		...(t.event === "LAND" ? { evidenceRef: t.evidence ?? "" } : {}),
		...(t.event === "HOLD" || t.event === "BLOCK" || t.event === "GATE_REJECT"
			? { reason: t.note ?? "" }
			: {}),
		...(t.event === "GATE" ? { question: t.note ?? "" } : {}),
	} as PhaseEvent;
}

function freshKernelNode(): PhaseNode {
	return createPhaseNode({ nodeId: "kb-build", title: "KB build", owner: "kb-daemon" });
}

/**
 * Replays a record's current cycle into a synced kernel node: a
 * "proposed" record starts a new cycle on a fresh node; lifecycle
 * records replay as their kernel events; domain records are self-loops
 * and never move the phase.
 */
function replayCurrentCycle(transitions: readonly BuildTransition[]): {
	node: PhaseNode;
	phase: PhaseState;
} {
	let node = freshKernelNode();
	for (const t of transitions) {
		if (t.event === "proposed") {
			node = freshKernelNode();
			continue;
		}
		if (LIFECYCLE.has(t.event)) node.send(eventFor(t));
	}
	return { node, phase: node.state() };
}

/** The node's current phase, folded from its record through the kernel. */
export function buildNodePhase(record: BuildNodeRecord): PhaseState {
	return replayCurrentCycle(record.transitions).phase;
}

/** Sends one lifecycle event through the kernel and appends its record. */
function appendLifecycle(
	dir: string,
	record: BuildNodeRecord,
	event: PhaseEvent,
	extra: { note?: string; evidence?: string },
): boolean {
	const { node, phase } = replayCurrentCycle(record.transitions);
	const applied = node.send(event);
	if (applied === null) return false;
	record.transitions.push({
		at: event.at,
		actor: "kb-daemon",
		event: event.type,
		from: phase,
		to: node.state(),
		...(extra.note ? { note: extra.note } : {}),
		...(extra.evidence ? { evidence: extra.evidence } : {}),
	});
	writeBuildNode(dir, record);
	return true;
}

/** Appends a domain (non-phase) event as a self-loop record. */
function appendDomain(
	dir: string,
	record: BuildNodeRecord,
	event: string,
	at: string,
	extra: { note?: string; evidence?: string },
): void {
	const phase = buildNodePhase(record);
	record.transitions.push({
		at,
		actor: "kb-daemon",
		event,
		from: phase,
		to: phase,
		...(extra.note ? { note: extra.note } : {}),
		...(extra.evidence ? { evidence: extra.evidence } : {}),
	});
	writeBuildNode(dir, record);
}

/**
 * Brings a record's node to `active`, whatever it currently stands in:
 * an empty record opens (proposed -> active), a landed node starts its
 * next cycle, a held node resumes (a build outcome recorded against a
 * parked node means the run happened, so the park is lifted by it).
 * Used by the success and park recorders so their lifecycle event is
 * never silently refused by the kernel fold (PR #710 F-1/F-6).
 */
function ensureActive(dir: string, record: BuildNodeRecord, at: string): void {
	if (record.transitions.length === 0) {
		appendProposed(dir, record, at);
		appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
		return;
	}
	const phase = buildNodePhase(record);
	if (phase === "landed") {
		appendProposed(dir, record, at);
		appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
	} else if (phase === "proposed") {
		appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
	} else if (phase === "held") {
		appendLifecycle(dir, record, { type: "RESUME", at }, {});
	}
}

function loadOrCreate(dir: string): BuildNodeRecord {
	return readBuildNode(dir) ?? { version: 1, transitions: [] };
}

function appendProposed(dir: string, record: BuildNodeRecord, at: string): void {
	record.transitions.push({ at, actor: "kb-daemon", event: "proposed", to: "proposed" });
	writeBuildNode(dir, record);
}

/**
 * Records a build run starting: a first run opens the node
 * (proposed -> active); a run after a landed cycle re-proposes the node
 * for the new cycle; a run on a proposed node activates it. An active
 * or held node records nothing - the run in flight is already the
 * node's state, and a parked daemon never reaches its build.
 */
export function noteBuildRunStart(dir: string, at: string): void {
	try {
		const record = loadOrCreate(dir);
		const phase = record.transitions.length === 0 ? null : buildNodePhase(record);
		if (phase === null || phase === "landed") {
			appendProposed(dir, record, at);
			appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
		} else if (phase === "proposed") {
			appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
		}
	} catch {
		// The build node is a record, never a gate on the build itself.
	}
}

/** Records a landed build: the run's build SHA is the LAND evidence. */
export function noteBuildSuccess(dir: string, at: string, buildSha: string): void {
	try {
		const record = loadOrCreate(dir);
		ensureActive(dir, record, at);
		appendLifecycle(
			dir,
			record,
			{ type: "LAND", at, evidenceRef: buildSha },
			{ evidence: buildSha },
		);
	} catch {
		// Best-effort, as above.
	}
}

/** Records a failed run as a domain event with its running count. */
export function noteBuildFailure(
	dir: string,
	at: string,
	input: { error: string; consecutiveFailures: number },
): void {
	try {
		const record = loadOrCreate(dir);
		if (record.transitions.length === 0) {
			appendProposed(dir, record, at);
			appendLifecycle(dir, record, { type: "ACTIVATE", at }, {});
		}
		appendDomain(dir, record, "run-failed", at, {
			evidence: `${input.consecutiveFailures} consecutive failure(s): ${input.error}`,
		});
	} catch {
		// Best-effort, as above.
	}
}

/** Records the park: held, with the failure count and last error as its reason. */
export function noteBuildParked(dir: string, at: string, reason: string): void {
	try {
		const record = loadOrCreate(dir);
		ensureActive(dir, record, at);
		appendLifecycle(dir, record, { type: "HOLD", at, reason }, { note: reason });
	} catch {
		// Best-effort, as above.
	}
}

/** Records the unpark (kick): held -> the phase it was held from. */
export function noteBuildUnparked(dir: string, at: string): void {
	try {
		const record = loadOrCreate(dir);
		if (record.transitions.length === 0) return;
		if (buildNodePhase(record) !== "held") return;
		appendLifecycle(dir, record, { type: "RESUME", at }, {});
	} catch {
		// Best-effort, as above.
	}
}

/** Records a lock-skipped run as a domain event; the phase does not move. */
export function noteBuildSkippedLocked(dir: string, at: string, holder: string): void {
	try {
		const record = loadOrCreate(dir);
		if (record.transitions.length === 0) return;
		appendDomain(dir, record, "run-skipped-locked", at, {
			evidence: holder ? `index lock held by ${holder}` : "index lock held",
		});
	} catch {
		// Best-effort, as above.
	}
}

/**
 * Freshness from the build node record alone (ULTRATHINK-66): the
 * current phase, the last landed run's SHA and time, and the failure
 * run since - with no daemon state, lock, or process consulted, so the
 * answer stands with the daemon stopped.
 */
export function buildFreshness(dir: string): BuildFreshness {
	const record = readBuildNode(dir);
	if (record === null || record.transitions.length === 0) {
		return {
			phase: null,
			lastLanded: null,
			consecutiveFailures: 0,
			lastError: null,
			parkReason: null,
			updatedAt: null,
		};
	}
	let lastLanded: BuildFreshness["lastLanded"] = null;
	let consecutiveFailures = 0;
	let lastError: string | null = null;
	let parkReason: string | null = null;
	for (const t of record.transitions) {
		if (t.event === "proposed") {
			consecutiveFailures = 0;
			lastError = null;
			parkReason = null;
		} else if (t.event === "LAND") {
			lastLanded = { buildSha: t.evidence ?? "", at: t.at };
			consecutiveFailures = 0;
			lastError = null;
			parkReason = null;
		} else if (t.event === "run-failed") {
			// The daemon's own count rides the failure's evidence
			// ("N consecutive failure(s): ...") and is the accounting of
			// record (PR #710 F-3); counting events is the fallback for
			// records written without one.
			const recorded = /^(\d+) consecutive failure/.exec(t.evidence ?? "");
			consecutiveFailures = recorded ? Number(recorded[1]) : consecutiveFailures + 1;
			lastError = t.evidence ?? null;
		} else if (t.event === "HOLD") {
			parkReason = t.note ?? t.evidence ?? null;
		} else if (t.event === "RESUME") {
			parkReason = null;
			// The kick that resumes a parked daemon also resets its
			// failure counter (PR #710 F-10): the freshness fold mirrors
			// the daemon's own accounting across the park boundary.
			consecutiveFailures = 0;
			lastError = null;
		}
	}
	return {
		// Every record carries the phase it left the node in, so the
		// current phase is the last record's `to` - no kernel replay on
		// the status path (PR #710 F-12). The fold remains the writers'
		// discipline and the fallback for a record that lacks one.
		phase: record.transitions.at(-1)?.to ?? buildNodePhase(record),
		lastLanded,
		consecutiveFailures,
		lastError,
		parkReason,
		updatedAt: record.transitions.at(-1)?.at ?? null,
	};
}
