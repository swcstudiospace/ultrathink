# Installing Muse Review (Ultrathink)

Muse Review is this org's primary PR review gate: a review-fix-re-review
loop that scores each head SHA out of 5, posts the verdict as the
**Ultrathink Muse Review** check-run, and arms auto-merge only at 5/5 with
all other CI green. It replaces Greptile, which is skipped by explicit
policy. This doc covers installation for a repository; the gate semantics
live in docs/ultrathink-merge-gate.md.

(Ported from PR #399 and updated to the shipped design.)

## Setup

1. **Install the GitHub App** "Ultrathink by SWC Studio" on the repository.
   The App carries the check-run, comment and Actions permissions the
   driver needs; its identity is deliberately decoupled from any user's
   own Muse login.
2. **Provide the Muse credential as the org secret MUSE_AUTH_JSON**:
   the contents of the muse CLI's credentials file (auth.json). The
   workflow writes it to the runner's ~/.config/muse/auth.json (mode
   0600, masked, never uploaded as an artefact) before the review step
   and fails closed when preflight fails. A bare token environment
   variable is NOT read by the muse CLI — that mismatch was the original
   "no auth on PRs" failure, and this file-based route is the fix. For
   the webhook host lane, per-user Muse subscription tokens can instead
   be enrolled in the host token store, keyed by GitHub login, with the
   shared secret as fallback; resolution fails closed when neither
   exists.
3. **Add the caller workflow.** This repository runs
   .github/workflows/ultrathink-review.yml (plus ultrathink-fix.yml for
   fix rounds); enrolled repositories add the standard muse-review.yml
   caller from the org template, which pins the reviewer from this
   repository. Review runs on opened, synchronize and reopened, on
   workflow_dispatch, from the /fix-with-Muse PR comment command
   (repository OWNER/MEMBER/COLLABORATOR only), and from the
   "Fix with Muse" check-run action.
4. **Branch protection is optional.** No required checks are set by
   default; the driver itself honours the verdict — it posts the check
   run before any merge step and arms auto-merge only on a passed 5/5
   verdict. An unpostable verdict fails the run and arms nothing.

## States

- **Installed**: a PR gets the Ultrathink Muse Review check-run plus
  one marker comment (<!-- ultrathink-review -->) per head SHA with the
  score, findings and next action.
- **Not installed**: no caller workflow or no credential. The PR shows
  no Ultrathink check; the merge gate refuses to treat a missing check
  as approval.
- **Permissions denied**: a declined scope surfaces as the step that
  needed it (for example a 403 on comments or check-runs). Grant the
  scope to the App installation or the workflow permissions block and
  re-run.

## Costs

Reviews run under the existing Muse subscription via the CLI login
(the Muse Code Max pool). The metered Meta Model API is deliberately
not used for CI: API keys bill per token, separately from any
subscription. No per-seat or per-token third-party reviewer billing is
introduced.
