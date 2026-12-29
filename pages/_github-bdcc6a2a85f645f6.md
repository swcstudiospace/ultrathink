<!-- openwiki:v1 {"module":".github","sourcesHash":"5f3f6f51f5aa7dd95974289b853de657953802f2c0eaa2b96c0486c160b6a87b","sourceSha":"3d76ff9657f9b1028cff2b62e805eb04b8089f62","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The `.github` directory is this repository's GitHub-facing configuration for issue intake, dependency updates, security scanning, and all CI, release, review, and automation workflows.

## Interface

- Issue intake: `.github/ISSUE_TEMPLATE/bug_report.yml` collects host, ultrathink and host versions, reproduction steps, expected and actual behaviour, and logs, with a required secrets-removal checkbox; `.github/ISSUE_TEMPLATE/feature_request.yml` collects problem, proposal, affected hosts, and alternatives. `.github/ISSUE_TEMPLATE/config.yml` disables blank issues and links to private security-advisory reporting.
- Dependency automation: `.github/dependabot.yml` schedules weekly grouped updates for GitHub Actions at the root and under `kb/`, Bun dependencies at the root, and Bun dependencies in `plugins/omp-token-opt`.
- Workflows invoked by push, pull request, tags, schedules, or `workflow_dispatch`: `.github/workflows/bazel.yml`, `.github/workflows/ci.yml` (jobs `test` and per-adapter `conformance`), `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, `.github/workflows/security-scan.yml` (jobs `dependency-audit`, `license-policy`, `secret-scan`, `semgrep`), `.github/workflows/kb-ping.yml`, `.github/workflows/muse-review.yml` (jobs `muse-review` and `hosted-swarm-experiment`), `.github/workflows/openwiki.yml` (jobs `build` and `publish`), `.github/workflows/release.yml` (jobs `verify` and `release`), `.github/workflows/reconcile-schedule.yml`, `.github/workflows/mutation.yml`, and `.github/workflows/ultrathink-fix.yml` (jobs `resolve`, `handoff`, `fix`).
- `.github/codeql/codeql-config.yml` sets CodeQL `paths-ignore` to `kb/**`, referenced by `.github/workflows/codeql.yml` for `javascript-typescript` and `python`.

## Contracts

- Most pull-request workflows gate jobs with `github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`; top-level `permissions` are `contents: read` unless a job narrows or widens its own, and checkouts generally set `persist-credentials: false` and use full-SHA action pins.
- `.github/workflows/ci.yml` runs a Bun matrix of `1.2.x` and `latest` with `fail-fast: false`; type check, services type check, Biome, deslop, knip, and coverage steps run only on `latest`, and the minimum-Bun leg installs only the `yaml` package instead of using the frozen lockfile.
- `.github/workflows/bazel.yml` fails if `MODULE.bazel.lock` is not tracked, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/release.yml` triggers only on tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`; its `release` job is the only job with `contents: write`, runs no repository code, and hyphenated tags get `--prerelease`.
- `.github/workflows/openwiki.yml` splits a `contents: read` `build` job from a `contents: write` `publish` job; `publish` requires `needs.build.outputs.publishable == 'true'`, which is set only when the wiki CLI exit status is 0 or 1.
- `.github/workflows/muse-review.yml` sets `cancel-in-progress: false` for its per-PR concurrency group; `.github/workflows/ultrathink-fix.yml` is `workflow_dispatch`-only, requires dispatch from the default branch to proceed, validates a numeric open same-repository PR with hex SHAs, and its `fix` job pushes with `--force-with-lease` against the reviewed head SHA after checking the staged set equals the reported changed files.
- `.github/workflows/kb-ping.yml` marks its ping step `continue-on-error: true`.

## Connections

- Workflows call repository code including `scripts/kb-ping.ts`, `src/wiki/cli.ts`, `policy/check.sh`, `policy/projection-check.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, `tooling/secret-scan/scan.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/mutate-workflow.ts`, `scripts/reconcile-filing.ts`, `src/workflow/reconcile.ts`, `hosts/hermes/bridge_test.py`, `hosts/prime-agent/bridge_test.py`, and `plugins/ultrathink-opencode/package.sh`.
- `.github/workflows/muse-review.yml` checks out a trusted driver at commit `aa65293ccc1069cd371b7158a594ee31d0d3ed46` into `$RUNNER_TEMP/trusted-driver` and invokes `src/ship/muse-ci.ts`; `.github/workflows/ultrathink-fix.yml` runs `services/review-app/actions-fix.ts` from the dispatched-SHA checkout against a separate PR-head checkout.
- Runs resolve runners from `vars.CI_RUNNER`, `vars.CI_REVIEW_RUNNER`, and consume secrets and variables including `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, `ULTRATHINK_STATE_DIR`, and the `ULTRATHINK_MUSE_AUTH_DIR` / `ULTRATHINK_MUSE_API_KEY` secrets in `.github/workflows/ultrathink-fix.yml`.

## Review notes

- Check any change to triggers, the fork guard, `permissions`, `persist-credentials`, concurrency, or runner variables, since these control which code executes and with what token scope.
- Check SHA pins and paired values together: the Muse binary version and `MUSE_SHA256` appear in both `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`, and the trusted-driver ref in `.github/workflows/muse-review.yml` is a bare commit.
- In `.github/workflows/muse-review.yml`, `.github/workflows/security-scan.yml`, `.github/workflows/release.yml`, and `.github/workflows/ultrathink-fix.yml`, verify trusted code still comes from `origin/main`, a pinned commit, or the dispatched SHA while PR-controlled trees remain unchecked-out, uninstalled, or treated as data.
- When dependencies or lockfiles move, check `.github/dependabot.yml` coverage against the directories and ecosystems present, and when vendored trees change, check `.github/codeql/codeql-config.yml` exclusions.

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
