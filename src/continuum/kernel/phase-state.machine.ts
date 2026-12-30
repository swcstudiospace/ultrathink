// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Vendored from the estate Continuum kernel (SPEC 1.0.0, phase machine 1.1.0). Change the
// kernel first and re-vendor; hosts must not fork the transition table.
/**
 * phase-state.machine.ts - the Continuum Kernel node lifecycle.
 *
 * Promoted from Delta Forge's @continuum/xstate-machines 0.1.0
 * (phaseStateMachine 1.0.0, proven by Delta W4 tests and the W7
 * continuum conversion, 128==128==128) into @continuum/kernel 1.0.0.
 *
 * Model: the continuum is a persisted, append-only graph of phases.
 * Every phase/wave/feature node is an instance of this machine; every
 * transition is an append-only entry in the node's history, mirrored to
 * the ledger (Databend) and the flow (JetStream) by the host driver -
 * never mutated in place. See ../SPEC.md (kernel spec 1.0.0).
 *
 * Lifecycle: proposed -> active -> gated (HITL) -> active -> landed,
 * with `held` reachable from active/gated and resumable. `landed` is
 * final: the continuum has no loops, so a landed node never reopens -
 * new work is a new node (REPROPOSE from `held` is the only backward
 * edge, and it is a scope change, recorded as such).
 *
 * Machine version: 1.1.0.
 * 1.1.0 changes (guard contract, SPEC §4):
 *  - Holds record their ORIGIN state: context.holdOrigin is set on
 *    HOLD / BLOCK / GATE_REJECT, the transition record carries
 *    `origin`, and RESUME returns the node to its recorded origin
 *    (active or gated - a node held out of a gate returns to its gate,
 *    question intact). 1.0.0 always resumed to active.
 *  - BLOCK event added: HOLD with kind=blocked, so blocked-vocabularies
 *    (Core, Substrate PHASE_BLOCKED, Swarm blocked_hold) map onto a
 *    first-class event while blocked stays a held state, never terminal.
 *  - HOLD from `gated` now records from:'gated' (1.0.0's shared action
 *    wrote from:'active' for both origins).
 * 1.0.0 behaviour is otherwise unchanged; the Delta test suite passes
 * unmodified against this version.
 */
import { assign, setup } from "./xstate/xstate.esm.js";

export const PHASE_MACHINE_VERSION = "1.1.0";

export interface PhaseTransitionRecord {
	from: string;
	to: string;
	event: string;
	at: string; // ISO timestamp, supplied by the host event
	note?: string;
	/** State the node was held FROM - set on transitions into `held`. */
	origin?: string;
}

export interface PhaseContext {
	nodeId: string;
	title: string;
	/** Owning wave/programme label, e.g. "delta-forge/wave-4". */
	owner: string;
	/** Why the node is gated (set on GATE). */
	gateQuestion?: string;
	/** Why the node is held (set on HOLD / BLOCK / gate REJECT). */
	holdReason?: string;
	/** State the current hold was entered from: 'active' | 'gated'. */
	holdOrigin?: string;
	/** Acceptance-evidence reference; required to LAND. */
	evidenceRef?: string;
	history: PhaseTransitionRecord[];
}

export type PhaseEvent =
	| { type: "ACTIVATE"; at: string }
	| { type: "GATE"; at: string; question: string }
	| { type: "GATE_APPROVE"; at: string; note?: string }
	| { type: "GATE_REJECT"; at: string; reason: string }
	| { type: "LAND"; at: string; evidenceRef: string }
	| { type: "HOLD"; at: string; reason: string }
	| { type: "BLOCK"; at: string; reason: string }
	| { type: "RESUME"; at: string }
	| { type: "REPROPOSE"; at: string; note?: string };

