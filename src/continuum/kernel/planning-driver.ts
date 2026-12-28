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
} from "xstate";
import {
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

interface PersistedPlanningSession {
	version: string;
	snapshot: Snapshot<unknown>;
	/** Ids of the events already applied. */
	applied: string[];
}

type NodeState = "waiting" | "thinking" | "needsModel" | "done";

export interface PlanningSession {
	state(): PlanningState;
	/** True when the current stage, or any graph node, waits on a model answer. */
	needsModel(): boolean;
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

interface PlanningSessionOptions {
	/** Ignored on restore: the persisted window stands. */
	inactivityMs?: number;
	clock?: Clock;
	/** A value from `persist()`. The watchdog window restarts in full on restore. */
	restore?: PersistedPlanningSession;
}

type NodeRef = ActorRefFrom<typeof planningNodeMachine>;

export function createPlanningSession(options: PlanningSessionOptions = {}): PlanningSession {
	const { restore, clock } = options;
	if (restore && restore.version !== PLANNING_MACHINE_VERSION) {
		throw new Error(`planning snapshot version ${restore.version} is not supported`);
	}
	const actor = createActor(planningSessionMachine, {
		input: {
			inactivityMs: Math.min(options.inactivityMs ?? DEFAULT_INACTIVITY_MS, MAX_TIMER_MS),
		},
		...(clock ? { clock } : {}),
		...(restore ? { snapshot: restore.snapshot } : {}),
	}).start();
	/** A finished actor takes no events. */
	const touch = (): void => {
		if (actor.getSnapshot().status === "active") actor.send({ type: "TOUCH" });
	};
	// Restored delayed transitions are not scheduled again; TOUCH re-arms the watchdog.
	if (restore) touch();
	const applied = new Set(restore?.applied);

	const node = (nodeId: string): NodeRef | undefined =>
		(actor.getSnapshot().children as Record<string, NodeRef | undefined>)[`node:${nodeId}`];

	const state = (): PlanningState => {
		const value = actor.getSnapshot().value;
		if (typeof value === "string") return value as PlanningState;
		const stage = (value as { planning: { stage: string | Record<string, string> } }).planning
			.stage;
		return (typeof stage === "string" ? stage : Object.keys(stage)[0]) as PlanningState;
	};

	const nodeState = (nodeId: string): NodeState | undefined => {
		const { context } = actor.getSnapshot();
		if (context.settled.includes(nodeId)) return "done";
		return node(nodeId)?.getSnapshot().value as NodeState | undefined;
	};

	return {
		state,
		nodeState,
		needsModel() {
			const snapshot = actor.getSnapshot();
			const value = snapshot.value;
			if (typeof value === "string") return false;
			if (state() === "tot")
				return Object.keys(snapshot.context.nodes).some((id) => nodeState(id) === "needsModel");
			return JSON.stringify(value).includes('"needsModel"');
		},
		degradedNodes: () => actor.getSnapshot().context.degraded,
		send(id, event) {
			if (applied.has(id)) return "duplicate";
			if (!actor.getSnapshot().can(event)) return "refused";
			if ("nodeId" in event && node(event.nodeId)?.getSnapshot().can(event) !== true)
				return "refused";
			actor.send(event);
			touch();
			applied.add(id);
			return "applied";
		},
		persist: () => ({
			version: PLANNING_MACHINE_VERSION,
			snapshot: actor.getPersistedSnapshot(),
			applied: [...applied],
		}),
		stop() {
			actor.stop();
		},
	};
}
