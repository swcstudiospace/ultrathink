<!-- openwiki:v1 {"module":".github","sourcesHash":"a3c64b4723d03d89e81a19038974f9f440eb301dd32279ec85b1ebd86063eced","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The `.github` directory defines the repository's GitHub issue forms, dependency-update and security-analysis configuration, and Actions workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` creates a `bug`-labelled form with required multi-select `host`, `ultrathink-version`, `host-version`, `steps`, `expected`, `actual`, optional `logs`, and a required secrets-removed checkbox; `.github/ISSUE_TEMPLATE/feature_request.yml` creates an `enhancement`-labelled form with required `problem` and `proposal`, optional multi-select `hosts` and `alternatives`; `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and one security-advisory contact link.
- `.github/dependabot.yml` defines weekly Monday updates, grouped with `open-pull-requests-limit: 5`, for `github-actions` at `/` and `/kb`, and `bun` at `/` and `/plugins/omp-token-opt`.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`.
- `.github/workflows/ci.yml` runs on push to `main`, `pull_request`, and `workflow_dispatch`, with jobs `test` (Bun matrix `1.2.x`, `latest`) and `conformance` (six adapters). `.github/workflows/codeql.yml` runs on push to `main`, `pull_request`, and cron `17 4 * * 1` for `javascript-typescript` and `python`. `.github/workflows/policy.yml` and `.github/workflows/security-scan.yml` run on push to `main` and `pull_request`. `.github/workflows/kb-ping.yml` runs only on push to `main`. `.github/workflows/reconcile-schedule.yml` runs on cron `37 5 * * *` and `workflow_dispatch`. `.github/workflows/mutation.yml` runs on cron `0 6 * * 1` and `workflow_dispatch`.
- `.github/workflows/muse-review.yml` runs on `pull_request` (`opened`, `synchronize`, `reopened`) and `workflow_dispatch` with inputs `pr_number`, `head_ref`, `head_sha`, `head_author`, `hosted_swarm`. `.github/workflows/openwiki.yml` runs on push to `main` and `workflow_dispatch` with `max_pages`. `.github/workflows/release.yml` runs on tag pushes matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`. `.github/workflows/ultrathink-fix.yml` runs only on `workflow_dispatch` with required input `pr`.

## Contracts

- Most workflows declare top-level `permissions: contents: read`; write scopes appear only in specific jobs: `muse-review` (`contents`, `checks`, `pull-requests: write`), `openwiki` `publish` and `release` `release` (`contents: write`), and `ultrathink-fix` `fix` (`contents: write`).
- `ci.yml` `test` and `conformance`, `codeql.yml` `analyze`, `policy.yml` `policy`, all `security-scan.yml` jobs, and `muse-review` carry `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`.
- Checkouts in the shown workflows use full-length commit SHAs for `uses:` actions and repeatedly set `persist-credentials: false`.
- `ci.yml` gates several steps with `if: matrix.bun == 'latest'` (install with `--frozen-lockfile`, `bun run check`, `check:services`, `lint`, format, deslop, knip, coverage, loop-contract); the non-`latest` leg installs only `yaml` via `npm install --no-save`. It exits `1` if `age`, `age-keygen`, or `rsync` is missing, and fails on `git diff --exit-code -- plugin/generated` after `bun run gen:manifests`.
- `kb-ping.yml` sets `continue-on-error: true` on its only run step. `openwiki.yml` sets output `publishable=true` only when `bun src/wiki/cli.ts` exits `0` or `1`, and `publish` requires that output. `muse-review.yml` exits `1` when PR coordinates remain empty or when the downloaded Muse manifest SHA does not equal `MUSE_SHA256`; `openwiki.yml` exits `1` when `MUSE_AUTH_JSON` is empty or `muse usage` fails.
- `ultrathink-fix.yml` `resolve` exits `1` for a non-numeric `pr` input, sets `proceed=false` for a non-open PR, unresolved SHAs or head ref, or a fork head repo, and `fix` requires `proceed == 'true'`. Its final push uses `git push --force-with-lease` against the reviewed head SHA.
- `release.yml` `release` needs `verify`, and its `gh release create` uses `--verify-tag`, adding `--prerelease` when the tag contains `-`.

## Connections

- Workflows invoke repository code including `scripts/kb-ping.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, `scripts/mutate-workflow.ts`, `scripts/hosted-swarm-experiment.ts`, `scripts/reconcile-filing.ts`, `policy/check.sh`, `policy/projection-check.ts`, `policy/compliance-report.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, `hosts/prime-agent/bridge_test.py`, `src/wiki/cli.ts`, and `src/workflow/reconcile.ts`.
- Jobs use `vars.CI_RUNNER` or `vars.CI_REVIEW_RUNNER` with fallback `ubuntu-latest`, except `release.yml`, which uses `[self-hosted, linux, x64, omega-ci]`. Setup steps pin Bun, Python `3.10` ( `3.12` in `security-scan.yml` `semgrep`), and Node `22.x` in several jobs.
- Secrets and variables referenced include `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `QWEN_AUTH_JSON`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `MUSE_PANEL_SECRET`, `LINEAR_API_KEY`, `LINEAR_TEAM`, and `ULTRATHINK_MUSE_AUTH_DIR` / `ULTRATHINK_MUSE_API_KEY` in `ultrathink-fix.yml`.
- `muse-review.yml` and `openwiki.yml` download a Muse binary from a lookaside manifest URL and verify it against the same pinned `MUSE_VERSION` and `MUSE_SHA256` values; `muse-review.yml` also invokes two `swcstudiospace/.github` composite actions and checks out a separate pinned commit into `.trusted-driver` whose `src/ship/muse-ci.ts` it executes.

## Review notes

- Check any change to `permissions`, the fork-PR `if:` guards, `persist-credentials`, or `concurrency` in each workflow, and any new job that receives secrets while checking out PR-controlled refs.
- Check that `MUSE_VERSION` and `MUSE_SHA256` stay identical between `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`, and that every new `uses:` reference remains a full SHA.
- Check trigger changes against job guards: `openwiki.yml` `build` requires `github.ref == 'refs/heads/main'`, `ultrathink-fix.yml` splits `resolve` and `handoff` on the default-branch ref, and `release.yml` tag patterns exclude two-component tags by construction.
- Check shell steps for Actions-expression interpolation of PR-controlled values versus values passed through `env:`, especially in `muse-review.yml`, `kb-ping.yml`, and `ultrathink-fix.yml`.
- Check that new lockfile locations or package directories are covered by `.github/dependabot.yml`, and that `ci.yml` steps conditioned on `matrix.bun` still run each gate on at least one leg.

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
