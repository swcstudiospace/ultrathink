// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * Where a decision came from, so a degraded period stays visible after the fact.
 *
 * - `jev`: the Jev model answered.
 * - `default`: the breaker was open (or Jev errored) and the pre-defined fail-open default was taken.
 * - `local-rubric`: the deterministic local rubric in local-rubric.ts chose or deferred.
 *
 * `attachProvenance` is pure: it returns a new object and never mutates the decision. Recording happens at two
 * writes, both additive (every field is optional, so pre-U2 records keep loading unchanged):
 *
 * 1. the graph node: `ThoughtNode.decisionProvenance` (src/think/types.ts);
 * 2. the FSM record: `PhaseLoopState.decisionProvenanceByNode[nodeId]` (src/workflow/phase-loop.ts),
 *    keyed by the decision node's id.
 * The `DecisionRecord` (src/decisions/types.ts) carries the same optional field.
 */

export type DecisionProvenance = "jev" | "default" | "local-rubric";

export const DECISION_PROVENANCES: readonly DecisionProvenance[] = [
	"jev",
	"default",
	"local-rubric",
];

/** True only for one of the three provenance values. */
export function isDecisionProvenance(value: unknown): value is DecisionProvenance {
	return value === "jev" || value === "default" || value === "local-rubric";
}

/** A copy of `decision` carrying `decisionProvenance`; the original is never mutated. Callers write the result onto the graph node and into the FSM record (see above). */
export function attachProvenance<T extends object>(
	decision: T,
	kind: DecisionProvenance,
): T & { decisionProvenance: DecisionProvenance } {
	return { ...decision, decisionProvenance: kind };
}
