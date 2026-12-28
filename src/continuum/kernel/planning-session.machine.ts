// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Ultrathink-owned (not vendored from the estate kernel). XState stays inside this folder (ADR 0028).
/**
 * planning-session.machine.ts - the lifecycle of one planning session.
 *
 * `planning` is parallel: the `stage` region walks uplift -> graph -> tot -> clarify -> distill, and the `watchdog`
 * region is one delayed transition that every TOUCH restarts. Model-bound stages have `running` and `needsModel`
 * child states. Entering `tot` spawns one actor per graph node; the stage advances when all of them have settled.
 *
 * After `ready` the chart follows the CompletionGate edges (see `GATE_PROJECTION`); the conformance test holds the two
 * together. Conformance only: the gate and the session journal stay the authority.
 */
import { assign, sendParent, sendTo, setup } from "xstate";
import type { GateState } from "../../host/completion-gate.ts";

export const PLANNING_MACHINE_VERSION = "1.0.0";

export type PlanningState =
	| "uplift"
	| "graph"
	| "tot"
	| "clarify"
	| "distill"
	| "ready"
	| "executing"
	| "validating"
	| "partialFailure"
	| "complete"
	| "failed";

/**
 * The CompletionGate state each chart state stands for. `distill` is the plan candidate being prepared, so
 * `distill -> ready` is the gate's `waiting_for_plan -> plan_validated -> ready`, the same hops `submitPlan` takes.
 */
export const GATE_PROJECTION: Readonly<Record<PlanningState, GateState>> = {
	uplift: "generating",
	graph: "generating",
	tot: "generating",
	clarify: "generating",
	distill: "waiting_for_plan",
	ready: "ready",
	executing: "executing",
	validating: "validating",
	partialFailure: "partial_failure",
	complete: "complete",
	failed: "failed_or_cancelled",
};

interface GraphNodeInput {
	id: string;
	dependsOn?: readonly string[];
}

type NodeEvent =
	| { type: "NODE_START"; nodeId: string }
	| { type: "NODE_NEEDS_MODEL"; nodeId: string }
	| { type: "NODE_MODEL_ANSWERED"; nodeId: string }
	| { type: "NODE_DONE"; nodeId: string; fallback?: boolean };

/** What a host may send. */
export type PlanningCommand =
	| NodeEvent
	| { type: "NEEDS_MODEL" }
	| { type: "MODEL_ANSWERED" }
	| { type: "UPLIFTED" }
	| { type: "GRAPHED"; nodes: readonly GraphNodeInput[] }
	| { type: "CLARIFIED" }
	| { type: "DISTILLED" }
	| { type: "EXECUTE" }
	| { type: "VALIDATE" }
	| { type: "PASS"; evidence: string }
	| { type: "INCOMPLETE" }
	| { type: "REPLAN" }
	| { type: "CANCEL" };

type PlanningEvent =
	| PlanningCommand
	/** Restarts the watchdog. Sent by the driver after each accepted command and after a restore. */
	| { type: "TOUCH" }
	/** Sent by a node actor when it reaches `done`. */
	| { type: "NODE_SETTLED"; nodeId: string; fallback: boolean };

interface PlanningContext {
	inactivityMs: number;
	/** Graph node id -> ids it depends on. */
	nodes: Record<string, readonly string[]>;
	settled: string[];
	/** Settled nodes that used a fallback answer. */
	degraded: string[];
	evidence?: string;
}

export const planningNodeMachine = setup({
	types: {
		context: {} as { nodeId: string; fallback: boolean },
		events: {} as NodeEvent,
		input: {} as { nodeId: string },
	},
	actions: {
		recordDone: assign({
			fallback: ({ event }) => event.type === "NODE_DONE" && event.fallback === true,
		}),
	},
}).createMachine({
	id: "planning-node",
	context: ({ input }) => ({ nodeId: input.nodeId, fallback: false }),
	initial: "waiting",
	on: { NODE_DONE: { target: ".done", actions: "recordDone" } },
	states: {
		waiting: { on: { NODE_START: { target: "thinking" } } },
		thinking: { on: { NODE_NEEDS_MODEL: { target: "needsModel" } } },
		needsModel: { on: { NODE_MODEL_ANSWERED: { target: "thinking" } } },
		done: {
			type: "final",
			entry: sendParent(({ context }) => ({
				type: "NODE_SETTLED",
				nodeId: context.nodeId,
				fallback: context.fallback,
			})),
		},
	},
});

