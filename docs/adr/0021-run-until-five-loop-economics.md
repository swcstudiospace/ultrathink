# ADR-0021. Run-until-5/5 loop economics

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** HITL (owner)
- **Task:** v1.36 (`.planning/milestones/v1.36-CONTEXT.md`: `fix_bounds = until_five`)

## Context and Problem Statement

Program VII bounded the fix loop by rounds: 3 fix rounds per PR, 25 total
Muse invocations per PR, 45 min/round, 4 h/PR, per-round and cumulative
file/line caps (VII §"Fix loop contract"). v1.36 replaces the round bound
with a score bound: run until 5/5, with budget caps only
(`fix_bounds = until_five`). Without caps a run-until loop is unbounded spend
on an unfixable PR; without a terminal discipline a breached cap becomes a
silent stop that either strands the PR or, worse, drifts toward merge.

## Decision Drivers

Locked CONTEXT.md: caps are config with defaults in plan (per-PR and per-day
ceilings); every budget breach is a terminal HANDOFF with remaining blockers
listed, never a silent stop. The HANDOFF taxonomy and the no-progress /
regression rules are retained unchanged from the fix pipeline
(`services/review-app/dispatch.ts`: `HANDOFF_NO_PROGRESS`,
`HANDOFF_REGRESSION`, `HANDOFF_MAX_ROUNDS`, `HANDOFF_UNPROVEN_BLOCKER`,
`fix.handoff` audit events).

## Considered Options

- **Keep VII's 3-round bound (status quo):** predictable spend, but rejects
  the locked `until_five` decision; a PR that needs a fourth legitimate round
  hands off with proven findings still open.
- **Unbounded run-until-5/5 (rejected):** no spend ceiling; a pathological PR
  burns invocations indefinitely with no terminal state.
- **Run-until-5/5 with invocation + per-PR/per-day budgets (chosen):** the
  score predicate, not a round count, decides when the loop ends; budgets
  decide when it must stop trying.

## Decision Outcome

Chosen option: run-until-5/5 with budget caps
(`services/review-app/dispatch.ts`, `services/review-app/fix-pipeline.ts`,
`services/review-app/patch-policy.ts`, Phase 178):

- **Budgets:** invocation budget (transport retries decrement it; one scored
  review per `(headSha, treeSHA)`, minimum-wins on duplicates - VII
  §"Canonical score contract"), per-PR ceiling, and per-day ceiling. All are
  config with plan defaults; repo config may only tighten (base-branch-only
  rule, VII §"Architecture").
- **HANDOFF taxonomy retained:** `HANDOFF_NO_PROGRESS`, `HANDOFF_REGRESSION`,
  `HANDOFF_MAX_ROUNDS`, `HANDOFF_UNPROVEN_BLOCKER`, plus a budget-breach
  handoff, all published as `fix.handoff` audit events with the remaining
  blockers listed.
- **No-progress / regression rules unchanged:** empty patch, unchanged tree,
  previously-pushed patch hash, or identical open-finding set and score ->
  `HANDOFF_NO_PROGRESS`; regression pre-push discards the worktree, post-push
  gets exactly one bot revert commit, then `HANDOFF_REGRESSION`; bot-majority
  diff or sensitive-glob touch still requires human approval before merge even
  at 5/5 (`READY_NEEDS_HUMAN`).

## Consequences

- **A budget breach never merges:** breach output is a terminal handoff with
  the score, the per-finding deduction lines, and the "To reach 5/5:"
  checklist for the current head - the same disclosure shape as any sub-5
  output (VII §"Canonical score contract"). `appMergeGate()` independently
  refuses anything but a hash-valid 5/5 artifact for the current head, so a
  breached run cannot reach merge through any path.
- **Spend is bounded in two dimensions:** per-PR (one PR cannot burn the
  fleet) and per-day (one day cannot burn the account). Priority review >
  re-review > fix with model concurrency 1 (VII) is unchanged.
- **Rollback:** restoring the round bound means re-adding a round counter to
  the handoff conditions; handoff event consumers see the same taxonomy, so
  stored `fix.handoff` rows stay parseable.
