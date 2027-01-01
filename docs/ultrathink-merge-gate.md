# Ultrathink merge gate

The gate law (owner ruling, 2026-12-29): a PR is done when CI is green,
the review leg has run, and its findings are honestly dispositioned -
fixed, or evidenced stale at the head. The review score is **recorded as
achieved**; it is a signal, not a bar. On top of that law, Candidate B
(VEYRA W4 pilot, adopted 2027-01-01) governs how the review loop spends
its rounds: discriminating rounds stop at the first quiet round, and the
remaining verification is one absolute check at the final revision.

Greptile review is skipped by explicit policy, never silently.

## The gate

- The **Ultrathink Muse Review** check-run (src/ship/muse-check.ts)
  posts the verdict for each reviewed head. Its conclusion follows the
  judged score - the driver-computed score in gate mode, the reviewer's
  self-assessed score in shadow mode - and only a judged 5/5 concludes
  success. In shadow mode the check fails closed whatever the judged
  score (owner ruling F-19, 2026-12-31): a self-assessed number is never
  posted as a passing check. A reviewer error or a missing credential
  concludes failure or `action_required` with the reason in the summary;
  no score is ever fabricated.
- The merge gate itself (src/ship/merge.ts `mergeGate`) requires a
  completed review of the current head, the PR open and mergeable, and
  CI checks passing - judged by the driver in-run, because no repo has
  required checks configured and GitHub auto-merge alone would not hold
  a merge for red or pending CI (owner ruling, 2026-12-08). The score
  side of the gate has exactly three shapes:
  1. **Ordinary**: the gating score meets the configured minimum and,
     with `requireNoComments`, no comments are open.
  2. **Findings-return exemption** (owner ruling, 2026-12-29): when the
     ledger's recorded final score covers the head - the originating
     session's fix-up push, scored once more - the score and the
     open-comments checks do not gate; the recorded score is reported
     exactly as achieved.
  3. **Candidate B acceptance** (below): a quiet round's head whose
     absolute check passed merges with its score recorded as achieved.
- The reviewer of record is Muse, running the org-standard engine
  (Muse Spark 1.3 Contributor for Actions, with the Ultrathink model
  router's escalation tiers behind it). The ship configuration's
  reviewer is muse (ADR-0020); Greptile is not consulted.

## The fix loop (CI-driven)

A PR labelled `muse:no-fix` is reviewed and gated as usual but gets no
automated fix commits (the operator fixes it by hand); remove the label
to resume the loop. If the label lookup fails (gh outage) the loop stays
on, as it is by default.

1. Review posts the score plus its findings on the PR; the findings are
   reconciled into the PR's ledger, each with a severity (blocker,
   major, minor, nit - an unclassified finding counts as major).
2. The driver pushes fix commits to the same branch (bot identity) and
   the new head is re-reviewed. Rounds count **cumulatively per PR**
   across runs, seeded from the ledger, so a re-invoked run resumes the
   count instead of resetting it.
3. The loop is convergence-bounded (a fixer that commits nothing, or a
   fix returning to an already-reviewed head or tree, stops it) **and**
   hard-capped: `ULTRATHINK_REVIEW_MAX_ROUNDS` (default 5) bounds the
   cumulative rounds. Tier escalation triggers at 2 unresolved rounds,
   well before the cap; the workflow job window (360 minutes) is the
   outer bound.
4. At the cap, the outstanding findings are **returned to the
   originating session** in a PR comment and recorded in the ledger -
   no Session Lane handoff. That session's fix-up push gets one final
   scoring pass and merges on green CI under the findings-return
   exemption, whatever score it records.
