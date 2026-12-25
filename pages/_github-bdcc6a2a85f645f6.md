<!-- openwiki:v1 {"module":".github","sourcesHash":"c55ea78130c6c456663dfdfe8fcad0a9a546cb976b33ff4d0b3429c7fb262bf1","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures GitHub issue intake, dependency automation, and the repository's CI, review, security, release, and maintenance workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `.github/ISSUE_TEMPLATE/config.yml` are consumed by GitHub's issue UI; `config.yml` sets `blank_issues_enabled: false` and adds a security-advisory contact link.
- `.github/dependabot.yml` is consumed by Dependabot with four weekly grouped updates: `github-actions` at `/`, `bun` at `/`, `bun` at `/plugins/omp-token-opt`, and `github-actions` at `/kb`.
- `.github/codeql/codeql-config.yml` is passed as `config-file` by `.github/workflows/codeql.yml`; it sets `paths-ignore: [kb/**]`.
- Workflows are entry points triggered by GitHub events: `.github/workflows/bazel.yml` on pull request, push to `main`, and dispatch; `.github/workflows/ci.yml` on push to `main`, pull request, and dispatch, exporting jobs `test` and `conformance`; `.github/workflows/codeql.yml` on push to `main`, pull request, and cron `17 4 * * 1`; `.github/workflows/kb-ping.yml` on push to `main`; `.github/workflows/muse-review.yml` on pull request `opened`/`synchronize`/`reopened` and dispatch with inputs `pr_number`, `head_ref`, `head_sha`, `head_author`, `hosted_swarm`; `.github/workflows/mutation.yml` on cron `0 6 * * 1` and dispatch; `.github/workflows/openwiki.yml` on push to `main` and dispatch, with `build` output `publishable` consumed by `publish`; `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` on push to `main` and pull request; `.github/workflows/reconcile-schedule.yml` on cron `37 5 * * *` and dispatch; `.github/workflows/release.yml` on tags `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`, with `verify` feeding artifact `release-evidence` to `release`; `.github/workflows/ultrathink-fix.yml` on dispatch only, with `resolve` outputs `proceed`, `pr_number`, `base_sha`, `head_sha`, `head_ref` consumed by `fix`.

## Contracts

- Bug reports require `host`, `ultrathink-version`, `host-version`, `steps`, `expected`, `actual`, and the `secrets` checkbox; feature requests require `problem` and `proposal`.
- Most workflows default to `permissions: contents: read`, set `persist-credentials: false` on checkout, and skip pull requests from forks via `github.event.pull_request.head.repo.full_name == github.repository`.
- `.github/workflows/bazel.yml` exits 1 if `MODULE.bazel.lock` is not committed, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs a Bun `1.2.x`/`latest` matrix; install with `--frozen-lockfile`, type checks, Biome, knip, coverage, and loop-contract checks run only on `latest`, while `bazel.yml`, `codeql.yml`, and `security-scan.yml` use fixed action SHAs.
- `.github/workflows/muse-review.yml` exits 1 when PR coordinates cannot be resolved or `isCrossRepository` is not `false`, verifies the Muse manifest SHA against pinned `MUSE_SHA256` before install, checks out the trusted driver at `440ff779cba2a922ae46d8e6516e0741fd61e567` outside the PR tree, and invokes `main` from `src/ship/muse-ci.ts` in that driver.
- `.github/workflows/kb-ping.yml` runs its ping step with `continue-on-error: true`.
- `.github/workflows/openwiki.yml` sets `publishable=true` only when `src/wiki/cli.ts` exits 0 or 1, and `publish` runs only when that output is `true`; `publish` has `contents: write` and performs no checkout.
- `.github/workflows/release.yml` `release` job has `contents: write`, `needs: verify`, downloads `release-evidence`, adds `--prerelease` when the tag contains `-`, and calls `gh release create --verify-tag`.
- `.github/workflows/ultrathink-fix.yml` runs `resolve` only on the default branch, otherwise runs `handoff`; `resolve` rejects non-numeric `pr` input with exit 1, sets `proceed=false` for non-open, fork, or unresolvable PRs, and `fix` pushes with `--force-with-lease` naming the reviewed head SHA.

## Connections

- Workflows invoke repository paths including `scripts/kb-ping.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/mutate-workflow.ts`, `scripts/reconcile-filing.ts`, `scripts/release-check.ts`, `scripts/security-gate.ts`, `src/wiki/cli.ts`, `src/workflow/reconcile.ts`, `policy/check.sh`, `policy/projection-check.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, `hosts/prime-agent/bridge_test.py`, `plugins/ultrathink-opencode/package.sh`, and `services/review-app/actions-fix.ts`.
- Runners use `vars.CI_RUNNER`, `vars.CI_REVIEW_RUNNER`, Bun, Python 3.10 or 3.12, Node 22.x, and secrets or variables including `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, `ULTRATHINK_MUSE_AUTH_DIR`, and `ULTRATHINK_MUSE_API_KEY`.

## Review notes

- Check any widening of `permissions`, removal of fork guards, `persist-credentials: false`, concurrency groups, or trusted-main/trusted-driver checkouts, especially in `.github/workflows/security-scan.yml`, `.github/workflows/release.yml`, `.github/workflows/muse-review.yml`, and `.github/workflows/ultrathink-fix.yml`.
- Check pinned action SHAs, `MUSE_VERSION`/`MUSE_SHA256` pairs, and the trusted-driver ref stay in sync across `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`.
- Check new lockfiles, `package.json` directories, or workflow directories are covered by `.github/dependabot.yml`, and that `kb/**` handling stays consistent between `.github/codeql/codeql-config.yml` and workflow steps.
- Check trigger changes do not let pull requests reach jobs holding write permissions or secrets before checkout, and that artifact names, outputs such as `publishable` and `proceed`, and exit-code handling remain matched between producer and consumer jobs.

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
