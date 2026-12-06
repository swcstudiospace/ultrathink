# ADR-0022. Muse-default promotion ahead of LP6/LP9 calibration

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.36 (`.planning/milestones/v1.36-CONTEXT.md`: `reviewer_default = muse_default`)

## Context and Problem Statement

The locked HITL decision promotes the Muse App path to default reviewer now,
ahead of the LP6/LP9 calibration and soak that Program VII sequenced before
promotion. The risk is recorded in CONTEXT.md itself: the parity claim
precedes measurement. Promoting an unmeasured default without a compensating
control would let a miscalibrated reviewer gate merges across every repo that
takes the default.

## Decision Drivers

Locked CONTEXT.md: the plan must include a calibration fast-track and
disclose the override. The promotion rides the existing seams - reviewer
chosen only by `ShipConfig.reviewer` (`usesMuseReviewer` in
`src/ship/muse-review.ts`, shared prompt/parser in `src/review/muse-ember.ts`,
transport in `src/muse/complete.ts`) - so demotion is a config change, not a
code change.

## Considered Options

- **Wait for LP6/LP9, then promote (status quo ante):** measured before
  default, but rejects the locked `muse_default` decision.
- **Promote without controls (rejected):** default flips with no labels, no
  precision reporting, and no path back; miscalibration gates merges
  silently.
- **Promote with in-phase calibration fast-track (chosen):** the default
  flips in-phase, but labels, precision/ECE reporting, and auto-demotion ship
  in the same milestone and gate the promotion's survival.

## Decision Outcome

Chosen option: Muse-default promotion with mandatory in-phase controls
(reviewer surface in `src/ship/muse-review.ts`,
`src/ship/coderabbit-review.ts`, `src/ship/types.ts`, `src/config/ship.ts`,
`src/muse/complete.ts`, `src/review/muse-ember.ts`, Phase 179; measurement in
`src/review/calibration.ts`, `src/review/confidence-score.ts`,
`services/review-app/merge.ts`, `services/review-app/publish.ts`, Phase 181):

- **Risk disclosure:** the promotion and its ahead-of-measurement status are
  disclosed in the milestone plan and in the promotion's own rollout notes;
  the VII check name (`Ultrathink / Confidence Score`) and the 5/5 predicate
  clauses are unchanged, so consumers see the same gate with a new reviewer
  behind it.
- **Calibration fast-track, required in-phase:** score labels on reviewed
  heads, precision and ECE reporting against those labels, and an auto-demotion
  rule that flips the default back when precision/ECE breach their floors.
  The ledger stays advisory until eligible (`evaluateConfidenceGate`
  disclosed either way - VII §"5/5 is a predicate").
- **Demotion is a config flip:** `ShipConfig.reviewer` back to a calibrated
  reviewer; no code path depends on Muse being the default.

## Consequences

- **Promotion survives only while measured good:** breaching the precision or
  ECE floor auto-demotes; the demotion is itself a check-visible event, not a
  silent config edit.
- **No contract changes:** the scored-review envelope, the adapter, and
  `scoreShame` (`shame_index.v1`) are untouched; model-asserted evidence still
  enters `unproven` and still needs gauntlet proof (VII §"Canonical score
  contract").
- **Unchanged prohibitions:** no waiver path appears with the new default
  (q3, `appMergeGate` `waiver_present` fails closed); confidence stays
  recorded and shown, never gating, per the `src/ship/muse-review.ts`
  contract.
