<!-- openwiki:v1 {"module":".github","sourcesHash":"6b8ae85f7ca66ed2c64598ed49c98e37462b20b1a80b76909dbe07b652963253","sourceSha":"b143c7b36f60b295bd246f1f50b1b6300c04b2ee","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures GitHub issue intake, dependency updates, CodeQL analysis, and the repository's CI, review, release, security, and maintenance workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` defines a `bug` form requiring a multi-select `host` (8 options), `ultrathink-version`, `host-version`, `steps`, `expected`, `actual`, and a required secrets-removal checkbox; `logs` is optional. `.github/ISSUE_TEMPLATE/feature_request.yml` defines an `enhancement` form requiring `problem` and `proposal`, with optional multi-select `hosts` and `alternatives`. `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and adds a security-advisory contact link.
- `.github/workflows/bazel.yml` runs on pull requests, pushes to `main`, and dispatch; its `bazel` job runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and dispatch; its `test` job matrices Bun `1.2.x` and `latest`, and its `conformance` job matrices six adapters: `claude-code`, `grok-build`, `muse`, `hermes`, `prime-agent`, and `omp`.
- `.github/workflows/codeql.yml` runs on pushes to `main`, pull requests, and Mondays at 04:17 UTC, analysing `javascript-typescript` and `python`. `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml` run on pushes to `main` and pull requests. `.github/workflows/mutation.yml` runs Mondays at 06:00 UTC and on dispatch. `.github/workflows/reconcile-schedule.yml` runs daily at 05:37 UTC and on dispatch. `.github/workflows/kb-ping.yml` and `.github/workflows/openwiki.yml` run on pushes to `main`; the latter also accepts dispatch input `max_pages` (default `"30"`).
- `.github/workflows/muse-review.yml` runs on pull-request `opened`, `synchronize`, and `reopened`, and on dispatch with inputs `pr_number`, `head_ref`, `head_sha`, `head_author`, and `hosted_swarm` (`off`/`on`, default `off`). `.github/workflows/ultrathink-fix.yml` is dispatch-only with required string input `pr`. `.github/workflows/release.yml` runs on tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`.

## Contracts

- Most workflows set top-level `permissions: contents: read` and `persist-credentials: false` on checkouts. Write permissions are job-scoped: `muse-review` in `.github/workflows/muse-review.yml` gets `contents: write`, `checks: write`, `pull-requests: write`; `publish` in `.github/workflows/openwiki.yml` and `release` in `.github/workflows/release.yml` get `contents: write`; `fix` in `.github/workflows/ultrathink-fix.yml` gets `contents: write`.
- Pull-request jobs in `.github/workflows/bazel.yml`, `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/muse-review.yml` are skipped for fork pull requests via `github.event.pull_request.head.repo.full_name == github.repository`.
- `.github/workflows/bazel.yml` exits 1 if `MODULE.bazel.lock` is not tracked by git, and uploads that file with `if: always()`. `.github/workflows/muse-review.yml` exits 1 when PR coordinates cannot be resolved or `isCrossRepository` is not `false`, and when the downloaded Muse manifest SHA-256 differs from the pinned `MUSE_SHA256`.
- In `.github/workflows/openwiki.yml`, the `build` job sets `publishable=true` only when `src/wiki/cli.ts` exits 0 or 1, and `publish` requires `needs.build.outputs.publishable == 'true'`; `build` requires `github.ref == 'refs/heads/main'`.
- In `.github/workflows/ultrathink-fix.yml`, the `resolve` job sets `proceed=false` and exits 0 when the PR is not open, when base/head SHAs contain non-hex characters or `head_ref` is empty, or when the head repository differs from the target; `fix` runs only when `proceed == 'true'`. The `handoff` job runs when `github.ref` is not the default branch.

## Connections

- `.github/dependabot.yml` configures weekly Monday grouped updates, limit 5 open pull requests each, for `github-actions` at `/` and `/kb`, and for `bun` at `/` and `/plugins/omp-token-opt`. `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`, referenced by `.github/workflows/codeql.yml` as `config-file`.
- Workflows invoke repository entry points including `scripts/kb-ping.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/mutate-workflow.ts`, `scripts/reconcile-filing.ts`, `src/workflow/reconcile.ts`, `src/wiki/cli.ts`, `policy/check.sh`, `policy/projection-check.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, `tooling/secret-scan/scan.ts`, and `services/review-app/actions-fix.ts`.
- External actions are SHA-pinned, including `actions/checkout`, `oven-sh/setup-bun`, `actions/setup-python`, `actions/setup-node`, `github/codeql-action/init` and `analyze`, and `actions/upload-artifact`/`download-artifact`. Runner selection uses `vars.CI_RUNNER`, `vars.CI_REVIEW_RUNNER`, or the literal `ubuntu-latest` fallback. Secrets and variables consumed include `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, and `ULTRATHINK_STATE_DIR`.

## Review notes

- Check any change to job `permissions`, the fork-pull-request `if:` conditions, `persist-credentials`, or concurrency `cancel-in-progress` values, especially in `.github/workflows/muse-review.yml`, `.github/workflows/openwiki.yml`, `.github/workflows/release.yml`, and `.github/workflows/ultrathink-fix.yml`.
- The Muse binary version and hash `MUSE_VERSION`/`MUSE_SHA256` appear in both `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`; a change to one without the other leaves them inconsistent. The trusted-driver ref `aa65293ccc1069cd371b7158a594ee31d0d3ed46` in `.github/workflows/muse-review.yml` is a single point to verify.
- When adding a new `package.json`, `bun.lock`, or workflow directory, check whether `.github/dependabot.yml` covers it, and whether `.github/workflows/ci.yml` needs a matching install or typecheck step for it.
- Verify trigger changes against branch assumptions: `.github/workflows/kb-ping.yml` and `.github/workflows/openwiki.yml` assume `main` is the default branch, and `.github/workflows/ultrathink-fix.yml` compares `github.ref` against `github.event.repository.default_branch`.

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
