// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import {
	PhaseLoopCorruptError,
	type GateOutcome,
	type PhaseLifecycle,
	type PhaseLoopState,
} from "./phase-loop.ts";

/**
 * Strict FSM gate (docs/fsm-decomposition.md §6, docs/quality-bar.md §1).
 *
 * Pure decision layer over the decomposition states (§1) and events (§2).
 * Wired into `phase-loop.ts` transitions (Wave C): the gated APIs there map
 * their lifecycle/phase context onto these states and events and call
 * `gateTransition` record-first (`strict: false` by default, opt-in strict
 * throws); this module never edits stored records itself. Flagged-strict is
 * default-on here: illegal `[state, event]` throws `InvalidTransitionError`
 * and changes nothing, while `strict: false` records the same refusal as a
 * `GateOutcome` without throwing. Corrupt input (unknown state,
 * missing/non-string event) always throws `PhaseLoopCorruptError`, never
 * `InvalidTransitionError`.
 */

/** Top-level FSM states (fsm-decomposition §1). Terminal: `MERGED`, `FAILED`. */
export type FsmState =
	| "IDLE"
	| "PLANNING"
	| "READY"
	| "EXECUTING"
	| "VERIFYING"
	| "MERGED"
	| "FAILED"
	| "BLOCKED"
	| "CI_WAIT";

/** FSM events (fsm-decomposition §2). `audit_recorded` extends §2 with the phase-loop audit-ledger write as an EXECUTING/VERIFYING self-loop (see `TRANSITIONS`); it changes no decomposition state. */
export type FsmEvent =
	| "graph_validated"
	| "node_start"
	| "node_done"
	| "state_persisted"
	| "audit_recorded"
	| "ingest_acked"
	| "verify_pass"
	| "verify_fail"
	| "blocker_raised"
	| "hitl_resolved"
	| "abort"
	| "retry_node";

const KNOWN_STATES: readonly FsmState[] = [
	"IDLE",
	"PLANNING",
	"READY",
	"EXECUTING",
	"VERIFYING",
	"MERGED",
	"FAILED",
	"BLOCKED",
	"CI_WAIT",
];
/** Every decomposition state, in table order. Exported so callers and tests can enumerate every state x event cell. */
export const FSM_STATES: readonly FsmState[] = KNOWN_STATES;

/** Every decomposition event, in declaration order. Exported for state x event enumeration. */
export const FSM_EVENTS: readonly FsmEvent[] = [
	"graph_validated",
	"node_start",
	"node_done",
	"state_persisted",
	"audit_recorded",
	"ingest_acked",
	"verify_pass",
	"verify_fail",
	"blocker_raised",
	"hitl_resolved",
	"abort",
	"retry_node",
];

/**
 * Legal events per state (fsm-decomposition §3 transition table; every
 * non-terminal also accepts `abort` → `FAILED`). Terminals accept none.
 * `audit_recorded` is an audit-ledger write that never advances the FSM:
 * self-loops on EXECUTING/VERIFYING, the states recording an audit is
 * legal from. It is illegal from every other state, including terminals
 * (MERGED/FAILED accept none), so `recordAudit` on a terminal loop is
 * FSM-refused (strict throws; non-strict keeps its own closed-loop refusal
 * first - see `recordAudit` in `phase-loop.ts`).
 * `blocker_raised` extends §3 the same way `audit_recorded` does: opening an
 * HTIL entry never advances the lifecycle, so it is a self-loop on every
 * non-terminal progression state - IDLE/PLANNING/READY (a `human_needed`
 * verification found before Execute) as well as EXECUTING/VERIFYING.
 * `phase-loop.ts` `open()` therefore gates pre-Execute opens on
 * `blocker_raised` too; terminals still accept none, so a non-`afterShip`
 * open on a closed loop stays FSM-refused.
 */
const TRANSITIONS: Record<FsmState, readonly FsmEvent[]> = {
	IDLE: ["graph_validated", "blocker_raised", "abort"],
	PLANNING: ["node_done", "blocker_raised", "abort"],
	READY: ["node_start", "blocker_raised", "abort"],
	EXECUTING: [
		"node_done",
		"state_persisted",
		"audit_recorded",
		"ingest_acked",
		"blocker_raised",
		"abort",
	],
	VERIFYING: ["verify_pass", "verify_fail", "audit_recorded", "blocker_raised", "abort"],
	MERGED: [],
	FAILED: [],
	BLOCKED: ["hitl_resolved", "retry_node", "abort"],
	CI_WAIT: ["ingest_acked", "abort"],
};
/** The full state x event legality table: legal events per state. Terminals (`MERGED`, `FAILED`) map to `[]` and accept none. */
export const FSM_TRANSITION_TABLE: Record<FsmState, readonly FsmEvent[]> = TRANSITIONS;

/** Error kinds that new, throwing APIs distinguish. Existing gated APIs keep returning `GateOutcome` for compatibility. */
export type FsmErrorKind = "rejection" | "guard" | "transient" | "unrecoverable";

/**
 * Structured FSM error naming the lifecycle state, the attempted event and
 * the legal events for that state. Defined here (and re-exported by
 * `phase-loop.ts`) so `phase-loop.ts` can import the gate below without a
 * module cycle: this module only uses `phase-loop.ts` values inside
 * functions, never at module-evaluation time.
 */
export class FsmError extends Error {
	readonly kind: FsmErrorKind;
	readonly state: PhaseLifecycle;
	readonly event: string;
	readonly legalEvents: readonly string[];
	override readonly cause?: unknown;

	constructor(
		kind: FsmErrorKind,
		state: PhaseLifecycle,
		event: string,
		legalEvents: readonly string[],
		message: string,
		cause?: unknown,
	) {
		super(message);
		this.name = "FsmError";
		this.kind = kind;
		this.state = state;
		this.event = event;
		this.legalEvents = legalEvents;
		this.cause = cause;
	}
}

