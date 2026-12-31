// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
// Vendored from the estate Continuum kernel (ADR 0028): XState stays inside this folder.
/**
 * The host driver over the phase machine: one actor per continuum node, fed events in order. Hosts call this instead of
 * XState, so XState stays inside this package (ADR 0028).
 */
import { createActor } from "./xstate/xstate.esm.js";
import {
	type PhaseEvent,
	phaseStateMachine,
	type PhaseTransitionRecord,
} from "./phase-state.machine.ts";

export type PhaseState = "proposed" | "active" | "gated" | "held" | "landed";

export interface PhaseNode {
	state(): PhaseState;
	/** The state the current hold was entered from, or undefined outside `held`. */
	holdOrigin(): string | undefined;
	gateQuestion(): string | undefined;
	holdReason(): string | undefined;
	/** Whether the machine accepts the event now, so a host can record it before it applies it. */
	can(event: PhaseEvent): boolean;
	/** Applies one event and returns the record it appended, or null when the machine refuses it (nothing changes). */
	send(event: PhaseEvent): PhaseTransitionRecord | null;
}

export function createPhaseNode(input: {
	nodeId: string;
	title: string;
	owner: string;
}): PhaseNode {
	const actor = createActor(phaseStateMachine, { input }).start();
	return {
		state: () => actor.getSnapshot().value as PhaseState,
		holdOrigin: () => actor.getSnapshot().context.holdOrigin,
		gateQuestion: () => actor.getSnapshot().context.gateQuestion,
		holdReason: () => actor.getSnapshot().context.holdReason,
		can: (event) => actor.getSnapshot().can(event),
		send(event) {
			if (!actor.getSnapshot().can(event)) return null;
			actor.send(event);
			return actor.getSnapshot().context.history.at(-1) ?? null;
		},
	};
}