5. A round that passes (the gate's review side satisfied) stops the
   loop at once; a passing round is never refused by the cap.

## Candidate B: the quiet-round stop (adopted 2027-01-01)

Candidate B is the estate review policy of record (VEYRA W4 pilot,
passes 1-3; adoption record in the VEYRA programme's pilot folder). It
changes how the loop spends rounds, and what accepts a head the rounds
leave below the score minimum:

- **Quiet round**: a completed round that raises **no new blocker or
  major finding** in the ledger. A re-raise of a finding an earlier
  round already raised is not new - the driver's known stale re-raises
  are exactly what the quiet round discounts. A re-raise at a HIGHER
  severity than any earlier raise of the same finding is new (an
  escalation is fresh signal, not repetition). Before a B-accepted
  head arms, the driver also waits for the head's rollup label to
  sustain (a late-starting workflow flips it back to pending), then
  re-evaluates the absolute check at that head.
- On a quiet round, discriminating rounds **stop**. The remaining
  verification is **one absolute check at the final revision**: the CI
  check-runs at the final head must show nothing red outside the task's
  baseline-red set and the evidenced carry-overs, with review checks
  excluded by name (a name containing "Muse Review", or equal to
  "Review"). At the judged head, "red" is every terminal non-success
  conclusion (failure, timed_out, cancelled, action_required,
  startup_failure) - the verdict replaces the plain CI rollup under a
  Candidate B acceptance, and the rollup treats those conclusions as
  failing, so the check is at least as strict as what it replaces. The
  samples' baseline-red qualification counts FAILURE conclusions only,
  exactly as section 5 adjudicates. Check-runs are read paginated to
  the API's total; a read that cannot complete makes the check
  unavailable, never a pass. The head observation must also be
  complete: at least one judged run present and none still in
  progress - a half-run or empty head is unavailable, not a pass
  (the rollup alone reads "failing" the moment one leg fails, even
  with others pending, so it cannot be the settle evidence).
- **Baseline-red, corrected section 5**: the set is computed per task
  from the 6 same-repo merge commits nearest in time to the task's
  merge moment (for a live PR, the evaluation time), the task itself
  excluded; a check name qualifies when it concludes FAILURE in at
  least max(1, round(2n/3)) of the samples (6 samples: 4), observed at
  each sample's merge-commit check-runs. A frame of fewer than 3 merges
  leaves the set empty by declaration. Carry-overs, evidenced in the
  pilot independently of sampling: the ultrathink Bun/Bazel legs, and
  the agent-substrate Typecheck legs for merges inside the
  2026-12-30T17:24:07Z to 2026-12-31T01:11:00Z broken-tree window.
- If the absolute check **passes**, the head is accepted: the loop ends
  as passed with the round's score recorded as achieved, and the merge
  gate takes the acceptance for that head (the score and open-comments
  checks do not gate; the PR-open, mergeable and completed-review
  conditions still apply in full). Before arming, the driver waits for
  the head's checks to conclude and **re-evaluates the absolute check
  at the merge head** - the loop-time verdict justified stopping the
  rounds; the merge-time evaluation judges the merge.
- If the absolute check **fails**, the loop settles needs-fixes naming
  the checks red beyond the baseline-red set: that is the PR's own red
  CI, which no finding fix applies to and nothing merges over.
- If the absolute check **cannot run** (a gh read fails), the round
  falls back to the baseline rules: no acceptance is ever taken from a
  check that did not run.
- The cap and the caller's stop keep their precedence: a quiet round
  that lands on the cap round hands off at the cap, exactly as the
  baseline loop does. If no quiet round occurs before the final round,
  the loop is the baseline loop unchanged.
- The adopted exposure rides with the policy, on the record: in the
  pilot, 3 blocker/major findings were raised in rounds after the quiet
  round (weighed material by the adjudicator). The absolute check at
  the final revision is the mitigation - a defect a later fix commit
  introduces shows up there as red CI or not at all.

The local ship CLI lane runs the baseline loop only: it supplies no
absolute check, so no quiet round is ever judged there.

## Re-running

Push to the PR, comment /fix-with-Muse, use the "Fix with Muse"
check-run action, or run the workflow manually (workflow_dispatch
with the pr number). Re-running the same SHA reproduces the same
verdict inputs; the score is a property of the SHA, not of the run.
