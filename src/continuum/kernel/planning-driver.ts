// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Ultrathink-owned (not vendored). XState stays inside this folder (ADR 0028).
/**
 * The host driver over the planning-session chart: idempotent events keyed by id, a JSON-safe snapshot to persist,
 * and restore. Hosts call this instead of XState.
 */
import {
	type ActorOptions,
	type ActorRefFrom,
	type AnyActorLogic,
	createActor,
	type Snapshot,
} from "./xstate/xstate.esm.js";
import {
	BAR_STATES,
	type BarState,
	CLAIM_STATES,
	type ClaimState,
	isRunnableGraph,
	PLANNING_LIMITS,
	PLANNING_MACHINE_VERSION,
	type PlanningCommand,
	type PlanningState,
	type planningNodeMachine,
	planningSessionMachine,
} from "./planning-session.machine.ts";

/** XState does not export its clock interface; this is the shape `createActor` accepts. */
type Clock = NonNullable<ActorOptions<AnyActorLogic>["clock"]>;

/** Same default window as the CompletionGate watchdog: 30 minutes. 0 disables. */
const DEFAULT_INACTIVITY_MS = 30 * 60_000;
/** The longest delay a platform timer accepts; a longer window is clamped to it. */
const MAX_TIMER_MS = 2_147_483_647;

export interface PersistedPlanningSession {
	version: string;
	snapshot: Snapshot<unknown>;
	/** Ids of the applied events still remembered, oldest first. */
	applied: string[];
	/** Ids of the applied events that a replan makes acceptable again; never forgotten. */
	kept: string[];
}

type NodeState = "waiting" | "thinking" | "needsModel" | "done" | "stopped" | "orphaned";

export interface PlanningSession {
	state(): PlanningState;
	claim(): ClaimState;
	bar(): BarState;
	/** True when the current stage, or any graph node, waits on a model answer. */
	needsModel(): boolean;
	/** The graph's node ids; empty before the graph. */
	nodeIds(): readonly string[];
	/** Undefined for a node the graph does not hold. */
	nodeState(nodeId: string): NodeState | undefined;
	degradedNodes(): readonly string[];
	/**
	 * Applies the event once. `duplicate`: this id was already applied. `refused`: the chart does not take the event
	 * now; nothing changes and the id stays unused.
	 */
	send(id: string, event: PlanningCommand): "applied" | "duplicate" | "refused";
	persist(): PersistedPlanningSession;
	/** Stops the actors and their timers. */
	stop(): void;
}

/** Applied event ids remembered; an older redelivery is judged by the chart again. */
const APPLIED_LIMIT = 1024;
/** The events of the replan loop: a forgotten one would be accepted again in a later cycle. */
const LOOP_EVENTS: ReadonlySet<PlanningCommand["type"]> = new Set([
	"DISTILLED",
	"EXECUTE",
	"VALIDATE",
	"INCOMPLETE",
	"REPLAN",
]);
/** Remembered loop ids after which REPLAN is refused, which bounds how far they can grow. */
const KEPT_LIMIT = 1024;
/** What one last cycle can still add once REPLAN is refused. */
const KEPT_TAIL = 4;

/**
 * A new session, or a restored one: a restore keeps its persisted window, so no `inactivityMs` can be given with it.
 * A stored value must be one the chart could have written, within its bounds. That catches corruption, not forgery:
 * it carries no signature, so whoever can write it controls the session, as with the gate's own state.
 * `idleMs` is how long the stored session saw no event: a whole window of it fails a session still being planned.
 */
type PlanningSessionOptions = { clock?: Clock } & (
	| { inactivityMs?: number; restore?: never; idleMs?: never }
	| { restore: PersistedPlanningSession; inactivityMs?: never; idleMs?: number }
);

type NodeRef = ActorRefFrom<typeof planningNodeMachine>;

/** Stages with `running` and `needsModel` children; `tot` is the one stage without. */
const MODEL_STAGES: ReadonlySet<string> = new Set(["uplift", "graph", "clarify", "distill"]);
const AFTER_PLANNING: ReadonlySet<string> = new Set([
	"ready",
	"executing",
	"validating",
	"partialFailure",
	"complete",
	"failed",
]);
const NODE_STATES: ReadonlySet<unknown> = new Set([
	"waiting",
	"thinking",
	"needsModel",
	"done",
	"stopped",
	"orphaned",
]);
const FINAL_NODE_STATES: ReadonlySet<unknown> = new Set(["done", "stopped", "orphaned"]);
const CLAIMS: ReadonlySet<unknown> = new Set(CLAIM_STATES);
const BARS: ReadonlySet<unknown> = new Set(BAR_STATES);

/** The value of the chart's three parallel regions. */
interface ChartValue {
	lifecycle: string | { planning: { stage: string | Record<string, string> } };
	claim: ClaimState;
	bar: BarState;
}

