// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Ultrathink-owned (not vendored). XState stays inside this folder (ADR 0028).
/**
 * The statechart of the GSD phase loop. It decides which lifecycle a loop is in and which moves it may make next.
 *
 * A live loop is in three regions at once: how far the phases got, whether a person owes an answer, and whether its
 * audits hold. They are independent, so opening a question never loses the phase it was asked in. The published
 * lifecycle is one name read from all three ({@link PhaseLoopChart.lifecycle}).
 *
 * The chart accepts every row of the published matrix (`PHASE_STATE_MATRIX`), and also the moves the loop has always
 * made beside it, for example attempting a phase while a question is open. Gates such as evidence, quorum and budgets
 * are not here: `src/workflow/phase-loop.ts` checks them before it sends a move.
 */
import type { PhaseLifecycle, PhaseName } from "../../workflow/phase-loop.ts";
import { assign, createActor, setup } from "./xstate/xstate.esm.js";

type Verdict = "pass" | "fail";

/** One lifecycle move, as the chart takes it and the log stores it. */
export type PhaseLoopMove =
	| { type: "ATTEMPT"; phase: PhaseName }
	| { type: "CONFIRM_SHIP" }
	| { type: "RECORD_AUDIT"; id: string; result: Verdict }
	| { type: "OPEN"; id: string }
	| { type: "RESOLVE"; id: string }
	| { type: "ESCALATE"; id: string }
	| { type: "CHECKPOINT" }
	| { type: "RESTORE" }
	| { type: "CLEANUP" };

/** The recorded facts a chart is restored from. A phase loop state is one. */
export interface PhaseLoopFacts {
	readonly phaseOrder: readonly PhaseName[];
	readonly humanItems: readonly { readonly id: string; readonly state: string }[];
	readonly audits?: readonly { readonly id: string; readonly result: Verdict }[] | undefined;
	readonly cleanedUpAt?: string | undefined;
}

interface PhaseLoopContext {
	/** Ids of the open HTIL entries. */
	open: readonly string[];
	/** The recorded audits. Recording an id again replaces its result. */
	audits: readonly { readonly id: string; readonly result: Verdict }[];
}

/** Whether the audits fail the loop: at least one failed and none passed. */
function failing(audits: PhaseLoopContext["audits"]): boolean {
	return (
		audits.some((audit) => audit.result === "fail") &&
		!audits.some((audit) => audit.result === "pass")
	);
}

const phaseLoopSetup = setup({
	types: { context: {} as PhaseLoopContext, events: {} as PhaseLoopMove },
	guards: {
		isPhase: ({ event }, { phase }: { phase: PhaseName }) =>
			event.type === "ATTEMPT" && event.phase === phase,
		isNewItem: ({ context, event }) => event.type === "OPEN" && !context.open.includes(event.id),
		isOpenItem: ({ context, event }) =>
			(event.type === "RESOLVE" || event.type === "ESCALATE") && context.open.includes(event.id),
		nothingOpen: ({ context }) => context.open.length === 0,
		somethingOpen: ({ context }) => context.open.length > 0,
		auditsFail: ({ context }) => failing(context.audits),
		auditsHold: ({ context }) => !failing(context.audits),
	},
	actions: {
		addItem: assign(({ context, event }) =>
			event.type === "OPEN" ? { open: [...context.open, event.id] } : {},
		),
		removeItem: assign(({ context, event }) =>
			event.type === "RESOLVE" ? { open: context.open.filter((id) => id !== event.id) } : {},
		),
		/** An escalation moves nothing. Without an action, XState's `can` would call it refused. */
		stay: () => undefined,
		noteAudit: assign(({ context, event }) =>
			event.type === "RECORD_AUDIT"
				? {
						audits: [
							...context.audits.filter((audit) => audit.id !== event.id),
							{ id: event.id, result: event.result },
						],
					}
				: {},
		),
	},
});

const itemMoves = {
	OPEN: { guard: "isNewItem", actions: "addItem" },
	RESOLVE: { guard: "isOpenItem", actions: "removeItem" },
	ESCALATE: { guard: "isOpenItem", actions: "stay" },
} as const;

