<!-- openwiki:v1 {"module":"services/review-app (1/4)","sourcesHash":"8b9273f002dda6c1480f8104e5965032e2bb9bbe20cf85d77d5c6c529b1d94bd","sourceSha":"78da6cd8e891621f651c80746b4d4dffc36b0343","sources":["services/review-app/actions-fix.ts","services/review-app/app-auth.ts","services/review-app/checkout.ts","services/review-app/config.ts","services/review-app/dispatch.ts","services/review-app/escalation.ts","services/review-app/fix-pipeline.ts"]} -->
# services/review-app (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` implements the GitHub App review control plane, one-shot Actions fix entrypoint, pinned checkouts, and worker-side fix pipeline.

## Interface

- `services/review-app/actions-fix.ts` exports `BOT_COMMIT_NAME`, `BOT_COMMIT_EMAIL`, `ActionsFixInput`, `ActionsFixResult`, `ActionsFixDeps`, `botRoundShas`, `completerEnvFor`, `runActionsFix`, and `parseActionsFixArgs`. Its `import.meta.main` block parses `--repo`, `--pr`, `--base-sha`, `--head-sha`, `--workspace`, `--result`, and `--summary`, then calls `runActionsFix`.
- `services/review-app/app-auth.ts` exports `TOKEN_ROLES`, `InstallationToken`, `AppAuthError`, `createAppJwt`, `TokenBroker`, `AppBroker`, `TokenBrokerDeps`, `createTokenBroker`, and `loadTokenBroker`.
- `services/review-app/checkout.ts` exports `GitRunner`, `createGitRunner`, `gitAuthEnv`, `PreparedCheckout`, `CheckoutDeps`, and `prepareCheckout`.
- `services/review-app/config.ts` exports credential-file constants, `ReviewConfigError`, `ReviewAppConfig`, and `loadReviewConfig`.
- `services/review-app/dispatch.ts` exports `DispatchDeps`, `DispatchSummary`, and `createDispatchService`, which returns `runOnce(limit?, signal?)`.
- `services/review-app/escalation.ts` exports `ESCALATION_MARKER`, `SILENT_AFTER_MS`, `EscalationSummary`, `EscalationServiceDeps`, and `createEscalationService`, which returns `runOnce()`.
- `services/review-app/fix-pipeline.ts` exports `FixPipelineInput`, `FixPipelineBudgets`, `fixBudgetCheck`, `FixPipelineOutcome`, `FixPipelineDeps`, and `runFixPipeline`.
- Callers outside the given source are not shown, except injectable dependency seams used internally.

## Contracts

- `runActionsFix` in `services/review-app/actions-fix.ts` writes a result JSON and summary markdown on every outcome it returns, returns `patched` only after writes, and otherwise returns `handoff` with empty `changedFiles`. It refuses mismatched HEAD, dirty status, missing commits or merge base, invalid budgets or base config, non-`fix` effective mode, unknown models, exhausted round or invocation budgets, empty diff, failed review, exact 5/5, an unproven blocker or major, no supported findings, rejected fixes, and failed final patch evaluation. Its invocation guard increments before calling a completer and throws `InvocationBudgetError` at the cap without calling it. `workspaceTarget` rejects empty, absolute, Windows-drive, `..`, root-equal, escaping, symlinked, and non-directory-ancestor paths.
- `botRoundShas` counts only lines whose author name and email exactly match the bot constants and whose subject parses to the requested PR number. Prior-round churn uses `git show --numstat` totals.
- `createAppJwt` in `services/review-app/app-auth.ts` emits RS256 with `iat` 60 seconds before `now` and `exp` 540 seconds after. `createTokenBroker.mint` looks up `TOKEN_ROLES` by role, reuses cache only when expiry is more than five minutes away, rejects non-OK, oversized, non-JSON, or malformed token responses with `AppAuthError`, and stores minted tokens only in an in-memory `Map`. `loadTokenBroker` returns `undefined` unless config is registered with app id and private-key path.
- `createGitRunner` in `services/review-app/checkout.ts` spawns `git` detached, applies timeout or abort by signalling the process group with `SIGTERM` then `SIGKILL` after 5 seconds, and returns `exitCode: null` when stopped. `prepareCheckout` clones or fetches a bare mirror, clones `--shared --no-checkout`, detaches `headSha`, verifies `rev-parse HEAD` equals it, deletes the job directory on failure, and returns `cleanup()` deleting that directory. `gitAuthEnv` places the token in `GIT_CONFIG_VALUE_0`, not argv.
- `loadReviewConfig` in `services/review-app/config.ts` throws `ReviewConfigError` for invalid mode, port, public origin, substrate URL, app id, owner kind, budget, stored-identity JSON, missing env-named credential files, or empty webhook secret. `registered` requires app id, webhook secret, and private-key path. BYO selection returns `unregistered` when both lanes are set, neither is set, or the auth directory is not a directory.
- `createDispatchService` in `services/review-app/dispatch.ts` returns zero counts unless mode is `check`, `fix`, or `merge`. It claims jobs through the store, heartbeats the lease, aborts local work on lease loss or shutdown, records `model.invocation` events, derives loop budgets as server values tightened by `Math.min` with repo values, and completes fix handoffs as `needs_human` without merging on budget breach.
- `createEscalationService` in `services/review-app/escalation.ts` persists a first-run baseline, skips PRs at or before it, uses `SILENT_AFTER_MS` for unscored heads, escalates non-convergence at two bot fix commits or two sub-5 scores, and catches per-installation, per-repo, and per-PR errors to continue.
- `runFixPipeline` in `services/review-app/fix-pipeline.ts` returns `rejected` before calling the coder when `fixBudgetCheck` reports exhaustion, rejects empty patches, evaluates the patch before and after application, applies with `--whitespace=error-all`, and rejects witness or test failures.

## Connections

- `services/review-app/actions-fix.ts` depends on `runReviewPipeline`, `runFixPipeline`, `evaluatePatch`, `parsePatch`, `parseRepoConfig`, `effectiveMode`, `createSandboxRunner`, and shared Muse, review, redaction, and git-diff modules.
- `services/review-app/dispatch.ts` depends on the store, token broker, GitHub client, publisher, checkout, scheduler, repo-config, patch-policy, and worker-protocol modules.
- `services/review-app/escalation.ts` depends on the store, GitHub client, App broker, work-order service, and `advanceNodeForWatchdog`.
- `services/review-app/fix-pipeline.ts` depends on the coder type, prover, sandbox runner, patch policy, and `SAFE_DIFF_FLAGS`.
- `services/review-app/app-auth.ts` depends only on `node:crypto`, `node:fs`, and `ReviewAppConfig` in the given source.

## Review notes

- Check budget changes against all three counters: bot rounds in `services/review-app/actions-fix.ts`, `model.invocation` events in `services/review-app/dispatch.ts`, and the pre-coder snapshot in `services/review-app/fix-pipeline.ts`.
- Check any `TOKEN_ROLES` change in `services/review-app/app-auth.ts` role by role, and any cache-key change against installation and repository scoping.
- Check `workspaceTarget`, final patch re-evaluation, token transport through git env, lease-loss paths, escalation dedupe keys, and the copy-apply-witness-test sequence when their files change.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/actions-fix.ts`
- `services/review-app/app-auth.ts`
- `services/review-app/checkout.ts`
- `services/review-app/config.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/escalation.ts`
- `services/review-app/fix-pipeline.ts`
