// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Ultrathink-owned (not vendored). XState stays inside this folder (ADR 0028).
/**
 * The shadow observer of the planning-session chart (`ULTRATHINK_STATECHART=shadow`, default off). A host reports what
 * its own authority already did; the chart follows, and a step it cannot take is recorded as a divergence. Nothing
 * here returns a decision, throws or writes outside `<stateDir>/statechart/`.
 *
 * Every report restores the actor from its stored snapshot, applies the events and stores it again, so a later process
 * carries on where an earlier one stopped:
 * - `<actor>.json`: the {@link ActorSnapshot};
 * - `<actor>.transitions.jsonl`: one {@link ActorTransition} per applied event;
 * - `divergences.jsonl`: one {@link Divergence} per step the chart disagreed with.
 */
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	opendirSync,
	readFileSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../claude/atomic.ts";
import type { GateState } from "../../host/completion-gate.ts";
import type { ProgressEvent } from "../../host/progress.ts";
import type { PersistedPlanningSession, PlanningSession } from "./planning-driver.ts";
import type {
	BarState,
	ClaimState,
	PlanningCommand,
	PlanningState,
} from "./planning-session.machine.ts";

const MACHINE = "planning-session";
const VERSION = 2;
/** A transition or divergence file at this size takes no more lines; what is left out is counted. */
const MAX_LOG_BYTES = 1024 * 1024;
/** Actor files untouched for this long are removed, a bounded number per observer. */
const ACTOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_SCAN_LIMIT = 100;

export interface ActorSnapshot {
	actor_id: string;
	machine: typeof MACHINE;
	version: number;
	snapshot: PersistedPlanningSession;
	position: Position;
	updated_at: string;
	/** The last transition's number. */
	seq: number;
	/** Transition and divergence lines left out because their file was full. */
	dropped: number;
}

/** The chart's position; `node` for a node event only. */
interface Position {
	state: PlanningState;
	claim: ClaimState;
	bar: BarState;
	node?: string;
}

export interface ActorTransition {
	actor_id: string;
	seq: number;
	at: string;
	event: string;
	from: Position;
	to: Position;
}

export interface Divergence {
	actor_id: string;
	event: string;
	authority: string;
	chart: string;
}

export interface PlanningShadow {
	/** A planner progress event. */
	progress(event: ProgressEvent): void;
	claim(step: "CLAIM" | "CLAIM_DONE"): void;
	bar(step: "BAR_BEGIN" | "BAR_PENDING" | "BAR_DELIVERED" | "BAR_SKIPPED"): void;
	/** The host ended planning, with a plan or without; `gate` is the state of the gate guarding it, compared here. */
	settled(planned: boolean, gate?: GateState): void;
	/** A client-answered plan's status, or an answered model call. */
	client(status: "needs-model" | "answered" | "planned" | "abandoned"): void;
}

interface Drive {
	session: PlanningSession;
	/** Applies the event; a refusal is a divergence. False when the chart did not move. */
	apply(event: PlanningCommand): boolean;
	diverge(event: string, authority: string): void;
}

const STAGES: readonly PlanningState[] = ["uplift", "graph", "tot", "clarify", "distill", "ready"];

/** Orphans the nodes that never started and stops those that did; the chart then leaves `tot` itself. */
function loseNodes({ session, apply }: Drive): void {
	if (session.state() !== "tot") return;
	for (const nodeId of session.nodeIds()) {
		const state = session.nodeState(nodeId);
		if (state === "waiting") apply({ type: "NODE_ORPHANED", nodeId });
		else if (state === "thinking" || state === "needsModel")
			apply({ type: "NODE_STOPPED", nodeId });
	}
}

/** Takes the chart to `target`, walking the stages a host skipped or never reports. */
function advance(drive: Drive, target: PlanningState): void {
	const { session, apply } = drive;
	const goal = STAGES.indexOf(target);
	for (;;) {
		const state = session.state();
		const at = STAGES.indexOf(state);
		if (at < 0 || at >= goal) return;
		if (state === "tot") loseNodes(drive);
		else {
			if (session.needsModel()) apply({ type: "MODEL_ANSWERED" });
			if (state === "uplift") apply({ type: "UPLIFTED" });
			else if (state === "clarify") apply({ type: "CLARIFIED" });
			else if (state === "distill") apply({ type: "DISTILLED" });
			else if (apply({ type: "GRAPHED", nodes: [{ id: "plan" }] })) {
				// A plan with no graph of its own is one node, answered by the planner.
				apply({ type: "NODE_START", nodeId: "plan" });
				apply({ type: "NODE_DONE", nodeId: "plan", fallback: true });
			}
		}
		if (session.state() === state) return;
	}
}

