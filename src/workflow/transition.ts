// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio

import { gateTransition, type StrictGateOptions } from "./fsm-strict.ts";
import type { GateOutcome, PhaseLoopState } from "./phase-loop.ts";

/**
 * Single sanitized entry for one `[state, event]` attempt (E4). The only
 * public wrapper around `gateTransition`: it sanitizes the carrier, state and
 * event, then delegates with batch-4 defaults preserved (strict is the
 * default).
 *
 * - Legal: returns `{ accepted: true, state: carrier, refusals: [] }`.
 * - Illegal + strict (default): throws `InvalidTransitionError`
 *   (`kind="rejection"`, carrying `fromState`/`from`, `event` and
 *   `allowedEvents`/`allowed`); changes nothing.
 * - Illegal + `strict: false`: returns a `GateOutcome` refusal, never throws.
 * - Corrupt input (bad carrier, unknown state, missing/non-string event):
 *   always throws `PhaseLoopCorruptError`, even when non-strict.
 */
export function transition(
	carrier: PhaseLoopState,
	state: unknown,
	event: unknown,
	opts?: StrictGateOptions,
): GateOutcome {
	return gateTransition(carrier, state, event, opts);
}

/** Alias of {@link transition}: the sanitized single entry point. */
export const sanitizedTransition = transition;