export const phaseStateMachine = setup({
	types: {
		context: {} as PhaseContext,
		events: {} as PhaseEvent,
		input: {} as { nodeId: string; title: string; owner: string },
	},
	guards: {
		hasEvidence: ({ event }) =>
			event.type === "LAND" &&
			typeof event.evidenceRef === "string" &&
			event.evidenceRef.length > 0,
		holdOriginIsGated: ({ context }) => context.holdOrigin === "gated",
	},
	actions: {
		recordActivate: assign(({ context, event }) => ({
			history: [
				...context.history,
				{
					from: "proposed",
					to: "active",
					event: event.type,
					at: event.type === "ACTIVATE" ? event.at : "",
				},
			],
		})),
		recordGate: assign(({ context, event }) => ({
			gateQuestion: event.type === "GATE" ? event.question : context.gateQuestion,
			history: [
				...context.history,
				{
					from: "active",
					to: "gated",
					event: event.type,
					at: event.type === "GATE" ? event.at : "",
					...(event.type === "GATE" ? { note: event.question } : {}),
				},
			],
		})),
		recordGateApprove: assign(({ context, event }) => ({
			gateQuestion: undefined,
			history: [
				...context.history,
				{
					from: "gated",
					to: "active",
					event: event.type,
					at: event.type === "GATE_APPROVE" ? event.at : "",
					...(event.type === "GATE_APPROVE" && event.note ? { note: event.note } : {}),
				},
			],
		})),
		recordGateReject: assign(({ context, event }) => ({
			holdReason: event.type === "GATE_REJECT" ? event.reason : context.holdReason,
			holdOrigin: "gated",
			gateQuestion: undefined,
			history: [
				...context.history,
				{
					from: "gated",
					to: "held",
					event: event.type,
					at: event.type === "GATE_REJECT" ? event.at : "",
					origin: "gated",
					...(event.type === "GATE_REJECT" ? { note: event.reason } : {}),
				},
			],
		})),
		recordLand: assign(({ context, event }) => ({
			evidenceRef: event.type === "LAND" ? event.evidenceRef : context.evidenceRef,
			history: [
				...context.history,
				{
					from: "active",
					to: "landed",
					event: event.type,
					at: event.type === "LAND" ? event.at : "",
					...(event.type === "LAND" ? { note: event.evidenceRef } : {}),
				},
			],
		})),
		recordHoldFromActive: assign(({ context, event }) => ({
			holdReason:
				event.type === "HOLD" || event.type === "BLOCK" ? event.reason : context.holdReason,
			holdOrigin: "active",
			history: [
				...context.history,
				{
					from: "active",
					to: "held",
					event: event.type,
					at: event.type === "HOLD" || event.type === "BLOCK" ? event.at : "",
					origin: "active",
					...(event.type === "HOLD" || event.type === "BLOCK" ? { note: event.reason } : {}),
				},
			],
		})),
		recordHoldFromGated: assign(({ context, event }) => ({
			holdReason:
				event.type === "HOLD" || event.type === "BLOCK" ? event.reason : context.holdReason,
			holdOrigin: "gated",
			// gateQuestion deliberately preserved: RESUME returns to the gate.
			history: [
				...context.history,
				{
					from: "gated",
					to: "held",
					event: event.type,
					at: event.type === "HOLD" || event.type === "BLOCK" ? event.at : "",
					origin: "gated",
					...(event.type === "HOLD" || event.type === "BLOCK" ? { note: event.reason } : {}),
				},
			],
		})),
		recordResumeToActive: assign(({ context, event }) => ({
			holdReason: undefined,
			holdOrigin: undefined,
			history: [
				...context.history,
				{
					from: "held",
					to: "active",
					event: event.type,
					at: event.type === "RESUME" ? event.at : "",
				},
			],
		})),
		recordResumeToGated: assign(({ context, event }) => ({
			holdReason: undefined,
			holdOrigin: undefined,
			history: [
				...context.history,
				{
					from: "held",
					to: "gated",
					event: event.type,
					at: event.type === "RESUME" ? event.at : "",
				},
			],
		})),
		recordRepropose: assign(({ context, event }) => ({
			holdReason: undefined,
			holdOrigin: undefined,
			gateQuestion: undefined,
			history: [
				...context.history,
				{
					from: "held",
					to: "proposed",
					event: event.type,
					at: event.type === "REPROPOSE" ? event.at : "",
					...(event.type === "REPROPOSE" && event.note ? { note: event.note } : {}),
				},
			],
		})),
	},
}).createMachine({
	id: "continuum-phase",
	initial: "proposed",
	context: ({ input }) => ({
		nodeId: input.nodeId,
		title: input.title,
		owner: input.owner,
		history: [],
	}),
	states: {
		proposed: {
			on: {
				ACTIVATE: { target: "active", actions: "recordActivate" },
			},
		},
		active: {
			on: {
				GATE: { target: "gated", actions: "recordGate" },
				LAND: { target: "landed", guard: "hasEvidence", actions: "recordLand" },
				HOLD: { target: "held", actions: "recordHoldFromActive" },
				BLOCK: { target: "held", actions: "recordHoldFromActive" },
			},
		},
		gated: {
			on: {
				GATE_APPROVE: { target: "active", actions: "recordGateApprove" },
				GATE_REJECT: { target: "held", actions: "recordGateReject" },
				HOLD: { target: "held", actions: "recordHoldFromGated" },
				BLOCK: { target: "held", actions: "recordHoldFromGated" },
			},
		},
		held: {
			on: {
				RESUME: [
					{ target: "gated", guard: "holdOriginIsGated", actions: "recordResumeToGated" },
					{ target: "active", actions: "recordResumeToActive" },
				],
				REPROPOSE: { target: "proposed", actions: "recordRepropose" },
			},
		},
		landed: {
			type: "final",
		},
	},
});
