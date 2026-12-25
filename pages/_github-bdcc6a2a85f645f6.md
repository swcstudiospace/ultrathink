<!-- openwiki:v1 {"module":".github","sourcesHash":"f1bb8db9599069b5da012e9ecdd39b5924a0cc95f969231c00afc42e736e138a","sourceSha":"5e6774fc63603bf5f2825fea31ec269b75b62b65","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase configures GitHub issue intake, dependency updates, CodeQL scope, and all Actions workflows for testing, review, security, release, and maintenance.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` defines a `bug`-labelled form with required host, ultrathink version, host version, steps, expected, actual, and secrets-attestation fields; `.github/ISSUE_TEMPLATE/feature_request.yml` defines an `enhancement`-labelled form with required problem and proposal fields and optional hosts and alternatives.
- `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and provides one security-vulnerability contact link.
- `.github/dependabot.yml` defines weekly Monday grouped updates, capped at five open PRs, for `github-actions` at `/`, `bun` at `/` and `/plugins/omp-token-opt`, and `github-actions` at `/kb`.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`, consumed by `.github/workflows/codeql.yml`.
- `.github/workflows/ci.yml` (`CI`), `.github/workflows/codeql.yml` (`CodeQL`), `.github/workflows/policy.yml` (`Policy`), and `.github/workflows/security-scan.yml` (`Security scan`) run on pushes to `main` and pull requests; `CI` and `CodeQL` also expose dispatch or scheduled entry points as shown in their `on:` blocks.
- `.github/workflows/kb-ping.yml` runs on pushes to `main`; `.github/workflows/openwiki.yml` runs on pushes to `main` and dispatch; `.github/workflows/muse-review.yml` runs on pull-request open/synchronize/reopen and dispatch; `.github/workflows/mutation.yml` runs weekly and on dispatch; `.github/workflows/reconcile-schedule.yml` runs nightly and on dispatch; `.github/workflows/release.yml` runs on `v[0-9]+.[0-9]+.[0-9]+` and prerelease tag pushes; `.github/workflows/ultrathink-fix.yml` is `workflow_dispatch` only.

## Contracts

- Most top-level workflows declare `permissions: contents: read`; write scopes are confined to named jobs, including the driver job in `.github/workflows/muse-review.yml`, `publish` in `.github/workflows/openwiki.yml`, `release` in `.github/workflows/release.yml`, and `fix` in `.github/workflows/ultrathink-fix.yml`.
- Several jobs are skipped for fork pull requests by the condition `github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`, present in `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/muse-review.yml`.
- `.github/workflows/ci.yml` matrices Bun `1.2.x` and `latest`; install, typecheck, lint, deslop, knip, and coverage steps are gated to `latest` or `matrix.bun` conditions as written, while the test, drift, schema, boundary, secret-scan, and Python bridge steps run unconditionally within that job.
- `.github/workflows/ultrathink-fix.yml` requires dispatch from the default branch for its `resolve` job, validates the PR input as digits, and sets `proceed=false` when the PR is not open, refs do not resolve, or the head repository differs; its paired `handoff` job runs on the inverse branch condition.
- `.github/workflows/muse-review.yml` exits the resolve step when PR number, ref, SHA, or author remains empty after event, input, and `gh pr view` resolution.

## Connections

- Workflows invoke repository entry points including `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/kb-ping.ts`, `scripts/mutate-workflow.ts`, `scripts/release-check.ts`, `scripts/security-gate.ts`, `scripts/reconcile-filing.ts`, `src/wiki/cli.ts`, `src/workflow/reconcile.ts`, `policy/check.sh`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, and `hosts/prime-agent/bridge_test.py`.
- `.github/workflows/muse-review.yml` checks out a separate driver at a pinned commit under `.trusted-driver` and runs `.trusted-driver/src/ship/muse-ci.ts` against the PR checkout; `.github/workflows/ultrathink-fix.yml` installs dependencies only in its `ultrathink-tool` checkout and checks out the PR head under `pr-workspace`.
- Jobs depend on SHA-pinned external actions for checkout, Bun, Python, Node, CodeQL, SARIF upload, and artifact transfer, plus runner variables `CI_RUNNER` and `CI_REVIEW_RUNNER` with `ubuntu-latest` fallbacks, and named secrets and variables for KB, Muse, Linear, and review hierarchy credentials.

## Review notes

- Check any permission widening, removal of `persist-credentials: false`, or movement of write-scoped steps into jobs that execute PR-controlled code, especially in `.github/workflows/muse-review.yml`, `.github/workflows/openwiki.yml`, `.github/workflows/release.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/ultrathink-fix.yml`.
- Check trigger, branch, tag-pattern, concurrency, and fork-gate changes for unintended runs or cancellations.
- Check Bun, Python, Node, action SHA, and Muse binary version/hash pins for consistency, including the duplicated Muse install blocks in `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`.
- Check new lockfiles or package directories against `.github/dependabot.yml` groups and directories, and new paths against `.github/codeql/codeql-config.yml` ignores.
- Check issue-form changes for required-field IDs and the host dropdown options remaining aligned between `.github/ISSUE_TEMPLATE/bug_report.yml` and `.github/ISSUE_TEMPLATE/feature_request.yml`.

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
