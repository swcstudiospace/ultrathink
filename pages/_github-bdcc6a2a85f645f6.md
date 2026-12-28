<!-- openwiki:v1 {"module":".github","sourcesHash":"ecb4ad26f6f689528cfd64a9d85c8f7f773e8a8dfbca120e386132e7b6acb274","sourceSha":"49776b80dcfdf04bcaccf87b806b2409df56886b","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures GitHub issue intake, dependency updates, CodeQL scope, and all automated checks, reviews, releases, and scheduled jobs for the repository.

## Interface

- Issue forms: `.github/ISSUE_TEMPLATE/bug_report.yml` requires host, ultrathink version, host version, reproduction steps, expected and actual behaviour, and a secrets-removed checkbox; `.github/ISSUE_TEMPLATE/feature_request.yml` requires problem and proposal, with optional hosts and alternatives. `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and adds one contact link.
- Dependency automation: `.github/dependabot.yml` defines weekly, grouped updates for `github-actions` at `/` and `/kb`, and for `bun` at `/` and `/plugins/omp-token-opt`, each with `open-pull-requests-limit: 5`.
- CodeQL scope: `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`.
- Workflows invoked by GitHub events: `.github/workflows/bazel.yml` on pull request, push to `main`, and dispatch; `.github/workflows/ci.yml` on push to `main`, pull request, and dispatch, plus a per-adapter `conformance` matrix job; `.github/workflows/codeql.yml` on push to `main`, pull request, weekly cron, with `javascript-typescript` and `python` legs; `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` on push to `main` and pull request; `.github/workflows/kb-ping.yml` on push to `main`; `.github/workflows/muse-review.yml` on pull request `opened`/`synchronize`/`reopened` and dispatch; `.github/workflows/openwiki.yml` on push to `main` and dispatch; `.github/workflows/release.yml` only on tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`; `.github/workflows/mutation.yml` on weekly cron and dispatch; `.github/workflows/reconcile-schedule.yml` on nightly cron and dispatch; `.github/workflows/ultrathink-fix.yml` only on dispatch with a required `pr` input.

## Contracts

- Most workflows set top-level `permissions: contents: read` and `persist-credentials: false` on checkout; write permissions appear only on specific jobs: `publish` in `.github/workflows/openwiki.yml`, `release` in `.github/workflows/release.yml`, `muse-review` in `.github/workflows/muse-review.yml`, and `fix` in `.github/workflows/ultrathink-fix.yml`.
- `.github/workflows/bazel.yml`, `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/muse-review.yml` skip pull requests whose head repository differs from `github.repository`. Third-party actions are referenced by full commit SHA throughout.
- `.github/workflows/bazel.yml` exits 1 when `MODULE.bazel.lock` is not tracked by git, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs a Bun `1.2.x`/`latest` matrix; `bun run check`, Biome, knip, coverage and deslop steps run only on `latest`, and the job exits 1 if `age`, `age-keygen`, or `rsync` is absent.
- `.github/workflows/muse-review.yml` exits 1 when PR number, ref, SHA, or author cannot be resolved, or when `isCrossRepository` is not `false`. `.github/workflows/openwiki.yml` sets `publishable=true` only when the wiki build exit status is 0 or 1, and `publish` runs only when that output is `true`. `.github/workflows/ultrathink-fix.yml` proceeds only from the default branch and on same-repository, open PRs with numeric input and hexadecimal SHAs; its push uses `--force-with-lease` against the resolved head SHA.
- `.github/workflows/release.yml` splits `verify` (read plus `checks: read`) from `release` (only job with `contents: write`, no checkout), and tags containing `-` receive `--prerelease`.

## Connections

- `.github/workflows/ci.yml` invokes `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, and `hosts/prime-agent/bridge_test.py`, and installs and typechecks `plugins/ultrathink-opencode` and `plugins/omp-token-opt`.
- `.github/workflows/kb-ping.yml` runs `scripts/kb-ping.ts`; `.github/workflows/muse-review.yml` checks out a pinned driver commit and imports `src/ship/muse-ci.ts`; `.github/workflows/openwiki.yml` runs `src/wiki/cli.ts`. `.github/workflows/policy.yml` runs `policy/check.sh`, `policy/projection-check.ts`, and `policy/compliance-report.ts`; `.github/workflows/reconcile-schedule.yml` runs `src/workflow/reconcile.ts` and, on drift, `scripts/reconcile-filing.ts`; `.github/workflows/mutation.yml` runs `scripts/mutate-workflow.ts`. `.github/workflows/release.yml` and `.github/workflows/security-scan.yml` run `scripts/security-gate.ts` from an `origin/main` worktree, and `release.yml` also runs `scripts/release-check.ts`.

## Review notes

- Check any change to job `permissions`, the fork guard condition, `persist-credentials`, or the pinned driver commit in `.github/workflows/muse-review.yml` and the `origin/main` worktree pattern in `.github/workflows/release.yml` and `.github/workflows/security-scan.yml`.
- Check that new steps in `.github/workflows/ci.yml` respect the Bun matrix gating, and that new files under `kb/` are not accidentally brought into CodeQL or test scope.
- Check concurrency groups and `cancel-in-progress` values when editing triggers, especially `false` in `.github/workflows/muse-review.yml`, `.github/workflows/openwiki.yml`, and `.github/workflows/ultrathink-fix.yml`.
- When adding a package directory or lockfile, check `.github/dependabot.yml` coverage against the install and typecheck steps that reference it.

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
