<!-- openwiki:v1 {"module":"services/review-app (1/4)","sourcesHash":"41f4257e7adfdbef0dad3c8d76330054d6ae95fe8e968593511306387d2381c5","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["services/review-app/actions-fix.ts","services/review-app/app-auth.ts","services/review-app/checkout.ts","services/review-app/config.ts","services/review-app/dispatch-resume.worker.ts","services/review-app/dispatch.ts","services/review-app/escalation.ts","services/review-app/fix-pipeline.ts"]} -->
# services/review-app (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the GitHub App review service: configuration, authentication, pinned checkouts, review/fix dispatch, a standalone Actions fix entrypoint, escalation, and the worker-side fix pipeline.

## Interface

- `services/review-app/config.ts` exports `loadReviewConfig`, `ReviewAppConfig`, `ReviewConfigError`, and credential-file constants; it returns `registered: false` fields as absent optionals when App credentials are incomplete.
- `services/review-app/app-auth.ts` exports `TOKEN_ROLES`, `createAppJwt`, `createTokenBroker`, `loadTokenBroker`, `AppBroker`, `TokenBroker`, `InstallationToken`, and `AppAuthError`; `loadTokenBroker` returns `undefined` unless `registered`, `appId`, and `privateKeyPath` are present.
- `services/review-app/checkout.ts` exports `createGitRunner`, `gitAuthEnv`, `prepareCheckout`, `PreparedCheckout`, `CheckoutDeps`, and `GitRunner`; `prepareCheckout` returns `{dir, cleanup}`.
- `services/review-app/dispatch.ts` exports `createDispatchService`, `DispatchDeps`, and `DispatchSummary`; the returned service exposes `runOnce(limit?, signal?)`.
- `services/review-app/actions-fix.ts` exports `BOT_COMMIT_NAME`, `BOT_COMMIT_EMAIL`, `botRoundShas`, `completerEnvFor`, `runActionsFix`, `parseActionsFixArgs`, and related types; its `import.meta.main` block parses `--repo`, `--pr`, `--base-sha`, `--head-sha`, `--workspace`, `--result`, and `--summary`.
- `services/review-app/fix-pipeline.ts` exports `runFixPipeline`, `fixBudgetCheck`, `FixPipelineInput`, `FixPipelineBudgets`, `FixPipelineOutcome`, and `FixPipelineDeps`.
- `services/review-app/escalation.ts` exports `ESCALATION_MARKER`, `SILENT_AFTER_MS`, `createEscalationService`, `EscalationSummary`, and `EscalationServiceDeps`; the returned service exposes `runOnce()`.
- `services/review-app/dispatch-resume.worker.ts` exports `Ledger`, `Step`, and `openDispatch`; its main block runs one dispatch for a supplied directory and stop step.

## Contracts

- `services/review-app/config.ts`: `loadReviewConfig` throws `ReviewConfigError` for invalid mode, port outside 1024-65535, non-origin public URL, invalid substrate URL, invalid App id or owner kind, missing env-named credential files, malformed stored identity JSON, empty webhook secret, and non-positive budget values. BYO selection returns `unregistered` when both lanes are set, neither is set, or the auth directory is not a directory.
- `services/review-app/app-auth.ts`: `createAppJwt` emits RS256 with `iat` 60 seconds before `now` and `exp` 540 seconds after. `createTokenBroker.mint` looks up permissions in `TOKEN_ROLES`, caches by installation, repository, and role, reuses entries expiring more than five minutes later, rejects non-OK, oversized, non-JSON, and malformed token responses with `AppAuthError`, and paginates `listInstallations` in pages of 100, omitting suspended installations.
- `services/review-app/checkout.ts`: `createGitRunner` uses a detached process group, a 10-minute default timeout, `SIGTERM` followed by `SIGKILL` after 5 seconds, and `SIGKILL` on close. `prepareCheckout` reuses or creates a mirror under `repos/<​repoId>.git`, clones `--shared --no-checkout`, checks out the requested SHA detached, throws unless `rev-parse HEAD` equals it, and removes the job directory on failure; a failed mirror clone removes the mirror directory.
- `services/review-app/actions-fix.ts`: `runActionsFix` writes result JSON and summary markdown through its `finish` path, returns `patched` only after writing evaluated files, and otherwise returns `handoff` with empty `changedFiles`. It checks HEAD equality, clean status, commit availability, merge-base, base-branch config at `REPO_CONFIG_PATH`, effective mode `fix`, resolved models, prior bot rounds, invocation caps, review outcome, supported findings, fix outcome, and final `evaluatePatch`. `botRoundShas` counts commits matching the exported bot name/email and parsing the PR number after the subject prefix. `workspaceTarget` rejects empty, absolute, drive-prefixed, and `..` paths and walks components with `lstat`, rejecting symlinks and non-directory ancestors. Every completer leaf is guarded; reaching `maxInvocations` throws `InvocationBudgetError` before calling the inner completer.
- `services/review-app/dispatch.ts`: dispatch is inert unless mode is `check`, `fix`, or `merge`. Jobs are claimed from `reviewing`, leased for 20 minutes with heartbeat at one quarter of that, and capped at five attempts. Worker results are stored before use and reused by a digest that excludes request id, checkout path, and counted invocations; failed calls are not stored. Budget checks use rounds, per-PR invocations, and trailing-24-hour invocations, with repository values only tightening server values via `min`. Fix handling requires non-5/5, same-repo, and either the `ultrathink:fix` label or a `fix.requested` event on the same job; it re-evaluates the patch and checks patch-hash reuse before committing through the GitHub client.
- `services/review-app/fix-pipeline.ts`: `fixBudgetCheck` blocks when used rounds or invocations reach their maxima. `runFixPipeline` rejects empty patches, evaluates the patch before applying, applies with `--whitespace=error-all` in a temporary copy, adds intent-to-add for evaluated new files, runs witnesses and any test command, re-evaluates the final diff, and removes the temporary tree in `finally`.
- `services/review-app/escalation.ts`: `runOnce` persists a first-run baseline, skips draft, fork, and non-open PRs, skips repositories without the workflow file or bot token, returns early for a 5/5 head, emits `silent_round` after `SILENT_AFTER_MS` without a scored verdict, and emits `non_converge` after at least two bot fix commits or two sub-5/5 verdicts unless the `muse:no-fix` label is present.

## Connections

- Shared code: `../../src/muse/complete.ts`, `../../src/muse/coder.ts`, `../../src/muse/types.ts`, `../../src/redact.ts`, `../../src/review/openrouter.ts`, `../../src/review/prover.ts`, and `../../src/ship/git-safe-diff.ts` are used by `services/review-app/actions-fix.ts`; `services/review-app/fix-pipeline.ts` also uses the coder, prover, and safe-diff modules.
- Internal modules: `services/review-app/actions-fix.ts` depends on `services/review-app/fix-pipeline.ts`, `services/review-app/patch-policy.ts`, `services/review-app/repo-config.ts`, `services/review-app/review-pipeline.ts`, and `services/review-app/sandbox.ts`; `services/review-app/dispatch.ts` depends on `services/review-app/app-auth.ts`, `services/review-app/checkout.ts`, `services/review-app/config.ts`, `services/review-app/github-client.ts`, `services/review-app/publish.ts`, `services/review-app/patch-policy.ts`, `services/review-app/scheduler.ts`, `services/review-app/store.ts`, `services/review-app/repo-config.ts`, `services/review-app/types.ts`, and `services/review-app/worker-protocol.ts`.
- `services/review-app/escalation.ts` depends on `../../src/ship/muse-check.ts`, `../../src/ship/muse-work-order.ts`, `services/review-app/app-auth.ts`, `services/review-app/github-client.ts`, `services/review-app/store.ts`, `services/review-app/watchdog.ts`, and `services/review-app/work-orders.ts`; `services/review-app/config.ts` depends on `services/review-app/repo-config.ts` and `services/review-app/types.ts`.

## Review notes

- Check changes to budget parsing and `min` tightening in `services/review-app/actions-fix.ts`, `services/review-app/dispatch.ts`, and `services/review-app/fix-pipeline.ts` for paths that spend before a check, double-count fallback attempts, or skip the final pre-write/pre-push re-check.
- Check `workspaceTarget`, symlink handling, and evaluated-file-set membership in `services/review-app/actions-fix.ts` whenever write paths change; check `gitAuthEnv` and argv construction in `services/review-app/checkout.ts` whenever git invocation changes.
- Check `TOKEN_ROLES`, cache keys, expiry handling, and response validation in `services/review-app/app-auth.ts`; check credential-path precedence and BYO lane selection in `services/review-app/config.ts`.
- Check lease ownership, heartbeat, worker-result reuse, retry release, and shutdown handling in `services/review-app/dispatch.ts`; check dedupe keys, baseline persistence, and receipt signature updates in `services/review-app/escalation.ts`.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/actions-fix.ts`
- `services/review-app/app-auth.ts`
- `services/review-app/checkout.ts`
- `services/review-app/config.ts`
- `services/review-app/dispatch-resume.worker.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
