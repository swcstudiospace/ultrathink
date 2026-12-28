<!-- openwiki:v1 {"module":".github","sourcesHash":"bb6edfd577f7ed75c21b67225d28d5e8368cc04d3968d4f3d0db157ac48e0929","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures GitHub issue intake, dependency updates, and the CI, security, review, release, and maintenance workflows for the repository.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` defines a `bug`-labelled form requiring a multi-select `host` (Claude Code, Grok Build, Hermes Agent, Muse Code, Prime Agent, Omp, Cursor, Grok Bot (skill adapter)), `ultrathink-version`, `host-version`, `steps`, `expected`, and `actual`, with optional `logs` and a required `secrets` checkbox. `.github/ISSUE_TEMPLATE/feature_request.yml` defines an `enhancement`-labelled form requiring `problem` and `proposal`, with optional multi-select `hosts` and `alternatives`. `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and a contact link to the repository security advisories page.
- Workflows are triggered only by GitHub events or manual dispatch, not by code imports: `.github/workflows/bazel.yml` on pull request, push to `main`, and dispatch; `.github/workflows/ci.yml` on push to `main`, pull request, and dispatch, with a `test` job matrixed over Bun `1.2.x`/`latest` and a `conformance` job matrixed over six adapters; `.github/workflows/codeql.yml` on push to `main`, pull request, and a Monday `17 4 * * 1` schedule; `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` on push to `main` and pull request; `.github/workflows/release.yml` on tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`; `.github/workflows/muse-review.yml` on pull request `opened`/`synchronize`/`reopened` and dispatch with `pr_number` and optional `head_ref`, `head_sha`, `head_author`, `hosted_swarm`; `.github/workflows/ultrathink-fix.yml` on dispatch with required `pr`; `.github/workflows/kb-ping.yml` on push to `main`; `.github/workflows/openwiki.yml` on push to `main` and dispatch with `max_pages` (default `"30"`); `.github/workflows/reconcile-schedule.yml` on cron `37 5 * * *` and dispatch; `.github/workflows/mutation.yml` on cron `0 6 * * 1` and dispatch.

## Contracts

- Most workflows declare top-level `permissions: contents: read`. Write grants are job-scoped: `muse-review` in `.github/workflows/muse-review.yml` grants `contents: write`, `checks: write`, `pull-requests: write`; `publish` in `.github/workflows/openwiki.yml` and `release` in `.github/workflows/release.yml` grant `contents: write`; `fix` in `.github/workflows/ultrathink-fix.yml` grants `contents: write`.
- Several workflows skip pull requests from forks via `github.event.pull_request.head.repo.full_name == github.repository`: `.github/workflows/bazel.yml`, `.github/workflows/ci.yml` (both jobs), `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml` (all four jobs), and `.github/workflows/muse-review.yml`. `.github/workflows/muse-review.yml` additionally exits 1 when a dispatched PR resolves as cross-repository, and when number, ref, SHA, or author remain empty.
- Actions are pinned by full SHA with a version comment, e.g. `actions/checkout@​3d3c42e5aac5ba805825da76410c181273ba90b1` and `actions/upload-artifact@​cf430e030ddbb5b0abf93d22962f4752f3646cd9` across workflows.
- `.github/workflows/bazel.yml` fails if `MODULE.bazel.lock` is not tracked, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`. `.github/workflows/ci.yml` fails the job when `age`, `age-keygen`, or `rsync` is absent, and runs type checks, Biome lint, format check on changed files, `bun scripts/check-deslop.ts`, knip, `bun scripts/check-coverage.ts`, `bun run test`, loop-contract and manifest drift checks, schema validation, core-boundary check, credential scan, and Python bridge tests.
- In `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`, the Muse binary install exits 1 if the manifest has no Linux x86 artifact with URL and SHA256, or if that SHA256 differs from the pinned `MUSE_SHA256`; the artifact is then verified with `sha256sum -c`. `.github/workflows/openwiki.yml` exits 1 when `MUSE_AUTH_JSON` is empty or the `muse usage` preflight fails.
- `.github/workflows/release.yml` runs gate scripts from a detached worktree of `origin/main`, removes gate leftovers before type check and tests, and the `release` job runs no checkout step. `.github/workflows/security-scan.yml` likewise creates a `trusted-main` worktree after dependency installs for its audit, license, and secret-scan jobs.
- `.github/workflows/ultrathink-fix.yml` exits 1 on a non-numeric `pr` input, writes `proceed=false` and exits 0 for non-open, fork, or unresolvable PRs, and only pushes with `--force-with-lease` naming the reviewed head SHA after verifying the staged set equals the reported changed-file set.

## Connections

- `.github/dependabot.yml` schedules weekly Monday updates, grouped with `open-pull-requests-limit: 5`, for `github-actions` in `/`, `bun` in `/`, `bun` in `/plugins/omp-token-opt`, and `github-actions` in `/kb`. `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**` and is referenced by `.github/workflows/codeql.yml`.
- `.github/workflows/ci.yml` invokes `bun run check`, `bun run check:services`, `bun run lint`, `bun run deadcode`, `bun run test`, `bun run gen:manifests`, `bun run check:loop-contract`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, and `hosts/prime-agent/bridge_test.py`, plus `package.sh` and `tsc` under `plugins/ultrathink-opencode` and `plugins/omp-token-opt`.
- `.github/workflows/kb-ping.yml` runs `bun scripts/kb-ping.ts` with `KB_PING_SECRET` and `KB_PING_URL`. `.github/workflows/openwiki.yml` runs `bun src/wiki/cli.ts`. `.github/workflows/reconcile-schedule.yml` runs `bun src/workflow/reconcile.ts` and, on drift, `bun scripts/reconcile-filing.ts` with `LINEAR_API_KEY`. `.github/workflows/policy.yml` runs `bash policy/check.sh`, `bun policy/projection-check.ts`, and `bun policy/compliance-report.ts`. `.github/workflows/muse-review.yml` checks out a pinned trusted driver commit, moves it under `$RUNNER_TEMP`, and imports `./src/ship/muse-ci.ts` from there. `.github/workflows/ultrathink-fix.yml` installs dependencies only in the trusted checkout and runs `services/review-app/actions-fix.ts` against a separate PR-head checkout.

## Review notes

- Check any change to `permissions`, fork guards, concurrency groups, or trigger branches, since these alter which code runs and with which token.
- Check that action SHA pins, the Muse `MUSE_VERSION`/`MUSE_SHA256` pair (updated together in both `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`), the trusted-driver ref in `.github/workflows/muse-review.yml`, and Bun/Python/Node versions stay consistent across workflows that share steps.
- Check secret and variable names (`MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `KB_PING_SECRET`, `KB_PING_URL`, `LINEAR_API_KEY`, `ULTRATHINK_MUSE_AUTH_DIR`, `ULTRATHINK_MUSE_API_KEY`, `CI_RUNNER`, `CI_REVIEW_RUNNER`, `ULTRATHINK_STATE_DIR`) against the scripts and services they feed.
- Check lockfile handling in `.github/workflows/ci.yml` and `.github/workflows/ultrathink-fix.yml` when adding dependencies or lockfiles, and check `.github/dependabot.yml` coverage when adding a new package directory.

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
