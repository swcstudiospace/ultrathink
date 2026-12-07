# ADR-0021. Muse review rollout: per-repo workflow, pinned reviewer

- **Status:** proposed
- **Date:** 2026-12-07
- **Deciders:** A03
- **Task:** Tb0f4-arch

## Context and Problem Statement

`docs/requirements/muse-review-rollout.md` (Tb0f4-req) requires the
"Install Muse binary" step and the Muse review in 5 repositories
(Substrate, Swarm, Realm, Ultrathink, OmpOS). Only Ultrathink has
`.github/workflows/muse-review.yml` and the reviewer entry point
`src/ship/muse-review.ts`. The reference workflow in Ultrathink must stay
byte-identical (AC-11). Open question Q-3 from A02: by what mechanism does
each non-Ultrathink repository execute the review after the binary is
installed?

## Decision Drivers

- AC-1/AC-2: each target workflow file contains exactly 1 step named
  `Install Muse binary`, before the review step.
- AC-4/AC-12: one `MUSE_VERSION` across 5 files; every `uses:` SHA-pinned.
- AC-10: each file's permissions are exactly `contents: read`,
  `checks: write`, `pull-requests: read`.
- REQ-MR-01: the `ReviewResult` contract is judged alike everywhere; a
  second implementation risks parity drift.
- ADR-0020 §1: extend the existing `src/ship` gate; no new service.

## Considered Options

- Per-repo caller workflow + reviewer imported from a second checkout of
  `swcstudiospace/ultrathink` at a pinned 40-hex `REVIEWER_REF`
  (`.muse-reviewer/`), run with `cwd` = target repository.
- Reusable workflow (`workflow_call`) hosted in Ultrathink, thin callers.
- Copy the workflow and vendor `muse-review.ts` into each target repo.
- Per-repo native reviewer reimplementations.
- Central GitHub App host executes all reviews.

## Decision Outcome

Chosen option: "Per-repo caller workflow + reviewer imported from a second
checkout of `swcstudiospace/ultrathink` at a pinned 40-hex `REVIEWER_REF`,
run with `cwd` = target repository". Step order, pins and invariants are
locked in `docs/architecture/blueprint-Tb0f4-arch.md` §3-§4.

Rejected: reusable workflow — the caller file contains 0 steps, failing
AC-1/AC-2 literally, and called-workflow permissions/`secrets: inherit`
conflict with AC-10's exact set. Vendoring and native ports create 4
reviewer forks whose `ReviewResult` parity must be re-proven each change.
Central hosting contradicts ADR-0020 §3 and AC-9's per-repo secret.

### Positive Consequences

- One reviewer source (`reviewer-source` at `REVIEWER_REF`) grades every
  repository; no fork drift; REQ-MR-01..06 inherited unchanged.
- AC-1..AC-12 checkable per file with static fitness functions (blueprint
  §6), including install-step body hash parity with the reference.
- Rollout and rollback per repository are independent single-file changes;
  the Ultrathink reference is untouched.

### Negative Consequences

- The install-step body and `MUSE_VERSION` are duplicated in 5 files;
  parity depends on the §6 fitness checks actually running in CI.
- A target repo's `GITHUB_TOKEN` cannot read a second private repository:
  if Ultrathink is not readable by default, the org owner must provision a
  read-only reviewer-checkout credential per target repo (human gate).
- Reviewer updates do not propagate automatically: bumping `REVIEWER_REF`
  is a deliberate 4-file change, so targets can lag Ultrathink's reviewer
  until someone bumps the pin.
- Fork PRs receive no secrets and fail the token gate closed, as in the
  reference today.

## Consequences

Follow-ups: A05 writes the 4 caller workflows to blueprint §3; A11 resolves
`REVIEWER_REF`, verifies reviewer-checkout access, and owns version bumps;
A08 implements AC-1..AC-12 tests and the §6 fitness checks; org owner
enrols the App, sets `MUSE_OAUTH_TOKEN` (plus reviewer credential if
needed) and marks `Ultrathink Muse Review` a required check per repo.
This ADR stays `proposed` until A02 assumptions A-1..A-3 are confirmed by
the stakeholder; acceptance then follows the `proposed -> accepted`
transition. Supersedes: none. Extends ADR-0020 §3.
