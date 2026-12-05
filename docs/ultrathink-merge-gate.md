# Ultrathink merge gate

Merge to `main` requires **Ultrathink 5/5 plus all green CI**.
Greptile review is skipped by explicit policy, never silently.

## The gate

- The `Ultrathink review` check-run concludes `success` only when the
  head SHA scores exactly 5/5. Anything else — sub-5 score, reviewer
  error, exhausted budget, missing secret — concludes `failure` with
  the reason in the summary.
- Branch protection on `main` (admin only) must list `Ultrathink
  review` as required and must NOT list any Greptile check. Today
  `main` carries no branch protection at all, so this gate is
  enforced by `ultrathink-ship merge` (`minScore: 5`,
  `requireNoComments: true`, green CI) until protection is added.
- The ship gate reads the configured reviewer (`ship.reviewer`).
  This repo uses `"muse"`; the CI workflow always runs the Ember
  core regardless of ship config.

## The fix loop (CI-assisted)

1. Review posts score plus blocking findings on the PR.
2. A maintainer (or Omp agent session) pushes fixes to the same
   branch. Each `synchronize` re-runs review on the new SHA;
   superseded runs cancel via concurrency.
3. Each run counts prior `<!-- ultrathink-review -->` comments as
   its attempt number. Past `MAX_REVIEW_ATTEMPTS` (default 10) the
   job posts a HITL escalation comment (links the Linear issue and
   Notion row) and exits 1 instead of reviewing.
4. At 5/5 with green CI, merge via PR as usual. The bot never pushes
   fix commits and never merges; forks are read-only.

## Re-running

Push to the PR, or run the workflow manually (`workflow_dispatch`
with the `pr` number). Re-running the same SHA reproduces the same
verdict inputs; the score is deterministic per SHA, not per run.
