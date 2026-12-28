<!-- openwiki:v1 {"module":".github","sourcesHash":"51e86d2772145a88a726df4f71a3742b912afba42f307fd587c502aaa12dc1cd","sourceSha":"2409bd7ff88b4e5151c2df2c00a8f006de4d165d","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures GitHub issue intake, dependency updates, code scanning, and the repository's CI, review, release, and maintenance workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` defines a `bug`-labelled form requiring host, ultrathink version, host version, reproduction steps, expected behaviour, actual behaviour, and a secrets-removed checkbox; logs are optional. `.github/ISSUE_TEMPLATE/feature_request.yml` defines an `enhancement`-labelled form requiring problem and proposal, with optional hosts and alternatives. `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and adds one contact link.
- `.github/dependabot.yml` configures four weekly grouped update streams, each capped at five open pull requests: GitHub Actions at the root, Bun at the root, Bun in `plugins/omp-token-opt`, and GitHub Actions under `kb`.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`, consumed by `.github/workflows/codeql.yml` for `javascript-typescript` and `python`.
- Workflows and their triggers: `.github/workflows/bazel.yml` on pull request, push to `main`, and dispatch; `.github/workflows/ci.yml` on push to `main`, pull request, and dispatch, with a `test` job and a six-adapter `conformance` matrix; `.github/workflows/codeql.yml` on push to `main`, pull request, and a Monday cron; `.github/workflows/kb-ping.yml` on push to `main`; `.github/workflows/muse-review.yml` on pull-request open/synchronize/reopen and dispatch with `pr_number`, `head_ref`, `head_sha`, `head_author`, and `hosted_swarm` inputs; `.github/workflows/mutation.yml` on a Monday cron and dispatch; `.github/workflows/openwiki.yml` on push to `main` and dispatch with `max_pages`; `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` on push to `main` and pull request; `.github/workflows/reconcile-schedule.yml` nightly and on dispatch; `.github/workflows/release.yml` on version-tag pushes; `.github/workflows/ultrathink-fix.yml` on dispatch with a required `pr` input.

## Contracts

- Most workflows declare top-level `permissions: contents: read`. Write access is job-scoped: `contents: write` in the `publish` job of `.github/workflows/openwiki.yml`, the `release` job of `.github/workflows/release.yml`, and the `fix` job of `.github/workflows/ultrathink-fix.yml`; `.github/workflows/muse-review.yml` grants its review job `contents: write`, `checks: write`, and `pull-requests: write`.
- Several pull-request jobs carry the same-repository guard `github.event.pull_request.head.repo.full_name == github.repository`, including the main jobs in `.github/workflows/bazel.yml`, `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/muse-review.yml`, `.github/workflows/policy.yml`, and `.github/workflows/security-scan.yml`.
- `.github/workflows/bazel.yml` fails if `MODULE.bazel.lock` is not tracked, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs its full gate set only on the `latest` Bun leg in several steps, while the test step runs on both Bun matrix legs; manifest drift, loop-contract drift, schema validation, core-boundary, credential-scan, and bridge-test steps fail the job on non-zero exit.
- `.github/workflows/kb-ping.yml` marks its ping step `continue-on-error: true`.
- `.github/workflows/openwiki.yml` sets `publishable=true` only when the wiki build exit status is 0 or 1, and the `publish` job requires that output.
- `.github/workflows/release.yml` matches only tags `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`; the `release` job needs `verify` and adds `--prerelease` when the tag contains a hyphen.
- `.github/workflows/ultrathink-fix.yml` proceeds only when dispatched from the default branch, the `pr` input is numeric, the pull request is open, its base and head SHAs are hexadecimal, the head ref is non-empty, and the head repository equals the repository; otherwise it outputs `proceed=false` or runs the `handoff` job.
- `.github/workflows/muse-review.yml` checks out the pull-request head with `persist-credentials: false`, separately checks out driver commit `aa65293ccc1069cd371b7158a594ee31d0d3ed46` into `.trusted-driver`, moves it under `$RUNNER_TEMP`, and installs its dependencies there.

## Connections

- Workflows invoke repository files including `scripts/kb-ping.ts`, `src/wiki/cli.ts`, `policy/check.sh`, `policy/projection-check.ts`, `policy/compliance-report.ts`, `src/workflow/reconcile.ts`, `scripts/reconcile-filing.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, and `tooling/secret-scan/scan.ts`.
- Runner selection depends on repository variables `CI_RUNNER`, `CI_REVIEW_RUNNER`, `KB_PING_URL`, `ULTRATHINK_STATE_DIR`, and `LINEAR_TEAM`; secrets referenced include `KB_PING_SECRET`, `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `MUSE_PANEL_SECRET`, `LINEAR_API_KEY`, `ULTRATHINK_MUSE_AUTH_DIR`, and `ULTRATHINK_MUSE_API_KEY`.
- External actions are referenced by full commit SHA throughout, and setup steps install Bun, Python, and Node versions declared per workflow.

## Review notes

- Check any change to `permissions`, job-level `if` guards, `persist-credentials`, concurrency groups, or checkout `ref` and `path` values, especially where a workflow both checks out pull-request code and consumes secrets.
- When action pins, Bun/Python/Node versions, or the pinned Muse version and `MUSE_SHA256` change, verify every workflow that repeats them, notably `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`.
- When a workflow adds or renames an invoked script, input, environment variable, secret, or repository variable, verify the corresponding file or configuration exists with matching names and exit-code handling.
- When issue templates or `.github/dependabot.yml` change, verify required field IDs, host option lists, directories, grouping patterns, and schedule values stay consistent across the files that repeat them.

<!-- openwiki:generated -->

## Files

- `.github/ISSUE_TEMPLATE/bug_report.yml`
- `.github/ISSUE_TEMPLATE/config.yml`
- `.github/ISSUE_TEMPLATE/feature_request.yml`
- `.github/codeql/codeql-config.yml`
- `.github/dependabot.yml`
- `.github/workflows/bazel.yml`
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
