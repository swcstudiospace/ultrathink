<!-- openwiki:v1 {"module":".github","sourcesHash":"62b224bc2229aaafbd33d42ce33613dad93fa9cb5457910b5dbbada379566d09","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":[".github/ISSUE_TEMPLATE/bug_report.yml",".github/ISSUE_TEMPLATE/config.yml",".github/ISSUE_TEMPLATE/feature_request.yml",".github/codeql/codeql-config.yml",".github/dependabot.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/kb-ping.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/openwiki.yml",".github/workflows/policy.yml",".github/workflows/reconcile-schedule.yml",".github/workflows/release.yml",".github/workflows/security-scan.yml",".github/workflows/ultrathink-fix.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase configures GitHub issue intake, dependency updates, static analysis, and all automated CI, review, wiki, policy, reconcile, release, security, and manual-fix workflows.

### Interface

- `.github/ISSUE_TEMPLATE/bug_report.yml` creates `bug`-labelled issues with required multi-select `host`, `ultrathink-version`, `host-version`, `steps`, `expected`, `actual`, optional `logs`, and a required `secrets` checkbox; `.github/ISSUE_TEMPLATE/feature_request.yml` creates `enhancement`-labelled issues with required `problem` and `proposal` and optional `hosts` and `alternatives`; `.github/ISSUE_TEMPLATE/config.yml` sets `blank_issues_enabled: false` and adds a security-advisory contact link.
- `.github/dependabot.yml` defines grouped weekly Monday updates for `github-actions` at `/` and `/kb` and for `bun` at `/` and `/plugins/omp-token-opt`, each limited to 5 open pull requests.
- `.github/workflows/ci.yml` is `CI`, triggered by pushes to `main`, pull requests, and `workflow_dispatch`, with `test` and per-adapter `conformance` jobs.
- `.github/workflows/codeql.yml` is `CodeQL`, triggered by pushes to `main`, pull requests, and cron `17 4 * * 1`, analysing `javascript-typescript` and `python`.
- `.github/workflows/kb-ping.yml` is `KB merge ping`, triggered by pushes to `main`, running `scripts/kb-ping.ts`.
- `.github/workflows/muse-review.yml` is `Muse Review`, triggered by pull-request `opened`, `synchronize`, and `reopened` events and by `workflow_dispatch` with `pr_number`, `head_ref`, `head_sha`, `head_author`, and `hosted_swarm` inputs.
- `.github/workflows/mutation.yml` is `Mutation (advisory)`, triggered by cron `0 6 * * 1` and `workflow_dispatch`.
- `.github/workflows/openwiki.yml` is `OpenWiki`, triggered by pushes to `main` and `workflow_dispatch` with `max_pages`, split into `build` and `publish` jobs.
- `.github/workflows/policy.yml` is `Policy` and `.github/workflows/security-scan.yml` is `Security scan`, both triggered by pushes to `main` and pull requests.
- `.github/workflows/reconcile-schedule.yml` is `Reconcile (nightly drift report)`, triggered by cron `37 5 * * *` and `workflow_dispatch`.
- `.github/workflows/release.yml` is `Release`, triggered only by tags matching `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-*`, with `verify` and `release` jobs.
- `.github/workflows/ultrathink-fix.yml` is `Fix with Muse`, triggered only by `workflow_dispatch` with a required `pr` input, with `resolve`, `handoff`, and `fix` jobs.

### Contracts

- Most workflows set top-level `permissions: contents: read`; checkouts shown use `persist-credentials: false`, and third-party actions shown are pinned to full commit SHAs.
- `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/policy.yml`, and jobs in `.github/workflows/security-scan.yml` skip pull requests whose head repository differs from `github.repository`; pull-request runs use `cancel-in-progress: true` in several `concurrency` blocks while `main` runs do not.
- `.github/workflows/ci.yml` runs a Bun `1.2.x` and `latest` matrix; `bun install --frozen-lockfile`, `bun run check`, `bun run check:services`, `bun run lint`, `bun scripts/check-deslop.ts`, `bun run deadcode`, and `bun scripts/check-coverage.ts` run only on `latest`, while the `1.2.x` leg installs only the `yaml` package version read from `package.json`.
- `.github/codeql/codeql-config.yml` sets `paths-ignore: kb/**`, and `.github/workflows/codeql.yml` passes that file to the CodeQL init step.
- `.github/workflows/muse-review.yml` exits 1 when pull-request coordinates cannot be resolved to non-empty number, ref, SHA, and author, exits 1 when the manifest SHA256 does not match the pinned `MUSE_SHA256`, and exits 1 when installed Muse credentials fail the `muse usage` preflight when `MUSE_AUTH_JSON` is present.
- `.github/workflows/openwiki.yml` sets `publishable=true` only when `src/wiki/cli.ts` exits 0 or 1; `publish` requires `needs.build.outputs.publishable == 'true'`, holds `contents: write`, and performs no checkout.
- `.github/workflows/release.yml` runs verification before `release`; `release` requires `verify`, holds `contents: write`, uses `--verify-tag`, and adds `--prerelease` when the tag contains `-`.
- `.github/workflows/reconcile-schedule.yml` propagates exit 2 from `src/workflow/reconcile.ts --all`, treats exit 1 as `drift=true`, and runs the Linear filing step only when `drift == 'true'`.
- `.github/workflows/kb-ping.yml` marks its ping step `continue-on-error: true`.
- `.github/workflows/ultrathink-fix.yml` sets `proceed=false` for non-open, fork, or unresolvable pull requests; its `handoff` job runs when `github.ref` is not the default branch, and only its `fix` job holds `contents: write` and pushes with `--force-with-lease` naming the reviewed head SHA.

### Connections

- Workflows invoke Bun, Python, and Node setup actions, repository scripts including `scripts/check-deslop.ts`, `scripts/check-coverage.ts`, `scripts/kb-ping.ts`, `scripts/security-gate.ts`, `scripts/release-check.ts`, and `scripts/reconcile-filing.ts`, `policy/check.sh`, `policy/projection-check.ts`, `tooling/schema/validate.ts`, `tooling/boundary/check-core-boundary.ts`, `tooling/secret-scan/scan.ts`, `hosts/hermes/bridge_test.py`, and `hosts/prime-agent/bridge_test.py`.
- `.github/workflows/muse-review.yml` checks out a trusted driver at a pinned commit into `.trusted-driver` and runs `.trusted-driver/src/ship/muse-ci.ts`; `.github/workflows/openwiki.yml` runs `src/wiki/cli.ts`; `.github/workflows/ultrathink-fix.yml` runs `services/review-app/actions-fix.ts` from its trusted checkout.
- Workflows read runner variables `CI_RUNNER` and `CI_REVIEW_RUNNER`, and secrets or variables including `KB_PING_SECRET`, `KB_PING_URL`, `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, and `LINEAR_API_KEY`.

### Review notes

- Check any change to `permissions`, job-level write grants, fork guards, `persist-credentials`, trigger branches or tags, and `concurrency` cancellation against the affected workflow file.
- Check action version bumps keep full-SHA pins, and check the duplicated Muse version and hash values in `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` change together.
- Check matrix, setup-version, and conditional-step changes in `.github/workflows/ci.yml` for legs that skip installation, type checking, or linting.
- Check changes to secret and variable names, artifact paths, and `if-no-files-found` settings, since several jobs fail or skip based on those values.
- Check `.github/dependabot.yml` directory entries whenever a new `package.json`, lockfile, or workflow directory is added, and check `.github/codeql/codeql-config.yml` whenever vendored paths change.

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