const phaseLoopMachine = phaseLoopSetup.createMachine({
	id: "phase-loop",
	context: { open: [], audits: [] },
	initial: "live",
	states: {
		live: {
			initial: "regions",
			on: { ...itemMoves, CHECKPOINT: "paused", RECORD_AUDIT: { actions: "noteAudit" } },
			states: {
				resumed: { type: "history", history: "deep" },
				regions: {
					type: "parallel",
					states: {
						progress: {
							initial: "ready",
							states: {
								ready: {
									on: {
										ATTEMPT: {
											guard: { type: "isPhase", params: { phase: "Discuss" } },
											target: "discussing",
										},
									},
								},
								discussing: {
									on: {
										ATTEMPT: {
											guard: { type: "isPhase", params: { phase: "Plan" } },
											target: "planning",
										},
									},
								},
								planning: {
									on: {
										ATTEMPT: {
											guard: { type: "isPhase", params: { phase: "Execute" } },
											target: "executing",
										},
									},
								},
								executing: {
									on: {
										ATTEMPT: {
											guard: { type: "isPhase", params: { phase: "Verify" } },
											target: "verifying",
										},
									},
								},
								verifying: {
									on: {
										ATTEMPT: {
											guard: { type: "isPhase", params: { phase: "Execute" } },
											target: "executing",
										},
										CONFIRM_SHIP: { guard: "nothingOpen", target: "#phase-loop.completed" },
									},
								},
							},
						},
						decisions: {
							initial: "clear",
							states: {
								clear: { always: { guard: "somethingOpen", target: "pending" } },
								pending: { always: { guard: "nothingOpen", target: "clear" } },
							},
						},
						verdict: {
							initial: "holds",
							states: {
								holds: { always: { guard: "auditsFail", target: "fails" } },
								fails: { always: { guard: "auditsHold", target: "holds" } },
							},
						},
					},
				},
			},
		},
		paused: { on: { RESTORE: "live.resumed" } },
		// The merge gate can still open and settle a verification entry on a closed loop. Its lifecycle stays.
		completed: { on: { ...itemMoves, CLEANUP: "cleanedUp" } },
		cleanedUp: { on: itemMoves },
	},
});

const PROGRESS = {
	Discuss: "discussing",
	Plan: "planning",
	Execute: "executing",
	Verify: "verifying",
} as const satisfies Partial<Record<PhaseName, PhaseLifecycle>>;

export interface PhaseLoopChart {
	/** The published name of the state the loop is in. */
	lifecycle(): PhaseLifecycle;
	/** Whether the chart accepts the move now. */
	can(move: PhaseLoopMove): boolean;
	/** Makes the move. False when the chart refuses it, and then nothing changed. */
	send(move: PhaseLoopMove): boolean;
}

/** The state that recorded facts describe. Which lifecycle that is, the chart decides. */
function restore({ phaseOrder, humanItems, audits = [], cleanedUpAt }: PhaseLoopFacts) {
	const context: PhaseLoopContext = {
		open: humanItems.filter((item) => item.state === "open").map((item) => item.id),
		audits: audits.map(({ id, result }) => ({ id, result })),
	};
	const last = phaseOrder.at(-1);
	if (cleanedUpAt !== undefined)
		return phaseLoopMachine.resolveState({ value: "cleanedUp", context });
	if (last === "Ship") return phaseLoopMachine.resolveState({ value: "completed", context });
	const regions = {
		progress: last === undefined ? "ready" : PROGRESS[last],
		decisions: context.open.length > 0 ? "pending" : "clear",
		verdict: failing(context.audits) ? "fails" : "holds",
	};
	return phaseLoopMachine.resolveState({ value: { live: { regions } }, context });
}

/** A chart in the state of a recorded loop, or of a new one. `paused` is for a record that holds a checkpoint. */
export function createPhaseLoopChart(facts?: PhaseLoopFacts, paused = false): PhaseLoopChart {
	const actor = createActor(
		phaseLoopMachine,
		facts === undefined ? {} : { snapshot: restore(facts) },
	).start();
	const chart: PhaseLoopChart = {
		lifecycle() {
			const state = actor.getSnapshot();
			if (state.matches("cleanedUp")) return "cleaned-up";
			if (state.matches("completed")) return "completed";
			if (state.matches("paused")) return "paused";
			if (state.matches({ live: { regions: { decisions: "pending" } } }))
				return "awaiting-decision";
			const at = (phase: "discussing" | "planning" | "executing" | "verifying"): boolean =>
				state.matches({ live: { regions: { progress: phase } } });
			if (at("verifying")) {
				return state.matches({ live: { regions: { verdict: "fails" } } }) ? "blocked" : "verifying";
			}
			return (["discussing", "planning", "executing"] as const).find(at) ?? "ready";
		},
		can: (move) => actor.getSnapshot().can(move),
		send(move) {
			if (!actor.getSnapshot().can(move)) return false;
			actor.send(move);
			return true;
		},
	};
	if (paused) chart.send({ type: "CHECKPOINT" });
	return chart;
}

/** The move that enters a phase. */
function phaseMove(phase: PhaseName): PhaseLoopMove {
	return phase === "Ship" ? { type: "CONFIRM_SHIP" } : { type: "ATTEMPT", phase };
}

const PHASES: readonly PhaseName[] = ["Discuss", "Plan", "Execute", "Verify", "Ship"];
let followers: Map<PhaseName | undefined, readonly PhaseName[]> | undefined;

/** Whether `order` is a walk the chart allows from a new loop, with every prefix included. */
export function isPhaseWalk(order: readonly PhaseName[]): boolean {
	// Every record load asks this, so the chart answers once for each phase and the answers are kept.
	followers ??= new Map(
		[undefined, ...PHASES].map((last) => {
			const chart = createPhaseLoopChart({
				phaseOrder: last === undefined ? [] : [last],
				humanItems: [],
			});
			return [last, PHASES.filter((phase) => chart.can(phaseMove(phase)))];
		}),
	);
	return order.every((phase, index) => followers?.get(order[index - 1])?.includes(phase));
}