/** Maps a decomposition state onto the phase-loop lifecycle for `FsmError.state`. */
const TO_LIFECYCLE: Record<FsmState, PhaseLifecycle> = {
	IDLE: "ready",
	PLANNING: "planning",
	READY: "ready",
	EXECUTING: "executing",
	VERIFYING: "verifying",
	MERGED: "completed",
	FAILED: "failed",
	BLOCKED: "blocked",
	CI_WAIT: "awaiting-decision",
};

/** Type guard for a decomposition state; anything else is corrupt input. */
function isFsmState(value: unknown): value is FsmState {
	return typeof value === "string" && (KNOWN_STATES as readonly string[]).includes(value);
}

/**
 * Legal FSM events for a state. Terminal states return `[]`.
 * Throws `PhaseLoopCorruptError` for an unknown state, never `InvalidTransitionError`.
 */
export function nextEvents(state: FsmState): readonly FsmEvent[] {
	const legal = (TRANSITIONS as Record<string, readonly FsmEvent[] | undefined>)[state as string];
	if (legal === undefined) {
		throw new PhaseLoopCorruptError("unknown", `fsm-strict:corrupt-state:${String(state)}`);
	}
	return legal;
}

/** Whether a state is terminal (accepts no events). */
export function isTerminal(state: FsmState): boolean {
	return nextEvents(state).length === 0;
}

/**
 * Thrown for an illegal `[state, event]` in strict mode. An `FsmError` with
 * `kind="rejection"`; `fromState`/`event`/`allowedEvents` carry the required
 * explicit error shape (quality-bar §1).
 */
export class InvalidTransitionError extends FsmError {
	override readonly name = "InvalidTransitionError";
	readonly fromState: FsmState;
	/** Alias of `fromState`: the state the illegal transition was attempted from. */
	readonly from: FsmState;
	readonly allowedEvents: readonly FsmEvent[];
	/** Alias of `allowedEvents`: the legal events for `fromState` (`[]` on terminals). */
	readonly allowed: readonly FsmEvent[];

	constructor(fromState: FsmState, event: string, allowedEvents: readonly FsmEvent[]) {
		super(
			"rejection",
			TO_LIFECYCLE[fromState],
			event,
			allowedEvents,
			`illegal transition [${fromState}, ${event}]; allowed: ${allowedEvents.join(", ") || "(none)"}`,
		);
		this.fromState = fromState;
		this.from = fromState;
		this.allowedEvents = allowedEvents;
		this.allowed = allowedEvents;
	}
}

function corruptStateError(state: unknown, runtimeId: string): PhaseLoopCorruptError {
	return new PhaseLoopCorruptError(runtimeId, `fsm-strict:corrupt-state:${String(state)}`);
}

function corruptEventError(event: unknown, runtimeId: string): PhaseLoopCorruptError {
	return new PhaseLoopCorruptError(runtimeId, `fsm-strict:corrupt-event:${String(event)}`);
}
function carrierRuntimeId(carrier: unknown): string {
	if (typeof carrier === "object" && carrier !== null && "runtimeId" in carrier) {
		const id: unknown = carrier.runtimeId;
		if (typeof id === "string" && id !== "") {
			return id;
		}
	}
	return "unknown";
}

/** Options for {@link gateTransition}. Strict (throw) is the default. */
export interface StrictGateOptions {
	readonly strict?: boolean;
}

/**
 * Strict assertion: returns nothing when `[state, event]` is legal.
 * Throws `PhaseLoopCorruptError` for corrupt input, `InvalidTransitionError`
 * for an illegal transition on a well-formed state. Pure: changes nothing.
 */
export function assertTransition(state: unknown, event: unknown): void {
	if (!isFsmState(state)) {
		throw corruptStateError(state, "unknown");
	}
	if (typeof event !== "string" || event === "") {
		throw corruptEventError(event, "unknown");
	}
	const allowed = nextEvents(state);
	if (!(allowed as readonly string[]).includes(event)) {
		throw new InvalidTransitionError(state, event, allowed);
	}
}

/**
 * Flagged-strict gate around one `[state, event]` attempt.
 *
 * - Legal: returns `{ accepted: true, state: carrier, refusals: [] }`.
 * - Illegal + strict (default): throws `InvalidTransitionError`; changes nothing.
 * - Illegal + `strict: false`: returns a `GateOutcome` refusal, never throws.
 * - Corrupt input (bad carrier, unknown state, missing/non-string event):
 *   always throws `PhaseLoopCorruptError`, even when non-strict.
 */
export function gateTransition(
	carrier: PhaseLoopState,
	state: unknown,
	event: unknown,
	opts?: StrictGateOptions,
): GateOutcome {
	const strict = opts?.strict ?? true;
	if (typeof carrier !== "object" || carrier === null) {
		throw new PhaseLoopCorruptError("unknown", "fsm-strict:corrupt-carrier");
	}
	const runtimeId = carrierRuntimeId(carrier);
	if (!isFsmState(state)) {
		throw corruptStateError(state, runtimeId);
	}
	if (typeof event !== "string" || event === "") {
		throw corruptEventError(event, runtimeId);
	}
	const allowed = nextEvents(state);
	if ((allowed as readonly string[]).includes(event)) {
		return { accepted: true, state: carrier, refusals: [], refusalCodes: [] };
	}
	if (strict) {
		throw new InvalidTransitionError(state, event, allowed);
	}
	return {
		accepted: false,
		state: carrier,
		refusals: [
			`illegal transition [${state}, ${event}]; allowed: ${allowed.join(", ") || "(none)"}`,
		],
		refusalCodes: ["GATE_REFUSED"],
	};
}