/** Fails a session still planning or waiting to execute. */
function abandon(drive: Drive): void {
	loseNodes(drive);
	if (STAGES.includes(drive.session.state())) drive.apply({ type: "CANCEL" });
}

function follow(drive: Drive, event: ProgressEvent): void {
	const { session, apply } = drive;
	if (event.type === "graph") {
		advance(drive, "graph");
		apply({
			type: "GRAPHED",
			nodes: event.nodes.map(({ id, dependsOn }) => (dependsOn ? { id, dependsOn } : { id })),
		});
	} else if (event.type === "node") {
		const nodeId = event.id;
		const known = session.nodeState(nodeId);
		// A repaired node is reported again; its outcome stands.
		if (known === "done" || known === "stopped" || known === "orphaned") return;
		if (event.phase === "start") apply({ type: "NODE_START", nodeId });
		else {
			if (session.nodeState(nodeId) === "waiting") apply({ type: "NODE_START", nodeId });
			apply({ type: "NODE_DONE", nodeId, ...(event.fallback ? { fallback: true } : {}) });
		}
	} else if (event.type === "stage") {
		if (event.phase !== "end") return;
		if (event.stage === "uplift" && event.ok !== false) advance(drive, "graph");
		else if (event.stage === "think") advance(drive, "clarify");
		else if (event.stage === "clarify") advance(drive, "distill");
		else if (event.stage === "plan" && event.ok !== false) advance(drive, "ready");
	} else if (event.type === "end") {
		if (event.outcome === "planned") advance(drive, "ready");
		else abandon(drive);
	}
}

/** Events the chart follows; the others are display only and cost no restore. */
const FOLLOWED: Partial<Record<ProgressEvent["type"], true>> = {
	graph: true,
	node: true,
	stage: true,
	end: true,
};

function pruneActors(dir: string, now: number): void {
	try {
		const handle = opendirSync(dir);
		try {
			for (let scanned = 0; scanned < PRUNE_SCAN_LIMIT; scanned++) {
				const entry = handle.readSync();
				if (!entry) break;
				const path = join(dir, entry.name);
				if (now - statSync(path).mtimeMs > ACTOR_TTL_MS) unlinkSync(path);
			}
		} finally {
			handle.closeSync();
		}
	} catch {
		// reason: no directory yet, or a sibling removed an entry first; a later observer prunes again
	}
}

/** Appends the lines unless the file is full or cannot be written; returns how many were left out. */
function appendLines(path: string, lines: readonly object[]): number {
	if (lines.length === 0) return 0;
	try {
		let size = 0;
		try {
			size = statSync(path).size;
		} catch {
			// reason: the file does not exist yet
		}
		if (size >= MAX_LOG_BYTES) return lines.length;
		appendFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
			mode: 0o600,
		});
		return 0;
	} catch {
		return lines.length;
	}
}

