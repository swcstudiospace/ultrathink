// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Ultrathink-owned (not vendored). XState stays inside this folder (ADR 0028).
/**
 * The actors that work a run (ADR-0029): one graph actor, a child actor per node, and an invoked promise actor for
 * the node's work. They decide what starts and when the run is over. They hold no phase of their own: every move goes
 * through {@link RunPorts}, which writes the kernel event first. XState runs a transition's actions before it replaces
 * the snapshot, so when a write throws the actor has not moved, the work has not started, and the run ends with that
 * error. Snapshots are never stored; a new process builds these actors again from the log.
 */
import {
	assign,
	createActor,
	enqueueActions,
	fromPromise,
	sendParent,
	setup,
	toPromise,
} from "./xstate/xstate.esm.js";

export interface GraphNode {
	readonly id: string;
	readonly needs: readonly string[];
	/** Where the log left the node: `ready` has work to do, `parked` waits for something outside this run. */
	readonly state: "ready" | "landed" | "parked";
}

/** What the actors ask of the host. Every method but `work` returns once its events are durable, or throws. */
export interface RunPorts {
	/** Does the node's work and resolves when its result is recorded. */
	work(node: string, signal: AbortSignal): Promise<void>;
	recordStart(node: string): void;
	recordLanded(node: string): void;
	recordFailed(node: string, error: unknown): void;
	recordInterrupted(node: string): void;
	/** Declares the nodes that follow from a landed node's result and returns them. */
	expand(node: string): readonly GraphNode[];
}

interface NodeInput {
	node: string;
	ports: RunPorts;
}

type NodeReport = { type: "LANDED"; node: string } | { type: "PARKED"; node: string };

const nodeMachine = setup({
	types: {
		input: {} as NodeInput,
		context: {} as NodeInput,
		events: {} as { type: "START" } | { type: "STOP" },
	},
	actors: {
		work: fromPromise<void, NodeInput>(({ input, signal }) => input.ports.work(input.node, signal)),
	},
	actions: {
		recordStart: ({ context }) => context.ports.recordStart(context.node),
		recordLanded: ({ context }) => context.ports.recordLanded(context.node),
		recordInterrupted: ({ context }) => context.ports.recordInterrupted(context.node),
		recordFailed: ({ context }, { error }: { error: unknown }) =>
			context.ports.recordFailed(context.node, error),
		report: sendParent(
			({ context }, { type }: { type: NodeReport["type"] }): NodeReport => ({
				type,
				node: context.node,
			}),
		),
	},
}).createMachine({
	id: "continuum-node-run",
	context: ({ input }) => input,
	initial: "ready",
	states: {
		ready: { on: { START: { target: "working", actions: "recordStart" } } },
		working: {
			// Leaving this state aborts the signal the work was given.
			invoke: {
				src: "work",
				input: ({ context }) => context,
				onDone: {
					target: "over",
					actions: ["recordLanded", { type: "report", params: { type: "LANDED" } }],
				},
				onError: {
					target: "over",
					actions: [
						{ type: "recordFailed", params: ({ event }) => ({ error: event.error }) },
						{ type: "report", params: { type: "PARKED" } },
					],
				},
			},
			on: {
				STOP: {
					target: "over",
					actions: ["recordInterrupted", { type: "report", params: { type: "PARKED" } }],
				},
			},
		},
		over: { type: "final" },
	},
});

interface TrackedNode {
	readonly needs: readonly string[];
	readonly state: GraphNode["state"] | "working";
}

interface GraphInput {
	nodes: readonly GraphNode[];
	ports: RunPorts;
	/** Most nodes working at once. */
	concurrency: number;
	/** Start nothing, for a run that was cancelled before it began. */
	stopping: boolean;
}

interface GraphContext extends Omit<GraphInput, "nodes"> {
	first: readonly GraphNode[];
	nodes: ReadonlyMap<string, TrackedNode>;
}

const childId = (node: string): string => `node:${node}`;

function working(nodes: ReadonlyMap<string, TrackedNode>): string[] {
	return [...nodes].filter(([, node]) => node.state === "working").map(([id]) => id);
}

const graphMachine = setup({
	types: {
		input: {} as GraphInput,
		context: {} as GraphContext,
		events: {} as NodeReport | { type: "STOP" },
	},
	actors: { node: nodeMachine },
	actions: {
		/** Takes in `added`, then starts every node whose needs have landed, up to the limit. */
		advance: enqueueActions(
			(
				{ context, enqueue },
				{ settled, added }: { settled?: NodeReport; added: readonly GraphNode[] },
			) => {
				const nodes = new Map(context.nodes);
				if (settled) {
					const { needs } = nodes.get(settled.node) as TrackedNode;
					const state = settled.type === "LANDED" ? "landed" : "parked";
					nodes.set(settled.node, { needs, state });
				}
				for (const { id, needs, state } of added) {
					nodes.set(id, { needs, state });
					if (state === "ready") {
						const input = { node: id, ports: context.ports };
						enqueue.spawnChild("node", { id: childId(id), input });
					}
				}
				let free = context.stopping ? 0 : context.concurrency - working(nodes).length;
				for (const [id, { needs, state }] of nodes) {
					if (free <= 0) break;
					if (state !== "ready") continue;
					if (!needs.every((need) => nodes.get(need)?.state === "landed")) continue;
					nodes.set(id, { needs, state: "working" });
					enqueue.sendTo(childId(id), { type: "START" });
					free--;
				}
				enqueue.assign({ nodes });
			},
		),
		stopWorking: enqueueActions(({ context, enqueue }) => {
			for (const id of working(context.nodes)) enqueue.sendTo(childId(id), { type: "STOP" });
		}),
	},
	guards: {
		nothingWorking: ({ context }) => working(context.nodes).length === 0,
	},
}).createMachine({
	id: "continuum-graph-run",
	context: ({ input: { nodes, ports, concurrency, stopping } }) => ({
		first: nodes,
		nodes: new Map(),
		ports,
		concurrency,
		stopping,
	}),
	entry: { type: "advance", params: ({ context }) => ({ added: context.first }) },
	initial: "running",
	states: {
		running: {
			always: { guard: "nothingWorking", target: "over" },
			on: {
				LANDED: {
					actions: {
						type: "advance",
						params: ({ context, event }) => ({
							settled: event,
							added: context.ports.expand(event.node),
						}),
					},
				},
				PARKED: {
					actions: { type: "advance", params: ({ event }) => ({ settled: event, added: [] }) },
				},
				STOP: { actions: [assign({ stopping: true }), "stopWorking"] },
			},
		},
		over: { type: "final" },
	},
});

/** Runs the actors until nothing is working and nothing can start. Rejects when an event could not be recorded. */
export function runGraphActors(
	input: Omit<GraphInput, "stopping">,
	signal?: AbortSignal,
): Promise<void> {
	const actor = createActor(graphMachine, {
		input: { ...input, stopping: signal?.aborted ?? false },
	});
	const over = toPromise(actor);
	const stop = (): void => actor.send({ type: "STOP" });
	signal?.addEventListener("abort", stop, { once: true });
	actor.start();
	return over.then(() => undefined).finally(() => signal?.removeEventListener("abort", stop));
}
