# Install the Ultrathink GitHub App

Registers the **Ultrathink** app owned by Spectrum Web Co (`swcstudiospace`) so
pull requests get the Muse review from ADR-0020. Follow the clicks in order;
nothing here needs the command line except generating the webhook secret.

## 1. Prerequisites

- You are an organization owner of `swcstudiospace` (only owners can register
  and install apps on the organization).
- You know the public HTTPS URL your webhook host listens on, ending in
  `/webhooks/github` (for example `https://hooks.example.com/webhooks/github`).
- The subscription OAuth token the review uses in CI (kept in Actions
  secrets; a missing or invalid token fails the review closed, never silently
  passes — see ADR-0020).

## 2. Register the app

1. Sign in to GitHub as the organization owner.
2. Open `https://github.com/organizations/swcstudiospace/settings/apps/new`.
3. Fill in:
   - **GitHub App name**: `Ultrathink`.
   - **Homepage URL**: `https://github.com/swcstudiospace/claude-ultrathink`.
   - **Webhook URL**: your host URL from step 1, replacing the
     `https://REPLACE-WITH-YOUR-HOST/webhooks/github` placeholder in
     `src/github-app/manifest.json`. (That placeholder is intentional: the
     manifest cannot know your host, so edit it here at install time.)
   - **Webhook secret**: generate one now and keep it; you will store it on
     the host in step 4:
     `openssl rand -hex 32`
   - **Redirect on update**: leave checked (points back at the repository).
4. Under **Permissions**, set exactly these (ADR-0020 least privilege —
   the App never writes code; fix-loop commits go through the Actions
   `GITHUB_TOKEN`, not the App):
   - **Checks**: Read and write (posts the pass/fail check run on each
     reviewed head SHA).
   - **Contents**: Read-only (reads diffs).
   - **Pull requests**: Read-only (reads PR metadata).
   - **Actions**: Read and write (dispatches the review workflow).
   - Leave everything else at **No access** (`metadata` read access is
     automatic and cannot be removed).
5. Under **Subscribe to events**, check exactly:
   - `pull_request`
   - `pull_request_review`
   - `check_suite`
   - `check_run`
   - `issue_comment`
6. Choose **Only on this account** (or **Any account** if you run Ultrathink
   for others), then click **Create GitHub App**.

These settings mirror `src/github-app/manifest.json`; if the two ever
disagree, the registered app wins and the manifest must be updated to match.

## 3. Install the app

1. On the app's page, click **Install App** in the left sidebar.
2. Pick the `swcstudiospace` organization (or your account).
3. Choose **Only select repositories** and pick the repositories the review
   should gate, then click **Install**.

## 4. Wire the secrets and the trigger

1. On the webhook host, store the webhook secret from step 2 so signature
   verification reads it (the `GITHUB_APP_WEBHOOK_SECRET`
   environment variable). The host must reject any delivery whose
   `x-hub-signature-256` does not verify — fail closed.
2. In each gated repository, add the subscription OAuth token to **Settings →
   Secrets and variables → Actions** as a secret (the name the review
   workflow expects). CI auth is fail closed: a missing, empty, invalid, or
   expired token yields an explicit `failed` review that blocks the merge.
3. The app's webhook routes `pull_request` opened/synchronize,
   `check_suite` requested, the Fix with Muse check-run action and a
   `/fix-with-Muse` PR comment to a `workflow_dispatch` of `muse-review.yml`
   (see `buildWorkflowDispatch` in `src/github-app/webhook.ts`), and that
   workflow runs the existing ship review, `bun src/ship/muse-ci.ts`. No
   second runner: the webhook triggers, the ship gate reviews.
   Pull requests from forks are never dispatched: the workflow would run the
   fork's code next to the repository's secrets.

## 5. Verify

1. Open a test PR in an installed repository.
2. Confirm a check run appears on the head commit with the score (`s/5`),
   pass/fail against the 5/5 bar, and comment count.
3. Push a fix and confirm the `synchronize` delivery triggers a fresh review
   of the new head (reviews are bound to the exact head SHA).

## What the app does after install

- Scores every opened/updated PR head through the ship gate: 5/5 with zero
  open comments merges (when auto-merge is on), anything else goes back to
  the agent, and after 10 fix rounds without a pass the ship blocks.
- Loop fixes are committed as `github-actions[bot]` via the Actions
  `GITHUB_TOKEN`, keeping automation authorship visible in PR history.
- Details: `docs/adr/0020-muse-code-review.md`.