function malformed(): never {
	throw new Error("planning snapshot is malformed");
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) malformed();
	return value as Record<string, unknown>;
}

function strings(value: unknown, max: number): string[] {
	if (!Array.isArray(value) || value.length > max) malformed();
	for (const item of value) if (typeof item !== "string") malformed();
	return value as string[];
}

/** The lifecycle state a stored state value names. */
function storedState(stored: unknown): PlanningState {
	const { lifecycle: value, claim, bar, ...others } = record(stored);
	if (!CLAIMS.has(claim) || !BARS.has(bar) || Object.keys(others).length > 0) malformed();
	if (typeof value === "string") {
		if (!AFTER_PLANNING.has(value)) malformed();
		return value as PlanningState;
	}
	const { planning, ...outer } = record(value);
	const { stage, watchdog, ...regions } = record(planning);
	if (watchdog !== "armed" || Object.keys(outer).length + Object.keys(regions).length > 0)
		malformed();
	if (stage === "tot") return "tot";
	const [entry, ...rest] = Object.entries(record(stage));
	if (!entry || rest.length > 0 || !MODEL_STAGES.has(entry[0])) malformed();
	if (entry[1] !== "running" && entry[1] !== "needsModel") malformed();
	return entry[0] as PlanningState;
}

/**
 * Rebuilds the XState snapshot from the stored one, taking only what the chart could have written: XState restores a
 * snapshot as given, without running a single guard.
 */
function restoreStored(stored: PersistedPlanningSession) {
	if (stored.version !== PLANNING_MACHINE_VERSION) {
		throw new Error(`planning snapshot version ${stored.version} is not supported`);
	}
	const { status, value, context, children } = record(stored.snapshot);
	const state = storedState(value);
	// The claim and bar regions have no final state, so the root never finishes.
	if (status !== "active") malformed();

	const { inactivityMs, nodes, settled, degraded, stopped, orphaned, evidence } = record(context);
	if (typeof inactivityMs !== "number" || !(inactivityMs >= 0 && inactivityMs <= MAX_TIMER_MS))
		malformed();

	const graph = new Map(
		Object.entries(record(nodes)).map(([id, dependsOn]) => [
			id,
			strings(dependsOn, PLANNING_LIMITS.dependsOn),
		]),
	);
	const graphed = graph.size > 0;
	if (graphed && !isRunnableGraph(Array.from(graph, ([id, dependsOn]) => ({ id, dependsOn }))))
		malformed();
	if (state !== "failed" && graphed === (state === "uplift" || state === "graph")) malformed();

	const settledIds = strings(settled, graph.size);
	const done = new Set(settledIds);
	const fallbacks = strings(degraded, done.size);
	const fellBack = new Set(fallbacks);
	const dependenciesDone = (id: string) => graph.get(id)?.every((dep) => done.has(dep)) === true;
	if (done.size !== settledIds.length || fellBack.size !== fallbacks.length) malformed();
	const stoppedIds = new Set(strings(stopped, done.size));
	const orphanedIds = new Set(strings(orphaned, done.size));
	const lost = (id: string) => stoppedIds.has(id) || orphanedIds.has(id);
	// A lost node may never have started, so its dependencies need not have settled.
	for (const id of done) if (!lost(id) && !dependenciesDone(id)) malformed();
	for (const id of fellBack) if (!done.has(id) || lost(id)) malformed();
	for (const id of stoppedIds) if (!done.has(id) || orphanedIds.has(id)) malformed();
	for (const id of orphanedIds) if (!done.has(id)) malformed();
	// Every node has settled once the stage after `tot` is reached, and not before.
	if (graphed && state !== "failed" && (done.size === graph.size) === (state === "tot"))
		malformed();

	if (state === "complete") {
		if (
			typeof evidence !== "string" ||
			evidence.trim() === "" ||
			evidence.length > PLANNING_LIMITS.evidence
		)
			malformed();
	} else if (evidence !== undefined) malformed();

	// Node actors live exactly as long as `tot`.
	const storedNodes = record(children);
	if (Object.keys(storedNodes).length !== (state === "tot" ? graph.size : 0)) malformed();
	const actors = Object.fromEntries(
		(state === "tot" ? Array.from(graph.keys()) : []).map((id) => {
			const snapshot = record(record(storedNodes[`node:${id}`]).snapshot);
			const nodeState = snapshot.value;
			const { nodeId, fallback } = record(snapshot.context);
			if (
				!NODE_STATES.has(nodeState) ||
				snapshot.status !== (FINAL_NODE_STATES.has(nodeState) ? "done" : "active") ||
				nodeId !== id ||
				FINAL_NODE_STATES.has(nodeState) !== done.has(id) ||
				(nodeState === "stopped") !== stoppedIds.has(id) ||
				(nodeState === "orphaned") !== orphanedIds.has(id) ||
				fallback !== fellBack.has(id) ||
				((nodeState === "thinking" || nodeState === "needsModel" || nodeState === "done") &&
					!dependenciesDone(id))
			)
				malformed();
			return [
				`node:${id}`,
				{
					src: "node",
					snapshot: {
						status: snapshot.status,
						value: nodeState,
						context: { nodeId, fallback },
						children: {},
						historyValue: {},
					},
				},
			];
		}),
	);

	const snapshot = {
		status,
		value: structuredClone(value),
		context: {
			inactivityMs,
			nodes: Object.fromEntries(Array.from(graph, ([id, deps]) => [id, [...deps]])),
			settled: [...done],
			degraded: [...fallbacks],
			stopped: [...stoppedIds],
			orphaned: [...orphanedIds],
			...(evidence === undefined ? {} : { evidence }),
		},
		children: actors,
		historyValue: {},
	};
	return {
		snapshot: snapshot as unknown as Snapshot<unknown>,
		applied: strings(stored.applied, APPLIED_LIMIT),
		kept: strings(stored.kept, KEPT_LIMIT + KEPT_TAIL),
	};
}

