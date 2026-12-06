# ADR 0020: Muse Code Review module (Greptile replacement)

- Status: Accepted (HITL-locked inputs; implements `docs/requirements/muse-review.md`).
- Date: 2026-12-06. Branch: `feat/muse-code-review-gate`.

## Status

Accepted. The locked inputs below are not revisited in this ADR; the
alternatives sections record why they were chosen over the options considered.

## Context

The ship gate reviews PR diffs through a `ReviewResult` contract judged alike
for every reviewer (`src/ship/muse-review.ts`, `merge.ts` `minScore`/`5`,
`GREPTILE_MAX_SCORE = 5` in `src/ship/types.ts`). A Muse review step already
exists as a headless reviewer reporting that same contract. The task is to
productize it as the Greptile replacement: strict scoring, a terminating
fix loop, fail-closed CI auth, published verdicts, and an installable vehicle.

Locked inputs (HITL): review model `muse-spark-1.3-contributor` via the
`muse.model` knob (Ember later); CI auth via subscription OAuth token in
Actions secrets, fail closed; vehicle = installable GitHub App now; fix-loop
cap 10; loop fixes committed as `github-actions[bot]`.

## Decision

### 1. Extend the `src/ship` gate; do not build a new service

The Muse review stays a reviewer inside the existing ship gate: it reports the
same `ReviewResult` (`status`, integer `score 0..5`, `comments`, `headSha`)
and the existing `mergeGate` (`minScore = 5`, `requireNoComments = true`)
judges it unchanged. No new service, queue, database, or API is introduced.

Alternative considered: a standalone review service with its own API and
storage. Rejected: it duplicates the gate the ship already owns (round
tracking in `cli.ts`/`state.ts`, staleness by head SHA, CI/mergeability
checks in `merge.ts`), doubles the failure surface, and still has to
re-implement the `ReviewResult` contract to be judged alike.

### 2. Model pin via `muse.model`: `muse-spark-1.3-contributor`

The review child model is pinned through the existing `muse.model` knob,
locked to `muse-spark-1.3-contributor` (Ember migration later, via the same
knob - no code change at switch-over). The knob is the single place the model
is chosen; the gate never hard-codes a model string at the call site.

Alternative considered: a dedicated review-model flag or per-call model
argument. Rejected: a second knob invites drift between the planning model and
the gate model and complicates audit ("which model scored this 5/5?").

### 3. Vehicle now: installable GitHub App; auth fail-closed; verdicts as check runs

The module ships now as an installable GitHub App (checks: write; pull
requests: read; contents: read - least privilege). CI authenticates with the
subscription OAuth token stored in Actions secrets. Any auth failure (missing,
empty, invalid, or expired token; missing permission) yields an explicit
`failed` review that blocks the merge - never a silent pass, skipped review,
or synthesized score. Every terminal outcome is posted as a check run on the
reviewed head SHA (score `s/5`, pass/fail vs the 5/5 bar, comment count, or the
redacted failure error).

Alternatives considered: (a) a GitHub Action only, with no App install -
rejected because check-run posting and least-privilege installs need the App
identity; (b) fail-open on auth errors (merge anyway or skip the review) -
rejected because an unauthenticated gate is no gate, and REQ-MR-04 makes
fail-closed machine-checkable.

### 4. Fix-loop cap 10; fixes authored by `github-actions[bot]`

The review-fix loop runs at most 10 fix rounds; without a passing 5/5 review by
then, the ship enters `blocked` and never merges. Loop-produced fixes are
committed as `github-actions[bot]`, keeping automation authorship visible and
auditable in PR history.

Alternative considered: unbounded retries until pass. Rejected: unbounded
loops burn budget, can oscillate between reviewers' findings forever, and
leave "still trying" PRs that are effectively blocked but reported as
in-progress. The cap makes termination observable (REQ-MR-03).

## Consequences

### Positive

- One gate, one contract: the merge bar (`5/5`, no comments) is enforced by
  the unchanged `mergeGate`, so Muse reviews are judged exactly like the
  Greptile reviews they replace.
- Fail-closed auth plus check-run verdicts make every silence visible: no
  token, no permission, or no posted check run all read as "not approved".
- The 10-round cap bounds cost and guarantees termination; `blocked` is an
  explicit state, not a stalled loop.
- The `muse.model` knob keeps the Ember migration a configuration change.

### Negative

- Strict 5/5 with zero comments keeps the bar high: any finding, however
  minor, blocks the merge until fixed or the loop caps out as `blocked`.
- A revoked OAuth token or App permission blocks all merges until restored;
  there is no degraded mode by design.
- `github-actions[bot]` authorship means loop fixes cannot be attributed to
  the human author; audit must join PR history with the check-run verdicts.