export const planningSessionMachine = setup({
	types: {
		context: {} as PlanningContext,
		events: {} as PlanningEvent,
		input: {} as { inactivityMs: number },
	},
	actors: { node: planningNodeMachine },
	delays: { inactivity: ({ context }) => context.inactivityMs },
	guards: {
		watched: ({ context }) => context.inactivityMs > 0,
		validGraph: ({ event }) => {
			if (event.type !== "GRAPHED") return false;
			const ids = new Set(event.nodes.map((node) => node.id));
			return (
				ids.size === event.nodes.length &&
				event.nodes.every((node) => (node.dependsOn ?? []).every((id) => ids.has(id)))
			);
		},
		dependenciesSettled: ({ context, event }) =>
			event.type === "NODE_START" &&
			context.nodes[event.nodeId]?.every((id) => context.settled.includes(id)) === true,
		allSettled: ({ context }) => context.settled.length === Object.keys(context.nodes).length,
		hasEvidence: ({ event }) => event.type === "PASS" && event.evidence.trim() !== "",
	},
	actions: {
		spawnNodes: assign(({ event, spawn }) => {
			if (event.type !== "GRAPHED") return {};
			for (const node of event.nodes)
				spawn("node", { id: `node:${node.id}`, input: { nodeId: node.id } });
			return {
				nodes: Object.fromEntries(event.nodes.map((node) => [node.id, node.dependsOn ?? []])),
				settled: [],
				degraded: [],
			};
		}),
		forwardToNode: sendTo(
			({ event }) => `node:${(event as NodeEvent).nodeId}`,
			({ event }) => event as NodeEvent,
		),
		recordSettled: assign(({ context, event }) =>
			event.type === "NODE_SETTLED"
				? {
						settled: [...context.settled, event.nodeId],
						degraded: event.fallback ? [...context.degraded, event.nodeId] : context.degraded,
					}
				: {},
		),
		recordEvidence: assign(({ event }) =>
			event.type === "PASS" ? { evidence: event.evidence } : {},
		),
	},
}).createMachine({
	id: "planning-session",
	context: ({ input }) => ({
		inactivityMs: input.inactivityMs,
		nodes: {},
		settled: [],
		degraded: [],
	}),
	initial: "planning",
	states: {
		planning: {
			type: "parallel",
			on: { CANCEL: { target: "failed" } },
			states: {
				stage: {
					initial: "uplift",
					states: {
						uplift: {
							initial: "running",
							states: {
								running: {
									on: {
										NEEDS_MODEL: { target: "needsModel" },
										UPLIFTED: { target: "#planning-session.planning.stage.graph" },
									},
								},
								needsModel: { on: { MODEL_ANSWERED: { target: "running" } } },
							},
						},
						graph: {
							initial: "running",
							states: {
								running: {
									on: {
										NEEDS_MODEL: { target: "needsModel" },
										GRAPHED: {
											target: "#planning-session.planning.stage.tot",
											guard: "validGraph",
											actions: "spawnNodes",
										},
									},
								},
								needsModel: { on: { MODEL_ANSWERED: { target: "running" } } },
							},
						},
						tot: {
							always: { target: "clarify", guard: "allSettled" },
							on: {
								NODE_START: { guard: "dependenciesSettled", actions: "forwardToNode" },
								NODE_NEEDS_MODEL: { actions: "forwardToNode" },
								NODE_MODEL_ANSWERED: { actions: "forwardToNode" },
								NODE_DONE: { actions: "forwardToNode" },
								NODE_SETTLED: { actions: "recordSettled" },
							},
						},
						clarify: {
							initial: "running",
							states: {
								running: {
									on: {
										NEEDS_MODEL: { target: "needsModel" },
										CLARIFIED: { target: "#planning-session.planning.stage.distill" },
									},
								},
								needsModel: { on: { MODEL_ANSWERED: { target: "running" } } },
							},
						},
						distill: {
							initial: "running",
							states: {
								running: {
									on: {
										NEEDS_MODEL: { target: "needsModel" },
										DISTILLED: { target: "#planning-session.ready" },
									},
								},
								needsModel: { on: { MODEL_ANSWERED: { target: "running" } } },
							},
						},
					},
				},
				watchdog: {
					initial: "armed",
					on: { TOUCH: { target: ".armed", reenter: true } },
					states: {
						armed: {
							after: {
								inactivity: { target: "#planning-session.failed", guard: "watched" },
							},
						},
					},
				},
			},
		},
		ready: {
			on: {
				EXECUTE: { target: "executing" },
				REPLAN: { target: "#planning-session.planning.stage.distill" },
				CANCEL: { target: "failed" },
			},
		},
		executing: {
			on: { VALIDATE: { target: "validating" }, CANCEL: { target: "failed" } },
		},
		validating: {
			on: {
				PASS: { target: "complete", guard: "hasEvidence", actions: "recordEvidence" },
				INCOMPLETE: { target: "partialFailure" },
				CANCEL: { target: "failed" },
			},
		},
		partialFailure: {
			on: {
				REPLAN: { target: "#planning-session.planning.stage.distill" },
				CANCEL: { target: "failed" },
			},
		},
		complete: { type: "final" },
		failed: { type: "final" },
	},
});
