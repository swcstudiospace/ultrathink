# Ultrathink merge gate

Merge to main requires **Muse Review 5/5 plus all green CI**.
Greptile review is skipped by explicit policy, never silently.

(Ported from PR #399 and updated to the shipped design.)

## The gate

- The **Ultrathink Muse Review** check-run (src/ship/muse-check.ts)
  concludes success only when the head SHA scores exactly 5/5. A sub-5
  score, a reviewer error or a missing credential concludes failure
  with the reason in the summary.
- The CI driver (src/ship: muse-review, muse-fix-loop, muse-check)
  posts the verdict check-run BEFORE any merge step. When review
  passes at 5/5 it arms GitHub auto-merge, which completes the merge
  once the remaining checks pass; if the verdict cannot be posted, the
  run fails and nothing is armed.
- The reviewer of record is Muse, running the org-standard engine
  (Muse Spark 1.3 Contributor for Actions, with the Ultrathink model
  router's escalation tiers behind it). The ship configuration's
  reviewer is muse (ADR-0020); Greptile is not consulted.

## The fix loop (CI-driven)

A PR labelled `muse:no-fix` is reviewed and gated as usual but gets no
automated fix commits (the operator fixes it by hand); remove the label to
resume the loop. If the label lookup fails (gh outage) the loop stays on, as
it is by default.

1. Review posts the score plus blocking findings on the PR.
2. The driver pushes fix commits to the same branch (bot identity,
   subject convention "fix: ultrathink review round for #N") and the
   new head SHA is re-reviewed. The Actions fix lane counts prior
   rounds from branch history, so the count survives ephemeral
   runners. Comment-based surfaces count rounds from the marker
   comments instead; the pure helpers for that live in
   src/review/attempts.ts.
3. The loop is **convergence-bounded**: it iterates while rounds
   produce fixes or score movement. There is no fixed round cap (the
   earlier cap of 10 was removed by owner ruling; a PR that needs
   more rounds to reach 5/5 must not fail the objective on a
   counter). The workflow job window (360 minutes) is the only outer
   bound. Before each fix the driver also asks whether another round is
   a meaningful attempt; when it is not (a finding that survives its
   fixes, a repeating pattern, a stalled score) the PR waves out to an
   AI surface and the fixer stands down ([review continuum](review-continuum.md)).
4. At 5/5 with green CI, auto-merge completes the merge. Fork PRs are
   read-only: no secrets, no fix pushes, no merge arming.

## Re-running

Push to the PR, comment /fix-with-Muse, use the "Fix with Muse"
check-run action, or run the workflow manually (workflow_dispatch
with the pr number). Re-running the same SHA reproduces the same
verdict inputs; the score is a property of the SHA, not of the run.
