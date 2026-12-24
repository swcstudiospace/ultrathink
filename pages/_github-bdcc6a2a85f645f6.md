<!-- openwiki:v1 {"module":".github","sourcesHash":"65ca3dc7ac5897f4783f57239d180e53635e67261ece899c3920600811c19743","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module configures GitHub issue intake, automated checks, security scanning, review, wiki publishing, releases, and scheduled maintenance for the repository.

## Interface

Issue forms in `.github/ISSUE_TEMPLATE/bug_report.yml` and `.github/ISSUE_TEMPLATE/feature_request.yml` define labelled `bug` and `enhancement` intake with required host, version, reproduction, problem, and proposal fields; `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and adds a security-advisory contact link. `.github/dependabot.yml` schedules grouped weekly updates for `github-actions` at `/` and `/kb`, and for `bun` at `/` and `/plugins/omp-token-opt`. `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**` for CodeQL.

Workflows are invoked by GitHub events, not by code imports: `.github/workflows/ci.yml` on `push` to `main`, `pull_request`, and `workflow_dispatch`; `.github/workflows/codeql.yml` on `push`, `pull_request`, and a Monday cron; `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` on `push` to `main` and `pull_request`; `.github/workflows/kb-ping.yml` on `push` to `main`; `.github/workflows/muse-review.yml` on `pull_request` (`opened`, `synchronize`, `reopened`) and `workflow_dispatch` with `pr_number`, `head_ref`, `head_sha`, `head_author`, and `hosted_swarm` inputs; `.github/workflows/openwiki.yml` on `push` to `main` and dispatch with `max_pages`; `.github/workflows/mutation.yml` on a Monday cron and dispatch; `.github/workflows/reconcile-schedule.yml` nightly and on dispatch; `.github/workflows/release.yml` on tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`; `.github/workflows/ultrathink-fix.yml` only on `workflow_dispatch` with a required `pr` input.

## Contracts

Most workflows declare top-level `permissions: contents: read`; write access is job-scoped in `.github/workflows/muse-review.yml` (`contents: write`, `checks: write`, `pull-requests: write` for the review job), `.github/workflows/openwiki.yml` (`contents: write` only in `publish`), `.github/workflows/release.yml` (`contents: write` only in `release`), and `.github/workflows/ultrathink-fix.yml` (`contents: write` only in `fix`). Checkouts use `persist-credentials: false` except where noted by omission.

Fork pull requests are excluded from jobs running repository code by `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository` in `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/muse-review.yml`. Concurrency groups cancel superseded pull-request runs in CI, CodeQL, policy, and security scans, while `main`, scheduled, release-adjacent, and fix runs use `cancel-in-progress: false` or per-SHA/per-PR groups.

Failure behaviour is explicit in steps: `.github/workflows/ci.yml` exits 1 when `age`, `age-keygen`, or `rsync` is absent and when `git diff --exit-code -- plugin/generated` reports drift; `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` exit 1 on unresolved PR coordinates, a Muse manifest SHA-256 mismatch, or a failed `muse usage` preflight; `.github/workflows/openwiki.yml` only sets `publishable=true` for build exit codes 0 or 1, and `publish` requires that output; `.github/workflows/kb-ping.yml` marks its ping step `continue-on-error: true`; `.github/workflows/reconcile-schedule.yml` propagates reconcile exit 2, treats exit 0 as no filing, and files only when drift is reported; `.github/workflows/ultrathink-fix.yml` validates that `pr` is numeric, sets `proceed=false` for non-open, fork, or unresolvable PRs, checks that local `HEAD` still equals the reviewed head SHA, compares changed and staged file sets to the reported list, and pushes with `--force-with-lease` naming the reviewed head.

## Connections

Workflows pin third-party actions by SHA, including `actions/checkout`, `oven-sh/setup-bun`, `actions/setup-python`, `actions/setup-node`, `github/codeql-action/*`, and `actions/upload-artifact`/`download-artifact`. They depend on repository vars `CI_RUNNER`, `CI_REVIEW_RUNNER`, `KB_PING_URL`, and `LINEAR_TEAM`, and on secrets including `KB_PING_SECRET`, `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, and the BYO secrets in `.github/workflows/ultrathink-fix.yml`.

They execute in-repo entry points such as `scripts/kb-ping.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `policy/check.sh`, `src/wiki/cli.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, and `services/review-app/actions-fix.ts`. `.github/workflows/muse-review.yml` checks out a separate trusted driver at a pinned commit into `.trusted-driver` and runs its `src/ship/muse-ci.ts` against the pull-request checkout.

## Review notes

Check that action SHAs, Bun/Python/Node versions, and the paired `MUSE_VERSION`/`MUSE_SHA256` values in `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` change together. Check any widened `permissions`, removed fork guard, removed `persist-credentials: false`, or changed concurrency against the jobs that execute pull-request code. In `.github/workflows/ci.yml`, verify matrix-conditional install and check steps still cover both Bun legs and that plugin directories without root coverage keep explicit install and typecheck steps. In `.github/workflows/ultrathink-fix.yml` and `.github/workflows/muse-review.yml`, verify PR-controlled values still reach shells only through `env` and that trusted code remains separate from the PR checkout.

<!-- openwiki:generated -->

## Files

- `.github/ISSUE_TEMPLATE/bug_report.yml`
- `.github/ISSUE_TEMPLATE/config.yml`
- `.github/ISSUE_TEMPLATE/feature_request.yml`
- `.github/codeql/codeql-config.yml`
- `.github/dependabot.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/codeql.yml`
- `.github/workflows/kb-ping.yml`
- `.github/workflows/muse-review.yml`
- `.github/workflows/mutation.yml`
- `.github/workflows/openwiki.yml`
- `.github/workflows/policy.yml`
- `.github/workflows/reconcile-schedule.yml`
- `.github/workflows/release.yml`
- `.github/workflows/security-scan.yml`
- `.github/workflows/ultrathink-fix.yml`
