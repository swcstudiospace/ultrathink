# Requirements Spec: Muse Code Review module (Greptile replacement)

Status: draft for implementation. Branch: `feat/muse-code-review-gate`.
Scope: the Muse Code Review module that replaces Greptile in the ship gate
(`src/ship/muse-review.ts`, `ReviewResult`, `merge.ts` minScore/5).
Locked inputs (HITL): review model = `muse-spark-1.3-contributor` via the
`muse.model` knob (Ember later); CI auth = subscription OAuth token in Actions
secrets, fail closed; vehicle = installable GitHub App now; fix-loop cap 10;
fixes committed as `github-actions[bot]`.

## 1. Goal

Replace the Greptile review step with a Muse review step that reports the same
`ReviewResult` contract, so the existing merge gate judges it alike: only a
5/5 review with no open comments merges, the review-fix loop terminates, auth
failures block instead of passing silently, and every verdict is posted as a
check run from an installable GitHub App.

## 2. Scope

In scope: score contract; merge bar; fix-loop cap; OAuth-token auth fail-closed;
check-run verdict posting; App install and permission acceptance.
Out of scope: `muse.model` knob mechanics; Ember model migration; Greptile
removal; the rest of the ship pipeline (assess, PR body, merge strategies).

## 3. Requirements (every MUST is machine-checkable)

### REQ-MR-01 - Strict 0..5 integer confidence scores

MUST: the review MUST emit an integer score `s` with `0 <= s <= 5`; a score of
5 MUST carry zero comments and any score below 5 MUST carry at least one
comment, so the score always matches the findings.

- Given a completed diff review with no issues found
  When the review result is produced
  Then `status` is `"completed"`, `score` is `5`, and `comments` is empty.
- Given a completed diff review with at least one issue found
  When the review result is produced
  Then `status` is `"completed"`, `score` is an integer in `0..4`, and
  `comments` is non-empty.
- Given a review output whose score is non-integer or outside `0..5`, or a
  score of 5 with comments, or a score below 5 with no comments
  When the output is parsed
  Then the result is `status: "failed"` with a short redacted error, never a
  completed score.

### REQ-MR-02 - 5/5 merge bar

MUST: the merge gate MUST require `minScore = 5` with `requireNoComments =
true`; any completed review below 5/5 or with open comments MUST block the
merge.

- Given ship config with `minScore: 5` and `requireNoComments: true`
  When the latest review is completed with score `5` and zero comments on the
  current head SHA with CI passing
  Then the merge gate returns `ok: true`.
- Given the same config
  When the latest review has score `< 5` or a non-empty comment list
  Then the merge gate returns `ok: false` with a reason naming the score or
  the open comment count, and no merge is attempted.

### REQ-MR-03 - Review-fix loop capped at 10 rounds, then merge blocked

MUST: the review-fix loop MUST stop after at most 10 fix rounds; when the cap
is reached without a passing review, the ship MUST enter `blocked` and MUST NOT
merge.

- Given a PR whose completed reviews never pass (score `< 5` or open comments)
  When the 10th fix round completes without passing
  Then the ship phase becomes `blocked` with a reason naming the round cap,
  and the merge is not attempted.
- Given a PR that passes review on round `N <= 10`
  When the passing review lands on the current head SHA
  Then the loop stops at round `N` and the merge gate is evaluated normally.
- Given a loop that already ran 10 fix rounds
  When any further fix is proposed without a new passing review
  Then no 11th round runs and the ship stays `blocked`.

### REQ-MR-04 - OAuth-token auth fail-closed

MUST: review execution MUST authenticate with the subscription OAuth token
from Actions secrets; a missing, empty, or invalid token MUST produce an
explicit `failed` review and block the merge - never a silent pass, a skipped
review, or a completed score.

- Given CI runs with no OAuth token configured (missing or empty secret)
  When the review step executes
  Then the review result is `status: "failed"` with an error naming the
  missing token, and the merge gate returns `ok: false`.
- Given CI runs with an invalid or expired OAuth token
  When the review step executes
  Then the review result is `status: "failed"` with a short redacted error
  (at most 200 chars per line, secrets redacted), and the merge gate returns
  `ok: false`.
- Given any `failed` review for auth reasons
  When the merge gate is evaluated
  Then the gate returns `ok: false` with reason `review failed`, regardless of
  prior passing reviews on older commits.

### REQ-MR-05 - Check-run verdict posting

MUST: every terminal review outcome (completed or failed) MUST be posted as a
check run on the reviewed head SHA carrying the verdict (score `s/5`, pass/fail
against the 5/5 bar, and comment count); a missing check run MUST be treated
as "verdict not published".

- Given a completed review with score `s` and `c` comments on head SHA `H`
  When the review finishes
  Then a check run is posted on `H` reporting `s/5`, pass (`s == 5` and
  `c == 0`) or fail otherwise, and `c`.
- Given a failed review on head SHA `H`
  When the review finishes
  Then a check run is posted on `H` reporting failure with the short redacted
  error, and the merge gate still returns `ok: false`.
- Given a head SHA with no posted check run for the latest review
  When merge readiness is evaluated
  Then the verdict counts as not published and the merge is not attempted.

### REQ-MR-06 - App install and permission acceptance

MUST: the module MUST ship as an installable GitHub App whose install
acceptance requires exactly the permissions the module uses (checks: write;
pull requests: read; contents: read) and no more; installs missing any
required permission MUST fail closed at review time.

- Given a fresh install of the GitHub App on a repository
  When the install completes with checks-write, pulls-read, and contents-read
  granted
  Then the review step can post check runs and read diffs, and the acceptance
  install test passes.
- Given an install that withholds or revokes any required permission
  When the review step executes
  Then the review result is `status: "failed"` naming the missing permission,
  and the merge gate returns `ok: false` (fail closed, never a silent pass).

## 4. Fix authorship

Fixes produced by the review-fix loop are committed as `github-actions[bot]`
(automation authorship, auditable in the PR history). This is a record of the
locked decision, not a separate testable requirement.

## 5. Traceability

| Requirement | Covers | ADR |
|---|---|---|
| REQ-MR-01, REQ-MR-02 | strict scores, 5/5 merge bar | ADR 0020 §1, §2 |
| REQ-MR-03 | loop cap 10, blocked merge | ADR 0020 §4 |
| REQ-MR-04 | OAuth fail-closed | ADR 0020 §3 |
| REQ-MR-05 | check-run verdicts | ADR 0020 §3 |
| REQ-MR-06 | App install/permissions | ADR 0020 §3 |
