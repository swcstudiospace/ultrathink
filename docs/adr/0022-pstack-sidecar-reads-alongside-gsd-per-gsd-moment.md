# ADR-0022. Pstack sidecar reads alongside GSD, per GSD moment

- **Status:** proposed
- **Date:** 2026-12-07
- **Deciders:** A03
- **Task:** Tb0f4-arch

## Context and Problem Statement

The Tb0f4 brief requires six pstack skills to run alongside the GSD
workflow for the muse-review rollout: `how` at discuss, `architect` and
`arena` at plan, `tdd` at execute, `interrogate` and `no-comments` at
review, each by reading its SKILL.md at its moment and then continuing the
GSD workflow unchanged. GSD workflows, agents and state live outside this
repository change (`gsd-core/workflows/`) and are not to be forked. The
question is how the pstack reads attach: one global hook, a forked GSD, or
per-moment sidecar reads.

## Decision Drivers

- Brief wording: "apply each at its moment", "continue the GSD workflow
  unchanged".
- Each skill has its own entry condition and exit artifact (read-only
  walkthrough before design; interface lock before plan; alternatives
  merged before plan lock; red/green evidence during implementation;
  run-proven break attempts, then comment triage, during verification).
- A missing or inapplicable skill must degrade to a recorded skip, never a
  silent bypass and never a GSD block by itself.
- Seats differ per moment: A02/A03 (discuss/plan), A05/A11 (execute),
  A08/A09 (review). One actor cannot own all six.

## Considered Options

- Per-moment sidecar reads with explicit entry, exit artifact and guard per
  skill, GSD remaining source of truth on conflict (mapping in
  `docs/architecture/blueprint-Tb0f4-arch.md` §2A).
- One global pstack hook at workflow start that loads all six skills.
- Fork GSD with pstack steps baked into its workflows.

## Decision Outcome

Chosen option: "Per-moment sidecar reads with explicit entry, exit artifact
and guard per skill, GSD remaining source of truth on conflict". The hook
table in blueprint §2A is the normative mapping; sub-decisions: read-only
`how` before any design; `architect` locks caller/types/shape before
`arena` compares mechanisms; `tdd` requires a failing-before test at
execute time or a stated closest verification (per its SKILL.md);
`interrogate` precedes `no-comments` so only run-proven findings enter
comment triage; comments that are verbatim-carried constraint explanations
in the reference workflow are keeps under AC-11 parity.

Rejected: one global hook — loads skills before their entry conditions hold
(e.g. `interrogate` with no diff), blurring which artifact each moment owes.
Rejected: forking GSD — dual maintenance across five project families and
contradicts "continue the GSD workflow unchanged".

### Positive Consequences

- GSD runs without pstack files still complete; pstack value is additive.
- Each moment's artifact is checkable by the owning seat's gate (A03
  fitness, A08 tests, A09 review).
- Conflicts between a pstack finding and GSD output resolve to GSD, with
  the conflict recorded instead of silently applied.

### Negative Consequences

- Six extra reads per run cost time even when a skill yields nothing; the
  recorded-skip discipline depends on each seat actually logging it.
- `arena`/`interrogate`/`no-comments` as written expect Task/subagent
  spawns; in seats without that tool (this swarm seat) they degrade to
  inline application or recorded not-run, weakening cross-model checks.
- Per-moment ownership spans four seats, so end-to-end evidence must be
  joined by correlation id, not read from one place.

## Consequences

Follow-ups: A05 applies `tdd` at execute time for the rollout workflows;
A08/A09 apply `interrogate` then `no-comments` to the rollout diff against
contract v1.0.0; A01 propagates task/correlation ids across seats so the
per-moment artifacts join. Reversal is cheap: deleting the §2A mapping
returns every seat to plain GSD with no artifact format change. This ADR
stays `proposed` until the stakeholder confirms A02 assumptions A-1..A-3.
Supersedes: none. Companion to ADR-0021.
