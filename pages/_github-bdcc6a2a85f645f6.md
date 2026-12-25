<!-- openwiki:v1 {"module":".github","sourcesHash":"8abe8da97737090c7a7a4fb9ff9ef188214f2574a2249d2cfa71b4f8d6003544","sourceSha":"0cda30a3c5d7f4effbddc44617d9dd1bf9fc0526","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part configures GitHub issue intake, dependency updates, CodeQL scope, and the repository's CI, security, review, release, and scheduled maintenance workflows.

## Interface

- Issue creation uses `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `.github/ISSUE_TEMPLATE/config.yml`; the bug form requires host, ultrathink version, host version, reproduction steps, expected behaviour, actual behaviour, and a secrets-removed checkbox, the feature form requires problem and proposal, and `config.yml` sets `blank_issues_enabled: false` with a security-advisory contact link.
- `.github/dependabot.yml` defines four weekly Monday update entries for GitHub Actions at `/` and `/kb`, Bun at `/`, and Bun at `/plugins/omp-token-opt`, each grouped and limited to five open pull requests.
- `.github/workflows/bazel.yml`, `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, and `.github/workflows/security-scan.yml` are invoked by push, pull request, `workflow_dispatch`, or schedule events and run build, test, analysis, policy, and scan jobs.
- `.github/workflows/muse-review.yml` runs on pull requests and `workflow_dispatch`, `.github/workflows/ultrathink-fix.yml` only on `workflow_dispatch`, `.github/workflows/release.yml` only on version-tag pushes, `.github/workflows/kb-ping.yml` and `.github/workflows/openwiki.yml` on pushes to `main`, `.github/workflows/mutation.yml` weekly and manually, and `.github/workflows/reconcile-schedule.yml` nightly and manually.

## Contracts

- Most workflows set top-level `permissions: contents: read`, use SHA-pinned `actions/checkout` steps with `persist-credentials: false`, and guard pull-request jobs with `github.event.pull_request.head.repo.full_name == github.repository`.
- `.github/workflows/bazel.yml` exits 1 when `MODULE.bazel.lock` is not tracked, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`.
- `.github/workflows/ci.yml` runs a Bun `1.2.x`/`latest` matrix; type checks, Biome, changed-file format, coverage, manifest-drift, schema, boundary, credential-scan, and bridge-test steps are shell commands whose non-zero exits fail the job, and the conformance job filters `bun test conformance` by each matrix `subject`.
- `.github/workflows/muse-review.yml` exits 1 when PR coordinates cannot be resolved, when the downloaded Muse manifest SHA256 differs from `MUSE_SHA256`, or when installed Muse credentials fail `muse usage`; its review job grants `contents: write`, `checks: write`, and `pull-requests: write` while the top level grants read-only access.
- `.github/workflows/openwiki.yml` sets `publishable=true` only for build exit codes 0 or 1, gates the artifact upload and the `publish` job on that output, and the `publish` job is the only job with `contents: write`.
- `.github/workflows/kb-ping.yml` marks the ping step `continue-on-error: true`; `.github/workflows/reconcile-schedule.yml` treats reconcile exit 2 as job failure, exit 0 as no filing, and exit 1 as drift that enables the Linear filing step.
- `.github/workflows/release.yml` restricts triggers to `v[0-9]+.[0-9]+.[0-9]+` and prerelease variants, uploads evidence from the read-only `verify` job, and creates the release only in the dependent `release` job.
- `.github/workflows/ultrathink-fix.yml` validates the PR input as digits, sets `proceed=false` for non-open, unresolved, or fork PRs, runs the `fix` job only when `proceed == 'true'`, and pushes with `--force-with-lease` against the resolved head SHA.

## Connections

- Workflows invoke Bun, Python, and Node setup actions and repository entry points including `scripts/kb-ping.ts`, `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/mutate-workflow.ts`, `scripts/reconcile-filing.ts`, `scripts/release-check.ts`, `scripts/security-gate.ts`, `src/wiki/cli.ts`, `src/workflow/reconcile.ts`, `policy/check.sh`, and `tooling/secret-scan/scan.ts`.
- Runner selection reads `vars.CI_RUNNER`, `vars.CI_REVIEW_RUNNER`, and related variables; secrets and variables consumed include `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `LINEAR_API_KEY`, `LINEAR_TEAM`, and the review hierarchy API keys in `.github/workflows/muse-review.yml`.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**` and is referenced by `.github/workflows/codeql.yml` as `config-file`.

## Review notes

- Check any change to `permissions`, triggers, `concurrency`, runner expressions, or the fork-PR `if` conditions, since those change which code runs and with what token scope.
- Check every `uses:` pin, `persist-credentials` setting, and in `.github/workflows/muse-review.yml` the pinned trusted-driver ref `440ff779cba2a922ae46d8e6516e0741fd61e567` and the `MUSE_VERSION`/`MUSE_SHA256` pair, which also appears in `.github/workflows/openwiki.yml`.
- Check secret and variable names against the scripts being invoked, and check exit-code handling where workflows translate tool results into job success, filing, publishing, or pushing.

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