export function createPlanningSession(options: PlanningSessionOptions = {}): PlanningSession {
	const { clock, inactivityMs = DEFAULT_INACTIVITY_MS } = options;
	if (!(inactivityMs >= 0)) {
		throw new RangeError(`inactivityMs must be 0 or positive, not ${inactivityMs}`);
	}
	const restore = options.restore ? restoreStored(options.restore) : undefined;
	const actor = createActor(planningSessionMachine, {
		input: { inactivityMs: Math.min(inactivityMs, MAX_TIMER_MS) },
		...(clock ? { clock } : {}),
		...(restore ? { snapshot: restore.snapshot } : {}),
	}).start();
	/** A finished actor takes no events. */
	const touch = (): void => {
		if (actor.getSnapshot().status === "active") actor.send({ type: "TOUCH" });
	};
	// Restored delayed transitions are not scheduled again; TOUCH re-arms the watchdog.
	if (restore) {
		const { inactivityMs: watched } = actor.getSnapshot().context;
		if (watched > 0 && (options.idleMs ?? 0) >= watched) actor.send({ type: "EXPIRE" });
		else touch();
	}
	/** Insertion-ordered, so the oldest id is dropped first. */
	const applied = new Set(restore?.applied);
	const kept = new Set(restore?.kept);

	const node = (nodeId: string): NodeRef | undefined =>
		(actor.getSnapshot().children as Record<string, NodeRef | undefined>)[`node:${nodeId}`];

	const regions = (): ChartValue => actor.getSnapshot().value as ChartValue;

	const state = (): PlanningState => {
		const value = regions().lifecycle;
		if (typeof value === "string") return value as PlanningState;
		const { stage } = value.planning;
		return (typeof stage === "string" ? stage : Object.keys(stage)[0]) as PlanningState;
	};

	const nodeState = (nodeId: string): NodeState | undefined => {
		const { context } = actor.getSnapshot();
		if (context.stopped.includes(nodeId)) return "stopped";
		if (context.orphaned.includes(nodeId)) return "orphaned";
		if (context.settled.includes(nodeId)) return "done";
		return node(nodeId)?.getSnapshot().value as NodeState | undefined;
	};

	return {
		state,
		claim: () => regions().claim,
		bar: () => regions().bar,
		nodeState,
		needsModel() {
			const snapshot = actor.getSnapshot();
			const value = regions().lifecycle;
			if (typeof value === "string") return false;
			const { stage } = value.planning;
			if (typeof stage === "string")
				return (
					stage === "tot" &&
					Object.keys(snapshot.context.nodes).some((id) => nodeState(id) === "needsModel")
				);
			return Object.values(stage)[0] === "needsModel";
		},
		nodeIds: () => Object.keys(actor.getSnapshot().context.nodes),
		degradedNodes: () => [...actor.getSnapshot().context.degraded],
		send(id, event) {
			if (applied.has(id) || kept.has(id)) return "duplicate";
			if (event.type === "REPLAN" && kept.size >= KEPT_LIMIT) return "refused";
			// `can` and `send` run on one thread with nothing between them, so the answer cannot go stale.
			if (!actor.getSnapshot().can(event)) return "refused";
			if ("nodeId" in event && node(event.nodeId)?.getSnapshot().can(event) !== true)
				return "refused";
			actor.send(event);
			touch();
			if (LOOP_EVENTS.has(event.type)) kept.add(id);
			else {
				applied.add(id);
				if (applied.size > APPLIED_LIMIT) applied.delete(applied.values().next().value as string);
			}
			return "applied";
		},
		persist: () => ({
			version: PLANNING_MACHINE_VERSION,
			// XState hands out the live context objects; a caller must not be able to edit the session through them.
			snapshot: structuredClone(actor.getPersistedSnapshot()),
			applied: [...applied],
			kept: [...kept],
		}),
		stop() {
			actor.stop();
		},
	};
}
