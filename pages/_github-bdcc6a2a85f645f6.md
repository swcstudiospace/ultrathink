<!-- openwiki:v1 {"module":".github","sourcesHash":"ea01e4e3e467c42673f09934b12fdaecf14e06de4d88e882b1738ef218f23253","sourceSha":"5a3a1d63ab08bacf8fb500275ba2b782becf1e52","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the repository's GitHub issue intake, dependency automation, CodeQL configuration, and GitHub Actions workflows.

## Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `.github/ISSUE_TEMPLATE/config.yml` define issue forms; `config.yml` sets `blank_issues_enabled: false` and one contact link.
- `.github/dependabot.yml` defines weekly, grouped update entries for `github-actions` at `/` and `/kb`, `bun` at `/`, and `bun` at `/plugins/omp-token-opt`, each with `open-pull-requests-limit: 5`.
- `.github/workflows/bazel.yml` (`Bazel`), `.github/workflows/ci.yml` (`CI`), `.github/workflows/codeql.yml` (`CodeQL`), and `.github/workflows/policy.yml` (`Policy`) run on `push`, `pull_request`, or both; `ci.yml`, `bazel.yml` also accept `workflow_dispatch`, and `codeql.yml` adds a Monday schedule.
- `.github/workflows/muse-review.yml` runs on `pull_request` (`opened`, `synchronize`, `reopened`) or `workflow_dispatch` with `pr_number`, optional `head_ref`/`head_sha`/`head_author`, and `hosted_swarm` (`off`/`on`).
- `.github/workflows/openwiki.yml` runs on pushes to `main` or `workflow_dispatch` with `max_pages` defaulting to `"30"`.
- `.github/workflows/release.yml` runs only on pushes of tags matching `v[0-9]+.[0-9]+.[0-9]+` or `v[0-9]+.[0-9]+.[0-9]+-*`.
- `.github/workflows/kb-ping.yml` runs on pushes to `main`; `.github/workflows/mutation.yml` runs on a Monday schedule or `workflow_dispatch`; `.github/workflows/reconcile-schedule.yml` runs nightly (`37 5 * * *`) or `workflow_dispatch`.
- `.github/workflows/security-scan.yml` runs on `push` to `main` and `pull_request`, with jobs `dependency-audit`, `license-policy`, `secret-scan`, and `semgrep`.
- `.github/workflows/ultrathink-fix.yml` runs only via `workflow_dispatch` with required string input `pr`.

## Contracts

- Most workflows guard pull requests with `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository` and set top-level `permissions: contents: read`, widening permissions only in specific jobs.
- `.github/workflows/bazel.yml` fails if `MODULE.bazel.lock` is not tracked, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs a two-leg Bun matrix; type checks, Biome lint, deslop, knip, and coverage-floor steps run only when `matrix.bun == 'latest'`, and manifest drift is checked with `git diff --exit-code -- plugin/generated`.
- `.github/workflows/muse-review.yml` resolves PR coordinates, exits `1` if number, ref, SHA, or author remains empty, and exits `1` if `isCrossRepository` is not `false`; its main job checks out the PR head, then a trusted driver at fixed ref `aa65293ccc1069cd371b7158a594ee31d0d3ed46` under `$RUNNER_TEMP/trusted-driver`.
- `.github/workflows/openwiki.yml` splits work: `build` has `contents: read` and outputs `publishable`, while `publish` needs `build`, requires `publishable == 'true'`, and is the job with `contents: write`.
- `.github/workflows/release.yml` splits similarly: `verify` has `contents: read` and `checks: read`, uploads `security-evidence/` and `RELEASE_NOTES.md`, and `release` needs `verify`, has `contents: write`, creates the release with `--verify-tag`, adding `--prerelease` when the tag contains `-`.
- `.github/workflows/kb-ping.yml` marks its ping step `continue-on-error: true`.
- `.github/workflows/ultrathink-fix.yml` runs `resolve`, `handoff`, and `fix`; `fix` needs `resolve` and requires `proceed == 'true'`, and uses `contents: write` only in that job.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`.

## Connections

- Workflows check out with `actions/checkout` pinned by SHA and install runtimes via `oven-sh/setup-bun`, `actions/setup-python`, and `actions/setup-node`.
- `.github/workflows/ci.yml` invokes `bun run check`, `bun run check:services`, `bun run lint`, `bun run deadcode`, `bun run test`, `bun scripts/check-deslop.ts`, `bun scripts/check-coverage.ts`, `bun run gen:manifests`, `bun run check:loop-contract`, `bun tooling/schema/validate.ts`, `bun tooling/boundary/check-core-boundary.ts`, `bun tooling/secret-scan/scan.ts`, plus `python3 hosts/hermes/bridge_test.py` and `python3 hosts/prime-agent/bridge_test.py`.
- `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` both download a Muse binary using pinned `MUSE_VERSION` `1.4.18-R8587.1` and `MUSE_SHA256`; `muse-review.yml` also uses a composite action `swcstudiospace/.github/actions/install-omp-cli` pinned by SHA and runs `src/ship/muse-ci.ts` from the trusted driver.
- `.github/workflows/openwiki.yml` runs `bun src/wiki/cli.ts`; `.github/workflows/kb-ping.yml` runs `bun scripts/kb-ping.ts`; `.github/workflows/reconcile-schedule.yml` runs `bun src/workflow/reconcile.ts` and `bun scripts/reconcile-filing.ts`; `.github/workflows/policy.yml` runs `bash policy/check.sh`, `bun policy/projection-check.ts`, and `bun policy/compliance-report.ts`.
- `.github/workflows/security-scan.yml` and `.github/workflows/release.yml` invoke `scripts/security-gate.ts` from a worktree of `origin/main`; `release.yml` also invokes `scripts/release-check.ts` from that worktree.

## Review notes

- Check that action references remain SHA-pinned and that any permission widening stays job-scoped.
- Check that the Muse `MUSE_VERSION` and `MUSE_SHA256` values stay identical in `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`.
- Check that guards on fork pull requests and the fixed trusted-driver ref in `.github/workflows/muse-review.yml` are not weakened or moved to PR-controlled code.
- Check that new scripts, manifests, or plugin directories are covered by the `ci.yml` steps that invoke them and by the `dependabot.yml` directory entries.
- Check that `openwiki.yml` and `release.yml` keep repository-code execution out of their `contents: write` jobs.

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
