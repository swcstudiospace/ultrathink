<!-- openwiki:v1 {"module":".github","sourcesHash":"39c9af6efd139e92563f862a3c3c7df44d67c16727a02b21ca2b496a6cc85918","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The `.github` directory holds the repository's GitHub issue forms, dependency and CodeQL configuration, and all GitHub Actions workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` and `.github/ISSUE_TEMPLATE/feature_request.yml` define the public issue forms; `.github/ISSUE_TEMPLATE/config.yml` disables blank issues and adds a private security-report contact link.
- `.github/dependabot.yml` defines weekly, Monday, grouped update entries for `github-actions` at `/` and `/kb`, `bun` at `/`, and `bun` at `/plugins/omp-token-opt`, each limited to 5 open pull requests.
- `.github/codeql/codeql-config.yml` supplies the CodeQL configuration referenced by `.github/workflows/codeql.yml`.
- `.github/workflows/ci.yml` exports the `test` matrix job and the per-adapter `conformance` job on `push` to `main`, `pull_request`, and `workflow_dispatch`.
- `.github/workflows/codeql.yml` runs `analyze` for `javascript-typescript` and `python` on push, pull request, and a Monday cron schedule.
- `.github/workflows/muse-review.yml` runs `muse-review` on pull-request open/synchronize/reopen and on `workflow_dispatch` with `pr_number`, optional head fields, and `hosted_swarm`; a second `hosted-swarm-experiment` job runs only for dispatch with `hosted_swarm == 'on'`.
- `.github/workflows/openwiki.yml` runs `build` then `publish` on push to `main` or dispatch, passing `publishable` from `build` to `publish`.
- `.github/workflows/release.yml` runs `verify` then `release` only for tag pushes matching the two `v[0-9]+.[0-9]+.[0-9]+` patterns in the file.
- `.github/workflows/kb-ping.yml`, `.github/workflows/mutation.yml`, `.github/workflows/policy.yml`, `.github/workflows/reconcile-schedule.yml`, `.github/workflows/security-scan.yml`, and `.github/workflows/ultrathink-fix.yml` provide the named push, schedule, pull-request, or manual-dispatch workflows described by their `on:` blocks.

## Contracts

- In `.github/ISSUE_TEMPLATE/bug_report.yml`, `host`, `ultrathink-version`, `host-version`, `steps`, `expected`, `actual`, and the secrets checkbox are `required: true`; the host dropdown has `multiple: true`. In `.github/ISSUE_TEMPLATE/feature_request.yml`, `problem` and `proposal` are required and `hosts` is multi-select.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`.
- Several workflows skip fork pull requests with `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`, including `test` and `conformance` in `.github/workflows/ci.yml`, `analyze` in `.github/workflows/codeql.yml`, and the jobs in `.github/workflows/security-scan.yml` and `.github/workflows/policy.yml`.
- Top-level `permissions` are `contents: read` in `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/kb-ping.yml`, `.github/workflows/mutation.yml`, `.github/workflows/policy.yml`, `.github/workflows/reconcile-schedule.yml`, `.github/workflows/release.yml`, and `.github/workflows/security-scan.yml`; wider grants appear only at job level, for example `contents: write`, `checks: write`, and `pull-requests: write` in `muse-review` in `.github/workflows/muse-review.yml`, `contents: write` in `publish` in `.github/workflows/openwiki.yml`, `contents: write` in `release` in `.github/workflows/release.yml`, and `contents: write` in `fix` in `.github/workflows/ultrathink-fix.yml`.
- Most checkouts set `persist-credentials: false`; exceptions shown include `publish` in `.github/workflows/openwiki.yml`, which uses no checkout, and the artifact-only `release` job in `.github/workflows/release.yml`.
- In `.github/workflows/ci.yml`, the Bun matrix is `[1.2.x, latest]`; `bun install --frozen-lockfile`, `bun run check`, `bun run check:services`, `bun run lint`, `bun scripts/check-deslop.ts`, `bun run deadcode`, and `bun scripts/check-coverage.ts` are gated to `matrix.bun == 'latest'`, while the minimum-Bun leg installs only the pinned `yaml` package with `npm install --no-save --no-package-lock`. Both legs end with `bun run test`, manifest, schema, boundary, secret-scan, and Python bridge-test steps.
- `.github/workflows/kb-ping.yml` runs its ping step with `continue-on-error: true`.
- In `.github/workflows/ultrathink-fix.yml`, `resolve` only proceeds when `github.ref` is the default branch, validates `inputs.pr` as numeric, requires an open same-repository PR, rejects empty or non-hex SHAs, and outputs `proceed`; `fix` requires `needs.resolve.outputs.proceed == 'true'`, installs dependencies only in `ultrathink-tool`, and pushes with `--force-with-lease` against the resolved head SHA.
- In `.github/workflows/openwiki.yml`, `build` requires `github.ref == 'refs/heads/main'` and sets `publishable=true` only when the wiki CLI exit status is 0 or 1; `publish` requires that output.

## Connections

- Workflows consume SHA-pinned actions such as `actions/checkout`, `oven-sh/setup-bun`, `actions/setup-python`, `actions/setup-node`, `github/codeql-action/init`, `github/codeql-action/analyze`, `actions/upload-artifact`, and `actions/download-artifact`, plus two org composite actions in `.github/workflows/muse-review.yml`.
- `.github/workflows/ci.yml` invokes repository entry points including `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, and `hosts/prime-agent/bridge_test.py`, and builds `plugins/ultrathink-opencode/package.sh`.
- `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` both download a Muse binary from a lookaside manifest URL, compare its SHA-256 to a pinned `MUSE_SHA256`, and read `MUSE_AUTH_JSON` from secrets; `.github/workflows/muse-review.yml` additionally checks out a second repository copy into `.trusted-driver` at a fixed commit and runs `.trusted-driver/src/ship/muse-ci.ts`.
- `.github/workflows/release.yml` and `.github/workflows/security-scan.yml` fetch `origin/main`, create a `trusted-main` worktree, and run `scripts/security-gate.ts` from that worktree.
- Workflows read runner selection from `vars.CI_RUNNER` or `vars.CI_REVIEW_RUNNER`, with `ubuntu-latest` as the fallback expression shown, except `verify` and `release` in `.github/workflows/release.yml`, which use `[self-hosted, linux, x64, omega-ci]`.

## Review notes

- Check any change to `permissions`, job-level `if` conditions, `persist-credentials`, or `concurrency` in every workflow touched, since those fields differ per job and per file.
- When a workflow action version changes, check that the full-length SHA pin and trailing version comment are updated together in all files using that action.
- When `MUSE_VERSION` or `MUSE_SHA256` changes in `.github/workflows/muse-review.yml`, check the duplicated install block in `.github/workflows/openwiki.yml` for the same values.
- When a new package directory, lockfile, or workflow directory is added, check `.github/dependabot.yml` for a matching update entry and `.github/codeql/codeql-config.yml` for whether it should remain inside the scan scope.
- When a workflow gains a new script or secrets input, check the corresponding `env:` names and step conditions in the same file; several steps are conditional on matrix leg, event type, or a prior step's outputs.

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