/** The observer of one planning actor, or undefined while the flag is off. */
export function planningShadow(options: {
	env: Record<string, string | undefined>;
	stateDir: string;
	actorId: string;
	now?: () => number;
}): PlanningShadow | undefined {
	if (options.env.ULTRATHINK_STATECHART !== "shadow") return undefined;
	const { actorId } = options;
	const now = options.now ?? Date.now;
	const dir = join(options.stateDir, "statechart");
	// Loaded only while the flag is on, so that off neither needs nor loads XState.
	const { createPlanningSession } =
		require("./planning-driver.ts") as typeof import("./planning-driver.ts");
	const name = createHash("sha256").update(actorId).digest("hex").slice(0, 32);
	const snapshotFile = join(dir, `${name}.json`);
	pruneActors(dir, now());

	const read = (): ActorSnapshot | undefined => {
		try {
			return JSON.parse(readFileSync(snapshotFile, "utf8")) as ActorSnapshot;
		} catch {
			return undefined;
		}
	};

	const run = (step: (drive: Drive) => void): void => {
		try {
			const at = now();
			const stored = read();
			const transitions: ActorTransition[] = [];
			const divergences: Divergence[] = [];
			let session: PlanningSession | undefined;
			if (stored) {
				try {
					session = createPlanningSession({
						restore: stored.snapshot,
						idleMs: at - Date.parse(stored.updated_at),
					});
				} catch (error) {
					divergences.push({
						actor_id: actorId,
						event: "RESTORE",
						authority: "stored snapshot",
						chart: error instanceof Error ? error.message : "refused",
					});
				}
			}
			const actor = session ?? createPlanningSession();
			let seq = stored?.seq ?? 0;
			const position = (nodeId?: string): Position => {
				const node = nodeId === undefined ? undefined : actor.nodeState(nodeId);
				return {
					state: actor.state(),
					claim: actor.claim(),
					bar: actor.bar(),
					...(node === undefined ? {} : { node }),
				};
			};
			const diverge = (event: string, authority: string): void => {
				divergences.push({
					actor_id: actorId,
					event,
					authority,
					chart: `${actor.state()} claim=${actor.claim()} bar=${actor.bar()}`,
				});
			};
			const apply = (event: PlanningCommand): boolean => {
				const nodeId = "nodeId" in event ? event.nodeId : undefined;
				const from = position(nodeId);
				if (actor.send(String(seq + 1), event) !== "applied") {
					diverge(event.type, nodeId === undefined ? "applied" : `applied to ${nodeId}`);
					return false;
				}
				seq++;
				transitions.push({
					actor_id: actorId,
					seq,
					at: new Date(at).toISOString(),
					event: event.type,
					from,
					to: position(nodeId),
				});
				return true;
			};
			// The one move a restore makes by itself: the watchdog of a session idle for its whole window.
			if (session && stored && stored.position.state !== session.state())
				transitions.push({
					actor_id: actorId,
					seq: ++seq,
					at: new Date(at).toISOString(),
					event: "EXPIRE",
					from: stored.position,
					to: position(),
				});
			try {
				step({ session: actor, apply, diverge });
				if (transitions.length === 0 && divergences.length === 0) return;
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				const dropped =
					(stored?.dropped ?? 0) +
					appendLines(join(dir, `${name}.transitions.jsonl`), transitions) +
					appendLines(join(dir, "divergences.jsonl"), divergences);
				const next: ActorSnapshot = {
					actor_id: actorId,
					machine: MACHINE,
					version: VERSION,
					snapshot: actor.persist(),
					position: position(),
					updated_at: new Date(at).toISOString(),
					seq,
					dropped,
				};
				writeFileAtomic(snapshotFile, JSON.stringify(next));
			} finally {
				actor.stop();
			}
		} catch {
			// reason: a shadow never affects its caller; an unrecorded step only weakens the comparison
		}
	};

	return {
		progress(event) {
			if (FOLLOWED[event.type]) run((drive) => follow(drive, event));
		},
		claim: (step) => run((drive) => drive.apply({ type: step })),
		bar: (step) => run((drive) => drive.apply({ type: step })),
		settled(planned, gate) {
			run((drive) => {
				if (planned) advance(drive, "ready");
				else abandon(drive);
				if (gate === undefined) return;
				const state = drive.session.state();
				const agrees =
					state === "failed"
						? gate === "failed_or_cancelled"
						: state === "ready" && (gate === "ready" || gate === "plan_validated");
				if (!agrees) drive.diverge("SETTLED", gate);
			});
		},
		client(status) {
			run((drive) => {
				const { session, apply } = drive;
				if (status === "planned") advance(drive, "ready");
				else if (status === "abandoned") abandon(drive);
				else if (status === "answered") {
					if (session.needsModel()) apply({ type: "MODEL_ANSWERED" });
				} else if (
					!session.needsModel() &&
					STAGES.indexOf(session.state()) < STAGES.indexOf("ready")
				)
					apply({ type: "NEEDS_MODEL" });
			});
		},
	};
}
