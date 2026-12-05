# Install Ultrathink review

Ultrathink review is the repo's Greptile replacement: a GitHub Actions
workflow (`.github/workflows/ultrathink-review.yml`) that reviews each PR
with the Muse Ember model under the team's Muse Code subscription and
posts a strict 0–5 confidence score. There is no separate server to host
and no marketplace install: enabling it is adding the workflow file plus
one secret, then requiring its check in branch protection.

## What you accept

| Scope | Used for | If declined |
|---|---|---|
| `contents: read` | Checkout the PR head to compute the diff | Workflow cannot read code; review errors |
| `pull-requests: write` | Upsert the one review comment per head SHA | No PR comment; check-run still posts |
| `checks: write` | Post the `Ultrathink review` check-run | No gate signal; the PR cannot be gated |

Fork PRs run read-only: the workflow skips when the head repo is not
this repository, so no secret or write path touches untrusted forks.

## Setup

1. Add the repository secret `MUSE_AUTH_TOKEN` (Settings → Secrets →
   Actions): the team's Muse Code subscription credential the `muse`
   CLI uses for headless review. Without it the job fails closed with
   `MUSE_AUTH_TOKEN secret is not set` instead of inventing a score.
2. Keep `.github/workflows/ultrathink-review.yml` on the default
   branch. Review runs on `opened`, `synchronize`, `reopened`, and
   manual `workflow_dispatch` (optional `pr` input).
3. Require the `Ultrathink review` check in branch protection for
   `main` (admin only), alongside the existing required CI checks.
   Remove Greptile as a required check explicitly; the Greptile trial
   on this org is dead and only posts "trial ended" comments.

## States

- **Installed**: a PR gets the `Ultrathink review` check-run plus one
  `<!-- ultrathink-review -->` comment per head SHA with score,
  findings, and next action.
- **Not installed**: no workflow file or no secret. The PR shows no
  Ultrathink check; the merge gate section below refuses to treat a
  missing check as approval.
- **Permissions denied**: a declined scope surfaces as the step that
  needed it (`gh api` 403 on comments or check-runs). Grant the scope
  in the workflow's `permissions` block and re-run.

## Costs

Reviews run under the existing Muse Code subscription. No per-seat
or per-token third-party reviewer billing is introduced by this
workflow.
